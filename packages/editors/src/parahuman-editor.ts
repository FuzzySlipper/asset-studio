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
import {
  collectAttachpoints,
  fetchWardrobeIndex,
  loadWardrobePiece,
  mountWardrobeOnHuman,
  unmountWardrobe,
  WARDROBE_SLOTS,
  type AttachpointDescriptor,
  type LoadedWardrobePiece,
  type MountedWardrobeState,
  type WardrobeIndex,
  type WardrobeLiveTweak,
  type WardrobeSlot,
} from './parahuman-wardrobe';

export type { WardrobeIndex, WardrobeIndexEntry, WardrobeSlot } from './parahuman-wardrobe';

export interface ParahumanDebugOptions {
  sockets: boolean;
  skeleton: boolean;
  landmarks: boolean;
  fitBoxes: boolean;
  labels: boolean;
  xrayGizmos: boolean;
  wireframe: boolean;
  ghostBody: boolean;
  cullOccluded: boolean;
}

export interface ParahumanConfigValue {
  schema: 'parahuman/1';
  preset?: string;
  quality: HumanQuality;
  clothQuality?: HumanQuality;
  surfaceMode: SurfaceMode;
  pose: PoseName;
  wardrobe?: Partial<Record<WardrobeSlot, string>>;
  params: Partial<HumanParams>;
}

