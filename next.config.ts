import type { NextConfig } from "next";

/**
 * Static security response headers applied to every route.
 *
 * Content-Security-Policy comes in three parts: /admin gets a per-request nonce policy from
 * src/proxy.ts, /api gets a locked-down one, and storefront pages get the fixed policy below.
 * Storefront pages are cached HTML, so they cannot carry a nonce and need 'unsafe-inline' for the
 * scripts Next inlines; everything else (hosts, frames, forms, objects) stays closed.
 *
 *   • HSTS: force HTTPS for 2 years, includes subdomains, preload-eligible.
 *   • X-Frame-Options DENY: legacy twin of CSP frame-ancestors 'none'.
 *   • X-Content-Type-Options nosniff: no MIME sniffing of responses.
 *   • Referrer-Policy: only the origin leaves the site.
 *   • Permissions-Policy: deny powerful APIs we never use.
 *   • Cross-Origin-Opener-Policy same-origin: isolates our browsing
 *     context from cross-origin popups/openers (tabnabbing, XS-Leaks).
 */
const SECURITY_HEADERS = [
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "geolocation=(), microphone=(), camera=(), payment=(), usb=()",
  },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];

const STOREFRONT_CSP = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.public.blob.vercel-storage.com",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

const API_HEADERS = [
  { key: "Content-Security-Policy", value: "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" },
];

const nextConfig: NextConfig = {
  // Prisma engine must not be bundled by Turbopack.
  serverExternalPackages: ["@prisma/client", "prisma", "sharp"],
  // Server actions default to a 1MB body limit — way too small for
  // product images. The Blob upload action enforces its own 8MB cap
  // (src/lib/admin/upload-actions.ts), so we bump the framework
  // limit just past that to let real photos through.
  experimental: {
    serverActions: {
      bodySizeLimit: "10mb",
    },
  },
  images: {
    remotePatterns: [
      // Vercel Blob storage — admin-uploaded logos, hero images, etc.
      { protocol: "https", hostname: "*.public.blob.vercel-storage.com" },
      { protocol: "https", hostname: "*.blob.vercel-storage.com" },
    ],
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: SECURITY_HEADERS,
      },
      {
        source: "/((?!admin(?:/|$)|api/).*)",
        headers: [{ key: "Content-Security-Policy", value: STOREFRONT_CSP }],
      },
      {
        source: "/api/:path*",
        headers: API_HEADERS,
      },
    ];
  },
};

export default nextConfig;
