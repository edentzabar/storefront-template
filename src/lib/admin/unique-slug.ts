import "server-only";
import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";

/**
 * Slug / SKU de-duplication helpers.
 *
 * Both `Product.slug` and `Product.sku` are `@unique` in the schema, and
 * the admin form derives the slug from the Hebrew product name. Two
 * products called "טבעת כסף" therefore want the same slug, and the
 * second insert throws a raw Postgres constraint error the merchant
 * can't act on. Same story for categories.
 *
 * These helpers suffix with -2 / -3 / ... until a free value is found,
 * so the merchant can name things whatever they like and the URL just
 * gets a number.
 *
 * `excludeId` lets update paths keep their own current value — re-saving
 * a product without renaming it must not bump the suffix each time.
 */

const MAX_ATTEMPTS = 999;

/**
 * True for Prisma's unique-constraint violation.
 *
 * The unique* helpers below do a check-then-insert, which is inherently
 * racy: two concurrent admin saves can both see a slug as free. The DB's
 * unique index is what actually guarantees correctness — it rejects the
 * loser with P2002. Callers wrap their create/update in
 * `retryOnUniqueViolation` so the loser silently recomputes a fresh
 * suffix instead of showing the merchant a raw Postgres error.
 */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: string }).code === "P2002"
  );
}

/**
 * Run `fn`, retrying a couple of times if it fails on a unique
 * constraint. `fn` must recompute its unique values on each attempt,
 * which is why it takes no arguments and the caller closes over the
 * uniqueProductSlug/Sku calls.
 */
export async function retryOnUniqueViolation<T>(
  fn: () => Promise<T>,
  attempts = 3,
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * Try the caller's exact value FIRST. Only if it's taken do we start
 * appending -2 / -3.
 *
 * Critically, we never rewrite the desired value up-front: slugs and
 * SKUs legitimately end in digits ("iphone-15", "JC-RG-001"), and
 * stripping that would silently rename the merchant's product and
 * break its URL on an ordinary re-save.
 */
export async function uniqueProductSlug(
  desired: string,
  excludeId: string | null,
): Promise<string> {
  let candidate = desired;
  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    const existing = await prisma.product.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!existing || existing.id === excludeId) return candidate;
    candidate = `${desired}-${n + 1}`;
  }
  throw new Error("לא הצלחנו לייצר כתובת ייחודית למוצר");
}

const AUTO_SKU_PREFIX = "__auto-";

/**
 * SKU is `@unique` but optional in practice — merchants who don't use
 * SKUs leave it blank, and an empty string can only be stored once. We
 * mint an internal placeholder in that case; `displaySku()` in
 * @/lib/sku hides it from every human-facing surface.
 */
export async function uniqueProductSku(
  desired: string,
  excludeId: string | null,
): Promise<string> {
  const trimmed = desired.trim();

  if (!trimmed) {
    // No SKU supplied. If this row already carries an auto-minted one,
    // keep it — otherwise every no-op save would rewrite the unique
    // column with a fresh UUID for no reason.
    if (excludeId) {
      const current = await prisma.product.findUnique({
        where: { id: excludeId },
        select: { sku: true },
      });
      if (current && current.sku.startsWith(AUTO_SKU_PREFIX)) {
        return current.sku;
      }
    }
    return `${AUTO_SKU_PREFIX}${randomUUID()}`;
  }

  // Try the merchant's exact SKU first. Never pre-strip a trailing
  // number: "JC-RG-001" is a real barcode, not a collision suffix.
  let candidate = trimmed;
  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    const existing = await prisma.product.findUnique({
      where: { sku: candidate },
      select: { id: true },
    });
    if (!existing || existing.id === excludeId) return candidate;
    candidate = `${trimmed}-${n + 1}`;
  }
  throw new Error("לא הצלחנו לייצר מק״ט ייחודי");
}
