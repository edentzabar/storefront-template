import type { Metadata } from "next";
import { Suspense } from "react";
import { ResetForm } from "./reset-form";

export const metadata: Metadata = { title: "בחירת סיסמה חדשה", robots: { index: false, follow: false } };

export default function ResetPage() {
  return (
    <main className="py-16 px-6 lg:px-10 flex justify-center">
      <div className="w-full max-w-[420px]">
        <h1 className="font-body text-3xl text-brand-primary mb-8 text-center">בחירת סיסמה חדשה</h1>
        <Suspense>
          <ResetForm />
        </Suspense>
      </div>
    </main>
  );
}
