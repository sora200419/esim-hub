import type { Channel } from '@prisma/client';
import { ProviderError } from '../integrations/provider/client.js';
import { factorsFor } from './catalogue.js';
import { DomainError, errorSummary, isUniqueViolation, type Deps } from './deps.js';
import { effectivePriceSen } from './pricing.js';

export interface NewOrderLine {
  variationId: number;
  quantity: number;
  unitPriceSen: number;
  externalRef?: string;
}

export interface NewOrder {
  channel: Channel;
  externalOrderNo: string;
  externalStatus?: string;
  buyerEmail?: string | null;
  placedAt: Date;
  lines: NewOrderLine[];
  raw?: unknown;
  /** Website only: the captured payment, recorded as channel income. */
  payment?: { ref: string; amountSen: number };
}

export const MAX_QUANTITY_PER_LINE = 20;

/**
 * Stores an order and one EsimUnit per unit, each with its own idempotency key.
 * Safe against duplicates: (channel, externalOrderNo) is unique, units are only
 * created in the same transaction as the order, so the same order arriving twice
 * (webhook + polling, client retry, concurrent pushes) creates units once.
 */
export async function ingestOrder(deps: Deps, input: NewOrder): Promise<{ orderId: number; created: boolean }> {
  if (!input.externalOrderNo || input.externalOrderNo.length > 64) throw new DomainError('INVALID_ORDER', 'externalOrderNo is required (≤ 64 chars)');
  if (input.lines.length === 0) throw new DomainError('INVALID_ORDER', 'order has no lines');
  for (const l of input.lines) {
    if (!Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > MAX_QUANTITY_PER_LINE) {
      throw new DomainError('INVALID_ORDER', `quantity must be 1..${MAX_QUANTITY_PER_LINE}`);
    }
    if (!Number.isInteger(l.unitPriceSen) || l.unitPriceSen < 0) throw new DomainError('INVALID_ORDER', 'unitPriceSen must be a non-negative integer');
  }

  const existing = await deps.db.order.findUnique({ where: { channel_externalOrderNo: { channel: input.channel, externalOrderNo: input.externalOrderNo } } });
  if (existing) return { orderId: existing.id, created: false };

  const variations = await deps.db.variation.findMany({ where: { id: { in: input.lines.map((l) => l.variationId) } }, include: { product: true } });
  const byId = new Map(variations.map((v) => [v.id, v]));
  for (const l of input.lines) {
    const v = byId.get(l.variationId);
    if (!v || v.channel !== input.channel) throw new DomainError('UNKNOWN_VARIATION', `Variation ${l.variationId} is not sold on ${input.channel}`);
    if (!v.product.onSale) throw new DomainError('NOT_ON_SALE', `${v.product.productCode} is no longer sold by the provider`);
  }
  const { usdMyrE4 } = await factorsFor(deps.db, input.channel);
  const itemsTotalSen = input.lines.reduce((s, l) => s + l.quantity * l.unitPriceSen, 0);

  try {
    const orderId = await deps.db.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          channel: input.channel,
          externalOrderNo: input.externalOrderNo,
          externalStatus: input.externalStatus ?? null,
          buyerEmail: input.buyerEmail ?? null,
          itemsTotalSen,
          placedAt: input.placedAt,
          ...(input.raw === undefined ? {} : { raw: input.raw as object }),
        },
      });
      for (const [i, l] of input.lines.entries()) {
        const v = byId.get(l.variationId)!;
        const item = await tx.orderItem.create({
          data: {
            orderId: order.id,
            lineNo: i + 1,
            variationId: v.id,
            productId: v.productId,
            productCode: v.product.productCode,
            externalRef: l.externalRef ?? null,
            quantity: l.quantity,
            unitPriceSen: l.unitPriceSen,
          },
        });
        for (let u = 1; u <= l.quantity; u++) {
          await tx.esimUnit.create({
            data: {
              orderItemId: item.id,
              unitIndex: u,
              idempotencyKey: deps.newKey(),
              channelOrderNo: `EH${order.id}-${i + 1}-${u}-1`,
              costUsdCents: v.product.costUsdCents,
              usdMyrE4,
              nextAttemptAt: deps.now(),
            },
          });
        }
      }
      if (input.payment) {
        await tx.financeEntry.create({
          data: { orderId: order.id, source: 'WEBSITE_PAYMENT', externalRef: input.payment.ref, amountSen: input.payment.amountSen, description: 'Website payment captured', occurredAt: input.placedAt },
        });
      }
      return order.id;
    });
    deps.log.info('order ingested', { channel: input.channel, externalOrderNo: input.externalOrderNo, orderId });
    return { orderId, created: true };
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // Lost the race with a concurrent ingest of the same order: return the winner.
    const winner = await deps.db.order.findUnique({ where: { channel_externalOrderNo: { channel: input.channel, externalOrderNo: input.externalOrderNo } } });
    if (winner) return { orderId: winner.id, created: false };
    // No order of that number: the only other unique key written here is the payment reference.
    if (input.payment) throw new DomainError('PAYMENT_REF_REUSED', `Payment ${input.payment.ref} is already attached to another order`, 409);
    throw e;
  }
}

