import type { MarketplaceChannel } from '../integrations/marketplace/types.js';
import { DomainError, errorSummary, type Deps } from './deps.js';
import { ingestOrder } from './orders.js';
import { approveRefund, rejectRefund, requestRefund, usageOf } from './refunds.js';

/**
 * Marketplace orders arrive two ways, both ending in the same idempotent ingest:
 *  - push (Shopee push / Lazada push message): near real time; the push only carries
 *    the order number, so we fetch the order from the API (never trust the push body
 *    for items or prices);
 *  - polling (listOrdersUpdated every few minutes): catches pushes that were lost.
 * Because ingest is keyed on (channel, order number), getting the same order from
 * both paths, or twice from one, buys nothing extra.
 */

export type OrderSyncResult = 'INGESTED' | 'ALREADY_KNOWN' | 'NOT_READY' | 'CANCELLED' | 'NOT_FOUND';

export async function syncMarketplaceOrder(deps: Deps, channel: MarketplaceChannel, externalOrderNo: string): Promise<OrderSyncResult> {
  const remote = await deps.marketplaces[channel].getOrder(externalOrderNo);
  if (!remote) return 'NOT_FOUND';
  const known = await deps.db.order.findUnique({ where: { channel_externalOrderNo: { channel, externalOrderNo } } });
  if (known && known.externalStatus !== remote.externalStatus) {
    await deps.db.order.update({ where: { id: known.id }, data: { externalStatus: remote.externalStatus } });
  }

  if (!remote.readyToFulfil) {
    // FINALLY cancelled after we took it: whatever is not refunded yet is refunded now (case "refund
    // before activation" when unused). A cancel that is only requested changes nothing: the order may still go ahead.
    if (known && remote.cancelled) {
      await refundWholeOrder(deps, known.id, channel, `cancel-${externalOrderNo}`, `Order ${remote.externalStatus}`);
      return 'CANCELLED';
    }
    return 'NOT_READY';
  }
  if (known) return 'ALREADY_KNOWN';

  const skus = remote.lines.map((l) => l.sellerSku);
  const variations = await deps.db.variation.findMany({ where: { channel, product: { productCode: { in: skus } } }, include: { product: true } });
  const lines = remote.lines.map((l) => {
    const v = variations.find((x) => x.product.productCode === l.sellerSku);
    if (!v) throw new DomainError('UNKNOWN_SKU', `${channel} order ${externalOrderNo}: seller SKU "${l.sellerSku}" is not one of our variations`);
    return { variationId: v.id, quantity: l.quantity, unitPriceSen: l.unitPriceSen, ...(l.externalRef ? { externalRef: l.externalRef } : {}) };
  });
  const res = await ingestOrder(deps, {
    channel,
    externalOrderNo,
    externalStatus: remote.externalStatus,
    buyerEmail: remote.buyerEmail ?? null,
    placedAt: remote.placedAt,
    lines,
    raw: remote.raw,
  });
  return res.created ? 'INGESTED' : 'ALREADY_KNOWN';
}

/** Polling fallback. Each order is handled on its own: one bad order never blocks the rest. */
export async function pollMarketplace(deps: Deps, channel: MarketplaceChannel, from: Date, to: Date): Promise<Record<OrderSyncResult | 'ERROR', number>> {
  const counts: Record<OrderSyncResult | 'ERROR', number> = { INGESTED: 0, ALREADY_KNOWN: 0, NOT_READY: 0, CANCELLED: 0, NOT_FOUND: 0, ERROR: 0 };
  for (const orderNo of await deps.marketplaces[channel].listOrdersUpdated(from, to)) {
    try {
      counts[await syncMarketplaceOrder(deps, channel, orderNo)]++;
    } catch (e) {
      counts.ERROR++;
      deps.log.error('order sync failed', { channel, orderNo, error: errorSummary(e) });
    }
  }
  return counts;
}

/**
 * Refunds every eSIM of the order that has no refund yet, for what the buyer paid for those
 * eSIMs (units already refunded, e.g. 1 of 3 returned earlier, are left out). Resumable: if an
 * earlier run recorded the refund but crashed before approving it, that refund is approved now.
 */
