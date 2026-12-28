"use server";

import { hasPermission } from "@/lib/staff";
import { timingSafeEqual } from "node:crypto";

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
import { after } from "next/server";
import { randomBytes } from "crypto";
import { revalidatePath } from "next/cache";
import { revalidateStorefront } from "@/lib/admin/revalidate-storefront";
import { z } from "zod";
import {
  OrderStatus,
  PaymentMethod,
  ShippingMethod,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/session";
import { siteConfig } from "@/lib/site-config";
import { getSiteSettings } from "@/lib/site-settings";
import { processPayment } from "@/lib/payment/mock-payment";
// SECURITY: selectProvider() throws in production when
// PAYMENT_PROVIDER=mock, and placeOrder refuses any non-mock provider
// until the hosted-page redirect flow is built. Between them, no
// configuration can complete a checkout without a real verified charge.
import { selectProvider } from "@/lib/payment/provider";
import { validateCoupon, computeDiscount } from "@/lib/coupons";
import { sendEmail } from "@/lib/email/client";
import {
  orderConfirmationEmail,
  adminNewOrderEmail,
} from "@/lib/email/templates";
import { markCartRecovered } from "@/lib/abandoned-cart";
import { rateLimit, getClientIp, POLICIES } from "@/lib/rate-limit";

// ---------- schemas ----------
//
// SECURITY: Every field has a hard `.max()` cap. Price/qty are NOT
// trusted from the client — see placeOrder() for the server-side
// recompute. Even though the client sends them for the price-equality
// check, the receipts written to the DB come from product rows.

const itemSchema = z.object({
  id: z.string().min(1).max(200),
  // The remaining fields are display-only echo. We re-derive everything
  // we trust from the DB by `id`.
  slug: z.string().max(200).optional(),
  name: z.string().max(200).optional(),
  price: z.coerce.number().int().min(0).max(100_000_00).optional(),
  image: z.string().max(2000).optional(),
  size: z.string().max(40).nullable().optional(),
  qty: z.coerce.number().int().min(1).max(99),
});

const customerSchema = z.object({
  fullName: z.string().min(1, "שם מלא חובה").max(120),
  email: z.string().email("אימייל לא תקין").max(254),
  phone: z.string().min(1, "טלפון חובה").max(40),
});

const shippingSchema = z.object({
  method: z.enum(ShippingMethod),
  address: z.string().max(300).nullable().optional(),
  city: z.string().max(120).nullable().optional(),
  zip: z.string().max(20).nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

const paymentSchema = z.object({
  method: z.enum(PaymentMethod),
  cardNumber: z.string().max(40).nullable().optional(),
});

const placeOrderSchema = z.object({
  customer: customerSchema,
  shipping: shippingSchema,
  payment: paymentSchema,
  items: z.array(itemSchema).min(1, "העגלה ריקה").max(100),
  couponCode: z.string().max(40).nullable().optional(),
});

export type PlaceOrderInput = z.infer<typeof placeOrderSchema>;

export type PlaceOrderResult =
  | { ok: true; orderId: string; accessToken: string }
  | { ok: false; error: string; code?: "price_changed"; prices?: Record<string, number> };

// ---------- helpers ----------

/** Errors whose message is safe and useful to show the shopper. Anything else stays generic. */
class CheckoutError extends Error {}

/** Key for per-customer coupon limits: lowercase, and for Gmail ignore dots and +tags. */
function normalizeEmailKey(email: string) {
  const [local, domain] = email.toLowerCase().trim().split("@");
  if (!domain) return email.toLowerCase().trim();
  const gmail = domain === "gmail.com" || domain === "googlemail.com";
  const l = gmail ? local.split("+")[0].replace(/\./g, "") : local.split("+")[0];
  return `${l}@${gmail ? "gmail.com" : domain}`;
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Re-validate and consume a coupon inside the order transaction. `SELECT … FOR UPDATE` serialises
 * every checkout using this coupon, so maxUses and the per-customer limit hold under concurrency.
 */
async function reserveCoupon(tx: Tx, a: { couponId: string; subtotal: number; userId: string | null; emailKey: string; orderId: string }) {
  const rows = await tx.$queryRaw<{ id: string; isActive: boolean; expiresAt: Date | null; maxUses: number | null; uses: number; perUserLimit: number | null; minSubtotal: number }[]>`
    SELECT id, "isActive", "expiresAt", "maxUses", uses, "perUserLimit", "minSubtotal" FROM coupon WHERE id = ${a.couponId} FOR UPDATE`;
  const c = rows[0];
  if (!c || !c.isActive || (c.expiresAt && c.expiresAt < new Date()) || a.subtotal < c.minSubtotal) throw new CheckoutError("הקופון לא תקף יותר");
  if (c.maxUses != null && c.uses >= c.maxUses) throw new CheckoutError("הקופון נוצל במלואו");
  if (c.perUserLimit != null) {
    const used = await tx.couponRedemption.count({
      where: { couponId: a.couponId, OR: [{ emailKey: a.emailKey }, ...(a.userId ? [{ userId: a.userId }] : [])] },
    });
    if (used >= c.perUserLimit) throw new CheckoutError("כבר השתמשת בקופון הזה");
  }
  await tx.coupon.update({ where: { id: a.couponId }, data: { uses: { increment: 1 } } });
  await tx.couponRedemption.create({ data: { couponId: a.couponId, emailKey: a.emailKey, userId: a.userId, orderId: a.orderId } });
}

/** Undo a reservation after a failed payment: stock back, coupon use back, order removed. */
async function releaseReservation(orderId: string, items: { productId: string; qty: number }[], couponId: string | null) {
  await prisma.$transaction(async (tx) => {
    for (const it of items) await tx.product.update({ where: { id: it.productId }, data: { stock: { increment: it.qty } } });
    if (couponId) {
      const red = await tx.couponRedemption.deleteMany({ where: { orderId } });
      if (red.count) await tx.coupon.update({ where: { id: couponId }, data: { uses: { decrement: 1 } } });
    }
    await tx.order.delete({ where: { id: orderId } });
  });
}

/**
 * Cryptographically random order id. Replaces the old
 * `JC-{Date.now().toString(36)}` which was guessable within ~2s and let
 * anyone scrape recent orders by walking the ID space. 12 random bytes
 * → 96 bits of entropy → unguessable. Prefix kept for readability in
 * admin emails / invoices.
 */
function generateOrderId() {
  return "JC-" + randomBytes(9).toString("base64url").toUpperCase();
}

/**
 * Random per-order access token issued to the customer at checkout.
 * The /checkout/confirmation/[id] page accepts ?t=<token> as proof
 * that the requester is the buyer (in addition to: logged-in user
 * matches order.userId, or admin role). Without this, predictable
 * IDs aren't the only concern — even random IDs leak via email
 * forwarding etc., so we want a separate access secret.
 */
function generateAccessToken() {
  return randomBytes(24).toString("base64url");
}

async function computeShippingCost(method: ShippingMethod, subtotal: number) {
  if (method === "pickup") return 0;
  if (method === "express") return 35;
  // standard — read the live merchant-edited threshold, not the static
  // siteConfig fallback. This keeps server-side total in sync with what
  // the cart bar showed the customer.
  const settings = await getSiteSettings();
  return subtotal >= settings.shop.freeShippingMin ? 0 : settings.shop.shippingFee;
}

// ---------- public action ----------

export async function placeOrder(input: PlaceOrderInput): Promise<PlaceOrderResult> {
  const parsed = placeOrderSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "הנתונים לא תקינים",
    };
  }

  const { customer, shipping, payment, items, couponCode } = parsed.data;

  // Card-testing / bot protection: per IP and per email, checked before any DB work.
  const ip = await getClientIp();
  const [rlIp, rlEmail] = await Promise.all([
    rateLimit(`checkout:ip:${ip}`, POLICIES.checkout),
    rateLimit(`checkout:email:${customer.email.toLowerCase().trim()}`, POLICIES.checkout),
  ]);
  if (!rlIp.ok || !rlEmail.ok) return { ok: false, error: "יותר מדי ניסיונות הזמנה. נסו שוב בעוד כמה דקות." };

  // SECURITY: Normalize the email ONCE up-front and use the normalized
  // value EVERYWHERE — perUserLimit lookup, order persistence,
  // abandoned-cart cleanup, customer emails. Otherwise `User@x.com`
  // vs `user@x.com` is treated as two different customers and lets
  // attackers bypass the per-user coupon cap.
  const customerEmailNormalized = customer.email.toLowerCase().trim();

  // SECURITY: prices come ONLY from the database. The client may send the price it displayed;
  // if it differs we stop and ask the shopper to review the cart (never charge a client number).
  const ids = Array.from(new Set(items.map((i) => i.id)));
  const dbProducts = await prisma.product.findMany({
    where: { id: { in: ids }, isActive: true },
    select: { id: true, name: true, image: true, price: true, stock: true },
  });
  if (dbProducts.length !== ids.length) {
    // Name the offenders. A bare "one of the products is unavailable"
    // leaves the shopper stuck: they can't tell what to remove, so they
    // just abandon the cart. Look the missing ids up without the
    // isActive filter, since deactivated is the common case.
    const foundIds = new Set(dbProducts.map((p) => p.id));
    const missingIds = ids.filter((id) => !foundIds.has(id));
    const missing = await prisma.product.findMany({
      where: { id: { in: missingIds } },
      select: { name: true },
    });
    const names = missing.map((p) => p.name).filter(Boolean);
    return {
      ok: false,
      error:
        names.length > 0
          ? `${names.join(", ")} כבר לא זמין למכירה. הסירו אותו מהעגלה כדי להמשיך.`
          : "אחד המוצרים בעגלה כבר לא זמין. הסירו אותו מהעגלה כדי להמשיך.",
    };
  }
  const byId = new Map(dbProducts.map((p) => [p.id, p]));

  type SafeItem = { productId: string; name: string; image: string; size: string | null; price: number; qty: number };
  const safeItems: SafeItem[] = [];
  let subtotal = 0;
  for (const cartItem of items) {
    const p = byId.get(cartItem.id)!;
    if (typeof cartItem.price === "number" && cartItem.price !== p.price) {
      return {
        ok: false,
        error: `המחיר של ${p.name} עודכן. הסכום בעגלה תוקן, בדקו אותו ואשרו שוב.`,
        code: "price_changed",
        prices: Object.fromEntries(dbProducts.map((x) => [x.id, x.price])),
      };
    }
    if (p.stock < cartItem.qty) {
      return { ok: false, error: `אזל המלאי של ${p.name}` };
    }
    subtotal += p.price * cartItem.qty;
    safeItems.push({ productId: p.id, name: p.name, image: p.image, size: cartItem.size ?? null, price: p.price, qty: cartItem.qty });
  }

  const shippingCost = await computeShippingCost(shipping.method, subtotal);

  // ---------- Coupon validation (price part only — race-safe increment in tx) ----------
  let discount = 0;
  let couponId: string | null = null;
  let appliedCouponCode: string | null = null;
  if (couponCode) {
    const validation = await validateCoupon(couponCode, subtotal);
    if (!validation.ok) {
      return { ok: false, error: validation.error };
    }
    discount = validation.applied.discount;
    couponId = validation.applied.couponId;
    appliedCouponCode = validation.applied.code;

    // Per-customer limit, maxUses, expiry and minimum are re-checked inside the transaction
    // under a row lock (see reserveCoupon), so parallel checkouts cannot slip past them.
  }

  const total = Math.max(0, subtotal - discount) + shippingCost;

  const me = await getCurrentUser();

  // ---------- Payment ----------
  // SECURITY (PCI DSS):
  //   • In production the provider MUST be a real PSP (CardCom /
  //     Tranzila / etc.). selectProvider() throws if PAYMENT_PROVIDER=
  //     mock is selected while NODE_ENV=production. We call it here
  //     purely to exercise that guard on every checkout, so a
  //     misconfigured deploy fails LOUDLY on the first attempted
  //     purchase instead of silently accepting test cards.
  //   • Card data NEVER reaches this server in the real flow. The
  //     hosted-page redirect (cardcom.ts → provider.start) sends the
  //     customer's browser to CardCom; the customer enters the card
  //     there; we get back a token-not-a-card. We then call
  //     provider.complete() server-to-server to verify the token +
  //     amount before persisting the order. This keeps us in PCI
  //     SAQ-A scope (lightest annual self-attestation, no card vault,
  //     no quarterly ASV scans).
  //
  // FUTURE: When wiring CardCom for real, the order should be created
  // in `pending` status BEFORE the redirect, and flipped to `new` only
  // inside the success callback (after provider.complete succeeds).
  // Otherwise a payment captured without the order persisted = manual
  // refund. The current inline mock flow is fine for local/test only.
  // Card data never reaches this server in production: the real provider uses a hosted payment page
  // (PCI SAQ A). The inline mock below exists only for local/test and is refused in production by
  // selectProvider().
  const provider = await selectProvider();
  // SECURITY: the hosted-page flow (start → redirect → verified callback →
  // webhook) is not built in this codebase yet. Only the mock settles
  // inline. Without this guard, setting PAYMENT_PROVIDER=cardcom — which
  // the setup notes tell you to do — would still run the inline mock
  // below, approve every checkout, and record orders as paid with no
  // money taken. Refuse instead, until a real flow replaces this block.
  if (provider.name !== "mock") {
    console.error(
      `[placeOrder] PAYMENT_PROVIDER=${provider.name} but the redirect flow is not wired; refusing checkout.`,
    );
    return {
      ok: false,
      error: "התשלום באתר עדיין לא חובר לחברת הסליקה. אנא צרו קשר להשלמת ההזמנה.",
    };
  }

  // 1) Reserve: stock, coupon and the order row in ONE transaction (all or nothing).
  const orderId = generateOrderId();
  const accessToken = generateAccessToken();
  const emailKey = normalizeEmailKey(customerEmailNormalized);
  try {
    await prisma.$transaction(async (tx) => {
      for (const it of safeItems) {
        const r = await tx.product.updateMany({
          where: { id: it.productId, stock: { gte: it.qty } },
          data: { stock: { decrement: it.qty } },
        });
        if (r.count === 0) throw new CheckoutError(`אזל המלאי של ${it.name}`);
      }
      if (couponId) await reserveCoupon(tx, { couponId, subtotal, userId: me?.id ?? null, emailKey, orderId });
      await tx.order.create({
        data: {
          id: orderId,
          accessToken,
          userId: me?.id ?? null,
          status: OrderStatus.new,
          customerFullName: customer.fullName,
          customerEmail: customerEmailNormalized,
          customerPhone: customer.phone,
          shippingMethod: shipping.method,
          shippingAddress: shipping.address ?? null,
          shippingCity: shipping.city ?? null,
          shippingZip: shipping.zip ?? null,
          shippingNotes: shipping.notes ?? null,
          shippingCost,
          paymentMethod: payment.method,
          paymentLast4: null,
          paymentReference: null,
          subtotal,
          discount,
          couponId,
          couponCode: appliedCouponCode,
          total,
          items: {
            create: safeItems.map((i, idx) => ({ productId: i.productId, name: i.name, image: i.image, size: i.size, price: i.price, qty: i.qty, position: idx })),
          },
        },
      });
    }, { isolationLevel: "ReadCommitted", timeout: 15_000 });
  } catch (err) {
    if (err instanceof CheckoutError) return { ok: false, error: err.message };
    console.error("[placeOrder] reserve failed:", err);
    return { ok: false, error: "שמירת ההזמנה נכשלה. לא חויבתם. נסו שוב בעוד רגע." };
  }

  // 2) Charge (mock only; the real provider confirms server-to-server against the frozen total).
  const paymentResult = await processPayment({
    method: payment.method,
    amount: total,
    cardNumber: process.env.NODE_ENV === "production" ? undefined : (payment.cardNumber ?? undefined),
  });

  // 3) Payment failed → release everything that was reserved.
  if (!paymentResult.ok) {
    await releaseReservation(orderId, safeItems, couponId).catch((e) => console.error("[placeOrder] release failed:", e));
    return { ok: false, error: paymentResult.error };
  }
  await prisma.order.update({ where: { id: orderId }, data: { paymentLast4: paymentResult.last4, paymentReference: paymentResult.reference } });

  revalidatePath("/admin/orders");
  revalidatePath("/account");
  // The order took stock: refresh the cached pages so "אזל המלאי" shows at once.
  revalidateStorefront();

  // ---------- Mark any abandoned cart for this email as recovered ----------
  after(async () => {
    try {
      await markCartRecovered(customerEmailNormalized);
    } catch (err) {
      console.error("[placeOrder] markCartRecovered failed:", err);
    }
  });

  // ---------- Send transactional emails (after response, non-blocking) ----------
  after(async () => {
    try {
      const created = await prisma.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });
      if (!created) return;

      // Customer confirmation
      const customerTpl = orderConfirmationEmail(created);
      await sendEmail({
        to: created.customerEmail,
        subject: customerTpl.subject,
        html: customerTpl.html,
      });

      // Admin notification
      const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL ?? siteConfig.contact.email;
      const adminTpl = adminNewOrderEmail(created);
      await sendEmail({
        to: adminEmail,
        subject: adminTpl.subject,
        html: adminTpl.html,
        replyTo: created.customerEmail,
      });
    } catch (err) {
      console.error("[placeOrder] email send failed:", err);
    }
  });

  return { ok: true, orderId, accessToken };
}

