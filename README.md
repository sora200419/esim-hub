# eSIM Hub: listings, pricing, orders, refunds and profit for three channels

This backend resells one provider's travel eSIMs on **our website**, **Shopee MY** and **Lazada MY**. It covers:

- grouping the provider's 570 products into listings each platform accepts;
- pricing in MYR, with admin overrides;
- buying one eSIM per unit sold, safe against duplicates and retries;
- the three refund cases;
- profit per order and a daily report.

Assignment: [docs/ASSIGNMENT.md](docs/ASSIGNMENT.md) · Provider API: [docs/provider-api.md](docs/provider-api.md)

## Quick start (clean machine)

You need **Node.js 22.12 or later** (developed on 22.15.0) and npm. Nothing else: the database is a SQLite file, so there is no Docker or database server to set up.

```bash
git clone <this repo> esim-hub && cd esim-hub
cp .env.example .env          # Windows PowerShell: Copy-Item .env.example .env
npm ci                        # exact versions from package-lock.json
npm run setup                 # create prisma/dev.db (migrations) + seed 570 products, prices, listings
npm test                      # 138 tests (uses its own prisma/test.db)
npm run demo                  # end-to-end walk-through: orders, duplicates, partial refund, profit, report
npm run dev                   # API on http://localhost:3000
```

The defaults in `.env.example` run everything offline:

- `PROVIDER_MODE=fake` uses an in-process provider simulator. It signs webhooks exactly as the spec describes.
- `MARKETPLACE_MODE=fake` uses in-memory Shopee/Lazada stubs.

Switching either to `http` calls the real APIs. Startup then refuses to run unless every credential that mode needs is set. Before going beyond a local run, replace `ADMIN_TOKEN`, `WEBSITE_API_TOKEN` and `PROVIDER_WEBHOOK_SECRET` with long random values.

| Command | What it does |
|---|---|
| `npm run setup` | `prisma migrate deploy` + seed (safe to re-run) |
| `npm run listings` | prints the listing plan for all channels; `-- --write` regenerates [docs/LISTINGS.md](docs/LISTINGS.md) and the tables below; exits 1 if any listing breaks a platform rule |
| `npm run demo` | the scenarios below, against `prisma/dev.db`, with printed results |
| `npm run report -- 2026-12-01 2026-12-31` | profit and refund-rate report by Malaysian day × channel × destination |
| `npm test` / `npm run typecheck` | Vitest suite / `tsc --noEmit` |
| `npm run dev` | Fastify API with the background worker (buys eSIMs, delivers, pushes prices, polls marketplaces) |

## Why this stack

| Choice | Why |
|---|---|
| **TypeScript** (strict, `noUncheckedIndexedAccess`) | Money, ids and state machines benefit from the compiler catching `undefined` and unit mix-ups. |
| **Fastify 5** | Small and fast. It lets us keep the **raw request body**, which marketplace push signatures are computed over, with one content-type parser. Its `inject()` lets the tests call the real routes without opening a port. |
| **Prisma 6** (required) | Pinned to 6.19 rather than 7, because 7 moves to driver adapters and npm's `latest` tag currently points at a release candidate. Prisma 6 is the stable line. |
| **SQLite** | Runs from a clean machine with zero setup, which matters for a take-home. The schema uses no SQLite-only features. Unique constraints and conditional `updateMany` claims are what make the idempotency hold, and they behave the same on PostgreSQL. For production I'd switch the datasource to PostgreSQL (see Next steps). |
| **zod 4** | Validates every HTTP body and query at the edge. Errors come back as `{"error":{"code","message"}}`. |
| **Vitest 4** | Fast TS-native runner. Tests run against a real SQLite database, not mocks, so the unique constraints and transactions under test are the real ones. |

Money is always an **integer in minor units**: `…UsdCents` on the provider side, `…Sen` (MYR) on the selling side. Rates are fixed-point with 4 decimals (`markupE4 = 15000` means ×1.5, `usdMyrE4 = 40000` means 4.0000). No floats touch money: a price is `round(costUsdCents × markupE4 × usdMyrE4 / 10⁸)` in sen.

## Listing grouping

### How it is grouped

1. **Normalise** each product. The fields are:
   - destination: sorted ISO codes, so HK + MO becomes `HK-MO`;
   - type: day pass or data plan;
   - data: per day for day passes, total for data plans; a missing `highSpeed` on a day pass means Unlimited;
   - days;
   - cost in USD cents.

   The products are then split into **10 groups**, one per destination × type. A listing never mixes destinations or types.
2. Each group is a **grid**: rows are data sizes and columns are day counts, and each cell is one product. For example, CN day pass is 4 sizes × 15 day options, and every cell is filled.
3. Each listing is a **rectangle** of contiguous sizes × contiguous days. Two tiers is the platform maximum, so a listing *is* Data × Days. The platforms build SKUs as the cartesian product of the tier options, and a rectangle has no dead combinations. Contiguity keeps titles honest: "1GB/2GB per Day, 3–9 Days".
4. `partitionGrid` ([src/grouping/partition.ts](src/grouping/partition.ts)) finds the **minimum number of rectangles, among banded partitions** (contiguous row bands, each split into contiguous column blocks, tried in both orientations), whose SKU count (rows × cols) and price ratio (max ÷ min) are within the channel limits:
   - It is an exact two-level dynamic programme: contiguous row bands, each cut into contiguous column segments.
   - It runs in both orientations and keeps the better result.
   - Ties go to the plan with the tightest worst-case price range, which shows a tighter range to the buyer.
