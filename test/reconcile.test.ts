import { beforeEach, describe, expect, it } from 'vitest';
import { usdCentsToSen } from '../src/domain/money.js';
import { signProviderPayload } from '../src/integrations/provider/signature.js';
import { errorSummary } from '../src/services/deps.js';
import {
  deliverPending,
  dispatchDueUnits,
  dispatchUnit,
  GIVE_UP_AFTER_MS,
  MAX_CALLS,
  placeWebsiteOrder,
  RECONCILE_AFTER_MS,
  reconcileSubmitted,
  retryFailedUnit,
  STUCK_AFTER_MS,
} from '../src/services/orders.js';
import { orderProfit, splitByWeight } from '../src/services/profit.js';
import { handleProviderWebhook } from '../src/services/provider-webhook.js';
import { approveRefund, recordProviderCredit, requestWebsiteRefund } from '../src/services/refunds.js';
import { CN_DAILY_1GB_5D, deliverProviderEvents, makeDeps, resetDb, testDb, unitsOf, variationFor, type TestDeps } from './helpers.js';

let deps: TestDeps;
beforeEach(async () => {
  await resetDb();
  deps = makeDeps();
});

async function websiteOrder(orderNo: string, quantity = 1) {
  const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
  return placeWebsiteOrder(deps, { orderNo, buyerEmail: 'buyer@example.com', paymentRef: `pay-${orderNo}`, items: [{ variationId: v.id, quantity }] });
}

/** Runs the dispatcher MAX_CALLS times, far enough apart for every backoff. */
async function exhaustCalls() {
  for (let i = 0; i < MAX_CALLS; i++) {
    await dispatchDueUnits(deps);
    deps.clock.advance(15 * 60_000);
  }
}

/**
 * Puts a unit in FAILED / OUTCOME_UNKNOWN although the provider DID take its order: the last call's
 * reply is lost and the one lookup afterwards hits a stale replica. Its webhook is held back.
 */
async function unknownButBought(orderNo: string, failCode?: string) {
  const { orderId } = await websiteOrder(orderNo);
  deps.provider.next(...Array.from({ length: MAX_CALLS - 1 }, () => ({ kind: 'UNREACHABLE' as const })), { kind: 'LOST_REPLY', ...(failCode ? { failCode } : {}) });
  deps.provider.staleLookups = 1;
  await exhaustCalls();
  const held = deps.provider.takeEvents();
  const [unit] = await unitsOf(orderId);
  expect(unit).toMatchObject({ status: 'FAILED', failureCode: 'OUTCOME_UNKNOWN' });
  return { orderId, unit: unit!, held };
}

describe('definite refusals vs unknown outcomes (R6)', () => {
  it('8 balance refusals (4010) end FAILED with that code and are not costed', async () => {
    const { orderId } = await websiteOrder('W-4010');
    deps.provider.next(...Array.from({ length: MAX_CALLS }, () => ({ kind: 'ENVELOPE' as const, code: '5000', subCode: '4010' })));
    await exhaustCalls();
    const [u] = await unitsOf(orderId);
    expect(u).toMatchObject({ status: 'FAILED', failureCode: '4010', unknownCalls: 0 });
    expect(u!.lastError).toContain('nothing bought');
    expect(await orderProfit(testDb(), orderId)).toMatchObject({ esimsBought: 0, esimCostSen: 0 });
  });

  it('one unknown call among the refusals keeps it OUTCOME_UNKNOWN (and costed)', async () => {
    const { orderId } = await websiteOrder('W-4010-MIX');
    deps.provider.next({ kind: 'UNREACHABLE' }, ...Array.from({ length: MAX_CALLS - 1 }, () => ({ kind: 'ENVELOPE' as const, code: '5000', subCode: '4010' })));
    await exhaustCalls();
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'FAILED', failureCode: 'OUTCOME_UNKNOWN', unknownCalls: 1 });
    expect((await orderProfit(testDb(), orderId)).esimsBought).toBe(1);
  });

  it('a failure webhook settles an OUTCOME_UNKNOWN unit as a definite failure (no longer costed)', async () => {
    const { orderId, held } = await unknownButBought('W-UNK-FAIL', '5044');
    expect((await orderProfit(testDb(), orderId)).esimsBought).toBe(1);
    for (const e of held) await handleProviderWebhook(deps, e);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'FAILED', failureCode: '5044' });
    expect((await orderProfit(testDb(), orderId)).esimsBought).toBe(0);
  });

  it('a lookup that finds only a cancelled (ABANDON) order fails the unit instead of waiting on it', async () => {
    const { orderId } = await websiteOrder('W-ABANDON');
    deps.provider.next(...Array.from({ length: MAX_CALLS - 1 }, () => ({ kind: 'UNREACHABLE' as const })), { kind: 'LOST_REPLY', failCode: '5044' });
    await exhaustCalls();
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'FAILED', failureCode: 'ABANDON' });
  });

  it('a late success after OUTCOME_UNKNOWN (stale lookup) is still recorded and delivered', async () => {
    const { orderId, held } = await unknownButBought('W-LATE-OK');
    for (const e of held) await handleProviderWebhook(deps, e);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'ISSUED', failureCode: null });
    expect(deps.deliverer.sent).toHaveLength(1);
  });
});

