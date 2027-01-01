import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { QueryClient } from "@tanstack/react-query";

import {
  clearGroqModelCache,
  createGroqChatCompletion,
  DEFAULT_GROQ_MODEL,
  ENTERPRISE_LEGACY_CHAT_MODELS,
  GroqServiceError,
  isChatCompletionModel,
  parseJsonFromModelOutput,
  PREFERRED_CHAT_MODELS,
  PREVIEW_FALLBACK_CHAT_MODELS,
  PRODUCTION_CHAT_MODELS,
  sanitizeModelOutput,
  selectBestAvailableModel,
} from "../groq.server.ts";
import {
  extractAuthUrlError,
  formatAuthError,
  formatUserAgent,
  hasAuthCallbackParams,
  sanitizeRedirectPath,
} from "../auth-utils.ts";
import { analyzeUserSpeech } from "../speech-stats.ts";
import { openingLine, systemPromptFor } from "../prompts.ts";
import { CONVERSATIONS_QUERY_KEY, invalidateConversationsCache } from "../query-keys.ts";

describe("Groq service (groq.server.ts)", () => {
  const originalKey = process.env.GROQ_API_KEY;
  const originalModel = process.env.GROQ_MODEL;

  beforeEach(() => {
    clearGroqModelCache();
    delete process.env.GROQ_API_KEY;
    delete process.env.GROQ_MODEL;
  });

  afterEach(() => {
    if (originalKey === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = originalKey;
    if (originalModel === undefined) delete process.env.GROQ_MODEL;
    else process.env.GROQ_MODEL = originalModel;
    clearGroqModelCache();
  });

  it("filters out non-chat models (whisper, tts, guard, embed)", () => {
    assert.equal(isChatCompletionModel("openai/gpt-oss-20b"), true);
    assert.equal(isChatCompletionModel("openai/gpt-oss-120b"), true);
    assert.equal(isChatCompletionModel("qwen/qwen3.8-27b"), true);
    assert.equal(isChatCompletionModel("whisper-large-v3"), false);
    assert.equal(isChatCompletionModel("whisper-large-v3-turbo"), false);
    assert.equal(isChatCompletionModel("playai-tts"), false);
    assert.equal(isChatCompletionModel("meta-llama/llama-guard-4-12b"), false);
  });

  it("selects best available chat model and skips failed model", () => {
    const models = ["whisper-large-v3", "openai/gpt-oss-20b", "openai/gpt-oss-120b"];
    assert.equal(selectBestAvailableModel(models), "openai/gpt-oss-20b");
    assert.equal(selectBestAvailableModel(models, "openai/gpt-oss-20b"), "openai/gpt-oss-120b");
    assert.equal(selectBestAvailableModel(["whisper-large-v3", "playai-tts"]), null);
  });

  it("prefers Production models over Enterprise legacy models, and ranks Preview models last", () => {
    assert.deepEqual(
      [...PREFERRED_CHAT_MODELS],
      [
        ...PRODUCTION_CHAT_MODELS,
        ...ENTERPRISE_LEGACY_CHAT_MODELS,
        ...PREVIEW_FALLBACK_CHAT_MODELS,
      ],
    );

    // Production model beats both Enterprise legacy and Preview models
    assert.equal(
      selectBestAvailableModel([
        "qwen/qwen3.8-27b",
        "llama-3.1-8b-instant",
        "llama-3.3-70b-versatile",
        "openai/gpt-oss-120b",
      ]),
      "openai/gpt-oss-120b",
    );

    // Enterprise legacy Production models beat Preview model when no standard Production model is available
    assert.equal(
      selectBestAvailableModel([
        "qwen/qwen3.8-27b",
        "llama-3.1-8b-instant",
        "llama-3.3-70b-versatile",
      ]),
      "llama-3.3-70b-versatile",
    );
    assert.equal(
      selectBestAvailableModel(["qwen/qwen3.8-27b", "llama-3.1-8b-instant"]),
      "llama-3.1-8b-instant",
    );

    // Preview model is selected only as a last-resort fallback when no Production model is available
    assert.equal(
      selectBestAvailableModel([
        "whisper-large-v3",
        "openai/gpt-oss-safeguard-20b",
        "qwen/qwen3.8-27b",
      ]),
      "qwen/qwen3.8-27b",
    );
  });

  it("strips <think> reasoning tags and parses fenced JSON cleanly", () => {
    assert.equal(
      sanitizeModelOutput("<think>internal reasoning</think>\nHi there! How are you?"),
      "Hi there! How are you?",
    );
    const parsed = parseJsonFromModelOutput<{ score: number; summary: string }>(
      '<think>checking...</think>\n```json\n{"score": 88, "summary": "Great energy."}\n```',
    );
    assert.deepEqual(parsed, { score: 88, summary: "Great energy." });
  });

  it("throws missing_key error when GROQ_API_KEY is absent", async () => {
    await assert.rejects(
      () =>
        createGroqChatCompletion({
          messages: [{ role: "user", content: "Hello" }],
        }),
      (err: unknown) =>
        err instanceof GroqServiceError && err.code === "missing_key" && !err.retryable,
    );
  });

  it("uses DEFAULT_GROQ_MODEL and sends reasoning_effort for gpt-oss models", async () => {
    process.env.GROQ_API_KEY = "gsk_test_key";
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Hi! I'm ARIA, glad you're here." } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const result = await createGroqChatCompletion({
      messages: [{ role: "user", content: "Hi" }],
      fetchImpl: mockFetch,
    });

    assert.equal(result.model, DEFAULT_GROQ_MODEL);
    assert.equal(result.content, "Hi! I'm ARIA, glad you're here.");
    assert.equal(capturedBody.model, DEFAULT_GROQ_MODEL);
    assert.equal(capturedBody.reasoning_effort, "low");
  });

  it("discovers available models via /models and retries seamlessly on 404 model_not_found", async () => {
    process.env.GROQ_API_KEY = "gsk_test_key";
    process.env.GROQ_MODEL = "llama-3.1-8b-instant";
    const calls: string[] = [];

    const mockFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      calls.push(`${init?.method ?? "GET"} ${urlStr}`);

      if (urlStr.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "whisper-large-v3", active: true },
              { id: "openai/gpt-oss-20b", active: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
      if (body.model === "llama-3.1-8b-instant") {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "The model `llama-3.1-8b-instant` does not exist or you do not have access to it.",
              type: "invalid_request_error",
              code: "model_not_found",
            },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Recovered with supported model!" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const result = await createGroqChatCompletion({
      messages: [{ role: "user", content: "Hello" }],
      fetchImpl: mockFetch,
    });

    assert.equal(result.model, "openai/gpt-oss-20b");
    assert.equal(result.content, "Recovered with supported model!");
    assert.equal(calls.length, 3);
    assert.ok(calls[1].endsWith("/models"));
  });

  it("maps 401 unauthorized and 429 rate_limited to user-friendly GroqServiceError", async () => {
    process.env.GROQ_API_KEY = "gsk_bad_key";

    const mock401: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: "Invalid API Key" } }), { status: 401 });

    await assert.rejects(
      () =>
        createGroqChatCompletion({
          messages: [{ role: "user", content: "Hello" }],
          fetchImpl: mock401,
        }),
      (err: unknown) =>
        err instanceof GroqServiceError && err.code === "unauthorized" && !err.retryable,
    );

    const mock429: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: "Rate limit" } }), { status: 429 });

    await assert.rejects(
      () =>
        createGroqChatCompletion({
          messages: [{ role: "user", content: "Hello" }],
          fetchImpl: mock429,
        }),
      (err: unknown) =>
        err instanceof GroqServiceError && err.code === "rate_limited" && err.retryable,
    );
  });
});

