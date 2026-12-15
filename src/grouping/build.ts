import type { NormalizedProduct, ProductType } from '../domain/catalogue.js';
import { partitionGrid, ratioOf, type Limits } from './partition.js';

export type Channel = 'WEBSITE' | 'SHOPEE' | 'LAZADA';
export const CHANNELS: readonly Channel[] = ['WEBSITE', 'SHOPEE', 'LAZADA'];

export interface ChannelRules extends Limits {
  maxTiers: number;
}

/** From the assignment's limits table. The website has none, so one listing per destination × type. */
export const CHANNEL_RULES: Record<Channel, ChannelRules> = {
  SHOPEE: { maxTiers: 2, maxSkus: 50, maxPriceRatio: 7, maxOptionsPerTier: 50 },
  LAZADA: { maxTiers: 2, maxSkus: 60, maxPriceRatio: null, maxOptionsPerTier: 60 },
  WEBSITE: { maxTiers: 2, maxSkus: Number.POSITIVE_INFINITY, maxPriceRatio: null, maxOptionsPerTier: Number.POSITIVE_INFINITY },
};

export const TIER1_NAME = 'Data';
export const TIER2_NAME = 'Days';

export interface VariationPlan {
  productCode: string;
  tier1Option: string;
  tier2Option: string;
  priceSen: number;
}

export interface ListingPlan {
  channel: Channel;
  /** Stable, human-readable key: destination:type:sizes:days. Unique per channel. */
  groupKey: string;
  destination: string;
  type: ProductType;
  title: string;
  tier1Name: string;
  tier1Options: string[];
  tier2Name: string;
  tier2Options: string[];
  variations: VariationPlan[];
  minPriceSen: number;
  maxPriceSen: number;
  priceRatio: number;
}

export function tier1Label(p: Pick<NormalizedProduct, 'type' | 'dataMb' | 'dataLabel'>): string {
  if (p.dataMb === null) return 'Unlimited';
  return p.type === 'DAILY_PACK' ? `${p.dataLabel}/day` : p.dataLabel;
}

export function tier2Label(days: number): string {
  return days === 1 ? '1 Day' : `${days} Days`;
}

const typeOrder: Record<ProductType, number> = { DAILY_PACK: 0, DATA_PACK: 1 };

/** Groups products by destination × type, in a stable order. */
export function groupByDestinationAndType(products: NormalizedProduct[]): NormalizedProduct[][] {
  const groups = new Map<string, NormalizedProduct[]>();
  for (const p of products) {
    const k = `${p.destination}|${p.type}`;
    const g = groups.get(k);
    if (g) g.push(p);
    else groups.set(k, [p]);
  }
  return [...groups.values()].sort((a, b) => {
    const pa = a[0]!;
    const pb = b[0]!;
    return pa.destinationName.localeCompare(pb.destinationName) || typeOrder[pa.type] - typeOrder[pb.type];
  });
}

const sizeKey = (mb: number | null) => (mb === null ? Number.POSITIVE_INFINITY : mb);

function rangeLabel(labels: string[]): string {
  return labels.length === 1 ? labels[0]! : `${labels[0]}–${labels[labels.length - 1]}`;
}

function titleFor(channel: Channel, group: NormalizedProduct[], sizes: Array<number | null>, days: number[]): string {
  const p = group[0]!;
  const dayText = days.length === 1 ? tier2Label(days[0]!) : `${days[0]}–${days[days.length - 1]} Days`;
  if (channel === 'WEBSITE') {
    return `${p.destinationName} eSIM ${p.type === 'DAILY_PACK' ? 'Day Pass' : 'Data Plan'}`;
  }
  const labels = sizes.map((s) => group.find((q) => q.dataMb === s)!.dataLabel);
  if (p.type === 'DAILY_PACK') {
    const dataText = labels.length === 1 && labels[0] === 'Unlimited' ? 'Unlimited Data' : `${labels.join('/')} per Day`;
    return `[eSIM] ${p.destinationName} Daily ${dataText}, ${dayText}`;
  }
  return `[eSIM] ${p.destinationName} Data Plan ${rangeLabel(labels)}, ${dayText}`;
}

/**
 * Builds the listings for one channel. `priceOf` returns the selling price (sen)
 * used for the price-range check, so the plan is checked against real prices.
 */