export interface ParahumanEditorOptions {
  /** URL prefix where `mesh.aspack`, `skeleton.aspack`, etc. are served (e.g. `/parahuman-data/packs`). */
  packsUrl?: string;
  /** Optional URL prefix where `index.json` and `<slot>/<id>.glb` wardrobe pieces are served. */
  wardrobeUrl?: string;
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

const SLOT_LABELS: Record<WardrobeSlot, string> = {
  boots: 'Boots (L/R)',
  pauldrons: 'Pauldrons (L/R)',
  bracers: 'Bracers (L/R)',
  belt: 'Belt',
  helmet: 'Helmet',
};

export function mountParahumanEditor(
  container: HTMLElement,
  options: ParahumanEditorOptions = {},
): ParahumanEditorHandle {
  const state: ParahumanConfigValue = {
    schema: 'parahuman/1',
    preset: options.value?.preset ?? PRESETS[0]?.id ?? 'mpfb-wayfarer',
    quality: options.value?.quality ?? 'medium',
    clothQuality: options.value?.clothQuality,
    surfaceMode: options.value?.surfaceMode ?? 'styled',
    pose: options.value?.pose ?? 'portrait',
    wardrobe: { ...(options.value?.wardrobe ?? {}) },
    params: {
      ...(options.value?.preset ? presetParams(options.value.preset) : presetParams(PRESETS[0]?.id ?? 'mpfb-wayfarer')),
      ...(options.value?.params ?? {}),
    },
  };

  const debug: ParahumanDebugOptions = {
    sockets: false,
    skeleton: false,
    landmarks: false,
    fitBoxes: false,
    labels: true,
    xrayGizmos: true,
    wireframe: false,
    ghostBody: false,
    cullOccluded: true,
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
        <select class="as-ed-select" data-role="quality" aria-label="Body Quality" title="Body mesh quality">
          <option value="low">Body: Low (3k)</option>
          <option value="medium">Body: Med (26k)</option>
          <option value="high">Body: High (107k)</option>
        </select>
        <select class="as-ed-select" data-role="cloth-quality" aria-label="Cloth Quality" title="Draped cloth panel density">
          <option value="">Cloth: Same</option>
          <option value="low">Cloth: Low</option>
          <option value="medium">Cloth: Med</option>
          <option value="high">Cloth: High</option>
        </select>
        <select class="as-ed-select" data-role="pose" aria-label="Pose"></select>
        <button type="button" class="as-ed-btn" data-frame="full">Full</button>
        <button type="button" class="as-ed-btn" data-frame="head">Head</button>
        <button type="button" class="as-ed-btn" data-act="quick-attach" title="Toggle attachpoints & sockets overlay">Attachpoints</button>
        <span class="as-ed-spacer"></span>
        <button type="button" class="as-ed-btn" data-act="export-glb">GLB</button>
        <button type="button" class="as-ed-btn active" data-act="save">Save</button>
      </div>
      <div class="as-ed-body">
        <div class="as-ed-viewport" data-role="stage">
          <img class="as-ed-ref" data-role="ref" style="display:none" alt="Reference overlay" />
          <div class="as-ed-labels" data-role="labels"></div>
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
  const labelsEl = container.querySelector<HTMLDivElement>('[data-role="labels"]')!;
  const statusEl = container.querySelector<HTMLDivElement>('[data-role="status"]')!;
  const refImg = container.querySelector<HTMLImageElement>('[data-role="ref"]')!;
  const presetEl = container.querySelector<HTMLSelectElement>('[data-role="preset"]')!;
  const surfaceEl = container.querySelector<HTMLSelectElement>('[data-role="surface"]')!;
  const qualityEl = container.querySelector<HTMLSelectElement>('[data-role="quality"]')!;
  const clothQualityEl = container.querySelector<HTMLSelectElement>('[data-role="cloth-quality"]')!;
  const poseEl = container.querySelector<HTMLSelectElement>('[data-role="pose"]')!;
  const quickAttachBtn = container.querySelector<HTMLButtonElement>('[data-act="quick-attach"]')!;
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
  clothQualityEl.value = state.clothQuality ?? '';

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

  const debugRoot = new THREE.Group();
  debugRoot.name = 'ParahumanDebugOverlays';
  scene.add(debugRoot);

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

  // Wardrobe state & piece cache
  let wardrobeIndex: WardrobeIndex | null = null;
  let wardrobeLoadErr = '';
  const pieceCache = new Map<string, LoadedWardrobePiece>();
  const activePieces: Partial<Record<WardrobeSlot, LoadedWardrobePiece>> = {};
  const liveTweaks: Partial<Record<WardrobeSlot, WardrobeLiveTweak>> = {};
  let mountedWardrobe: MountedWardrobeState | null = null;

  // Debug overlay runtime references (updated per frame so gizmos follow poses live)
  let debugDisposables: Array<{ dispose(): void }> = [];
  let skeletonHelper: THREE.SkeletonHelper | null = null;
  let socketGizmos: Array<{ desc: AttachpointDescriptor; group: THREE.Group }> = [];
  let landmarkGizmos: Array<{ id: string; mesh: THREE.Mesh }> = [];
  let hudLabelItems: Array<{ label: string; kind: 'socket' | 'wardrobe' | 'landmark'; el: HTMLDivElement; getPos: (t: THREE.Vector3) => void }> = [];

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

  const snapshotValue = (): ParahumanConfigValue => {
    const cleanWardrobe: Partial<Record<WardrobeSlot, string>> = {};
    for (const slot of WARDROBE_SLOTS) {
      const id = state.wardrobe?.[slot];
      if (id) cleanWardrobe[slot] = id;
    }
    return {
      ...state,
      wardrobe: Object.keys(cleanWardrobe).length ? cleanWardrobe : undefined,
      params: human ? human.serialize() : { ...state.params },
    };
  };

  const notifyChange = () => {
    const val = snapshotValue();
    state.params = val.params;
    options.onChange?.(val);
    dispatchStudioEvent(container, 'as:change', val);
  };

  function applyMaterialDebugFlags(): void {
    if (!human) return;
    human.root.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (!m.isMesh || !m.material) return;
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      const isSkin = m.name === 'body.skin' || m === human?.meshes['body.skin'];
      for (const mat of mats) {
        if ('wireframe' in mat) {
          (mat as THREE.MeshStandardMaterial).wireframe = debug.wireframe;
        }
        if (isSkin) {
          const sm = mat as THREE.MeshStandardMaterial;
          if (debug.ghostBody) {
            sm.transparent = true;
            sm.opacity = 0.28;
            sm.depthWrite = false;
          } else {
            sm.transparent = false;
            sm.opacity = 1.0;
            sm.depthWrite = true;
          }
          sm.needsUpdate = true;
        }
      }
    });
  }

  function clearDebugOverlays(): void {
    debugRoot.clear();
    for (const d of debugDisposables) d.dispose();
    debugDisposables = [];
    skeletonHelper = null;
    socketGizmos = [];
    landmarkGizmos = [];
    hudLabelItems = [];
    labelsEl.innerHTML = '';
  }

  function configureDepth(obj: THREE.Object3D, xray: boolean): void {
    obj.renderOrder = xray ? 999 : 0;
    obj.traverse((child) => {
      const mat = (child as THREE.Mesh).material;
      if (!mat) return;
      const list = Array.isArray(mat) ? mat : [mat];
      for (const m of list) {
        m.depthTest = !xray;
        m.transparent = xray ? true : m.transparent;
      }
    });
  }

