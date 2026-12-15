import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { lazadaApiSign, mapLazadaOrder, mapLazadaReverse } from '../src/integrations/marketplace/lazada.js';
import { mapShopeeOrder, mapShopeeReturn, shopeeApiSign, type ShopeeOrderDetail } from '../src/integrations/marketplace/shopee.js';
import { amountToSen, senToAmount } from '../src/integrations/marketplace/types.js';
import { classifyCreateOrderFailure, HttpProviderClient, ProviderError } from '../src/integrations/provider/client.js';

describe('amounts', () => {
  it('reads platform amounts exactly into sen, both as strings and numbers', () => {
    expect(amountToSen('21')).toBe(2100);
    expect(amountToSen('21.5')).toBe(2150);
    expect(amountToSen(' 21.50 ')).toBe(2150);
    expect(amountToSen(21.5)).toBe(2150);
    expect(amountToSen(0.1 + 0.2)).toBe(30);
    expect(amountToSen('-3.10')).toBe(-310);
    expect(amountToSen(-3.1)).toBe(-310);
  });

  it('refuses formats it would have to guess (comma decimals, 3 decimals, text)', () => {
    for (const bad of ['21,50', '1,234.00', '1.234', 'abc', '']) expect(() => amountToSen(bad), bad).toThrow(/Unexpected amount format/);
  });

  it('writes prices back in the platforms\' format and refuses invalid ones', () => {
    expect(senToAmount(2150)).toBe('21.50');
    expect(senToAmount(5)).toBe('0.05');
    expect(() => senToAmount(-1)).toThrow();
    expect(() => senToAmount(1.5)).toThrow();
  });
});

function shopeeDetail(status: string, extra: Partial<ShopeeOrderDetail> = {}): ShopeeOrderDetail {
  return {
    order_sn: '240601ABC',
    order_status: status,
    create_time: 1_717_200_000,
    item_list: [
      { item_id: 1, model_id: 10, model_sku: 'SKU-A', model_quantity_purchased: 2, model_discounted_price: 21.5 },
      { item_id: 2, model_id: 0, item_sku: 'SKU-B', model_quantity_purchased: 1, model_discounted_price: 9 },
    ],
    ...extra,
  };
}

describe('Shopee mapping', () => {
  it('maps an order: lines, per-unit price in sen, SKU fallback, placed time', () => {
    const o = mapShopeeOrder(shopeeDetail('READY_TO_SHIP', { buyer_email: 'b@example.com' }));
    expect(o).toMatchObject({
      externalOrderNo: '240601ABC',
      externalStatus: 'READY_TO_SHIP',
      readyToFulfil: true,
      cancelled: false,
      buyerEmail: 'b@example.com',
      placedAt: new Date(1_717_200_000_000),
      lines: [
        { sellerSku: 'SKU-A', externalRef: '1:10', quantity: 2, unitPriceSen: 2150 },
        { sellerSku: 'SKU-B', externalRef: '2:0', quantity: 1, unitPriceSen: 900 },
      ],
    });
    expect(mapShopeeOrder(shopeeDetail('READY_TO_SHIP'))).not.toHaveProperty('buyerEmail');
  });

  it('only paid, not-cancelling orders are fulfilled; only CANCELLED is a final cancel', () => {
    const cases: Array<[string, boolean, boolean]> = [
      ['UNPAID', false, false],
      ['INVOICE_PENDING', false, false],
      ['READY_TO_SHIP', true, false],
      ['PROCESSED', true, false],
      ['COMPLETED', true, false],
      ['IN_CANCEL', false, false],
      ['CANCELLED', false, true],
    ];
    for (const [status, ready, cancelled] of cases) {
      expect(mapShopeeOrder(shopeeDetail(status)), status).toMatchObject({ readyToFulfil: ready, cancelled });
    }
  });

  it('maps a return: status, buyer amount, SKU and quantity', () => {
    const base = { return_sn: 'R1', order_sn: '240601ABC', refund_amount: 21.5, item: [{ model_id: 10, variation_sku: 'SKU-A', amount: 1 }] };
    expect(mapShopeeReturn({ ...base, status: 'ACCEPTED', reason: 'CHANGE_MIND' })).toEqual({
      externalRefundId: 'R1',
      externalOrderNo: '240601ABC',
      status: 'APPROVED',
      reason: 'CHANGE_MIND',
      buyerRefundSen: 2150,
      lines: [{ sellerSku: 'SKU-A', quantity: 1 }],
    });
    expect(mapShopeeReturn({ ...base, status: 'REFUND_PAID' }).status).toBe('APPROVED');
    expect(mapShopeeReturn({ ...base, status: 'CANCELLED' }).status).toBe('REJECTED');
    expect(mapShopeeReturn({ ...base, status: 'SELLER_DISPUTE_REJECTED' }).status).toBe('REJECTED');
    expect(mapShopeeReturn({ ...base, status: 'REQUESTED' }).status).toBe('REQUESTED');
    expect(mapShopeeReturn({ ...base, status: 'PROCESSING' }).status).toBe('REQUESTED');
  });
});

