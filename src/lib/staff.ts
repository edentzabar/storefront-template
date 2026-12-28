import "server-only";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/session";
import { can, isStaffRole, type Permission, type StaffRole } from "@/lib/rbac";

/**
 * The one gate for everything staff-only (admin pages, server actions, API routes, AI tools).
 * A staff request passes only if ALL of these hold:
 *   1. a valid better-auth session,
 *   2. a staff role that grants the permission (src/lib/rbac.ts, deny by default),
 *   3. a verified email,
 *   4. two-factor authentication turned on (TOTP or passkey),
 *   5. the session is younger than STAFF_MAX_SESSION_MS and was used within STAFF_IDLE_MS.
 * Customers keep normal long sessions; staff sessions are short on purpose.
 */

export const STAFF_MAX_SESSION_MS = 12 * 60 * 60 * 1000; // absolute: 12 hours
export const STAFF_IDLE_MS = 30 * 60 * 1000; // idle: 30 minutes (session.updatedAt refreshes every 5 min of use)
/** Sensitive actions (refunds, exports, role changes, bulk price) need a login this recent. */
export const STEP_UP_MS = 10 * 60 * 1000;

export type AuthzCode = "unauthenticated" | "forbidden" | "verify_email" | "mfa_required" | "session_expired" | "reauth_required";

/**
 * TEST DRAFT ONLY: STAFF_MFA_OPTIONAL=true lets staff into the admin without 2FA while the store is
 * being tested. It must be removed before launch (SECURITY.md checklist); the admin shows a warning
 * banner while it is on, and env-check logs an error at boot in production.
 */
export const STAFF_MFA_OPTIONAL = process.env.STAFF_MFA_OPTIONAL === "true";

export class AuthzError extends Error {
  constructor(public code: AuthzCode) {
    super(`Unauthorized (${code})`);
    this.name = "AuthzError";
  }
}

export type StaffUser = {
  id: string;
  name: string;
  email: string;
  role: StaffRole;
  sessionId: string;
  sessionCreatedAt: Date;
};

type Check = { ok: true; staff: StaffUser } | { ok: false; code: AuthzCode };

async function check(permission: Permission | null, opts: { allowWithoutMfa?: boolean; stepUp?: boolean } = {}): Promise<Check> {
  const s = await getSession();
  if (!s?.user || !s.session) return { ok: false, code: "unauthenticated" };
  const u = s.user as typeof s.user & { role?: string; twoFactorEnabled?: boolean | null };
  if (!isStaffRole(u.role)) return { ok: false, code: "forbidden" };
  if (permission && !can(u.role, permission)) return { ok: false, code: "forbidden" };
  if (!u.emailVerified) return { ok: false, code: "verify_email" };
  if (!u.twoFactorEnabled && !opts.allowWithoutMfa && !STAFF_MFA_OPTIONAL) return { ok: false, code: "mfa_required" };
  const now = Date.now();
  const created = new Date(s.session.createdAt).getTime();
  const lastUsed = new Date(s.session.updatedAt).getTime();
  if (now - created > STAFF_MAX_SESSION_MS || now - lastUsed > STAFF_IDLE_MS) return { ok: false, code: "session_expired" };
  if (opts.stepUp && now - created > STEP_UP_MS) return { ok: false, code: "reauth_required" };
  return {
    ok: true,
    staff: { id: u.id, name: u.name, email: u.email, role: u.role, sessionId: s.session.id, sessionCreatedAt: new Date(s.session.createdAt) },
  };
}

/** Server actions / route handlers: throws AuthzError. */
export async function requirePermission(permission: Permission, opts: { stepUp?: boolean } = {}): Promise<StaffUser> {
  const r = await check(permission, opts);
  if (!r.ok) throw new AuthzError(r.code);
  return r.staff;
}

/** Non-throwing variant for UI decisions. */
export async function hasPermission(permission: Permission): Promise<boolean> {
  return (await check(permission)).ok;
}

/** Admin pages: redirects to the right place instead of throwing. */
export async function requirePagePermission(permission: Permission, path = "/admin"): Promise<StaffUser> {
  const r = await check(permission);
  if (r.ok) return r.staff;
  switch (r.code) {
    case "unauthenticated":
    case "session_expired":
      redirect(`/account/login?next=${encodeURIComponent(path)}${r.code === "session_expired" ? "&expired=1" : ""}`);
    case "verify_email":
      redirect("/account?verify=1");
    case "mfa_required":
      redirect("/admin/security?setup=1");
    default:
      redirect("/admin/forbidden");
  }
}

/** The 2FA setup page itself: any verified staff member, MFA not yet required. */
export async function requireStaffForSecuritySetup(): Promise<StaffUser> {
  const r = await check(null, { allowWithoutMfa: true });
  if (r.ok) return r.staff;
  if (r.code === "verify_email") redirect("/account?verify=1");
  if (r.code === "forbidden") redirect("/");
  redirect("/account/login?next=/admin/security");
}

/** Human-readable Hebrew message for an AuthzError, for action results shown in the UI. */
export function authzMessage(e: unknown): string | null {
  if (!(e instanceof AuthzError)) return null;
  return {
    unauthenticated: "צריך להתחבר מחדש.",
    session_expired: "החיבור פג תוקף. צריך להתחבר מחדש.",
    forbidden: "אין לך הרשאה לפעולה הזו.",
    verify_email: "צריך לאמת את כתובת המייל.",
    mfa_required: "צריך להפעיל אימות דו שלבי לפני ניהול החנות.",
    reauth_required: "פעולה רגישה: צריך להתחבר מחדש כדי לאשר אותה.",
  }[e.code];
}
