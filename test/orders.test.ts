import { beforeEach, describe, expect, it } from 'vitest';
import { dispatchDueUnits, dispatchUnit, getOrderView, ingestOrder, MAX_CALLS, placeWebsiteOrder, retryFailedUnit } from '../src/services/orders.js';
import { handleProviderWebhook, PROVIDER_ACK } from '../src/services/provider-webhook.js';
import { CN_DAILY_1GB_5D, deliverProviderEvents, makeDeps, resetDb, TH_DATA_10GB_7D, testDb, unitsOf, variationFor, type TestDeps } from './helpers.js';

let deps: TestDeps;
beforeEach(async () => {
  await resetDb();
  deps = makeDeps();
});

async function websiteOrder(orderNo: string, quantity = 1, productCode = CN_DAILY_1GB_5D) {
  const v = await variationFor('WEBSITE', productCode);
  return placeWebsiteOrder(deps, { orderNo, buyerEmail: 'buyer@example.com', paymentRef: `pay-${orderNo}`, items: [{ variationId: v.id, quantity }] });
}

describe('happy path', () => {
  it('buys one eSIM per unit and stores each QR against its own unit', async () => {
    const thai = await variationFor('WEBSITE', TH_DATA_10GB_7D);
    const cn = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    const { orderId } = await placeWebsiteOrder(deps, {
      orderNo: 'W-1',
      buyerEmail: 'buyer@example.com',
      paymentRef: 'pay-1',
      items: [
        { variationId: cn.id, quantity: 3 },
        { variationId: thai.id, quantity: 1 },
      ],
    });
    expect((await unitsOf(orderId)).map((u) => u.status)).toEqual(['PENDING', 'PENDING', 'PENDING', 'PENDING']);

    await dispatchDueUnits(deps);
    expect(deps.provider.createCalls).toBe(4);
    const results = await deliverProviderEvents(deps);
    expect(results.every((r) => r.httpStatus === 200 && r.reply.code === '0000')).toBe(true);

    const units = await unitsOf(orderId);
    expect(units.every((u) => u.status === 'ISSUED' && u.qrCode?.startsWith('LPA:1$') && u.deliveredAt)).toBe(true);
    expect(new Set(units.map((u) => u.qrCode)).size).toBe(4);
    expect(new Set(units.map((u) => u.idempotencyKey)).size).toBe(4);
    expect(deps.deliverer.sent).toHaveLength(4);
    expect(deps.provider.esimsIssued).toBe(4);
  });

  it('prices website orders from the catalogue and records the payment as income', async () => {
    const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    const res = await websiteOrder('W-2', 2);
    expect(res.totalSen).toBe(2 * Math.round(v.product.costUsdCents * 6)); // ×1.5 ×4.00
    const entries = await testDb().financeEntry.findMany({ where: { orderId: res.orderId } });
    expect(entries).toMatchObject([{ source: 'WEBSITE_PAYMENT', amountSen: res.totalSen }]);
  });
});

describe('duplicate orders', () => {
  it('the same order twice creates one order and buys once', async () => {
    const a = await websiteOrder('W-DUP', 2);
    const b = await websiteOrder('W-DUP', 2);
    expect(b).toMatchObject({ orderId: a.orderId, created: false });
    await dispatchDueUnits(deps);
    await dispatchDueUnits(deps);
    expect(deps.provider.createCalls).toBe(2);
    expect(await testDb().esimUnit.count()).toBe(2);
  });

  it('concurrent copies of the same order still create it once', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => websiteOrder('W-RACE', 3)));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.orderId)).size).toBe(1);
    expect(await testDb().order.count()).toBe(1);
    expect(await testDb().esimUnit.count()).toBe(3);
  });

  it('two dispatchers racing on the same units never call the provider twice per unit', async () => {
    const { orderId } = await websiteOrder('W-DISPATCH', 2);
    // Hold every create call open so both workers are inside dispatch at the same time.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    deps.provider.beforeReply = () => gate;
    const workers = Promise.all([dispatchDueUnits(deps), dispatchDueUnits(deps)]);
    await new Promise((r) => setTimeout(r, 50));
    release();
    await workers;
    expect(deps.provider.createCalls).toBe(2);
    expect((await unitsOf(orderId)).every((u) => u.status === 'SUBMITTED' && u.calls === 1)).toBe(true);
  });
});

