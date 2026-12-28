import "server-only";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { nextCookies } from "better-auth/next-js";
import { twoFactor, haveIBeenPwned } from "better-auth/plugins";
import { passkey } from "@better-auth/passkey";
import { prisma } from "@/lib/prisma";
import { siteConfig } from "@/lib/site-config";
import { sendEmail } from "@/lib/email/client";
import { verifyEmailTemplate, resetPasswordTemplate } from "@/lib/email/templates";

const isProd = process.env.NODE_ENV === "production";

// Fail loudly on a misconfigured deployment instead of degrading silently.
function requireAuthSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET is missing or too short (need 32+ chars). Generate with: openssl rand -base64 48");
  }
  return secret;
}
function requireBaseUrl(): string {
  const url = process.env.BETTER_AUTH_URL;
  if (!url) {
    if (isProd) throw new Error("BETTER_AUTH_URL is required in production");
    return "http://localhost:3300";
  }
  if (isProd && !url.startsWith("https://")) throw new Error("BETTER_AUTH_URL must be https in production");
  return url;
}

const baseURL = requireBaseUrl();

export const auth = betterAuth({
  appName: siteConfig.name,
  secret: requireAuthSecret(),
  baseURL,
  trustedOrigins: [new URL(baseURL).origin],
  database: prismaAdapter(prisma, { provider: "postgresql" }),

  emailAndPassword: {
    enabled: true,
    // OWASP: length over complexity rules; breached passwords are rejected by haveIBeenPwned below.
    minPasswordLength: 12,
    maxPasswordLength: 128,
    // Nobody gets a session before proving they own the address (prevents pre-registering
    // the merchant's email and being promoted to staff later).
    requireEmailVerification: true,
    autoSignIn: false,
    revokeSessionsOnPasswordReset: true,
    resetPasswordTokenExpiresIn: 60 * 60, // 1 hour, single use
    async sendResetPassword({ user, url }) {
      const tpl = resetPasswordTemplate({ name: user.name || "שלום", url });
      const r = await sendEmail({ to: user.email, subject: tpl.subject, html: tpl.html });
      if (!r.ok && !r.skipped) console.error("[auth] reset email failed");
    },
  },

  emailVerification: {
    sendOnSignUp: true,
    sendOnSignIn: true, // an unverified user trying to sign in gets a fresh link
    autoSignInAfterVerification: true,
    expiresIn: 60 * 60 * 24,
    async sendVerificationEmail({ user, url }) {
      const tpl = verifyEmailTemplate({ name: user.name || "שלום", url });
      const r = await sendEmail({ to: user.email, subject: tpl.subject, html: tpl.html });
      if (!r.ok && !r.skipped) console.error("[auth] verification email failed");
    },
  },

  user: {
    additionalFields: {
      phone: { type: "string", required: false, input: true },
      // input:false → can never be set through sign-up or update-user. Roles change only via
      // the staff-management action (requires staff.manage + step-up) or the CLI.
      role: { type: "string", required: false, input: false, defaultValue: "customer" },
    },
  },

  session: {
    expiresIn: 60 * 60 * 24 * 30, // customers: 30 days. Staff are cut at 12h / 30 min idle in src/lib/staff.ts
    updateAge: 60 * 5, // touch updatedAt every 5 minutes of use (drives the staff idle timeout)
    freshAge: 60 * 10, // "fresh" for sensitive better-auth endpoints (change email/password, delete user)
  },

  // Brute-force protection that works across serverless instances: counters live in Postgres.
  rateLimit: {
    enabled: true,
    storage: "database",
    modelName: "rateLimit",
    window: 60,
    max: 100,
    customRules: {
      "/sign-in/email": { window: 60, max: 5 },
      "/sign-up/email": { window: 60 * 10, max: 5 },
      "/request-password-reset": { window: 60 * 10, max: 3 },
      "/reset-password": { window: 60 * 10, max: 5 },
      "/send-verification-email": { window: 60 * 10, max: 3 },
      "/two-factor/verify-totp": { window: 60, max: 5 },
      "/two-factor/verify-backup-code": { window: 60, max: 5 },
      "/passkey/verify-authentication": { window: 60, max: 10 },
    },
  },

  advanced: {
    useSecureCookies: isProd, // __Secure- prefix + Secure flag in production
    defaultCookieAttributes: { httpOnly: true, sameSite: "lax", secure: isProd },
    ipAddress: { ipAddressHeaders: ["x-vercel-forwarded-for", "x-real-ip", "x-forwarded-for"] },
  },

  plugins: [
    twoFactor({
      issuer: siteConfig.name,
      totpOptions: { digits: 6, period: 30 },
      backupCodeOptions: { amount: 10, length: 10 },
    }),
    passkey({ rpName: siteConfig.name }),
    // Rejects passwords that appear in known breaches (k-anonymity, only a hash prefix leaves the server).
    haveIBeenPwned({ customPasswordCompromisedMessage: "הסיסמה הזו הופיעה בדליפות מידע ידועות. בחרו סיסמה אחרת." }),
    nextCookies(), // must stay last
  ],
});

export type Session = typeof auth.$Infer.Session;
