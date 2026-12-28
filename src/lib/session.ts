import "server-only";
import { cache } from "react";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";

/**
 * Get the current session in a Server Component / Route Handler.
 * Cached per-request.
 */
export const getSession = cache(async () => {
  return auth.api.getSession({ headers: await headers() });
});

export async function getCurrentUser() {
  const session = await getSession();
  return session?.user ?? null;
}

/**
 * @deprecated Use requirePermission / hasPermission from "@/lib/staff". Kept only for storefront
 * spots that ask "is this a staff member who may see any order" — it now also enforces the
 * staff rules (verified email, 2FA, short session) through hasPermission.
 */
export async function isAdmin() {
  const { hasPermission } = await import("@/lib/staff");
  return hasPermission("orders.read");
}
