/**
 * Authorization matrix test (run against a dev/staging server with its own database):
 *   pnpm test:authz            (BASE_URL defaults to http://localhost:3300)
 *
 * 1. Static: every exported function in a "use server" file must check permissions
 *    (requirePermission / hasPermission / assertAdmin / requireStaff…) unless it is on the
 *    reviewed PUBLIC_ACTIONS allow-list. Catches "forgot the check" before it ships.
 * 2. Live: creates one throwaway user per role (+ a staff member without 2FA), then requests every
 *    admin page and admin API route as each of them and as an anonymous visitor. A page must render
 *    (200) exactly for the roles whose permissions allow it, and redirect everyone else.
 * Test users and their sessions are deleted at the end.
 */
import "dotenv/config";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { randomBytes, createHmac } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { can, STAFF_ROLES, type Permission } from "../../src/lib/rbac";

const BASE = process.env.BASE_URL ?? "http://localhost:3300";
const SECRET = process.env.BETTER_AUTH_SECRET!;
const prisma = new PrismaClient();
const ROOT = join(process.cwd(), "src");
let failures = 0;
const fail = (m: string) => { failures++; console.log("  ✗ " + m); };

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// ---------------------------------------------------------------- 1. static check of server actions
/** Reviewed public actions (shoppers / anonymous visitors), each with its own validation + rate limit. */
const PUBLIC_ACTIONS = new Set([
  "placeOrder", "validateCouponForCart", "getOrderForConfirmation", "saveAbandonedCart", "joinRestockWaitlist",
  "submitContactForm", "chatbotReply", "deleteMyAccount", "trackPopup", "updateMyProfile",
]);
// store-ops functions (op*) check permissions themselves (every one starts with actor()/requirePermission).
const GUARD = /requirePermission\(|hasPermission\(|assertAdmin\(|requireStaffForSecuritySetup\(|getCurrentUser\(|requirePagePermission\(|\bop[A-Z]\w*\(/;

function staticCheck() {
  console.log("Static check: every server action checks permissions");
  for (const file of walk(ROOT).filter((f) => /\.(ts|tsx)$/.test(f))) {
    const src = readFileSync(file, "utf8");
    if (!/^\s*["']use server["'];/.test(src)) continue;
    const re = /export\s+async\s+function\s+(\w+)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const name = m[1];
      // Function body = from here to the next top-level "export" (good enough for this codebase).
      const next = src.indexOf("\nexport ", m.index + 10);
      const body = src.slice(m.index, next === -1 ? undefined : next);
      if (PUBLIC_ACTIONS.has(name)) continue;
      if (!GUARD.test(body)) fail(`${relative(ROOT, file)}: ${name}() has no permission check and is not on the public list`);
    }
  }
}

// ---------------------------------------------------------------- 2. live matrix
type Who = { label: string; role: string | null; mfa: boolean; cookie?: string; userId?: string };

async function makeUser(role: string, mfa: boolean): Promise<Who> {
  const id = "authz-" + randomBytes(6).toString("hex");
  await prisma.user.create({ data: { id, name: `authz ${role}`, email: `${id}@authz.test`, emailVerified: true, role: role as never, twoFactorEnabled: mfa } });
  const token = randomBytes(24).toString("base64url");
  await prisma.session.create({ data: { id: "s-" + id, userId: id, token, expiresAt: new Date(Date.now() + 3_600_000) } });
  // better-call signed cookie: "<token>.<base64 HMAC-SHA256(secret, token)>", URI-encoded.
  const sig = createHmac("sha256", SECRET).update(token).digest("base64");
  return { label: `${role}${mfa ? "" : " (no 2FA)"}`, role, mfa, userId: id, cookie: `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}` };
}

function adminPages(): { path: string; perm: Permission }[] {
  const dir = join(ROOT, "app", "(admin)");
  return walk(dir)
    .filter((f) => f.endsWith("page.tsx"))
    .map((f) => {
      const src = readFileSync(f, "utf8");
      const perm = src.match(/requirePagePermission\("([\w.]+)"/)?.[1] as Permission | undefined;
      if (!perm) fail(`${relative(ROOT, f)} has no requirePagePermission`);
      const route = "/" + relative(dir, f).replace(/\/page\.tsx$/, "").replace(/\[[^\]]+\]/g, "authz-missing-id");
      return { path: route, perm: perm ?? ("staff.manage" as Permission) };
    });
}

// The test-draft switch (STAFF_MFA_OPTIONAL) deliberately admits staff without 2FA; mirror it so the
// rest of the matrix stays strict, and say loudly that it is on.
const MFA_OPTIONAL = process.env.STAFF_MFA_OPTIONAL === "true";

async function live() {
  console.log(`\nLive matrix against ${BASE}`);
  if (MFA_OPTIONAL) console.log("  ⚠ STAFF_MFA_OPTIONAL=true: staff without 2FA are allowed (test drafts only, remove before launch)");
  const people: Who[] = [{ label: "anonymous", role: null, mfa: false }];
  people.push(await makeUser("customer", false));
  for (const r of STAFF_ROLES) people.push(await makeUser(r, true));
  people.push(await makeUser("owner", false));
  const pages = adminPages();
  try {
    for (const page of pages) {
      for (const who of people) {
        const res = await fetch(BASE + page.path, { headers: who.cookie ? { cookie: who.cookie } : {}, redirect: "manual" });
        const allowed = who.role !== null && (who.mfa || MFA_OPTIONAL) && can(who.role, page.perm);
        // Pages with a fake [id] may 404 for allowed roles: that still proves the gate let them through.
        const ok = allowed ? res.status === 200 || res.status === 404 : res.status >= 300 && res.status < 400;
        if (!ok) fail(`${page.path} as ${who.label}: got ${res.status}, expected ${allowed ? "200" : "redirect"}`);
      }
    }
    // Admin API routes: same-origin + permission.
    for (const who of people) {
      const res = await fetch(BASE + "/api/admin/assistant", { method: "POST", headers: { origin: BASE, "content-type": "application/json", ...(who.cookie ? { cookie: who.cookie } : {}) }, body: JSON.stringify({ text: "" }) });
      const allowed = who.role !== null && (who.mfa || MFA_OPTIONAL) && can(who.role, "ai.use");
      // Allowed users reach validation (400 for the empty text); everyone else is refused before it.
      if (allowed ? res.status !== 400 : res.status !== 403) fail(`POST /api/admin/assistant as ${who.label}: got ${res.status}`);
    }
    const cross = await fetch(BASE + "/api/admin/assistant", { method: "POST", headers: { origin: "https://evil.example", cookie: people.find((p) => p.role === "owner" && p.mfa)!.cookie! }, body: "{}" });
    if (cross.status !== 403) fail(`cross-origin POST /api/admin/assistant got ${cross.status}, expected 403`);
    console.log(`  checked ${pages.length} pages × ${people.length} identities`);
  } finally {
    const ids = people.map((p) => p.userId).filter(Boolean) as string[];
    await prisma.session.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
}

(async () => {
  staticCheck();
  await live();
  await prisma.$disconnect();
  console.log(failures ? `\n${failures} problem(s) found` : "\nAll authorization checks passed");
  process.exit(failures ? 1 : 0);
})();
