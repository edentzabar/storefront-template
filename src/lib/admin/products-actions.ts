"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { isAdmin } from "@/lib/session";
import {
  uniqueProductSlug,
  uniqueProductSku,
  retryOnUniqueViolation,
} from "./unique-slug";

// SECURITY: Every string field gets a hard .max() to prevent unbounded
// writes that could bloat the DB or hit Postgres column limits awkwardly.
const productSchema = z.object({
  slug: z.string().min(1, "slug חובה").max(120).regex(/^[a-z0-9-]+$/, "slug: אותיות קטנות באנגלית, מספרים, מקפים"),
  categoryId: z.string().min(1, "בחרו קטגוריה").max(60),
  name: z.string().min(1, "שם חובה").max(200),
  nameEn: z.string().max(200).default(""),
  meta: z.string().max(200).default(""),
  description: z.string().max(20_000).default(""),
  price: z.coerce.number().int().min(0, "מחיר לא תקין").max(100_000_00),
  originalPrice: z.coerce.number().int().min(0).max(100_000_00).nullable().optional(),
  badge: z.string().max(40).nullable().optional(),
  badgeType: z.string().max(40).nullable().optional(),
  // Optional — gated by the global products.skuEnabled setting +
  // a per-product toggle. Empty string is the canonical "no SKU".
  sku: z.string().max(80).default(""),
  stock: z.coerce.number().int().min(0).max(100_000).default(0),
  image: z.string().min(1, "תמונה ראשית חובה").max(2000),
  imagesText: z.string().max(8_000).default(""), // newline-separated paths
  specsText: z.string().max(8_000).default(""), // "key: value" per line
  sizesText: z.string().max(2_000).default(""), // comma-separated
  careInstructions: z.string().max(4_000).nullable().optional(),
  sortOrder: z.coerce.number().int().default(0),
  isActive: z.coerce.boolean().default(true),
  isFeatured: z.coerce.boolean().default(false),
}).refine(
  (d) => d.originalPrice == null || d.originalPrice >= d.price,
  {
    path: ["originalPrice"],
    message: "המחיר המקורי חייב להיות גדול או שווה למחיר הנוכחי",
  },
);

export type ProductFormState = {
  ok: boolean;
  error?: string;
  fieldErrors?: Partial<Record<keyof z.infer<typeof productSchema>, string>>;
};

function parseTextLists(input: z.infer<typeof productSchema>) {
  const images = input.imagesText
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (images.length === 0) images.push(input.image);

  const specs: Record<string, string> = {};
  for (const line of input.specsText.split(/\r?\n/)) {
    const [key, ...rest] = line.split(":");
    if (!key || rest.length === 0) continue;
    const k = key.trim();
    const v = rest.join(":").trim();
    if (k && v) specs[k] = v;
  }

  const sizes = input.sizesText
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return { images, specs, sizes };
}

function formDataToObject(formData: FormData) {
  const obj: Record<string, FormDataEntryValue | boolean> = {};
  for (const [k, v] of formData.entries()) obj[k] = v;
  // Convert checkbox values
  obj.isActive = formData.get("isActive") === "on" || formData.get("isActive") === "true";
  obj.isFeatured = formData.get("isFeatured") === "on" || formData.get("isFeatured") === "true";
  // Empty originalPrice → null
  if (obj.originalPrice === "") obj.originalPrice = null as unknown as FormDataEntryValue;
  if (obj.badge === "") obj.badge = null as unknown as FormDataEntryValue;
  if (obj.badgeType === "") obj.badgeType = null as unknown as FormDataEntryValue;
  if (obj.careInstructions === "") obj.careInstructions = null as unknown as FormDataEntryValue;
  return obj;
}

async function assertAdmin() {
  if (!(await isAdmin())) {
    throw new Error("Unauthorized");
  }
}

export async function createProduct(_: ProductFormState, formData: FormData): Promise<ProductFormState> {
  await assertAdmin();
  const parsed = productSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) {
    const fe: ProductFormState["fieldErrors"] = {};
    for (const issue of parsed.error.issues) {
      const k = issue.path[0] as keyof z.infer<typeof productSchema>;
      if (!fe[k]) fe[k] = issue.message;
    }
    return { ok: false, error: "ולידציה נכשלה", fieldErrors: fe };
  }
  const { images, specs, sizes } = parseTextLists(parsed.data);
  try {
    // Two merchants can pick the same product name, which slugifies to the
    // same slug, and Product.slug is @unique — the raw insert would throw a
    // Postgres constraint error the merchant can't act on. Suffix with
    // -2 / -3 instead. Same for SKU, which is @unique and is blank whenever
    // the merchant doesn't use SKUs.
    // The retry wrapper covers the race: the availability check and the
    // insert are separate statements, so two concurrent saves can both pass
    // the check. The loser gets P2002 and recomputes a fresh suffix.
    await retryOnUniqueViolation(async () => {
      const slug = await uniqueProductSlug(parsed.data.slug, null);
      const sku = await uniqueProductSku(parsed.data.sku, null);
      await prisma.product.create({
        data: {
          // id auto-generated by Prisma (cuid)
          slug,
          categoryId: parsed.data.categoryId,
          name: parsed.data.name,
          nameEn: parsed.data.nameEn,
          meta: parsed.data.meta,
          description: parsed.data.description,
          price: parsed.data.price,
          originalPrice: parsed.data.originalPrice ?? null,
          badge: parsed.data.badge ?? null,
          badgeType: parsed.data.badgeType ?? null,
          sku,
          stock: parsed.data.stock,
          image: parsed.data.image,
          images,
          specs,
          sizes,
          careInstructions: parsed.data.careInstructions ?? null,
          sortOrder: parsed.data.sortOrder,
          isActive: parsed.data.isActive,
          isFeatured: parsed.data.isFeatured,
        },
      });
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "שגיאה ביצירה" };
  }
  revalidatePath("/admin/products");
  redirect("/admin/products");
}

