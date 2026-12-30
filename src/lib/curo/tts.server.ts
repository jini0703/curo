import process from "node:process";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { enforceTtsRateLimit } from "./rate-limit.server.ts";

/**
 * Official ElevenLabs production replacement for deprecated `eleven_turbo_v2_5`.
 * Override at runtime via optional server-side `ELEVENLABS_MODEL` env var.
 */
export const DEFAULT_ELEVENLABS_MODEL = "eleven_flash_v2_5";
export const MAX_TTS_BODY_BYTES = 16 * 1024;
export const MAX_TTS_TEXT_CHARS = 2000;
export const TTS_TIMEOUT_MS = 15_000;

export const ELEVENLABS_VOICES: Record<"aria" | "leo", string> = {
  aria: "EXAVITQu4vr4xnSDxMaL", // Sarah — warm female
  leo: "JBFqnCBsd6RMkjVDRZzb", // George — calm male
};

async function defaultVerifyBearerUser(request: Request): Promise<string | null> {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!supabaseUrl || !supabaseKey) return null;

  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice("Bearer ".length).trim();
  if (!token) return null;

  const supabase = createClient<Database>(supabaseUrl, supabaseKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await supabase.auth.getClaims(token);
  if (error || !data?.claims?.sub) return null;
  return data.claims.sub;
}

export type TtsHandlerDeps = {
  verifyUser?: (request: Request) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

export async function handleTtsPost(
  request: Request,
  deps: TtsHandlerDeps = {},
): Promise<Response> {
  const verifyUser = deps.verifyUser ?? defaultVerifyBearerUser;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? TTS_TIMEOUT_MS;

  const userId = await verifyUser(request);
  if (!userId) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_TTS_BODY_BYTES) {
      return new Response(JSON.stringify({ error: "Request body too large" }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return new Response(JSON.stringify({ error: "Could not read request body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (Buffer.byteLength(rawBody, "utf8") > MAX_TTS_BODY_BYTES) {
    return new Response(JSON.stringify({ error: "Request body too large" }), {
      status: 413,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body: { text?: unknown; robot?: unknown };
  try {
    body = JSON.parse(rawBody) as { text?: unknown; robot?: unknown };
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (typeof body.text !== "string") {
    return new Response(JSON.stringify({ error: "Missing text" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const text = body.text.trim();
  if (!text) {
    return new Response(JSON.stringify({ error: "Missing text" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (text.length > MAX_TTS_TEXT_CHARS) {
    return new Response(
      JSON.stringify({ error: `Text exceeds maximum length of ${MAX_TTS_TEXT_CHARS} characters` }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  if (body.robot !== undefined && body.robot !== "aria" && body.robot !== "leo") {
    return new Response(JSON.stringify({ error: "Invalid robot voice" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const rate = enforceTtsRateLimit(userId, text.length);
  if (!rate.allowed) {
    return new Response(
      JSON.stringify({ error: "Voice rate limit exceeded. Try again shortly." }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(rate.retryAfterSec),
        },
      },
    );
  }

  const apiKey = process.env.ELEVENLABS_API_KEY?.trim();
  if (!apiKey) {
    return new Response(JSON.stringify({ error: "TTS service not configured" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }

  const robot = body.robot === "leo" ? "leo" : "aria";
  const voiceId = ELEVENLABS_VOICES[robot];
  const modelId = process.env.ELEVENLABS_MODEL?.trim() || DEFAULT_ELEVENLABS_MODEL;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const upstream = await fetchImpl(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: {
          "xi-api-key": apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          text,
          model_id: modelId,
          voice_settings: {
            stability: 0.45,
            similarity_boost: 0.8,
            style: 0.35,
            use_speaker_boost: true,
          },
        }),
        signal: controller.signal,
      },
    );

    if (!upstream.ok || !upstream.body) {
      console.error(`[ElevenLabs TTS] upstream error ${upstream.status}`);
      return new Response(JSON.stringify({ error: "Voice synthesis unavailable" }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    const status = err instanceof Error && err.name === "AbortError" ? 504 : 502;
    return new Response(JSON.stringify({ error: "Voice synthesis timed out" }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  } finally {
    clearTimeout(timer);
  }
}
