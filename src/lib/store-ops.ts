import "server-only";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requirePermission, type StaffUser } from "@/lib/staff";
import type { Permission } from "@/lib/rbac";
import { getClientIp } from "@/lib/rate-limit";
import { headers } from "next/headers";
import { after } from "next/server";
import { slugify } from "@/lib/admin/import/utils";
import { uniqueProductSlug, uniqueProductSku } from "@/lib/admin/unique-slug";
import { displaySku } from "@/lib/sku";

/**
 * Store operations shared by the admin UI and the AI assistant. Every write:
 *   1. checks the caller's permission (same rules for a person and for the assistant acting for them),
 *   2. validates input with zod,
 *   3. writes the change and an append-only audit row in ONE transaction,
 *   4. returns before/after so the assistant can offer undo.
 * Money is whole shekels (Int) everywhere in this store.
 */

export type Actor = { staff: StaffUser; source: "human" | "ai"; meta?: Record<string, unknown> };
export type Change = { resourceType: string; resourceId: string; before: unknown; after: unknown; summary: string };

export class OpError extends Error {}

async function actor(permission: Permission, source: Actor["source"], meta?: Actor["meta"], stepUp = false): Promise<Actor> {
  const staff = await requirePermission(permission, { stepUp });
  return { staff, source, meta };
}

async function requestContext() {
  let ip: string | null = null;
  let userAgent: string | null = null;
  try {
    ip = await getClientIp();
    userAgent = (await headers()).get("user-agent");
  } catch {}
  return { ip, userAgent };
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function writeAudit(tx: Tx, a: Actor, action: string, c: Omit<Change, "summary">) {
  const ctx = await requestContext();
  await tx.auditLog.create({
    data: {
      userId: a.staff.id,
      action,
      resourceType: c.resourceType,
      resourceId: c.resourceId,
      before: (c.before ?? undefined) as object | undefined,
      after: (c.after ?? undefined) as object | undefined,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      source: a.source,
      meta: (a.meta ?? undefined) as object | undefined,
    },
  });
}

async function findProduct(tx: Tx | typeof prisma, slug: string) {
  const p = await tx.product.findUnique({ where: { slug } });
  if (!p) throw new OpError(`לא נמצא מוצר ${slug}`);
  return p;
}

// ---------------------------------------------------------------- reads (no PII)

export async function opSearchProducts(input: { query?: string; category?: string; limit?: number }) {
  await requirePermission("products.read");
  const q = input.query?.trim();
  const rows = await prisma.product.findMany({
    where: {
      ...(input.category ? { category: { slug: input.category } } : {}),
      ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { nameEn: { contains: q, mode: "insensitive" } }, { sku: { contains: q, mode: "insensitive" } }, { slug: { contains: q.toLowerCase() } }] } : {}),
    },
    include: { category: { select: { slug: true, name: true } } },
    orderBy: { sortOrder: "asc" },
    take: Math.min(input.limit ?? 50, 100),
  });
  return rows.map((p) => ({
    slug: p.slug, name: p.name, sku: displaySku(p.sku), category: p.category.slug, price: p.price,
    originalPrice: p.originalPrice, stock: p.stock,
    active: p.isActive, featured: p.isFeatured,
  }));
}

export async function opGetProduct(slug: string) {
  await requirePermission("products.read");
  const p = await findProduct(prisma, slug);
  return {
    slug: p.slug, name: p.name, nameEn: p.nameEn, sku: displaySku(p.sku), meta: p.meta, price: p.price, originalPrice: p.originalPrice,
    stock: p.stock, active: p.isActive, featured: p.isFeatured, image: p.image, images: p.images,
    description: p.description, specs: p.specs, sizes: p.sizes, careInstructions: p.careInstructions,
  };
}

export async function opSalesReport(input: { days: number }) {
  await requirePermission("reports.read");
  const since = new Date(Date.now() - Math.min(Math.max(input.days, 1), 365) * 86_400_000);
  const orders = await prisma.order.findMany({
    where: { createdAt: { gte: since }, status: { not: "cancelled" } },
    select: { total: true, createdAt: true, items: { select: { name: true, qty: true, price: true } } },
  });
  const byProduct = new Map<string, { qty: number; revenue: number }>();
  for (const o of orders) for (const it of o.items) {
    const r = byProduct.get(it.name) ?? { qty: 0, revenue: 0 };
    r.qty += it.qty; r.revenue += it.qty * it.price; byProduct.set(it.name, r);
  }
  return {
    days: input.days,
    orders: orders.length,
    revenue: orders.reduce((s, o) => s + o.total, 0),
    topProducts: [...byProduct.entries()].sort((a, b) => b[1].revenue - a[1].revenue).slice(0, 10).map(([name, v]) => ({ name, ...v })),
  };
}