describe('admin retry keeps old attempts reachable (R2)', () => {
  it('refuses to buy again after OUTCOME_UNKNOWN unless the admin confirms nothing was bought', async () => {
    const { orderId, unit } = await unknownButBought('W-CONFIRM');
    deps.provider.staleLookups = 1;
    await expect(retryFailedUnit(deps, unit.id)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', httpStatus: 409 });
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'FAILED', idempotencyKey: unit.idempotencyKey });
  });

  it('a late success for the old attempt is adopted when the new attempt has not been sent', async () => {
    const { orderId, unit, held } = await unknownButBought('W-ADOPT');
    deps.provider.staleLookups = 1;
    expect(await retryFailedUnit(deps, unit.id, { confirmedNotBought: true })).toBe('RETRY_QUEUED');
    expect((await unitsOf(orderId))[0]!.idempotencyKey).not.toBe(unit.idempotencyKey);
    expect(await testDb().purchaseAttempt.count({ where: { esimUnitId: unit.id, idempotencyKey: unit.idempotencyKey } })).toBe(1);

    const outcomes = [];
    for (const e of held) outcomes.push((await handleProviderWebhook(deps, e)).outcome);
    expect(outcomes).toEqual(['APPLIED']);
    const after = (await unitsOf(orderId))[0]!;
    expect(after.status).toBe('ISSUED');
    expect(after.qrCode).toBeTruthy();
    expect(deps.deliverer.sent).toHaveLength(1);

    // The new attempt is never sent: the unit already has its eSIM.
    const calls = deps.provider.createCalls;
    await dispatchDueUnits(deps);
    expect(deps.provider.createCalls).toBe(calls);
    expect(deps.provider.esimsIssued).toBe(1);
    expect(await testDb().purchaseAttempt.findFirst({ where: { esimUnitId: unit.id } })).toMatchObject({ lateOutcome: 'ADOPTED' });
    expect((await orderProfit(testDb(), orderId)).esimsBought).toBe(1);
  });

  it('a late success after the new attempt was bought is an extra eSIM: costed, never delivered', async () => {
    const { orderId, unit, held } = await unknownButBought('W-EXTRA');
    deps.provider.staleLookups = 1;
    await retryFailedUnit(deps, unit.id, { confirmedNotBought: true });
    await dispatchDueUnits(deps);
    await deliverProviderEvents(deps); // the new attempt's eSIM
    const issued = (await unitsOf(orderId))[0]!;
    expect(issued.status).toBe('ISSUED');

    const outcomes = [];
    for (const e of held) outcomes.push((await handleProviderWebhook(deps, e)).outcome);
    expect(outcomes).toEqual(['EXTRA_ESIM']);
    expect((await unitsOf(orderId))[0]!.qrCode).toBe(issued.qrCode);
    expect(deps.deliverer.sent).toHaveLength(1);
    const p = await orderProfit(testDb(), orderId);
    expect(p).toMatchObject({ esimsBought: 2, extraEsims: 1, esimCostSen: 2 * usdCentsToSen(unit.costUsdCents, unit.usdMyrE4) });
    expect(await testDb().purchaseAttempt.findFirst({ where: { esimUnitId: unit.id } })).toMatchObject({ lateOutcome: 'EXTRA_ESIM' });
  });

  it('retry finds the eSIM at the provider (lost webhook) and records it instead of buying again', async () => {
    const { orderId, unit } = await unknownButBought('W-FOUND'); // its webhook is dropped
    expect(await retryFailedUnit(deps, unit.id)).toBe('FOUND_AT_PROVIDER');
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'ISSUED', idempotencyKey: unit.idempotencyKey });
    await deliverPending(deps);
    expect(deps.deliverer.sent).toHaveLength(1);
    expect(deps.provider.esimsIssued).toBe(1);
  });
});

