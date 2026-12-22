import * as THREE from 'three';
import {
  DEFAULT_BODY_PIXELS, DEFAULT_TEXEL_TARGET, SECONDARY_LIMIT, studyTexels,
  type HumanModel, type TexelMapSettings, type TexelStudy,
} from '@asset-studio/parahuman';

export interface TexelSettings {
  target: number;
  bodyPixels: number;
  maps?: Record<string, TexelMapSettings>;
  pinned?: { position: number[]; quaternion: number[]; fov: number; aspect: number; near: number; far: number };
}

const pct = (n: number) => Math.round(n * 100) + '%';

export function texelSettings(value?: Partial<TexelSettings>): TexelSettings {
  return {
    maps: structuredClone(value?.maps),
    pinned: structuredClone(value?.pinned),
    target: THREE.MathUtils.clamp(Number(value?.target) || DEFAULT_TEXEL_TARGET, 1, 10),
    bodyPixels: THREE.MathUtils.clamp(Number(value?.bodyPixels) || DEFAULT_BODY_PIXELS, 180, 660),
  };
}

function pinnedCamera(pin: NonNullable<TexelSettings['pinned']>) {
  const camera = new THREE.PerspectiveCamera(pin.fov, pin.aspect, pin.near, pin.far);
  camera.position.fromArray(pin.position);
  camera.quaternion.fromArray(pin.quaternion);
  return camera;
}

// Include asynchronously bound textures and replacement wardrobe geometry. Camera
// motion and animated transforms intentionally do not invalidate a finished fit.
function paintKey(human: HumanModel) {
  let key = human.root.uuid + '/' + human.headless;
  human.root.traverseVisible((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    key += '/' + mesh.id + '.' + mesh.geometry.id;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const map = (m as THREE.MeshStandardMaterial).map;
      key += ':' + m.id + '.' + map?.id + '.' + map?.version;
    }
  });
  return key;
}

export class TexelPanel {
  private study?: TexelStudy;
  private key = '';
  private fitted = true;
  private heat = false;
  private refresh?: () => void;

  constructor(
    private renderer: THREE.WebGLRenderer,
    private camera: THREE.PerspectiveCamera,
    private download: (maps: ReadonlyMap<THREE.Texture, THREE.Texture>) => Promise<void>,
  ) {}

  close() {
    this.study?.dispose();
    this.study = undefined;
    this.refresh = undefined;
    this.key = '';
  }

  render(draw: () => void) {
    this.refresh?.();
    if (this.study) this.study.preview(this.fitted, this.heat, draw);
    else draw();
  }

