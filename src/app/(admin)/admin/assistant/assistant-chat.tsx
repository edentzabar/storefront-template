"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Sparkles, Paperclip, ArrowUp, Loader2, Check, X, Undo2, ClipboardCheck,
  FileText, Image as ImageIcon, CircleAlert, ChevronDown,
} from "lucide-react";
import { approveProposal, rejectProposal, undoChange } from "@/lib/assistant/actions";
import type { AssistantEvent } from "@/lib/assistant/runner";
import type { ProposalPreview } from "@/lib/assistant/tools";

/**
 * The assistant as one continuous feed. Every message is a task of its own: the request, what the
 * assistant did (steps), the changes it made (with undo) and anything waiting for approval.
 * Oldest at the top, newest just above the composer.
 */

type Step = { name: string; status: "start" | "done" | "error"; message?: string };
type ChangeRow = { changeId: string; summary: string; undone: boolean; undoable: boolean };
type Proposal = { id: string; status: string; preview: ProposalPreview };
export type Task = {
  id: string;
  at: string;
  request: string;
  files: string[];
  answer: string;
  steps: Step[];
  changes: ChangeRow[];
  proposals: Proposal[];
  running: boolean;
  error?: string;
};

type Upload = { id: string; attachmentId: string; title: string; kind: "document" | "image" };

const UNDOABLE = new Set(["product"]);

const TOOL_LABELS: Record<string, string> = {
  search_products: "חיפוש מוצרים",
  get_product: "קריאת פרטי מוצר",
  list_categories: "קריאת קטגוריות",
  list_orders: "בדיקת הזמנות",
  get_order: "קריאת הזמנה",
  sales_report: "חישוב מכירות",
  create_product: "יצירת מוצר",
  move_product_category: "העברת קטגוריה",
  add_product_image: "הוספת תמונה",
  update_product_content: "עדכון טקסטים",
  set_product_specs: "עדכון מפרט",
  set_price: "שינוי מחיר",
  set_stock: "עדכון מלאי",
  set_product_visibility: "תצוגה באתר",
  update_order_status: "סטטוס הזמנה",
  propose_bulk_price_change: "הכנת מבצע",
  propose_coupon: "הכנת קופון",
};

const SUGGESTIONS = [
  "כמה מכרנו השבוע ומה הכי נמכר?",
  "אילו מוצרים במלאי נמוך?",
  "צירפתי קטלוג, תעלה את המוצרים החדשים",
  "תכין מבצע של 10% על כל המוצרים",
];

const card = "bg-card rounded-[18px] shadow-[6px_8px_12px_-4px_rgba(10,20,35,.18)]";

/** Minimal, safe formatting for model replies: paragraphs, bullet lists and **bold**. No HTML. */
function Rich({ text }: { text: string }) {
  const bold = (line: string) =>
    line.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
      part.startsWith("**") && part.endsWith("**") ? <strong key={i}>{part.slice(2, -2)}</strong> : <Fragment key={i}>{part}</Fragment>,
    );
  return (
    <>
      {text.trim().split(/\n{2,}/).map((b, i) => {
        const lines = b.split("\n");
        if (lines.every((l) => /^\s*([-*•]|\d+\.)\s+/.test(l))) {
          const ordered = /^\s*\d+\./.test(lines[0]);
          const L = ordered ? "ol" : "ul";
          return (
            <L key={i} className={`${ordered ? "list-decimal" : "list-disc"} pr-5 space-y-1 my-2`}>
              {lines.map((l, j) => <li key={j}>{bold(l.replace(/^\s*([-*•]|\d+\.)\s+/, ""))}</li>)}
            </L>
          );
        }
        return <p key={i} className="my-2 first:mt-0 last:mb-0">{lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}{bold(l)}</Fragment>)}</p>;
      })}
    </>
  );
}

function when(iso: string) {
  const d = new Date(iso);
  const today = new Date();
  const time = d.toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return time;
  return `${d.toLocaleDateString("he-IL", { day: "numeric", month: "numeric" })}, ${time}`;
}

