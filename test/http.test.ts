import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/http/app.js';
import { flattenForSigning, signProviderPayload, verifyProviderSignature } from '../src/integrations/provider/signature.js';
import { PROVIDER_ACK } from '../src/services/provider-webhook.js';
import { dispatchDueUnits, MAX_CALLS } from '../src/services/orders.js';
import { CN_DAILY_1GB_5D, makeDeps, resetDb, T0, testDb, variationFor, WEBHOOK_SECRET, type TestDeps } from './helpers.js';

const ADMIN = 'test-admin-token';
const WEBSITE = 'test-website-token';
const BASE = 'https://shop.example.com';

let deps: TestDeps;
let app: FastifyInstance;
beforeEach(async () => {
  await resetDb();
  deps = makeDeps();
  app = buildApp(deps, { adminToken: ADMIN, websiteApiToken: WEBSITE, publicBaseUrl: BASE });
});
afterEach(async () => {
  await app.close();
});

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

describe('auth', () => {
  it('admin and website routes need their own token', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/reports/profit?from=2026-03-01&to=2026-03-02' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/admin/reports/profit?from=2026-03-01&to=2026-03-02', headers: auth(WEBSITE) })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/admin/reports/profit?from=2026-03-01&to=2026-03-02', headers: auth(ADMIN) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/website/orders', headers: auth(ADMIN), payload: {} })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/health' })).json()).toEqual({ ok: true });
  });
});

