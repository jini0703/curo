import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { systemPromptFor } from "./prompts.ts";
import {
  analyzeConversationContext,
  buildCrisisCorrectionInstruction,
  buildDeterministicCrisisFallback,
  validateCrisisResponse,
} from "./conversation-context.ts";
import {
  createGroqChatCompletion,
  GroqServiceError,
  type GroqCompletionOptions,
  type GroqCompletionResult,
} from "./groq.server.ts";

export class IdempotencyConflictError extends Error {
  readonly statusCode = 409;
  readonly status = 409;

  constructor(
    message = "This request ID was already used with a different message or conversation.",
  ) {
    super(message);
    this.name = "IdempotencyConflictError";
  }
}

export class IdempotencySchemaUnavailableError extends Error {
  readonly statusCode = 503;
  readonly status = 503;

  constructor(
    message = "Chat service is temporarily unavailable while required database migrations are pending. Please try again shortly.",
  ) {
    super(message);
    this.name = "IdempotencySchemaUnavailableError";
  }
}

/**
 * Deterministic SHA-256 hex digest binding a client requestId to the exact
 * (authenticated userId, conversationId, submitted message) tuple.
 */
export function computeRequestPayloadHash(
  userId: string,
  conversationId: string,
  userText: string,
): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([userId, conversationId, userText]))
    .digest("hex");
}

export type PersistedMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  created_at: string;
};

export type ChatTurnResult = {
  reply: string;
  model: string;
  userMessage: PersistedMessage | null;
  assistantMessage: PersistedMessage | null;
  deduplicated: boolean;
};

type ConversationRow = {
  id: string;
  mode: "interview" | "companion";
  robot: "aria" | "leo";
  category: string | null;
  subcategory: string | null;
  tone: string | null;
};

export type ChatRequestRow = {
  request_id: string;
  conversation_id: string;
  user_id: string;
  request_hash: string | null;
  status: "pending" | "completed" | "failed";
  user_message_id: string | null;
  assistant_message_id: string | null;
  reply: string | null;
  model: string | null;
  error_message: string | null;
  updated_at: string;
};

export interface ChatTurnStore {
  getConversation(conversationId: string, userId: string): Promise<ConversationRow | null>;
  getRecentMessages(
    conversationId: string,
    userId: string,
    limit: number,
  ): Promise<Array<{ role: "user" | "assistant" | "system"; content: string }>>;
  getMessagesByRequestId(
    conversationId: string,
    userId: string,
    requestId: string,
  ): Promise<PersistedMessage[]>;
  getMessagesByIds(
    conversationId: string,
    userId: string,
    ids: string[],
  ): Promise<PersistedMessage[]>;
  tryInsertPendingRequest(
    requestId: string,
    conversationId: string,
    userId: string,
    requestHash: string,
  ): Promise<"acquired" | "exists">;
  getRequest(requestId: string, userId: string): Promise<ChatRequestRow | null>;
  tryBackfillRequestHash(requestId: string, userId: string, requestHash: string): Promise<boolean>;
  tryReclaimRequest(
    requestId: string,
    userId: string,
    requestHash: string,
    staleBeforeIso: string,
  ): Promise<boolean>;
  markRequestCompleted(
    requestId: string,
    userId: string,
    data: {
      userMessageId: string | null;
      assistantMessageId: string | null;
      reply: string;
      model: string;
    },
  ): Promise<void>;
  markRequestFailed(requestId: string, userId: string, errorMessage: string): Promise<void>;
  insertTurnMessages(params: {
    conversationId: string;
    userId: string;
    userText: string;
    reply: string;
    requestId: string;
    userCreatedAt: string;
    assistantCreatedAt: string;
  }): Promise<PersistedMessage[]>;
}

function isUniqueViolation(err: { code?: string; message?: string } | null | undefined): boolean {
  return Boolean(err && (err.code === "23505" || /duplicate key/i.test(err.message ?? "")));
}

function isMissingColumnError(
  err: { code?: string; message?: string } | null | undefined,
): boolean {
  return Boolean(
    err &&
    (err.code === "42703" ||
      err.code === "PGRST204" ||
      /column .* does not exist|could not find the .* column/i.test(err.message ?? "")),
  );
}

function isMissingTableError(err: { code?: string; message?: string } | null | undefined): boolean {
  return Boolean(
    err &&
    (err.code === "42P01" ||
      err.code === "PGRST205" ||
      /relation .* does not exist|could not find the table/i.test(err.message ?? "")),
  );
}

