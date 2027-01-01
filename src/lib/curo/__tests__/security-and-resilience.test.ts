import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import {
  computeRequestPayloadHash,
  createSupabaseChatTurnStore,
  executeIdempotentChatTurn,
  IdempotencyConflictError,
  IdempotencySchemaUnavailableError,
  type ChatTurnStore,
  type PersistedMessage,
} from "../chat-turn.server.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../../integrations/supabase/types.ts";
import {
  createVoicePlayerCore,
  type AudioElementLike,
  type SpeechSynthesisLike,
} from "../voice-core.ts";
import {
  DEFAULT_ELEVENLABS_MODEL,
  ELEVENLABS_VOICES,
  handleTtsPost,
  MAX_TTS_TEXT_CHARS,
} from "../tts.server.ts";
import { handleKeepaliveGet } from "../keepalive.server.ts";
import { clearRateLimits, enforceChatRateLimit } from "../rate-limit.server.ts";
import {
  extractAuthUrlError,
  formatAuthError,
  hasAuthCallbackParams,
  sanitizeRedirectPath,
} from "../auth-utils.ts";

/**
 * Simulated PostgreSQL + RLS store for deterministic unit testing of:
 * - Cross-user conversation isolation (RLS equivalent)
 * - Unauthorized message insertion into another user's conversation
 * - Primary key uniqueness on chat_requests(request_id)
 * - Unique index on messages(conversation_id, role, client_request_id)
 *
 * NOTE: These are mocked/simulated unit tests (Docker/local Postgres is not
 * available in this environment). See `supabase/tests/rls_verification.sql`
 * for the live PostgreSQL two-user RLS verification script.
 */
function createMockRlsStore() {
  const conversations = new Map<
    string,
    {
      id: string;
      user_id: string;
      mode: "interview" | "companion";
      robot: "aria" | "leo";
      category: string | null;
      subcategory: string | null;
      tone: string | null;
    }
  >();

  const messages: Array<
    PersistedMessage & {
      conversation_id: string;
      user_id: string;
      client_request_id: string | null;
    }
  > = [];

  const chatRequests = new Map<
    string,
    {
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
    }
  >();

  function ownsConversation(conversationId: string, userId: string): boolean {
    const c = conversations.get(conversationId);
    return Boolean(c && c.user_id === userId);
  }

  const store: ChatTurnStore = {
    async getConversation(conversationId, userId) {
      const c = conversations.get(conversationId);
      if (!c || c.user_id !== userId) return null;
      return c;
    },
    async getRecentMessages(conversationId, userId, limit) {
      if (!ownsConversation(conversationId, userId)) return [];
      return messages
        .filter((m) => m.conversation_id === conversationId && m.user_id === userId)
        .slice(-limit)
        .map((m) => ({ role: m.role, content: m.content }));
    },
    async getMessagesByRequestId(conversationId, userId, requestId) {
      if (!ownsConversation(conversationId, userId)) return [];
      return messages
        .filter(
          (m) =>
            m.conversation_id === conversationId &&
            m.user_id === userId &&
            m.client_request_id === requestId,
        )
        .map(({ id, role, content, created_at }) => ({ id, role, content, created_at }));
    },
    async getMessagesByIds(conversationId, userId, ids) {
      if (!ownsConversation(conversationId, userId)) return [];
      return messages
        .filter(
          (m) => m.conversation_id === conversationId && m.user_id === userId && ids.includes(m.id),
        )
        .map(({ id, role, content, created_at }) => ({ id, role, content, created_at }));
    },
    async tryInsertPendingRequest(requestId, conversationId, userId, requestHash) {
      if (!ownsConversation(conversationId, userId)) {
        throw new Error("RLS violation: cannot create chat_request for foreign conversation");
      }
      if (chatRequests.has(requestId)) return "exists";
      chatRequests.set(requestId, {
        request_id: requestId,
        conversation_id: conversationId,
        user_id: userId,
        request_hash: requestHash,
        status: "pending",
        user_message_id: null,
        assistant_message_id: null,
        reply: null,
        model: null,
        error_message: null,
        updated_at: new Date().toISOString(),
      });
      return "acquired";
    },
    async getRequest(requestId, userId) {
      const req = chatRequests.get(requestId);
      if (!req || req.user_id !== userId || !ownsConversation(req.conversation_id, userId)) {
        return null;
      }
      return { ...req };
    },
    async tryBackfillRequestHash(requestId, userId, requestHash) {
      const req = chatRequests.get(requestId);
      if (!req || req.user_id !== userId || !ownsConversation(req.conversation_id, userId)) {
        return false;
      }
      if (req.request_hash !== null) {
        return false;
      }
      req.request_hash = requestHash;
      req.updated_at = new Date().toISOString();
      return true;
    },
    async tryReclaimRequest(requestId, userId, requestHash, staleBeforeIso) {
      const req = chatRequests.get(requestId);
      if (!req || req.user_id !== userId || !ownsConversation(req.conversation_id, userId)) {
        return false;
      }
      if (req.request_hash !== requestHash) {
        return false;
      }
      const reclaimable =
        req.status === "failed" || (req.status === "pending" && req.updated_at < staleBeforeIso);
      if (!reclaimable) return false;
      req.status = "pending";
      req.error_message = null;
      req.updated_at = new Date().toISOString();
      return true;
    },
    async markRequestCompleted(requestId, userId, payload) {
      const req = chatRequests.get(requestId);
      if (!req || req.user_id !== userId) return;
      req.status = "completed";
      req.user_message_id = payload.userMessageId;
      req.assistant_message_id = payload.assistantMessageId;
      req.reply = payload.reply;
      req.model = payload.model;
      req.error_message = null;
      req.updated_at = new Date().toISOString();
    },
    async markRequestFailed(requestId, userId, errorMessage) {
      const req = chatRequests.get(requestId);
      if (!req || req.user_id !== userId) return;
      req.status = "failed";
      req.error_message = errorMessage;
      req.updated_at = new Date().toISOString();
    },
    async insertTurnMessages(params) {
      // Enforce strengthened RLS policy: BOTH user_id AND parent conversation ownership
      if (!ownsConversation(params.conversationId, params.userId)) {
        throw new Error('new row violates row-level security policy for table "messages"');
      }
      if (params.requestId) {
        const dup = messages.some(
          (m) =>
            m.conversation_id === params.conversationId && m.client_request_id === params.requestId,
        );
        if (dup) {
          return this.getMessagesByRequestId(
            params.conversationId,
            params.userId,
            params.requestId,
          );
        }
      }
      const userMsg = {
        id: crypto.randomUUID(),
        conversation_id: params.conversationId,
        user_id: params.userId,
        role: "user" as const,
        content: params.userText,
        created_at: params.userCreatedAt,
        client_request_id: params.requestId,
      };
      const assistantMsg = {
        id: crypto.randomUUID(),
        conversation_id: params.conversationId,
        user_id: params.userId,
        role: "assistant" as const,
        content: params.reply,
        created_at: params.assistantCreatedAt,
        client_request_id: params.requestId,
      };
      messages.push(userMsg, assistantMsg);
      return [
        {
          id: userMsg.id,
          role: userMsg.role,
          content: userMsg.content,
          created_at: userMsg.created_at,
        },
        {
          id: assistantMsg.id,
          role: assistantMsg.role,
          content: assistantMsg.content,
          created_at: assistantMsg.created_at,
        },
      ];
    },
  };

  return { store, conversations, messages, chatRequests };
}

