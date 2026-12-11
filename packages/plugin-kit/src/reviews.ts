import { studioRequest } from './studio.js';

export type ReviewRating = '' | 'good' | 'maybe' | 'bad';

export interface StudioReviewRow {
  scope: string;
  assetId: string;
  rating: ReviewRating;
  previousRating?: ReviewRating;
  marked?: boolean;
  note?: string;
  contentHash?: string;
  stale?: boolean;
  updatedAt?: string;
}

export interface ReviewPatch {
  rating?: ReviewRating;
  marked?: boolean;
  note?: string;
}

/**
 * Projects a raw review row against a live revision/fingerprint hash:
 * when `liveHash` differs from a stored `contentHash`, marks the row `stale`,
 * moves the stale `rating` to `previousRating`, and clears active `rating`.
 */
export function projectReview(row: StudioReviewRow, liveHash = ''): StudioReviewRow {
  const lh = (liveHash ?? '').trim();
  const ch = (row.contentHash ?? '').trim();
  const stale = Boolean(row.stale) || (lh !== '' && ch !== '' && ch !== lh);
  if (!stale) {
    return { ...row, stale: false };
  }
  return {
    ...row,
    stale: true,
    previousRating: row.previousRating || row.rating || '',
    rating: '',
  };
}

/**
 * Shared singleton cache of Studio reviews for one `(scope, revision)` pair, wired to
 * `/reviews?scope=...&liveHash=...` and `PUT /reviews`.
 *
 * Critical invariant: `contentHash` is ONLY sent when `patch.rating !== undefined && revision !== ''`.
 * Saving `note` or `marked` omits `contentHash` so a stale rating stays marked stale.
 */
export class ScopeReviews {
  readonly scope: string;
  readonly revision: string;
  private rows = new Map<string, StudioReviewRow>();
  private listeners = new Set<() => void>();
  private loadPromise: Promise<void> | null = null;

  constructor(scope: string, revision = '') {
    this.scope = scope;
    this.revision = revision;
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emit(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
  }

  get(assetId: string): StudioReviewRow | undefined {
    return this.rows.get(assetId);
  }

  all(): StudioReviewRow[] {
    return Array.from(this.rows.values());
  }

  async load(force = false): Promise<void> {
    if (this.loadPromise && !force) return this.loadPromise;
    const qs = new URLSearchParams({ scope: this.scope });
    if (this.revision) qs.set('liveHash', this.revision);
    this.loadPromise = studioRequest<{ reviews?: StudioReviewRow[] | Record<string, StudioReviewRow> }>(
      `/reviews?${qs.toString()}`,
    )
      .then((res) => {
        this.rows.clear();
        const raw = res?.reviews;
        const list: StudioReviewRow[] = Array.isArray(raw)
          ? raw
          : raw && typeof raw === 'object'
            ? Object.values(raw)
            : [];
        for (const item of list) {
          if (item && item.assetId) {
            this.rows.set(item.assetId, projectReview(item, this.revision));
          }
        }
        this.emit();
      })
      .catch(() => {
        this.loadPromise = null;
      });
    return this.loadPromise;
  }

  buildSavePayload(assetId: string, patch: ReviewPatch): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      scope: this.scope,
      assetId,
    };
    if (patch.rating !== undefined) {
      payload.rating = patch.rating;
      if (this.revision) {
        payload.contentHash = this.revision;
      }
    }
    if (patch.marked !== undefined) payload.marked = patch.marked;
    if (patch.note !== undefined) payload.note = patch.note;
    return payload;
  }

  async save(assetId: string, patch: ReviewPatch): Promise<StudioReviewRow> {
    const payload = this.buildSavePayload(assetId, patch);
    const saved = await studioRequest<StudioReviewRow>('/reviews', {
      method: 'PUT',
      body: payload,
    });
    const projected = projectReview(saved, this.revision);
    this.rows.set(assetId, projected);
    this.emit();
    return projected;
  }
}

const scopeCache = new Map<string, ScopeReviews>();

export function getScopeReviews(scope: string, revision = ''): ScopeReviews {
  const key = JSON.stringify([scope, revision]);
  let inst = scopeCache.get(key);
  if (!inst) {
    inst = new ScopeReviews(scope, revision);
    scopeCache.set(key, inst);
  }
  return inst;
}

export function clearScopeReviewsCache(): void {
  scopeCache.clear();
}