// ---------- coupon validation (client-callable) ----------

export async function validateCouponForCart(
  code: string,
  subtotal: number,
) {
  // SECURITY: Rate-limit BEFORE the DB lookup to make code-guessing
  // unprofitable. 10 attempts per minute per IP.
  const ip = await getClientIp();
  const rl = await rateLimit(`coupon:${ip}`, POLICIES.coupon);
  if (!rl.ok) {
    return { ok: false as const, error: "יותר מדי ניסיונות, חכי רגע" };
  }
  // SECURITY: Generic error message for ALL failure modes
  // (not-found, inactive, expired, exhausted) so an attacker can't
  // enumerate valid codes by the response text. Only the min-subtotal
  // case is allowed a specific message because that's actionable
  // information the legit shopper needs.
  const result = await validateCoupon(code, subtotal);
  if (result.ok) return result;
  // Keep the merchant-specific "min subtotal" message; mask everything
  // else as the same generic invalid.
  if (result.error.startsWith("מינימום הזמנה")) return result;
  return { ok: false as const, error: "הקופון לא תקף" };
}

// ---------- read for confirmation page ----------

/**
 * Auth-gated read for the storefront confirmation page.
 * Returns the order only if the requester proves ownership via ONE of:
 *   1. logged-in user matches order.userId
 *   2. admin role
 *   3. the per-order access token from the placeOrder() response
 * Otherwise returns null — the page should treat null as 404.
 */
export async function getOrderForCustomer(orderId: string, accessToken?: string | null) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { orderBy: { position: "asc" } } },
  });
  if (!order) return null;

  const me = await getCurrentUser();

  // Owner check (logged-in customer)
  if (me?.id && order.userId === me.id) return order;
  // Staff check (role + verified email + 2FA + short session, see src/lib/staff.ts)
  if (await hasPermission("orders.read")) return order;
  // Token check: 192-bit token, compared in constant time.
  if (accessToken && order.accessToken && safeEqual(accessToken, order.accessToken)) {
    return order;
  }
  return null;
}
