/**
 * End-to-end walk-through against the local database with the fake provider and
 * fake marketplaces (no credentials needed). Run after `npm run setup`:
 *
 *   npm run demo
 *
 * 1. a website order (2 eSIMs) is bought, issued by webhook and delivered;
 * 2. a Shopee order (3 eSIMs) arrives by signed push, a duplicate push and a poll change nothing;
 * 3. Shopee refunds 1 of the 3 (the unused one) — its QR disappears, the other two stay;
 * 4. Shopee settles the escrow, an admin keys in the provider credit;
 * 5. profit per order and the daily report are printed.
 * Order numbers (ours and the fake provider's) carry a run id, so the demo can be re-run on the same database.
 */
import { PrismaClient } from '@prisma/client';
import { loadDotEnv } from '../src/config.js';
import { formatSen } from '../src/domain/money.js';
import { FakeMarketplace } from '../src/integrations/marketplace/fake.js';
import { FakeProvider } from '../src/integrations/provider/fake.js';
import { errorSummary, RecordingDeliverer, silentLogger, uuidV4, type Deps } from '../src/services/deps.js';
import { handleMarketplacePush, pollMarketplace, syncFinance } from '../src/services/marketplace-sync.js';
import { dispatchDueUnits, getOrderView, placeWebsiteOrder } from '../src/services/orders.js';
import { myDay, orderProfit, profitReport } from '../src/services/profit.js';
import { handleProviderWebhook } from '../src/services/provider-webhook.js';
import { recordProviderCredit } from '../src/services/refunds.js';

const CN_DAILY_1GB_5D = 'A-0047-ES-AU-K7-MQ-D-5D/60D-1GB';
const TH_DATA_10GB_7D = 'A-0021-ES-AU-T-ab2-7D/60D-10GB';
const WEBHOOK_SECRET = 'demo-webhook-secret';