5. **Feasibility is monotone**: any sub-rectangle of a valid listing is valid. A single product is therefore always a valid listing, so **no product ever has to be dropped**, and none is. Every one of the 570 products is sold on all three channels.

| Channel | Rule applied | Result |
|---|---|---|
| **Shopee** | ≤ 2 tiers, ≤ 50 SKUs, highest ÷ lowest price ≤ 7× | **34 listings**, largest 46 SKUs, widest range 6.3× |
| **Lazada** | ≤ 2 tiers, ≤ 60 SKUs (no price rule) | **11 listings**, every group fits in one listing except HK-MO day pass (120 products, split by days 1–15 / 16–30) |
| **Website** | none | **10 listings**: one per destination × type ("China eSIM Day Pass"), with filters on the page instead of splitting |

The 7× range is what drives the Shopee splits. For example, CN day pass costs 6.60–526.56 MYR, which is 80×. The DP finds that 5 listings is the minimum: 1–2 days with all sizes, then 1GB/2GB and 3GB/Unlimited, each split into 3–9 and 10–30 days.

The rules are enforced in four places:

- `validateListing` checks every generated listing;
- `npm run listings` exits 1 on any violation, and CI runs it;
- a randomised test checks `partitionGrid` on 200 random grids;
- an **admin price override that would break a listing's rule** (for example, pushing a Shopee listing past 7×) is refused with `LISTING_RULES_BROKEN`, and so is a markup/FX change.

Data quality: one product costs more than a longer one of the same size (CN data plan, 1GB: 5 days $1.46 > 7 days $1.40). It is kept, and `npm run listings` flags it for a price override.

### The listings

All prices use the default pricing (cost × 1.5 at 1 USD = 4.00 MYR). Ratios don't change under a uniform markup, so the grouping holds for any default factors.

<!-- LISTINGS:START (generated by `npm run listings -- --write`) -->

#### Summary

| Channel | Limits | Listings | Variations | Products dropped | Largest listing | Widest price range |
|---|---|---|---|---|---|---|
| WEBSITE | no SKU limit | 10 | 570 | 0 | 120 SKUs | 79.8× |
| SHOPEE | ≤ 50 SKUs, ≤ 7× price | 34 | 570 | 0 | 46 SKUs | 6.3× |
| LAZADA | ≤ 60 SKUs | 11 | 570 | 0 | 60 SKUs | 79.8× |

#### WEBSITE

| # | Listing | Tier 1: Data | Tier 2: Days | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | China eSIM Day Pass | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 6.60 – 526.56 (79.8×) |
| 2 | China eSIM Data Plan | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.32 – 230.40 (31.5×) |
| 3 | Hong Kong & Macau eSIM Day Pass | 1GB/day, 2GB/day, 3GB/day, 100GB/day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 120 | 6.72 – 372.36 (55.4×) |
| 4 | Hong Kong & Macau eSIM Data Plan | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 5.16 – 165.48 (32.1×) |
| 5 | Singapore eSIM Day Pass | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.7×) |
| 6 | Singapore eSIM Data Plan | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 7 | Thailand eSIM Day Pass | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.7×) |
| 8 | Thailand eSIM Data Plan | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 9 | Vietnam eSIM Day Pass | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 7.20 – 482.04 (67.0×) |
| 10 | Vietnam eSIM Data Plan | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.56 – 246.36 (32.6×) |

#### SHOPEE

