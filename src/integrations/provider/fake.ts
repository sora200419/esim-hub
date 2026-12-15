import { classifyCreateOrderFailure, ProviderError, type CreateOrderRequest, type CreateOrderResult, type ProviderClient, type ProviderOrderInfo } from './client.js';
import { signProviderPayload } from './signature.js';

/**
 * In-memory stand-in for the provider, faithful to the parts we depend on:
 *  - order/create is idempotent per idempotencyKey (same key → same orderNo, one eSIM)
 *  - the eSIM arrives later as a signed eventType=1 webhook, success or failure
 * Tests script failures with `next(...)` and decide when (and how often, and in
 * which order) events are delivered with `takeEvents()`.
 */

type Step =
  | { kind: 'UNREACHABLE' } // request never reached the provider
  | { kind: 'LOST_REPLY'; failCode?: string } // provider processed it (and maybe failed to issue), our side timed out
  | { kind: 'REJECT'; subCode: string } // synchronous business error (e.g. 4013)
  | { kind: 'ISSUE_FAILS'; code: string } // accepted, then webhook reports failure (e.g. 5044)
  | { kind: 'IN_PROGRESS' } // subCode 5000: same key still processing
  | { kind: 'ENVELOPE'; code: string; subCode?: string }; // a raw failure envelope, mapped by the real classifier

interface FakeOrder {
  orderNo: string;
  req: CreateOrderRequest;
  iccid: string;
  qrCode: string;
  failCode: string | null;
  status: string;
  profileStatus: string;
}

export type ProviderWebhookBody = Record<string, unknown> & { sign: string };

export class FakeProvider implements ProviderClient {
  readonly ordersByKey = new Map<string, FakeOrder>();
  createCalls = 0;
  private steps: Step[] = [];
  private events: ProviderWebhookBody[] = [];
  private seq = 0;
  /** Optional hook to hold create calls open (race tests). */
  beforeReply: (() => Promise<void>) | null = null;
  /** The next N order/orders lookups answer [] (a stale read from a lagging replica). */
  staleLookups = 0;
  findCalls = 0;

  constructor(
    private readonly secret: string,
    private readonly now: () => Date = () => new Date(),
    /** Prefix for fake order numbers and ICCIDs, so separate runs on one database never collide. */
    private readonly runTag = '',
  ) {}

  next(...steps: Step[]): this {
    this.steps.push(...steps);
    return this;
  }

  /** eSIMs actually bought from the provider (successful issues). */
  get esimsIssued(): number {
    return [...this.ordersByKey.values()].filter((o) => o.failCode === null).length;
  }

  async createOrder(req: CreateOrderRequest): Promise<CreateOrderResult> {
    this.createCalls++;
    const step = this.steps.shift();
    if (step?.kind === 'UNREACHABLE') throw new ProviderError('fake: connect timeout', 'SAME_KEY', 'NETWORK', undefined, true);
    if (step?.kind === 'REJECT') throw new ProviderError(`fake: rejected ${step.subCode}`, 'NEVER', '5000', step.subCode);
    if (step?.kind === 'IN_PROGRESS') return { kind: 'IN_PROGRESS' };
    if (step?.kind === 'ENVELOPE') {
      const mapped = classifyCreateOrderFailure({ code: step.code, ...(step.subCode ? { subCode: step.subCode } : {}) });
      if (mapped === 'IN_PROGRESS') return { kind: 'IN_PROGRESS' };
      throw mapped;
    }

    let order = this.ordersByKey.get(req.idempotencyKey);
    if (!order) {
      this.seq++;
      const n = String(this.seq).padStart(4, '0');
      order = {
        orderNo: `PV2025111000${this.runTag}000${n}`,
        req,
        iccid: `8997250230${this.runTag}00011${n}`,
        qrCode: `LPA:1$rsp.provider.example$FAKE${n}${req.idempotencyKey.slice(0, 8).toUpperCase()}`,
        failCode: step?.kind === 'ISSUE_FAILS' ? step.code : step?.kind === 'LOST_REPLY' ? (step.failCode ?? null) : null,
        status: 'NOTACTIVE',
        profileStatus: 'nodownload',
      };
      this.ordersByKey.set(req.idempotencyKey, order);
      this.events.push(this.orderCreatedEvent(order));
    }
    if (this.beforeReply) await this.beforeReply();
    if (step?.kind === 'LOST_REPLY') throw new ProviderError('fake: read timeout', 'SAME_KEY', 'NETWORK', undefined, true);
    return { kind: 'ACCEPTED', orderNo: order.orderNo };
  }

