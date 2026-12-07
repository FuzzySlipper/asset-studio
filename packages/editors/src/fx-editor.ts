import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { dispatchStudioEvent } from '@asset-studio/viewer-core';

export interface FxScalarKey {
  age: number;
  value: number;
}

export interface FxColorKey {
  age: number;
  color: string;
}

export interface FxParticleLayer {
  mode?: 'loop' | 'burst';
  blend?: 'alpha' | 'additive';
  sampling?: 'linear' | 'nearest';
  rate?: number;
  burst?: number;
  max_particles?: number;
  lifetime?: [number, number];
  velocity_min?: [number, number, number];
  velocity_max?: [number, number, number];
  acceleration?: [number, number, number];
  offset?: [number, number, number];
  softness?: number;
  size_curve?: FxScalarKey[];
  color_curve?: FxColorKey[];
  /** Legacy input aliases normalized into size_curve / color_curve. */
  size_start?: number;
  size_end?: number;
  color_start?: string;
  color_end?: string;
}

export interface FxLightLayer {
  color: string;
  intensity?: number;
  range?: number;
  offset?: [number, number, number];
  flicker_speed?: number;
  flicker_amount?: number;
}

export interface FxSpec {
  type?: 'fx';
  id: string;
  name?: string;
  duration?: number;
  particles?: FxParticleLayer[];
  lights?: FxLightLayer[];
  /** Legacy singular light alias normalized into lights[]. */
  light?: FxLightLayer;
  sound?: string;
}

export const DEFAULT_FX_SPEC: FxSpec = {
  type: 'fx',
  id: 'torch_embers',
  name: 'Torch Embers',
  particles: [
    {
      mode: 'loop',
      blend: 'additive',
      sampling: 'linear',
      rate: 24,
      burst: 18,
      max_particles: 96,
      lifetime: [0.6, 1.4],
      velocity_min: [-0.25, 0.35, -0.25],
      velocity_max: [0.25, 0.95, 0.25],
      acceleration: [0, 0.25, 0],
      offset: [0, 0.55, 0],
      softness: 0.12,
      size_curve: [
        { age: 0.0, value: 0.08 },
        { age: 1.0, value: 0.01 },
      ],
      color_curve: [
        { age: 0.0, color: '#fff0b8ff' },
        { age: 0.5, color: '#ff9438dd' },
        { age: 1.0, color: '#44110600' },
      ],
    },
  ],
  lights: [
    {
      color: '#ff9e42',
      intensity: 2.0,
      range: 4.5,
      offset: [0, 0.65, 0],
      flicker_speed: 6.5,
      flicker_amount: 0.22,
    },
  ],
};

export interface FxEditorOptions {
  value?: FxSpec;
  /** Optional pluggable Engine Live Stream URL (e.g. Rusty Engine FxPreviewStage). */
  liveStageUrl?: string;
  onChange?: (spec: FxSpec) => void;
  onSave?: (spec: FxSpec) => void | Promise<void>;
}

export interface FxEditorHandle {
  getValue(): FxSpec;
  setValue(spec: FxSpec): void;
  triggerBurst(): void;
  dispose(): void;
}

interface LiveParticle {
  alive: boolean;
  age: number;
  life: number;
  px: number; py: number; pz: number;
  vx: number; vy: number; vz: number;
}

function splitHexAlpha(hex = '#fff0b8ff'): { rgb: string; alpha: number } {
  const clean = hex.replace(/^#/, '');
  if (clean.length === 8) {
    return { rgb: '#' + clean.slice(0, 6).toLowerCase(), alpha: parseInt(clean.slice(6, 8), 16) / 255 };
  }
  if (clean.length === 6) {
    return { rgb: '#' + clean.toLowerCase(), alpha: 1 };
  }
  if (clean.length === 3) {
    return { rgb: `#${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`.toLowerCase(), alpha: 1 };
  }
  return { rgb: '#fff0b8', alpha: 1 };
}

function joinHexAlpha(rgb: string, alpha: number): string {
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, '0');
  return `${rgb.slice(0, 7).toLowerCase()}${a}`;
}

