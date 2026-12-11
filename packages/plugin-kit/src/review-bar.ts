import { getScopeReviews, type ReviewRating, type ScopeReviews } from './reviews.js';

export interface ReviewBarOptions {
  scope: string;
  assetId: string;
  revision?: string;
  heading?: string;
  readOnly?: boolean;
  onSaved?: (rating: ReviewRating) => void;
}

/**
 * Mounts a zero-framework Studio review bar (Mark toggle, Good/Maybe/Bad/Clear buttons,
 * stale previous-rating badge, and Note textarea) wired to `ScopeReviews`.
 */
export function mountReviewBar(container: HTMLElement, opts: ReviewBarOptions): () => void {
  const store: ScopeReviews = getScopeReviews(opts.scope, opts.revision ?? '');
  void store.load();

  let statusMsg = '';
  let noteDraft = '';
  let noteInitialized = false;

  const root = document.createElement('div');
  root.className = 'as-pk-review-bar';
  root.style.cssText =
    'display:flex;flex-direction:column;gap:6px;padding:8px 10px;border:1px solid rgba(255,255,255,0.12);border-radius:8px;background:rgba(255,255,255,0.03);font-size:12px;';
  container.innerHTML = '';
  container.appendChild(root);

  const render = () => {
    const row = store.get(opts.assetId);
    if (!noteInitialized) {
      noteDraft = row?.note ?? '';
      noteInitialized = true;
    }
    const rating: ReviewRating = row?.rating ?? '';
    const marked = Boolean(row?.marked);
    const stale = Boolean(row?.stale);
    const prevRating = row?.previousRating ?? '';

    root.innerHTML = '';

    const top = document.createElement('div');
    top.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;';
    const titleEl = document.createElement('strong');
    titleEl.textContent = opts.heading || `Review (${opts.assetId})`;
    top.appendChild(titleEl);

    if (stale) {
      const badge = document.createElement('span');
      badge.textContent = prevRating ? `Needs re-review (was ${prevRating})` : 'Needs re-review';
      badge.style.cssText =
        'font-size:10.5px;padding:1px 7px;border-radius:999px;background:rgba(240,164,59,0.18);color:#f0a43b;border:1px solid rgba(240,164,59,0.4);';
      top.appendChild(badge);
    }
    root.appendChild(top);

    const btns = document.createElement('div');
    btns.style.cssText = 'display:flex;align-items:center;gap:5px;flex-wrap:wrap;';

    const mkBtn = (label: string, active: boolean, onClick: () => void, dataRating?: string) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.disabled = Boolean(opts.readOnly);
      if (dataRating !== undefined) b.dataset.rating = dataRating;
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
      b.style.cssText = `padding:3px 8px;border-radius:6px;font-size:11.5px;cursor:pointer;border:1px solid ${
        active ? 'rgba(228,169,76,0.65)' : 'rgba(255,255,255,0.16)'
      };background:${active ? 'rgba(228,169,76,0.2)' : 'rgba(255,255,255,0.05)'};color:${
        active ? '#e4a94c' : 'inherit'
      };`;
      b.addEventListener('click', onClick);
      return b;
    };

    const rate = async (next: ReviewRating) => {
      statusMsg = 'Saving…';
      render();
      try {
        const saved = await store.save(opts.assetId, { rating: rating === next ? '' : next });
        statusMsg = 'Saved';
        opts.onSaved?.(saved.rating);
      } catch (e) {
        statusMsg = e instanceof Error ? e.message : String(e);
      }
      render();
    };

    btns.appendChild(mkBtn('✓ Good', rating === 'good', () => void rate('good'), 'good'));
    btns.appendChild(mkBtn('? Maybe', rating === 'maybe', () => void rate('maybe'), 'maybe'));
    btns.appendChild(mkBtn('! Bad', rating === 'bad', () => void rate('bad'), 'bad'));
    if (rating) {
      btns.appendChild(mkBtn('Clear', false, () => void rate(''), ''));
    }
    btns.appendChild(
      mkBtn(marked ? '★ Marked' : '☆ Mark', marked, async () => {
        statusMsg = 'Saving…';
        render();
        try {
          await store.save(opts.assetId, { marked: !marked });
          statusMsg = 'Saved';
        } catch (e) {
          statusMsg = e instanceof Error ? e.message : String(e);
        }
        render();
      }),
    );
    root.appendChild(btns);

    const form = document.createElement('div');
    form.style.cssText = 'display:flex;gap:6px;align-items:flex-start;';
    const ta = document.createElement('textarea');
    ta.rows = 2;
    ta.value = noteDraft;
    ta.disabled = Boolean(opts.readOnly);
    ta.placeholder = 'Review notes…';
    ta.style.cssText =
      'flex:1;min-width:0;padding:5px 7px;border-radius:6px;border:1px solid rgba(255,255,255,0.16);background:rgba(0,0,0,0.25);color:inherit;font-size:12px;resize:vertical;';
    ta.addEventListener('input', () => {
      noteDraft = ta.value;
    });
    const saveNoteBtn = mkBtn('Save Note', false, async () => {
      statusMsg = 'Saving…';
      render();
      try {
        await store.save(opts.assetId, { note: noteDraft });
        statusMsg = 'Note saved';
      } catch (e) {
        statusMsg = e instanceof Error ? e.message : String(e);
      }
      render();
    });
    form.appendChild(ta);
    form.appendChild(saveNoteBtn);
    root.appendChild(form);

    if (statusMsg) {
      const out = document.createElement('output');
      out.textContent = statusMsg;
      out.style.cssText = 'font-size:10.5px;opacity:0.75;';
      root.appendChild(out);
    }
  };

  render();
  const unsub = store.subscribe(() => {
    const latest = store.get(opts.assetId);
    if (latest && !noteDraft && latest.note) noteDraft = latest.note;
    render();
  });
  return () => {
    unsub();
    container.innerHTML = '';
  };
}

const SafeHTMLElement: typeof HTMLElement =
  typeof HTMLElement !== 'undefined' ? HTMLElement : (class {} as unknown as typeof HTMLElement);

export class AsReviewBarElement extends SafeHTMLElement {
  static get observedAttributes(): string[] {
    return ['scope', 'asset-id', 'revision', 'heading', 'readonly'];
  }

  private cleanup: (() => void) | null = null;

  connectedCallback(): void {
    this.remount();
  }

  disconnectedCallback(): void {
    this.cleanup?.();
    this.cleanup = null;
  }

  attributeChangedCallback(): void {
    if (this.isConnected) this.remount();
  }

  private remount(): void {
    this.cleanup?.();
    const scope = this.getAttribute('scope') || '';
    const assetId = this.getAttribute('asset-id') || '';
    if (!scope || !assetId) return;
    this.cleanup = mountReviewBar(this, {
      scope,
      assetId,
      revision: this.getAttribute('revision') || '',
      heading: this.getAttribute('heading') || undefined,
      readOnly: this.hasAttribute('readonly') && this.getAttribute('readonly') !== 'false',
    });
  }
}