describe('provider webhook idempotency', () => {
  it('a redelivered success event delivers the eSIM once', async () => {
    const { orderId } = await websiteOrder('W-WH');
    await dispatchDueUnits(deps);
    const [event] = deps.provider.takeEvents();
    const first = await handleProviderWebhook(deps, event!);
    const again = await handleProviderWebhook(deps, event!);
    const concurrent = await Promise.all([handleProviderWebhook(deps, event!), handleProviderWebhook(deps, event!)]);
    expect(first.outcome).toBe('APPLIED');
    expect(again).toMatchObject({ httpStatus: 200, reply: PROVIDER_ACK, outcome: 'DUPLICATE' });
    expect(concurrent.every((r) => r.outcome === 'DUPLICATE')).toBe(true);
    expect(deps.deliverer.sent).toHaveLength(1);
    expect(await testDb().providerEvent.count()).toBe(1);
    expect((await unitsOf(orderId))[0]!.status).toBe('ISSUED');
  });

  it('a re-signed copy (new timestamp) is still recognised as the same event', async () => {
    await websiteOrder('W-WH2');
    await dispatchDueUnits(deps);
    const [event] = deps.provider.takeEvents();
    await handleProviderWebhook(deps, event!);
    const { signProviderPayload } = await import('../src/integrations/provider/signature.js');
    const { sign: _old, ...rest } = event!;
    const later = { ...rest, timestamp: '2026-03-01T03:00:00Z' };
    const res = await handleProviderWebhook(deps, { ...later, sign: signProviderPayload(later, 'test-webhook-secret') });
    expect(res.outcome).toBe('DUPLICATE');
    expect(deps.deliverer.sent).toHaveLength(1);
  });

  it('a second, different success event never replaces the eSIM the buyer already has', async () => {
    const { orderId } = await websiteOrder('W-WH3');
    await dispatchDueUnits(deps);
    const [event] = deps.provider.takeEvents();
    await handleProviderWebhook(deps, event!);
    const issued = (await unitsOf(orderId))[0]!;
    const { signProviderPayload } = await import('../src/integrations/provider/signature.js');
    const { sign: _old, ...rest } = event!;
    const data = rest['data'] as { orderInfo: Record<string, unknown> };
    const other = { ...rest, data: { ...data, orderInfo: { ...data.orderInfo, iccid: '8997000000000000999', qrCode: 'LPA:1$other$OTHER' } } };
    const res = await handleProviderWebhook(deps, { ...other, sign: signProviderPayload(other, 'test-webhook-secret') });
    expect(res.outcome).toBe('NO_CHANGE');
    const after = (await unitsOf(orderId))[0]!;
    expect({ iccid: after.iccid, qrCode: after.qrCode, issuedAt: after.issuedAt }).toEqual({ iccid: issued.iccid, qrCode: issued.qrCode, issuedAt: issued.issuedAt });
    expect(deps.deliverer.sent).toHaveLength(1);
  });

  it('the webhook can arrive before order/create replies', async () => {
    const { orderId } = await websiteOrder('W-EARLY');
    deps.provider.beforeReply = async () => {
      await deliverProviderEvents(deps); // eSIM issued while our create call is still open
    };
    await dispatchDueUnits(deps);
    const [unit] = await unitsOf(orderId);
    expect(unit!.status).toBe('ISSUED'); // not downgraded to SUBMITTED by the late reply
    expect(unit!.providerOrderNo).toMatch(/^PV/);
    expect(deps.deliverer.sent).toHaveLength(1);
  });

  it('rejects a bad signature and changes nothing', async () => {
    const { orderId } = await websiteOrder('W-SIG');
    await dispatchDueUnits(deps);
    const [event] = deps.provider.takeEvents();
    const tampered = { ...event!, data: { ...(event!['data'] as object), idempotencyKey: 'x' } };
    const res = await handleProviderWebhook(deps, tampered);
    expect(res.httpStatus).toBe(401);
    expect((await unitsOf(orderId))[0]!.status).toBe('SUBMITTED');
    expect(await testDb().providerEvent.count()).toBe(0);
  });

  it('acknowledges events for unknown orders (and records them)', async () => {
    await websiteOrder('W-UNK');
    await dispatchDueUnits(deps);
    await testDb().esimUnit.updateMany({ data: { idempotencyKey: 'other', channelOrderNo: 'other' } });
    const [res] = await deliverProviderEvents(deps);
    expect(res).toMatchObject({ httpStatus: 200, reply: PROVIDER_ACK, outcome: 'UNMATCHED' });
  });

  it('keeps the newest order status when status events arrive out of order', async () => {
    const { orderId } = await websiteOrder('W-ORDER');
    await dispatchDueUnits(deps);
    await deliverProviderEvents(deps);
    const orderNo = (await unitsOf(orderId))[0]!.providerOrderNo!;
    const newer = deps.provider.orderStatusEvent(orderNo, 'INUSE', new Date('2026-03-02T00:00:00Z'));
    const older = deps.provider.orderStatusEvent(orderNo, 'ACTIVATED', new Date('2026-03-01T12:00:00Z'));
    await handleProviderWebhook(deps, newer);
    const res = await handleProviderWebhook(deps, older);
    expect(res.outcome).toBe('NO_CHANGE');
    expect((await unitsOf(orderId))[0]!.providerOrderStatus).toBe('INUSE');
  });
});

