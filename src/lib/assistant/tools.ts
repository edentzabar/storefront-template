import "server-only";
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { can, type Permission, type StaffRole } from "@/lib/rbac";
import {
  opSearchProducts, opGetProduct, opListOrders, opSalesReport,
  opUpdateContent, contentSchema, opSetSpecs, specsSchema, opSetPrice, opSetStock, opSetActive,
  planBulkPrice, bulkPriceSchema, type Change,
  opCreateProduct, createProductSchema, opMoveCategory, opAddProductImage,   opSetOrderStatus, couponSchema, } from "@/lib/store-ops";

/**
 * The assistant's tools. Each one maps to a store operation (src/lib/store-ops.ts) — the same code
 * path the admin buttons use — so it can never do more than the person chatting.
 *   read  → runs, returns data (customer identity is never included)
 *   small → runs immediately, logged in AiChange so the person can undo it from the chat
 *   big   → never runs here: creates an AiProposal the person approves or rejects in the UI
 */

export type ToolCtx = { userId: string; role: StaffRole; conversationId: string; toolUseId: string };
export type ToolOutcome =
  | { kind: "data"; data: unknown }
  | { kind: "change"; changes: (Change & { changeId: string })[] }
  | { kind: "proposal"; proposalId: string; preview: ProposalPreview };

export type ProposalPreview = { title: string; rows: { label: string; before: string; after: string }[]; note?: string };

type ToolDef = {
  name: string;
  description: string;
  permission: Permission;
  schema: z.ZodType;
  run: (input: never, ctx: ToolCtx) => Promise<ToolOutcome>;
};

/** Price changes bigger than this (either direction) become a proposal instead of running directly. */
const MAX_DIRECT_PRICE_CHANGE = 0.25;
const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

async function logChanges(ctx: ToolCtx, tool: string, changes: Change[]) {
  const out: (Change & { changeId: string })[] = [];
  for (const c of changes) {
    const row = await prisma.aiChange.create({
      data: { userId: ctx.userId, conversationId: ctx.conversationId, tool, resourceType: c.resourceType, resourceId: c.resourceId, before: (c.before ?? Prisma.JsonNull) as object, after: (c.after ?? Prisma.JsonNull) as object, summary: c.summary },
    });
    out.push({ ...c, changeId: row.id });
  }
  return out;
}

async function propose(ctx: ToolCtx, tool: string, input: unknown, permission: Permission, preview: ProposalPreview): Promise<ToolOutcome> {
  const row = await prisma.aiProposal.create({
    data: { conversationId: ctx.conversationId, userId: ctx.userId, tool, input: input as object, preview: preview as object, permission, expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS) },
  });
  return { kind: "proposal", proposalId: row.id, preview };
}

const meta = (ctx: ToolCtx) => ({ via: "assistant", conversationId: ctx.conversationId, toolUseId: ctx.toolUseId });

