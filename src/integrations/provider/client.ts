/**
 * eSIM provider API client (docs/provider-api.md). The interface is what the
 * services depend on; HttpProviderClient is the real integration and
 * FakeProvider (fake.ts) the simulator used by tests and the demo.
 */

export interface CreateOrderRequest {
  productCode: string;
  channelOrderNo: string;
  idempotencyKey: string;
  email?: string;
}

/** ACCEPTED: provider returned orderNo. IN_PROGRESS: subCode 5000, same key still processing. */
export type CreateOrderResult = { kind: 'ACCEPTED'; orderNo: string } | { kind: 'IN_PROGRESS' };

export interface ProviderOrderInfo {
  orderNo: string;
  channelOrderNo: string;
  productCode: string;
  orderStatus: string;
  /** ungenerated, failed, nodownload, downloaded, downloadfail, activated, disabled, deleted, unavailable (§5.2). */
  profileStatus?: string;
  qrCode?: string;
  iccid?: string;
}

/**
 * retry:
 *  - SAME_KEY: transient (timeout, 2000, 0429, 4010 balance). Call again later with the
 *    same idempotencyKey; the provider de-duplicates, so no second eSIM is bought.
 *  - NEVER: the request is wrong or the product cannot be sold; retrying cannot help.
 * outcomeUnknown: the request may have reached the provider (timeout, lost reply).
 */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retry: 'SAME_KEY' | 'NEVER',
    readonly code: string,
    readonly subCode?: string,
    readonly outcomeUnknown = false,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface ProviderClient {
  createOrder(req: CreateOrderRequest): Promise<CreateOrderResult>;
  findOrders(q: { orderNo?: string; channelOrderNo?: string; iccid?: string }): Promise<ProviderOrderInfo[]>;
}

interface Envelope<T> {
  code: string;
  msg?: string;
  subCode?: string;
  subMsg?: string;
  data?: T;
}

const NEVER_SUBCODES = new Set(['4001', '4009', '4013', '5013']);

/** Maps a failed order/create envelope to a ProviderError (exported for tests). */
export function classifyCreateOrderFailure(env: Envelope<unknown>): ProviderError | 'IN_PROGRESS' {
  const where = `order/create ${env.code}${env.subCode ? `/${env.subCode}` : ''}`;
  if (env.code === '5000') {
    if (env.subCode === '5000') return 'IN_PROGRESS';
    if (env.subCode === '4010') return new ProviderError(`${where}: provider balance too low`, 'SAME_KEY', env.code, env.subCode);
    if (env.subCode && NEVER_SUBCODES.has(env.subCode)) {
      return new ProviderError(`${where}: ${env.subMsg ?? 'rejected'}`, 'NEVER', env.code, env.subCode);
    }
    return new ProviderError(`${where}: ${env.subMsg ?? 'business error'}`, 'NEVER', env.code, env.subCode);
  }
  if (env.code === '2000' || env.code === '0429') {
    return new ProviderError(`${where}: ${env.code === '2000' ? 'service unavailable' : 'rate limited'}`, 'SAME_KEY', env.code, undefined, true);
  }
  return new ProviderError(`${where}: ${env.msg ?? 'request rejected'}`, 'NEVER', env.code, env.subCode);
}

export interface HttpProviderOptions {
  baseUrl: string;
  accountId: string;
  secret: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class HttpProviderClient implements ProviderClient {
  private token: { value: string; expiresAt: number } | null = null;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: HttpProviderOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  async createOrder(req: CreateOrderRequest): Promise<CreateOrderResult> {
    const env = await this.call<{ orderNo: string }>('/eSIMApi/v2/order/create', { ...req });
    if (env.code === '0000') {
      if (!env.data?.orderNo) throw new ProviderError('order/create: success without orderNo', 'SAME_KEY', env.code, undefined, true);
      return { kind: 'ACCEPTED', orderNo: env.data.orderNo };
    }
    const failure = classifyCreateOrderFailure(env);
    if (failure === 'IN_PROGRESS') return { kind: 'IN_PROGRESS' };
    throw failure;
  }

  async findOrders(q: { orderNo?: string; channelOrderNo?: string; iccid?: string }): Promise<ProviderOrderInfo[]> {
    const env = await this.call<{ list: Array<ProviderOrderInfo & { cardInfo?: { iccid?: string } }> }>('/eSIMApi/v2/order/orders', q);
    if (env.code !== '0000') {
      throw new ProviderError(`order/orders ${env.code}: ${env.msg ?? ''}`, env.code === '2000' || env.code === '0429' ? 'SAME_KEY' : 'NEVER', env.code, env.subCode);
    }
    return (env.data?.list ?? []).map((o) => ({ ...o, iccid: o.iccid ?? o.cardInfo?.iccid }));
  }

  private async getToken(force = false): Promise<string> {
    if (!force && this.token && this.token.expiresAt - 60_000 > this.now()) return this.token.value;
    const env = await this.post<{ accessToken: string; expires: number }>('/oauth/token', {
      accountId: this.opts.accountId,
      secret: this.opts.secret,
    });
    if (env.code !== '0000' || !env.data?.accessToken) {
      throw new ProviderError(`oauth/token ${env.code}: ${env.msg ?? 'no token'}`, 'SAME_KEY', env.code);
    }
    this.token = { value: env.data.accessToken, expiresAt: this.now() + env.data.expires * 1000 };
    return this.token.value;
  }

  /** Authenticated call; on 2003/2004 (token invalid/unknown) gets a new token and tries once more. */
  private async call<T>(path: string, body: unknown): Promise<Envelope<T>> {
    let env = await this.post<T>(path, body, await this.getToken());
    if (env.code === '2003' || env.code === '2004') env = await this.post<T>(path, body, await this.getToken(true));
    return env;
  }

  private async post<T>(path: string, body: unknown, token?: string): Promise<Envelope<T>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json;charset=UTF-8' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    let res: Response;
    try {
      res = await this.fetchImpl(this.opts.baseUrl + path, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch (e) {
      // Only the error name/first line: the original object can carry the request (and its token).
      const reason = e instanceof Error ? `${e.name}: ${e.message.split('\n').find((l) => l.trim()) ?? ''}` : 'unknown error';
      throw new ProviderError(`provider ${path} unreachable (${reason})`, 'SAME_KEY', 'NETWORK', undefined, true);
    }
    if (!res.ok) {
      throw new ProviderError(`provider ${path} HTTP ${res.status}`, 'SAME_KEY', `HTTP_${res.status}`, undefined, true);
    }
    try {
      return (await res.json()) as Envelope<T>;
    } catch {
      throw new ProviderError(`provider ${path} returned a non-JSON body`, 'SAME_KEY', 'BAD_BODY', undefined, true);
    }
  }
}
