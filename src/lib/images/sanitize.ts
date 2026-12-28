import "server-only";
import sharp from "sharp";

/**
 * Image validation + re-encoding shared by admin uploads and the CSV
 * importer. Never trust a client-supplied MIME type or file extension:
 * the real type is sniffed from magic bytes, then the image is decoded
 * and re-encoded with sharp, which drops EXIF/XMP/ICC metadata (GPS,
 * camera serials) and any trailing polyglot payload. SVG is never
 * accepted: it is a script-capable document, not an image.
 */

export type ImageKind = "jpeg" | "png" | "webp" | "avif";

export const IMAGE_EXT: Record<ImageKind, string> = {
  jpeg: "jpg",
  png: "png",
  webp: "webp",
  avif: "avif",
};

export const IMAGE_MIME: Record<ImageKind, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
};

const MAX_DIMENSION = 4000;
// Decompression-bomb guard: refuse inputs above ~80 megapixels.
const MAX_INPUT_PIXELS = 80_000_000;

/** Identify the image type from its leading bytes, or null if not allowed. */
export function sniffImageType(buf: Uint8Array): ImageKind | null {
  if (buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((b, i) => buf[i] === b)) return "png";
  const ascii = (start: number, end: number) => String.fromCharCode(...buf.subarray(start, end));
  // WebP: "RIFF" <size> "WEBP"
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  // AVIF: ISO-BMFF "ftyp" box whose major or compatible brands include avif/avis.
  if (ascii(4, 8) === "ftyp") {
    const boxSize = (buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3];
    const end = Math.min(buf.length, boxSize > 0 ? boxSize : 32, 64);
    for (let i = 8; i + 4 <= end; i += 4) {
      if (i === 12) continue; // minor_version field, not a brand
      const brand = ascii(i, i + 4);
      if (brand === "avif" || brand === "avis") return "avif";
    }
  }
  return null;
}

/**
 * Sniff, decode and re-encode. Throws on anything that isn't a real
 * JPEG/PNG/WebP/AVIF. Output keeps the sniffed format, is auto-rotated
 * from EXIF and then stripped of all metadata, and is capped at 4000px
 * on the long side.
 */
export async function sanitizeImage(input: Uint8Array): Promise<{ data: Buffer; kind: ImageKind }> {
  const kind = sniffImageType(input);
  if (!kind) throw new Error("unsupported_image_type");

  const img = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" });
  const meta = await img.metadata();
  const decoded = meta.format === "heif" ? "avif" : meta.format;
  if (decoded !== kind) throw new Error("image_type_mismatch");

  let pipeline = img
    .rotate()
    .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: "inside", withoutEnlargement: true });
  switch (kind) {
    case "jpeg":
      pipeline = pipeline.jpeg({ quality: 86, mozjpeg: true });
      break;
    case "png":
      pipeline = pipeline.png({ compressionLevel: 9 });
      break;
    case "webp":
      pipeline = pipeline.webp({ quality: 86 });
      break;
    case "avif":
      pipeline = pipeline.avif({ quality: 60 });
      break;
  }
  // sharp drops metadata unless keepMetadata()/withMetadata() is called.
  const data = await pipeline.toBuffer();
  return { data, kind };
}
