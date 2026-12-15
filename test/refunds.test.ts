import { beforeEach, describe, expect, it } from 'vitest';
import { usdCentsToSen } from '../src/domain/money.js';
import { mapLazadaOrder } from '../src/integrations/marketplace/lazada.js';
import { FakeProvider } from '../src/integrations/provider/fake.js';
import { mapShopeeOrder, type ShopeeOrderDetail } from '../src/integrations/marketplace/shopee.js';
import { handleMarketplacePush, syncFinance, syncMarketplaceOrder, syncMarketplaceRefund } from '../src/services/marketplace-sync.js';
import { deliverPending, deliverUnit, dispatchDueUnits, getOrderView, placeWebsiteOrder } from '../src/services/orders.js';
import { orderProfit } from '../src/services/profit.js';
import { handleProviderWebhook } from '../src/services/provider-webhook.js';
import { approveRefund, recordProviderCredit, requestRefund, requestWebsiteRefund } from '../src/services/refunds.js';
import { CN_DAILY_1GB_5D, deliverProviderEvents, makeDeps, resetDb, T0, testDb, unitsOf, variationFor, type TestDeps } from './helpers.js';

let deps: TestDeps;
beforeEach(async () => {
  await resetDb();
  deps = makeDeps();
});

async function fulfilledWebsiteOrder(orderNo: string, quantity = 1) {
  const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
  const res = await placeWebsiteOrder(deps, { orderNo, buyerEmail: 'b@example.com', paymentRef: `pay-${orderNo}`, items: [{ variationId: v.id, quantity }] });
  await dispatchDueUnits(deps);
  await deliverProviderEvents(deps);
  return { ...res, unitPriceSen: res.totalSen / quantity, costUsdCents: v.product.costUsdCents };
}

/** A paid marketplace order in the fake platform, pushed to us and fulfilled. */
async function fulfilledMarketplaceOrder(channel: 'SHOPEE' | 'LAZADA', orderNo: string, quantity: number) {
  const v = await variationFor(channel, CN_DAILY_1GB_5D);
  const unitPriceSen = 2100;
  deps.marketplaces[channel].orders.set(orderNo, {
    externalOrderNo: orderNo,
    externalStatus: channel === 'SHOPEE' ? 'READY_TO_SHIP' : 'pending',
    readyToFulfil: true,
    cancelled: false,
    placedAt: T0,
    lines: [{ sellerSku: CN_DAILY_1GB_5D, quantity, unitPriceSen }],
    raw: {},
  });
  const pushBody = channel === 'SHOPEE' ? { code: 3, shop_id: 1, timestamp: 1, data: { ordersn: orderNo, status: 'READY_TO_SHIP' } } : { message_type: 0, data: { trade_order_id: orderNo, order_status: 'pending' } };
  await push(channel, pushBody);
  await dispatchDueUnits(deps);
  await deliverProviderEvents(deps);
  const order = await testDb().order.findUniqueOrThrow({ where: { channel_externalOrderNo: { channel, externalOrderNo: orderNo } } });
  return { orderId: order.id, unitPriceSen, costUsdCents: v.product.costUsdCents };
}

async function push(channel: 'SHOPEE' | 'LAZADA', body: object) {
  const url = `https://shop.example.com/webhooks/${channel.toLowerCase()}`;
  const rawBody = JSON.stringify(body);
  return handleMarketplacePush(deps, channel, { url, rawBody, authorization: deps.marketplaces[channel].signPush(url, rawBody) });
}

async function markInUse(unitId: number, at = new Date('2026-03-03T00:00:00Z')) {
  const u = await testDb().esimUnit.findUniqueOrThrow({ where: { id: unitId } });
  await handleProviderWebhook(deps, deps.provider.orderStatusEvent(u.providerOrderNo!, 'INUSE', at));
}

const toSen = (usdCents: number) => usdCentsToSen(usdCents, 40_000);