/** Website checkout: prices come from our catalogue, never from the request. */
export async function placeWebsiteOrder(
  deps: Deps,
  input: { orderNo: string; buyerEmail: string; paymentRef: string; items: Array<{ variationId: number; quantity: number }> },
): Promise<{ orderId: number; created: boolean; totalSen: number }> {
  const factors = await factorsFor(deps.db, 'WEBSITE');
  const variations = await deps.db.variation.findMany({ where: { id: { in: input.items.map((i) => i.variationId) }, channel: 'WEBSITE' }, include: { product: true } });
  const lines = input.items.map((i) => {
    const v = variations.find((x) => x.id === i.variationId);
    if (!v) throw new DomainError('UNKNOWN_VARIATION', `Variation ${i.variationId} is not sold on the website`);
    return { variationId: v.id, quantity: i.quantity, unitPriceSen: effectivePriceSen(v, factors) };
  });
  const totalSen = lines.reduce((s, l) => s + l.quantity * l.unitPriceSen, 0);
  const res = await ingestOrder(deps, {
    channel: 'WEBSITE',
    externalOrderNo: input.orderNo,
    buyerEmail: input.buyerEmail,
    placedAt: deps.now(),
    lines,
    payment: { ref: input.paymentRef, amountSen: totalSen },
  });
  if (res.created) return { ...res, totalSen };
  // A replay: answer with what was stored, not with today's prices.
  const stored = await deps.db.order.findUniqueOrThrow({ where: { id: res.orderId } });
  return { ...res, totalSen: stored.itemsTotalSen };
}

// ───────────────────────── Buying eSIMs ─────────────────────────

/** order/create calls per attempt before we stop and reconcile by channelOrderNo. */
export const MAX_CALLS = 8;
/** A claim older than this was left by a crashed worker. */
export const STUCK_AFTER_MS = 5 * 60_000;
/** Ask the provider about a SUBMITTED unit whose webhook has not come after this long (the provider retries webhooks for 2 h). */
export const RECONCILE_AFTER_MS = 30 * 60_000;
/** A SUBMITTED unit the provider still does not know after this long is FAILED / OUTCOME_UNKNOWN (admin decides). */
export const GIVE_UP_AFTER_MS = 24 * 3_600_000;

function backoffMs(calls: number): number {
  return Math.min(10 * 60_000, 5_000 * 2 ** (calls - 1));
}

export type DispatchResult = 'SUBMITTED' | 'RETRY_LATER' | 'FAILED' | 'SKIPPED';

/**
 * Buys the eSIM for one unit. The claim (PENDING → SUBMITTING) is a conditional
 * update, so concurrent dispatchers never call the provider twice for the same
 * unit at once; and every call for the unit carries the same idempotencyKey, so
 * even a retry after a lost reply cannot buy a second eSIM.
 */