  open(container: HTMLElement, human: HumanModel, value: TexelSettings | undefined, save: (v: TexelSettings) => void) {
    const settings = texelSettings(value);
    const section = document.createElement('div');
    section.className = 'as-ed-texels';
    section.innerHTML = `
      <div class="as-ed-section-title">Third person · 720p</div>
      <div class="as-ed-meta">Front, back and both sides of this pose set the paint scale.</div>
      <label class="as-ed-row">Pixels per painted texel
        <span class="as-ed-range-wrap"><input type="range" min="1" max="10" step="0.5" data-target value="${settings.target}"><output></output></span>
      </label>
      <label class="as-ed-row">Standing height in frame
        <span class="as-ed-range-wrap"><input type="range" min="180" max="660" step="10" data-height value="${settings.bodyPixels}"><output></output></span>
      </label>
      <div class="as-ed-texel-actions">
        <button class="as-ed-btn" data-pin></button><button class="as-ed-btn" data-clear>Clear</button>
      </div>
      <div class="as-ed-meta">An optional camera can shift the local fit by up to ${pct(SECONDARY_LIMIT)}. Orbiting leaves the bake fixed.</div>
      <div class="as-ed-texel-actions">
        <button class="as-ed-btn" data-source>Source</button><button class="as-ed-btn" data-fit>Fitted</button>
        <button class="as-ed-btn" data-heat>Heatmap</button>
      </div>
      <div class="as-ed-texel-legend" hidden>
        <span>Fine</span><span data-band></span><span>Coarse</span><span>Stretch</span>
      </div>
      <div data-report></div>
      <button class="as-ed-btn active" data-bake>Export fitted GLB</button>
      <div class="as-ed-meta">Only this export bakes the colour maps. The toolbar GLB keeps the source paint.</div>
      <div class="as-ed-warn" data-error></div>`;
    container.appendChild(section);
    const button = (name: string) => section.querySelector<HTMLButtonElement>('[data-' + name + ']')!;
    const report = section.querySelector<HTMLElement>('[data-report]')!;
    const error = section.querySelector<HTMLElement>('[data-error]')!;
    const bake = button('bake');
    const sync = () => {
      for (const [key, on] of [['source', !this.fitted], ['fit', this.fitted], ['heat', this.heat]] as const) {
        button(key).classList.toggle('active', on);
        button(key).setAttribute('aria-pressed', String(on));
      }
      section.querySelector<HTMLElement>('.as-ed-texel-legend')!.hidden = !this.heat;
      section.querySelector<HTMLElement>('[data-band]')!.textContent =
        (settings.target * 0.75).toFixed(1) + '–' + (settings.target * 1.5).toFixed(1) + ' px';
      button('pin').textContent = settings.pinned ? 'Replace pinned view' : 'Pin current view';
      button('clear').disabled = !settings.pinned;
    };
    const rebuild = () => {
      save(texelSettings(settings));
      sync();
      this.key = '';
      this.refresh?.();
    };
    for (const [name, field] of [['target', 'target'], ['height', 'bodyPixels']] as const) {
      const input = section.querySelector<HTMLInputElement>('[data-' + name + ']')!;
      input.oninput = () => { input.nextElementSibling!.textContent = input.value + ' px'; };
      input.dispatchEvent(new Event('input'));
      input.onchange = () => {
        settings[field] = Number(input.value);
        rebuild();
      };
    }
    button('source').onclick = () => { this.fitted = false; sync(); };
    button('fit').onclick = () => { this.fitted = true; sync(); };
    button('heat').onclick = () => { this.heat = !this.heat; sync(); };
    button('pin').onclick = () => {
      const { position, quaternion, fov, aspect, near, far } = this.camera;
      settings.pinned = { position: position.toArray(), quaternion: quaternion.toArray(), fov, aspect, near, far };
      rebuild();
    };
    button('clear').onclick = () => { settings.pinned = undefined; rebuild(); };
    bake.onclick = async () => {
      this.refresh?.();
      if (!this.study?.colorMaps.size) return;
      bake.disabled = true;
      try { await this.download(this.study.colorMaps); }
      catch (e) { error.textContent = 'Could not export fitted paint. ' + String(e); }
      finally { bake.disabled = false; }
    };
    this.refresh = () => {
      const key = paintKey(human);
      if (key === this.key) return;
      this.key = key;
      this.study?.dispose();
      this.study = undefined;
      bake.disabled = true;
      report.replaceChildren();
      error.textContent = '';
      try {
        this.study = studyTexels(this.renderer, human.root, human.anatomy.height, {
          ...settings, secondaryViews: settings.pinned ? [pinnedCamera(settings.pinned)] : [],
        });
      } catch (e) {
        error.textContent = 'Could not measure paint. ' + String(e);
        return;
      }
      const visible = this.study.maps.filter((m) => m.report.samples).sort((a, b) => b.report.samples - a.report.samples);
      bake.textContent = human.headless ? 'Export fitted headless GLB' : 'Export fitted GLB';
      bake.disabled = !this.study.colorMaps.size;
      const total = visible.reduce((n, m) => n + m.report.samples, 0);
      const band = (settings.target * 0.75).toFixed(1) + '–' + (settings.target * 1.5).toFixed(1) + ' px';
      const range = (field: 'sourceInRange' | 'fittedInRange') =>
        pct(visible.reduce((n, m) => n + m.report[field] * m.report.samples, 0) / total);
      report.innerHTML = total
        ? `<strong>${range('sourceInRange')} → ${range('fittedInRange')} in range · ${band}</strong>
          <div class="as-ed-meta">Measured area · median px per texel. Stretched regions excluded. Uncheck to preserve a map.</div>`
        : '<div class="as-ed-meta">No measurable paint. Choose a textured outfit in Closet or enable painted skin.</div>';
      for (const { source, name, step, report: r } of visible) {
        const override = settings.maps?.[name] ?? {};
        const updateMap = (patch: TexelMapSettings) => {
          settings.maps = { ...settings.maps, [name]: { ...override, ...patch } };
          rebuild();
        };
        const row = document.createElement('div');
        row.className = 'as-ed-texel-map';
        row.innerHTML = `<label><input type="checkbox"><span></span></label>
          <span>${r.sourceMedian.toFixed(1)} → ${r.fittedMedian.toFixed(1)}</span>
          <select class="as-ed-select" aria-label="Paint enlargement">
            <option value="0">${override.step ? 'Auto' : `Auto (${step}×)`}</option>
          </select>
          <span class="as-ed-meta">${r.sourceLimited >= 0.005 ? pct(r.sourceLimited) + ' source coarse' : pct(r.fittedInRange) + ' in range'}</span>`;
        const title = row.querySelector('label span')!;
        title.textContent = name;
        title.setAttribute('title', name);
        const toggle = row.querySelector('input')!;
        toggle.checked = !override.preserve;
        toggle.onchange = () => updateMap({ preserve: !toggle.checked });
        const select = row.querySelector('select')!;
        const image = source.image as { width: number; height: number };
        for (const n of [1, 2, 4, 8]) {
          if (!(image.width % n || image.height % n)) select.add(new Option(n === 1 ? 'Native' : n + '× paint', String(n)));
        }
        select.value = String(override.step ?? 0);
        select.onchange = () => updateMap({ step: Number(select.value) || undefined });
        report.append(row);
      }
      if (settings.pinned && !this.study.secondaryCoverage) {
        const hint = document.createElement('div');
        hint.className = 'as-ed-meta';
        hint.textContent = 'No shared paint in the pinned view. The third-person fit is unchanged.';
        report.prepend(hint);
      }
      if (this.study.unreadable) error.textContent = `${this.study.unreadable} unreadable map(s) left unchanged.`;
    };
    sync();
    this.refresh();
  }
}
