import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { dispatchStudioEvent } from '@asset-studio/viewer-core';

export interface PrefabLightSpec {
  color: string;
  intensity?: number;
  range?: number;
  offset?: [number, number, number];
  flicker_speed?: number;
  flicker_amount?: number;
}

export interface PrefabStateSpec {
  id: string;
  mesh?: string;
  sprite?: string;
  animation?: string;
  tint?: string;
  fx?: string[];
  light?: PrefabLightSpec;
  sound?: string | Record<string, unknown>;
  label?: string;
  hidden?: boolean;
  when?: string;
}

export interface PrefabSpec {
  type?: 'prefab';
  id: string;
  name?: string;
  anchor?: 'floor' | 'wall' | 'ceiling';
  offset?: [number, number, number];
  scale?: number;
  mesh?: string;
  sprite?: string;
  fx?: string[];
  light?: PrefabLightSpec;
  event?: string;
  interact?: boolean;
  default_state?: string;
  states?: PrefabStateSpec[];
  [key: string]: unknown;
}

export const DEFAULT_PREFAB_SPEC: PrefabSpec = {
  type: 'prefab',
  id: 'catacomb_brazier',
  name: 'Catacomb Brazier',
  anchor: 'floor',
  scale: 1.0,
  default_state: 'lit',
  states: [
    {
      id: 'lit',
      label: 'Snuff Brazier',
      fx: ['catacomb_embers'],
      light: { color: '#ff9e42', intensity: 2.2, range: 4.5, offset: [0, 0.9, 0], flicker_speed: 6.0, flicker_amount: 0.2 },
    },
    {
      id: 'unlit',
      label: 'Light Brazier',
      fx: [],
    },
  ],
};

export interface PrefabEditorOptions {
  value?: PrefabSpec;
  resolveAssetUrl?: (refOrPath: string) => string | null;
  onChange?: (spec: PrefabSpec) => void;
  onSave?: (spec: PrefabSpec) => void | Promise<void>;
}

export interface PrefabEditorHandle {
  getValue(): PrefabSpec;
  setValue(spec: PrefabSpec): void;
  setActiveState(stateId: string): void;
  setResolveAssetUrl(resolver: ((refOrPath: string) => string | null) | undefined): void;
  dispose(): void;
}

function escapeAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Controlled universal Stateful Prop Prefab Editor (canonical `asset-studio/prefab/1`).
 * Previews `.glb` meshes OR billboard sprite sheets illuminated by real-time flickering lights
 * across named states (`lit`/`unlit`, `dormant`/`blessed`, `open`/`closed`, etc.).
 */