export async function dispatchUnit(deps: Deps, unitId: number): Promise<DispatchResult> {
  const now = deps.now();
  const claim = await deps.db.esimUnit.updateMany({
    where: { id: unitId, status: 'PENDING', refundedAt: null, nextAttemptAt: { lte: now } },
    data: { status: 'SUBMITTING', calls: { increment: 1 }, submittingAt: now },
  });
  if (claim.count === 0) return 'SKIPPED';
  const unit = await deps.db.esimUnit.findUniqueOrThrow({ where: { id: unitId }, include: { orderItem: { include: { order: true } } } });

  try {
    const res = await deps.provider.createOrder({
      productCode: unit.orderItem.productCode,
      channelOrderNo: unit.channelOrderNo,
      idempotencyKey: unit.idempotencyKey,
    });
    const orderNo = res.kind === 'ACCEPTED' ? res.orderNo : null;
    const moved = await deps.db.esimUnit.updateMany({
      where: { id: unitId, status: 'SUBMITTING' },
      data: { status: 'SUBMITTED', lastError: null, ...submittedNow(deps.now()), ...(orderNo ? { providerOrderNo: orderNo } : {}) },
    });
    // The webhook may have beaten the reply (unit already ISSUED / FAILED): only fill in the order number.
    if (moved.count === 0 && orderNo) {
      await deps.db.esimUnit.updateMany({ where: { id: unitId, providerOrderNo: null }, data: { providerOrderNo: orderNo } });
    }
    return 'SUBMITTED';
  } catch (e) {
    return handleDispatchError(deps, unit, e);
  }
}

async function handleDispatchError(
  deps: Deps,
  unit: { id: number; calls: number; unknownCalls: number; channelOrderNo: string },
  e: unknown,
): Promise<DispatchResult> {
  const now = deps.now();
  const message = errorSummary(e);
  if (e instanceof ProviderError && e.retry === 'NEVER') {
    await deps.db.esimUnit.updateMany({ where: { id: unit.id, status: 'SUBMITTING' }, data: { status: 'FAILED', failureCode: e.subCode ?? e.code, lastError: message } });
    deps.log.error('provider rejected order/create', { unitId: unit.id, code: e.code, subCode: e.subCode });
    return 'FAILED';
  }
  // Could this call have reached the provider? A timeout, lost reply or unexpected error: yes.
  // A definite refusal retried with the same key (4010 balance, 2000, 0429): no.
  const unknownCalls = unit.unknownCalls + (!(e instanceof ProviderError) || e.outcomeUnknown ? 1 : 0);
  if (unit.calls >= MAX_CALLS) {
    // Stop retrying blind: ask the provider whether this unit's order exists.
    try {
      const orders = await deps.provider.findOrders({ channelOrderNo: unit.channelOrderNo });
      const live = orders.find((o) => o.orderStatus !== 'ABANDON');
      const data = live
        ? { status: 'SUBMITTED' as const, providerOrderNo: live.orderNo, lastError: message, ...submittedNow(now) }
        : orders.length > 0
          ? { status: 'FAILED' as const, failureCode: 'ABANDON', lastError: `${message}; the provider cancelled order ${orders[0]!.orderNo}` }
          : unknownCalls === 0
            ? // Every call got a definite refusal: nothing was bought, so this is a known failure (not costed).
              { status: 'FAILED' as const, failureCode: e instanceof ProviderError ? (e.subCode ?? e.code) : 'REFUSED', lastError: `${message}; all ${unit.calls} calls refused, nothing bought` }
            : { status: 'FAILED' as const, failureCode: 'OUTCOME_UNKNOWN', lastError: `${message}; no provider order found for ${unit.channelOrderNo}` };
      await deps.db.esimUnit.updateMany({ where: { id: unit.id, status: 'SUBMITTING' }, data: { ...data, unknownCalls } });
      return live ? 'SUBMITTED' : 'FAILED';
    } catch (lookupError) {
      deps.log.error('reconcile lookup failed', { unitId: unit.id, error: errorSummary(lookupError) });
    }
  }
  // Refunded while the call was in flight: stop here. If that call did reach the provider,
  // its webhook still records the eSIM (CANCELLED → ISSUED) so the cost is not lost.
  const stopped = await deps.db.esimUnit.updateMany({
    where: { id: unit.id, status: 'SUBMITTING', refundedAt: { not: null } },
    // If a call may have bought it, keep looking it up (reconcileSubmitted) and keep it costed.
    data: { status: 'CANCELLED', lastError: message, unknownCalls, nextAttemptAt: new Date(now.getTime() + RECONCILE_AFTER_MS) },
  });
  if (stopped.count > 0) return 'FAILED';
  // Transient (timeout, 2000, 0429, balance, or an unexpected bug): back to PENDING, same key.
  await deps.db.esimUnit.updateMany({
    where: { id: unit.id, status: 'SUBMITTING' },
    data: { status: 'PENDING', lastError: message, unknownCalls, nextAttemptAt: new Date(now.getTime() + backoffMs(unit.calls)) },
  });
  deps.log.warn('order/create will be retried with the same key', { unitId: unit.id, calls: unit.calls, error: message });
  return 'RETRY_LATER';
}