describe('provider failures', () => {
  it('a lost reply is retried with the same key and buys one eSIM', async () => {
    const { orderId } = await websiteOrder('W-LOST');
    deps.provider.next({ kind: 'LOST_REPLY' });
    expect(await dispatchUnit(deps, (await unitsOf(orderId))[0]!.id)).toBe('RETRY_LATER');
    let [unit] = await unitsOf(orderId);
    expect(unit!.status).toBe('PENDING');

    // Not due yet: nothing happens.
    await dispatchDueUnits(deps);
    expect(deps.provider.createCalls).toBe(1);

    deps.clock.advance(60_000);
    await dispatchDueUnits(deps);
    expect(deps.provider.createCalls).toBe(2);
    expect(deps.provider.ordersByKey.size).toBe(1); // same key both times
    await deliverProviderEvents(deps);
    [unit] = await unitsOf(orderId);
    expect(unit!.status).toBe('ISSUED');
    expect(deps.provider.esimsIssued).toBe(1);
    expect(deps.deliverer.sent).toHaveLength(1);
  });

  it('an issue failure (eventType 1 with code 5044) marks the unit FAILED; an admin retry uses a new key', async () => {
    const { orderId } = await websiteOrder('W-FAIL');
    deps.provider.next({ kind: 'ISSUE_FAILS', code: '5044' });
    await dispatchDueUnits(deps);
    await deliverProviderEvents(deps);
    let [unit] = await unitsOf(orderId);
    expect(unit).toMatchObject({ status: 'FAILED', failureCode: '5044', qrCode: null });
    const oldKey = unit!.idempotencyKey;

    expect(await retryFailedUnit(deps, unit!.id)).toBe('RETRY_QUEUED');
    await dispatchDueUnits(deps);
    await deliverProviderEvents(deps);
    [unit] = await unitsOf(orderId);
    expect(unit!.idempotencyKey).not.toBe(oldKey);
    expect(unit).toMatchObject({ status: 'ISSUED', attempt: 2 });
    expect(unit!.channelOrderNo).toMatch(/-2$/);
    expect(deps.provider.esimsIssued).toBe(1);
  });

  it('a synchronous business error (4013 not on sale) fails at once, without retries', async () => {
    const { orderId } = await websiteOrder('W-4013');
    deps.provider.next({ kind: 'REJECT', subCode: '4013' });
    await dispatchDueUnits(deps);
    deps.clock.advance(3_600_000);
    await dispatchDueUnits(deps);
    expect(deps.provider.createCalls).toBe(1);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'FAILED', failureCode: '4013' });
  });

  it('after MAX_CALLS unreachable attempts it asks the provider instead of retrying blind', async () => {
    const { orderId } = await websiteOrder('W-DOWN');
    deps.provider.next(...Array.from({ length: MAX_CALLS }, () => ({ kind: 'UNREACHABLE' as const })));
    for (let i = 0; i < MAX_CALLS; i++) {
      await dispatchDueUnits(deps);
      deps.clock.advance(15 * 60_000);
    }
    expect(deps.provider.createCalls).toBe(MAX_CALLS);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'FAILED', failureCode: 'OUTCOME_UNKNOWN' });
  });

  it('a late success after OUTCOME_UNKNOWN is still recorded (we own that eSIM)', async () => {
    const { orderId } = await websiteOrder('W-LATE');
    deps.provider.next(...Array.from({ length: MAX_CALLS - 1 }, () => ({ kind: 'UNREACHABLE' as const })), { kind: 'LOST_REPLY' });
    for (let i = 0; i < MAX_CALLS; i++) {
      await dispatchDueUnits(deps);
      deps.clock.advance(15 * 60_000);
    }
    // The last call did reach the provider, so the lookup finds it.
    expect((await unitsOf(orderId))[0]!.status).toBe('SUBMITTED');
    await deliverProviderEvents(deps);
    expect((await unitsOf(orderId))[0]!.status).toBe('ISSUED');
    expect(deps.provider.esimsIssued).toBe(1);
  });

  it('a unit left SUBMITTING by a crash is picked up again with the same key', async () => {
    const { orderId } = await websiteOrder('W-CRASH');
    const [u] = await unitsOf(orderId);
    await testDb().esimUnit.update({ where: { id: u!.id }, data: { status: 'SUBMITTING', calls: 1 } });
    deps.clock.advance(10 * 60_000);
    // updatedAt is set by Prisma to the real time; push it into the past for the sweep.
    await testDb().$executeRawUnsafe(`UPDATE EsimUnit SET updatedAt = 0 WHERE id = ${u!.id}`);
    await dispatchDueUnits(deps);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'SUBMITTED', idempotencyKey: u!.idempotencyKey });
  });
});

describe('order view', () => {
  it('shows QR codes only for issued eSIMs', async () => {
    const { orderId } = await websiteOrder('W-VIEW', 2);
    deps.provider.next({ kind: 'ISSUE_FAILS', code: '5044' });
    await dispatchDueUnits(deps);
    await deliverProviderEvents(deps);
    const view = await getOrderView(deps, orderId);
    const esims = view.items[0]!.esims;
    expect(esims.filter((e) => e.qrCode)).toHaveLength(1);
    expect(esims.find((e) => e.status === 'FAILED')!.qrCode).toBeNull();
  });

  it('rejects lines for another channel', async () => {
    const shopee = await variationFor('SHOPEE', CN_DAILY_1GB_5D);
    await expect(
      ingestOrder(deps, { channel: 'WEBSITE', externalOrderNo: 'W-X', placedAt: deps.now(), lines: [{ variationId: shopee.id, quantity: 1, unitPriceSen: 100 }] }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_VARIATION' });
  });
});
