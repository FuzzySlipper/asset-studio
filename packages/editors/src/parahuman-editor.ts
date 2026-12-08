import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  createHuman,
  exportVdtmProfile,
  initMpfbPacksFromUrl,
  isMpfbPackLoaded,
  PARAMS,
  PARAM_GROUPS,
  POSE_PRESETS,
  PRESETS,
  presetParams,
  type HumanModel,
  type HumanParams,
  type HumanQuality,
  type ParamDef,
  type PoseName,
  type SurfaceMode,
} from '@asset-studio/parahuman';
import { dispatchStudioEvent, type CameraState, type ViewportHandle } from '@asset-studio/viewer-core';

export interface ParahumanConfigValue {
  schema: 'parahuman/1';
  preset?: string;
  quality: HumanQuality;
  surfaceMode: SurfaceMode;
  pose: PoseName;
  params: Partial<HumanParams>;
}

export interface ParahumanEditorOptions {
  /** URL prefix where `mesh.aspack`, `skeleton.aspack`, etc. are served (e.g. `/parahuman-data/packs`). */
  packsUrl?: string;
  value?: Partial<ParahumanConfigValue>;
  referenceUrl?: string;
  onChange?: (value: ParahumanConfigValue) => void;
  onSave?: (value: ParahumanConfigValue) => void | Promise<void>;
  onReady?: (human: HumanModel) => void;
  onError?: (err: Error) => void;
}

export interface ParahumanEditorHandle extends ViewportHandle {
  getValue(): ParahumanConfigValue;
  setValue(next: Partial<ParahumanConfigValue>): void;
  getHuman(): HumanModel | null;
  exportGlb(): Promise<ArrayBuffer>;
  exportVdtm(): ReturnType<typeof exportVdtmProfile>;
}