  function rebuildDebugOverlays(): void {
    clearDebugOverlays();
    quickAttachBtn.classList.toggle('active', debug.sockets || debug.skeleton || debug.landmarks || debug.fitBoxes);
    if (!human) return;
    human.root.updateMatrixWorld(true);

    // 1. Skeleton Helper
    if (debug.skeleton) {
      skeletonHelper = new THREE.SkeletonHelper(human.skeleton.rootBone);
      configureDepth(skeletonHelper, debug.xrayGizmos);
      debugRoot.add(skeletonHelper);
      debugDisposables.push(skeletonHelper);
    }

    // 2. Sockets & Wardrobe Attachpoints
    if (debug.sockets) {
      const attachpoints = collectAttachpoints(human);
      const sphereGeo = new THREE.SphereGeometry(0.014, 12, 10);
      debugDisposables.push(sphereGeo);
      for (const desc of attachpoints) {
        const g = new THREE.Group();
        const mat = new THREE.MeshBasicMaterial({ color: desc.color });
        const dot = new THREE.Mesh(sphereGeo, mat);
        const axes = new THREE.AxesHelper(desc.kind === 'socket' ? 0.085 : 0.065);
        g.add(dot, axes);
        configureDepth(g, debug.xrayGizmos);
        debugRoot.add(g);
        debugDisposables.push(mat, axes);
        socketGizmos.push({ desc, group: g });

        if (debug.labels) {
          const el = document.createElement('div');
          el.className = `as-ed-hud-tag as-ed-hud-${desc.kind}`;
          el.textContent = desc.id;
          labelsEl.appendChild(el);
          hudLabelItems.push({
            label: desc.id,
            kind: desc.kind,
            el,
            getPos: (out) => {
              desc.object.updateWorldMatrix(true, false);
              out.setFromMatrixPosition(desc.object.matrixWorld);
            },
          });
        }
      }

      // Draw boot shin axis lines (foot -> shin knee) for visual clarity
      const pairs: Array<[string, string]> = [
        ['foot.L', 'shin.L'],
        ['foot.R', 'shin.R'],
      ];
      for (const [aName, bName] of pairs) {
        const a = human.skeleton.bones.get(aName as never);
        const b = human.skeleton.bones.get(bName as never);
        if (a && b) {
          const pa = new THREE.Vector3().setFromMatrixPosition(a.matrixWorld);
          const pb = new THREE.Vector3().setFromMatrixPosition(b.matrixWorld);
          const lGeo = new THREE.BufferGeometry().setFromPoints([pa, pb]);
          const lMat = new THREE.LineBasicMaterial({ color: 0x34d399 });
          const line = new THREE.Line(lGeo, lMat);
          configureDepth(line, debug.xrayGizmos);
          debugRoot.add(line);
          debugDisposables.push(lGeo, lMat);
        }
      }
    }

    // 3. Anatomical Landmarks
    if (debug.landmarks) {
      const lmGeo = new THREE.SphereGeometry(0.01, 10, 8);
      const lmMat = new THREE.MeshBasicMaterial({ color: 0x22d3ee });
      debugDisposables.push(lmGeo, lmMat);
      for (const lm of human.landmarks) {
        const dot = new THREE.Mesh(lmGeo, lmMat);
        human.getLandmarkWorld(lm.id, dot.position);
        configureDepth(dot, debug.xrayGizmos);
        debugRoot.add(dot);
        landmarkGizmos.push({ id: lm.id, mesh: dot });
        if (debug.labels) {
          const el = document.createElement('div');
          el.className = 'as-ed-hud-tag as-ed-hud-landmark';
          el.textContent = lm.id;
          labelsEl.appendChild(el);
          hudLabelItems.push({
            label: lm.id,
            kind: 'landmark',
            el,
            getPos: (out) => {
              human?.getLandmarkWorld(lm.id, out);
            },
          });
        }
      }
    }

    // 4. Wardrobe Fit Bounds (cyan = procedural reference target, amber = fitted piece bounds)
    if (debug.fitBoxes && mountedWardrobe) {
      for (const info of mountedWardrobe.debugSlots) {
        if (info.targetBox && !info.targetBox.isEmpty()) {
          const bh = new THREE.Box3Helper(info.targetBox, 0x38bdf8);
          configureDepth(bh, debug.xrayGizmos);
          debugRoot.add(bh);
          debugDisposables.push(bh);
        }
        if (info.fittedBox && !info.fittedBox.isEmpty()) {
          const fh = new THREE.Box3Helper(info.fittedBox, 0xf59e0b);
          configureDepth(fh, debug.xrayGizmos);
          debugRoot.add(fh);
          debugDisposables.push(fh);
        }
      }
    }

    applyMaterialDebugFlags();
  }

