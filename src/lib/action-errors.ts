import "server-only";
import { Prisma } from "@prisma/client";
import { authzMessage } from "@/lib/staff";

/**
 * Turn an exception caught in a server action into a safe, user-facing
 * Hebrew message. Raw `err.message` (Prisma errors include table/column
 * names, constraint names and sometimes values; provider errors include
 * request ids) is logged server-side only, never returned to the browser.
 */
export function actionError(err: unknown, fallback: string, context: string): string {
  const authz = authzMessage(err);
  if (authz) return authz;

  console.error(`[${context}]`, err);

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    switch (err.code) {
      case "P2002":
        return "הערך כבר קיים במערכת (למשל כתובת או מק״ט כפולים).";
      case "P2003":
      case "P2014":
        return "לא ניתן לבצע את הפעולה כי יש רשומות שקשורות לפריט הזה.";
      case "P2025":
        return "הפריט לא נמצא. ייתכן שנמחק בינתיים.";
    }
  }
  return fallback;
}

/** True for a Prisma unique-constraint violation. */
export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}
