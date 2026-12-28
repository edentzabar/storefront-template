"use client";

import { useState } from "react";
import { authClient } from "@/lib/auth-client";

export function ForgotForm() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    // The answer is the same whether or not the address exists (no account enumeration).
    await authClient.requestPasswordReset({ email, redirectTo: "/account/reset" });
    setBusy(false);
    setSent(true);
  }

  if (sent)
    return (
      <div className="bg-white border border-brand-border p-8 text-brand-text">
        אם הכתובת רשומה אצלנו, נשלח אליה קישור לבחירת סיסמה חדשה. הקישור תקף לשעה.
      </div>
    );
  return (
    <form onSubmit={submit} className="space-y-5 bg-white border border-brand-border p-8">
      <label className="block">
        <span className="text-sm text-brand-text-soft mb-1.5 block">אימייל</span>
        <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className="w-full px-4 py-3 border border-brand-border bg-white focus:outline-none focus:border-brand-primary" />
      </label>
      <button disabled={busy} className="w-full bg-brand-primary text-white font-medium py-3.5 rounded-full disabled:opacity-50">
        {busy ? "שולח…" : "שליחת קישור לאיפוס"}
      </button>
    </form>
  );
}
