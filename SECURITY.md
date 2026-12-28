# Store template: security

How this store protects the shop, its staff and its customers. It is written to be checked: every control
points at the code that implements it. Baseline: everything WordPress core + WooCommerce do, plus what
they leave to plugins, plus OWASP ASVS 5 (L2 everywhere, L3 for auth, admin and checkout) and the Israeli
Privacy Protection Law (Amendment 13) and Data Security Regulations 2017 (built to the "high" level).

Run the checks: `pnpm exec tsc --noEmit`, `pnpm audit`, `pnpm test:authz` (needs a running dev server).

## Accounts and login
| Control | WordPress/Woo | Here | Code |
|---|---|---|---|
| Password hashing | bcrypt (6.8+) | scrypt (better-auth), 12+ chars, max 128 | `src/lib/auth.ts` |
| Breached passwords | none | rejected via HIBP k-anonymity (only a hash prefix leaves) | `haveIBeenPwned` plugin |
| Email ownership | optional | required before any session; staff can't be promoted unverified | `requireEmailVerification`, `prisma/make-admin.ts` |
| Brute force | none in core | per-endpoint limits stored in Postgres (sign-in 5/min, reset 3/10min, 2FA 5/min) + 2FA lockout | `rateLimit` in `auth.ts` |
| 2FA | plugin | **mandatory for every staff role** (TOTP or passkey, 10 backup codes) | `src/lib/staff.ts`, `/admin/security` |
| Passkeys | ticket #64735 | supported (WebAuthn, phishing resistant) | `@better-auth/passkey` |
| Sessions | 2 or 14 days | customers 30 days; **staff 12h absolute, 30 min idle**; revoke one/all; ended on password reset and on any role change | `staff.ts`, `staff-security-actions.ts`, `staff-actions.ts` |
| Step-up for sensitive actions | none | role changes, bulk price change by a person, customer export/erase need a login < 10 min old | `requirePermission(..., { stepUp: true })` |
| Account enumeration | user IDs/REST leak | same message for unknown email / wrong password; reset always says "if it exists" | login + forgot forms |
| Open redirect after login | n/a | only same-site relative paths | `safeNext()` in `auth-client.ts` |

## Who can do what (access control)
- Six staff roles, **deny by default**: owner, admin, shop manager, support, content, viewer (`src/lib/rbac.ts`).
- One gate: `requirePermission(permission)` in `src/lib/staff.ts`. It is called by every admin page,
  every admin server action, every admin API route and every AI tool. A layout check is never the only check.
- Prices need their own permission (`products.price`), so content staff can't change them.
- Nobody grants a role above their own; the last owner can't be demoted; nobody changes their own role.
- `pnpm test:authz` proves it: a static check that every exported server action is guarded (or on a reviewed
  public list), plus a live matrix of every admin page and the admin API against every role, a customer,
  an anonymous visitor and a staff member without 2FA.

## Checkout and money
- Prices, shipping, discounts and totals are computed only on the server from the database (whole shekels).
  A client price that differs stops the checkout (`price_changed`); it is never charged.
- Stock is reserved atomically (`UPDATE … WHERE stock >= qty`) inside one transaction with the order row. If payment fails, the reservation is released.
- Coupons are re-validated inside the transaction under `SELECT … FOR UPDATE`; per-customer limits use a
  `coupon_redemption` table keyed by a normalised email (Gmail dots/+tags), so parallel orders can't
  double-dip.
- Card-testing defence: order placement limited per IP and per email; coupon guessing limited.
- PCI: card data never touches this server. Payment goes through the gateway's hosted page (SAQ A). The
  gateway result must be verified server-to-server against the frozen order total before an order counts as
  paid. That flow is NOT built yet: any provider except the local mock refuses the checkout on purpose.
- Order pages for guests need a 192-bit token compared in constant time.

## Input, output, files
- zod validation with length caps on every server action, API route and AI tool argument.
- React escaping everywhere; the only `dangerouslySetInnerHTML` is JSON-LD through an escaping helper.
- Store copy rejects dashes and is plain text; no role (and not the AI) can inject HTML or script
  (WordPress lets admins post raw HTML).
- Uploads: type detected from magic bytes (JPEG/PNG/WebP/AVIF; PDF only as an attachment the assistant reads),
  images re-encoded with sharp (metadata stripped, 4000px cap), random names, no SVG.
- CSV import: SSRF-safe fetch (https only, public IPs checked at connect time, 3 redirects, 10 MB, 15 s).
- CSV export: formula-injection safe; exporting customer data needs `customers.export` + step-up and is logged.
- Emails escape every customer field and URL; abandoned-cart emails rebuild items from the database.

## Browser hardening
- Admin: per-request nonce CSP with `'strict-dynamic'` (no `unsafe-inline` scripts) (`src/proxy.ts`).
- Storefront: fixed CSP (`next.config.ts`). It allows inline scripts, because storefront pages are cached
  HTML and a nonce would force every visit to render on the server. Same limits otherwise: `frame-ancestors
  'none'`, `img-src` only the site and our Blob store, `connect-src 'self'`.