describe("Auth & redirect utilities (auth-utils.ts)", () => {
  it("sanitizes redirect paths and blocks open redirects", () => {
    assert.equal(sanitizeRedirectPath("/profile"), "/profile");
    assert.equal(sanitizeRedirectPath("/chat/abc-123?tab=1"), "/chat/abc-123?tab=1");
    assert.equal(sanitizeRedirectPath("//evil.com/phish"), "/home");
    assert.equal(sanitizeRedirectPath("https://evil.com"), "/home");
    assert.equal(sanitizeRedirectPath("javascript:alert(1)"), "/home");
    assert.equal(sanitizeRedirectPath("/\\evil.com"), "/home");
    assert.equal(sanitizeRedirectPath("/"), "/home");
    assert.equal(sanitizeRedirectPath("/reset-password"), "/home");
    assert.equal(sanitizeRedirectPath(undefined), "/home");
  });

  it("detects OAuth/recovery callback params and URL errors", () => {
    assert.equal(hasAuthCallbackParams("?code=abc123", ""), true);
    assert.equal(hasAuthCallbackParams("", "#access_token=xyz&type=recovery"), true);
    assert.equal(hasAuthCallbackParams("?redirect=/profile", ""), false);
    assert.equal(
      extractAuthUrlError("", "#error=access_denied&error_description=User+cancelled"),
      "User cancelled",
    );
  });

  it("formats Supabase auth errors into clear user-facing copy", () => {
    assert.match(
      formatAuthError(new Error("Invalid login credentials")),
      /Incorrect email or password/i,
    );
    assert.match(formatAuthError(new Error("Email not confirmed")), /confirm your email/i);
    assert.match(formatAuthError(new Error("User already registered")), /already exists/i);
  });

  it("formats user agent strings cleanly", () => {
    assert.equal(
      formatUserAgent(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
      ),
      "Chrome on Windows",
    );
    assert.equal(formatUserAgent(null), "Unknown device");
  });
});

