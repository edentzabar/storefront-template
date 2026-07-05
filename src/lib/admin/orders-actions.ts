"use server";

import { after } from "next/server";
import { revalidatePath, updateTag } from "next/cache";
import { z } from "zod";
import { OrderStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { isAdmin } from "@/lib/session";
import { sendEmail } from "@/lib/email/client";
import { orderStatusEmail } from "@/lib/email/templates";
import { audit } from "@/lib/audit";

function invalidateOrderCaches() {
  updateTag("orders");
}

/**
 * Fire-and-forget — sends an order status email to the customer if the new
 * status meaningfully changed. Only triggers for shipped/delivered/cancelled
 * — "new" and "processing" are internal and the customer already got
 * the order confirmation, so we don't spam them.
 */
function notifyStatusChange(orderId: string, newStatus: OrderStatus) {
  if (newStatus !== "shipped" && newStatus !== "delivered" && newStatus !== "cancelled") {
    return;
  }
  after(async () => {
    try {
      const order = await prisma.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });
      if (!order) return;
      const tpl = orderStatusEmail(order);
      await sendEmail({
        to: order.customerEmail,
        subject: tpl.subject,
        html: tpl.html,
      });
    } catch (err) {
      console.error("[notifyStatusChange] email failed:", err);
    }
  });
}

const statusSchema = z.enum(OrderStatus);

async function assertAdmin() {
  if (!(await isAdmin())) throw new Error("Unauthorized");
}

export async function updateOrderStatus(orderId: string, status: string) {
  await assertAdmin();
  const parsed = statusSchema.safeParse(status);
  if (!parsed.success) return { ok: false, error: "סטטוס לא חוקי" };
  const before = await prisma.order.findUnique({
    where: { id: orderId },
    select: { status: true },
  });

  // INVENTORY: When an order transitions INTO "cancelled" from any
  // non-cancelled status, restore the stock that placeOrder decremented.
  // Otherwise a cancelled order permanently locks up its units.
  // Guard on the previous status so re-saving an already-cancelled order
  // doesn't double-restore. Only restore for items whose product still
  // exists (productId not null after a hard-delete).
  const isCancelling =
    parsed.data === "cancelled" && before?.status !== "cancelled";

  await prisma.$transaction(async (tx) => {
    await tx.order.update({
      where: { id: orderId },
      data: { status: parsed.data },
    });
    if (isCancelling) {
      const items = await tx.orderItem.findMany({
        where: { orderId, productId: { not: null } },
        select: { productId: true, qty: true },
      });
      for (const it of items) {
        if (!it.productId) continue;
        await tx.product.update({
          where: { id: it.productId },
          data: { stock: { increment: it.qty } },
        });
      }
    }
  });

  await audit("order:status:update", "order", orderId, {
    before: before ? { status: before.status } : null,
    after: { status: parsed.data, stockRestored: isCancelling || undefined },
  });
  revalidatePath("/admin/orders");
  revalidatePath(`/admin/orders/${orderId}`);
  revalidatePath("/shop");
  invalidateOrderCaches();
  notifyStatusChange(orderId, parsed.data);
  return { ok: true };
}

// ---------- tracking + internal notes ----------

const trackingSchema = z.string().max(120).nullable();
const internalNotesSchema = z.string().max(4000).nullable();

export async function updateOrderTracking(orderId: string, tracking: string | null) {
  await assertAdmin();
  const parsed = trackingSchema.safeParse(tracking?.trim() || null);
  if (!parsed.success) return { ok: false, error: "מספר מעקב לא חוקי" };
  await prisma.order.update({
    where: { id: orderId },
    data: { trackingNumber: parsed.data },
  });
  revalidatePath(`/admin/orders/${orderId}`);
  return { ok: true };
}

export async function updateOrderInternalNotes(orderId: string, notes: string | null) {
  await assertAdmin();
  const parsed = internalNotesSchema.safeParse(notes?.trim() || null);
  if (!parsed.success) return { ok: false, error: "הערות ארוכות מדי" };
  await prisma.order.update({
    where: { id: orderId },
    data: { internalNotes: parsed.data },
  });
  revalidatePath(`/admin/orders/${orderId}`);
  return { ok: true };
}

export async function deleteOrder(orderId: string) {
  await assertAdmin();
  const before = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, status: true, total: true, customerEmail: true },
  });
  try {
    await prisma.order.delete({ where: { id: orderId } });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "שגיאה במחיקה" };
  }
  await audit("order:delete", "order", orderId, { before });
  revalidatePath("/admin/orders");
  invalidateOrderCaches();
  return { ok: true };
}

// ---------- bulk actions ----------

export async function bulkUpdateOrderStatus(orderIds: string[], status: string) {
  await assertAdmin();
  const idsParse = z.array(z.string().min(1)).min(1).max(500).safeParse(orderIds);
  const statusParse = statusSchema.safeParse(status);
  if (!idsParse.success || !statusParse.success) {
    return { ok: false, error: "קלט לא חוקי" };
  }

  // INVENTORY: restore stock for orders that are being cancelled and
  // weren't already cancelled. Same logic as the single-order path.
  let count = 0;
  await prisma.$transaction(async (tx) => {
    if (statusParse.data === "cancelled") {
      const toCancel = await tx.order.findMany({
        where: { id: { in: idsParse.data }, status: { not: "cancelled" } },
        select: { id: true, items: { select: { productId: true, qty: true } } },
      });
      for (const order of toCancel) {
        for (const it of order.items) {
          if (!it.productId) continue;
          await tx.product.update({
            where: { id: it.productId },
            data: { stock: { increment: it.qty } },
          });
        }
      }
    }
    const result = await tx.order.updateMany({
      where: { id: { in: idsParse.data } },
      data: { status: statusParse.data },
    });
    count = result.count;
  });

  revalidatePath("/admin/orders");
  revalidatePath("/shop");
  invalidateOrderCaches();
  for (const id of idsParse.data) {
    notifyStatusChange(id, statusParse.data);
  }
  return { ok: true, count };
}

export async function bulkDeleteOrders(orderIds: string[]) {
  await assertAdmin();
  const parsed = z.array(z.string().min(1)).min(1).safeParse(orderIds);
  if (!parsed.success) return { ok: false, error: "קלט לא חוקי" };
  const result = await prisma.order.deleteMany({
    where: { id: { in: parsed.data } },
  });
  revalidatePath("/admin/orders");
  invalidateOrderCaches();
  return { ok: true, count: result.count };
}
