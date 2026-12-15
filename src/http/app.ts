import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import { parseRateE4 } from '../domain/money.js';
import { factorsFor } from '../services/catalogue.js';
import { DomainError, errorSummary, type Deps } from '../services/deps.js';
import { handleMarketplacePush, syncFinance } from '../services/marketplace-sync.js';
import { dispatchDueUnits, getOrderView, placeWebsiteOrder, retryFailedUnit } from '../services/orders.js';
import { effectivePriceSen, runPriceSync, setChannelFactors, setVariationPrice } from '../services/pricing.js';
import { orderProfit, profitReport } from '../services/profit.js';
import { handleProviderWebhook } from '../services/provider-webhook.js';
import { approveRefund, recordProviderCredit, rejectRefund, requestWebsiteRefund } from '../services/refunds.js';

export interface HttpOptions {
  adminToken: string;
  websiteApiToken: string;
  /** Public base URL the marketplaces call (Shopee signs the full URL). */
  publicBaseUrl: string;
  /** Called after a new order is stored, to start buying its eSIMs without waiting for the worker tick. */
  onOrderCreated?: () => void;
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: string;
  }
}

const channelSchema = z.enum(['WEBSITE', 'SHOPEE', 'LAZADA']);
const idParam = z.object({ id: z.coerce.number().int().positive() });

function bearerMatches(req: FastifyRequest, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const given = Buffer.from(header.startsWith('Bearer ') ? header.slice(7) : '', 'utf8');
  const want = Buffer.from(token, 'utf8');
  return given.length === want.length && timingSafeEqual(given, want);
}

/** Admin-typed rate ("1.5", "4.0000"): a malformed one ("1,5") is the caller's mistake, so 400, not 500. */
function rateFromInput(text: string): number {
  try {
    return parseRateE4(text);
  } catch (e) {
    throw new DomainError('INVALID_RATE', e instanceof Error ? e.message : String(e), 400);
  }
}

