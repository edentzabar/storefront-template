"use client";

import { Analytics, type BeforeSendEvent } from "@vercel/analytics/next";

/**
 * Visit counts through Vercel Web Analytics: no cookies, no accounts. Loaded
 * by the storefront layout only, so the admin is not counted. Order ids and
 * tokens never leave the site: only campaign tags (utm_*) stay in the address.
 */
export function StoreAnalytics() {
  return (
    <Analytics
      beforeSend={(event: BeforeSendEvent) => {
        const url = new URL(event.url);
        for (const key of [...url.searchParams.keys()]) {
          if (!key.startsWith("utm_")) url.searchParams.delete(key);
        }
        url.hash = "";
        url.pathname = url.pathname.replace(/^\/checkout\/confirmation\/.+/, "/checkout/confirmation");
        return { ...event, url: url.toString() };
      }}
    />
  );
}
