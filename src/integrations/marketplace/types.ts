/**
 * What the services need from Shopee / Lazada, in our own shapes. Each
 * platform client maps its API to these, so order ingestion, refunds, profit
 * and price sync are written once for both marketplaces.
 */

export type MarketplaceChannel = 'SHOPEE' | 'LAZADA';

export interface IncomingOrderLine {
  /** Our seller SKU on the platform = provider productCode. */
  sellerSku: string;
  /** Shopee item_id:model_id / Lazada order_item_id list — kept for refund matching. */
  externalRef?: string;
  quantity: number;
  /** What the buyer paid per unit, MYR sen. */
  unitPriceSen: number;
}

export interface IncomingMarketplaceOrder {
  externalOrderNo: string;
  externalStatus: string;
  /** Paid and not cancelled: only then do we buy eSIMs. */
  readyToFulfil: boolean;
  /**
   * Cancellation is FINAL (Shopee CANCELLED; Lazada: every item canceled): only then is a known
   * order refunded. A requested cancellation (Shopee IN_CANCEL) is not: the seller or platform
   * can still reject it, and the buyer must keep their eSIM.
   */
  cancelled: boolean;
  buyerEmail?: string;
  placedAt: Date;
  lines: IncomingOrderLine[];
  raw: unknown;
}

export interface MarketplaceRefund {
  externalRefundId: string;
  externalOrderNo: string;
  status: 'REQUESTED' | 'APPROVED' | 'REJECTED';
  reason?: string;
  /** Total the platform refunds to the buyer, MYR sen. */
  buyerRefundSen: number;
  lines: Array<{ sellerSku: string; quantity: number }>;
}

export interface FinanceLine {
  source: 'SHOPEE_ESCROW' | 'LAZADA_TRANSACTION';
  externalRef: string;
  amountSen: number;
  description: string;
  occurredAt: Date;
}

export type PushEvent =
  | { kind: 'ORDER'; externalOrderNo: string }
  | { kind: 'REFUND'; externalOrderNo: string; externalRefundId: string }
  | { kind: 'IGNORED'; reason: string };

export interface MarketplaceClient {
  readonly channel: MarketplaceChannel;
  /** Verifies the push signature on the raw body (before JSON parsing). */
  verifyPush(input: { url: string; rawBody: string; authorization?: string }): boolean;
  parsePush(body: unknown): PushEvent;
  getOrder(externalOrderNo: string): Promise<IncomingMarketplaceOrder | null>;
  /** Polling fallback: order numbers updated in [from, to). */
  listOrdersUpdated(from: Date, to: Date): Promise<string[]>;
  getRefund(externalRefundId: string, externalOrderNo: string): Promise<MarketplaceRefund | null>;
  /** Settled money for the order (escrow / finance transactions). Empty until the platform settles. */
  getFinance(externalOrderNo: string): Promise<FinanceLine[]>;
  updatePrice(input: { externalItemId: string | null; externalSkuId: string | null; sellerSku: string; priceSen: number }): Promise<void>;
}

/**
 * "12.30" / "-4.5" / 12.3 → sen. Platform amounts are dot-decimal; a comma or
 * more than 2 decimals is rejected instead of guessed.
 */
export function amountToSen(value: string | number): number {
  const text = typeof value === 'number' ? value.toFixed(2) : value.trim();
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) throw new Error(`Unexpected amount format "${String(value)}"`);
  const sen = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] ? -sen : sen;
}

export function senToAmount(sen: number): string {
  if (!Number.isInteger(sen) || sen < 0) throw new Error(`Invalid price ${sen}`);
  return `${Math.floor(sen / 100)}.${String(sen % 100).padStart(2, '0')}`;
}
