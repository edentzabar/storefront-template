/**
 * Role-based access control. Deny by default: a role can do only what is listed here.
 * Every admin page, server action, API route and AI tool asks for one permission through
 * `requirePermission()` in src/lib/staff.ts — never by comparing role names inline.
 *
 * Pure module (no server imports) so client components can hide buttons with `can()`;
 * the server still enforces every check.
 */

export const PERMISSIONS = [
  "dashboard.read",
  "reports.read",
  "products.read",
  "products.write", // create/edit/delete products, stock, media
  "products.price", // change prices (separate so content staff cannot)
  "categories.write",
  "orders.read",
  "orders.write", // status, notes, shipping
  "orders.refund",
  "customers.read", // personal data (logged on every read)
  "customers.write",
  "customers.export", // bulk personal data export
  "customers.erase", // privacy erasure requests
  "coupons.write",
  "content.write", // popups, pages, banners, settings copy
  "settings.write", // shop policy, integrations
  "import.run",
  "ai.use",
  "audit.read",
  "staff.manage", // invite staff, change roles, revoke sessions
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const STAFF_ROLES = ["owner", "admin", "shop_manager", "support", "content", "viewer"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
export type Role = StaffRole | "customer";

const ALL = new Set<Permission>(PERMISSIONS);
const without = (...p: Permission[]) => new Set([...ALL].filter((x) => !p.includes(x)));

const ROLE_PERMISSIONS: Record<StaffRole, ReadonlySet<Permission>> = {
  owner: ALL,
  // Everything except managing other staff (an owner keeps the keys to the building).
  admin: without("staff.manage"),
  shop_manager: new Set<Permission>([
    "dashboard.read", "reports.read",
    "products.read", "products.write", "products.price", "categories.write",
    "orders.read", "orders.write", "customers.read", "customers.write",
    "coupons.write", "content.write", "import.run", "ai.use",
  ]),
  support: new Set<Permission>(["dashboard.read", "products.read", "orders.read", "orders.write", "customers.read", "customers.write"]),
  content: new Set<Permission>(["dashboard.read", "products.read", "products.write", "categories.write", "content.write", "ai.use"]),
  viewer: new Set<Permission>(["dashboard.read", "reports.read", "products.read", "orders.read"]),
};

export const ROLE_LABELS: Record<Role, string> = {
  owner: "בעלים",
  admin: "מנהל",
  shop_manager: "מנהל חנות",
  support: "שירות לקוחות",
  content: "תוכן",
  viewer: "צפייה בלבד",
  customer: "לקוח",
};

export function isStaffRole(role: unknown): role is StaffRole {
  return typeof role === "string" && (STAFF_ROLES as readonly string[]).includes(role);
}

export function can(role: unknown, permission: Permission): boolean {
  return isStaffRole(role) && ROLE_PERMISSIONS[role].has(permission);
}

export function permissionsOf(role: unknown): Permission[] {
  return isStaffRole(role) ? [...ROLE_PERMISSIONS[role]] : [];
}

/** Who may grant which role: nobody can create a role stronger than their own. */
export function canAssignRole(actor: unknown, target: Role): boolean {
  if (!can(actor, "staff.manage")) return false;
  if (target === "owner") return actor === "owner";
  return true;
}
