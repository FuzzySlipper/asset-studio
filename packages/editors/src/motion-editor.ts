import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { dispatchStudioEvent, type CameraState, type ViewportHandle } from '@asset-studio/viewer-core';
import {
  applyTwistAndHelperSolve,
  createHuman,
  initMpfbPacksFromUrl,
  initGnmPackFromUrl,
  hasBodyKernel,
  preferredBodyBasis,
  isMpfbPackLoaded,
  PRESETS,
  presetParams,
  type HumanModel,
  type SurfaceMode,
} from '@asset-studio/parahuman';
import {
  AnimationUtility,
  autoSkinMeshes,
  BoneNamingStructure,
  buildProceduralMannequinMesh,
  buildRigTemplateArmature,
  ComposerClipBuilder,
  createWeightPaintedPreviewMesh,
  CustomSkeletonHelper,
  ExportContents,
  exportRiggedGlb,
  extractSkinningSourceMeshes,
  loadGlbAsset,
  loadMotionPackCatalog,
  ModelCleanupUtility,
  retargetClipBetweenSkeletons,
  RetargetUtils,
  RIG_TEMPLATES,
  SkeletonType,
  stripRootMotion,
  TargetBoneMappingType,
  UndoRedoSystem,
  Utility,
  WeightPaintBrush,
  WeightPaintManager,
  type BoneRestTransform,
  type ExportRiggedGlbOptions,
  type LoadedGlbAsset,
  type MotionPackAnimationEntry,
  type MotionSpec,
  type ResolvedMotionPack,
  type RootMotionMode,
  type WeightPaintMode,
} from '@asset-studio/motion';
import { buildBuiltinParahumanClips } from '@asset-studio/motion/parahuman';
import { MotionAuthorPanel, type MotionAuthorSavePayload } from './motion-author-panel.js';
import {
  MotionClothLab,
  renderClothLabPanel,
} from './motion-cloth-lab.js';
import { ArmsSpecSession, type ClipSpecSource } from './motion-arms-session.js';
import { MotionFpsLab, type FpsViewportMode, type LoadWeaponOptions } from './motion-fps-lab.js';
import { buildParahumanFromRecipe, type ParahumanRecipeInput, type RecipeOverlays } from './parahuman-recipe-loader.js';

export type { MotionAuthorSavePayload } from './motion-author-panel.js';
export type { MotionSpec } from '@asset-studio/motion';
export type MotionEditorTab = 'rig' | 'weights' | 'animate' | 'author' | 'fps' | 'cloth' | 'compose';

export interface MotionClipEntry {
  id: string;
  name: string;
  clip: THREE.AnimationClip;
  source: 'builtin' | 'model' | 'retargeted' | 'composed';
  selectedForExport: boolean;
  /** Optional source motion-spec/1 when baked from Author or loaded from an authored pack. */
  motionSpec?: MotionSpec;
}

export interface MotionEditorState {
  tab: MotionEditorTab;
  modelName: string;
  skeletonType: SkeletonType;
  isSkinned: boolean;
  isParahuman: boolean;
  boneCount: number;
  selectedBoneName: string;
  clipCount: number;
  activeClipId: string;
  playing: boolean;
  lastRetargetSummary: string;
}

export interface MotionEditorOptions {
  /** Optional initial GLB URL or ArrayBuffer to load on mount (never hardcoded). */
  modelSrc?: string | ArrayBuffer;
  modelName?: string;
  /** Optional base URL to a Mesh2Motion-compatible CC0 rig/clip pack (never hardcoded). */
  packsUrl?: string;
  /** Optional base URL to MPFB2 parahuman .aspack files (e.g. '/parahuman-data/packs'). */
  parahumanPacksUrl?: string;
  /** Optional base URL to parahuman-data root (serves wardrobe/ and garments/ for full textured recipes). */
  parahumanDataUrl?: string;
  /** Initial rig template when rigging an unskinned mesh. Defaults to Human. */
  skeletonType?: SkeletonType;
  /** Optional callback invoked when the user exports a rigged/animated GLB. */
  onExport?: (
    glbBuffer: ArrayBuffer,
    filename: string,
    meta: { clipNames: string[]; boneNaming: BoneNamingStructure; contents: ExportContents },
  ) => void | Promise<void>;
  /** When false, suppresses automatic browser download on export (host handles onExport). Defaults to true when no onExport is supplied. */
  autoDownload?: boolean;
  onStateChange?: (state: MotionEditorState) => void;
}

export interface MotionEditorHandle extends ViewportHandle {
  loadModel(source: string | ArrayBuffer, name?: string): Promise<void>;
  loadParahuman(presetId?: string, surfaceMode?: SurfaceMode): Promise<void>;
  loadParahumanRecipe(recipe: ParahumanRecipeInput, label?: string, overlays?: RecipeOverlays): Promise<void>;
  setParahumanSurfaceMode(mode: SurfaceMode): void;
  loadProceduralMannequin(): void;
  importClips(source: string | ArrayBuffer, label?: string, onlyClipName?: string): Promise<number>;
  setRigTemplate(type: SkeletonType): void;
  runAutoSkin(): void;
  setTab(tab: MotionEditorTab): void;
  loadMotionSpec(spec: MotionSpec): void;
  /** Configure the FPS Lab camera (`fovDeg`, `eyeHeightM`, `fpsOffset`, `nearM`, etc.) and optional viewport mode (`'split' | 'pip' | 'fullscreen' | 'off'`). */
  setFpsCamera(config: Partial<import('@asset-studio/motion').FpsCameraConfig>, viewportMode?: FpsViewportMode): void;
  /** Set the FPS Lab viewport lens mode (`'off' | 'pip' | 'split' | 'fullscreen'`). */
  setFpsViewportMode(mode: FpsViewportMode): void;
  /** Load and mount a weapon GLB onto the active character (Parahuman or rigged GLB) with optional `weapon-rig/1` or inline socket. Pass `null` to detach. */
  loadWeapon(url: string | null, options?: LoadWeaponOptions): Promise<void>;
  /** Select and play an already-loaded clip by id or name (case-insensitive). Returns true if found. */
  selectClip(nameOrId: string): boolean;
  /**
   * Let the FPS Lab edit the spec behind a clip of the imported arms, on those arms. It selects the clip. Returns false
   * when there is no such clip, or a Parahuman is loaded.
   */
  openClipSpec(clipName: string, source: ClipSpecSource): boolean;
  /** Start or pause active clip playback. */
  setPlaying(playing: boolean): void;
  /** Show or hide the 3D bone skeleton overlay. */
  setShowSkeleton(visible: boolean): void;
  /** List currently loaded animation clips on the active model. */
  listClips(): Array<{ id: string; name: string; duration: number; source: string }>;
  getState(): MotionEditorState;
  exportGlb(options?: ExportRiggedGlbOptions): Promise<ArrayBuffer>;
}

