import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { normalizeProduct, type NormalizedProduct, type ProviderProductInfo } from './catalogue.js';

export const DEFAULT_CATALOGUE_PATH = fileURLToPath(new URL('../../data/provider-products.json', import.meta.url));

interface ListResponse {
  code: string;
  msg?: string;
  data?: { total: number; list: ProviderProductInfo[] };
}

/** Parses a saved `products/list` response (the same shape the live sync would page through). */
export function parseCatalogueResponse(json: unknown): ProviderProductInfo[] {
  const body = json as ListResponse;
  if (body?.code !== '0000') throw new Error(`Catalogue response code ${String(body?.code)} (${body?.msg ?? 'no message'})`);
  const list = body.data?.list;
  if (!Array.isArray(list)) throw new Error('Catalogue response has no data.list');
  if (body.data!.total !== list.length) {
    throw new Error(`Catalogue says total=${body.data!.total} but lists ${list.length} products`);
  }
  const codes = new Set<string>();
  for (const p of list) {
    if (codes.has(p.productCode)) throw new Error(`Duplicate productCode ${p.productCode}`);
    codes.add(p.productCode);
  }
  return list;
}

export function loadCatalogue(path = DEFAULT_CATALOGUE_PATH): NormalizedProduct[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new Error(`Cannot read catalogue file ${path}: ${(e as Error).message}`);
  }
  return parseCatalogueResponse(JSON.parse(text)).map(normalizeProduct);
}
