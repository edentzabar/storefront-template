import type { Metadata } from "next";
import { prisma } from "@/lib/prisma";
import { requireStaffForSecuritySetup } from "@/lib/staff";
import { ROLE_LABELS } from "@/lib/rbac";
import { SecurityPanel } from "./security-panel";

export const metadata: Metadata = { title: "אבטחת החשבון", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function SecurityPage() {
  const me = await requireStaffForSecuritySetup();
  const [user, passkeys, sessions] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: me.id }, select: { twoFactorEnabled: true } }),
    prisma.passkey.findMany({ where: { userId: me.id }, select: { id: true, name: true, createdAt: true } }),
    prisma.session.findMany({ where: { userId: me.id, expiresAt: { gt: new Date() } }, select: { id: true, createdAt: true, updatedAt: true, ipAddress: true, userAgent: true }, orderBy: { updatedAt: "desc" } }),
  ]);
  return (
    <main dir="rtl" className="min-h-screen bg-background py-12 px-4">
      <div className="max-w-[640px] mx-auto space-y-6">
        <div>
          <h1 className="text-3xl font-bold text-primary">אבטחת החשבון</h1>
          <p className="text-muted-foreground mt-1">{me.name} · {ROLE_LABELS[me.role]}</p>
        </div>
        <SecurityPanel
          twoFactorEnabled={user.twoFactorEnabled}
          passkeys={passkeys.map((p) => ({ id: p.id, name: p.name ?? "מפתח גישה", createdAt: p.createdAt?.toISOString() ?? null }))}
          sessions={sessions.map((s) => ({ id: s.id, current: s.id === me.sessionId, createdAt: s.createdAt.toISOString(), updatedAt: s.updatedAt.toISOString(), ip: s.ipAddress, ua: s.userAgent }))}
        />
      </div>
    </main>
  );
}
