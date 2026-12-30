import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { systemPromptFor } from "./prompts.ts";
import {
  createGroqChatCompletion,
  GroqServiceError,
  type GroqCompletionOptions,
  type GroqCompletionResult,
} from "./groq.server.ts";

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

type ChatRequestRow = {
  request_id: string;
  conversation_id: string;
  user_id: string;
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
  ): Promise<"acquired" | "exists" | "table_missing">;
  getRequest(requestId: string, userId: string): Promise<ChatRequestRow | null>;
  tryReclaimRequest(requestId: string, userId: string, staleBeforeIso: string): Promise<boolean>;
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
    requestId: string | null;
    userCreatedAt: string;
    assistantCreatedAt: string;
  }): Promise<PersistedMessage[]>;
}

function isUniqueViolation(err: { code?: string; message?: string } | null | undefined): boolean {
  return Boolean(err && (err.code === "23505" || /duplicate key/i.test(err.message ?? "")));
}

function isMissingSchemaError(
  err: { code?: string; message?: string } | null | undefined,
): boolean {
  return Boolean(
    err &&
    (err.code === "42P01" ||
      err.code === "42703" ||
      err.code === "PGRST205" ||
      /does not exist|could not find the table/i.test(err.message ?? "")),
  );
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
        if (isMissingSchemaError(error)) return [];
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

    async tryInsertPendingRequest(requestId, conversationId, userId) {
      const nowIso = new Date().toISOString();
      const { error } = await supabase.from("chat_requests").insert({
        request_id: requestId,
        conversation_id: conversationId,
        user_id: userId,
        status: "pending",
        updated_at: nowIso,
      });

      if (!error) return "acquired";
      if (isUniqueViolation(error)) return "exists";
      if (isMissingSchemaError(error)) {
        console.warn(
          "[sendMessage] chat_requests table not found; apply migration 20261230150000_harden_rls_and_idempotency.sql to enable DB-backed idempotency.",
        );
        return "table_missing";
      }
      console.error("[sendMessage] insert pending request failed:", error.message);
      throw new Error("Could not process your request right now. Please try again.");
    },

    async getRequest(requestId, userId) {
      const { data, error } = await supabase
        .from("chat_requests")
        .select(
          "request_id, conversation_id, user_id, status, user_message_id, assistant_message_id, reply, model, error_message, updated_at",
        )
        .eq("request_id", requestId)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) {
        console.error("[sendMessage] fetch request failed:", error.message);
        return null;
      }
      return data as ChatRequestRow | null;
    },

    async tryReclaimRequest(requestId, userId, staleBeforeIso) {
      const nowIso = new Date().toISOString();
      // Atomically claim a failed request, or a stale pending request whose worker crashed.
      const { data, error } = await supabase
        .from("chat_requests")
        .update({ status: "pending", error_message: null, updated_at: nowIso })
        .eq("request_id", requestId)
        .eq("user_id", userId)
        .or(`status.eq.failed,and(status.eq.pending,updated_at.lt.${staleBeforeIso})`)
        .select("request_id")
        .maybeSingle();

      if (error) {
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
          ...(params.requestId ? { client_request_id: params.requestId } : {}),
        },
        {
          conversation_id: params.conversationId,
          user_id: params.userId,
          role: "assistant" as const,
          content: params.reply,
          created_at: params.assistantCreatedAt,
          ...(params.requestId ? { client_request_id: params.requestId } : {}),
        },
      ];

      const { data, error } = await supabase
        .from("messages")
        .insert(rows)
        .select("id, role, content, created_at");

      if (error) {
        if (params.requestId && isUniqueViolation(error)) {
          // Concurrent or crashed worker already persisted messages for this requestId.
          const existing = await this.getMessagesByRequestId(
            params.conversationId,
            params.userId,
            params.requestId,
          );
          if (existing.length > 0) return existing;
        }
        if (params.requestId && isMissingSchemaError(error)) {
          // Retry without client_request_id if migration hasn't run yet.
          const { data: fallbackData, error: fallbackErr } = await supabase
            .from("messages")
            .insert([
              {
                conversation_id: params.conversationId,
                user_id: params.userId,
                role: "user" as const,
                content: params.userText,
                created_at: params.userCreatedAt,
              },
              {
                conversation_id: params.conversationId,
                user_id: params.userId,
                role: "assistant" as const,
                content: params.reply,
                created_at: params.assistantCreatedAt,
              },
            ])
            .select("id, role, content, created_at");
          if (!fallbackErr) return (fallbackData ?? []) as PersistedMessage[];
        }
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
    completeFn = createGroqChatCompletion,
    pollIntervalMs = 300,
    maxPollAttempts = 60,
    stalePendingMs = 45_000,
  } = params;

  const conv = await store.getConversation(conversationId, userId);
  if (!conv) {
    throw new Error("Conversation not found");
  }

  let hasIdempotencyTable = true;
  const lockResult = await store.tryInsertPendingRequest(requestId, conv.id, userId);

  if (lockResult === "table_missing") {
    hasIdempotencyTable = false;
  } else if (lockResult === "exists") {
    // Another request with this exact requestId already exists.
    const staleCutoff = new Date(Date.now() - stalePendingMs).toISOString();
    const existing = await store.getRequest(requestId, userId);

    if (!existing || existing.conversation_id !== conv.id) {
      throw new Error("Duplicate request ID conflict. Please send your message again.");
    }

    if (existing.status === "completed") {
      return resolveCompletedRequest(store, existing, conv.id, userId);
    }

    const canTryReclaim =
      existing.status === "failed" ||
      (existing.status === "pending" && existing.updated_at < staleCutoff);

    let acquired = false;
    if (canTryReclaim) {
      acquired = await store.tryReclaimRequest(requestId, userId, staleCutoff);
    }

    if (!acquired) {
      // Wait for the in-flight request to finish so concurrent retries never double-call Groq.
      for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
        await sleep(pollIntervalMs);
        const latest = await store.getRequest(requestId, userId);
        if (!latest) break;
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

  // Safety check after acquiring/reclaiming: if a prior worker crashed AFTER persisting
  // messages but BEFORE marking chat_requests completed, return those messages without
  // invoking Groq a second time.
  if (hasIdempotencyTable) {
    const alreadyPersisted = await store.getMessagesByRequestId(conv.id, userId, requestId);
    const existingUser = alreadyPersisted.find((m) => m.role === "user") ?? null;
    const existingAssistant = alreadyPersisted.find((m) => m.role === "assistant") ?? null;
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
  }

  const chronologicalHistory = await store.getRecentMessages(conv.id, userId, 40);
  const system = systemPromptFor({
    mode: conv.mode,
    robot: conv.robot,
    category: conv.category,
    subcategory: conv.subcategory,
    tone: conv.tone,
  });

  let reply: string;
  let usedModel: string;
  try {
    const completion = await completeFn({
      messages: [
        { role: "system", content: system },
        ...chronologicalHistory
          .filter((m) => m.role === "user" || m.role === "assistant")
          .map((m) => ({
            role: (m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
            content: m.content,
          })),
        { role: "user", content: userText },
      ],
      temperature: 0.8,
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
    if (hasIdempotencyTable) {
      await store.markRequestFailed(requestId, userId, friendly);
    }
    throw new Error(friendly);
  }

  try {
    const now = Date.now();
    const inserted = await store.insertTurnMessages({
      conversationId: conv.id,
      userId,
      userText,
      reply,
      requestId: hasIdempotencyTable ? requestId : null,
      userCreatedAt: new Date(now).toISOString(),
      assistantCreatedAt: new Date(now + 1).toISOString(),
    });

    const userMessage = inserted.find((m) => m.role === "user") ?? null;
    const assistantMessage = inserted.find((m) => m.role === "assistant") ?? null;

    if (hasIdempotencyTable) {
      await store.markRequestCompleted(requestId, userId, {
        userMessageId: userMessage?.id ?? null,
        assistantMessageId: assistantMessage?.id ?? null,
        reply: assistantMessage?.content ?? reply,
        model: usedModel,
      });
    }

    return {
      reply: assistantMessage?.content ?? reply,
      model: usedModel,
      userMessage,
      assistantMessage,
      deduplicated: false,
    };
  } catch (err) {
    const msg =
      err instanceof Error && err.message
        ? err.message
        : "Got a response, but could not save the message. Please try again.";
    if (hasIdempotencyTable) {
      await store.markRequestFailed(requestId, userId, msg);
    }
    throw new Error(msg);
  }
}
