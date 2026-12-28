import { after } from "next/server";
import { z } from "zod";
import { requirePermission, AuthzError } from "@/lib/staff";
import { rateLimit } from "@/lib/rate-limit";
import { runTurn } from "@/lib/assistant/runner";
import { revalidateStorefront } from "@/lib/admin/revalidate-storefront";

export const runtime = "nodejs";
export const maxDuration = 300;

const bodySchema = z.object({
  text: z.string().trim().min(1).max(8000),
  files: z.array(z.object({ id: z.string().max(100), attachmentId: z.string().max(40).optional(), title: z.string().max(200), kind: z.enum(["document", "image"]) })).max(5).optional(),
});

/** Streams one assistant turn as NDJSON events. Same-origin only (checked below) + staff permission. */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (!origin || origin !== new URL(req.url).origin) return new Response("Forbidden", { status: 403 });
  let staff;
  try {
    staff = await requirePermission("ai.use");
  } catch (e) {
    return new Response(e instanceof AuthzError ? e.code : "Forbidden", { status: 403 });
  }
  const rl = await rateLimit(`assistant:${staff.id}`, { limit: 60, windowMs: 60 * 60_000 });
  if (!rl.ok) return new Response("Too many requests", { status: 429 });
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return new Response("Bad request", { status: 400 });

  // The storefront is cached. A refresh asked for while the answer streams would be too late for
  // Next to act on, so it runs after the response ends.
  let changed = false;
  after(() => {
    if (changed) revalidateStorefront();
  });

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      for await (const ev of runTurn({ staff, text: parsed.data.text, fileIds: parsed.data.files })) {
        if (ev.type === "change") changed = true;
        controller.enqueue(enc.encode(JSON.stringify(ev) + "\n"));
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
