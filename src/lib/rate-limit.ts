import "server-only";
import { headers } from "next/headers";

/**
 * Rate limiting backed by Postgres (table app_rate_limit): durable across serverless instances,
 * atomic, no extra service. Call `rateLimit(key, opts)` BEFORE doing real work and return a
 * generic error when it says no. Key by verb + IP, plus a per-email/per-account key where an
 * attacker could rotate IPs.
 */

export type RateLimitOptions = {
  /** Max successful checks within `windowMs`. */
  limit: number;
  /** Sliding-window size in milliseconds. */
  windowMs: number;
};

export type RateLimitResult = {
  ok: boolean;
  remaining: number;
  resetMs: number;
};

// ─── Backend: Postgres (all environments) ─────────────────────────
// One atomic upsert: a new window starts when the old one has passed. Works across every
// serverless instance with no extra service. If the database is unreachable the request fails
// closed (the store cannot work without the database anyway).
async function pgCheck(key: string, opts: RateLimitOptions): Promise<RateLimitResult> {
  const { prisma } = await import("@/lib/prisma");
  const windowSec = Math.max(1, Math.ceil(opts.windowMs / 1000));
  const rows = await prisma.$queryRaw<{ count: number; windowStart: Date }[]>`
    INSERT INTO app_rate_limit (key, count, "windowStart") VALUES (${key}, 1, now())
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN app_rate_limit."windowStart" < now() - make_interval(secs => ${windowSec}) THEN 1 ELSE app_rate_limit.count + 1 END,
      "windowStart" = CASE WHEN app_rate_limit."windowStart" < now() - make_interval(secs => ${windowSec}) THEN now() ELSE app_rate_limit."windowStart" END
    RETURNING count, "windowStart"`;
  const r = rows[0];
  const resetMs = Math.max(0, r.windowStart.getTime() + windowSec * 1000 - Date.now());
  return { ok: r.count <= opts.limit, remaining: Math.max(0, opts.limit - r.count), resetMs };
}

/** Returns `{ ok: false }` when the caller is over the limit. Fails closed on errors. */
export async function rateLimit(key: string, opts: RateLimitOptions): Promise<RateLimitResult> {
  try {
    return await pgCheck(key.slice(0, 300), opts);
  } catch (e) {
    console.error("[rate-limit] check failed, refusing request", e instanceof Error ? e.message : e);
    return { ok: false, remaining: 0, resetMs: opts.windowMs };
  }
}

/** Housekeeping for the cron: drop windows older than a day. */
export async function purgeRateLimits() {
  const { prisma } = await import("@/lib/prisma");
  await prisma.appRateLimit.deleteMany({ where: { windowStart: { lt: new Date(Date.now() - 86_400_000) } } });
}

/**
 * Pull the best-effort client IP from headers. On Vercel this comes
 * via `x-forwarded-for`. We take the LEFTMOST value (the original
 * client) since intermediate proxies append.
 */
export async function getClientIp(): Promise<string> {
  const h = await headers();
  // Vercel sets x-vercel-forwarded-for / x-real-ip itself; a client cannot forge them.
  // x-forwarded-for is client-controllable, so it is only used outside Vercel in development.
  const v = h.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip")?.trim();
  if (v) return v;
  if (process.env.NODE_ENV !== "production") return h.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  return "unknown";
}

// ─── Pre-defined policies ─────────────────────────────────────────
//
// Tune these per-endpoint. They live here so the numbers are reviewed
// in one place and we don't sprinkle magic constants across the code.
export const POLICIES = {
  /** Auth endpoints (login, register, password reset). */
  auth: { limit: 5, windowMs: 15 * 60_000 }, // 5 / 15 min / key
  /** Public chatbot — main AI cost-burn surface. */
  chatbot: { limit: 10, windowMs: 60_000 }, // 10 / min / IP
  /** Daily chatbot cap on top of the per-minute one. */
  chatbotDaily: { limit: 80, windowMs: 24 * 60 * 60_000 },
  /** Coupon validation (enumeration risk). */
  coupon: { limit: 10, windowMs: 60_000 },
  /** Order placement (card-testing defence): per IP and per email. */
  checkout: { limit: 6, windowMs: 10 * 60_000 },
  /** Restock waitlist, contact form, abandoned-cart save. */
  spam: { limit: 5, windowMs: 60 * 60_000 }, // 5 / hour / IP
  /** Abandoned-cart save, per IP (per-email cap uses `spam`). */
  abandonedCartIp: { limit: 20, windowMs: 60 * 60_000 },
  /** Popup tracking and cart recovery (low-value metric endpoints). */
  metric: { limit: 60, windowMs: 60_000 },
  /** Generic safety cap for any storefront server action. */
  generic: { limit: 30, windowMs: 60_000 },
} as const;
