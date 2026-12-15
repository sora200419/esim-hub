import { PrismaClient } from '@prisma/client';
import { loadConfig, loadDotEnv } from './config.js';
import { buildApp } from './http/app.js';
import { FakeMarketplace } from './integrations/marketplace/fake.js';
import { LazadaClient } from './integrations/marketplace/lazada.js';
import { ShopeeClient } from './integrations/marketplace/shopee.js';
import { HttpProviderClient } from './integrations/provider/client.js';
import { FakeProvider } from './integrations/provider/fake.js';
import { consoleLogger, errorSummary, RecordingDeliverer, uuidV4, type Deps } from './services/deps.js';
import { pollMarketplace } from './services/marketplace-sync.js';
import { deliverPending, dispatchDueUnits, reconcileSubmitted } from './services/orders.js';
import { runPriceSync } from './services/pricing.js';

loadDotEnv();
const config = loadConfig();
const db = new PrismaClient();

const deps: Deps = {
  db,
  provider:
    config.provider.mode === 'http'
      ? new HttpProviderClient({ baseUrl: config.provider.baseUrl, accountId: config.provider.accountId, secret: config.provider.secret, timeoutMs: config.provider.timeoutMs })
      : new FakeProvider(config.provider.webhookSecret, () => new Date(), Date.now().toString(36).toUpperCase()),
  marketplaces:
    config.marketplaces.mode === 'http'
      ? { SHOPEE: new ShopeeClient(config.marketplaces.shopee), LAZADA: new LazadaClient(config.marketplaces.lazada) }
      : { SHOPEE: new FakeMarketplace('SHOPEE'), LAZADA: new FakeMarketplace('LAZADA') },
  deliverer: new RecordingDeliverer(),
  providerWebhookSecret: config.provider.webhookSecret,
  now: () => new Date(),
  newKey: uuidV4,
  log: consoleLogger,
};

// One worker loop per process; a tick never overlaps the previous one.
// Each job is caught on its own, so one failing job (e.g. the provider lookup) never stops the others.
let busy = false;
async function tick(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const jobs: Array<[string, () => Promise<unknown>]> = [
      ['dispatch', () => dispatchDueUnits(deps)],
      ['reconcile', () => reconcileSubmitted(deps)],
      ['deliver', () => deliverPending(deps)],
      ['price-sync', () => runPriceSync(deps)],
    ];
    for (const [job, run] of jobs) {
      try {
        await run();
      } catch (e) {
        deps.log.error('worker job failed', { job, error: errorSummary(e) });
      }
    }
  } finally {
    busy = false;
  }
}

// Polling fallback for lost marketplace pushes: last 15 minutes, every 5 minutes (overlap is harmless: ingest is idempotent).
async function poll(): Promise<void> {
  const to = new Date();
  const from = new Date(to.getTime() - 15 * 60_000);
  for (const channel of ['SHOPEE', 'LAZADA'] as const) {
    try {
      deps.log.info('poll', { channel, ...(await pollMarketplace(deps, channel, from, to)) });
    } catch (e) {
      deps.log.error('poll failed', { channel, error: errorSummary(e) });
    }
  }
}

const app = buildApp(deps, {
  adminToken: config.adminToken,
  websiteApiToken: config.websiteApiToken,
  publicBaseUrl: config.publicBaseUrl,
  onOrderCreated: () => void tick(),
});

const timers = [setInterval(() => void tick(), 5_000), setInterval(() => void poll(), 5 * 60_000)];

async function shutdown(signal: string): Promise<void> {
  deps.log.info('shutting down', { signal });
  timers.forEach(clearInterval);
  await app.close();
  await db.$disconnect();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.port, host: '0.0.0.0' });
deps.log.info('listening', { port: config.port, provider: config.provider.mode, marketplaces: config.marketplaces.mode });
