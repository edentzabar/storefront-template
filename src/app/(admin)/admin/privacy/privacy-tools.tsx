"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { exportCustomerData, eraseCustomer } from "@/lib/admin/privacy-actions";

const card = "bg-card rounded-[18px] p-6 shadow-[6px_8px_12px_-4px_rgba(10,20,35,.22)] space-y-4";

export function PrivacyTools() {
  const [email, setEmail] = useState("");
  const [confirm, setConfirm] = useState("");
  const [pending, start] = useTransition();
  const relogin = { action: { label: "התחברות", onClick: () => (window.location.href = "/account/login?next=/admin/privacy") } };

  const doExport = () =>
    start(async () => {
      const r = await exportCustomerData(email);
      if (!r.ok) return void toast.error(r.error, r.error.includes("מחדש") ? relogin : undefined);
      const url = URL.createObjectURL(new Blob([r.json], { type: "application/json" }));
      const a = Object.assign(document.createElement("a"), { href: url, download: r.filename });
      a.click();
      URL.revokeObjectURL(url);
      toast.success("הקובץ ירד. שלחו אותו ללקוח בערוץ מאובטח.");
    });

  const doErase = () =>
    start(async () => {
      const r = await eraseCustomer(email);
      if (!r.ok) return void toast.error(r.error, r.error.includes("מחדש") ? relogin : undefined);
      toast.success(r.message);
      setConfirm("");
    });

  return (
    <>
      <section className={card}>
        <label className="block"><span className="text-sm text-muted-foreground block mb-1">מייל הלקוח</span>
          <input dir="ltr" className="w-full border border-border rounded-xl px-3 py-2 bg-background" value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <button className="bg-brand-primary text-white rounded-full px-6 py-2.5 font-semibold disabled:opacity-50" disabled={pending || !email} onClick={doExport}>ייצוא כל המידע (JSON)</button>
      </section>
      <section className={card}>
        <h2 className="font-bold text-lg text-destructive">מחיקת מידע אישי</h2>
        <p className="text-sm text-muted-foreground">מוחק את החשבון, הכתובות, עגלות נטושות ובקשות "עדכנו אותי". לא ניתן לבטל. כדי לאשר הקלידו את המייל שוב.</p>
        <input dir="ltr" className="w-full border border-border rounded-xl px-3 py-2 bg-background" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="המייל שוב, לאישור" />
        <button className="bg-destructive text-white rounded-full px-6 py-2.5 font-semibold disabled:opacity-50" disabled={pending || !email || confirm.trim().toLowerCase() !== email.trim().toLowerCase()} onClick={doErase}>מחיקה לצמיתות</button>
      </section>
    </>
  );
}