| # | Listing | Tier 1: Data | Tier 2: Days | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | [eSIM] China Daily 1GB/2GB/3GB/Unlimited per Day, 1–2 Days | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1, 2 | 8 | 6.60 – 38.04 (5.8×) |
| 2 | [eSIM] China Daily 1GB/2GB per Day, 3–9 Days | 1GB/day, 2GB/day | 3, 4, 5, 6, 7, 8, 9 | 14 | 14.88 – 63.12 (4.2×) |
| 3 | [eSIM] China Daily 1GB/2GB per Day, 10–30 Days | 1GB/day, 2GB/day | 10, 12, 15, 20, 25, 30 | 12 | 39.72 – 201.72 (5.1×) |
| 4 | [eSIM] China Daily 3GB/Unlimited per Day, 3–9 Days | 3GB/day, Unlimited | 3, 4, 5, 6, 7, 8, 9 | 14 | 29.64 – 157.92 (5.3×) |
| 5 | [eSIM] China Daily 3GB/Unlimited per Day, 10–30 Days | 3GB/day, Unlimited | 10, 12, 15, 20, 25, 30 | 12 | 92.88 – 526.56 (5.7×) |
| 6 | [eSIM] China Data Plan 1GB–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 7.32 – 31.44 (4.3×) |
| 7 | [eSIM] China Data Plan 10GB–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 43.92 – 230.40 (5.2×) |
| 8 | [eSIM] Hong Kong & Macau Daily 1GB/2GB/3GB/100GB per Day, 1–3 Days | 1GB/day, 2GB/day, 3GB/day, 100GB/day | 1, 2, 3 | 12 | 6.72 – 40.32 (6.0×) |
| 9 | [eSIM] Hong Kong & Macau Daily 1GB/2GB/3GB/100GB per Day, 4–7 Days | 1GB/day, 2GB/day, 3GB/day, 100GB/day | 4, 5, 6, 7 | 16 | 14.88 – 89.76 (6.0×) |
| 10 | [eSIM] Hong Kong & Macau Daily 1GB/2GB per Day, 8–30 Days | 1GB/day, 2GB/day | 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 46 | 25.68 – 162.96 (6.3×) |
| 11 | [eSIM] Hong Kong & Macau Daily 3GB/100GB per Day, 8–30 Days | 3GB/day, 100GB/day | 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 46 | 62.04 – 372.36 (6.0×) |
| 12 | [eSIM] Hong Kong & Macau Data Plan 1GB–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 5.16 – 26.88 (5.2×) |
| 13 | [eSIM] Hong Kong & Macau Data Plan 10GB–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 30.00 – 165.48 (5.5×) |
| 14 | [eSIM] Singapore Daily 1GB per Day, 1–6 Days | 1GB/day | 1, 2, 3, 4, 5, 6 | 6 | 4.68 – 21.24 (4.5×) |
| 15 | [eSIM] Singapore Daily 1GB per Day, 7–30 Days | 1GB/day | 7, 8, 9, 10, 12, 15, 20, 25, 30 | 9 | 23.40 – 100.20 (4.3×) |
| 16 | [eSIM] Singapore Daily 2GB/3GB/Unlimited per Day, 1–3 Days | 2GB/day, 3GB/day, Unlimited | 1, 2, 3 | 9 | 8.88 – 39.84 (4.5×) |
| 17 | [eSIM] Singapore Daily 2GB/3GB/Unlimited per Day, 4–10 Days | 2GB/day, 3GB/day, Unlimited | 4, 5, 6, 7, 8, 9, 10 | 21 | 24.60 – 122.88 (5.0×) |
| 18 | [eSIM] Singapore Daily 2GB/3GB/Unlimited per Day, 12–30 Days | 2GB/day, 3GB/day, Unlimited | 12, 15, 20, 25, 30 | 15 | 70.80 – 368.52 (5.2×) |
| 19 | [eSIM] Singapore Data Plan 1GB–10GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB | 3, 5, 7, 10, 15, 30 | 24 | 8.88 – 44.28 (5.0×) |
| 20 | [eSIM] Singapore Data Plan 20GB–50GB, 3–30 Days | 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 18 | 58.92 – 176.88 (3.0×) |
| 21 | [eSIM] Thailand Daily 1GB per Day, 1–6 Days | 1GB/day | 1, 2, 3, 4, 5, 6 | 6 | 4.68 – 21.24 (4.5×) |
| 22 | [eSIM] Thailand Daily 1GB per Day, 7–30 Days | 1GB/day | 7, 8, 9, 10, 12, 15, 20, 25, 30 | 9 | 23.40 – 100.20 (4.3×) |
| 23 | [eSIM] Thailand Daily 2GB/3GB/Unlimited per Day, 1–3 Days | 2GB/day, 3GB/day, Unlimited | 1, 2, 3 | 9 | 8.88 – 39.84 (4.5×) |
| 24 | [eSIM] Thailand Daily 2GB/3GB/Unlimited per Day, 4–10 Days | 2GB/day, 3GB/day, Unlimited | 4, 5, 6, 7, 8, 9, 10 | 21 | 24.60 – 122.88 (5.0×) |
| 25 | [eSIM] Thailand Daily 2GB/3GB/Unlimited per Day, 12–30 Days | 2GB/day, 3GB/day, Unlimited | 12, 15, 20, 25, 30 | 15 | 70.80 – 368.52 (5.2×) |
| 26 | [eSIM] Thailand Data Plan 1GB–10GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB | 3, 5, 7, 10, 15, 30 | 24 | 8.88 – 44.28 (5.0×) |
| 27 | [eSIM] Thailand Data Plan 20GB–50GB, 3–30 Days | 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 18 | 58.92 – 176.88 (3.0×) |
| 28 | [eSIM] Vietnam Daily 1GB/2GB/3GB/Unlimited per Day, 1 Day | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1 | 4 | 7.20 – 26.52 (3.7×) |
| 29 | [eSIM] Vietnam Daily 1GB/2GB per Day, 2–8 Days | 1GB/day, 2GB/day | 2, 3, 4, 5, 6, 7, 8 | 14 | 11.64 – 62.40 (5.4×) |
| 30 | [eSIM] Vietnam Daily 1GB/2GB per Day, 9–30 Days | 1GB/day, 2GB/day | 9, 10, 12, 15, 20, 25, 30 | 14 | 40.20 – 227.40 (5.7×) |
| 31 | [eSIM] Vietnam Daily 3GB/Unlimited per Day, 2–8 Days | 3GB/day, Unlimited | 2, 3, 4, 5, 6, 7, 8 | 14 | 24.24 – 136.44 (5.6×) |
| 32 | [eSIM] Vietnam Daily 3GB/Unlimited per Day, 9–30 Days | 3GB/day, Unlimited | 9, 10, 12, 15, 20, 25, 30 | 14 | 92.04 – 482.04 (5.2×) |
| 33 | [eSIM] Vietnam Data Plan 1GB–5GB, 3–30 Days | 1GB, 3GB, 5GB | 3, 5, 7, 10, 15, 30 | 18 | 7.56 – 37.92 (5.0×) |
| 34 | [eSIM] Vietnam Data Plan 10GB–50GB, 3–30 Days | 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 24 | 43.92 – 246.36 (5.6×) |

#### LAZADA

