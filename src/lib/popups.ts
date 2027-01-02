import "server-only";
import { unstable_cache } from "next/cache";
import { prisma } from "@/lib/prisma";
import type { PopupCampaign } from "@prisma/client";

/** Public-facing popup shape — no admin-only fields. */
export type ActivePopup = Pick<
  PopupCampaign,
  | "id"
  | "title"
  | "body"
  | "imageUrl"
  | "ctaText"
  | "ctaUrl"
  | "couponCode"
  | "triggerType"
  | "triggerValue"
  | "frequencyType"
  | "frequencyDays"
  | "audience"
  | "pageTarget"
>;

const DAY_MS = 24 * 60 * 60 * 1000;

async function loadPopups(): Promise<ActivePopup[]> {
  const now = new Date();
  const rows = await prisma.popupCampaign.findMany({
    where: {
      isActive: true,
      AND: [
        { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
        { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
      ],
    },
    select: {
      id: true,
      title: true,
      body: true,
      imageUrl: true,
      ctaText: true,
      ctaUrl: true,
      couponCode: true,
      triggerType: true,
      triggerValue: true,
      frequencyType: true,
      frequencyDays: true,
      audience: true,
      pageTarget: true,
    },
    orderBy: { createdAt: "desc" },
  });
  return rows;
}

/** Does a campaign start or end soon (two days: this answer itself is a day old at most)? */
async function loadSwitchesSoon(): Promise<boolean> {
  const soon = { gte: new Date(), lte: new Date(Date.now() + 2 * DAY_MS) };
  const n = await prisma.popupCampaign.count({
    where: { isActive: true, OR: [{ startsAt: soon }, { endsAt: soon }] },
  });
  return n > 0;
}

const TAGS = { tags: ["popups"] };
const switchesSoon = unstable_cache(loadSwitchesSoon, ["popups-switch-soon"], { revalidate: 86400, ...TAGS });
const popupsDaily = unstable_cache(loadPopups, ["active-popups-daily"], { revalidate: 86400, ...TAGS });
const popupsQuarterHour = unstable_cache(loadPopups, ["active-popups"], { revalidate: 900, ...TAGS });

/**
 * Active popups, respecting the optional start/end window. The layout reads this, so its cache time
 * also caps the age of every storefront page, and each refresh wakes the database, which is billed by
 * the minute. So it is a day, and 15 minutes only while a campaign is about to start or end (a
 * scheduled start/end can be up to that late). Edits in the admin apply at once.
 */
export async function getActivePopups(): Promise<ActivePopup[]> {
  // A build reads the database: the build cache can hold rows from before the last edit.
  if (process.env.NEXT_PHASE === "phase-production-build") {
    // The cached reads still run, so the built pages get the right lifetime.
    await ((await loadSwitchesSoon()) ? popupsQuarterHour() : popupsDaily());
    return loadPopups();
  }
  return (await switchesSoon()) ? popupsQuarterHour() : popupsDaily();
}
