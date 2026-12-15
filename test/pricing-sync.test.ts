import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_FACTORS, defaultPriceSen } from '../src/domain/money.js';
import { factorsFor } from '../src/services/catalogue.js';
import { handleMarketplacePush, pollMarketplace, syncMarketplaceOrder } from '../src/services/marketplace-sync.js';
import { dispatchDueUnits, placeWebsiteOrder } from '../src/services/orders.js';
import { effectivePriceSen, runPriceSync, setChannelFactors, setVariationPrice } from '../src/services/pricing.js';
import { myDay, profitReport } from '../src/services/profit.js';
import { CN_DAILY_1GB_5D, deliverProviderEvents, makeDeps, resetDb, T0, testDb, TH_DATA_10GB_7D, unitsOf, variationFor, type TestDeps } from './helpers.js';

let deps: TestDeps;
beforeEach(async () => {
  await resetDb();
  deps = makeDeps();
});

describe('admin pricing', () => {
  it('an override is checked against cost and pushed to the marketplace once, with the latest price', async () => {
    const v = await variationFor('SHOPEE', CN_DAILY_1GB_5D);
    const base = defaultPriceSen(v.product.costUsdCents, DEFAULT_FACTORS);
    await expect(setVariationPrice(deps, v.id, 1)).rejects.toMatchObject({ code: 'BELOW_COST' });
    await setVariationPrice(deps, v.id, base + 100);
    await setVariationPrice(deps, v.id, base + 200);
    expect(await testDb().priceSyncTask.count({ where: { status: 'PENDING' } })).toBe(2);

    expect(await runPriceSync(deps)).toEqual({ pushed: 1, failed: 0 });
    expect(deps.marketplaces.SHOPEE.priceUpdates).toEqual([{ sellerSku: CN_DAILY_1GB_5D, priceSen: base + 200 }]);
    expect(await testDb().priceSyncTask.count({ where: { status: 'PENDING' } })).toBe(0);
  });

  it('refuses a Shopee price that would stretch the listing past 7× its cheapest variation', async () => {
    const v = await variationFor('SHOPEE', CN_DAILY_1GB_5D);
    const listing = await testDb().listing.findUniqueOrThrow({ where: { id: v.listingId }, include: { variations: { include: { product: true } } } });
    const prices = listing.variations.map((x) => effectivePriceSen(x, DEFAULT_FACTORS));
    const cheapest = Math.min(...prices);
    const other = listing.variations.find((x) => effectivePriceSen(x, DEFAULT_FACTORS) > cheapest)!;
    await expect(setVariationPrice(deps, other.id, cheapest * 7 + 1)).rejects.toMatchObject({ code: 'LISTING_RULES_BROKEN' });
    await expect(setVariationPrice(deps, other.id, cheapest * 7)).resolves.toBeDefined();
  });

  it('Lazada has no price-range rule, so the same price is accepted there', async () => {
    const v = await variationFor('LAZADA', CN_DAILY_1GB_5D);
    const listing = await testDb().listing.findUniqueOrThrow({ where: { id: v.listingId }, include: { variations: { include: { product: true } } } });
    const cheapest = Math.min(...listing.variations.map((x) => effectivePriceSen(x, DEFAULT_FACTORS)));
    await expect(setVariationPrice(deps, v.id, cheapest * 20)).resolves.toEqual({ priceSen: cheapest * 20 });
  });

  it('website price changes are not queued for any marketplace', async () => {
    const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    await setVariationPrice(deps, v.id, 5000);
    expect(await testDb().priceSyncTask.count()).toBe(0);
  });

  it('a failed push backs off and succeeds on a later run', async () => {
    const v = await variationFor('LAZADA', TH_DATA_10GB_7D);
    const base = defaultPriceSen(v.product.costUsdCents, DEFAULT_FACTORS);
    await setVariationPrice(deps, v.id, base + 40);
    await setVariationPrice(deps, v.id, base + 50);
    deps.marketplaces.LAZADA.failPriceUpdates = 1;
    expect(await runPriceSync(deps)).toEqual({ pushed: 0, failed: 1 }); // one call for both queued edits
    expect(await runPriceSync(deps)).toEqual({ pushed: 0, failed: 0 }); // backing off: nothing due yet
    deps.clock.advance(2 * 60_000);
    expect(await runPriceSync(deps)).toEqual({ pushed: 1, failed: 0 });
    expect(deps.marketplaces.LAZADA.priceUpdates).toEqual([{ sellerSku: TH_DATA_10GB_7D, priceSen: base + 50 }]);
  });

  it('changing markup / FX reprices every non-overridden variation and queues them', async () => {
    const pinned = await variationFor('SHOPEE', CN_DAILY_1GB_5D);
    const pinnedPrice = defaultPriceSen(pinned.product.costUsdCents, DEFAULT_FACTORS) + 10;
    await setVariationPrice(deps, pinned.id, pinnedPrice);
    const total = await testDb().variation.count({ where: { channel: 'SHOPEE' } });
    const { queued } = await setChannelFactors(deps, 'SHOPEE', { markupE4: 16_000, usdMyrE4: 42_000 });
    expect(queued).toBe(total - 1);
    expect(await factorsFor(testDb(), 'SHOPEE')).toEqual({ markupE4: 16_000, usdMyrE4: 42_000 });
    expect(await factorsFor(testDb(), 'LAZADA')).toEqual(DEFAULT_FACTORS); // per channel
    expect((await variationFor('SHOPEE', CN_DAILY_1GB_5D)).priceOverrideSen).toBe(pinnedPrice);
    await expect(setChannelFactors(deps, 'SHOPEE', { markupE4: 0, usdMyrE4: 40_000 })).rejects.toMatchObject({ code: 'INVALID_RATE' });
  });

  it('new orders snapshot the FX rate in force when they arrive', async () => {
    await setChannelFactors(deps, 'WEBSITE', { markupE4: 15_000, usdMyrE4: 45_000 });
    const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    const { orderId } = await placeWebsiteOrder(deps, { orderNo: 'FX-1', buyerEmail: 'b@example.com', paymentRef: 'p', items: [{ variationId: v.id, quantity: 1 }] });
    const [u] = await unitsOf(orderId);
    expect(u).toMatchObject({ usdMyrE4: 45_000, costUsdCents: v.product.costUsdCents });
  });
});

