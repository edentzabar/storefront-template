"use server";

import { z } from "zod";
import { format } from "date-fns";
import { prisma } from "@/lib/prisma";
import { requirePermission, authzMessage } from "@/lib/staff";
import { audit } from "@/lib/audit";
import { toCsv } from "@/lib/csv";

const idsSchema = z.array(z.string().min(1).max(64)).min(1).max(1000);

/**
 * Export selected orders (customer names + emails, i.e. personal data)
 * as CSV. Runs on the server so the export is permission-checked with a
 * recent login (step-up) and always written to the audit log, which a
 * client-only Blob download could not guarantee.
 */
export async function exportOrdersCsv(
  orderIds: string[],
): Promise<{ ok: true; csv: string; filename: string; count: number } | { ok: false; error: string }> {
  let staff;
  try {
    staff = await requirePermission("customers.export", { stepUp: true });
  } catch (e) {
    return { ok: false, error: authzMessage(e) ?? "אין הרשאה" };
  }
  const parsed = idsSchema.safeParse(orderIds);
  if (!parsed.success) return { ok: false, error: "בחירה לא תקינה" };

  const orders = await prisma.order.findMany({
    where: { id: { in: parsed.data } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      status: true,
      customerFullName: true,
      customerEmail: true,
      total: true,
      createdAt: true,
      _count: { select: { items: true } },
    },
  });

  const csv = toCsv(
    ["id", "status", "customer", "email", "total", "items", "created_at"],
    orders.map((o) => [
      o.id,
      o.status,
      o.customerFullName,
      o.customerEmail,
      o.total,
      o._count.items,
      o.createdAt,
    ]),
  );

  await audit("customers:export", "order", null, {
    after: { by: staff.id, kind: "orders_csv", count: orders.length, orderIds: orders.map((o) => o.id) },
  });

  return {
    ok: true,
    csv,
    filename: `orders-${format(new Date(), "yyyy-MM-dd-HHmm")}.csv`,
    count: orders.length,
  };
}