describe('case 1: refund before activation', () => {
  it('website: unused eSIM is refunded in full at once, its QR disappears, money is booked', async () => {
    const o = await fulfilledWebsiteOrder('W-R1');
    const [unit] = await unitsOf(o.orderId);
    const res = await requestWebsiteRefund(deps, { orderNo: 'W-R1', refundRequestId: 'RR-1', unitIds: [unit!.id] });
    expect(res).toMatchObject({ status: 'APPROVED', buyerRefundSen: o.unitPriceSen });

    const view = await getOrderView(deps, o.orderId);
    expect(view.items[0]!.esims[0]).toMatchObject({ status: 'REFUNDED', qrCode: null, iccid: null });
    const ru = (await unitsOf(o.orderId))[0]!.refundUnit!;
    expect(ru.usageAtRequest).toBe('NOT_ACTIVATED');

    await recordProviderCredit(deps, ru.id, o.costUsdCents, 'full credit, never installed');
    const p = await orderProfit(testDb(), o.orderId);
    expect(p).toMatchObject({ incomeSen: 0, incomeIsEstimate: false, esimCostSen: toSen(o.costUsdCents), providerCreditSen: toSen(o.costUsdCents), profitSen: 0 });
  });

  it('refunded before it was bought: the eSIM is never purchased and nothing can be credited', async () => {
    const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    const { orderId } = await placeWebsiteOrder(deps, { orderNo: 'W-R0', buyerEmail: 'b@example.com', paymentRef: 'p', items: [{ variationId: v.id, quantity: 1 }] });
    const [unit] = await unitsOf(orderId);
    await requestWebsiteRefund(deps, { orderNo: 'W-R0', refundRequestId: 'RR-0', unitIds: [unit!.id] });
    await dispatchDueUnits(deps);
    expect(deps.provider.createCalls).toBe(0);
    const after = (await unitsOf(orderId))[0]!;
    expect(after.status).toBe('CANCELLED');
    await expect(recordProviderCredit(deps, after.refundUnit!.id, 1)).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
    expect((await orderProfit(testDb(), orderId)).profitSen).toBe(0);
  });

  it('Shopee: order cancelled after we took it → whole order refunded', async () => {
    const o = await fulfilledMarketplaceOrder('SHOPEE', 'SHP-C1', 2);
    deps.marketplaces.SHOPEE.orders.get('SHP-C1')!.externalStatus = 'CANCELLED';
    deps.marketplaces.SHOPEE.orders.get('SHP-C1')!.readyToFulfil = false;
    deps.marketplaces.SHOPEE.orders.get('SHP-C1')!.cancelled = true;
    expect(await syncMarketplaceOrder(deps, 'SHOPEE', 'SHP-C1')).toBe('CANCELLED');
    expect((await unitsOf(o.orderId)).every((u) => u.refundedAt)).toBe(true);
    // A repeated cancel push changes nothing.
    expect(await syncMarketplaceOrder(deps, 'SHOPEE', 'SHP-C1')).toBe('CANCELLED');
    expect(await testDb().refund.count()).toBe(1);
  });

  it('refund approved while order/create is in flight: the eSIM is stored when issued but never delivered', async () => {
    const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    const { orderId } = await placeWebsiteOrder(deps, { orderNo: 'W-RF', buyerEmail: 'b@example.com', paymentRef: 'p', items: [{ variationId: v.id, quantity: 1 }] });
    const [unit] = await unitsOf(orderId);
    deps.provider.beforeReply = async () => {
      const { refundId } = await requestRefund(deps, { channel: 'WEBSITE', orderId, externalRefundId: 'RR-F', unitIds: [unit!.id], buyerRefundSen: 100 });
      await approveRefund(deps, refundId);
    };
    await dispatchDueUnits(deps);
    await deliverProviderEvents(deps);
    const after = (await unitsOf(orderId))[0]!;
    expect(after.status).toBe('ISSUED'); // we did buy it
    expect(after.refundedAt).not.toBeNull();
    expect(deps.deliverer.sent).toHaveLength(0);
    // Not by the sweep, and not by a direct call either (deliverUnit is the last guard).
    expect(await deliverPending(deps)).toBe(0);
    expect(await deliverUnit(deps, after.id)).toBe(false);
    expect(deps.deliverer.sent).toHaveLength(0);
    const p = await orderProfit(testDb(), orderId);
    expect(p.esimCostSen).toBe(toSen(v.product.costUsdCents));
    expect(p.creditsPending).toBe(1); // admin still has to ask the provider
  });
});

