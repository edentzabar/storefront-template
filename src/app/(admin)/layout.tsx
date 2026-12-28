import { formatDistanceToNow } from "date-fns";
import { he } from "date-fns/locale";
import { displaySku } from "@/lib/sku";
import { requirePagePermission, STAFF_MFA_OPTIONAL } from "@/lib/staff";
import { can } from "@/lib/rbac";
import { AdminShell } from "@/components/admin/admin-shell";
import type { AdminNotification } from "@/components/admin/notifications-bell";
import {
  getPendingOrdersCount,
  getLayoutRecentOrders,
  getLayoutLowStock,
} from "@/lib/admin-queries";

export default async function AdminLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // Coarse gate only. Every page and every action checks its own permission too (layouts are not
  // re-run on client navigation, so they must never be the only check).
  const user = await requirePagePermission("dashboard.read");
  const seesOrders = can(user.role, "orders.read");
  const seesProducts = can(user.role, "products.read");

  // Cached for 30s — avoids re-querying on every admin navigation.
  const [pendingOrders, recentOrders, lowStock] = await Promise.all([
    seesOrders ? getPendingOrdersCount() : 0,
    seesOrders ? getLayoutRecentOrders(3) : [],
    seesProducts ? getLayoutLowStock(5, 5) : [],
  ]);

  const notifications: AdminNotification[] = [];

  for (const o of recentOrders.filter(
    (r) => r.status === "new" || r.status === "processing",
  )) {
    notifications.push({
      id: `order-${o.id}`,
      type: "pending-order",
      title: `הזמנה חדשה, ${o.customerFullName}`,
      description: `${o._count.items} פריטים · ₪${o.total.toLocaleString("he-IL")}`,
      href: `/admin/orders/${o.id}`,
      time: formatDistanceToNow(o.createdAt, { addSuffix: true, locale: he }),
    });
  }

  for (const p of lowStock) {
    notifications.push({
      id: `stock-${p.id}`,
      type: "low-stock",
      title: `מלאי נמוך, ${p.name}`,
      description: displaySku(p.sku)
        ? `${p.stock} יחידות במלאי · ${displaySku(p.sku)}`
        : `${p.stock} יחידות במלאי`,
      href: `/admin/products/${p.id}/edit`,
    });
  }

  return (
    <AdminShell
      userName={user.name}
      userEmail={user.email}
      pendingOrders={pendingOrders}
      notifications={notifications}
      role={user.role}
    >
      {STAFF_MFA_OPTIONAL && (
        <div className="mx-8 mt-6 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 px-4 py-2 text-sm">
          מצב טסטים: אימות דו שלבי לא חובה כרגע לצוות. לפני העלייה לאוויר מבטלים את המצב הזה.
        </div>
      )}
      {children}
    </AdminShell>
  );
}
