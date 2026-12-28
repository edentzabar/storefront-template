"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requirePermission, authzMessage } from "@/lib/staff";
import { canAssignRole, isStaffRole, STAFF_ROLES, type Role } from "@/lib/rbac";
import { audit } from "@/lib/audit";

type Result = { ok: true; message: string } | { ok: false; error: string };
const fail = (e: unknown, fallback = "הפעולה נכשלה"): Result => ({ ok: false, error: authzMessage(e) ?? fallback });

/**
 * Give an existing, email-verified account a staff role (or change it). Needs staff.manage and a
 * fresh login (step-up). Nobody can grant "owner" except an owner, nobody changes their own role,
 * and the last owner can never be demoted. Every role change ends that person's sessions.
 */
export async function setStaffRole(input: { email: string; role: Role }): Promise<Result> {
  try {
    const me = await requirePermission("staff.manage", { stepUp: true });
    const d = z.object({ email: z.string().email().max(254), role: z.enum(["customer", ...STAFF_ROLES]) }).parse({ ...input, email: input.email.trim().toLowerCase() });
    if (!canAssignRole(me.role, d.role)) return { ok: false, error: "אין לך הרשאה לתת את התפקיד הזה" };
    const user = await prisma.user.findUnique({ where: { email: d.email } });
    if (!user) return { ok: false, error: "לא נמצא חשבון עם המייל הזה. צריך קודם להירשם לאתר ולאמת את המייל." };
    if (user.id === me.id) return { ok: false, error: "אי אפשר לשנות את התפקיד של עצמך" };
    if (!user.emailVerified) return { ok: false, error: "המייל של החשבון עוד לא אומת" };
    if (user.role === "owner" && me.role !== "owner") return { ok: false, error: "רק בעלים יכולים לשנות בעלים אחרים" };
    if (user.role === "owner" && d.role !== "owner") {
      const owners = await prisma.user.count({ where: { role: "owner" } });
      if (owners <= 1) return { ok: false, error: "זה הבעלים היחיד. קודם צריך למנות בעלים נוסף." };
    }
    await prisma.$transaction([
      prisma.user.update({ where: { id: user.id }, data: { role: d.role } }),
      prisma.session.deleteMany({ where: { userId: user.id } }),
    ]);
    await audit("staff:role:set", "user", user.id, { before: { role: user.role }, after: { role: d.role } });
    revalidatePath("/admin/staff");
    return { ok: true, message: d.role === "customer" ? "ההרשאות הוסרו והחשבון נותק" : "התפקיד עודכן. בכניסה הבאה יתבקש אימות דו שלבי." };
  } catch (e) {
    return fail(e);
  }
}

/** Log a staff member out everywhere (lost laptop, suspected compromise). */
export async function revokeStaffSessions(userId: string): Promise<Result> {
  try {
    const me = await requirePermission("staff.manage");
    const id = z.string().max(60).parse(userId);
    const user = await prisma.user.findUnique({ where: { id }, select: { role: true } });
    if (!user || !isStaffRole(user.role)) return { ok: false, error: "לא נמצא איש צוות" };
    if (user.role === "owner" && me.role !== "owner") return { ok: false, error: "רק בעלים יכולים לנתק בעלים" };
    const { count } = await prisma.session.deleteMany({ where: { userId: id } });
    await audit("staff:sessions:revoke", "user", id, { after: { revoked: count } });
    revalidatePath("/admin/staff");
    return { ok: true, message: `נותקו ${count} חיבורים` };
  } catch (e) {
    return fail(e);
  }
}
