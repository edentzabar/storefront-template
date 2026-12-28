import "server-only";

/**
 * Serialize a JSON-LD object for safe embedding inside a
 * `<script type="application/ld+json">` element.
 *
 * JSON.stringify alone is NOT safe here: a product name or description
 * containing `</script>` would close the element and let the rest of the
 * string run as HTML (stored XSS via admin-editable or imported content).
 * We escape the characters that matter to the HTML tokenizer (`<`, `>`,
 * `&`) plus U+2028/U+2029, which are valid in JSON but are line
 * terminators in older JS parsers. The result is still valid JSON, so
 * search engines parse it unchanged.
 */
export function jsonLdScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
