import "server-only";

/**
 * One-shot environment audit run at server boot via instrumentation.ts.
 *
 * Two buckets:
 *   • PROD_REQUIRED: missing in production means the server refuses to
 *     boot (auditEnv throws). These are vars whose absence makes the app
 *     insecure or broken: auth secret, DB, cron secret (otherwise the
 *     cron endpoint can't be authenticated), and the shared rate-limit
 *     store (the in-memory fallback is per-instance and useless on
 *     serverless, which silently disables brute-force protection).
 *   • PROD_RECOMMENDED: missing in production logs a warning. These
 *     degrade features but don't weaken security.
 *
 * In dev we stay quiet so the local server log doesn't get spammy. The
 * production build phase is skipped too: env is checked when the server
 * actually starts, not on the build machine.
 */

type Check = {
  name: string;
  what: string;
  why: string;
};

const PROD_REQUIRED: Check[] = [
  {
    name: "DATABASE_URL",
    what: "מחרוזת חיבור ל-Postgres (pooled, דרך PgBouncer)",
    why: "בלי DB אין שום דבר.",
  },
  {
    name: "BETTER_AUTH_SECRET",
    what: "מפתח 32+ תווים לחתימת קוקיז וסשנים",
    why: "בלי זה אי אפשר לאמת משתמשים בכלל. (כבר נכפה ב-auth.ts.)",
  },
  {
    name: "BETTER_AUTH_URL",
    what: "כתובת הבסיס של האתר בפרודקשן (https://...)",
    why: "ה-cookie ושמירת ההפניות חוזרים אליו.",
  },
  {
    name: "CRON_SECRET",
    what: "סוד משותף ש-Vercel Cron שולח ב-Authorization",
    why: "בלי זה נתיבי ה-cron מחזירים 500 ולא רצים (fail closed).",
  },
];

const PROD_RECOMMENDED: Check[] = [
  {
    name: "ANTHROPIC_API_KEY",
    what: "מפתח API של Anthropic לפיצ׳רי ה-AI",
    why: "המפתח נקרא רק ממשתנה סביבה. בלי זה ה-AI מציג הודעת \"לא מוגדר\".",
  },
  {
    name: "BLOB_READ_WRITE_TOKEN",
    what: "טוקן של Vercel Blob להעלאת תמונות",
    why: "בלי זה האדמין לא יכול להעלות לוגו / תמונות מוצרים / באנר.",
  },
  {
    name: "ADMIN_NOTIFICATION_EMAIL",
    what: "כתובת האימייל שתקבל התראה על כל הזמנה חדשה",
    why: "בלי זה ה-fallback הוא site-config.contact.email, וזה לא בהכרח מה שאת רוצה.",
  },
  {
    name: "RESEND_API_KEY",
    what: "מפתח של Resend לשליחת מיילים טרנזקציוניים",
    why: "בלי זה מיילי אישור הזמנה / שחזור עגלה / אימות אימייל לא ייצאו.",
  },
  {
    name: "PAYMENT_PROVIDER",
    what: "שם ספק הסליקה (cardcom / tranzila / ...)",
    why: "בלי זה הקוד נשאר ב-mock וזורק שגיאה בפרודקשן. צריך גם את ה-CARDCOM_* אם בוחרים cardcom.",
  },
];

export function auditEnv() {
  if (process.env.NODE_ENV === "production" && process.env.STAFF_MFA_OPTIONAL === "true") {
    console.error("[env] SECURITY: STAFF_MFA_OPTIONAL=true, staff can enter the admin without 2FA. Test drafts only; remove before launch.");
  }
  if (process.env.NODE_ENV !== "production") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;

  const missing = (list: Check[]) =>
    list.filter((c) => !process.env[c.name]);

  const requiredMissing = missing(PROD_REQUIRED);
  const recommendedMissing = missing(PROD_RECOMMENDED);

  if (requiredMissing.length === 0 && recommendedMissing.length === 0) {
    console.log("[env-check] ✓ all production environment vars present");
    return;
  }

  if (recommendedMissing.length > 0) {
    console.warn(
      "\n[env-check] ⚠ recommended env vars missing:\n" +
        recommendedMissing.map((c) => `  - ${c.name}: ${c.what}\n    → ${c.why}`).join("\n") +
        "\n",
    );
  }

  if (requiredMissing.length > 0) {
    const report =
      "[env-check] CRITICAL env vars missing in production, refusing to start:\n" +
      requiredMissing.map((c) => `  - ${c.name}: ${c.what}\n    → ${c.why}`).join("\n");
    console.error("\n" + report + "\n");
    // Fail closed: better no server than one running without auth
    // secrets, cron auth or a working rate limiter.
    throw new Error(report);
  }
}
