# Data model

Schema: [prisma/schema.prisma](../prisma/schema.prisma). Conventions:

- money is an integer in minor units: `…UsdCents` is provider cost and `…Sen` is MYR;
- rates are 4-decimal fixed point (`…E4`);
- every time is UTC, and reports bucket by Malaysian day (UTC+8).

## Entities

| Entity | One row per | Key fields | Created by |
|---|---|---|---|
| `ProviderProduct` | provider `productCode` | destination (`CN`, `HK-MO`), type, `dataMb` (null = unlimited; per day for day passes), days, `costUsdCents`, `onSale`, raw JSON | seed / catalogue import |
| `PricingConfig` | channel | `markupE4`, `usdMyrE4` | seed; `PUT /admin/pricing/:channel` |
| `Listing` | product page on a channel | `groupKey` (stable, e.g. `CN:DAILY_PACK:1GB–2GB:3-9`), title, tier names and options, `externalItemId` | grouping (`publishListings`) |
| `Variation` | SKU = one product on one listing | tier options, `externalSkuId`, `priceOverrideSen` | grouping |
| `PriceSyncTask` | queued "push this variation's price" | status, attempts, `nextAttemptAt`, `pushedPriceSen` | price override / factor change |
| `Order` | order on a channel | `externalOrderNo`, `externalStatus`, `itemsTotalSen`, `placedAt` | website API, marketplace push or poll |
| `OrderItem` | order line | `productCode` snapshot, quantity, `unitPriceSen`, `externalRef` | with the order |
| `EsimUnit` | eSIM bought (or to buy) for one unit | `idempotencyKey`, `channelOrderNo`, status, `calls` / `unknownCalls` (of the current attempt), `nextAttemptAt` (when to send, or when to look a SUBMITTED unit up), `submittingAt` / `submittedAt` (app clock), `providerOrderNo`, ICCID, QR, provider status / profile state, `costUsdCents` + `usdMyrE4` snapshot, `issuedAt`, `deliveredAt`, `refundedAt` | with the order |
| `PurchaseAttempt` | superseded purchase attempt of a unit (after an admin retry) | old `idempotencyKey` and `channelOrderNo` (unique), `failureCode`, `lateOutcome` (`ADOPTED`, `EXTRA_ESIM`, `FAILED`), the late eSIM's ICCID/QR/order no, cost + FX snapshot | admin retry |
| `ProviderEvent` | accepted provider webhook | `dedupeKey`, outcome, payload | provider webhook |
| `Refund` | refund / return / reverse order | `externalRefundId`, status, total `buyerRefundSen` | website request, marketplace push, order cancel |
| `RefundUnit` | refunded eSIM | `buyerRefundSen`, `usageAtRequest`, `providerCreditUsdCents` (admin) | with the refund |
| `FinanceEntry` | money movement the channel reports | source, `externalRef`, signed `amountSen` | website payment and refund; Shopee escrow / Lazada transaction sync |

## Invariants and how they are enforced

