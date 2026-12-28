import type { Metadata } from "next";
import { prisma } from "@/lib/prisma";
import { requirePagePermission } from "@/lib/staff";
import { UNDOABLE } from "@/lib/store-ops";
import { AssistantFeed, type Task } from "./assistant-chat";

export const metadata: Metadata = { title: "העוזר החכם", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

type Block = { type: string; text?: string; title?: string; name?: string; is_error?: boolean };
type Msg = { role: "user" | "assistant"; content: string | Block[] };

const FEED_SIZE = 30;

/** Rebuild one task card from its stored API history: the request, the files, the tool steps and the final answer. */
function fromHistory(messages: Msg[]) {
  const first = messages[0];
  const blocks = !first ? [] : typeof first.content === "string" ? [{ type: "text", text: first.content }] : first.content;
  const texts = blocks.filter((b) => b.type === "text" && b.text && !b.text.startsWith("[")).map((b) => b.text!);
  const files = blocks.filter((b) => b.type === "document" || b.type === "image").map((b) => (b.type === "image" ? "תמונה" : (b.title ?? "מסמך")));
  const steps: string[] = [];
  let answer = "";
  for (const m of messages) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    for (const b of m.content) if (b.type === "tool_use" && b.name) steps.push(b.name);
    const t = m.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    if (t) answer = answer ? `${answer}\n\n${t}` : t;
  }
  return { request: texts.at(-1) ?? "", files, steps, answer };
}

export default async function AssistantPage() {
  const staff = await requirePagePermission("ai.use", "/admin/assistant");
  const rows = await prisma.aiConversation.findMany({
    where: { userId: staff.id },
    orderBy: { createdAt: "desc" },
    take: FEED_SIZE,
    include: { proposals: { orderBy: { createdAt: "asc" } } },
  });
  const changes = await prisma.aiChange.findMany({
    where: { conversationId: { in: rows.map((r) => r.id) } },
    orderBy: { createdAt: "asc" },
  });

  const tasks: Task[] = rows.reverse().map((r) => {
    const h = fromHistory(r.messages as unknown as Msg[]);
    return {
      id: r.id,
      at: r.createdAt.toISOString(),
      request: h.request || r.title,
      files: h.files,
      answer: h.answer,
      steps: h.steps.map((name) => ({ name, status: "done" as const })),
      changes: changes
        .filter((c) => c.conversationId === r.id)
        .map((c) => ({ changeId: c.id, summary: c.summary || c.tool, undone: !!c.undoneAt, undoable: UNDOABLE.has(c.resourceType) })),
      proposals: r.proposals.map((p) => ({ id: p.id, status: p.status, preview: p.preview as never })),
      running: false,
    };
  });

  return <AssistantFeed initialTasks={tasks} hasKey={Boolean(process.env.ANTHROPIC_API_KEY)} />;
}