/** Fields set whenever the provider accepts a unit: start the clock for the webhook-lost check. */
function submittedNow(now: Date) {
  return { submittedAt: now, nextAttemptAt: new Date(now.getTime() + RECONCILE_AFTER_MS) };
}

/**
 * Records an issued eSIM on a unit, from the webhook or from a provider lookup.
 * Applies only if the unit is not ISSUED yet, so the eSIM the buyer already has is never replaced.
 */
export async function applyIssued(
  db: Pick<Deps['db'], 'esimUnit'>,
  unitId: number,
  info: { orderNo?: string; iccid: string; qrCode: string },
  now: Date,
): Promise<boolean> {
  const res = await db.esimUnit.updateMany({
    where: { id: unitId, status: { not: 'ISSUED' } },
    data: { status: 'ISSUED', iccid: info.iccid, qrCode: info.qrCode, ...(info.orderNo ? { providerOrderNo: info.orderNo } : {}), failureCode: null, lastError: null, issuedAt: now },
  });
  return res.count > 0;
}

/**
 * Worker tick: recovers units left SUBMITTING by a crashed process (same key, so
 * re-sending is safe), then dispatches due units. One unit failing never blocks the rest.
 */
export async function dispatchDueUnits(deps: Deps, limit = 50): Promise<Record<DispatchResult, number>> {
  const now = deps.now();
  const stuck = { status: 'SUBMITTING' as const, OR: [{ submittingAt: null }, { submittingAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } }] };
  // The crashed call may have reached the provider: count it as an unknown outcome.
  await deps.db.esimUnit.updateMany({
    where: { ...stuck, refundedAt: null },
    data: { status: 'PENDING', nextAttemptAt: now, unknownCalls: { increment: 1 }, lastError: 'worker stopped during order/create; resending with the same key' },
  });
  // Refunded meanwhile: never resend. If the lost call did buy it, its webhook still records it (CANCELLED → ISSUED).
  await deps.db.esimUnit.updateMany({
    where: { ...stuck, refundedAt: { not: null } },
    data: { status: 'CANCELLED', unknownCalls: { increment: 1 }, nextAttemptAt: new Date(now.getTime() + RECONCILE_AFTER_MS), lastError: 'refunded while a crashed order/create was in flight' },
  });
  const due = await deps.db.esimUnit.findMany({
    where: { status: 'PENDING', refundedAt: null, nextAttemptAt: { lte: now } },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true },
  });
  const counts: Record<DispatchResult, number> = { SUBMITTED: 0, RETRY_LATER: 0, FAILED: 0, SKIPPED: 0 };
  for (const { id } of due) {
    try {
      counts[await dispatchUnit(deps, id)]++;
    } catch (e) {
      counts.RETRY_LATER++;
      deps.log.error('dispatch crashed', { unitId: id, error: errorSummary(e) });
    }
  }
  return counts;
}