describe('webhook-lost check for SUBMITTED units (R3)', () => {
  it('a lost webhook is recovered by looking the order up, and delivered once', async () => {
    const { orderId } = await websiteOrder('W-LOST');
    await dispatchDueUnits(deps);
    deps.provider.takeEvents(); // the webhook never arrives
    expect(await reconcileSubmitted(deps)).toEqual({ issued: 0, failed: 0, waiting: 0 }); // not due yet
    deps.clock.advance(RECONCILE_AFTER_MS + 1);
    expect(await reconcileSubmitted(deps)).toEqual({ issued: 1, failed: 0, waiting: 0 });
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'ISSUED' });
    expect(deps.deliverer.sent).toHaveLength(1);
    deps.clock.advance(RECONCILE_AFTER_MS + 1);
    expect(await reconcileSubmitted(deps)).toEqual({ issued: 0, failed: 0, waiting: 0 });
  });

  it('IN_PROGRESS with no order at the provider waits, then gives up after 24 h as OUTCOME_UNKNOWN', async () => {
    const { orderId } = await websiteOrder('W-INPROG');
    deps.provider.next({ kind: 'IN_PROGRESS' });
    expect(await dispatchUnit(deps, (await unitsOf(orderId))[0]!.id)).toBe('SUBMITTED');
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'SUBMITTED', providerOrderNo: null });
    deps.clock.advance(RECONCILE_AFTER_MS + 1);
    expect(await reconcileSubmitted(deps)).toMatchObject({ waiting: 1 });
    deps.clock.advance(GIVE_UP_AFTER_MS);
    expect(await reconcileSubmitted(deps)).toMatchObject({ failed: 1 });
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'FAILED', failureCode: 'OUTCOME_UNKNOWN' });
  });

  it('a failing lookup is retried later and does not stop other units', async () => {
    const a = await websiteOrder('W-LOOKUP-A');
    const b = await websiteOrder('W-LOOKUP-B');
    await dispatchDueUnits(deps);
    deps.provider.takeEvents();
    const real = deps.provider.findOrders.bind(deps.provider);
    let first = true;
    deps.provider.findOrders = async (q) => {
      if (first) {
        first = false;
        throw new Error('connect ETIMEDOUT');
      }
      return real(q);
    };
    deps.clock.advance(RECONCILE_AFTER_MS + 1);
    expect(await reconcileSubmitted(deps)).toEqual({ issued: 1, failed: 0, waiting: 1 });
    expect((await unitsOf(a.orderId))[0]).toMatchObject({ status: 'SUBMITTED', lastError: 'lookup: connect ETIMEDOUT' });
    expect((await unitsOf(b.orderId))[0]!.status).toBe('ISSUED');
    deps.clock.advance(RECONCILE_AFTER_MS + 1);
    expect(await reconcileSubmitted(deps)).toMatchObject({ issued: 1 });
  });
});

