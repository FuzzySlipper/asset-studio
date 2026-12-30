import { CrunchPanel } from './parahuman-crunch';
import { SHOE_LEATHER, shoeColorFor } from './parahuman-footwear';
import { hatColorFor } from './parahuman-hats';
import { createFigurePainter, layersUnderPaint, PaintPanel } from './parahuman-paint';
import { readPaintSettings, type PaintSettings } from '@asset-studio/parahuman/paint';
import type { CrunchSettings } from '@asset-studio/parahuman/relief';
import * as THREE from 'three';
import { layOutGarment } from './parahuman-garment-uv';
import { TexelPanel, texelSettings, type TexelSettings } from './parahuman-texels';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  applyNedoDrape,
  runNedo,
  resetNedoDrape,
  settleHair,
  settleNedoDrape,
  type NedoDrape,
  type NedoRunner,
  createHuman,
  createDefaultParams,
  EXPRESSION_NAMES,
  exportVdtmProfile,
  initGnmPackFromUrl,
  initMetaHumanPackFromUrl,
  initMpfbPacksFromUrl,
  isMpfbPackLoaded,
  listBodyKernels,
  preferredBodyBasis,
  PARAMS,
  PARAM_GROUPS,
  POSE_PRESETS,
  PRESETS,
  presetParams,
  sanitizeParamPatch,
  type BodyBasisId,
  type ExpressionName,
  type ExpressionWeights,
  type HumanModel,
  type HumanParams,
  type HumanQuality,
  type ParamDef,
  type ParamId,
  type PoseName,
  type SurfaceMode,
} from '@asset-studio/parahuman';
import { dispatchStudioEvent, type CameraState, type ViewportHandle } from '@asset-studio/viewer-core';
import {
  applyHatCrownTuck,
  collectAttachpoints,
  fetchMergedWardrobeIndex,
  fetchWardrobeIndex,
  loadWardrobePiece,
  mountWardrobeOnHuman,
  resetWardrobeSecondaryMotion,
  unmountWardrobe,
  updateWardrobeSecondaryMotion,
  WARDROBE_SLOTS,
  type AttachpointDescriptor,
  type BuiltinWardrobeSlot,
  type HairPolicy,
  type LoadedWardrobePiece,
  type MountedWardrobeState,
  type WardrobeAttachSpec,
  type WardrobeIndex,
  type WardrobeLiveTweak,
  type WardrobeSlot,
} from './parahuman-wardrobe';

export { applyHatCrownTuck, fetchMergedWardrobeIndex, fetchWardrobeIndex, loadWardrobePiece, mountWardrobeOnHuman, WARDROBE_SLOTS };
export type { BuiltinWardrobeSlot, HairPolicy, WardrobeAttachSpec, WardrobeIndex, WardrobeIndexEntry, WardrobeSlot } from './parahuman-wardrobe';
import {
  createRefFitPanelState,
  renderRefFitPanel,
} from './parahuman-ref-fit-panel';
import {
  applyFaceLayersLive,
  createFaceCompositorState,
  DEFAULT_FACE_SELECTION,
  disposeFaceCompositorState,
  hasActiveFaceLayers,
  loadMergedFacesIndex,
  type FaceLayerSelection,
  type FaceLayerSlot,
  type SkinRenderMode,
} from './parahuman-faces';
export type { FaceLayerEntry, FaceLayerSelection, FaceLayerSlot, FacesIndex, SkinRenderMode } from './parahuman-faces';
import { createShadowPreservingTintedTexture } from './parahuman-tint';
export { createShadowPreservingTintedTexture, dyeTintRgb01 } from './parahuman-tint';
import {
  MotionClothLab,
  renderClothLabPanel,
  type ClothLabConfig,
} from './motion-cloth-lab';
export {
  ARCHETYPE_SCHEMA,
  SAMPLE_ARCHETYPES,
  resolveArchetype,
  validateArchetype,
  type ArchetypeColorway,
  type ArchetypeColorwaySlot,
  type ArchetypeFaceSet,
  type ArchetypeOutfitOption,
  type ArchetypeWardrobeOption,
  type ParahumanArchetype,
  type ParahumanRecipeDoc,
  type ResolvedArchetypeResult,
} from '@asset-studio/parahuman';

import { registerGnmFit, type GnmFit, type GnmFitRunner } from './parahuman-gnm';
export type { GnmFit, GnmFitRunner } from './parahuman-gnm';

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

import { garmentTargets, loadGarmentCatalog, type GarmentTextureSlot, type GarmentTexturesIndex } from './parahuman-garments';
export type { GarmentTextureSlot, GarmentTextureEntry, GarmentTexturesIndex } from './parahuman-garments';

export { hostNedoRunner, type NedoRunner } from '@asset-studio/parahuman';

export interface ParahumanConfigValue {
  nedoDrape?: NedoDrape | null;
  schema: 'parahuman/1';
  gnmFit?: GnmFit;
  preset?: string;
  gender?: 'male' | 'female';
  quality: HumanQuality;
  clothQuality?: HumanQuality;
  surfaceMode: SurfaceMode;
  /** Alias accepted when loading `parahuman.json` files produced by CLI pipelines. */
  surface?: SurfaceMode;
  pose: PoseName;
  wardrobe?: Partial<Record<WardrobeSlot, string>>;
  wardrobeTints?: Partial<Record<WardrobeSlot, string>>;
  garmentTextures?: Partial<Record<GarmentTextureSlot, string>>;
  garmentTints?: Partial<Record<GarmentTextureSlot, string>>;
  faceLayers?: Partial<FaceLayerSelection>;
  /** Brushwork. Left out when the character is not painted. */
  paint?: PaintSettings | null;
  texels?: TexelSettings;
  crunch?: CrunchSettings;
  params: Partial<HumanParams>;
}

export interface ParahumanEditorOptions {
  /** URL prefix where `mesh.aspack`, `skeleton.aspack`, etc. are served (e.g. `/parahuman-data/packs`). */
  packsUrl?: string;
  /** Optional URL prefix where `index.json` and `<slot>/<id>.glb` wardrobe pieces are served. */
  wardrobeUrl?: string;
  /** Optional product overlay wardrobe URLs merged on top of `wardrobeUrl` (later overlays win on duplicate slot/id). */
  wardrobeOverlayUrls?: string[];
  /** Optional URL prefix where `index.json` and `<garment>/<id>.png` canonical garment textures are served. */
  garmentsUrl?: string;
  /** Optional product overlay garment texture URLs merged on top of `garmentsUrl` (later overlays win on duplicate id). */
  garmentsOverlayUrls?: string[];
  /** Optional URL prefix where `index.json` and `<slot>/<id>.png` canonical face & iris layers are served. */
  facesUrl?: string;
  /** Optional product overlay face layer URLs merged on top of `facesUrl` (later overlays win on duplicate slot/id). */
  facesOverlayUrls?: string[];
  value?: Partial<ParahumanConfigValue>;
  referenceUrl?: string;
  onChange?: (value: ParahumanConfigValue) => void;
  onSave?: (value: ParahumanConfigValue) => void | Promise<void>;
  onReady?: (human: HumanModel) => void;
  onError?: (err: Error) => void;
}

export interface ParahumanClothLabServerRunner {
  label?: string;
  run: (cfg: ClothLabConfig) => Promise<void>;
}

export interface ParahumanEditorHandle extends ViewportHandle {
  getValue(): ParahumanConfigValue;
  setValue(next: Partial<ParahumanConfigValue>, newCharacter?: boolean): void;
  setOverlayUrls(overlays: { wardrobeUrls?: string[]; garmentsUrls?: string[]; facesUrls?: string[] }): void;
  setWardrobeOverlayUrls(urls: string[]): void;
  setNedoRunner(runner: NedoRunner | null): void;
  waitForDrape(): Promise<void>;
  setGnmFitRunner(runner: GnmFitRunner | null): void;
  setClothLabServerRunner(runner: ParahumanClothLabServerRunner | null): void;
  getHuman(): HumanModel | null;
  exportGlb(): Promise<ArrayBuffer>;
  exportVdtm(): ReturnType<typeof exportVdtmProfile>;
}

const SLOT_LABELS: Record<string, string> = {
  boots: 'Boots (L/R)',
  pauldrons: 'Pauldrons (L/R)',
  bracers: 'Bracers (L/R)',
  belt: 'Belt',
  head: 'Head (Custom)',
  helmet: 'Helmet',
  hat: 'Hat (Keep Hair)',
  horns: 'Horns',
  tusks: 'Tusks / Fangs',
  hair: 'Hair (Wig)',
  beard: 'Beard (3D)',
  neck: 'Neck / Kerchief',
  pack: 'Pack / Rucksack',
  satchel: 'Satchel / Pouch',
  bandolier: 'Bandolier / Strap',
  wings: 'Wings',
  tail: 'Tail',
};