/**
 * Webhook-lost check, every RECONCILE_AFTER_MS, at the provider (order/orders), for
 *  (a) SUBMITTED units whose eventType 1 webhook has not arrived, and
 *  (b) CANCELLED (refunded) units whose last order/create call may still have bought an eSIM
 *      (unknownCalls > 0), for GIVE_UP_AFTER_MS after that call. They stay costed meanwhile.
 * Answers:
 *  - issued there → recorded (ISSUED); delivered only if not refunded;
 *  - only an ABANDON order → (a) FAILED, (b) definitely never bought (unknownCalls = 0, not costed);
 *  - not issued yet / not found / lookup failed → asked again later;
 *  - (a) still unknown to the provider after GIVE_UP_AFTER_MS → FAILED / OUTCOME_UNKNOWN for an admin;
 *    (b) stops being looked up and stays a possible cost (an admin can key in a credit).
 */
export async function reconcileSubmitted(deps: Deps, limit = 50): Promise<{ issued: number; failed: number; waiting: number }> {
  const now = deps.now();
  const due = await deps.db.esimUnit.findMany({
    where: {
      nextAttemptAt: { lte: now },
      OR: [{ status: 'SUBMITTED' }, { status: 'CANCELLED', unknownCalls: { gt: 0 }, submittingAt: { gte: new Date(now.getTime() - GIVE_UP_AFTER_MS) } }],
    },
    orderBy: { id: 'asc' },
    take: limit,
  });
  const out = { issued: 0, failed: 0, waiting: 0 };
  for (const u of due) {
    const later = new Date(now.getTime() + RECONCILE_AFTER_MS);
    try {
      const orders = await deps.provider.findOrders(u.providerOrderNo ? { orderNo: u.providerOrderNo } : { channelOrderNo: u.channelOrderNo });
      const live = orders.find((o) => o.orderStatus !== 'ABANDON');
      if (live?.qrCode && live.iccid) {
        if (await applyIssued(deps.db, u.id, { orderNo: live.orderNo, iccid: live.iccid, qrCode: live.qrCode }, now)) {
          out.issued++;
          deps.log.warn('eSIM recovered by provider lookup (webhook missing)', { unitId: u.id, refunded: u.refundedAt !== null });
          await deliverUnit(deps, u.id); // refuses a refunded unit
        }
        continue;
      }
      if (!live && orders.length > 0) {
        if (u.status === 'CANCELLED') {
          // A provider credit keyed in while the outcome was unknown now sits on an eSIM never bought:
          // flag it for an admin instead of silently changing admin-entered money.
          const ru = await deps.db.refundUnit.findUnique({ where: { esimUnitId: u.id } });
          const credited = (ru?.providerCreditUsdCents ?? 0) > 0;
          await deps.db.esimUnit.updateMany({
            where: { id: u.id, status: 'CANCELLED' },
            data: { unknownCalls: 0, lastError: credited ? 'provider cancelled the order: never bought; REVIEW the provider credit recorded while unknown' : 'provider cancelled the order: never bought' },
          });
          if (credited) deps.log.error('provider credit recorded on an eSIM that was never bought', { unitId: u.id, refundUnitId: ru!.id });
        } else {
          await deps.db.esimUnit.updateMany({ where: { id: u.id, status: 'SUBMITTED' }, data: { status: 'FAILED', failureCode: 'ABANDON', lastError: 'provider cancelled the order' } });
        }
        out.failed++;
        continue;
      }
      if (!live && u.status === 'SUBMITTED' && now.getTime() - (u.submittedAt ?? u.createdAt).getTime() > GIVE_UP_AFTER_MS) {
        await deps.db.esimUnit.updateMany({
          where: { id: u.id, status: 'SUBMITTED' },
          data: { status: 'FAILED', failureCode: 'OUTCOME_UNKNOWN', lastError: 'accepted, but the provider has had no order for 24 h' },
        });
        out.failed++;
        continue;
      }
      await deps.db.esimUnit.updateMany({
        where: { id: u.id, status: u.status },
        data: { nextAttemptAt: later, lastError: live ? 'provider order exists, eSIM not issued yet' : 'provider has no order yet' },
      });
      out.waiting++;
    } catch (e) {
      await deps.db.esimUnit.updateMany({ where: { id: u.id, status: u.status }, data: { nextAttemptAt: later, lastError: `lookup: ${errorSummary(e)}` } });
      deps.log.error('submitted-unit lookup failed', { unitId: u.id, error: errorSummary(e) });
      out.waiting++;
    }
  }
  return out;
}

