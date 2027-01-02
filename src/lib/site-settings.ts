import "server-only";
import { unstable_cache } from "next/cache";
import { prisma } from "@/lib/prisma";
import { siteConfig } from "@/lib/site-config";
import { announcement as defaultAnnouncement, hero as defaultHero } from "@/lib/data/content";

const SETTINGS_TAG = "site-settings";

/**
 * Editable settings. Defaults come from `siteConfig` + content data; any value
 * stored in the `SiteSetting` table overrides the default.
 */
export type EditableSettings = {
  brand: {
    name: string;
    /** @deprecated kept for backwards-compat; new clients leave empty. */
    tagline: string;
    logoUrl: string; // empty = use default text logo
  };
  contact: {
    phone: string;
    /** @deprecated kept for backwards-compat; we normalize `phone` for tel: links. */
    phoneIntl: string;
    email: string;
    address: string;
    instagram: string;
    whatsapp: string;
    /** Opening paragraph on /contact. */
    intro: string;
    /** Opening hours line on /contact. */
    hours: string;
  };
  shop: {
    freeShippingMin: number;
    /** Standard delivery fee below the free-shipping threshold. */
    shippingFee: number;
    warranty: string;
    maxInstallments: number;
    returnDays: number;
    shippingDays: string;
  };
  hero: {
    image: string;
    eyebrow: string;
    titleBefore: string;
    titleAccent: string;
    subtitle: string;
    ctaText: string;
    ctaHref: string;
  };
  announcement: string;
  /**
   * AI provider configuration. Drives every AI-powered feature on the
   * site (description generator, chatbot, future modules). Empty
   * provider = AI features show as "disabled" in admin.
   *
   * SECURITY: the API key is NOT a setting. It is read only from the
   * server environment (ANTHROPIC_API_KEY etc., see src/lib/ai/provider.ts),
   * so it never lands in the DB, the audit log, or a client payload.
   */
  ai: {
    enabled: boolean;
    provider: "" | "anthropic" | "openai" | "google";
    /** e.g. "claude-sonnet-4.5", "gpt-5", "gemini-2.5-pro". Empty
     *  string = each provider's recommended default. */
    model: string;
  };
  chatbot: {
    enabled: boolean;
    welcomeMessage: string;
    /** Appended to the system prompt — tone, store policies,
     *  domain-specific guidance. */
    systemPromptExtra: string;
    position: "bottom-right" | "bottom-left";
  };
  /** Per-store product form behaviour. */
  products: {
    /** Show the SKU field on the product form. Some merchants work
     *  with SKUs, others don't — defaults to off so new merchants
     *  aren't asked for a code they don't have. */
    skuEnabled: boolean;
  };
};

export const SETTING_KEYS = [
  "brand.name",
  "brand.tagline",
  "brand.logoUrl",
  "contact.phone",
  "contact.phoneIntl",
  "contact.email",
  "contact.address",
  "contact.instagram",
  "contact.whatsapp",
  "contact.intro",
  "contact.hours",
  "shop.freeShippingMin",
  "shop.shippingFee",
  "shop.warranty",
  "shop.maxInstallments",
  "shop.returnDays",
  "shop.shippingDays",
  "hero.image",
  "hero.eyebrow",
  "hero.titleBefore",
  "hero.titleAccent",
  "hero.subtitle",
  "hero.ctaText",
  "hero.ctaHref",
  "announcement",
  "ai.enabled",
  "ai.provider",
  "ai.model",
  "chatbot.enabled",
  "chatbot.welcomeMessage",
  "chatbot.systemPromptExtra",
  "chatbot.position",
  "products.skuEnabled",
] as const;

export type SettingKey = (typeof SETTING_KEYS)[number];

function defaults(): EditableSettings {
  return {
    brand: { name: siteConfig.name, tagline: siteConfig.tagline, logoUrl: "/brand/logo.png" },
    contact: {
      phone: siteConfig.contact.phone,
      phoneIntl: siteConfig.contact.phoneIntl,
      email: siteConfig.contact.email,
      address: siteConfig.contact.address,
      instagram: siteConfig.contact.instagram,
      whatsapp: siteConfig.contact.whatsapp,
      intro: "נשמח לעמוד לרשותכם בכל שאלה. ניתן ליצור איתנו קשר באחת מהדרכים הבאות, או למלא את הטופס ונחזור אליכם בהקדם.",
      hours: "א׳ עד ה׳ 10:00 עד 19:00, ו׳ 10:00 עד 14:00",
    },
    shop: {
      freeShippingMin: siteConfig.shop.freeShippingMin,
      shippingFee: siteConfig.shop.shippingFee,
      warranty: siteConfig.shop.warranty,
      maxInstallments: siteConfig.shop.maxInstallments,
      returnDays: siteConfig.shop.returnDays,
      shippingDays: siteConfig.shop.shippingDays,
    },
    hero: {
      image: defaultHero.image,
      eyebrow: defaultHero.eyebrow,
      titleBefore: defaultHero.titleBefore,
      titleAccent: defaultHero.titleAccent,
      subtitle: defaultHero.subtitle,
      ctaText: defaultHero.ctaText,
      ctaHref: defaultHero.ctaHref,
    },
    announcement: defaultAnnouncement,
    ai: {
      enabled: false,
      provider: "",
      model: "",
    },
    chatbot: {
      enabled: false,
      welcomeMessage: `שלום! איך אפשר לעזור? אני יודע על הקטלוג, המבצעים, המשלוחים והמדיניות של החנות.`,
      systemPromptExtra: "",
      position: "bottom-right",
    },
    products: {
      skuEnabled: false,
    },
  };
}

function applyOverride(settings: EditableSettings, key: string, value: unknown) {
  const parts = key.split(".");
  let target: Record<string, unknown> = settings as unknown as Record<string, unknown>;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = target[parts[i]];
    if (typeof next !== "object" || next === null) return;
    target = next as Record<string, unknown>;
  }
  target[parts[parts.length - 1]] = value;
}

/**
 * Setting keys that look like credentials. They are never applied to the
 * settings object (which is passed to client components) and are redacted
 * before audit logging. Legacy rows such as `ai.apiKey` are ignored.
 */
const SECRET_KEY_PATTERN = /(api[-_.]?key|secret|token|password|passwd|credential|private[-_.]?key)/i;

export function isSecretSettingKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/** Copy of `obj` with values of secret-looking keys replaced by a marker. */
export function redactSecretSettings<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = isSecretSettingKey(k) ? "[REDACTED]" : v;
  }
  return out as T;
}

async function loadSiteSettings(): Promise<EditableSettings> {
  const settings = defaults();
  const rows = await prisma.siteSetting.findMany();
  for (const r of rows) {
    if (isSecretSettingKey(r.key)) continue;
    applyOverride(settings, r.key, r.value);
  }
  return settings;
}

const cachedSiteSettings = unstable_cache(loadSiteSettings, ["site-settings-v2"], { revalidate: 86400, tags: [SETTINGS_TAG] }); // bump when EditableSettings changes shape, so no stale cached object lacks a field

/** Cached settings reader. Invalidated by `site-settings` tag on save. */
export async function getSiteSettings(): Promise<EditableSettings> {
  const cached = await cachedSiteSettings();
  // A build reads the database: the build cache can hold settings from before the last save.
  return process.env.NEXT_PHASE === "phase-production-build" ? loadSiteSettings() : cached;
}

export { SETTINGS_TAG };