describe('website API', () => {
  it('places an order once, prices it server-side, and validates input', async () => {
    const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    const body = { orderNo: 'H-1', buyerEmail: 'b@example.com', paymentRef: 'pay-1', items: [{ variationId: v.id, quantity: 2 }], unitPriceSen: 1 };
    const first = await app.inject({ method: 'POST', url: '/website/orders', headers: auth(WEBSITE), payload: body });
    expect(first.statusCode).toBe(201);
    const again = await app.inject({ method: 'POST', url: '/website/orders', headers: auth(WEBSITE), payload: body });
    expect(again.statusCode).toBe(200);
    expect(again.json().orderId).toBe(first.json().orderId);
    expect(first.json().totalSen).toBeGreaterThan(2); // the client's unitPriceSen is ignored

    const bad = await app.inject({ method: 'POST', url: '/website/orders', headers: auth(WEBSITE), payload: { ...body, orderNo: 'H-2', items: [{ variationId: v.id, quantity: 0 }] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_FAILED');

    const notJson = await app.inject({ method: 'POST', url: '/website/orders', headers: { ...auth(WEBSITE), 'content-type': 'application/json' }, payload: '{nope' });
    expect(notJson.statusCode).toBe(400);
  });

  it('a malformed admin rate is a 400, not a server error', async () => {
    const res = await app.inject({ method: 'PUT', url: '/admin/pricing/SHOPEE', headers: auth(ADMIN), payload: { markup: '1,5', usdMyr: '4.00' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_RATE');
  });
});

describe('webhooks over HTTP', () => {
  it('provider webhook: acks a valid event, 401s a tampered one', async () => {
    const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    await app.inject({ method: 'POST', url: '/website/orders', headers: auth(WEBSITE), payload: { orderNo: 'H-W', buyerEmail: 'b@example.com', paymentRef: 'p', items: [{ variationId: v.id, quantity: 1 }] } });
    await dispatchDueUnits(deps);
    const [event] = deps.provider.takeEvents();
    const tampered = { ...event!, msg: 'changed' };
    expect((await app.inject({ method: 'POST', url: '/webhooks/provider', payload: tampered })).statusCode).toBe(401);
    const ok = await app.inject({ method: 'POST', url: '/webhooks/provider', payload: event });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual(PROVIDER_ACK);
    expect(deps.deliverer.sent).toHaveLength(1);
  });

  it('Shopee push: the signature covers the public URL and the exact raw body', async () => {
    deps.marketplaces.SHOPEE.orders.set('S-H', { externalOrderNo: 'S-H', externalStatus: 'READY_TO_SHIP', readyToFulfil: true, cancelled: false, placedAt: T0, lines: [{ sellerSku: CN_DAILY_1GB_5D, quantity: 1, unitPriceSen: 2000 }], raw: {} });
    const raw = '{"code":3, "data":{"ordersn":"S-H"}}'; // odd spacing on purpose: we sign bytes, not re-serialised JSON
    const sign = deps.marketplaces.SHOPEE.signPush(`${BASE}/webhooks/shopee`, raw);
    const wrongUrl = deps.marketplaces.SHOPEE.signPush('http://localhost:3000/webhooks/shopee', raw);
    const headers = { 'content-type': 'application/json' };
    expect((await app.inject({ method: 'POST', url: '/webhooks/shopee', headers: { ...headers, authorization: wrongUrl }, payload: raw })).statusCode).toBe(401);
    const res = await app.inject({ method: 'POST', url: '/webhooks/shopee', headers: { ...headers, authorization: sign }, payload: raw });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ result: 'INGESTED' });
    expect(await testDb().order.count({ where: { channel: 'SHOPEE' } })).toBe(1);
  });
});

describe('admin retry over HTTP', () => {
  it('after OUTCOME_UNKNOWN: 409 without confirmedNotBought, RETRY_QUEUED with it', async () => {
    const v = await variationFor('WEBSITE', CN_DAILY_1GB_5D);
    const { orderId } = (await app.inject({
      method: 'POST',
      url: '/website/orders',
      headers: auth(WEBSITE),
      payload: { orderNo: 'H-RETRY', buyerEmail: 'b@example.com', paymentRef: 'pay-retry', items: [{ variationId: v.id, quantity: 1 }] },
    })).json() as { orderId: number };
    deps.provider.next(...Array.from({ length: MAX_CALLS }, () => ({ kind: 'UNREACHABLE' as const })));
    for (let i = 0; i < MAX_CALLS; i++) {
      await dispatchDueUnits(deps);
      deps.clock.advance(15 * 60_000);
    }
    const unit = await testDb().esimUnit.findFirstOrThrow({ where: { orderItem: { orderId } } });
    expect(unit).toMatchObject({ status: 'FAILED', failureCode: 'OUTCOME_UNKNOWN' });

    const refused = await app.inject({ method: 'POST', url: `/admin/units/${unit.id}/retry`, headers: auth(ADMIN) });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: 'OUTCOME_UNKNOWN' } });
    const bad = await app.inject({ method: 'POST', url: `/admin/units/${unit.id}/retry`, headers: auth(ADMIN), payload: { confirmedNotBought: 'yes' } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: `/admin/units/${unit.id}/retry`, headers: auth(ADMIN), payload: { confirmedNotBought: true } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ result: 'RETRY_QUEUED' });
  });
});

describe('provider signature (docs/provider-api.md §7.5)', () => {
  const md5 = (s: string) => createHash('md5').update(s).digest('hex');

  it('matches the documented example', () => {
    const body = { foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: 'x' };
    expect(flattenForSigning(body).join('')).toBe('bar2foo1foo_bar3foobar4');
    expect(signProviderPayload(body, 'S')).toBe(md5('Sbar2foo1foo_bar3foobar4S'));
  });

  it('flattens nested objects with dot paths, arrays by index, and skips empty values', () => {
    const body = { code: '0000', data: { eventType: 1, empty: '', none: null, data: [{ iccid: 'I1', list: ['A', 'B'] }] } };
    expect(flattenForSigning(body)).toEqual(['code0000', 'data.data.0.iccidI1', 'data.data.0.list.0A', 'data.data.0.list.1B', 'data.eventType1']);
  });

  it('verifies a genuine body and rejects any change, a missing sign, or the wrong secret', () => {
    const body: Record<string, unknown> = { code: '0000', data: { orderNo: 'P1', qrCode: 'LPA:1$x$y' } };
    body['sign'] = signProviderPayload(body, WEBHOOK_SECRET);
    expect(verifyProviderSignature(body, WEBHOOK_SECRET)).toBe(true);
    expect(verifyProviderSignature({ ...body, sign: String(body['sign']).toUpperCase() }, WEBHOOK_SECRET)).toBe(true);
    expect(verifyProviderSignature({ ...body, data: { orderNo: 'P1', qrCode: 'LPA:1$x$z' } }, WEBHOOK_SECRET)).toBe(false);
    expect(verifyProviderSignature({ ...body, sign: undefined }, WEBHOOK_SECRET)).toBe(false);
    expect(verifyProviderSignature(body, 'other-secret')).toBe(false);
    expect(() => signProviderPayload(body, '')).toThrow();
  });
});
