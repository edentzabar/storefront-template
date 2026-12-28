"use server";

import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { revalidateStorefront } from "@/lib/admin/revalidate-storefront";
import { requirePermission, authzMessage } from "@/lib/staff";
import type { Permission } from "@/lib/rbac";
import { opBulkPrice, opSetPrice, opUndo, OpError, bulkPriceSchema, opCreateCoupon, couponSchema, opSetOrderStatus, type Change } from "@/lib/store-ops";

type Result = { ok: true; summary: string[] } | { ok: false; error: string };
const id = z.string().min(1).max(40);

function fail(e: unknown): Result {
  const m = authzMessage(e);
  if (m) return { ok: false, error: m };
  if (e instanceof OpError) return { ok: false, error: e.message };
  console.error("[assistant] action failed", e);
  return { ok: false, error: "הפעולה נכשלה. שום דבר לא השתנה." };
}

/**
 * Run a proposal the assistant prepared. The approver needs the proposal's permission themselves
 * (approval never grants more than the approver already has). Runs at most once: the status flips
 * from pending inside a conditional update before anything executes.
 */
export async function approveProposal(proposalId: string): Promise<Result> {
  try {
    const pid = id.parse(proposalId);
    const p = await prisma.aiProposal.findUnique({ where: { id: pid } });
    if (!p) return { ok: false, error: "ההצעה לא נמצאה" };
    const staff = await requirePermission(p.permission as Permission);
    if (p.status !== "pending") return { ok: false, error: "ההצעה כבר טופלה" };
    if (p.expiresAt < new Date()) {
      await prisma.aiProposal.updateMany({ where: { id: pid, status: "pending" }, data: { status: "expired" } });
      return { ok: false, error: "פג תוקף ההצעה. בקשו מהעוזר להכין אותה מחדש." };
    }
    const claimed = await prisma.aiProposal.updateMany({ where: { id: pid, status: "pending" }, data: { status: "approved", decidedBy: staff.id, decidedAt: new Date() } });
    if (claimed.count !== 1) return { ok: false, error: "ההצעה כבר טופלה" };

    const meta = { via: "assistant-proposal", proposalId: pid, approvedBy: staff.id };
    let changes: Change[];
    try {
      if (p.tool === "bulk_price_change") changes = await opBulkPrice(bulkPriceSchema.parse(p.input), "ai", meta);
      else if (p.tool === "set_price") changes = [await opSetPrice(z.object({ slug: z.string(), price: z.number() }).parse(p.input), "ai", meta)];
      else if (p.tool === "create_coupon") changes = [await opCreateCoupon(couponSchema.parse(p.input), "ai", meta)];
      else if (p.tool === "set_order_status") changes = [await opSetOrderStatus(z.object({ orderId: z.string(), status: z.literal("cancelled") }).parse(p.input), "ai", meta)];
      else throw new OpError("סוג הצעה לא מוכר");
    } catch (e) {
      await prisma.aiProposal.update({ where: { id: pid }, data: { status: "failed", result: { error: e instanceof Error ? e.message : "error" } } });
      throw e;
    }
    await prisma.aiChange.createMany({
      data: changes.map((c) => ({ userId: staff.id, conversationId: p.conversationId, tool: p.tool, resourceType: c.resourceType, resourceId: c.resourceId, before: (c.before ?? Prisma.JsonNull) as object, after: (c.after ?? Prisma.JsonNull) as object, summary: c.summary })),
    });
    await prisma.aiProposal.update({ where: { id: pid }, data: { result: { applied: changes.map((c) => c.summary) } } });
    revalidateStorefront();
    return { ok: true, summary: changes.map((c) => c.summary) };
  } catch (e) {
    return fail(e);
  }
}

export async function rejectProposal(proposalId: string): Promise<Result> {
  try {
    const pid = id.parse(proposalId);
    const staff = await requirePermission("ai.use");
    const r = await prisma.aiProposal.updateMany({ where: { id: pid, status: "pending" }, data: { status: "rejected", decidedBy: staff.id, decidedAt: new Date() } });
    return r.count ? { ok: true, summary: ["ההצעה נדחתה"] } : { ok: false, error: "ההצעה כבר טופלה" };
  } catch (e) {
    return fail(e);
  }
}

/** Undo one change the assistant made (only if the field was not changed again since). */
export async function undoChange(changeId: string): Promise<Result> {
  try {
    const cid = id.parse(changeId);
    const staff = await requirePermission("ai.use");
    const c = await prisma.aiChange.findUnique({ where: { id: cid } });
    if (!c) return { ok: false, error: "השינוי לא נמצא" };
    if (c.undoneAt) return { ok: false, error: "השינוי כבר בוטל" };
    await opUndo(c, { via: "assistant-undo", changeId: cid });
    await prisma.aiChange.update({ where: { id: cid }, data: { undoneAt: new Date(), undoneBy: staff.id } });
    revalidateStorefront();
    return { ok: true, summary: ["השינוי בוטל"] };
  } catch (e) {
    return fail(e);
  }
}
