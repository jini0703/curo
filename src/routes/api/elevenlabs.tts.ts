import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

const VOICES: Record<"aria" | "leo", string> = {
  aria: "EXAVITQu4vr4xnSDxMaL", // Sarah — warm female
  leo: "JBFqnCBsd6RMkjVDRZzb", // George — calm male
};

async function verifyBearerUser(request: Request): Promise<boolean> {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!supabaseUrl || !supabaseKey) return false;

  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const token = authHeader.slice("Bearer ".length).trim();
  if (!token) return false;

  const supabase = createClient<Database>(supabaseUrl, supabaseKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { storage: undefined, persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await supabase.auth.getClaims(token);
  return !error && Boolean(data?.claims?.sub);
}

export const Route = createFileRoute("/api/elevenlabs/tts")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const authorized = await verifyBearerUser(request);
        if (!authorized) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }

        const apiKey = process.env.ELEVENLABS_API_KEY?.trim();
        if (!apiKey) {
          return new Response(JSON.stringify({ error: "TTS service not configured" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }

        let body: { text?: unknown; robot?: unknown };
        try {
          body = (await request.json()) as { text?: unknown; robot?: unknown };
        } catch {
          return new Response(JSON.stringify({ error: "Invalid JSON" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }

        const text = typeof body.text === "string" ? body.text.trim().slice(0, 4000) : "";
        const robot = body.robot === "leo" ? "leo" : "aria";
        if (!text) {
          return new Response(JSON.stringify({ error: "Missing text" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }

        const voiceId = VOICES[robot];
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);

        try {
          const upstream = await fetch(
            `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=mp3_44100_128`,
            {
              method: "POST",
              headers: {
                "xi-api-key": apiKey,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                text,
                model_id: "eleven_turbo_v2_5",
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
      },
    },
  },
});
