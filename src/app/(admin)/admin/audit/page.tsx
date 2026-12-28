import type { Metadata } from "next";
import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { requirePagePermission } from "@/lib/staff";
import { audit } from "@/lib/audit";

export const metadata: Metadata = { title: "יומן פעולות", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

const SOURCES: Record<string, string> = { human: "אדם", ai: "העוזר החכם", cli: "שרת", system: "מערכת" };
const PAGE = 50;

const show = (v: unknown) => (v === undefined ? undefined : (typeof v === "string" ? v : JSON.stringify(v)).slice(0, 120));

/** Only the fields that actually changed, as [field, before, after]. */
function diff(before: unknown, after: unknown): [string, string | undefined, string | undefined][] {
  const b = (before && typeof before === "object" ? before : {}) as Record<string, unknown>;
  const a = (after && typeof after === "object" ? after : {}) as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])];
  return keys.filter((k) => JSON.stringify(b[k]) !== JSON.stringify(a[k])).slice(0, 8).map((k) => [k, show(b[k]), show(a[k])]);
}

/** Read-only view of the append-only audit log. Viewing it is itself logged. */
export default async function AuditPage({ searchParams }: { searchParams: Promise<{ q?: string; source?: string; page?: string }> }) {
  const me = await requirePagePermission("audit.read", "/admin/audit");
  const sp = await searchParams;
  const page = Math.max(1, Math.min(1000, Number(sp.page) || 1));
  const q = (sp.q ?? "").slice(0, 80);
  const where = {
    ...(sp.source && SOURCES[sp.source] ? { source: sp.source } : {}),
    ...(q ? { OR: [{ action: { contains: q } }, { resourceId: { contains: q } }, { resourceType: { contains: q } }] } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * PAGE, take: PAGE }),
    prisma.auditLog.count({ where }),
  ]);
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId).filter(Boolean) as string[])] } }, select: { id: true, name: true } });
  const name = new Map(users.map((u) => [u.id, u.name]));
  if (page === 1) await audit("audit:view", "audit_log", null, { after: { q, source: sp.source ?? null, by: me.id } });

  const qs = (o: Record<string, string | number | undefined>) => "?" + new URLSearchParams(Object.entries({ q, source: sp.source, page, ...o }).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)])).toString();
  return (
    <div className="p-8 space-y-5" dir="rtl">
      <div>
        <h1 className="text-3xl">יומן פעולות</h1>
        <p className="text-muted-foreground mt-1">כל שינוי בחנות נרשם כאן: מי, מה, מתי, לפני ואחרי. אי אפשר לערוך או למחוק רשומות, גם לא מהמסד.</p>
      </div>
      <form className="flex flex-wrap gap-3">
        <input name="q" defaultValue={q} placeholder="חיפוש לפי פעולה או מזהה" className="border border-border rounded-full px-4 py-2 bg-card min-w-[260px]" />
        <select name="source" defaultValue={sp.source ?? ""} className="border border-border rounded-full px-4 py-2 bg-card">
          <option value="">כל המקורות</option>
          {Object.entries(SOURCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <button className="bg-brand-primary text-white rounded-full px-5">סינון</button>
      </form>
      <div className="bg-card rounded-[18px] shadow-[6px_8px_12px_-4px_rgba(10,20,35,.22)] overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="text-right text-muted-foreground"><th className="font-normal p-3">זמן</th><th className="font-normal p-3">מי</th><th className="font-normal p-3">מקור</th><th className="font-normal p-3">פעולה</th><th className="font-normal p-3">על מה</th><th className="font-normal p-3">שינוי</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-border align-top">
                <td className="p-3 whitespace-nowrap">{r.createdAt.toLocaleString("he-IL", { dateStyle: "short", timeStyle: "medium" })}</td>
                <td className="p-3">{r.userId ? name.get(r.userId) ?? r.userId.slice(0, 8) : "מערכת"}<div className="text-xs text-muted-foreground" dir="ltr">{r.ip ?? ""}</div></td>
                <td className="p-3">{SOURCES[r.source] ?? r.source}</td>
                <td className="p-3 font-mono text-xs" dir="ltr">{r.action}</td>
                <td className="p-3 text-xs" dir="ltr">{r.resourceType}{r.resourceId ? `: ${r.resourceId}` : ""}</td>
                <td className="p-3 text-xs min-w-[260px]">
                  {diff(r.before, r.after).map(([k, b, a]) => (
                    <div key={k} className="break-words">
                      <span className="text-muted-foreground">{k}: </span>
                      {b !== undefined && <span className="line-through text-muted-foreground" dir="ltr">{b}</span>}
                      {b !== undefined && a !== undefined && " ← "}
                      {a !== undefined && <span className="font-semibold" dir="ltr">{a}</span>}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex gap-3 items-center text-sm">
        {page > 1 && <Link href={qs({ page: page - 1 })} className="underline">הקודם</Link>}
        <span className="text-muted-foreground">{total} רשומות · עמוד {page}</span>
        {page * PAGE < total && <Link href={qs({ page: page + 1 })} className="underline">הבא</Link>}
      </div>
    </div>
  );
}