/**
 * Admin action for a FAILED unit. The provider is asked first:
 *  - it has the order → the unit is SUBMITTED again (or ISSUED, if the eSIM is there);
 *  - it has none and the failure was definite → new attempt with a NEW key and channelOrderNo;
 *  - it has none but the outcome was unknown (OUTCOME_UNKNOWN) → refused unless the admin
 *    confirms with the provider that nothing was bought (`confirmedNotBought`), because one
 *    "not found" may be a stale read.
 * The old attempt's key and channelOrderNo are kept (PurchaseAttempt), so a late webhook for
 * them still finds this unit and its eSIM is never lost.
 */
export async function retryFailedUnit(
  deps: Deps,
  unitId: number,
  opts: { confirmedNotBought?: boolean } = {},
): Promise<'RETRY_QUEUED' | 'FOUND_AT_PROVIDER'> {
  const unit = await deps.db.esimUnit.findUnique({ where: { id: unitId }, include: { orderItem: true } });
  if (!unit || unit.status !== 'FAILED') throw new DomainError('NOT_RETRYABLE', `Unit ${unitId} is not FAILED`, 409);
  if (unit.refundedAt) throw new DomainError('NOT_RETRYABLE', `Unit ${unitId} was refunded`, 409);
  const now = deps.now();
  const found = (await deps.provider.findOrders({ channelOrderNo: unit.channelOrderNo })).find((o) => o.orderStatus !== 'ABANDON');
  if (found) {
    if (found.qrCode && found.iccid) {
      await applyIssued(deps.db, unitId, { orderNo: found.orderNo, iccid: found.iccid, qrCode: found.qrCode }, now);
    } else {
      await deps.db.esimUnit.updateMany({ where: { id: unitId, status: 'FAILED' }, data: { status: 'SUBMITTED', providerOrderNo: found.orderNo, failureCode: null, ...submittedNow(now) } });
    }
    return 'FOUND_AT_PROVIDER';
  }
  if (unit.failureCode === 'OUTCOME_UNKNOWN' && !opts.confirmedNotBought) {
    throw new DomainError(
      'OUTCOME_UNKNOWN',
      `The provider has no order for ${unit.channelOrderNo} right now, but earlier calls may have reached it. Confirm with the provider that nothing was bought, then retry with confirmedNotBought.`,
      409,
    );
  }
  const attempt = unit.attempt + 1;
  await deps.db.$transaction(async (tx) => {
    const res = await tx.esimUnit.updateMany({
      where: { id: unitId, status: 'FAILED', attempt: unit.attempt },
      data: {
        status: 'PENDING',
        attempt,
        calls: 0,
        unknownCalls: 0,
        idempotencyKey: deps.newKey(),
        channelOrderNo: `EH${unit.orderItem.orderId}-${unit.orderItem.lineNo}-${unit.unitIndex}-${attempt}`,
        failureCode: null,
        lastError: null,
        submittingAt: null,
        submittedAt: null,
        nextAttemptAt: now,
      },
    });
    if (res.count === 0) throw new DomainError('CONFLICT', `Unit ${unitId} changed concurrently`, 409);
    await tx.purchaseAttempt.create({
      data: {
        esimUnitId: unitId,
        attempt: unit.attempt,
        idempotencyKey: unit.idempotencyKey,
        channelOrderNo: unit.channelOrderNo,
        failureCode: unit.failureCode,
        costUsdCents: unit.costUsdCents,
        usdMyrE4: unit.usdMyrE4,
      },
    });
  });
  return 'RETRY_QUEUED';
}

