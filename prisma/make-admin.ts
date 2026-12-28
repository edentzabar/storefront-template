/**
 * Bootstrap the first owner (or set a staff role) from the server terminal.
 * Usage: pnpm db:make-admin user@example.com [owner|admin|shop_manager|support|content|viewer]
 *
 * Refuses unverified emails: otherwise anyone could register the merchant's address first and be
 * promoted by mistake. After this, the person must still turn on 2FA before /admin opens for them.
 * Every change is written to the append-only audit log with source "cli".
 */
import "dotenv/config";
import { PrismaClient, UserRole } from "@prisma/client";

const prisma = new PrismaClient();
const STAFF = ["owner", "admin", "shop_manager", "support", "content", "viewer"] as const;

async function main() {
  const email = (process.argv[2] ?? "").trim().toLowerCase();
  const role = (process.argv[3] ?? "owner") as (typeof STAFF)[number];
  if (!email || !STAFF.includes(role)) {
    console.error("Usage: pnpm db:make-admin <email> [owner|admin|shop_manager|support|content|viewer]");
    process.exit(1);
  }
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    console.error(`✗ No user with email ${email}. Register on the site and verify the email first.`);
    process.exit(1);
  }
  if (!user.emailVerified) {
    console.error(`✗ ${email} has not verified the email address yet. Verify first, then run again.`);
    process.exit(1);
  }
  await prisma.$transaction([
    prisma.user.update({ where: { email }, data: { role: role as UserRole } }),
    // A role change ends every existing session, so the new rules apply from the next login.
    prisma.session.deleteMany({ where: { userId: user.id } }),
    prisma.auditLog.create({
      data: { userId: null, action: "staff:role:set", resourceType: "user", resourceId: user.id, before: { role: user.role }, after: { role }, source: "cli" },
    }),
  ]);
  console.log(`✓ ${email} is now ${role}. They must turn on two-factor authentication at /admin/security before managing the store.`);
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (err) => {
    console.error(err);
    await prisma.$disconnect();
    process.exit(1);
  });
