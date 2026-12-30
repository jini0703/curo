import crypto from "node:crypto";
import process from "node:process";

function timingSafeBearerEqual(authHeader: string | null, secret: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length);
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(secret, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export type KeepaliveDeps = {
  pingDb: () => Promise<{ error: { message: string } | null }>;
  env?: NodeJS.ProcessEnv;
};

export async function handleKeepaliveGet(request: Request, deps: KeepaliveDeps): Promise<Response> {
  const env = deps.env ?? process.env;
  const isProd = env.NODE_ENV === "production" || env.VERCEL === "1";
  const cronSecret = env.CRON_SECRET?.trim() || "";

  if (isProd && !cronSecret) {
    console.error("[Keepalive] CRON_SECRET is required in production.");
    return new Response(JSON.stringify({ status: "misconfigured" }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  if (cronSecret) {
    if (!timingSafeBearerEqual(request.headers.get("authorization"), cronSecret)) {
      return new Response(JSON.stringify({ status: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
  } else {
    console.warn(
      "[Keepalive] Allowing unauthenticated request in local development (CRON_SECRET unset).",
    );
  }

  try {
    const { error } = await deps.pingDb();

    if (error) {
      console.error("[Keepalive] Supabase ping failed:", error.message);
      return new Response(JSON.stringify({ status: "error" }), {
        status: 500,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    return new Response(
      JSON.stringify({
        status: "ok",
        message: "Supabase pinged successfully.",
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      },
    );
  } catch (err) {
    console.error(
      "[Keepalive] unexpected error:",
      err instanceof Error ? err.message : String(err),
    );
    return new Response(JSON.stringify({ status: "error" }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
}
