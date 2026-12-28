"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";
import { authClient, signIn, safeNext } from "@/lib/auth-client";

type Step = "password" | "totp" | "backup";

export function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  const [step, setStep] = useState<Step>("password");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [trust, setTrust] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(params.get("expired") ? "החיבור לניהול החנות פג תוקף. צריך להתחבר שוב." : null);

  function done() {
    toast.success("התחברת בהצלחה");
    router.push(next);
    router.refresh();
  }

  async function handlePassword(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { data, error } = await signIn.email({ email, password });
    setBusy(false);
    if (error) {
      // Same message for unknown email and wrong password (no account enumeration).
      if (error.status === 403) setNotice("צריך לאמת את כתובת המייל. שלחנו קישור אימות חדש לתיבה.");
      else if (error.status === 429) setError("יותר מדי ניסיונות. נסו שוב בעוד דקה.");
      else setError("פרטי ההתחברות שגויים");
      return;
    }
    if (data && "twoFactorRedirect" in data && data.twoFactorRedirect) {
      setStep("totp");
      return;
    }
    done();
  }

  async function handleCode(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res =
      step === "totp"
        ? await authClient.twoFactor.verifyTotp({ code: code.replace(/\s/g, ""), trustDevice: trust })
        : await authClient.twoFactor.verifyBackupCode({ code: code.trim(), trustDevice: trust });
    setBusy(false);
    if (res.error) {
      setError(res.error.status === 429 ? "יותר מדי ניסיונות. נסו שוב בעוד דקה." : "הקוד לא נכון או שפג תוקפו");
      return;
    }
    done();
  }

  async function handlePasskey() {
    setError(null);
    const res = await authClient.signIn.passkey();
    if (res?.error) {
      setError("ההתחברות עם מפתח גישה לא הצליחה");
      return;
    }
    done();
  }

  const field = "w-full px-4 py-3 border border-brand-border bg-white focus:outline-none focus:border-brand-primary";
  const label = "text-sm text-brand-text-soft mb-1.5 block";
  const primary = "w-full bg-brand-primary text-white font-medium py-3.5 rounded-full hover:bg-brand-primary-soft transition-colors disabled:opacity-50 disabled:cursor-not-allowed";

  return (
    <div className="space-y-5 bg-white border border-brand-border p-8">
      {notice && <div className="bg-brand-bg-alt text-brand-primary text-sm px-4 py-3">{notice}</div>}
      {error && (
        <div role="alert" className="bg-destructive/10 text-destructive text-sm px-4 py-3 border border-destructive/20">
          {error}
        </div>
      )}

      {step === "password" ? (
        <form onSubmit={handlePassword} className="space-y-5">
          <label className="block">
            <span className={label}>אימייל</span>
            <input type="email" required autoComplete="username webauthn" value={email} onChange={(e) => setEmail(e.target.value)} className={field} />
          </label>
          <label className="block">
            <span className={label}>סיסמה</span>
            <input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className={field} />
          </label>
          <button type="submit" disabled={busy} className={primary}>
            {busy ? "מתחבר…" : "התחברות"}
          </button>
          <button type="button" onClick={handlePasskey} className="w-full border border-brand-border py-3 rounded-full text-brand-primary hover:bg-brand-bg-alt">
            התחברות עם מפתח גישה (Face ID / טביעת אצבע)
          </button>
          <p className="text-center text-sm">
            <Link href="/account/forgot" className="text-brand-accent hover:underline">שכחתי סיסמה</Link>
          </p>
        </form>
      ) : (
        <form onSubmit={handleCode} className="space-y-5">
          <p className="text-sm text-brand-text">
            {step === "totp" ? "הזינו את הקוד בן 6 הספרות מאפליקציית האימות." : "הזינו אחד מקודי הגיבוי ששמרתם."}
          </p>
          <label className="block">
            <span className={label}>{step === "totp" ? "קוד אימות" : "קוד גיבוי"}</span>
            <input
              required
              inputMode={step === "totp" ? "numeric" : "text"}
              autoComplete="one-time-code"
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className={field + " text-center tracking-[0.3em]"}
              dir="ltr"
            />
          </label>
          <label className="flex items-center gap-2 text-sm text-brand-text-soft">
            <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
            לזכור את המכשיר הזה ל-30 יום (רק במחשב אישי)
          </label>
          <button type="submit" disabled={busy} className={primary}>
            {busy ? "בודק…" : "אישור"}
          </button>
          <button type="button" className="w-full text-sm text-brand-accent hover:underline" onClick={() => { setStep(step === "totp" ? "backup" : "totp"); setCode(""); setError(null); }}>
            {step === "totp" ? "אין גישה לאפליקציה? קוד גיבוי" : "חזרה לקוד מהאפליקציה"}
          </button>
        </form>
      )}

      <p className="text-center text-sm pt-2 border-t border-brand-border">
        אין לך חשבון?{" "}
        <Link href="/account/register" className="text-brand-accent hover:underline">
          הרשמה
        </Link>
      </p>
    </div>
  );
}
