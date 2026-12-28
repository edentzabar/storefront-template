"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { authClient } from "@/lib/auth-client";

export function ResetForm() {
  const router = useRouter();
  const token = useSearchParams().get("token");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!token) return <div className="bg-white border border-brand-border p-8">הקישור לא תקין או שפג תוקפו. אפשר לבקש קישור חדש.</div>;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (pw !== pw2) return setError("הסיסמאות לא זהות");
    setBusy(true);
    const { error } = await authClient.resetPassword({ newPassword: pw, token: token! });
    setBusy(false);
    if (error) return setError(error.message || "הקישור לא תקין או שפג תוקפו");
    router.push("/account/login");
  }

  const field = "w-full px-4 py-3 border border-brand-border bg-white focus:outline-none focus:border-brand-primary";
  return (
    <form onSubmit={submit} className="space-y-5 bg-white border border-brand-border p-8">
      {error && <div role="alert" className="bg-destructive/10 text-destructive text-sm px-4 py-3">{error}</div>}
      <label className="block">
        <span className="text-sm text-brand-text-soft mb-1.5 block">סיסמה חדשה (12 תווים לפחות)</span>
        <input type="password" required minLength={12} autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} className={field} />
      </label>
      <label className="block">
        <span className="text-sm text-brand-text-soft mb-1.5 block">שוב, לאימות</span>
        <input type="password" required minLength={12} autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} className={field} />
      </label>
      <button disabled={busy} className="w-full bg-brand-primary text-white font-medium py-3.5 rounded-full disabled:opacity-50">
        {busy ? "שומר…" : "שמירת הסיסמה"}
      </button>
    </form>
  );
}