/** Orders for the assistant: customer identity is masked (it never needs names, emails or phones). */
export async function opListOrders(input: { status?: string; limit?: number }) {
  await requirePermission("orders.read");
  const rows = await prisma.order.findMany({
    where: input.status ? { status: input.status as never } : {},
    orderBy: { createdAt: "desc" },
    take: Math.min(input.limit ?? 20, 50),
    select: { id: true, status: true, total: true, createdAt: true, shippingCity: true, _count: { select: { items: true } } },
  });
  return rows.map((o) => ({ id: o.id, status: o.status, total: o.total, items: o._count.items, city: o.shippingCity, createdAt: o.createdAt.toISOString() }));
}

// ---------------------------------------------------------------- writes

const priceSchema = z.number().int().min(1).max(200_000);
const text = (max: number) => z.string().trim().min(1).max(max);
/** Store copy never uses dashes (house rule), so reject them at the source. */
const noDash = (s: string) => !/[–—]|\s-\s/.test(s);
const copy = (max: number) => text(max).refine(noDash, "בלי מקפים בטקסט באתר, להשתמש בפסיק או בנקודתיים");

/** Marketing description: paragraphs separated by line breaks. Facts live in `specs`. */
export const contentSchema = z.object({
  slug: z.string().max(120),
  name: copy(120).optional(),
  meta: copy(200).optional(),
  description: copy(5000).optional(),
  careInstructions: copy(2000).nullable().optional(),
}).strict();

export async function opUpdateContent(input: z.infer<typeof contentSchema>, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("products.write", source, meta);
  const data = contentSchema.parse(input);
  const { slug, ...fields } = data;
  return prisma.$transaction(async (tx) => {
    const p = await findProduct(tx, slug);
    const before = Object.fromEntries(Object.keys(fields).map((k) => [k, (p as Record<string, unknown>)[k]]));
    await tx.product.update({ where: { id: p.id }, data: fields });
    const c = { resourceType: "product", resourceId: p.slug, before, after: fields };
    await writeAudit(tx, a, "product:content:update", c);
    return { ...c, summary: `עודכן התוכן של ${p.name}` };
  });
}

/** Rows arrive as [label, value]; the store keeps them as an object. */
const specRows = z.array(z.tuple([copy(60), copy(300)])).max(40);

export const specsSchema = z.object({
  slug: z.string().max(120),
  specs: specRows.min(1),
}).strict();

export async function opSetSpecs(input: z.infer<typeof specsSchema>, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("products.write", source, meta);
  const d = specsSchema.parse(input);
  return prisma.$transaction(async (tx) => {
    const p = await findProduct(tx, d.slug);
    const before = { specs: p.specs };
    const after = { specs: Object.fromEntries(d.specs) };
    await tx.product.update({ where: { id: p.id }, data: after });
    const c = { resourceType: "product", resourceId: p.slug, before, after };
    await writeAudit(tx, a, "product:specs:update", c);
    return { ...c, summary: `עודכן המפרט של ${p.name} (${d.specs.length} שורות)` };
  });
}

export async function opSetPrice(input: { slug: string; price: number }, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("products.price", source, meta);
  const price = priceSchema.parse(input.price);
  return prisma.$transaction(async (tx) => {
    const p = await findProduct(tx, input.slug);
    await tx.product.update({ where: { id: p.id }, data: { price } });
    const c = { resourceType: "product", resourceId: p.slug, before: { price: p.price }, after: { price } };
    await writeAudit(tx, a, "product:price:update", c);
    return { ...c, summary: `${p.name}: ₪${p.price} ← ₪${price}` };
  });
}

export async function opSetStock(input: { slug: string; stock: number }, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("products.write", source, meta);
  const stock = z.number().int().min(0).max(1_000_000).parse(input.stock);
  const r = await prisma.$transaction(async (tx) => {
    const p = await findProduct(tx, input.slug);
    await tx.product.update({ where: { id: p.id }, data: { stock } });
    const c = { resourceType: "product", resourceId: p.slug, before: { stock: p.stock }, after: { stock } };
    await writeAudit(tx, a, "product:stock:update", c);
    return { productId: p.id, restocked: p.stock <= 0 && stock > 0, change: { ...c, summary: `מלאי ${p.name}: ${p.stock} ← ${stock}` } };
  });
  // Same as the product form: people who asked to hear about this product get their email.
  if (r.restocked) {
    after(async () => {
      const { notifyRestockWaitlist } = await import("@/lib/restock");
      await notifyRestockWaitlist(r.productId).catch((e) => console.error("[store-ops] restock emails failed", e));
    });
  }
  return r.change;
}

