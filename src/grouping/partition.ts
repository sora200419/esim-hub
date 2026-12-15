/**
 * Splits a grid of products (rows = data size, cols = days) into as few
 * rectangular listings as possible under a platform's limits.
 *
 * Why rectangles: a listing has two variation tiers (Data × Days) and the
 * marketplaces build SKUs as the cartesian product of the tier options. A
 * rectangle of contiguous sizes × contiguous day options is exactly one listing
 * with no dead combinations, and "contiguous" keeps each listing easy to read
 * for a buyer ("1–3GB/day, 4–12 days").
 *
 * Search: for each orientation (bands of rows cut into column segments, and the
 * transpose), a two-level dynamic programme:
 *   outer DP over contiguous row bands, inner DP over contiguous column segments.
 * Both are exact for this shape, so the result is the minimum number of
 * listings among all "banded" rectangle partitions. Ties are broken by the
 * smallest worst price ratio (a tighter price range reads better on the shelf).
 *
 * Feasibility is monotone (any sub-rectangle of a valid listing is valid), so a
 * single product is always a valid listing: nothing is ever dropped for
 * being impossible to place.
 */

export interface Limits {
  /** Max SKUs (variations) per listing; counted as rows × cols (the full cartesian grid). */
  maxSkus: number;
  /** Max highest ÷ lowest price inside one listing, or null for no limit. */
  maxPriceRatio: number | null;
  /** Max options in one tier. */
  maxOptionsPerTier: number;
}

export interface Cell<T> {
  row: number;
  col: number;
  /** Selling price in any unit (only ratios matter). Must be > 0. */
  price: number;
  item: T;
}

export interface Rect<T> {
  rowFrom: number;
  rowTo: number; // inclusive
  colFrom: number;
  colTo: number; // inclusive
  cells: Cell<T>[];
  priceRatio: number;
}

interface Cost {
  count: number;
  worstRatio: number;
}

interface Plan {
  cost: Cost;
  rects: Array<readonly [number, number, number, number]>; // rowFrom,rowTo,colFrom,colTo
}

const better = (a: Cost, b: Cost): boolean =>
  a.count < b.count || (a.count === b.count && a.worstRatio < b.worstRatio - 1e-12);

export function partitionGrid<T>(nRows: number, nCols: number, cells: Cell<T>[], limits: Limits): Rect<T>[] {
  if (cells.length === 0) return [];
  const grid: Array<Array<Cell<T> | undefined>> = Array.from({ length: nRows }, () => Array<Cell<T> | undefined>(nCols));
  for (const c of cells) {
    if (!(c.price > 0)) throw new Error(`Cell (${c.row},${c.col}) has non-positive price`);
    if (grid[c.row]![c.col]) throw new Error(`Two products in cell (${c.row},${c.col})`);
    grid[c.row]![c.col] = c;
  }

  const a = solve(nRows, nCols, (r, c) => grid[r]![c], limits);
  const b = solve(nCols, nRows, (r, c) => grid[c]![r], limits);
  const useTransposed = better(b.cost, a.cost);
  const rects = useTransposed ? b.rects.map(([c0, c1, r0, r1]) => [r0, r1, c0, c1] as const) : a.rects;

  return rects
    .map(([r0, r1, c0, c1]) => {
      const inside: Cell<T>[] = [];
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (grid[r]![c]) inside.push(grid[r]![c]!);
      return { rowFrom: r0, rowTo: r1, colFrom: c0, colTo: c1, cells: inside, priceRatio: ratioOf(inside) };
    })
    .sort((x, y) => x.rowFrom - y.rowFrom || x.colFrom - y.colFrom);
}

export function ratioOf(prices: Array<{ price: number }>): number {
  if (prices.length === 0) return 1;
  let lo = Infinity;
  let hi = 0;
  for (const c of prices) {
    lo = Math.min(lo, c.price);
    hi = Math.max(hi, c.price);
  }
  return hi / lo;
}

/** null = infeasible; otherwise the price ratio (empty rectangles list nothing). */
function rectRatio<T>(
  at: (r: number, c: number) => Cell<T> | undefined,
  r0: number,
  r1: number,
  c0: number,
  c1: number,
  limits: Limits,
): { ratio: number; empty: boolean } | null {
  const nr = r1 - r0 + 1;
  const nc = c1 - c0 + 1;
  let lo = Infinity;
  let hi = 0;
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const cell = at(r, c);
      if (cell) {
        lo = Math.min(lo, cell.price);
        hi = Math.max(hi, cell.price);
      }
    }
  }
  if (hi === 0) return { ratio: 1, empty: true };
  if (nr > limits.maxOptionsPerTier || nc > limits.maxOptionsPerTier) return null;
  if (nr * nc > limits.maxSkus) return null;
  const ratio = hi / lo;
  if (limits.maxPriceRatio !== null && ratio > limits.maxPriceRatio + 1e-12) return null;
  return { ratio, empty: false };
}

function solve<T>(nRows: number, nCols: number, at: (r: number, c: number) => Cell<T> | undefined, limits: Limits): Plan {
  // Best column segmentation of the row band r0..r1 (inner DP).
  const inner = (r0: number, r1: number): Plan | null => {
    const best: Array<Plan | null> = Array<Plan | null>(nCols + 1).fill(null);
    best[0] = { cost: { count: 0, worstRatio: 1 }, rects: [] };
    for (let j = 1; j <= nCols; j++) {
      for (let i = 0; i < j; i++) {
        const prev = best[i];
        if (!prev) continue;
        const seg = rectRatio(at, r0, r1, i, j - 1, limits);
        if (!seg) continue;
        const cand: Plan = seg.empty
          ? prev
          : {
              cost: { count: prev.cost.count + 1, worstRatio: Math.max(prev.cost.worstRatio, seg.ratio) },
              rects: [...prev.rects, [r0, r1, i, j - 1] as const],
            };
        const cur = best[j];
        if (!cur || better(cand.cost, cur.cost)) best[j] = cand;
      }
    }
    return best[nCols] ?? null;
  };

  // Best split of rows into contiguous bands (outer DP).
  const outer: Array<Plan | null> = Array<Plan | null>(nRows + 1).fill(null);
  outer[0] = { cost: { count: 0, worstRatio: 1 }, rects: [] };
  for (let k = 1; k <= nRows; k++) {
    for (let m = 0; m < k; m++) {
      const prev = outer[m];
      if (!prev) continue;
      const band = inner(m, k - 1);
      if (!band) continue;
      const cand: Plan = {
        cost: { count: prev.cost.count + band.cost.count, worstRatio: Math.max(prev.cost.worstRatio, band.cost.worstRatio) },
        rects: [...prev.rects, ...band.rects],
      };
      const cur = outer[k];
      if (!cur || better(cand.cost, cur.cost)) outer[k] = cand;
    }
  }
  const result = outer[nRows];
  if (!result) throw new Error('No feasible partition: the limits do not even allow a single-SKU listing');
  return result;
}
