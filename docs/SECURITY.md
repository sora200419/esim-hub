# Security: eSIM Hub

## Assets to protect

- **Money**: we pay the provider per `order/create`, so a duplicate purchase costs real USD. Buyer refunds and provider credits are recorded here.
- **eSIM QR / LPA strings**: whoever has one can install the eSIM, so they are as valuable as the eSIM itself.
- **Secrets**: provider account secret and webhook secret, Shopee partner key and access token, Lazada app secret and access token, admin and website API tokens.
- **Personal data**: buyer email, and the device model from provider webhooks.

## Roles and permissions

| Role | How it is identified | Can | Cannot |
|---|---|---|---|
| Anonymous | none | `GET /health`, `GET /listings` (public catalogue and prices) | anything else |
| Our website backend | `Bearer WEBSITE_API_TOKEN` | place an order, view a website order by number, request a refund on it | set prices (orders are priced server-side), see marketplace orders, approve refunds |
| Admin | `Bearer ADMIN_TOKEN` | prices, factors, order and profit views, retries, refund decisions, provider credits, reports | — (one shared token; see Next steps) |
| Provider | md5 signature with `PROVIDER_WEBHOOK_SECRET` | report order and eSIM status | anything when unsigned or tampered (401, nothing changed) |
| Shopee / Lazada | HMAC push signature over the raw body (and the URL for Shopee) | trigger a fetch of an order or refund | inject order contents: the push only names the order, which is then fetched from the API |

Tokens are compared with `timingSafeEqual`, and all secrets come from the environment. Startup fails if a required secret is missing; there are no defaults in code.

## Threats

| Threat | Where | Defence | Test |
|---|---|---|---|
| Buying twice: duplicate or concurrent orders, retries, lost replies | ingest, dispatch | unique `(channel, externalOrderNo)`; conditional claims; same `idempotencyKey` on retries; provider lookup before any new key | `orders.test.ts` duplicate / racing / lost reply / MAX_CALLS |
| Replayed or forged provider webhook | `/webhooks/provider` | signature checked first; `dedupeKey` unique; ISSUED units are never overwritten | bad signature, redelivered, re-signed, different-second-success tests |
| Forged marketplace push | `/webhooks/shopee`, `/webhooks/lazada` | HMAC over the **raw bytes** (and the public URL for Shopee) before parsing; order data is always fetched from the platform API | forged push, wrong URL, tampered body tests |
| Client-supplied price | `POST /website/orders` | price computed server-side; extra fields ignored | `website API` test |
| Refunded eSIM still usable or visible | order views, delivery | `refundedAt` hides QR and ICCID; delivery claim excludes refunded units | refund tests, including refund during `order/create` |
| Refunding more than was paid, or crediting more than cost | refunds | caps in `requestRefund`, `approveRefund`, `recordProviderCredit` | refund safety tests |
| Admin price breaking platform rules or selling below cost | pricing | `BELOW_COST`, `LISTING_RULES_BROKEN` | pricing tests |
| Secrets in logs or responses | provider / marketplace clients, error handler | third-party errors are re-thrown as new errors with only a first-line message (no headers or request bodies); the 500 handler returns a generic message | code review |
| IDOR on website orders | `GET /website/orders/:orderNo` | only reachable with the website backend's token. The website itself must check that the logged-in buyer owns the order before calling | assumption, see below |

## Privacy

- We store the buyer email (for delivery) and the raw provider webhook payload, which includes the device model. Both stay in our database. They are never sent to another party except the email, which goes to the delivery stub.
- The admin order view shows the QR of unrefunded eSIMs. Admin access must therefore be treated as access to sellable goods.

## External services

| Service | Timeout | Rate limit | On failure |
|---|---|---|---|
| Provider API (`order/create`, `order/orders`) | `PROVIDER_TIMEOUT_MS` (default 10 s, `AbortSignal.timeout`) | 0429 retried with the same key | retry with backoff; business errors fail the unit; after 8 calls a provider lookup: definite refusals → `FAILED` (not costed), else `OUTCOME_UNKNOWN`, rebought only with admin confirmation; lost webhooks looked up every 30 min; a failed usage lookup sends a refund to an admin. Errors are stored as one sanitised line (`errorSummary`), never with the request or token |
| Shopee Open Platform v2 | 10 s | per-call errors logged | push falls back to polling; price push retried with backoff, `FAILED` after 8 attempts |
| Lazada Open Platform | 10 s | per-call errors logged | same as Shopee |
