import process from "node:process";

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";

/**
 * Official Groq production replacement for decommissioned `llama-3.1-8b-instant`
 * (deprecated/shut down for free & developer tiers on 2026-08-16).
 * Override at runtime via server-side `GROQ_MODEL` env var in Vercel / `.env`.
 */
export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-20b";

/**
 * Stable Groq Production chat models available across Free, Developer, and Enterprise tiers.
 */
export const PRODUCTION_CHAT_MODELS = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"] as const;

/**
 * Legacy Groq Production models shut down on 2026-08-16 for Free/Developer tiers,
 * retained only for Enterprise committed-spend contracts. Selected only if `/models`
 * reports them active on the configured Groq account.
 */
export const ENTERPRISE_LEGACY_CHAT_MODELS = [
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
] as const;

/**
 * Preview models (evaluation tier, subject to change or short-notice removal).
 * Only used as a last-resort fallback if no Production model is available on the account.
 */
export const PREVIEW_FALLBACK_CHAT_MODELS = ["qwen/qwen3.8-27b"] as const;

export const PREFERRED_CHAT_MODELS = [
  ...PRODUCTION_CHAT_MODELS,
  ...ENTERPRISE_LEGACY_CHAT_MODELS,
  ...PREVIEW_FALLBACK_CHAT_MODELS,
] as const;

const NON_CHAT_MODEL_PATTERNS = [
  /whisper/i,
  /\btts\b/i,
  /playai/i,
  /orpheus/i,
  /guard/i,
  /moderation/i,
  /embed/i,
  /rerank/i,
];

export type GroqErrorCode =
  | "missing_key"
  | "unauthorized"
  | "forbidden"
  | "model_not_found"
  | "rate_limited"
  | "timeout"
  | "upstream_error"
  | "invalid_response"
  | "network_error";

export class GroqServiceError extends Error {
  readonly code: GroqErrorCode;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    code: GroqErrorCode,
    message: string,
    opts?: { status?: number; retryable?: boolean },
  ) {
    super(message);
    this.name = "GroqServiceError";
    this.code = code;
    this.status = opts?.status;
    this.retryable = opts?.retryable ?? false;
  }
}

