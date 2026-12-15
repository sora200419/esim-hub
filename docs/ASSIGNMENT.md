# Take-home assignment: eSIM product & order management

## The business

We sell travel eSIMs on three channels: **our own website**, **Shopee** and **Lazada** (Malaysia shops). We do not make eSIMs ourselves. Every eSIM a buyer pays for is bought, one by one, from an upstream **eSIM provider** through its API, and the buyer receives the eSIM's QR code.

The provider sells two types of eSIM:

- **Day pass** (`DAILY_PACK`): a data allowance for every day, for a number of days. For example, "Thailand 1GB/Day, 5 Days" gives 1GB of high-speed data each day for 5 days; once a day's allowance is used up, the speed drops until the next day. Some day passes are unlimited.
- **Standard data plan** (`DATA_PACK`): one data allowance for the whole period. For example, "Thailand 10GB, 7 Days" gives 10GB in total to use within 7 days.

Build a system that manages the products we list on each channel (website, Shopee and Lazada) and the orders that come in from them.

## What's in this pack

| File | What it is |
|---|---|
| `docs/provider-api.md` | The eSIM provider's API: catalogue, ordering, webhooks |
| `provider-products.json` | The provider's full catalogue response (570 products), the products to sell |
| `provider-products.csv` | The same catalogue as a spreadsheet, for reading |

Marketplace APIs (read the parts you need):

- Shopee Open Platform: https://open.shopee.com/developer-guide/4
- Lazada Open Platform: https://open.lazada.com/apps/doc/api

You will not get live credentials for the provider, Shopee or Lazada. Build the integrations according to their API docs. The project does not need to work end to end against the real systems: we mainly want to see how you design it. Stubs or mocks are welcome wherever they help you show or test a flow.

## Hard requirements

- **JavaScript or TypeScript**, any framework.
- **Prisma ORM** for the database (any database Prisma supports).
- A **README.md** in your repo (see "Deliverables").

## Where to spend your time

Put most of your effort into **the listing grouping (requirement 1)** and **the database structure**. The other requirements matter, but a thinner version of them is fine.

## Requirements

### 1. Catalogue and listings

There are **570 products** in total in `provider-products.json` (China, Thailand, Singapore, Vietnam and Hong Kong & Macau), listed one by one with no grouping. On the shop page, customers should see a list of products (we call them **listings**), where each listing has multiple **variations**, e.g. *Data: 1GB / 2GB / 3GB* × *Days: 1 / 2 / 3*. Each variation maps to exactly one provider product.

Group the products into listings by **country** and **type** (day pass or data plan). But Shopee and Lazada limit the number of variations and the price range inside one listing, and their limits are different, so you need to group reasonably on each platform. You can even drop some products, as long as you explain why.

| Limit | Shopee MY | Lazada MY |
|---|---|---|
| Variation types (tiers) per listing, e.g. Tier 1 *Data* and Tier 2 *Days* | 2 | 2 |
| Variations (SKUs) per listing | 50 | 60 |
| Price range inside one listing (highest price ÷ lowest price) | ≤ 7× | no limit |

#### Example: China on Shopee

China is one of the five destinations in your product list: day passes (1GB, 2GB, 3GB or Unlimited per day, for 1–10, 12, 15, 20, 25 or 30 days) and data plans (1–50GB, for 3–30 days). For example, on Shopee you could create listings like these for China. This is not the full set. Prices use the pricing rule in requirement 2 (cost × 1.5, at 1 USD = 4.00 MYR).