export function mountParahumanEditor(
  container: HTMLElement,
  options: ParahumanEditorOptions = {},
): ParahumanEditorHandle {
  const state: ParahumanConfigValue = {
    schema: 'parahuman/1',
    preset: options.value?.preset ?? PRESETS[0]?.id ?? 'mpfb-wayfarer',
    quality: options.value?.quality ?? 'medium',
    surfaceMode: options.value?.surfaceMode ?? 'styled',
    pose: options.value?.pose ?? 'portrait',
    params: {
      ...(options.value?.preset ? presetParams(options.value.preset) : presetParams(PRESETS[0]?.id ?? 'mpfb-wayfarer')),
      ...(options.value?.params ?? {}),
    },
  };

  container.innerHTML = `
    <div class="as-ed-shell">
      <div class="as-ed-toolbar">
        <strong class="as-ed-title">Parahuman (MPFB2)</strong>
        <select class="as-ed-select" data-role="preset" aria-label="Preset"></select>
        <select class="as-ed-select" data-role="surface" aria-label="Surface">
          <option value="styled">Styled</option>
          <option value="blockout">Blockout</option>
          <option value="mannequin">Mannequin</option>
          <option value="stick">Stick</option>
        </select>
        <select class="as-ed-select" data-role="quality" aria-label="Quality">
          <option value="low">Low (3k)</option>
          <option value="medium">Medium (26k)</option>
          <option value="high">High (107k)</option>
        </select>
        <select class="as-ed-select" data-role="pose" aria-label="Pose"></select>
        <button type="button" class="as-ed-btn" data-frame="full">Full</button>
        <button type="button" class="as-ed-btn" data-frame="head">Head</button>
        <span class="as-ed-spacer"></span>
        <button type="button" class="as-ed-btn" data-act="export-glb">GLB</button>
        <button type="button" class="as-ed-btn active" data-act="save">Save</button>
      </div>
      <div class="as-ed-body">
        <div class="as-ed-viewport" data-role="stage">
          <img class="as-ed-ref" data-role="ref" style="display:none" alt="Reference overlay" />
          <div class="as-ed-status" data-role="status">Loading MPFB2 packs…</div>
        </div>
        <aside class="as-ed-sidebar">
          <div class="as-ed-tabs" data-role="tabs"></div>
          <div class="as-ed-controls" data-role="controls"></div>
        </aside>
      </div>
    </div>
  `;

  const stageEl = container.querySelector<HTMLDivElement>('[data-role="stage"]')!;
  const statusEl = container.querySelector<HTMLDivElement>('[data-role="status"]')!;
  const refImg = container.querySelector<HTMLImageElement>('[data-role="ref"]')!;
  const presetEl = container.querySelector<HTMLSelectElement>('[data-role="preset"]')!;
  const surfaceEl = container.querySelector<HTMLSelectElement>('[data-role="surface"]')!;
  const qualityEl = container.querySelector<HTMLSelectElement>('[data-role="quality"]')!;
  const poseEl = container.querySelector<HTMLSelectElement>('[data-role="pose"]')!;
  const tabsEl = container.querySelector<HTMLDivElement>('[data-role="tabs"]')!;
  const controlsEl = container.querySelector<HTMLDivElement>('[data-role="controls"]')!;

  for (const p of PRESETS) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    presetEl.appendChild(opt);
  }
  presetEl.value = state.preset ?? '';
  surfaceEl.value = state.surfaceMode;
  qualityEl.value = state.quality;

  const poseNames = Object.keys(POSE_PRESETS) as PoseName[];
  for (const pn of poseNames) {
    const opt = document.createElement('option');
    opt.value = pn;
    opt.textContent = pn;
    poseEl.appendChild(opt);
  }
  poseEl.value = state.pose;

  if (options.referenceUrl) {
    refImg.src = options.referenceUrl;
    refImg.style.display = 'block';
    refImg.style.opacity = '0.35';
  }

  // Three.js viewport setup
  const w0 = Math.max(1, stageEl.clientWidth || 640);
  const h0 = Math.max(1, stageEl.clientHeight || 500);
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w0, h0, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.display = 'block';
  stageEl.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#141923');
  scene.add(new THREE.HemisphereLight(0xf6f3ec, 0x2d3748, 1.35));
  const key = new THREE.DirectionalLight(0xffffff, 1.75);
  key.position.set(2.2, 3.6, 3.2);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x93c5fd, 0.65);
  rim.position.set(-2.4, 2.2, -2.8);
  scene.add(rim);
  const grid = new THREE.GridHelper(3, 12, 0x475569, 0x1e293b);
  scene.add(grid);

  const camera = new THREE.PerspectiveCamera(34, w0 / h0, 0.02, 60);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;

  const camListeners = new Set<(c: CameraState) => void>();
  let human: HumanModel | null = null;
  let activeGroup: string = PARAM_GROUPS[0]?.id ?? 'frame';
  /** `group/section` keys the user has folded, kept across inspector re-renders. */
  const collapsedSections = new Set<string>();
  let disposed = false;
  let rafId = 0;

  const getCameraState = (): CameraState => {
    const off = camera.position.clone().sub(controls.target);
    const dist = Math.max(0.05, off.length());
    return {
      azimuthDeg: THREE.MathUtils.radToDeg(Math.atan2(off.x, off.z)),
      pitchDeg: THREE.MathUtils.radToDeg(Math.asin(Math.max(-1, Math.min(1, off.y / dist)))),
      distance: dist,
      target: [controls.target.x, controls.target.y, controls.target.z],
      projection: 'perspective',
      fovDeg: camera.fov,
    };
  };

  controls.addEventListener('change', () => {
    const st = getCameraState();
    for (const cb of camListeners) cb(st);
  });

  const frameView = (kind: 'full' | 'head') => {
    const h = human?.anatomy.height ?? 1.7;
    if (kind === 'head') {
      controls.target.set(0, h * 0.9, 0);
      camera.position.set(0.05, h * 0.92, 0.72);
    } else {
      controls.target.set(0, h * 0.5, 0);
      camera.position.set(0.35, h * 0.58, h * 1.9);
    }
    controls.update();
  };
  frameView('full');

  const notifyChange = () => {
    if (human) {
      state.params = human.serialize();
    }
    options.onChange?.({ ...state, params: { ...state.params } });
    dispatchStudioEvent(container, 'as:change', { ...state, params: { ...state.params } });
  };

  const renderInspector = () => {
    tabsEl.innerHTML = '';
    for (const g of PARAM_GROUPS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `as-ed-tab ${g.id === activeGroup ? 'active' : ''}`;
      btn.textContent = g.label;
      btn.addEventListener('click', () => {
        activeGroup = g.id;
        renderInspector();
      });
      tabsEl.appendChild(btn);
    }

    controlsEl.innerHTML = '';
    const defs = PARAMS.filter((p) => p.group === activeGroup && p.id !== 'frame.basis');
    const curParams = human ? human.params : state.params;

    // Sections are not contiguous in PARAMS, so each one collects its rows in first-seen order.
    const sectionBodies = new Map<string, HTMLDivElement>();
    const sectionBody = (name: string): HTMLDivElement => {
      const existing = sectionBodies.get(name);
      if (existing) return existing;
      const key = `${activeGroup}/${name}`;
      const details = document.createElement('details');
      details.className = 'as-ed-section';
      details.open = !collapsedSections.has(key);
      details.addEventListener('toggle', () => {
        if (details.open) collapsedSections.delete(key);
        else collapsedSections.add(key);
      });
      const summary = document.createElement('summary');
      summary.className = 'as-ed-section-title';
      summary.textContent = name;
      const body = document.createElement('div');
      body.className = 'as-ed-section-body';
      details.append(summary, body);
      controlsEl.appendChild(details);
      sectionBodies.set(name, body);
      return body;
    };

    for (const def of defs as ParamDef[]) {
      const row = document.createElement('label');
      row.className = 'as-ed-row';
      const val = curParams[def.id];
      const title = document.createElement('span');
      title.className = 'as-ed-label';
      title.textContent = def.label;
      row.appendChild(title);

      if (def.kind === 'range') {
        const wrap = document.createElement('div');
        wrap.className = 'as-ed-range-wrap';
        const input = document.createElement('input');
        input.type = 'range';
        input.min = String(def.min);
        input.max = String(def.max);
        input.step = String(def.step ?? 0.01);
        input.value = String(val ?? def.default);
        const readout = document.createElement('span');
        readout.className = 'as-ed-val';
        readout.textContent = Number(input.value).toFixed(2);
        input.addEventListener('input', () => {
          const nv = Number(input.value);
          readout.textContent = nv.toFixed(2);
          human?.set(def.id, nv as never);
          notifyChange();
        });
        wrap.append(input, readout);
        row.appendChild(wrap);
      } else if (def.kind === 'color') {
        const input = document.createElement('input');
        input.type = 'color';
        input.value = String(val ?? def.default);
        input.addEventListener('input', () => {
          human?.set(def.id, input.value as never);
          notifyChange();
        });
        row.appendChild(input);
      } else if (def.kind === 'enum') {
        const sel = document.createElement('select');
        sel.className = 'as-ed-select';
        for (const optVal of def.options) {
          const o = document.createElement('option');
          o.value = optVal.value;
          o.textContent = optVal.label;
          sel.appendChild(o);
        }
        sel.value = String(val ?? def.default);
        sel.addEventListener('change', () => {
          human?.set(def.id, sel.value as never);
          notifyChange();
        });
        row.appendChild(sel);
      }
      sectionBody(def.section).appendChild(row);
    }
  };

  async function boot(): Promise<void> {
    try {
      if (!isMpfbPackLoaded('mesh') && options.packsUrl) {
        statusEl.textContent = 'Fetching MPFB2 binary packs…';
        await initMpfbPacksFromUrl(options.packsUrl);
      }
      if (disposed) return;
      human = createHuman({
        params: state.params,
        quality: state.quality,
        surfaceMode: state.surfaceMode,
        textures: true,
        seed: 1,
      });
      human.setPose(state.pose);
      scene.add(human.root);
      frameView('full');
      statusEl.style.display = 'none';
      renderInspector();
      options.onReady?.(human);
      dispatchStudioEvent(container, 'as:ready', { rigProfile: human.rigProfile });
    } catch (err) {
      if (disposed) return;
      const error = err instanceof Error ? err : new Error(String(err));
      statusEl.textContent = `Error: ${error.message}`;
      options.onError?.(error);
      dispatchStudioEvent(container, 'as:error', { message: error.message });
    }
  }
  void boot();

  presetEl.addEventListener('change', () => {
    state.preset = presetEl.value;
    const p = presetParams(presetEl.value);
    human?.update(p);
    renderInspector();
    notifyChange();
  });
  surfaceEl.addEventListener('change', () => {
    state.surfaceMode = surfaceEl.value as SurfaceMode;
    human?.setSurfaceMode(state.surfaceMode);
    notifyChange();
  });
  qualityEl.addEventListener('change', () => {
    state.quality = qualityEl.value as HumanQuality;
    human?.setQuality(state.quality);
    notifyChange();
  });
  poseEl.addEventListener('change', () => {
    state.pose = poseEl.value as PoseName;
    human?.setPose(state.pose);
    notifyChange();
  });

  container.querySelectorAll<HTMLButtonElement>('button[data-frame]').forEach((btn) => {
    btn.addEventListener('click', () => frameView(btn.dataset.frame === 'head' ? 'head' : 'full'));
  });
  container.querySelector('[data-act="save"]')?.addEventListener('click', () => {
    const val = { ...state, params: human ? human.serialize() : { ...state.params } };
    void options.onSave?.(val);
    dispatchStudioEvent(container, 'as:save', val);
  });
  container.querySelector('[data-act="export-glb"]')?.addEventListener('click', async () => {
    if (!human) return;
    const buf = await human.exportGLB();
    const blob = new Blob([buf], { type: 'model/gltf-binary' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.preset || 'parahuman'}.glb`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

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
    controls.update();
    renderer.render(scene, camera);
  };
  loop();

  return {
    getValue: () => ({ ...state, params: human ? human.serialize() : { ...state.params } }),
    setValue(next) {
      if (next.preset) {
        state.preset = next.preset;
        presetEl.value = next.preset;
      }
      if (next.surfaceMode) {
        state.surfaceMode = next.surfaceMode;
        surfaceEl.value = next.surfaceMode;
        human?.setSurfaceMode(next.surfaceMode);
      }
      if (next.quality) {
        state.quality = next.quality;
        qualityEl.value = next.quality;
        human?.setQuality(next.quality);
      }
      if (next.pose) {
        state.pose = next.pose;
        poseEl.value = next.pose;
        human?.setPose(next.pose);
      }
      if (next.params) {
        state.params = { ...state.params, ...next.params };
        human?.update(next.params);
      }
      renderInspector();
    },
    getHuman: () => human,
    async exportGlb() {
      if (!human) throw new Error('Parahuman not initialized');
      return human.exportGLB();
    },
    async exportVdtm() {
      if (!human) throw new Error('Parahuman not initialized');
      return exportVdtmProfile(human);
    },
    fit: () => frameView('full'),
    setCamera(next) {
      const merged = { ...getCameraState(), ...next };
      const az = THREE.MathUtils.degToRad(merged.azimuthDeg);
      const pitch = THREE.MathUtils.degToRad(Math.max(-85, Math.min(85, merged.pitchDeg)));
      const cp = Math.cos(pitch);
      controls.target.set(merged.target[0], merged.target[1], merged.target[2]);
      camera.position.set(
        merged.target[0] + merged.distance * cp * Math.sin(az),
        merged.target[1] + merged.distance * Math.sin(pitch),
        merged.target[2] + merged.distance * cp * Math.cos(az),
      );
      controls.update();
    },
    getCamera: getCameraState,
    onCameraChange(cb) {
      camListeners.add(cb);
      return () => camListeners.delete(cb);
    },
    async captureFrame(mime = 'image/png') {
      renderer.render(scene, camera);
      return new Promise((resolve) => renderer.domElement.toBlob((blob) => resolve(blob), mime));
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      camListeners.clear();
      human?.dispose();
      controls.dispose();
      renderer.dispose();
    },
  };
}

export class AsParahumanEditorElement extends HTMLElement {
  private handle: ParahumanEditorHandle | null = null;

  get editor(): ParahumanEditorHandle | null {
    return this.handle;
  }

  connectedCallback(): void {
    if (this.handle) return;
    this.classList.add('as-ed-host');
    this.handle = mountParahumanEditor(this, {
      packsUrl: this.getAttribute('packs-url') || undefined,
      referenceUrl: this.getAttribute('reference-url') || undefined,
      value: {
        preset: this.getAttribute('preset') || undefined,
        surfaceMode: (this.getAttribute('surface') as SurfaceMode) || undefined,
        quality: (this.getAttribute('quality') as HumanQuality) || undefined,
      },
    });
  }

  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineParahumanEditorElement(tagName = 'as-parahuman-editor'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsParahumanEditorElement);
  }
}
