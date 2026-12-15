import { randomUUID } from 'node:crypto';
import type { Channel, PrismaClient } from '@prisma/client';
import type { ProviderClient } from '../integrations/provider/client.js';
import type { MarketplaceChannel, MarketplaceClient } from '../integrations/marketplace/types.js';

export interface DeliveryRequest {
  channel: Channel;
  externalOrderNo: string;
  buyerEmail: string | null;
  unitId: number;
  productCode: string;
  iccid: string;
  qrCode: string;
}

/** How an issued eSIM reaches the buyer (email for the website, chat / order note on marketplaces). */
export interface Deliverer {
  deliver(req: DeliveryRequest): Promise<void>;
}

export interface Logger {
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
}

export interface Deps {
  db: PrismaClient;
  provider: ProviderClient;
  marketplaces: Record<MarketplaceChannel, MarketplaceClient>;
  deliverer: Deliverer;
  providerWebhookSecret: string;
  now: () => Date;
  newKey: () => string;
  log: Logger;
}

/** Stub delivery: records what would be sent. A real one would email the QR / post it in the order chat. */
export class RecordingDeliverer implements Deliverer {
  readonly sent: DeliveryRequest[] = [];
  failNext = 0;
  async deliver(req: DeliveryRequest): Promise<void> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('delivery failed (simulated)');
    }
    this.sent.push(req);
  }
}

export const consoleLogger: Logger = {
  info: (msg, ctx) => console.log(JSON.stringify({ level: 'info', msg, ...ctx })),
  warn: (msg, ctx) => console.warn(JSON.stringify({ level: 'warn', msg, ...ctx })),
  error: (msg, ctx) => console.error(JSON.stringify({ level: 'error', msg, ...ctx })),
};

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

export const uuidV4 = (): string => randomUUID();

/** A business rule was broken; carries a stable code for the API error shape. */
export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly httpStatus = 422,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

/**
 * One line that says what went wrong, safe to store in lastError or a log:
 *  - Prisma errors start with a blank line and a call site, and their cause is on the
 *    LAST line ("Unique constraint failed on the fields: (`x`)"), so they become "Prisma P2002: <last line>";
 *  - anything else gives its first non-empty line (third-party errors can carry request
 *    details further down, so the rest is never kept).
 */
export function errorSummary(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const lines = e.message.split('\n').map((l) => l.trim()).filter(Boolean);
  const code = (e as { code?: unknown }).code;
  if (typeof code === 'string' && /^P\d{4}$/.test(code)) return `Prisma ${code}: ${lines[lines.length - 1] ?? e.name}`;
  return lines[0] ?? e.name;
}

/** Prisma unique-constraint violation. */
export function isUniqueViolation(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === 'P2002';
}
