-- CreateTable
CREATE TABLE "ProviderProduct" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "productCode" TEXT NOT NULL,
    "providerName" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "dataMb" INTEGER,
    "days" INTEGER NOT NULL,
    "validityDays" INTEGER NOT NULL,
    "costUsdCents" INTEGER NOT NULL,
    "activeType" TEXT NOT NULL,
    "onSale" BOOLEAN NOT NULL DEFAULT true,
    "raw" JSONB NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "PricingConfig" (
    "channel" TEXT NOT NULL PRIMARY KEY,
    "markupE4" INTEGER NOT NULL,
    "usdMyrE4" INTEGER NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "Listing" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "channel" TEXT NOT NULL,
    "groupKey" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "tier1Name" TEXT NOT NULL,
    "tier1Options" JSONB NOT NULL,
    "tier2Name" TEXT NOT NULL,
    "tier2Options" JSONB NOT NULL,
    "externalItemId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "Variation" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "listingId" INTEGER NOT NULL,
    "channel" TEXT NOT NULL,
    "productId" INTEGER NOT NULL,
    "tier1Option" TEXT NOT NULL,
    "tier2Option" TEXT NOT NULL,
    "externalSkuId" TEXT,
    "priceOverrideSen" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Variation_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Variation_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "PriceSyncTask" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "variationId" INTEGER NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pushedPriceSen" INTEGER,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "PriceSyncTask_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "Variation" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "Order" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "channel" TEXT NOT NULL,
    "externalOrderNo" TEXT NOT NULL,
    "externalStatus" TEXT,
    "buyerEmail" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'MYR',
    "itemsTotalSen" INTEGER NOT NULL,
    "placedAt" DATETIME NOT NULL,
    "raw" JSONB,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "OrderItem" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "orderId" INTEGER NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "variationId" INTEGER,
    "productId" INTEGER NOT NULL,
    "productCode" TEXT NOT NULL,
    "externalRef" TEXT,
    "quantity" INTEGER NOT NULL,
    "unitPriceSen" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "OrderItem_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "Variation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "OrderItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "ProviderProduct" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "EsimUnit" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "orderItemId" INTEGER NOT NULL,
    "unitIndex" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "providerOrderNo" TEXT,
    "iccid" TEXT,
    "qrCode" TEXT,
    "failureCode" TEXT,
    "providerOrderStatus" TEXT,
    "providerStatusAt" DATETIME,
    "profileState" TEXT,
    "profileStateAt" DATETIME,
    "costUsdCents" INTEGER NOT NULL,
    "usdMyrE4" INTEGER NOT NULL,
    "issuedAt" DATETIME,
    "deliveredAt" DATETIME,
    "refundedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "EsimUnit_orderItemId_fkey" FOREIGN KEY ("orderItemId") REFERENCES "OrderItem" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ProviderEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "dedupeKey" TEXT NOT NULL,
    "eventType" INTEGER NOT NULL,
    "code" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "providerOrderNo" TEXT,
    "outcome" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "receivedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "orderId" INTEGER NOT NULL,
    "channel" TEXT NOT NULL,
    "externalRefundId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'REQUESTED',
    "reason" TEXT,
    "buyerRefundSen" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" DATETIME,
    CONSTRAINT "Refund_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "RefundUnit" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "refundId" INTEGER NOT NULL,
    "esimUnitId" INTEGER NOT NULL,
    "buyerRefundSen" INTEGER NOT NULL,
    "usageAtRequest" TEXT NOT NULL,
    "providerCreditUsdCents" INTEGER,
    "providerCreditNote" TEXT,
    "providerCreditRecordedAt" DATETIME,
    CONSTRAINT "RefundUnit_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "RefundUnit_esimUnitId_fkey" FOREIGN KEY ("esimUnitId") REFERENCES "EsimUnit" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "FinanceEntry" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "orderId" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "externalRef" TEXT NOT NULL,
    "amountSen" INTEGER NOT NULL,
    "description" TEXT,
    "occurredAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "FinanceEntry_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderProduct_productCode_key" ON "ProviderProduct"("productCode");

-- CreateIndex
CREATE INDEX "ProviderProduct_destination_type_idx" ON "ProviderProduct"("destination", "type");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_groupKey_key" ON "Listing"("channel", "groupKey");

-- CreateIndex
CREATE UNIQUE INDEX "Listing_channel_externalItemId_key" ON "Listing"("channel", "externalItemId");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_channel_productId_key" ON "Variation"("channel", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_listingId_tier1Option_tier2Option_key" ON "Variation"("listingId", "tier1Option", "tier2Option");

-- CreateIndex
CREATE UNIQUE INDEX "Variation_channel_externalSkuId_key" ON "Variation"("channel", "externalSkuId");

-- CreateIndex
CREATE INDEX "PriceSyncTask_status_nextAttemptAt_idx" ON "PriceSyncTask"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "Order_placedAt_idx" ON "Order"("placedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Order_channel_externalOrderNo_key" ON "Order"("channel", "externalOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "OrderItem_orderId_lineNo_key" ON "OrderItem"("orderId", "lineNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_idempotencyKey_key" ON "EsimUnit"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_channelOrderNo_key" ON "EsimUnit"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_providerOrderNo_key" ON "EsimUnit"("providerOrderNo");

-- CreateIndex
CREATE INDEX "EsimUnit_status_nextAttemptAt_idx" ON "EsimUnit"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "EsimUnit_orderItemId_unitIndex_key" ON "EsimUnit"("orderItemId", "unitIndex");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderEvent_dedupeKey_key" ON "ProviderEvent"("dedupeKey");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_channel_externalRefundId_key" ON "Refund"("channel", "externalRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "RefundUnit_esimUnitId_key" ON "RefundUnit"("esimUnitId");

-- CreateIndex
CREATE UNIQUE INDEX "FinanceEntry_source_externalRef_key" ON "FinanceEntry"("source", "externalRef");