| # | Listing | Tier 1: Data | Tier 2: Days | SKUs | Price range (MYR) |
|---|---|---|---|---|---|
| 1 | [eSIM] China Daily 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 6.60 – 526.56 (79.8×) |
| 2 | [eSIM] China Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.32 – 230.40 (31.5×) |
| 3 | [eSIM] Hong Kong & Macau Daily 1GB/2GB/3GB/100GB per Day, 1–15 Days | 1GB/day, 2GB/day, 3GB/day, 100GB/day | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15 | 60 | 6.72 – 188.52 (28.1×) |
| 4 | [eSIM] Hong Kong & Macau Daily 1GB/2GB/3GB/100GB per Day, 16–30 Days | 1GB/day, 2GB/day, 3GB/day, 100GB/day | 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30 | 60 | 49.68 – 372.36 (7.5×) |
| 5 | [eSIM] Hong Kong & Macau Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 5.16 – 165.48 (32.1×) |
| 6 | [eSIM] Singapore Daily 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.7×) |
| 7 | [eSIM] Singapore Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 8 | [eSIM] Thailand Daily 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 4.68 – 368.52 (78.7×) |
| 9 | [eSIM] Thailand Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 8.88 – 176.88 (19.9×) |
| 10 | [eSIM] Vietnam Daily 1GB/2GB/3GB/Unlimited per Day, 1–30 Days | 1GB/day, 2GB/day, 3GB/day, Unlimited | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20, 25, 30 | 60 | 7.20 – 482.04 (67.0×) |
| 11 | [eSIM] Vietnam Data Plan 1GB–50GB, 3–30 Days | 1GB, 3GB, 5GB, 10GB, 20GB, 30GB, 50GB | 3, 5, 7, 10, 15, 30 | 42 | 7.56 – 246.36 (32.6×) |

#### Data-quality warnings

- `A-0047-ES-AU-MQ-T-K7-5D/60D-1GB` (1GB, 5 days, $1.46) costs more than `A-0047-ES-AU-MQ-T-K7-7D/60D-1GB` (1GB, 7 days, $1.40): kept, flagged for an admin price override.
<!-- LISTINGS:END -->

## Data model

Full walk-through with invariants: [docs/DATA_MODEL.md](docs/DATA_MODEL.md). Schema: [prisma/schema.prisma](prisma/schema.prisma).

```mermaid
erDiagram
  ProviderProduct ||--o{ Variation : "sold as (once per channel)"
  Listing ||--|{ Variation : has
  Variation ||--o{ PriceSyncTask : "price push outbox"
  Order ||--|{ OrderItem : has
  OrderItem ||--|{ EsimUnit : "one per unit"
  Variation ||--o{ OrderItem : "sold as"
  Order ||--o{ Refund : has
  Refund ||--|{ RefundUnit : covers
  EsimUnit ||--o| RefundUnit : "refunded once"
  EsimUnit ||--o{ PurchaseAttempt : "superseded attempts"
  Order ||--o{ FinanceEntry : "channel money"
```

`PricingConfig` (one row per channel: markup, FX) and `ProviderEvent` (every accepted provider webhook, keyed by its dedupe key) stand alone.

Why it is shaped this way:

- **`EsimUnit` is the centre.** The assignment buys *one eSIM per unit*, so a quantity-3 item is three rows. Each row carries:
  - its own `idempotencyKey` (UUID) and `channelOrderNo`, sent on every `order/create` retry;
  - its own purchase state;
  - its own ICCID and QR (stored against the item it belongs to);
  - the **cost and FX snapshot** taken when the order arrived;
  - `deliveredAt` / `refundedAt`.

  "Refund 1 of 3" is just a refund that covers one unit.
- **`PurchaseAttempt` keeps superseded purchase attempts.** When an admin buys a unit again with a new key, the old key and `channelOrderNo` move here, so a late webhook for the old attempt still finds the unit. Its eSIM is adopted when the buyer has none and no call of the new attempt may have bought one (`PENDING` with no calls, definite `FAILED`, `CANCELLED` with no unknown calls); otherwise it is recorded as an **extra eSIM**: costed in profit, never delivered, logged for an admin. If the unit already holds an eSIM and a different provider order arrives on the current key, that second eSIM is also recorded as an extra eSIM, never dropped, and its status events never overwrite the unit's eSIM status.
- **`Variation` maps one product to one listing on one channel**, enforced by a database constraint: `@@unique([channel, productId])`. `priceOverrideSen` is the admin override; `null` means the channel default from `PricingConfig`. Prices can differ per channel because overrides and factors are per channel.
- **Duplicates are stopped by constraints, not by hoping**:
  - `Order @@unique([channel, externalOrderNo])`;
  - `ProviderEvent.dedupeKey @unique`;
  - `Refund @@unique([channel, externalRefundId])`;
  - `RefundUnit.esimUnitId @unique` (an eSIM is refunded once);
  - `PurchaseAttempt.idempotencyKey` / `channelOrderNo @unique`;
  - `FinanceEntry @@unique([source, externalRef])`.
- **Two refund amounts kept apart**: `RefundUnit.buyerRefundSen` is what the buyer got back. `RefundUnit.providerCreditUsdCents` is what the provider credited us, keyed in by an admin later; `null` means not recorded yet and `0` means nothing back.
- **`FinanceEntry` holds what the channel actually pays us**, signed and in sen:
  - website payment and refunds;
  - Shopee `escrow_amount`;
  - Lazada finance transactions.

  Profit is computed from it rather than from list prices.
- **`PriceSyncTask`** is an outbox. A price change and its "push to Shopee/Lazada" task are written in one transaction. A change is never lost, and stacked edits collapse into one push of the latest price.

## Orders and idempotency

```
website  POST /website/orders ─────────────┐
Shopee   push (signed) ─► fetch order API ─┼─► ingestOrder  ─► Order + OrderItems + one EsimUnit per unit (one transaction)
Lazada   push (signed) ─► fetch order API ─┤        ▲               │
         poll every 5 min (last 15 min) ───┘        │ unique        ▼
                                          (channel, orderNo)   worker: claim PENDING unit ─► order/create(idempotencyKey)
                                                                    │
provider webhook eventType 1 ─► verify md5 sign ─► apply + record event (one transaction) ─► deliver once
```

