import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { verifyProviderSignature } from '../integrations/provider/signature.js';
import { errorSummary, isUniqueViolation, type Deps } from './deps.js';
import { applyIssued, deliverUnit } from './orders.js';

/** The exact reply the provider expects (§7.1); anything else makes it retry. */
export const PROVIDER_ACK = { code: '0000', msg: 'success' } as const;

type Tx = Prisma.TransactionClient;
type Outcome = 'APPLIED' | 'NO_CHANGE' | 'UNMATCHED' | 'IGNORED' | 'EXTRA_ESIM';

interface OrderCreatedData {
  eventType: 1;
  idempotencyKey?: string;
  orderInfo?: { orderNo?: string; channelOrderNo?: string; iccid?: string; qrCode?: string };
}
interface ProfileData {
  eventType: 4;
  data?: Array<{ iccid?: string; state?: string; updateTime?: string; iccidOrderList?: string[] }>;
}
interface StatusData {
  eventType: 5;
  data?: Array<{ orderNo?: string; channelOrderNo?: string; orderStatus?: string; statusChangeTime?: string }>;
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/**
 * Identity of an event: its type, result code and business payload. The provider's
 * retries of the same event share it (timestamp and sign are left out on purpose:
 * a retry may be re-signed at a new time).
 */
export function providerEventDedupeKey(body: { code?: unknown; data?: unknown }): string {
  const data = body.data as { eventType?: unknown } | undefined;
  const hash = createHash('sha256').update(stableStringify({ code: body.code, data })).digest('hex');
  return `${String(data?.eventType)}:${hash}`;
}

export interface WebhookResult {
  httpStatus: number;
  reply: Record<string, string>;
  outcome: Outcome | 'DUPLICATE' | 'BAD_SIGNATURE';
}

/**
 * Handles one provider webhook. Idempotent in two layers:
 *  1. the event row (unique dedupeKey) is written in the same transaction as its
 *     effect, so a redelivered event is recognised and skipped;
 *  2. every state change is a conditional update (e.g. "→ ISSUED unless already
 *     ISSUED"), so even a differently-shaped duplicate cannot issue or deliver twice.
 * Delivery runs after the commit and is itself claimed once (deliverUnit).
 */
export async function handleProviderWebhook(deps: Deps, body: Record<string, unknown>): Promise<WebhookResult> {
  if (!verifyProviderSignature(body, deps.providerWebhookSecret)) {
    deps.log.warn('provider webhook rejected: bad signature');
    return { httpStatus: 401, reply: { code: '4001', msg: 'invalid signature' }, outcome: 'BAD_SIGNATURE' };
  }
  const data = body['data'] as { eventType?: number } | undefined;
  const dedupeKey = providerEventDedupeKey(body);
  let toDeliver: number | null = null;
  let outcome: Outcome;
  try {
    outcome = await deps.db.$transaction(async (tx) => {
      let result: { outcome: Outcome; deliverUnitId?: number; idempotencyKey?: string; orderNo?: string };
      switch (data?.eventType) {
        case 1:
          result = await applyOrderCreated(tx, deps, String(body['code'] ?? ''), body['msg'], data as OrderCreatedData);
          break;
        case 4:
          result = await applyProfileChanged(tx, data as ProfileData);
          break;
        case 5:
          result = await applyOrderStatusChanged(tx, data as StatusData);
          break;
        default:
          result = { outcome: 'IGNORED' };
      }
      await tx.providerEvent.create({
        data: {
          dedupeKey,
          eventType: Number(data?.eventType ?? 0),
          code: String(body['code'] ?? ''),
          idempotencyKey: result.idempotencyKey ?? null,
          providerOrderNo: result.orderNo ?? null,
          outcome: result.outcome,
          payload: body as object,
        },
      });
      toDeliver = result.deliverUnitId ?? null;
      return result.outcome;
    });
  } catch (e) {
    // Only a clash on THIS event's dedupeKey means "already processed". Any other unique
    // violation (e.g. an orderNo already on another unit) is a real error: 500, so the
    // provider retries and the event is not silently dropped.
    if (isUniqueViolation(e) && (await deps.db.providerEvent.findUnique({ where: { dedupeKey } }))) {
      return { httpStatus: 200, reply: { ...PROVIDER_ACK }, outcome: 'DUPLICATE' };
    }
    deps.log.error('provider webhook failed', { dedupeKey, error: errorSummary(e) });
    throw e; // → 500, the provider retries later
  }
  if (outcome === 'UNMATCHED') deps.log.warn('provider event for an unknown order', { dedupeKey });
  if (toDeliver !== null) {
    try {
      await deliverUnit(deps, toDeliver);
    } catch (e) {
      // The eSIM is stored; the delivery sweep retries. The webhook is still acknowledged.
      deps.log.error('delivery after webhook failed', { unitId: toDeliver, error: errorSummary(e) });
    }
  }
  return { httpStatus: 200, reply: { ...PROVIDER_ACK }, outcome };
}

async function applyOrderCreated(tx: Tx, deps: Deps, code: string, msg: unknown, d: OrderCreatedData) {
  const info = d.orderInfo ?? {};
  const unit =
    (d.idempotencyKey ? await tx.esimUnit.findUnique({ where: { idempotencyKey: d.idempotencyKey } }) : null) ??
    (info.channelOrderNo ? await tx.esimUnit.findUnique({ where: { channelOrderNo: info.channelOrderNo } }) : null);
  const ids = { ...(d.idempotencyKey ? { idempotencyKey: d.idempotencyKey } : {}), ...(info.orderNo ? { orderNo: info.orderNo } : {}) };
  if (!unit) return applyToSupersededAttempt(tx, deps, code, d, ids);

  if (code === '0000') {
    if (!info.iccid || !info.qrCode) {
      deps.log.error('success event without iccid/qrCode', { unitId: unit.id });
      return { outcome: 'IGNORED' as const, ...ids };
    }
    // Any state except ISSUED may become ISSUED: a late success after a timeout (PENDING / FAILED
    // OUTCOME_UNKNOWN) or after a refund (CANCELLED) still means we own — and paid for — this eSIM.
    const applied = await applyIssued(tx, unit.id, { ...(info.orderNo ? { orderNo: info.orderNo } : {}), iccid: info.iccid, qrCode: info.qrCode }, deps.now());
    if (!applied) return recordSecondEsim(tx, deps, unit.id, info, ids);
    return { outcome: 'APPLIED' as const, ...(unit.refundedAt ? {} : { deliverUnitId: unit.id }), ...ids };
  }

  // A definite failure also settles a unit whose outcome we did not know.
  const res = await tx.esimUnit.updateMany({
    where: { id: unit.id, OR: [{ status: { in: ['PENDING', 'SUBMITTING', 'SUBMITTED'] } }, { status: 'FAILED', failureCode: 'OUTCOME_UNKNOWN' }] },
    data: { status: 'FAILED', failureCode: code, lastError: `provider: ${String(msg ?? 'issue failed')}` },
  });
  if (res.count === 0) deps.log.warn('failure event ignored: unit already settled', { unitId: unit.id, status: unit.status });
  return { outcome: res.count ? ('APPLIED' as const) : ('NO_CHANGE' as const), ...ids };
}

/**
 * A success for the CURRENT key on a unit that already holds an eSIM. The same provider order
 * again (a duplicate in another shape) changes nothing: the buyer keeps the eSIM they have. A
 * DIFFERENT provider order means a second eSIM was bought for this unit (e.g. the unit adopted an
 * old attempt's eSIM and then its own attempt succeeded too): we paid for it, so it is recorded as an
 * extra eSIM on this attempt (costed, never delivered, logged for an admin), never dropped.
 */
async function recordSecondEsim(tx: Tx, deps: Deps, unitId: number, info: NonNullable<OrderCreatedData['orderInfo']>, ids: { idempotencyKey?: string; orderNo?: string }) {
  const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: unitId } });
  if (unit.providerOrderNo && unit.providerOrderNo === info.orderNo) return { outcome: 'NO_CHANGE' as const, ...ids };
  if (!info.orderNo || !unit.providerOrderNo) {
    deps.log.warn('success event for an issued unit without an order number to compare; possible second eSIM', { unitId: unit.id });
    return { outcome: 'NO_CHANGE' as const, ...ids };
  }
  const existing = await tx.purchaseAttempt.findUnique({ where: { esimUnitId_attempt: { esimUnitId: unit.id, attempt: unit.attempt } } });
  if (existing) {
    if (existing.providerOrderNo !== info.orderNo) deps.log.error('a third eSIM for one unit; not recorded', { unitId: unit.id, orderNo: info.orderNo });
    return { outcome: 'NO_CHANGE' as const, ...ids };
  }
  await tx.purchaseAttempt.create({
    data: {
      esimUnitId: unit.id,
      attempt: unit.attempt,
      idempotencyKey: unit.idempotencyKey,
      channelOrderNo: unit.channelOrderNo,
      lateOutcome: 'EXTRA_ESIM',
      providerOrderNo: info.orderNo,
      iccid: info.iccid ?? null,
      qrCode: info.qrCode ?? null,
      issuedAt: deps.now(),
      costUsdCents: unit.costUsdCents,
      usdMyrE4: unit.usdMyrE4,
    },
  });
  deps.log.error('extra eSIM: the current attempt succeeded although the unit already holds an eSIM', { unitId: unit.id, attempt: unit.attempt });
  return { outcome: 'EXTRA_ESIM' as const, ...ids };
}