describe("Speech stats & companion prompts", () => {
  it("computes word count, fillers, and WPM accurately", () => {
    const stats = analyzeUserSpeech(
      ["Um, I like really enjoyed working on this project, you know"],
      30,
    );
    assert.equal(stats.turns, 1);
    assert.equal(stats.wordCount, 11);
    assert.equal(stats.fillerCount, 3);
    assert.equal(stats.wpm, 22);
  });

  it("handles empty user turns without NaN", () => {
    const stats = analyzeUserSpeech([], 0);
    assert.deepEqual(stats, { wordCount: 0, fillerCount: 0, wpm: 0, turns: 0 });
  });

  it("generates distinct personas and greetings for ARIA and LEO", () => {
    const ariaInterview = systemPromptFor({
      mode: "interview",
      robot: "aria",
      category: "Tech",
      subcategory: "Web Development",
      tone: "Friendly",
    });
    const leoCompanion = systemPromptFor({
      mode: "companion",
      robot: "leo",
      category: "Stress & Anxiety",
      subcategory: "Work Anxiety",
      tone: "Chill",
    });
    assert.match(ariaInterview, /You are ARIA/);
    assert.match(ariaInterview, /Tech \/ Web Development/);
    assert.match(leoCompanion, /You are LEO/);
    assert.match(leoCompanion, /emotional companion mode/i);
    assert.match(openingLine("aria", "companion"), /ARIA/);
    assert.match(openingLine("leo", "interview", "Tech"), /LEO/);
  });
});

describe("Setup-to-history conversations query cache invalidation", () => {
  it("refreshes an inactive cached conversations query immediately after session creation", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { staleTime: 60_000, gcTime: 60_000 } },
    });

    const serverConversations = [{ id: "conv-1", title: "Initial Session" }];
    let fetchCount = 0;

    // 1. Simulate visiting /history before /setup, populating the cache.
    const initial = await qc.fetchQuery({
      queryKey: CONVERSATIONS_QUERY_KEY,
      queryFn: async () => {
        fetchCount += 1;
        return { conversations: [...serverConversations] };
      },
    });
    assert.equal(fetchCount, 1);
    assert.equal(initial.conversations.length, 1);

    // 2. Simulate /setup creating a new conversation while /history is unmounted (inactive query).
    serverConversations.unshift({ id: "conv-2", title: "New Setup Session" });
    await invalidateConversationsCache(qc);

    // 3. Cached history data must already include the newly created session without a full reload.
    assert.equal(fetchCount, 2);
    const cached = qc.getQueryData<{ conversations: Array<{ id: string; title: string }> }>(
      CONVERSATIONS_QUERY_KEY,
    );
    assert.deepEqual(
      cached?.conversations.map((c) => c.id),
      ["conv-2", "conv-1"],
    );

    qc.clear();
  });

  it("is a safe no-op when the conversations query has not been loaded yet", async () => {
    const qc = new QueryClient();
    await assert.doesNotReject(() => invalidateConversationsCache(qc));
    assert.equal(qc.getQueryData(CONVERSATIONS_QUERY_KEY), undefined);
    qc.clear();
  });
});
