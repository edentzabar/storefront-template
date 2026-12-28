import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { cronAuthorized } from "@/lib/cron/auth";

/**
 * Daily data-retention job (Privacy Protection Law, Amendment 13: keep personal data only as long as
 * needed). Orders are kept (tax records, 7 years) and the audit log is append-only (kept 24 months
 * minimum by the data-security regulations; purged by the DB owner, never by the app).
 */
const DAY = 86_400_000;
const RULES = {
  abandonedCartsDays: 90,
  restockNotifiedDays: 30,
  restockPendingDays: 365,
  aiConversationsDays: 365,
};

export async function GET(req: Request) {
  const auth = cronAuthorized(req);
  if (!auth.ok) return NextResponse.json({ error: "unauthorized" }, { status: auth.status });
  const now = Date.now();
  const ago = (d: number) => new Date(now - d * DAY);
  const [carts, notified, pending, sessions, verifications, rate, authRate, proposals, convos, attachments] = await prisma.$transaction([
    prisma.abandonedCart.deleteMany({ where: { createdAt: { lt: ago(RULES.abandonedCartsDays) } } }),
    prisma.restockNotification.deleteMany({ where: { notifiedAt: { lt: ago(RULES.restockNotifiedDays) } } }),
    prisma.restockNotification.deleteMany({ where: { notifiedAt: null, createdAt: { lt: ago(RULES.restockPendingDays) } } }),
    prisma.session.deleteMany({ where: { expiresAt: { lt: new Date(now) } } }),
    prisma.verification.deleteMany({ where: { expiresAt: { lt: new Date(now) } } }),
    prisma.appRateLimit.deleteMany({ where: { windowStart: { lt: ago(1) } } }),
    prisma.rateLimit.deleteMany({ where: { lastRequest: { lt: BigInt(now - DAY) } } }),
    prisma.aiProposal.updateMany({ where: { status: "pending", expiresAt: { lt: new Date(now) } }, data: { status: "expired" } }),
    prisma.aiConversation.deleteMany({ where: { updatedAt: { lt: ago(RULES.aiConversationsDays) } } }),
    // Originals of files sent to the assistant: whatever was used is already stored on the product.
    prisma.aiAttachment.deleteMany({ where: { createdAt: { lt: ago(7) } } }),
  ]);
  const summary = { carts: carts.count, restockNotified: notified.count, restockPending: pending.count, sessions: sessions.count, verifications: verifications.count, rateLimits: rate.count + authRate.count, proposalsExpired: proposals.count, aiConversations: convos.count, aiAttachments: attachments.count };
  await prisma.auditLog.create({ data: { action: "retention:purge", resourceType: "system", source: "system", after: summary } });
  return NextResponse.json({ ok: true, ...summary });
}
