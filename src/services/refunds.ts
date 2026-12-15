import type { Channel, EsimUnit } from '@prisma/client';
import { DomainError, errorSummary, isUniqueViolation, type Deps } from './deps.js';

/**
 * Refunds are per eSIM (EsimUnit), so "refund 1 of 3" is just a refund with one unit.
 * Two amounts are kept apart on every refunded unit:
 *  - buyerRefundSen: what the buyer got back (from the marketplace, or our website policy)
 *  - providerCreditUsdCents: what the provider credited us, keyed in by an admin later
 *    (the provider has no refund API; null = not recorded yet, 0 = nothing back).
 */

export type UsageState = 'NOT_BOUGHT' | 'NOT_ACTIVATED' | 'IN_USE' | 'UNKNOWN';

const ACTIVATED_STATUSES = new Set(['ACTIVATED', 'INUSE', 'USED', 'EXPIRED', 'TERMINATION']);
const INSTALLED_PROFILE = new Set(['Installed', 'Enabled', 'Disabled', 'Deleted']);

/** profileStatus values (order/orders) that mean the eSIM never reached a device. */
const UNUSED_PROFILE_STATUS = new Set(['ungenerated', 'nodownload', 'downloadfail']);

/**
 * Usage asked from the provider right now (order/orders), for decisions that give money back
 * automatically. Webhooks can be late or lost, so "not activated" from them alone is not enough.
 * Only a clear answer counts as unused (NOTACTIVE and never downloaded); a lookup failure, no
 * order, or any other state is UNKNOWN and goes to an admin.
 */
export async function liveUsageOf(
  deps: Deps,
  u: Pick<EsimUnit, 'id' | 'status' | 'calls' | 'unknownCalls' | 'providerOrderStatus' | 'profileState' | 'providerOrderNo' | 'channelOrderNo'>,
): Promise<UsageState> {
  const known = usageOf(u);
  if (known !== 'NOT_ACTIVATED') return known; // NOT_BOUGHT needs no lookup; IN_USE / UNKNOWN never become better
  try {
    const info = (await deps.provider.findOrders(u.providerOrderNo ? { orderNo: u.providerOrderNo } : { channelOrderNo: u.channelOrderNo })).find(
      (o) => o.orderStatus !== 'ABANDON',
    );
    if (!info) return 'UNKNOWN';
    if (ACTIVATED_STATUSES.has(info.orderStatus)) return 'IN_USE';
    if (info.orderStatus === 'NOTACTIVE' && (!info.profileStatus || UNUSED_PROFILE_STATUS.has(info.profileStatus))) return 'NOT_ACTIVATED';
    return info.profileStatus && !UNUSED_PROFILE_STATUS.has(info.profileStatus) ? 'IN_USE' : 'UNKNOWN';
  } catch (e) {
    deps.log.error('usage lookup failed; refund goes to an admin', { unitId: u.id, error: errorSummary(e) });
    return 'UNKNOWN';
  }
}

/** Usage as far as the provider's webhooks have told us. */
export function usageOf(u: Pick<EsimUnit, 'status' | 'calls' | 'unknownCalls' | 'providerOrderStatus' | 'profileState'>): UsageState {
  if (u.status === 'CANCELLED' && u.unknownCalls > 0) return 'UNKNOWN'; // a lost call may have bought it
  if (u.status === 'CANCELLED' || u.status === 'FAILED' || (u.status === 'PENDING' && u.calls === 0)) return 'NOT_BOUGHT';
  if (u.status !== 'ISSUED') return 'UNKNOWN';
  if (u.providerOrderStatus && ACTIVATED_STATUSES.has(u.providerOrderStatus)) return 'IN_USE';
  if (u.profileState && INSTALLED_PROFILE.has(u.profileState)) return 'IN_USE';
  return 'NOT_ACTIVATED';
}

export interface RefundRequest {
  channel: Channel;
  orderId: number;
  externalRefundId: string;
  reason?: string;
  unitIds: number[];
  /** Total the buyer gets back; split over the units in proportion to their price. */
  buyerRefundSen: number;
  /** Usage found when the request was decided (e.g. a live provider lookup); default: from webhooks. */
  usage?: Record<number, UsageState>;
}

/** Splits a total over units by price, never giving a unit more than it cost; remainder to the first units. */
export function splitAmount(totalSen: number, unitPrices: number[]): number[] {
  const sum = unitPrices.reduce((a, b) => a + b, 0);
  if (totalSen > sum) throw new DomainError('REFUND_TOO_LARGE', `Refund ${totalSen} sen exceeds what was paid for these eSIMs (${sum} sen)`);
  if (sum === 0) return unitPrices.map(() => 0);
  const shares = unitPrices.map((p) => Math.floor((totalSen * p) / sum));
  let rest = totalSen - shares.reduce((a, b) => a + b, 0);
  for (let i = 0; rest > 0; i = (i + 1) % shares.length) {
    if (shares[i]! < unitPrices[i]!) {
      shares[i]!++;
      rest--;
    }
  }
  return shares;
}

