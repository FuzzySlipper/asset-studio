import { dispatchStudioEvent } from '@asset-studio/viewer-core';

export type ImageCompareMode = 'single' | 'side-by-side' | 'swipe';

/**
 * `<as-image-compare>` — Zero-dependency 2D image viewer with pixel/linear toggle,
 * wheel/button zoom, drag-to-pan, side-by-side, and interactive before/after swipe comparison.
 * Attributes: `src`, `compare-src`, `label`, `compare-label`, `mode` (`single`|`side-by-side`|`swipe`), `pixelated`.
 */
export class AsImageCompareElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['src', 'compare-src', 'label', 'compare-label', 'mode', 'pixelated'];
  }

  private mode: ImageCompareMode = 'single';
  private pixelated = false;
  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private split = 50;
  private rendered = false;

  connectedCallback(): void {
    if (this.rendered) return;
    this.rendered = true;
    this.classList.add('as-media-host');
    this.pixelated = this.hasAttribute('pixelated') && this.getAttribute('pixelated') !== 'false';
    const attrMode = this.getAttribute('mode');
    if (attrMode === 'side-by-side' || attrMode === 'swipe' || attrMode === 'single') {
      this.mode = attrMode;
    } else if (this.getAttribute('compare-src')) {
      this.mode = 'swipe';
    }
    this.render();
  }

  attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
    if (!this.rendered || oldVal === newVal) return;
    if (name === 'src' || name === 'compare-src') {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
    }
    this.pixelated = this.hasAttribute('pixelated') && this.getAttribute('pixelated') !== 'false';
    const attrMode = this.getAttribute('mode');
    if (attrMode === 'side-by-side' || attrMode === 'swipe' || attrMode === 'single') {
      this.mode = attrMode;
    }
    this.render();
  }

  private applyTransform(): void {
    if (this.zoom <= 1) {
      this.panX = 0;
      this.panY = 0;
    }
    const transform = `translate(${this.panX.toFixed(1)}px, ${this.panY.toFixed(1)}px) scale(${this.zoom})`;
    this.querySelectorAll<HTMLElement>('[data-role="zoom-target"]').forEach((el) => {
      el.style.transform = transform;
    });
    const label = this.querySelector<HTMLElement>('[data-role="zoom"]');
    if (label) label.textContent = `${Math.round(this.zoom * 100)}%`;
    const stage = this.querySelector<HTMLElement>('[data-role="stage"]');
    if (stage) stage.classList.toggle('is-zoomed', this.zoom > 1);
  }

  private setZoomAt(nextZoom: number, clientX?: number, clientY?: number): void {
    const clamped = Math.max(0.25, Math.min(8, Number(nextZoom.toFixed(3))));
    const stage = this.querySelector<HTMLElement>('[data-role="stage"]');
    if (stage && clientX !== undefined && clientY !== undefined && clamped > 1) {
      const rect = stage.getBoundingClientRect();
      const cx = clientX - (rect.left + rect.width / 2);
      const cy = clientY - (rect.top + rect.height / 2);
      const ratio = clamped / this.zoom;
      this.panX = cx - (cx - this.panX) * ratio;
      this.panY = cy - (cy - this.panY) * ratio;
    }
    this.zoom = clamped;
    this.applyTransform();
  }

  private render(): void {
    const src = this.getAttribute('src') ?? '';
    const cmp = this.getAttribute('compare-src') ?? '';
    const labelA = this.getAttribute('label') ?? 'A';
    const labelB = this.getAttribute('compare-label') ?? 'B';
    const imgClass = this.pixelated ? 'as-img as-pixelated' : 'as-img';

    this.innerHTML = `
      <div class="as-media-shell">
        <div class="as-media-toolbar">
          ${
            cmp
              ? `
                <button type="button" class="as-media-btn ${this.mode === 'swipe' ? 'active' : ''}" data-mode="swipe">Swipe</button>
                <button type="button" class="as-media-btn ${this.mode === 'side-by-side' ? 'active' : ''}" data-mode="side-by-side">Side by Side</button>
                <button type="button" class="as-media-btn ${this.mode === 'single' ? 'active' : ''}" data-mode="single">Single</button>
              `
              : ''
          }
          <button type="button" class="as-media-btn ${this.pixelated ? 'active' : ''}" data-act="pixel">Pixel</button>
          <button type="button" class="as-media-btn" data-act="zout" title="Zoom out (Wheel down)">-</button>
          <span class="as-media-meta" data-role="zoom">${Math.round(this.zoom * 100)}%</span>
          <button type="button" class="as-media-btn" data-act="zin" title="Zoom in (Wheel up)">+</button>
          <button type="button" class="as-media-btn" data-act="zreset" title="Reset zoom & pan (Double-click)">1:1</button>
          <span class="as-media-spacer"></span>
          <span class="as-media-meta" style="font-size:11px">Wheel: zoom · Drag: pan</span>
        </div>
        <div class="as-media-stage as-media-stage-zoomable as-checker ${this.zoom > 1 ? 'is-zoomed' : ''}" data-role="stage">
          ${this.renderStage(src, cmp, labelA, labelB, imgClass)}
        </div>
      </div>
    `;

    this.querySelectorAll<HTMLButtonElement>('button[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.mode = btn.dataset.mode as ImageCompareMode;
        this.render();
        dispatchStudioEvent(this, 'as:mode-change', { mode: this.mode });
      });
    });

    this.querySelector('[data-act="pixel"]')?.addEventListener('click', () => {
      this.pixelated = !this.pixelated;
      this.render();
    });
    this.querySelector('[data-act="zin"]')?.addEventListener('click', () => {
      this.setZoomAt(this.zoom * 1.25);
    });
    this.querySelector('[data-act="zout"]')?.addEventListener('click', () => {
      this.setZoomAt(this.zoom / 1.25);
    });
    this.querySelector('[data-act="zreset"]')?.addEventListener('click', () => {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
      this.applyTransform();
    });

    const stage = this.querySelector<HTMLElement>('[data-role="stage"]');
    stage?.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
        this.setZoomAt(this.zoom * factor, e.clientX, e.clientY);
      },
      { passive: false },
    );

    stage?.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement)?.closest('input[data-role="swipe"]')) return;
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
      this.applyTransform();
    });

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origPanX = 0;
    let origPanY = 0;
    stage?.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.zoom <= 1) return;
      if ((e.target as HTMLElement)?.closest('input[data-role="swipe"]')) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      origPanX = this.panX;
      origPanY = this.panY;
      stage.setPointerCapture(e.pointerId);
      stage.classList.add('is-dragging');
    });
    stage?.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      this.panX = origPanX + (e.clientX - startX);
      this.panY = origPanY + (e.clientY - startY);
      this.applyTransform();
    });
    const stopDrag = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      stage?.classList.remove('is-dragging');
      if (stage?.hasPointerCapture(e.pointerId)) {
        stage.releasePointerCapture(e.pointerId);
      }
    };
    stage?.addEventListener('pointerup', stopDrag);
    stage?.addEventListener('pointercancel', stopDrag);

    const slider = this.querySelector<HTMLInputElement>('input[data-role="swipe"]');
    const overlay = this.querySelector<HTMLElement>('[data-role="swipe-clip"]');
    const divider = this.querySelector<HTMLElement>('[data-role="swipe-divider"]');
    slider?.addEventListener('input', () => {
      this.split = Number(slider.value);
      if (overlay) overlay.style.clipPath = `inset(0 ${100 - this.split}% 0 0)`;
      if (divider) divider.style.left = `${this.split}%`;
    });
  }

  private renderStage(src: string, cmp: string, labelA: string, labelB: string, imgClass: string): string {
    if (!src) return `<div class="as-media-empty">No image source</div>`;
    const style = `transform: translate(${this.panX.toFixed(1)}px, ${this.panY.toFixed(1)}px) scale(${this.zoom}); transform-origin: center center;`;

    if (cmp && this.mode === 'side-by-side') {
      return `
        <div class="as-sbs">
          <figure class="as-sbs-pane"><figcaption>${escapeHtml(labelA)}</figcaption><div class="as-sbs-frame"><img data-role="zoom-target" class="${imgClass}" style="${style}" src="${escapeAttr(src)}" alt="${escapeAttr(labelA)}" draggable="false" /></div></figure>
          <figure class="as-sbs-pane"><figcaption>${escapeHtml(labelB)}</figcaption><div class="as-sbs-frame"><img data-role="zoom-target" class="${imgClass}" style="${style}" src="${escapeAttr(cmp)}" alt="${escapeAttr(labelB)}" draggable="false" /></div></figure>
        </div>
      `;
    }

    if (cmp && this.mode === 'swipe') {
      return `
        <div class="as-swipe-wrap" data-role="zoom-target" style="${style}">
          <img class="${imgClass}" src="${escapeAttr(cmp)}" alt="${escapeAttr(labelB)}" draggable="false" />
          <div class="as-swipe-top" data-role="swipe-clip" style="clip-path: inset(0 ${100 - this.split}% 0 0)">
            <img class="${imgClass}" src="${escapeAttr(src)}" alt="${escapeAttr(labelA)}" draggable="false" />
          </div>
          <div class="as-swipe-divider" data-role="swipe-divider" style="left:${this.split}%"></div>
          <input class="as-swipe-range" data-role="swipe" type="range" min="0" max="100" value="${this.split}" aria-label="Swipe split" />
        </div>
      `;
    }

    return `<img data-role="zoom-target" class="${imgClass}" style="${style}" src="${escapeAttr(src)}" alt="${escapeAttr(labelA)}" draggable="false" />`;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/'/g, '&#39;');
}

export function defineImageCompareElement(tagName = 'as-image-compare'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsImageCompareElement);
  }
}
