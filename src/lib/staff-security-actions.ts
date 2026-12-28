"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireStaffForSecuritySetup } from "@/lib/staff";
import { audit } from "@/lib/audit";

/** End one of my own sessions (e.g. a forgotten browser). Never another user's. */
export async function revokeMySession(sessionId: string) {
  const me = await requireStaffForSecuritySetup();
  if (typeof sessionId !== "string" || sessionId.length > 100) return { ok: false };
  const { count } = await prisma.session.deleteMany({ where: { id: sessionId, userId: me.id } });
  if (count) await audit("staff:session:revoke", "session", sessionId);
  revalidatePath("/admin/security");
  return { ok: count > 0 };
}

/** End every session except this one. */
export async function revokeMyOtherSessions() {
  const me = await requireStaffForSecuritySetup();
  const { count } = await prisma.session.deleteMany({ where: { userId: me.id, id: { not: me.sessionId } } });
  await audit("staff:session:revoke-others", "user", me.id, { after: { revoked: count } });
  revalidatePath("/admin/security");
  return { ok: true, count };
}
