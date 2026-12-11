export interface CachedTileEntry<T> {
  key: string;
  cx: number;
  cy: number;
  data: T;
  lastUsed: number;
}

/**
 * Zoom-gated tile cache with in-flight deduplication and farthest-distance / LRU eviction
 * (covers Wandering's `MOST_TILES = 48` region tiles and Dagger's multi-level 256px relief pyramid).
 */
export class AtlasTileCache<T> {
  private readonly maxEntries: number;
  private readonly maxConcurrent: number;
  private readonly cache = new Map<string, CachedTileEntry<T>>();
  private readonly inflight = new Map<string, Promise<T | null>>();
  private activeCount = 0;
  private clock = 0;

  constructor(opts?: { maxEntries?: number; maxConcurrent?: number }) {
    this.maxEntries = opts?.maxEntries ?? 64;
    this.maxConcurrent = opts?.maxConcurrent ?? 6;
  }

  get(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    entry.lastUsed = ++this.clock;
    return entry.data;
  }

  has(key: string): boolean {
    return this.cache.has(key);
  }

  size(): number {
    return this.cache.size;
  }

  request(
    key: string,
    cx: number,
    cy: number,
    loader: () => Promise<T>,
    focusX: number,
    focusY: number,
    onLoaded?: () => void,
  ): T | undefined {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    if (this.inflight.has(key) || this.activeCount >= this.maxConcurrent) {
      return undefined;
    }
    this.activeCount += 1;
    const p = loader()
      .then((data) => {
        this.cache.set(key, { key, cx, cy, data, lastUsed: ++this.clock });
        this.evictIfNeeded(focusX, focusY);
        onLoaded?.();
        return data;
      })
      .catch(() => null)
      .finally(() => {
        this.activeCount -= 1;
        this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return undefined;
  }

  private evictIfNeeded(focusX: number, focusY: number): void {
    while (this.cache.size > this.maxEntries) {
      let worstKey = '';
      let worstScore = -1;
      for (const [k, e] of this.cache.entries()) {
        const dist2 = (e.cx - focusX) ** 2 + (e.cy - focusY) ** 2;
        const age = Math.max(1, this.clock - e.lastUsed);
        const score = dist2 * 0.75 + age * 0.25;
        if (score > worstScore) {
          worstScore = score;
          worstKey = k;
        }
      }
      if (!worstKey) break;
      this.cache.delete(worstKey);
    }
  }

  clear(): void {
    this.cache.clear();
  }
}

export interface LabelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** AABB label collision helper for dense pin atlases (e.g. Dagger's 15k location pins). */
export function tryPlaceLabelBox(placed: LabelBox[], cand: LabelBox, pad = 2): boolean {
  for (const b of placed) {
    if (
      cand.x0 - pad < b.x1 &&
      cand.x1 + pad > b.x0 &&
      cand.y0 - pad < b.y1 &&
      cand.y1 + pad > b.y0
    ) {
      return false;
    }
  }
  placed.push(cand);
  return true;
}
