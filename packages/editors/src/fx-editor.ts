import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { dispatchStudioEvent } from '@asset-studio/viewer-core';

export interface FxParticleLayer {
  mode: 'loop' | 'burst';
  blend: 'alpha' | 'additive';
  rate: number;
  burst: number;
  max_particles: number;
  lifetime: [number, number];
  velocity_min: [number, number, number];
  velocity_max: [number, number, number];
  acceleration: [number, number, number];
  offset: [number, number, number];
  size_start: number;
  size_end: number;
  color_start: string;
  color_end: string;
}

export interface FxSpec {
  type?: 'fx';
  id: string;
  name?: string;
  duration?: number;
  particles: FxParticleLayer[];
  light?: {
    color: string;
    intensity: number;
    range: number;
    flicker_speed: number;
    flicker_amount: number;
  };
  sound?: string;
}

export const DEFAULT_FX_SPEC: FxSpec = {
  type: 'fx',
  id: 'torch_embers',
  name: 'Torch Embers',
  duration: 1.5,
  particles: [
    {
      mode: 'loop',
      blend: 'additive',
      rate: 28,
      burst: 18,
      max_particles: 96,
      lifetime: [0.6, 1.4],
      velocity_min: [-0.25, 0.35, -0.25],
      velocity_max: [0.25, 0.95, 0.25],
      acceleration: [0, 0.25, 0],
      offset: [0, 0.55, 0],
      size_start: 0.08,
      size_end: 0.01,
      color_start: '#ffaa44',
      color_end: '#d94a1b',
    },
  ],
  light: { color: '#ff9e42', intensity: 2.0, range: 4.5, flicker_speed: 6.5, flicker_amount: 0.22 },
};

export interface FxEditorOptions {
  value?: FxSpec;
  /** Optional pluggable Engine Live Stream URL (e.g. rusty-tales FxPreviewStage). */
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

/**
 * Controlled universal Declarative FX Studio (`asset-studio/fx/1`).
 * Ships a live Three.js particle + flickering point-light preview out of the box
 * AND supports an optional `liveStageUrl` toggle for ground-truth Engine streaming.
 */
export function mountFxEditor(container: HTMLElement, options: FxEditorOptions = {}): FxEditorHandle {
  let spec: FxSpec = structuredClone(options.value ?? DEFAULT_FX_SPEC);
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
    slot.alive = true;
    slot.age = 0;
    slot.life = Math.max(0.05, randRange(layer.lifetime[0], layer.lifetime[1]));
    slot.px = layer.offset[0];
    slot.py = layer.offset[1];
    slot.pz = layer.offset[2];
    slot.vx = randRange(layer.velocity_min[0], layer.velocity_max[0]);
    slot.vy = randRange(layer.velocity_min[1], layer.velocity_max[1]);
    slot.vz = randRange(layer.velocity_min[2], layer.velocity_max[2]);
  };

  const triggerBurst = () => {
    const layer = spec.particles[0];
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
    const l = spec.particles[0];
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
      <label class="as-ed-row"><span class="as-ed-label">Rate (/sec)</span><input class="as-ed-select" data-p="rate" type="number" min="0" max="300" value="${l.rate}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Burst Count</span><input class="as-ed-select" data-p="burst" type="number" min="1" max="256" value="${l.burst}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Gravity / Accel Y</span><input class="as-ed-select" data-p="accelY" type="number" step="0.1" value="${l.acceleration[1]}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Start Color</span><input type="color" data-p="color_start" value="${l.color_start}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">End Color</span><input type="color" data-p="color_end" value="${l.color_end}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Particle Size</span><input class="as-ed-select" data-p="size_start" type="number" step="0.01" min="0.01" max="0.8" value="${l.size_start}" /></label>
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
        } else if (k === 'rate') l.rate = Math.max(0, Number(el.value) || 0);
        else if (k === 'burst') l.burst = Math.max(1, Number(el.value) || 1);
        else if (k === 'accelY') l.acceleration[1] = Number(el.value) || 0;
        else if (k === 'color_start') l.color_start = el.value;
        else if (k === 'color_end') l.color_end = el.value;
        else if (k === 'size_start') {
          l.size_start = Math.max(0.01, Number(el.value) || 0.08);
          mat.size = l.size_start * 1.4;
        }
        notifyChange();
      });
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
    const layer = spec.particles[0];
    if (layer && dt > 0) {
      if (layer.mode === 'loop' && layer.rate > 0) {
        spawnAccum += dt * layer.rate;
        while (spawnAccum >= 1) {
          spawnAccum -= 1;
          spawnOne(layer);
        }
      }
      cStart.set(layer.color_start);
      cEnd.set(layer.color_end);
      for (let i = 0; i < MAX_P; i++) {
        const p = pool[i];
        if (p.alive) {
          p.age += dt;
          if (p.age >= p.life) {
            p.alive = false;
            positions[i * 3 + 1] = -999;
            continue;
          }
          p.vx += layer.acceleration[0] * dt;
          p.vy += layer.acceleration[1] * dt;
          p.vz += layer.acceleration[2] * dt;
          p.px += p.vx * dt;
          p.py += p.vy * dt;
          p.pz += p.vz * dt;
          positions[i * 3 + 0] = p.px;
          positions[i * 3 + 1] = p.py;
          positions[i * 3 + 2] = p.pz;
          const u = p.age / p.life;
          cMix.copy(cStart).lerp(cEnd, u);
          const fade = 1 - u;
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
    if (spec.light) {
      const t = clock.elapsedTime;
      pointLight.color.set(spec.light.color);
      pointLight.intensity = spec.light.intensity * (1 + Math.sin(t * spec.light.flicker_speed * 6.28) * spec.light.flicker_amount);
    }
    orbit.update();
    renderer.render(scene, camera);
  };
  loop();

  return {
    getValue: () => structuredClone(spec),
    setValue(next) {
      spec = structuredClone(next);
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

export class AsFxEditorElement extends HTMLElement {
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
