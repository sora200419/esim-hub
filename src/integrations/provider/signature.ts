import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Provider webhook signature (docs/provider-api.md §7.5):
 *  1. every field except the top-level `sign`, skipping null / empty values
 *  2. nested objects flattened with dot paths (data.orderInfo.iccid)
 *  3. "key + value" strings sorted ascending (ASCII), joined with no separator
 *  4. md5(secret + joined + secret), 32-char lowercase hex
 *
 * Arrays (not specified by the provider) — our rule: each element is a path
 * segment named by its index, so data.data[0].iccid becomes "data.data.0.iccid"
 * and iccidOrderList: ["PV1"] becomes "data.data.0.iccidOrderList.0" + "PV1".
 * Why: it is the same dot-path rule applied to arrays, it covers arrays of
 * objects and of scalars, it keeps element order significant, and it never
 * needs JSON-stringify (whose spacing / key order would be another unknown).
 * Empty arrays are skipped like other empty values. The rule lives only in
 * flattenForSigning, so changing it once the provider confirms is one edit.
 */
export function flattenForSigning(body: Record<string, unknown>): string[] {
  const out: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}.${i}`));
      return;
    }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(v, path ? `${path}.${k}` : k);
      return;
    }
    const text = String(value);
    if (text === '') return;
    out.push(path + text);
  };
  for (const [k, v] of Object.entries(body)) {
    if (k === 'sign') continue;
    walk(v, k);
  }
  // Plain code-unit comparison = ASCII order for ASCII keys (no locale rules).
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function signProviderPayload(body: Record<string, unknown>, secret: string): string {
  if (!secret) throw new Error('Provider webhook secret is empty');
  const joined = flattenForSigning(body).join('');
  return createHash('md5').update(secret + joined + secret, 'utf8').digest('hex');
}

export function verifyProviderSignature(body: Record<string, unknown>, secret: string): boolean {
  const given = body['sign'];
  if (typeof given !== 'string' || !/^[0-9a-f]{32}$/i.test(given)) return false;
  const expected = signProviderPayload(body, secret);
  return timingSafeEqual(Buffer.from(given.toLowerCase(), 'utf8'), Buffer.from(expected, 'utf8'));
}
