import { jsonLdScript } from "@/lib/json-ld";

/**
 * Structured data as an escaped JSON-LD script tag. Always use this instead of hand-rolling
 * `dangerouslySetInnerHTML={{ __html: JSON.stringify(...) }}`. It must not read headers(): that would
 * make every storefront page render on each visit instead of being cached.
 */
export function JsonLd({ data }: { data: unknown }) {
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(data) }} />;
}
