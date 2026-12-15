/**
 * Profit & refund report by Malaysian calendar day × channel × destination.
 *
 *   npm run report -- 2026-03-01 2026-03-31     (both dates inclusive, MYT)
 *   npm run report                              (today, MYT)
 */
import { PrismaClient } from '@prisma/client';
import { loadDotEnv } from '../src/config.js';
import { formatSen } from '../src/domain/money.js';
import { myDay, profitReport } from '../src/services/profit.js';
import { errorSummary } from '../src/services/deps.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function main(): Promise<void> {
  loadDotEnv();
  const [fromArg = myDay(new Date()), toArg = fromArg] = process.argv.slice(2);
  if (!DATE.test(fromArg) || !DATE.test(toArg)) throw new Error('Usage: npm run report -- YYYY-MM-DD [YYYY-MM-DD]');
  const from = new Date(`${fromArg}T00:00:00+08:00`);
  const to = new Date(new Date(`${toArg}T00:00:00+08:00`).getTime() + 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw new Error('Invalid date range');

  const db = new PrismaClient();
  try {
    const rows = await profitReport(db, from, to);
    if (rows.length === 0) {
      console.log(`No orders between ${fromArg} and ${toArg} (MYT).`);
      return;
    }
    console.table(
      rows.map((r) => ({
        day: r.day,
        channel: r.channel,
        destination: r.destination,
        orders: r.orders,
        sold: r.esimsSold,
        refunded: r.esimsRefunded,
        'refund rate': `${(r.refundRate * 100).toFixed(1)}%`,
        income: formatSen(r.incomeSen),
        'eSIM cost': formatSen(r.esimCostSen),
        'provider credit': formatSen(r.providerCreditSen),
        profit: formatSen(r.profitSen),
        margin: `${r.marginPct.toFixed(1)}%`,
        'estimated orders': r.estimatedOrders,
      })),
    );
    console.log('Income is the settled channel payout where available; "estimated orders" are not settled yet (fees unknown).');
  } finally {
    await db.$disconnect();
  }
}

main().catch((e: unknown) => {
  console.error('Report failed:', errorSummary(e));
  process.exitCode = 1;
});
