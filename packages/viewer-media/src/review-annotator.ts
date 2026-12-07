import type { AnnotationRecord, BBox2D } from '@asset-studio/core';
import { dispatchStudioEvent, type ViewportHandle } from '@asset-studio/viewer-core';

export interface ReviewAnnotatorOptions {
  assetId: string;
  stage?: string;
  viewport?: ViewportHandle;
  tags?: string[];
  onSubmit?: (annotation: AnnotationRecord) => void | Promise<void>;
  onCancel?: () => void;
}

export interface ReviewAnnotatorHandle {
  dispose(): void;
}

const DEFAULT_TAGS = ['artifact', 'seam', 'silhouette', 'rig-weight', 'color', 'framing', 'other'];

/**
 * Mounts an interactive spatial bounding-box & review-note annotator over any
 * 2D media container or 3D ViewportHandle. Zero hardcoded backend routes:
 * callers wire `onSubmit` or listen for the `as:annotate` event.
 */
export function mountReviewAnnotator(
  host: HTMLElement,
  options: ReviewAnnotatorOptions,
): ReviewAnnotatorHandle {
  const pos = getComputedStyle(host).position;
  if (pos === 'static') host.style.position = 'relative';

  const overlay = document.createElement('div');
  overlay.className = 'as-annotator-overlay';
  const tags = options.tags?.length ? options.tags : DEFAULT_TAGS;

  overlay.innerHTML = `
    <div class="as-annotator-box" data-role="box" style="display:none"></div>
    <form class="as-annotator-panel" data-role="form">
      <div class="as-annotator-title">Mark Defect / Note (drag box on stage)</div>
      <div class="as-annotator-row">
        <select class="as-media-select" name="tag">
          ${tags.map((t) => `<option value="${t}">${t}</option>`).join('')}
        </select>
        <input class="as-media-input" name="note" type="text" placeholder="Describe issue…" required />
      </div>
      <div class="as-annotator-row">
        <button type="submit" class="as-media-btn active">Save Annotation</button>
        <button type="button" class="as-media-btn" data-act="cancel">Cancel</button>
      </div>
    </form>
  `;
  host.appendChild(overlay);

  const boxEl = overlay.querySelector<HTMLDivElement>('[data-role="box"]')!;
  const form = overlay.querySelector<HTMLFormElement>('[data-role="form"]')!;
  let dragStart: [number, number] | null = null;
  let bbox: BBox2D | undefined;

  const onPointerDown = (e: PointerEvent) => {
    if ((e.target as HTMLElement).closest('.as-annotator-panel')) return;
    const rect = overlay.getBoundingClientRect();
    dragStart = [e.clientX - rect.left, e.clientY - rect.top];
    boxEl.style.display = 'block';
    boxEl.style.left = `${dragStart[0]}px`;
    boxEl.style.top = `${dragStart[1]}px`;
    boxEl.style.width = '0px';
    boxEl.style.height = '0px';
  };

  const onPointerMove = (e: PointerEvent) => {
    if (!dragStart) return;
    const rect = overlay.getBoundingClientRect();
    const cx = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const cy = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    const x = Math.min(dragStart[0], cx);
    const y = Math.min(dragStart[1], cy);
    const w = Math.abs(cx - dragStart[0]);
    const h = Math.abs(cy - dragStart[1]);
    boxEl.style.left = `${x}px`;
    boxEl.style.top = `${y}px`;
    boxEl.style.width = `${w}px`;
    boxEl.style.height = `${h}px`;
    bbox = {
      x: Number((x / Math.max(1, rect.width)).toFixed(4)),
      y: Number((y / Math.max(1, rect.height)).toFixed(4)),
      w: Number((w / Math.max(1, rect.width)).toFixed(4)),
      h: Number((h / Math.max(1, rect.height)).toFixed(4)),
      normalized: true,
    };
  };

  const onPointerUp = () => {
    dragStart = null;
  };

  overlay.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);

  form.querySelector('[data-act="cancel"]')?.addEventListener('click', () => {
    options.onCancel?.();
    dispose();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const tag = String(fd.get('tag') || 'other');
    const note = String(fd.get('note') || '').trim();
    const ctx = options.viewport?.getAnnotationContext?.();
    const record: AnnotationRecord = {
      id: `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      assetId: options.assetId,
      stage: options.stage,
      kind: ctx && ctx.assetKind !== 'media' ? 'mask_3d' : 'bbox_2d',
      tag,
      note,
      bbox,
      payload: ctx ? (ctx as unknown as Record<string, unknown>) : undefined,
      status: 'open',
      createdAt: new Date().toISOString(),
    };
    dispatchStudioEvent(host, 'as:annotate', record);
    await options.onSubmit?.(record);
    dispose();
  });

  const dispose = () => {
    overlay.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    overlay.remove();
  };

  return { dispose };
}

export class AsReviewAnnotatorElement extends HTMLElement {
  private handle: ReviewAnnotatorHandle | null = null;
  public viewport?: ViewportHandle;

  connectedCallback(): void {
    const parent = this.parentElement;
    if (!parent) return;
    this.handle = mountReviewAnnotator(parent, {
      assetId: this.getAttribute('asset-id') || 'unknown',
      stage: this.getAttribute('stage') || undefined,
      viewport: this.viewport,
    });
  }

  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineReviewAnnotatorElement(tagName = 'as-review-annotator'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsReviewAnnotatorElement);
  }
}