/** Shopee get_order_detail as the platform returns it, mapped by the real mapper. */
function shopeeDetail(orderSn: string, status: string, quantity: number): ShopeeOrderDetail {
  return {
    order_sn: orderSn,
    order_status: status,
    create_time: T0.getTime() / 1000,
    item_list: [{ item_id: 11, model_id: 22, model_sku: CN_DAILY_1GB_5D, model_quantity_purchased: quantity, model_discounted_price: 21 }],
  };
}

describe('marketplace cancellations (only a final cancel refunds)', () => {
  it('Shopee IN_CANCEL (cancel requested) refunds nothing; when the seller rejects it the buyer still gets the eSIM', async () => {
    deps.marketplaces.SHOPEE.orders.set('SHP-INC', mapShopeeOrder(shopeeDetail('SHP-INC', 'READY_TO_SHIP', 2)));
    expect(await syncMarketplaceOrder(deps, 'SHOPEE', 'SHP-INC')).toBe('INGESTED');
    await dispatchDueUnits(deps);

    deps.marketplaces.SHOPEE.orders.set('SHP-INC', mapShopeeOrder(shopeeDetail('SHP-INC', 'IN_CANCEL', 2)));
    expect(await syncMarketplaceOrder(deps, 'SHOPEE', 'SHP-INC')).toBe('NOT_READY');
    expect(await testDb().refund.count()).toBe(0);

    await deliverProviderEvents(deps);
    deps.marketplaces.SHOPEE.orders.set('SHP-INC', mapShopeeOrder(shopeeDetail('SHP-INC', 'READY_TO_SHIP', 2)));
    expect(await syncMarketplaceOrder(deps, 'SHOPEE', 'SHP-INC')).toBe('ALREADY_KNOWN');
    const order = await testDb().order.findUniqueOrThrow({ where: { channel_externalOrderNo: { channel: 'SHOPEE', externalOrderNo: 'SHP-INC' } } });
    expect((await unitsOf(order.id)).map((u) => [u.status, u.refundedAt])).toEqual([
      ['ISSUED', null],
      ['ISSUED', null],
    ]);
    expect(deps.deliverer.sent).toHaveLength(2);
  });

  it('Shopee CANCELLED (final) refunds the whole order', async () => {
    deps.marketplaces.SHOPEE.orders.set('SHP-FIN', mapShopeeOrder(shopeeDetail('SHP-FIN', 'READY_TO_SHIP', 2)));
    await syncMarketplaceOrder(deps, 'SHOPEE', 'SHP-FIN');
    deps.marketplaces.SHOPEE.orders.set('SHP-FIN', mapShopeeOrder(shopeeDetail('SHP-FIN', 'CANCELLED', 2)));
    expect(await syncMarketplaceOrder(deps, 'SHOPEE', 'SHP-FIN')).toBe('CANCELLED');
    const refund = await testDb().refund.findFirstOrThrow();
    expect(refund).toMatchObject({ status: 'APPROVED', buyerRefundSen: 4200 });
  });

  it('Lazada counts as cancelled only when every item is canceled', () => {
    const order = { order_id: 7, statuses: ['canceled'], created_at: T0.toISOString() };
    const item = (id: number, status: string) => ({ order_item_id: id, sku: CN_DAILY_1GB_5D, paid_price: '21.00', status });
    expect(mapLazadaOrder(order, [item(1, 'canceled'), item(2, 'canceled')]).cancelled).toBe(true);
    const mixed = mapLazadaOrder({ ...order, statuses: ['canceled', 'pending'] }, [item(1, 'canceled'), item(2, 'pending')]);
    expect(mixed).toMatchObject({ cancelled: false, readyToFulfil: true, lines: [{ quantity: 1, unitPriceSen: 2100 }] });
    expect(mapLazadaOrder(order, []).cancelled).toBe(false);
  });

  it('a cancel whose refund was recorded but not approved (crash in between) is approved on the next sync', async () => {
    const o = await fulfilledMarketplaceOrder('SHOPEE', 'SHP-R4A', 2);
    const units = await unitsOf(o.orderId);
    await requestRefund(deps, { channel: 'SHOPEE', orderId: o.orderId, externalRefundId: 'cancel-SHP-R4A', unitIds: units.map((u) => u.id), buyerRefundSen: 4200 });
    deps.marketplaces.SHOPEE.orders.set('SHP-R4A', mapShopeeOrder(shopeeDetail('SHP-R4A', 'CANCELLED', 2)));
    expect(await syncMarketplaceOrder(deps, 'SHOPEE', 'SHP-R4A')).toBe('CANCELLED');
    expect(await testDb().refund.findFirstOrThrow({ where: { externalRefundId: 'cancel-SHP-R4A' } })).toMatchObject({ status: 'APPROVED' });
    expect((await unitsOf(o.orderId)).every((u) => u.refundedAt)).toBe(true);
  });

  it('a cancel after 1 of 3 was returned refunds only the other 2, for what they cost the buyer', async () => {
    const o = await fulfilledMarketplaceOrder('SHOPEE', 'SHP-R4B', 3);
    const [first] = await unitsOf(o.orderId);
    const { refundId } = await requestRefund(deps, { channel: 'SHOPEE', orderId: o.orderId, externalRefundId: 'RET-1', unitIds: [first!.id], buyerRefundSen: 2100 });
    await approveRefund(deps, refundId);
    deps.marketplaces.SHOPEE.orders.set('SHP-R4B', mapShopeeOrder(shopeeDetail('SHP-R4B', 'CANCELLED', 3)));
    expect(await syncMarketplaceOrder(deps, 'SHOPEE', 'SHP-R4B')).toBe('CANCELLED');
    const cancel = await testDb().refund.findFirstOrThrow({ where: { externalRefundId: 'cancel-SHP-R4B' }, include: { units: true } });
    expect(cancel).toMatchObject({ status: 'APPROVED', buyerRefundSen: 2 * o.unitPriceSen });
    expect(cancel.units).toHaveLength(2);
    expect((await unitsOf(o.orderId)).every((u) => u.refundedAt)).toBe(true);
  });
});