export type GroqChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type GroqCompletionOptions = {
  messages: GroqChatMessage[];
  temperature?: number;
  maxCompletionTokens?: number;
  reasoningEffort?: "low" | "medium" | "high";
  responseFormatJson?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type GroqCompletionResult = {
  content: string;
  model: string;
};

const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;
let cachedResolvedModel: { model: string; expiresAt: number; configuredModel: string } | null =
  null;
let cachedAvailableModels: { ids: string[]; expiresAt: number } | null = null;

export function clearGroqModelCache() {
  cachedResolvedModel = null;
  cachedAvailableModels = null;
}

export function getGroqConfig() {
  const apiKey = process.env.GROQ_API_KEY?.trim() || "";
  const configuredModel = process.env.GROQ_MODEL?.trim() || "";
  return {
    apiKey,
    configuredModel,
    model: configuredModel || DEFAULT_GROQ_MODEL,
  };
}

export function isChatCompletionModel(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  return !NON_CHAT_MODEL_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function selectBestAvailableModel(
  availableIds: string[],
  excludeModel?: string,
): string | null {
  const candidates = availableIds.filter((id) => isChatCompletionModel(id) && id !== excludeModel);
  if (candidates.length === 0) return null;

  for (const preferred of PREFERRED_CHAT_MODELS) {
    if (candidates.includes(preferred)) {
      return preferred;
    }
  }
  return candidates[0];
}

export function sanitizeModelOutput(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

export function parseJsonFromModelOutput<T = Record<string, unknown>>(raw: string): T | null {
  const cleaned = sanitizeModelOutput(raw)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  if (!cleaned) return null;

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) return null;
    try {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
    } catch {
      return null;
    }
  }
}

function isReasoningGptOssModel(model: string): boolean {
  return /^openai\/gpt-oss/i.test(model);
}

type GroqErrorPayload = {
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
};

function parseGroqErrorBody(rawText: string): { code: string; message: string } {
  try {
    const parsed = JSON.parse(rawText) as GroqErrorPayload;
    return {
      code: parsed?.error?.code ?? "",
      message: parsed?.error?.message ?? rawText,
    };
  } catch {
    return { code: "", message: rawText };
  }
}

function isModelUnavailableError(status: number, code: string, message: string): boolean {
  return (
    status === 404 ||
    code === "model_not_found" ||
    code === "model_decommissioned" ||
    /model.*(?:does not exist|not found|decommissioned|not have access)/i.test(message)
  );
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new GroqServiceError(
        "timeout",
        "The AI companion took too long to respond. Please try again.",
        { retryable: true },
      );
    }
    throw new GroqServiceError(
      "network_error",
      "Could not reach the AI service. Please check your connection and try again.",
      { retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchAvailableGroqModels(
  apiKey: string,
  opts?: { timeoutMs?: number; fetchImpl?: typeof fetch; forceRefresh?: boolean },
): Promise<string[]> {
  const now = Date.now();
  if (!opts?.forceRefresh && cachedAvailableModels && cachedAvailableModels.expiresAt > now) {
    return cachedAvailableModels.ids;
  }

  const fetchImpl = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? 12_000;

  const res = await fetchWithTimeout(
    `${GROQ_BASE_URL}/models`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    },
    timeoutMs,
    fetchImpl,
  );

  if (!res.ok) {
    if (res.status === 401) {
      throw new GroqServiceError(
        "unauthorized",
        "AI service authentication failed. Please check the server GROQ_API_KEY configuration.",
        { status: 401, retryable: false },
      );
    }
    return [];
  }

  const json = (await res.json().catch(() => null)) as {
    data?: Array<{ id?: string; active?: boolean }>;
  } | null;

  const ids = (json?.data ?? [])
    .filter((m) => typeof m.id === "string" && m.active !== false)
    .map((m) => m.id as string)
    .filter(isChatCompletionModel);

  cachedAvailableModels = { ids, expiresAt: now + MODEL_CACHE_TTL_MS };
  return ids;
}

async function callGroqCompletions(
  apiKey: string,
  model: string,
  options: GroqCompletionOptions,
  useJsonFormat: boolean,
): Promise<
  { ok: true; content: string } | { ok: false; status: number; code: string; message: string }
> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 25_000;

  const payload: Record<string, unknown> = {
    model,
    messages: options.messages,
    temperature: options.temperature ?? 0.75,
    max_completion_tokens: options.maxCompletionTokens ?? 1024,
  };

  if (isReasoningGptOssModel(model)) {
    payload.reasoning_effort = options.reasoningEffort ?? "low";
  }

  if (useJsonFormat) {
    payload.response_format = { type: "json_object" };
  }

  const res = await fetchWithTimeout(
    `${GROQ_BASE_URL}/chat/completions`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    },
    timeoutMs,
    fetchImpl,
  );

  if (!res.ok) {
    const rawText = await res.text().catch(() => "");
    const { code, message } = parseGroqErrorBody(rawText);
    return { ok: false, status: res.status, code, message };
  }

  const json = (await res.json().catch(() => null)) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  } | null;

  const rawContent = json?.choices?.[0]?.message?.content;
  const content = typeof rawContent === "string" ? sanitizeModelOutput(rawContent) : "";

  if (!content) {
    throw new GroqServiceError(
      "invalid_response",
      "The AI companion returned an empty response. Please try again.",
      { retryable: true },
    );
  }

  return { ok: true, content };
}