const DEFS: ToolDef[] = [
  {
    name: "search_products",
    description: "Search the catalog by name, SKU or slug, optionally within a category slug (see list_categories). Returns price, stock, active and featured flags.",
    permission: "products.read",
    schema: z.object({ query: z.string().max(80).optional(), category: z.string().max(40).optional(), limit: z.number().int().min(1).max(100).optional() }),
    run: async (i: { query?: string; category?: string; limit?: number }) => ({ kind: "data", data: await opSearchProducts(i) }),
  },
  {
    name: "get_product",
    description: "Full details of one product by slug: texts, specs, sizes, images, price and stock.",
    permission: "products.read",
    schema: z.object({ slug: z.string().max(120) }),
    run: async (i: { slug: string }) => ({ kind: "data", data: await opGetProduct(i.slug) }),
  },
  {
    name: "list_orders",
    description: "Recent orders (id, status, total, item count, city, date). Customer names, emails and phones are deliberately not available to you.",
    permission: "orders.read",
    schema: z.object({ status: z.enum(["new", "processing", "shipped", "delivered", "cancelled"]).optional(), limit: z.number().int().min(1).max(50).optional() }),
    run: async (i: { status?: string; limit?: number }) => ({ kind: "data", data: await opListOrders(i) }),
  },
  {
    name: "sales_report",
    description: "Revenue, order count and top 10 products by revenue for the last N days (not counting cancelled orders).",
    permission: "reports.read",
    schema: z.object({ days: z.number().int().min(1).max(365) }),
    run: async (i: { days: number }) => ({ kind: "data", data: await opSalesReport(i) }),
  },
  {
    name: "update_product_content",
    description: "Change a product's texts: name, meta (one short line under the name), description (marketing text, never repeating spec facts), careInstructions. Runs immediately and can be undone. Store copy rule: no dashes; use commas or colons.",
    permission: "products.write",
    schema: contentSchema,
    run: async (i: z.infer<typeof contentSchema>, ctx) => ({ kind: "change", changes: await logChanges(ctx, "update_product_content", [await opUpdateContent(i, "ai", meta(ctx))]) }),
  },
  {
    name: "set_product_specs",
    description: "Replace a product's technical specs table with [label, value] rows. Split mixed Hebrew/English values into separate rows when possible (e.g. מתח and הספק). Runs immediately and can be undone.",
    permission: "products.write",
    schema: specsSchema,
    run: async (i: z.infer<typeof specsSchema>, ctx) => ({ kind: "change", changes: await logChanges(ctx, "set_product_specs", [await opSetSpecs(i, "ai", meta(ctx))]) }),
  },
  {
    name: "set_price",
    description: "Set one product's price in whole shekels. A change of up to 25% runs immediately (undoable); a bigger change is prepared as a proposal for the person to approve.",
    permission: "products.price",
    schema: z.object({ slug: z.string().max(120), price: z.number().int().min(1).max(200000) }),
    run: async (i: { slug: string; price: number }, ctx) => {
      const p = await opGetProduct(i.slug);
      const ratio = Math.abs(i.price - p.price) / p.price;
      if (ratio > MAX_DIRECT_PRICE_CHANGE) {
        return propose(ctx, "set_price", i, "products.price", { title: `שינוי מחיר חריג (${Math.round(ratio * 100)}%)`, rows: [{ label: p.name, before: `₪${p.price}`, after: `₪${i.price}` }] });
      }
      return { kind: "change", changes: await logChanges(ctx, "set_price", [await opSetPrice(i, "ai", meta(ctx))]) };
    },
  },
  {
    name: "set_stock",
    description: "Set stock for a product. Runs immediately and can be undone.",
    permission: "products.write",
    schema: z.object({ slug: z.string().max(120), stock: z.number().int().min(0).max(1000000) }),
    run: async (i: { slug: string; stock: number }, ctx) => ({ kind: "change", changes: await logChanges(ctx, "set_stock", [await opSetStock(i, "ai", meta(ctx))]) }),
  },
  {
    name: "set_product_visibility",
    description: "Show (active=true) or hide (active=false) a product on the site. Runs immediately and can be undone.",
    permission: "products.write",
    schema: z.object({ slug: z.string().max(120), active: z.boolean() }),
    run: async (i: { slug: string; active: boolean }, ctx) => ({ kind: "change", changes: await logChanges(ctx, "set_product_visibility", [await opSetActive(i, "ai", meta(ctx))]) }),
  },
  {
    name: "propose_bulk_price_change",
    description: "Prepare a price change by percent for several products (e.g. a sale). Never runs by itself: it creates a proposal with a before/after table that the person approves in the chat. roundTo9 rounds to a price ending in 9.",
    permission: "products.price",
    schema: bulkPriceSchema,
    run: async (i: z.infer<typeof bulkPriceSchema>, ctx) => {
      const plan = await planBulkPrice(i);
      return propose(ctx, "bulk_price_change", i, "products.price", {
        title: `שינוי מחיר של ${i.percent > 0 ? "+" : ""}${i.percent}% ל-${plan.length} מוצרים`,
        rows: plan.map((r) => ({ label: r.name, before: `₪${r.before}`, after: `₪${r.after}` })),
      });
    },
  },

  // ---------------------------------------------------------------- catalog intake
  {
    name: "list_categories",
    description: "The store's categories (slug, name, product count). Use before creating or moving a product.",
    permission: "products.read",
    schema: z.object({}),
    run: async () => ({
      kind: "data",
      data: (await prisma.category.findMany({ orderBy: { sortOrder: "asc" }, select: { slug: true, name: true, _count: { select: { products: true } } } }))
        .map((c) => ({ slug: c.slug, name: c.name, products: c._count.products })),
    }),
  },
  {
    name: "create_product",
    description: "Add a new product, e.g. from a supplier catalog the person attached. It is created HIDDEN with stock 0; the person reviews it and then you (or they) show it. Check with search_products first that the model does not already exist. Fill only facts that appear in the source; leave out anything unknown. description is short marketing text that never repeats spec facts; specs are [label, value] rows from the source (specsSource 'catalog', or 'manual' when they come from a user manual). After creating, add images with add_product_image and a manual with set_product_manual when attachments exist.",
    permission: "products.write",
    schema: createProductSchema,
    run: async (i: z.infer<typeof createProductSchema>, ctx) => ({ kind: "change", changes: await logChanges(ctx, "create_product", [await opCreateProduct(i, "ai", meta(ctx))]) }),
  },
  {
    name: "move_product_category",
    description: "Move a product to another category (slug from list_categories). Runs immediately and can be undone.",
    permission: "products.write",
    schema: z.object({ slug: z.string().max(120), categorySlug: z.string().max(40) }),
    run: async (i: { slug: string; categorySlug: string }, ctx) => ({ kind: "change", changes: await logChanges(ctx, "move_product_category", [await opMoveCategory(i, "ai", meta(ctx))]) }),
  },
  {
    name: "add_product_image",
    description: "Turn an image the person attached (by its attachmentId) into a product photo in the store's style and add it to the product's gallery. kind 'studio' = product on a plain background (trimmed and centred on white); 'lifestyle' = product in use in a real setting (always placed last). asMain makes it the main photo. Max 5 photos per product.",
    permission: "products.write",
    schema: z.object({ slug: z.string().max(120), attachmentId: z.string().max(40), kind: z.enum(["studio", "lifestyle"]), asMain: z.boolean().optional() }),
    run: async (i: { slug: string; attachmentId: string; kind: "studio" | "lifestyle"; asMain?: boolean }, ctx) => ({ kind: "change", changes: await logChanges(ctx, "add_product_image", [await opAddProductImage(i, ctx.userId, "ai", meta(ctx))]) }),
  },

  // ---------------------------------------------------------------- orders and coupons
  {
    name: "get_order",
    description: "One order by id: status, items (with size), totals, shipping city, payment status, dates. No customer identity.",
    permission: "orders.read",
    schema: z.object({ orderId: z.string().max(40) }),
    run: async (i: { orderId: string }) => {
      const o = await prisma.order.findUnique({ where: { id: i.orderId }, include: { items: true } });
      if (!o) throw new Error("ההזמנה לא נמצאה");
      const r = o as unknown as Record<string, unknown>;
      return { kind: "data", data: { id: o.id, status: o.status, createdAt: o.createdAt, total: r.total, subtotal: r.subtotal, shipping: r.shipping, discount: r.discount, paymentStatus: r.paymentStatus, city: r.shippingCity ?? r.city, items: o.items.map((it) => ({ name: it.name, size: it.size, qty: it.qty, price: it.price })) } };
    },
  },
  {
    name: "update_order_status",
    description: "Move an order to processing, shipped or delivered (shipped and delivered email the customer). Cancelling is prepared as a proposal for the person to approve, since it emails the customer and stops the order.",
    permission: "orders.write",
    schema: z.object({ orderId: z.string().max(40), status: z.enum(["new", "processing", "shipped", "delivered", "cancelled"]) }),
    run: async (i: { orderId: string; status: "new" | "processing" | "shipped" | "delivered" | "cancelled" }, ctx) => {
      if (i.status === "cancelled") {
        const o = await prisma.order.findUnique({ where: { id: i.orderId }, select: { id: true, status: true } });
        if (!o) throw new Error("ההזמנה לא נמצאה");
        return propose(ctx, "set_order_status", i, "orders.write", { title: `ביטול הזמנה ${o.id}`, rows: [{ label: "סטטוס", before: o.status, after: "בוטלה" }], note: "הלקוח יקבל מייל על הביטול. החזר כספי נעשה בנפרד מול חברת הסליקה." });
      }
      return { kind: "change", changes: await logChanges(ctx, "update_order_status", [await opSetOrderStatus(i, "ai", meta(ctx))]) };
    },
  },
  {
    name: "propose_coupon",
    description: "Prepare a discount coupon: code (4 to 20 English letters/digits), description, type percent (up to 70) or amount (whole shekels), minimum order, total uses cap, per customer limit, expiry (ISO date). Never runs by itself: the person approves it in the chat.",
    permission: "coupons.write",
    schema: couponSchema,
    run: async (i: z.infer<typeof couponSchema>, ctx) =>
      propose(ctx, "create_coupon", i, "coupons.write", {
        title: `קופון חדש ${i.code}`,
        rows: [
          { label: "הנחה", before: "", after: i.type === "percent" ? `${i.value}%` : `₪${i.value}` },
          { label: "מינימום הזמנה", before: "", after: i.minSubtotal ? `₪${i.minSubtotal}` : "ללא" },
          { label: "שימושים", before: "", after: `${i.maxUses ?? "ללא הגבלה"}, ${i.perUserLimit ?? "ללא הגבלה"} ללקוח` },
          { label: "תוקף", before: "", after: i.expiresAt ? new Date(i.expiresAt).toLocaleDateString("he-IL") : "ללא" },
        ],
        note: i.description,
      }),
  },
];

/** Tools this person may use, in a fixed order (stable for prompt caching). */
export function toolsFor(role: StaffRole) {
  return DEFS.filter((d) => can(role, d.permission));
}

export function toApiTools(defs: ToolDef[]): Anthropic.Beta.BetaTool[] {
  return defs.map((d) => ({
    name: d.name,
    description: d.description,
    input_schema: z.toJSONSchema(d.schema, { target: "draft-7" }) as Anthropic.Beta.BetaTool.InputSchema,
  }));
}

export async function runTool(name: string, rawInput: unknown, ctx: ToolCtx): Promise<ToolOutcome> {
  const def = toolsFor(ctx.role).find((d) => d.name === name);
  if (!def) throw new Error(`הכלי ${name} לא זמין לך`);
  const parsed = def.schema.safeParse(rawInput);
  if (!parsed.success) throw new Error(`קלט לא תקין: ${parsed.error.issues.map((x) => `${x.path.join(".")} ${x.message}`).join("; ")}`);
  return def.run(parsed.data as never, ctx);
}