async function main(): Promise<void> {
  loadDotEnv();
  const db = new PrismaClient();
  const runId = Date.now().toString(36).toUpperCase();
  // The run id also prefixes the fake provider's order numbers, so a second run never reuses one (providerOrderNo is unique).
  const provider = new FakeProvider(WEBHOOK_SECRET, () => new Date(), runId);
  const shopee = new FakeMarketplace('SHOPEE');
  const deliverer = new RecordingDeliverer();
  const deps: Deps = { db, provider, marketplaces: { SHOPEE: shopee, LAZADA: new FakeMarketplace('LAZADA') }, deliverer, providerWebhookSecret: WEBHOOK_SECRET, now: () => new Date(), newKey: uuidV4, log: silentLogger };
  const flushWebhooks = async () => {
    for (const e of provider.takeEvents()) await handleProviderWebhook(deps, e);
  };

  try {
    if ((await db.variation.count()) === 0) throw new Error('No listings in the database — run `npm run setup` first');

    console.log('\n1) Website order: 2 × Thailand 10GB / 7 days');
    const th = await db.variation.findFirstOrThrow({ where: { channel: 'WEBSITE', product: { productCode: TH_DATA_10GB_7D } } });
    const web = await placeWebsiteOrder(deps, { orderNo: `WEB-${runId}`, buyerEmail: 'buyer@example.com', paymentRef: `PAY-${runId}`, items: [{ variationId: th.id, quantity: 2 }] });
    await dispatchDueUnits(deps);
    await flushWebhooks();
    console.log(`   paid ${formatSen(web.totalSen)}; provider order/create calls: ${provider.createCalls}; eSIMs delivered: ${deliverer.sent.length}`);

    console.log('\n2) Shopee order: 3 × China 1GB/day, 5 days, via signed push (sent twice) + polling');
    const orderSn = `SHP-${runId}`;
    shopee.orders.set(orderSn, { externalOrderNo: orderSn, externalStatus: 'READY_TO_SHIP', readyToFulfil: true, cancelled: false, placedAt: new Date(), lines: [{ sellerSku: CN_DAILY_1GB_5D, quantity: 3, unitPriceSen: 2100 }], raw: {} });
    const url = 'http://localhost:3000/webhooks/shopee';
    const raw = JSON.stringify({ code: 3, shop_id: 1, timestamp: Math.floor(Date.now() / 1000), data: { ordersn: orderSn, status: 'READY_TO_SHIP' } });
    const p1 = await handleMarketplacePush(deps, 'SHOPEE', { url, rawBody: raw, authorization: shopee.signPush(url, raw) });
    const p2 = await handleMarketplacePush(deps, 'SHOPEE', { url, rawBody: raw, authorization: shopee.signPush(url, raw) });
    const polled = await pollMarketplace(deps, 'SHOPEE', new Date(Date.now() - 60_000), new Date());
    const forged = await handleMarketplacePush(deps, 'SHOPEE', { url, rawBody: raw, authorization: 'deadbeef' });
    console.log(`   push #1: ${p1.result}, push #2: ${p2.result}, poll: ${JSON.stringify(polled)}, forged push: HTTP ${forged.httpStatus}`);
    const before = provider.createCalls;
    await dispatchDueUnits(deps);
    await flushWebhooks();
    const shopeeOrder = await db.order.findUniqueOrThrow({ where: { channel_externalOrderNo: { channel: 'SHOPEE', externalOrderNo: orderSn } } });
    const units = await db.esimUnit.findMany({ where: { orderItem: { orderId: shopeeOrder.id } }, orderBy: { id: 'asc' } });
    console.log(`   eSIMs bought for this order: ${provider.createCalls - before} (one per unit, never more)`);

    console.log('\n3) Buyer activates two eSIMs, then Shopee refunds 1 of the 3');
    for (const u of units.slice(0, 2)) await handleProviderWebhook(deps, provider.orderStatusEvent(u.providerOrderNo!, 'INUSE', new Date()));
    shopee.refunds.set(`RET-${runId}`, { externalRefundId: `RET-${runId}`, externalOrderNo: orderSn, status: 'APPROVED', buyerRefundSen: 2100, lines: [{ sellerSku: CN_DAILY_1GB_5D, quantity: 1 }] });
    const rawRefund = JSON.stringify({ code: 29, data: { return_sn: `RET-${runId}`, ordersn: orderSn } });
    await handleMarketplacePush(deps, 'SHOPEE', { url, rawBody: rawRefund, authorization: shopee.signPush(url, rawRefund) });
    const view = await getOrderView(deps, shopeeOrder.id);
    for (const e of view.items[0]!.esims) console.log(`   eSIM ${e.unitId}: ${e.status.padEnd(8)} QR ${e.qrCode ? 'shown' : 'hidden'}`);

    console.log('\n4) Shopee settles; admin records what the provider credited for the refunded eSIM');
    shopee.finance.set(orderSn, [{ source: 'SHOPEE_ESCROW', externalRef: orderSn, amountSen: 3 * 2100 - 2100 - 504, description: 'escrow_amount', occurredAt: new Date() }]);
    await syncFinance(deps, shopeeOrder.id);
    const refunded = await db.refundUnit.findFirstOrThrow({ where: { refund: { externalRefundId: `RET-${runId}` } }, include: { unit: true } });
    await recordProviderCredit(deps, refunded.id, refunded.unit.costUsdCents, 'unused eSIM, full credit');

    console.log('\n5) Profit per order (MYR)');
    for (const id of [web.orderId, shopeeOrder.id]) {
      const p = await orderProfit(db, id);
      console.log(
        `   order ${id} (${p.channel}): income ${formatSen(p.incomeSen)} [${p.incomeSource}] − eSIM cost ${formatSen(p.esimCostSen)} + provider credit ${formatSen(p.providerCreditSen)} = profit ${formatSen(p.profitSen)}`,
      );
    }
    const today = myDay(new Date());
    const from = new Date(`${today}T00:00:00+08:00`);
    const rows = await profitReport(db, from, new Date(from.getTime() + 86_400_000));
    console.log(`\n   Report for ${today} (MYT), all orders in the database that day:`);
    console.table(rows.map((r) => ({ channel: r.channel, destination: r.destination, orders: r.orders, sold: r.esimsSold, refunded: r.esimsRefunded, income: formatSen(r.incomeSen), cost: formatSen(r.esimCostSen), profit: formatSen(r.profitSen) })));
  } finally {
    await db.$disconnect();
  }
}

main().catch((e: unknown) => {
  console.error('Demo failed:', errorSummary(e));
  process.exitCode = 1;
});
