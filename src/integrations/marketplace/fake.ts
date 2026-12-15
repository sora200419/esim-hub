import { lazadaPushSignature, parseLazadaPush } from './lazada.js';
import { parseShopeePush, safeEqualHex, shopeePushSignature } from './shopee.js';
import type { FinanceLine, IncomingMarketplaceOrder, MarketplaceChannel, MarketplaceClient, MarketplaceRefund, PushEvent } from './types.js';

/**
 * In-memory marketplace for tests and the demo. Push verification and parsing
 * use the real Shopee / Lazada functions, so a test push is signed exactly as
 * the platform would sign it.
 */
export class FakeMarketplace implements MarketplaceClient {
  readonly orders = new Map<string, IncomingMarketplaceOrder>();
  readonly refunds = new Map<string, MarketplaceRefund>();
  readonly finance = new Map<string, FinanceLine[]>();
  readonly priceUpdates: Array<{ sellerSku: string; priceSen: number }> = [];
  failPriceUpdates = 0;

  constructor(
    readonly channel: MarketplaceChannel,
    private readonly key = 'test-push-key',
    private readonly appKey = 'test-app-key',
  ) {}

  /** Signs a push body the way the platform does (for tests / demo). */
  signPush(url: string, rawBody: string): string {
    return this.channel === 'SHOPEE' ? shopeePushSignature(url, rawBody, this.key) : lazadaPushSignature(rawBody, this.appKey, this.key);
  }

  verifyPush(input: { url: string; rawBody: string; authorization?: string }): boolean {
    return safeEqualHex(input.authorization, this.signPush(input.url, input.rawBody));
  }

  parsePush(body: unknown): PushEvent {
    return this.channel === 'SHOPEE' ? parseShopeePush(body) : parseLazadaPush(body);
  }

  async getOrder(externalOrderNo: string): Promise<IncomingMarketplaceOrder | null> {
    return this.orders.get(externalOrderNo) ?? null;
  }

  async listOrdersUpdated(): Promise<string[]> {
    return [...this.orders.keys()];
  }

  async getRefund(externalRefundId: string): Promise<MarketplaceRefund | null> {
    return this.refunds.get(externalRefundId) ?? null;
  }

  async getFinance(externalOrderNo: string): Promise<FinanceLine[]> {
    return this.finance.get(externalOrderNo) ?? [];
  }

  async updatePrice(input: { sellerSku: string; priceSen: number }): Promise<void> {
    if (this.failPriceUpdates > 0) {
      this.failPriceUpdates--;
      throw new Error(`${this.channel} price update failed (simulated)`);
    }
    this.priceUpdates.push({ sellerSku: input.sellerSku, priceSen: input.priceSen });
  }
}