  function remountWardrobe(): void {
    unmountWardrobe(mountedWardrobe);
    mountedWardrobe = null;
    if (human) {
      mountedWardrobe = mountWardrobeOnHuman(human, activePieces, liveTweaks, debug.wireframe, debug.cullOccluded);
    }
    applyMaterialDebugFlags();
    rebuildDebugOverlays();
  }

  async function selectWardrobePiece(slot: WardrobeSlot, pieceId: string): Promise<void> {
    if (!pieceId) {
      delete state.wardrobe?.[slot];
      delete activePieces[slot];
      remountWardrobe();
      renderInspector();
      notifyChange();
      return;
    }
    if (!options.wardrobeUrl) return;
    const key = `${slot}/${pieceId}`;
    let loaded = pieceCache.get(key);
    if (!loaded) {
      statusEl.textContent = `Loading wardrobe ${key}…`;
      statusEl.style.display = 'flex';
      try {
        loaded = await loadWardrobePiece(options.wardrobeUrl, slot, pieceId);
        pieceCache.set(key, loaded);
      } catch (err) {
        wardrobeLoadErr = err instanceof Error ? err.message : String(err);
        statusEl.style.display = 'none';
        renderInspector();
        return;
      }
      statusEl.style.display = 'none';
    }
    if (!state.wardrobe) state.wardrobe = {};
    state.wardrobe[slot] = pieceId;
    activePieces[slot] = loaded;
    wardrobeLoadErr = '';
    remountWardrobe();
    renderInspector();
    notifyChange();
  }

  async function refreshWardrobeCatalog(): Promise<void> {
    if (!options.wardrobeUrl) return;
    try {
      wardrobeIndex = await fetchWardrobeIndex(options.wardrobeUrl);
      wardrobeLoadErr = '';
      // Auto-load any pre-configured wardrobe slots from initial value
      for (const slot of WARDROBE_SLOTS) {
        const pid = state.wardrobe?.[slot];
        if (pid) {
          const key = `${slot}/${pid}`;
          if (!pieceCache.has(key)) {
            const loaded = await loadWardrobePiece(options.wardrobeUrl, slot, pid);
            pieceCache.set(key, loaded);
          }
          activePieces[slot] = pieceCache.get(key);
        }
      }
      remountWardrobe();
    } catch (err) {
      wardrobeLoadErr = err instanceof Error ? err.message : String(err);
    }
    renderInspector();
  }

  function rebuildHumanForClothQuality(): void {
    if (!human) return;
    const prevPose = human.getPose();
    const curParams = human.serialize();
    unmountWardrobe(mountedWardrobe);
    mountedWardrobe = null;
    scene.remove(human.root);
    human.dispose();
    human = createHuman({
      params: curParams,
      quality: state.quality,
      clothQuality: state.clothQuality,
      surfaceMode: state.surfaceMode,
      textures: true,
      seed: 1,
    });
    human.setPose(prevPose);
    scene.add(human.root);
    remountWardrobe();
    renderInspector();
  }

