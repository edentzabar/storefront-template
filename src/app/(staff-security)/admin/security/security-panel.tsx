"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import QRCode from "qrcode";
import { authClient } from "@/lib/auth-client";
import { revokeMySession, revokeMyOtherSessions } from "@/lib/staff-security-actions";

type Props = {
  twoFactorEnabled: boolean;
  passkeys: { id: string; name: string; createdAt: string | null }[];
  sessions: { id: string; current: boolean; createdAt: string; updatedAt: string; ip: string | null; ua: string | null }[];
};

const card = "bg-card rounded-[22px] p-7 shadow-[6px_8px_12px_-4px_rgba(10,20,35,.38)]";
const btn = "bg-primary text-primary-foreground rounded-full px-5 py-2.5 font-semibold disabled:opacity-50";
const btnLine = "border border-primary text-primary rounded-full px-5 py-2.5 font-semibold";
const field = "w-full border border-border rounded-xl px-4 py-3";
const fmt = (d: string) => new Date(d).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" });

export function SecurityPanel({ twoFactorEnabled, passkeys, sessions }: Props) {
  const router = useRouter();
  const [pw, setPw] = useState("");
  const [qr, setQr] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [backup, setBackup] = useState<string[] | null>(null);
  const [code, setCode] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function start2fa(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    const { data, error } = await authClient.twoFactor.enable({ password: pw });
    setBusy(false);
    if (error || !data) return setMsg("הסיסמה לא נכונה");
    if (data.method !== "totp") return setMsg("שגיאה בהגדרה. נסו שוב.");
    setPw("");
    setBackup(data.backupCodes);
    setSecret(new URL(data.totpURI).searchParams.get("secret"));
    setQr(await QRCode.toDataURL(data.totpURI, { margin: 1, width: 220 }));
  }

  async function confirm2fa(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    const { error } = await authClient.twoFactor.verifyTotp({ code: code.replace(/\s/g, "") });
    setBusy(false);
    if (error) return setMsg("הקוד לא נכון. בדקו שהשעון בטלפון מעודכן ונסו שוב.");
    setQr(null);
    setMsg("האימות הדו שלבי פעיל. שמרו את קודי הגיבוי במקום בטוח.");
    router.refresh();
  }

  async function addPasskey() {
    setMsg(null);
    const res = await authClient.passkey.addPasskey({ name: navigator.platform || "מפתח גישה" });
    if (res?.error) return setMsg("לא הצלחנו להוסיף מפתח גישה");
    router.refresh();
  }

  async function removePasskey(id: string) {
    await authClient.passkey.deletePasskey({ id });
    router.refresh();
  }

  return (
    <>
      {msg && <div role="status" className="bg-card rounded-xl px-5 py-3 text-primary">{msg}</div>}

      <section className={card}>
        <h2 className="text-xl font-bold text-primary">אימות דו שלבי</h2>
        {twoFactorEnabled && !backup ? (
          <p className="mt-2 text-emerald-700 font-semibold">פעיל. בכל התחברות לניהול החנות תתבקשו לקוד מהאפליקציה.</p>
        ) : qr ? (
          <form onSubmit={confirm2fa} className="mt-4 space-y-4">
            <p>סרקו את הקוד באפליקציית אימות (Google Authenticator, Microsoft Authenticator, 1Password) והזינו את הקוד שמופיע בה.</p>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={qr} alt="קוד QR להגדרת אפליקציית האימות" width={220} height={220} className="mx-auto" />
            {secret && <p className="text-sm text-center text-muted-foreground" dir="ltr">{secret}</p>}
            <input className={field + " text-center tracking-[0.3em]"} dir="ltr" inputMode="numeric" autoComplete="one-time-code" required value={code} onChange={(e) => setCode(e.target.value)} placeholder="000000" />
            <button className={btn} disabled={busy}>הפעלה</button>
          </form>
        ) : !twoFactorEnabled ? (
          <form onSubmit={start2fa} className="mt-4 space-y-4">
            <p>ניהול החנות נפתח רק אחרי הפעלת אימות דו שלבי. הזינו את הסיסמה כדי להתחיל.</p>
            <input type="password" className={field} autoComplete="current-password" required value={pw} onChange={(e) => setPw(e.target.value)} placeholder="סיסמה" />
            <button className={btn} disabled={busy}>המשך</button>
          </form>
        ) : null}
        {backup && (
          <div className="mt-5 bg-muted rounded-xl p-4">
            <p className="font-semibold text-primary">קודי גיבוי (כל קוד פעם אחת, למקרה שהטלפון לא זמין):</p>
            <ul className="grid grid-cols-2 gap-2 mt-3 font-mono" dir="ltr">{backup.map((c) => <li key={c}>{c}</li>)}</ul>
          </div>
        )}
      </section>

      <section className={card}>
        <h2 className="text-xl font-bold text-primary">מפתחות גישה</h2>
        <p className="mt-2 text-muted-foreground">התחברות עם Face ID, טביעת אצבע או מפתח אבטחה, בלי סיסמה. עמיד לפישינג.</p>
        <ul className="mt-4 space-y-2">
          {passkeys.map((p) => (
            <li key={p.id} className="flex justify-between items-center border-b border-border py-2">
              <span>{p.name}{p.createdAt ? ` · ${fmt(p.createdAt)}` : ""}</span>
              <button className="text-sm text-destructive" onClick={() => removePasskey(p.id)}>הסרה</button>
            </li>
          ))}
        </ul>
        <button className={btnLine + " mt-4"} onClick={addPasskey}>הוספת מפתח גישה</button>
      </section>

      <section className={card}>
        <h2 className="text-xl font-bold text-primary">חיבורים פעילים</h2>
        <ul className="mt-4 space-y-3">
          {sessions.map((s) => (
            <li key={s.id} className="flex justify-between gap-4 border-b border-border pb-3">
              <div className="text-sm">
                <div className="font-semibold">{s.current ? "המכשיר הזה" : (s.ua ?? "דפדפן").slice(0, 60)}</div>
                <div className="text-muted-foreground">{s.ip ?? ""} · נכנס {fmt(s.createdAt)} · פעיל {fmt(s.updatedAt)}</div>
              </div>
              {!s.current && <button className="text-sm text-destructive" onClick={async () => { await revokeMySession(s.id); router.refresh(); }}>ניתוק</button>}
            </li>
          ))}
        </ul>
        <button className={btnLine + " mt-4"} onClick={async () => { await revokeMyOtherSessions(); router.refresh(); }}>ניתוק כל שאר החיבורים</button>
      </section>
    </>
  );
}