export async function updateProduct(
  productId: string,
  _: ProductFormState,
  formData: FormData
): Promise<ProductFormState> {
  await assertAdmin();
  const parsed = productSchema.safeParse(formDataToObject(formData));
  if (!parsed.success) {
    const fe: ProductFormState["fieldErrors"] = {};
    for (const issue of parsed.error.issues) {
      const k = issue.path[0] as keyof z.infer<typeof productSchema>;
      if (!fe[k]) fe[k] = issue.message;
    }
    return { ok: false, error: "ולידציה נכשלה", fieldErrors: fe };
  }
  const { images, specs, sizes } = parseTextLists(parsed.data);
  // Detect 0 → >0 transition so we can fire the restock waitlist
  // notifications afterwards. Fetch the current stock first.
  const previous = await prisma.product.findUnique({
    where: { id: productId },
    select: { stock: true },
  });
  const wasOutOfStock = (previous?.stock ?? 0) === 0;
  const willBeInStock = parsed.data.stock > 0;
  // The slug actually written may differ from the requested one if it
  // collided, and revalidatePath needs the real one to clear the right page.
  let savedSlug = parsed.data.slug;
  try {
    // Dedupe against OTHER products — excludeId keeps this row from
    // counting as a collision, so re-saving without a rename is a no-op.
    await retryOnUniqueViolation(async () => {
      const slug = await uniqueProductSlug(parsed.data.slug, productId);
      savedSlug = slug;
      const sku = await uniqueProductSku(parsed.data.sku, productId);
      await prisma.product.update({
        where: { id: productId },
        data: {
          slug,
          categoryId: parsed.data.categoryId,
          name: parsed.data.name,
          nameEn: parsed.data.nameEn,
          meta: parsed.data.meta,
          description: parsed.data.description,
          price: parsed.data.price,
          originalPrice: parsed.data.originalPrice ?? null,
          badge: parsed.data.badge ?? null,
          badgeType: parsed.data.badgeType ?? null,
          sku,
          stock: parsed.data.stock,
          image: parsed.data.image,
          images,
          specs,
          sizes,
          careInstructions: parsed.data.careInstructions ?? null,
          sortOrder: parsed.data.sortOrder,
          isActive: parsed.data.isActive,
          isFeatured: parsed.data.isFeatured,
        },
      });
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "שגיאה בעדכון" };
  }
  // Restock notification — fire-and-forget. Lazy-imported so this
  // dependency doesn't load when stock didn't transition.
  if (wasOutOfStock && willBeInStock) {
    const { notifyRestockWaitlist } = await import("@/lib/restock-actions");
    notifyRestockWaitlist(productId).catch(() => {});
  }
  revalidatePath("/admin/products");
  revalidatePath(`/product/${savedSlug}`);
  // Storefront listings need refreshing too — homepage featured strip,
  // shop grid, search, wishlist, and the product's category page all
  // render this product. Without these, the "אזל המלאי" badge won't
  // appear until ISR happens to revalidate the page on its own.
  revalidatePath("/");
  revalidatePath("/shop");
  revalidatePath("/search");
  revalidatePath("/wishlist");
  // Best-effort category revalidate — we have categoryId, need the slug
  const cat = await prisma.category.findUnique({
    where: { id: parsed.data.categoryId },
    select: { slug: true },
  });
  if (cat) revalidatePath(`/category/${cat.slug}`);
  redirect("/admin/products");
}

export async function deleteProduct(productId: string) {
  await assertAdmin();
  try {
    // OrderItem.productId is nullable + SetNull, so deleting a product
    // doesn't break order history. Each OrderItem already snapshots
    // name/image/price at order time, so the customer's order shows
    // intact even after the product row is gone. The link from the
    // order to a live product simply becomes null.
    await prisma.product.delete({ where: { id: productId } });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "שגיאה במחיקה" };
  }
  revalidatePath("/admin/products");
  revalidatePath("/shop");
  return { ok: true };
}

export async function toggleProductActive(productId: string, isActive: boolean) {
  await assertAdmin();
  await prisma.product.update({ where: { id: productId }, data: { isActive } });
  revalidatePath("/admin/products");
}

export async function toggleProductFeatured(productId: string, isFeatured: boolean) {
  await assertAdmin();
  await prisma.product.update({ where: { id: productId }, data: { isFeatured } });
  revalidatePath("/admin/products");
}