function labelForWardrobeSlot(slot: string): string {
  if (SLOT_LABELS[slot]) return SLOT_LABELS[slot];
  return slot.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function mountParahumanEditor(
  container: HTMLElement,
  options: ParahumanEditorOptions = {},
): ParahumanEditorHandle {
  const identities = new Map<string, GnmFit>();
  function rememberFit(fit: GnmFit) {
    registerGnmFit(fit);
    identities.set(fit.id, fit);
  }
  if (options.value?.gnmFit) rememberFit(options.value.gnmFit);
  // setValue may deliver a saved recipe while the optional packs are still loading.
  let freshBody = !options.value?.schema && !options.value?.params && !options.value?.gnmFit && !options.value?.nedoDrape;
  const initialSanitized = sanitizeParamPatch(options.value?.params);
  if (initialSanitized.adjusted.length) {
    console.warn('[parahuman-editor] clamped/ignored initial params:', initialSanitized.adjusted);
  }
  const validSurface = (v: unknown): SurfaceMode | undefined =>
    v === 'styled' || v === 'blockout' || v === 'mannequin' || v === 'stick' ? v : undefined;
  const validQuality = (v: unknown): HumanQuality | undefined =>
    v === 'low' || v === 'medium' || v === 'high' ? v : undefined;
  const validPose = (v: unknown): PoseName | undefined =>
    typeof v === 'string' && POSE_PRESETS.some((p) => p.id === v) ? (v as PoseName) : undefined;

  const state: ParahumanConfigValue = {
    schema: 'parahuman/1',
    nedoDrape: options.value?.nedoDrape,
    preset: options.value?.preset ?? PRESETS[0]?.id ?? 'mpfb-wayfarer',
    quality: validQuality(options.value?.quality) ?? 'medium',
    clothQuality: validQuality(options.value?.clothQuality),
    surfaceMode: validSurface(options.value?.surfaceMode ?? options.value?.surface) ?? 'styled',
    pose: validPose(options.value?.pose) ?? 'portrait',
    wardrobe: { ...(options.value?.wardrobe ?? {}) },
    wardrobeTints: options.value?.wardrobeTints ? { ...options.value.wardrobeTints } : undefined,
    garmentTextures: options.value?.garmentTextures ? { ...options.value.garmentTextures } : undefined,
    garmentTints: options.value?.garmentTints ? { ...options.value.garmentTints } : undefined,
    crunch: structuredClone(options.value?.crunch),
    paint: readPaintSettings(options.value?.paint) ?? undefined,
    texels: options.value?.texels && texelSettings(options.value.texels),
    faceLayers: options.value?.faceLayers ? { ...options.value.faceLayers } : undefined,
    params: {
      ...(options.value?.preset ? presetParams(options.value.preset) : presetParams(PRESETS[0]?.id ?? 'mpfb-wayfarer')),
      ...initialSanitized.params,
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

  // Portrait expression & live animation state (non-destructive overlay on top of manual weights)
  const exprManual: Record<ExpressionName, number> = {
    blink_L: 0,
    blink_R: 0,
    mouth_open: 0,
    mouth_oh: 0,
    mouth_smile: 0,
    mouth_frown: 0,
    brow_up: 0,
    brow_furrow: 0,
  };
  const eyeLookManual = { yawDeg: 0, pitchDeg: 0 };
  const portraitAnim = {
    autoBlink: false,
    talkPreview: false,
    eyeDart: false,
  };
  let nextBlinkAt = performance.now() * 0.001 + 1.8;
  let blinkStartAt = -1;
  let nextDartAt = performance.now() * 0.001 + 1.2;
  let dartTargetYaw = 0;
  let dartTargetPitch = 0;
  let dartCurYaw = 0;
  let dartCurPitch = 0;
  let lastFrameSec = performance.now() * 0.001;

  const applyManualExpressions = () => {
    if (!human) return;
    human.setExpressions(exprManual);
    human.setEyeLook(eyeLookManual.yawDeg, eyeLookManual.pitchDeg);
  };

  const EXPRESSION_LABELS: Record<ExpressionName, string> = {
    blink_L: 'Blink L',
    blink_R: 'Blink R',
    mouth_open: 'Mouth Open (Jaw)',
    mouth_oh: 'Mouth Oh (Pucker)',
    mouth_smile: 'Smile',
    mouth_frown: 'Frown',
    brow_up: 'Brow Up',
    brow_furrow: 'Brow Furrow',
  };

  const MOOD_PRESETS: Array<{ label: string; weights: ExpressionWeights; yawDeg?: number; pitchDeg?: number }> = [
    { label: 'Neutral', weights: {} },
    { label: 'Happy', weights: { mouth_smile: 0.85, brow_up: 0.25 } },
    { label: 'Stern', weights: { brow_furrow: 0.75, mouth_frown: 0.35 } },
    { label: 'Surprised', weights: { brow_up: 0.95, mouth_open: 0.45, mouth_oh: 0.75 } },
    { label: 'Angry', weights: { brow_furrow: 1.0, mouth_frown: 0.8, mouth_open: 0.25 } },
    { label: 'Wink', weights: { blink_L: 1.0, mouth_smile: 0.65, brow_up: 0.2 } },
  ];

  container.innerHTML = `
    <div class="as-ed-shell">
      <div class="as-ed-toolbar">
        <strong class="as-ed-title">Parahuman</strong>
        <select class="as-ed-select" data-role="basis" aria-label="Body Kernel" title="Switch anatomical body kernel"></select>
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
        <select class="as-ed-select" data-role="cloth-fit" aria-label="Cloth fit" title="Loose cloth is cut larger so it gathers and folds. Fitted keeps the pattern's own shape." hidden>
          <option value="loose">Fit: Loose</option>
          <option value="fitted">Fit: Fitted</option>
        </select>
        <button type="button" class="as-ed-btn" data-act="settle-nedo" hidden>Settle cloth</button>
        <button type="button" class="as-ed-btn" data-act="reset-nedo" hidden>Reset drape</button>
        <select class="as-ed-select" data-role="pose" aria-label="Pose"></select>
        <button type="button" class="as-ed-btn" data-frame="full">Full</button>
        <button type="button" class="as-ed-btn" data-frame="head">Head</button>
        <button type="button" class="as-ed-btn" data-frame="side" title="Side profile head view for checking wig & eyewear silhouette">Side</button>
        <button type="button" class="as-ed-btn" data-frame="fps" title="First-person eye-anchor camera preview (enables Headless)">FPS Cam</button>
        <button type="button" class="as-ed-btn" data-act="toggle-headless" title="Hide head & neck skin regions and head accessories for FPS preview">Headless</button>
        <button type="button" class="as-ed-btn" data-act="toggle-clothes" title="Hide clothes for fast body editing; click again to re-drape all clothes">Hide Clothes</button>
        <button type="button" class="as-ed-btn active" data-act="toggle-preview-wear" aria-pressed="true" title="Cover bare skin with a plain top and shorts. Preview only: never saved or exported.">Cover</button>
        <button type="button" class="as-ed-btn" data-act="quick-attach" title="Toggle attachpoints & sockets overlay">Attachpoints</button>
        <span class="as-ed-spacer"></span>
        <select class="as-ed-select" data-role="glb-budget" aria-label="Dressed GLB triangle budget" title="Approximate triangle budget for the entire dressed export">
          <option value="">GLB: Original</option>
          <option value="20000">GLB: Nearby · 20k</option>
          <option value="8000">GLB: Crowd · 8k</option>
          <option value="3000">GLB: Distant · 3k</option>
        </select>
        <button type="button" class="as-ed-btn" data-act="export-glb">GLB</button>
        <button type="button" class="as-ed-btn active" data-act="save">Save</button>
      </div>
      <div class="as-ed-body">
        <div class="as-ed-viewport" data-role="stage">
          <img class="as-ed-ref" data-role="ref" style="display:none" alt="Reference overlay" />
          <div class="as-ed-labels" data-role="labels"></div>
          <div class="as-ed-status" data-role="status">Loading body packs…</div>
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
  const basisEl = container.querySelector<HTMLSelectElement>('[data-role="basis"]')!;
  const presetEl = container.querySelector<HTMLSelectElement>('[data-role="preset"]')!;
  const surfaceEl = container.querySelector<HTMLSelectElement>('[data-role="surface"]')!;
  const qualityEl = container.querySelector<HTMLSelectElement>('[data-role="quality"]')!;
  const clothQualityEl = container.querySelector<HTMLSelectElement>('[data-role="cloth-quality"]')!;
  const poseEl = container.querySelector<HTMLSelectElement>('[data-role="pose"]')!;
  const toggleClothesBtn = container.querySelector<HTMLButtonElement>('[data-act="toggle-clothes"]')!;
  const previewWearBtn = container.querySelector<HTMLButtonElement>('[data-act="toggle-preview-wear"]')!;
  const toggleHeadlessBtn = container.querySelector<HTMLButtonElement>('[data-act="toggle-headless"]')!;
  const fpsCamBtn = container.querySelector<HTMLButtonElement>('button[data-frame="fps"]')!;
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

  for (const p of POSE_PRESETS) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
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

  let refFitState = createRefFitPanelState();
  let gnmRunner: GnmFitRunner | undefined;
  const settleBtn = container.querySelector<HTMLButtonElement>('[data-act="settle-nedo"]')!;
  const resetBtn = container.querySelector<HTMLButtonElement>('[data-act="reset-nedo"]')!;
  const fitSelect = container.querySelector<HTMLSelectElement>('[data-role="cloth-fit"]')!;
  fitSelect.value = options.value?.nedoDrape?.report.fit ?? (options.value?.nedoDrape ? 'fitted' : 'loose');
  // The host is only needed where the browser has no WebGPU, such as a plain http LAN address.
  let nedoRunner: NedoRunner | null = null;
  const canSettle = () => Boolean(nedoRunner || (typeof navigator !== 'undefined' && 'gpu' in navigator));
  let settling: Promise<void> | null = null;
  let nedoNotice = '';

  function showDrape() {
    const report = state.nedoDrape?.report;
    fitSelect.hidden = !canSettle();
    fitSelect.disabled = Boolean(settling || clothesHidden);
    settleBtn.hidden = !canSettle() && !report && !nedoNotice;
    settleBtn.disabled = Boolean(settling || !canSettle() || clothesHidden);
    const settled = report && (report.fit === 'loose' ? 'Loose cloth' : 'Fitted cloth');
    settleBtn.textContent = settling ? 'Settling cloth…'
      : nedoNotice || (settled ? `${settled} · Settle again` : 'Pattern · Settle cloth');
    settleBtn.title = report ? `${report.device} · ${report.fabric} · ${report.steps} steps of ${report.iterations} iterations`
      : 'Settle the current outfit and save the result with the recipe';
    resetBtn.hidden = (!report && !nedoNotice) || !!settling;
    resetBtn.textContent = report ? 'Reset drape' : 'Use pattern';
    for (const action of ['export-glb', 'save']) {
      const button = container.querySelector<HTMLButtonElement>(`[data-act="${action}"]`)!;
      button.disabled = Boolean(settling || nedoNotice);
      button.title = settling ? 'Waiting for the cloth to settle' : nedoNotice ? 'Settle again or choose the pattern explicitly' : '';
    }
  }

  async function waitForDrape() {
    await settling;
    // Avoid saving the initial pattern under a requested settlement after an
    // error or edit. The toolbar offers either retrying or using the pattern.
    if (nedoNotice) throw new Error(nedoNotice + ' or choose the pattern explicitly.');
  }

  function restoreDrape() {
    if (human && !clothesHidden && human.surfaceMode === 'styled' && state.nedoDrape && !applyNedoDrape(human, state.nedoDrape)) {
      state.nedoDrape = null;
      nedoNotice = 'Cut changed · Settle again';
    }
    showDrape();
  }

  /** Swapping a garment's mesh must start from its own UVs, not ones moved to fit a painted texture. */
  function swapDrape(target: HumanModel, swap: () => boolean): boolean {
    for (const [name, mesh] of Object.entries(target.meshes)) if (name.startsWith('garment.') && !name.endsWith('.lining')) layOutGarment(target.meshes, mesh);
    const done = swap();
    applyGarmentTextures();
    return done;
  }

  function settleOutfit() {
    if (!human || !canSettle() || settling || clothesHidden) return;
    stopClothLab();
    const target = human, revision = fitRevision;
    const current = () => !disposed && human === target && fitRevision === revision;
    const fit = fitSelect.value === 'fitted' ? 'fitted' : 'loose';
    statusEl.style.display = 'none';
    settling = settleNedoDrape(target, (scene, opts, progress) => runNedo(scene, opts, nedoRunner, progress), { fit }, done => {
      if (current()) settleBtn.textContent = `Settling cloth… ${Math.round(done * 100)}%`;
    }).then(async result => {
      if (!current()) return;
      if (!swapDrape(target, () => applyNedoDrape(target, result))) {
        nedoNotice = 'Cut changed · Settle again';
        return;
      }
      state.nedoDrape = result;
      // Long loose hair comes to rest on the settled clothes. Without that it still hangs as it grew.
      settleBtn.textContent = 'Laying hair…';
      const hair = await settleHair(target, nedoRunner).catch(err => { console.warn('[parahuman] The hair was not laid down.', err); return null; });
      if (!current()) return;
      if (hair) state.nedoDrape = { ...result, hair };
      // The belt wraps the settled layers, which can differ from the
      // preliminary cut. Keep the live preview in sync with recipe reload.
      if (activePieces.belt) remountWardrobe();
      nedoNotice = '';
      notifyChange();
    }).catch(err => {
      if (!current()) return;
      nedoNotice = 'Settle failed · Retry';
      console.warn('[parahuman] The cloth settle failed. The previous drape was kept.', err);
      statusEl.textContent = err instanceof Error ? err.message : String(err);
      statusEl.style.display = '';
    }).finally(() => {
      if (revision !== fitRevision || disposed) return;
      settling = null;
      showDrape();
    });
    showDrape();
  }
  settleBtn.onclick = settleOutfit;
  resetBtn.onclick = () => {
    if (human) {
      const target = human;
      swapDrape(target, () => (resetNedoDrape(target), true));
    }
    if (activePieces.belt) remountWardrobe();
    state.nedoDrape = null;
    nedoNotice = '';
    showDrape();
    notifyChange();
  };

  let fitRevision = 0;
  // Embedded NeDO WebGPU Cloth Testing Lab (mirrors Motion Studio's Cloth Lab)
  let clothSwayEnabled = false;
  let clothServerRunner: ParahumanClothLabServerRunner | null = null;
  let clothServerBusy = false;
  const collectHumanSkinnedMeshes = (): THREE.SkinnedMesh[] => {
    if (!human) return [];
    const out: THREE.SkinnedMesh[] = [];
    human.root.traverse((obj) => {
      const sm = obj as THREE.SkinnedMesh;
      if (sm.isSkinnedMesh) out.push(sm);
    });
    return out;
  };
  const clothLab = new MotionClothLab({
    scene,
    renderer,
    getSkinnedMeshes: collectHumanSkinnedMeshes,
    getActiveSkeleton: () => human?.skeleton.skeleton ?? null,
    onStatus: (msg) => {
      statusEl.textContent = msg;
      statusEl.style.display = '';
    },
  });
  clothLab.setOnUpdate(() => {
    if (activeGroup === 'cloth') renderInspector();
  });
  const stopClothLab = () => {
    clothLab.stop();
    if (clothSwayEnabled && human) {
      human.root.rotation.y = 0;
      human.root.updateMatrixWorld(true);
    }
    clothSwayEnabled = false;
  };

  // Fast body-edit mode: temporarily hides all draped garments & clothing wardrobe so body/head sliders skip cloth sim
  const HIDDEN_OUTFIT_KEYS = [
    'outfit.top',
    'outfit.bottom',
    'outfit.cloak',
    'outfit.waistcoat',
    'outfit.belt',
    'outfit.armor',
    'outfit.bracers',
    'outfit.shoulderGuards',
    'outfit.kneeGuards',
    'outfit.shinGuards',
    'outfit.shoes',
    'outfit.hat',
  ] as const;
  type StashedOutfit = Pick<HumanParams, (typeof HIDDEN_OUTFIT_KEYS)[number]>;
  let clothesHidden = false;
  let stashedOutfit: StashedOutfit | null = null;

  function syncToggleClothesBtn(): void {
    toggleClothesBtn.classList.toggle('active', clothesHidden);
    toggleClothesBtn.textContent = clothesHidden ? 'Show Clothes' : 'Hide Clothes';
    toggleClothesBtn.title = clothesHidden
      ? 'Clothes hidden for fast body editing — click to restore and re-drape'
      : 'Hide clothes for fast body editing; click again to re-drape all clothes';
  }

  /** The brown of the shoes was set by picking them, not chosen as a colour. */
  let shoesStartedBrown = false;

  function setClothesHidden(hide: boolean, opts?: { skipUpdate?: boolean }): void {
    if (hide === clothesHidden) return;
    if (hide) {
      const src = human ? human.serialize() : state.params;
      stashedOutfit = {
        'outfit.top': (src['outfit.top'] ?? 'none') as HumanParams['outfit.top'],
        'outfit.bottom': (src['outfit.bottom'] ?? 'none') as HumanParams['outfit.bottom'],
        'outfit.cloak': (src['outfit.cloak'] ?? 'none') as HumanParams['outfit.cloak'],
        'outfit.waistcoat': (src['outfit.waistcoat'] ?? 'none') as HumanParams['outfit.waistcoat'],
        'outfit.belt': (src['outfit.belt'] ?? 'none') as HumanParams['outfit.belt'],
        'outfit.armor': (src['outfit.armor'] ?? 'none') as HumanParams['outfit.armor'],
        'outfit.bracers': (src['outfit.bracers'] ?? 'none') as HumanParams['outfit.bracers'],
        'outfit.shoulderGuards': (src['outfit.shoulderGuards'] ?? 'none') as HumanParams['outfit.shoulderGuards'],
        'outfit.kneeGuards': (src['outfit.kneeGuards'] ?? 'none') as HumanParams['outfit.kneeGuards'],
        'outfit.shinGuards': (src['outfit.shinGuards'] ?? 'none') as HumanParams['outfit.shinGuards'],
        'outfit.shoes': (src['outfit.shoes'] ?? 'barefoot') as HumanParams['outfit.shoes'],
        'outfit.hat': (src['outfit.hat'] ?? 'none') as HumanParams['outfit.hat'],
      };
      clothesHidden = true;
      syncToggleClothesBtn();
      if (!opts?.skipUpdate && human) {
        human.update({
          'outfit.top': 'none',
          'outfit.bottom': 'none',
          'outfit.cloak': 'none',
          'outfit.waistcoat': 'none',
          'outfit.belt': 'none',
          'outfit.armor': 'none',
          'outfit.bracers': 'none',
          'outfit.shoulderGuards': 'none',
          'outfit.kneeGuards': 'none',
          'outfit.shinGuards': 'none',
          'outfit.shoes': 'barefoot',
          'outfit.hat': 'none',
        });
        remountWardrobe();
        reapplyVisualOverlays();
        renderInspector();
      }
    } else {
      const restored = stashedOutfit;
      clothesHidden = false;
      stashedOutfit = null;
      syncToggleClothesBtn();
      if (!opts?.skipUpdate && human && restored) {
        human.update(restored);
        remountWardrobe();
        reapplyVisualOverlays();
        renderInspector();
      }
    }
  }

  // Reusable canonical garment texture state
  let garmentsOverlayUrls: string[] = [...(options.garmentsOverlayUrls ?? [])];
  let garmentsIndex: GarmentTexturesIndex | null = null;
  let garmentsRefreshSeq = 0;
  let garmentNearest = true;
  let snapRuntimeCut = false;
  const garmentTexLoader = new THREE.TextureLoader();
  const garmentTexCache = new Map<string, THREE.Texture>();
  const tintedGarmentTexCache = new Map<string, THREE.CanvasTexture>();

  // Closet Browser filter state
  let closetSlot = 'all';
  let closetSource: 'all' | 'base' | 'overlay' = 'all';
  let closetQuery = '';

  function snapToCanonicalRuntimeShell(forceSleeve?: 'short' | 'long'): void {
    if (!human) return;
    const p = human.params;
    const top = String(p['outfit.top'] ?? 'none');
    const neck = String(p['outfit.neckline'] ?? 'crew');
    const curSlv = typeof p['outfit.sleeveLength'] === 'number' ? p['outfit.sleeveLength'] : 1.0;
    const curHem = typeof p['outfit.hemLength'] === 'number' ? p['outfit.hemLength'] : 0.0;
    const wantLong = forceSleeve ? forceSleeve === 'long' : curSlv > 1.02 || (top === 'robe' && curHem <= -0.10);
    if (top === 'tunic') {
      if (wantLong) {
        human.set('outfit.sleeveLength', 1.26 as never);
        human.set('outfit.fit', 0.68 as never);
        human.set('outfit.fullness', 0.36 as never);
      } else {
        human.set('outfit.sleeveLength', 1.0 as never);
        human.set('outfit.fit', 0.45 as never);
        human.set('outfit.fullness', 0.50 as never);
      }
      human.set('outfit.hemLength', 0.0 as never);
      human.set('outfit.neckDepth', (neck === 'scoop' ? 0.055 : 0.0) as never);
    } else if (top === 'robe') {
      if (wantLong) {
        human.set('outfit.sleeveLength', 1.26 as never);
        human.set('outfit.hemLength', -0.18 as never);
        human.set('outfit.fit', 0.68 as never);
        human.set('outfit.fullness', 0.36 as never);
      } else {
        human.set('outfit.sleeveLength', 1.0 as never);
        human.set('outfit.hemLength', 0.0 as never);
        human.set('outfit.fit', 0.45 as never);
        human.set('outfit.fullness', 0.50 as never);
      }
      human.set('outfit.neckDepth', 0.0 as never);
    } else if (top === 'shirt') {
      human.set('outfit.sleeveLength', 1.0 as never);
      human.set('outfit.hemLength', 0.0 as never);
      human.set('outfit.fit', 0.65 as never);
      human.set('outfit.fullness', 0.35 as never);
    }
    remountWardrobe();
    reapplyVisualOverlays();
    renderInspector();
    notifyChange();
  }

  async function refreshGarmentsCatalog(): Promise<void> {
    const urls = [options.garmentsUrl, ...garmentsOverlayUrls].filter((u): u is string => Boolean(u && u.trim()));
    if (urls.length === 0) return;
    const seq = ++garmentsRefreshSeq;
    const index = await loadGarmentCatalog(urls);
    if (disposed || seq !== garmentsRefreshSeq || !index) return;
    garmentsIndex = index;
    applyGarmentTextures();
    if (activeGroup === 'outfit' || activeGroup === 'closet') renderInspector();
  }

  function applyGarmentTextures(): void {
    if (!human || human.surfaceMode !== 'styled') return;
    painter.lift();
    const slots: Array<{
      slot: GarmentTextureSlot;
      styleKey: 'outfit.top' | 'outfit.bottom' | 'outfit.cloak' | 'outfit.armor';
      colorKey: 'outfit.topColor' | 'outfit.bottomColor' | 'outfit.cloakColor' | 'outfit.armorColor';
    }> = [
      { slot: 'top', styleKey: 'outfit.top', colorKey: 'outfit.topColor' },
      { slot: 'bottom', styleKey: 'outfit.bottom', colorKey: 'outfit.bottomColor' },
      { slot: 'cloak', styleKey: 'outfit.cloak', colorKey: 'outfit.cloakColor' },
      { slot: 'armor', styleKey: 'outfit.armor', colorKey: 'outfit.armorColor' },
    ];
    for (const { slot, styleKey, colorKey } of slots) {
      const gStyle = String(human.params[styleKey] ?? 'none');
      if (gStyle === 'none') continue;
      const meshes = garmentTargets(human, slot);
      const all = human.meshes;
      if (meshes.length === 0) continue;
      const texId = state.garmentTextures?.[slot] ?? '';
      const entry = texId ? garmentsIndex?.textures.find((t) => t.id === texId) : undefined;
      for (const mesh of meshes) {
        const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial | undefined;
        if (!mat) continue;
        const resolvedBase = (entry?.sourceUrl ?? options.garmentsUrl ?? '').replace(/\/+$/, '');
        if (!entry || !resolvedBase) {
          layOutGarment(all, mesh);
          if (mat.userData.__asGarmentTex) {
            mat.map = mat.userData.__asOrigMap ?? null;
            mat.color.set(String(human.params[colorKey] ?? '#666666'));
            mat.userData.__asGarmentTex = false;
            mat.needsUpdate = true;
          }
          continue;
        }
        if (!mat.userData.__asGarmentTex) {
          mat.userData.__asOrigMap = mat.map ?? null;
        }
        const url = `${resolvedBase}/${entry.file}`;
        const cached = garmentTexCache.get(url);
        const useNearest = garmentNearest || Boolean(entry.pixelated);
        const tintHex = entry.tintable
          ? (state.garmentTints?.[slot]?.trim() || String(human.params[colorKey] ?? '').trim() || entry.defaultTint?.trim() || '')
          : '';
        const bindTex = (tex: THREE.Texture) => {
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.flipY = false;
          if (useNearest) {
            tex.minFilter = THREE.NearestFilter;
            tex.magFilter = THREE.NearestFilter;
            tex.generateMipmaps = false;
          } else {
            tex.minFilter = THREE.LinearMipmapLinearFilter;
            tex.magFilter = THREE.LinearFilter;
            tex.generateMipmaps = true;
          }
          tex.needsUpdate = true;
          let activeMap: THREE.Texture = tex;
          if (tintHex && tintHex.toLowerCase() !== '#ffffff') {
            const cacheKey = `${url}|${tintHex.toLowerCase()}|${useNearest ? '1' : '0'}`;
            let tinted = tintedGarmentTexCache.get(cacheKey);
            if (!tinted) {
              const built = createShadowPreservingTintedTexture(tex, tintHex, { nearest: useNearest });
              if (built) {
                tintedGarmentTexCache.set(cacheKey, built);
                tinted = built;
              }
            }
            if (tinted) activeMap = tinted;
          }
          layOutGarment(all, mesh, entry, tex);
          mat.map = activeMap;
          mat.color.set(0xffffff);
          mat.userData.__asGarmentTex = true;
          mat.needsUpdate = true;
        };
        if (cached) {
          bindTex(cached);
        } else {
          garmentTexLoader.load(url, (tex) => {
            if (disposed) {
              tex.dispose();
              return;
            }
            garmentTexCache.set(url, tex);
            // Re-run applyGarmentTextures() so if meshes were rebuilt while loading we bind to the live material.
            applyGarmentTextures();
          });
        }
      }
    }
    painter.refresh();
  }

  // Live canonical-UV Face & Skin Layer Compositor state
  const faceState = createFaceCompositorState();
  let faceSelection: FaceLayerSelection = {
    ...DEFAULT_FACE_SELECTION,
    ...(options.value?.faceLayers ?? {}),
  };
  let faceReady = Promise.resolve();

  function scheduleFaceLayers(): void {
    if (!human || disposed || human.surfaceMode !== 'styled') return;
    painter.lift();
    faceReady = applyFaceLayersLive(human, human.params, layersUnderPaint(faceSelection, painter.value !== null), options.facesUrl ?? '', faceState);
    painter.refresh();
  }

  // Brushwork over whatever the figure wears. It repaints itself when the figure changes.
  const painter = createFigurePainter({
    figure: () => (disposed ? null : human),
    face: () => faceSelection,
    settled: () => faceReady,
    onWear() {
      applyMaterialDebugFlags();
      if (activeGroup === 'texels') renderInspector();
    },
    onStatus: (status) => paintPanel.show(status),
  });
  const paintPanel = new PaintPanel(painter);
  function setPaint(next: PaintSettings | null): void {
    const was = painter.value !== null;
    state.paint = next ?? undefined;
    painter.set(next);
    // The skin under the paint is composited differently.
    if (was !== (next !== null)) scheduleFaceLayers();
  }

  /** Re-bind all live visual overlays (garment textures, face/skin layers, debug material flags, expressions) after any surface rebuild. */
  function reapplyVisualOverlays(): void {
    restoreDrape();
    if (!human || disposed) return;
    applyGarmentTextures();
    scheduleFaceLayers();
    applyMaterialDebugFlags();
    applyManualExpressions();
  }

  let facesOverlayUrls: string[] = [...(options.facesOverlayUrls ?? [])];
  let facesRefreshSeq = 0;

  async function refreshFacesCatalog(): Promise<void> {
    const urls = [options.facesUrl, ...facesOverlayUrls].filter((u): u is string => Boolean(u && u.trim()));
    if (urls.length === 0) return;
    const seq = ++facesRefreshSeq;
    const merged = await loadMergedFacesIndex(urls);
    if (disposed || seq !== facesRefreshSeq) return;
    faceState.index = merged;
    faceState.compositeKey = '';
    scheduleFaceLayers();
    if (activeGroup === 'style' || activeGroup === 'closet') renderInspector();
  }

  // Wardrobe state & piece cache
  let wardrobeOverlayUrls: string[] = [...(options.wardrobeOverlayUrls ?? [])];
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

  let headlessMode = false;
  let previewWear = true;
  let fpsCamActive = false;
  let restoreHeadAfterInspection = false;

  const setHeadlessMode = (enabled: boolean) => {
    const next = Boolean(enabled);
    if (next === headlessMode && human?.headless === next) return;
    headlessMode = next;
    toggleHeadlessBtn.classList.toggle('active', headlessMode);
    if (!human) return;
    const hadBoots = Boolean(mountedWardrobe && state.wardrobe?.boots);
    human.setHeadless(headlessMode);
    if (!headlessMode && hadBoots) {
      remountWardrobe();
    }
  };

  const frameView = (kind: 'full' | 'head' | 'side' | 'fps') => {
    const h = human?.anatomy.height ?? 1.7;
    if (kind === 'fps') {
      if (!fpsCamActive) restoreHeadAfterInspection = activeGroup === 'texels' && !headlessMode;
      fpsCamActive = true;
      fpsCamBtn.classList.add('active');
      setHeadlessMode(true);
      camera.fov = 72;
      camera.near = 0.03;
      camera.updateProjectionMatrix();
      const eye = new THREE.Vector3(0, h * 0.91, 0.08);
      if (human) {
        human.root.updateMatrixWorld(true);
        try {
          const eL = human.getLandmarkWorld('eye.L');
          const eR = human.getLandmarkWorld('eye.R');
          eye.copy(eL).add(eR).multiplyScalar(0.5);
        } catch {
          human.getEyeAnchorRest(eye);
        }
      }
      // Tether eye camera slightly forward of collar/neck plane so looking straight down inspects torso, cuffs, and boots cleanly
      camera.position.set(eye.x, eye.y, eye.z + 0.06);
      controls.target.set(eye.x, eye.y - 0.24, eye.z + 0.58);
    } else {
      if (fpsCamActive) {
        fpsCamActive = false;
        if (restoreHeadAfterInspection) setHeadlessMode(false);
        restoreHeadAfterInspection = false;
        fpsCamBtn.classList.remove('active');
        camera.fov = 34;
        camera.near = 0.02;
        camera.updateProjectionMatrix();
      }
      if (kind === 'head') {
        controls.target.set(0, h * 0.9, 0);
        camera.position.set(0.05, h * 0.92, 0.72);
      } else if (kind === 'side') {
        controls.target.set(0, h * 0.89, 0);
        camera.position.set(0.74, h * 0.90, 0.04);
      } else {
        controls.target.set(0, h * 0.5, 0);
        camera.position.set(0.35, h * 0.58, h * 1.9);
      }
    }
    controls.update();
  };
  frameView('full');

  const snapshotValue = (): ParahumanConfigValue => {
    const cleanWardrobe: Partial<Record<WardrobeSlot, string>> = {};
    for (const [slot, id] of Object.entries(state.wardrobe ?? {})) {
      if (id) cleanWardrobe[slot] = id;
    }
    const cleanWardrobeTints: Partial<Record<WardrobeSlot, string>> = {};
    for (const [slot, hex] of Object.entries(state.wardrobeTints ?? {})) {
      if (hex && cleanWardrobe[slot]) cleanWardrobeTints[slot] = hex;
    }
    const cleanGarmentTints: Partial<Record<GarmentTextureSlot, string>> = {};
    for (const [slot, hex] of Object.entries(state.garmentTints ?? {})) {
      if (hex) cleanGarmentTints[slot as GarmentTextureSlot] = hex;
    }
    const baseParams = human ? human.serialize() : { ...state.params };
    // Never wipe out a character's saved outfit if saved while "Hide Clothes" body-edit mode is active
    const savedParams = clothesHidden && stashedOutfit ? { ...baseParams, ...stashedOutfit } : baseParams;
    return {
      ...state,
      gnmFit: identities.get(savedParams['frame.basis'] ?? ''),
      crunch: structuredClone(state.crunch),
      paint: painter.value ? structuredClone(painter.value) : undefined,
      texels: state.texels && texelSettings(state.texels),
      pose: validPose(state.pose) ?? 'portrait',
      wardrobe: Object.keys(cleanWardrobe).length ? cleanWardrobe : undefined,
      wardrobeTints: Object.keys(cleanWardrobeTints).length ? cleanWardrobeTints : undefined,
      garmentTints: Object.keys(cleanGarmentTints).length ? cleanGarmentTints : undefined,
      faceLayers: hasActiveFaceLayers(faceSelection) ? { ...faceSelection } : undefined,
      params: savedParams,
    };
  };

  const crunch = new CrunchPanel();
  const notifyChange = (keepPreview = false) => {
    if (!keepPreview) crunch.invalidate();
    showDrape();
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
      const hairTint = String(human.serialize()['style.hairColor'] ?? '#ffffff');
      const beardTint = faceSelection.facialHairColor || hairTint;
      // While "Hide Clothes" is active, keep only hair/beard mounted so body sculpting stays fast and unobstructed
      const piecesToMount: Partial<Record<WardrobeSlot, LoadedWardrobePiece>> = clothesHidden
        ? {
            ...(activePieces.hair ? { hair: activePieces.hair } : {}),
            ...(activePieces.beard ? { beard: activePieces.beard } : {}),
          }
        : activePieces;
      mountedWardrobe = mountWardrobeOnHuman(human, piecesToMount, liveTweaks, debug.wireframe, debug.cullOccluded, {
        beardColor: beardTint,
        hairColor: hairTint,
        wardrobeTints: state.wardrobeTints,
      });
      human.setExpressions(human.getExpressions());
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
    if (!options.wardrobeUrl && !(wardrobeOverlayUrls.length)) return;
    const key = `${slot}/${pieceId}`;
    let loaded = pieceCache.get(key);
    if (!loaded) {
      statusEl.textContent = `Loading wardrobe ${key}…`;
      statusEl.style.display = 'flex';
      try {
        const entry = wardrobeIndex?.pieces.find((p) => p.slot === slot && p.id === pieceId);
        loaded = await loadWardrobePiece(options.wardrobeUrl ?? wardrobeOverlayUrls[0] ?? '', slot, pieceId, entry);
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

  let wardrobeRefreshSeq = 0;

  async function refreshWardrobeCatalog(): Promise<void> {
    const urls = [options.wardrobeUrl, ...wardrobeOverlayUrls].filter((u): u is string => Boolean(u && u.trim()));
    if (urls.length === 0) return;
    const seq = ++wardrobeRefreshSeq;
    try {
      const nextIndex = urls.length > 1 ? await fetchMergedWardrobeIndex(urls) : await fetchWardrobeIndex(urls[0]);
      if (disposed || seq !== wardrobeRefreshSeq) return;
      wardrobeIndex = nextIndex;
      wardrobeLoadErr = '';
      // Auto-load any pre-configured wardrobe slots (built-in or custom) from initial/loaded value
      const missing: string[] = [];
      for (const [slot, pid] of Object.entries(state.wardrobe ?? {})) {
        if (!pid) continue;
        const key = `${slot}/${pid}`;
        if (!pieceCache.has(key)) {
          const entry = wardrobeIndex.pieces.find((p) => p.slot === slot && p.id === pid);
          try {
            const loaded = await loadWardrobePiece(urls[0], slot, pid, entry);
            if (disposed || seq !== wardrobeRefreshSeq) return;
            pieceCache.set(key, loaded);
          } catch {
            missing.push(key);
            continue;
          }
        }
        activePieces[slot] = pieceCache.get(key);
      }
      if (missing.length) {
        wardrobeLoadErr = `Missing wardrobe pieces: ${missing.join(', ')}`;
      }
      remountWardrobe();
    } catch (err) {
      if (disposed || seq !== wardrobeRefreshSeq) return;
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
      headless: headlessMode,
      previewWear,
    });
    human.setPose(prevPose);
    scene.add(human.root);
    remountWardrobe();
    applyGarmentTextures();
    scheduleFaceLayers();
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

    const discoveredSlots = new Set<string>(WARDROBE_SLOTS);
    for (const p of wardrobeIndex?.pieces ?? []) discoveredSlots.add(p.slot);
    for (const s of Object.keys(state.wardrobe ?? {})) discoveredSlots.add(s);

    for (const slot of discoveredSlots) {
      const pieces = (wardrobeIndex?.pieces ?? []).filter((p) => p.slot === slot);
      const activeId = state.wardrobe?.[slot] ?? '';
      // Hide empty optional frontier slots unless pieces exist or a piece is currently selected
      if (pieces.length === 0 && !activeId && !['boots', 'pauldrons', 'bracers', 'belt', 'helmet', 'hair', 'beard'].includes(slot)) {
        continue;
      }
      const details = document.createElement('details');
      details.className = 'as-ed-section';
      details.open = true;
      const summary = document.createElement('summary');
      summary.className = 'as-ed-section-title';
      const slotLabel = labelForWardrobeSlot(slot);
      summary.textContent = activeId ? `${slotLabel} · ${activeId}` : slotLabel;
      const body = document.createElement('div');
      body.className = 'as-ed-section-body';

      const sel = document.createElement('select');
      sel.className = 'as-ed-select';
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '(Procedural / None)';
      sel.appendChild(noneOpt);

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
        const tintTag = loaded.meta.tintable || loaded.meta.fit?.tintable ? ' · tintable' : '';
        metaRow.textContent = `${loaded.meta.source ?? 'library'} · ${loaded.meta.tris ?? '?'} tris · ${loaded.meta.uvIslands ?? '?'} UV islands${tintTag}`;
        body.appendChild(metaRow);

        // Live 4-metric Wig Silhouette / Fit Checker badge + one-click suggested fit nudge
        if (slot === 'hair') {
          const wigDbg = mountedWardrobe?.debugSlots.find((d) => d.slot === 'hair')?.wigFit;
          if (wigDbg) {
            const fitBox = document.createElement('div');
            fitBox.style.cssText = wigDbg.ok
              ? 'margin:4px 0;padding:6px 8px;border-radius:6px;background:rgba(16,185,129,0.12);border:1px solid rgba(16,185,129,0.35);font-size:11px;line-height:1.45;'
              : 'margin:4px 0;padding:6px 8px;border-radius:6px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.45);font-size:11px;line-height:1.45;';
            const headLine = document.createElement('div');
            headLine.style.fontWeight = '600';
            headLine.style.color = wigDbg.ok ? '#34d399' : '#fbbf24';
            headLine.textContent = wigDbg.ok
              ? 'Wig Silhouette: OK'
              : `Wig Fit Warn: ${wigDbg.flags.join(', ')}`;
            const metricsLine = document.createElement('div');
            metricsLine.style.color = '#cbd5e1';
            metricsLine.textContent = `coneR ${wigDbg.coneR.toFixed(2)} · lift ${wigDbg.liftMm >= 0 ? '+' : ''}${wigDbg.liftMm.toFixed(1)}mm · depthR ${wigDbg.depthR.toFixed(2)} · fore ${wigDbg.foreOverhangMm >= 0 ? '+' : ''}${wigDbg.foreOverhangMm.toFixed(1)}mm · back ${wigDbg.backBulgeMm.toFixed(1)}mm`;
            fitBox.append(headLine, metricsLine);
            if (wigDbg.suggestedFit) {
              const btnRow = document.createElement('div');
              btnRow.style.cssText = 'display:flex;gap:6px;margin-top:5px;flex-wrap:wrap;';
              const applyBtn = document.createElement('button');
              applyBtn.type = 'button';
              applyBtn.className = 'as-ed-btn';
              applyBtn.style.cssText = 'font-size:10px;padding:2px 6px;';
              applyBtn.textContent = 'Apply Suggested Fit';
              applyBtn.title = `scaleMult: [${wigDbg.suggestedFit.scaleMult.join(', ')}], offsetM: [${wigDbg.suggestedFit.offsetM.join(', ')}]`;
              applyBtn.addEventListener('click', () => {
                const sf = wigDbg.suggestedFit!;
                loaded.meta.fit = {
                  ...(loaded.meta.fit ?? {}),
                  scaleMult: [...sf.scaleMult],
                  offsetM: [...sf.offsetM],
                };
                delete liveTweaks.hair;
                remountWardrobe();
                renderInspector();
              });
              const sideBtn = document.createElement('button');
              sideBtn.type = 'button';
              sideBtn.className = 'as-ed-btn';
              sideBtn.style.cssText = 'font-size:10px;padding:2px 6px;';
              sideBtn.textContent = 'Check Side';
              sideBtn.addEventListener('click', () => frameView('side'));
              btnRow.append(applyBtn, sideBtn);
              fitBox.appendChild(btnRow);
            }
            body.appendChild(fitBox);
          }
        }

        if (loaded.meta.tintable || loaded.meta.fit?.tintable) {
          const tintRow = document.createElement('label');
          tintRow.className = 'as-ed-row';
          const tintLbl = document.createElement('span');
          tintLbl.className = 'as-ed-label';
          tintLbl.textContent = 'Dye tint';
          const tintWrap = document.createElement('div');
          tintWrap.style.display = 'flex';
          tintWrap.style.gap = '6px';
          tintWrap.style.alignItems = 'center';
          const tintInp = document.createElement('input');
          tintInp.type = 'color';
          const fallbackTint =
            slot === 'hair' || slot === 'beard'
              ? String(human?.params['style.hairColor'] ?? '#5a3d28')
              : (loaded.meta.defaultTint ?? '#5a4d3f');
          tintInp.value = state.wardrobeTints?.[slot] || fallbackTint;
          tintInp.addEventListener('input', () => {
            state.wardrobeTints = { ...(state.wardrobeTints ?? {}), [slot]: tintInp.value };
            remountWardrobe();
            notifyChange();
          });
          const rstTint = document.createElement('button');
          rstTint.type = 'button';
          rstTint.className = 'as-ed-btn';
          rstTint.style.fontSize = '10px';
          rstTint.style.padding = '2px 5px';
          rstTint.textContent = 'Auto';
          rstTint.addEventListener('click', () => {
            if (state.wardrobeTints) {
              const next = { ...state.wardrobeTints };
              delete next[slot];
              state.wardrobeTints = Object.keys(next).length ? next : undefined;
            }
            remountWardrobe();
            renderInspector();
            notifyChange();
          });
          tintWrap.append(tintInp, rstTint);
          tintRow.append(tintLbl, tintWrap);
          body.appendChild(tintRow);
        }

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

  function renderPortraitTab(): void {
    const moodSec = document.createElement('details');
    moodSec.className = 'as-ed-section';
    moodSec.open = true;
    const moodSum = document.createElement('summary');
    moodSum.className = 'as-ed-section-title';
    moodSum.textContent = 'Portrait Mood & Live Animation';
    const moodBody = document.createElement('div');
    moodBody.className = 'as-ed-section-body';

    const pillBar = document.createElement('div');
    pillBar.style.display = 'flex';
    pillBar.style.flexWrap = 'wrap';
    pillBar.style.gap = '4px';
    pillBar.style.marginBottom = '8px';
    for (const preset of MOOD_PRESETS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'as-ed-btn';
      btn.style.fontSize = '11px';
      btn.style.padding = '3px 7px';
      btn.textContent = preset.label;
      btn.addEventListener('click', () => {
        for (const k of EXPRESSION_NAMES) {
          exprManual[k] = preset.weights[k] ?? 0;
        }
        if (preset.yawDeg !== undefined) eyeLookManual.yawDeg = preset.yawDeg;
        if (preset.pitchDeg !== undefined) eyeLookManual.pitchDeg = preset.pitchDeg;
        applyManualExpressions();
        renderInspector();
      });
      pillBar.appendChild(btn);
    }
    const frameBtn = document.createElement('button');
    frameBtn.type = 'button';
    frameBtn.className = 'as-ed-btn active';
    frameBtn.style.fontSize = '11px';
    frameBtn.style.padding = '3px 7px';
    frameBtn.textContent = 'Frame Head';
    frameBtn.addEventListener('click', () => frameView('head'));
    pillBar.appendChild(frameBtn);
    moodBody.appendChild(pillBar);

    const makeToggle = (label: string, key: keyof typeof portraitAnim) => {
      const row = document.createElement('label');
      row.className = 'as-ed-check-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = portraitAnim[key];
      cb.addEventListener('change', () => {
        portraitAnim[key] = cb.checked;
        if (!portraitAnim.autoBlink && !portraitAnim.talkPreview && !portraitAnim.eyeDart) {
          applyManualExpressions();
        }
      });
      const txt = document.createElement('span');
      txt.textContent = label;
      row.append(cb, txt);
      moodBody.appendChild(row);
    };
    makeToggle('Auto-Blink (Natural Interval)', 'autoBlink');
    makeToggle('Talk / Lip-Sync Preview', 'talkPreview');
    makeToggle('Eye Dart (Idle Gaze)', 'eyeDart');

    moodSec.append(moodSum, moodBody);
    controlsEl.appendChild(moodSec);

    const exprSec = document.createElement('details');
    exprSec.className = 'as-ed-section';
    exprSec.open = true;
    const exprSum = document.createElement('summary');
    exprSum.className = 'as-ed-section-title';
    exprSum.textContent = 'Facial Blendshapes (glTF Morph Targets)';
    const exprBody = document.createElement('div');
    exprBody.className = 'as-ed-section-body';

    for (const name of EXPRESSION_NAMES) {
      const row = document.createElement('label');
      row.className = 'as-ed-row';
      const lbl = document.createElement('span');
      lbl.className = 'as-ed-label';
      lbl.textContent = EXPRESSION_LABELS[name];
      const wrap = document.createElement('div');
      wrap.className = 'as-ed-range-wrap';
      const inp = document.createElement('input');
      inp.type = 'range';
      inp.min = '0';
      inp.max = '1';
      inp.step = '0.01';
      inp.value = String(exprManual[name]);
      const valEl = document.createElement('span');
      valEl.className = 'as-ed-val';
      valEl.textContent = exprManual[name].toFixed(2);
      inp.addEventListener('input', () => {
        const v = Number(inp.value);
        exprManual[name] = v;
        valEl.textContent = v.toFixed(2);
        applyManualExpressions();
      });
      wrap.append(inp, valEl);
      row.append(lbl, wrap);
      exprBody.appendChild(row);
    }
    exprSec.append(exprSum, exprBody);
    controlsEl.appendChild(exprSec);

    const eyeSec = document.createElement('details');
    eyeSec.className = 'as-ed-section';
    eyeSec.open = true;
    const eyeSum = document.createElement('summary');
    eyeSum.className = 'as-ed-section-title';
    eyeSum.textContent = 'Eye Gaze (3D Eyeballs)';
    const eyeBody = document.createElement('div');
    eyeBody.className = 'as-ed-section-body';

    const makeGazeSlider = (label: string, key: 'yawDeg' | 'pitchDeg', min: number, max: number) => {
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
      inp.step = '0.5';
      inp.value = String(eyeLookManual[key]);
      const valEl = document.createElement('span');
      valEl.className = 'as-ed-val';
      valEl.textContent = `${eyeLookManual[key].toFixed(0)}°`;
      inp.addEventListener('input', () => {
        const v = Number(inp.value);
        eyeLookManual[key] = v;
        valEl.textContent = `${v.toFixed(0)}°`;
        applyManualExpressions();
      });
      wrap.append(inp, valEl);
      row.append(lbl, wrap);
      eyeBody.appendChild(row);
    };
    makeGazeSlider('Look Left / Right', 'yawDeg', -26, 26);
    makeGazeSlider('Look Down / Up', 'pitchDeg', -16, 16);

    const rstEyeBtn = document.createElement('button');
    rstEyeBtn.type = 'button';
    rstEyeBtn.className = 'as-ed-btn';
    rstEyeBtn.style.marginTop = '4px';
    rstEyeBtn.style.fontSize = '11px';
    rstEyeBtn.textContent = 'Center Eyes';
    rstEyeBtn.addEventListener('click', () => {
      eyeLookManual.yawDeg = 0;
      eyeLookManual.pitchDeg = 0;
      applyManualExpressions();
      renderInspector();
    });
    eyeBody.appendChild(rstEyeBtn);

    eyeSec.append(eyeSum, eyeBody);
    controlsEl.appendChild(eyeSec);
  }

  function renderClosetTab(): void {
    const baseGarmentUrl = (options.garmentsUrl ?? '').replace(/\/+$/, '');
    const baseWardrobeUrl = (options.wardrobeUrl ?? '').replace(/\/+$/, '');
    const baseFacesUrl = (options.facesUrl ?? '').replace(/\/+$/, '');
    const isOverlayUrl = (sourceUrl: string | undefined, baseUrl: string): boolean => {
      if (!sourceUrl) return false;
      const clean = sourceUrl.replace(/\/+$/, '');
      return Boolean(baseUrl && clean !== baseUrl);
    };

    // Try-on mannequin quick bar
    const tryBar = document.createElement('div');
    tryBar.style.display = 'flex';
    tryBar.style.flexWrap = 'wrap';
    tryBar.style.gap = '4px';
    tryBar.style.marginBottom = '8px';
    const tryLabel = document.createElement('span');
    tryLabel.className = 'as-ed-meta';
    tryLabel.style.alignSelf = 'center';
    tryLabel.textContent = 'Try-on:';
    tryBar.appendChild(tryLabel);
    const applyTryOnMannequin = (gender: 'male' | 'female') => {
      if (!human) return;
      if (clothesHidden) setClothesHidden(false, { skipUpdate: true });
      const base = presetParams('mpfb-wayfarer');
      human.update({
        ...base,
        'body.gender': gender === 'female' ? 0 : 1,
        'body.archetype': 'neutral',
        'frame.height': gender === 'female' ? 1.66 : 1.76,
      });
      state.gender = gender;
      remountWardrobe();
      reapplyVisualOverlays();
      notifyChange();
    };
    for (const [label, fn] of [
      ['Mannequin M', () => applyTryOnMannequin('male')],
      ['Mannequin F', () => applyTryOnMannequin('female')],
      [
        'Reload',
        () => {
          void refreshGarmentsCatalog();
          void refreshWardrobeCatalog();
          void refreshFacesCatalog();
        },
      ],
    ] as Array<[string, () => void]>) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'as-ed-btn';
      b.style.fontSize = '11px';
      b.textContent = label;
      b.addEventListener('click', fn);
      tryBar.appendChild(b);
    }
    controlsEl.appendChild(tryBar);

    // Search + Source filter row
    const filterRow = document.createElement('div');
    filterRow.style.display = 'flex';
    filterRow.style.gap = '6px';
    filterRow.style.marginBottom = '6px';
    const searchInp = document.createElement('input');
    searchInp.type = 'search';
    searchInp.placeholder = 'Filter by name or tag…';
    searchInp.value = closetQuery;
    searchInp.style.flex = '1';
    searchInp.style.minWidth = '0';
    searchInp.style.background = '#0f1623';
    searchInp.style.color = '#e5ecf6';
    searchInp.style.border = '1px solid #2a364d';
    searchInp.style.borderRadius = '4px';
    searchInp.style.padding = '4px 6px';
    searchInp.style.fontSize = '11px';
    searchInp.addEventListener('input', () => {
      closetQuery = searchInp.value;
      renderClosetList();
    });
    const srcSel = document.createElement('select');
    srcSel.className = 'as-ed-select';
    srcSel.style.width = 'auto';
    for (const [v, lbl] of [
      ['all', 'All'],
      ['overlay', 'Overlay'],
      ['base', 'Base'],
    ] as const) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = lbl;
      srcSel.appendChild(o);
    }
    srcSel.value = closetSource;
    srcSel.addEventListener('change', () => {
      closetSource = srcSel.value as 'all' | 'base' | 'overlay';
      renderClosetList();
    });
    filterRow.append(searchInp, srcSel);
    controlsEl.appendChild(filterRow);

    // Slot filter pills
    const slotSet = new Set<string>(['all', 'top', 'bottom', 'cloak', 'armor', 'hat', 'horns', 'wings', 'tail', 'boots', 'belt', 'hair', 'beard', 'faces']);
    for (const p of wardrobeIndex?.pieces ?? []) slotSet.add(p.slot);
    const pillBar = document.createElement('div');
    pillBar.style.display = 'flex';
    pillBar.style.flexWrap = 'wrap';
    pillBar.style.gap = '4px';
    pillBar.style.marginBottom = '8px';
    const slotButtons = new Map<string, HTMLButtonElement>();
    for (const sl of slotSet) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `as-ed-btn ${sl === closetSlot ? 'active' : ''}`;
      b.style.fontSize = '10.5px';
      b.style.padding = '2px 6px';
      b.textContent = sl === 'all' ? 'All' : sl === 'cloak' ? 'Cloak/Coat' : sl === 'faces' ? 'Faces' : sl;
      b.addEventListener('click', () => {
        closetSlot = sl;
        for (const [k, btn] of slotButtons) btn.classList.toggle('active', k === closetSlot);
        renderClosetList();
      });
      slotButtons.set(sl, b);
      pillBar.appendChild(b);
    }
    controlsEl.appendChild(pillBar);

    const listWrap = document.createElement('div');
    listWrap.style.display = 'flex';
    listWrap.style.flexDirection = 'column';
    listWrap.style.gap = '6px';
    controlsEl.appendChild(listWrap);

    const renderClosetList = () => {
      listWrap.innerHTML = '';
      const q = closetQuery.trim().toLowerCase();
      const matchesQuery = (id: string, label?: string, tags?: string[]) => {
        if (!q) return true;
        if (id.toLowerCase().includes(q)) return true;
        if (label && label.toLowerCase().includes(q)) return true;
        return Boolean(tags?.some((t) => t.toLowerCase().includes(q)));
      };
      const matchesSource = (isOv: boolean) =>
        closetSource === 'all' || (closetSource === 'overlay' ? isOv : !isOv);

      const makeCard = (opts: {
        title: string;
        subtitle: string;
        badges: string[];
        active: boolean;
        onTry: () => void;
        tintControl?: { hex: string; onTint: (hex: string) => void; onReset: () => void };
      }) => {
        const card = document.createElement('div');
        card.style.border = `1px solid ${opts.active ? '#38bdf8' : '#263248'}`;
        card.style.background = opts.active ? 'rgba(56,189,248,0.10)' : 'rgba(15,22,35,0.75)';
        card.style.borderRadius = '6px';
        card.style.padding = '6px 8px';
        card.style.display = 'flex';
        card.style.flexDirection = 'column';
        card.style.gap = '4px';

        const topRow = document.createElement('div');
        topRow.style.display = 'flex';
        topRow.style.alignItems = 'center';
        topRow.style.justifyContent = 'space-between';
        topRow.style.gap = '6px';
        const titleEl = document.createElement('strong');
        titleEl.style.fontSize = '11.5px';
        titleEl.style.color = '#e5ecf6';
        titleEl.textContent = opts.title;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `as-ed-btn ${opts.active ? 'active' : ''}`;
        btn.style.fontSize = '10.5px';
        btn.style.padding = '2px 7px';
        btn.textContent = opts.active ? 'Equipped' : 'Try On';
        btn.addEventListener('click', opts.onTry);
        topRow.append(titleEl, btn);

        const subEl = document.createElement('div');
        subEl.className = 'as-ed-meta';
        subEl.textContent = opts.subtitle;

        const badgeRow = document.createElement('div');
        badgeRow.style.display = 'flex';
        badgeRow.style.flexWrap = 'wrap';
        badgeRow.style.gap = '4px';
        for (const b of opts.badges) {
          const sp = document.createElement('span');
          sp.style.fontSize = '10px';
          sp.style.padding = '1px 5px';
          sp.style.borderRadius = '3px';
          sp.style.background = b === 'Overlay' ? 'rgba(56,189,248,0.18)' : b === 'tintable' ? 'rgba(167,139,250,0.22)' : '#1e293b';
          sp.style.color = b === 'Overlay' ? '#7dd3fc' : b === 'tintable' ? '#ddd6fe' : '#94a3b8';
          sp.textContent = b;
          badgeRow.appendChild(sp);
        }

        card.append(topRow, subEl, badgeRow);
        if (opts.tintControl && opts.active) {
          const tRow = document.createElement('div');
          tRow.style.display = 'flex';
          tRow.style.alignItems = 'center';
          tRow.style.gap = '6px';
          tRow.style.marginTop = '2px';
          const tl = document.createElement('span');
          tl.className = 'as-ed-meta';
          tl.textContent = 'Dye tint:';
          const inp = document.createElement('input');
          inp.type = 'color';
          inp.value = opts.tintControl.hex;
          inp.addEventListener('input', () => opts.tintControl!.onTint(inp.value));
          const rst = document.createElement('button');
          rst.type = 'button';
          rst.className = 'as-ed-btn';
          rst.style.fontSize = '10px';
          rst.style.padding = '1px 5px';
          rst.textContent = 'Auto';
          rst.addEventListener('click', opts.tintControl.onReset);
          tRow.append(tl, inp, rst);
          card.appendChild(tRow);
        }
        listWrap.appendChild(card);
      };

      let shown = 0;

      // 1. Garment textures (top / bottom / cloak / armor)
      if (closetSlot === 'all' || closetSlot === 'top' || closetSlot === 'bottom' || closetSlot === 'cloak' || closetSlot === 'armor') {
        for (const t of garmentsIndex?.textures ?? []) {
          if (closetSlot !== 'all' && t.slot !== closetSlot) continue;
          const isOv = isOverlayUrl(t.sourceUrl, baseGarmentUrl);
          if (!matchesSource(isOv) || !matchesQuery(t.id, t.label, t.tags)) continue;
          shown++;
          const active = state.garmentTextures?.[t.slot] === t.id;
          const badges = [
            isOv ? 'Overlay' : 'Base',
            t.slot,
            t.uvLayout ?? 'v1',
            ...(t.shell ? [t.shell] : []),
            ...(t.sleeve ? [t.sleeve] : []),
            ...(t.tintable ? ['tintable'] : []),
          ];
          const colorKey =
            t.slot === 'top' ? 'outfit.topColor' : t.slot === 'bottom' ? 'outfit.bottomColor' : t.slot === 'cloak' ? 'outfit.cloakColor' : 'outfit.armorColor';
          makeCard({
            title: t.label || t.id,
            subtitle: t.id,
            badges,
            active,
            onTry: () => {
              if (!human) return;
              if (clothesHidden) setClothesHidden(false, { skipUpdate: true });
              const patch: Partial<HumanParams> = {};
              if (t.slot === 'top' && t.garment && t.garment !== 'any') {
                patch['outfit.top'] = t.garment as HumanParams['outfit.top'];
                if (t.shell?.includes(':folded')) patch['outfit.neckline'] = 'folded';
                else if (t.shell?.includes(':v-neck')) patch['outfit.neckline'] = 'v-neck';
                else if (t.shell?.includes(':mandarin')) patch['outfit.neckline'] = 'mandarin';
                else if (t.shell?.includes(':scoop')) patch['outfit.neckline'] = 'scoop';
                if (t.sleeve === 'long') patch['outfit.sleeveLength'] = 1.15;
                else if (t.sleeve === 'short') patch['outfit.sleeveLength'] = 0.85;
              } else if (t.slot === 'bottom' && t.garment && t.garment !== 'any') {
                const wantLongSkirt = t.shell === 'skirt:long' || t.tags?.includes('long-skirt');
                patch['outfit.bottom'] = (wantLongSkirt ? 'long-skirt' : t.garment) as HumanParams['outfit.bottom'];
              } else if (t.slot === 'cloak' && t.garment && t.garment !== 'any') {
                patch['outfit.cloak'] = t.garment as HumanParams['outfit.cloak'];
              } else if (t.slot === 'armor') {
                patch['outfit.armor'] = 'plate';
              }
              if (Object.keys(patch).length) human.update(patch);
              state.garmentTextures = { ...(state.garmentTextures ?? {}), [t.slot]: t.id };
              remountWardrobe();
              reapplyVisualOverlays();
              notifyChange();
              renderClosetList();
            },
            tintControl: t.tintable
              ? {
                  hex: state.garmentTints?.[t.slot] || String(human?.params[colorKey] ?? t.defaultTint ?? '#5a6050'),
                  onTint: (hex) => {
                    state.garmentTints = { ...(state.garmentTints ?? {}), [t.slot]: hex };
                    applyGarmentTextures();
                    notifyChange();
                  },
                  onReset: () => {
                    if (state.garmentTints) {
                      const next = { ...state.garmentTints };
                      delete next[t.slot];
                      state.garmentTints = Object.keys(next).length ? next : undefined;
                    }
                    applyGarmentTextures();
                    notifyChange();
                    renderClosetList();
                  },
                }
              : undefined,
          });
        }
      }

      // 2. Modular 3D wardrobe pieces (hat, boots, belt, hair, beard, custom slots...)
      if (closetSlot !== 'top' && closetSlot !== 'bottom' && closetSlot !== 'cloak' && closetSlot !== 'armor' && closetSlot !== 'faces') {
        for (const p of wardrobeIndex?.pieces ?? []) {
          if (closetSlot !== 'all' && p.slot !== closetSlot) continue;
          const isOv = isOverlayUrl(p.sourceUrl, baseWardrobeUrl);
          if (!matchesSource(isOv) || !matchesQuery(p.id, p.label, p.tags)) continue;
          shown++;
          const active = state.wardrobe?.[p.slot] === p.id;
          const loaded = active ? activePieces[p.slot] : undefined;
          const isTint = Boolean(p.tintable || loaded?.meta.tintable || loaded?.meta.fit?.tintable);
          const badges = [
            isOv ? 'Overlay' : 'Base',
            p.slot,
            `${(p.tris / 1000).toFixed(1)}k tris`,
            ...(isTint ? ['tintable'] : []),
          ];
          makeCard({
            title: p.label || p.id,
            subtitle: `${p.slot}/${p.id}`,
            badges,
            active,
            onTry: () => {
              if (clothesHidden && p.slot !== 'hair' && p.slot !== 'beard') setClothesHidden(false);
              void selectWardrobePiece(p.slot, active ? '' : p.id).then(() => renderClosetList());
            },
            tintControl: isTint
              ? {
                  hex:
                    state.wardrobeTints?.[p.slot] ||
                    (p.slot === 'hair' || p.slot === 'beard'
                      ? String(human?.params['style.hairColor'] ?? '#5a3d28')
                      : (p.defaultTint ?? loaded?.meta.defaultTint ?? '#5a4d3f')),
                  onTint: (hex) => {
                    state.wardrobeTints = { ...(state.wardrobeTints ?? {}), [p.slot]: hex };
                    remountWardrobe();
                    notifyChange();
                  },
                  onReset: () => {
                    if (state.wardrobeTints) {
                      const next = { ...state.wardrobeTints };
                      delete next[p.slot];
                      state.wardrobeTints = Object.keys(next).length ? next : undefined;
                    }
                    remountWardrobe();
                    notifyChange();
                    renderClosetList();
                  },
                }
              : undefined,
          });
        }
      }

      // 3. Coherent Face Sets (grouped by ID across eyes/brows/lips/nose/complexion)
      if (closetSlot === 'all' || closetSlot === 'faces') {
        const faceGroups = new Map<string, { id: string; label: string; slots: string[]; tags: string[]; isOv: boolean }>();
        for (const l of faceState.index?.layers ?? []) {
          if (l.slot === 'irises') continue;
          const isOv = isOverlayUrl(l.sourceUrl, baseFacesUrl);
          const ex = faceGroups.get(l.id);
          if (ex) {
            if (!ex.slots.includes(l.slot)) ex.slots.push(l.slot);
            if (isOv) ex.isOv = true;
          } else {
            faceGroups.set(l.id, {
              id: l.id,
              label: l.label || l.id,
              slots: [l.slot],
              tags: l.tags ?? [],
              isOv,
            });
          }
        }
        for (const fg of faceGroups.values()) {
          if (!matchesSource(fg.isOv) || !matchesQuery(fg.id, fg.label, fg.tags)) continue;
          shown++;
          const active = faceSelection.eyes === fg.id || faceSelection.complexion === fg.id;
          makeCard({
            title: fg.label,
            subtitle: `face/${fg.id}`,
            badges: [fg.isOv ? 'Overlay' : 'Base', 'face-set', ...fg.slots],
            active,
            onTry: () => {
              faceSelection = {
                ...faceSelection,
                skinMode: 'amiga-pixel',
                eyes: fg.slots.includes('eyes') ? fg.id : faceSelection.eyes,
                brows: fg.slots.includes('brows') ? fg.id : faceSelection.brows,
                lips: fg.slots.includes('lips') ? fg.id : faceSelection.lips,
                nose: fg.slots.includes('nose') ? fg.id : faceSelection.nose,
                complexion: fg.slots.includes('complexion') ? fg.id : faceSelection.complexion,
                irises: faceSelection.irises || 'amiga-crisp',
                nearest: true,
              };
              scheduleFaceLayers();
              notifyChange();
              renderClosetList();
            },
          });
        }
      }

      if (shown === 0) {
        const empty = document.createElement('div');
        empty.className = 'as-ed-meta';
        empty.style.padding = '8px 0';
        empty.textContent = 'No matching catalog items.';
        listWrap.appendChild(empty);
      }
    };

    renderClosetList();
  }

  const texels = new TexelPanel(renderer, camera, downloadGlb);
  const drawViewport = () => {
    if (!crunch.render(renderer, camera, scene.background)) texels.render(() => renderer.render(scene, camera));
  };

  const renderInspector = () => {
    texels.close();
    crunch.close();
    tabsEl.innerHTML = '';
    const extraTabs = [
      { id: 'paint', label: 'Paint' },
      { id: 'closet', label: 'Closet' },
      { id: 'reffit', label: 'Ref Fit' },
      { id: 'cloth', label: 'Cloth Lab' },
      { id: 'portrait', label: 'Portrait' },
      { id: 'wardrobe', label: 'Wardrobe' },
      { id: 'crunch', label: 'Crunch' },
      { id: 'texels', label: 'Texels' },
      { id: 'debug', label: 'Debug' },
    ];
    for (const g of [...PARAM_GROUPS, ...extraTabs]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `as-ed-tab ${g.id === activeGroup ? 'active' : ''}`;
      btn.textContent = g.label;
      btn.addEventListener('click', () => {
        activeGroup = g.id;
        if (activeGroup === 'cloth') {
          void clothLab.ensureProbed();
        }
        renderInspector();
      });
      tabsEl.appendChild(btn);
    }

    controlsEl.innerHTML = '';
    if (activeGroup === 'paint' && human) {
      paintPanel.open(controlsEl, human, (settings) => {
        setPaint(settings);
        notifyChange();
      });
      return;
    }
    if (activeGroup === 'crunch' && human) {
      crunch.open(controlsEl, human, state.crunch, async () => {
        await Promise.all([faceReady, waitForDrape()]);
        await painter.ready();
      }, (settings) => {
        state.crunch = settings;
        notifyChange(true);
      });
      return;
    }
    if (activeGroup === 'texels' && human) {
      texels.open(controlsEl, human, state.texels, (settings) => {
        state.texels = settings;
        notifyChange();
      });
      return;
    }
    if (activeGroup === 'closet') {
      renderClosetTab();
      return;
    }
    if (activeGroup === 'reffit') {
      const revision = fitRevision;
      renderRefFitPanel(controlsEl, refFitState, {
        fitGnm: gnmRunner,
        currentFit: identities.get(human?.basis ?? ''),
        isCurrent: () => !disposed && revision === fitRevision,
        onGnmFit: fit => {
          if (!human) return;
          rememberFit(fit);
          stopClothLab();
          const shape = createDefaultParams();
          for (const id of Object.keys(shape) as ParamId[]) {
            if (!/^(frame|body|head)\./.test(id)) Object.assign(shape, { [id]: human.params[id] });
          }
          human.update({ ...shape, 'frame.basis': fit.id, 'frame.height': fit.heightM });
          state.params = { ...human.params };
          refreshBasisDropdown();
          remountWardrobe();
          reapplyVisualOverlays();
          frameView('full');
          notifyChange();
          if (Object.keys(human.meshes).some(key => /^garment\.(?!boots|belt|sneakers)/.test(key))) settleOutfit();
        },
        getBasis: () => (human?.basis ?? state.params['frame.basis'] ?? 'mpfb') as BodyBasisId,
        getCurrentParams: () => ({ ...(human?.params ?? state.params) } as HumanParams),
        referenceUrl: options.referenceUrl,
        onApplyPatch: (patch) => {
          if (!human) return;
          human.update(patch);
          state.params = { ...human.params };
          refreshBasisDropdown();
          remountWardrobe();
          reapplyVisualOverlays();
          notifyChange();
        },
        onRerender: () => {
          if (activeGroup === 'reffit') renderInspector();
        },
      });
      return;
    }
    if (activeGroup === 'cloth') {
      renderClothLabPanel(controlsEl, clothLab, {
        swayEnabled: clothSwayEnabled,
        onToggleSway: (enabled) => {
          clothSwayEnabled = enabled;
          if (!enabled && human) {
            human.root.rotation.y = 0;
            human.root.updateMatrixWorld(true);
          }
          renderInspector();
        },
        serverDrapeLabel: clothServerRunner?.label,
        serverDrapeBusy: clothServerBusy,
        onRunServerDrape: clothServerRunner
          ? (cfg) => {
              if (clothServerBusy || !clothServerRunner) return;
              clothServerBusy = true;
              renderInspector();
              void clothServerRunner
                .run(cfg)
                .finally(() => {
                  clothServerBusy = false;
                  if (activeGroup === 'cloth') renderInspector();
                });
            }
          : undefined,
        onStatus: (msg) => {
          statusEl.textContent = msg;
          statusEl.style.display = '';
        },
      });
      return;
    }
    if (activeGroup === 'portrait') {
      renderPortraitTab();
      return;
    }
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

    if (activeGroup === 'style' && options.facesUrl) {
      const fSec = document.createElement('details');
      fSec.className = 'as-ed-section';
      fSec.open = true;
      const fSum = document.createElement('summary');
      fSum.className = 'as-ed-section-title';
      fSum.textContent = `Face & Skin Layers (${faceState.index?.layers.length ?? 0})`;
      const fBody = document.createElement('div');
      fBody.className = 'as-ed-section-body';

      const presetBar = document.createElement('div');
      presetBar.style.display = 'flex';
      presetBar.style.flexWrap = 'wrap';
      presetBar.style.gap = '4px';
      presetBar.style.marginBottom = '6px';
      const quickPacks: Array<{ label: string; apply: () => void }> = [
        {
          label: 'Amiga Heroine',
          apply: () => {
            faceSelection = {
              ...faceSelection,
              skinMode: 'amiga-pixel',
              eyes: 'amiga-heroine',
              brows: 'amiga-heroine',
              lips: 'amiga-heroine',
              nose: 'amiga-heroine',
              complexion: 'amiga-heroine',
              irises: 'amiga-crisp',
              nearest: true,
            };
          },
        },
        {
          label: 'Amiga Veteran',
          apply: () => {
            faceSelection = {
              ...faceSelection,
              skinMode: 'amiga-pixel',
              eyes: 'amiga-veteran',
              brows: 'amiga-veteran',
              lips: 'amiga-veteran',
              nose: 'amiga-veteran',
              complexion: 'scar-cheek',
              irises: 'amiga-crisp',
              nearest: true,
            };
          },
        },
        {
          label: 'Painterly',
          apply: () => {
            faceSelection = {
              ...faceSelection,
              skinMode: 'procedural',
              eyes: 'painterly-classic',
              brows: 'painterly-classic',
              lips: 'painterly-classic',
              nose: 'painterly-classic',
              complexion: 'painterly-classic',
              irises: 'painterly-soft',
              nearest: false,
            };
          },
        },
        {
          label: 'Clear',
          apply: () => {
            faceSelection = { ...DEFAULT_FACE_SELECTION };
          },
        },
      ];
      for (const qp of quickPacks) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'as-ed-btn';
        btn.style.fontSize = '11px';
        btn.style.padding = '3px 7px';
        btn.textContent = qp.label;
        btn.addEventListener('click', () => {
          qp.apply();
          scheduleFaceLayers();
          renderInspector();
          notifyChange();
        });
        presetBar.appendChild(btn);
      }
      fBody.appendChild(presetBar);

      const skinRow = document.createElement('label');
      skinRow.className = 'as-ed-row';
      const skinLbl = document.createElement('span');
      skinLbl.className = 'as-ed-label';
      skinLbl.textContent = 'Skin style';
      const skinSel = document.createElement('select');
      skinSel.className = 'as-ed-select';
      for (const [val, lbl] of [
        ['flat', 'Flat (Solid Tone)'],
        ['procedural', 'Procedural Painterly'],
        ['amiga-pixel', 'Amiga Pixel (Stepped)'],
      ] as Array<[SkinRenderMode, string]>) {
        const o = document.createElement('option');
        o.value = val;
        o.textContent = lbl;
        skinSel.appendChild(o);
      }
      skinSel.value = faceSelection.skinMode;
      skinSel.addEventListener('change', () => {
        faceSelection.skinMode = skinSel.value as SkinRenderMode;
        scheduleFaceLayers();
        notifyChange();
      });
      skinRow.append(skinLbl, skinSel);
      fBody.appendChild(skinRow);

      const faceSlots: Array<{ slot: FaceLayerSlot; selKey: 'eyes' | 'irises' | 'brows' | 'lips' | 'nose' | 'complexion' | 'facialHair'; label: string }> = [
        { slot: 'eyes', selKey: 'eyes', label: 'Eyes & lashes' },
        { slot: 'irises', selKey: 'irises', label: 'Iris style' },
        { slot: 'brows', selKey: 'brows', label: 'Eyebrows' },
        { slot: 'lips', selKey: 'lips', label: 'Lips' },
        { slot: 'nose', selKey: 'nose', label: 'Nose shading' },
        { slot: 'complexion', selKey: 'complexion', label: 'Complexion / marks' },
        { slot: 'facial_hair', selKey: 'facialHair', label: 'Facial hair / stubble (UV)' },
      ];
      for (const fs of faceSlots) {
        const row = document.createElement('label');
        row.className = 'as-ed-row';
        const lbl = document.createElement('span');
        lbl.className = 'as-ed-label';
        lbl.textContent = fs.label;
        const sel = document.createElement('select');
        sel.className = 'as-ed-select';
        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = fs.slot === 'irises' ? '(Solid Eye Color)' : '(None)';
        sel.appendChild(noneOpt);
        const matches = (faceState.index?.layers ?? []).filter((l) => l.slot === fs.slot);
        for (const l of matches) {
          const o = document.createElement('option');
          o.value = l.id;
          o.textContent = l.label || l.id;
          sel.appendChild(o);
        }
        sel.value = faceSelection[fs.selKey] ?? '';
        sel.addEventListener('change', () => {
          faceSelection[fs.selKey] = sel.value;
          scheduleFaceLayers();
          notifyChange();
        });
        row.append(lbl, sel);
        fBody.appendChild(row);
      }

      const makeTintRow = (label: string, key: 'browColor' | 'lipColor' | 'facialHairColor', fallbackHex: string) => {
        const row = document.createElement('label');
        row.className = 'as-ed-row';
        const lbl = document.createElement('span');
        lbl.className = 'as-ed-label';
        lbl.textContent = label;
        const wrap = document.createElement('div');
        wrap.style.display = 'flex';
        wrap.style.gap = '6px';
        wrap.style.alignItems = 'center';
        const inp = document.createElement('input');
        inp.type = 'color';
        inp.value = faceSelection[key] || fallbackHex;
        inp.addEventListener('input', () => {
          faceSelection[key] = inp.value;
          scheduleFaceLayers();
          if (key === 'facialHairColor' && activePieces.beard) remountWardrobe();
          notifyChange();
        });
        const rst = document.createElement('button');
        rst.type = 'button';
        rst.className = 'as-ed-btn';
        rst.style.fontSize = '10px';
        rst.style.padding = '2px 5px';
        rst.textContent = 'Auto';
        rst.addEventListener('click', () => {
          faceSelection[key] = '';
          scheduleFaceLayers();
          if (key === 'facialHairColor' && activePieces.beard) remountWardrobe();
          renderInspector();
          notifyChange();
        });
        wrap.append(inp, rst);
        row.append(lbl, wrap);
        fBody.appendChild(row);
      };
      makeTintRow('Brow tint', 'browColor', String(curParams['style.hairColor'] ?? '#5a3d28'));
      makeTintRow('Lip tint', 'lipColor', '#c47568');
      makeTintRow('Beard / stubble tint', 'facialHairColor', String(curParams['style.hairColor'] ?? '#dcdcdc'));

      const fNearRow = document.createElement('label');
      fNearRow.className = 'as-ed-check-row';
      const fNearCb = document.createElement('input');
      fNearCb.type = 'checkbox';
      fNearCb.checked = faceSelection.nearest;
      fNearCb.addEventListener('change', () => {
        faceSelection.nearest = fNearCb.checked;
        scheduleFaceLayers();
        notifyChange();
      });
      const fNearTxt = document.createElement('span');
      fNearTxt.textContent = 'Crisp Nearest Skin Texels';
      fNearRow.append(fNearCb, fNearTxt);
      fBody.appendChild(fNearRow);

      if (faceSelection.skinMode === 'amiga-pixel' && faceSelection.irises) {
        const irisPxRow = document.createElement('label');
        irisPxRow.className = 'as-ed-row';
        const irisPxLbl = document.createElement('span');
        irisPxLbl.className = 'as-ed-label';
        irisPxLbl.textContent = 'Iris Pixel Grid';
        const irisPxSel = document.createElement('select');
        irisPxSel.className = 'as-ed-select';
        for (const opt of [
          { v: '', label: 'Auto (18px)' },
          { v: '9', label: '9px (256px reg)' },
          { v: '12', label: '12px' },
          { v: '18', label: '18px (512px reg)' },
          { v: '24', label: '24px' },
        ]) {
          const o = document.createElement('option');
          o.value = opt.v;
          o.textContent = opt.label;
          irisPxSel.appendChild(o);
        }
        irisPxSel.value = faceSelection.irisPx ? String(faceSelection.irisPx) : '';
        irisPxSel.addEventListener('change', () => {
          faceSelection.irisPx = irisPxSel.value ? Number(irisPxSel.value) : undefined;
          scheduleFaceLayers();
          notifyChange();
        });
        irisPxRow.append(irisPxLbl, irisPxSel);
        fBody.appendChild(irisPxRow);
      }

      fSec.append(fSum, fBody);
      controlsEl.appendChild(fSec);
    }

    if (activeGroup === 'outfit' && (options.garmentsUrl || garmentsOverlayUrls.length)) {
      const gSec = document.createElement('details');
      gSec.className = 'as-ed-section';
      gSec.open = true;
      const gSum = document.createElement('summary');
      gSum.className = 'as-ed-section-title';
      gSum.textContent = `Garment Textures (${garmentsIndex?.textures.length ?? 0})`;
      const gBody = document.createElement('div');
      gBody.className = 'as-ed-section-body';

      const slotRows: Array<{ slot: GarmentTextureSlot; label: string; activeStyle: string }> = [
        { slot: 'top', label: 'Top texture', activeStyle: String(curParams['outfit.top'] ?? 'none') },
        { slot: 'bottom', label: 'Bottom texture', activeStyle: String(curParams['outfit.bottom'] ?? 'none') },
        { slot: 'cloak', label: 'Cloak texture', activeStyle: String(curParams['outfit.cloak'] ?? 'none') },
        { slot: 'armor', label: 'Armor texture', activeStyle: String(curParams['outfit.armor'] ?? 'none') },
      ];
      for (const sr of slotRows) {
        const row = document.createElement('label');
        row.className = 'as-ed-row';
        const lbl = document.createElement('span');
        lbl.className = 'as-ed-label';
        lbl.textContent = sr.label;
        const sel = document.createElement('select');
        sel.className = 'as-ed-select';
        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = '(Solid Color)';
        sel.appendChild(noneOpt);
        const matches = (garmentsIndex?.textures ?? []).filter((t) => {
          if (t.slot !== sr.slot) return false;
          if (sr.activeStyle === 'none' || t.garment === 'any') return true;
          if (sr.slot === 'armor') return true;
          if (sr.slot === 'bottom' && sr.activeStyle === 'long-skirt' && t.garment === 'skirt') return true;
          return t.garment === sr.activeStyle;
        });
        for (const t of matches) {
          const o = document.createElement('option');
          o.value = t.id;
          const tag = `${t.uvLayout ? ` [${t.uvLayout}]` : ''}${t.tintable ? ' (tintable)' : ''}`;
          o.textContent = `${t.label || t.id}${tag}`;
          sel.appendChild(o);
        }
        sel.value = state.garmentTextures?.[sr.slot] ?? '';
        sel.addEventListener('change', () => {
          const next = { ...(state.garmentTextures ?? {}) };
          if (sel.value) next[sr.slot] = sel.value;
          else delete next[sr.slot];
          state.garmentTextures = Object.keys(next).length ? next : undefined;
          applyGarmentTextures();
          renderInspector();
          notifyChange();
        });
        row.append(lbl, sel);
        gBody.appendChild(row);

        const activeEntry = matches.find((t) => t.id === (state.garmentTextures?.[sr.slot] ?? ''));
        if (activeEntry?.tintable) {
          const colorKey =
            sr.slot === 'top' ? 'outfit.topColor' : sr.slot === 'bottom' ? 'outfit.bottomColor' : sr.slot === 'cloak' ? 'outfit.cloakColor' : 'outfit.armorColor';
          const tintRow = document.createElement('label');
          tintRow.className = 'as-ed-row';
          const tLbl = document.createElement('span');
          tLbl.className = 'as-ed-label';
          tLbl.textContent = `↳ ${sr.slot} dye tint`;
          const tWrap = document.createElement('div');
          tWrap.style.display = 'flex';
          tWrap.style.gap = '6px';
          tWrap.style.alignItems = 'center';
          const tInp = document.createElement('input');
          tInp.type = 'color';
          tInp.value = state.garmentTints?.[sr.slot] || String(curParams[colorKey] ?? activeEntry.defaultTint ?? '#5a6050');
          tInp.addEventListener('input', () => {
            state.garmentTints = { ...(state.garmentTints ?? {}), [sr.slot]: tInp.value };
            applyGarmentTextures();
            notifyChange();
          });
          const tRst = document.createElement('button');
          tRst.type = 'button';
          tRst.className = 'as-ed-btn';
          tRst.style.fontSize = '10px';
          tRst.style.padding = '2px 5px';
          tRst.textContent = 'Auto';
          tRst.addEventListener('click', () => {
            if (state.garmentTints) {
              const next = { ...state.garmentTints };
              delete next[sr.slot];
              state.garmentTints = Object.keys(next).length ? next : undefined;
            }
            applyGarmentTextures();
            renderInspector();
            notifyChange();
          });
          tWrap.append(tInp, tRst);
          tintRow.append(tLbl, tWrap);
          gBody.appendChild(tintRow);
        }
      }

      const nearRow = document.createElement('label');
      nearRow.className = 'as-ed-check-row';
      const nearCb = document.createElement('input');
      nearCb.type = 'checkbox';
      nearCb.checked = garmentNearest;
      nearCb.addEventListener('change', () => {
        garmentNearest = nearCb.checked;
        applyGarmentTextures();
      });
      const nearTxt = document.createElement('span');
      nearTxt.textContent = 'Crisp Nearest Texels (Retro/Pixel)';
      nearRow.append(nearCb, nearTxt);
      gBody.appendChild(nearRow);

      const rtRow = document.createElement('label');
      rtRow.className = 'as-ed-check-row';
      rtRow.title = 'Snap the garment cut to the runtime shell. Legacy textures align automatically with either setting.';
      const rtCb = document.createElement('input');
      rtCb.type = 'checkbox';
      rtCb.checked = snapRuntimeCut;
      rtCb.addEventListener('change', () => {
        snapRuntimeCut = rtCb.checked;
        if (snapRuntimeCut) {
          snapToCanonicalRuntimeShell();
        } else {
          applyGarmentTextures();
          renderInspector();
        }
      });
      const rtTxt = document.createElement('span');
      rtTxt.textContent = 'Runtime Shells (canonical cut)';
      rtRow.append(rtCb, rtTxt);
      gBody.appendChild(rtRow);

      const curTop = String(curParams['outfit.top'] ?? 'none');
      if (curTop === 'tunic' || curTop === 'robe') {
        const snapRow = document.createElement('div');
        snapRow.className = 'as-ed-btn-row';
        snapRow.style.display = 'flex';
        snapRow.style.gap = '6px';
        snapRow.style.marginTop = '4px';
        for (const mode of [
          { id: 'short' as const, label: curTop === 'robe' ? 'Canonical Default Robe' : 'Canonical Short Sleeve' },
          { id: 'long' as const, label: curTop === 'robe' ? 'Canonical Long/Calf Robe' : 'Canonical Long Sleeve' },
        ]) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'as-ed-btn';
          btn.style.flex = '1';
          btn.style.fontSize = '11px';
          btn.textContent = mode.label;
          btn.addEventListener('click', () => {
            snapRuntimeCut = true;
            snapToCanonicalRuntimeShell(mode.id);
          });
          snapRow.appendChild(btn);
        }
        gBody.appendChild(snapRow);
      }

      gSec.append(gSum, gBody);
      controlsEl.appendChild(gSec);
    }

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
          reapplyVisualOverlays();
          notifyChange();
        });
        wrap.append(input, readout);
        row.appendChild(wrap);
      } else if (def.kind === 'color') {
        const input = document.createElement('input');
        input.type = 'color';
        input.dataset.param = def.id;
        input.value = String(val ?? def.default);
        input.addEventListener('input', () => {
          if (def.id === 'outfit.shoeColor') shoesStartedBrown = false;
          human?.set(def.id, input.value as never);
          if (def.id === 'style.skinTone' || def.id === 'style.eyeColor' || def.id === 'style.hairColor') {
            scheduleFaceLayers();
          } else if (def.id.startsWith('outfit.')) {
            applyGarmentTextures();
          }
          if (def.id === 'style.hairColor' && (activePieces.hair?.meta.fit?.tintable || activePieces.beard?.meta.fit?.tintable)) {
            remountWardrobe();
          }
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
          const extra: Partial<HumanParams> = {};
          if (def.id === 'outfit.shoes' && human) {
            const color = shoeColorFor((stashedOutfit ?? human.params)['outfit.shoes'], sel.value as HumanParams['outfit.shoes'], human.params['outfit.shoeColor'], shoesStartedBrown);
            if (color) {
              extra['outfit.shoeColor'] = color;
              shoesStartedBrown = color === SHOE_LEATHER;
              const input = controlsEl.querySelector<HTMLInputElement>('input[data-param="outfit.shoeColor"]');
              if (input) input.value = color;
            }
          }
          if (def.id === 'outfit.hat' && human) {
            const color = hatColorFor(sel.value as HumanParams['outfit.hat'], human.params['outfit.hatColor']);
            if (color) {
              extra['outfit.hatColor'] = color;
              const input = controlsEl.querySelector<HTMLInputElement>('input[data-param="outfit.hatColor"]');
              if (input) input.value = color;
            }
          }
          if (clothesHidden && (HIDDEN_OUTFIT_KEYS as readonly string[]).includes(def.id)) {
            const restored = stashedOutfit ? { ...stashedOutfit, [def.id]: sel.value, ...extra } : { [def.id]: sel.value, ...extra };
            setClothesHidden(false, { skipUpdate: true });
            human?.update(restored as Partial<HumanParams>);
          } else {
            human?.update({ [def.id]: sel.value, ...extra } as Partial<HumanParams>);
          }
          if (snapRuntimeCut && (def.id === 'outfit.top' || def.id === 'outfit.neckline')) {
            snapToCanonicalRuntimeShell();
            return;
          }
          remountWardrobe();
          reapplyVisualOverlays();
          notifyChange();
        });
        row.appendChild(sel);
      }
      sectionBody(def.section).appendChild(row);
    }
  };

  const refreshBasisDropdown = () => {
    const kernels = listBodyKernels();
    basisEl.innerHTML = '';
    for (const k of kernels) {
      const opt = document.createElement('option');
      opt.value = k.id;
      opt.textContent =
        k.id === 'mpfb' ? 'MPFB2' : k.id === 'metahuman' ? 'MetaHuman' : k.id === 'gnm' ? 'GNM Body v4' : k.label;
      opt.title = k.label;
      opt.disabled = !k.isReady();
      basisEl.appendChild(opt);
    }
    const activeId = human ? human.basis : String(state.params['frame.basis'] ?? 'mpfb');
    basisEl.value = activeId;
    // Update Body quality labels to reflect the active kernel's real triangle densities
    const lowOpt = qualityEl.querySelector<HTMLOptionElement>('option[value="low"]');
    const medOpt = qualityEl.querySelector<HTMLOptionElement>('option[value="medium"]');
    const highOpt = qualityEl.querySelector<HTMLOptionElement>('option[value="high"]');
    const targets = human?.kernel.capabilities.bodyTriangles;
    if (activeId === 'metahuman') {
      if (lowOpt) lowOpt.textContent = 'Body: Low (9k)';
      if (medOpt) medOpt.textContent = 'Body: Med (27k)';
      if (highOpt) highOpt.textContent = 'Body: High (109k LOD0)';
    } else if (targets) {
      if (lowOpt) lowOpt.textContent = `Body: Low (${Math.round(targets.low / 1000)}k)`;
      if (medOpt) medOpt.textContent = `Body: Med (${Math.round(targets.medium / 1000)}k)`;
      if (highOpt) highOpt.textContent = `Body: High (${Math.round(targets.high / 1000)}k)`;
    } else {
      if (lowOpt) lowOpt.textContent = 'Body: Low (3k)';
      if (medOpt) medOpt.textContent = 'Body: Med (26k)';
      if (highOpt) highOpt.textContent = 'Body: High (107k)';
    }
  };
  refreshBasisDropdown();

  async function boot(): Promise<void> {
    try {
      if (!isMpfbPackLoaded('mesh') && options.packsUrl) {
        statusEl.textContent = 'Fetching body packs…';
        await initMpfbPacksFromUrl(options.packsUrl);
      }
      if (options.packsUrl) {
        await Promise.all([
          initMetaHumanPackFromUrl(options.packsUrl).catch(() => null),
          initGnmPackFromUrl(options.packsUrl).catch(() => null),
        ]);
      }
      if (disposed) return;
      if (freshBody) state.params['frame.basis'] = preferredBodyBasis();
      refreshBasisDropdown();
      human = createHuman({
        params: state.params,
        quality: state.quality,
        clothQuality: state.clothQuality,
        surfaceMode: state.surfaceMode,
        textures: true,
        seed: 1,
        previewWear,
      });
      refreshBasisDropdown();
      human.setPose(state.pose);
      scene.add(human.root);
      frameView('full');
      statusEl.style.display = 'none';
      reapplyVisualOverlays();
      renderInspector();
      if (options.wardrobeUrl || wardrobeOverlayUrls.length) {
        void refreshWardrobeCatalog();
      }
      if (options.garmentsUrl || garmentsOverlayUrls.length) {
        void refreshGarmentsCatalog();
      }
      if (options.facesUrl || facesOverlayUrls.length) {
        void refreshFacesCatalog();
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
  painter.set(state.paint ?? null);
  void boot();

  basisEl.addEventListener('change', () => {
    stopClothLab();
    const nextBasis = basisEl.value;
    state.params = { ...state.params, 'frame.basis': nextBasis };
    human?.set('frame.basis', nextBasis);
    refreshBasisDropdown();
    remountWardrobe();
    reapplyVisualOverlays();
    renderInspector();
    notifyChange();
  });

  presetEl.addEventListener('change', () => {
    stopClothLab();
    setClothesHidden(false, { skipUpdate: true });
    state.preset = presetEl.value;
    shoesStartedBrown = false;
    const activeBasis = human ? human.basis : state.params['frame.basis'];
    const p = { ...presetParams(presetEl.value), 'frame.basis': activeBasis };
    human?.update(p);
    refreshBasisDropdown();
    remountWardrobe();
    reapplyVisualOverlays();
    renderInspector();
    notifyChange();
  });
  surfaceEl.addEventListener('change', () => {
    stopClothLab();
    state.surfaceMode = surfaceEl.value as SurfaceMode;
    human?.setSurfaceMode(state.surfaceMode);
    remountWardrobe();
    reapplyVisualOverlays();
    notifyChange();
  });
  qualityEl.addEventListener('change', () => {
    stopClothLab();
    state.quality = qualityEl.value as HumanQuality;
    human?.setQuality(state.quality);
    remountWardrobe();
    reapplyVisualOverlays();
    renderInspector();
    notifyChange();
  });
  clothQualityEl.addEventListener('change', () => {
    stopClothLab();
    const v = clothQualityEl.value;
    state.clothQuality = v === 'low' || v === 'medium' || v === 'high' ? v : undefined;
    rebuildHumanForClothQuality();
    notifyChange();
  });
  poseEl.addEventListener('change', () => {
    const next = validPose(poseEl.value);
    if (!next) return;
    state.pose = next;
    human?.setPose(state.pose);
    human?.root.updateMatrixWorld(true);
    if (activePieces.belt) remountWardrobe();
    if (activeGroup === 'debug' || activeGroup === 'texels') renderInspector();
    notifyChange();
  });
  toggleClothesBtn.addEventListener('click', () => {
    stopClothLab();
    setClothesHidden(!clothesHidden);
  });
  previewWearBtn.addEventListener('click', () => {
    previewWear = !previewWear;
    previewWearBtn.classList.toggle('active', previewWear);
    previewWearBtn.setAttribute('aria-pressed', String(previewWear));
    human?.setPreviewWear(previewWear);
  });
  toggleHeadlessBtn.addEventListener('click', () => {
    restoreHeadAfterInspection = false;
    setHeadlessMode(!headlessMode);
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
    btn.addEventListener('click', () => {
      const f = btn.dataset.frame;
      if (f === 'fps') {
        frameView(fpsCamActive ? 'full' : 'fps');
      } else if (f === 'side') {
        frameView('side');
      } else {
        frameView(f === 'head' ? 'head' : 'full');
      }
    });
  });
  container.querySelector('[data-act="save"]')?.addEventListener('click', () => {
    const val = snapshotValue();
    void options.onSave?.(val);
    dispatchStudioEvent(container, 'as:save', val);
  });
  const budgetEl = container.querySelector<HTMLSelectElement>('[data-role="glb-budget"]')!;
  const exportBudget = () => Number(budgetEl.value) || undefined;
  async function downloadGlb(colorMaps?: ReadonlyMap<THREE.Texture, THREE.Texture>) {
    await Promise.all([faceReady, waitForDrape()]);
    await painter.ready();
    if (!human) return;
    resetWardrobeSecondaryMotion(mountedWardrobe);
    human.resetFantasyMotion();
    const triangleBudget = exportBudget();
    const buf = await human.exportGLB({ solvedSlots: ['skirt', 'kilt', 'robe', 'cloak'], colorMaps, triangleBudget });
    const blob = new Blob([buf], { type: 'model/gltf-binary' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.preset || 'parahuman'}${colorMaps ? '-fitted' : ''}${triangleBudget ? '-' + (triangleBudget / 1000) + 'k' : ''}.glb`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  container.querySelector('[data-act="export-glb"]')?.addEventListener('click', () => void downloadGlb());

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

  const updatePortraitAnimation = (nowSec: number, dt: number) => {
    if (!human) return;
    if (!portraitAnim.autoBlink && !portraitAnim.talkPreview && !portraitAnim.eyeDart) return;

    const w: ExpressionWeights = { ...exprManual };

    if (portraitAnim.autoBlink) {
      if (blinkStartAt < 0 && nowSec >= nextBlinkAt) {
        blinkStartAt = nowSec;
      }
      if (blinkStartAt >= 0) {
        const elapsed = nowSec - blinkStartAt;
        const dur = 0.16;
        if (elapsed >= dur) {
          blinkStartAt = -1;
          // Occasional double-blink, otherwise 2.4–4.6 s natural pause
          const doubleBlink = Math.random() < 0.16;
          nextBlinkAt = nowSec + (doubleBlink ? 0.18 : 2.4 + Math.random() * 2.2);
        } else {
          const u = elapsed / dur;
          // Fast close (first 40%), smooth reopen (last 60%)
          const b = u < 0.4 ? Math.sin((u / 0.4) * Math.PI * 0.5) : Math.cos(((u - 0.4) / 0.6) * Math.PI * 0.5);
          w.blink_L = Math.max(w.blink_L ?? 0, b);
          w.blink_R = Math.max(w.blink_R ?? 0, b);
        }
      }
    }

    if (portraitAnim.talkPreview) {
      // Multi-frequency pseudo-syllable cadence with natural phrase pauses
      const phrase = 0.5 + 0.5 * Math.sin(nowSec * 1.15);
      const speaking = phrase > 0.22 ? Math.min(1, (phrase - 0.22) / 0.18) : 0;
      const sylA = Math.max(0, Math.sin(nowSec * 13.4) * 0.55 + Math.sin(nowSec * 8.1 + 1.2) * 0.45);
      const sylO = Math.max(0, Math.sin(nowSec * 6.7 + 2.4) * 0.65 + Math.sin(nowSec * 11.3) * 0.35);
      const openAdd = speaking * (0.14 + 0.72 * sylA * sylA);
      const ohAdd = speaking * 0.62 * sylO * sylO;
      const browAccent = speaking * 0.16 * Math.max(0, Math.sin(nowSec * 3.1 + 0.4));
      w.mouth_open = Math.min(1, Math.max(w.mouth_open ?? 0, openAdd));
      w.mouth_oh = Math.min(1, Math.max(w.mouth_oh ?? 0, ohAdd));
      w.brow_up = Math.min(1, (w.brow_up ?? 0) + browAccent);
    }

    human.setExpressions(w);

    if (portraitAnim.eyeDart) {
      if (nowSec >= nextDartAt) {
        nextDartAt = nowSec + 1.1 + Math.random() * 2.1;
        // Return near center half the time, glance slightly off-axis otherwise
        if (Math.random() < 0.45) {
          dartTargetYaw = 0;
          dartTargetPitch = 0;
        } else {
          dartTargetYaw = (Math.random() * 2 - 1) * 14;
          dartTargetPitch = (Math.random() * 2 - 1) * 7;
        }
      }
      const alpha = 1 - Math.exp(-Math.min(dt, 0.1) * 14);
      dartCurYaw += (dartTargetYaw - dartCurYaw) * alpha;
      dartCurPitch += (dartTargetPitch - dartCurPitch) * alpha;
      human.setEyeLook(eyeLookManual.yawDeg + dartCurYaw, eyeLookManual.pitchDeg + dartCurPitch);
    }
  };

  const loop = () => {
    if (disposed) return;
    rafId = requestAnimationFrame(loop);
    const nowSec = performance.now() * 0.001;
    const dt = Math.max(0, nowSec - lastFrameSec);
    lastFrameSec = nowSec;
    controls.update();
    if (clothSwayEnabled && human) {
      human.root.rotation.y = Math.sin(nowSec * 1.8) * 0.28;
      human.root.updateMatrixWorld(true);
    }
    clothLab.tick(dt);
    updatePortraitAnimation(nowSec, dt);
    updateWardrobeSecondaryMotion(mountedWardrobe, nowSec, clothSwayEnabled ? 0.8 : 0.25);
    human?.updateFantasyMotion(nowSec, clothSwayEnabled ? 0.8 : 0.25);
    updateDebugFrame();
    drawViewport();
  };
  loop();

  return {
    getValue: snapshotValue,
    setValue(next, newCharacter = false) {
      if (!human && (newCharacter || next.schema || next.params || next.gnmFit || next.nedoDrape)) {
        freshBody = newCharacter && !next.params?.['frame.basis'];
      }
      fitRevision++;
      settling = null;
      nedoNotice = '';
      if (human && state.nedoDrape) resetNedoDrape(human);
      if (next.schema || next.nedoDrape !== undefined) state.nedoDrape = next.nedoDrape ?? null;
      if (next.nedoDrape) fitSelect.value = next.nedoDrape.report.fit ?? 'fitted';
      refFitState = createRefFitPanelState();
      if (next.gnmFit) rememberFit(next.gnmFit);
      stopClothLab();
      if (clothesHidden) {
        setClothesHidden(false, { skipUpdate: true });
      }
      if (next.preset) {
        state.preset = next.preset;
        presetEl.value = PRESETS.some((p) => p.id === next.preset) ? next.preset : (PRESETS[0]?.id ?? '');
      }
      if (next.crunch || next.schema) state.crunch = structuredClone(next.crunch);
      if (next.texels || next.schema) state.texels = next.texels && texelSettings(next.texels);
      const nextSurface = validSurface(next.surfaceMode ?? next.surface);
      if (nextSurface) {
        state.surfaceMode = nextSurface;
        surfaceEl.value = nextSurface;
        human?.setSurfaceMode(nextSurface);
      }
      const nextQuality = validQuality(next.quality);
      if (nextQuality) {
        state.quality = nextQuality;
        qualityEl.value = nextQuality;
        human?.setQuality(nextQuality);
      }
      if (next.clothQuality !== undefined) {
        const nextClothQuality = validQuality(next.clothQuality);
        if (nextClothQuality !== state.clothQuality) {
          state.clothQuality = nextClothQuality;
          clothQualityEl.value = nextClothQuality ?? '';
          rebuildHumanForClothQuality();
        }
      }
      const nextPose = validPose(next.pose);
      if (nextPose) {
        state.pose = nextPose;
        poseEl.value = nextPose;
        human?.setPose(nextPose);
      }
      const basePresetParams = next.preset ? presetParams(next.preset) : {};
      const genderPatch: Partial<HumanParams> =
        next.gender === 'female' ? { 'body.gender': 0 } : next.gender === 'male' ? { 'body.gender': 1 } : {};
      if (newCharacter || next.schema || next.preset || next.params || next.gender) {
        const sanitized = sanitizeParamPatch(next.params);
        if (sanitized.adjusted.length) {
          console.warn('[parahuman-editor] clamped/ignored loaded params:', sanitized.adjusted);
        }
        const merged: Partial<HumanParams> = {
          ...basePresetParams,
          ...(newCharacter ? { 'frame.basis': preferredBodyBasis() } :
            next.schema || next.preset ? { 'frame.basis': 'mpfb' as const } : {}),
          ...genderPatch,
          ...sanitized.params,
        };
        state.params = merged;
        shoesStartedBrown = false;
        human?.update(merged);
        refreshBasisDropdown();
      }
      if (next.paint !== undefined || next.schema || newCharacter) setPaint(readPaintSettings(next.paint));
      restoreDrape();
      state.garmentTextures = next.garmentTextures ? { ...next.garmentTextures } : undefined;
      state.garmentTints = next.garmentTints ? { ...next.garmentTints } : undefined;
      applyGarmentTextures();
      faceSelection = next.faceLayers
        ? { ...DEFAULT_FACE_SELECTION, ...next.faceLayers }
        : { ...DEFAULT_FACE_SELECTION };
      scheduleFaceLayers();
      state.wardrobe = next.wardrobe ? { ...next.wardrobe } : {};
      state.wardrobeTints = next.wardrobeTints ? { ...next.wardrobeTints } : undefined;
      for (const k of Object.keys(activePieces)) delete activePieces[k];
      if (options.wardrobeUrl || wardrobeOverlayUrls.length) {
        void refreshWardrobeCatalog();
      } else {
        remountWardrobe();
      }
      renderInspector();
    },
    setOverlayUrls(overlays) {
      const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
      if (overlays.wardrobeUrls !== undefined) {
        const cleanW = overlays.wardrobeUrls.map((u) => u.trim()).filter(Boolean);
        if (!sameList(cleanW, wardrobeOverlayUrls)) {
          wardrobeOverlayUrls = cleanW;
          for (const piece of pieceCache.values()) {
            for (const p of piece.parts) {
              p.geometry.dispose();
              p.material.dispose();
            }
          }
          pieceCache.clear();
          for (const k of Object.keys(activePieces)) delete activePieces[k];
          void refreshWardrobeCatalog();
        }
      }
      if (overlays.garmentsUrls !== undefined) {
        const cleanG = overlays.garmentsUrls.map((u) => u.trim()).filter(Boolean);
        if (!sameList(cleanG, garmentsOverlayUrls)) {
          garmentsOverlayUrls = cleanG;
          for (const tex of garmentTexCache.values()) tex.dispose();
          garmentTexCache.clear();
          for (const tex of tintedGarmentTexCache.values()) tex.dispose();
          tintedGarmentTexCache.clear();
          void refreshGarmentsCatalog();
        }
      }
      if (overlays.facesUrls !== undefined) {
        const cleanF = overlays.facesUrls.map((u) => u.trim()).filter(Boolean);
        if (!sameList(cleanF, facesOverlayUrls)) {
          facesOverlayUrls = cleanF;
          faceState.imageCache.clear();
          faceState.compositeKey = '';
          void refreshFacesCatalog();
        }
      }
    },
    setWardrobeOverlayUrls(urls: string[]) {
      const clean = (urls ?? []).map((u) => u.trim()).filter(Boolean);
      if (clean.length === wardrobeOverlayUrls.length && clean.every((u, i) => u === wardrobeOverlayUrls[i])) {
        return;
      }
      wardrobeOverlayUrls = clean;
      for (const piece of pieceCache.values()) {
        for (const p of piece.parts) {
          p.geometry.dispose();
          p.material.dispose();
        }
      }
      pieceCache.clear();
      for (const k of Object.keys(activePieces)) delete activePieces[k];
      void refreshWardrobeCatalog();
    },
    waitForDrape,
    setNedoRunner(runner) {
      nedoRunner = runner;
      showDrape();
    },
    setGnmFitRunner(runner) {
      gnmRunner = runner ?? undefined;
      if (activeGroup === 'reffit') renderInspector();
    },
    setClothLabServerRunner(runner) {
      clothServerRunner = runner;
      if (activeGroup === 'cloth') renderInspector();
    },
    getHuman: () => human,
    async exportGlb() {
      await Promise.all([faceReady, waitForDrape()]);
      await painter.ready();
      if (!human) throw new Error('Parahuman not initialized');
      resetWardrobeSecondaryMotion(mountedWardrobe);
      human.resetFantasyMotion();
      return human.exportGLB({ solvedSlots: ['skirt', 'kilt', 'robe', 'cloak'], triangleBudget: exportBudget() });
    },
    async exportVdtm() {
      await waitForDrape();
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
      drawViewport();
      return new Promise((resolve) => renderer.domElement.toBlob((blob) => resolve(blob), mime));
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      texels.close();
      crunch.close();
      painter.dispose();
      clothLab.dispose();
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
      for (const tex of garmentTexCache.values()) {
        tex.dispose();
      }
      garmentTexCache.clear();
      for (const tex of tintedGarmentTexCache.values()) {
        tex.dispose();
      }
      tintedGarmentTexCache.clear();
      disposeFaceCompositorState(faceState);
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
    const parseUrlList = (attr: string): string[] | undefined => {
      const raw = this.getAttribute(attr)?.trim() || '';
      if (!raw) return undefined;
      return raw.startsWith('[')
        ? (JSON.parse(raw) as string[])
        : raw.split(',').map((s) => s.trim()).filter(Boolean);
    };
    this.handle = mountParahumanEditor(this, {
      packsUrl: this.getAttribute('packs-url') || undefined,
      wardrobeUrl: this.getAttribute('wardrobe-url') || undefined,
      wardrobeOverlayUrls: parseUrlList('wardrobe-overlay-urls'),
      garmentsUrl: this.getAttribute('garments-url') || undefined,
      garmentsOverlayUrls: parseUrlList('garments-overlay-urls'),
      facesUrl: this.getAttribute('faces-url') || undefined,
      facesOverlayUrls: parseUrlList('faces-overlay-urls'),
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