async function refundWholeOrder(deps: Deps, orderId: number, channel: MarketplaceChannel, refundRef: string, reason: string) {
  const existing = await deps.db.refund.findUnique({ where: { channel_externalRefundId: { channel, externalRefundId: refundRef } } });
  if (existing) {
    if (existing.status === 'REQUESTED') await approveRefund(deps, existing.id);
    return;
  }
  const units = await deps.db.esimUnit.findMany({ where: { orderItem: { orderId }, refundUnit: null, refundedAt: null }, include: { orderItem: true } });
  if (units.length === 0) return;
  const buyerRefundSen = units.reduce((s, u) => s + u.orderItem.unitPriceSen, 0);
  const { refundId } = await requestRefund(deps, { channel, orderId, externalRefundId: refundRef, reason, unitIds: units.map((u) => u.id), buyerRefundSen });
  await approveRefund(deps, refundId);
}

/**
 * A marketplace return / reverse order. The platform says which SKU and how many;
 * we pick the matching eSIMs, preferring ones that were never bought or never
 * activated (the buyer returns the eSIM they did not use).
 */
export async function syncMarketplaceRefund(deps: Deps, channel: MarketplaceChannel, externalRefundId: string, externalOrderNo: string): Promise<string> {
  const r = await deps.marketplaces[channel].getRefund(externalRefundId, externalOrderNo);
  if (!r) return 'NOT_FOUND';
  const order = await deps.db.order.findUnique({ where: { channel_externalOrderNo: { channel, externalOrderNo: r.externalOrderNo } } });
  if (!order) throw new DomainError('NOT_FOUND', `${channel} refund ${externalRefundId} for unknown order ${r.externalOrderNo}`, 404);

  let refund = await deps.db.refund.findUnique({ where: { channel_externalRefundId: { channel, externalRefundId } } });
  if (!refund) {
    const rank = { NOT_BOUGHT: 0, NOT_ACTIVATED: 1, UNKNOWN: 2, IN_USE: 3 } as const;
    const unitIds: number[] = [];
    for (const line of r.lines) {
      const candidates = await deps.db.esimUnit.findMany({
        where: { orderItem: { orderId: order.id, productCode: line.sellerSku }, refundUnit: null, refundedAt: null },
        orderBy: { id: 'asc' },
      });
      const chosen = candidates.sort((a, b) => rank[usageOf(a)] - rank[usageOf(b)]).slice(0, line.quantity);
      if (chosen.length < line.quantity) throw new DomainError('INVALID_REFUND', `${channel} refund ${externalRefundId}: only ${chosen.length} refundable ${line.sellerSku}`);
      unitIds.push(...chosen.map((u) => u.id));
    }
    const { refundId } = await requestRefund(deps, {
      channel,
      orderId: order.id,
      externalRefundId,
      ...(r.reason ? { reason: r.reason } : {}),
      unitIds,
      buyerRefundSen: r.buyerRefundSen,
    });
    refund = await deps.db.refund.findUniqueOrThrow({ where: { id: refundId } });
  }
  if (r.status === 'APPROVED') await approveRefund(deps, refund.id);
  if (r.status === 'REJECTED') await rejectRefund(deps, refund.id);
  return r.status;
}

/** Pulls settled money (Shopee escrow / Lazada transactions) into FinanceEntry; re-running updates amounts in place. */
export async function syncFinance(deps: Deps, orderId: number): Promise<number> {
  const order = await deps.db.order.findUniqueOrThrow({ where: { id: orderId } });
  if (order.channel === 'WEBSITE') return 0;
  const lines = await deps.marketplaces[order.channel].getFinance(order.externalOrderNo);
  for (const l of lines) {
    await deps.db.financeEntry.upsert({
      where: { source_externalRef: { source: l.source, externalRef: l.externalRef } },
      create: { orderId, source: l.source, externalRef: l.externalRef, amountSen: l.amountSen, description: l.description, occurredAt: l.occurredAt },
      update: { amountSen: l.amountSen, description: l.description, occurredAt: l.occurredAt },
    });
  }
  return lines.length;
}

export async function handleMarketplacePush(
  deps: Deps,
  channel: MarketplaceChannel,
  input: { url: string; rawBody: string; authorization?: string },
): Promise<{ httpStatus: number; result: string }> {
  const client = deps.marketplaces[channel];
  if (!client.verifyPush(input)) return { httpStatus: 401, result: 'BAD_SIGNATURE' };
  let body: unknown;
  try {
    body = JSON.parse(input.rawBody);
  } catch {
    return { httpStatus: 400, result: 'BAD_JSON' };
  }
  const event = client.parsePush(body);
  if (event.kind === 'ORDER') return { httpStatus: 200, result: await syncMarketplaceOrder(deps, channel, event.externalOrderNo) };
  if (event.kind === 'REFUND') return { httpStatus: 200, result: await syncMarketplaceRefund(deps, channel, event.externalRefundId, event.externalOrderNo) };
  return { httpStatus: 200, result: 'IGNORED' };
}
