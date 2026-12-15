import type { Channel, PrismaClient } from '@prisma/client';
import { usdCentsToSen } from '../domain/money.js';
import { DomainError } from './deps.js';

/**
 * Profit of one order, in MYR sen:
 *
 *   income                 what the channel pays us for the order
 *   − eSIM cost            Σ provider cost of every eSIM we bought (USD → MYR)
 *   + provider credits     Σ what the provider credited back for refunded eSIMs (USD → MYR)
 *   = profit
 *
 * Income, by channel (FinanceEntry rows):
 *   WEBSITE  WEBSITE_PAYMENT (captured) + WEBSITE_REFUND (negative)
 *   SHOPEE   SHOPEE_ESCROW = get_escrow_detail.order_income.escrow_amount: the payout after
 *            commission, transaction / service fees and any refund — already net of refunds.
 *   LAZADA   Σ LAZADA_TRANSACTION (finance/transaction/details): item price credit, commission,
 *            payment fee, refund reversals, each signed.
 *   Until a marketplace settles, income is ESTIMATED as items paid − approved buyer refunds
 *   (platform fees unknown yet) and flagged.
 *
 * FX: each eSIM's cost and credit use the USD→MYR rate snapshotted on that eSIM when the
 * order arrived (EsimUnit.usdMyrE4, from PricingConfig, default 4.00). The credit returns
 * the same USD we paid, so it is converted at the same rate.
 *
 * eSIM cost counts every unit that was (or may have been) bought: SUBMITTING, SUBMITTED,
 * ISSUED, FAILED with OUTCOME_UNKNOWN, and CANCELLED with a call whose outcome is unknown. PENDING
 * with no call, CANCELLED with only definite answers, and plain FAILED cost nothing.
 * It also counts an EXTRA eSIM: an old purchase attempt that succeeded late after the unit had
 * been bought again (PurchaseAttempt.lateOutcome = EXTRA_ESIM), at that attempt's cost and FX.
 */

export interface OrderProfit {
  orderId: number;
  channel: Channel;
  currency: 'MYR';
  incomeSen: number;
  incomeSource: string;
  incomeIsEstimate: boolean;
  esimCostSen: number;
  providerCreditSen: number;
  /** Shown for information; already inside income for marketplaces, booked as WEBSITE_REFUND on the website. */
  buyerRefundSen: number;
  profitSen: number;
  esimsBought: number;
  /** eSIMs bought twice for one unit (late success of a superseded attempt): costed, never delivered, admin to resolve. */
  extraEsims: number;
  esimsRefunded: number;
  creditsPending: number;
}

const COSTED = new Set(['SUBMITTING', 'SUBMITTED', 'ISSUED']);

function isBought(u: { status: string; failureCode: string | null; calls: number; unknownCalls: number }): boolean {
  return (
    COSTED.has(u.status) ||
    (u.status === 'FAILED' && u.failureCode === 'OUTCOME_UNKNOWN') ||
    // Refunded during an order/create whose outcome is unknown: it may have been bought.
    (u.status === 'CANCELLED' && u.unknownCalls > 0)
  );
}

const INCOME_SOURCE: Record<Channel, string> = {
  WEBSITE: 'Website payment − website refunds (FinanceEntry WEBSITE_PAYMENT/WEBSITE_REFUND)',
  SHOPEE: 'Shopee escrow_amount (v2.payment.get_escrow_detail)',
  LAZADA: 'Σ Lazada finance transactions (/finance/transaction/details/get)',
};

export async function orderProfit(db: PrismaClient, orderId: number): Promise<OrderProfit> {
  const order = await db.order.findUnique({
    where: { id: orderId },
    include: { finance: true, refunds: true, items: { include: { units: { include: { refundUnit: true, attempts: true } } } } },
  });
  if (!order) throw new DomainError('NOT_FOUND', `Order ${orderId} not found`, 404);
  return computeProfit(order);
}

type OrderForProfit = {
  id: number;
  channel: Channel;
  itemsTotalSen: number;
  finance: Array<{ amountSen: number }>;
  refunds: Array<{ status: string; buyerRefundSen: number }>;
  items: Array<{
    units: Array<{
      status: string;
      failureCode: string | null;
      calls: number;
      unknownCalls: number;
      costUsdCents: number;
      usdMyrE4: number;
      refundedAt: Date | null;
      refundUnit: { providerCreditUsdCents: number | null } | null;
      attempts?: Array<{ lateOutcome: string | null; costUsdCents: number; usdMyrE4: number }>;
    }>;
  }>;
};