export function buildApp(deps: Deps, opts: HttpOptions): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1_000_000 });

  // Keep the raw body: marketplace push signatures are computed over the exact bytes.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    req.rawBody = text;
    if (text.trim() === '') return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new DomainError('BAD_JSON', 'Request body is not valid JSON', 400), undefined);
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof DomainError) return reply.status(err.httpStatus).send({ error: { code: err.code, message: err.message } });
    if (err instanceof ZodError) return reply.status(400).send({ error: { code: 'VALIDATION_FAILED', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') } });
    if (typeof err === 'object' && err !== null && 'statusCode' in err && typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
      const code = 'code' in err && typeof err.code === 'string' ? err.code : 'BAD_REQUEST';
      const message = 'message' in err && typeof err.message === 'string' ? err.message : 'Bad request';
      return reply.status(err.statusCode).send({ error: { code, message } });
    }
    deps.log.error('unhandled error', { error: errorSummary(err) });
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Internal error' } });
  });

  const admin = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!bearerMatches(req, opts.adminToken)) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Admin token required' } });
  };
  const website = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!bearerMatches(req, opts.websiteApiToken)) return reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: 'Website API token required' } });
  };

  app.get('/health', async () => ({ ok: true }));

  // ── Catalogue & pricing ──
  app.get('/listings', async (req) => {
    const { channel } = z.object({ channel: channelSchema }).parse(req.query);
    const factors = await factorsFor(deps.db, channel);
    const listings = await deps.db.listing.findMany({ where: { channel }, include: { variations: { include: { product: true } } }, orderBy: { id: 'asc' } });
    return listings.map((l) => ({
      id: l.id,
      title: l.title,
      tiers: [
        { name: l.tier1Name, options: l.tier1Options },
        { name: l.tier2Name, options: l.tier2Options },
      ],
      variations: l.variations.map((v) => ({
        id: v.id,
        sku: v.product.productCode,
        options: [v.tier1Option, v.tier2Option],
        priceSen: effectivePriceSen(v, factors),
        overridden: v.priceOverrideSen !== null,
        onSale: v.product.onSale,
      })),
    }));
  });

  app.put('/admin/variations/:id/price', { preHandler: admin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { priceSen } = z.object({ priceSen: z.number().int().positive().nullable() }).parse(req.body);
    return setVariationPrice(deps, id, priceSen);
  });

  app.put('/admin/pricing/:channel', { preHandler: admin }, async (req) => {
    const { channel } = z.object({ channel: channelSchema }).parse(req.params);
    const body = z.object({ markup: z.string(), usdMyr: z.string() }).parse(req.body);
    return setChannelFactors(deps, channel, { markupE4: rateFromInput(body.markup), usdMyrE4: rateFromInput(body.usdMyr) });
  });

  app.post('/admin/price-sync/run', { preHandler: admin }, async () => runPriceSync(deps));

  // ── Orders ──
  app.post('/website/orders', { preHandler: website }, async (req, reply) => {
    const body = z
      .object({
        orderNo: z.string().min(1).max(64),
        buyerEmail: z.email(),
        paymentRef: z.string().min(1).max(100),
        items: z.array(z.object({ variationId: z.number().int().positive(), quantity: z.number().int().min(1).max(20) })).min(1),
      })
      .parse(req.body);
    const res = await placeWebsiteOrder(deps, body);
    if (res.created) opts.onOrderCreated?.();
    return reply.status(res.created ? 201 : 200).send(res);
  });

  app.get('/website/orders/:orderNo', { preHandler: website }, async (req) => {
    const { orderNo } = z.object({ orderNo: z.string() }).parse(req.params);
    const order = await deps.db.order.findUnique({ where: { channel_externalOrderNo: { channel: 'WEBSITE', externalOrderNo: orderNo } } });
    if (!order) throw new DomainError('NOT_FOUND', 'Order not found', 404);
    return getOrderView(deps, order.id);
  });

  app.post('/website/orders/:orderNo/refunds', { preHandler: website }, async (req) => {
    const { orderNo } = z.object({ orderNo: z.string() }).parse(req.params);
    const body = z.object({ refundRequestId: z.string().min(1).max(100), unitIds: z.array(z.number().int().positive()).min(1), reason: z.string().max(500).optional() }).parse(req.body);
    return requestWebsiteRefund(deps, { orderNo, ...body });
  });

  app.get('/admin/orders/:id', { preHandler: admin }, async (req) => getOrderView(deps, idParam.parse(req.params).id));
  app.get('/admin/orders/:id/profit', { preHandler: admin }, async (req) => orderProfit(deps.db, idParam.parse(req.params).id));
  app.post('/admin/orders/:id/finance-sync', { preHandler: admin }, async (req) => ({ entries: await syncFinance(deps, idParam.parse(req.params).id) }));
  // After OUTCOME_UNKNOWN the admin must confirm with the provider that nothing was bought (otherwise 409).
  app.post('/admin/units/:id/retry', { preHandler: admin }, async (req) => {
    const body = z.object({ confirmedNotBought: z.boolean().optional() }).parse(req.body ?? {});
    return { result: await retryFailedUnit(deps, idParam.parse(req.params).id, body.confirmedNotBought ? { confirmedNotBought: true } : {}) };
  });
  app.post('/admin/dispatch/run', { preHandler: admin }, async () => dispatchDueUnits(deps));

  // ── Refunds ──
  app.post('/admin/refunds/:id/approve', { preHandler: admin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({ buyerRefundSenByUnit: z.record(z.string(), z.number().int().min(0)).optional() }).parse(req.body ?? {});
    const overrides = body.buyerRefundSenByUnit ? Object.fromEntries(Object.entries(body.buyerRefundSenByUnit).map(([k, v]) => [Number(k), v])) : undefined;
    await approveRefund(deps, id, overrides);
    return { ok: true };
  });
  app.post('/admin/refunds/:id/reject', { preHandler: admin }, async (req) => {
    await rejectRefund(deps, idParam.parse(req.params).id);
    return { ok: true };
  });
  app.post('/admin/refund-units/:id/provider-credit', { preHandler: admin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const body = z.object({ creditUsdCents: z.number().int().min(0), note: z.string().max(500).optional() }).parse(req.body);
    await recordProviderCredit(deps, id, body.creditUsdCents, body.note);
    return { ok: true };
  });

  // ── Reports ──
  app.get('/admin/reports/profit', { preHandler: admin }, async (req) => {
    const q = z.object({ from: z.iso.date(), to: z.iso.date() }).parse(req.query);
    // Dates are Malaysia calendar days: [from 00:00 MYT, to 00:00 MYT).
    return profitReport(deps.db, new Date(`${q.from}T00:00:00+08:00`), new Date(`${q.to}T00:00:00+08:00`));
  });

  // ── Webhooks ──
  app.post('/webhooks/provider', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const res = await handleProviderWebhook(deps, body);
    return reply.status(res.httpStatus).send(res.reply);
  });

  for (const channel of ['SHOPEE', 'LAZADA'] as const) {
    const path = `/webhooks/${channel.toLowerCase()}`;
    app.post(path, async (req, reply) => {
      const res = await handleMarketplacePush(deps, channel, {
        url: `${opts.publicBaseUrl}${path}`,
        rawBody: req.rawBody ?? '',
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
      });
      if (res.result === 'INGESTED') opts.onOrderCreated?.();
      return reply.status(res.httpStatus).send({ result: res.result });
    });
  }

  return app;
}
