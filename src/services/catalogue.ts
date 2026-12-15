import type { Channel, Prisma, PrismaClient } from '@prisma/client';
import type { NormalizedProduct } from '../domain/catalogue.js';
import { DEFAULT_FACTORS, defaultPriceSen, type PriceFactors } from '../domain/money.js';
import { buildChannelListings, CHANNELS, type ListingPlan } from '../grouping/build.js';

/** Upserts the provider catalogue. Products missing from the feed are marked not on sale (never deleted: orders reference them). */
const BULK = { timeout: 120_000, maxWait: 10_000 };

export async function importCatalogue(db: PrismaClient, products: NormalizedProduct[]): Promise<{ upserted: number; retired: number }> {
  return db.$transaction((tx) => importCatalogueTx(tx, products), BULK);
}

async function importCatalogueTx(db: Prisma.TransactionClient, products: NormalizedProduct[]): Promise<{ upserted: number; retired: number }> {
  for (const p of products) {
    const data = {
      providerName: p.providerName,
      type: p.type,
      destination: p.destination,
      dataMb: p.dataMb,
      days: p.days,
      validityDays: p.validityDays,
      costUsdCents: p.costUsdCents,
      activeType: p.activeType,
      onSale: true,
      raw: p.raw as object,
    };
    await db.providerProduct.upsert({ where: { productCode: p.productCode }, create: { productCode: p.productCode, ...data }, update: data });
  }
  const retired = await db.providerProduct.updateMany({
    where: { productCode: { notIn: products.map((p) => p.productCode) }, onSale: true },
    data: { onSale: false },
  });
  return { upserted: products.length, retired: retired.count };
}

export async function ensurePricingConfigs(db: PrismaClient, factors: PriceFactors = DEFAULT_FACTORS): Promise<void> {
  for (const channel of CHANNELS) {
    await db.pricingConfig.upsert({ where: { channel }, create: { channel, ...factors }, update: {} });
  }
}

export async function factorsFor(db: PrismaClient, channel: Channel): Promise<PriceFactors> {
  const c = await db.pricingConfig.findUnique({ where: { channel } });
  if (!c) throw new Error(`No pricing config for ${channel}; run the seed`);
  return { markupE4: c.markupE4, usdMyrE4: c.usdMyrE4 };
}

/**
 * Builds the listing plan for a channel and stores it. Idempotent: listings are
 * keyed by (channel, groupKey) and variations by (channel, productId), so a
 * re-run only adds what is missing. Re-grouping already published listings is
 * deliberately not automatic (it would change live marketplace items).
 */
export async function publishListings(db: PrismaClient, channel: Channel, products: NormalizedProduct[]): Promise<ListingPlan[]> {
  const factors = await factorsFor(db, channel);
  const plans = buildChannelListings(products, channel, (p) => defaultPriceSen(p.costUsdCents, factors));
  const productIds = new Map((await db.providerProduct.findMany({ select: { id: true, productCode: true } })).map((r) => [r.productCode, r.id]));
  await db.$transaction((tx) => storePlans(tx, channel, plans, productIds), BULK);
  return plans;
}

async function storePlans(db: Prisma.TransactionClient, channel: Channel, plans: ListingPlan[], productIds: Map<string, number>): Promise<void> {
  for (const plan of plans) {
    const listing = await db.listing.upsert({
      where: { channel_groupKey: { channel, groupKey: plan.groupKey } },
      create: {
        channel,
        groupKey: plan.groupKey,
        destination: plan.destination,
        type: plan.type,
        title: plan.title,
        tier1Name: plan.tier1Name,
        tier1Options: plan.tier1Options,
        tier2Name: plan.tier2Name,
        tier2Options: plan.tier2Options,
      },
      update: {},
    });
    for (const v of plan.variations) {
      const productId = productIds.get(v.productCode);
      if (productId === undefined) throw new Error(`Product ${v.productCode} not imported`);
      await db.variation.upsert({
        where: { channel_productId: { channel, productId } },
        create: { listingId: listing.id, channel, productId, tier1Option: v.tier1Option, tier2Option: v.tier2Option },
        update: {},
      });
    }
  }
}

export async function seedCatalogue(db: PrismaClient, products: NormalizedProduct[]): Promise<Record<Channel, number>> {
  await importCatalogue(db, products);
  await ensurePricingConfigs(db);
  const counts = {} as Record<Channel, number>;
  for (const channel of CHANNELS) counts[channel] = (await publishListings(db, channel, products)).length;
  return counts;
}
