import { dispatchStudioEvent, type CameraPresetName } from '@asset-studio/viewer-core';
import { mountVdtmViewer, type VdtmViewerHandle } from './viewer.js';

/**
 * Self-contained zero-dependency `<as-vdtm-viewer>` Web Component.
 * Renders both binary `.rvdtm` and `rvdtm-engine-v1` `.vdtm` bundles with zero server required.
 * Attributes: `src`, `head-src`, `clip`, `bones`, `pixel`, `auto-orbit`, `camera-preset`.
 */
export class AsVdtmViewerElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['src', 'head-src', 'clip', 'bones', 'pixel', 'auto-orbit', 'camera-preset'];
  }

  private handle: VdtmViewerHandle | null = null;
  private stageEl: HTMLDivElement | null = null;
  private clipEl: HTMLSelectElement | null = null;
  private statusEl: HTMLSpanElement | null = null;

  get viewport(): VdtmViewerHandle | null {
    return this.handle;
  }

  connectedCallback(): void {
    if (this.stageEl) return;
    this.classList.add('as-vdtm-host');
    this.innerHTML = `
      <div class="as-vdtm-shell">
        <div class="as-vdtm-toolbar">
          <select class="as-vdtm-select" data-role="clip" style="display:none" aria-label="Clip"></select>
          <button type="button" class="as-vdtm-btn active" data-act="play">Pause</button>
          <button type="button" class="as-vdtm-btn" data-act="fit">Fit</button>
          <button type="button" class="as-vdtm-btn" data-act="bones">Bones</button>
          <button type="button" class="as-vdtm-btn" data-act="pixel">Pixel</button>
          <button type="button" class="as-vdtm-btn" data-act="orbit">Orbit</button>
          <span class="as-vdtm-spacer"></span>
          <span class="as-vdtm-status" data-role="status">Ready</span>
        </div>
        <div class="as-vdtm-stage" data-role="stage"></div>
      </div>
    `;

    this.stageEl = this.querySelector('[data-role="stage"]');
    this.clipEl = this.querySelector('[data-role="clip"]');
    this.statusEl = this.querySelector('[data-role="status"]');

    const bonesInit = this.hasAttribute('bones') && this.getAttribute('bones') !== 'false';
    const pixelInit = this.hasAttribute('pixel') && this.getAttribute('pixel') !== 'false';
    const orbitInit = this.hasAttribute('auto-orbit') && this.getAttribute('auto-orbit') !== 'false';

    this.handle = mountVdtmViewer(this.stageEl!, {
      src: this.getAttribute('src') || undefined,
      headSrc: this.getAttribute('head-src') || undefined,
      clip: this.getAttribute('clip') || undefined,
      showBones: bonesInit,
      pixelTexels: pixelInit,
      autoOrbit: orbitInit,
      cameraPreset: (this.getAttribute('camera-preset') as CameraPresetName) || undefined,
      onLoad: (info) => {
        if (this.statusEl) {
          const mb = (info.vramBytes / (1024 * 1024)).toFixed(1);
          this.statusEl.textContent = `${info.name} · ${info.bones} bones · ${mb} MB VRAM`;
        }
        if (this.clipEl) {
          this.clipEl.innerHTML = '';
          const clips = ['rest', ...info.clips];
          if (info.clips.length) {
            this.clipEl.style.display = '';
            for (const c of clips) {
              const opt = document.createElement('option');
              opt.value = c;
              opt.textContent = c;
              this.clipEl.appendChild(opt);
            }
          } else {
            this.clipEl.style.display = 'none';
          }
        }
        dispatchStudioEvent(this, 'as:ready', info);
      },
      onError: (err) => {
        if (this.statusEl) this.statusEl.textContent = `Error: ${err.message}`;
        dispatchStudioEvent(this, 'as:error', { message: err.message });
      },
    });

    this.handle.onCameraChange((state) => {
      dispatchStudioEvent(this, 'as:camera-change', state);
    });

    this.clipEl?.addEventListener('change', () => {
      const clip = this.clipEl!.value;
      this.handle?.setClip?.(clip);
      dispatchStudioEvent(this, 'as:clip-change', { clip });
    });

    let playing = true;
    let bones = bonesInit;
    let pixel = pixelInit;
    let orbit = orbitInit;
    this.querySelector('.as-vdtm-toolbar')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]');
      if (!btn || !this.handle) return;
      const act = btn.dataset.act;
      if (act === 'fit') this.handle.fit();
      if (act === 'play') {
        playing = !playing;
        btn.textContent = playing ? 'Pause' : 'Play';
        btn.classList.toggle('active', playing);
        this.handle.setPlaying?.(playing);
      }
      if (act === 'bones') {
        bones = !bones;
        btn.classList.toggle('active', bones);
        this.handle.setShowBones(bones);
      }
      if (act === 'pixel') {
        pixel = !pixel;
        btn.classList.toggle('active', pixel);
        this.handle.setPixelTexels(pixel);
      }
      if (act === 'orbit') {
        orbit = !orbit;
        btn.classList.toggle('active', orbit);
        this.handle.setAutoOrbit(orbit);
      }
    });
  }

  attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
    if (oldVal === newVal || !this.handle) return;
    if (name === 'src' && newVal) {
      if (this.statusEl) this.statusEl.textContent = 'Loading…';
      void this.handle.load(newVal);
    } else if (name === 'head-src') {
      void this.handle.loadHead(newVal || null);
    } else if (name === 'clip' && newVal) {
      this.handle.setClip?.(newVal);
    } else if (name === 'bones') {
      this.handle.setShowBones(newVal !== null && newVal !== 'false');
    } else if (name === 'pixel') {
      this.handle.setPixelTexels(newVal !== null && newVal !== 'false');
    } else if (name === 'auto-orbit') {
      this.handle.setAutoOrbit(newVal !== null && newVal !== 'false');
    } else if (name === 'camera-preset' && newVal) {
      this.handle.applyPreset(newVal as CameraPresetName);
    }
  }

  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineVdtmViewerElement(tagName = 'as-vdtm-viewer'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsVdtmViewerElement);
  }
}
