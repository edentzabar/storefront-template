import Link from "next/link";
import { connection } from "next/server";

export default async function Forbidden() {
  await connection(); // /admin has a per-request CSP nonce, so this page cannot be prerendered

  return (
    <main dir="rtl" className="min-h-screen bg-background grid place-items-center px-4">
      <div className="bg-card rounded-[22px] p-10 max-w-md text-center shadow-[6px_8px_12px_-4px_rgba(10,20,35,.38)]">
        <h1 className="text-2xl font-bold text-primary">אין לך הרשאה לעמוד הזה</h1>
        <p className="text-muted-foreground mt-3">התפקיד שלך לא כולל את הפעולה הזו. אם צריך גישה, בקשו מבעלי החנות.</p>
        <Link href="/admin" className="inline-block mt-6 bg-primary text-primary-foreground rounded-full px-6 py-3">חזרה לניהול</Link>
      </div>
    </main>
  );
}