function statusOf(t: Task): { label: string; cls: string } {
  if (t.running) return { label: "בעבודה", cls: "bg-brand-primary/10 text-brand-primary" };
  if (t.error) return { label: "לא הושלם", cls: "bg-red-50 text-red-800" };
  if (t.proposals.some((p) => p.status === "pending")) return { label: "ממתין לאישור", cls: "bg-amber-50 text-amber-900" };
  const live = t.changes.filter((c) => !c.undone).length + t.proposals.filter((p) => p.status === "approved").length;
  if (live) return { label: live === 1 ? "שינוי אחד" : `${live} שינויים`, cls: "bg-green-50 text-green-800" };
  return { label: "תשובה", cls: "bg-muted text-muted-foreground" };
}

function ProposalCard({ p, onDecide }: { p: Proposal; onDecide: (id: string, ok: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const rows = p.preview.rows;
  const hasBefore = rows.some((r) => r.before);
  return (
    <div className={`rounded-2xl border p-4 ${p.status === "pending" ? "border-amber-300 bg-amber-50/50" : p.status === "approved" ? "border-green-200 bg-green-50/50" : "border-border bg-muted/30"}`}>
      <div className="flex items-center gap-2 font-bold text-brand-primary"><ClipboardCheck className="size-5 shrink-0" />{p.preview.title}</div>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-sm">
          <tbody>
            {rows.slice(0, 40).map((r, j) => (
              <tr key={j} className="border-t border-border/60 first:border-t-0">
                <td className="py-1.5 pl-3">{r.label}</td>
                {hasBefore && <td className="py-1.5 pl-3 text-muted-foreground"><bdi>{r.before}</bdi></td>}
                <td className="py-1.5 font-semibold"><bdi>{r.after}</bdi></td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length > 40 && <div className="text-xs text-muted-foreground mt-1">ועוד {rows.length - 40} שורות</div>}
      </div>
      {p.preview.note && <p className="text-sm text-muted-foreground mt-2">{p.preview.note}</p>}
      {p.status === "pending" ? (
        <div className="flex flex-wrap gap-2 mt-4">
          <button disabled={busy} onClick={async () => { setBusy(true); await onDecide(p.id, true); setBusy(false); }} className="inline-flex items-center gap-1.5 bg-brand-primary text-white rounded-full px-5 py-2 text-sm font-semibold disabled:opacity-50">
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}אישור וביצוע
          </button>
          <button disabled={busy} onClick={() => onDecide(p.id, false)} className="inline-flex items-center gap-1.5 border border-border rounded-full px-5 py-2 text-sm font-semibold hover:border-brand-primary disabled:opacity-50">
            <X className="size-4" />דחייה
          </button>
        </div>
      ) : (
        <div className="text-sm mt-3 text-muted-foreground">{p.status === "approved" ? "אושר ובוצע" : p.status === "rejected" ? "נדחה" : p.status === "failed" ? "נכשל בביצוע" : "פג תוקף"}</div>
      )}
    </div>
  );
}

function TaskCard({ t, onUndo, onDecide }: { t: Task; onUndo: (taskId: string, changeId: string) => void; onDecide: (id: string, ok: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const s = statusOf(t);
  const errors = t.steps.filter((x) => x.status === "error");
  const current = t.steps.findLast((x) => x.status === "start");
  return (
    <article className={`${card} p-4 md:p-5`}>
      <header className="flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <div className="text-xs text-muted-foreground">{when(t.at)}</div>
          <h3 className="font-semibold text-foreground leading-snug mt-0.5 whitespace-pre-wrap break-words">{t.request}</h3>
          {!!t.files.length && (
            <div className="flex flex-wrap gap-1.5 mt-2">
              {t.files.map((f, i) => (
                <span key={i} className="inline-flex items-center gap-1 text-xs bg-muted rounded-full px-2.5 py-0.5">
                  {f === "תמונה" ? <ImageIcon className="size-3" /> : <FileText className="size-3" />}{f}
                </span>
              ))}
            </div>
          )}
        </div>
        <span className={`shrink-0 text-xs font-semibold rounded-full px-2.5 py-1 ${s.cls}`}>{s.label}</span>
      </header>

      <div className="mt-3 border-t border-border/70 pt-3 space-y-3">
        {t.running && !t.answer && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-brand-primary" />
            {current ? `${TOOL_LABELS[current.name] ?? current.name}…` : "חושב…"}
          </div>
        )}
        {t.answer && <div className="leading-relaxed text-[15px]"><Rich text={t.answer} /></div>}
        {t.error && <div className="flex items-start gap-2 text-sm text-red-800"><CircleAlert className="size-4 shrink-0 mt-0.5" />{t.error}</div>}

        {!!t.changes.length && (
          <ul className="space-y-1.5">
            {t.changes.map((c) => (
              <li key={c.changeId} className="flex items-center justify-between gap-3 rounded-xl bg-green-50/70 border border-green-200/70 px-3 py-2 text-sm">
                <span className={`flex items-center gap-2 min-w-0 ${c.undone ? "line-through text-muted-foreground" : "text-green-900"}`}>
                  <Check className="size-4 shrink-0" /><span className="break-words">{c.summary}</span>
                </span>
                {c.undone ? (
                  <span className="text-xs text-muted-foreground shrink-0">בוטל</span>
                ) : c.undoable ? (
                  <button onClick={() => onUndo(t.id, c.changeId)} className="shrink-0 inline-flex items-center gap-1 text-xs font-semibold text-brand-primary hover:underline">
                    <Undo2 className="size-3.5" />ביטול
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {t.proposals.map((p) => <ProposalCard key={p.id} p={p} onDecide={onDecide} />)}

        {!!t.steps.length && !t.running && (
          <div>
            <button onClick={() => setOpen(!open)} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              <ChevronDown className={`size-3.5 transition-transform ${open ? "rotate-180" : ""}`} />
              {t.steps.length === 1 ? "פעולה אחת" : `${t.steps.length} פעולות`}{errors.length ? `, ${errors.length} נכשלו` : ""}
            </button>
            {open && (
              <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                {t.steps.map((x, i) => (
                  <li key={i} className={`flex items-start gap-1.5 ${x.status === "error" ? "text-red-700" : ""}`}>
                    {x.status === "error" ? <CircleAlert className="size-3.5 shrink-0" /> : <Check className="size-3.5 shrink-0" />}
                    <span>{TOOL_LABELS[x.name] ?? x.name}{x.message ? `: ${x.message}` : ""}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

export function AssistantFeed({ initialTasks, hasKey }: { initialTasks: Task[]; hasKey: boolean }) {
  const [tasks, setTasks] = useState<Task[]>(initialTasks);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<Upload[]>([]);
  const [uploading, setUploading] = useState(0);
  const busy = tasks.some((t) => t.running);
  const feedRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const rootRef = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(72);

  // Fill exactly the space under the admin header (and any banner above the page).
  useEffect(() => {
    const measure = () => rootRef.current && setTop(Math.max(0, Math.round(rootRef.current.getBoundingClientRect().top + window.scrollY)));
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  // Follow the newest task while it streams, unless the person scrolled up to read.
  useEffect(() => {
    const el = feedRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [tasks]);

  useEffect(() => {
    const t = inputRef.current;
    if (!t) return;
    t.style.height = "auto";
    t.style.height = Math.min(t.scrollHeight, 160) + "px";
  }, [text]);

  const patch = (id: string, f: (t: Task) => Task) => setTasks((xs) => xs.map((t) => (t.id === id ? f(t) : t)));

  async function upload(list: FileList) {
    for (const f of Array.from(list).slice(0, 5)) {
      setUploading((n) => n + 1);
      const fd = new FormData();
      fd.append("file", f);
      const r = await fetch("/api/admin/assistant/upload", { method: "POST", body: fd }).catch(() => null);
      const j = r ? await r.json().catch(() => ({})) : {};
      setUploading((n) => n - 1);
      if (!r?.ok) toast.error(j.error ?? `ההעלאה של ${f.name} נכשלה`);
      else setFiles((x) => [...x, j as Upload].slice(0, 5));
    }
  }

  async function send(value?: string) {
    const request = (value ?? text).trim();
    if (!request || busy || uploading) return;
    const sent = files;
    let id = `local-${Date.now()}`;
    stick.current = true;
    setTasks((xs) => [...xs, { id, at: new Date().toISOString(), request, files: sent.map((f) => (f.kind === "image" ? "תמונה" : f.title)), answer: "", steps: [], changes: [], proposals: [], running: true }]);
    setText("");
    setFiles([]);

    const res = await fetch("/api/admin/assistant", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: request, files: sent }),
    }).catch(() => null);
    if (!res?.ok || !res.body) {
      const msg = res?.status === 429 ? "הגעתם לתקרת השימוש לשעה הזו." : res?.status === 401 || res?.status === 403 ? "החיבור פג תוקף. צריך להתחבר מחדש." : "השליחה נכשלה. נסו שוב.";
      patch(id, (t) => ({ ...t, running: false, error: msg }));
      return;
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const handle = (ev: AssistantEvent) => {
      if (ev.type === "conversation") {
        const local = id;
        id = ev.id;
        patch(local, (t) => ({ ...t, id: ev.id }));
      } else if (ev.type === "text") patch(id, (t) => ({ ...t, answer: t.answer + ev.delta }));
      else if (ev.type === "tool") {
        patch(id, (t) => {
          if (ev.status === "start") return { ...t, steps: [...t.steps, { name: ev.name, status: "start" }] };
          const i = t.steps.findLastIndex((x) => x.name === ev.name && x.status === "start");
          if (i < 0) return t;
          const steps = [...t.steps];
          steps[i] = { name: ev.name, status: ev.status, message: ev.message };
          return { ...t, steps };
        });
      } else if (ev.type === "change")
        patch(id, (t) => ({ ...t, changes: [...t.changes, ...ev.changes.map((c) => ({ changeId: c.changeId, summary: c.summary, undone: false, undoable: UNDOABLE.has(c.resourceType) }))] }));
      else if (ev.type === "proposal") patch(id, (t) => ({ ...t, proposals: [...t.proposals, { id: ev.id, status: "pending", preview: ev.preview }] }));
      else if (ev.type === "error") patch(id, (t) => ({ ...t, error: ev.message }));
    };
    try {
      for (;;) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        buf += dec.decode(chunk, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line) handle(JSON.parse(line) as AssistantEvent);
        }
      }
    } catch {
      patch(id, (t) => ({ ...t, error: t.error ?? "החיבור נקטע. מה שכבר בוצע נשמר." }));
    }
    patch(id, (t) => ({ ...t, running: false }));
  }

  async function decide(proposalId: string, approve: boolean) {
    const r = approve ? await approveProposal(proposalId) : await rejectProposal(proposalId);
    if (!r.ok) return void toast.error(r.error);
    toast.success(approve ? "בוצע" : "ההצעה נדחתה");
    setTasks((xs) => xs.map((t) => ({ ...t, proposals: t.proposals.map((p) => (p.id === proposalId ? { ...p, status: approve ? "approved" : "rejected" } : p)) })));
  }

  async function undo(taskId: string, changeId: string) {
    const r = await undoChange(changeId);
    if (!r.ok) return void toast.error(r.error);
    patch(taskId, (t) => ({ ...t, changes: t.changes.map((c) => (c.changeId === changeId ? { ...c, undone: true } : c)) }));
  }

  return (
    <div ref={rootRef} dir="rtl" className="flex flex-col" style={{ height: `calc(100dvh - ${top}px)` }}>
      <div className="px-4 md:px-8 pt-5 md:pt-7 pb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h1 className="text-2xl md:text-3xl">העוזר החכם</h1>
          <p className="text-sm text-muted-foreground mt-0.5 text-pretty">כל בקשה היא משימה. שינויים קטנים מתבצעים מיד עם ביטול, גדולים מחכים לאישור.</p>
        </div>
        <span className={`inline-flex items-center gap-1.5 text-xs font-semibold rounded-full px-3 py-1.5 ${hasKey ? "bg-green-50 text-green-800" : "bg-amber-50 text-amber-900"}`}>
          <span className={`size-2 rounded-full ${hasKey ? "bg-green-600" : "bg-amber-500"}`} />
          {hasKey ? "מחובר" : "לא מחובר למודל"}
        </span>
      </div>

      <div
        ref={feedRef}
        onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
        className="flex-1 min-h-0 overflow-y-auto px-4 md:px-8"
      >
        <div className="max-w-3xl mx-auto py-3 space-y-4">
          {tasks.length === 0 ? (
            <div className="py-16 text-center">
              <div className="mx-auto size-14 rounded-2xl bg-brand-primary/10 grid place-items-center mb-4"><Sparkles className="size-7 text-brand-primary" /></div>
              <h2 className="text-xl font-bold text-brand-primary">מה עושים היום בחנות?</h2>
              <p className="text-sm text-muted-foreground mt-2 text-balance">כותבים במילים פשוטות, ואפשר לצרף קטלוג, מדריך PDF או תמונות מוצר.</p>
            </div>
          ) : (
            tasks.map((t) => <TaskCard key={t.id} t={t} onUndo={undo} onDecide={decide} />)
          )}
        </div>
      </div>

      <div className="px-4 md:px-8 pb-4 md:pb-6 pt-2">
        <form onSubmit={(e) => { e.preventDefault(); send(); }} className="max-w-3xl mx-auto">
          {tasks.length === 0 && hasKey && (
            <div className="flex flex-wrap gap-2 mb-3">
              {SUGGESTIONS.map((s) => (
                <button type="button" key={s} onClick={() => (s.startsWith("צירפתי") ? (setText(s), fileRef.current?.click()) : send(s))} className="text-sm bg-card border border-border rounded-full px-3.5 py-1.5 hover:border-brand-primary hover:text-brand-primary">
                  {s}
                </button>
              ))}
            </div>
          )}
          <div className={`${card} p-2`}>
            {(files.length > 0 || uploading > 0) && (
              <div className="flex flex-wrap gap-1.5 px-2 pt-1 pb-2">
                {files.map((f) => (
                  <span key={f.id} className="inline-flex items-center gap-1.5 text-xs bg-muted rounded-full pr-2.5 pl-1.5 py-1">
                    {f.kind === "image" ? <ImageIcon className="size-3.5" /> : <FileText className="size-3.5" />}
                    <span className="max-w-[180px] truncate">{f.title}</span>
                    <button type="button" onClick={() => setFiles((x) => x.filter((y) => y.id !== f.id))} aria-label="הסרת הקובץ" className="rounded-full hover:bg-background p-0.5"><X className="size-3" /></button>
                  </span>
                ))}
                {uploading > 0 && <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground px-2 py-1"><Loader2 className="size-3.5 animate-spin" />מעלה…</span>}
              </div>
            )}
            <div className="flex items-end gap-1.5">
              <button type="button" onClick={() => fileRef.current?.click()} disabled={!hasKey || files.length >= 5} className="shrink-0 size-10 rounded-full grid place-items-center text-muted-foreground hover:bg-muted disabled:opacity-40" aria-label="צירוף קבצים">
                <Paperclip className="size-5" />
              </button>
              <input ref={fileRef} type="file" multiple accept="application/pdf,image/png,image/jpeg,image/webp" hidden onChange={(e) => { if (e.target.files?.length) upload(e.target.files); e.target.value = ""; }} />
              <textarea
                ref={inputRef}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
                rows={1}
                disabled={!hasKey}
                aria-label="בקשה לעוזר"
                placeholder={hasKey ? "מה לעשות בחנות?" : "העוזר עוד לא מחובר למודל"}
                className="flex-1 min-w-0 resize-none bg-transparent py-2.5 px-1 focus:outline-none leading-relaxed disabled:cursor-not-allowed"
              />
              <button disabled={busy || uploading > 0 || !text.trim() || !hasKey} className="shrink-0 size-10 rounded-full bg-brand-primary text-white grid place-items-center disabled:opacity-30" aria-label="שליחה">
                {busy ? <Loader2 className="size-5 animate-spin" /> : <ArrowUp className="size-5" />}
              </button>
            </div>
          </div>
          <p className="hidden md:block text-[11px] text-muted-foreground mt-1.5 px-2">Enter לשליחה, Shift+Enter לשורה חדשה. שינויי עיצוב וקוד נעשים דרך המפתח, לא מכאן.</p>
        </form>
      </div>
    </div>
  );
}
