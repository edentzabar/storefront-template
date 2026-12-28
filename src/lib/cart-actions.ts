"use server";

import { z } from "zod";
import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { rateLimit, getClientIp, POLICIES } from "@/lib/rate-limit";
import { signToken, verifyToken } from "@/lib/tokens";
import {
  CART_OWNERSHIP_WINDOW_MS,
  hydrateCartItems,
  type StoredCartItem,
} from "@/lib/abandoned-cart";

/**
 * Public checkout actions. Every export here is reachable by anyone over
 * HTTP, so inputs are treated as hostile. Internal helpers live in
 * src/lib/abandoned-cart.ts (server-only, not callable from the browser).
 */

// The client sends product references only. Name, price and image are
// rebuilt from the DB, so any extra fields are stripped by zod.
const itemSchema = z.object({
  productId: z.string().min(1).max(200),
  size: z.string().max(40).nullable().optional(),
  qty: z.coerce.number().int().min(1).max(99),
});

const saveSchema = z.object({
  email: z.string().email("אימייל לא תקין").max(254),
  customerName: z.string().max(120).nullable().optional(),
  items: z.array(itemSchema).min(1).max(100),
});

// httpOnly cookie that ties a saved cart to the browser that created it.
const OWNER_COOKIE = "cart_owner";

/**
 * Record an in-progress cart for abandoned-cart recovery. Called from the
 * checkout flow when the shopper submits their email (step 1 to step 2).
 *
 * Anti-abuse rules:
 *   • Rate-limited per IP and per target email.
 *   • An existing cart for an email can only be updated by the browser
 *     that created it (signed httpOnly cookie). Anyone else gets a silent
 *     success and nothing changes, so the endpoint can't be used to
 *     overwrite someone else's cart or probe which emails have one.
 *   • `reminderSentAt` is never reset, so a caller can't trigger repeat
 *     reminder emails to the same address.
 */
export async function saveAbandonedCart(input: unknown): Promise<{ ok: boolean; error?: string }> {
  const parsed = saveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "קלט לא תקין" };

  const { email, customerName, items } = parsed.data;
  const normalizedEmail = email.toLowerCase().trim();

  const ip = await getClientIp();
  const [ipLimit, emailLimit] = await Promise.all([
    rateLimit(`abandoned:ip:${ip}`, POLICIES.abandonedCartIp),
    rateLimit(`abandoned:e:${normalizedEmail}`, POLICIES.spam),
  ]);
  if (!ipLimit.ok || !emailLimit.ok) return { ok: false, error: "יותר מדי בקשות" };

  const stored: StoredCartItem[] = items.map((i) => ({
    productId: i.productId,
    qty: i.qty,
    size: i.size ?? null,
  }));
  // Drop unknown/inactive products and compute the subtotal from DB prices.
  const { items: hydrated, subtotal } = await hydrateCartItems(stored);
  if (hydrated.length === 0) return { ok: true };
  const cleanItems: StoredCartItem[] = hydrated.map((h) => ({
    productId: h.id,
    qty: h.qty,
    size: h.size,
  }));

  const jar = await cookies();
  const ownerToken = jar.get(OWNER_COOKIE)?.value;
  const owned = ownerToken ? verifyToken<{ cartId: string; exp: number }>(ownerToken) : null;

  const existing = await prisma.abandonedCart.findFirst({
    where: {
      email: normalizedEmail,
      recoveredAt: null,
      createdAt: { gte: new Date(Date.now() - CART_OWNERSHIP_WINDOW_MS) },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, reminderSentAt: true },
  });

  if (existing) {
    // Only the creating browser may update, and only before the reminder went out.
    if (owned?.cartId === existing.id && !existing.reminderSentAt) {
      await prisma.abandonedCart.update({
        where: { id: existing.id },
        data: {
          ...(customerName !== undefined ? { customerName } : {}),
          items: cleanItems,
          subtotal,
        },
      });
    }
    return { ok: true };
  }

  const created = await prisma.abandonedCart.create({
    data: {
      email: normalizedEmail,
      customerName: customerName ?? null,
      items: cleanItems,
      subtotal,
    },
    select: { id: true },
  });

  jar.set(OWNER_COOKIE, signToken({ cartId: created.id }, CART_OWNERSHIP_WINDOW_MS), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: Math.floor(CART_OWNERSHIP_WINDOW_MS / 1000),
  });
  return { ok: true };
}