function mirrorBoneName(name: string): string | null {
  if (name.endsWith('_l')) return `${name.slice(0, -2)}_r`;
  if (name.endsWith('_r')) return `${name.slice(0, -2)}_l`;
  if (name.endsWith('.L')) return `${name.slice(0, -2)}.R`;
  if (name.endsWith('.R')) return `${name.slice(0, -2)}.L`;
  if (name.includes('Left')) return name.replace('Left', 'Right');
  if (name.includes('Right')) return name.replace('Right', 'Left');
  return null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Controlled, zero-server Motion Universal Editor (Mesh2Motion-style).
 * Supports all 4 workflows inside an embeddable, container-scoped Web Component:
 *  1. Rig & Auto-Skin (multi-species rig templates, interactive joint gizmo, L/R mirror, undo/redo, auto-skin)
 *  2. Weight Painting (direct 3D brush with geodesic falloff, add/subtract/smooth/replace, mirror, undo/redo, heatmap)
 *  3. Animate & Universal Retarget (Mixamo/Rigify/custom bone auto-mapping + swing-twist retargeting + scrubber)
 *  4. Clip Composer & GLB Export (upper/lower body blending with upright compensation + clean Default/Mixamo GLB export)
 */
export function mountMotionEditor(
  container: HTMLElement,
  options: MotionEditorOptions = {},
): MotionEditorHandle {
  let activeTab: MotionEditorTab = 'rig';
  let modelName = options.modelName ?? 'ProceduralMannequin';
  let skeletonType: SkeletonType = options.skeletonType ?? SkeletonType.Human;

  // Rig & mesh state
  let sourceModelRoot: THREE.Object3D = buildProceduralMannequinMesh();
  let editableArmature: THREE.Object3D = buildRigTemplateArmature(skeletonType);
  let editableSkeleton: THREE.Skeleton = new THREE.Skeleton(
    Utility.bone_list_from_hierarchy(editableArmature.children[0] ?? editableArmature),
  );
  let skinnedMeshes: THREE.SkinnedMesh[] = [];
  let activeSkeleton: THREE.Skeleton | null = null;
  let activeArmature: THREE.Object3D | null = null;
  let targetRestTransforms: BoneRestTransform[] = [];
  let isSkinned = false;
  let importedRigNative = false;

  // Direct Parahuman (MPFB2) state
  let activeParahuman: HumanModel | null = null;
  /** Brushwork on the active Parahuman, when its recipe is painted. */
  let activePainter: Awaited<ReturnType<typeof buildParahumanFromRecipe>>['painter'];
  let parahumanPresetId: string = PRESETS[0]?.id ?? 'mpfb-wayfarer';
  let parahumanSurfaceMode: SurfaceMode = 'styled';
  let parahumanHeadless = false;
  let fpsCamActive = false;
  const parahumanPacksUrl = options.parahumanPacksUrl?.replace(/\/+$/, '') ?? '';
  const parahumanDataUrl =
    options.parahumanDataUrl?.replace(/\/+$/, '') ??
    (parahumanPacksUrl.endsWith('/packs') ? parahumanPacksUrl.slice(0, -'/packs'.length) : '');

  // Retarget diagnostics controls
  let rootCorrectionXDeg = 0;
  let rootMotionMode: RootMotionMode = 'in-place';
  const rootMotionCache = new Map<string, THREE.AnimationClip>();

  // Editing controls state
  let selectedBoneName = '';
  let mirrorRig = true;
  let transformMode: 'translate' | 'rotate' = 'translate';
  let headWeightCorrection = true;
  let headPlaneHeight = 1.48;
  let showSkeleton = true;
  let wireframe = false;
  let showWeightHeatmap = false;
  let heatmapSingleBone = true;
  let rigScale = 1.0;

  // Weight painting state
  const weightPaintManager = new WeightPaintManager();
  const weightPaintBrush = new WeightPaintBrush(weightPaintManager);
  let isPaintingStroke = false;
  const undoRedo = new UndoRedoSystem();
  undoRedo.set_skeleton(editableSkeleton);

  // Animation & retarget state — no procedural placeholder clips by default;
  // Parahuman loads canonical Motion Builder specs and external models load real pack/embedded clips.
  let clipCounter = 0;
  const makeClipId = () => `clip_${++clipCounter}`;
  let clips: MotionClipEntry[] = [];
  let activeClipId = '';
  let mixer: THREE.AnimationMixer | null = null;
  let activeAction: THREE.AnimationAction | null = null;
  let isPlaying = true;
  /** The spec of an imported model's clip, which the FPS Lab edits on that model. */
  let armsSession: ArmsSpecSession | null = null;
  const editedArms = () => (activeTab === 'fps' && !activeParahuman && armsSession?.clipId === activeClipId ? armsSession : null);
  let playbackSpeed = 1.0;
  let mirrorPlayback = false;
  let lastRetargetSummary = 'No external clips retargeted yet';
  let lastBoneMappingEntries: Array<[string, string]> = [];
  let packBaseUrl = options.packsUrl?.replace(/\/+$/, '') ?? '';
  let resolvedPacks: ResolvedMotionPack[] = [];
  let selectedPackId = 'all';
  let packFilter = '';
  const glbCache = new Map<string, Promise<LoadedGlbAsset>>();

  function loadCachedGlb(url: string): Promise<LoadedGlbAsset> {
    let p = glbCache.get(url);
    if (!p) {
      p = loadGlbAsset(url).catch((err) => {
        glbCache.delete(url);
        throw err;
      });
      glbCache.set(url, p);
    }
    return p;
  }

  async function loadPackSkeleton(pack: ResolvedMotionPack, rigKey: string, loadAsModel = false): Promise<void> {
    const rigEntry = pack.manifest.rigs?.[rigKey] ?? Object.values(pack.manifest.rigs ?? {})[0];
    const rel = loadAsModel
      ? (rigEntry?.model?.file ?? rigEntry?.skeleton?.file)
      : (rigEntry?.skeleton?.file ?? rigEntry?.model?.file);
    if (!rel) return;

    const url = `${pack.baseUrl}/${rel}`;
    if (loadAsModel && rigEntry?.model?.file) {
      await loadModel(url, `${pack.entry.label} (${rigKey})`);
      return;
    }

    setStatus(`Loading ${pack.entry.label} (${rigKey}) skeleton...`, true);
    try {
      const loaded = await loadGlbAsset(url);
      const bones = Utility.bone_list_from_hierarchy(loaded.scene);
      if (bones.length === 0) {
        setStatus(`Pack skeleton ${rel} contained no bones`);
        return;
      }
      editableArmature = loaded.scene;
      rigScale = 1.0;
      importedRigNative = false;
      weightPaintManager.clear();
      enterRigEditMode();
      fitCamera();
      setStatus(`Loaded ${pack.entry.label} ${rigKey} skeleton (${bones.length} bones)`);
    } catch (err) {
      setStatus(`Failed to load pack skeleton: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function tryLoadPackCatalog(baseUrl: string): Promise<void> {
    packBaseUrl = baseUrl.replace(/\/+$/, '');
    resolvedPacks = [];
    if (!packBaseUrl) return;
    try {
      resolvedPacks = await loadMotionPackCatalog(packBaseUrl);
      if (activeTab === 'animate' || activeTab === 'rig') renderSidebar();
    } catch {
      // Optional packs not installed locally — stay cleanly in zero-server mode
      resolvedPacks = [];
    }
  }

  // Compose & Export state
  let exportBoneNaming: BoneNamingStructure = BoneNamingStructure.Default;
  let exportContents: ExportContents = ExportContents.Full;
  let exportMirror = false;

  // Build scoped DOM inside container
  container.innerHTML = `
    <div class="as-ed-shell">
      <div class="as-ed-toolbar">
        <strong class="as-ed-title">Motion Universal Editor</strong>
        <button class="as-ed-btn" data-role="upload-model" title="Load GLB / GLTF model">Load GLB</button>
        <input type="file" accept=".glb,.gltf" data-role="model-file" style="display:none" />
        <button class="as-ed-btn" data-role="load-parahuman" title="Load 123-bone MPFB2 Parahuman character">Parahuman</button>
        <button class="as-ed-btn" data-role="load-mannequin" title="Load built-in zero-server mannequin">Mannequin</button>
        <span data-role="parahuman-surface-bar" style="display:none;align-items:center;gap:4px">
          <button class="as-ed-btn" data-surface="styled" title="Styled Parahuman mesh">Styled</button>
          <button class="as-ed-btn" data-surface="mannequin" title="Matte artist mannequin surface">Mannequin</button>
          <button class="as-ed-btn" data-surface="stick" title="Minimal stick figure armature">Stick</button>
          <button class="as-ed-btn" data-role="para-headless" title="Hide head & neck skin regions for first-person animation preview">Headless</button>
          <button class="as-ed-btn" data-role="para-fps-cam" title="Snap camera to eye-anchor for FPS clip framing (enables Headless)">FPS Cam</button>
        </span>
        <button class="as-ed-btn active" data-role="toggle-skeleton">Skeleton</button>
        <button class="as-ed-btn" data-role="toggle-wireframe">Wireframe</button>
        <button class="as-ed-btn" data-role="toggle-heatmap">Weights</button>
        <button class="as-ed-btn" data-role="fit">Fit</button>
        <span class="as-ed-spacer"></span>
        <span class="as-ed-meta" data-role="meta-status">Ready</span>
      </div>
      <div class="as-ed-body">
        <div style="display:flex;flex-direction:column;min-height:0;min-width:0;">
          <div class="as-ed-viewport" data-role="viewport">
            <div class="as-ed-status" data-role="overlay-status" style="display:none"></div>
          </div>
          <div class="as-motion-player" data-role="player-bar">
            <button class="as-ed-btn" data-role="play-pause">Pause</button>
            <input type="range" min="0" max="1" step="0.005" value="0" data-role="scrubber" />
            <span data-role="time-label" style="min-width:74px;text-align:right;color:#94a3b8">0.00 / 0.00s</span>
            <select class="as-ed-select" data-role="speed-select" title="Playback speed">
              <option value="0.25">0.25x</option>
              <option value="0.5">0.5x</option>
              <option value="1" selected>1x</option>
              <option value="1.5">1.5x</option>
              <option value="2">2x</option>
            </select>
            <label class="as-ed-inline" title="Mirror active clip left/right">
              <input type="checkbox" data-role="mirror-play" /> Mirror
            </label>
            <select class="as-ed-select" data-role="root-motion" title="Root motion: travel as authored, in place (keep vertical bob), or fully pinned. Applies to playback and GLB export.">
              <option value="on">Root Motion: On</option>
              <option value="in-place" selected>Root Motion: In Place</option>
              <option value="pinned">Root Motion: Pinned</option>
            </select>
          </div>
        </div>
        <aside class="as-ed-sidebar">
          <div class="as-ed-tabs" data-role="tabs">
            <button class="as-ed-tab active" data-tab="rig">Rig &amp; Skin</button>
            <button class="as-ed-tab" data-tab="weights">Weights</button>
            <button class="as-ed-tab" data-tab="animate">Animate</button>
            <button class="as-ed-tab" data-tab="author">Author</button>
            <button class="as-ed-tab" data-tab="fps" title="First-person 16:9 PiP/Split camera, weapon mounting, off-hand IK lock, grips, marks & FPS staging">FPS Lab</button>
            <button class="as-ed-tab" data-tab="cloth" title="Live WebGPU NeDO cloth simulation & parameter lab">Cloth Lab</button>
            <button class="as-ed-tab" data-tab="compose">Compose &amp; Export</button>
          </div>
          <div class="as-ed-controls as-motion-sidebar" data-role="sidebar-content"></div>
        </aside>
      </div>
    </div>
  `;

  const q = <T extends HTMLElement>(role: string): T =>
    container.querySelector<T>(`[data-role="${role}"]`)!;

  const viewportEl = q<HTMLDivElement>('viewport');
  const overlayStatusEl = q<HTMLDivElement>('overlay-status');
  const metaStatusEl = q<HTMLSpanElement>('meta-status');
  const sidebarEl = q<HTMLDivElement>('sidebar-content');
  const tabsEl = q<HTMLDivElement>('tabs');
  const modelFileInput = q<HTMLInputElement>('model-file');
  const playPauseBtn = q<HTMLButtonElement>('play-pause');
  const scrubberEl = q<HTMLInputElement>('scrubber');
  const timeLabelEl = q<HTMLSpanElement>('time-label');
  const speedSelectEl = q<HTMLSelectElement>('speed-select');
  const mirrorPlayEl = q<HTMLInputElement>('mirror-play');
  const rootMotionEl = q<HTMLSelectElement>('root-motion');
  const toggleSkeletonBtn = q<HTMLButtonElement>('toggle-skeleton');
  const toggleWireframeBtn = q<HTMLButtonElement>('toggle-wireframe');
  const toggleHeatmapBtn = q<HTMLButtonElement>('toggle-heatmap');
  const parahumanSurfaceBar = q<HTMLSpanElement>('parahuman-surface-bar');
  const loadParahumanBtn = q<HTMLButtonElement>('load-parahuman');

  // Three.js scene setup (strictly container-scoped)
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#101520');

  const camera = new THREE.PerspectiveCamera(42, 1, 0.02, 200);
  camera.position.set(0.35, 1.2, 3.2);

  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.display = 'block';

  const clothLab = new MotionClothLab({
    scene,
    renderer,
    getSkinnedMeshes: () => skinnedMeshes,
    getActiveSkeleton: () => activeSkeleton,
    onStatus: (msg, busy) => setStatus(msg, busy),
  });
  clothLab.setOnUpdate(() => {
    if (activeTab === 'cloth') renderSidebar();
  });
  viewportEl.appendChild(renderer.domElement);

  const orbit = new OrbitControls(camera, renderer.domElement);
  orbit.enableDamping = true;
  orbit.target.set(0, 0.9, 0);
  orbit.update();

  const gizmo = new TransformControls(camera, renderer.domElement);
  gizmo.size = 0.65;
  scene.add(gizmo.getHelper());

  // Lighting & floor grid
  scene.add(new THREE.HemisphereLight(0xf1f5f9, 0x1e293b, 1.35));
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.5);
  keyLight.position.set(2.5, 4.5, 3.2);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.65);
  rimLight.position.set(-2.5, 2.2, -3.0);
  scene.add(rimLight);
  const floorGrid = new THREE.GridHelper(6, 24, 0x334155, 0x1e293b);
  scene.add(floorGrid);

  // Scene groups
  const modelGroup = new THREE.Group();
  const rigGroup = new THREE.Group();
  const skinnedGroup = new THREE.Group();
  const heatmapGroup = new THREE.Group();
  const headPlaneHelper = new THREE.Mesh(
    new THREE.PlaneGeometry(1.0, 1.0),
    new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.16,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  headPlaneHelper.rotation.x = -Math.PI / 2;
  headPlaneHelper.visible = false;

  scene.add(modelGroup, rigGroup, skinnedGroup, heatmapGroup, headPlaneHelper);

  let skeletonHelper: CustomSkeletonHelper | null = null;
  const camListeners = new Set<(state: CameraState) => void>();

  function getCameraState(): CameraState {
    const off = camera.position.clone().sub(orbit.target);
    const dist = Math.max(0.1, off.length());
    return {
      azimuthDeg: THREE.MathUtils.radToDeg(Math.atan2(off.x, off.z)),
      pitchDeg: THREE.MathUtils.radToDeg(Math.asin(Math.max(-1, Math.min(1, off.y / dist)))),
      distance: dist,
      target: [orbit.target.x, orbit.target.y, orbit.target.z],
      projection: 'perspective',
    };
  }

  orbit.addEventListener('change', () => {
    const st = getCameraState();
    for (const cb of camListeners) cb(st);
  });

  function setStatus(msg: string, showOverlay = false): void {
    metaStatusEl.textContent = msg;
    if (showOverlay) {
      overlayStatusEl.textContent = msg;
      overlayStatusEl.style.display = 'flex';
    } else {
      overlayStatusEl.style.display = 'none';
    }
  }

  function getCurrentState(): MotionEditorState {
    const bones = getActiveBones();
    return {
      tab: activeTab,
      modelName,
      skeletonType,
      isSkinned,
      isParahuman: Boolean(activeParahuman),
      boneCount: bones.length,
      selectedBoneName,
      clipCount: clips.length,
      activeClipId,
      playing: isPlaying,
      lastRetargetSummary,
    };
  }

  function notifyState(): void {
    const st = getCurrentState();
    options.onStateChange?.(st);
    dispatchStudioEvent(container, 'as-motion-change', st);
  }

  function getActiveBones(): THREE.Bone[] {
    if (isSkinned && activeSkeleton) return activeSkeleton.bones;
    return editableSkeleton.bones;
  }

  function clearGroup(g: THREE.Group): void {
    while (g.children.length > 0) {
      g.remove(g.children[0]);
    }
  }

  function rebuildSkeletonHelper(): void {
    if (skeletonHelper) {
      scene.remove(skeletonHelper);
      skeletonHelper.dispose?.();
      skeletonHelper = null;
    }
    const bones = getActiveBones();
    if (bones.length === 0) return;
    skeletonHelper = new CustomSkeletonHelper(bones[0], {
      showJoints: !isSkinned,
      opacity: 0.9,
    });
    skeletonHelper.visible = showSkeleton;
    scene.add(skeletonHelper);
  }

  function applyWireframeFlag(): void {
    const applyTo = (root: THREE.Object3D) => {
      root.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) {
          if (m && 'wireframe' in m) {
            (m as THREE.MeshStandardMaterial).wireframe = wireframe;
          }
        }
      });
    };
    applyTo(modelGroup);
    applyTo(skinnedGroup);
  }

  function rebuildHeatmapMeshes(): void {
    clearGroup(heatmapGroup);
    heatmapGroup.visible = showWeightHeatmap && isSkinned;
    skinnedGroup.visible = isSkinned && !showWeightHeatmap;

    if (!showWeightHeatmap || !isSkinned || !activeSkeleton) return;

    const boneIdx = heatmapSingleBone
      ? activeSkeleton.bones.findIndex((b) => b.name === selectedBoneName)
      : -1;

    skinnedMeshes.forEach((sm, idx) => {
      const si = sm.geometry.attributes.skinIndex;
      const sw = sm.geometry.attributes.skinWeight;
      if (!si || !sw) return;
      const preview = createWeightPaintedPreviewMesh(
        sm.geometry,
        si.array as ArrayLike<number>,
        sw.array as ArrayLike<number>,
        boneIdx,
      );
      preview.userData.geometry_index = idx;
      heatmapGroup.add(preview);
    });
  }

  function selectBone(name: string): void {
    selectedBoneName = name;
    const bones = getActiveBones();
    const bone = bones.find((b) => b.name === name) ?? null;

    if (!isSkinned && activeTab === 'rig' && bone) {
      gizmo.attach(bone);
      gizmo.setMode(transformMode);
      gizmo.getHelper().visible = true;
    } else {
      gizmo.detach();
      gizmo.getHelper().visible = false;
    }

    if (showWeightHeatmap && isSkinned) {
      rebuildHeatmapMeshes();
    }
    notifyState();
  }

  function restoreTargetRestPose(): void {
    if (!activeSkeleton || targetRestTransforms.length !== activeSkeleton.bones.length) return;
    for (let i = 0; i < activeSkeleton.bones.length; i++) {
      const b = activeSkeleton.bones[i];
      const rt = targetRestTransforms[i];
      b.position.copy(rt.position);
      b.quaternion.copy(rt.quaternion);
      b.scale.copy(rt.scale);
    }
    activeArmature?.updateMatrixWorld(true);
    if (activeParahuman?.skeleton.mpfbRig) {
      applyTwistAndHelperSolve(activeParahuman.skeleton.mpfbRig);
    }
  }

  function syncParahumanToolbar(): void {
    const isPara = activeParahuman !== null;
    loadParahumanBtn.classList.toggle('active', isPara);
    parahumanSurfaceBar.style.display = isPara ? 'inline-flex' : 'none';
    parahumanSurfaceBar.querySelectorAll<HTMLButtonElement>('[data-surface]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.surface === parahumanSurfaceMode);
    });
    parahumanSurfaceBar.querySelector<HTMLButtonElement>('[data-role="para-headless"]')?.classList.toggle('active', parahumanHeadless);
    parahumanSurfaceBar.querySelector<HTMLButtonElement>('[data-role="para-fps-cam"]')?.classList.toggle('active', fpsCamActive);
  }

  function setMotionHeadless(enabled: boolean): void {
    parahumanHeadless = Boolean(enabled);
    if (activeParahuman) {
      activeParahuman.setHeadless(parahumanHeadless);
    }
    syncParahumanToolbar();
  }

  function setMotionFpsCam(enabled: boolean): void {
    fpsCamActive = Boolean(enabled);
    if (fpsCamActive && activeParahuman) {
      setMotionHeadless(true);
      fpsLab.setViewportMode(fpsLab.viewportMode === 'off' ? 'pip' : fpsLab.viewportMode);
    } else {
      fpsCamActive = false;
      fpsLab.setViewportMode('off');
    }
    syncParahumanToolbar();
  }

  function disposeActiveParahuman(): void {
    clothLab.stop();
    fpsLab.detachProp();
    activePainter?.dispose();
    activePainter = undefined;
    if (activeParahuman) {
      activeParahuman.root.removeFromParent();
      activeParahuman.dispose();
      activeParahuman = null;
      syncParahumanToolbar();
    }
  }

  function collectSkinnedMeshesFromRoot(root: THREE.Object3D): THREE.SkinnedMesh[] {
    const out: THREE.SkinnedMesh[] = [];
    root.traverse((obj) => {
      const sm = obj as THREE.SkinnedMesh;
      if (sm.isSkinnedMesh) {
        sm.userData.geometry_index = out.length;
        out.push(sm);
      }
    });
    return out;
  }

  function applyRootMotionMode(clip: THREE.AnimationClip, cacheKey?: string): THREE.AnimationClip {
    if (rootMotionMode === 'on' || !activeSkeleton) return clip;
    const key = cacheKey ? `${activeSkeleton.uuid}|${cacheKey}|${rootMotionMode}` : '';
    const hit = key ? rootMotionCache.get(key) : undefined;
    if (hit) return hit;
    const stripped = stripRootMotion(clip, activeSkeleton, {
      mode: rootMotionMode,
      fps: 30,
      restTransforms: targetRestTransforms,
    });
    if (key) rootMotionCache.set(key, stripped);
    return stripped;
  }

  function buildPlaybackClip(entry: MotionClipEntry): THREE.AnimationClip {
    const base = mirrorPlayback ? AnimationUtility.create_mirrored_clip(entry.clip) : entry.clip;
    return applyRootMotionMode(base, `${entry.id}|${mirrorPlayback ? 'm' : 'n'}`);
  }

  function stopPlayback(): void {
    if (activeAction) {
      activeAction.stop();
      activeAction = null;
    }
    if (mixer) {
      mixer.stopAllAction();
    }
  }

  function playActiveClip(): void {
    stopPlayback();
    const arms = editedArms();
    if (arms) {
      arms.playbackRate = playbackSpeed;
      arms.seek(0);
      arms.setPlaying(isPlaying);
      showArmsTime(arms);
      return;
    }
    if (!isSkinned || skinnedMeshes.length === 0) return;
    // Always restore clean rest pose first so bones not keyed by the new clip don't stay stuck
    restoreTargetRestPose();

    const entry = clips.find((c) => c.id === activeClipId);
    if (!entry) return;

    // Bind mixer to the armature/scene root (not just skinnedMeshes[0]) so native rigged GLBs & Parahuman animate!
    const rootObj = activeArmature ?? skinnedMeshes[0];
    mixer = new THREE.AnimationMixer(rootObj);
    const clipToPlay = buildPlaybackClip(entry);
    activeAction = mixer.clipAction(clipToPlay);
    activeAction.reset();
    activeAction.play();
    mixer.timeScale = isPlaying ? playbackSpeed : 0;
    mixer.update(0);
    if (activeParahuman?.skeleton.mpfbRig) {
      applyTwistAndHelperSolve(activeParahuman.skeleton.mpfbRig);
    }
    scrubberEl.max = String(Math.max(0.01, clipToPlay.duration));
    scrubberEl.value = '0';
    playPauseBtn.textContent = isPlaying ? 'Pause' : 'Play';
  }

  function showArmsTime(arms: ArmsSpecSession): void {
    const length = arms.peekSpec().duration;
    scrubberEl.max = String(Math.max(0.01, length));
    scrubberEl.value = String(arms.getCurrentTime());
    timeLabelEl.textContent = `${arms.getCurrentTime().toFixed(2)} / ${length.toFixed(2)}s`;
    if (isPlaying !== arms.isPlaying()) {
      isPlaying = arms.isPlaying();
      notifyState();
    }
    playPauseBtn.textContent = isPlaying ? 'Pause' : 'Play';
  }

  /** Takes the clips of a model saved again with others of the same names, and answers one of them. */
  async function reloadClips(url: string, name: string): Promise<THREE.AnimationClip> {
    const loaded = await loadGlbAsset(url);
    const fresh = new Map(loaded.animations.map((c) => [c.name, c]));
    const wanted = fresh.get(name);
    if (!wanted) throw new Error(`${url} has no clip ${name}`);
    for (const entry of clips) {
      const clip = entry.source === 'model' ? fresh.get(entry.name) : undefined;
      if (clip) entry.clip = clip;
    }
    rootMotionCache.clear();
    return wanted;
  }

  function enterRigEditMode(): void {
    clothLab.stop();
    stopPlayback();
    disposeActiveParahuman();
    isSkinned = false;
    activeSkeleton = null;
    activeArmature = null;
    targetRestTransforms = [];
    skinnedMeshes = [];
    showWeightHeatmap = false;
    toggleHeatmapBtn.classList.remove('active');

    clearGroup(modelGroup);
    clearGroup(rigGroup);
    clearGroup(skinnedGroup);
    clearGroup(heatmapGroup);

    modelGroup.add(sourceModelRoot);
    rigGroup.add(editableArmature);
    modelGroup.visible = true;
    rigGroup.visible = true;
    skinnedGroup.visible = false;
    heatmapGroup.visible = false;

    const bones = Utility.bone_list_from_hierarchy(editableArmature.children[0] ?? editableArmature);
    editableSkeleton = new THREE.Skeleton(bones);
    undoRedo.set_skeleton(editableSkeleton);
    undoRedo.clear_history();

    rebuildSkeletonHelper();
    applyWireframeFlag();

    if (!selectedBoneName || !bones.some((b) => b.name === selectedBoneName)) {
      selectedBoneName = bones.find((b) => b.name === 'pelvis' || b.name === 'hips')?.name ?? bones[0]?.name ?? '';
    }
    selectBone(selectedBoneName);
    setStatus(`Rig edit: ${modelName} (${bones.length} bones)`);
    renderSidebar();
    notifyState();
  }

  function runAutoSkin(): void {
    try {
      setStatus('Auto-skinning mesh...', true);
      gizmo.detach();
      gizmo.getHelper().visible = false;

      const sourceMeshes = extractSkinningSourceMeshes(sourceModelRoot);
      if (sourceMeshes.length === 0) {
        setStatus('No mesh geometry found to skin');
        return;
      }

      const result = autoSkinMeshes(sourceMeshes, editableArmature, {
        skeletonType,
        headWeightCorrection: skeletonType === SkeletonType.Human && headWeightCorrection,
        headPlaneHeight,
        weightPaintManager: weightPaintManager.has_overrides() ? weightPaintManager : null,
      });

      skinnedMeshes = result.skinnedMeshes;
      skinnedMeshes.forEach((sm, idx) => {
        sm.userData.geometry_index = idx;
      });
      activeSkeleton = result.skeleton;
      // Note: skinnedMeshes[0] owns bones[0] after autoSkinMeshes()
      activeArmature = skinnedMeshes[0];
      targetRestTransforms = RetargetUtils.capture_bone_rest_transforms(activeSkeleton);
      isSkinned = true;
      importedRigNative = false;

      clearGroup(skinnedGroup);
      for (const sm of skinnedMeshes) {
        skinnedGroup.add(sm);
      }

      modelGroup.visible = false;
      rigGroup.visible = false;
      skinnedGroup.visible = true;
      headPlaneHelper.visible = false;

      rebuildSkeletonHelper();
      applyWireframeFlag();
      if (showWeightHeatmap) rebuildHeatmapMeshes();

      if (activeTab === 'rig') {
        activeTab = 'animate';
        syncTabButtons();
      }

      playActiveClip();
      setStatus(`Skinned ${modelName} (${activeSkeleton.bones.length} bones, ${clips.length} clips)`);
      renderSidebar();
      notifyState();
    } catch (err) {
      setStatus(`Auto-skin failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function normalizeModelToFloor(): void {
    sourceModelRoot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(sourceModelRoot);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const height = Math.max(0.001, size.y);
    if (height > 3.5 || height < 0.25) {
      const targetHeight = 1.72;
      const s = targetHeight / height;
      sourceModelRoot.scale.multiplyScalar(s);
      sourceModelRoot.updateMatrixWorld(true);
    }
    const box2 = new THREE.Box3().setFromObject(sourceModelRoot);
    const center = box2.getCenter(new THREE.Vector3());
    sourceModelRoot.position.x -= center.x;
    sourceModelRoot.position.z -= center.z;
    sourceModelRoot.position.y -= box2.min.y;
    sourceModelRoot.updateMatrixWorld(true);
  }

  async function loadModel(source: string | ArrayBuffer, name = 'ImportedModel'): Promise<void> {
    setStatus(`Loading ${name}...`, true);
    try {
      const loaded = await loadGlbAsset(source);
      modelName = name.replace(/\.[^.]+$/, '');
      weightPaintManager.clear();

      // Check if model already carries a skeleton + skinned meshes
      if (loaded.skinnedMeshes.length > 0 && loaded.skeletons.length > 0) {
        clothLab.stop();
        stopPlayback();
        disposeActiveParahuman();
        sourceModelRoot = ModelCleanupUtility.strip_out_all_unecessary_model_data(loaded.scene, modelName, false);
        normalizeModelToFloor();

        // Preserve live rigged hierarchy directly in skinned mode!
        loaded.scene.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(loaded.scene);
        if (!box.isEmpty()) {
          const size = box.getSize(new THREE.Vector3());
          if (size.y > 4 || size.y < 0.2) {
            loaded.scene.scale.multiplyScalar(1.72 / Math.max(0.001, size.y));
            loaded.scene.updateMatrixWorld(true);
          }
          const b2 = new THREE.Box3().setFromObject(loaded.scene);
          const c2 = b2.getCenter(new THREE.Vector3());
          loaded.scene.position.x -= c2.x;
          loaded.scene.position.z -= c2.z;
          loaded.scene.position.y -= b2.min.y;
          loaded.scene.updateMatrixWorld(true);
        }

        skinnedMeshes = loaded.skinnedMeshes;
        skinnedMeshes.forEach((sm, idx) => {
          sm.userData.geometry_index = idx;
        });
        activeSkeleton = loaded.skeletons[0];
        activeArmature = loaded.scene;
        targetRestTransforms = RetargetUtils.capture_bone_rest_transforms(activeSkeleton);
        isSkinned = true;
        importedRigNative = true;

        clearGroup(modelGroup);
        clearGroup(rigGroup);
        clearGroup(skinnedGroup);
        clearGroup(heatmapGroup);
        skinnedGroup.add(loaded.scene);
        modelGroup.visible = false;
        rigGroup.visible = false;
        skinnedGroup.visible = true;

        // Add any animations embedded in the GLB
        if (loaded.animations.length > 0) {
          const added = loaded.animations.map((clip) => ({
            id: makeClipId(),
            name: clip.name || 'Embedded_Clip',
            clip,
            source: 'model' as const,
            selectedForExport: true,
          }));
          clips = [...added, ...clips.filter((c) => c.source === 'builtin')];
          activeClipId = added[0].id;
        } else {
          // Leave clip list clean until a real Motion Pack or authored Motion Builder spec is applied
          // (no wonky procedural placeholder clips).
          clips = [];
          activeClipId = '';
          lastBoneMappingEntries = [];
          lastRetargetSummary = 'No embedded clips — pick a real clip from Motion Packs or Author';
        }

        selectedBoneName = activeSkeleton.bones[0]?.name ?? '';
        rebuildSkeletonHelper();
        applyWireframeFlag();
        activeTab = 'animate';
        syncTabButtons();
        playActiveClip();
        fpsLab.syncMountedProp();
        fitCamera();
        setStatus(`Loaded rigged ${modelName} (${activeSkeleton.bones.length} bones, ${clips.length} clips)`);
        renderSidebar();
        notifyState();
        return;
      }

      // Unskinned mesh: normalize & enter Rig & Auto-Skin workflow
      sourceModelRoot = ModelCleanupUtility.strip_out_all_unecessary_model_data(loaded.scene, modelName, false);
      normalizeModelToFloor();
      editableArmature = buildRigTemplateArmature(skeletonType);
      rigScale = 1.0;
      importedRigNative = false;
      activeTab = 'rig';
      syncTabButtons();
      enterRigEditMode();
      fitCamera();
      setStatus(`Loaded unskinned ${modelName} — align skeleton & click Auto-Skin`);
    } catch (err) {
      setStatus(`Failed to load model: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function loadParahuman(
    presetId: string = parahumanPresetId,
    surfaceMode: SurfaceMode = parahumanSurfaceMode,
  ): Promise<void> {
    setStatus(`Loading Parahuman (${presetId} · ${surfaceMode})...`, true);
    try {
      if (!isMpfbPackLoaded('mesh') || !isMpfbPackLoaded('skeleton')) {
        if (!parahumanPacksUrl) {
          setStatus('Parahuman packs URL not configured (pass parahuman-packs-url attribute)');
          return;
        }
        await initMpfbPacksFromUrl(parahumanPacksUrl);
      }
      if (parahumanPacksUrl && !hasBodyKernel('gnm')) await initGnmPackFromUrl(parahumanPacksUrl).catch(() => null);

      stopPlayback();
      clothLab.stop();
      authorPanel.dispose();
      disposeActiveParahuman();
      weightPaintManager.clear();

      parahumanPresetId = presetId;
      parahumanSurfaceMode = surfaceMode;

      const human = createHuman({
        params: { ...presetParams(presetId), 'frame.basis': preferredBodyBasis() },
        surfaceMode,
        quality: 'medium',
        headless: parahumanHeadless,
        previewWear: true,
      });
      human.root.updateMatrixWorld(true);

      activeParahuman = human;
      modelName = `Parahuman_${presetId}`;
      activeArmature = human.root;
      activeSkeleton = human.skeleton.skeleton;
      targetRestTransforms = RetargetUtils.capture_bone_rest_transforms(activeSkeleton);
      skinnedMeshes = collectSkinnedMeshesFromRoot(human.root);
      isSkinned = true;
      importedRigNative = true;

      clearGroup(modelGroup);
      clearGroup(rigGroup);
      clearGroup(skinnedGroup);
      clearGroup(heatmapGroup);
      skinnedGroup.add(human.root);
      modelGroup.visible = false;
      rigGroup.visible = false;
      skinnedGroup.visible = true;
      showWeightHeatmap = false;
      toggleHeatmapBtn.classList.remove('active');
      headPlaneHelper.visible = false;
      gizmo.detach();
      gizmo.getHelper().visible = false;

      // Bake the canonical authored range-limited clips directly onto Parahuman's 123-bone MPFB2 skeleton
      // (no retargeted procedural mannequin clips; every built-in clip opens natively in Author via Edit)
      const builtinAuthored = buildBuiltinParahumanClips(human);
      const authoredList: MotionClipEntry[] = builtinAuthored.map(({ spec, clip }) => ({
        id: makeClipId(),
        name: spec.name ?? clip.name,
        clip,
        source: 'builtin',
        selectedForExport: true,
        motionSpec: spec,
      }));
      lastBoneMappingEntries = [];
      lastRetargetSummary = `Native Parahuman authored clips (${authoredList.length} clips, 123-bone MPFB2)`;
      if (authoredList.length > 0) {
        clips = authoredList;
        activeClipId = authoredList[0].id;
      }

      selectedBoneName = activeSkeleton.bones.find((b) => b.name === 'pelvis')?.name ?? activeSkeleton.bones[0]?.name ?? '';
      authorPanel.resetRigRef();
      syncParahumanToolbar();
      rebuildSkeletonHelper();
      applyWireframeFlag();
      if (activeTab !== 'author') {
        activeTab = 'animate';
        syncTabButtons();
        playActiveClip();
      } else {
        stopPlayback();
        authorPanel.syncRig();
      }
      fitCamera();
      setStatus(`Loaded Parahuman ${presetId} (${surfaceMode}, ${activeSkeleton.bones.length} MPFB2 bones)`);
      renderSidebar();
      notifyState();
    } catch (err) {
      setStatus(`Failed to load Parahuman: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function loadParahumanRecipe(recipe: ParahumanRecipeInput, label?: string, overlays?: RecipeOverlays): Promise<void> {
    const title = label || recipe.preset || 'Parahuman Recipe';
    setStatus(`Loading textured Parahuman recipe "${title}"...`, true);
    try {
      if (!isMpfbPackLoaded('mesh') || !isMpfbPackLoaded('skeleton')) {
        if (!parahumanPacksUrl) {
          setStatus('Parahuman packs URL not configured (pass parahuman-packs-url attribute)');
          return;
        }
        await initMpfbPacksFromUrl(parahumanPacksUrl);
      }

      stopPlayback();
      clothLab.stop();
      authorPanel.dispose();
      disposeActiveParahuman();
      weightPaintManager.clear();

      parahumanPresetId = recipe.preset || parahumanPresetId;
      parahumanSurfaceMode = recipe.surface ?? 'styled';
      if (recipe.headless !== undefined) parahumanHeadless = Boolean(recipe.headless);

      const built = await buildParahumanFromRecipe(recipe, {
        packsUrl: parahumanPacksUrl,
        overlays,
        surfaceMode: parahumanSurfaceMode,
        quality: recipe.quality ?? 'medium',
        headless: parahumanHeadless,
        wardrobeUrl: parahumanDataUrl ? `${parahumanDataUrl}/wardrobe` : undefined,
        garmentsUrl: parahumanDataUrl ? `${parahumanDataUrl}/garments` : undefined,
        facesUrl: parahumanDataUrl ? `${parahumanDataUrl}/faces` : undefined,
      });
      const human = built.human;
      human.setPreviewWear(true);

      activeParahuman = human;
      activePainter = built.painter;
      modelName = title;
      activeArmature = human.root;
      activeSkeleton = human.skeleton.skeleton;
      targetRestTransforms = RetargetUtils.capture_bone_rest_transforms(activeSkeleton);
      skinnedMeshes = collectSkinnedMeshesFromRoot(human.root);
      isSkinned = true;
      importedRigNative = true;

      clearGroup(modelGroup);
      clearGroup(rigGroup);
      clearGroup(skinnedGroup);
      clearGroup(heatmapGroup);
      skinnedGroup.add(human.root);
      modelGroup.visible = false;
      rigGroup.visible = false;
      skinnedGroup.visible = true;
      showWeightHeatmap = false;
      toggleHeatmapBtn.classList.remove('active');
      headPlaneHelper.visible = false;
      gizmo.detach();
      gizmo.getHelper().visible = false;

      const builtinAuthored = buildBuiltinParahumanClips(human);
      const authoredList: MotionClipEntry[] = builtinAuthored.map(({ spec, clip }) => ({
        id: makeClipId(),
        name: spec.name ?? clip.name,
        clip,
        source: 'builtin',
        selectedForExport: true,
        motionSpec: spec,
      }));
      if (authoredList.length > 0) {
        clips = authoredList;
        activeClipId = authoredList[0].id;
      }
      lastBoneMappingEntries = [];
      lastRetargetSummary = `Recipe "${title}" (${built.appliedWardrobe.length} wardrobe, ${built.appliedTextures.length} textures)`;

      selectedBoneName = activeSkeleton.bones.find((b) => b.name === 'pelvis')?.name ?? activeSkeleton.bones[0]?.name ?? '';
      authorPanel.resetRigRef();
      fpsLab.syncMountedProp();
      syncParahumanToolbar();
      rebuildSkeletonHelper();
      applyWireframeFlag();
      if (activeTab !== 'author' && activeTab !== 'fps') {
        activeTab = 'animate';
        syncTabButtons();
      }
      if (activeTab === 'author' || activeTab === 'fps') {
        stopPlayback();
        authorPanel.syncRig();
      } else {
        playActiveClip();
      }
      fitCamera();
      setStatus(
        `Loaded recipe "${title}" (${built.appliedWardrobe.length} wardrobe, ${built.appliedTextures.length} textures)${built.warnings.length ? ` · ${built.warnings.length} warning(s)` : ''}`,
      );
      renderSidebar();
      notifyState();
    } catch (err) {
      setStatus(`Recipe load failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function setParahumanSurfaceMode(mode: SurfaceMode): void {
    parahumanSurfaceMode = mode;
    if (!activeParahuman) return;
    const savedTime = activeAction?.time ?? 0;
    const wasPlaying = isPlaying;

    // Reset to rest pose briefly during surface rebuild so bind geometry stays pristine
    clothLab.stop();
    stopPlayback();
    restoreTargetRestPose();
    activeParahuman.setSurfaceMode(mode);
    activeParahuman.root.updateMatrixWorld(true);
    skinnedMeshes = collectSkinnedMeshesFromRoot(activeParahuman.root);

    applyWireframeFlag();
    if (showWeightHeatmap) rebuildHeatmapMeshes();
    syncParahumanToolbar();
    authorPanel.resetRigRef();

    if (activeTab === 'author') {
      authorPanel.syncRig();
    } else {
      // Resume playback at the exact same timestamp!
      playActiveClip();
      if (mixer && activeAction) {
        activeAction.time = savedTime;
        mixer.update(0);
        if (activeParahuman.skeleton.mpfbRig) {
          applyTwistAndHelperSolve(activeParahuman.skeleton.mpfbRig);
        }
        isPlaying = wasPlaying;
        mixer.timeScale = isPlaying ? playbackSpeed : 0;
        playPauseBtn.textContent = isPlaying ? 'Pause' : 'Play';
      }
    }
    setStatus(`Parahuman surface: ${mode} (${parahumanPresetId})`);
    renderSidebar();
  }

  async function importClips(
    source: string | ArrayBuffer,
    label = 'Imported',
    onlyClipName?: string,
  ): Promise<number> {
    setStatus(`Importing ${onlyClipName || label}...`, true);
    try {
      const loaded = typeof source === 'string' ? await loadCachedGlb(source) : await loadGlbAsset(source);
      if (loaded.animations.length === 0) {
        setStatus(`No animation clips found in ${label}`);
        return 0;
      }

      if (!isSkinned) {
        runAutoSkin();
      }

      const targetSkel = isSkinned && activeSkeleton ? activeSkeleton : editableSkeleton;
      const targetArm = isSkinned && activeArmature ? activeArmature : editableArmature;

      // Build source skeleton from imported GLB if available
      let srcSkeleton: THREE.Skeleton | null = loaded.skeletons[0] ?? null;
      if (!srcSkeleton) {
        const srcBones = Utility.bone_list_from_hierarchy(loaded.scene);
        if (srcBones.length > 0) {
          srcSkeleton = new THREE.Skeleton(srcBones);
        }
      }

      const sourceClips = onlyClipName
        ? loaded.animations.filter((c) => c.name === onlyClipName)
        : loaded.animations;
      const clipsToImport = sourceClips.length > 0 ? sourceClips : [loaded.animations[0]];

      const added: MotionClipEntry[] = [];
      for (const rawClip of clipsToImport) {
        const displayName =
          onlyClipName
            ? label
            : rawClip.name && rawClip.name !== 'Animation' && !rawClip.name.includes('|')
              ? rawClip.name
              : label;
        if (srcSkeleton) {
          const srcRestTransforms = RetargetUtils.capture_bone_rest_transforms(srcSkeleton);
          const res = retargetClipBetweenSkeletons(
            rawClip,
            loaded.scene,
            srcSkeleton,
            targetArm,
            targetSkel,
            {
              fps: 30,
              clipName: displayName,
              sourceRestTransforms: srcRestTransforms,
              targetRestTransforms: targetRestTransforms.length === targetSkel.bones.length ? targetRestTransforms : undefined,
              rootCorrectionXDegrees: rootCorrectionXDeg,
            },
          );
          lastBoneMappingEntries = Array.from(res.boneMapping.entries());
          lastRetargetSummary = `${res.mappingType} (${res.boneMapping.size} bones${res.usedSwingTwist ? ', swing-twist' : ', 1:1 native'})`;
          added.push({
            id: makeClipId(),
            name: res.clip.name,
            clip: res.clip,
            source: res.usedSwingTwist ? 'retargeted' : 'model',
            selectedForExport: true,
          });
        } else {
          added.push({
            id: makeClipId(),
            name: displayName,
            clip: rawClip.clone(),
            source: 'model',
            selectedForExport: true,
          });
        }
      }

      clips = [...added, ...clips];
      activeClipId = added[0].id;
      if (isSkinned) playActiveClip();
      setStatus(`Loaded "${added[0].name}" — ${lastRetargetSummary}`);
      renderSidebar();
      notifyState();
      return added.length;
    } catch (err) {
      setStatus(`Clip import failed: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    }
  }

  function fitCamera(): void {
    if (fpsCamActive) {
      fpsCamActive = false;
      camera.fov = 42;
      camera.near = 0.02;
      camera.updateProjectionMatrix();
      syncParahumanToolbar();
    }
    const targetObj = isSkinned ? skinnedGroup : modelGroup;
    const box = new THREE.Box3().setFromObject(targetObj);
    if (box.isEmpty()) {
      orbit.target.set(0, 0.9, 0);
      camera.position.set(0.35, 1.2, 3.2);
      orbit.update();
      return;
    }
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 0.6);
    const dist = (maxDim / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5)))) * 1.55;
    orbit.target.copy(center);
    camera.position.set(center.x + dist * 0.14, center.y + dist * 0.12, center.z + dist);
    orbit.update();
  }

  // TransformControls drag handling (mirroring + undo snapshot)
  let dragStartPos = new THREE.Vector3();
  gizmo.addEventListener('dragging-changed', (ev) => {
    const dragging = Boolean((ev as { value?: boolean }).value);
    orbit.enabled = !dragging;
    if (dragging) {
      undoRedo.store_current_state();
      if (gizmo.object) {
        dragStartPos.copy(gizmo.object.position);
      }
    }
  });

  gizmo.addEventListener('objectChange', () => {
    if (!mirrorRig || !gizmo.object || isSkinned) return;
    const bone = gizmo.object as THREE.Bone;
    const mirrorName = mirrorBoneName(bone.name);
    if (!mirrorName) return;
    const other = editableSkeleton.bones.find((b) => b.name === mirrorName);
    if (!other) return;

    if (transformMode === 'translate') {
      const worldPos = bone.getWorldPosition(new THREE.Vector3());
      worldPos.x = -worldPos.x;
      if (other.parent) {
        other.parent.worldToLocal(worldPos);
      }
      other.position.copy(worldPos);
      other.updateMatrixWorld(true);
    } else {
      other.rotation.set(bone.rotation.x, -bone.rotation.y, -bone.rotation.z);
      other.updateMatrixWorld(true);
    }
  });

  // Pointer interaction: bone picking (Rig tab) & 3D brush painting (Weights tab)
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();

  function updatePointerNdc(ev: PointerEvent): void {
    const rect = renderer.domElement.getBoundingClientRect();
    pointerNdc.x = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    pointerNdc.y = -((ev.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
  }

  function paintAtPointer(ev: PointerEvent): void {
    if (!isSkinned || !activeSkeleton || !selectedBoneName) return;
    updatePointerNdc(ev);
    weightPaintBrush.viewport_height_px = renderer.domElement.clientHeight || 500;
    raycaster.setFromCamera(pointerNdc, camera);
    const targets: THREE.Object3D[] = showWeightHeatmap ? heatmapGroup.children : skinnedMeshes;
    const hits = raycaster.intersectObjects(targets, false);
    if (hits.length === 0) {
      weightPaintBrush.reset_dab_path();
      return;
    }

    // Paint directly onto the underlying SkinnedMesh so skin weights stay authoritative
    const hit = hits[0];
    const geoIdx = typeof hit.object.userData.geometry_index === 'number' ? hit.object.userData.geometry_index : 0;
    const targetSm = skinnedMeshes[geoIdx] ?? skinnedMeshes[0];
    if (!targetSm) return;

    const syntheticHit: THREE.Intersection = {
      ...hit,
      object: targetSm,
    };
    const changed = weightPaintBrush.paint(syntheticHit, camera, selectedBoneName, activeSkeleton.bones);
    if (changed && showWeightHeatmap) {
      rebuildHeatmapMeshes();
    }
  }

  const onPointerDown = (ev: PointerEvent) => {
    if (ev.button !== 0) return;

    if (activeTab === 'weights' && isSkinned) {
      updatePointerNdc(ev);
      raycaster.setFromCamera(pointerNdc, camera);
      const targets: THREE.Object3D[] = showWeightHeatmap ? heatmapGroup.children : skinnedMeshes;
      const hits = raycaster.intersectObjects(targets, false);
      if (hits.length > 0) {
        isPaintingStroke = true;
        orbit.enabled = false;
        weightPaintBrush.begin_stroke();
        paintAtPointer(ev);
      }
      return;
    }

    if (activeTab === 'rig' && !isSkinned && !gizmo.dragging) {
      // Pick closest bone joint in screen space
      const rect = renderer.domElement.getBoundingClientRect();
      const px = ev.clientX - rect.left;
      const py = ev.clientY - rect.top;
      let bestBone: THREE.Bone | null = null;
      let bestDist = 18;
      const wp = new THREE.Vector3();
      for (const bone of editableSkeleton.bones) {
        bone.getWorldPosition(wp);
        wp.project(camera);
        if (wp.z > 1) continue;
        const sx = (wp.x * 0.5 + 0.5) * rect.width;
        const sy = (-wp.y * 0.5 + 0.5) * rect.height;
        const d = Math.hypot(sx - px, sy - py);
        if (d < bestDist) {
          bestDist = d;
          bestBone = bone;
        }
      }
      if (bestBone) {
        selectBone(bestBone.name);
        renderSidebar();
      }
    }
  };

  const onPointerMove = (ev: PointerEvent) => {
    if (!isPaintingStroke) return;
    paintAtPointer(ev);
  };

  const onPointerUp = () => {
    if (!isPaintingStroke) return;
    isPaintingStroke = false;
    orbit.enabled = true;
    weightPaintBrush.finish_stroke(skinnedMeshes);
    if (showWeightHeatmap) rebuildHeatmapMeshes();
    renderSidebar();
  };

  renderer.domElement.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);

  // Sync top tabs
  function syncTabButtons(): void {
    tabsEl.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === activeTab);
    });
  }

  function setTab(tab: MotionEditorTab): void {
    if ((activeTab === 'author' || activeTab === 'fps') && tab !== activeTab) {
      authorPanel.stop();
    }
    const leftArms = tab !== 'fps' && editedArms();
    activeTab = tab;
    syncTabButtons();
    if (leftArms) playActiveClip();

    if (tab === 'weights') {
      if (!isSkinned) {
        runAutoSkin();
        activeTab = 'weights';
        syncTabButtons();
      }
      showWeightHeatmap = true;
      toggleHeatmapBtn.classList.add('active');
      rebuildHeatmapMeshes();
      gizmo.detach();
      gizmo.getHelper().visible = false;
    } else if (tab === 'rig') {
      if (isSkinned && !importedRigNative) {
        enterRigEditMode();
      } else {
        selectBone(selectedBoneName);
      }
    } else if (tab === 'author' || (tab === 'fps' && activeParahuman)) {
      clothLab.stop();
      stopPlayback();
      gizmo.detach();
      gizmo.getHelper().visible = false;
      authorPanel.syncRig();
    } else if (tab === 'fps') {
      clothLab.stop();
      gizmo.detach();
      gizmo.getHelper().visible = false;
      if ((!activeAction || editedArms()) && clips.length > 0) {
        playActiveClip();
      }
    } else if (tab === 'cloth') {
      gizmo.detach();
      gizmo.getHelper().visible = false;
      void clothLab.ensureProbed();
    } else {
      gizmo.detach();
      gizmo.getHelper().visible = false;
    }

    headPlaneHelper.visible = tab === 'rig' && !isSkinned && skeletonType === SkeletonType.Human && headWeightCorrection;
    headPlaneHelper.position.y = headPlaneHeight;
    renderSidebar();
    notifyState();
  }

  tabsEl.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-tab]');
    if (!btn?.dataset.tab) return;
    setTab(btn.dataset.tab as MotionEditorTab);
  });

  // Top toolbar bindings
  q<HTMLButtonElement>('upload-model').onclick = () => modelFileInput.click();
  modelFileInput.onchange = async () => {
    const file = modelFileInput.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    await loadModel(buf, file.name);
    modelFileInput.value = '';
  };

  loadParahumanBtn.onclick = () => {
    void loadParahuman(parahumanPresetId, parahumanSurfaceMode);
  };

  parahumanSurfaceBar.querySelectorAll<HTMLButtonElement>('[data-surface]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.surface as SurfaceMode | undefined;
      if (m) setParahumanSurfaceMode(m);
    });
  });
  parahumanSurfaceBar.querySelector<HTMLButtonElement>('[data-role="para-headless"]')?.addEventListener('click', () => {
    setMotionHeadless(!parahumanHeadless);
  });
  parahumanSurfaceBar.querySelector<HTMLButtonElement>('[data-role="para-fps-cam"]')?.addEventListener('click', () => {
    setMotionFpsCam(!fpsCamActive);
  });

  q<HTMLButtonElement>('load-mannequin').onclick = () => {
    loadProceduralMannequin();
  };

  toggleSkeletonBtn.onclick = () => {
    showSkeleton = !showSkeleton;
    toggleSkeletonBtn.classList.toggle('active', showSkeleton);
    if (skeletonHelper) skeletonHelper.visible = showSkeleton;
  };

  toggleWireframeBtn.onclick = () => {
    wireframe = !wireframe;
    toggleWireframeBtn.classList.toggle('active', wireframe);
    applyWireframeFlag();
  };

  toggleHeatmapBtn.onclick = () => {
    if (!isSkinned) {
      setStatus('Run Auto-Skin first to inspect vertex weights');
      return;
    }
    showWeightHeatmap = !showWeightHeatmap;
    toggleHeatmapBtn.classList.toggle('active', showWeightHeatmap);
    rebuildHeatmapMeshes();
  };

  q<HTMLButtonElement>('fit').onclick = () => fitCamera();

  // Player controls
  playPauseBtn.onclick = () => {
    isPlaying = !isPlaying;
    editedArms()?.setPlaying(isPlaying);
    playPauseBtn.textContent = isPlaying ? 'Pause' : 'Play';
    if (mixer) mixer.timeScale = isPlaying ? playbackSpeed : 0;
    notifyState();
  };

  scrubberEl.oninput = () => {
    const arms = editedArms();
    if (arms) {
      const t = Number(scrubberEl.value);
      fpsLab.weaponKeys.seek(t);
      showArmsTime(arms);
      return;
    }
    if (!mixer || !activeAction) return;
    const t = Number(scrubberEl.value);
    activeAction.time = t;
    mixer.update(0);
    if (activeParahuman?.skeleton.mpfbRig) {
      applyTwistAndHelperSolve(activeParahuman.skeleton.mpfbRig);
    }
    timeLabelEl.textContent = `${t.toFixed(2)} / ${activeAction.getClip().duration.toFixed(2)}s`;
  };

  speedSelectEl.onchange = () => {
    playbackSpeed = Number(speedSelectEl.value) || 1;
    const arms = editedArms();
    if (arms) arms.playbackRate = playbackSpeed;
    if (mixer && isPlaying) mixer.timeScale = playbackSpeed;
  };

  mirrorPlayEl.onchange = () => {
    mirrorPlayback = mirrorPlayEl.checked;
    playActiveClip();
  };

  rootMotionEl.onchange = () => {
    rootMotionMode = (rootMotionEl.value as RootMotionMode) || 'on';
    const t = activeAction?.time ?? 0;
    playActiveClip();
    if (mixer && activeAction) {
      activeAction.time = t;
      mixer.update(0);
      if (activeParahuman?.skeleton.mpfbRig) applyTwistAndHelperSolve(activeParahuman.skeleton.mpfbRig);
    }
    setStatus(`Root motion: ${rootMotionMode}`);
  };

  const authorPanel = new MotionAuthorPanel({
    getHuman: () => activeParahuman,
    getRenderer: () => renderer,
    getScene: () => scene,
    getActiveClip: () => {
      const entry = clips.find((c) => c.id === activeClipId) ?? clips[0];
      return entry ? { clip: entry.clip, name: entry.name } : null;
    },
    getParahumanPresetId: () => parahumanPresetId,
    loadParahuman: () => loadParahuman(parahumanPresetId, 'mannequin'),
    onAddBakedClip: (clip, name) => {
      const entry: MotionClipEntry = {
        id: makeClipId(),
        name,
        clip,
        source: 'composed',
        selectedForExport: true,
        motionSpec: authorPanel.getSpec(),
      };
      clips.push(entry);
      activeClipId = entry.id;
      notifyState();
    },
    onSaveProject: (payload: MotionAuthorSavePayload) => {
      const ev = new CustomEvent<MotionAuthorSavePayload>('as-motion-save', {
        detail: payload,
        bubbles: true,
        cancelable: true,
      });
      const handled = !container.dispatchEvent(ev);
      if (!handled) {
        // Zero-server fallback: download the spec JSON directly.
        const blob = new Blob([JSON.stringify(payload.spec, null, 2) + '\n'], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${payload.id}.motion.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    },
    setStatus,
    onEditWeaponLayer: (index) => {
      setTab('fps');
      fpsLab.weaponKeys.selectLayer(index);
    },
  });

  const fpsLab = new MotionFpsLab({
    viewportEl,
    getHuman: () => activeParahuman,
    getActiveModelRoot: () => activeArmature ?? (activeParahuman ? activeParahuman.root : null),
    getActiveSkeleton: () => activeSkeleton ?? (activeParahuman ? activeParahuman.skeleton.skeleton : null),
    getControlRig: () => authorPanel.getRig(),
    getActiveSpec: () => (editedArms() ? structuredClone(editedArms()!.peekSpec()) : authorPanel.getSpec()),
    setActiveSpec: (spec) => (editedArms() ?? authorPanel).replaceSpec(spec),
    getSession: () => editedArms() ?? authorPanel,
    getCurrentTime: () => (editedArms() ?? authorPanel).getCurrentTime(),
    applyAuthorControls: (patch, keyframe) => {
      authorPanel.applyControlPatch(patch, keyframe);
    },
    getCurrentAuthorValues: () => (activeParahuman ? authorPanel.getCurrentValues() : null),
    setHeadless: setMotionHeadless,
    onStatus: setStatus,
    onRefreshUI: () => {
      fpsCamActive = fpsLab.viewportMode !== 'off';
      syncParahumanToolbar();
      if (activeTab === 'fps') renderSidebar();
    },
    onWeaponChanged: () => {
      authorPanel.reapplyCurrentPose();
    },
  });
  authorPanel.setPhaseStepper(
    (dt, spec) => fpsLab.stepPhaseWarpedTime(dt, spec),
    () => fpsLab.resetPhasePlayhead(),
  );
  authorPanel.setWeaponIkProvider({
    withMountedGrip: (spec) => fpsLab.withMountedGrip(spec),
    getOptions: () => fpsLab.getWeaponIkOptions(),
    onPartPhases: (phases) => fpsLab.applyLiveWeaponPartPhases(phases),
    onOffHandStatus: (status) => fpsLab.setLiveOffHandStatus(status),
  });
  const onFpsPickPointerDown = (ev: PointerEvent) => {
    if (ev.button !== 0 || !fpsLab.pickHandleActive) return;
    if (fpsLab.handleViewportClick(ev, camera)) {
      ev.stopImmediatePropagation();
      ev.preventDefault();
    }
  };
  renderer.domElement.addEventListener('pointerdown', onFpsPickPointerDown, true);

  // Weapon keys: drag the weapon in the first-person picture instead of orbiting the camera behind it.
  const inViewport = (ev: MouseEvent): [number, number] => {
    const r = viewportEl.getBoundingClientRect();
    return [ev.clientX - r.left, ev.clientY - r.top];
  };
  const hasKeysToEdit = () => Boolean(activeParahuman || editedArms());
  const onWeaponKeyDown = (ev: PointerEvent) => {
    if (activeTab !== 'fps' || !hasKeysToEdit() || fpsLab.pickHandleActive) return;
    if (!fpsLab.weaponKeys.pointerDown(ev, ...inViewport(ev))) return;
    ev.stopImmediatePropagation();
    ev.preventDefault();
  };
  const onWeaponKeyMove = (ev: PointerEvent) => fpsLab.weaponKeys.pointerMove(...inViewport(ev));
  const onWeaponKeyUp = () => fpsLab.weaponKeys.pointerUp();
  const onWeaponKeyWheel = (ev: WheelEvent) => {
    if (activeTab !== 'fps' || !hasKeysToEdit() || !fpsLab.weaponKeys.wheel(ev, ...inViewport(ev))) return;
    ev.stopImmediatePropagation();
    ev.preventDefault();
  };
  renderer.domElement.addEventListener('pointerdown', onWeaponKeyDown, true);
  renderer.domElement.addEventListener('wheel', onWeaponKeyWheel, { capture: true, passive: false });
  window.addEventListener('pointermove', onWeaponKeyMove);
  window.addEventListener('pointerup', onWeaponKeyUp);
  window.addEventListener('pointercancel', onWeaponKeyUp);

  const onSpecKeyDown = (ev: KeyboardEvent) => {
    if ((activeTab !== 'author' && activeTab !== 'fps') || !hasKeysToEdit() || !viewportEl.offsetParent) return;
    const el = ev.target as HTMLElement | null;
    const typing = el instanceof HTMLInputElement ? el.type !== 'range' && el.type !== 'checkbox' : /^(TEXTAREA|SELECT)$/.test(el?.tagName ?? '');
    if (typing || el?.isContentEditable) return;
    const key = ev.key.toLowerCase();
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && (key === 'z' || key === 'y')) {
      fpsLab.weaponKeys.step(key === 'y' || ev.shiftKey ? 'redo' : 'undo');
    } else if (activeTab !== 'fps' || !fpsLab.weaponKeys.handleKey(ev)) {
      return;
    }
    ev.preventDefault();
  };
  window.addEventListener('keydown', onSpecKeyDown);

  async function openClipInAuthor(entry: MotionClipEntry): Promise<void> {
    if (!activeParahuman) {
      await loadParahuman(parahumanPresetId, 'mannequin');
      if (!activeParahuman) return;
    }
    if (entry.motionSpec) {
      authorPanel.loadSpec(entry.motionSpec);
      setTab('author');
      setStatus(`Opened "${entry.name}" natively in Author tab`);
      return;
    }
    activeClipId = entry.id;
    setTab('author');
    authorPanel.convertClip(entry.clip, entry.name);
  }

  async function openPackClipInAuthor(url: string, name: string, clipName?: string): Promise<void> {
    if (!activeParahuman) {
      await loadParahuman(parahumanPresetId, 'mannequin');
      if (!activeParahuman) return;
    }
    // Try native sibling .motion.json first (e.g. Authored pack clips).
    if (/\.glb$/i.test(url)) {
      const specUrl = url.replace(/\.glb$/i, '.motion.json');
      try {
        const res = await fetch(specUrl);
        if (res.ok) {
          const parsed = (await res.json()) as MotionSpec;
          if (parsed && parsed.schema === 'motion-spec/1') {
            authorPanel.loadSpec(parsed);
            setTab('author');
            setStatus(`Opened "${parsed.name || name}" natively from .motion.json`);
            return;
          }
        }
      } catch {
        // Not an authored pack clip — fall through to GLB retarget + convert.
      }
    }
    const beforeLen = clips.length;
    const count = await importClips(url, name, clipName);
    if (count > 0 && clips.length > beforeLen) {
      const imported = clips[clips.length - 1];
      activeClipId = imported.id;
      setTab('author');
      authorPanel.convertClip(imported.clip, imported.name);
    }
  }

  // Render active tab sidebar
  function renderSidebar(): void {
    if (activeTab !== 'author') authorPanel.unmount();
    if (activeTab === 'author') {
      authorPanel.mount(sidebarEl);
      return;
    }
    if (activeTab === 'fps') {
      fpsLab.renderPanel(sidebarEl);
      return;
    }
    if (activeTab === 'cloth') {
      renderClothLabSidebar();
      return;
    }
    const bones = getActiveBones();

    if (activeTab === 'rig') {
      const templateOptions = Object.values(RIG_TEMPLATES)
        .map(
          (tpl) =>
            `<option value="${tpl.skeletonType}" ${tpl.skeletonType === skeletonType ? 'selected' : ''}>${escapeHtml(tpl.label)}</option>`,
        )
        .join('');

      const boneOptions = bones
        .map(
          (b) =>
            `<option value="${escapeHtml(b.name)}" ${b.name === selectedBoneName ? 'selected' : ''}>${escapeHtml(b.name)}</option>`,
        )
        .join('');

      const packRigChoices: Array<{ key: string; label: string; pack: ResolvedMotionPack; rigKey: string; hasModel: boolean }> = [];
      for (const p of resolvedPacks) {
        for (const [rk, rigDef] of Object.entries(p.manifest.rigs ?? {})) {
          if (rigDef.skeleton?.file || rigDef.model?.file) {
            packRigChoices.push({
              key: `${p.entry.id}::${rk}`,
              label: `${p.entry.label} — ${rk}${p.entry.boneCount ? ` (${p.entry.boneCount}b)` : ''}`,
              pack: p,
              rigKey: rk,
              hasModel: Boolean(rigDef.model?.file),
            });
          }
        }
      }

      const packRigSection =
        packRigChoices.length > 0
          ? `
            <label class="as-ed-meta" style="margin-top:4px">Compare / Load Pack Rig</label>
            <select class="as-ed-select" data-act="pack-rig-select">
              ${packRigChoices.map((c) => `<option value="${escapeHtml(c.key)}">${escapeHtml(c.label)}</option>`).join('')}
            </select>
            <div class="as-motion-row">
              <button class="as-ed-btn" data-act="load-pack-skel" title="Load this pack's skeleton as the editable rig template">Use Skeleton</button>
              <button class="as-ed-btn" data-act="load-pack-char" title="Load this pack's rigged character directly to test retargeting onto it">Load Character</button>
            </div>`
          : '';

      const parahumanPresetOptions = PRESETS.map(
        (p) => `<option value="${escapeHtml(p.id)}" ${p.id === parahumanPresetId ? 'selected' : ''}>${escapeHtml(p.name ?? p.id)}</option>`,
      ).join('');
      const parahumanSurfaceModes: Array<{ id: SurfaceMode; label: string }> = [
        { id: 'styled', label: 'Styled' },
        { id: 'mannequin', label: 'Mannequin' },
        { id: 'stick', label: 'Stick' },
        { id: 'blockout', label: 'Blockout' },
      ];
      const parahumanSection = `
        <div class="as-motion-section">
          <h4>Parahuman (MPFB2 123-Bone)</h4>
          <div class="as-motion-row">
            <select class="as-ed-select" data-act="para-preset" style="flex:1">${parahumanPresetOptions}</select>
            <button class="as-ed-btn ${activeParahuman ? 'active' : ''}" data-act="para-load">Load</button>
          </div>
          <div class="as-motion-row">
            ${parahumanSurfaceModes
              .map(
                (sm) =>
                  `<button class="as-ed-btn ${activeParahuman && parahumanSurfaceMode === sm.id ? 'active' : ''}" data-para-surface="${sm.id}">${sm.label}</button>`,
              )
              .join('')}
          </div>
        </div>
      `;

      sidebarEl.innerHTML = `
        ${parahumanSection}
        <div class="as-motion-section">
          <h4>1. Model Orientation</h4>
          <div class="as-motion-row">
            <button class="as-ed-btn" data-act="rot-x">Rot X 90°</button>
            <button class="as-ed-btn" data-act="rot-y">Rot Y 90°</button>
            <button class="as-ed-btn" data-act="rot-z">Rot Z 90°</button>
            <button class="as-ed-btn" data-act="align-floor">Auto-Align</button>
          </div>
          ${importedRigNative ? `<div class="as-ed-meta">Loaded model already has a native rig (${bones.length} bones). You can retarget directly in Animate, or click Re-Rig below to replace its skeleton.</div><button class="as-ed-btn" data-act="rerig-native">Re-Rig with Template</button>` : ''}
        </div>

        <div class="as-motion-section">
          <h4>2. Skeleton Template</h4>
          <select class="as-ed-select" data-act="rig-template">${templateOptions}</select>
          ${packRigSection}
          <div class="as-motion-row">
            <label>Scale <span data-role="scale-val">${Math.round(rigScale * 100)}%</span></label>
            <input type="range" min="0.5" max="1.6" step="0.02" value="${rigScale}" data-act="rig-scale" style="flex:1" />
          </div>
          <div class="as-motion-row">
            <button class="as-ed-btn ${transformMode === 'translate' ? 'active' : ''}" data-act="mode-translate">Move</button>
            <button class="as-ed-btn ${transformMode === 'rotate' ? 'active' : ''}" data-act="mode-rotate">Rotate</button>
            <label class="as-ed-inline"><input type="checkbox" data-act="mirror-rig" ${mirrorRig ? 'checked' : ''} /> L/R Mirror</label>
          </div>
          <label class="as-ed-meta">Selected Joint (or click in 3D)</label>
          <select class="as-ed-select" data-act="select-bone">${boneOptions}</select>
          <div class="as-motion-row">
            <button class="as-ed-btn" data-act="undo-rig" ${undoRedo.can_undo() ? '' : 'disabled'}>Undo</button>
            <button class="as-ed-btn" data-act="redo-rig" ${undoRedo.can_redo() ? '' : 'disabled'}>Redo</button>
            <button class="as-ed-btn" data-act="reset-rig">Reset Rig</button>
          </div>
        </div>

        <div class="as-motion-section">
          <h4>3. Auto-Skinning</h4>
          ${
            skeletonType === SkeletonType.Human
              ? `<label class="as-ed-inline"><input type="checkbox" data-act="head-correct" ${headWeightCorrection ? 'checked' : ''} /> Head Weight Correction</label>
                 <div class="as-motion-row">
                   <label>Neck Plane Y: ${headPlaneHeight.toFixed(2)}m</label>
                   <input type="range" min="1.1" max="1.8" step="0.01" value="${headPlaneHeight}" data-act="head-plane" style="flex:1" />
                 </div>`
              : ''
          }
          <button class="as-ed-btn active" data-act="auto-skin" style="padding:7px 10px;font-weight:600">Bind &amp; Auto-Skin</button>
        </div>
      `;

      sidebarEl.querySelector<HTMLSelectElement>('[data-act="para-preset"]')?.addEventListener('change', (e) => {
        parahumanPresetId = (e.target as HTMLSelectElement).value;
        if (activeParahuman) void loadParahuman(parahumanPresetId, parahumanSurfaceMode);
      });
      sidebarEl.querySelector('[data-act="para-load"]')?.addEventListener('click', () => {
        void loadParahuman(parahumanPresetId, parahumanSurfaceMode);
      });
      sidebarEl.querySelectorAll<HTMLButtonElement>('[data-para-surface]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const m = btn.dataset.paraSurface as SurfaceMode | undefined;
          if (!m) return;
          if (activeParahuman) {
            setParahumanSurfaceMode(m);
          } else {
            void loadParahuman(parahumanPresetId, m);
          }
        });
      });

      sidebarEl.querySelector('[data-act="rot-x"]')?.addEventListener('click', () => {
        sourceModelRoot.rotateX(Math.PI / 2);
        normalizeModelToFloor();
      });
      sidebarEl.querySelector('[data-act="rot-y"]')?.addEventListener('click', () => {
        sourceModelRoot.rotateY(Math.PI / 2);
        normalizeModelToFloor();
      });
      sidebarEl.querySelector('[data-act="rot-z"]')?.addEventListener('click', () => {
        sourceModelRoot.rotateZ(Math.PI / 2);
        normalizeModelToFloor();
      });
      sidebarEl.querySelector('[data-act="align-floor"]')?.addEventListener('click', () => {
        normalizeModelToFloor();
        fitCamera();
      });
      sidebarEl.querySelector('[data-act="rerig-native"]')?.addEventListener('click', () => {
        importedRigNative = false;
        editableArmature = buildRigTemplateArmature(skeletonType);
        enterRigEditMode();
      });
      sidebarEl.querySelector<HTMLSelectElement>('[data-act="rig-template"]')?.addEventListener('change', (e) => {
        setRigTemplate((e.target as HTMLSelectElement).value as SkeletonType);
      });
      const packRigSelect = sidebarEl.querySelector<HTMLSelectElement>('[data-act="pack-rig-select"]');
      sidebarEl.querySelector('[data-act="load-pack-skel"]')?.addEventListener('click', () => {
        const chosen = packRigChoices.find((c) => c.key === packRigSelect?.value);
        if (chosen) void loadPackSkeleton(chosen.pack, chosen.rigKey, false);
      });
      sidebarEl.querySelector('[data-act="load-pack-char"]')?.addEventListener('click', () => {
        const chosen = packRigChoices.find((c) => c.key === packRigSelect?.value);
        if (chosen) void loadPackSkeleton(chosen.pack, chosen.rigKey, true);
      });
      sidebarEl.querySelector<HTMLInputElement>('[data-act="rig-scale"]')?.addEventListener('input', (e) => {
        const nextScale = Number((e.target as HTMLInputElement).value);
        if (!isSkinned) {
          const ratio = nextScale / Math.max(0.01, rigScale);
          editableArmature.scale.multiplyScalar(ratio);
          editableArmature.updateMatrixWorld(true);
        }
        rigScale = nextScale;
        const lbl = sidebarEl.querySelector('[data-role="scale-val"]');
        if (lbl) lbl.textContent = `${Math.round(rigScale * 100)}%`;
      });
      sidebarEl.querySelector('[data-act="mode-translate"]')?.addEventListener('click', () => {
        transformMode = 'translate';
        gizmo.setMode('translate');
        renderSidebar();
      });
      sidebarEl.querySelector('[data-act="mode-rotate"]')?.addEventListener('click', () => {
        transformMode = 'rotate';
        gizmo.setMode('rotate');
        renderSidebar();
      });
      sidebarEl.querySelector<HTMLInputElement>('[data-act="mirror-rig"]')?.addEventListener('change', (e) => {
        mirrorRig = (e.target as HTMLInputElement).checked;
      });
      sidebarEl.querySelector<HTMLSelectElement>('[data-act="select-bone"]')?.addEventListener('change', (e) => {
        selectBone((e.target as HTMLSelectElement).value);
      });
      sidebarEl.querySelector('[data-act="undo-rig"]')?.addEventListener('click', () => {
        undoRedo.undo();
        renderSidebar();
      });
      sidebarEl.querySelector('[data-act="redo-rig"]')?.addEventListener('click', () => {
        undoRedo.redo();
        renderSidebar();
      });
      sidebarEl.querySelector('[data-act="reset-rig"]')?.addEventListener('click', () => {
        setRigTemplate(skeletonType);
      });
      sidebarEl.querySelector<HTMLInputElement>('[data-act="head-correct"]')?.addEventListener('change', (e) => {
        headWeightCorrection = (e.target as HTMLInputElement).checked;
        headPlaneHelper.visible = !isSkinned && headWeightCorrection;
        headPlaneHelper.position.y = headPlaneHeight;
      });
      sidebarEl.querySelector<HTMLInputElement>('[data-act="head-plane"]')?.addEventListener('input', (e) => {
        headPlaneHeight = Number((e.target as HTMLInputElement).value);
        headPlaneHelper.visible = !isSkinned && headWeightCorrection;
        headPlaneHelper.position.y = headPlaneHeight;
        renderSidebar();
      });
      sidebarEl.querySelector('[data-act="auto-skin"]')?.addEventListener('click', () => runAutoSkin());
      return;
    }

    if (activeTab === 'weights') {
      const boneOptions = bones
        .map(
          (b) =>
            `<option value="${escapeHtml(b.name)}" ${b.name === selectedBoneName ? 'selected' : ''}>${escapeHtml(b.name)}</option>`,
        )
        .join('');

      const modes: WeightPaintMode[] = ['add', 'subtract', 'smooth'];
      const modeButtons = modes
        .map(
          (m) =>
            `<button class="as-ed-btn ${weightPaintBrush.mode === m ? 'active' : ''}" data-wmode="${m}">${m}</button>`,
        )
        .join('');

      sidebarEl.innerHTML = `
        <div class="as-motion-section">
          <h4>Weight Paint Brush</h4>
          <label class="as-ed-meta">Target Bone (drag directly on 3D mesh)</label>
          <select class="as-ed-select" data-act="wp-bone">${boneOptions}</select>
          <div class="as-motion-row">${modeButtons}</div>
          <div class="as-motion-row">
            <label>Radius: ${weightPaintBrush.radius_px}px</label>
            <input type="range" min="6" max="80" step="1" value="${weightPaintBrush.radius_px}" data-act="wp-radius" style="flex:1" />
          </div>
          <div class="as-motion-row">
            <label>Strength: ${Math.round(weightPaintBrush.strength * 100)}%</label>
            <input type="range" min="0.05" max="1" step="0.05" value="${weightPaintBrush.strength}" data-act="wp-strength" style="flex:1" />
          </div>
          <div class="as-motion-row">
            <label class="as-ed-inline"><input type="checkbox" data-act="wp-mirror" ${weightPaintBrush.mirror_enabled ? 'checked' : ''} /> L/R Mirror</label>
            <label class="as-ed-inline"><input type="checkbox" data-act="wp-single" ${heatmapSingleBone ? 'checked' : ''} /> Bone Heatmap</label>
          </div>
        </div>
        <div class="as-motion-section">
          <h4>Painted Overrides (${weightPaintManager.painted_vertex_count()} verts)</h4>
          <div class="as-motion-row">
            <button class="as-ed-btn" data-act="wp-undo" ${weightPaintManager.can_undo() ? '' : 'disabled'}>Undo</button>
            <button class="as-ed-btn" data-act="wp-redo" ${weightPaintManager.can_redo() ? '' : 'disabled'}>Redo</button>
            <button class="as-ed-btn" data-act="wp-norm">Normalize</button>
            <button class="as-ed-btn" data-act="wp-clear">Clear</button>
          </div>
        </div>
      `;

      sidebarEl.querySelector<HTMLSelectElement>('[data-act="wp-bone"]')?.addEventListener('change', (e) => {
        selectBone((e.target as HTMLSelectElement).value);
      });
      sidebarEl.querySelectorAll<HTMLButtonElement>('[data-wmode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          weightPaintBrush.mode = btn.dataset.wmode as WeightPaintMode;
          renderSidebar();
        });
      });
      sidebarEl.querySelector<HTMLInputElement>('[data-act="wp-radius"]')?.addEventListener('input', (e) => {
        weightPaintBrush.radius_px = Number((e.target as HTMLInputElement).value);
        renderSidebar();
      });
      sidebarEl.querySelector<HTMLInputElement>('[data-act="wp-strength"]')?.addEventListener('input', (e) => {
        weightPaintBrush.strength = Number((e.target as HTMLInputElement).value);
        renderSidebar();
      });
      sidebarEl.querySelector<HTMLInputElement>('[data-act="wp-mirror"]')?.addEventListener('change', (e) => {
        weightPaintBrush.mirror_enabled = (e.target as HTMLInputElement).checked;
      });
      sidebarEl.querySelector<HTMLInputElement>('[data-act="wp-single"]')?.addEventListener('change', (e) => {
        heatmapSingleBone = (e.target as HTMLInputElement).checked;
        rebuildHeatmapMeshes();
      });
      sidebarEl.querySelector('[data-act="wp-undo"]')?.addEventListener('click', () => {
        weightPaintManager.undo();
        rebuildHeatmapMeshes();
        renderSidebar();
      });
      sidebarEl.querySelector('[data-act="wp-redo"]')?.addEventListener('click', () => {
        weightPaintManager.redo();
        rebuildHeatmapMeshes();
        renderSidebar();
      });
      sidebarEl.querySelector('[data-act="wp-norm"]')?.addEventListener('click', () => {
        weightPaintManager.normalize_all_weights(skinnedMeshes);
        rebuildHeatmapMeshes();
      });
      sidebarEl.querySelector('[data-act="wp-clear"]')?.addEventListener('click', () => {
        weightPaintManager.clear();
        if (!importedRigNative) runAutoSkin();
        rebuildHeatmapMeshes();
        renderSidebar();
      });
      return;
    }

    if (activeTab === 'animate') {
      const clipItems = clips
        .map(
          (c) => `
            <div class="as-motion-clip-item ${c.id === activeClipId ? 'active' : ''}" data-clip-id="${c.id}">
              <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(c.name)}</span>
              <span class="as-motion-badge">${c.source}</span>
              <span class="as-ed-meta">${c.clip.duration.toFixed(1)}s</span>
              <button class="as-ed-btn" data-edit-clip="${c.id}" style="padding:1px 6px;font-size:10px" title="Open in Author tab (natively if authored, or convert to controls)">Edit</button>
            </div>`,
        )
        .join('');

      const mappingRows = lastBoneMappingEntries
        .slice(0, 32)
        .map(
          ([dst, src]) =>
            `<div class="as-motion-map-row"><span>${escapeHtml(src)}</span><span>→</span><span>${escapeHtml(dst)}</span></div>`,
        )
        .join('');

      const rigKey = skeletonType === SkeletonType.Fish ? 'shark' : skeletonType;
      interface PackClipRow {
        packId: string;
        packShort: string;
        baseUrl: string;
        anim: MotionPackAnimationEntry;
      }
      const collectPackClips = (): PackClipRow[] => {
        const rows: PackClipRow[] = [];
        const filterLc = packFilter.toLowerCase();
        for (const pack of resolvedPacks) {
          if (selectedPackId !== 'all' && pack.entry.id !== selectedPackId) continue;
          const packRig = pack.manifest.rigs?.[rigKey] ?? pack.manifest.rigs?.human ?? Object.values(pack.manifest.rigs ?? {})[0];
          const shortTag =
            pack.entry.id === 'mesh2motion'
              ? 'M2M'
              : pack.entry.id === 'ual'
                ? 'UAL'
                : pack.entry.id === 'mixamo'
                  ? 'Mixamo'
                  : pack.entry.id === 'mixamo-fbx'
                    ? 'MixFBX'
                    : pack.entry.id === 'viggle'
                      ? 'Viggle'
                      : pack.entry.id === 'authored'
                        ? 'Authored'
                        : pack.entry.id.slice(0, 8);
          for (const anim of packRig?.animations ?? []) {
            if (!filterLc || anim.name.toLowerCase().includes(filterLc) || shortTag.toLowerCase().includes(filterLc)) {
              rows.push({ packId: pack.entry.id, packShort: shortTag, baseUrl: pack.baseUrl, anim });
            }
          }
        }
        return rows;
      };
      const allPackClips = collectPackClips();

      const totalPackClipsAll = resolvedPacks.reduce((sum, p) => sum + p.entry.clipCount, 0);
      const packOptionsHtml = [
        `<option value="all" ${selectedPackId === 'all' ? 'selected' : ''}>All Motion Packs (${totalPackClipsAll})</option>`,
        ...resolvedPacks.map(
          (p) =>
            `<option value="${escapeHtml(p.entry.id)}" ${selectedPackId === p.entry.id ? 'selected' : ''}>${escapeHtml(p.entry.label)} (${p.entry.clipCount})</option>`,
        ),
      ].join('');

      const renderPackRowsHtml = (rows: PackClipRow[]) =>
        rows
          .slice(0, 120)
          .map(
            (row) => `
                  <div class="as-motion-clip-item"
                       data-pack-url="${escapeHtml(`${row.baseUrl}/${row.anim.file}`)}"
                       data-pack-name="${escapeHtml(`${row.packShort}: ${row.anim.name}`)}"
                       data-pack-clip="${escapeHtml(row.anim.clipName ?? '')}">
                    <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(row.anim.name)}</span>
                    <span class="as-motion-badge">${escapeHtml(row.packShort)}</span>
                    <button class="as-ed-btn" data-edit-pack-url="${escapeHtml(`${row.baseUrl}/${row.anim.file}`)}" data-edit-pack-name="${escapeHtml(row.anim.name)}" data-edit-pack-clip="${escapeHtml(row.anim.clipName ?? '')}" style="padding:1px 6px;font-size:10px" title="Open in Author tab (loads .motion.json natively when available, else converts)">Edit</button>
                  </div>`,
          )
          .join('');

      const packSectionHtml =
        resolvedPacks.length > 0
          ? `
          <div class="as-motion-section">
            <h4 data-role="pack-heading">Motion Packs (${allPackClips.length})</h4>
            <select class="as-ed-select" data-act="pack-select">${packOptionsHtml}</select>
            <input class="as-ed-select" type="text" data-act="pack-filter" value="${escapeHtml(packFilter)}" placeholder="Filter clips (walk, idle, ual, mixamo, viggle)..." />
            <div class="as-motion-list" data-role="pack-list">
              ${renderPackRowsHtml(allPackClips)}
            </div>
          </div>`
          : '';

      sidebarEl.innerHTML = `
        <div class="as-motion-section">
          <h4>Active Clips (${clips.length})</h4>
          ${!isSkinned ? `<div class="as-ed-meta">Skin the mesh first to preview playback.</div><button class="as-ed-btn active" data-act="quick-skin">Auto-Skin Now</button>` : ''}
          <div class="as-motion-list">${clipItems}</div>
          <div class="as-motion-row">
            <button class="as-ed-btn" data-act="import-clips">Import &amp; Retarget GLB Clips</button>
            <input type="file" accept=".glb,.gltf" data-act="clips-file" style="display:none" />
          </div>
        </div>
        ${packSectionHtml}
        <div class="as-motion-section">
          <h4>Universal Retargeting</h4>
          <div class="as-motion-row">
            <label class="as-ed-inline" title="Apply root X rotation correction for tilted rigs">
              Root X:
              <select class="as-ed-select" data-act="root-corr-x">
                <option value="0" ${rootCorrectionXDeg === 0 ? 'selected' : ''}>0°</option>
                <option value="-90" ${rootCorrectionXDeg === -90 ? 'selected' : ''}>-90°</option>
                <option value="90" ${rootCorrectionXDeg === 90 ? 'selected' : ''}>+90°</option>
                <option value="180" ${rootCorrectionXDeg === 180 ? 'selected' : ''}>180°</option>
              </select>
            </label>
          </div>
          <div class="as-ed-meta">${escapeHtml(lastRetargetSummary)}</div>
          ${mappingRows ? `<div class="as-motion-map-table">${mappingRows}</div>` : `<div class="as-ed-meta">Click any pack clip or import a Mixamo, UAL, Viggle, Rigify, or custom GLB to auto-map bones and run swing-twist retargeting.</div>`}
        </div>
      `;

      sidebarEl.querySelector<HTMLSelectElement>('[data-act="root-corr-x"]')?.addEventListener('change', (e) => {
        rootCorrectionXDeg = Number((e.target as HTMLSelectElement).value) || 0;
      });

      const bindPackListEvents = () => {
        const listEl = sidebarEl.querySelector<HTMLElement>('[data-role="pack-list"]');
        if (!listEl) return;
        listEl.querySelectorAll<HTMLElement>('[data-pack-url]').forEach((el) => {
          el.addEventListener('click', () => {
            const url = el.dataset.packUrl;
            const name = el.dataset.packName ?? 'Pack_Clip';
            const clipName = el.dataset.packClip || undefined;
            if (url) {
              void importClips(url, name, clipName);
            }
          });
        });
        listEl.querySelectorAll<HTMLButtonElement>('[data-edit-pack-url]').forEach((btn) => {
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const url = btn.dataset.editPackUrl;
            const name = btn.dataset.editPackName ?? 'Pack_Clip';
            const clipName = btn.dataset.editPackClip || undefined;
            if (url) {
              void openPackClipInAuthor(url, name, clipName);
            }
          });
        });
      };

      const updatePackListInPlace = () => {
        const rows = collectPackClips();
        const headingEl = sidebarEl.querySelector<HTMLElement>('[data-role="pack-heading"]');
        if (headingEl) headingEl.textContent = `Motion Packs (${rows.length})`;
        const listEl = sidebarEl.querySelector<HTMLElement>('[data-role="pack-list"]');
        if (listEl) {
          listEl.innerHTML = renderPackRowsHtml(rows);
          bindPackListEvents();
        }
      };

      sidebarEl.querySelector<HTMLSelectElement>('[data-act="pack-select"]')?.addEventListener('change', (e) => {
        selectedPackId = (e.target as HTMLSelectElement).value;
        updatePackListInPlace();
      });
      sidebarEl.querySelector<HTMLInputElement>('[data-act="pack-filter"]')?.addEventListener('input', (e) => {
        packFilter = (e.target as HTMLInputElement).value;
        updatePackListInPlace();
      });
      bindPackListEvents();

      sidebarEl.querySelectorAll<HTMLButtonElement>('[data-edit-clip]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const entry = clips.find((c) => c.id === btn.dataset.editClip);
          if (entry) {
            void openClipInAuthor(entry);
          }
        });
      });

      sidebarEl.querySelector('[data-act="quick-skin"]')?.addEventListener('click', () => runAutoSkin());
      sidebarEl.querySelectorAll<HTMLElement>('[data-clip-id]').forEach((el) => {
        el.addEventListener('click', () => {
          activeClipId = el.dataset.clipId ?? activeClipId;
          if (!isSkinned) runAutoSkin();
          else playActiveClip();
          renderSidebar();
          notifyState();
        });
      });

      const clipsFileInput = sidebarEl.querySelector<HTMLInputElement>('[data-act="clips-file"]');
      sidebarEl.querySelector('[data-act="import-clips"]')?.addEventListener('click', () => clipsFileInput?.click());
      clipsFileInput?.addEventListener('change', async () => {
        const file = clipsFileInput.files?.[0];
        if (!file) return;
        const buf = await file.arrayBuffer();
        await importClips(buf, file.name);
        clipsFileInput.value = '';
      });
      return;
    }

    // Compose & Export tab
    const clipOptions = clips
      .map((c) => `<option value="${c.id}">${escapeHtml(c.name)} (${c.clip.duration.toFixed(1)}s)</option>`)
      .join('');
    const upperDefault = clips.find((c) => c.name.toLowerCase().includes('wave'))?.id ?? clips[0]?.id ?? '';
    const lowerDefault = clips.find((c) => c.name.toLowerCase().includes('walk'))?.id ?? clips[1]?.id ?? clips[0]?.id ?? '';
    const splitDefault = bones.find((b) => b.name === 'spine_01' || b.name.toLowerCase().includes('spine'))?.name ?? bones[0]?.name ?? '';
    const splitOptions = bones
      .map((b) => `<option value="${escapeHtml(b.name)}" ${b.name === splitDefault ? 'selected' : ''}>${escapeHtml(b.name)}</option>`)
      .join('');

    const exportClipChecks = clips
      .map(
        (c) => `
          <label class="as-ed-inline" style="justify-content:space-between;width:100%">
            <span><input type="checkbox" data-exp-clip="${c.id}" ${c.selectedForExport ? 'checked' : ''} /> ${escapeHtml(c.name)}</span>
            <span class="as-ed-meta">${c.clip.duration.toFixed(1)}s</span>
          </label>`,
      )
      .join('');

    sidebarEl.innerHTML = `
      <div class="as-motion-section">
        <h4>Upper / Lower Clip Composer</h4>
        <label class="as-ed-meta">Upper Body Clip</label>
        <select class="as-ed-select" data-act="comp-upper">${clipOptions}</select>
        <label class="as-ed-meta">Lower Body Clip</label>
        <select class="as-ed-select" data-act="comp-lower">${clipOptions}</select>
        <label class="as-ed-meta">Split Bone</label>
        <select class="as-ed-select" data-act="comp-split">${splitOptions}</select>
        <label class="as-ed-inline"><input type="checkbox" data-act="comp-upright" checked /> Keep Upper Body Upright</label>
        <input class="as-ed-select" type="text" data-act="comp-name" value="Composed_Clip" placeholder="Clip name" />
        <button class="as-ed-btn active" data-act="comp-run">Compose &amp; Preview</button>
      </div>

      <div class="as-motion-section">
        <h4>GLB Export</h4>
        <label class="as-ed-meta">Bone Naming</label>
        <select class="as-ed-select" data-act="exp-naming">
          <option value="${BoneNamingStructure.Default}" ${exportBoneNaming === BoneNamingStructure.Default ? 'selected' : ''}>Default / Mesh2Motion</option>
          <option value="${BoneNamingStructure.Mixamo}" ${exportBoneNaming === BoneNamingStructure.Mixamo ? 'selected' : ''}>Mixamo (mixamorig*)</option>
        </select>
        <label class="as-ed-meta">Export Contents</label>
        <select class="as-ed-select" data-act="exp-contents">
          <option value="${ExportContents.Full}" ${exportContents === ExportContents.Full ? 'selected' : ''}>Mesh + Skeleton + Clips</option>
          <option value="${ExportContents.Skeleton}" ${exportContents === ExportContents.Skeleton ? 'selected' : ''}>Skeleton + Clips Only</option>
        </select>
        <label class="as-ed-inline"><input type="checkbox" data-act="exp-mirror" ${exportMirror ? 'checked' : ''} /> Mirror Exported Clips</label>
        <div class="as-motion-list">${exportClipChecks}</div>
        <button class="as-ed-btn active" data-act="exp-glb" style="padding:7px 10px;font-weight:600">Export Rigged GLB</button>
      </div>
    `;

    const upperSel = sidebarEl.querySelector<HTMLSelectElement>('[data-act="comp-upper"]');
    const lowerSel = sidebarEl.querySelector<HTMLSelectElement>('[data-act="comp-lower"]');
    if (upperSel && upperDefault) upperSel.value = upperDefault;
    if (lowerSel && lowerDefault) lowerSel.value = lowerDefault;

    sidebarEl.querySelector('[data-act="comp-run"]')?.addEventListener('click', () => {
      if (!isSkinned) runAutoSkin();
      if (!activeSkeleton) return;
      const u = clips.find((c) => c.id === upperSel?.value);
      const l = clips.find((c) => c.id === lowerSel?.value);
      const splitBone = sidebarEl.querySelector<HTMLSelectElement>('[data-act="comp-split"]')?.value ?? 'spine_01';
      const upright = sidebarEl.querySelector<HTMLInputElement>('[data-act="comp-upright"]')?.checked ?? true;
      const clipName =
        sidebarEl.querySelector<HTMLInputElement>('[data-act="comp-name"]')?.value.trim() || 'Composed_Clip';
      if (!u || !l) return;

      const upperBones = ComposerClipBuilder.upper_body_bone_names(activeSkeleton, splitBone);
      const uprightRig = upright ? ComposerClipBuilder.upright_upper_body_rig(activeSkeleton, splitBone) : undefined;
      const composed = ComposerClipBuilder.compose_clip({
        upper_clip: u.clip,
        lower_clip: l.clip,
        upper_body_bone_names: upperBones,
        fps: 30,
        name: clipName,
        upright_upper_body: uprightRig,
      });

      const entry: MotionClipEntry = {
        id: makeClipId(),
        name: composed.name,
        clip: composed,
        source: 'composed',
        selectedForExport: true,
      };
      clips = [entry, ...clips];
      activeClipId = entry.id;
      playActiveClip();
      setStatus(`Composed "${composed.name}" (${composed.duration.toFixed(2)}s)`);
      renderSidebar();
      notifyState();
    });

    sidebarEl.querySelector<HTMLSelectElement>('[data-act="exp-naming"]')?.addEventListener('change', (e) => {
      exportBoneNaming = (e.target as HTMLSelectElement).value as BoneNamingStructure;
    });
    sidebarEl.querySelector<HTMLSelectElement>('[data-act="exp-contents"]')?.addEventListener('change', (e) => {
      exportContents = (e.target as HTMLSelectElement).value as ExportContents;
    });
    sidebarEl.querySelector<HTMLInputElement>('[data-act="exp-mirror"]')?.addEventListener('change', (e) => {
      exportMirror = (e.target as HTMLInputElement).checked;
    });
    sidebarEl.querySelectorAll<HTMLInputElement>('[data-exp-clip]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const c = clips.find((item) => item.id === cb.dataset.expClip);
        if (c) c.selectedForExport = cb.checked;
      });
    });

    sidebarEl.querySelector('[data-act="exp-glb"]')?.addEventListener('click', async () => {
      await exportGlb();
    });
  }

  function setRigTemplate(type: SkeletonType): void {
    skeletonType = type;
    editableArmature = buildRigTemplateArmature(type);
    rigScale = 1.0;
    importedRigNative = false;
    weightPaintManager.clear();
    enterRigEditMode();
  }

  function renderClothLabSidebar(): void {
    renderClothLabPanel(sidebarEl, clothLab, {
      presets: PRESETS.map((p) => ({ id: p.id, name: p.name })),
      activePresetId: parahumanPresetId,
      showLoadStyledPreset: !activeParahuman || parahumanSurfaceMode !== 'styled',
      onLoadStyledPreset: (presetId) => {
        void loadParahuman(presetId, 'styled').then(() => {
          activeTab = 'cloth';
          syncTabButtons();
          renderSidebar();
        });
      },
      onStatus: (msg) => setStatus(msg),
    });
  }

  function loadProceduralMannequin(): void {
    clothLab.stop();
    modelName = 'ProceduralMannequin';
    sourceModelRoot = buildProceduralMannequinMesh();
    skeletonType = SkeletonType.Human;
    editableArmature = buildRigTemplateArmature(SkeletonType.Human);
    rigScale = 1.0;
    importedRigNative = false;
    weightPaintManager.clear();
    clips = [];
    activeClipId = '';
    enterRigEditMode();
    fitCamera();
  }

  async function exportGlb(overrideOpts?: ExportRiggedGlbOptions): Promise<ArrayBuffer> {
    if (!isSkinned) {
      runAutoSkin();
    }
    // Root motion mode applies to export too (In Place / Pinned bake world-space-locked root tracks)
    const selectedClips = clips
      .filter((c) => c.selectedForExport)
      .map((c) => applyRootMotionMode(c.clip, `${c.id}|export`));
    const opts: ExportRiggedGlbOptions = {
      boneNaming: overrideOpts?.boneNaming ?? exportBoneNaming,
      contents: overrideOpts?.contents ?? exportContents,
      mirrorClips: overrideOpts?.mirrorClips ?? exportMirror,
      includeBothMirrored: overrideOpts?.includeBothMirrored,
      stripMissingTrackBones: overrideOpts?.stripMissingTrackBones,
    };

    setStatus('Exporting binary GLB...', true);
    try {
      const buf = await exportRiggedGlb(skinnedMeshes, selectedClips, opts);
      const filename = `${modelName.replace(/[^a-zA-Z0-9_-]+/g, '_')}_rigged.glb`;

      if (options.onExport) {
        await options.onExport(buf, filename, {
          clipNames: selectedClips.map((c) => c.name),
          boneNaming: opts.boneNaming ?? BoneNamingStructure.Default,
          contents: opts.contents ?? ExportContents.Full,
        });
      }

      const shouldDownload = options.autoDownload ?? !options.onExport;
      if (shouldDownload && typeof document !== 'undefined') {
        const blob = new Blob([buf], { type: 'model/gltf-binary' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }

      dispatchStudioEvent(container, 'as-motion-export', {
        filename,
        bytes: buf.byteLength,
        clipCount: selectedClips.length,
      });
      setStatus(`Exported ${filename} (${(buf.byteLength / 1024).toFixed(1)} KB)`);
      return buf;
    } catch (err) {
      setStatus(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  // Container-scoped resize observer
  const resize = () => {
    const w = Math.max(1, viewportEl.clientWidth);
    const h = Math.max(1, viewportEl.clientHeight);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  };
  const ro = new ResizeObserver(resize);
  ro.observe(viewportEl);
  resize();

  // Render loop
  let disposed = false;
  let rafId = 0;
  const clock = new THREE.Clock();

  const tick = () => {
    if (disposed) return;
    rafId = requestAnimationFrame(tick);
    const dt = Math.min(clock.getDelta(), 0.1);
    orbit.update();

    if (activeTab === 'author' || (activeTab === 'fps' && activeParahuman)) {
      authorPanel.tick(dt);
    } else if (editedArms()) {
      const arms = editedArms()!;
      arms.tick(dt);
      if (document.activeElement !== scrubberEl || arms.isPlaying()) showArmsTime(arms);
    } else if (mixer && activeAction && isSkinned) {
      if (isPlaying) {
        mixer.update(dt);
        if (activeParahuman?.skeleton.mpfbRig) {
          applyTwistAndHelperSolve(activeParahuman.skeleton.mpfbRig);
        }
        const dur = Math.max(0.001, activeAction.getClip().duration);
        const cur = activeAction.time % dur;
        scrubberEl.value = String(cur);
        timeLabelEl.textContent = `${cur.toFixed(2)} / ${dur.toFixed(2)}s`;
      }
    }

    if (activeTab !== 'author') {
      clothLab.tick(dt);
    }

    if (skeletonHelper && skeletonHelper.visible) {
      skeletonHelper.updateMatrixWorld(true);
    }

    fpsLab.renderWithViewport(renderer, scene, camera, viewportEl.clientWidth, viewportEl.clientHeight);
  };

  // Boot initial scene
  enterRigEditMode();
  fitCamera();
  if (packBaseUrl) {
    void tryLoadPackCatalog(packBaseUrl);
  }
  if (options.modelSrc) {
    void loadModel(options.modelSrc, options.modelName ?? 'Model');
  }
  tick();

  return {
    loadModel,
    loadParahuman,
    loadParahumanRecipe,
    setParahumanSurfaceMode,
    loadProceduralMannequin,
    importClips,
    setRigTemplate,
    runAutoSkin,
    setTab,
    loadMotionSpec(spec: MotionSpec) {
      authorPanel.loadSpec(spec);
      if (activeTab !== 'author') setTab('author');
    },
    setFpsCamera(config, viewportMode) {
      fpsLab.setCameraConfig(config, viewportMode);
    },
    setFpsViewportMode(mode) {
      fpsLab.setViewportMode(mode);
    },
    async loadWeapon(url, opts) {
      await fpsLab.loadWeaponFromUrl(url, opts);
    },
    selectClip(nameOrId: string) {
      const needle = (nameOrId ?? '').trim().toLowerCase();
      if (!needle) return false;
      const hit =
        clips.find((c) => c.id === nameOrId) ??
        clips.find((c) => c.name.toLowerCase() === needle) ??
        clips.find((c) => c.name.toLowerCase().includes(needle));
      if (!hit) return false;
      activeClipId = hit.id;
      if (activeTab === 'author') {
        activeTab = 'animate';
        syncTabButtons();
      }
      playActiveClip();
      renderSidebar();
      notifyState();
      return true;
    },
    openClipSpec(clipName: string, source: ClipSpecSource) {
      const entry = clips.find((c) => c.source === 'model' && c.name === clipName);
      if (!entry || activeParahuman || !activeArmature || !activeSkeleton) return false;
      stopPlayback();
      armsSession = new ArmsSpecSession({
        ...source,
        clipId: entry.id,
        root: activeArmature,
        skeleton: activeSkeleton,
        clip: entry.clip,
        camera: fpsLab.cameraConfig,
        reload: (url) => reloadClips(url, entry.name),
        setStatus,
      });
      return this.selectClip(entry.id);
    },
    setPlaying(playing: boolean) {
      isPlaying = Boolean(playing);
      editedArms()?.setPlaying(isPlaying);
      if (mixer) {
        mixer.timeScale = isPlaying ? playbackSpeed : 0;
      }
      playPauseBtn.textContent = isPlaying ? 'Pause' : 'Play';
      notifyState();
    },
    setShowSkeleton(visible: boolean) {
      showSkeleton = Boolean(visible);
      toggleSkeletonBtn.classList.toggle('active', showSkeleton);
      if (skeletonHelper) skeletonHelper.visible = showSkeleton;
    },
    listClips() {
      return clips.map((c) => ({
        id: c.id,
        name: c.name,
        duration: Math.round(c.clip.duration * 1000) / 1000,
        source: c.source,
      }));
    },
    getState: getCurrentState,
    exportGlb,
    fit: fitCamera,
    setCamera(next) {
      const merged = { ...getCameraState(), ...next };
      const az = THREE.MathUtils.degToRad(merged.azimuthDeg);
      const pitch = THREE.MathUtils.degToRad(Math.max(-85, Math.min(85, merged.pitchDeg)));
      const cp = Math.cos(pitch);
      orbit.target.set(merged.target[0], merged.target[1], merged.target[2]);
      camera.position.set(
        merged.target[0] + merged.distance * cp * Math.sin(az),
        merged.target[1] + merged.distance * Math.sin(pitch),
        merged.target[2] + merged.distance * cp * Math.cos(az),
      );
      orbit.update();
    },
    getCamera: getCameraState,
    onCameraChange(cb) {
      camListeners.add(cb);
      return () => camListeners.delete(cb);
    },
    async captureFrame(mime = 'image/png') {
      fpsLab.renderWithViewport(renderer, scene, camera, viewportEl.clientWidth, viewportEl.clientHeight);
      return new Promise((resolve) => renderer.domElement.toBlob((blob) => resolve(blob), mime));
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      stopPlayback();
      clothLab.dispose();
      renderer.domElement.removeEventListener('pointerdown', onFpsPickPointerDown, true);
      renderer.domElement.removeEventListener('pointerdown', onWeaponKeyDown, true);
      renderer.domElement.removeEventListener('wheel', onWeaponKeyWheel, { capture: true });
      window.removeEventListener('pointermove', onWeaponKeyMove);
      window.removeEventListener('pointerup', onWeaponKeyUp);
      window.removeEventListener('pointercancel', onWeaponKeyUp);
      window.removeEventListener('keydown', onSpecKeyDown);
      fpsLab.dispose();
      authorPanel.dispose();
      disposeActiveParahuman();
      skeletonHelper?.dispose?.();
      camListeners.clear();
      gizmo.dispose();
      orbit.dispose();
      renderer.dispose();
    },
  };
}

export class AsMotionEditorElement extends HTMLElement {
  private handle: MotionEditorHandle | null = null;

  static get observedAttributes(): string[] {
    return ['src', 'skeleton-type', 'packs-url', 'parahuman-packs-url', 'parahuman-data-url'];
  }

  get editor(): MotionEditorHandle | null {
    return this.handle;
  }

  connectedCallback(): void {
    if (this.handle) return;
    this.classList.add('as-ed-host');
    const src = this.getAttribute('src') ?? undefined;
    const packsUrl = this.getAttribute('packs-url') ?? undefined;
    const parahumanPacksUrl = this.getAttribute('parahuman-packs-url') ?? undefined;
    const parahumanDataUrl = this.getAttribute('parahuman-data-url') ?? undefined;
    const skelAttr = (this.getAttribute('skeleton-type') as SkeletonType | null) ?? SkeletonType.Human;
    this.handle = mountMotionEditor(this, {
      modelSrc: src,
      packsUrl,
      parahumanPacksUrl,
      parahumanDataUrl,
      skeletonType: skelAttr,
    });
  }

  attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
    if (!this.handle || oldVal === newVal) return;
    if (name === 'src' && newVal) {
      void this.handle.loadModel(newVal);
    } else if (name === 'skeleton-type' && newVal) {
      this.handle.setRigTemplate(newVal as SkeletonType);
    }
  }

  disconnectedCallback(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}

export function defineMotionEditorElement(tagName = 'as-motion-editor'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, AsMotionEditorElement);
  }
}