export function computeProfit(order: OrderForProfit): OrderProfit {
  const units = order.items.flatMap((i) => i.units);
  const buyerRefundSen = order.refunds.filter((r) => r.status === 'APPROVED').reduce((s, r) => s + r.buyerRefundSen, 0);
  const settled = order.finance.length > 0;
  const incomeSen = settled ? order.finance.reduce((s, f) => s + f.amountSen, 0) : order.itemsTotalSen - buyerRefundSen;
  const bought = units.filter(isBought);
  const extras = units.flatMap((u) => (u.attempts ?? []).filter((a) => a.lateOutcome === 'EXTRA_ESIM'));
  const esimCostSen =
    bought.reduce((s, u) => s + usdCentsToSen(u.costUsdCents, u.usdMyrE4), 0) + extras.reduce((s, a) => s + usdCentsToSen(a.costUsdCents, a.usdMyrE4), 0);
  const providerCreditSen = units.reduce((s, u) => s + usdCentsToSen(u.refundUnit?.providerCreditUsdCents ?? 0, u.usdMyrE4), 0);
  return {
    orderId: order.id,
    channel: order.channel,
    currency: 'MYR',
    incomeSen,
    incomeSource: settled ? INCOME_SOURCE[order.channel] : 'ESTIMATE: items paid − approved buyer refunds (not settled yet, fees unknown)',
    incomeIsEstimate: !settled,
    esimCostSen,
    providerCreditSen,
    buyerRefundSen,
    profitSen: incomeSen - esimCostSen + providerCreditSen,
    esimsBought: bought.length + extras.length,
    extraEsims: extras.length,
    esimsRefunded: units.filter((u) => u.refundedAt).length,
    creditsPending: units.filter((u) => u.refundUnit && u.refundUnit.providerCreditUsdCents === null && isBought(u)).length,
  };
}

export interface ReportRow {
  day: string;
  channel: Channel;
  destination: string;
  orders: number;
  esimsSold: number;
  esimsRefunded: number;
  refundRate: number;
  incomeSen: number;
  esimCostSen: number;
  providerCreditSen: number;
  profitSen: number;
  marginPct: number;
  estimatedOrders: number;
}

/**
 * Splits an integer amount by weights into integers that add up to it exactly
 * (largest remainder; equal weights when they are all 0). Works for negative amounts.
 */
export function splitByWeight(amount: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const w = weights.every((x) => x <= 0) ? weights.map(() => 1) : weights.map((x) => Math.max(0, x));
  const total = w.reduce((s, x) => s + x, 0);
  const sign = amount < 0 ? -1 : 1;
  const abs = Math.abs(amount);
  const exact = w.map((x) => (abs * x) / total);
  const parts = exact.map(Math.floor);
  let left = abs - parts.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (left <= 0) break;
    parts[i]!++;
    left--;
  }
  return parts.map((x) => (x === 0 ? 0 : x * sign));
}

/** "Day" is the calendar day in Malaysia (UTC+8, no DST), when the order was placed. */
export function myDay(d: Date): string {
  return new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Profit and refund rate by day × channel × destination. An order with several
 * destinations is split by line value (income) and by unit (cost, credits).
 */
export async function profitReport(db: PrismaClient, from: Date, to: Date): Promise<ReportRow[]> {
  const orders = await db.order.findMany({
    where: { placedAt: { gte: from, lt: to } },
    include: { finance: true, refunds: true, items: { include: { product: true, units: { include: { refundUnit: true, attempts: true } } } } },
    orderBy: { placedAt: 'asc' },
  });
  const rows = new Map<string, ReportRow & { orderIds: Set<number> }>();
  for (const order of orders) {
    const p = computeProfit(order);
    const incomeParts = splitByWeight(
      p.incomeSen,
      order.items.map((i) => i.quantity * i.unitPriceSen),
    );
    for (const [idx, item] of order.items.entries()) {
      const part = computeProfit({ ...order, finance: [], refunds: [], itemsTotalSen: 0, items: [item] });
      const key = `${myDay(order.placedAt)}|${order.channel}|${item.product.destination}`;
      const row =
        rows.get(key) ??
        ({
          day: myDay(order.placedAt),
          channel: order.channel,
          destination: item.product.destination,
          orders: 0,
          esimsSold: 0,
          esimsRefunded: 0,
          refundRate: 0,
          incomeSen: 0,
          esimCostSen: 0,
          providerCreditSen: 0,
          profitSen: 0,
          marginPct: 0,
          estimatedOrders: 0,
          orderIds: new Set<number>(),
        } as ReportRow & { orderIds: Set<number> });
      if (!row.orderIds.has(order.id)) {
        row.orderIds.add(order.id);
        row.orders++;
        if (p.incomeIsEstimate) row.estimatedOrders++;
      }
      row.esimsSold += item.quantity;
      row.esimsRefunded += item.units.filter((u) => u.refundedAt).length;
      row.incomeSen += incomeParts[idx]!;
      row.esimCostSen += part.esimCostSen;
      row.providerCreditSen += part.providerCreditSen;
      rows.set(key, row);
    }
  }
  return [...rows.values()]
    .map(({ orderIds: _ignored, ...r }) => {
      const profitSen = r.incomeSen - r.esimCostSen + r.providerCreditSen;
      return {
        ...r,
        profitSen,
        refundRate: r.esimsSold ? r.esimsRefunded / r.esimsSold : 0,
        marginPct: r.incomeSen ? (profitSen / r.incomeSen) * 100 : 0,
      };
    })
    .sort((a, b) => a.day.localeCompare(b.day) || a.channel.localeCompare(b.channel) || a.destination.localeCompare(b.destination));
}
