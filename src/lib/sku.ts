/**
 * Product.sku is `@unique` in the schema, but plenty of merchants don't
 * use SKUs at all. An empty string can only be stored once, so the
 * second SKU-less product would violate the constraint.
 *
 * Fix: when no SKU is supplied we store an internal placeholder shaped
 * `__auto-<uuid>`. It satisfies the unique index and never collides.
 * Everywhere the SKU is shown to a human we run it through
 * `displaySku()` so the placeholder reads as empty.
 *
 * The prefix uses a double underscore because that's not a character a
 * real merchant SKU starts with, and it sorts away from real values.
 */

const AUTO_PREFIX = "__auto-";

/** True when this SKU is an internal placeholder, not a real one. */
export function isAutoSku(sku: string | null | undefined): boolean {
  return typeof sku === "string" && sku.startsWith(AUTO_PREFIX);
}

/** SKU for display: empty string for placeholders, otherwise as-is. */
export function displaySku(sku: string | null | undefined): string {
  if (!sku || isAutoSku(sku)) return "";
  return sku;
}