  function renderWardrobeTab(): void {
    const header = document.createElement('div');
    header.className = 'as-ed-debug-row';
    const info = document.createElement('span');
    info.className = 'as-ed-meta';
    info.textContent = options.wardrobeUrl
      ? wardrobeIndex
        ? `${wardrobeIndex.pieces.length} catalog pieces`
        : 'Loading catalog…'
      : 'No wardrobe-url configured';
    const reloadBtn = document.createElement('button');
    reloadBtn.type = 'button';
    reloadBtn.className = 'as-ed-btn';
    reloadBtn.textContent = 'Reload';
    reloadBtn.disabled = !options.wardrobeUrl;
    reloadBtn.addEventListener('click', () => {
      pieceCache.clear();
      void refreshWardrobeCatalog();
    });
    header.append(info, reloadBtn);
    controlsEl.appendChild(header);

    if (wardrobeLoadErr) {
      const errBox = document.createElement('div');
      errBox.className = 'as-ed-warn';
      errBox.textContent = wardrobeLoadErr;
      controlsEl.appendChild(errBox);
    }

    for (const slot of WARDROBE_SLOTS) {
      const details = document.createElement('details');
      details.className = 'as-ed-section';
      details.open = true;
      const summary = document.createElement('summary');
      summary.className = 'as-ed-section-title';
      const activeId = state.wardrobe?.[slot] ?? '';
      summary.textContent = activeId ? `${SLOT_LABELS[slot]} · ${activeId}` : SLOT_LABELS[slot];
      const body = document.createElement('div');
      body.className = 'as-ed-section-body';

      const sel = document.createElement('select');
      sel.className = 'as-ed-select';
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '(Procedural / None)';
      sel.appendChild(noneOpt);

      const pieces = (wardrobeIndex?.pieces ?? []).filter((p) => p.slot === slot);
      for (const p of pieces) {
        const o = document.createElement('option');
        o.value = p.id;
        o.textContent = `${p.label || p.id} (${(p.tris / 1000).toFixed(1)}k tris)`;
        sel.appendChild(o);
      }
      sel.value = activeId;
      sel.addEventListener('change', () => {
        void selectWardrobePiece(slot, sel.value);
      });
      body.appendChild(sel);

      // Show piece stats + live fit fine-tune sliders when a piece is active
      const loaded = activePieces[slot];
      if (loaded) {
        const metaRow = document.createElement('div');
        metaRow.className = 'as-ed-meta';
        metaRow.textContent = `${loaded.meta.source ?? 'library'} · ${loaded.meta.tris ?? '?'} tris · ${loaded.meta.uvIslands ?? '?'} UV islands`;
        body.appendChild(metaRow);

        const tw = liveTweaks[slot] ?? {};
        if (loaded.meta.mirror !== false && (slot === 'boots' || slot === 'pauldrons' || slot === 'bracers')) {
          const swapRow = document.createElement('label');
          swapRow.className = 'as-ed-check-row';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(tw.swapLR);
          cb.addEventListener('change', () => {
            liveTweaks[slot] = { ...(liveTweaks[slot] ?? {}), swapLR: cb.checked };
            remountWardrobe();
          });
          const sp = document.createElement('span');
          const effSide = (loaded.meta.fit?.sourceSide === 'R') !== Boolean(tw.swapLR) ? 'R' : 'L';
          sp.textContent = `Swap L/R (sourceSide: ${effSide})`;
          swapRow.append(cb, sp);
          body.appendChild(swapRow);
        }
        const addSlider = (
          label: string,
          key: keyof WardrobeLiveTweak,
          min: number,
          max: number,
          step: number,
          defVal: number,
        ) => {
          const row = document.createElement('label');
          row.className = 'as-ed-row';
          const lbl = document.createElement('span');
          lbl.className = 'as-ed-label';
          lbl.textContent = label;
          const wrap = document.createElement('div');
          wrap.className = 'as-ed-range-wrap';
          const inp = document.createElement('input');
          inp.type = 'range';
          inp.min = String(min);
          inp.max = String(max);
          inp.step = String(step);
          inp.value = String(tw[key] ?? defVal);
          const out = document.createElement('span');
          out.className = 'as-ed-val';
          out.textContent = Number(inp.value).toFixed(key === 'rotY' || key === 'rotZ' ? 0 : 3);
          inp.addEventListener('input', () => {
            const nv = Number(inp.value);
            out.textContent = nv.toFixed(key === 'rotY' || key === 'rotZ' ? 0 : 3);
            liveTweaks[slot] = { ...(liveTweaks[slot] ?? {}), [key]: nv };
            remountWardrobe();
          });
          wrap.append(inp, out);
          row.append(lbl, wrap);
          body.appendChild(row);
        };

        addSlider('Scale', 'scale', 0.7, 1.4, 0.01, 1.0);
        addSlider('Offset X (m)', 'offsetX', -0.06, 0.06, 0.002, 0.0);
        addSlider('Offset Y (m)', 'offsetY', -0.06, 0.06, 0.002, 0.0);
        addSlider('Offset Z (m)', 'offsetZ', -0.06, 0.06, 0.002, 0.0);
        addSlider('Rot Y (deg)', 'rotY', -180, 180, 2, 0);
        addSlider('Rot Z (deg)', 'rotZ', -45, 45, 1, 0);

        const btnRow = document.createElement('div');
        btnRow.className = 'as-ed-debug-row';
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'as-ed-btn';
        resetBtn.textContent = 'Reset Fit';
        resetBtn.addEventListener('click', () => {
          delete liveTweaks[slot];
          remountWardrobe();
          renderInspector();
        });
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'as-ed-btn';
        copyBtn.textContent = 'Copy Fit JSON';
        copyBtn.addEventListener('click', () => {
          const curFit = loaded.meta.fit ?? {};
          const effSourceSide = (curFit.sourceSide === 'R') !== Boolean(liveTweaks[slot]?.swapLR) ? 'R' : 'L';
          const merged = {
            ...curFit,
            sourceSide: effSourceSide,
            rotDeg: [
              curFit.rotDeg?.[0] ?? 0,
              (curFit.rotDeg?.[1] ?? 0) + (liveTweaks[slot]?.rotY ?? 0),
              (curFit.rotDeg?.[2] ?? 0) + (liveTweaks[slot]?.rotZ ?? 0),
            ],
            offsetM: [
              Number(((curFit.offsetM?.[0] ?? 0) + (liveTweaks[slot]?.offsetX ?? 0)).toFixed(4)),
              Number(((curFit.offsetM?.[1] ?? 0) + (liveTweaks[slot]?.offsetY ?? 0)).toFixed(4)),
              Number(((curFit.offsetM?.[2] ?? 0) + (liveTweaks[slot]?.offsetZ ?? 0)).toFixed(4)),
            ],
          };
          void navigator.clipboard?.writeText(JSON.stringify(merged, null, 2));
          copyBtn.textContent = 'Copied!';
          setTimeout(() => { copyBtn.textContent = 'Copy Fit JSON'; }, 1200);
        });
        btnRow.append(resetBtn, copyBtn);
        body.appendChild(btnRow);
      }

      details.append(summary, body);
      controlsEl.appendChild(details);
    }
  }

