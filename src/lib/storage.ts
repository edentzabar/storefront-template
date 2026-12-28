import "server-only";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { put } from "@vercel/blob";
import { sanitizeImage } from "@/lib/images/sanitize";

/**
 * Public file storage for store media (product photos).
 * Production: Vercel Blob. Development without a Blob token: public/uploads (served by Next).
 * Callers pass already-validated bytes; names are always random.
 */
async function putPublic(path: string, data: Buffer, contentType: string): Promise<string> {
  if (process.env.BLOB_READ_WRITE_TOKEN) {
    const blob = await put(path, data, { access: "public", contentType, addRandomSuffix: false });
    return blob.url;
  }
  if (process.env.NODE_ENV === "production") throw new Error("File storage is not configured (BLOB_READ_WRITE_TOKEN)");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const full = `${process.cwd()}/public/uploads/${path}`;
  await mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
  await writeFile(full, data);
  return `/uploads/${path}`;
}

/**
 * A product photo in the store's house style: decoded and re-encoded (metadata stripped), the
 * product trimmed from its background and centred on a white 1200×1200 square with an even margin.
 * Lifestyle photos keep their background and are centre-cropped to a square instead.
 */
export async function storeProductImage(bytes: Uint8Array, kind: "studio" | "lifestyle"): Promise<string> {
  const { data } = await sanitizeImage(bytes); // magic-byte check + re-encode, rejects anything else
  let out: Buffer;
  if (kind === "lifestyle") {
    out = await sharp(data).resize(1200, 1200, { fit: "cover", position: "centre" }).jpeg({ quality: 84, mozjpeg: true }).toBuffer();
  } else {
    const trimmed = await sharp(data).flatten({ background: "#ffffff" }).trim({ background: "#ffffff", threshold: 12 }).toBuffer();
    const inner = await sharp(trimmed).resize(1030, 1030, { fit: "inside", withoutEnlargement: false }).toBuffer();
    out = await sharp({ create: { width: 1200, height: 1200, channels: 3, background: "#ffffff" } })
      .composite([{ input: inner, gravity: "centre" }])
      .jpeg({ quality: 86, mozjpeg: true })
      .toBuffer();
  }
  return putPublic(`products/${randomUUID()}.jpg`, out, "image/jpeg");
}