function mapGroqFailure(
  status: number,
  code: string,
  message: string,
  model: string,
): GroqServiceError {
  if (status === 401) {
    return new GroqServiceError(
      "unauthorized",
      "AI service authentication failed. Please check the server GROQ_API_KEY configuration.",
      { status, retryable: false },
    );
  }
  if (status === 403) {
    return new GroqServiceError(
      "forbidden",
      "AI service access was denied for this API key or workspace.",
      { status, retryable: false },
    );
  }
  if (isModelUnavailableError(status, code, message)) {
    return new GroqServiceError(
      "model_not_found",
      `The configured AI model (${model}) is unavailable for this Groq account. Update GROQ_MODEL in your server environment variables.`,
      { status, retryable: false },
    );
  }
  if (status === 429) {
    return new GroqServiceError(
      "rate_limited",
      "The AI companion is busy right now (rate limit reached). Please wait a few seconds and retry.",
      { status, retryable: true },
    );
  }
  if (status >= 500) {
    return new GroqServiceError(
      "upstream_error",
      "The AI service is temporarily experiencing issues. Please retry in a moment.",
      { status, retryable: true },
    );
  }
  return new GroqServiceError(
    "upstream_error",
    "The AI companion couldn't process that request. Please try again.",
    { status, retryable: status >= 500 || status === 408 },
  );
}

export async function createGroqChatCompletion(
  options: GroqCompletionOptions,
): Promise<GroqCompletionResult> {
  const { apiKey, configuredModel, model: defaultModel } = getGroqConfig();

  if (!apiKey) {
    console.error("[Groq] GROQ_API_KEY is not configured in server environment.");
    throw new GroqServiceError(
      "missing_key",
      "AI chat is not configured on the server yet (missing GROQ_API_KEY).",
      { retryable: false },
    );
  }

  const now = Date.now();
  let activeModel = defaultModel;
  if (
    cachedResolvedModel &&
    cachedResolvedModel.expiresAt > now &&
    cachedResolvedModel.configuredModel === configuredModel
  ) {
    activeModel = cachedResolvedModel.model;
  }

  let result = await callGroqCompletions(
    apiKey,
    activeModel,
    options,
    Boolean(options.responseFormatJson),
  );

  // If JSON response_format was rejected with 400 by a custom model, retry once without it.
  if (
    !result.ok &&
    result.status === 400 &&
    options.responseFormatJson &&
    /response_format|json/i.test(result.message)
  ) {
    result = await callGroqCompletions(apiKey, activeModel, options, false);
  }

  // If the model is unavailable/deprecated on this Groq account, query `/openai/v1/models`
  // to discover an actually available chat model and retry seamlessly.
  if (!result.ok && isModelUnavailableError(result.status, result.code, result.message)) {
    console.warn(
      `[Groq] Model "${activeModel}" returned ${result.status} (${result.code || "model_not_found"}). Querying account models for a supported fallback.`,
    );
    const availableIds = await fetchAvailableGroqModels(apiKey, {
      fetchImpl: options.fetchImpl,
      forceRefresh: true,
    });
    const fallbackModel = selectBestAvailableModel(availableIds, activeModel);

    if (fallbackModel) {
      cachedResolvedModel = {
        model: fallbackModel,
        expiresAt: Date.now() + MODEL_CACHE_TTL_MS,
        configuredModel,
      };
      activeModel = fallbackModel;
      result = await callGroqCompletions(
        apiKey,
        activeModel,
        options,
        Boolean(options.responseFormatJson),
      );
      if (
        !result.ok &&
        result.status === 400 &&
        options.responseFormatJson &&
        /response_format|json/i.test(result.message)
      ) {
        result = await callGroqCompletions(apiKey, activeModel, options, false);
      }
    }
  }

  if (!result.ok) {
    console.error(
      `[Groq] Completion failed (${result.status}, ${result.code}): ${result.message.slice(0, 200)}`,
    );
    throw mapGroqFailure(result.status, result.code, result.message, activeModel);
  }

  return {
    content: result.content,
    model: activeModel,
  };
}