  function renderDebugTab(): void {
    const mkToggle = (label: string, key: keyof ParahumanDebugOptions, hint?: string): HTMLLabelElement => {
      const row = document.createElement('label');
      row.className = 'as-ed-check-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = debug[key];
      cb.addEventListener('change', () => {
        debug[key] = cb.checked;
        if (key === 'cullOccluded') {
          remountWardrobe();
          renderInspector();
        } else {
          rebuildDebugOverlays();
        }
      });
      const txt = document.createElement('span');
      txt.textContent = hint ? `${label} — ${hint}` : label;
      row.append(cb, txt);
      return row;
    };

    const ovSec = document.createElement('details');
    ovSec.className = 'as-ed-section';
    ovSec.open = true;
    ovSec.innerHTML = `<summary class="as-ed-section-title">3D Overlays</summary>`;
    const ovBody = document.createElement('div');
    ovBody.className = 'as-ed-section-body';
    ovBody.append(
      mkToggle('Attachpoints & Sockets', 'sockets', 'RGB axes + shin axis'),
      mkToggle('Skeleton (123-bone)', 'skeleton', 'MPFB2 rig'),
      mkToggle('Anatomical Landmarks', 'landmarks', 'cyan anchors'),
      mkToggle('Wardrobe Fit Bounds', 'fitBoxes', 'cyan target vs amber piece'),
      mkToggle('3D HUD Labels', 'labels', 'floating names'),
      mkToggle('X-Ray Gizmos', 'xrayGizmos', 'render through mesh'),
      mkToggle('Mesh Wireframe', 'wireframe', 'inspect tri density'),
      mkToggle('Ghost Body (30%)', 'ghostBody', 'see clearance inside gear'),
      mkToggle('Hide Body Inside Gear', 'cullOccluded', 'cull occluded feet/shins'),
    );
    ovSec.appendChild(ovBody);
    controlsEl.appendChild(ovSec);

    // Live Wardrobe Alignment Validation Gates
    if (mountedWardrobe && mountedWardrobe.debugSlots.length > 0) {
      const gateSec = document.createElement('details');
      gateSec.className = 'as-ed-section';
      gateSec.open = true;
      gateSec.innerHTML = `<summary class="as-ed-section-title">Wardrobe Alignment Gate</summary>`;
      const gateBody = document.createElement('div');
      gateBody.className = 'as-ed-debug-table';
      for (const s of mountedWardrobe.debugSlots) {
        const badge = s.alignedOk === undefined ? 'OK' : s.alignedOk ? 'PASS' : 'CHECK';
        const head = document.createElement('div');
        head.className = 'as-ed-debug-kv as-ed-kv-total';
        head.innerHTML = `<span class="as-ed-kv-k is-wardrobe">${s.slot}/${s.pieceId}</span><span style="color:${badge === 'CHECK' ? '#fca5a5' : '#4ade80'}">${badge}</span>`;
        gateBody.appendChild(head);
        if (s.cuffOffsetMm !== undefined) {
          const r1 = document.createElement('div');
          r1.className = 'as-ed-debug-kv';
          r1.innerHTML = `<span class="as-ed-kv-k">cuff offset</span><span class="as-ed-kv-v">${s.cuffOffsetMm.toFixed(1)} mm (≤6)</span>`;
          gateBody.appendChild(r1);
        }
        if (s.ankleOffsetMm !== undefined) {
          const r2 = document.createElement('div');
          r2.className = 'as-ed-debug-kv';
          r2.innerHTML = `<span class="as-ed-kv-k">ankle offset</span><span class="as-ed-kv-v">${s.ankleOffsetMm.toFixed(1)} mm (≤8)</span>`;
          gateBody.appendChild(r2);
        }
        if (s.soleMinYMm !== undefined) {
          const r3 = document.createElement('div');
          r3.className = 'as-ed-debug-kv';
          r3.innerHTML = `<span class="as-ed-kv-k">sole ground Y</span><span class="as-ed-kv-v">${s.soleMinYMm.toFixed(1)} mm</span>`;
          gateBody.appendChild(r3);
        }
        if (s.culledSkinTris !== undefined) {
          const r4 = document.createElement('div');
          r4.className = 'as-ed-debug-kv';
          r4.innerHTML = `<span class="as-ed-kv-k">occluded skin culled</span><span class="as-ed-kv-v">${s.culledSkinTris} tris</span>`;
          gateBody.appendChild(r4);
        }
      }
      gateSec.appendChild(gateBody);
      controlsEl.appendChild(gateSec);
    }

    // Live Attachpoint Coordinates Table
    if (human) {
      human.root.updateMatrixWorld(true);
      const apSec = document.createElement('details');
      apSec.className = 'as-ed-section';
      apSec.open = true;
      apSec.innerHTML = `<summary class="as-ed-section-title">Attachpoint World Coords (m)</summary>`;
      const apBody = document.createElement('div');
      apBody.className = 'as-ed-debug-table';
      const v = new THREE.Vector3();
      for (const ap of collectAttachpoints(human)) {
        ap.object.updateWorldMatrix(true, false);
        v.setFromMatrixPosition(ap.object.matrixWorld);
        const r = document.createElement('div');
        r.className = 'as-ed-debug-kv';
        r.innerHTML = `<span class="as-ed-kv-k ${ap.kind === 'socket' ? 'is-socket' : 'is-wardrobe'}">${ap.id}</span><span class="as-ed-kv-v">${v.x.toFixed(3)}, ${v.y.toFixed(3)}, ${v.z.toFixed(3)}</span>`;
        apBody.appendChild(r);
      }
      apSec.appendChild(apBody);
      controlsEl.appendChild(apSec);

      // Live Mesh & Triangle Breakdown
      const triSec = document.createElement('details');
      triSec.className = 'as-ed-section';
      triSec.open = true;
      triSec.innerHTML = `<summary class="as-ed-section-title">Active Mesh Triangles</summary>`;
      const triBody = document.createElement('div');
      triBody.className = 'as-ed-debug-table';
      let totalTris = 0;
      const entries: Array<[string, number, boolean]> = [];
      for (const [name, mesh] of Object.entries(human.meshes)) {
        if (!mesh.visible) continue;
        const idx = mesh.geometry.getIndex();
        const t = Math.round(idx ? idx.count / 3 : (mesh.geometry.getAttribute('position')?.count ?? 0) / 3);
        totalTris += t;
        entries.push([name, t, false]);
      }
      for (const slot of mountedWardrobe?.debugSlots ?? []) {
        totalTris += slot.tris;
        entries.push([`wardrobe.${slot.slot} (${slot.pieceId})`, slot.tris, true]);
      }
      entries.sort((a, b) => b[1] - a[1]);
      const totRow = document.createElement('div');
      totRow.className = 'as-ed-debug-kv as-ed-kv-total';
      totRow.innerHTML = `<span>Total Visible</span><span>${totalTris.toLocaleString()} tris</span>`;
      triBody.appendChild(totRow);
      for (const [nm, t, isW] of entries) {
        const r = document.createElement('div');
        r.className = 'as-ed-debug-kv';
        r.innerHTML = `<span class="as-ed-kv-k ${isW ? 'is-wardrobe' : ''}">${nm}</span><span class="as-ed-kv-v">${t.toLocaleString()}</span>`;
        triBody.appendChild(r);
      }
      triSec.appendChild(triBody);
      controlsEl.appendChild(triSec);
    }
  }

