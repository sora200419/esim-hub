-- CreateTable
CREATE TABLE "PurchaseAttempt" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "esimUnitId" INTEGER NOT NULL,
    "attempt" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "failureCode" TEXT,
    "lateOutcome" TEXT,
    "providerOrderNo" TEXT,
    "iccid" TEXT,
    "qrCode" TEXT,
    "issuedAt" DATETIME,
    "costUsdCents" INTEGER NOT NULL,
    "usdMyrE4" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PurchaseAttempt_esimUnitId_fkey" FOREIGN KEY ("esimUnitId") REFERENCES "EsimUnit" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_EsimUnit" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "orderItemId" INTEGER NOT NULL,
    "unitIndex" INTEGER NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "channelOrderNo" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "unknownCalls" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submittingAt" DATETIME,
    "submittedAt" DATETIME,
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
INSERT INTO "new_EsimUnit" ("attempt", "calls", "channelOrderNo", "costUsdCents", "createdAt", "deliveredAt", "failureCode", "iccid", "id", "idempotencyKey", "issuedAt", "lastError", "nextAttemptAt", "orderItemId", "profileState", "profileStateAt", "providerOrderNo", "providerOrderStatus", "providerStatusAt", "qrCode", "refundedAt", "status", "unitIndex", "updatedAt", "usdMyrE4") SELECT "attempt", "calls", "channelOrderNo", "costUsdCents", "createdAt", "deliveredAt", "failureCode", "iccid", "id", "idempotencyKey", "issuedAt", "lastError", "nextAttemptAt", "orderItemId", "profileState", "profileStateAt", "providerOrderNo", "providerOrderStatus", "providerStatusAt", "qrCode", "refundedAt", "status", "unitIndex", "updatedAt", "usdMyrE4" FROM "EsimUnit";
DROP TABLE "EsimUnit";
ALTER TABLE "new_EsimUnit" RENAME TO "EsimUnit";
CREATE UNIQUE INDEX "EsimUnit_idempotencyKey_key" ON "EsimUnit"("idempotencyKey");
CREATE UNIQUE INDEX "EsimUnit_channelOrderNo_key" ON "EsimUnit"("channelOrderNo");
CREATE UNIQUE INDEX "EsimUnit_providerOrderNo_key" ON "EsimUnit"("providerOrderNo");
CREATE INDEX "EsimUnit_status_nextAttemptAt_idx" ON "EsimUnit"("status", "nextAttemptAt");
CREATE UNIQUE INDEX "EsimUnit_orderItemId_unitIndex_key" ON "EsimUnit"("orderItemId", "unitIndex");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_idempotencyKey_key" ON "PurchaseAttempt"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_channelOrderNo_key" ON "PurchaseAttempt"("channelOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_providerOrderNo_key" ON "PurchaseAttempt"("providerOrderNo");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseAttempt_esimUnitId_attempt_key" ON "PurchaseAttempt"("esimUnitId", "attempt");