describe('crashed workers (R7)', () => {
  it('a claim left by a crashed worker is resent with the same key only after STUCK_AFTER_MS on the app clock', async () => {
    const { orderId } = await websiteOrder('W-CRASH2');
    const [u] = await unitsOf(orderId);
    let release!: () => void;
    const reached = new Promise<void>((arrived) => {
      deps.provider.beforeReply = () => {
        arrived();
        return new Promise<void>((r) => (release = r));
      };
    });
    const crashed = dispatchUnit(deps, u!.id); // the order reaches the provider, the reply never returns
    await reached;
    deps.provider.beforeReply = null;
    expect((await unitsOf(orderId))[0]!.status).toBe('SUBMITTING');

    deps.clock.advance(STUCK_AFTER_MS - 1000);
    await dispatchDueUnits(deps);
    expect((await unitsOf(orderId))[0]!.status).toBe('SUBMITTING');

    deps.clock.advance(2000);
    await dispatchDueUnits(deps);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'SUBMITTED', idempotencyKey: u!.idempotencyKey, unknownCalls: 1 });
    expect(deps.provider.esimsIssued).toBe(1);
    release();
    await crashed;
    await deliverProviderEvents(deps);
    expect(deps.deliverer.sent).toHaveLength(1);
  });

  it('a stuck claim whose unit was refunded meanwhile is cancelled, never resent', async () => {
    const { orderId } = await websiteOrder('W-CRASH-REFUND');
    const [u] = await unitsOf(orderId);
    await new Promise<void>((arrived) => {
      deps.provider.beforeReply = () => {
        arrived();
        return new Promise<void>(() => {}); // this worker never comes back
      };
      void dispatchUnit(deps, u!.id);
    });
    deps.provider.beforeReply = null;
    expect((await unitsOf(orderId))[0]!.status).toBe('SUBMITTING');
    // An in-flight eSIM may already be bought, so the website waits for an admin; the admin approves.
    const r = await requestWebsiteRefund(deps, { orderNo: 'W-CRASH-REFUND', refundRequestId: 'rr-crash', unitIds: [u!.id] });
    expect(r.status).toBe('REQUESTED');
    await approveRefund(deps, r.refundId);
    deps.clock.advance(STUCK_AFTER_MS + 1000);
    const calls = deps.provider.createCalls;
    await dispatchDueUnits(deps);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'CANCELLED' });
    expect(deps.provider.createCalls).toBe(calls);
  });
});

describe('webhook duplicates vs other unique clashes (R8)', () => {
  it('a clash on providerOrderNo is a 500 for the provider to retry, not a silent DUPLICATE ack', async () => {
    const a = await websiteOrder('W-CLASH-A');
    const b = await websiteOrder('W-CLASH-B');
    await dispatchDueUnits(deps);
    const events = deps.provider.takeEvents();
    const [ua] = await unitsOf(a.orderId);
    const [ub] = await unitsOf(b.orderId);
    await testDb().esimUnit.update({ where: { id: ub!.id }, data: { providerOrderNo: null } });
    await testDb().esimUnit.update({ where: { id: ua!.id }, data: { providerOrderNo: ub!.providerOrderNo } });
    const eventB = events.find((e) => JSON.stringify(e).includes(ub!.idempotencyKey))!;
    await expect(handleProviderWebhook(deps, eventB)).rejects.toMatchObject({ code: 'P2002' });
    expect(await testDb().providerEvent.count()).toBe(0);
    expect((await unitsOf(b.orderId))[0]!.status).toBe('SUBMITTED');
  });
});

