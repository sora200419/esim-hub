/**
 * Money is always an integer in minor units: USD cents for provider costs,
 * MYR sen for selling prices. Rates are fixed-point with 4 decimals (E4):
 *   markupE4 = 15000  → ×1.5
 *   usdMyrE4 = 40000  → 1 USD = 4.0000 MYR
 * 1 US cent × 4.0000 = 4 sen, so "cents × rate" lands directly in sen.
 */

export const E4 = 10_000;

export interface PriceFactors {
  markupE4: number;
  usdMyrE4: number;
}

export const DEFAULT_FACTORS: PriceFactors = { markupE4: 15_000, usdMyrE4: 40_000 };

/** Half-up rounding for non-negative values; mirrors it for negatives (half away from zero). */
export function roundHalfAway(n: number): number {
  return n < 0 ? -Math.round(-n) : Math.round(n);
}

/** USD cents → MYR sen at a given rate. */
export function usdCentsToSen(usdCents: number, usdMyrE4: number): number {
  return roundHalfAway((usdCents * usdMyrE4) / E4);
}

/** Default selling price: cost × markup × FX, rounded once at the end. */
export function defaultPriceSen(costUsdCents: number, f: PriceFactors): number {
  if (!Number.isInteger(costUsdCents) || costUsdCents <= 0) throw new Error(`Invalid cost ${costUsdCents}`);
  // Max realistic value: 100_000 cents × 30_000 × 100_000 = 3e14 < 2^53, so exact in a double.
  return roundHalfAway((costUsdCents * f.markupE4 * f.usdMyrE4) / (E4 * E4));
}

export function formatSen(sen: number): string {
  const sign = sen < 0 ? '-' : '';
  const abs = Math.abs(sen);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function formatUsdCents(cents: number): string {
  return formatSen(cents);
}

/** "4.00" / "1.5" → E4 integer. Rejects anything with more than 4 decimals or a thousands separator. */
export function parseRateE4(text: string): number {
  if (!/^\d+(\.\d{1,4})?$/.test(text)) throw new Error(`Invalid rate "${text}" (expected e.g. 4.0000)`);
  const [whole, frac = ''] = text.split('.');
  return Number(whole) * E4 + Number(frac.padEnd(4, '0'));
}
