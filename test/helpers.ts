import { PrismaClient, type Channel } from '@prisma/client';
import { DEFAULT_FACTORS } from '../src/domain/money.js';
import { FakeMarketplace } from '../src/integrations/marketplace/fake.js';
import { FakeProvider } from '../src/integrations/provider/fake.js';
import { RecordingDeliverer, silentLogger, uuidV4, type Deps } from '../src/services/deps.js';
import { handleProviderWebhook, type WebhookResult } from '../src/services/provider-webhook.js';
import { TEST_DATABASE_URL } from './global-setup.js';

export const WEBHOOK_SECRET = 'test-webhook-secret';
/** Fixed start time (2026-03-01 10:00 MYT); tests never depend on the wall clock. */
export const T0 = new Date('2026-03-01T02:00:00Z');

export class Clock {
  constructor(public t: number = T0.getTime()) {}
  now = (): Date => new Date(this.t);
  advance(ms: number): void {
    this.t += ms;
  }
}

let shared: PrismaClient | null = null;
export function testDb(): PrismaClient {
  shared ??= new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
  return shared;
}

export interface TestDeps extends Deps {
  provider: FakeProvider;
  marketplaces: { SHOPEE: FakeMarketplace; LAZADA: FakeMarketplace };
  deliverer: RecordingDeliverer;
  clock: Clock;
}

export function makeDeps(): TestDeps {
  const clock = new Clock();
  return {
    db: testDb(),
    provider: new FakeProvider(WEBHOOK_SECRET, clock.now),
    marketplaces: { SHOPEE: new FakeMarketplace('SHOPEE'), LAZADA: new FakeMarketplace('LAZADA') },
    deliverer: new RecordingDeliverer(),
    providerWebhookSecret: WEBHOOK_SECRET,
    now: clock.now,
    newKey: uuidV4,
    log: silentLogger,
    clock,
  };
}

/** Clears everything order-related and restores default prices; the catalogue and listings stay. */
export async function resetDb(db: PrismaClient = testDb()): Promise<void> {
  await db.refundUnit.deleteMany();
  await db.refund.deleteMany();
  await db.financeEntry.deleteMany();
  await db.providerEvent.deleteMany();
  await db.purchaseAttempt.deleteMany();
  await db.esimUnit.deleteMany();
  await db.orderItem.deleteMany();
  await db.order.deleteMany();
  await db.priceSyncTask.deleteMany();
  await db.variation.updateMany({ data: { priceOverrideSen: null } });
  await db.pricingConfig.updateMany({ data: DEFAULT_FACTORS });
}

export async function variationFor(channel: Channel, productCode: string) {
  return testDb().variation.findUniqueOrThrow({
    where: { channel_productId: { channel, productId: (await testDb().providerProduct.findUniqueOrThrow({ where: { productCode } })).id } },
    include: { product: true },
  });
}

/** Sends every webhook the fake provider has produced so far, in order. */
export async function deliverProviderEvents(deps: TestDeps): Promise<WebhookResult[]> {
  const out: WebhookResult[] = [];
  for (const e of deps.provider.takeEvents()) out.push(await handleProviderWebhook(deps, e));
  return out;
}

export async function unitsOf(orderId: number) {
  return testDb().esimUnit.findMany({ where: { orderItem: { orderId } }, orderBy: { id: 'asc' }, include: { refundUnit: true } });
}

// Real catalogue products used across tests.
export const CN_DAILY_1GB_5D = 'A-0047-ES-AU-K7-MQ-D-5D/60D-1GB';
export const TH_DATA_10GB_7D = 'A-0021-ES-AU-T-ab2-7D/60D-10GB';