describe('error summaries (R9)', () => {
  it('keeps the cause of a Prisma error and the first real line of others', () => {
    const prismaLike = Object.assign(new Error('\nInvalid `prisma.esimUnit.update()` invocation:\n\n\nUnique constraint failed on the fields: (`providerOrderNo`)'), { code: 'P2002' });
    expect(errorSummary(prismaLike)).toBe('Prisma P2002: Unique constraint failed on the fields: (`providerOrderNo`)');
    expect(errorSummary(new Error('\n\n  first line\nsecond'))).toBe('first line');
    expect(errorSummary(new Error(''))).toBe('Error');
    expect(errorSummary('plain')).toBe('plain');
  });

  it('a Prisma-shaped error from a dispatch is stored with its cause, not as an empty string', async () => {
    const { orderId } = await websiteOrder('W-PRISMA-ERR');
    deps.provider.createOrder = async () => {
      throw Object.assign(new Error('\nInvalid `x` invocation:\n\nTransaction already closed'), { code: 'P2028' });
    };
    await dispatchDueUnits(deps);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'PENDING', lastError: 'Prisma P2028: Transaction already closed', unknownCalls: 1 });
  });
});

describe('website order replays (S2)', () => {
  it('a replay answers with the stored total even after a price change; a reused payment is a 409', async () => {
    const first = await websiteOrder('W-REPLAY');
    const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    await testDb().variation.update({ where: { id: v.id }, data: { priceOverrideSen: first.totalSen * 3 } });
    const again = await websiteOrder('W-REPLAY');
    expect(again).toEqual({ orderId: first.orderId, created: false, totalSen: first.totalSen });
    await expect(
      placeWebsiteOrder(deps, { orderNo: 'W-OTHER', buyerEmail: 'b@example.com', paymentRef: 'pay-W-REPLAY', items: [{ variationId: v.id, quantity: 1 }] }),
    ).rejects.toMatchObject({ code: 'PAYMENT_REF_REUSED', httpStatus: 409 });
  });
});

