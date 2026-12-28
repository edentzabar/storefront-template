"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requirePermission, authzMessage } from "@/lib/staff";
import { isStaffRole } from "@/lib/rbac";
import { audit } from "@/lib/audit";

const email = z.string().trim().toLowerCase().email().max(254);

/**
 * Right of access (Privacy Protection Law §13): everything we hold about one person, as JSON.
 * Needs customers.export + a fresh login; the export itself is logged.
 */
export async function exportCustomerData(input: string): Promise<{ ok: true; json: string; filename: string } | { ok: false; error: string }> {
  try {
    await requirePermission("customers.export", { stepUp: true });
    const e = email.parse(input);
    const [user, orders, carts, restock, redemptions] = await Promise.all([
      prisma.user.findUnique({ where: { email: e }, select: { id: true, name: true, email: true, phone: true, createdAt: true, emailVerified: true, addresses: true } }),
      prisma.order.findMany({ where: { customerEmail: e }, include: { items: true } }),
      prisma.abandonedCart.findMany({ where: { email: e } }),
      prisma.restockNotification.findMany({ where: { email: e } }),
      prisma.couponRedemption.findMany({ where: { emailKey: e } }),
    ]);
    const data = {
      exportedAt: new Date().toISOString(),
      account: user,
      orders: orders.map(({ accessToken: _t, ...o }) => o),
      abandonedCarts: carts.map(({ recoveryToken: _r, ...c }) => c),
      restockRequests: restock,
      couponUses: redemptions,
    };
    await audit("customers:export:person", "customer", user?.id ?? e, { after: { orders: orders.length, carts: carts.length, restock: restock.length } });
    return { ok: true, json: JSON.stringify(data, null, 2), filename: `customer-data-${Date.now()}.json` };
  } catch (e) {
    return { ok: false, error: authzMessage(e) ?? "הייצוא נכשל" };
  }
}

/**
 * Right to erasure. Removes the account (sessions, addresses, login methods cascade) and every
 * marketing/convenience record keyed by the email. Orders stay: tax law requires keeping them, so
 * the order rows keep the buyer details for the legal retention period. Staff accounts are never
 * erased this way.
 */
export async function eraseCustomer(input: string): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  try {
    await requirePermission("customers.erase", { stepUp: true });
    const e = email.parse(input);
    const user = await prisma.user.findUnique({ where: { email: e }, select: { id: true, role: true } });
    if (user && isStaffRole(user.role)) return { ok: false, error: "חשבון צוות לא נמחק מכאן. קודם מסירים לו הרשאות במסך הצוות." };
    const result = await prisma.$transaction(async (tx) => {
      const carts = await tx.abandonedCart.deleteMany({ where: { email: e } });
      const restock = await tx.restockNotification.deleteMany({ where: { email: e } });
      let account = 0;
      if (user) {
        await tx.order.updateMany({ where: { userId: user.id }, data: { userId: null } });
        await tx.user.delete({ where: { id: user.id } });
        account = 1;
      }
      return { carts: carts.count, restock: restock.count, account };
    });
    // The audit row stores counts only, never the email itself.
    await audit("customers:erase", "customer", user?.id ?? null, { after: result });
    revalidatePath("/admin/customers");
    return { ok: true, message: `נמחקו: חשבון ${result.account ? "כן" : "לא היה"}, עגלות ${result.carts}, בקשות מלאי ${result.restock}. ההזמנות נשמרות לפי חוק.` };
  } catch (e) {
    return { ok: false, error: authzMessage(e) ?? "המחיקה נכשלה" };
  }
}
