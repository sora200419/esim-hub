import { createHmac } from 'node:crypto';
import { safeEqualHex } from './shopee.js';
import {
  amountToSen,
  senToAmount,
  type FinanceLine,
  type IncomingMarketplaceOrder,
  type MarketplaceClient,
  type MarketplaceRefund,
  type PushEvent,
} from './types.js';

/**
 * Lazada Open Platform (https://open.lazada.com/apps/doc/api), MY endpoint.
 * Built from the docs without live credentials; mapping lives in map* functions.
 */

/** Push message types used here (0 = trade order status; 10 = reverse order, to confirm in the app console). */
export const LAZADA_PUSH = { ORDER: 0, REVERSE_ORDER: 10 } as const;

/** API sign: HMAC-SHA256(app_secret, apiPath + sorted(key+value)...), uppercase hex. */
export function lazadaApiSign(apiPath: string, params: Record<string, string>, appSecret: string): string {
  const base = apiPath + Object.keys(params).filter((k) => k !== 'sign').sort().map((k) => `${k}${params[k]}`).join('');
  return createHmac('sha256', appSecret).update(base, 'utf8').digest('hex').toUpperCase();
}

/** Push signature: HMAC-SHA256(app_secret, app_key + raw body), hex, in the Authorization header. */
export function lazadaPushSignature(rawBody: string, appKey: string, appSecret: string): string {
  return createHmac('sha256', appSecret).update(appKey + rawBody).digest('hex');
}

export function parseLazadaPush(body: unknown): PushEvent {
  const b = body as { message_type?: number; data?: Record<string, unknown> };
  const orderId = b?.data?.['trade_order_id'];
  if (b?.message_type === LAZADA_PUSH.ORDER && (typeof orderId === 'string' || typeof orderId === 'number')) {
    return { kind: 'ORDER', externalOrderNo: String(orderId) };
  }
  const reverseId = b?.data?.['reverse_order_id'];
  if (b?.message_type === LAZADA_PUSH.REVERSE_ORDER && reverseId !== undefined && orderId !== undefined) {
    return { kind: 'REFUND', externalOrderNo: String(orderId), externalRefundId: String(reverseId) };
  }
  return { kind: 'IGNORED', reason: `message_type ${String(b?.message_type)}` };
}

export interface LazadaOrder {
  order_id: number | string;
  statuses: string[];
  created_at: string;
}

/** Lazada returns one order item per unit; we group them by seller SKU. */
export interface LazadaOrderItem {
  order_item_id: number | string;
  sku: string;
  paid_price: string | number;
  status: string;
}

const LAZADA_READY = new Set(['pending', 'packed', 'ready_to_ship', 'shipped', 'delivered']);

export function mapLazadaOrder(o: LazadaOrder, items: LazadaOrderItem[], buyerEmail?: string): IncomingMarketplaceOrder {
  const live = items.filter((i) => i.status !== 'canceled');
  const bySku = new Map<string, { ids: string[]; priceSen: number }>();
  for (const i of live) {
    const g = bySku.get(i.sku) ?? { ids: [], priceSen: amountToSen(i.paid_price) };
    g.ids.push(String(i.order_item_id));
    bySku.set(i.sku, g);
  }
  return {
    externalOrderNo: String(o.order_id),
    externalStatus: o.statuses.join(','),
    readyToFulfil: live.length > 0 && live.every((i) => LAZADA_READY.has(i.status)),
    cancelled: items.length > 0 && live.length === 0,
    ...(buyerEmail ? { buyerEmail } : {}),
    placedAt: new Date(o.created_at),
    lines: [...bySku].map(([sku, g]) => ({ sellerSku: sku, externalRef: g.ids.join(','), quantity: g.ids.length, unitPriceSen: g.priceSen })),
    raw: { order: o, items },
  };
}

export interface LazadaReverseOrder {
  reverse_order_id: string | number;
  trade_order_id: string | number;
  reverse_order_lines: Array<{ seller_sku_id: string; refund_amount: number | string; reverse_status: string; reason_text?: string }>;
}

export function mapLazadaReverse(r: LazadaReverseOrder): MarketplaceRefund {
  const statuses = r.reverse_order_lines.map((l) => l.reverse_status);
  const approved = statuses.length > 0 && statuses.every((s) => ['REFUND_SUCCESS', 'REQUEST_APPROVED'].includes(s));
  const rejected = statuses.length > 0 && statuses.every((s) => ['REQUEST_REJECT', 'REQUEST_CANCEL'].includes(s));
  const counts = new Map<string, number>();
  for (const l of r.reverse_order_lines) counts.set(l.seller_sku_id, (counts.get(l.seller_sku_id) ?? 0) + 1);
  const reason = r.reverse_order_lines[0]?.reason_text;
  return {
    externalRefundId: String(r.reverse_order_id),
    externalOrderNo: String(r.trade_order_id),
    status: approved ? 'APPROVED' : rejected ? 'REJECTED' : 'REQUESTED',
    ...(reason ? { reason } : {}),
    buyerRefundSen: r.reverse_order_lines.reduce((s, l) => s + amountToSen(l.refund_amount), 0),
    lines: [...counts].map(([sellerSku, quantity]) => ({ sellerSku, quantity })),
  };
}