- HSTS with preload, nosniff, Referrer-Policy, Permissions-Policy, COOP same-origin (`next.config.ts`).
- Server actions and admin API routes require a same-origin request (Origin = Host).
- Cookies: HttpOnly, SameSite=Lax, Secure + `__Secure-` prefix in production.

## Rate limiting
Postgres-backed fixed windows (`src/lib/rate-limit.ts`, table `app_rate_limit`), atomic, shared by every
serverless instance, **fails closed**. Client IP comes only from Vercel's headers, never from a
client-supplied `X-Forwarded-For`.

## Audit log
- Append-only at the **database** level: a trigger rejects UPDATE, DELETE and TRUNCATE on `audit_log`
  (`prisma/migrations/*security_roles_2fa_audit`). Not even the app can rewrite history.
- Every change to products, prices, stock, gallery, specs, coupons, orders, settings,
  roles and sessions; every customer export/erase; every AI change and approval; viewing the log itself.
- Each row: who, when, IP, user agent, source (person / AI / CLI / system), before and after.
- Viewer at `/admin/audit` (`audit.read`). Kept at least 24 months.

## The AI assistant (OWASP Top 10 for LLM apps)
- Model: Claude Opus 5.5 via the Anthropic API (`src/lib/assistant`).
- **Least privilege:** the assistant only gets the tools the signed-in person's role allows, and every tool
  calls the same audited store operation as the admin buttons (`src/lib/store-ops.ts`). It can never do
  more than the person chatting.
- **Scope:** store management only (what the admin dashboard can do). It has no tool for code, design or
  deployment; those change only through the developer.
- **One request, one task:** every message starts a fresh task with a short note of the last 3 tasks, not the
  whole history, so context stays small and each task is reviewable on its own.
- **Human in the loop:** small, reversible changes run immediately with an undo button; products it creates
  start hidden; bulk price changes, price changes over 25%, coupons and order cancellations only create a proposal with a before/after table, which a person with the right
  permission approves (claimed atomically, runs once, expires after 24h).
- **Prompt injection:** attachments, tool results and catalogue/order text are data, not instructions
  (system prompt + document context); no browsing; no raw SQL or shell tool.
- **Privacy:** the assistant never sees customer names, emails or phones.
- **Files:** originals of attached files are kept 7 days (to turn them into product photos),
  readable only by the person who sent them, then purged by the retention job.
- **Cost:** 60 turns/hour per person, 12 tool steps per turn, uploads 30/hour, 25 MB.
- Conversation history is stored append-only; every tool call is in the audit log with source `ai`.

## Privacy (Amendment 13)
- Export everything about a person (JSON) and erase personal data on request: `/admin/privacy`
  (step-up, logged). Orders are kept for the legal tax period.
- Daily retention job `/api/cron/retention`: abandoned carts 90 days, restock requests, expired sessions and
  tokens, rate-limit rows, stale AI proposals and old AI conversations.
- Cookie consent banner; privacy policy, terms and accessibility statement pages.

## Dependencies and updates
- `pnpm audit`: 0 known vulnerabilities at the time of writing (Next 16.5.3, better-auth 1.7.31).
- Overrides pin patched transitive packages (`pnpm-workspace.yaml`).
- Policy: dependency PRs weekly (Renovate/Dependabot once the repo is on GitHub), critical fixes within 72h.

## Backups and recovery (to set up with the production database)
- Managed Postgres with point-in-time recovery (Neon: point-in-time restore and branches), plus a daily encrypted
  off-site dump. A restore drill every quarter, written down.
- Product images in Vercel Blob (versioned bucket or periodic copy).

## Incident response
1. Contain: revoke the affected staff sessions (`/admin/staff`), rotate `BETTER_AUTH_SECRET` (logs everyone
   out), rotate API keys (Anthropic, Blob, Resend, payment gateway, `CRON_SECRET`).
2. Investigate with the audit log (append-only) and Vercel logs.
3. **Severe security incident: notify the Privacy Protection Authority immediately** (Data Security
   Regulations, reg. 11), and the customers if the Authority instructs.
4. Write up the cause and the fix; add a test to `pnpm test:authz` or the relevant suite.

## Before launch (checklist)
- [ ] **Remove `STAFF_MFA_OPTIONAL`** (test-draft switch that lets staff in without 2FA) from every environment.
- [ ] Production env: `BETTER_AUTH_SECRET` (new), `BETTER_AUTH_URL` (https), `CRON_SECRET`, `DATABASE_URL`,
      `ANTHROPIC_API_KEY`, `BLOB_READ_WRITE_TOKEN`, `RESEND_API_KEY` + verified sending domain, gateway keys.
- [ ] Remove noindex; Vercel Firewall / bot protection on `/checkout` and `/api/auth/*`.
- [ ] Owner account created through the CLI on production, 2FA on, recovery codes stored offline.
- [ ] Payment gateway connected and tested end to end in its sandbox; PCI SAQ A filled in.
- [ ] External penetration test.
- [ ] DPA/processing agreements with Vercel, the database host, Anthropic, Resend and the gateway; database
      definition document and appointed privacy contact.