  const renderInspector = () => {
    tabsEl.innerHTML = '';
    const extraTabs = [
      { id: 'wardrobe', label: 'Wardrobe' },
      { id: 'debug', label: 'Debug' },
    ];
    for (const g of [...PARAM_GROUPS, ...extraTabs]) {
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
    if (activeGroup === 'wardrobe') {
      renderWardrobeTab();
      return;
    }
    if (activeGroup === 'debug') {
      renderDebugTab();
      return;
    }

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
          remountWardrobe();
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
          remountWardrobe();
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
        clothQuality: state.clothQuality,
        surfaceMode: state.surfaceMode,
        textures: true,
        seed: 1,
      });
      human.setPose(state.pose);
      scene.add(human.root);
      frameView('full');
      statusEl.style.display = 'none';
      renderInspector();
      if (options.wardrobeUrl) {
        void refreshWardrobeCatalog();
      }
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
    remountWardrobe();
    renderInspector();
    notifyChange();
  });
  surfaceEl.addEventListener('change', () => {
    state.surfaceMode = surfaceEl.value as SurfaceMode;
    human?.setSurfaceMode(state.surfaceMode);
    remountWardrobe();
    notifyChange();
  });
  qualityEl.addEventListener('change', () => {
    state.quality = qualityEl.value as HumanQuality;
    human?.setQuality(state.quality);
    remountWardrobe();
    renderInspector();
    notifyChange();
  });
  clothQualityEl.addEventListener('change', () => {
    const v = clothQualityEl.value;
    state.clothQuality = v === 'low' || v === 'medium' || v === 'high' ? v : undefined;
    rebuildHumanForClothQuality();
    notifyChange();
  });
  poseEl.addEventListener('change', () => {
    state.pose = poseEl.value as PoseName;
    human?.setPose(state.pose);
    human?.root.updateMatrixWorld(true);
    if (activeGroup === 'debug') renderInspector();
    notifyChange();
  });
  quickAttachBtn.addEventListener('click', () => {
    debug.sockets = !debug.sockets;
    if (debug.sockets) {
      debug.fitBoxes = true;
    } else {
      debug.fitBoxes = false;
    }
    rebuildDebugOverlays();
    if (activeGroup === 'debug') renderInspector();
  });

  container.querySelectorAll<HTMLButtonElement>('button[data-frame]').forEach((btn) => {
    btn.addEventListener('click', () => frameView(btn.dataset.frame === 'head' ? 'head' : 'full'));
  });
  container.querySelector('[data-act="save"]')?.addEventListener('click', () => {
    const val = snapshotValue();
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

  const tmpPos = new THREE.Vector3();
  const tmpQuat = new THREE.Quaternion();
  const tmpProj = new THREE.Vector3();

  const updateDebugFrame = () => {
    if (!human) return;
    if (socketGizmos.length > 0) {
      for (const { desc, group } of socketGizmos) {
        desc.object.updateWorldMatrix(true, false);
        desc.object.getWorldPosition(tmpPos);
        desc.object.getWorldQuaternion(tmpQuat);
        group.position.copy(tmpPos);
        group.quaternion.copy(tmpQuat);
      }
    }
    if (landmarkGizmos.length > 0) {
      for (const { id, mesh } of landmarkGizmos) {
        human.getLandmarkWorld(id as never, mesh.position);
      }
    }
    if (hudLabelItems.length > 0) {
      const vw = stageEl.clientWidth;
      const vh = stageEl.clientHeight;
      for (const item of hudLabelItems) {
        item.getPos(tmpProj);
        tmpProj.project(camera);
        if (tmpProj.z > 1 || tmpProj.z < -1) {
          item.el.style.display = 'none';
          continue;
        }
        const sx = (tmpProj.x * 0.5 + 0.5) * vw;
        const sy = (-tmpProj.y * 0.5 + 0.5) * vh;
        item.el.style.display = 'block';
        item.el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px)`;
      }
    }
  };

  const loop = () => {
    if (disposed) return;
    rafId = requestAnimationFrame(loop);
    controls.update();
    updateDebugFrame();
    renderer.render(scene, camera);
  };
  loop();

  return {
    getValue: snapshotValue,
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
      if (next.clothQuality !== undefined) {
        state.clothQuality = next.clothQuality;
        clothQualityEl.value = next.clothQuality ?? '';
        rebuildHumanForClothQuality();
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
      if (next.wardrobe) {
        state.wardrobe = { ...next.wardrobe };
        void refreshWardrobeCatalog();
      } else {
        remountWardrobe();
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
      clearDebugOverlays();
      unmountWardrobe(mountedWardrobe);
      mountedWardrobe = null;
      for (const piece of pieceCache.values()) {
        for (const p of piece.parts) {
          p.geometry.dispose();
          p.material.dispose();
        }
      }
      pieceCache.clear();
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
      wardrobeUrl: this.getAttribute('wardrobe-url') || undefined,
      referenceUrl: this.getAttribute('reference-url') || undefined,
      value: {
        preset: this.getAttribute('preset') || undefined,
        surfaceMode: (this.getAttribute('surface') as SurfaceMode) || undefined,
        quality: (this.getAttribute('quality') as HumanQuality) || undefined,
        clothQuality: (this.getAttribute('cloth-quality') as HumanQuality) || undefined,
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