**Getting the order.** Marketplace orders arrive both ways. A **push** is near real time; we verify the signature on the raw body, then **fetch the order from the API**, never trusting the push body for items or prices. **Polling** every 5 minutes over the last 15 minutes catches lost pushes. Both end in the same idempotent `ingestOrder`. Only paid, uncancelled orders are bought. Shopee `UNPAID`, `INVOICE_PENDING`, `IN_CANCEL` and `CANCELLED` are not ready, so a new order in those states is not taken. On Lazada, every non-cancelled item must be `pending`, `packed`, `ready_to_ship`, `shipped` or `delivered`. For an order we already took, **only a final cancel refunds it**: Shopee `CANCELLED`, or every Lazada item `canceled`. Shopee `IN_CANCEL` is only a request the seller or platform can still reject, so it changes nothing and the buyer keeps their eSIM. Website orders are priced **server-side** from the catalogue, and any client-sent price is ignored.

Each layer that makes duplicates and retries safe:

| Layer | What it stops | Test |
|---|---|---|
| `Order @@unique(channel, externalOrderNo)`; units are created in the same transaction; a lost race (P2002) returns the winner | same order from push + redelivered push + poll + client retry, including concurrently | `duplicate orders`, `push, a redelivered push and polling together still buy one eSIM` |
| Unit claim `updateMany where status=PENDING` → SUBMITTING, stamped `submittingAt` from the app clock | two workers buying the same unit | `two dispatchers racing…` |
| Same `idempotencyKey` on every retry of a purchase attempt | a lost reply or timeout buying twice | `a lost reply is retried with the same key and buys one eSIM` |
| `ProviderEvent.dedupeKey` (eventType + sha256 of `{code, data}`), written in the same transaction as the event's effect | a redelivered or re-signed webhook re-applying | `a redelivered success event…`, `a re-signed copy…` |
| State guard: a success applies only if the unit is not already ISSUED | a *different* second success overwriting the QR the buyer has | `a second, different success event never replaces…` |
| Only a clash on **this event's** `dedupeKey` counts as a duplicate; any other unique clash is a 500 so the provider retries | a real error being acked and the event lost | `a clash on providerOrderNo is a 500…` |
| Old attempts stay matchable (`PurchaseAttempt`); a retry after an unknown outcome needs `confirmedNotBought` | a late success for an old key being dropped, or a unit bought twice on one stale "not found" | `admin retry keeps old attempts reachable` |
| Delivery claim `updateMany where deliveredAt=null and refundedAt=null` | sending the eSIM twice, or sending a refunded one | `…delivers the eSIM once`, `refund approved while order/create is in flight…` |

**Provider failures** ([src/services/orders.ts](src/services/orders.ts), [src/integrations/provider/client.ts](src/integrations/provider/client.ts)):

- A network error, timeout, `2000` or `0429` is retried with **the same key**, with backoff (5 s doubling, capped at 10 min). So is `4010` (balance too low), but that one is a definite refusal: nothing was bought.
- `5000/5000` (in progress) means accepted, so we wait for the webhook.
- Business rejections (`4001`, `4009`, `4013`, `5013`, …) go to `FAILED` at once, with no retries.
- After 8 calls we **ask the provider** (`order/orders` by our `channelOrderNo`) instead of retrying blind. Each unit counts the calls whose outcome is unknown (timeout, lost reply, crash).
  - The provider has a live order → `SUBMITTED`. It has only a cancelled (`ABANDON`) one → `FAILED / ABANDON`.
  - It has none and **every** call was a definite refusal (e.g. 8 × `4010`) → `FAILED` with that code. Nothing was bought, so it is not costed.
  - It has none but some call may have reached it → `FAILED / OUTCOME_UNKNOWN`. That is shown as such and counted as a possible cost. It is never retried by itself; a later success or failure webhook still settles it.
- A webhook can arrive **before** `order/create` replies, which is handled.
- **Lost webhook**: a `SUBMITTED` unit with no webhook after 30 min is looked up (`order/orders`) every 30 min. An issued eSIM found there is recorded and delivered. A provider that still has no order after 24 h → `FAILED / OUTCOME_UNKNOWN`. A failing lookup is retried later and never stops the other units.
- A late success after a timeout or refund is still recorded, because we own and paid for that eSIM.
- A unit left `SUBMITTING` by a crash is picked up again after 5 minutes on the app clock (`submittingAt`), with the same key. If it was refunded meanwhile it is `CANCELLED` instead, never resent. A `CANCELLED` unit whose last call may have bought an eSIM (`unknownCalls > 0`) stays a possible cost with a credit pending, and is looked up like a `SUBMITTED` one for 24 h: an eSIM found is recorded (never delivered); an `ABANDON` order settles it as never bought.
- An admin retry of a `FAILED` unit (`POST /admin/units/:id/retry`) first asks the provider; if the eSIM is there it is recorded, not bought again. Only if the provider has no order does it start a new attempt with a **new** key and `channelOrderNo`. After `OUTCOME_UNKNOWN`, one "not found" may be a stale read, so the admin must also confirm with the provider that nothing was bought (`{"confirmedNotBought": true}`, else 409). The old key stays matchable (`PurchaseAttempt`).
- The worker runs dispatch, the lost-webhook check, delivery and price sync each on its own: one failing never stops the others. Stored errors keep the cause (`errorSummary`: for Prisma errors the code and last line) and never the original object.

