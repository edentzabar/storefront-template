"use server";

import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { rateLimit, getClientIp, POLICIES } from "@/lib/rate-limit";

/**
 * Restock waitlist — visitors signal "email me when this is back" on
 * out-of-stock product pages. We store the request, and notify them
 * automatically the next time stock returns (see notifyRestockWaitlist in
 * src/lib/restock.ts, a server-only module called from admin product
 * updates).
 */

const signupSchema = z.object({
  productId: z.string().min(1),
  email: z.string().email("כתובת אימייל לא תקינה").max(200),
});

export type RestockSignupResult = {
  ok: boolean;
  error?: string;
  /** True if this email was already on the list (we don't reveal a real "exists" — same response either way) */
  alreadyOnList?: boolean;
};

/** Add an email to a product's waitlist. Idempotent — duplicates are
 *  treated as success (we don't leak whether the email was already on
 *  the list). Returns the same shape either way. */
export async function joinRestockWaitlist(
  input: unknown,
): Promise<RestockSignupResult> {
  const parsed = signupSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "קלט לא תקין",
    };
  }
  const { productId, email } = parsed.data;
  const normalizedEmail = email.toLowerCase().trim();

  // SECURITY: Rate-limit per-IP and per-email to prevent spam signups
  // and DB bloat. 5 per hour per IP is generous for legit users.
  const ip = await getClientIp();
  const ipLimit = await rateLimit(`restock:ip:${ip}`, POLICIES.spam);
  const emailLimit = await rateLimit(`restock:e:${normalizedEmail}`, POLICIES.spam);
  if (!ipLimit.ok || !emailLimit.ok) {
    return { ok: false, error: "יותר מדי בקשות, חכי קצת" };
  }

  // Make sure the product actually exists + is currently out of stock
  // (defense in depth — UI already only shows the form when stock=0).
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { id: true, stock: true, name: true },
  });
  if (!product) {
    return { ok: false, error: "מוצר לא נמצא" };
  }
  if (product.stock > 0) {
    return {
      ok: false,
      error: "המוצר במלאי כרגע, אין צורך בהרשמה לעדכון.",
    };
  }

  try {
    await prisma.restockNotification.upsert({
      where: {
        productId_email: { productId, email: normalizedEmail },
      },
      create: { productId, email: normalizedEmail },
      update: {}, // idempotent
    });
    return { ok: true };
  } catch (err) {
    // Never echo DB errors to the browser; keep the details in server logs.
    console.error("[joinRestockWaitlist] failed", err);
    return { ok: false, error: "שגיאה ברישום, נסו שוב מאוחר יותר" };
  }
}

