import { describe, expect, it } from 'vitest';
import { findDominated, normalizeProduct, parseSizeMb } from '../src/domain/catalogue.js';
import { loadCatalogue } from '../src/domain/catalogue-file.js';
import { DEFAULT_FACTORS, defaultPriceSen, parseRateE4, usdCentsToSen } from '../src/domain/money.js';
import { buildChannelListings, CHANNEL_RULES, CHANNELS, validateListing } from '../src/grouping/build.js';
import { partitionGrid, type Cell } from '../src/grouping/partition.js';

const products = loadCatalogue();
const price = (p: { costUsdCents: number }) => defaultPriceSen(p.costUsdCents, DEFAULT_FACTORS);

describe('catalogue', () => {
  it('normalises all 570 products into 10 destination × type groups', () => {
    expect(products).toHaveLength(570);
    const groups = new Set(products.map((p) => `${p.destination}:${p.type}`));
    expect(groups.size).toBe(10);
    expect(new Set(products.map((p) => p.destination))).toEqual(new Set(['CN', 'HK-MO', 'SG', 'TH', 'VN']));
  });

  it('reads day-pass allowance from highSpeed and treats a missing one as unlimited', () => {
    const unlimited = products.find((p) => p.productCode === 'A-0047-ES-AU-K7-MQ-D-4D/60D-unlimited')!;
    expect(unlimited.dataMb).toBeNull();
    expect(unlimited.dataLabel).toBe('Unlimited');
    expect(parseSizeMb('100GB')).toBe(102_400);
    expect(() => parseSizeMb('1,5GB')).toThrow();
  });

  it('rejects malformed products instead of guessing', () => {
    const base = { productCode: 'X', productName: 'x', productType: 'DATA_PACK' as const, countryCodeList: ['TH'], netPrice: 1, usagePeriod: 3, validityPeriod: 60, dataLimited: 'Y' as const, dataTotal: 1, dataUnit: 'GB', activeType: 'AUTO_ACTIVATE' };
    expect(() => normalizeProduct({ ...base, netPrice: 0 })).toThrow(/netPrice/);
    expect(() => normalizeProduct({ ...base, countryCodeList: [] })).toThrow(/countryCodeList/);
    expect(() => normalizeProduct({ ...base, dataTotal: undefined })).toThrow(/dataTotal/);
  });

  it('flags the one price inversion in the catalogue (CN 1GB 5 days costs more than 7 days)', () => {
    const d = findDominated(products);
    expect(d.map((x) => x.product.productCode)).toEqual(['A-0047-ES-AU-MQ-T-K7-5D/60D-1GB']);
    expect(d[0]!.by.productCode).toBe('A-0047-ES-AU-MQ-T-K7-7D/60D-1GB');
  });
});

describe('pricing maths', () => {
  it('matches the assignment example: cost × 1.5 × 4.00', () => {
    // China 1GB/day 4 days costs $2.88 → RM 17.28; 3GB/day 12 days $18.98 → RM 113.88
    expect(defaultPriceSen(288, DEFAULT_FACTORS)).toBe(1728);
    expect(defaultPriceSen(1898, DEFAULT_FACTORS)).toBe(11388);
    expect(usdCentsToSen(110, 40_000)).toBe(440);
  });

  it('parses rates strictly', () => {
    expect(parseRateE4('4.00')).toBe(40_000);
    expect(parseRateE4('1.5')).toBe(15_000);
    expect(() => parseRateE4('4,00')).toThrow();
    expect(() => parseRateE4('4.00001')).toThrow();
  });
});