describe("1 & 2. RLS policy SQL + cross-user access & unauthorized message insertion", () => {
  it("migration defines non-destructive parent-conversation RLS for SELECT, INSERT, UPDATE, DELETE on messages and chat_requests", () => {
    const migrationPath = path.resolve(
      process.cwd(),
      "supabase/migrations/20261230150000_harden_rls_and_idempotency.sql",
    );
    const sql = fs.readFileSync(migrationPath, "utf8");

    assert.match(sql, /alter table public\.messages enable row level security/i);
    assert.match(sql, /messages_select_own_conversation/i);
    assert.match(sql, /messages_insert_own_conversation/i);
    assert.match(sql, /messages_update_own_conversation/i);
    assert.match(sql, /messages_delete_own_conversation/i);
    assert.match(sql, /chat_requests_insert_own_conversation/i);
    assert.match(
      sql,
      /from public\.conversations c[\s\S]*c\.id = messages\.conversation_id[\s\S]*c\.user_id = auth\.uid\(\)/i,
    );
    assert.doesNotMatch(sql, /\bdrop\s+table\b|\btruncate\b|disable row level security/i);

    const hashMigrationPath = path.resolve(
      process.cwd(),
      "supabase/migrations/20261230153000_chat_request_payload_hash.sql",
    );
    const hashSql = fs.readFileSync(hashMigrationPath, "utf8");
    assert.match(
      hashSql,
      /alter table public\.chat_requests[\s\S]*add column if not exists request_hash text/i,
    );

    const rlsTestSql = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/tests/rls_verification.sql"),
      "utf8",
    );
    assert.match(rlsTestSql, /User B could SELECT User A conversation/i);
    assert.match(rlsTestSql, /User B could INSERT conversation owned by User A/i);
    assert.match(rlsTestSql, /User B could UPDATE User A conversation/i);
    assert.match(rlsTestSql, /User B could DELETE User A conversation/i);
    assert.match(rlsTestSql, /User B inserted a message into User A conversation/i);
    assert.match(rlsTestSql, /User B moved own message into User A conversation/i);
    assert.match(rlsTestSql, /User B inserted chat_request referencing User A conversation/i);
  });

  it("blocks cross-user conversation access and unauthorized message insertion (simulated RLS)", async () => {
    const { store, conversations, messages } = createMockRlsStore();
    const userA = "11111111-1111-1111-1111-111111111111";
    const userB = "22222222-2222-2222-2222-222222222222";
    const convA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

    conversations.set(convA, {
      id: convA,
      user_id: userA,
      mode: "companion",
      robot: "aria",
      category: "Stress & Anxiety",
      subcategory: "General Stress",
      tone: "Supportive",
    });

    let groqCalled = 0;
    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userB,
          conversationId: convA,
          userText: "Trying to hijack User A's chat",
          requestId: crypto.randomUUID(),
          completeFn: async () => {
            groqCalled += 1;
            return { content: "should never run", model: "openai/gpt-oss-20b" };
          },
        }),
      /Conversation not found/,
    );
    assert.equal(groqCalled, 0);
    assert.equal(messages.length, 0);

    // Direct message insert attempt by User B into User A's conversation must fail RLS check
    await assert.rejects(
      () =>
        store.insertTurnMessages({
          conversationId: convA,
          userId: userB,
          userText: "Injected message",
          reply: "Fake reply",
          requestId: crypto.randomUUID(),
          userCreatedAt: new Date().toISOString(),
          assistantCreatedAt: new Date().toISOString(),
        }),
      /row-level security/i,
    );
    assert.equal(messages.length, 0);
  });
});