describe('Lazada mapping', () => {
  const order = { order_id: 5001, statuses: ['pending'], created_at: '2026-03-01T10:00:00+08:00' };
  const item = (id: number, sku: string, status = 'pending', price: string | number = '21.00') => ({ order_item_id: id, sku, paid_price: price, status });

  it('groups one-item-per-unit into lines by SKU and keeps the item ids for refunds', () => {
    const o = mapLazadaOrder(order, [item(1, 'SKU-A'), item(2, 'SKU-A'), item(3, 'SKU-B', 'pending', 9)], 'b@example.com');
    expect(o).toMatchObject({
      externalOrderNo: '5001',
      externalStatus: 'pending',
      readyToFulfil: true,
      cancelled: false,
      buyerEmail: 'b@example.com',
      placedAt: new Date('2026-03-01T02:00:00Z'),
      lines: [
        { sellerSku: 'SKU-A', externalRef: '1,2', quantity: 2, unitPriceSen: 2100 },
        { sellerSku: 'SKU-B', externalRef: '3', quantity: 1, unitPriceSen: 900 },
      ],
    });
  });

  it('is not ready while any live item is unpaid; canceled items are left out', () => {
    expect(mapLazadaOrder(order, [item(1, 'SKU-A', 'unpaid')]).readyToFulfil).toBe(false);
    const partial = mapLazadaOrder(order, [item(1, 'SKU-A', 'canceled'), item(2, 'SKU-A', 'packed')]);
    expect(partial).toMatchObject({ readyToFulfil: true, cancelled: false, lines: [{ quantity: 1, externalRef: '2' }] });
  });

  it('maps a reverse order: approved only when every line is, amounts summed, quantities per SKU', () => {
    const line = (sku: string, status: string, amount: string | number = '21.00') => ({ seller_sku_id: sku, refund_amount: amount, reverse_status: status, reason_text: 'not needed' });
    expect(mapLazadaReverse({ reverse_order_id: 9, trade_order_id: 5001, reverse_order_lines: [line('SKU-A', 'REFUND_SUCCESS'), line('SKU-A', 'REQUEST_APPROVED', 10.5)] })).toEqual({
      externalRefundId: '9',
      externalOrderNo: '5001',
      status: 'APPROVED',
      reason: 'not needed',
      buyerRefundSen: 3150,
      lines: [{ sellerSku: 'SKU-A', quantity: 2 }],
    });
    expect(mapLazadaReverse({ reverse_order_id: 9, trade_order_id: 5001, reverse_order_lines: [line('SKU-A', 'REFUND_SUCCESS'), line('SKU-B', 'REQUEST_INITIATE')] }).status).toBe('REQUESTED');
    expect(mapLazadaReverse({ reverse_order_id: 9, trade_order_id: 5001, reverse_order_lines: [line('SKU-A', 'REQUEST_REJECT')] }).status).toBe('REJECTED');
    expect(mapLazadaReverse({ reverse_order_id: 9, trade_order_id: 5001, reverse_order_lines: [] }).status).toBe('REQUESTED');
  });
});

describe('marketplace API signing', () => {
  it('Shopee signs partner_id + path + timestamp + access_token + shop_id, in that order', () => {
    const p = { partnerId: '2001', path: '/api/v2/product/update_price', timestamp: 1_717_200_000, accessToken: 'tok', shopId: '3001', partnerKey: 'key' };
    const expected = createHmac('sha256', 'key').update('2001/api/v2/product/update_price1717200000tok3001').digest('hex');
    expect(shopeeApiSign(p)).toBe(expected);
    expect(shopeeApiSign({ ...p, shopId: '3002' })).not.toBe(expected);
  });

  it('Lazada signs the API path + sorted key/value pairs (without sign), uppercase hex', () => {
    const params = { timestamp: '1717200000000', app_key: '100', sign_method: 'sha256', access_token: 'tok', sign: 'ignored' };
    const expected = createHmac('sha256', 'secret').update('/product/price_quantity/updateaccess_tokentokapp_key100sign_methodsha256timestamp1717200000000').digest('hex').toUpperCase();
    expect(lazadaApiSign('/product/price_quantity/update', params, 'secret')).toBe(expected);
  });
});

