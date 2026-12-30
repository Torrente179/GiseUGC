import { SITE_PROOF } from '@/data/site-proof';

// Kept apart from resource-pages.ts so the homepage FAQ and the hubs can read a
// price without shipping every guide's text to the browser.

/**
 * Published Fiverr package prices, delivery days, and gig URLs.
 *
 * Authority resync: any change to FIVERR_PRICING must be followed by a
 * re-check on Fiverr and a ping to Authority, the same as the site-proof.ts
 * rule. Re-check Fiverr monthly, and any time a gig is edited. Update this
 * constant and the verification date together.
 */
export const FIVERR_PRICING = {
  verifiedOn: '2026-10-14',
  gigs: {
    ugc: 'https://www.fiverr.com/gisela_sm/create-spanish-ugc-videos',
    spokespersonGreenWhite:
      'https://www.fiverr.com/gisela_sm/spanish-video-spokesperson-on-green-and-white-backgrounds',
    spokespersonJournalist:
      'https://www.fiverr.com/gisela_sm/periodista-y-presentadora-de-tv-transforma-tus-ideas-en-narrativas-poderosas',
    voiceover: 'https://www.fiverr.com/gisela_sm/deliver-a-professional-female-voice-over-in-latin-spanish',
  },
  ugc: {
    basic: { price: 40, deliveryDays: 3 },
    standard: { price: 70, deliveryDays: 3 },
    premium: { price: 120, deliveryDays: 5 },
    rushMin: 15,
    rushMax: 20,
  },
  spokesperson: {
    words65: { price: 25, words: 65 },
    words130: { price: 40, wordsApprox: 130 },
    words260: { price: 75, words: 260 },
    deliveryMin: 1,
    deliveryMax: 2,
  },
  voiceover: {
    price: 20,
    words: 75,
    deliveryDays: 1,
  },
  fiverrRating: SITE_PROOF.fiverrRating,
  fiverrReviewCount: SITE_PROOF.fiverrReviewCount,
} as const;

export const FIVERR_PRICING_GIG_URLS = [
  FIVERR_PRICING.gigs.ugc,
  FIVERR_PRICING.gigs.spokespersonGreenWhite,
  FIVERR_PRICING.gigs.spokespersonJournalist,
  FIVERR_PRICING.gigs.voiceover,
] as const;

const usd = (amount: number) => `$${amount}`;

export const PRICING_GUIDE_HUB = {
  es: {
    title: 'Cuánto cobra una creadora UGC',
    blurb: `Mis paquetes UGC en Fiverr empiezan en ${usd(FIVERR_PRICING.ugc.basic.price)}: qué incluye cada uno, qué cambia el precio y cuándo cotizar directo.`,
  },
  en: {
    title: 'How much a UGC creator charges',
    blurb: `My UGC packages on Fiverr start at ${usd(FIVERR_PRICING.ugc.basic.price)}: what each one includes, what changes the price, and when to get a direct quote.`,
  },
} as const;
