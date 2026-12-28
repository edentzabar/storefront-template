import "server-only";
import { siteConfig } from "@/lib/site-config";

/** Escape text for an HTML text node or a double/single quoted attribute. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Turn a stored URL or site-relative path into an absolute http(s) URL
 * that is safe to place in an email `href`/`src` attribute. Anything that
 * is not http(s) (javascript:, data:, protocol-relative `//host`, garbage)
 * yields `fallback`. The result is HTML-attribute escaped.
 */
export function safeEmailUrl(raw: string | null | undefined, fallback: string = siteConfig.url): string {
  const base = siteConfig.url;
  let out: string = fallback;
  if (raw) {
    try {
      const isSiteRelative = raw.startsWith("/") && !raw.startsWith("//");
      const isAbsolute = /^https?:\/\//i.test(raw);
      if (isSiteRelative || isAbsolute) {
        const u = new URL(raw, base);
        if (u.protocol === "https:" || u.protocol === "http:") out = u.toString();
      }
    } catch {
      out = fallback;
    }
  }
  return escapeHtml(out);
}