describe('website auto refund asks the provider first (R5)', () => {
  it('stale webhook state: the eSIM is in use at the provider but its event has not arrived → admin, not an automatic full refund', async () => {
    const o = await fulfilledWebsiteOrder('W-STALE');
    const [unit] = await unitsOf(o.orderId);
    deps.provider.orderStatusEvent(unit!.providerOrderNo!, 'INUSE', new Date('2026-03-02T00:00:00Z')); // changed at the provider, event not delivered
    const res = await requestWebsiteRefund(deps, { orderNo: 'W-STALE', refundRequestId: 'RR-STALE', unitIds: [unit!.id] });
    expect(res).toMatchObject({ status: 'REQUESTED', buyerRefundSen: 0 });
    expect((await unitsOf(o.orderId))[0]!.refundUnit!.usageAtRequest).toBe('IN_USE');
  });

  it('installed on a phone (profile downloaded) at the provider counts as used, even before eventType 4 arrives', async () => {
    const o = await fulfilledWebsiteOrder('W-PROFILE');
    const [unit] = await unitsOf(o.orderId);
    deps.provider.profileEvent(unit!.providerOrderNo!, 'Installed', new Date('2026-03-02T00:00:00Z'));
    const res = await requestWebsiteRefund(deps, { orderNo: 'W-PROFILE', refundRequestId: 'RR-PROFILE', unitIds: [unit!.id] });
    expect(res.status).toBe('REQUESTED');
  });

  it('a failed usage lookup sends the refund to an admin', async () => {
    const o = await fulfilledWebsiteOrder('W-LOOKUP-DOWN');
    const [unit] = await unitsOf(o.orderId);
    deps.provider.findOrders = async () => {
      throw new Error('order/orders 2000: service unavailable');
    };
    const res = await requestWebsiteRefund(deps, { orderNo: 'W-LOOKUP-DOWN', refundRequestId: 'RR-DOWN', unitIds: [unit!.id] });
    expect(res).toMatchObject({ status: 'REQUESTED', buyerRefundSen: 0 });
    expect((await unitsOf(o.orderId))[0]!.refundUnit!.usageAtRequest).toBe('UNKNOWN');
  });

  it('eventType 4 (profile installed) is stored, newest wins, and makes a refund need an admin without a lookup', async () => {
    const o = await fulfilledWebsiteOrder('W-EVT4');
    const [unit] = await unitsOf(o.orderId);
    const installed = deps.provider.profileEvent(unit!.providerOrderNo!, 'Installed', new Date('2026-03-02T10:00:00Z'));
    const older = deps.provider.profileEvent(unit!.providerOrderNo!, 'Released', new Date('2026-03-02T09:00:00Z'));
    expect((await handleProviderWebhook(deps, installed)).outcome).toBe('APPLIED');
    expect((await handleProviderWebhook(deps, older)).outcome).toBe('NO_CHANGE');
    expect((await unitsOf(o.orderId))[0]).toMatchObject({ profileState: 'Installed' });
    const lookups = deps.provider.findCalls;
    const res = await requestWebsiteRefund(deps, { orderNo: 'W-EVT4', refundRequestId: 'RR-EVT4', unitIds: [unit!.id] });
    expect(res.status).toBe('REQUESTED');
    expect(deps.provider.findCalls).toBe(lookups);
  });

  it('a replayed refund request returns the first decision and never re-decides it', async () => {
    const o = await fulfilledWebsiteOrder('W-RR-REPLAY');
    const [unit] = await unitsOf(o.orderId);
    deps.provider.findOrders = async () => {
      throw new Error('down');
    };
    const first = await requestWebsiteRefund(deps, { orderNo: 'W-RR-REPLAY', refundRequestId: 'RR-R', unitIds: [unit!.id] });
    expect(first.status).toBe('REQUESTED');
    deps.provider.findOrders = FakeProvider.prototype.findOrders.bind(deps.provider);
    const again = await requestWebsiteRefund(deps, { orderNo: 'W-RR-REPLAY', refundRequestId: 'RR-R', unitIds: [unit!.id] });
    expect(again).toEqual(first);
  });
});

