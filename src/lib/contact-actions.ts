"use server";

import { z } from "zod";
import { siteConfig } from "@/lib/site-config";
import { brandPalette } from "@/lib/brand";
import { rateLimit, getClientIp, POLICIES } from "@/lib/rate-limit";
import { sendEmail, isEmailConfigured } from "@/lib/email/client";

/**
 * Contact form → email to the shop owner. There is deliberately no DB
 * table here: the merchant reads these in their inbox like any other
 * lead, and we avoid holding customer messages we have no UI to show.
 */

const contactSchema = z.object({
  name: z.string().trim().min(2, "השם קצר מדי").max(100),
  email: z.string().trim().email("כתובת אימייל לא תקינה").max(200),
  phone: z.string().trim().max(30).optional().or(z.literal("")),
  subject: z.string().trim().max(100).optional().or(z.literal("")),
  message: z.string().trim().min(5, "ההודעה קצרה מדי").max(5000),
});

export type ContactResult = { ok: true } | { ok: false; error: string };

export async function submitContactForm(input: unknown): Promise<ContactResult> {
  const parsed = contactSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "קלט לא תקין" };
  }
  const { name, email, phone, subject, message } = parsed.data;

  // SECURITY: throttle per IP and per sender address so the form can't be
  // turned into a relay for spam to the merchant's inbox.
  const ip = await getClientIp();
  const ipLimit = await rateLimit(`contact:ip:${ip}`, POLICIES.spam);
  const mailLimit = await rateLimit(
    `contact:e:${email.toLowerCase()}`,
    POLICIES.spam,
  );
  if (!ipLimit.ok || !mailLimit.ok) {
    return { ok: false, error: "נשלחו יותר מדי הודעות. נסו שוב בעוד כמה דקות." };
  }

  if (!isEmailConfigured()) {
    // Better an honest failure than a "sent!" that goes nowhere.
    return {
      ok: false,
      error: `שליחת הטופס אינה זמינה כרגע. אפשר לכתוב לנו ישירות ל-${siteConfig.contact.email}`,
    };
  }

  const to = process.env.ADMIN_NOTIFICATION_EMAIL ?? siteConfig.contact.email;
  const result = await sendEmail({
    to,
    // Merchant hits Reply and answers the customer directly.
    replyTo: email,
    subject: `פנייה חדשה מהאתר${subject ? `: ${subject}` : ""}`,
    html: contactEmailHtml({ name, email, phone, subject, message }),
  });
  if (!result.ok) {
    return {
      ok: false,
      error: `שליחת ההודעה נכשלה. אפשר לכתוב לנו ישירות ל-${siteConfig.contact.email}`,
    };
  }
  return { ok: true };
}

function contactEmailHtml(o: {
  name: string;
  email: string;
  phone?: string;
  subject?: string;
  message: string;
}): string {
  const p = brandPalette;
  const row = (label: string, value: string) =>
    value
      ? `<tr>
          <td style="padding:6px 0;color:${p.textSoft};width:90px;">${label}</td>
          <td style="padding:6px 0;color:${p.text};font-weight:500;">${escapeHtml(value)}</td>
        </tr>`
      : "";
  return `<!doctype html>
<html lang="he" dir="rtl">
<head><meta charset="utf-8" /><title>פנייה חדשה</title></head>
<body style="margin:0;padding:24px;background:${p.bg};font-family:'Heebo',sans-serif;color:${p.text};">
  <table cellpadding="0" cellspacing="0" border="0" align="center" width="560" style="max-width:560px;margin:0 auto;background:${p.surface};border:1px solid ${p.border};">
    <tr>
      <td style="padding:28px 32px 8px;">
        <h1 style="margin:0;color:${p.primary};font-size:20px;font-weight:600;">פנייה חדשה מהאתר</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:12px 32px;">
        <table cellpadding="0" cellspacing="0" border="0" width="100%" style="font-size:14px;">
          ${row("שם", o.name)}
          ${row("אימייל", o.email)}
          ${row("טלפון", o.phone ?? "")}
          ${row("נושא", o.subject ?? "")}
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:12px 32px 28px;">
        <div style="color:${p.textSoft};font-size:13px;margin-bottom:6px;">ההודעה</div>
        <div style="white-space:pre-wrap;line-height:1.7;font-size:14px;border:1px solid ${p.border};padding:14px;background:${p.bg};">${escapeHtml(o.message)}</div>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
