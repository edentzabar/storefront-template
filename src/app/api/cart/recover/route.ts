import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { rateLimit, getClientIp, POLICIES } from "@/lib/rate-limit";
import { verifyToken } from "@/lib/tokens";
import { hydrateCartItems, parseStoredItems } from "@/lib/abandoned-cart";

/**
 * GET /api/cart/recover?token=xxx
 *
 * Accepts only HMAC-signed tokens issued by the abandoned-cart email job
 * ({ cartId, exp }). The legacy plain `recoveryToken` cuid path was
 * removed: it was unsigned, long-lived and enumerable.
 *
 * The response carries only what the cart page needs to refill the cart
 * (items rebuilt from the live catalog). No email or name is returned,
 * so a leaked link doesn't disclose who the cart belongs to.
 *
 * Rate-limited per IP.
 */
export async function GET(req: Request) {
  const ip = await getClientIp();
  const rl = await rateLimit(`cart-recover:${ip}`, POLICIES.metric);
  if (!rl.ok) return NextResponse.json({ error: "rate limited" }, { status: 429 });

  const { searchParams } = new URL(req.url);
  const token = searchParams.get("token");
  if (!token || token.length > 2000) {
    return NextResponse.json({ error: "missing token" }, { status: 400 });
  }

  const verified = verifyToken<{ cartId: string; exp: number }>(token);
  if (!verified || typeof verified.cartId !== "string") {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const cart = await prisma.abandonedCart.findUnique({
    where: { id: verified.cartId },
    select: { items: true, recoveredAt: true },
  });
  if (!cart) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (cart.recoveredAt) {
    return NextResponse.json({ error: "already recovered" }, { status: 410 });
  }

  const { items } = await hydrateCartItems(parseStoredItems(cart.items));
  return NextResponse.json(
    { items },
    { headers: { "Cache-Control": "no-store" } },
  );
}
