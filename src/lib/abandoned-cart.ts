import "server-only";
import { prisma } from "@/lib/prisma";

/**
 * Internal abandoned-cart helpers. This module deliberately has no
 * "use server" directive: every export of a "use server" file becomes a
 * public HTTP endpoint, and nothing here may be callable from a browser.
 *
 * Storage model: the AbandonedCart.items JSON column holds ONLY
 * `{ productId, qty, size }` references supplied by the client. Names,
 * prices and images are always rebuilt from the Product table when the
 * cart is shown or emailed, so a forged request can never make our mail
 * server send attacker-controlled text, prices, images or links.
 */

export type StoredCartItem = {
  productId: string;
  qty: number;
  size: string | null;
};

export type HydratedCartItem = {
  id: string;
  slug: string;
  name: string;
  image: string;
  size: string | null;
  price: number;
  qty: number;
};

/** How long a saved cart "belongs" to the browser that created it. */
export const CART_OWNERSHIP_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Parse the JSON column. Tolerates rows written by the old code
 * (`{ id, name, price, image, ... }`) by reading only the product id,
 * qty and size and discarding everything else.
 */
export function parseStoredItems(raw: unknown): StoredCartItem[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredCartItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const productId =
      typeof e.productId === "string" ? e.productId : typeof e.id === "string" ? e.id : null;
    const qty = typeof e.qty === "number" ? Math.trunc(e.qty) : Number.NaN;
    if (!productId || productId.length > 200) continue;
    if (!Number.isFinite(qty) || qty < 1 || qty > 99) continue;
    const size = typeof e.size === "string" && e.size.length <= 40 ? e.size : null;
    out.push({ productId, qty, size });
  }
  return out.slice(0, 100);
}

/**
 * Resolve stored references against the live catalog. Inactive or
 * deleted products are dropped; a size is kept only when the product
 * actually offers it. Prices come from the DB, never from the client.
 */
export async function hydrateCartItems(
  stored: StoredCartItem[],
): Promise<{ items: HydratedCartItem[]; subtotal: number }> {
  if (stored.length === 0) return { items: [], subtotal: 0 };
  const ids = [...new Set(stored.map((s) => s.productId))];
  const products = await prisma.product.findMany({
    where: { id: { in: ids }, isActive: true },
    select: { id: true, slug: true, name: true, image: true, price: true, sizes: true },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  const items: HydratedCartItem[] = [];
  for (const s of stored) {
    const p = byId.get(s.productId);
    if (!p) continue;
    const sizes = Array.isArray(p.sizes) ? (p.sizes as unknown[]).filter((x) => typeof x === "string") : [];
    const size = s.size && sizes.includes(s.size) ? s.size : null;
    items.push({
      id: p.id,
      slug: p.slug,
      name: p.name,
      image: p.image,
      size,
      price: p.price,
      qty: s.qty,
    });
  }
  const subtotal = items.reduce((sum, i) => sum + i.price * i.qty, 0);
  return { items, subtotal };
}

/** Mark a cart as recovered (used when checkout succeeds with the same email). */
export async function markCartRecovered(email: string) {
  const normalizedEmail = email.toLowerCase().trim();
  await prisma.abandonedCart.updateMany({
    where: { email: normalizedEmail, recoveredAt: null },
    data: { recoveredAt: new Date() },
  });
}