function throwIfMissingIdempotencySchema(
  err: { code?: string; message?: string } | null | undefined,
  context: string,
): void {
  if (isMissingTableError(err) || isMissingColumnError(err)) {
    console.error(
      `[sendMessage] Required idempotency schema missing during ${context} (${err?.code ?? "unknown"}: ${err?.message ?? ""}). Apply migrations 20261230150000_harden_rls_and_idempotency.sql and 20261230153000_chat_request_payload_hash.sql.`,
    );
    throw new IdempotencySchemaUnavailableError();
  }
}

export function createSupabaseChatTurnStore(supabase: SupabaseClient<Database>): ChatTurnStore {
  return {
    async getConversation(conversationId, userId) {
      const { data, error } = await supabase
        .from("conversations")
        .select("id, mode, robot, category, subcategory, tone")
        .eq("id", conversationId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) {
        console.error("[sendMessage] fetch conversation failed:", error.message);
        throw new Error("Could not verify conversation.");
      }
      return data as ConversationRow | null;
    },

    async getRecentMessages(conversationId, userId, limit) {
      const { data, error } = await supabase
        .from("messages")
        .select("role, content")
        .eq("conversation_id", conversationId)
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) {
        console.error("[sendMessage] fetch history failed:", error.message);
        throw new Error("Could not load conversation history.");
      }
      return [...(data ?? [])].reverse() as Array<{
        role: "user" | "assistant" | "system";
        content: string;
      }>;
    },

    async getMessagesByRequestId(conversationId, userId, requestId) {
      const { data, error } = await supabase
        .from("messages")
        .select("id, role, content, created_at")
        .eq("conversation_id", conversationId)
        .eq("user_id", userId)
        .eq("client_request_id", requestId)
        .order("created_at", { ascending: true });
      if (error) {
        throwIfMissingIdempotencySchema(error, "getMessagesByRequestId");
        console.error("[sendMessage] fetch messages by requestId failed:", error.message);
        return [];
      }
      return (data ?? []) as PersistedMessage[];
    },

    async getMessagesByIds(conversationId, userId, ids) {
      if (ids.length === 0) return [];
      const { data, error } = await supabase
        .from("messages")
        .select("id, role, content, created_at")
        .eq("conversation_id", conversationId)
        .eq("user_id", userId)
        .in("id", ids)
        .order("created_at", { ascending: true });
      if (error) {
        console.error("[sendMessage] fetch messages by ids failed:", error.message);
        return [];
      }
      return (data ?? []) as PersistedMessage[];
    },

    async tryInsertPendingRequest(requestId, conversationId, userId, requestHash) {
      const nowIso = new Date().toISOString();
      const { error } = await supabase.from("chat_requests").insert({
        request_id: requestId,
        conversation_id: conversationId,
        user_id: userId,
        request_hash: requestHash,
        status: "pending",
        updated_at: nowIso,
      });

      if (!error) return "acquired";
      if (isUniqueViolation(error)) return "exists";
      throwIfMissingIdempotencySchema(error, "tryInsertPendingRequest");
      console.error("[sendMessage] insert pending request failed:", error.message);
      throw new Error("Could not process your request right now. Please try again.");
    },

    async getRequest(requestId, userId) {
      const { data, error } = await supabase
        .from("chat_requests")
        .select(
          "request_id, conversation_id, user_id, request_hash, status, user_message_id, assistant_message_id, reply, model, error_message, updated_at",
        )
        .eq("request_id", requestId)
        .eq("user_id", userId)
        .maybeSingle();

      if (error) {
        throwIfMissingIdempotencySchema(error, "getRequest");
        console.error("[sendMessage] fetch request failed:", error.message);
        return null;
      }
      return data as ChatRequestRow | null;
    },

    async tryBackfillRequestHash(requestId, userId, requestHash) {
      // Atomically backfill request_hash ONLY if it is still NULL so concurrent writers
      // cannot overwrite a hash already bound to another verified payload.
      const { data, error } = await supabase
        .from("chat_requests")
        .update({ request_hash: requestHash, updated_at: new Date().toISOString() })
        .eq("request_id", requestId)
        .eq("user_id", userId)
        .is("request_hash", null)
        .select("request_id")
        .maybeSingle();

      if (error) {
        throwIfMissingIdempotencySchema(error, "tryBackfillRequestHash");
        console.error("[sendMessage] backfill request_hash failed:", error.message);
        return false;
      }
      return Boolean(data);
    },

    async tryReclaimRequest(requestId, userId, requestHash, staleBeforeIso) {
      const nowIso = new Date().toISOString();
      // Atomically reclaim ONLY when request_hash strictly matches the verified expected hash
      // and the row is failed or a stale pending lock. NULL-hash rows are never reclaimed here
      // unless positively verified and backfilled first.
      const { data, error } = await supabase
        .from("chat_requests")
        .update({ status: "pending", error_message: null, updated_at: nowIso })
        .eq("request_id", requestId)
        .eq("user_id", userId)
        .eq("request_hash", requestHash)
        .or(`status.eq.failed,and(status.eq.pending,updated_at.lt.${staleBeforeIso})`)
        .select("request_id")
        .maybeSingle();

      if (error) {
        throwIfMissingIdempotencySchema(error, "tryReclaimRequest");
        console.error("[sendMessage] reclaim request failed:", error.message);
        return false;
      }
      return Boolean(data);
    },

    async markRequestCompleted(requestId, userId, payload) {
      const { error } = await supabase
        .from("chat_requests")
        .update({
          status: "completed",
          user_message_id: payload.userMessageId,
          assistant_message_id: payload.assistantMessageId,
          reply: payload.reply,
          model: payload.model,
          error_message: null,
          updated_at: new Date().toISOString(),
        })
        .eq("request_id", requestId)
        .eq("user_id", userId);
      if (error) {
        console.error("[sendMessage] markRequestCompleted failed:", error.message);
      }
    },

    async markRequestFailed(requestId, userId, errorMessage) {
      const { error } = await supabase
        .from("chat_requests")
        .update({
          status: "failed",
          error_message: errorMessage.slice(0, 500),
          updated_at: new Date().toISOString(),
        })
        .eq("request_id", requestId)
        .eq("user_id", userId);
      if (error) {
        console.error("[sendMessage] markRequestFailed failed:", error.message);
      }
    },

    async insertTurnMessages(params) {
      const rows = [
        {
          conversation_id: params.conversationId,
          user_id: params.userId,
          role: "user" as const,
          content: params.userText,
          created_at: params.userCreatedAt,
          client_request_id: params.requestId,
        },
        {
          conversation_id: params.conversationId,
          user_id: params.userId,
          role: "assistant" as const,
          content: params.reply,
          created_at: params.assistantCreatedAt,
          client_request_id: params.requestId,
        },
      ];

      const { data, error } = await supabase
        .from("messages")
        .insert(rows)
        .select("id, role, content, created_at");

      if (error) {
        if (isUniqueViolation(error)) {
          const existing = await this.getMessagesByRequestId(
            params.conversationId,
            params.userId,
            params.requestId,
          );
          if (existing.length > 0) return existing;
        }
        throwIfMissingIdempotencySchema(error, "insertTurnMessages");
        console.error("[sendMessage] persist turn failed:", error.message);
        throw new Error("Got a response, but could not save the message. Please try again.");
      }

      return (data ?? []) as PersistedMessage[];
    },
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function assertMatchingRequestPayload(
  store: ChatTurnStore,
  existing: ChatRequestRow | null,
  expected: {
    userId: string;
    conversationId: string;
    userText: string;
    requestHash: string;
  },
): Promise<ChatRequestRow> {
  if (!existing) {
    // Request ID already exists in PK (e.g. owned by another user) and is hidden by RLS.
    throw new IdempotencyConflictError();
  }
  if (
    existing.user_id !== expected.userId ||
    existing.conversation_id !== expected.conversationId
  ) {
    throw new IdempotencyConflictError();
  }
  if (existing.request_hash !== null) {
    if (existing.request_hash !== expected.requestHash) {
      throw new IdempotencyConflictError();
    }
    return existing;
  }

  // Legacy NULL-hash row (created before request_hash migration):
  // ONLY allow recovery when the persisted original user message can be positively
  // verified against expected.userText, then atomically backfill request_hash.
  // If no persisted user message exists (e.g., pending or failed NULL-hash row), or
  // if the stored message text differs, reject safely with HTTP 409.
  const storedMsgs = existing.user_message_id
    ? await store.getMessagesByIds(expected.conversationId, expected.userId, [
        existing.user_message_id,
      ])
    : await store.getMessagesByRequestId(
        expected.conversationId,
        expected.userId,
        existing.request_id,
      );

  const storedUser = storedMsgs.find((m) => m.role === "user");
  if (!storedUser || storedUser.content !== expected.userText) {
    throw new IdempotencyConflictError();
  }

  const backfilled = await store.tryBackfillRequestHash(
    existing.request_id,
    expected.userId,
    expected.requestHash,
  );
  if (backfilled) {
    return { ...existing, request_hash: expected.requestHash };
  }

  // Another concurrent request populated request_hash first; reload and verify strict equality.
  const reloaded = await store.getRequest(existing.request_id, expected.userId);
  if (!reloaded || reloaded.request_hash !== expected.requestHash) {
    throw new IdempotencyConflictError();
  }
  return reloaded;
}

async function resolveCompletedRequest(
  store: ChatTurnStore,
  req: ChatRequestRow,
  conversationId: string,
  userId: string,
): Promise<ChatTurnResult> {
  const ids = [req.user_message_id, req.assistant_message_id].filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
  let msgs = await store.getMessagesByIds(conversationId, userId, ids);
  if (msgs.length === 0) {
    msgs = await store.getMessagesByRequestId(conversationId, userId, req.request_id);
  }
  const userMessage = msgs.find((m) => m.role === "user") ?? null;
  const assistantMessage = msgs.find((m) => m.role === "assistant") ?? null;
  const reply = req.reply ?? assistantMessage?.content ?? "";
  return {
    reply,
    model: req.model ?? "unknown",
    userMessage,
    assistantMessage,
    deduplicated: true,
  };
}

export async function executeIdempotentChatTurn(params: {
  store: ChatTurnStore;
  userId: string;
  conversationId: string;
  userText: string;
  requestId: string;
  userCountry?: string | null;
  completeFn?: (opts: GroqCompletionOptions) => Promise<GroqCompletionResult>;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  stalePendingMs?: number;
}): Promise<ChatTurnResult> {
  const {
    store,
    userId,
    conversationId,
    userText,
    requestId,
    userCountry = null,
    completeFn = createGroqChatCompletion,
    pollIntervalMs = 300,
    maxPollAttempts = 60,
    stalePendingMs = 45_000,
  } = params;

  const conv = await store.getConversation(conversationId, userId);
  if (!conv) {
    throw new Error("Conversation not found");
  }

  const requestHash = computeRequestPayloadHash(userId, conv.id, userText);
  const lockResult = await store.tryInsertPendingRequest(requestId, conv.id, userId, requestHash);

  if (lockResult === "exists") {
    const rawExisting = await store.getRequest(requestId, userId);
    // Validate payload hash BEFORE returning cached response, polling, or reclaiming.
    const existing = await assertMatchingRequestPayload(store, rawExisting, {
      userId,
      conversationId: conv.id,
      userText,
      requestHash,
    });

    if (existing.status === "completed") {
      return resolveCompletedRequest(store, existing, conv.id, userId);
    }

    const staleCutoff = new Date(Date.now() - stalePendingMs).toISOString();
    const canTryReclaim =
      existing.status === "failed" ||
      (existing.status === "pending" && existing.updated_at < staleCutoff);

    let acquired = false;
    if (canTryReclaim) {
      acquired = await store.tryReclaimRequest(requestId, userId, requestHash, staleCutoff);
    }

    if (!acquired) {
      for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
        await sleep(pollIntervalMs);
        const rawLatest = await store.getRequest(requestId, userId);
        if (!rawLatest) break;
        const latest = await assertMatchingRequestPayload(store, rawLatest, {
          userId,
          conversationId: conv.id,
          userText,
          requestHash,
        });
        if (latest.status === "completed") {
          return resolveCompletedRequest(store, latest, conv.id, userId);
        }
        if (latest.status === "failed") {
          throw new Error(
            latest.error_message || "The previous attempt failed. Please click Retry.",
          );
        }
      }
      throw new Error("Your previous message is still being processed. Please wait a moment.");
    }
  }

  // Crash-recovery check: if messages for this requestId were already persisted before
  // chat_requests transitioned to completed, validate content and return them.
  const alreadyPersisted = await store.getMessagesByRequestId(conv.id, userId, requestId);
  const existingUser = alreadyPersisted.find((m) => m.role === "user") ?? null;
  const existingAssistant = alreadyPersisted.find((m) => m.role === "assistant") ?? null;
  if (existingUser && existingUser.content !== userText) {
    throw new IdempotencyConflictError();
  }
  if (existingUser && existingAssistant) {
    await store.markRequestCompleted(requestId, userId, {
      userMessageId: existingUser.id,
      assistantMessageId: existingAssistant.id,
      reply: existingAssistant.content,
      model: "recovered",
    });
    return {
      reply: existingAssistant.content,
      model: "recovered",
      userMessage: existingUser,
      assistantMessage: existingAssistant,
      deduplicated: true,
    };
  }

  const chronologicalHistory = await store.getRecentMessages(conv.id, userId, 40);
  const signals = analyzeConversationContext({
    mode: conv.mode,
    robot: conv.robot,
    category: conv.category,
    subcategory: conv.subcategory,
    tone: conv.tone,
    history: chronologicalHistory,
    userText,
    userCountry,
  });
  const system = systemPromptFor({
    mode: conv.mode,
    robot: conv.robot,
    category: conv.category,
    subcategory: conv.subcategory,
    tone: conv.tone,
    signals,
  });

  const conversationMessages = chronologicalHistory
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({
      role: (m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
      content: m.content,
    }));

  let reply: string;
  let usedModel: string;
  try {
    const completion = await completeFn({
      messages: [
        { role: "system", content: system },
        ...conversationMessages,
        { role: "user", content: userText },
      ],
      temperature: signals.recommendedTemperature,
      maxCompletionTokens: 1024,
      reasoningEffort: "low",
    });
    reply = completion.content;
    usedModel = completion.model;
  } catch (err) {
    const friendly =
      err instanceof GroqServiceError
        ? err.message
        : err instanceof Error && err.message
          ? err.message
          : "The AI companion hit a snag. Please retry your message.";
    await store.markRequestFailed(requestId, userId, friendly);
    throw new Error(friendly);
  }

  // Deterministic crisis-response validation BEFORE database persistence.
  // Runs strictly on crisis turns so ordinary conversations containing numbers are untouched.
  if (signals.safetyLevel === "crisis" && signals.crisisGuidance) {
    const initialValidation = validateCrisisResponse(reply, signals.crisisGuidance);
    if (!initialValidation.valid) {
      try {
        const correction = await completeFn({
          messages: [
            { role: "system", content: system },
            ...conversationMessages,
            { role: "user", content: userText },
            { role: "assistant", content: reply },
            {
              role: "system",
              content: buildCrisisCorrectionInstruction(
                signals.crisisGuidance,
                initialValidation.reasons,
              ),
            },
          ],
          temperature: 0.4,
          maxCompletionTokens: 512,
          reasoningEffort: "low",
        });
        const retryValidation = validateCrisisResponse(correction.content, signals.crisisGuidance);
        if (retryValidation.valid) {
          reply = correction.content;
          usedModel = correction.model;
        } else {
          reply = buildDeterministicCrisisFallback(signals.crisisGuidance);
        }
      } catch {
        reply = buildDeterministicCrisisFallback(signals.crisisGuidance);
      }
    }
  }

  try {
    const now = Date.now();
    const inserted = await store.insertTurnMessages({
      conversationId: conv.id,
      userId,
      userText,
      reply,
      requestId,
      userCreatedAt: new Date(now).toISOString(),
      assistantCreatedAt: new Date(now + 1).toISOString(),
    });

    const userMessage = inserted.find((m) => m.role === "user") ?? null;
    const assistantMessage = inserted.find((m) => m.role === "assistant") ?? null;

    await store.markRequestCompleted(requestId, userId, {
      userMessageId: userMessage?.id ?? null,
      assistantMessageId: assistantMessage?.id ?? null,
      reply: assistantMessage?.content ?? reply,
      model: usedModel,
    });

    return {
      reply: assistantMessage?.content ?? reply,
      model: usedModel,
      userMessage,
      assistantMessage,
      deduplicated: false,
    };
  } catch (err) {
    if (err instanceof IdempotencySchemaUnavailableError) {
      throw err;
    }
    const msg =
      err instanceof Error && err.message
        ? err.message
        : "Got a response, but could not save the message. Please try again.";
    await store.markRequestFailed(requestId, userId, msg);
    throw new Error(msg);
  }
}