describe('order/create failure classification', () => {
  const cls = (code: string, subCode?: string) => classifyCreateOrderFailure({ code, ...(subCode ? { subCode } : {}) });

  it('same key still processing is not a failure', () => {
    expect(cls('5000', '5000')).toBe('IN_PROGRESS');
  });

  it('a definite refusal that may pass later (balance) is retried with the same key, and is NOT an unknown outcome', () => {
    expect(cls('5000', '4010')).toMatchObject({ retry: 'SAME_KEY', outcomeUnknown: false, subCode: '4010' });
  });

  it('a product or account problem is never retried', () => {
    for (const sub of ['4001', '4009', '4013', '5013', '9999']) expect(cls('5000', sub), sub).toMatchObject({ retry: 'NEVER', outcomeUnknown: false });
    expect(cls('1001')).toMatchObject({ retry: 'NEVER' });
  });

  it('service unavailable and rate limited are retried with the same key; they may have reached the provider', () => {
    expect(cls('2000')).toMatchObject({ retry: 'SAME_KEY', outcomeUnknown: true });
    expect(cls('0429')).toMatchObject({ retry: 'SAME_KEY', outcomeUnknown: true });
  });
});

/** A scripted fetch: answers in order and records every request. */
function scriptedFetch(...answers: Array<(url: string, init: RequestInit) => Response | Promise<Response>>) {
  const calls: Array<{ url: string; init: RequestInit; body: Record<string, unknown> }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const i = init ?? {};
    calls.push({ url: String(url), init: i, body: JSON.parse(String(i.body ?? '{}')) as Record<string, unknown> });
    const next = answers.shift();
    if (!next) throw new Error('scriptedFetch: no answer left');
    return next(String(url), i);
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const token = (value: string) => json({ code: '0000', data: { accessToken: value, expires: 3600 } });

function client(fetchImpl: typeof fetch, now = () => 1_000_000) {
  return new HttpProviderClient({ baseUrl: 'https://provider.example', accountId: 'acc', secret: 'shh', timeoutMs: 10_000, fetchImpl, now });
}

describe('HttpProviderClient', () => {
  it('gets a token once, reuses it, and sends a timeout signal on every request', async () => {
    const f = scriptedFetch(token('T1'), json({ code: '0000', data: { orderNo: 'PV1' } }), json({ code: '0000', data: { orderNo: 'PV2' } }));
    const c = client(f.impl);
    expect(await c.createOrder({ productCode: 'P', channelOrderNo: 'EH1-1-1-1', idempotencyKey: 'k1' })).toEqual({ kind: 'ACCEPTED', orderNo: 'PV1' });
    expect(await c.createOrder({ productCode: 'P', channelOrderNo: 'EH1-1-2-1', idempotencyKey: 'k2' })).toEqual({ kind: 'ACCEPTED', orderNo: 'PV2' });
    expect(f.calls.map((x) => x.url)).toEqual(['https://provider.example/oauth/token', 'https://provider.example/eSIMApi/v2/order/create', 'https://provider.example/eSIMApi/v2/order/create']);
    expect((f.calls[1]!.init.headers as Record<string, string>)['Authorization']).toBe('Bearer T1');
    expect(f.calls[1]!.body).toEqual({ productCode: 'P', channelOrderNo: 'EH1-1-1-1', idempotencyKey: 'k1' });
    for (const call of f.calls) expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('on 2003 (token invalid) gets a new token and tries the same request once more', async () => {
    const f = scriptedFetch(token('OLD'), json({ code: '2003', msg: 'token invalid' }), token('NEW'), json({ code: '0000', data: { orderNo: 'PV9' } }));
    const res = await client(f.impl).createOrder({ productCode: 'P', channelOrderNo: 'C', idempotencyKey: 'same-key' });
    expect(res).toEqual({ kind: 'ACCEPTED', orderNo: 'PV9' });
    expect((f.calls[3]!.init.headers as Record<string, string>)['Authorization']).toBe('Bearer NEW');
    expect(f.calls[3]!.body['idempotencyKey']).toBe('same-key');
  });

  it('maps business answers: 5000/5000 in progress, 5000/4013 rejected for good', async () => {
    const f = scriptedFetch(token('T'), json({ code: '5000', subCode: '5000' }), json({ code: '5000', subCode: '4013', subMsg: 'not on sale' }));
    const c = client(f.impl);
    expect(await c.createOrder({ productCode: 'P', channelOrderNo: 'C', idempotencyKey: 'k' })).toEqual({ kind: 'IN_PROGRESS' });
    await expect(c.createOrder({ productCode: 'P', channelOrderNo: 'C', idempotencyKey: 'k' })).rejects.toMatchObject({ retry: 'NEVER', subCode: '4013' });
  });

  it('a network error becomes an unknown-outcome error that does not carry the request or its token', async () => {
    const f = scriptedFetch(token('SECRET-TOKEN'), () => {
      throw Object.assign(new TypeError('fetch failed\nAuthorization: Bearer SECRET-TOKEN'), { cause: { headers: { Authorization: 'Bearer SECRET-TOKEN' } } });
    });
    const err = await client(f.impl).createOrder({ productCode: 'P', channelOrderNo: 'C', idempotencyKey: 'k' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ retry: 'SAME_KEY', code: 'NETWORK', outcomeUnknown: true });
    expect((err as Error).message).toBe('provider /eSIMApi/v2/order/create unreachable (TypeError: fetch failed)');
    expect(JSON.stringify(err)).not.toContain('SECRET-TOKEN');
    expect((err as Error).cause).toBeUndefined();
  });

  it('HTTP errors and non-JSON bodies are retryable unknown outcomes', async () => {
    const f = scriptedFetch(token('T'), () => new Response('bad gateway', { status: 502 }), () => new Response('<html>oops</html>', { status: 200 }));
    const c = client(f.impl);
    await expect(c.createOrder({ productCode: 'P', channelOrderNo: 'C', idempotencyKey: 'k' })).rejects.toMatchObject({ code: 'HTTP_502', retry: 'SAME_KEY', outcomeUnknown: true });
    await expect(c.createOrder({ productCode: 'P', channelOrderNo: 'C', idempotencyKey: 'k' })).rejects.toMatchObject({ code: 'BAD_BODY', retry: 'SAME_KEY', outcomeUnknown: true });
  });

  it('a success without an orderNo is not trusted', async () => {
    const f = scriptedFetch(token('T'), json({ code: '0000', data: {} }));
    await expect(client(f.impl).createOrder({ productCode: 'P', channelOrderNo: 'C', idempotencyKey: 'k' })).rejects.toMatchObject({ retry: 'SAME_KEY', outcomeUnknown: true });
  });

  it('order/orders: reads the ICCID from cardInfo and passes order and profile status through', async () => {
    const f = scriptedFetch(
      token('T'),
      json({ code: '0000', data: { list: [{ orderNo: 'PV1', channelOrderNo: 'C', productCode: 'P', orderStatus: 'NOTACTIVE', profileStatus: 'nodownload', qrCode: 'LPA:1$x$y', cardInfo: { iccid: '8985' } }] } }),
      json({ code: '5000', subCode: '5032', msg: 'need a key' }),
    );
    const c = client(f.impl);
    expect(await c.findOrders({ channelOrderNo: 'C' })).toEqual([
      expect.objectContaining({ orderNo: 'PV1', orderStatus: 'NOTACTIVE', profileStatus: 'nodownload', qrCode: 'LPA:1$x$y', iccid: '8985' }),
    ]);
    expect(f.calls[1]!.body).toEqual({ channelOrderNo: 'C' });
    await expect(c.findOrders({})).rejects.toBeInstanceOf(ProviderError);
  });

  it('refreshes the token shortly before it expires', async () => {
    let now = 0;
    const f = scriptedFetch(token('T1'), json({ code: '0000', data: { list: [] } }), token('T2'), json({ code: '0000', data: { list: [] } }));
    const c = client(f.impl, () => now);
    await c.findOrders({ orderNo: 'x' });
    now = 3600 * 1000 - 30_000; // inside the last minute
    await c.findOrders({ orderNo: 'x' });
    expect(f.calls.map((x) => x.url.endsWith('/oauth/token'))).toEqual([true, false, true, false]);
  });
});