**Webhook statuses.** `eventType 4/5` (profile and order status) update usage state, and the newer timestamp wins. Refund rules use it, but an automatic full refund also asks the provider live (see Refunds). Unknown or unmatched events are acknowledged with `{"code":"0000","msg":"success"}` so the provider stops retrying, and they are stored for audit.

**Signature arrays.** The provider spec doesn't say how arrays are signed. We use the same dot-path rule with the index as a segment: `data.data.0.iccid`. This is isolated in `flattenForSigning`, so it is a one-line change once the provider confirms.

**Delivery** is a stub (`RecordingDeliverer`): the ICCID and QR are stored on the `EsimUnit`, and the deliverer records what would be emailed or posted in the order chat. If delivery fails, the claim is released and the worker retries it.

## Refunds

All three cases work on every channel, through one model:

| Case | Website | Shopee | Lazada |
|---|---|---|---|
| **1. Before activation** | `POST /website/orders/:no/refunds`: unused → full price, **approved at once**. Unused means no activation or install in the webhooks **and** a live `order/orders` lookup that says `NOTACTIVE` and never downloaded. If the lookup fails or says anything else, an admin decides. A replayed request returns the first decision. Refunded before it was even bought → the unit is `CANCELLED` and never bought | order **finally** cancelled after we took it → every eSIM not refunded yet is refunded, for what the buyer paid for those (`cancel-<order_sn>`); a crash between recording and approving it is finished on the next sync | reverse order → an unused unit is picked |
| **2. After some use** | used → request waits for an admin, who sets the partial amount at approval (`POST /admin/refunds/:id/approve`) | return push → amount from `get_return_detail` | reverse order → amount from the platform |
| **3. Partial (1 of 3)** | refund lists the unit ids | the return names SKU and quantity; we pick the matching units, **preferring never-bought, then never-activated** | same |

What happens on approval:

- every covered unit gets `refundedAt`;
- its **QR and ICCID are hidden** from every order view;
- delivery skips it, both the sweep and a direct call;
- a unit not yet sent to the provider is cancelled.

A refund approved while `order/create` is in flight still records the eSIM when the provider issues it (we paid for it). It is never delivered, and it shows up as a cost awaiting a provider credit.

**Provider credit.** The provider has no refund API, so an admin asks the provider by hand. They then record the result with `POST /admin/refund-units/:id/provider-credit {creditUsdCents, note}`, and `0` is allowed. The rules:

- the credit can't exceed what the eSIM cost;
- it can't be positive for an eSIM that was never bought;
- it can only be recorded once the refund is approved.

**Idempotency.** Each refund is unique per `(channel, externalRefundId)`, and each eSIM is refunded at most once (`RefundUnit.esimUnitId @unique`). Approving twice books the website refund once, even when the two approvals run concurrently.

## Profit per order

`GET /admin/orders/:id/profit` returns:

```
profit = channel income − Σ eSIM cost + Σ provider credits      (MYR sen)
```