// ───────────────────────── Delivery ─────────────────────────

/**
 * Sends an issued eSIM to the buyer, at most once: deliveredAt is claimed with a
 * conditional update before sending, and refunded units are never claimed.
 */
export async function deliverUnit(deps: Deps, unitId: number): Promise<boolean> {
  const claim = await deps.db.esimUnit.updateMany({
    where: { id: unitId, status: 'ISSUED', deliveredAt: null, refundedAt: null },
    data: { deliveredAt: deps.now() },
  });
  if (claim.count === 0) return false;
  const unit = await deps.db.esimUnit.findUniqueOrThrow({ where: { id: unitId }, include: { orderItem: { include: { order: true } } } });
  try {
    await deps.deliverer.deliver({
      channel: unit.orderItem.order.channel,
      externalOrderNo: unit.orderItem.order.externalOrderNo,
      buyerEmail: unit.orderItem.order.buyerEmail,
      unitId,
      productCode: unit.orderItem.productCode,
      iccid: unit.iccid!,
      qrCode: unit.qrCode!,
    });
    return true;
  } catch (e) {
    // Release the claim so the delivery sweep retries it.
    await deps.db.esimUnit.update({ where: { id: unitId }, data: { deliveredAt: null, lastError: `delivery: ${errorSummary(e)}` } });
    deps.log.warn('delivery failed', { unitId });
    return false;
  }
}

export async function deliverPending(deps: Deps): Promise<number> {
  const units = await deps.db.esimUnit.findMany({ where: { status: 'ISSUED', deliveredAt: null, refundedAt: null }, select: { id: true } });
  let n = 0;
  for (const u of units) if (await deliverUnit(deps, u.id)) n++;
  return n;
}

/** Order with its eSIMs as the buyer may see them: refunded or unissued units never expose a QR code. */
export async function getOrderView(deps: Deps, orderId: number) {
  const order = await deps.db.order.findUnique({
    where: { id: orderId },
    include: { items: { include: { units: { include: { refundUnit: true } }, variation: { include: { listing: true } } } }, refunds: true },
  });
  if (!order) throw new DomainError('NOT_FOUND', `Order ${orderId} not found`, 404);
  return {
    id: order.id,
    channel: order.channel,
    externalOrderNo: order.externalOrderNo,
    itemsTotalSen: order.itemsTotalSen,
    placedAt: order.placedAt,
    items: order.items.map((i) => ({
      lineNo: i.lineNo,
      productCode: i.productCode,
      title: i.variation ? `${i.variation.listing.title} — ${i.variation.tier1Option} × ${i.variation.tier2Option}` : i.productCode,
      quantity: i.quantity,
      unitPriceSen: i.unitPriceSen,
      esims: i.units.map((u) => ({
        unitId: u.id,
        status: u.refundedAt ? 'REFUNDED' : u.status,
        iccid: u.refundedAt ? null : u.iccid,
        qrCode: u.status === 'ISSUED' && !u.refundedAt ? u.qrCode : null,
        delivered: u.deliveredAt !== null,
        providerOrderStatus: u.providerOrderStatus,
      })),
    })),
    refunds: order.refunds.map((r) => ({ id: r.id, externalRefundId: r.externalRefundId, status: r.status, buyerRefundSen: r.buyerRefundSen })),
  };
}
