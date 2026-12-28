import type { Metadata } from "next";
import { ForgotForm } from "./forgot-form";

export const metadata: Metadata = { title: "שכחתי סיסמה", robots: { index: false, follow: false } };

export default function ForgotPage() {
  return (
    <main className="py-16 px-6 lg:px-10 flex justify-center">
      <div className="w-full max-w-[420px]">
        <h1 className="font-body text-3xl text-brand-primary mb-8 text-center">איפוס סיסמה</h1>
        <ForgotForm />
      </div>
    </main>
  );
}
