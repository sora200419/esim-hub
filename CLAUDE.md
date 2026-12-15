# eSIM Hub

## Mode
MVP / take-home (Moment Intelligence technical assessment, due 16 Dec 2026 09:00, MYT assumed).

The task is in `docs/ASSIGNMENT.md` and the provider spec in `docs/provider-api.md`. Entities and invariants are in `docs/DATA_MODEL.md`; roles and threats in `docs/SECURITY.md`. The README is the deliverable: keep it true to the code.

- Keep it simple: no layers, caches or queues beyond what the assignment asks for. Money, idempotency and refunds still get full tests.

## Stack
- Node 22.15 · TypeScript 5.9 (strict) · Fastify 5.12 · Prisma 6.19 + SQLite · zod 4.6 · Vitest 4.1 · tsx 4.23
- `.npmrc` sets `legacy-peer-deps=true` (npm 11.3 arborist crash on vitest's peer set).
- Hosting: none (local + CI only).

## Common Commands
- Install: `npm ci`
- Setup DB: `npm run setup` (migrate deploy + seed)
- Dev server: `npm run dev`
- Typecheck: `npm run typecheck`
- Test: `npm test` (own `prisma/test.db`, recreated each run)
- Listings: `npm run listings -- --write` (regenerates `docs/LISTINGS.md` and the README tables; CI fails if they are stale)
- Demo / report: `npm run demo`, `npm run report -- FROM TO`
- New migration: `npx prisma migrate dev --name <name>`

## Conventions
- Money: integer minor units only (`…UsdCents`, `…Sen`); rates `…E4`. Never floats.
- Errors: `DomainError(code, message, httpStatus)` → `{ "error": { "code", "message" } }`.
- Inside `prisma.$transaction(async (tx) => …)` use `tx` only. With `connection_limit=1`, using `db` there deadlocks.
- Time comes from `deps.now()`, never from `new Date()` or a DB `now()` default in services. Tests use a fixed clock.
- Third-party errors are re-thrown as new errors with only a first-line message, never the original object. Store or log errors through `errorSummary(e)`, never `e.message.split('\n')[0]` (Prisma messages start with a blank line).
- Tests run against the real DB. A guard's test must fail when the guard is removed.

## Project Structure
- `src/domain`: pure catalogue and money functions.
- `src/grouping`: listing partition (`partition.ts`) and channel rules (`build.ts`).
- `src/integrations`: provider, Shopee and Lazada clients, plus fakes.
- `src/services`: catalogue, pricing, orders, provider-webhook, refunds, marketplace-sync, profit.
- `src/http/app.ts`: routes. `src/server.ts`: wiring and the worker loop.
- `scripts/`: listings, demo, report.

## Red Lines
- Never trust a client or push body for prices or items: price server-side, fetch orders from the platform API.
- Never send `order/create` for a unit without claiming it first, and never change its `idempotencyKey` unless the provider has no live order for it (after an unknown outcome, also the admin's `confirmedNotBought`). The old key always moves to `PurchaseAttempt`, so its late webhook still matches.
- Never return a QR for a refunded or unissued unit.
- Never refund a marketplace order on a cancel *request* (Shopee `IN_CANCEL`); only `IncomingMarketplaceOrder.cancelled` (a final cancel) refunds.
- Never auto-approve a website refund from webhook state alone: `liveUsageOf` asks the provider first.
- Secrets only in `.env` (ignored); `.env.example` keeps placeholders.

# Mishaps and Prevention Rules
<!-- Project-specific lessons from harness-postmortem. One rule, at most 2 sentences, with date and source. -->
- **[2026-12-15] Scheduler timestamps from the app clock**: when a row's `nextAttemptAt` (or any due time) is compared with `deps.now()`, set it from `deps.now()` on insert, never from the schema's `@default(now())`. (F-002)