describe('report income split (S3)', () => {
  it('splits an amount into integers that add up exactly', () => {
    expect(splitByWeight(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(splitByWeight(-100, [1, 1, 1])).toEqual([-34, -33, -33]);
    expect(splitByWeight(7, [0, 0])).toEqual([4, 3]);
    expect(splitByWeight(1001, [2100, 4200, 2100]).reduce((a, b) => a + b, 0)).toBe(1001);
  });
});

describe('every eSIM we paid for is kept (round 2: N1)', () => {
  it('old success while the new attempt is OUTCOME_UNKNOWN → extra eSIM; new attempt succeeding later is applied and status events are not mixed', async () => {
    const { orderId, unit, held } = await unknownButBought('W-N1');
    deps.provider.staleLookups = 1;
    await retryFailedUnit(deps, unit.id, { confirmedNotBought: true });
    // The new attempt also reaches the provider without us knowing, and its lookup is stale too.
    deps.provider.next(...Array.from({ length: MAX_CALLS - 1 }, () => ({ kind: 'UNREACHABLE' as const })), { kind: 'LOST_REPLY' });
    deps.provider.staleLookups = 1;
    await exhaustCalls();
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'FAILED', failureCode: 'OUTCOME_UNKNOWN' });
    const heldNew = deps.provider.takeEvents();

    const outcomes = [];
    for (const e of [...held, ...heldNew]) outcomes.push((await handleProviderWebhook(deps, e)).outcome);
    // Old attempt is NOT adopted while the current attempt's outcome is unknown; it becomes EXTRA_ESIM,
    // and the new attempt's late success is APPLIED to the unit.
    expect(outcomes).toEqual(['EXTRA_ESIM', 'APPLIED']);
    expect(deps.provider.esimsIssued).toBe(2);
    expect(deps.deliverer.sent).toHaveLength(1);
    const p = await orderProfit(testDb(), orderId);
    expect(p).toMatchObject({ esimsBought: 2, extraEsims: 1, esimCostSen: 2 * usdCentsToSen(unit.costUsdCents, unit.usdMyrE4) });

    // Status events of the extra eSIM's order never overwrite the status of the eSIM the buyer has.
    const extraOrderNo = deps.provider.ordersByKey.get(unit.idempotencyKey)!.orderNo;
    await handleProviderWebhook(deps, deps.provider.orderStatusEvent(extraOrderNo, 'INUSE', new Date('2026-03-05T00:00:00Z')));
    expect((await unitsOf(orderId))[0]!.providerOrderStatus).toBeNull();
  });

  it('a second different provider order on the current key of an ISSUED unit is recorded as an extra eSIM', async () => {
    const { orderId } = await websiteOrder('W-N1-SECOND');
    await dispatchDueUnits(deps);
    await deliverProviderEvents(deps);
    const [issued] = await unitsOf(orderId);
    expect(issued).toMatchObject({ status: 'ISSUED' });

    const secondPayload: Record<string, unknown> = {
      code: '0000',
      msg: 'success',
      timestamp: '2026-03-01T02:05:00Z',
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey: issued!.idempotencyKey,
        orderInfo: {
          orderNo: 'PV-SECOND-ORDER',
          channelOrderNo: issued!.channelOrderNo,
          iccid: '8997250230000999999',
          qrCode: 'LPA:1$rsp.provider.example$SECOND',
        },
      },
    };
    secondPayload['sign'] = signProviderPayload(secondPayload, deps.providerWebhookSecret);
    expect((await handleProviderWebhook(deps, secondPayload)).outcome).toBe('EXTRA_ESIM');
    expect((await unitsOf(orderId))[0]!.qrCode).toBe(issued!.qrCode);
    expect(deps.deliverer.sent).toHaveLength(1);
    expect(await orderProfit(testDb(), orderId)).toMatchObject({ esimsBought: 2, extraEsims: 1, esimCostSen: 2 * usdCentsToSen(issued!.costUsdCents, issued!.usdMyrE4) });

    // Status event for the second order by its orderNo + channelOrderNo does not touch the buyer's unit.
    const statusPayload: Record<string, unknown> = {
      code: '0000',
      msg: 'success',
      timestamp: '2026-03-01T02:06:00Z',
      data: {
        eventType: 5,
        businessType: 'ESIM',
        data: [{ orderNo: 'PV-SECOND-ORDER', channelOrderNo: issued!.channelOrderNo, iccid: '8997250230000999999', orderStatus: 'INUSE', statusChangeTime: '2026-03-01T02:06:00Z' }],
      },
    };
    statusPayload['sign'] = signProviderPayload(statusPayload, deps.providerWebhookSecret);
    await handleProviderWebhook(deps, statusPayload);
    expect((await unitsOf(orderId))[0]!.providerOrderStatus).toBeNull();
  });

  it('old success while the new attempt is SUBMITTED → extra eSIM; the new attempt is still delivered', async () => {
    const { orderId, unit, held } = await unknownButBought('W-N1-SUB');
    deps.provider.staleLookups = 1;
    await retryFailedUnit(deps, unit.id, { confirmedNotBought: true });
    await dispatchDueUnits(deps);
    expect((await unitsOf(orderId))[0]!.status).toBe('SUBMITTED');
    const outcomes = [];
    for (const e of held) outcomes.push((await handleProviderWebhook(deps, e)).outcome);
    expect(outcomes).toEqual(['EXTRA_ESIM']);
    await deliverProviderEvents(deps);
    expect((await unitsOf(orderId))[0]!.status).toBe('ISSUED');
    expect(deps.deliverer.sent).toHaveLength(1);
    expect(await orderProfit(testDb(), orderId)).toMatchObject({ esimsBought: 2, extraEsims: 1 });
  });

  it('old success while the new attempt is PENDING after a lost call → extra eSIM, not adopted', async () => {
    const { orderId, unit, held } = await unknownButBought('W-N1-PEND');
    deps.provider.staleLookups = 1;
    await retryFailedUnit(deps, unit.id, { confirmedNotBought: true });
    deps.provider.next({ kind: 'LOST_REPLY' });
    await dispatchDueUnits(deps);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'PENDING', calls: 1 });
    const heldNew = deps.provider.takeEvents();
    const outcomes = [];
    for (const e of held) outcomes.push((await handleProviderWebhook(deps, e)).outcome);
    expect(outcomes).toEqual(['EXTRA_ESIM']);
    for (const e of heldNew) await handleProviderWebhook(deps, e);
    expect((await unitsOf(orderId))[0]!.status).toBe('ISSUED');
    expect(await orderProfit(testDb(), orderId)).toMatchObject({ esimsBought: 2, extraEsims: 1 });
  });
});

