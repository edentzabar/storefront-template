"use server";

import { randomUUID } from "crypto";
import { put } from "@vercel/blob";
import { requirePermission } from "@/lib/staff";
import { sanitizeImage, IMAGE_EXT, IMAGE_MIME } from "@/lib/images/sanitize";

async function assertAdmin() {
  return requirePermission("products.write");
}

const MAX_BYTES = 8 * 1024 * 1024; // 8 MB

/**
 * Allowed `purpose` values. The purpose only becomes a folder name, but
 * it is client-supplied, so it is matched against a fixed list instead
 * of being interpolated into the blob path.
 *   logo, hero, popup, import-fallback, category, product, product-gallery
 * Callers may append an entity id (e.g. "product-<id>-gallery"); the id
 * part is ignored.
 */
function normalizePurpose(raw: unknown): string {
  const s = typeof raw === "string" ? raw : "";
  if (s === "logo" || s === "hero" || s === "popup" || s === "import-fallback") return s;
  if (/^category(-[a-z0-9]+)?$/i.test(s) || s === "category-new") return "category";
  if (/^product-[a-z0-9]+-gallery$/i.test(s)) return "product-gallery";
  if (/^product(-[a-z0-9]+)?$/i.test(s)) return "product";
  return "misc";
}

/**
 * Admin image upload. The client's MIME type and file name are ignored:
 * the type is sniffed from magic bytes (JPEG/PNG/WebP/AVIF only, never
 * SVG), the image is re-encoded with sharp (metadata stripped, max
 * 4000px), and the stored name is random with an extension derived from
 * the sniffed type.
 */
export async function uploadImage(formData: FormData) {
  await assertAdmin();

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return {
      ok: false,
      error:
        "אחסון תמונות לא מוגדר. יש לחבר Vercel Blob לפרויקט (Storage, ואז Connect Blob), והטוקן יתווסף אוטומטית.",
    };
  }

  const file = formData.get("file");
  if (!(file instanceof File)) return { ok: false, error: "לא נבחר קובץ" };
  if (file.size === 0) return { ok: false, error: "הקובץ ריק" };
  if (file.size > MAX_BYTES) {
    return { ok: false, error: `הקובץ גדול מדי (מקסימום ${MAX_BYTES / 1024 / 1024}MB)` };
  }
  const purpose = normalizePurpose(formData.get("purpose"));

  let sanitized: Awaited<ReturnType<typeof sanitizeImage>>;
  try {
    sanitized = await sanitizeImage(new Uint8Array(await file.arrayBuffer()));
  } catch {
    return { ok: false, error: "סוג קובץ לא נתמך. אפשר להעלות JPEG, PNG, WebP או AVIF בלבד." };
  }

  const name = `${purpose}/${randomUUID()}.${IMAGE_EXT[sanitized.kind]}`;
  try {
    const blob = await put(name, sanitized.data, {
      access: "public",
      addRandomSuffix: false,
      contentType: IMAGE_MIME[sanitized.kind],
    });
    return { ok: true, url: blob.url, pathname: blob.pathname };
  } catch (err) {
    console.error("[uploadImage] blob put failed", err);
    return { ok: false, error: "שגיאה בהעלאה, נסו שוב" };
  }
}
