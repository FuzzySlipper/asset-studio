import type { SpriteSheetSpec } from '@asset-studio/core';

/**
 * `<as-sprite-player>` — Zero-dependency animated sprite-sheet `<canvas>` player
 * with clip selector, FPS control, step-frame, mirror flip, and pixel-crisp scaling.
 */
export class AsSpritePlayerElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['src', 'frame-width', 'frame-height', 'fps', 'pixelated'];
  }

  private spec: SpriteSheetSpec | null = null;
  private img: HTMLImageElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private clipSelect: HTMLSelectElement | null = null;
  private playing = true;
  private mirrored = false;
  private fps = 8;
  private activeClip = 'all';
  private frameIndex = 0;
  private lastTick = 0;
  private rafId = 0;

  set sheet(spec: SpriteSheetSpec) {
    this.spec = spec;
    this.fps = spec.animations?.[Object.keys(spec.animations)[0]]?.fps ?? this.fps;
    this.loadImage(spec.src);
    this.populateClips();
  }

  connectedCallback(): void {
    if (this.canvas) return;
    this.classList.add('as-media-host');
    this.fps = Math.max(1, Number(this.getAttribute('fps') || 8));
    this.innerHTML = `
      <div class="as-media-shell">
        <div class="as-media-toolbar">
          <select class="as-media-select" data-role="clip" aria-label="Sprite clip"></select>
          <button type="button" class="as-media-btn active" data-act="play">Pause</button>
          <button type="button" class="as-media-btn" data-act="step">Step</button>
          <button type="button" class="as-media-btn" data-act="flip">Flip</button>
          <label class="as-media-meta">FPS <input class="as-media-num" data-role="fps" type="number" min="1" max="60" value="${this.fps}" /></label>
          <span class="as-media-spacer"></span>
          <span class="as-media-meta" data-role="status">Loading…</span>
        </div>
        <div class="as-media-stage as-checker">
          <canvas data-role="canvas"></canvas>
        </div>
      </div>
    `;
    this.canvas = this.querySelector('canvas[data-role="canvas"]');
    this.statusEl = this.querySelector('[data-role="status"]');
    this.clipSelect = this.querySelector('select[data-role="clip"]');

    const playBtn = this.querySelector<HTMLButtonElement>('[data-act="play"]');
    playBtn?.addEventListener('click', () => {
      this.playing = !this.playing;
      playBtn.textContent = this.playing ? 'Pause' : 'Play';
      playBtn.classList.toggle('active', this.playing);
    });
    this.querySelector('[data-act="step"]')?.addEventListener('click', () => {
      this.playing = false;
      if (playBtn) {
        playBtn.textContent = 'Play';
        playBtn.classList.remove('active');
      }
      this.frameIndex += 1;
      this.drawFrame();
    });
    const flipBtn = this.querySelector<HTMLButtonElement>('[data-act="flip"]');
    flipBtn?.addEventListener('click', () => {
      this.mirrored = !this.mirrored;
      flipBtn.classList.toggle('active', this.mirrored);
      this.drawFrame();
    });
    const fpsInput = this.querySelector<HTMLInputElement>('input[data-role="fps"]');
    fpsInput?.addEventListener('change', () => {
      this.fps = Math.max(1, Math.min(60, Number(fpsInput.value) || 8));
    });
    this.clipSelect?.addEventListener('change', () => {
      this.activeClip = this.clipSelect!.value;
      this.frameIndex = 0;
      const anim = this.spec?.animations?.[this.activeClip];
      if (anim?.fps && fpsInput) {
        this.fps = anim.fps;
        fpsInput.value = String(anim.fps);
      }
      this.drawFrame();
    });

    const src = this.getAttribute('src');
    if (src) {
      this.spec = {
        src,
        frameWidth: Number(this.getAttribute('frame-width') || 64),
        frameHeight: Number(this.getAttribute('frame-height') || 64),
        pixelated: this.getAttribute('pixelated') !== 'false',
      };
      this.populateClips();
      this.loadImage(src);
    }

    const loop = (now: number) => {
      this.rafId = requestAnimationFrame(loop);
      if (this.playing && now - this.lastTick >= 1000 / this.fps) {
        this.lastTick = now;
        this.frameIndex += 1;
        this.drawFrame();
      }
    };
    this.rafId = requestAnimationFrame(loop);
  }

  disconnectedCallback(): void {
    cancelAnimationFrame(this.rafId);
  }

  attributeChangedCallback(name: string, _oldVal: string | null, newVal: string | null): void {
    if (!this.canvas) return;
    if (name === 'src' && newVal) {
      this.spec = {
        src: newVal,
        frameWidth: Number(this.getAttribute('frame-width') || this.spec?.frameWidth || 64),
        frameHeight: Number(this.getAttribute('frame-height') || this.spec?.frameHeight || 64),
        pixelated: this.getAttribute('pixelated') !== 'false',
      };
      this.populateClips();
      this.loadImage(newVal);
      return;
    }
    if (!this.spec) return;
    if (name === 'frame-width' && newVal) {
      this.spec.frameWidth = Math.max(1, Number(newVal) || 64);
      this.drawFrame();
    } else if (name === 'frame-height' && newVal) {
      this.spec.frameHeight = Math.max(1, Number(newVal) || 64);
      this.drawFrame();
    } else if (name === 'fps' && newVal) {
      this.fps = Math.max(1, Math.min(60, Number(newVal) || 8));
      const fpsInput = this.querySelector<HTMLInputElement>('input[data-role="fps"]');
      if (fpsInput) fpsInput.value = String(this.fps);
    } else if (name === 'pixelated') {
      this.spec.pixelated = newVal !== 'false';
      this.drawFrame();
    }
  }

  private populateClips(): void {
    if (!this.clipSelect) return;
    this.clipSelect.innerHTML = '';
    const anims = Object.keys(this.spec?.animations ?? {});
    const entries = anims.length ? anims : ['all'];
    for (const id of entries) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id;
      this.clipSelect.appendChild(opt);
    }
    this.activeClip = entries[0];
  }

  private loadImage(src: string): void {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.onload = () => {
      this.img = image;
      this.frameIndex = 0;
      this.drawFrame();
    };
    image.onerror = () => {
      if (this.statusEl) this.statusEl.textContent = 'Failed to load sprite sheet';
    };
    image.src = src;
  }

  private currentFrames(): number[] {
    if (!this.img || !this.spec) return [0];
    const cols = Math.max(1, Math.floor(this.img.naturalWidth / Math.max(1, this.spec.frameWidth)));
    const rows = Math.max(1, Math.floor(this.img.naturalHeight / Math.max(1, this.spec.frameHeight)));
    const total = cols * rows;
    const anim = this.spec.animations?.[this.activeClip];
    if (anim?.frames?.length) return anim.frames;
    if (anim && typeof anim.start === 'number' && typeof anim.count === 'number') {
      return Array.from({ length: anim.count }, (_, i) => anim.start! + i);
    }
    return Array.from({ length: total }, (_, i) => i);
  }

  private drawFrame(): void {
    if (!this.canvas || !this.img || !this.spec) return;
    const fw = Math.max(1, this.spec.frameWidth);
    const fh = Math.max(1, this.spec.frameHeight);
    const cols = Math.max(1, Math.floor(this.img.naturalWidth / fw));
    const frames = this.currentFrames();
    const f = frames[this.frameIndex % frames.length] ?? 0;
    const sx = (f % cols) * fw;
    const sy = Math.floor(f / cols) * fh;

    const scale = Math.max(1, Math.min(4, Math.floor(240 / Math.max(fw, fh))));
    this.canvas.width = fw * scale;
    this.canvas.height = fh * scale;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = this.spec.pixelated === false;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.save();
    if (this.mirrored) {
      ctx.translate(this.canvas.width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(this.img, sx, sy, fw, fh, 0, 0, this.canvas.width, this.canvas.height);
    ctx.restore();
    if (this.statusEl) {
      this.statusEl.textContent = `Frame ${(this.frameIndex % frames.length) + 1}/${frames.length} (#${f})`;
    }
  }
}

export function defineSpritePlayerElement(tagName = 'as-sprite-player'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsSpritePlayerElement);
  }
}
