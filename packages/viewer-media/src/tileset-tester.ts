/**
 * `<as-tileset-tester>` — Interactive 2×2 seamless wall/texture tiler and
 * 3×3 neighbor auto-tile seam tester (ported from rusty-tales Workbench).
 * Attributes: `src`, `mode` (`wall-2x2` | `tile-3x3`), `tile-size`, `pixelated`.
 */
export class AsTilesetTesterElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['src', 'mode', 'tile-size', 'pixelated'];
  }

  private canvas: HTMLCanvasElement | null = null;
  private img: HTMLImageElement | null = null;
  private mode: 'wall-2x2' | 'tile-3x3' = 'wall-2x2';
  private tileSize = 64;
  private grid = [
    [1, 1, 1],
    [1, 1, 1],
    [1, 1, 1],
  ];

  connectedCallback(): void {
    if (this.canvas) return;
    this.classList.add('as-media-host');
    this.mode = this.getAttribute('mode') === 'tile-3x3' ? 'tile-3x3' : 'wall-2x2';
    this.tileSize = Math.max(8, Number(this.getAttribute('tile-size') || 64));
    this.innerHTML = `
      <div class="as-media-shell">
        <div class="as-media-toolbar">
          <button type="button" class="as-media-btn ${this.mode === 'wall-2x2' ? 'active' : ''}" data-mode="wall-2x2">2×2 Seam</button>
          <button type="button" class="as-media-btn ${this.mode === 'tile-3x3' ? 'active' : ''}" data-mode="tile-3x3">3×3 Auto-Tile</button>
          <span class="as-media-spacer"></span>
          <span class="as-media-meta" data-role="hint">${this.mode === 'tile-3x3' ? 'Click cells to toggle neighbors' : '2×2 seamless repeat check'}</span>
        </div>
        <div class="as-media-stage as-checker">
          <canvas data-role="canvas" style="cursor:pointer"></canvas>
        </div>
      </div>
    `;
    this.canvas = this.querySelector('canvas[data-role="canvas"]');
    const hint = this.querySelector<HTMLSpanElement>('[data-role="hint"]');

    this.querySelectorAll<HTMLButtonElement>('button[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.mode = btn.dataset.mode as 'wall-2x2' | 'tile-3x3';
        this.querySelectorAll('button[data-mode]').forEach((b) => b.classList.toggle('active', b === btn));
        if (hint) hint.textContent = this.mode === 'tile-3x3' ? 'Click cells to toggle neighbors' : '2×2 seamless repeat check';
        this.draw();
      });
    });

    this.canvas?.addEventListener('click', (ev) => {
      if (this.mode !== 'tile-3x3' || !this.canvas) return;
      const rect = this.canvas.getBoundingClientRect();
      const cx = Math.floor(((ev.clientX - rect.left) / rect.width) * 3);
      const cy = Math.floor(((ev.clientY - rect.top) / rect.height) * 3);
      if (cx >= 0 && cx < 3 && cy >= 0 && cy < 3) {
        this.grid[cy][cx] = this.grid[cy][cx] ? 0 : 1;
        this.draw();
      }
    });

    const src = this.getAttribute('src');
    if (src) this.load(src);
  }

  attributeChangedCallback(name: string, _old: string | null, val: string | null): void {
    if (name === 'src' && val) this.load(val);
    if (name === 'tile-size' && val) {
      this.tileSize = Math.max(8, Number(val) || 64);
      this.draw();
    }
  }

  private load(src: string): void {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      this.img = img;
      this.draw();
    };
    img.src = src;
  }

  private draw(): void {
    if (!this.canvas || !this.img) return;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    const pixelated = this.getAttribute('pixelated') !== 'false';

    if (this.mode === 'wall-2x2') {
      const w = Math.min(256, this.img.naturalWidth);
      const h = Math.min(256, this.img.naturalHeight);
      this.canvas.width = w * 2;
      this.canvas.height = h * 2;
      ctx.imageSmoothingEnabled = !pixelated;
      for (let y = 0; y < 2; y++) {
        for (let x = 0; x < 2; x++) {
          ctx.drawImage(this.img, x * w, y * h, w, h);
        }
      }
      return;
    }

    const cell = 84;
    this.canvas.width = cell * 3;
    this.canvas.height = cell * 3;
    ctx.imageSmoothingEnabled = !pixelated;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const cols = Math.max(1, Math.floor(this.img.naturalWidth / this.tileSize));
    const rows = Math.max(1, Math.floor(this.img.naturalHeight / this.tileSize));
    const total = cols * rows;

    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 3; x++) {
        if (!this.grid[y][x]) {
          ctx.fillStyle = '#0f131a';
          ctx.fillRect(x * cell, y * cell, cell, cell);
          continue;
        }
        // 4-bit cardinal mask (N=1, E=2, S=4, W=8)
        let mask = 0;
        if (y > 0 && this.grid[y - 1][x]) mask |= 1;
        if (x < 2 && this.grid[y][x + 1]) mask |= 2;
        if (y < 2 && this.grid[y + 1][x]) mask |= 4;
        if (x > 0 && this.grid[y][x - 1]) mask |= 8;
        const idx = mask % total;
        const sx = (idx % cols) * this.tileSize;
        const sy = Math.floor(idx / cols) * this.tileSize;
        ctx.drawImage(this.img, sx, sy, this.tileSize, this.tileSize, x * cell, y * cell, cell, cell);
      }
    }
    ctx.strokeStyle = 'rgba(148,163,184,0.25)';
    for (let i = 1; i < 3; i++) {
      ctx.beginPath();
      ctx.moveTo(i * cell, 0);
      ctx.lineTo(i * cell, cell * 3);
      ctx.moveTo(0, i * cell);
      ctx.lineTo(cell * 3, i * cell);
      ctx.stroke();
    }
  }
}

export function defineTilesetTesterElement(tagName = 'as-tileset-tester'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsTilesetTesterElement);
  }
}