| Listing | Tier 1 | Tier 2 | Variations | Price range (MYR) |
|---|---|---|---|---|
| China Daily 1GB/2GB/3GB, 4–12 Days | Data: 1GB, 2GB, 3GB | Days: 4, 5, 6, 7, 8, 9, 10, 12 | 24 | 17.28 – 113.88 (6.6×) |
| China Unlimited Data, 3–20 Days | Data: Unlimited | Days: 3, 4, 5, 6, 7, 8, 9, 10, 12, 15, 20 | 11 | 54.84 – 351.00 (6.4×) |
| China Data Plan 1–5GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 1GB, 3GB, 5GB | 18 | 7.32 – 31.44 (4.3×) |
| China Data Plan 10–50GB, 3–30 Days | Days: 3, 5, 7, 10, 15, 30 | Data: 10GB, 20GB, 30GB, 50GB | 24 | 43.92 – 230.40 (5.2×) |

Each listing stays within Shopee's limits. You still need to work out the rest of China and every other destination, on both Shopee and Lazada. For our own website there are no restrictions, so you can design and group the products there freely, as long as it is reasonable. Your grouping does not have to follow this example; explain how and why you grouped it that way.

### 2. Pricing

- Provider costs (`netPrice`) are in **USD**. We sell in **MYR** on every channel.
- The default selling price is cost × 1.5, at 1 USD = 4.00 MYR (both should be configurable).
- An admin can key in a price for any variation on any channel, overriding the default. Prices can therefore differ between the website, Shopee and Lazada.
- When a Shopee or Lazada price changes, push the change to the platform.

### 3. Incoming orders

- Receive new orders from all three channels: the website, and Shopee and Lazada (webhook/push and/or polling, your choice; explain it). For the website, an API endpoint that our website calls to place an order is enough.
- For **each unit** of each item, buy one eSIM from the provider (`order/create`). An order can hold several items and an item can have quantity > 1.
- Handle the provider's **asynchronous** result (webhook `eventType = 1`), success and failure.
- Make it safe against duplicates and retries: the same order or provider webhook arriving twice must not buy or deliver a second eSIM.
- Deliver the eSIM to the buyer. How it reaches the buyer is your call (a stub is fine); the QR code / LPA string must be stored against the order item it belongs to.

### 4. Refunds

A refund request comes either from Shopee or Lazada (through their callbacks), or from the buyer on our website. Support at least these cases, on every channel:

1. **Refund before activation.** The buyer cancels or asks for a refund before installing/using the eSIM.
2. **Refund after a few days of use.** The provider will not give the full cost back.
3. **Partial refund.** An order has 3 eSIMs; the buyer refunds 1 of them. The other 2 stay active.

The provider has no refund API: refunds are requested from the provider **manually**, and an admin then records in your system how much the provider credited back (it can be 0). For every refund, keep what the **buyer** got back and what the **provider** credited back to us as separate amounts, and stop the refunded eSIM from being delivered or shown again.

### 5. Profit per order

Show the profit of every order: what we actually earn for it on its channel, minus what the eSIMs cost us, adjusted for refunds. State where each number comes from (e.g. Shopee's escrow amount, Lazada's finance transactions) and which currency/exchange rate you use.

### 6. Reporting

At least one analytical report of your choice, e.g. profit by day / channel / country, best-selling products, refund rate. Explain why you picked it.

## Deliverables

A Git repository (GitHub/GitLab link or zip) with a `README.md` that covers:

- Why you chose your framework, database and libraries.
- The database structure (a diagram or a walk-through of the Prisma schema) and why it is shaped that way.
- **Your listing grouping**: the listings you would create on Shopee, on Lazada and on our website, their variations, and how they satisfy each platform's limits. A generated table or a script that prints it is fine.
- How to start the project from a clean machine (env vars, migrations, seed).
- How to run the tests, and what they cover. Tests are not mandatory but strongly encouraged, especially for order handling and refunds.
- Assumptions you made and what you would do next with more time.

## How we review

- The listing grouping and the reasoning behind it
- Data model
- Correctness of order handling, idempotency and refunds
- Code clarity and tests
- The README

A UI is optional. A clear API with seed data and a few scripts or tests that walk through the scenarios above is enough.

**Time:** 3–5 days.

Send your work back to HR when you are done. If something is unclear, make a reasonable choice, write it down in your README, and move on.