export function normalizeFxSpec(input: FxSpec): FxSpec {
  const copy: FxSpec = structuredClone(input);
  copy.type = 'fx';
  copy.particles = (copy.particles ?? []).map((p) => {
    const out: FxParticleLayer = {
      mode: p.mode ?? 'loop',
      blend: p.blend ?? 'additive',
      sampling: p.sampling ?? 'linear',
      rate: p.rate ?? (p.mode === 'burst' ? 0 : 14),
      burst: p.burst ?? (p.mode === 'burst' ? 24 : 0),
      max_particles: p.max_particles ?? 64,
      lifetime: p.lifetime ?? [0.5, 1.2],
      velocity_min: p.velocity_min ?? [-0.2, 0.25, -0.2],
      velocity_max: p.velocity_max ?? [0.2, 0.75, 0.2],
      acceleration: p.acceleration ?? [0, 0.1, 0],
      offset: p.offset ?? [0, 0.4, 0],
      softness: p.softness ?? 0.12,
      size_curve: p.size_curve && p.size_curve.length > 0
        ? p.size_curve
        : [
            { age: 0, value: p.size_start ?? 0.08 },
            { age: 1, value: p.size_end ?? 0.01 },
          ],
      color_curve: p.color_curve && p.color_curve.length > 0
        ? p.color_curve
        : [
            { age: 0, color: joinHexAlpha(p.color_start ?? '#ffaa44', 1) },
            { age: 1, color: joinHexAlpha(p.color_end ?? '#d94a1b', 0) },
          ],
    };
    return out;
  });
  if ((!copy.lights || copy.lights.length === 0) && copy.light) {
    copy.lights = [structuredClone(copy.light)];
  }
  delete copy.light;
  return copy;
}

/**
 * Controlled universal Declarative FX Studio (`asset-studio/fx/1`, canonical `size_curve`/`color_curve`/`lights[]`).
 * Ships a live Three.js particle + flickering point-light preview out of the box
 * AND supports an optional `liveStageUrl` toggle for ground-truth Engine streaming.
 */
