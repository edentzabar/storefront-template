import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { requirePermission } from "@/lib/staff";
import { rateLimit } from "@/lib/rate-limit";
import { audit } from "@/lib/audit";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
const MAX = 25 * 1024 * 1024;

/** What the file really is, from its first bytes (never trust the browser's type or name). */
function sniff(b: Uint8Array): { mime: string; kind: "document" | "image" } | null {
  const s = (o: number, sig: number[]) => sig.every((v, i) => b[o + i] === v);
  if (s(0, [0x25, 0x50, 0x44, 0x46])) return { mime: "application/pdf", kind: "document" };
  if (s(0, [0x89, 0x50, 0x4e, 0x47])) return { mime: "image/png", kind: "image" };
  if (s(0, [0xff, 0xd8, 0xff])) return { mime: "image/jpeg", kind: "image" };
  if (s(0, [0x52, 0x49, 0x46, 0x46]) && s(8, [0x57, 0x45, 0x42, 0x50])) return { mime: "image/webp", kind: "image" };
  return null;
}

/** Upload a manual / image for the assistant to read. Stored at Anthropic's Files API, referenced by id. */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (!origin || origin !== new URL(req.url).origin) return Response.json({ error: "forbidden" }, { status: 403 });
  let staff;
  try {
    staff = await requirePermission("ai.use");
  } catch {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  const rl = await rateLimit(`assistant-upload:${staff.id}`, { limit: 30, windowMs: 60 * 60_000 });
  if (!rl.ok) return Response.json({ error: "יותר מדי העלאות. נסו שוב בעוד שעה." }, { status: 429 });
  if (!process.env.ANTHROPIC_API_KEY) return Response.json({ error: "העוזר עוד לא מחובר (חסר מפתח)." }, { status: 503 });

  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return Response.json({ error: "לא נשלח קובץ" }, { status: 400 });
  if (file.size > MAX) return Response.json({ error: "הקובץ גדול מ-25MB" }, { status: 413 });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = sniff(bytes);
  if (!type) return Response.json({ error: "אפשר לצרף רק PDF או תמונה (PNG, JPG, WebP)" }, { status: 415 });

  const title = file.name.replace(/[^\p{L}\p{N} ._()-]/gu, "").slice(0, 120) || "קובץ";
  const uploaded = await new Anthropic().files.upload({ file: await toFile(bytes, title, { type: type.mime }) });
  // Keep the original (short-term) so tools can turn it into a product photo by id.
  const att = await prisma.aiAttachment.create({
    data: { userId: staff.id, title, mime: type.mime, size: file.size, data: Buffer.from(bytes), fileId: uploaded.id },
    select: { id: true },
  });
  await audit("ai:file:upload", "ai_attachment", att.id, { after: { title, mime: type.mime, size: file.size } });
  return Response.json({ id: uploaded.id, attachmentId: att.id, title, kind: type.kind });
}
