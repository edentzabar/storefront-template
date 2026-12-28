import type { Metadata } from "next";
import { prisma } from "@/lib/prisma";
import { requirePagePermission } from "@/lib/staff";
import { ROLE_LABELS, STAFF_ROLES, permissionsOf } from "@/lib/rbac";
import { StaffManager } from "./staff-manager";

export const metadata: Metadata = { title: "צוות והרשאות", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function StaffPage() {
  const me = await requirePagePermission("staff.manage", "/admin/staff");
  const staff = await prisma.user.findMany({
    where: { role: { in: [...STAFF_ROLES] } },
    orderBy: [{ role: "asc" }, { name: "asc" }],
    select: { id: true, name: true, email: true, role: true, twoFactorEnabled: true, sessions: { where: { expiresAt: { gt: new Date() } }, select: { updatedAt: true }, orderBy: { updatedAt: "desc" } } },
  });
  return (
    <div className="p-8 space-y-6" dir="rtl">
      <div>
        <h1 className="text-3xl">צוות והרשאות</h1>
        <p className="text-muted-foreground mt-1">כל איש צוות נרשם לאתר, מאמת את המייל, ואז מקבל כאן תפקיד. ניהול החנות נפתח לו רק אחרי הפעלת אימות דו שלבי.</p>
      </div>
      <StaffManager
        meId={me.id}
        meRole={me.role}
        staff={staff.map((s) => ({ id: s.id, name: s.name, email: s.email, role: s.role as string, twoFactor: s.twoFactorEnabled, activeSessions: s.sessions.length, lastSeen: s.sessions[0]?.updatedAt.toISOString() ?? null }))}
        roles={STAFF_ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r], count: permissionsOf(r).length }))}
      />
    </div>
  );
}