describe('case 2: refund after a few days of use', () => {
  it('Shopee: partial buyer refund, partial provider credit, profit from the escrow', async () => {
    const o = await fulfilledMarketplaceOrder('SHOPEE', 'SHP-2', 1);
    const [unit] = await unitsOf(o.orderId);
    await markInUse(unit!.id);

    deps.marketplaces.SHOPEE.refunds.set('RET-2', { externalRefundId: 'RET-2', externalOrderNo: 'SHP-2', status: 'APPROVED', buyerRefundSen: 1000, lines: [{ sellerSku: CN_DAILY_1GB_5D, quantity: 1 }] });
    const res = await push('SHOPEE', { code: 29, data: { return_sn: 'RET-2', ordersn: 'SHP-2' } });
    expect(res).toEqual({ httpStatus: 200, result: 'APPROVED' });

    const after = (await unitsOf(o.orderId))[0]!;
    expect(after.refundUnit).toMatchObject({ buyerRefundSen: 1000, usageAtRequest: 'IN_USE', providerCreditUsdCents: null });
    expect((await getOrderView(deps, o.orderId)).items[0]!.esims[0]!.qrCode).toBeNull();

    await recordProviderCredit(deps, after.refundUnit!.id, 100, 'provider kept most of it');
    // Shopee settles: 2100 paid − 1000 refunded − 210 fees = 890 escrow.
    deps.marketplaces.SHOPEE.finance.set('SHP-2', [{ source: 'SHOPEE_ESCROW', externalRef: 'SHP-2', amountSen: 890, description: 'escrow', occurredAt: T0 }]);
    await syncFinance(deps, o.orderId);
    await syncFinance(deps, o.orderId); // re-sync updates in place
    const p = await orderProfit(testDb(), o.orderId);
    expect(p).toMatchObject({
      incomeSen: 890,
      incomeIsEstimate: false,
      buyerRefundSen: 1000,
      esimCostSen: toSen(o.costUsdCents),
      providerCreditSen: toSen(100),
      profitSen: 890 - toSen(o.costUsdCents) + toSen(100),
    });
  });

  it('website: a used eSIM waits for an admin, who sets the partial amount', async () => {
    const o = await fulfilledWebsiteOrder('W-R2');
    const [unit] = await unitsOf(o.orderId);
    await markInUse(unit!.id);
    const res = await requestWebsiteRefund(deps, { orderNo: 'W-R2', refundRequestId: 'RR-2', unitIds: [unit!.id] });
    expect(res).toMatchObject({ status: 'REQUESTED', buyerRefundSen: 0 });
    expect((await getOrderView(deps, o.orderId)).items[0]!.esims[0]!.qrCode).not.toBeNull(); // still the buyer's until approved

    await approveRefund(deps, res.refundId, { [unit!.id]: 500 });
    await expect(approveRefund(deps, res.refundId, { [unit!.id]: 99_999 })).resolves.toBeUndefined(); // already approved: no-op
    const entries = await testDb().financeEntry.findMany({ where: { orderId: o.orderId }, orderBy: { id: 'asc' } });
    expect(entries.map((e) => e.amountSen)).toEqual([o.unitPriceSen, -500]);
    const ru = (await unitsOf(o.orderId))[0]!.refundUnit!;
    await recordProviderCredit(deps, ru.id, 0, 'nothing back after use');
    const p = await orderProfit(testDb(), o.orderId);
    expect(p.profitSen).toBe(o.unitPriceSen - 500 - toSen(o.costUsdCents));
  });

  it('an admin cannot refund the buyer more than the eSIM sold for', async () => {
    const o = await fulfilledWebsiteOrder('W-R2B');
    const [unit] = await unitsOf(o.orderId);
    await markInUse(unit!.id);
    const res = await requestWebsiteRefund(deps, { orderNo: 'W-R2B', refundRequestId: 'RR-2B', unitIds: [unit!.id] });
    await expect(approveRefund(deps, res.refundId, { [unit!.id]: o.unitPriceSen + 1 })).rejects.toMatchObject({ code: 'INVALID_REFUND' });
  });
});

