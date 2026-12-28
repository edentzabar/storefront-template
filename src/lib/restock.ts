import "server-only";
import { prisma } from "@/lib/prisma";
import { siteConfig } from "@/lib/site-config";
import { brandPalette } from "@/lib/brand";
import { sendEmail, isEmailConfigured } from "@/lib/email/client";
import { escapeHtml, safeEmailUrl } from "@/lib/email/escape";

/*
 * Internal restock helpers. No "use server" here on purpose: exports of
 * a "use server" file are public endpoints, and this one sends email to
 * every address on a waitlist.
 */

/**
 * Send notifications for one product that just returned to stock.
 * Called from updateProduct / bulk stock actions whenever a product's
 * stock transitions from 0 → >0. Gracefully no-ops if Resend is not
 * configured (RESEND_API_KEY missing) — entries stay un-notified and
 * can be re-sent later once email is wired up.
 */
export async function notifyRestockWaitlist(productId: string): Promise<{
  ok: boolean;
  sent: number;
  skipped: boolean;
}> {
  // Pull all un-notified rows
  const pending = await prisma.restockNotification.findMany({
    where: { productId, notifiedAt: null },
    select: { id: true, email: true },
  });
  if (pending.length === 0) {
    return { ok: true, sent: 0, skipped: false };
  }

  // No Resend configured → silently leave entries pending. They'll
  // ship the next time the product restocks AND email is wired up.
  if (!isEmailConfigured()) {
    return { ok: true, sent: 0, skipped: true };
  }

  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { name: true, slug: true, image: true, price: true },
  });
  if (!product) {
    return { ok: false, sent: 0, skipped: false };
  }

  const productUrl = `${siteConfig.url}/product/${product.slug}`;
  const subject = `${product.name} חזר למלאי! 🎉`;

  let sentCount = 0;
  for (const row of pending) {
    try {
      const sent = await sendEmail({
        to: row.email,
        subject,
        html: restockEmailHtml({
          productName: product.name,
          productUrl,
          productImage: product.image,
          productPrice: product.price,
        }),
      });
      if (!sent.ok) continue; // stays pending, retried on the next restock
      await prisma.restockNotification.update({
        where: { id: row.id },
        data: { notifiedAt: new Date() },
      });
      sentCount += 1;
    } catch {
      // Individual send failure — leave un-notified, try again next restock
    }
  }
  return { ok: true, sent: sentCount, skipped: false };
}

function restockEmailHtml(o: {
  productName: string;
  productUrl: string;
  productImage: string;
  productPrice: number;
}): string {
  const p = brandPalette;
  const img = safeEmailUrl(o.productImage, "");
  const priceLabel = `${siteConfig.currency.symbol}${o.productPrice.toLocaleString("he-IL")}`;
  return `<!doctype html>
<html lang="he" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width" />
  <title>${escapeHtml(o.productName)} חזר למלאי</title>
</head>
<body style="margin:0;padding:24px;background:${p.bg};font-family:'Heebo',sans-serif;color:${p.text};">
  <table cellpadding="0" cellspacing="0" border="0" align="center" width="560" style="max-width:560px;margin:0 auto;background:${p.surface};border:1px solid ${p.border};">
    <tr>
      <td style="padding:32px 32px 16px;text-align:center;">
        <h1 style="margin:0;color:${p.primary};font-size:24px;font-weight:600;">חדשות טובות 🎉</h1>
        <p style="margin:12px 0 0;color:${p.textSoft};">המוצר שביקשת לדעת עליו חזר למלאי.</p>
      </td>
    </tr>
    <tr>
      <td style="padding:24px 32px;">
        <table cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr>
            <td width="120" valign="top">
              ${img ? `<img src="${img}" alt="${escapeHtml(o.productName)}" width="120" style="display:block;border:1px solid ${p.border};border-radius:4px;" />` : ""}
            </td>
            <td valign="top" style="padding-right:18px;">
              <div style="font-size:16px;font-weight:600;color:${p.primary};margin-bottom:6px;">${escapeHtml(o.productName)}</div>
              <div style="font-size:18px;color:${p.accent};margin-bottom:12px;">${priceLabel}</div>
              <a href="${safeEmailUrl(o.productUrl)}" style="display:inline-block;background:${p.accent};color:#fff;text-decoration:none;padding:12px 24px;border-radius:999px;font-size:14px;font-weight:500;">לעמוד המוצר →</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:18px 32px;border-top:1px solid ${p.border};text-align:center;font-size:12px;color:${p.textSoft};">
        קיבלת את המייל כי ביקשת עדכון לכשהמוצר יחזור.<br/>
        ${escapeHtml(siteConfig.name)}
      </td>
    </tr>
  </table>
</body>
</html>`;
}