/**
 * Records a refund request (idempotent on channel + externalRefundId: a redelivered
 * marketplace callback returns the existing refund). Nothing is blocked yet.
 */
export async function requestRefund(deps: Deps, req: RefundRequest): Promise<{ refundId: number; created: boolean }> {
  const existing = await deps.db.refund.findUnique({ where: { channel_externalRefundId: { channel: req.channel, externalRefundId: req.externalRefundId } } });
  if (existing) return { refundId: existing.id, created: false };
  if (req.unitIds.length === 0) throw new DomainError('INVALID_REFUND', 'No eSIMs selected');
  if (!Number.isInteger(req.buyerRefundSen) || req.buyerRefundSen < 0) throw new DomainError('INVALID_REFUND', 'buyerRefundSen must be a non-negative integer');

  const units = await deps.db.esimUnit.findMany({ where: { id: { in: req.unitIds } }, include: { orderItem: true, refundUnit: true } });
  if (units.length !== new Set(req.unitIds).size) throw new DomainError('INVALID_REFUND', 'Unknown eSIM in refund');
  for (const u of units) {
    if (u.orderItem.orderId !== req.orderId) throw new DomainError('INVALID_REFUND', `eSIM ${u.id} is not part of order ${req.orderId}`);
    if (u.refundUnit || u.refundedAt) throw new DomainError('ALREADY_REFUNDED', `eSIM ${u.id} already has a refund`, 409);
  }
  const shares = splitAmount(req.buyerRefundSen, units.map((u) => u.orderItem.unitPriceSen));
  try {
    const refund = await deps.db.refund.create({
      data: {
        orderId: req.orderId,
        channel: req.channel,
        externalRefundId: req.externalRefundId,
        reason: req.reason ?? null,
        buyerRefundSen: req.buyerRefundSen,
        units: { create: units.map((u, i) => ({ esimUnitId: u.id, buyerRefundSen: shares[i]!, usageAtRequest: req.usage?.[u.id] ?? usageOf(u) })) },
      },
    });
    return { refundId: refund.id, created: true };
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const again = await deps.db.refund.findUnique({ where: { channel_externalRefundId: { channel: req.channel, externalRefundId: req.externalRefundId } } });
    if (again) return { refundId: again.id, created: false };
    throw new DomainError('ALREADY_REFUNDED', 'One of these eSIMs is already in another refund', 409);
  }
}

/**
 * Approves a refund: every unit is marked refunded (QR hidden, never delivered again).
 * A unit not yet sent to the provider is cancelled, so it is never bought. A unit
 * already sent keeps its purchase state: if the provider issues it later, the
 * webhook stores it (we paid for it) but delivery skips it.
 * Website refunds are booked as negative channel income; marketplace refunds show up
 * in the settled escrow / finance transactions instead.
 */
export async function approveRefund(deps: Deps, refundId: number, buyerRefundOverrides?: Record<number, number>): Promise<void> {
  const now = deps.now();
  await deps.db.$transaction(async (tx) => {
    const refund = await tx.refund.findUnique({ where: { id: refundId }, include: { units: { include: { unit: { include: { orderItem: true } } } } } });
    if (!refund) throw new DomainError('NOT_FOUND', `Refund ${refundId} not found`, 404);
    if (refund.status === 'APPROVED') return; // idempotent
    if (refund.status !== 'REQUESTED') throw new DomainError('INVALID_STATE', `Refund ${refundId} is ${refund.status}`, 409);

    let total = refund.buyerRefundSen;
    if (buyerRefundOverrides) {
      total = 0;
      for (const ru of refund.units) {
        const amount = buyerRefundOverrides[ru.esimUnitId] ?? ru.buyerRefundSen;
        if (!Number.isInteger(amount) || amount < 0 || amount > ru.unit.orderItem.unitPriceSen) {
          throw new DomainError('INVALID_REFUND', `Refund for eSIM ${ru.esimUnitId} must be 0..${ru.unit.orderItem.unitPriceSen} sen`);
        }
        total += amount;
        await tx.refundUnit.update({ where: { id: ru.id }, data: { buyerRefundSen: amount } });
      }
    }
    const moved = await tx.refund.updateMany({ where: { id: refundId, status: 'REQUESTED' }, data: { status: 'APPROVED', buyerRefundSen: total, decidedAt: now } });
    if (moved.count === 0) return;
    for (const ru of refund.units) {
      await tx.esimUnit.updateMany({ where: { id: ru.esimUnitId, refundedAt: null }, data: { refundedAt: now } });
      // Never sent → cancel so the dispatcher can't buy it (it only claims PENDING units without refundedAt anyway).
      // (A PENDING unit with unknownCalls > 0 may have been bought by a lost call: it stays costed and is looked up.)
      await tx.esimUnit.updateMany({ where: { id: ru.esimUnitId, status: 'PENDING' }, data: { status: 'CANCELLED', nextAttemptAt: now } });
    }
    if (refund.channel === 'WEBSITE' && total > 0) {
      await tx.financeEntry.create({
        data: { orderId: refund.orderId, source: 'WEBSITE_REFUND', externalRef: `refund-${refund.id}`, amountSen: -total, description: 'Website refund to buyer', occurredAt: now },
      });
    }
  });
  deps.log.info('refund approved', { refundId });
}

