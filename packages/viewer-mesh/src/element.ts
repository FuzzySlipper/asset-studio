import type { SocketTransform } from '@asset-studio/core';
import { dispatchStudioEvent, type CameraPresetName } from '@asset-studio/viewer-core';
import {
  mountMeshViewer,
  type MeshShadingMode,
  type MeshTextureFilter,
  type MeshViewerHandle,
} from './viewer.js';

/**
 * Self-contained `<as-mesh-viewer>` Custom Element (zero server required).
 * Attributes: `src`, `format`, `background`, `wireframe`, `grid`, `auto-rotate`,
 * `projection`, `texture-filter` (`linear`|`nearest`), `shading` (`lit`|`unlit`|`flat`),
 * `pixel-scale` (`1`|`2`|`3`|`4`), `camera-preset`, `socket-gizmo` (`translate`|`rotate`|`scale`).
 */
export class AsMeshViewerElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return [
      'src',
      'format',
      'texture-base',
      'background',
      'wireframe',
      'grid',
      'auto-rotate',
      'projection',
      'texture-filter',
      'shading',
      'pixel-scale',
      'camera-preset',
      'socket-gizmo',
    ];
  }

  private handle: MeshViewerHandle | null = null;
  private stageEl: HTMLDivElement | null = null;
  private toolbarEl: HTMLDivElement | null = null;
  private statusEl: HTMLSpanElement | null = null;
  private clipSelect: HTMLSelectElement | null = null;

  get viewport(): MeshViewerHandle | null {
    return this.handle;
  }

  connectedCallback(): void {
    if (this.stageEl) return;
    this.classList.add('as-mesh-host');
    this.innerHTML = `
      <div class="as-mesh-shell">
        <div class="as-mesh-toolbar">
          <select class="as-mesh-select" data-role="clip" style="display:none" aria-label="Animation clip"></select>
          <button type="button" class="as-mesh-btn" data-act="fit">Fit</button>
          <button type="button" class="as-mesh-btn" data-act="wire">Wire</button>
          <button type="button" class="as-mesh-btn" data-act="nearest" title="Toggle Nearest (crisp texels) vs Linear texture filtering">Nearest</button>
          <select class="as-mesh-select" data-role="shading" aria-label="Shading mode">
            <option value="lit">Lit PBR</option>
            <option value="unlit">Unlit Albedo</option>
            <option value="flat">Flat Shaded</option>
          </select>
          <select class="as-mesh-select" data-role="pixel-scale" aria-label="Pixel scale">
            <option value="1">1x Res</option>
            <option value="2">2x Pixel</option>
            <option value="3">3x Pixel</option>
            <option value="4">4x Pixel</option>
          </select>
          <button type="button" class="as-mesh-btn" data-act="ortho">Ortho</button>
          <button type="button" class="as-mesh-btn" data-act="spin">Spin</button>
          <span class="as-mesh-spacer"></span>
          <span class="as-mesh-status" data-role="status">Ready</span>
        </div>
        <div class="as-mesh-stage" data-role="stage"></div>
      </div>
    `;
    this.toolbarEl = this.querySelector('.as-mesh-toolbar');
    this.stageEl = this.querySelector('[data-role="stage"]');
    this.statusEl = this.querySelector('[data-role="status"]');
    this.clipSelect = this.querySelector('[data-role="clip"]');

    const gizmoAttr = this.getAttribute('socket-gizmo');
    const gizmoMode =
      gizmoAttr === 'translate' || gizmoAttr === 'rotate' || gizmoAttr === 'scale'
        ? gizmoAttr
        : undefined;

    const initFilter: MeshTextureFilter = this.getAttribute('texture-filter') === 'nearest' ? 'nearest' : 'linear';
    const shadingAttr = this.getAttribute('shading');
    const initShading: MeshShadingMode =
      shadingAttr === 'unlit' || shadingAttr === 'flat' ? shadingAttr : 'lit';
    const initPixelScale = Math.max(1, Math.min(8, Number(this.getAttribute('pixel-scale') || '1') || 1));

    this.handle = mountMeshViewer(this.stageEl!, {
      src: this.getAttribute('src') || undefined,
      format: this.getAttribute('format') || undefined,
      textureBase: this.getAttribute('texture-base') || undefined,
      background: this.getAttribute('background') || undefined,
      showGrid: this.getAttribute('grid') !== 'false',
      wireframe: this.hasAttribute('wireframe') && this.getAttribute('wireframe') !== 'false',
      autoRotate: this.hasAttribute('auto-rotate') && this.getAttribute('auto-rotate') !== 'false',
      projection: this.getAttribute('projection') === 'ortho' ? 'ortho' : 'perspective',
      textureFilter: initFilter,
      shading: initShading,
      pixelScale: initPixelScale,
      cameraPreset: (this.getAttribute('camera-preset') as CameraPresetName) || undefined,
      socketGizmo: gizmoMode
        ? {
            enabled: true,
            mode: gizmoMode,
            onChange: (transform: SocketTransform) => {
              dispatchStudioEvent(this, 'as:socket-nudge', transform);
            },
          }
        : undefined,
      onLoad: (info) => {
        if (this.statusEl) {
          this.statusEl.textContent = `${info.triangles.toLocaleString()} tris · ${info.vertices.toLocaleString()} verts`;
        }
        if (this.clipSelect) {
          this.clipSelect.innerHTML = '';
          if (info.clips.length) {
            this.clipSelect.style.display = '';
            for (const c of info.clips) {
              const opt = document.createElement('option');
              opt.value = c;
              opt.textContent = c;
              this.clipSelect.appendChild(opt);
            }
          } else {
            this.clipSelect.style.display = 'none';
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

    this.clipSelect?.addEventListener('change', () => {
      const clip = this.clipSelect!.value;
      this.handle?.setClip?.(clip);
      dispatchStudioEvent(this, 'as:clip-change', { clip });
    });

    let wire = this.hasAttribute('wireframe') && this.getAttribute('wireframe') !== 'false';
    let nearest = initFilter === 'nearest';
    let ortho = this.getAttribute('projection') === 'ortho';
    let spin = this.hasAttribute('auto-rotate') && this.getAttribute('auto-rotate') !== 'false';
    const shadingSel = this.querySelector<HTMLSelectElement>('select[data-role="shading"]');
    const pixelScaleSel = this.querySelector<HTMLSelectElement>('select[data-role="pixel-scale"]');
    if (shadingSel) {
      shadingSel.value = initShading;
      shadingSel.addEventListener('change', () => {
        const mode = shadingSel.value as MeshShadingMode;
        this.handle?.setShadingMode(mode);
      });
    }
    if (pixelScaleSel) {
      pixelScaleSel.value = String(initPixelScale);
      pixelScaleSel.addEventListener('change', () => {
        this.handle?.setPixelScale(Number(pixelScaleSel.value) || 1);
      });
    }
    this.toolbarEl?.querySelector<HTMLButtonElement>('button[data-act="wire"]')?.classList.toggle('active', wire);
    this.toolbarEl?.querySelector<HTMLButtonElement>('button[data-act="nearest"]')?.classList.toggle('active', nearest);
    this.toolbarEl?.querySelector<HTMLButtonElement>('button[data-act="ortho"]')?.classList.toggle('active', ortho);
    this.toolbarEl?.querySelector<HTMLButtonElement>('button[data-act="spin"]')?.classList.toggle('active', spin);

    this.toolbarEl?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]');
      if (!btn || !this.handle) return;
      const act = btn.dataset.act;
      if (act === 'fit') this.handle.fit();
      if (act === 'wire') {
        wire = !wire;
        btn.classList.toggle('active', wire);
        this.handle.setWireframe(wire);
      }
      if (act === 'nearest') {
        nearest = !nearest;
        btn.classList.toggle('active', nearest);
        this.handle.setTextureFilter(nearest ? 'nearest' : 'linear');
      }
      if (act === 'ortho') {
        ortho = !ortho;
        btn.classList.toggle('active', ortho);
        this.handle.setProjection(ortho ? 'ortho' : 'perspective');
      }
      if (act === 'spin') {
        spin = !spin;
        btn.classList.toggle('active', spin);
        this.handle.setAutoRotate(spin);
      }
    });
  }

  attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
    if (oldVal === newVal || !this.handle) return;
    if ((name === 'src' || name === 'texture-base') && (name === 'src' ? newVal : this.getAttribute('src'))) {
      const nextSrc = name === 'src' ? newVal! : this.getAttribute('src')!;
      if (this.statusEl) this.statusEl.textContent = 'Loading…';
      void this.handle.load(
        nextSrc,
        this.getAttribute('format') || undefined,
        this.getAttribute('texture-base') || undefined,
      );
    } else if (name === 'wireframe') {
      this.handle.setWireframe(newVal !== null && newVal !== 'false');
    } else if (name === 'grid') {
      this.handle.setGrid(newVal !== 'false');
    } else if (name === 'auto-rotate') {
      this.handle.setAutoRotate(newVal !== null && newVal !== 'false');
    } else if (name === 'projection' && (newVal === 'ortho' || newVal === 'perspective')) {
      this.handle.setProjection(newVal);
    } else if (name === 'texture-filter' && (newVal === 'linear' || newVal === 'nearest')) {
      this.handle.setTextureFilter(newVal);
    } else if (name === 'shading' && (newVal === 'lit' || newVal === 'unlit' || newVal === 'flat')) {
      this.handle.setShadingMode(newVal);
    } else if (name === 'pixel-scale' && newVal) {
      this.handle.setPixelScale(Number(newVal) || 1);
    } else if (name === 'camera-preset' && newVal) {
      this.handle.applyPreset(newVal as CameraPresetName);
    } else if (name === 'socket-gizmo') {
      const m = newVal === 'translate' || newVal === 'rotate' || newVal === 'scale' ? newVal : 'off';
      this.handle.setSocketGizmoMode(m);
    }
  }

  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineMeshViewerElement(tagName = 'as-mesh-viewer'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsMeshViewerElement);
  }
}