export function buildChannelListings(
  products: NormalizedProduct[],
  channel: Channel,
  priceOf: (p: NormalizedProduct) => number,
): ListingPlan[] {
  const rules = CHANNEL_RULES[channel];
  const out: ListingPlan[] = [];
  for (const group of groupByDestinationAndType(products)) {
    const sizes = [...new Set(group.map((p) => p.dataMb))].sort((a, b) => sizeKey(a) - sizeKey(b));
    const days = [...new Set(group.map((p) => p.days))].sort((a, b) => a - b);
    const cells = group.map((p) => ({ row: sizes.indexOf(p.dataMb), col: days.indexOf(p.days), price: priceOf(p), item: p }));
    const rects = partitionGrid(sizes.length, days.length, cells, rules);
    for (const r of rects) {
      const rSizes = sizes.slice(r.rowFrom, r.rowTo + 1);
      const rDays = days.slice(r.colFrom, r.colTo + 1);
      const sample = group[0]!;
      const sizeLabels = rSizes.map((s) => group.find((q) => q.dataMb === s)!.dataLabel);
      const variations = r.cells
        .map((c) => ({ p: c.item, price: c.price }))
        .sort((x, y) => sizeKey(x.p.dataMb) - sizeKey(y.p.dataMb) || x.p.days - y.p.days)
        .map(({ p, price }) => ({ productCode: p.productCode, tier1Option: tier1Label(p), tier2Option: tier2Label(p.days), priceSen: price }));
      const prices = variations.map((v) => v.priceSen);
      out.push({
        channel,
        groupKey: `${sample.destination}:${sample.type}:${rangeLabel(sizeLabels)}:${rDays[0]}-${rDays[rDays.length - 1]}`,
        destination: sample.destination,
        type: sample.type,
        title: titleFor(channel, group, rSizes, rDays),
        tier1Name: TIER1_NAME,
        tier1Options: rSizes.map((s) => tier1Label(group.find((q) => q.dataMb === s)!)),
        tier2Name: TIER2_NAME,
        tier2Options: rDays.map(tier2Label),
        variations,
        minPriceSen: Math.min(...prices),
        maxPriceSen: Math.max(...prices),
        priceRatio: ratioOf(prices.map((price) => ({ price }))),
      });
    }
  }
  return out;
}

/** Every rule a listing must satisfy on its channel. Returns human-readable violations (empty = valid). */
export function validateListing(
  l: Pick<ListingPlan, 'channel' | 'tier1Options' | 'tier2Options'> & { variations: Array<Omit<VariationPlan, 'productCode'>> },
  rules: ChannelRules = CHANNEL_RULES[l.channel],
): string[] {
  const errors: string[] = [];
  const tiers = (l.tier1Options.length > 0 ? 1 : 0) + (l.tier2Options.length > 0 ? 1 : 0);
  if (tiers > rules.maxTiers) errors.push(`${tiers} tiers > ${rules.maxTiers}`);
  const gridSize = l.tier1Options.length * Math.max(1, l.tier2Options.length);
  if (gridSize > rules.maxSkus) errors.push(`${gridSize} SKUs > ${rules.maxSkus}`);
  if (l.tier1Options.length > rules.maxOptionsPerTier || l.tier2Options.length > rules.maxOptionsPerTier) {
    errors.push(`more than ${rules.maxOptionsPerTier} options in a tier`);
  }
  const combos = new Set<string>();
  for (const v of l.variations) {
    const k = `${v.tier1Option}|${v.tier2Option}`;
    if (combos.has(k)) errors.push(`duplicate variation ${k}`);
    combos.add(k);
    if (!l.tier1Options.includes(v.tier1Option) || !l.tier2Options.includes(v.tier2Option)) {
      errors.push(`variation ${k} is not in the tier options`);
    }
    if (!(v.priceSen > 0)) errors.push(`variation ${k} has no price`);
  }
  if (rules.maxPriceRatio !== null && l.variations.length > 0) {
    const ratio = ratioOf(l.variations.map((v) => ({ price: v.priceSen })));
    if (ratio > rules.maxPriceRatio + 1e-12) errors.push(`price range ${ratio.toFixed(2)}× > ${rules.maxPriceRatio}×`);
  }
  return errors;
}