| Number | Source |
|---|---|
| Income, website | `WEBSITE_PAYMENT` (captured amount) + `WEBSITE_REFUND` (negative), as `FinanceEntry` rows |
| Income, Shopee | `v2.payment.get_escrow_detail` → `order_income.escrow_amount`: the payout after commission, fees **and refunds** (`POST /admin/orders/:id/finance-sync`) |
| Income, Lazada | Σ `/finance/transaction/details/get` rows for the order: item price credit, commission, payment fee and refund reversals, each signed |
| Income before settlement | **estimate** = items paid − approved buyer refunds (`incomeIsEstimate: true`, fees unknown) |
| eSIM cost | `netPrice` of every unit that was or may have been bought (`SUBMITTING`, `SUBMITTED`, `ISSUED`, `FAILED/OUTCOME_UNKNOWN`, and `CANCELLED` after a call whose outcome is unknown), plus any **extra eSIM** (`PurchaseAttempt` `EXTRA_ESIM`: a second eSIM bought for one unit), each at its own cost and FX snapshot. A definite failure (e.g. 8 × `4010`) costs nothing |
| Provider credit | `RefundUnit.providerCreditUsdCents`, as keyed in by the admin |
| FX | **the USD→MYR rate snapshotted on each eSIM when the order arrived** (`EsimUnit.usdMyrE4`, from that channel's `PricingConfig`, default 4.00). The credit returns the same USD we paid, so it uses the same rate. Changing the rate later never rewrites past profit. |

The response also returns `buyerRefundSen` (for information only; it is already inside income), `esimsBought`, `extraEsims` (bought twice for one unit, an admin should ask the provider for a credit), `esimsRefunded`, and `creditsPending`: refunded eSIMs whose provider credit is not keyed in yet, which means the profit can still go up.

## Report: profit and refund rate by day × channel × destination

`GET /admin/reports/profit?from=2026-12-01&to=2026-12-31` or `npm run report -- 2026-12-01 2026-12-31`. Days are **Malaysian calendar days** (UTC+8). Each row has:

- orders and eSIMs sold;
- eSIMs refunded and the **refund rate**;
- income, eSIM cost, provider credit;
- profit and margin;
- how many of the orders are still estimates.

**Why this report.** It answers the two questions an eSIM reseller on three channels has every day:

- *Where do we actually make money?* Marketplace fees differ, so the same eSIM can earn very different profit on Shopee and on the website.
- *Which destinations get refunded?* A high refund rate usually means a coverage or activation problem with the provider in that country. The provider rarely credits used eSIMs, so refunds eat margin directly.

An order spanning destinations is split by line value (income, in whole sen by largest remainder, so rows add up to the order exactly) and by unit (cost and credits).

## API

Admin routes need `Authorization: Bearer $ADMIN_TOKEN`, and website routes need `Bearer $WEBSITE_API_TOKEN`. Both are checked with a timing-safe comparison. Webhooks are authenticated by their signatures.

| Method & path | Purpose |
|---|---|
| `GET /health` · `GET /listings?channel=SHOPEE` | health; listings with current prices |
| `POST /website/orders` | `{orderNo, buyerEmail, paymentRef, items:[{variationId, quantity}]}`; idempotent on `orderNo` (201 created, 200 already known, with the stored total); a `paymentRef` already used by another order → 409 |
| `GET /website/orders/:orderNo` | order with eSIMs; a QR appears only when issued and not refunded |
| `POST /website/orders/:orderNo/refunds` | `{refundRequestId, unitIds, reason?}` |
| `POST /webhooks/provider` · `/webhooks/shopee` · `/webhooks/lazada` | provider webhook (md5 sign); Shopee push (HMAC of URL\|body in `Authorization`); Lazada push (HMAC of appKey+body) |
| `PUT /admin/variations/:id/price` | `{priceSen}` (or `null` to clear the override): checked against cost and the listing's platform rules, then queued for push |
| `PUT /admin/pricing/:channel` | `{markup:"1.5", usdMyr:"4.00"}` per channel; re-prices and queues every non-overridden variation |
| `POST /admin/price-sync/run` · `POST /admin/dispatch/run` | run the worker steps now |
| `GET /admin/orders/:id` · `GET /admin/orders/:id/profit` · `POST /admin/orders/:id/finance-sync` | order view, profit, pull settled money |
| `POST /admin/units/:id/retry` | `{confirmedNotBought?}`: retry a failed purchase. Asks the provider first; after `OUTCOME_UNKNOWN` it needs `confirmedNotBought: true` (else 409) |
| `POST /admin/refunds/:id/approve` (`{buyerRefundSenByUnit?}`) · `/reject` | decide a refund |
| `POST /admin/refund-units/:id/provider-credit` | `{creditUsdCents, note?}` |
| `GET /admin/reports/profit?from&to` | report (MYT dates, `to` exclusive) |

## Tests

`npm test` runs **138 tests**, against a real SQLite database that is migrated and seeded fresh for each run, with a fixed clock (2026-03-01). The fake provider can be scripted: unreachable, lost reply (optionally with a failed issue), rejection, any raw failure envelope (mapped by the real classifier), issue failure, in progress, stale `order/orders` reads, or a hook that runs between "provider bought it" and "reply arrives" (used to hold a worker forever, as in a crash). The fake marketplaces sign pushes with the real Shopee/Lazada signature functions.

| File | Covers |
|---|---|
| `grouping.test.ts` | normalising all 570 products; every product listed exactly once per channel; every listing within its channel's rules (SKUs, 7×, tiers); no mixed destinations or types; minimal counts; `partitionGrid` on random grids; Shopee still valid if it also capped options per tier at 20 |
| `orders.test.ts` | one eSIM per unit; duplicate and **concurrent** orders; racing dispatchers; redelivered, re-signed, early and conflicting webhooks; bad signature; out-of-order status; lost reply; issue failure → retry with a new key; sync rejection; MAX_CALLS → provider lookup; late success; crash recovery; QR visibility |
| `refunds.test.ts` | the 3 cases on website, Shopee and Lazada; refund before purchase; refund **during** `order/create`; exact profit numbers from escrow and Lazada transactions; redelivered refund pushes; double and concurrent approval; caps on buyer refund and provider credit; Shopee `IN_CANCEL` → no refund, eSIM still delivered vs `CANCELLED` → refund (through the real mapper); cancel after 1 of 3 returned; resuming an unapproved cancel refund; live usage check (stale webhook state, profile installed, lookup down, eventType 4 newest-wins, replay) |
| `reconcile.test.ts` | old success while the new attempt is `OUTCOME_UNKNOWN` → extra eSIM, new attempt still applied, costed, status events not mixed; a second provider order on the current key → extra eSIM; old success while the new attempt is `SUBMITTED` or `PENDING` after a call → extra eSIM; refunded mid-purchase stays costed, is looked up, takes a credit, `ABANDON` settles it; a refunded `FAILED` unit is never retried; definite refusals (8 × `4010`) vs unknown outcomes; failure webhook settling `OUTCOME_UNKNOWN`; `ABANDON` lookup; admin retry gate after `OUTCOME_UNKNOWN`; late success of an old attempt adopted or kept as an extra eSIM (costed, not delivered); `FOUND_AT_PROVIDER`; lost webhook recovered by lookup; `IN_PROGRESS` → give up after 24 h; failing lookup isolated; crashed worker resent only after 5 min on the app clock, refunded one cancelled; `providerOrderNo` clash → 500 not DUPLICATE; error summaries; website replay total and reused payment; exact income split |
| `integrations.test.ts` | amounts (`21.5`, `-3.10`, refusing `21,50`); Shopee/Lazada order, return and reverse-order mapping; Shopee/Lazada API signing order; `order/create` failure classification; `HttpProviderClient` with a scripted fetch: token reuse and refresh, `2003` retry, in progress, rejection, network error **without the token**, HTTP 502, non-JSON, `order/orders` mapping |
| `pricing-sync.test.ts` | override vs cost; Shopee 7× guard vs Lazada; one push for stacked edits; push failure backoff; markup/FX change per channel; FX snapshot on orders; marketplace push (unpaid → not bought, duplicate push + poll, forged signature, unknown SKU, a bad order not blocking polling); report day boundary at MYT midnight |
| `http.test.ts` | admin retry: 409 without `confirmedNotBought`, 400 on a bad body, `RETRY_QUEUED` with it; auth; website order through HTTP (idempotent, server-side price, validation, bad JSON); malformed rate → 400; provider webhook ack and tamper → 401; Shopee push signed over the **public URL and the exact raw bytes**; provider signature against the spec's example, nested and array flattening |

Each guard in the idempotency table was checked by **removing it and watching its named test fail** (the mutated code still compiles; the file is restored from a backup and hash-checked): the order claim, the delivery claim, webhook dedupe, the ISSUED state guard, QR hiding, refund approval idempotency, price-push coalescing, push signature check and HTTP rate validation; and after review, the final-cancel rule (Shopee and Lazada mappers and the sync), resuming and sizing the cancel refund, the definite-refusal count, the `OUTCOME_UNKNOWN` failure path, the `ABANDON` filter, the retry confirmation gate, superseded-attempt matching, the adoption filter (widening it to any non-`ISSUED` state, and dropping `calls: 0`), recording a second eSIM on the current key, status events not matching across orders, costing / looking up / settling / crediting a `CANCELLED` unit after an unknown call, the refunded-unit retry guard, the HTTP `confirmedNotBought` pass-through, the lost-webhook lookup and its 24 h limit and isolation, the app-clock stuck sweep and its refund branch, the strict duplicate check, Prisma error summaries, the website replay total, the live usage check (lookup, failure, profile) and refund replays, and the provider client's error sanitising, `2003` refresh and `4010` classification. Two guards survive their removal because a second layer catches the same case, and both second layers are tested: the `ALREADY_REFUNDED` pre-check is backed by `RefundUnit.esimUnitId @unique`, and the dispatch claim's `refundedAt` check is backed by approval cancelling the `PENDING` unit.

## Assumptions

- **Time zone.** "Day" means the Malaysian calendar day (UTC+8, no DST). The provider sends UTC.
- **Shopee/Lazada limits** are the ones in the assignment. Shopee also caps options per tier (we assume 50, with a test showing the plan still holds at 20). SKUs are counted as the full tier grid, since that is what the platforms create.
- **Push message codes.** Shopee order status push is code `3` and the return push is `29`; Lazada trade order is `message_type 0` and reverse order is `10`. Each is a single constant to change if the real codes differ. Pushes only trigger a fetch, so a wrong code at worst falls back to polling.
- **Signatures.** For the provider, array signing follows the rule above. For Shopee, the push signature is HMAC-SHA256(partner key, `url|body`), compared with the `Authorization` header. For Lazada, it is HMAC-SHA256(app secret, appKey + body).
- **"Used" eSIM** means the provider reported `ACTIVATED`, `INUSE`, `USED`, `EXPIRED` or `TERMINATION` (eventType 5 or `order/orders`), a profile state of `Installed`, `Enabled`, `Disabled` or `Deleted` (eventType 4), or an `order/orders` `profileStatus` other than `ungenerated`, `nodownload` or `downloadfail`. Website policy: confirmed unused is refunded in full automatically; used or unconfirmed needs an admin decision.
- **Shopee `IN_CANCEL`** is a cancellation request, not a cancellation: a known order keeps going until it is `CANCELLED`.
- **Unknown purchase outcomes.** Before buying again after `OUTCOME_UNKNOWN`, an admin asks the provider by hand (the API has no "did key X buy anything" call beyond `order/orders`, which can lag).
- **Marketplace refund amounts** come from the platform. We record them and never decide them.
- **Provider credit** never exceeds the eSIM's cost, and is in USD at the order's FX snapshot.
- **HK + Macau** is one destination (`HK-MO`), because the products cover both. Its "100GB/day" tier is kept as the provider names it, not renamed Unlimited.
- **Dropping products.** None needed to be dropped. The one cost inversion is flagged for an admin, not removed.
- **Delivery** is a stub. Marketplace "shipping" (marking an order shipped with a virtual tracking number) is not implemented.
- **Known limitations (rare, not handled):** a final cancel skips units already in a `REQUESTED` return; if that return is later rejected, those units stay unrefunded on a cancelled order. A Lazada item cancelled after ingest while other items stay live is not refunded on our side. Rejecting a refund deletes its `RefundUnit` rows (no history of rejected lines). Delivery has no backoff of its own and runs before the webhook reply. Re-seeding with new costs does not queue price pushes or re-check the 7× rule. A Lazada line takes its unit price from the first item of that SKU. Provider `2001`/`2003` on `order/create` after the token retry are treated as never-retry. The listing-rule check on a price change runs outside its transaction.
- **One worker process.** The worker loop is single-flight per process. Claims are safe across processes, but price pushes assume one sync loop at a time.

## Next steps with more time

1. **PostgreSQL** in production (change the datasource; constraints and claims carry over), plus `SELECT … FOR UPDATE SKIP LOCKED` for the worker queue.
2. **Real delivery**: transactional email with the QR image for the website, and order chat / note on the marketplaces, plus marking the order shipped.
3. **Publishing listings** to Shopee/Lazada (`add_item` / `init_tier_variation`, `CreateProduct`) and storing the returned item and SKU ids. Today we only push prices to already-published SKUs.
4. **Catalogue sync job**: poll `products/list`, stop selling products the provider removes, and re-run grouping with a diff that preserves existing listing ids.
5. **Auto-escalation**: alert on `FAILED/OUTCOME_UNKNOWN` units, credits pending more than N days, and price pushes in `FAILED`.
6. An admin UI for refunds and credits, and role-based admin accounts instead of one shared token.
7. Lazada/Shopee **token refresh** and rate-limit handling against the live APIs, and contract tests with recorded responses.
