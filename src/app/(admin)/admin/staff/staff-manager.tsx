"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { setStaffRole, revokeStaffSessions } from "@/lib/admin/staff-actions";
import { ROLE_LABELS, type Role } from "@/lib/rbac";

type Staff = { id: string; name: string; email: string; role: string; twoFactor: boolean; activeSessions: number; lastSeen: string | null };
type Props = { meId: string; meRole: string; staff: Staff[]; roles: { value: string; label: string; count: number }[] };

const card = "bg-card rounded-[18px] p-6 shadow-[6px_8px_12px_-4px_rgba(10,20,35,.22)]";

export function StaffManager({ meId, meRole, staff, roles }: Props) {
  const [pending, start] = useTransition();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("shop_manager");
  const act = (fn: () => Promise<{ ok: boolean; message?: string; error?: string }>) =>
    start(async () => {
      const r = await fn();
      if (r.ok) toast.success(r.message);
      else toast.error(r.error, r.error?.includes("להתחבר מחדש") ? { action: { label: "התחברות", onClick: () => (window.location.href = "/account/login?next=/admin/staff") } } : undefined);
    });
  const assignable = roles.filter((r) => r.value !== "owner" || meRole === "owner");

  return (
    <>
      <section className={card}>
        <h2 className="font-bold text-lg mb-4">הוספת איש צוות</h2>
        <div className="flex flex-wrap gap-3 items-end">
          <label className="flex-1 min-w-[220px]"><span className="text-sm text-muted-foreground block mb-1">מייל של חשבון רשום ומאומת</span>
            <input dir="ltr" className="w-full border border-border rounded-xl px-3 py-2 bg-background" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label><span className="text-sm text-muted-foreground block mb-1">תפקיד</span>
            <select className="border border-border rounded-xl px-3 py-2 bg-background" value={role} onChange={(e) => setRole(e.target.value)}>
              {assignable.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </select>
          </label>
          <button className="bg-brand-primary text-white rounded-full px-6 py-2.5 font-semibold disabled:opacity-50" disabled={pending || !email} onClick={() => act(() => setStaffRole({ email, role: role as Role }))}>הוספה</button>
        </div>
        <p className="text-xs text-muted-foreground mt-3">שינוי הרשאות דורש התחברות טרייה (פחות מ-10 דקות). שינוי תפקיד מנתק את האדם מכל המכשירים.</p>
      </section>

      <section className={card}>
        <table className="w-full text-sm">
          <thead><tr className="text-right text-muted-foreground"><th className="font-normal pb-2">שם</th><th className="font-normal pb-2">תפקיד</th><th className="font-normal pb-2">אימות דו שלבי</th><th className="font-normal pb-2">חיבורים פעילים</th><th /></tr></thead>
          <tbody>
            {staff.map((s) => (
              <tr key={s.id} className="border-t border-border">
                <td className="py-3"><div className="font-semibold">{s.name}{s.id === meId ? " (את/ה)" : ""}</div><div className="text-muted-foreground" dir="ltr">{s.email}</div></td>
                <td>
                  {s.id === meId ? ROLE_LABELS[s.role as Role] : (
                    <select disabled={pending || (s.role === "owner" && meRole !== "owner")} className="border border-border rounded-xl px-2 py-1 bg-background" defaultValue={s.role} onChange={(e) => act(() => setStaffRole({ email: s.email, role: e.target.value as Role }))}>
                      {assignable.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                      <option value="customer">הסרת הרשאות</option>
                    </select>
                  )}
                </td>
                <td>{s.twoFactor ? <span className="text-green-700">פעיל</span> : <span className="text-amber-700">טרם הופעל</span>}</td>
                <td>{s.activeSessions}{s.lastSeen ? ` · ${new Date(s.lastSeen).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" })}` : ""}</td>
                <td>{s.id !== meId && s.activeSessions > 0 && <button className="text-destructive text-sm" disabled={pending} onClick={() => act(() => revokeStaffSessions(s.id))}>ניתוק מכל המכשירים</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