export interface LazadaOptions {
  baseUrl: string;
  appKey: string;
  appSecret: string;
  accessToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class LazadaClient implements MarketplaceClient {
  readonly channel = 'LAZADA' as const;
  constructor(private readonly o: LazadaOptions) {}

  verifyPush(input: { rawBody: string; authorization?: string }): boolean {
    return safeEqualHex(input.authorization, lazadaPushSignature(input.rawBody, this.o.appKey, this.o.appSecret));
  }

  parsePush(body: unknown): PushEvent {
    return parseLazadaPush(body);
  }

  async getOrder(orderId: string): Promise<IncomingMarketplaceOrder | null> {
    const order = await this.call<LazadaOrder>('/order/get', { order_id: orderId });
    if (!order) return null;
    const items = await this.call<LazadaOrderItem[]>('/order/items/get', { order_id: orderId });
    return mapLazadaOrder(order, items);
  }

  async listOrdersUpdated(from: Date, to: Date): Promise<string[]> {
    const out: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const res = await this.call<{ orders: Array<{ order_id: number | string }> }>('/orders/get', {
        update_after: from.toISOString(),
        update_before: to.toISOString(),
        limit: '100',
        offset: String(offset),
      });
      out.push(...res.orders.map((o) => String(o.order_id)));
      if (res.orders.length < 100) return out;
    }
  }

  async getRefund(reverseOrderId: string): Promise<MarketplaceRefund | null> {
    const res = await this.call<LazadaReverseOrder>('/order/reverse/getreverseorderdetail', { reverse_order_id: reverseOrderId });
    return res ? mapLazadaReverse(res) : null;
  }

  async getFinance(orderId: string): Promise<FinanceLine[]> {
    const rows = await this.call<Array<{ transaction_number: string; amount: string; transaction_type: string; fee_name?: string; transaction_date: string }>>(
      '/finance/transaction/details/get',
      { trade_order_id: orderId, start_time: '2020-01-01', end_time: new Date().toISOString().slice(0, 10) },
    );
    // Item price credit, commission, payment fee, refund reversal... each its own signed row.
    return rows.map((r) => ({
      source: 'LAZADA_TRANSACTION' as const,
      externalRef: r.transaction_number,
      amountSen: amountToSen(r.amount),
      description: r.fee_name ?? r.transaction_type,
      occurredAt: new Date(r.transaction_date),
    }));
  }

  async updatePrice(input: { externalItemId: string | null; externalSkuId: string | null; sellerSku: string; priceSen: number }): Promise<void> {
    const ids = input.externalItemId && input.externalSkuId ? `<ItemId>${input.externalItemId}</ItemId><SkuId>${input.externalSkuId}</SkuId>` : '';
    const payload = `<Request><Product><Skus><Sku>${ids}<SellerSku>${input.sellerSku}</SellerSku><Price>${senToAmount(input.priceSen)}</Price></Sku></Skus></Product></Request>`;
    await this.call('/product/price_quantity/update', { payload }, 'POST');
  }

  private async call<T>(apiPath: string, params: Record<string, string>, method: 'GET' | 'POST' = 'GET'): Promise<T> {
    const all: Record<string, string> = { ...params, app_key: this.o.appKey, timestamp: String(Date.now()), sign_method: 'sha256', access_token: this.o.accessToken };
    all['sign'] = lazadaApiSign(apiPath, all, this.o.appSecret);
    const qs = new URLSearchParams(all).toString();
    let res: Response;
    try {
      res = await (this.o.fetchImpl ?? fetch)(method === 'GET' ? `${this.o.baseUrl}${apiPath}?${qs}` : `${this.o.baseUrl}${apiPath}`, {
        method,
        ...(method === 'POST' ? { body: qs, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } } : {}),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
      });
    } catch (e) {
      throw new Error(`Lazada ${apiPath} unreachable (${e instanceof Error ? e.name : 'error'})`);
    }
    const body = (await res.json().catch(() => null)) as { code?: string; message?: string; data?: T } | null;
    if (!res.ok || !body || body.code !== '0') throw new Error(`Lazada ${apiPath} failed: HTTP ${res.status} ${body?.code ?? ''} ${body?.message ?? ''}`.trim());
    return body.data as T;
  }
}
