"use server";

import { requirePermission } from "@/lib/staff";

import { revalidatePath } from "next/cache";
import { revalidateStorefront } from "@/lib/admin/revalidate-storefront";
import { z } from "zod";
import { put } from "@vercel/blob";
import { randomUUID } from "crypto";
import { safeFetchBuffer } from "@/lib/net/safe-fetch";
import { sanitizeImage, IMAGE_EXT, IMAGE_MIME } from "@/lib/images/sanitize";
import { prisma } from "@/lib/prisma";
import { slugify } from "./utils";
import { uniqueProductSlug } from "../unique-slug";
import type { ImportResult } from "./types";

async function assertAdmin() {
  return requirePermission("import.run");
}

const productSchema = z
  .object({
    name: z.string().min(1).max(200),
    nameEn: z.string().max(200).optional(),
    slug: z.string().max(120).optional(),
    sku: z.string().min(1).max(80),
    meta: z.string().max(200).optional(),
    description: z.string().max(20_000),
    price: z.number().int().min(0).max(100_000_00),
    originalPrice: z.number().int().min(0).max(100_000_00).nullable().optional(),
    stock: z.number().int().min(0).max(100_000),
    image: z.string().max(2000),
    images: z.array(z.string().max(2000)).max(20),
    categoryHint: z.string().max(120),
    specs: z.record(z.string(), z.string()).optional(),
    isActive: z.boolean(),
    isFeatured: z.boolean(),
  })
  // Same guard as the single-product form: a "sale" (originalPrice set)
  // must have originalPrice >= price, otherwise the discount badge shows
  // a negative percentage.
  .refine((p) => p.originalPrice == null || p.originalPrice >= p.price, {
    path: ["originalPrice"],
    message: "originalPrice must be >= price",
  });

const batchSchema = z.object({
  products: z.array(productSchema).min(1).max(50),
  categoryId: z.string().min(1),
  fallbackImage: z.string().optional(),
  downloadImages: z.boolean().default(true),
});

export type ImportBatchResult = Omit<ImportResult, "attempted"> & {
  processed: number;
};

/**
 * Download a remote image and re-upload it to Vercel Blob. Returns the
 * new URL on success, or null when the image can't be used. The original
 * remote URL is never kept: it may be an attacker-chosen host, an SVG or
 * an internal address, and keeping it would hot-link the storefront to it.
 *
 * Security: the fetch goes through safeFetchBuffer (https only, private,
 * loopback, link-local, CGNAT and metadata ranges blocked for IPv4 and
 * IPv6, every redirect hop re-validated, max 3 hops, 10 MB cap, 15s
 * timeout). The body must sniff as JPEG/PNG/WebP/AVIF and is re-encoded
 * with sharp before upload.
 */
async function downloadToBlob(url: string, baseName: string): Promise<string | null> {
  if (!url) return null;
  // Already on our own Blob store: keep as is (exact host check, not substring).
  if (isOwnBlobUrl(url)) return url;
  if (!process.env.BLOB_READ_WRITE_TOKEN) return null;

  try {
    const raw = await safeFetchBuffer(url, { maxBytes: 10 * 1024 * 1024, timeoutMs: 15_000, maxRedirects: 3 });
    const { data, kind } = await sanitizeImage(raw);
    const safeBase = baseName.replace(/[^a-z0-9-]/gi, "").slice(0, 60) || "image";
    const uploaded = await put(`imported/${safeBase}-${randomUUID()}.${IMAGE_EXT[kind]}`, data, {
      access: "public",
      addRandomSuffix: false,
      contentType: IMAGE_MIME[kind],
    });
    return uploaded.url;
  } catch (err) {
    console.warn("[import] image rejected", baseName, err instanceof Error ? err.message : err);
    return null;
  }
}

function isOwnBlobUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname.endsWith(".public.blob.vercel-storage.com");
  } catch {
    return false;
  }
}

/** Import a single batch of products. Designed to fit comfortably inside
 *  Vercel Hobby's 60-second function limit (batch size + per-image timeout
 *  are tuned together). The client loops batches and aggregates results. */
