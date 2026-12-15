import type { Channel, Prisma } from '@prisma/client';
import { defaultPriceSen, usdCentsToSen, type PriceFactors } from '../domain/money.js';
import { validateListing } from '../grouping/build.js';
import { factorsFor } from './catalogue.js';
import { DomainError, errorSummary, type Deps } from './deps.js';

export function effectivePriceSen(v: { priceOverrideSen: number | null; product: { costUsdCents: number } }, f: PriceFactors): number {
  return v.priceOverrideSen ?? defaultPriceSen(v.product.costUsdCents, f);
}

const listingWithPrices = { variations: { include: { product: true } } } satisfies Prisma.ListingInclude;

/** Checks the channel rules (SKU count, Shopee's 7× range) for a listing with a hypothetical price change applied. */
function assertListingStillValid(
  listing: Prisma.ListingGetPayload<{ include: typeof listingWithPrices }>,
  factors: PriceFactors,
  override?: { variationId: number; priceOverrideSen: number | null },
): void {
  const variations = listing.variations.map((v) => ({
    tier1Option: v.tier1Option,
    tier2Option: v.tier2Option,
    priceSen: effectivePriceSen(v.id === override?.variationId ? { ...v, priceOverrideSen: override.priceOverrideSen } : v, factors),
  }));
  const errors = validateListing({
    channel: listing.channel,
    tier1Options: listing.tier1Options as string[],
    tier2Options: listing.tier2Options as string[],
    variations,
  });
  if (errors.length) throw new DomainError('LISTING_RULES_BROKEN', `"${listing.title}" would break ${listing.channel} rules: ${errors.join('; ')}`);
}

/** Admin sets (or clears, with null) a variation's price on its channel. Marketplace prices are queued for push. */
export async function setVariationPrice(deps: Deps, variationId: number, priceOverrideSen: number | null): Promise<{ priceSen: number }> {
  if (priceOverrideSen !== null && (!Number.isInteger(priceOverrideSen) || priceOverrideSen <= 0)) {
    throw new DomainError('INVALID_PRICE', 'priceSen must be a positive integer (sen) or null');
  }
  const variation = await deps.db.variation.findUnique({ where: { id: variationId }, include: { product: true, listing: { include: listingWithPrices } } });
  if (!variation) throw new DomainError('NOT_FOUND', `Variation ${variationId} not found`, 404);
  const factors = await factorsFor(deps.db, variation.channel);
  if (priceOverrideSen !== null && priceOverrideSen < usdCentsToSen(variation.product.costUsdCents, factors.usdMyrE4)) {
    throw new DomainError('BELOW_COST', `Price ${priceOverrideSen} sen is below the eSIM cost`);
  }
  assertListingStillValid(variation.listing, factors, { variationId, priceOverrideSen });

  await deps.db.$transaction(async (tx) => {
    await tx.variation.update({ where: { id: variationId }, data: { priceOverrideSen } });
    if (variation.channel !== 'WEBSITE') await tx.priceSyncTask.create({ data: { variationId, channel: variation.channel, nextAttemptAt: deps.now() } });
  });
  return { priceSen: effectivePriceSen({ ...variation, priceOverrideSen }, factors) };
}

/** Changes a channel's markup / FX. Rejected if any listing (with its overrides) would break the channel's rules. */
export async function setChannelFactors(deps: Deps, channel: Channel, factors: PriceFactors): Promise<{ queued: number }> {
  for (const v of [factors.markupE4, factors.usdMyrE4]) {
    if (!Number.isInteger(v) || v <= 0) throw new DomainError('INVALID_RATE', 'markup and FX must be positive');
  }
  const listings = await deps.db.listing.findMany({ where: { channel }, include: listingWithPrices });
  for (const l of listings) assertListingStillValid(l, factors);
  return deps.db.$transaction(async (tx) => {
    await tx.pricingConfig.upsert({ where: { channel }, create: { channel, ...factors }, update: factors });
    if (channel === 'WEBSITE') return { queued: 0 };
    const affected = await tx.variation.findMany({ where: { channel, priceOverrideSen: null }, select: { id: true } });
    await tx.priceSyncTask.createMany({ data: affected.map((v) => ({ variationId: v.id, channel, nextAttemptAt: deps.now() })) });
    return { queued: affected.length };
  });
}

const MAX_SYNC_ATTEMPTS = 8;

/**
 * Pushes queued price changes to Shopee / Lazada. Each task is leased (nextAttemptAt
 * moved forward) before the call so two workers never push the same task. The price
 * sent is the one computed now, and every task of that variation that was pending
 * BEFORE the price was read is closed with it, so a burst of edits becomes one push
 * of the latest price. (Each task is written in the same transaction as its price
 * change, so a task in that snapshot has its change visible to the read that follows;
 * a change committed after the snapshot keeps its own task and is pushed next.)
 * A failure backs off the whole snapshot together, so a broken API is not hit once
 * per queued edit. The server runs one sync loop at a time.
 */
export async function runPriceSync(deps: Deps, limit = 50): Promise<{ pushed: number; failed: number }> {
  const now = deps.now();
  const due = await deps.db.priceSyncTask.findMany({ where: { status: 'PENDING', nextAttemptAt: { lte: now } }, orderBy: { id: 'asc' }, take: limit });
  let pushed = 0;
  let failed = 0;
  for (const task of due) {
    const lease = await deps.db.priceSyncTask.updateMany({
      where: { id: task.id, status: 'PENDING', nextAttemptAt: { lte: now } },
      data: { nextAttemptAt: new Date(now.getTime() + 60_000), attempts: { increment: 1 } },
    });
    if (lease.count === 0) continue;
    // Snapshot first, price read second (see above).
    const covered = await deps.db.priceSyncTask.findMany({ where: { variationId: task.variationId, status: 'PENDING' }, select: { id: true } });
    const coveredIds = covered.map((c) => c.id);
    try {
      const v = await deps.db.variation.findUniqueOrThrow({ where: { id: task.variationId }, include: { product: true, listing: true } });
      const priceSen = effectivePriceSen(v, await factorsFor(deps.db, v.channel));
      const client = deps.marketplaces[v.channel as 'SHOPEE' | 'LAZADA'];
      await client.updatePrice({ externalItemId: v.listing.externalItemId, externalSkuId: v.externalSkuId, sellerSku: v.product.productCode, priceSen });
      await deps.db.priceSyncTask.updateMany({ where: { id: { in: coveredIds }, status: 'PENDING' }, data: { status: 'DONE', pushedPriceSen: priceSen, lastError: null } });
      pushed++;
    } catch (e) {
      failed++;
      const attempts = task.attempts + 1;
      const message = errorSummary(e);
      await deps.db.priceSyncTask.updateMany({
        where: { id: { in: coveredIds }, status: 'PENDING' },
        data:
          attempts >= MAX_SYNC_ATTEMPTS
            ? { status: 'FAILED', lastError: message }
            : { lastError: message, nextAttemptAt: new Date(now.getTime() + Math.min(3_600_000, 30_000 * 2 ** attempts)) },
      });
      deps.log.warn('price push failed', { taskId: task.id, attempts, error: message });
    }
  }
  return { pushed, failed };
}
