import "server-only";
import { revalidatePath } from "next/cache";

/**
 * Drop every cached storefront page. The storefront is served from cache, so
 * anything that changes a product, a category or stock must call this.
 * Purging everything (rather than guessing which pages show the product)
 * keeps old prices and stock from lingering on a page nobody thought of.
 */
export function revalidateStorefront() {
  revalidatePath("/", "layout");
}