export async function opSetActive(input: { slug: string; active: boolean }, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("products.write", source, meta);
  return prisma.$transaction(async (tx) => {
    const p = await findProduct(tx, input.slug);
    await tx.product.update({ where: { id: p.id }, data: { isActive: input.active } });
    const c = { resourceType: "product", resourceId: p.slug, before: { isActive: p.isActive }, after: { isActive: input.active } };
    await writeAudit(tx, a, "product:active:update", c);
    return { ...c, summary: `${p.name} ${input.active ? "מוצג באתר" : "הוסתר מהאתר"}` };
  });
}

/** Bulk price change: always a proposal for the assistant; for people it needs a fresh login. */
export const bulkPriceSchema = z.object({
  slugs: z.array(z.string().max(120)).min(1).max(200),
  percent: z.number().min(-70).max(200),
  roundTo9: z.boolean().default(true),
}).strict();

export function plannedPrice(price: number, percent: number, roundTo9: boolean) {
  let next = Math.round(price * (1 + percent / 100));
  if (roundTo9) next = Math.max(9, Math.round(next / 10) * 10 - 1);
  return Math.max(1, next);
}

export async function planBulkPrice(input: z.infer<typeof bulkPriceSchema>) {
  await requirePermission("products.price");
  const d = bulkPriceSchema.parse(input);
  const rows = await prisma.product.findMany({ where: { slug: { in: d.slugs } }, select: { slug: true, name: true, price: true } });
  if (rows.length !== new Set(d.slugs).size) throw new OpError("חלק מהמוצרים לא נמצאו");
  return rows.map((r) => ({ slug: r.slug, name: r.name, before: r.price, after: plannedPrice(r.price, d.percent, d.roundTo9) }));
}