describe('listing grouping on the real catalogue', () => {
  for (const channel of CHANNELS) {
    describe(channel, () => {
      const listings = buildChannelListings(products, channel, price);

      it('lists every product exactly once (nothing dropped, nothing duplicated)', () => {
        const codes = listings.flatMap((l) => l.variations.map((v) => v.productCode));
        expect(codes).toHaveLength(570);
        expect(new Set(codes).size).toBe(570);
      });

      it('keeps every listing within the channel rules', () => {
        const rules = CHANNEL_RULES[channel];
        for (const l of listings) {
          expect(validateListing(l), l.title).toEqual([]);
          expect(l.variations.length).toBeLessThanOrEqual(rules.maxSkus);
          expect(l.tier1Options.length * l.tier2Options.length).toBe(l.variations.length); // full grid, no dead combinations
          if (rules.maxPriceRatio) expect(l.maxPriceSen / l.minPriceSen).toBeLessThanOrEqual(rules.maxPriceRatio);
        }
      });

      it('never mixes destinations or product types in one listing', () => {
        const byCode = new Map(products.map((p) => [p.productCode, p]));
        for (const l of listings) {
          const kinds = new Set(l.variations.map((v) => `${byCode.get(v.productCode)!.destination}:${byCode.get(v.productCode)!.type}`));
          expect(kinds.size).toBe(1);
        }
      });
    });
  }

  it('uses the expected number of listings per channel', () => {
    expect(buildChannelListings(products, 'WEBSITE', price)).toHaveLength(10);
    expect(buildChannelListings(products, 'LAZADA', price)).toHaveLength(11);
    expect(buildChannelListings(products, 'SHOPEE', price)).toHaveLength(34);
  });

  it('is stable: group keys are unique per channel', () => {
    for (const channel of CHANNELS) {
      const keys = buildChannelListings(products, channel, price).map((l) => l.groupKey);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });
});

describe('partitionGrid', () => {
  const grid = (rows: number[][]): Cell<string>[] =>
    rows.flatMap((r, i) => r.map((p, j) => ({ row: i, col: j, price: p, item: `${i},${j}` }))).filter((c) => c.price > 0);

  it('returns one listing when everything fits', () => {
    const rects = partitionGrid(2, 3, grid([[1, 2, 3], [2, 3, 4]]), { maxSkus: 6, maxPriceRatio: 7, maxOptionsPerTier: 10 });
    expect(rects).toHaveLength(1);
  });

  it('splits on the price ratio with the minimum number of listings', () => {
    // A single row 1,2,4,8,16,32 with ratio ≤ 4 needs exactly 2 listings: [1,2,4] [8,16,32].
    const rects = partitionGrid(1, 6, grid([[1, 2, 4, 8, 16, 32]]), { maxSkus: 50, maxPriceRatio: 4, maxOptionsPerTier: 50 });
    expect(rects.map((r) => r.cells.map((c) => c.price))).toEqual([
      [1, 2, 4],
      [8, 16, 32],
    ]);
  });

  it('chooses the orientation that needs fewer listings', () => {
    // Rows are cheap/expensive (ratio 10 between rows), columns are close: split by row → 2 listings.
    const rects = partitionGrid(2, 4, grid([[1, 1.1, 1.2, 1.3], [10, 11, 12, 13]]), { maxSkus: 50, maxPriceRatio: 2, maxOptionsPerTier: 50 });
    expect(rects).toHaveLength(2);
    expect(rects.every((r) => r.rowFrom === r.rowTo)).toBe(true);
  });

  it('respects the SKU limit', () => {
    const rects = partitionGrid(3, 10, grid(Array.from({ length: 3 }, () => Array.from({ length: 10 }, () => 1))), { maxSkus: 12, maxPriceRatio: null, maxOptionsPerTier: 50 });
    for (const r of rects) expect((r.rowTo - r.rowFrom + 1) * (r.colTo - r.colFrom + 1)).toBeLessThanOrEqual(12);
    expect(rects.reduce((n, r) => n + r.cells.length, 0)).toBe(30);
    expect(rects).toHaveLength(3);
  });

  it('covers every cell exactly once and stays valid on random grids', () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
    for (let t = 0; t < 200; t++) {
      const nr = 1 + Math.floor(rand() * 5);
      const nc = 1 + Math.floor(rand() * 8);
      const rows = Array.from({ length: nr }, () => Array.from({ length: nc }, () => (rand() < 0.1 ? 0 : 1 + Math.floor(rand() * 100))));
      const limits = { maxSkus: 1 + Math.floor(rand() * 12), maxPriceRatio: 1 + rand() * 8, maxOptionsPerTier: 1 + Math.floor(rand() * 6) };
      const cells = grid(rows);
      const rects = partitionGrid(nr, nc, cells, limits);
      const seen = rects.flatMap((r) => r.cells.map((c) => c.item));
      expect(seen.sort()).toEqual(cells.map((c) => c.item).sort());
      for (const r of rects) {
        const nrr = r.rowTo - r.rowFrom + 1;
        const ncc = r.colTo - r.colFrom + 1;
        expect(nrr * ncc).toBeLessThanOrEqual(limits.maxSkus);
        expect(Math.max(nrr, ncc)).toBeLessThanOrEqual(limits.maxOptionsPerTier);
        expect(r.priceRatio).toBeLessThanOrEqual(limits.maxPriceRatio + 1e-9);
      }
    }
  });

  it('still produces valid Shopee listings if Shopee also capped options per tier at 20', () => {
    const rules = { ...CHANNEL_RULES.SHOPEE, maxOptionsPerTier: 20 };
    for (const group of ['HK-MO']) {
      const hk = products.filter((p) => p.destination === group && p.type === 'DAILY_PACK');
      const sizes = [...new Set(hk.map((p) => p.dataMb ?? Infinity))].sort((a, b) => a - b);
      const days = [...new Set(hk.map((p) => p.days))].sort((a, b) => a - b);
      const cells = hk.map((p) => ({ row: sizes.indexOf(p.dataMb ?? Infinity), col: days.indexOf(p.days), price: price(p), item: p.productCode }));
      const rects = partitionGrid(sizes.length, days.length, cells, rules);
      expect(rects.reduce((n, r) => n + r.cells.length, 0)).toBe(120);
      for (const r of rects) expect(r.colTo - r.colFrom + 1).toBeLessThanOrEqual(20);
    }
  });
});
