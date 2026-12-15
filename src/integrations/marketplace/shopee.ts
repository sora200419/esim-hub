import { createHmac, timingSafeEqual } from 'node:crypto';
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
 * Shopee Open Platform v2 (https://open.shopee.com/developer-guide/4).
 * Built from the docs without live credentials: endpoint names and the
 * signing scheme follow the docs; field mapping is isolated in the map*
 * functions so it can be corrected against a sandbox response in one place.
 */

/** Push codes used here. ORDER_STATUS (3) is the order status push; RETURN_UPDATE is an assumption to confirm in the console. */
export const SHOPEE_PUSH = { ORDER_STATUS: 3, RETURN_UPDATE: 29 } as const;

/** Shop-level API sign: HMAC-SHA256(partner_key, partner_id + path + timestamp + access_token + shop_id), hex. */
export function shopeeApiSign(p: { partnerId: string; path: string; timestamp: number; accessToken: string; shopId: string; partnerKey: string }): string {
  return createHmac('sha256', p.partnerKey).update(`${p.partnerId}${p.path}${p.timestamp}${p.accessToken}${p.shopId}`).digest('hex');
}

/** Push signature: HMAC-SHA256(partner_key, url + "|" + raw body), hex, sent in the Authorization header. */
export function shopeePushSignature(url: string, rawBody: string, partnerKey: string): string {
  return createHmac('sha256', partnerKey).update(`${url}|${rawBody}`).digest('hex');
}

export function safeEqualHex(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a.trim().toLowerCase(), 'utf8');
  const y = Buffer.from(b.toLowerCase(), 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

export function parseShopeePush(body: unknown): PushEvent {
  const b = body as { code?: number; data?: Record<string, unknown> };
  if (b?.code === SHOPEE_PUSH.ORDER_STATUS && typeof b.data?.['ordersn'] === 'string') {
    return { kind: 'ORDER', externalOrderNo: b.data['ordersn'] };
  }
  if (b?.code === SHOPEE_PUSH.RETURN_UPDATE && typeof b.data?.['return_sn'] === 'string' && typeof b.data?.['ordersn'] === 'string') {
    return { kind: 'REFUND', externalOrderNo: b.data['ordersn'], externalRefundId: b.data['return_sn'] };
  }
  return { kind: 'IGNORED', reason: `push code ${String(b?.code)}` };
}

export interface ShopeeOrderDetail {
  order_sn: string;
  order_status: string;
  create_time: number;
  buyer_email?: string;
  item_list: Array<{ item_id: number; model_id: number; model_sku?: string; item_sku?: string; model_quantity_purchased: number; model_discounted_price: number }>;
}

const SHOPEE_NOT_READY = new Set(['UNPAID', 'IN_CANCEL', 'CANCELLED', 'INVOICE_PENDING']);

export function mapShopeeOrder(o: ShopeeOrderDetail): IncomingMarketplaceOrder {
  return {
    externalOrderNo: o.order_sn,
    externalStatus: o.order_status,
    readyToFulfil: !SHOPEE_NOT_READY.has(o.order_status),
    cancelled: o.order_status === 'CANCELLED',
    ...(o.buyer_email ? { buyerEmail: o.buyer_email } : {}),
    placedAt: new Date(o.create_time * 1000),
    lines: o.item_list.map((i) => ({
      sellerSku: i.model_sku || i.item_sku || '',
      externalRef: `${i.item_id}:${i.model_id}`,
      quantity: i.model_quantity_purchased,
      unitPriceSen: amountToSen(i.model_discounted_price),
    })),
    raw: o,
  };
}

export interface ShopeeReturnDetail {
  return_sn: string;
  order_sn: string;
  status: string;
  reason?: string;
  refund_amount: number;
  item: Array<{ model_id: number; variation_sku?: string; item_sku?: string; amount: number }>;
}

export function mapShopeeReturn(r: ShopeeReturnDetail): MarketplaceRefund {
  const approved = ['ACCEPTED', 'REFUND_PAID', 'CLOSED'].includes(r.status);
  const rejected = ['CANCELLED', 'SELLER_DISPUTE_REJECTED'].includes(r.status);
  return {
    externalRefundId: r.return_sn,
    externalOrderNo: r.order_sn,
    status: approved ? 'APPROVED' : rejected ? 'REJECTED' : 'REQUESTED',
    ...(r.reason ? { reason: r.reason } : {}),
    buyerRefundSen: amountToSen(r.refund_amount),
    lines: r.item.map((i) => ({ sellerSku: i.variation_sku || i.item_sku || '', quantity: i.amount })),
  };
}

export interface ShopeeOptions {
  baseUrl: string;
  partnerId: string;
  partnerKey: string;
  shopId: string;
  accessToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class ShopeeClient implements MarketplaceClient {
  readonly channel = 'SHOPEE' as const;
  constructor(private readonly o: ShopeeOptions) {}

  verifyPush(input: { url: string; rawBody: string; authorization?: string }): boolean {
    return safeEqualHex(input.authorization, shopeePushSignature(input.url, input.rawBody, this.o.partnerKey));
  }

  parsePush(body: unknown): PushEvent {
    return parseShopeePush(body);
  }

  async getOrder(orderSn: string): Promise<IncomingMarketplaceOrder | null> {
    const res = await this.call<{ order_list: ShopeeOrderDetail[] }>('GET', '/api/v2/order/get_order_detail', {
      order_sn_list: orderSn,
      response_optional_fields: 'item_list,buyer_user_id',
    });
    const o = res.order_list?.[0];
    return o ? mapShopeeOrder(o) : null;
  }

  async listOrdersUpdated(from: Date, to: Date): Promise<string[]> {
    const out: string[] = [];
    let cursor = '';
    do {
      const res = await this.call<{ order_list: Array<{ order_sn: string }>; more: boolean; next_cursor: string }>('GET', '/api/v2/order/get_order_list', {
        time_range_field: 'update_time',
        time_from: Math.floor(from.getTime() / 1000),
        time_to: Math.floor(to.getTime() / 1000),
        page_size: 100,
        cursor,
      });
      out.push(...res.order_list.map((o) => o.order_sn));
      cursor = res.more ? res.next_cursor : '';
    } while (cursor);
    return out;
  }

  async getRefund(returnSn: string): Promise<MarketplaceRefund | null> {
    const res = await this.call<ShopeeReturnDetail>('GET', '/api/v2/returns/get_return_detail', { return_sn: returnSn });
    return res?.return_sn ? mapShopeeReturn(res) : null;
  }

  async getFinance(orderSn: string): Promise<FinanceLine[]> {
    const res = await this.call<{ order_sn: string; order_income?: { escrow_amount?: number } }>('GET', '/api/v2/payment/get_escrow_detail', { order_sn: orderSn });
    const escrow = res.order_income?.escrow_amount;
    if (escrow === undefined) return [];
    // One row per order: escrow_amount is the final payout after commission, fees and refunds.
    return [{ source: 'SHOPEE_ESCROW', externalRef: orderSn, amountSen: amountToSen(escrow), description: 'Shopee escrow_amount', occurredAt: new Date() }];
  }

  async updatePrice(input: { externalItemId: string | null; externalSkuId: string | null; priceSen: number }): Promise<void> {
    if (!input.externalItemId || !input.externalSkuId) throw new Error('Shopee price update needs item_id and model_id (listing not published yet)');
    await this.call('POST', '/api/v2/product/update_price', {
      item_id: Number(input.externalItemId),
      price_list: [{ model_id: Number(input.externalSkuId), original_price: Number(senToAmount(input.priceSen)) }],
    });
  }

  private async call<T>(method: 'GET' | 'POST', path: string, params: Record<string, unknown>): Promise<T> {
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = shopeeApiSign({ ...this.o, path, timestamp });
    const common = { partner_id: this.o.partnerId, timestamp, access_token: this.o.accessToken, shop_id: this.o.shopId, sign };
    const query = new URLSearchParams(
      Object.entries(method === 'GET' ? { ...common, ...params } : common).map(([k, v]): [string, string] => [k, String(v)]),
    );
    let res: Response;
    try {
      res = await (this.o.fetchImpl ?? fetch)(`${this.o.baseUrl}${path}?${query}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(method === 'POST' ? { body: JSON.stringify(params) } : {}),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
      });
    } catch (e) {
      throw new Error(`Shopee ${path} unreachable (${e instanceof Error ? e.name : 'error'})`);
    }
    const body = (await res.json().catch(() => null)) as { error?: string; message?: string; response?: T } | null;
    if (!res.ok || !body || body.error) {
      throw new Error(`Shopee ${path} failed: HTTP ${res.status} ${body?.error ?? ''} ${body?.message ?? ''}`.trim());
    }
    return body.response as T;
  }
}
