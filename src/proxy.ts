import { NextResponse, type NextRequest } from "next/server";

/**
 * Next 16 Proxy (formerly middleware.ts). Runs on /admin only, on purpose: every proxy run is billed
 * compute, and a per-request nonce forces a page to render on the server on every visit. Storefront
 * pages are cached, so they get a fixed CSP from next.config.ts instead.
 *
 * 1. Per-request nonce Content-Security-Policy for the admin. Next reads the nonce from the request
 *    header and stamps it on its own scripts; 'strict-dynamic' means nothing else can run. Admin
 *    pages always render dynamically (they read the session), which this needs.
 * 2. Coarse gate: requests without a session cookie go to the login page before any admin code runs.
 *    The real authorization (role, permissions, 2FA, session age) stays in each page and action via
 *    requirePagePermission / requirePermission.
 */

const SESSION_COOKIES = ["__Secure-better-auth.session_token", "better-auth.session_token"];

function makeNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function buildCsp(nonce: string): string {
  const isDev = process.env.NODE_ENV !== "production";

  // The admin image editor runs background removal in the browser
  // (@huggingface/transformers + onnxruntime-web): it needs WebAssembly
  // compilation and fetches model weights / wasm from these hosts.
  const adminScriptExtras = " 'wasm-unsafe-eval'";
  const adminConnectExtras =
    " https://huggingface.co https://*.huggingface.co https://*.hf.co https://cdn.jsdelivr.net";

  return [
    "default-src 'self'",
    // React dev tooling needs eval; never in production.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${adminScriptExtras}${isDev ? " 'unsafe-eval'" : ""}`,
    // Inline style attributes are used throughout (React style props), so
    // styles keep 'unsafe-inline'. Adding a nonce here would disable it.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.public.blob.vercel-storage.com",
    "font-src 'self' data:",
    `connect-src 'self'${adminConnectExtras}`,
    "worker-src 'self' blob:",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    ...(isDev ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
}

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  const hasSession = SESSION_COOKIES.some((name) => request.cookies.get(name)?.value);
  if (!hasSession) {
    const login = request.nextUrl.clone();
    login.pathname = "/account/login";
    login.search = `?next=${encodeURIComponent(pathname + search)}`;
    return NextResponse.redirect(login);
  }

  const nonce = makeNonce();
  const csp = buildCsp(nonce);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  matcher: ["/admin", "/admin/:path*"],
};