function shopeeOrder(orderNo: string, status: string, sku = CN_DAILY_1GB_5D) {
  deps.marketplaces.SHOPEE.orders.set(orderNo, {
    externalOrderNo: orderNo,
    externalStatus: status,
    readyToFulfil: !['UNPAID', 'CANCELLED', 'IN_CANCEL'].includes(status),
    cancelled: status === 'CANCELLED',
    placedAt: T0,
    lines: [{ sellerSku: sku, quantity: 1, unitPriceSen: 2000 }],
    raw: {},
  });
}

async function shopeePush(body: object, sign = true) {
  const url = 'https://shop.example.com/webhooks/shopee';
  const rawBody = JSON.stringify(body);
  return handleMarketplacePush(deps, 'SHOPEE', { url, rawBody, ...(sign ? { authorization: deps.marketplaces.SHOPEE.signPush(url, rawBody) } : {}) });
}

describe('marketplace orders', () => {
  it('an unpaid order is not bought until it is paid', async () => {
    shopeeOrder('S-1', 'UNPAID');
    expect(await shopeePush({ code: 3, data: { ordersn: 'S-1', status: 'UNPAID' } })).toEqual({ httpStatus: 200, result: 'NOT_READY' });
    expect(await testDb().order.count()).toBe(0);
    shopeeOrder('S-1', 'READY_TO_SHIP');
    expect((await shopeePush({ code: 3, data: { ordersn: 'S-1', status: 'READY_TO_SHIP' } })).result).toBe('INGESTED');
  });

  it('push, a redelivered push and polling together still buy one eSIM', async () => {
    shopeeOrder('S-2', 'READY_TO_SHIP');
    await Promise.all([shopeePush({ code: 3, data: { ordersn: 'S-2' } }), shopeePush({ code: 3, data: { ordersn: 'S-2' } })]);
    const counts = await pollMarketplace(deps, 'SHOPEE', T0, new Date(T0.getTime() + 60_000));
    expect(counts.ALREADY_KNOWN).toBe(1);
    await dispatchDueUnits(deps);
    await deliverProviderEvents(deps);
    expect(await testDb().order.count()).toBe(1);
    expect(deps.provider.createCalls).toBe(1);
    expect(deps.deliverer.sent).toHaveLength(1);
  });

  it('rejects a push with a missing or wrong signature before reading it', async () => {
    shopeeOrder('S-3', 'READY_TO_SHIP');
    expect(await shopeePush({ code: 3, data: { ordersn: 'S-3' } }, false)).toEqual({ httpStatus: 401, result: 'BAD_SIGNATURE' });
    const url = 'https://shop.example.com/webhooks/shopee';
    const signed = deps.marketplaces.SHOPEE.signPush(url, '{"code":3,"data":{"ordersn":"S-3"}}');
    const res = await handleMarketplacePush(deps, 'SHOPEE', { url, rawBody: '{"code":3,"data":{"ordersn":"S-X"}}', authorization: signed });
    expect(res.httpStatus).toBe(401);
    expect(await testDb().order.count()).toBe(0);
  });

  it('an order for a SKU we do not sell is refused, and one bad order does not stop polling', async () => {
    shopeeOrder('S-BAD', 'READY_TO_SHIP', 'NOT-A-PRODUCT');
    shopeeOrder('S-OK', 'READY_TO_SHIP');
    await expect(syncMarketplaceOrder(deps, 'SHOPEE', 'S-BAD')).rejects.toMatchObject({ code: 'UNKNOWN_SKU' });
    const counts = await pollMarketplace(deps, 'SHOPEE', T0, T0);
    expect(counts).toMatchObject({ ERROR: 1, INGESTED: 1 });
  });

  it('acknowledges pushes it does not handle', async () => {
    expect(await shopeePush({ code: 99, data: {} })).toEqual({ httpStatus: 200, result: 'IGNORED' });
  });
});