/**
 * eventType 1 for a key / channelOrderNo the unit has moved on from (admin retry). We paid for
 * whatever it bought, so it is never dropped:
 *  - the buyer has no eSIM and the new attempt provably bought nothing (PENDING with no calls,
 *    FAILED with a definite code, CANCELLED with no unknown call) → this eSIM becomes the unit's eSIM (ADOPTED). If the new attempt did buy
 *    one after all, its success is recorded as an extra eSIM (recordSecondEsim), so nothing is lost;
 *  - the new attempt is in flight, done, or of unknown outcome (SUBMITTING, SUBMITTED, PENDING after
 *    calls, ISSUED, FAILED/OUTCOME_UNKNOWN, CANCELLED with unknownCalls) →
 *    this one is recorded on the old attempt (EXTRA_ESIM): costed in profit, never delivered,
 *    logged for an admin.
 */
async function applyToSupersededAttempt(tx: Tx, deps: Deps, code: string, d: OrderCreatedData, ids: { idempotencyKey?: string; orderNo?: string }) {
  const info = d.orderInfo ?? {};
  const attempt =
    (d.idempotencyKey ? await tx.purchaseAttempt.findUnique({ where: { idempotencyKey: d.idempotencyKey } }) : null) ??
    (info.channelOrderNo ? await tx.purchaseAttempt.findUnique({ where: { channelOrderNo: info.channelOrderNo } }) : null);
  if (!attempt) return { outcome: 'UNMATCHED' as const, ...ids };
  if (attempt.lateOutcome) return { outcome: 'NO_CHANGE' as const, ...ids };
  if (code !== '0000') {
    await tx.purchaseAttempt.update({ where: { id: attempt.id }, data: { lateOutcome: 'FAILED', failureCode: code } });
    return { outcome: 'APPLIED' as const, ...ids };
  }
  if (!info.iccid || !info.qrCode) return { outcome: 'IGNORED' as const, ...ids };
  const now = deps.now();
  const adopted = await tx.esimUnit.updateMany({
    // Never into a unit whose own attempt may have bought an eSIM (FAILED/OUTCOME_UNKNOWN, CANCELLED
    // with unknownCalls): adopting would erase that unknown, so its eSIM could go uncosted and unlooked-up.
    where: {
      id: attempt.esimUnitId,
      OR: [
        { status: 'PENDING', calls: 0 },
        { status: 'FAILED', OR: [{ failureCode: null }, { failureCode: { not: 'OUTCOME_UNKNOWN' } }] },
        { status: 'CANCELLED', unknownCalls: 0 },
      ],
    },
    data: { status: 'ISSUED', iccid: info.iccid, qrCode: info.qrCode, providerOrderNo: info.orderNo ?? null, failureCode: null, lastError: `eSIM from attempt ${attempt.attempt} (arrived late)`, issuedAt: now },
  });
  if (adopted.count > 0) {
    await tx.purchaseAttempt.update({ where: { id: attempt.id }, data: { lateOutcome: 'ADOPTED' } });
    const unit = await tx.esimUnit.findUniqueOrThrow({ where: { id: attempt.esimUnitId } });
    return { outcome: 'APPLIED' as const, ...(unit.refundedAt ? {} : { deliverUnitId: unit.id }), ...ids };
  }
  await tx.purchaseAttempt.update({
    where: { id: attempt.id },
    data: { lateOutcome: 'EXTRA_ESIM', providerOrderNo: info.orderNo ?? null, iccid: info.iccid, qrCode: info.qrCode, issuedAt: now },
  });
  deps.log.error('extra eSIM: an old purchase attempt succeeded after the unit was bought again', { unitId: attempt.esimUnitId, attempt: attempt.attempt });
  return { outcome: 'EXTRA_ESIM' as const, ...ids };
}

