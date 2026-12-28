import type { Metadata } from "next";
import { requirePagePermission } from "@/lib/staff";
import { PrivacyTools } from "./privacy-tools";

export const metadata: Metadata = { title: "בקשות פרטיות", robots: { index: false, follow: false } };

export default async function PrivacyPage() {
  await requirePagePermission("customers.export", "/admin/privacy");
  return (
    <div className="p-8 space-y-6 max-w-3xl" dir="rtl">
      <div>
        <h1 className="text-3xl">בקשות פרטיות</h1>
        <p className="text-muted-foreground mt-1 leading-relaxed">לפי חוק הגנת הפרטיות (תיקון 13) לקוח רשאי לבקש לראות את המידע שנשמר עליו ולבקש למחוק אותו. כל פעולה כאן דורשת התחברות טרייה ונרשמת ביומן הפעולות. הזמנות נשמרות גם אחרי מחיקה, כי החוק מחייב לשמור רשומות מס.</p>
      </div>
      <PrivacyTools />
    </div>
  );
}
