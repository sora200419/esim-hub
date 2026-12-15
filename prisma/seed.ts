import { PrismaClient } from '@prisma/client';
import { loadDotEnv } from '../src/config.js';
import { loadCatalogue } from '../src/domain/catalogue-file.js';
import { seedCatalogue } from '../src/services/catalogue.js';

/** Imports the provider catalogue, default pricing (×1.5, 1 USD = 4.00 MYR) and the listings for all three channels. Safe to re-run. */
async function main(): Promise<void> {
  loadDotEnv();
  const db = new PrismaClient();
  try {
    const products = loadCatalogue();
    const counts = await seedCatalogue(db, products);
    const variations = await db.variation.groupBy({ by: ['channel'], _count: true });
    console.log(`Imported ${products.length} provider products.`);
    for (const v of variations) console.log(`  ${v.channel}: ${counts[v.channel]} listings, ${v._count} variations`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((e: unknown) => {
  console.error('Seed failed:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
