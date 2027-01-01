/**
 * Best-effort, PER-SERVERLESS-INSTANCE in-memory sliding-window rate limiter.
 *
 * IMPORTANT LIMITATIONS (NOT A GLOBAL PRODUCTION RATE LIMIT):
 * - State lives in a process-local JavaScript Map inside a single warm server/function instance.
 * - Counts are NOT shared across concurrent Vercel serverless instances or regions, and
 *   counters reset whenever an instance cold-starts or recycles.
 * - This provides zero-dependency burst protection on a warm instance (e.g. tight client loops
 *   or repeated clicks), NOT strict global quota enforcement across all production traffic.
 * - To enforce global production rate limits across all instances, replace this backing store
 *   with a shared backend (such as Upstash Redis or a dedicated PostgreSQL rate-limit table)
 *   and test it against that shared store.
 */

type BucketEntry = {
  ts: number;
  cost: number;
};

const buckets = new Map<string, BucketEntry[]>();
const MAX_KEYS = 2000;

export type RateLimitResult = {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
};

export function clearRateLimits() {
  buckets.clear();
}

function pruneIfNeeded(now: number) {
  if (buckets.size <= MAX_KEYS) return;
  const maxAgeMs = 60 * 60 * 1000;
  for (const [key, entries] of buckets.entries()) {
    const fresh = entries.filter((e) => now - e.ts < maxAgeMs);
    if (fresh.length === 0) {
      buckets.delete(key);
    } else {
      buckets.set(key, fresh);
    }
  }
}

export function checkRateLimit(
  key: string,
  opts: { maxCost: number; windowMs: number; cost?: number; now?: number },
): RateLimitResult {
  const now = opts.now ?? Date.now();
  const cost = Math.max(1, opts.cost ?? 1);
  const cutoff = now - opts.windowMs;

  pruneIfNeeded(now);

  const existing = (buckets.get(key) ?? []).filter((entry) => entry.ts > cutoff);
  const used = existing.reduce((sum, entry) => sum + entry.cost, 0);

  if (used + cost > opts.maxCost) {
    let freed = 0;
    let retryAfterMs = opts.windowMs;
    const needed = used + cost - opts.maxCost;
    for (const entry of existing) {
      freed += entry.cost;
      if (freed >= needed) {
        retryAfterMs = Math.max(1000, entry.ts + opts.windowMs - now);
        break;
      }
    }
    buckets.set(key, existing);
    return {
      allowed: false,
      retryAfterSec: Math.ceil(retryAfterMs / 1000),
      remaining: Math.max(0, opts.maxCost - used),
    };
  }

  existing.push({ ts: now, cost });
  buckets.set(key, existing);
  return {
    allowed: true,
    retryAfterSec: 0,
    remaining: Math.max(0, opts.maxCost - used - cost),
  };
}

/** Per-instance burst guard for Groq chat completions (not a global distributed limit). */
export function enforceChatRateLimit(userId: string, now?: number): RateLimitResult {
  const perMinute = checkRateLimit(`chat:min:${userId}`, {
    maxCost: 20,
    windowMs: 60_000,
    now,
  });
  if (!perMinute.allowed) return perMinute;

  return checkRateLimit(`chat:hr:${userId}`, {
    maxCost: 120,
    windowMs: 60 * 60_000,
    now,
  });
}

/** Per-instance burst guard for end-of-conversation summaries (not a global distributed limit). */
export function enforceSummaryRateLimit(userId: string, now?: number): RateLimitResult {
  return checkRateLimit(`summary:5m:${userId}`, {
    maxCost: 10,
    windowMs: 5 * 60_000,
    now,
  });
}

/** Per-instance burst guard for ElevenLabs TTS synthesis (not a global distributed limit). */
export function enforceTtsRateLimit(
  userId: string,
  charCount: number,
  now?: number,
): RateLimitResult {
  const perMinute = checkRateLimit(`tts:min:${userId}`, {
    maxCost: 30,
    windowMs: 60_000,
    now,
  });
  if (!perMinute.allowed) return perMinute;

  const perHour = checkRateLimit(`tts:hr:${userId}`, {
    maxCost: 150,
    windowMs: 60 * 60_000,
    now,
  });
  if (!perHour.allowed) return perHour;

  return checkRateLimit(`tts:chars:hr:${userId}`, {
    maxCost: 40_000,
    windowMs: 60 * 60_000,
    cost: Math.max(1, charCount),
    now,
  });
}