export async function opBulkPrice(input: z.infer<typeof bulkPriceSchema>, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change[]> {
  const a = await actor("products.price", source, meta, source === "human");
  const plan = await planBulkPrice(input);
  return prisma.$transaction(async (tx) => {
    const out: Change[] = [];
    for (const r of plan) {
      await tx.product.update({ where: { slug: r.slug }, data: { price: r.after } });
      const c = { resourceType: "product", resourceId: r.slug, before: { price: r.before }, after: { price: r.after } };
      await writeAudit(tx, a, "product:price:bulk", c);
      out.push({ ...c, summary: `${r.name}: ₪${r.before} ← ₪${r.after}` });
    }
    return out;
  });
}

/** JSON with sorted keys: Postgres JSONB does not keep key order, so plain stringify would see fake differences. */
function stable(v: unknown): string {
  return JSON.stringify(v ?? null, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
}

/** Which assistant changes have an automatic undo (order status and coupons are reverted by hand). */
export const UNDOABLE = new Set(["product"]);

/** Revert one change made by the assistant (only fields it changed, only if nobody changed them since). */
export async function opUndo(change: { resourceType: string; resourceId: string; before: unknown; after: unknown }, meta?: Actor["meta"]) {
  const perm: Permission = (change.after as { price?: number })?.price !== undefined ? "products.price" : "products.write";
  const a = await actor(perm, "human", meta);
  const before = change.before as Record<string, unknown>;
  const after = change.after as Record<string, unknown>;
  return prisma.$transaction(async (tx) => {
    if (change.resourceType === "product" && change.before === null) {
      // Undo of a product the assistant created: only while it is still hidden and never sold.
      const p = await findProduct(tx, change.resourceId);
      if (p.isActive) throw new OpError("המוצר כבר מוצג באתר, אז לא מוחקים אותו אוטומטית. אפשר להסתיר אותו.");
      if (await tx.orderItem.count({ where: { productId: p.id } })) throw new OpError("למוצר יש הזמנות, אז הוא לא נמחק.");
      await tx.product.delete({ where: { id: p.id } });
    } else if (change.resourceType === "product") {
      const p = await findProduct(tx, change.resourceId);
      for (const k of Object.keys(after)) {
        if (stable((p as Record<string, unknown>)[k]) !== stable(after[k])) throw new OpError("השדה שונה מאז, אז לא מבטלים אוטומטית. כדאי לבדוק ידנית.");
      }
      await tx.product.update({ where: { id: p.id }, data: before as object });
    } else throw new OpError("אי אפשר לבטל את סוג השינוי הזה");
    await writeAudit(tx, a, "ai:change:undo", { resourceType: change.resourceType, resourceId: change.resourceId, before: after, after: before });
  });
}

// ---------------------------------------------------------------- catalog intake (assistant)

export const createProductSchema = z.object({
  categorySlug: z.string().max(120),
  name: copy(120),
  nameEn: z.string().trim().max(120).optional(),
  sku: z.string().trim().max(80).nullable().optional(),
  meta: copy(200).optional(),
  price: priceSchema,
  description: copy(5000).optional(),
  specs: specRows.default([]),
}).strict();

/** Shown until a real photo is added; a product with it stays hidden. */
const PLACEHOLDER_IMAGE = "/brand/logo.png";

/** New products start HIDDEN (isActive=false, stock 0) until a person reviews and shows them. */
export async function opCreateProduct(input: z.infer<typeof createProductSchema>, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("products.write", source, meta);
  await requirePermission("products.price"); // setting a price needs the price permission too
  const d = createProductSchema.parse(input);
  const sku = d.sku?.trim() || "";
  if (sku && (await prisma.product.findUnique({ where: { sku }, select: { id: true } }))) throw new OpError(`כבר קיים מוצר עם המק״ט ${sku}`);
  const slug = await uniqueProductSlug(slugify(d.nameEn ?? "") || slugify(sku) || `p-${Date.now().toString(36)}`, null);
  const storedSku = await uniqueProductSku(sku, null);
  return prisma.$transaction(async (tx) => {
    const cat = await tx.category.findUnique({ where: { slug: d.categorySlug } });
    if (!cat) throw new OpError(`אין קטגוריה ${d.categorySlug}`);
    const p = await tx.product.create({
      data: {
        slug, sku: storedSku, categoryId: cat.id, name: d.name, nameEn: d.nameEn ?? "", meta: d.meta ?? "", description: d.description ?? "",
        price: d.price, stock: 0, image: PLACEHOLDER_IMAGE, images: [], specs: Object.fromEntries(d.specs), sizes: [], isActive: false, sortOrder: 999,
      },
    });
    const c = { resourceType: "product", resourceId: p.slug, before: null, after: { name: d.name, sku, price: d.price, category: cat.slug, isActive: false } };
    await writeAudit(tx, a, "product:create", c);
    return { ...c, summary: `נוצר מוצר חדש (מוסתר): ${d.name}${sku ? ` ${sku}` : ""}, ₪${d.price}` };
  });
}

/** Turn an attachment from the chat into a product photo (house style) and add it to the gallery. */
export async function opAddProductImage(input: { slug: string; attachmentId: string; kind: "studio" | "lifestyle"; asMain?: boolean }, userId: string, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("products.write", source, meta);
  const att = await prisma.aiAttachment.findFirst({ where: { id: input.attachmentId, userId } });
  if (!att || !att.mime.startsWith("image/")) throw new OpError("לא נמצאה תמונה מצורפת בשם הזה");
  const { storeProductImage } = await import("@/lib/storage");
  const url = await storeProductImage(att.data, input.kind);
  return prisma.$transaction(async (tx) => {
    const p = await findProduct(tx, input.slug);
    // `images` is the whole gallery, main photo included (same as the product form).
    const stored = (Array.isArray(p.images) ? p.images : []) as string[];
    const hasPhoto = p.image !== PLACEHOLDER_IMAGE;
    const gallery = (stored.length ? stored : [p.image]).filter((u) => u !== PLACEHOLDER_IMAGE);
    if (gallery.length >= 5) throw new OpError("בגלריה כבר יש 5 תמונות. צריך להסיר אחת קודם.");
    const asMain = input.asMain || !hasPhoto;
    const before = { image: p.image, images: p.images };
    const after = { image: asMain ? url : p.image, images: asMain ? [url, ...gallery] : [...gallery, url] };
    await tx.product.update({ where: { id: p.id }, data: after });
    const c = { resourceType: "product", resourceId: p.slug, before, after };
    await writeAudit(tx, a, "product:image:add", c);
    return { ...c, summary: `נוספה תמונה ל${p.name}${input.asMain ? " (ראשית)" : input.kind === "lifestyle" ? " (לייפסטייל)" : ""}` };
  });
}

export async function opMoveCategory(input: { slug: string; categorySlug: string }, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("products.write", source, meta);
  return prisma.$transaction(async (tx) => {
    const p = await findProduct(tx, input.slug);
    const cat = await tx.category.findUnique({ where: { slug: input.categorySlug } });
    if (!cat) throw new OpError(`אין קטגוריה ${input.categorySlug}`);
    await tx.product.update({ where: { id: p.id }, data: { categoryId: cat.id } });
    const c = { resourceType: "product", resourceId: p.slug, before: { categoryId: p.categoryId }, after: { categoryId: cat.id } };
    await writeAudit(tx, a, "product:category:update", c);
    return { ...c, summary: `${p.name} עבר לקטגוריה ${cat.name}` };
  });
}

// ---------------------------------------------------------------- orders and coupons

const STATUS_HE: Record<string, string> = { new: "חדשה", processing: "בטיפול", shipped: "נשלחה", delivered: "נמסרה", cancelled: "בוטלה" };

/** Order status change; shipped/delivered/cancelled email the customer, as from the orders screen. */
export async function opSetOrderStatus(input: { orderId: string; status: "new" | "processing" | "shipped" | "delivered" | "cancelled" }, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("orders.write", source, meta);
  const status = z.enum(["new", "processing", "shipped", "delivered", "cancelled"]).parse(input.status);
  const c = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "orders" WHERE id = ${input.orderId} FOR UPDATE`; // two people cancelling at once must not restore stock twice
    const o = await tx.order.findUnique({ where: { id: input.orderId }, select: { id: true, status: true, items: { select: { productId: true, qty: true } } } });
    if (!o) throw new OpError("ההזמנה לא נמצאה");
    await tx.order.update({ where: { id: o.id }, data: { status } });
    // Same stock rule as the orders screen: cancelling gives the units back, reinstating takes them again.
    const cancelling = status === "cancelled" && o.status !== "cancelled";
    const reinstating = status !== "cancelled" && o.status === "cancelled";
    if (cancelling || reinstating) {
      for (const it of o.items) {
        if (it.productId) await tx.product.update({ where: { id: it.productId }, data: { stock: cancelling ? { increment: it.qty } : { decrement: it.qty } } });
      }
    }
    const ch = { resourceType: "order", resourceId: o.id, before: { status: o.status }, after: { status } };
    await writeAudit(tx, a, "order:status:update", ch);
    return { ...ch, summary: `הזמנה ${o.id}: ${STATUS_HE[o.status]} ← ${STATUS_HE[status]}` };
  });
  if (status === "shipped" || status === "delivered" || status === "cancelled") {
    const [{ sendEmail }, { orderStatusEmail }] = await Promise.all([import("@/lib/email/client"), import("@/lib/email/templates")]);
    const order = await prisma.order.findUnique({ where: { id: input.orderId }, include: { items: true } });
    if (order) {
      const tpl = orderStatusEmail(order);
      sendEmail({ to: order.customerEmail, subject: tpl.subject, html: tpl.html }).catch(() => {});
    }
  }
  return c;
}

export const couponSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{4,20}$/, "קוד: 4 עד 20 אותיות באנגלית וספרות"),
  description: copy(200),
  type: z.enum(["percent", "amount"]),
  value: z.number().int().min(1).max(100_000),
  minSubtotal: z.number().int().min(0).max(100_000).default(0),
  maxUses: z.number().int().min(1).nullable().default(null),
  perUserLimit: z.number().int().min(1).nullable().default(1),
  expiresAt: z.string().datetime().nullable().default(null),
}).strict().refine((d) => d.type !== "percent" || d.value <= 70, { message: "הנחה באחוזים עד 70%" });

export async function opCreateCoupon(input: z.input<typeof couponSchema>, source: Actor["source"] = "human", meta?: Actor["meta"]): Promise<Change> {
  const a = await actor("coupons.write", source, meta);
  const d = couponSchema.parse(input);
  return prisma.$transaction(async (tx) => {
    if (await tx.coupon.findUnique({ where: { code: d.code } })) throw new OpError(`הקוד ${d.code} כבר קיים`);
    const c0 = await tx.coupon.create({ data: { ...d, expiresAt: d.expiresAt ? new Date(d.expiresAt) : null, isActive: true } });
    const c = { resourceType: "coupon", resourceId: c0.code, before: null, after: d };
    await writeAudit(tx, a, "coupon:create", c);
    return { ...c, summary: `נוצר קופון ${d.code}: ${d.type === "percent" ? `${d.value}%` : `₪${d.value}`} הנחה` };
  });
}
