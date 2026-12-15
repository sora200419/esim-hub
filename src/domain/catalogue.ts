/**
 * Normalises the provider's ProductInfo (docs/provider-api.md §4.1) into the
 * fields the rest of the system works with. Pure: no I/O.
 */

export type ProductType = 'DAILY_PACK' | 'DATA_PACK';

/** The subset of ProductInfo we rely on. Everything else is kept in `raw`. */
export interface ProviderProductInfo {
  productCode: string;
  productName: string;
  productType: ProductType;
  countryCodeList: string[];
  netPrice: number;
  usagePeriod: number;
  validityPeriod: number;
  dataLimited: 'Y' | 'N';
  dataTotal?: number;
  dataUnit?: string;
  highSpeed?: string;
  limitSpeed?: string;
  activeType: string;
  ruleDesc?: string;
  cardType?: string;
  periodType?: number;
  lastModifiedTime?: string;
}

export interface NormalizedProduct {
  productCode: string;
  providerName: string;
  type: ProductType;
  /** Sorted ISO codes joined with "-", e.g. "CN", "HK-MO". One destination = one key. */
  destination: string;
  destinationName: string;
  /** Data allowance in MB: per day for DAILY_PACK, total for DATA_PACK. null = unlimited. */
  dataMb: number | null;
  /** "1GB", "100GB", "Unlimited" */
  dataLabel: string;
  days: number;
  validityDays: number;
  /** Provider cost in US cents (netPrice is Decimal(28,2) USD). */
  costUsdCents: number;
  activeType: string;
  raw: ProviderProductInfo;
}

const DESTINATION_NAMES: Record<string, string> = {
  CN: 'China',
  'HK-MO': 'Hong Kong & Macau',
  SG: 'Singapore',
  TH: 'Thailand',
  VN: 'Vietnam',
};

export function destinationKey(countryCodes: string[]): string {
  return [...countryCodes].map((c) => c.toUpperCase()).sort().join('-');
}

export function destinationName(key: string): string {
  return DESTINATION_NAMES[key] ?? key;
}

const SIZE_RE = /^(\d+(?:\.\d+)?)\s*(MB|GB|TB)$/i;

/** "1GB" → 1024, "500MB" → 500. Throws on anything else so bad data is noticed at import. */
export function parseSizeMb(value: string): number {
  const m = SIZE_RE.exec(value.trim());
  if (!m) throw new Error(`Unrecognised data size "${value}"`);
  const n = Number(m[1]);
  const unit = m[2]!.toUpperCase();
  return Math.round(n * (unit === 'MB' ? 1 : unit === 'GB' ? 1024 : 1024 * 1024));
}

export function formatSizeMb(mb: number | null): string {
  if (mb === null) return 'Unlimited';
  if (mb % 1024 === 0) return `${mb / 1024}GB`;
  return `${mb}MB`;
}

/** USD with 2 decimals → integer cents, without float drift (1.1 * 100 = 110.00000000000001). */
export function usdToCents(netPrice: number): number {
  return Math.round(netPrice * 100);
}

export function normalizeProduct(p: ProviderProductInfo): NormalizedProduct {
  if (!p.productCode) throw new Error('Product without productCode');
  if (!Array.isArray(p.countryCodeList) || p.countryCodeList.length === 0) {
    throw new Error(`${p.productCode}: empty countryCodeList`);
  }
  if (!(p.netPrice > 0)) throw new Error(`${p.productCode}: netPrice must be > 0, got ${p.netPrice}`);
  if (!(p.usagePeriod > 0)) throw new Error(`${p.productCode}: usagePeriod must be > 0`);

  let dataMb: number | null;
  if (p.productType === 'DATA_PACK') {
    if (p.dataLimited !== 'Y' || p.dataTotal === undefined) {
      throw new Error(`${p.productCode}: DATA_PACK without dataTotal`);
    }
    dataMb = parseSizeMb(`${p.dataTotal}${p.dataUnit ?? 'GB'}`);
  } else if (p.productType === 'DAILY_PACK') {
    // Day pass: highSpeed is the per-day allowance; no highSpeed = unlimited ("Unlimited data every day").
    dataMb = p.highSpeed ? parseSizeMb(p.highSpeed) : null;
  } else {
    throw new Error(`${p.productCode}: unknown productType ${String(p.productType)}`);
  }

  const destination = destinationKey(p.countryCodeList);
  return {
    productCode: p.productCode,
    providerName: p.productName,
    type: p.productType,
    destination,
    destinationName: destinationName(destination),
    dataMb,
    dataLabel: formatSizeMb(dataMb),
    days: p.usagePeriod,
    validityDays: p.validityPeriod,
    costUsdCents: usdToCents(p.netPrice),
    activeType: p.activeType,
    raw: p,
  };
}

/**
 * A product is "dominated" when another product of the same destination and type
 * gives at least as much data for at least as many days at a lower cost.
 * We keep them listed (dropping one would punch a hole in the variation grid) but
 * report them so an admin can fix the price.
 */
export function findDominated(products: NormalizedProduct[]): Array<{ product: NormalizedProduct; by: NormalizedProduct }> {
  const out: Array<{ product: NormalizedProduct; by: NormalizedProduct }> = [];
  const mb = (p: NormalizedProduct) => p.dataMb ?? Number.POSITIVE_INFINITY;
  for (const p of products) {
    const better = products.find(
      (q) =>
        q !== p &&
        q.destination === p.destination &&
        q.type === p.type &&
        mb(q) >= mb(p) &&
        q.days >= p.days &&
        q.costUsdCents < p.costUsdCents,
    );
    if (better) out.push({ product: p, by: better });
  }
  return out;
}