export function mountPrefabEditor(container: HTMLElement, options: PrefabEditorOptions = {}): PrefabEditorHandle {
  let spec: PrefabSpec = structuredClone(options.value ?? DEFAULT_PREFAB_SPEC);
  let activeStateId = spec.default_state ?? spec.states?.[0]?.id ?? '';
  let resolveAssetUrl = options.resolveAssetUrl;

  container.innerHTML = `
    <div class="as-ed-shell">
      <div class="as-ed-toolbar">
        <strong class="as-ed-title">Stateful Prefab Composer</strong>
        <select class="as-ed-select" data-role="state" aria-label="Active state"></select>
        <button type="button" class="as-ed-btn" data-act="add-state">+ State</button>
        <button type="button" class="as-ed-btn" data-act="del-state">Remove State</button>
        <span class="as-ed-spacer"></span>
        <button type="button" class="as-ed-btn active" data-act="save">Save Prefab</button>
      </div>
      <div class="as-ed-body">
        <div class="as-ed-viewport" data-role="stage"></div>
        <aside class="as-ed-sidebar">
          <div class="as-ed-controls" data-role="controls"></div>
        </aside>
      </div>
    </div>
  `;

  const stageEl = container.querySelector<HTMLDivElement>('[data-role="stage"]')!;
  const stateSelect = container.querySelector<HTMLSelectElement>('[data-role="state"]')!;
  const controlsEl = container.querySelector<HTMLDivElement>('[data-role="controls"]')!;

  const w0 = Math.max(1, stageEl.clientWidth || 560);
  const h0 = Math.max(1, stageEl.clientHeight || 420);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w0, h0, false);
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  stageEl.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#0f131b');
  scene.add(new THREE.HemisphereLight(0xcbd5e1, 0x1e293b, 0.55));
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(6, 6),
    new THREE.MeshStandardMaterial({ color: 0x1e2532, roughness: 0.92 }),
  );
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);
  scene.add(new THREE.GridHelper(4, 8, 0x334155, 0x1e293b));

  const propGroup = new THREE.Group();
  scene.add(propGroup);

  const pointLight = new THREE.PointLight(0xff9e42, 0, 4.5);
  const lightBulb = new THREE.Mesh(
    new THREE.SphereGeometry(0.05, 12, 10),
    new THREE.MeshBasicMaterial({ color: 0xffd28a }),
  );
  pointLight.add(lightBulb);
  scene.add(pointLight);

  // Subtle FX anchor halo marker when active state binds fx[]
  const fxHalo = new THREE.Mesh(
    new THREE.RingGeometry(0.16, 0.22, 24),
    new THREE.MeshBasicMaterial({ color: 0xe4a94c, side: THREE.DoubleSide, transparent: true, opacity: 0.75 }),
  );
  fxHalo.rotation.x = -Math.PI / 2;
  fxHalo.position.y = 0.02;
  fxHalo.visible = false;
  scene.add(fxHalo);

  const camera = new THREE.PerspectiveCamera(36, w0 / h0, 0.05, 60);
  camera.position.set(1.5, 1.3, 2.2);
  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.target.set(0, 0.55, 0);
  orbit.enableDamping = true;
  orbit.update();

  const gltfLoader = new GLTFLoader();
  const textureLoader = new THREE.TextureLoader();
  let currentLight: PrefabLightSpec | null = null;
  let refreshNonce = 0;

  const getActiveState = (): PrefabStateSpec | undefined =>
    spec.states?.find((s) => s.id === activeStateId) ?? spec.states?.[0];

  const notifyChange = () => {
    const copy = structuredClone(spec);
    options.onChange?.(copy);
    dispatchStudioEvent(container, 'as:change', copy);
  };

  const addPlaceholder = () => {
    const base = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.3, 0.72, 12),
      new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.75, metalness: 0.25 }),
    );
    base.position.y = 0.36;
    const bowl = new THREE.Mesh(
      new THREE.CylinderGeometry(0.32, 0.16, 0.2, 12),
      new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.6, metalness: 0.5 }),
    );
    bowl.position.y = 0.78;
    propGroup.add(base, bowl);
  };

  const refreshScene = async () => {
    const myNonce = ++refreshNonce;
    propGroup.clear();
    const st = getActiveState();
    const sc = spec.scale ?? 1;
    const off = spec.offset ?? [0, 0, 0];
    propGroup.scale.set(sc, sc, sc);
    propGroup.position.set(off[0], off[1], off[2]);

    const fxList = st?.fx ?? spec.fx ?? [];
    fxHalo.visible = fxList.length > 0 && !st?.hidden;

    if (st?.hidden) {
      currentLight = null;
      pointLight.intensity = 0;
      lightBulb.visible = false;
      return;
    }

    const meshRel = st?.mesh || spec.mesh;
    const spriteRef = st?.sprite || spec.sprite;

    let loadedVisual = false;
    if (meshRel) {
      try {
        const url = resolveAssetUrl ? resolveAssetUrl(meshRel) : meshRel;
        if (url) {
          const gltf = await gltfLoader.loadAsync(url);
          if (myNonce !== refreshNonce) return;
          propGroup.add(gltf.scene);
          loadedVisual = true;
        }
      } catch {
        // Fall through to sprite or placeholder
      }
    }

    if (!loadedVisual && spriteRef) {
      try {
        const url = resolveAssetUrl ? resolveAssetUrl(spriteRef) : spriteRef;
        if (url) {
          const tex = await textureLoader.loadAsync(url);
          if (myNonce !== refreshNonce) {
            tex.dispose();
            return;
          }
          tex.colorSpace = THREE.SRGBColorSpace;
          const img = tex.image as { width?: number; height?: number } | undefined;
          const aspect = img?.width && img?.height ? img.width / img.height : 1;
          const h = 0.85;
          const w = h * aspect;
          const mat = new THREE.MeshStandardMaterial({
            map: tex,
            transparent: true,
            alphaTest: 0.15,
            roughness: 0.85,
            side: THREE.DoubleSide,
            color: st?.tint ? new THREE.Color(st.tint) : new THREE.Color(0xffffff),
          });
          const plane = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
          plane.position.y = h * 0.5;
          propGroup.add(plane);
          loadedVisual = true;
        }
      } catch {
        // Fall back to placeholder geometry
      }
    }

    if (!loadedVisual) {
      addPlaceholder();
    }

    currentLight = st?.light ?? spec.light ?? null;
    if (currentLight) {
      pointLight.color.set(currentLight.color || '#ff9e42');
      pointLight.distance = currentLight.range ?? 4.5;
      const loff = currentLight.offset ?? [0, 0.85, 0];
      pointLight.position.set(loff[0], loff[1], loff[2]);
      (lightBulb.material as THREE.MeshBasicMaterial).color.set(currentLight.color || '#ff9e42');
      lightBulb.visible = true;
    } else {
      pointLight.intensity = 0;
      lightBulb.visible = false;
    }
  };

  const renderControls = () => {
    stateSelect.innerHTML = '';
    for (const s of spec.states ?? []) {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.id === spec.default_state ? `${s.id} (default)` : s.id;
      stateSelect.appendChild(opt);
    }
    stateSelect.value = activeStateId;

    const st = getActiveState();
    const light = st?.light ?? spec.light;
    const fxCsv = (st?.fx ?? spec.fx ?? []).join(', ');
    const soundStr = typeof st?.sound === 'string'
      ? st.sound
      : st?.sound && typeof st.sound === 'object' && 'asset' in st.sound
        ? String((st.sound as Record<string, unknown>).asset ?? '')
        : '';

    controlsEl.innerHTML = `
      <label class="as-ed-row"><span class="as-ed-label">Prefab ID</span><input class="as-ed-select" data-f="id" value="${escapeAttr(spec.id)}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Name</span><input class="as-ed-select" data-f="name" value="${escapeAttr(spec.name ?? '')}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Anchor</span>
        <select class="as-ed-select" data-f="anchor">
          <option value="floor" ${spec.anchor === 'floor' || !spec.anchor ? 'selected' : ''}>floor</option>
          <option value="wall" ${spec.anchor === 'wall' ? 'selected' : ''}>wall</option>
          <option value="ceiling" ${spec.anchor === 'ceiling' ? 'selected' : ''}>ceiling</option>
        </select>
      </label>
      <label class="as-ed-row"><span class="as-ed-label">Default State</span><input class="as-ed-select" data-f="default_state" value="${escapeAttr(spec.default_state ?? '')}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Scale</span><input class="as-ed-select" data-f="scale" type="number" step="0.05" min="0.05" value="${spec.scale ?? 1}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Event ID</span><input class="as-ed-select" data-f="event" value="${escapeAttr(spec.event ?? '')}" placeholder="optional trigger event" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Interactable</span><input type="checkbox" data-f="interact" ${spec.interact ? 'checked' : ''} /></label>
      <hr style="border:0;border-top:1px solid #2d3748;margin:4px 0" />
      <strong style="font-size:12px">State "${escapeAttr(st?.id ?? 'default')}"</strong>
      ${st ? `
        <label class="as-ed-row"><span class="as-ed-label">State ID</span><input class="as-ed-select" data-s="id" value="${escapeAttr(st.id)}" /></label>
        <label class="as-ed-row"><span class="as-ed-label">Guard (when)</span><input class="as-ed-select" data-s="when" value="${escapeAttr(st.when ?? '')}" placeholder="campaign.var.brazier_lit" /></label>
        <label class="as-ed-row"><span class="as-ed-label">Label</span><input class="as-ed-select" data-s="label" value="${escapeAttr(st.label ?? '')}" placeholder="Light Brazier" /></label>
        <label class="as-ed-row"><span class="as-ed-label">Hidden</span><input type="checkbox" data-s="hidden" ${st.hidden ? 'checked' : ''} /></label>
      ` : ''}
      <label class="as-ed-row"><span class="as-ed-label">Sprite Asset</span><input class="as-ed-select" data-s="sprite" value="${escapeAttr(st?.sprite ?? spec.sprite ?? '')}" placeholder="brazier_lit or prefabs/brazier_lit.png" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Mesh (.glb)</span><input class="as-ed-select" data-s="mesh" value="${escapeAttr(st?.mesh ?? spec.mesh ?? '')}" placeholder="props/brazier.glb" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Animation</span><input class="as-ed-select" data-s="animation" value="${escapeAttr(st?.animation ?? '')}" placeholder="idle" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Tint</span><input class="as-ed-select" data-s="tint" value="${escapeAttr(st?.tint ?? '')}" placeholder="#ffffff" /></label>
      <label class="as-ed-row"><span class="as-ed-label">FX IDs (csv)</span><input class="as-ed-select" data-s="fx" value="${escapeAttr(fxCsv)}" placeholder="catacomb_embers" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Ambient Sound</span><input class="as-ed-select" data-s="sound" value="${escapeAttr(soundStr)}" placeholder="optional sound id" /></label>
      <hr style="border:0;border-top:1px solid #2d3748;margin:4px 0" />
      <div style="display:flex;align-items:center;justify-content:space-between">
        <strong style="font-size:12px">State Light</strong>
        ${light ? `<button type="button" class="as-ed-btn" data-act="clear-light">Clear</button>` : ''}
      </div>
      <label class="as-ed-row"><span class="as-ed-label">Light Color</span><input type="color" data-l="color" value="${light?.color ?? '#ff9e42'}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Intensity</span><input class="as-ed-select" data-l="intensity" type="number" step="0.1" min="0" value="${light?.intensity ?? 0}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Range (m)</span><input class="as-ed-select" data-l="range" type="number" step="0.2" min="0.5" value="${light?.range ?? 4.5}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Flicker Hz</span><input class="as-ed-select" data-l="flicker_speed" type="number" step="0.5" min="0" value="${light?.flicker_speed ?? 0}" /></label>
      <label class="as-ed-row"><span class="as-ed-label">Flicker (0..1)</span><input class="as-ed-select" data-l="flicker_amount" type="number" step="0.05" min="0" max="1" value="${light?.flicker_amount ?? 0}" /></label>
    `;

    controlsEl.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-f]').forEach((el) => {
      el.addEventListener('change', () => {
        const f = el.dataset.f!;
        if (f === 'id') spec.id = el.value.trim();
        else if (f === 'name') spec.name = el.value;
        else if (f === 'anchor') spec.anchor = el.value as PrefabSpec['anchor'];
        else if (f === 'default_state') spec.default_state = el.value.trim() || undefined;
        else if (f === 'scale') spec.scale = Math.max(0.05, Number(el.value) || 1);
        else if (f === 'event') spec.event = el.value.trim() || undefined;
        else if (f === 'interact') spec.interact = (el as HTMLInputElement).checked;
        void refreshScene();
        notifyChange();
      });
    });

    controlsEl.querySelectorAll<HTMLInputElement>('[data-s]').forEach((el) => {
      el.addEventListener('change', () => {
        const k = el.dataset.s!;
        const target = st ?? spec;
        if (k === 'id' && st) {
          const nextId = el.value.trim();
          if (nextId) {
            if (spec.default_state === st.id) spec.default_state = nextId;
            st.id = nextId;
            activeStateId = nextId;
            renderControls();
          }
        } else if (k === 'when' && st) st.when = el.value.trim() || undefined;
        else if (k === 'label' && st) st.label = el.value.trim() || undefined;
        else if (k === 'hidden' && st) st.hidden = el.checked;
        else if (k === 'sprite') target.sprite = el.value.trim() || undefined;
        else if (k === 'mesh') target.mesh = el.value.trim() || undefined;
        else if (k === 'animation' && st) st.animation = el.value.trim() || undefined;
        else if (k === 'tint' && st) st.tint = el.value.trim() || undefined;
        else if (k === 'fx') {
          const list = el.value.split(',').map((s) => s.trim()).filter(Boolean);
          target.fx = list;
        } else if (k === 'sound' && st) {
          const s = el.value.trim();
          st.sound = s || undefined;
        }
        void refreshScene();
        notifyChange();
      });
    });

    controlsEl.querySelector('[data-act="clear-light"]')?.addEventListener('click', () => {
      const target = st ?? spec;
      delete target.light;
      renderControls();
      void refreshScene();
      notifyChange();
    });

    controlsEl.querySelectorAll<HTMLInputElement>('[data-l]').forEach((el) => {
      el.addEventListener('input', () => {
        const target = st ?? spec;
        if (!target.light) {
          target.light = { color: '#ff9e42', intensity: 1.5, range: 4.5, offset: [0, 0.85, 0] };
        }
        const f = el.dataset.l!;
        if (f === 'color') target.light.color = el.value;
        else if (f === 'intensity') target.light.intensity = Math.max(0, Number(el.value) || 0);
        else if (f === 'range') target.light.range = Math.max(0.1, Number(el.value) || 4.5);
        else if (f === 'flicker_speed') target.light.flicker_speed = Math.max(0, Number(el.value) || 0);
        else if (f === 'flicker_amount') target.light.flicker_amount = Math.max(0, Math.min(1, Number(el.value) || 0));
        void refreshScene();
        notifyChange();
      });
    });
  };

  stateSelect.addEventListener('change', () => {
    activeStateId = stateSelect.value;
    renderControls();
    void refreshScene();
  });

  container.querySelector('[data-act="add-state"]')?.addEventListener('click', () => {
    spec.states = spec.states ?? [];
    const nextId = `state_${spec.states.length + 1}`;
    spec.states.push({ id: nextId, label: nextId, fx: [] });
    activeStateId = nextId;
    renderControls();
    void refreshScene();
    notifyChange();
  });

  container.querySelector('[data-act="del-state"]')?.addEventListener('click', () => {
    if (!spec.states || spec.states.length <= 1) return;
    spec.states = spec.states.filter((s) => s.id !== activeStateId);
    activeStateId = spec.states[0]?.id ?? '';
    if (spec.default_state && !spec.states.some((s) => s.id === spec.default_state)) {
      spec.default_state = activeStateId;
    }
    renderControls();
    void refreshScene();
    notifyChange();
  });

  container.querySelector('[data-act="save"]')?.addEventListener('click', () => {
    const copy = structuredClone(spec);
    void options.onSave?.(copy);
    dispatchStudioEvent(container, 'as:save', copy);
  });

  renderControls();
  void refreshScene();

  let disposed = false;
  let rafId = 0;
  const clock = new THREE.Clock();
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
    const t = clock.getElapsedTime();
    if (currentLight) {
      const base = currentLight.intensity ?? 1.5;
      const spd = currentLight.flicker_speed ?? 0;
      const amt = currentLight.flicker_amount ?? 0;
      const wave = spd > 0 ? Math.sin(t * spd * Math.PI * 2) * 0.6 + Math.sin(t * spd * 13.7) * 0.4 : 0;
      pointLight.intensity = Math.max(0, base * (1 + wave * amt));
    }
    if (fxHalo.visible) {
      const pulse = 1 + Math.sin(t * 3.5) * 0.08;
      fxHalo.scale.set(pulse, pulse, 1);
    }
    orbit.update();
    renderer.render(scene, camera);
  };
  loop();

  return {
    getValue: () => structuredClone(spec),
    setValue(next) {
      spec = structuredClone(next);
      activeStateId = spec.default_state ?? spec.states?.[0]?.id ?? '';
      renderControls();
      void refreshScene();
    },
    setActiveState(id) {
      activeStateId = id;
      renderControls();
      void refreshScene();
    },
    setResolveAssetUrl(resolver) {
      resolveAssetUrl = resolver;
      void refreshScene();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      orbit.dispose();
      renderer.dispose();
    },
  };
}

const BaseHTMLElement = (typeof HTMLElement !== 'undefined' ? HTMLElement : class {}) as typeof HTMLElement;

export class AsPrefabEditorElement extends BaseHTMLElement {
  private handle: PrefabEditorHandle | null = null;
  get editor(): PrefabEditorHandle | null { return this.handle; }
  connectedCallback(): void {
    if (this.handle) return;
    this.classList.add('as-ed-host');
    this.handle = mountPrefabEditor(this);
  }
  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function definePrefabEditorElement(tagName = 'as-prefab-editor'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsPrefabEditorElement);
  }
}