  async findOrders(q: { orderNo?: string; channelOrderNo?: string; iccid?: string }): Promise<ProviderOrderInfo[]> {
    this.findCalls++;
    if (this.staleLookups > 0) {
      this.staleLookups--;
      return [];
    }
    return [...this.ordersByKey.values()]
      .filter((o) => (q.orderNo ? o.orderNo === q.orderNo : true) && (q.channelOrderNo ? o.req.channelOrderNo === q.channelOrderNo : true))
      .map((o) => ({
        orderNo: o.orderNo,
        channelOrderNo: o.req.channelOrderNo,
        productCode: o.req.productCode,
        orderStatus: o.failCode ? 'ABANDON' : o.status,
        ...(o.failCode ? {} : { profileStatus: o.profileStatus }),
        ...(o.failCode ? {} : { qrCode: o.qrCode, iccid: o.iccid }),
      }));
  }

  /** Removes and returns the webhook events produced so far. */
  takeEvents(): ProviderWebhookBody[] {
    const out = this.events;
    this.events = [];
    return out;
  }

  orderStatusEvent(orderNo: string, orderStatus: string, at: Date): ProviderWebhookBody {
    const o = [...this.ordersByKey.values()].find((x) => x.orderNo === orderNo);
    if (!o) throw new Error(`fake: unknown order ${orderNo}`);
    o.status = orderStatus;
    return this.sign({
      code: '0000',
      msg: 'success',
      timestamp: iso(this.now()),
      data: {
        eventType: 5,
        businessType: 'ESIM',
        data: [{ orderNo, channelOrderNo: o.req.channelOrderNo, iccid: o.iccid, orderStatus, statusChangeTime: iso(at) }],
      },
    });
  }

  /** Changes the profile at the provider (visible to order/orders at once) and returns its eventType 4 webhook. */
  profileEvent(orderNo: string, state: string, at: Date): ProviderWebhookBody {
    const o = [...this.ordersByKey.values()].find((x) => x.orderNo === orderNo);
    if (!o) throw new Error(`fake: unknown order ${orderNo}`);
    o.profileStatus = PROFILE_STATUS[state] ?? 'unavailable';
    return this.sign({
      code: '0000',
      msg: 'success',
      timestamp: iso(this.now()),
      data: {
        eventType: 4,
        businessType: 'ESIM',
        data: [{ iccid: o.iccid, state, installDevice: 'iPhone 16 Pro', installCount: '1', installTime: iso(at), updateTime: iso(at), iccidOrderList: [orderNo] }],
      },
    });
  }

  private orderCreatedEvent(o: FakeOrder): ProviderWebhookBody {
    const ok = o.failCode === null;
    return this.sign({
      code: ok ? '0000' : o.failCode,
      msg: ok ? 'success' : 'issue failed',
      timestamp: iso(this.now()),
      data: {
        eventType: 1,
        businessType: 'ESIM',
        idempotencyKey: o.req.idempotencyKey,
        orderInfo: {
          orderNo: o.orderNo,
          channelOrderNo: o.req.channelOrderNo,
          ...(ok
            ? {
                iccid: o.iccid,
                qrCode: o.qrCode,
                imsi: '260036615121111',
                msisdn: '837383282',
                latestActivationTime: iso(new Date(this.now().getTime() + 60 * 86_400_000)),
              }
            : {}),
          createdTime: iso(this.now()),
          orderType: 'MULTIPLEMONTHS_AUTO',
        },
      },
    });
  }

  private sign(body: Record<string, unknown>): ProviderWebhookBody {
    return { ...body, sign: signProviderPayload(body, this.secret) };
  }
}

/** iccid/profile state (webhook eventType 4) → order/orders profileStatus, for the simulator. */
const PROFILE_STATUS: Record<string, string> = {
  Released: 'nodownload',
  Downloaded: 'downloaded',
  Installed: 'activated',
  Enabled: 'activated',
  Disabled: 'disabled',
  Deleted: 'deleted',
  Error: 'downloadfail',
};

/** Provider time format: yyyy-MM-dd'T'HH:mm:ss'Z' (no milliseconds). */
export function iso(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