describe('profit report', () => {
  it('buckets orders by Malaysian calendar day (UTC+8)', async () => {
    expect(myDay(new Date('2026-03-01T15:59:59Z'))).toBe('2026-03-01');
    expect(myDay(new Date('2026-03-01T16:00:00Z'))).toBe('2026-03-02');

    const cn = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    const th = await variationFor('WEBSITE', TH_DATA_10GB_7D);
    deps.clock.t = Date.parse('2026-03-01T15:59:59Z');
    await placeWebsiteOrder(deps, { orderNo: 'D1', buyerEmail: 'b@example.com', paymentRef: 'p1', items: [{ variationId: cn.id, quantity: 2 }] });
    deps.clock.t = Date.parse('2026-03-01T16:00:00Z');
    await placeWebsiteOrder(deps, { orderNo: 'D2', buyerEmail: 'b@example.com', paymentRef: 'p2', items: [{ variationId: cn.id, quantity: 1 }, { variationId: th.id, quantity: 1 }] });
    await dispatchDueUnits(deps);
    await deliverProviderEvents(deps);

    const rows = await profitReport(testDb(), new Date('2026-02-28T16:00:00Z'), new Date('2026-03-02T16:00:00Z'));
    expect(rows.map((r) => [r.day, r.channel, r.destination, r.orders, r.esimsSold])).toEqual([
      ['2026-03-01', 'WEBSITE', 'CN', 1, 2],
      ['2026-03-02', 'WEBSITE', 'CN', 1, 1],
      ['2026-03-02', 'WEBSITE', 'TH', 1, 1],
    ]);
    const cnPrice = defaultPriceSen(cn.product.costUsdCents, DEFAULT_FACTORS);
    const thPrice = defaultPriceSen(th.product.costUsdCents, DEFAULT_FACTORS);
    expect(rows[0]).toMatchObject({ incomeSen: 2 * cnPrice, esimCostSen: 2 * cn.product.costUsdCents * 4, refundRate: 0 });
    // An order split across destinations: income by line value, totals still add up.
    expect(rows[1]!.incomeSen + rows[2]!.incomeSen).toBe(cnPrice + thPrice);
    for (const r of rows) expect(r.profitSen).toBe(r.incomeSen - r.esimCostSen + r.providerCreditSen);
  });
});
