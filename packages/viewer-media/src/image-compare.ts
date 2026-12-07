import { dispatchStudioEvent } from '@asset-studio/viewer-core';

export type ImageCompareMode = 'single' | 'side-by-side' | 'swipe';

/**
 * `<as-image-compare>` — Zero-dependency 2D image viewer with pixel/linear toggle,
 * zoom, side-by-side, and interactive before/after swipe comparison.
 * Attributes: `src`, `compare-src`, `label`, `compare-label`, `mode` (`single`|`side-by-side`|`swipe`), `pixelated`.
 */
export class AsImageCompareElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['src', 'compare-src', 'label', 'compare-label', 'mode', 'pixelated'];
  }

  private mode: ImageCompareMode = 'single';
  private pixelated = false;
  private zoom = 1;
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

  attributeChangedCallback(): void {
    if (!this.rendered) return;
    this.pixelated = this.hasAttribute('pixelated') && this.getAttribute('pixelated') !== 'false';
    const attrMode = this.getAttribute('mode');
    if (attrMode === 'side-by-side' || attrMode === 'swipe' || attrMode === 'single') {
      this.mode = attrMode;
    }
    this.render();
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
          <button type="button" class="as-media-btn" data-act="zout">-</button>
          <span class="as-media-meta" data-role="zoom">${Math.round(this.zoom * 100)}%</span>
          <button type="button" class="as-media-btn" data-act="zin">+</button>
          <button type="button" class="as-media-btn" data-act="zreset">1:1</button>
        </div>
        <div class="as-media-stage as-checker">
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
      this.zoom = Math.min(8, Number((this.zoom * 1.25).toFixed(2)));
      this.render();
    });
    this.querySelector('[data-act="zout"]')?.addEventListener('click', () => {
      this.zoom = Math.max(0.25, Number((this.zoom / 1.25).toFixed(2)));
      this.render();
    });
    this.querySelector('[data-act="zreset"]')?.addEventListener('click', () => {
      this.zoom = 1;
      this.render();
    });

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
    const style = `transform: scale(${this.zoom}); transform-origin: center center;`;

    if (cmp && this.mode === 'side-by-side') {
      return `
        <div class="as-sbs">
          <figure class="as-sbs-pane"><figcaption>${escapeHtml(labelA)}</figcaption><img class="${imgClass}" style="${style}" src="${escapeAttr(src)}" alt="${escapeAttr(labelA)}" /></figure>
          <figure class="as-sbs-pane"><figcaption>${escapeHtml(labelB)}</figcaption><img class="${imgClass}" style="${style}" src="${escapeAttr(cmp)}" alt="${escapeAttr(labelB)}" /></figure>
        </div>
      `;
    }

    if (cmp && this.mode === 'swipe') {
      return `
        <div class="as-swipe-wrap" style="${style}">
          <img class="${imgClass}" src="${escapeAttr(cmp)}" alt="${escapeAttr(labelB)}" />
          <div class="as-swipe-top" data-role="swipe-clip" style="clip-path: inset(0 ${100 - this.split}% 0 0)">
            <img class="${imgClass}" src="${escapeAttr(src)}" alt="${escapeAttr(labelA)}" />
          </div>
          <div class="as-swipe-divider" data-role="swipe-divider" style="left:${this.split}%"></div>
          <input class="as-swipe-range" data-role="swipe" type="range" min="0" max="100" value="${this.split}" aria-label="Swipe split" />
        </div>
      `;
    }

    return `<img class="${imgClass}" style="${style}" src="${escapeAttr(src)}" alt="${escapeAttr(labelA)}" />`;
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
