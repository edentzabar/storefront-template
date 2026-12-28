import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * Cron routes: Vercel sends `Authorization: Bearer <CRON_SECRET>`. Fails closed in production when the
 * secret is missing; in development the route may be called by hand without it.
 */
export function cronAuthorized(req: Request): { ok: true } | { ok: false; status: number } {
  const secret = process.env.CRON_SECRET;
  if (!secret) return process.env.NODE_ENV === "production" ? { ok: false, status: 500 } : { ok: true };
  const header = req.headers.get("authorization") ?? "";
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`)) ? { ok: true } : { ok: false, status: 401 };
}