describe('refunded during an unknown purchase (round 2: N2)', () => {
  /** A website order whose order/create reaches the provider and never returns; then the refund is approved. */
  async function refundedInFlight(orderNo: string, step?: { kind: 'ISSUE_FAILS'; code: string }) {
    const { orderId } = await websiteOrder(orderNo);
    const [u] = await unitsOf(orderId);
    if (step) deps.provider.next(step);
    await new Promise<void>((arrived) => {
      deps.provider.beforeReply = () => {
        arrived();
        return new Promise<void>(() => {});
      };
      void dispatchUnit(deps, u!.id);
    });
    deps.provider.beforeReply = null;
    const r = await requestWebsiteRefund(deps, { orderNo, refundRequestId: `rr-${orderNo}`, unitIds: [u!.id] });
    await approveRefund(deps, r.refundId);
    deps.clock.advance(STUCK_AFTER_MS + 1000);
    await dispatchDueUnits(deps);
    deps.provider.takeEvents(); // the webhook is lost
    const after = (await unitsOf(orderId))[0]!;
    expect(after).toMatchObject({ status: 'CANCELLED', unknownCalls: 1 });
    return { orderId, unit: after };
  }

  it('stays costed with a credit pending, and the lookup records the eSIM (never delivered)', async () => {
    const { orderId, unit } = await refundedInFlight('W-N2');
    expect(await orderProfit(testDb(), orderId)).toMatchObject({ esimsBought: 1, creditsPending: 1 });
    deps.clock.advance(RECONCILE_AFTER_MS + 1);
    expect(await reconcileSubmitted(deps)).toMatchObject({ issued: 1 });
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'ISSUED', deliveredAt: null });
    expect(deps.deliverer.sent).toHaveLength(0);
    await recordProviderCredit(deps, unit.refundUnit!.id, unit.costUsdCents, 'credited after asking');
    expect(await orderProfit(testDb(), orderId)).toMatchObject({ esimsBought: 1, creditsPending: 0 });
  });

  it('a provider that cancelled the order (ABANDON) settles it as never bought', async () => {
    const { orderId } = await refundedInFlight('W-N2-ABANDON', { kind: 'ISSUE_FAILS', code: '5044' });
    deps.clock.advance(RECONCILE_AFTER_MS + 1);
    await reconcileSubmitted(deps);
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'CANCELLED', unknownCalls: 0 });
    expect(await orderProfit(testDb(), orderId)).toMatchObject({ esimsBought: 0, creditsPending: 0 });
  });

  it('a credit can be keyed in while the outcome is still unknown', async () => {
    const { unit } = await refundedInFlight('W-N2-CREDIT');
    await expect(recordProviderCredit(deps, unit.refundUnit!.id, 50)).resolves.toBeUndefined();
  });
});

describe('retry guard (round 2: N4)', () => {
  it('a refunded FAILED unit is never bought again', async () => {
    const { orderId } = await websiteOrder('W-N4');
    deps.provider.next({ kind: 'REJECT', subCode: '4013' });
    await dispatchDueUnits(deps);
    const [u] = await unitsOf(orderId);
    expect(u).toMatchObject({ status: 'FAILED', failureCode: '4013' });
    expect((await requestWebsiteRefund(deps, { orderNo: 'W-N4', refundRequestId: 'rr-n4', unitIds: [u!.id] })).status).toBe('APPROVED');
    await expect(retryFailedUnit(deps, u!.id)).rejects.toMatchObject({ code: 'NOT_RETRYABLE' });
    expect((await unitsOf(orderId))[0]).toMatchObject({ status: 'FAILED', idempotencyKey: u!.idempotencyKey });
  });
});