describe('case 3: partial refund (1 of 3 eSIMs)', () => {
  it('Lazada: the unused eSIM is refunded, the other two stay active and visible', async () => {
    const o = await fulfilledMarketplaceOrder('LAZADA', 'LZ-3', 3);
    const units = await unitsOf(o.orderId);
    await markInUse(units[0]!.id);
    await markInUse(units[1]!.id);

    deps.marketplaces.LAZADA.refunds.set('REV-3', { externalRefundId: 'REV-3', externalOrderNo: 'LZ-3', status: 'APPROVED', buyerRefundSen: o.unitPriceSen, lines: [{ sellerSku: CN_DAILY_1GB_5D, quantity: 1 }] });
    await push('LAZADA', { message_type: 10, data: { reverse_order_id: 'REV-3', trade_order_id: 'LZ-3' } });
    await push('LAZADA', { message_type: 10, data: { reverse_order_id: 'REV-3', trade_order_id: 'LZ-3' } }); // redelivered

    const after = await unitsOf(o.orderId);
    expect(after.map((u) => Boolean(u.refundedAt))).toEqual([false, false, true]);
    const esims = (await getOrderView(deps, o.orderId)).items[0]!.esims;
    expect(esims.filter((e) => e.qrCode)).toHaveLength(2);
    expect(await testDb().refund.count()).toBe(1);

    // Lazada finance rows: item credit, commission, the refund reversal.
    deps.marketplaces.LAZADA.finance.set('LZ-3', [
      { source: 'LAZADA_TRANSACTION', externalRef: 'T1', amountSen: 3 * o.unitPriceSen, description: 'Item price credit', occurredAt: T0 },
      { source: 'LAZADA_TRANSACTION', externalRef: 'T2', amountSen: -400, description: 'Commission', occurredAt: T0 },
      { source: 'LAZADA_TRANSACTION', externalRef: 'T3', amountSen: -o.unitPriceSen, description: 'Reversal item price', occurredAt: T0 },
    ]);
    await syncFinance(deps, o.orderId);
    await recordProviderCredit(deps, after[2]!.refundUnit!.id, o.costUsdCents);
    const p = await orderProfit(testDb(), o.orderId);
    expect(p).toMatchObject({ incomeSen: 2 * o.unitPriceSen - 400, esimsBought: 3, esimsRefunded: 1 });
    expect(p.profitSen).toBe(2 * o.unitPriceSen - 400 - 3 * toSen(o.costUsdCents) + toSen(o.costUsdCents));
  });

  it('website: refunding one of three keeps the others deliverable', async () => {
    const o = await fulfilledWebsiteOrder('W-R3', 3);
    const units = await unitsOf(o.orderId);
    await requestWebsiteRefund(deps, { orderNo: 'W-R3', refundRequestId: 'RR-3', unitIds: [units[1]!.id] });
    const view = (await getOrderView(deps, o.orderId)).items[0]!.esims;
    expect(view.map((e) => e.status)).toEqual(['ISSUED', 'REFUNDED', 'ISSUED']);
    expect(view.map((e) => Boolean(e.qrCode))).toEqual([true, false, true]);
  });
});