export async function importProductBatch(input: unknown): Promise<ImportBatchResult> {
  await assertAdmin();
  const parsed = batchSchema.safeParse(input);
  if (!parsed.success) {
    return {
      processed: 0,
      created: 0,
      skipped: 0,
      errors: [{ sku: "-", reason: parsed.error.issues[0]?.message ?? "קלט לא חוקי" }],
    };
  }

  const { products, categoryId, fallbackImage, downloadImages } = parsed.data;

  const category = await prisma.category.findUnique({ where: { id: categoryId } });
  if (!category) {
    return {
      processed: 0,
      created: 0,
      skipped: 0,
      errors: [{ sku: "-", reason: "קטגוריה לא נמצאה" }],
    };
  }

  // De-dupe against existing SKUs in one query
  const incomingSkus = products.map((p) => p.sku);
  const existing = await prisma.product.findMany({
    where: { sku: { in: incomingSkus } },
    select: { sku: true },
  });
  const existingSkus = new Set(existing.map((e) => e.sku));

  let created = 0;
  let skipped = 0;
  const errors: ImportBatchResult["errors"] = [];

  // Sequential, NOT Promise.all: uniqueProductSlug() below does a
  // check-then-insert, so running rows in parallel lets two rows with
  // the same product name both see the slug as free and collide on the
  // unique index. One import batch is at most 50 rows, so the cost of
  // going one at a time is negligible.
  for (const p of products) {
    {
      if (existingSkus.has(p.sku)) {
        skipped++;
        continue;
      }

      // Resolve / download primary image
      let mainImage = p.image || fallbackImage || "";
      if (!mainImage) {
        errors.push({ sku: p.sku, reason: "אין תמונה ולא הוגדרה תמונת ברירת מחדל" });
        continue;
      }
      if (downloadImages) {
        const stored = await downloadToBlob(mainImage, `${p.sku}-main`);
        if (!stored) {
          errors.push({ sku: p.sku, reason: "התמונה הראשית לא נטענה (רק https, JPEG/PNG/WebP/AVIF, עד 10MB)" });
          continue;
        }
        mainImage = stored;
      } else if (!isOwnBlobUrl(mainImage) && !/^\/(?!\/)/.test(mainImage)) {
        // Without re-hosting, only our own Blob store or site-relative paths are allowed.
        errors.push({ sku: p.sku, reason: "כתובת תמונה חיצונית מחייבת הורדת תמונות" });
        continue;
      }

      // Resolve / download gallery images (in parallel); failed ones are dropped.
      let galleryImages: string[] = p.images.filter((u) => isOwnBlobUrl(u) || /^\/(?!\/)/.test(u));
      if (downloadImages && p.images.length > 0) {
        const results = await Promise.all(
          p.images.slice(0, 20).map((url, idx) => downloadToBlob(url, `${p.sku}-${idx + 1}`)),
        );
        galleryImages = results.filter((u): u is string => !!u);
      }

      // Slug: provided → nameEn → SKU, then de-duplicated with the same
      // -2 / -3 suffixing the admin form uses, so a CSV with repeated
      // product names imports cleanly instead of failing on the unique
      // constraint.
      const desiredSlug =
        p.slug?.trim() || slugify(p.nameEn ?? "") || slugify(p.sku);
      const slug = await uniqueProductSlug(desiredSlug, null);

      try {
        await prisma.product.create({
          data: {
            slug,
            categoryId,
            name: p.name,
            nameEn: p.nameEn ?? "",
            meta: p.meta ?? "",
            description: p.description,
            price: p.price,
            originalPrice: p.originalPrice ?? null,
            sku: p.sku,
            stock: p.stock,
            image: mainImage,
            images: galleryImages,
            specs: p.specs ?? {},
            sizes: [],
            isActive: p.isActive,
            isFeatured: p.isFeatured,
          },
        });
        created++;
      } catch (err) {
        // Never surface a raw Prisma constraint message to the merchant.
        console.error("[import] row failed:", p.sku, err);
        errors.push({
          sku: p.sku,
          reason: "שמירת המוצר נכשלה. בדקו שהמק״ט והשם ייחודיים.",
        });
      }
    }
  }

  return { processed: products.length, created, skipped, errors };
}

/** Final revalidate after the whole import loop finishes. */
export async function finalizeImport() {
  await assertAdmin();
  revalidatePath("/admin/products");
  revalidateStorefront();
  return { ok: true };
}