| Invariant | Enforced by |
|---|---|
| A product is sold at most once per channel | `Variation @@unique([channel, productId])` |
| A listing has no duplicate tier combination | `Variation @@unique([listingId, tier1Option, tier2Option])` |
| Every listing respects its channel's limits (SKUs, 7× on Shopee, 2 tiers) | `validateListing` at grouping; re-checked on every price override and factor change |
| An order is stored once per channel | `Order @@unique([channel, externalOrderNo])`; its units are created in the same transaction |
| One eSIM per unit | `EsimUnit @@unique([orderItemId, unitIndex])`; quantity N creates N units |
| A purchase attempt is sent with one key | `idempotencyKey` and `channelOrderNo` are unique and fixed per attempt. A new attempt needs an admin, a provider lookup with no live order, and, after an unknown outcome, the admin's confirmation that nothing was bought |
| Every eSIM we paid for is on a unit or recorded as an extra eSIM | old keys move to `PurchaseAttempt` (unique), which the webhook falls back to: adopted when the buyer has none and no call of the new attempt may have bought one (`PENDING` with no calls, definite `FAILED`, `CANCELLED` with no unknown calls), else kept as a costed extra eSIM. A success for a different provider order on the current key of an `ISSUED` unit is also kept as an extra eSIM. Status events match by `channelOrderNo` only while the unit has no provider order |
| A refunded unit whose purchase may have gone through stays a possible cost | `CANCELLED` with `unknownCalls > 0` is costed, can take a provider credit, and is looked up for 24 h (`ISSUED` if found, never delivered; `ABANDON` → never bought) |
| A crashed claim is resent only after 5 min on the app clock, and never for a refunded unit | sweep on `submittingAt < now − 5 min` (set from `deps.now()`); refunded → `CANCELLED` |
| A SUBMITTED unit is not stranded by a lost webhook | `reconcileSubmitted` looks it up every 30 min; gives up after 24 h as `OUTCOME_UNKNOWN` |
| Only one worker calls the provider for a unit | conditional claim `PENDING → SUBMITTING` (`updateMany … where status = PENDING`) |
| A webhook is applied once | `ProviderEvent.dedupeKey @unique`, inserted in the same transaction as its effect; only a clash on that key is a duplicate, any other clash is a 500 |
| The eSIM the buyer has is never replaced | a success applies only to a unit not already ISSUED |
| An eSIM is delivered at most once, and never after a refund | delivery claim on `deliveredAt IS NULL AND refundedAt IS NULL` |
| An eSIM is refunded at most once | `RefundUnit.esimUnitId @unique` |
| A refund is recorded once per channel id | `Refund @@unique([channel, externalRefundId])` |
| Buyer refund ≤ what the buyer paid for those eSIMs; provider credit ≤ eSIM cost | checks in `requestRefund` / `approveRefund` / `recordProviderCredit` |
| Past profit never changes with today's FX | cost and FX snapshot on each `EsimUnit` (and `PurchaseAttempt`) |
| A settled finance line is stored once and updated in place | `FinanceEntry @@unique([source, externalRef])` + upsert |

## EsimUnit lifecycle

```
PENDING ──claim──► SUBMITTING ──accepted──► SUBMITTED ──webhook success / lookup finds it──► ISSUED ──► delivered (deliveredAt)
   ▲                   │ retryable error (same key, backoff)                  ▲
   ├───────────────────┘                                                      │ late success is still recorded
   │ crashed claim, 5 min (app clock)   business rejection / webhook failure ─► FAILED ──┘ (we paid for it)
   │                   │ 8 calls, no live provider order:
   │                   │   every call refused for sure ─► FAILED (that code, not costed)
   │                   │   only ABANDON there        ─► FAILED (ABANDON)
   │                   │   otherwise                 ─► FAILED (OUTCOME_UNKNOWN, costed) ─ failure webhook ─► FAILED (code)
SUBMITTED ── no webhook and no provider order for 24 h ─► FAILED (OUTCOME_UNKNOWN)
PENDING / stuck SUBMITTING ──refund approved before sending──► CANCELLED (never sent again; if a call may have bought it: costed and looked up for 24 h → ISSUED, never delivered)
any state ──refund approved──► refundedAt set: QR hidden, never delivered
FAILED ──admin retry, provider has no live order (+ confirmedNotBought after OUTCOME_UNKNOWN)──► PENDING with a new key (attempt + 1);
         old key → PurchaseAttempt (a late success there is adopted or kept as an extra eSIM)
```

`usageOf(unit)` derives the refund case from webhook state (`liveUsageOf` confirms `NOT_ACTIVATED` with a live `order/orders` lookup before an automatic website refund; failure or anything unclear → `UNKNOWN`):

- `NOT_BOUGHT` means CANCELLED (with no unknown call), FAILED, or never called;
- `NOT_ACTIVATED` means ISSUED with no activation or profile install reported;
- `IN_USE` means the provider reported activation, use or install;
- `UNKNOWN` means it is still being bought, or was refunded while a call with an unknown outcome was in flight.

## Why not …

- **…one provider order per order item?** The provider sells one eSIM per `order/create`. Per-unit rows give each eSIM its own key, QR, usage and refund, so "refund 1 of 3" needs no special case.
- **…store prices on the variation?** Only overrides are stored. The default is computed from `PricingConfig`, so a markup or FX change re-prices every non-overridden SKU without rewriting 1,710 rows, and the push queue knows exactly which SKUs moved.
- **…compute profit from list prices?** Marketplaces take fees and refunds out before paying. `FinanceEntry` holds what the channel actually pays, and the list price is only the pre-settlement estimate.
