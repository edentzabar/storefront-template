import { NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "crypto";
import { prisma } from "@/lib/prisma";
import { sendEmail, isEmailConfigured } from "@/lib/email/client";
import { abandonedCartEmail } from "@/lib/email/abandoned-cart-template";
import { siteConfig } from "@/lib/site-config";
import { signToken } from "@/lib/tokens";
import { hydrateCartItems, parseStoredItems } from "@/lib/abandoned-cart";

/**
 * Vercel Cron: runs hourly to email customers whose carts have been
 * inactive for at least 60 minutes and who haven't been reminded yet.
 *
 * Protected by CRON_SECRET (set in Vercel env vars). Vercel automatically
 * sends Authorization: Bearer <CRON_SECRET> when invoking via the cron config.
 * In production a missing secret is a hard failure (fail closed); in
 * development the route can be called without it for manual testing.
 *
 * Configure schedule in vercel.json.
 */

/** Don't send more than one reminder to the same address within this window. */
const PER_EMAIL_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Constant-time bearer check (hashing first equalizes lengths). */
function isAuthorized(req: Request, secret: string): boolean {
  const header = req.headers.get("authorization") ?? "";
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      console.error("[cron/abandoned-cart] CRON_SECRET is not set; refusing to run.");
      return NextResponse.json({ error: "Server misconfigured" }, { status: 500 });
    }
  } else if (!isAuthorized(req, secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!isEmailConfigured()) {
    return NextResponse.json({
      ok: true,
      skipped: "Email not configured (RESEND_API_KEY missing)",
      sent: 0,
    });
  }

  const cutoff = new Date(Date.now() - 60 * 60 * 1000); // 1 hour ago
  const ttl = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000); // 2 weeks (don't email very old carts)

  const candidates = await prisma.abandonedCart.findMany({
    where: {
      reminderSentAt: null,
      recoveredAt: null,
      updatedAt: { lte: cutoff, gte: ttl },
    },
    orderBy: { createdAt: "asc" },
    take: 50, // safety cap per run
  });

  let sent = 0;
  const failures: { id: string; reason: string }[] = [];
  const remindedThisRun = new Set<string>();

  for (const cart of candidates) {
    try {
      // One reminder per address per cooldown window, however many carts
      // were saved for it (limits abuse of the save endpoint as a mailer).
      const recentlyReminded =
        remindedThisRun.has(cart.email) ||
        (await prisma.abandonedCart.count({
          where: {
            email: cart.email,
            reminderSentAt: { gte: new Date(Date.now() - PER_EMAIL_COOLDOWN_MS) },
          },
        })) > 0;
      if (recentlyReminded) {
        // Mark as handled so it isn't reconsidered every hour.
        await prisma.abandonedCart.update({
          where: { id: cart.id },
          data: { reminderSentAt: new Date(0) },
        });
        continue;
      }

      // Rebuild the cart from the live catalog: the DB row only holds
      // product references, never client-supplied names/prices/images.
      const { items, subtotal } = await hydrateCartItems(parseStoredItems(cart.items));
      if (items.length === 0) {
        await prisma.abandonedCart.update({
          where: { id: cart.id },
          data: { reminderSentAt: new Date(0) },
        });
        continue;
      }

      // Signed, time-bounded token (14 days, matching the TTL above).
      const token = signToken({ cartId: cart.id }, 14 * 24 * 60 * 60_000);
      const recoveryUrl = `${siteConfig.url}/cart?recover=${encodeURIComponent(token)}`;
      const tpl = abandonedCartEmail({
        customerName: cart.customerName,
        items,
        subtotal,
        recoveryUrl,
      });
      const result = await sendEmail({
        to: cart.email,
        subject: tpl.subject,
        html: tpl.html,
      });
      if (result.ok) {
        await prisma.abandonedCart.update({
          where: { id: cart.id },
          data: { reminderSentAt: new Date() },
        });
        remindedThisRun.add(cart.email);
        sent++;
      } else if (!result.skipped) {
        console.error("[cron/abandoned-cart] send failed", cart.id, result.error);
        failures.push({ id: cart.id, reason: "send_failed" });
      }
    } catch (err) {
      console.error("[cron/abandoned-cart] error", cart.id, err);
      failures.push({ id: cart.id, reason: "error" });
    }
  }

  return NextResponse.json({
    ok: true,
    sent,
    eligible: candidates.length,
    failures,
  });
}