export async function rejectRefund(deps: Deps, refundId: number): Promise<void> {
  await deps.db.$transaction(async (tx) => {
    const moved = await tx.refund.updateMany({ where: { id: refundId, status: 'REQUESTED' }, data: { status: 'REJECTED', decidedAt: deps.now() } });
    if (moved.count === 0) return;
    // Free the units so a later, valid refund can cover them.
    await tx.refundUnit.deleteMany({ where: { refundId } });
  });
}

/** Admin keys in what the provider credited back for one refunded eSIM (USD cents, may be 0). */
export async function recordProviderCredit(deps: Deps, refundUnitId: number, creditUsdCents: number, note?: string): Promise<void> {
  if (!Number.isInteger(creditUsdCents) || creditUsdCents < 0) throw new DomainError('INVALID_AMOUNT', 'creditUsdCents must be a non-negative integer');
  const ru = await deps.db.refundUnit.findUnique({ where: { id: refundUnitId }, include: { refund: true, unit: true } });
  if (!ru) throw new DomainError('NOT_FOUND', `Refund line ${refundUnitId} not found`, 404);
  if (ru.refund.status !== 'APPROVED') throw new DomainError('INVALID_STATE', 'Record the provider credit after the refund is approved', 409);
  if (ru.unit.status === 'CANCELLED' && ru.unit.unknownCalls === 0 && creditUsdCents > 0) throw new DomainError('INVALID_AMOUNT', 'This eSIM was never bought; the provider cannot credit it');
  if (creditUsdCents > ru.unit.costUsdCents) throw new DomainError('INVALID_AMOUNT', `Credit exceeds the eSIM cost (${ru.unit.costUsdCents} cents)`);
  await deps.db.refundUnit.update({
    where: { id: refundUnitId },
    data: { providerCreditUsdCents: creditUsdCents, providerCreditNote: note ?? null, providerCreditRecordedAt: deps.now() },
  });
}

/**
 * Website policy: an eSIM the provider confirms unused (live lookup, see liveUsageOf) is refunded in full
 * and approved at once; a used one, or one whose usage cannot be confirmed, waits for an admin.
 */
export async function requestWebsiteRefund(
  deps: Deps,
  input: { orderNo: string; refundRequestId: string; unitIds: number[]; reason?: string },
): Promise<{ refundId: number; status: string; buyerRefundSen: number }> {
  const order = await deps.db.order.findUnique({ where: { channel_externalOrderNo: { channel: 'WEBSITE', externalOrderNo: input.orderNo } } });
  if (!order) throw new DomainError('NOT_FOUND', `Website order ${input.orderNo} not found`, 404);
  // A replay of a request already decided returns that decision; it is never decided again.
  const existing = await deps.db.refund.findUnique({ where: { channel_externalRefundId: { channel: 'WEBSITE', externalRefundId: input.refundRequestId } } });
  if (existing) {
    if (existing.orderId !== order.id) throw new DomainError('INVALID_REFUND', `Refund ${input.refundRequestId} belongs to another order`, 409);
    return { refundId: existing.id, status: existing.status, buyerRefundSen: existing.buyerRefundSen };
  }
  const units = await deps.db.esimUnit.findMany({ where: { id: { in: input.unitIds }, orderItem: { orderId: order.id } }, include: { orderItem: true } });
  if (units.length !== new Set(input.unitIds).size) throw new DomainError('INVALID_REFUND', 'Unknown eSIM in refund');
  const usage: Record<number, UsageState> = {};
  for (const u of units) usage[u.id] = await liveUsageOf(deps, u);
  const allUnused = units.every((u) => usage[u.id] === 'NOT_BOUGHT' || usage[u.id] === 'NOT_ACTIVATED');
  const { refundId } = await requestRefund(deps, {
    usage,
    channel: 'WEBSITE',
    orderId: order.id,
    externalRefundId: input.refundRequestId,
    ...(input.reason ? { reason: input.reason } : {}),
    unitIds: input.unitIds,
    // Unused: full price. Used: 0 until an admin decides the partial amount at approval.
    buyerRefundSen: allUnused ? units.reduce((s, u) => s + u.orderItem.unitPriceSen, 0) : 0,
  });
  if (allUnused) await approveRefund(deps, refundId);
  const r = await deps.db.refund.findUniqueOrThrow({ where: { id: refundId } });
  return { refundId, status: r.status, buyerRefundSen: r.buyerRefundSen };
}
