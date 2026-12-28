"use client";

import { useState, useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { Check, X, Tag } from "lucide-react";
import { toast } from "sonner";
import { useCart } from "@/lib/stores/cart-store";
import { useShopSettings } from "@/components/site/shop-settings-provider";
import { placeOrder, validateCouponForCart } from "@/lib/orders-actions";
import { saveAbandonedCart } from "@/lib/cart-actions";
import { formatPrice } from "@/lib/format";
import { siteConfig } from "@/lib/site-config";

type Step = "details" | "shipping" | "payment";

type Customer = { fullName: string; email: string; phone: string };
type ShippingState = {
  method: "standard" | "express" | "pickup";
  address: string;
  city: string;
  zip: string;
  notes: string;
};
type PaymentState = { method: "card" | "bit" | "applepay" | "googlepay" };

export function CheckoutFlow() {
  const router = useRouter();
  const items = useCart((s) => s.items);
  const total = useCart((s) => s.total());
  const clearCart = useCart((s) => s.clear);
  const { freeShippingMin, shippingFee } = useShopSettings();
  const [mounted, setMounted] = useState(false);
  const [step, setStep] = useState<Step>("details");
  const [submitting, setSubmitting] = useState(false);

  const [customer, setCustomer] = useState<Customer>({
    fullName: "",
    email: "",
    phone: "",
  });

  const [shipping, setShipping] = useState<ShippingState>({
    method: "standard",
    address: "",
    city: "",
    zip: "",
    notes: "",
  });

  const [payment, setPayment] = useState<PaymentState>({ method: "card" });
  const [cardNumber, setCardNumber] = useState("");
  // Expiry + CVV are collected for the test-mode UI. They are never sent
  // to the server: the real PSP integration uses a hosted payment page,
  // so card data must not touch our backend (PCI SAQ-A).
  const [cardExpiry, setCardExpiry] = useState("");
  const [cardCvv, setCardCvv] = useState("");
  // `subtotal` records the cart value the discount was computed against,
  // so we can tell when it has gone stale.
  const [appliedCoupon, setAppliedCoupon] = useState<{
    code: string;
    discount: number;
    subtotal: number;
  } | null>(null);

  useEffect(() => setMounted(true), []);

  const shippingCost =
    shipping.method === "express"
      ? 35
      : shipping.method === "pickup"
      ? 0
      : total >= freeShippingMin
      ? 0
      : shippingFee;
  const discountAmount = appliedCoupon?.discount ?? 0;
  const finalTotal = Math.max(0, total - discountAmount) + shippingCost;

  // A coupon's value depends on the subtotal (percentage discounts, minimum
  // order thresholds). If the cart changes after the coupon was applied, in
  // this tab or another one, the frozen number stops matching what the
  // server will charge. Re-validate against the new subtotal instead.
  const couponCode = appliedCoupon?.code ?? null;
  const couponSubtotal = appliedCoupon?.subtotal ?? null;
  useEffect(() => {
    if (couponCode === null || couponSubtotal === null) return;
    if (couponSubtotal === total) return;
    let cancelled = false;
    (async () => {
      const result = await validateCouponForCart(couponCode, total);
      if (cancelled) return;
      if (result.ok) {
        setAppliedCoupon({
          code: result.applied.code,
          discount: result.applied.discount,
          subtotal: total,
        });
      } else {
        setAppliedCoupon(null);
        toast.error(`הקופון ${couponCode} כבר לא תקף לעגלה הזו`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [couponCode, couponSubtotal, total]);

  if (mounted && items.length === 0 && !submitting) {
    return (
      <div className="text-center py-16">
        <p className="text-brand-text-soft mb-6">העגלה ריקה</p>
        <Link
          href="/"
          className="inline-block px-10 py-4 bg-brand-primary text-white text-[0.76rem] tracking-[0.2em] uppercase font-medium hover:bg-brand-primary-soft transition-colors no-underline"
        >
          חזרה לחנות
        </Link>
      </div>
    );
  }

  function submitDetails(e: React.FormEvent) {
    e.preventDefault();
    // Persist cart to DB for abandoned-cart recovery. Fire-and-forget — we don't
    // want a network blip to block the user from moving to the next step.
    if (customer.email && items.length > 0) {
      saveAbandonedCart({
        email: customer.email,
        customerName: customer.fullName || null,
        // Only product references: the server rebuilds name/price/image from the DB.
        items: items.map((i) => ({
          productId: i.id,
          size: i.size,
          qty: i.qty,
        })),
      }).catch(() => {
        // silent — recovery is nice-to-have, never break checkout for it
      });
    }
    setStep("shipping");
  }

  function submitShipping(e: React.FormEvent) {
    e.preventDefault();
    setStep("payment");
  }

  async function submitOrder(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return; // guard against double-submit
    setSubmitting(true);
    try {
      await doPlaceOrder();
    } catch (err) {
      // A network blip or server error must never leave the shopper
      // staring at a spinner wondering whether they were charged.
      console.error("[checkout] placeOrder failed:", err);
      toast.error("משהו השתבש בשליחת ההזמנה. בדקי את החיבור ונסי שוב.");
      setSubmitting(false);
    }
  }

  async function doPlaceOrder() {
    const result = await placeOrder({
      customer,
      shipping: {
        method: shipping.method,
        address: shipping.address || null,
        city: shipping.city || null,
        zip: shipping.zip || null,
        notes: shipping.notes || null,
      },
      payment: {
        method: payment.method,
        cardNumber: payment.method === "card" ? cardNumber : null,
      },
      items: items.map((i) => ({
        id: i.id,
        slug: i.slug,
        name: i.name,
        price: i.price,
        image: i.image,
        size: i.size,
        qty: i.qty,
      })),
      couponCode: appliedCoupon?.code ?? null,
    });
    if (!result.ok) {
      if (result.prices) useCart.getState().updatePrices(result.prices);
      toast.error(result.error);
      setSubmitting(false);
      return;
    }
    clearCart();
    // Pass the per-order access token in the URL so guest customers
    // (no account) can still view their own confirmation. The token
    // is unguessable (192 bits of entropy) so the URL is safe to
    // share with the customer in the email but exposes nothing else.
    router.push(
      `/checkout/confirmation/${result.orderId}?t=${encodeURIComponent(result.accessToken)}`,
    );
  }

  return (
    <>
      <TestModeBanner />
      <div className="grid lg:grid-cols-[1.5fr_1fr] gap-10">
      <div>
        <div className="flex items-center gap-2 mb-10">
          <StepDot active={step === "details"} done={step !== "details"} num={1} label="פרטים" />
          <StepLine />
          <StepDot active={step === "shipping"} done={step === "payment"} num={2} label="משלוח" />
          <StepLine />
          <StepDot active={step === "payment"} done={false} num={3} label="תשלום" />
        </div>

        {step === "details" && (
          <form onSubmit={submitDetails} className="space-y-5">
            <h2 className="font-body text-xl font-medium text-brand-primary mb-4">
              פרטים אישיים
            </h2>
            <Field
              label="שם מלא"
              required
              value={customer.fullName}
              onChange={(v) => setCustomer((c) => ({ ...c, fullName: v }))}
            />
            <Field
              label="אימייל"
              type="email"
              required
              value={customer.email}
              onChange={(v) => setCustomer((c) => ({ ...c, email: v }))}
            />
            <Field
              label="טלפון"
              type="tel"
              required
              value={customer.phone}
              onChange={(v) => setCustomer((c) => ({ ...c, phone: v }))}
            />
            <button
              type="submit"
              className="w-full bg-brand-primary text-white text-[0.78rem] tracking-[0.2em] uppercase font-medium py-4 hover:bg-brand-primary-soft transition-colors mt-4"
            >
              המשך לשיטת משלוח
            </button>
          </form>
        )}

        {step === "shipping" && (
          <form onSubmit={submitShipping} className="space-y-5">
            <h2 className="font-body text-xl font-medium text-brand-primary mb-4">
              שיטת משלוח
            </h2>
            <div className="space-y-3">
              {[
                { method: "standard" as const, label: "משלוח רגיל (2-4 ימי עסקים)", price: total >= freeShippingMin ? "חינם" : `₪${shippingFee}` },
                { method: "express" as const, label: "אקספרס 24 שעות", price: "₪35" },
                { method: "pickup" as const, label: "איסוף עצמי מהסטודיו (תל אביב)", price: "חינם" },
              ].map((opt) => (
                <label
                  key={opt.method}
                  className={`block p-4 border cursor-pointer transition-colors ${
                    shipping.method === opt.method
                      ? "border-brand-primary bg-brand-bg-soft"
                      : "border-brand-border hover:border-brand-text"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <input
                        type="radio"
                        name="ship"
                        checked={shipping.method === opt.method}
                        onChange={() => setShipping((s) => ({ ...s, method: opt.method }))}
                        className="accent-brand-primary"
                      />
                      <span className="font-medium">{opt.label}</span>
                    </div>
                    <span className="text-brand-accent">{opt.price}</span>
                  </div>
                </label>
              ))}
            </div>

            {shipping.method !== "pickup" && (
              <>
                <Field
                  label="כתובת מלאה"
                  required
                  value={shipping.address}
                  onChange={(v) => setShipping((s) => ({ ...s, address: v }))}
                />
                <div className="grid grid-cols-2 gap-4">
                  <Field
                    label="עיר"
                    required
                    value={shipping.city}
                    onChange={(v) => setShipping((s) => ({ ...s, city: v }))}
                  />
                  <Field
                    label="מיקוד"
                    value={shipping.zip}
                    onChange={(v) => setShipping((s) => ({ ...s, zip: v }))}
                  />
                </div>
              </>
            )}

            <Field
              label="הערות (אופציונלי)"
              value={shipping.notes}
              onChange={(v) => setShipping((s) => ({ ...s, notes: v }))}
            />
            <div className="flex gap-3 mt-4">
              <button
                type="button"
                onClick={() => setStep("details")}
                className="px-6 py-4 border border-brand-border text-[0.78rem] tracking-[0.2em] uppercase font-medium hover:bg-brand-bg-soft transition-colors"
              >
                חזרה
              </button>
              <button
                type="submit"
                className="flex-1 bg-brand-primary text-white text-[0.78rem] tracking-[0.2em] uppercase font-medium py-4 hover:bg-brand-primary-soft transition-colors"
              >
                המשך לתשלום
              </button>
            </div>
          </form>
        )}

        {step === "payment" && (
          <form onSubmit={submitOrder} className="space-y-5">
            <h2 className="font-body text-xl font-medium text-brand-primary mb-4">
              אמצעי תשלום
            </h2>
            <div className="space-y-3">
              {[
                { method: "card" as const, label: "כרטיס אשראי" },
                { method: "bit" as const, label: "Bit" },
                { method: "applepay" as const, label: "Apple Pay" },
                { method: "googlepay" as const, label: "Google Pay" },
              ].map((opt) => (
                <label
                  key={opt.method}
                  className={`block p-4 border cursor-pointer transition-colors ${
                    payment.method === opt.method
                      ? "border-brand-primary bg-brand-bg-soft"
                      : "border-brand-border hover:border-brand-text"
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <input
                      type="radio"
                      name="pay"
                      checked={payment.method === opt.method}
                      onChange={() => setPayment({ method: opt.method })}
                      className="accent-brand-primary"
                    />
                    <span className="font-medium">{opt.label}</span>
                  </div>
                </label>
              ))}
            </div>

            {payment.method === "card" && (
              <div className="bg-brand-bg-soft p-5 space-y-4">
                <Field
                  label="מספר כרטיס"
                  placeholder="4111 1111 1111 1111"
                  required
                  value={cardNumber}
                  onChange={setCardNumber}
                />
                <div className="grid grid-cols-2 gap-4">
                  <Field
                    label="תוקף"
                    placeholder="MM/YY"
                    value={cardExpiry}
                    onChange={setCardExpiry}
                  />
                  <Field
                    label="CVV"
                    placeholder="•••"
                    value={cardCvv}
                    onChange={setCardCvv}
                  />
                </div>
              </div>
            )}

            <TestCardsBox onUseCard={(n) => { setPayment({ method: "card" }); setCardNumber(n); }} />

            <div className="flex gap-3 mt-4">
              <button
                type="button"
                onClick={() => setStep("shipping")}
                disabled={submitting}
                className="px-6 py-4 border border-brand-border text-[0.78rem] tracking-[0.2em] uppercase font-medium hover:bg-brand-bg-soft transition-colors disabled:opacity-50"
              >
                חזרה
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="flex-1 bg-brand-primary text-white text-[0.78rem] tracking-[0.2em] uppercase font-medium py-4 hover:bg-brand-primary-soft transition-colors disabled:opacity-60 inline-flex items-center justify-center gap-2"
              >
                {submitting ? (
                  <>
                    <span className="inline-block w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    מעבד תשלום…
                  </>
                ) : (
                  `שלח הזמנה · ${formatPrice(finalTotal)}`
                )}
              </button>
            </div>
          </form>
        )}
      </div>

      <OrderSummary
        items={items}
        subtotal={total}
        shippingCost={shippingCost}
        appliedCoupon={appliedCoupon}
        onApplyCoupon={(c) =>
          setAppliedCoupon(c === null ? null : { ...c, subtotal: total })
        }
        mounted={mounted}
      />
      </div>
    </>
  );
}

// ---------- test-mode UI ----------

function TestModeBanner() {
  return (
    <div className="bg-brand-accent/10 border border-brand-accent/30 px-4 py-3 mb-6 text-[0.85rem] text-brand-accent-dark text-center">
      <strong className="font-medium">🧪 מצב טסט.</strong>
      {" "}
      תשלומים מדומים. אף כסף אמיתי לא יחויב. ראה{" "}
      <a href="#test-cards" className="underline">כרטיסי הטסט</a> למטה.
    </div>
  );
}

function TestCardsBox({ onUseCard }: { onUseCard: (cardNumber: string) => void }) {
  const cards = [
    { label: "הצלחה", number: "4111 1111 1111 1111", desc: "התשלום יאושר" },
    { label: "סירוב הבנק", number: "4000 0000 0000 0002", desc: "הכרטיס יידחה" },
    { label: "אין יתרה", number: "4000 0000 0000 9995", desc: "אין מספיק יתרה" },
    { label: "פג תוקף", number: "4000 0000 0000 0069", desc: "הכרטיס פג תוקף" },
  ];
  return (
    <details id="test-cards" className="border border-dashed border-brand-border bg-white/50 mt-4">
      <summary className="cursor-pointer px-4 py-3 text-[0.85rem] text-brand-text-soft hover:text-brand-primary">
        🧪 כרטיסי טסט (לחץ כדי לפתוח)
      </summary>
      <div className="border-t border-brand-border p-4 space-y-2">
        <p className="text-[0.8rem] text-brand-text-soft mb-3">
          לחץ על כרטיס כדי למלא אוטומטית. בטוח להשתמש — אף תשלום אמיתי לא יבוצע.
        </p>
        {cards.map((c) => (
          <button
            key={c.number}
            type="button"
            onClick={() => onUseCard(c.number)}
            className="w-full flex justify-between items-center gap-3 px-3 py-2.5 border border-brand-border bg-white hover:border-brand-accent transition-colors text-right"
          >
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium text-brand-primary">{c.label}</div>
              <div className="text-xs text-brand-text-soft">{c.desc}</div>
            </div>
            <code className="text-xs font-mono text-brand-text-soft" dir="ltr">{c.number}</code>
          </button>
        ))}
        <p className="text-[0.75rem] text-brand-text-soft pt-2">
          תוקף ו-CVV: כל ערך עובד. עבור Bit / Apple Pay / Google Pay — תמיד מצליח במצב טסט.
        </p>
      </div>
    </details>
  );
}

function Field({
  label,
  value = "",
  onChange,
  type = "text",
  placeholder,
  required,
}: {
  label: string;
  value?: string;
  onChange?: (v: string) => void;
  type?: string;
  placeholder?: string;
  required?: boolean;
}) {
  return (
    <label className="block">
      <span className="text-[0.78rem] tracking-[0.1em] uppercase text-brand-text-soft mb-1.5 block">
        {label}
        {required && <span className="text-destructive mr-1">*</span>}
      </span>
      <input
        type={type}
        required={required}
        value={value}
        onChange={(e) => onChange?.(e.target.value)}
        placeholder={placeholder}
        className="w-full px-4 py-3 border border-brand-border bg-white focus:outline-none focus:border-brand-primary text-[0.95rem]"
      />
    </label>
  );
}

function StepDot({ num, label, active, done }: { num: number; label: string; active: boolean; done: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <div
        className={`w-8 h-8 rounded-full inline-flex items-center justify-center text-sm font-medium ${
          done
            ? "bg-brand-accent text-white"
            : active
            ? "bg-brand-primary text-white"
            : "bg-brand-bg-soft text-brand-text-soft"
        }`}
      >
        {done ? <Check className="w-4 h-4" /> : num}
      </div>
      <span className={`text-sm ${active || done ? "text-brand-primary font-medium" : "text-brand-text-soft"}`}>
        {label}
      </span>
    </div>
  );
}

function StepLine() {
  return <div className="flex-1 h-px bg-brand-border" />;
}

function OrderSummary({
  items,
  subtotal,
  shippingCost,
  appliedCoupon,
  onApplyCoupon,
  mounted,
}: {
  items: ReturnType<typeof useCart.getState>["items"];
  subtotal: number;
  shippingCost: number;
  appliedCoupon: { code: string; discount: number } | null;
  onApplyCoupon: (c: { code: string; discount: number } | null) => void;
  mounted: boolean;
}) {
  const discount = appliedCoupon?.discount ?? 0;
  const total = Math.max(0, subtotal - discount) + shippingCost;
  // The cart store is persisted in localStorage, so server-rendered totals
  // (empty cart) never match the client (hydrated cart). Gate every numeric
  // span behind `mounted` to keep SSR markup stable and let React swap in
  // the real values after the first client render.
  const placeholder = <span className="inline-block w-12 h-4 bg-brand-bg-soft rounded animate-pulse align-middle" />;
  return (
    <aside className="lg:sticky lg:top-24 lg:self-start bg-brand-surface p-6 border border-brand-border">
      <h3 className="font-body text-lg font-medium mb-4 text-brand-primary">
        סיכום ההזמנה
      </h3>
      <ul className="space-y-3 max-h-80 overflow-y-auto mb-4">
        {mounted &&
          items.map((item) => (
            <li key={item.key} className="flex gap-3 text-sm">
              <div className="relative w-14 h-16 flex-shrink-0 overflow-hidden bg-brand-bg-soft">
                <Image src={item.image} alt={item.name} fill sizes="56px" className="object-cover" />
              </div>
              <div className="flex-1 min-w-0">
                <div className="font-medium text-brand-primary line-clamp-1">{item.name}</div>
                <div className="text-brand-text-soft text-xs">
                  כמות {item.qty}{item.size ? ` · מידה ${item.size}` : ""}
                </div>
              </div>
              <div className="text-brand-primary">{formatPrice(item.price * item.qty)}</div>
            </li>
          ))}
      </ul>

      <CouponInput
        subtotal={subtotal}
        applied={appliedCoupon}
        onChange={onApplyCoupon}
      />

      <div className="border-t border-brand-border pt-4 space-y-2 text-sm">
        <div className="flex justify-between">
          <span className="text-brand-text-soft">ביניים</span>
          <span>{mounted ? formatPrice(subtotal) : placeholder}</span>
        </div>
        {appliedCoupon && (
          <div className="flex justify-between text-brand-accent-dark">
            <span>
              הנחה ({appliedCoupon.code})
            </span>
            <span>−{formatPrice(discount)}</span>
          </div>
        )}
        <div className="flex justify-between">
          <span className="text-brand-text-soft">משלוח</span>
          <span>{mounted ? (shippingCost === 0 ? "חינם" : formatPrice(shippingCost)) : placeholder}</span>
        </div>
        <div className="flex justify-between items-baseline pt-3 mt-2 border-t border-brand-border">
          <span className="font-medium">סה&quot;כ</span>
          <span className="font-display text-2xl text-brand-primary">
            {mounted ? formatPrice(total) : placeholder}
          </span>
        </div>
      </div>
    </aside>
  );
}

function CouponInput({
  subtotal,
  applied,
  onChange,
}: {
  subtotal: number;
  applied: { code: string; discount: number } | null;
  onChange: (c: { code: string; discount: number } | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [pending, startTransition] = useTransition();

  function apply(e: React.FormEvent) {
    e.preventDefault();
    if (!code.trim()) return;
    startTransition(async () => {
      const result = await validateCouponForCart(code.trim(), subtotal);
      if (result.ok) {
        onChange({ code: result.applied.code, discount: result.applied.discount });
        setCode("");
        setOpen(false);
        toast.success("הקופון הוחל בהצלחה");
      } else {
        toast.error(result.error);
      }
    });
  }

  if (applied) {
    return (
      <div className="mb-4 -mx-2 px-3 py-2.5 bg-brand-accent/10 border border-brand-accent/30 flex items-center gap-2 text-sm">
        <Tag className="size-4 text-brand-accent-dark" />
        <div className="flex-1">
          <div className="font-medium text-brand-accent-dark font-mono">{applied.code}</div>
          <div className="text-xs text-brand-text-soft">
            הנחה −{formatPrice(applied.discount)}
          </div>
        </div>
        <button
          type="button"
          onClick={() => onChange(null)}
          className="text-brand-text-soft hover:text-destructive transition-colors"
          aria-label="הסר קופון"
        >
          <X className="size-4" />
        </button>
      </div>
    );
  }

  if (!open) {
    // Visible-but-discreet entry point. Big enough that customers
    // who arrived with a code find it in seconds, but it doesn't read
    // as "you are missing a deal" to customers without one (Baymard
    // research shows always-open coupon fields hurt conversion).
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mb-4 w-full flex items-center justify-between gap-3 px-4 py-3 bg-brand-bg-soft/60 border border-dashed border-brand-accent/50 rounded-md text-brand-text hover:bg-brand-accent/8 hover:border-brand-accent transition-colors group"
      >
        <span className="inline-flex items-center gap-2.5 text-sm font-medium">
          <span className="inline-flex items-center justify-center size-7 rounded-md bg-brand-accent/15 text-brand-accent-dark group-hover:bg-brand-accent group-hover:text-white transition-colors">
            <Tag className="size-3.5" />
          </span>
          יש לי קוד קופון
        </span>
        <span className="text-lg text-brand-accent-dark leading-none">+</span>
      </button>
    );
  }

  return (
    <form
      onSubmit={apply}
      className="mb-4 flex gap-2 p-3 bg-brand-bg-soft/60 border border-brand-accent/40 rounded-md"
    >
      <input
        autoFocus
        value={code}
        onChange={(e) => setCode(e.target.value.toUpperCase())}
        placeholder="הזיני קוד והקישי החל"
        className="flex-1 min-w-0 px-3 py-2.5 border border-brand-border bg-white rounded-md text-sm font-mono uppercase focus:outline-none focus:border-brand-accent text-end"
        disabled={pending}
        maxLength={40}
        dir="ltr"
      />
      <button
        type="submit"
        disabled={pending || !code.trim()}
        className="shrink-0 px-5 py-2.5 bg-brand-accent text-white text-sm font-medium rounded-md hover:bg-brand-accent-dark transition-colors disabled:opacity-50"
      >
        {pending ? "..." : "החל"}
      </button>
      <button
        type="button"
        onClick={() => {
          setOpen(false);
          setCode("");
        }}
        className="shrink-0 size-10 grid place-items-center rounded-md text-brand-text-soft hover:text-destructive hover:bg-white transition-colors"
        aria-label="סגור"
      >
        <X className="size-4" />
      </button>
    </form>
  );
}