/** Newer-wins: an event older than what we stored (out-of-order delivery) changes nothing. */
async function applyProfileChanged(tx: Tx, d: ProfileData) {
  let changed = 0;
  for (const p of d.data ?? []) {
    if (!p.state || !p.updateTime) continue;
    const at = new Date(p.updateTime);
    const match = [...(p.iccidOrderList?.length ? [{ providerOrderNo: { in: p.iccidOrderList } }] : []), ...(p.iccid ? [{ iccid: p.iccid }] : [])];
    if (match.length === 0) continue;
    const res = await tx.esimUnit.updateMany({
      where: { OR: match, AND: [{ OR: [{ profileStateAt: null }, { profileStateAt: { lt: at } }] }] },
      data: { profileState: p.state, profileStateAt: at },
    });
    changed += res.count;
  }
  return { outcome: changed ? ('APPLIED' as const) : ('NO_CHANGE' as const) };
}

async function applyOrderStatusChanged(tx: Tx, d: StatusData) {
  let changed = 0;
  let matched = 0;
  for (const s of d.data ?? []) {
    if (!s.orderStatus || !s.statusChangeTime) continue;
    const at = new Date(s.statusChangeTime);
    // By channelOrderNo only while the unit has no provider order yet: once it holds an order, an
    // event for another order with our channelOrderNo (an extra eSIM) must not overwrite its status.
    const match = [
      ...(s.orderNo ? [{ providerOrderNo: s.orderNo }] : []),
      ...(s.channelOrderNo ? [{ channelOrderNo: s.channelOrderNo, ...(s.orderNo ? { providerOrderNo: null } : {}) }] : []),
    ];
    if (match.length === 0) continue;
    matched += await tx.esimUnit.count({ where: { OR: match } });
    const res = await tx.esimUnit.updateMany({
      where: { OR: match, AND: [{ OR: [{ providerStatusAt: null }, { providerStatusAt: { lt: at } }] }] },
      data: { providerOrderStatus: s.orderStatus, providerStatusAt: at },
    });
    changed += res.count;
  }
  return { outcome: changed ? ('APPLIED' as const) : matched ? ('NO_CHANGE' as const) : ('UNMATCHED' as const) };
}