export function mountFxEditor(container: HTMLElement, options: FxEditorOptions = {}): FxEditorHandle {
  let spec: FxSpec = normalizeFxSpec(options.value ?? DEFAULT_FX_SPEC);
  let playing = true;
  let timeScale = 1.0;
  let useLiveStage = false;

  container.innerHTML = `
    <div class="as-ed-shell">
      <div class="as-ed-toolbar">
        <strong class="as-ed-title">FX Studio</strong>
        <button type="button" class="as-ed-btn active" data-act="play">Pause</button>
        <button type="button" class="as-ed-btn" data-act="slow">0.25×</button>
        <button type="button" class="as-ed-btn" data-act="burst">Replay Burst</button>
        ${options.liveStageUrl ? `<button type="button" class="as-ed-btn" data-act="live">Engine Stream</button>` : ''}
        <span class="as-ed-spacer"></span>
        <button type="button" class="as-ed-btn active" data-act="save">Save FX</button>
      </div>
      <div class="as-ed-body">
        <div class="as-ed-viewport" data-role="stage">
          ${options.liveStageUrl ? `<iframe data-role="live-frame" src="${options.liveStageUrl}" style="display:none;position:absolute;inset:0;width:100%;height:100%;border:0"></iframe>` : ''}
        </div>
        <aside class="as-ed-sidebar">
          <div class="as-ed-controls" data-role="controls"></div>
        </aside>
      </div>
    </div>
  `;

  const stageEl = container.querySelector<HTMLDivElement>('[data-role="stage"]')!;
  const controlsEl = container.querySelector<HTMLDivElement>('[data-role="controls"]')!;
  const liveFrame = container.querySelector<HTMLIFrameElement>('[data-role="live-frame"]');

  const w0 = Math.max(1, stageEl.clientWidth || 560);
  const h0 = Math.max(1, stageEl.clientHeight || 420);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w0, h0, false);
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  stageEl.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#0c1017');
  scene.add(new THREE.HemisphereLight(0x94a3b8, 0x1e293b, 0.45));
  scene.add(new THREE.GridHelper(4, 8, 0x334155, 0x1e293b));

  const pointLight = new THREE.PointLight(0xff9e42, 2, 4.5);
  pointLight.position.set(0, 0.7, 0);
  scene.add(pointLight);

  const MAX_P = 512;
  const positions = new Float32Array(MAX_P * 3);
  const colors = new Float32Array(MAX_P * 3);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const mat = new THREE.PointsMaterial({
    size: 0.11,
    vertexColors: true,
    transparent: true,
    opacity: 0.92,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const points = new THREE.Points(geo, mat);
  scene.add(points);

  const pool: LiveParticle[] = Array.from({ length: MAX_P }, () => ({
    alive: false, age: 0, life: 1, px: 0, py: -99, pz: 0, vx: 0, vy: 0, vz: 0,
  }));
  let spawnAccum = 0;

  const camera = new THREE.PerspectiveCamera(38, w0 / h0, 0.05, 60);
  camera.position.set(1.4, 1.3, 2.2);
  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.target.set(0, 0.75, 0);
  orbit.enableDamping = true;
  orbit.update();

  const randRange = (a: number, b: number) => a + Math.random() * (b - a);

  const spawnOne = (layer: FxParticleLayer) => {
    const slot = pool.find((p) => !p.alive);
    if (!slot) return;
    const life = layer.lifetime ?? [0.5, 1.2];
    const off = layer.offset ?? [0, 0.4, 0];
    const vmin = layer.velocity_min ?? [-0.2, 0.25, -0.2];
    const vmax = layer.velocity_max ?? [0.2, 0.75, 0.2];
    slot.alive = true;
    slot.age = 0;
    slot.life = Math.max(0.05, randRange(life[0], life[1]));
    slot.px = off[0];
    slot.py = off[1];
    slot.pz = off[2];
    slot.vx = randRange(vmin[0], vmax[0]);
    slot.vy = randRange(vmin[1], vmax[1]);
    slot.vz = randRange(vmin[2], vmax[2]);
  };

  const triggerBurst = () => {
    const layer = spec.particles?.[0];
    if (!layer) return;
    const n = Math.min(MAX_P, Math.max(1, layer.burst || 20));
    for (let i = 0; i < n; i++) spawnOne(layer);
  };

  const notifyChange = () => {
    const copy = structuredClone(spec);
    options.onChange?.(copy);
    dispatchStudioEvent(container, 'as:change', copy);
  };

  const renderControls = () => {
    const l = spec.particles?.[0];
    if (!l) {
      controlsEl.innerHTML = `<div class="as-ed-row">No particle layers</div>`;
      return;
    }
    const cStart = splitHexAlpha(l.color_curve?.[0]?.color ?? '#fff0b8ff');
    const cEnd = splitHexAlpha(l.color_curve?.[l.color_curve.length - 1]?.color ?? '#44110600');
    const sStart = l.size_curve?.[0]?.value ?? 0.08;
    const light0 = spec.lights?.[0];
    controlsEl.innerHTML = `
      <label class="as-ed-row"><span class="as-ed-label">FX ID</span><input class="as-ed-select" data-f="id" value="${spec.id}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Mode</span>
        <select class="as-ed-select" data-p="mode">
          <option value="loop" ${l.mode === 'loop' ? 'selected' : ''}>loop</option>
          <option value="burst" ${l.mode === 'burst' ? 'selected' : ''}>burst</option>
        </select>
      </label>
      <label class="as-ed-row"><span class="as-ed-label">Blend</span>
        <select class="as-ed-select" data-p="blend">
          <option value="additive" ${l.blend === 'additive' ? 'selected' : ''}>additive</option>
          <option value="alpha" ${l.blend === 'alpha' ? 'selected' : ''}>alpha</option>
        </select>
      </label>
      <label class="as-ed-row"><span class="as-ed-label">Sampling</span>
        <select class="as-ed-select" data-p="sampling">
          <option value="linear" ${l.sampling === 'linear' ? 'selected' : ''}>linear</option>
          <option value="nearest" ${l.sampling === 'nearest' ? 'selected' : ''}>nearest</option>
        </select>
      </label>
      <label class="as-ed-row"><span class="as-ed-label">Rate (/sec)</span><input class="as-ed-select" data-p="rate" type="number" min="0" max="300" value="${l.rate ?? 14}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Burst Count</span><input class="as-ed-select" data-p="burst" type="number" min="0" max="256" value="${l.burst ?? 0}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Gravity Y</span><input class="as-ed-select" data-p="accelY" type="number" step="0.1" value="${l.acceleration?.[1] ?? 0}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Softness (m)</span><input class="as-ed-select" data-p="softness" type="number" step="0.02" min="0" value="${l.softness ?? 0.12}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Start Color</span><input type="color" data-p="color_start" value="${cStart.rgb}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">End Color</span><input type="color" data-p="color_end" value="${cEnd.rgb}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Start Size</span><input class="as-ed-select" data-p="size_start" type="number" step="0.01" min="0.01" max="0.8" value="${sStart}" /></label>
      ${light0 ? `<label class="as-ed-row"><span class="as-ed-label">Light Color</span><input type="color" data-l="color" value="${splitHexAlpha(light0.color).rgb}" /></label>` : ''}
    `;

    controlsEl.querySelector('[data-f="id"]')?.addEventListener('change', (e) => {
      spec.id = (e.target as HTMLInputElement).value;
      notifyChange();
    });
    controlsEl.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-p]').forEach((el) => {
      el.addEventListener('input', () => {
        const k = el.dataset.p!;
        if (k === 'mode') l.mode = el.value as 'loop' | 'burst';
        else if (k === 'blend') {
          l.blend = el.value as 'alpha' | 'additive';
          mat.blending = l.blend === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending;
          mat.needsUpdate = true;
        } else if (k === 'sampling') l.sampling = el.value as 'linear' | 'nearest';
        else if (k === 'rate') l.rate = Math.max(0, Number(el.value) || 0);
        else if (k === 'burst') l.burst = Math.max(0, Number(el.value) || 0);
        else if (k === 'accelY') {
          l.acceleration = l.acceleration ?? [0, 0, 0];
          l.acceleration[1] = Number(el.value) || 0;
        } else if (k === 'softness') l.softness = Math.max(0, Number(el.value) || 0);
        else if (k === 'color_start' && l.color_curve && l.color_curve.length > 0) {
          const prevA = splitHexAlpha(l.color_curve[0].color).alpha;
          l.color_curve[0].color = joinHexAlpha(el.value, prevA);
        } else if (k === 'color_end' && l.color_curve && l.color_curve.length > 0) {
          const last = l.color_curve[l.color_curve.length - 1];
          const prevA = splitHexAlpha(last.color).alpha;
          last.color = joinHexAlpha(el.value, prevA);
        } else if (k === 'size_start' && l.size_curve && l.size_curve.length > 0) {
          l.size_curve[0].value = Math.max(0.01, Number(el.value) || 0.08);
          mat.size = l.size_curve[0].value * 1.4;
        }
        notifyChange();
      });
    });
    controlsEl.querySelector<HTMLInputElement>('[data-l="color"]')?.addEventListener('input', (e) => {
      if (spec.lights?.[0]) {
        spec.lights[0].color = (e.target as HTMLInputElement).value.toLowerCase();
        notifyChange();
      }
    });
  };

  container.querySelector('[data-act="play"]')?.addEventListener('click', (e) => {
    playing = !playing;
    const btn = e.currentTarget as HTMLButtonElement;
    btn.textContent = playing ? 'Pause' : 'Play';
    btn.classList.toggle('active', playing);
  });
  container.querySelector('[data-act="slow"]')?.addEventListener('click', (e) => {
    timeScale = timeScale === 1 ? 0.25 : 1;
    (e.currentTarget as HTMLElement).classList.toggle('active', timeScale < 1);
  });
  container.querySelector('[data-act="burst"]')?.addEventListener('click', triggerBurst);
  container.querySelector('[data-act="live"]')?.addEventListener('click', (e) => {
    useLiveStage = !useLiveStage;
    (e.currentTarget as HTMLElement).classList.toggle('active', useLiveStage);
    if (liveFrame) liveFrame.style.display = useLiveStage ? 'block' : 'none';
  });
  container.querySelector('[data-act="save"]')?.addEventListener('click', () => {
    const copy = structuredClone(spec);
    void options.onSave?.(copy);
    dispatchStudioEvent(container, 'as:save', copy);
  });

  renderControls();

  const cStart = new THREE.Color();
  const cEnd = new THREE.Color();
  const cMix = new THREE.Color();
  const clock = new THREE.Clock();
  let disposed = false;
  let rafId = 0;

  const ro = new ResizeObserver(() => {
    const w = stageEl.clientWidth;
    const h = stageEl.clientHeight;
    if (!w || !h || disposed) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  });
  ro.observe(stageEl);

  const loop = () => {
    if (disposed) return;
    rafId = requestAnimationFrame(loop);
    const dt = Math.min(0.05, clock.getDelta()) * (playing ? timeScale : 0);
    const layer = spec.particles?.[0];
    if (layer && dt > 0) {
      if (layer.mode === 'loop' && (layer.rate ?? 0) > 0) {
        spawnAccum += dt * (layer.rate ?? 0);
        while (spawnAccum >= 1) {
          spawnAccum -= 1;
          spawnOne(layer);
        }
      }
      const cc = layer.color_curve ?? [{ age: 0, color: '#ffaa44ff' }, { age: 1, color: '#d94a1b00' }];
      const k0 = splitHexAlpha(cc[0].color);
      const k1 = splitHexAlpha(cc[cc.length - 1].color);
      cStart.set(k0.rgb);
      cEnd.set(k1.rgb);
      const acc = layer.acceleration ?? [0, 0, 0];
      for (let i = 0; i < MAX_P; i++) {
        const p = pool[i];
        if (p.alive) {
          p.age += dt;
          if (p.age >= p.life) {
            p.alive = false;
            positions[i * 3 + 1] = -999;
            continue;
          }
          p.vx += acc[0] * dt;
          p.vy += acc[1] * dt;
          p.vz += acc[2] * dt;
          p.px += p.vx * dt;
          p.py += p.vy * dt;
          p.pz += p.vz * dt;
          positions[i * 3 + 0] = p.px;
          positions[i * 3 + 1] = p.py;
          positions[i * 3 + 2] = p.pz;
          const u = p.age / p.life;
          cMix.copy(cStart).lerp(cEnd, u);
          const fade = k0.alpha + (k1.alpha - k0.alpha) * u;
          colors[i * 3 + 0] = cMix.r * fade;
          colors[i * 3 + 1] = cMix.g * fade;
          colors[i * 3 + 2] = cMix.b * fade;
        } else {
          positions[i * 3 + 1] = -999;
        }
      }
      geo.attributes.position.needsUpdate = true;
      geo.attributes.color.needsUpdate = true;
    }
    const l0 = spec.lights?.[0];
    if (l0) {
      const t = clock.elapsedTime;
      pointLight.color.set(splitHexAlpha(l0.color).rgb);
      const base = l0.intensity ?? 1.5;
      const spd = l0.flicker_speed ?? 0;
      const amt = l0.flicker_amount ?? 0;
      pointLight.intensity = base * (1 + Math.sin(t * spd * 6.28) * amt);
    } else {
      pointLight.intensity = 0;
    }
    orbit.update();
    renderer.render(scene, camera);
  };
  loop();

  return {
    getValue: () => structuredClone(spec),
    setValue(next) {
      spec = normalizeFxSpec(next);
      renderControls();
    },
    triggerBurst,
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      geo.dispose();
      mat.dispose();
      orbit.dispose();
      renderer.dispose();
    },
  };
}

const BaseHTMLElement = (typeof HTMLElement !== 'undefined' ? HTMLElement : class {}) as typeof HTMLElement;

export class AsFxEditorElement extends BaseHTMLElement {
  private handle: FxEditorHandle | null = null;
  get editor(): FxEditorHandle | null { return this.handle; }
  connectedCallback(): void {
    if (this.handle) return;
    this.classList.add('as-ed-host');
    this.handle = mountFxEditor(this, {
      liveStageUrl: this.getAttribute('live-stage-url') || undefined,
    });
  }
  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineFxEditorElement(tagName = 'as-fx-editor'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsFxEditorElement);
  }
}
