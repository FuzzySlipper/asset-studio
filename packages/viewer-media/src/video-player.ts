/**
 * `<as-video-player>` — Zero-dependency zoomable & pannable video viewer.
 * Scales the `<video>` inside an overflow-clipped viewport while keeping playback
 * controls, scrubber, frame stepping, and speed unscaled and always accessible.
 * Attributes: `src`, `loop`, `muted`, `autoplay`, `label`.
 */
export class AsVideoPlayerElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['src', 'loop', 'muted', 'autoplay', 'label'];
  }

  private zoom = 1;
  private panX = 0;
  private panY = 0;
  private rendered = false;

  connectedCallback(): void {
    if (this.rendered) return;
    this.rendered = true;
    this.classList.add('as-media-host');
    this.render();
  }

  attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
    if (!this.rendered || oldVal === newVal) return;
    if (name === 'src') {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
      this.render();
      return;
    }
    const video = this.querySelector<HTMLVideoElement>('video');
    if (!video) return;
    if (name === 'loop') {
      video.loop = this.hasAttribute('loop') && this.getAttribute('loop') !== 'false';
      this.querySelector('[data-act="loop"]')?.classList.toggle('active', video.loop);
    } else if (name === 'muted') {
      video.muted = this.hasAttribute('muted') && this.getAttribute('muted') !== 'false';
      this.querySelector('[data-act="mute"]')?.classList.toggle('active', video.muted);
    }
  }

  private applyTransform(): void {
    if (this.zoom <= 1) {
      this.panX = 0;
      this.panY = 0;
    }
    const video = this.querySelector<HTMLVideoElement>('video');
    if (video) {
      video.style.transform = `translate(${this.panX.toFixed(1)}px, ${this.panY.toFixed(1)}px) scale(${this.zoom})`;
    }
    const label = this.querySelector<HTMLElement>('[data-role="zoom"]');
    if (label) label.textContent = `${Math.round(this.zoom * 100)}%`;
    const stage = this.querySelector<HTMLElement>('[data-role="stage"]');
    if (stage) stage.classList.toggle('is-zoomed', this.zoom > 1);
  }

  private setZoomAt(nextZoom: number, clientX?: number, clientY?: number): void {
    const clamped = Math.max(0.5, Math.min(8, Number(nextZoom.toFixed(3))));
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
    const label = (this.getAttribute('label') ?? '').trim();
    const downloadName = label || src.split('?')[0].split('/').pop() || 'video.mp4';
    const loop = this.hasAttribute('loop') && this.getAttribute('loop') !== 'false';
    const muted = this.hasAttribute('muted') && this.getAttribute('muted') !== 'false';
    const autoplay = this.hasAttribute('autoplay') && this.getAttribute('autoplay') !== 'false';

    this.innerHTML = `
      <div class="as-media-shell">
        <div class="as-media-toolbar">
          <button type="button" class="as-media-btn" data-act="zout" title="Zoom out (Wheel down)">-</button>
          <span class="as-media-meta" data-role="zoom">${Math.round(this.zoom * 100)}%</span>
          <button type="button" class="as-media-btn" data-act="zin" title="Zoom in (Wheel up)">+</button>
          <button type="button" class="as-media-btn" data-act="zreset" title="Reset zoom & pan (Double-click)">1:1</button>
          <select class="as-media-select" data-role="rate" aria-label="Playback speed">
            <option value="0.25">0.25×</option>
            <option value="0.5">0.5×</option>
            <option value="1" selected>1×</option>
            <option value="1.5">1.5×</option>
            <option value="2">2×</option>
          </select>
          <button type="button" class="as-media-btn ${loop ? 'active' : ''}" data-act="loop">Loop</button>
          <button type="button" class="as-media-btn ${muted ? 'active' : ''}" data-act="mute">${muted ? 'Muted' : 'Sound'}</button>
          <span class="as-media-spacer"></span>
          <span class="as-media-meta" style="font-size:11px">Wheel: zoom · Drag: pan</span>
          ${
            src
              ? `<a class="as-media-btn" href="${escapeAttr(src)}" target="_blank" rel="noreferrer" title="Open raw video in new tab">Raw ↗</a>
                 <a class="as-media-btn" href="${escapeAttr(src)}" download="${escapeAttr(downloadName)}" title="Download video file">⬇ Download</a>`
              : ''
          }
        </div>
        <div class="as-media-stage as-media-stage-zoomable as-video-stage" data-role="stage">
          ${
            src
              ? `<video class="as-video" src="${escapeAttr(src)}" playsinline preload="metadata" ${loop ? 'loop' : ''} ${muted ? 'muted' : ''} ${autoplay ? 'autoplay' : ''}></video>`
              : `<div class="as-media-empty">No video source</div>`
          }
        </div>
        <div class="as-video-controls">
          <button type="button" class="as-media-btn" data-act="play">Play</button>
          <button type="button" class="as-media-btn" data-act="step-back" title="Step back 1 frame (-1/30s)">-1f</button>
          <button type="button" class="as-media-btn" data-act="step-fwd" title="Step forward 1 frame (+1/30s)">+1f</button>
          <input type="range" class="as-video-scrub" data-role="scrub" min="0" max="1000" value="0" aria-label="Seek video" />
          <span class="as-media-meta as-video-time" data-role="time">0:00.0 / 0:00.0</span>
        </div>
      </div>
    `;

    const video = this.querySelector<HTMLVideoElement>('video');
    const stage = this.querySelector<HTMLElement>('[data-role="stage"]');
    const playBtn = this.querySelector<HTMLButtonElement>('[data-act="play"]');
    const scrub = this.querySelector<HTMLInputElement>('[data-role="scrub"]');
    const timeEl = this.querySelector<HTMLElement>('[data-role="time"]');
    const rateSel = this.querySelector<HTMLSelectElement>('[data-role="rate"]');
    const loopBtn = this.querySelector<HTMLButtonElement>('[data-act="loop"]');
    const muteBtn = this.querySelector<HTMLButtonElement>('[data-act="mute"]');

    const syncTime = () => {
      if (!video) return;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      if (scrub && dur > 0) {
        scrub.value = String(Math.round((cur / dur) * 1000));
      }
      if (timeEl) {
        timeEl.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
      }
    };

    const syncPlayBtn = () => {
      if (!video || !playBtn) return;
      playBtn.textContent = video.paused ? 'Play' : 'Pause';
      playBtn.classList.toggle('active', !video.paused);
    };

    const togglePlay = () => {
      if (!video) return;
      if (video.paused) {
        void video.play();
      } else {
        video.pause();
      }
    };

    video?.addEventListener('play', syncPlayBtn);
    video?.addEventListener('pause', syncPlayBtn);
    video?.addEventListener('ended', syncPlayBtn);
    video?.addEventListener('loadedmetadata', () => {
      syncTime();
      syncPlayBtn();
    });
    video?.addEventListener('timeupdate', syncTime);

    playBtn?.addEventListener('click', togglePlay);
    this.querySelector('[data-act="step-back"]')?.addEventListener('click', () => {
      if (!video) return;
      video.pause();
      video.currentTime = Math.max(0, video.currentTime - 1 / 30);
      syncTime();
    });
    this.querySelector('[data-act="step-fwd"]')?.addEventListener('click', () => {
      if (!video) return;
      video.pause();
      const dur = Number.isFinite(video.duration) ? video.duration : video.currentTime + 1;
      video.currentTime = Math.min(dur, video.currentTime + 1 / 30);
      syncTime();
    });
    scrub?.addEventListener('input', () => {
      if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
      video.currentTime = (Number(scrub.value) / 1000) * video.duration;
      syncTime();
    });
    rateSel?.addEventListener('change', () => {
      if (!video) return;
      video.playbackRate = Number(rateSel.value) || 1;
    });
    loopBtn?.addEventListener('click', () => {
      if (!video) return;
      video.loop = !video.loop;
      loopBtn.classList.toggle('active', video.loop);
    });
    muteBtn?.addEventListener('click', () => {
      if (!video) return;
      video.muted = !video.muted;
      muteBtn.classList.toggle('active', video.muted);
      muteBtn.textContent = video.muted ? 'Muted' : 'Sound';
    });

    this.querySelector('[data-act="zin"]')?.addEventListener('click', () => this.setZoomAt(this.zoom * 1.25));
    this.querySelector('[data-act="zout"]')?.addEventListener('click', () => this.setZoomAt(this.zoom / 1.25));
    this.querySelector('[data-act="zreset"]')?.addEventListener('click', () => {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
      this.applyTransform();
    });

    stage?.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
        this.setZoomAt(this.zoom * factor, e.clientX, e.clientY);
      },
      { passive: false },
    );

    stage?.addEventListener('dblclick', () => {
      this.zoom = 1;
      this.panX = 0;
      this.panY = 0;
      this.applyTransform();
    });

    let pointerDown = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let origPanX = 0;
    let origPanY = 0;
    stage?.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      pointerDown = true;
      moved = false;
      startX = e.clientX;
      startY = e.clientY;
      origPanX = this.panX;
      origPanY = this.panY;
      if (this.zoom > 1) {
        stage.setPointerCapture(e.pointerId);
        stage.classList.add('is-dragging');
      }
    });
    stage?.addEventListener('pointermove', (e) => {
      if (!pointerDown || this.zoom <= 1) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      this.panX = origPanX + dx;
      this.panY = origPanY + dy;
      this.applyTransform();
    });
    const finishPointer = (e: PointerEvent) => {
      if (!pointerDown) return;
      pointerDown = false;
      stage?.classList.remove('is-dragging');
      if (stage?.hasPointerCapture(e.pointerId)) {
        stage.releasePointerCapture(e.pointerId);
      }
      if (!moved) {
        togglePlay();
      }
    };
    stage?.addEventListener('pointerup', finishPointer);
    stage?.addEventListener('pointercancel', () => {
      pointerDown = false;
      stage?.classList.remove('is-dragging');
    });

    this.applyTransform();
  }
}

function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(1).padStart(4, '0');
  return `${m}:${s}`;
}

function escapeAttr(s: string): string {
  return s
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c)
    .replace(/'/g, '&#39;');
}

export function defineVideoPlayerElement(tagName = 'as-video-player'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsVideoPlayerElement);
  }
}