describe('refund safety', () => {
  it('a refund request is idempotent on its external id, and an eSIM can be refunded only once', async () => {
    const o = await fulfilledWebsiteOrder('W-RS', 2);
    const [a, b] = await unitsOf(o.orderId);
    const first = await requestRefund(deps, { channel: 'WEBSITE', orderId: o.orderId, externalRefundId: 'X1', unitIds: [a!.id], buyerRefundSen: 10 });
    const again = await requestRefund(deps, { channel: 'WEBSITE', orderId: o.orderId, externalRefundId: 'X1', unitIds: [a!.id], buyerRefundSen: 10 });
    expect(again).toEqual({ refundId: first.refundId, created: false });
    await expect(requestRefund(deps, { channel: 'WEBSITE', orderId: o.orderId, externalRefundId: 'X2', unitIds: [a!.id, b!.id], buyerRefundSen: 10 })).rejects.toMatchObject({ code: 'ALREADY_REFUNDED' });
    await expect(requestRefund(deps, { channel: 'WEBSITE', orderId: o.orderId, externalRefundId: 'X3', unitIds: [b!.id], buyerRefundSen: o.unitPriceSen + 1 })).rejects.toMatchObject({ code: 'REFUND_TOO_LARGE' });
  });

  it('approving twice books the website refund once', async () => {
    const o = await fulfilledWebsiteOrder('W-RA');
    const [u] = await unitsOf(o.orderId);
    const { refundId } = await requestRefund(deps, { channel: 'WEBSITE', orderId: o.orderId, externalRefundId: 'A1', unitIds: [u!.id], buyerRefundSen: 300 });
    await Promise.all([approveRefund(deps, refundId), approveRefund(deps, refundId)]);
    expect(await testDb().financeEntry.count({ where: { source: 'WEBSITE_REFUND' } })).toBe(1);
  });

  it('a marketplace refund for an order we never received is reported, not invented', async () => {
    deps.marketplaces.SHOPEE.refunds.set('RET-X', { externalRefundId: 'RET-X', externalOrderNo: 'NOPE', status: 'APPROVED', buyerRefundSen: 1, lines: [] });
    await expect(syncMarketplaceRefund(deps, 'SHOPEE', 'RET-X', 'NOPE')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('provider credit cannot exceed what the eSIM cost', async () => {
    const o = await fulfilledWebsiteOrder('W-PC');
    const [u] = await unitsOf(o.orderId);
    await requestWebsiteRefund(deps, { orderNo: 'W-PC', refundRequestId: 'PC', unitIds: [u!.id] });
    const ru = (await unitsOf(o.orderId))[0]!.refundUnit!;
    await expect(recordProviderCredit(deps, ru.id, o.costUsdCents + 1)).rejects.toMatchObject({ code: 'INVALID_AMOUNT' });
  });
});