describe("3 & 4. Server-side DB-backed idempotency, duplicate request IDs & lost-response retry", () => {
  it("returns stored turn without calling Groq again when retrying after a lost HTTP response", async () => {
    const { store, conversations, messages } = createMockRlsStore();
    const userA = "11111111-1111-1111-1111-111111111111";
    const convA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const reqId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

    conversations.set(convA, {
      id: convA,
      user_id: userA,
      mode: "interview",
      robot: "leo",
      category: "Tech",
      subcategory: "Web Development",
      tone: "Professional",
    });

    let groqCalls = 0;
    const completeFn = async () => {
      groqCalls += 1;
      return { content: "Tell me about a challenging bug you fixed.", model: "openai/gpt-oss-20b" };
    };

    // First attempt succeeds and persists in DB (suppose client dropped connection before receiving HTTP 200)
    const first = await executeIdempotentChatTurn({
      store,
      userId: userA,
      conversationId: convA,
      userText: "Hi LEO, ready for my interview!",
      requestId: reqId,
      completeFn,
    });
    assert.equal(first.deduplicated, false);
    assert.equal(groqCalls, 1);
    assert.equal(messages.length, 2);

    // Client retries with the EXACT same requestId
    const retried = await executeIdempotentChatTurn({
      store,
      userId: userA,
      conversationId: convA,
      userText: "Hi LEO, ready for my interview!",
      requestId: reqId,
      completeFn,
    });

    assert.equal(retried.deduplicated, true);
    assert.equal(groqCalls, 1, "Groq must NOT be invoked a second time");
    assert.equal(messages.length, 2, "No duplicate user or assistant messages in DB");
    assert.equal(retried.reply, first.reply);
    assert.equal(retried.userMessage?.id, first.userMessage?.id);
    assert.equal(retried.assistantMessage?.id, first.assistantMessage?.id);
  });

  it("deduplicates simultaneous concurrent requests sharing the same requestId", async () => {
    const { store, conversations, messages } = createMockRlsStore();
    const userA = "11111111-1111-1111-1111-111111111111";
    const convA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const reqId = "cccccccc-cccc-cccc-cccc-cccccccccccc";

    conversations.set(convA, {
      id: convA,
      user_id: userA,
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      subcategory: "Goals",
      tone: "Friendly",
    });

    let groqCalls = 0;
    const slowCompleteFn = async () => {
      groqCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return {
        content: "Let's break your goal into one small first step.",
        model: "openai/gpt-oss-20b",
      };
    };

    const [res1, res2] = await Promise.all([
      executeIdempotentChatTurn({
        store,
        userId: userA,
        conversationId: convA,
        userText: "I feel stuck on my goal",
        requestId: reqId,
        completeFn: slowCompleteFn,
        pollIntervalMs: 15,
      }),
      executeIdempotentChatTurn({
        store,
        userId: userA,
        conversationId: convA,
        userText: "I feel stuck on my goal",
        requestId: reqId,
        completeFn: slowCompleteFn,
        pollIntervalMs: 15,
      }),
    ]);

    assert.equal(groqCalls, 1, "Only one concurrent caller may invoke Groq");
    assert.equal(messages.length, 2, "Only one user+assistant turn may be persisted");
    assert.equal(res1.reply, res2.reply);
    assert.equal(res1.assistantMessage?.id, res2.assistantMessage?.id);
    assert.notEqual(res1.deduplicated, res2.deduplicated);
  });

  it("allows safe retry with the same requestId after an initial Groq failure without duplicating rows", async () => {
    const { store, conversations, messages } = createMockRlsStore();
    const userA = "11111111-1111-1111-1111-111111111111";
    const convA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const reqId = "dddddddd-dddd-dddd-dddd-dddddddddddd";

    conversations.set(convA, {
      id: convA,
      user_id: userA,
      mode: "companion",
      robot: "aria",
      category: "Stress & Anxiety",
      subcategory: null,
      tone: "Supportive",
    });

    let attempt = 0;
    const flakyComplete = async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("Temporary upstream failure");
      return { content: "I'm right here with you.", model: "openai/gpt-oss-20b" };
    };

    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userA,
          conversationId: convA,
          userText: "Rough day today",
          requestId: reqId,
          completeFn: flakyComplete,
        }),
      /Temporary upstream failure/,
    );
    assert.equal(messages.length, 0);

    const recovered = await executeIdempotentChatTurn({
      store,
      userId: userA,
      conversationId: convA,
      userText: "Rough day today",
      requestId: reqId,
      completeFn: flakyComplete,
    });
    assert.equal(recovered.reply, "I'm right here with you.");
    assert.equal(messages.length, 2);
  });

  it("computes deterministic payload hashes bound to userId, conversationId, and userText", () => {
    const h1 = computeRequestPayloadHash("user-a", "conv-1", "hello");
    const h2 = computeRequestPayloadHash("user-a", "conv-1", "hello");
    const hDiffUser = computeRequestPayloadHash("user-b", "conv-1", "hello");
    const hDiffConv = computeRequestPayloadHash("user-a", "conv-2", "hello");
    const hDiffMsg = computeRequestPayloadHash("user-a", "conv-1", "different");

    assert.equal(h1, h2);
    assert.equal(h1.length, 64);
    assert.notEqual(h1, hDiffUser);
    assert.notEqual(h1, hDiffConv);
    assert.notEqual(h1, hDiffMsg);
  });

  it("rejects reusing a requestId with a different payload with HTTP 409 across completed, pending, failed, cross-conversation, and cross-user states", async () => {
    const { store, conversations, messages } = createMockRlsStore();
    const userA = "11111111-1111-1111-1111-111111111111";
    const userB = "22222222-2222-2222-2222-222222222222";
    const convA1 = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1";
    const convA2 = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2";
    const convB1 = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1";

    conversations.set(convA1, {
      id: convA1,
      user_id: userA,
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      subcategory: null,
      tone: "Friendly",
    });
    conversations.set(convA2, {
      id: convA2,
      user_id: userA,
      mode: "interview",
      robot: "leo",
      category: "Tech",
      subcategory: null,
      tone: "Professional",
    });
    conversations.set(convB1, {
      id: convB1,
      user_id: userB,
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      subcategory: null,
      tone: "Friendly",
    });

    // 1. Completed request reused with DIFFERENT message text -> 409 Conflict
    const completedReqId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee1";
    let groqCalls = 0;
    const completeFn = async () => {
      groqCalls += 1;
      return { content: "Original reply", model: "openai/gpt-oss-20b" };
    };

    const ok = await executeIdempotentChatTurn({
      store,
      userId: userA,
      conversationId: convA1,
      userText: "Original message",
      requestId: completedReqId,
      completeFn,
    });
    assert.equal(ok.reply, "Original reply");
    assert.equal(groqCalls, 1);

    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userA,
          conversationId: convA1,
          userText: "A completely different message",
          requestId: completedReqId,
          completeFn,
        }),
      (err: unknown) => err instanceof IdempotencyConflictError && err.statusCode === 409,
    );

    // 2. Completed request reused in a DIFFERENT conversation -> 409 Conflict
    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userA,
          conversationId: convA2,
          userText: "Original message",
          requestId: completedReqId,
          completeFn,
        }),
      (err: unknown) => err instanceof IdempotencyConflictError && err.statusCode === 409,
    );

    // 3. Completed request reused by a DIFFERENT user in their own conversation -> 409 Conflict
    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userB,
          conversationId: convB1,
          userText: "Original message",
          requestId: completedReqId,
          completeFn,
        }),
      (err: unknown) => err instanceof IdempotencyConflictError && err.statusCode === 409,
    );
    assert.equal(groqCalls, 1, "Mismatched retries must never invoke Groq");
    assert.equal(messages.length, 2);

    // 4. Failed request reused with DIFFERENT message text -> 409 Conflict (must NOT reclaim)
    const failedReqId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee2";
    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userA,
          conversationId: convA1,
          userText: "First failed message",
          requestId: failedReqId,
          completeFn: async () => {
            throw new Error("Groq temporary error");
          },
        }),
      /Groq temporary error/,
    );

    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userA,
          conversationId: convA1,
          userText: "Different text on failed requestId",
          requestId: failedReqId,
          completeFn,
        }),
      (err: unknown) => err instanceof IdempotencyConflictError && err.statusCode === 409,
    );
    assert.equal(groqCalls, 1);

    // 5. Pending (in-flight) request reused concurrently with DIFFERENT text -> 409 Conflict
    const pendingReqId = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeee3";
    const inflight = executeIdempotentChatTurn({
      store,
      userId: userA,
      conversationId: convA1,
      userText: "In-flight original message",
      requestId: pendingReqId,
      completeFn: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { content: "In-flight reply", model: "openai/gpt-oss-20b" };
      },
      pollIntervalMs: 10,
    });

    await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userA,
          conversationId: convA1,
          userText: "Tampered concurrent message",
          requestId: pendingReqId,
          completeFn,
          pollIntervalMs: 10,
        }),
      (err: unknown) => err instanceof IdempotencyConflictError && err.statusCode === 409,
    );

    const inflightResult = await inflight;
    assert.equal(inflightResult.reply, "In-flight reply");
  });

  it("rejects legacy NULL-hash pending and failed rows safely without polling or reclaiming", async () => {
    const { store, conversations, chatRequests } = createMockRlsStore();
    const userA = "11111111-1111-1111-1111-111111111111";
    const convA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

    conversations.set(convA, {
      id: convA,
      user_id: userA,
      mode: "companion",
      robot: "aria",
      category: "Stress & Anxiety",
      subcategory: null,
      tone: "Supportive",
    });

    let groqCalls = 0;
    const completeFn = async () => {
      groqCalls += 1;
      return { content: "should never run", model: "openai/gpt-oss-20b" };
    };

    // 1. Legacy NULL-hash PENDING row (no persisted user message) + different message -> 409 immediately
    const nullPendingReqId = "ffffffff-ffff-ffff-ffff-fffffffffff1";
    chatRequests.set(nullPendingReqId, {
      request_id: nullPendingReqId,
      conversation_id: convA,
      user_id: userA,
      request_hash: null,
      status: "pending",
      user_message_id: null,
      assistant_message_id: null,
      reply: null,
      model: null,
      error_message: null,
      updated_at: new Date().toISOString(),
    });

    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userA,
          conversationId: convA,
          userText: "Different message on pending NULL-hash row",
          requestId: nullPendingReqId,
          completeFn,
          pollIntervalMs: 10,
          maxPollAttempts: 2,
        }),
      (err: unknown) => err instanceof IdempotencyConflictError && err.statusCode === 409,
    );
    assert.equal(chatRequests.get(nullPendingReqId)?.request_hash, null);

    // 2. Legacy NULL-hash FAILED row + different message -> 409 safely (must NOT reclaim)
    const nullFailedReqId = "ffffffff-ffff-ffff-ffff-fffffffffff2";
    chatRequests.set(nullFailedReqId, {
      request_id: nullFailedReqId,
      conversation_id: convA,
      user_id: userA,
      request_hash: null,
      status: "failed",
      user_message_id: null,
      assistant_message_id: null,
      reply: null,
      model: null,
      error_message: "Prior failure",
      updated_at: new Date(Date.now() - 120_000).toISOString(),
    });

    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userA,
          conversationId: convA,
          userText: "Different message on failed NULL-hash row",
          requestId: nullFailedReqId,
          completeFn,
        }),
      (err: unknown) => err instanceof IdempotencyConflictError && err.statusCode === 409,
    );
    assert.equal(chatRequests.get(nullFailedReqId)?.status, "failed");
    assert.equal(chatRequests.get(nullFailedReqId)?.request_hash, null);
    assert.equal(groqCalls, 0);
  });

  it("verifies legacy NULL-hash completed row against original persisted user message and atomically backfills request_hash", async () => {
    const { store, conversations, messages, chatRequests } = createMockRlsStore();
    const userA = "11111111-1111-1111-1111-111111111111";
    const convA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const legacyReqId = "ffffffff-ffff-ffff-ffff-fffffffffff3";
    const userMsgId = "11111111-2222-3333-4444-555555555551";
    const assistantMsgId = "11111111-2222-3333-4444-555555555552";

    conversations.set(convA, {
      id: convA,
      user_id: userA,
      mode: "companion",
      robot: "aria",
      category: "Motivation",
      subcategory: null,
      tone: "Friendly",
    });

    messages.push(
      {
        id: userMsgId,
        conversation_id: convA,
        user_id: userA,
        role: "user",
        content: "My exact legacy message",
        created_at: new Date().toISOString(),
        client_request_id: legacyReqId,
      },
      {
        id: assistantMsgId,
        conversation_id: convA,
        user_id: userA,
        role: "assistant",
        content: "Legacy saved reply",
        created_at: new Date().toISOString(),
        client_request_id: legacyReqId,
      },
    );

    chatRequests.set(legacyReqId, {
      request_id: legacyReqId,
      conversation_id: convA,
      user_id: userA,
      request_hash: null,
      status: "completed",
      user_message_id: userMsgId,
      assistant_message_id: assistantMsgId,
      reply: "Legacy saved reply",
      model: "openai/gpt-oss-20b",
      error_message: null,
      updated_at: new Date().toISOString(),
    });

    let groqCalls = 0;
    const completeFn = async () => {
      groqCalls += 1;
      return { content: "should never run", model: "openai/gpt-oss-20b" };
    };

    // Different payload on legacy row is rejected BEFORE any backfill
    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store,
          userId: userA,
          conversationId: convA,
          userText: "Wrong message text",
          requestId: legacyReqId,
          completeFn,
        }),
      (err: unknown) => err instanceof IdempotencyConflictError && err.statusCode === 409,
    );
    assert.equal(chatRequests.get(legacyReqId)?.request_hash, null);

    // Exact original payload verifies against stored user message, atomically backfills hash, and returns cached reply
    const result = await executeIdempotentChatTurn({
      store,
      userId: userA,
      conversationId: convA,
      userText: "My exact legacy message",
      requestId: legacyReqId,
      completeFn,
    });
    const expectedHash = computeRequestPayloadHash(userA, convA, "My exact legacy message");
    assert.equal(result.deduplicated, true);
    assert.equal(result.reply, "Legacy saved reply");
    assert.equal(chatRequests.get(legacyReqId)?.request_hash, expectedHash);
    assert.equal(groqCalls, 0);
  });

  it("fails closed with HTTP 503 when chat_requests table or request_hash column is missing", async () => {
    const userA = "11111111-1111-1111-1111-111111111111";
    const convA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

    function createMissingSchemaSupabase(schemaError: { code: string; message: string }) {
      const fake = {
        from(table: string) {
          if (table === "conversations") {
            return {
              select() {
                return {
                  eq() {
                    return {
                      eq() {
                        return {
                          async maybeSingle() {
                            return {
                              data: {
                                id: convA,
                                mode: "companion",
                                robot: "aria",
                                category: "Motivation",
                                subcategory: null,
                                tone: "Friendly",
                              },
                              error: null,
                            };
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          }
          if (table === "chat_requests") {
            return {
              async insert() {
                return { data: null, error: schemaError };
              },
            };
          }
          throw new Error(`Unexpected table access: ${table}`);
        },
      };
      return fake as unknown as SupabaseClient<Database>;
    }

    let groqCalls = 0;
    const completeFn = async () => {
      groqCalls += 1;
      return { content: "should never run", model: "openai/gpt-oss-20b" };
    };

    // Missing request_hash column (Postgres 42703)
    const missingColStore = createSupabaseChatTurnStore(
      createMissingSchemaSupabase({
        code: "42703",
        message: 'column "request_hash" of relation "chat_requests" does not exist',
      }),
    );
    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store: missingColStore,
          userId: userA,
          conversationId: convA,
          userText: "Hello",
          requestId: crypto.randomUUID(),
          completeFn,
        }),
      (err: unknown) => err instanceof IdempotencySchemaUnavailableError && err.statusCode === 503,
    );

    // Missing chat_requests table (Postgres 42P01)
    const missingTableStore = createSupabaseChatTurnStore(
      createMissingSchemaSupabase({
        code: "42P01",
        message: 'relation "public.chat_requests" does not exist',
      }),
    );
    await assert.rejects(
      () =>
        executeIdempotentChatTurn({
          store: missingTableStore,
          userId: userA,
          conversationId: convA,
          userText: "Hello",
          requestId: crypto.randomUUID(),
          completeFn,
        }),
      (err: unknown) => err instanceof IdempotencySchemaUnavailableError && err.statusCode === 503,
    );
    assert.equal(groqCalls, 0);
  });
});

describe("5 & 6. Voice playback rejection, SpeechSynthesis fallback, cancellation & cleanup", () => {
  function createMockSynth() {
    const spoken: string[] = [];
    let cancelled = 0;
    const synth: SpeechSynthesisLike = {
      cancel() {
        cancelled += 1;
      },
      getVoices() {
        return [];
      },
      speak(u) {
        spoken.push(u.text);
        setTimeout(() => u.onend?.(new Event("end") as SpeechSynthesisEvent), 5);
      },
    };
    return {
      synth,
      spoken,
      getCancelled: () => cancelled,
      createUtterance: (text: string) =>
        ({
          text,
          rate: 1,
          pitch: 1,
          onend: null,
          onerror: null,
        }) as unknown as SpeechSynthesisUtterance,
    };
  }

  it("falls back to SpeechSynthesis and revokes object URL when audio.play() rejects (autoplay blocked)", async () => {
    const mockSynth = createMockSynth();
    const revoked: string[] = [];

    const player = createVoicePlayerCore("aria", {
      getAuthToken: async () => "jwt_token",
      fetchImpl: async () => new Response(new Blob(["fake-mp3"]), { status: 200 }),
      createObjectURL: () => "blob:mock-autoplay-1",
      revokeObjectURL: (url) => revoked.push(url),
      speechSynthesis: mockSynth.synth,
      createUtterance: mockSynth.createUtterance,
      createAudio: () => ({
        crossOrigin: null,
        src: "",
        onended: null,
        onerror: null,
        pause() {},
        play: () =>
          Promise.reject(Object.assign(new Error("Autoplay blocked"), { name: "NotAllowedError" })),
      }),
    });

    await player.play("Hello from ARIA");

    assert.deepEqual(mockSynth.spoken, ["Hello from ARIA"]);
    assert.deepEqual(revoked, ["blob:mock-autoplay-1"]);
  });

  it("falls back to SpeechSynthesis when audio element emits onerror (decode/playback failure)", async () => {
    const mockSynth = createMockSynth();
    const revoked: string[] = [];

    const player = createVoicePlayerCore("leo", {
      getAuthToken: async () => "jwt_token",
      fetchImpl: async () => new Response(new Blob(["corrupt-mp3"]), { status: 200 }),
      createObjectURL: () => "blob:mock-corrupt-2",
      revokeObjectURL: (url) => revoked.push(url),
      speechSynthesis: mockSynth.synth,
      createUtterance: mockSynth.createUtterance,
      createAudio: () => {
        const el: AudioElementLike = {
          crossOrigin: null,
          src: "",
          onended: null,
          onerror: null,
          pause() {},
          play: () => {
            setTimeout(() => el.onerror?.(new Error("MEDIA_ERR_DECODE")), 5);
            return Promise.resolve();
          },
        };
        return el;
      },
    });

    await player.play("Hello from LEO");

    assert.deepEqual(mockSynth.spoken, ["Hello from LEO"]);
    assert.deepEqual(revoked, ["blob:mock-corrupt-2"]);
  });

  it("resolves pending play() on cancel() without triggering fallback and prevents simultaneous duplicate playback", async () => {
    const mockSynth = createMockSynth();
    const revoked: string[] = [];
    let pausedCount = 0;
    let urlCounter = 0;

    const player = createVoicePlayerCore("aria", {
      getAuthToken: async () => "jwt_token",
      fetchImpl: async () => new Response(new Blob(["mp3"]), { status: 200 }),
      createObjectURL: () => `blob:mock-${++urlCounter}`,
      revokeObjectURL: (url) => revoked.push(url),
      speechSynthesis: mockSynth.synth,
      createUtterance: mockSynth.createUtterance,
      createAudio: () => {
        const el: AudioElementLike = {
          crossOrigin: null,
          src: "",
          onended: null,
          onerror: null,
          pause() {
            pausedCount += 1;
          },
          play: () => new Promise<void>(() => {}), // stays playing until cancelled
        };
        return el;
      },
    });

    const firstPlay = player.play("First utterance");
    await new Promise((r) => setTimeout(r, 15));
    // Starting a second play must cancel and pause the first cleanly
    const secondPlay = player.play("Second utterance");
    await firstPlay; // first promise must resolve immediately when superseded

    await new Promise((r) => setTimeout(r, 15));
    player.cancel();
    await secondPlay; // second promise must resolve immediately on cancel

    assert.equal(mockSynth.spoken.length, 0, "Cancelled audio must not trigger fallback speech");
    assert.ok(pausedCount >= 2);
    assert.deepEqual(revoked, ["blob:mock-1", "blob:mock-2"]);
  });
});

describe("7. OAuth error callback parameters & redirect sanitization", () => {
  it("recognizes code, access_token, refresh_token, error, and error_description in query and hash", () => {
    assert.equal(hasAuthCallbackParams("?code=abc", ""), true);
    assert.equal(hasAuthCallbackParams("", "#access_token=tok"), true);
    assert.equal(hasAuthCallbackParams("", "#refresh_token=ref"), true);
    assert.equal(hasAuthCallbackParams("?error=access_denied", ""), true);
    assert.equal(hasAuthCallbackParams("?error_description=User+denied", ""), true);
    assert.equal(
      hasAuthCallbackParams("", "#error=server_error&error_description=OAuth+failed"),
      true,
    );
    assert.equal(hasAuthCallbackParams("?redirect=/profile", ""), false);
  });

  it("extracts and formats OAuth cancellation and provider errors cleanly", () => {
    const cancelled = extractAuthUrlError(
      "?error=access_denied&error_description=User+cancelled+login",
      "",
    );
    assert.equal(cancelled, "User cancelled login");
    assert.match(formatAuthError(cancelled), /cancelled/i);

    const providerErr = extractAuthUrlError("", "#error=server_error");
    assert.equal(providerErr, "server error");
    assert.equal(sanitizeRedirectPath("/profile?error=access_denied&code=123"), "/profile");
    assert.equal(sanitizeRedirectPath("//evil.com/steal"), "/home");
  });
});

describe("9. ElevenLabs TTS auth, Flash v2.5 model, validation, rate limits & Keepalive CRON_SECRET", () => {
  const originalElevenKey = process.env.ELEVENLABS_API_KEY;
  const originalElevenModel = process.env.ELEVENLABS_MODEL;

  beforeEach(() => {
    clearRateLimits();
    process.env.ELEVENLABS_API_KEY = "el_test_key";
    delete process.env.ELEVENLABS_MODEL;
  });

  afterEach(() => {
    clearRateLimits();
    if (originalElevenKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = originalElevenKey;
    if (originalElevenModel === undefined) delete process.env.ELEVENLABS_MODEL;
    else process.env.ELEVENLABS_MODEL = originalElevenModel;
  });

  it("rejects unauthenticated TTS calls with 401 and invalid payloads with 400 / 413", async () => {
    const unauthRes = await handleTtsPost(
      new Request("http://localhost/api/elevenlabs/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello", robot: "aria" }),
      }),
      { verifyUser: async () => null },
    );
    assert.equal(unauthRes.status, 401);

    const invalidJsonRes = await handleTtsPost(
      new Request("http://localhost/api/elevenlabs/tts", {
        method: "POST",
        body: "{bad json",
      }),
      { verifyUser: async () => "user-1" },
    );
    assert.equal(invalidJsonRes.status, 400);

    const emptyTextRes = await handleTtsPost(
      new Request("http://localhost/api/elevenlabs/tts", {
        method: "POST",
        body: JSON.stringify({ text: "   ", robot: "aria" }),
      }),
      { verifyUser: async () => "user-1" },
    );
    assert.equal(emptyTextRes.status, 400);

    const invalidRobotRes = await handleTtsPost(
      new Request("http://localhost/api/elevenlabs/tts", {
        method: "POST",
        body: JSON.stringify({ text: "hi", robot: "unknown_bot" }),
      }),
      { verifyUser: async () => "user-1" },
    );
    assert.equal(invalidRobotRes.status, 400);

    const tooLongTextRes = await handleTtsPost(
      new Request("http://localhost/api/elevenlabs/tts", {
        method: "POST",
        body: JSON.stringify({ text: "a".repeat(MAX_TTS_TEXT_CHARS + 1), robot: "aria" }),
      }),
      { verifyUser: async () => "user-1" },
    );
    assert.equal(tooLongTextRes.status, 400);

    const oversizedBodyRes = await handleTtsPost(
      new Request("http://localhost/api/elevenlabs/tts", {
        method: "POST",
        body: JSON.stringify({ text: "a".repeat(20_000), robot: "aria" }),
      }),
      { verifyUser: async () => "user-1" },
    );
    assert.equal(oversizedBodyRes.status, 413);
  });

  it("calls ElevenLabs with eleven_flash_v2_5 and preserved ARIA/LEO voice IDs", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const res = await handleTtsPost(
      new Request("http://localhost/api/elevenlabs/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer valid" },
        body: JSON.stringify({ text: "Hello there!", robot: "leo" }),
      }),
      {
        verifyUser: async () => "user-tts-ok",
        fetchImpl: async (url, init) => {
          capturedUrl = String(url);
          capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "Content-Type": "audio/mpeg" },
          });
        },
      },
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Content-Type"), "audio/mpeg");
    assert.ok(capturedUrl.includes(ELEVENLABS_VOICES.leo));
    assert.equal(capturedBody.model_id, DEFAULT_ELEVENLABS_MODEL);
    assert.equal(capturedBody.model_id, "eleven_flash_v2_5");
  });

  it("enforces per-user rate limits on chat and TTS", async () => {
    for (let i = 0; i < 20; i++) {
      assert.equal(enforceChatRateLimit("rate-user", 1_000_000 + i).allowed, true);
    }
    const blocked = enforceChatRateLimit("rate-user", 1_000_050);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSec >= 1);

    // Exhaust TTS per-minute limit (30)
    for (let i = 0; i < 30; i++) {
      const ok = await handleTtsPost(
        new Request("http://localhost/api/elevenlabs/tts", {
          method: "POST",
          body: JSON.stringify({ text: "hi", robot: "aria" }),
        }),
        {
          verifyUser: async () => "tts-burst-user",
          fetchImpl: async () => new Response(new Uint8Array([1]), { status: 200 }),
        },
      );
      assert.equal(ok.status, 200);
    }
    const limited = await handleTtsPost(
      new Request("http://localhost/api/elevenlabs/tts", {
        method: "POST",
        body: JSON.stringify({ text: "hi", robot: "aria" }),
      }),
      {
        verifyUser: async () => "tts-burst-user",
        fetchImpl: async () => new Response(new Uint8Array([1]), { status: 200 }),
      },
    );
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("Retry-After")) >= 1);
  });

  it("requires CRON_SECRET on /api/keepalive in production and allows safe local dev", async () => {
    const pingDb = async () => ({ error: null });

    // Production without CRON_SECRET -> 503 misconfigured
    const missingInProd = await handleKeepaliveGet(new Request("http://localhost/api/keepalive"), {
      pingDb,
      env: { NODE_ENV: "production" },
    });
    assert.equal(missingInProd.status, 503);

    // Production with wrong token -> 401 unauthorized
    const badToken = await handleKeepaliveGet(
      new Request("http://localhost/api/keepalive", {
        headers: { Authorization: "Bearer wrong-secret" },
      }),
      {
        pingDb,
        env: { NODE_ENV: "production", CRON_SECRET: "super-secret-value" },
      },
    );
    assert.equal(badToken.status, 401);

    // Production with matching Bearer CRON_SECRET -> 200 ok
    const validProd = await handleKeepaliveGet(
      new Request("http://localhost/api/keepalive", {
        headers: { Authorization: "Bearer super-secret-value" },
      }),
      {
        pingDb,
        env: { NODE_ENV: "production", CRON_SECRET: "super-secret-value" },
      },
    );
    assert.equal(validProd.status, 200);

    // Local development without CRON_SECRET -> 200 ok
    const localDev = await handleKeepaliveGet(new Request("http://localhost/api/keepalive"), {
      pingDb,
      env: { NODE_ENV: "development" },
    });
    assert.equal(localDev.status, 200);
  });
});
