/**
 * Motion preview page bundle (`studio motion preview`). Zero-server: every URL comes from the job, so
 * any static host or the CLI's loopback server can drive it.
 */
import { applyTwistAndHelperSolve, createHuman, initMpfbPacksFromUrl, presetParams, type SurfaceMode } from '@asset-studio/parahuman';
import { createParahumanControlRig, fitParahumanRestToSkeleton, loadClipForParahuman } from '@asset-studio/motion/parahuman';
import { buildParahumanFromRecipe, type ParahumanRecipeInput } from '@asset-studio/editors';
import {
  applyWeaponRigFingerGrip,
  bakeFirstPersonClip,
  buildFpsWeaponProxy,
  createMotionPreviewRenderer,
  defaultFpsCameraConfig,
  defaultFpsPropConfig,
  defaultWeaponAimFrame,
  evaluateSpecWeaponPartPhases,
  extractSkeletonFromGlbScene,
  buildGripAnimationClip,
  FIRST_PERSON_RIG_CONTRACT,
  firstPersonViewMatrix,
  gripForHandAxes,
  extractWeaponIkRigBridge,
  inferWeaponAimFromObject,
  inlineAnchorPoseIntoSpec,
  loadGlbAsset,
  measureGlbClipBounds,
  mountPropWithGrip,
  parseSocketDocument,
  offHandLockWarnings,
  postSolveTargetGlbOffHandLock,
  renderGlbMotionPreviewSheet,
  renderMotionPreviewSheet,
  repeatClipCycles,
  resolveFpsEyePositionFromBase,
  resolvePreviewViews,
  retargetCanonicalHumanoid,
  retargetClipBetweenSkeletons,
  runMotion,
  stitchClipsSequence,
  type FpsCameraConfig,
  type FpsPropPresetId,
  type GlbMotionPreviewCell,
  type GripSocketExport,
  type MotionClipMarks,
  type MotionPoseSpec,
  type MotionPreviewCell,
  type MotionReport,
  type MotionSequenceSpec,
  type MotionSpec,
  type Side,
  type SocketLocalTransform,
  type StationSpec,
  type WeaponAimFrame,
  type WeaponMetadataSpec,
  type WeaponOffHandGrip,
  type WeaponRigSpec,
} from '@asset-studio/motion';

export interface SecondaryPropMountJob {
  propPreset?: string;
  propUrl?: string;
  grip?: GripSocketExport;
  weaponRig?: WeaponRigSpec | WeaponMetadataSpec;
  socket?: Record<string, unknown>;
  muzzleAxis?: [number, number, number];
  side?: Side;
}

export interface MotionPreviewJob {
  spec?: MotionSpec;
  /** Optional direct animated/creature GLB URL (skips Parahuman packs — zero-server creature preview). */
  glbUrl?: string;
  /** Optional separate animation clip-pack GLB URL (plays clips onto `glbUrl` or `characterGlbUrl`). */
  clipsGlbUrl?: string;
  /** Optional target character GLB URL (e.g. Parabot or custom character) to retarget `spec` onto for WYSIWYG preview. */
  characterGlbUrl?: string;
  /** Optional clip name inside `glbUrl` (defaults to first animation clip). */
  clip?: string;
  /** Force articulated bone-capsule visualization even when meshes exist. */
  showSkeleton?: boolean;
  /** Optional primary corner badge label in GLB mode. */
  label?: string;
  /** Optional reference corner badge label in GLB mode. */
  refLabel?: string;
  /** Base URL of the parahuman-data packs (required for Parahuman spec mode, optional for GLB mode). */
  packsUrl?: string;
  /** Optional base URL of the parahuman-data root (serves wardrobe/ and garments/). */
  parahumanDataUrl?: string;
  /** Optional full `parahuman.json` recipe (params, wardrobe, garmentTextures, headless). */
  recipe?: ParahumanRecipeInput;
  /** Optional headless mode override (hides head/neck skin & head wardrobe slots). */
  headless?: boolean;
  /** Optional FPS camera configuration for `fps` views. */
  fpsCamera?: Partial<FpsCameraConfig>;
  preset?: string;
  surface?: SurfaceMode;
  quality?: 'low' | 'medium' | 'high';
  times: number[];
  views?: string[];
  azimuth?: number;
  elevation?: number;
  cellSize?: number;
  title?: string;
  focusBone?: string;
  /** Optional procedural weapon proxy preset (`sword|pistol|rifle|axe|dagger|hammer|tongs`). */
  propPreset?: string;
  /** Optional custom weapon GLB URL to mount in hand during preview. */
  propUrl?: string;
  /** Optional `grip.json` socket + finger pose contract from `studio motion grip`. */
  grip?: GripSocketExport;
  /** Optional `weapon-rig/1` sidecar (socket + aim axis + off-hand socket + parts + movingParts + fingers). */
  weaponRig?: WeaponRigSpec | WeaponMetadataSpec;
  /** Optional secondary (typically left-hand) prop mounted simultaneously during preview/critique. */
  secondaryProp?: SecondaryPropMountJob;
  /** Auto-mount station `props.R` and `props.L` proxies when explicit props are omitted. */
  stationProps?: boolean;
  /** Render 3D `WeaponRigGizmo` overlay (cutting edge, grips, triggers, moving parts) on mounted weapon. */
  showWeaponGizmos?: boolean;
  /** Plain frames for an unprimed viewer: no title, labels, reticle, aim HUD, gizmos or grid. */
  clean?: boolean;
  /** Keep 25 cm floor grid visible even in `clean` mode (for third-person video critique). */
  keepFloorGrid?: boolean;
  /** Arrange 4 views in a 2x2 grid in single-timestamp / video mode. */
  quadGrid?: boolean;
  /** Optional `station-spec/1` proxies rendered in the preview scene. */
  station?: StationSpec;
  /** Author-only diagnostics overlay (jerk trails, foot contact dots, CoM plumb-line). */
  diagnosticsOverlay?: boolean;
  /** Optional loop cycle repeat count for video mode (e.g. `3` for blind loop-seam critique). */
  loopCycles?: number;
  /** Optional stitched `motion-sequence/1` spec evaluated over loaded GLB clips. */
  sequence?: MotionSequenceSpec;
  /** Optional explicit game socket JSON (`{ offset, rotation }` or `{ position, quaternion }` or `assets.json`). */
  socket?: Record<string, unknown>;
  /** Optional muzzle/barrel forward axis override `[x, y, z]` in weapon-local space. */
  muzzleAxis?: [number, number, number];
  /** Optional pre-loaded anchor pose or motion spec referenced by `spec.anchor`. */
  anchorDoc?: MotionPoseSpec | MotionSpec;
  anchorAt?: number;
  anchorAtMark?: keyof MotionClipMarks;
  /** Video mode: render sequential frames at `videoFps` and upload PNGs to `frameUploadUrl`. */
  videoMode?: boolean;
  videoFps?: number;
  frameUploadUrl?: string;
  /** Optional URL of a reference animated GLB to overlay or place side-by-side. */
  refUrl?: string;
  refClip?: string;
  refMode?: 'overlay' | 'side-by-side';
  /** Where to POST the result JSON (optional; the result is also returned). */
  resultUrl?: string;
}

export interface MotionPreviewJobResult {
  ok: boolean;
  error?: string;
  /** PNG data URL of the contact sheet (non-video mode). */
  png?: string;
  width?: number;
  height?: number;
  /** Video mode metadata when frames were uploaded to `frameUploadUrl`. */
  frameCount?: number;
  videoFps?: number;
  duration?: number;
  marks?: MotionClipMarks;
  events?: MotionSpec['events'];
  cells?: Array<MotionPreviewCell | GlbMotionPreviewCell>;
  report?: MotionReport;
}

function humanParams(preset: string): Record<string, unknown> {
  // Same binary-gender snap as the node worker so previews match baked GLBs.
  const params: Record<string, unknown> = { ...presetParams(preset) };
  const g = Number(params['body.gender']);
  if (preset !== 'mpfb-neutral' && Number.isFinite(g)) params['body.gender'] = g < 0.5 ? 0 : 1;
  return params;
}

const HEADLESS_GLB_MESH_RE = /(?:^head$|head_mesh|helmet|visor|^neck$|neck_collar|hair|beard|brow|eye_l|eye_r|mouth)/i;

function applyHeadlessGlbVisibility(root: Parameters<typeof mountPropWithGrip>[1]): void {
  root.traverse((o) => {
    if (!(o as { isMesh?: boolean }).isMesh) return;
    const label = `${o.parent?.name ?? ''} ${o.name ?? ''}`.trim();
    if (HEADLESS_GLB_MESH_RE.test(o.name) || /\b(head|helmet|visor)\b/i.test(label)) {
      o.visible = false;
    }
  });
}

function extractGlbEyeAnchor(assetExtras: unknown): [number, number, number] | undefined {
  const extras = (assetExtras as Record<string, unknown> | undefined) ?? undefined;
  const parabotExtra = (extras?.parabot as Record<string, unknown> | undefined) ?? undefined;
  const rawEye = (parabotExtra?.eyeMidpoint ?? extras?.eyeMidpoint) as unknown;
  return Array.isArray(rawEye) && rawEye.length === 3 && rawEye.every((v) => typeof v === 'number' && Number.isFinite(v))
    ? [rawEye[0], rawEye[1], rawEye[2]]
    : undefined;
}

function extractFirstPersonStandingEye(assetExtras: unknown): [number, number, number] {
  const extras = (assetExtras as Record<string, unknown> | undefined) ?? undefined;
  const fp = (extras?.firstPerson as Record<string, unknown> | undefined) ?? undefined;
  const raw = fp?.eyeAnchorM;
  if (Array.isArray(raw) && raw.length === 3 && raw.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return [raw[0], raw[1], raw[2]];
  }
  const ref = FIRST_PERSON_RIG_CONTRACT.referenceEyeM;
  return [ref[0], ref[1], ref[2]];
}

function convertGripExportForSkeleton(
  grip: GripSocketExport | undefined,
  skeleton: import('three').Skeleton,
): GripSocketExport | undefined {
  if (!grip?.handLocal) return grip;
  const converted = gripForHandAxes(
    {
      side: grip.side,
      handAxes: grip.handAxes,
      socket: grip.handLocal,
      fingerQuaternions: grip.fingerQuaternions,
    },
    skeleton,
  );
  return {
    ...grip,
    handAxes: converted.handAxes,
    handLocal: converted.socket,
    fingerQuaternions: converted.fingerQuaternions ?? grip.fingerQuaternions,
  };
}

function convertJobWeaponRigForSkeleton(
  job: MotionPreviewJob,
  skeleton?: import('three').Skeleton,
): MotionPreviewJob {
  if (!skeleton) return job;
  let next = job;
  const savedRig = job.weaponRig as WeaponRigSpec | undefined;
  if (savedRig?.socket) {
    next = { ...next, weaponRig: gripForHandAxes(savedRig, skeleton) };
  }
  if (job.grip?.handLocal) {
    next = { ...next, grip: convertGripExportForSkeleton(job.grip, skeleton) };
  }
  if (job.secondaryProp) {
    let sec = job.secondaryProp;
    const secRig = sec.weaponRig as WeaponRigSpec | undefined;
    if (secRig?.socket) sec = { ...sec, weaponRig: gripForHandAxes(secRig, skeleton) };
    if (sec.grip?.handLocal) sec = { ...sec, grip: convertGripExportForSkeleton(sec.grip, skeleton) };
    if (sec !== job.secondaryProp) next = { ...next, secondaryProp: sec };
  }
  return next;
}

async function mountSingleProp(
  sceneRoot: Parameters<typeof mountPropWithGrip>[1],
  job: SecondaryPropMountJob,
  defaultSide: Side,
  defaultSocket?: SocketLocalTransform,
): Promise<{
  mountedPropObject?: Parameters<typeof mountPropWithGrip>[1];
  weaponAimFrame?: WeaponAimFrame;
  socket?: SocketLocalTransform;
  offHandSocket?: [number, number, number];
  offHandGrip?: WeaponOffHandGrip;
  fingerQuaternions?: Record<string, [number, number, number, number]>;
  side: Side;
  recipe?: GripSocketExport['recipe'];
}> {
  const parsedWeaponRig = job.weaponRig ? parseSocketDocument(job.weaponRig) : null;
  const parsedGrip = job.grip ? parseSocketDocument(job.grip) : null;
  const baseSide: Side = job.side ?? parsedWeaponRig?.side ?? parsedGrip?.side ?? defaultSide;
  const parsedSocket = job.socket ? parseSocketDocument(job.socket, baseSide) : null;

  const side: Side = parsedSocket?.side ?? baseSide;
  const fingerQuaternions = parsedWeaponRig?.fingerQuaternions ?? parsedGrip?.fingerQuaternions;
  const recipe = parsedWeaponRig?.recipe ?? parsedGrip?.recipe;
  const offHandSocket = parsedWeaponRig?.offHandSocket ?? parsedGrip?.offHandSocket;
  const offHandGrip = parsedWeaponRig?.offHandGrip ?? parsedGrip?.offHandGrip;
  const fallbackPresetSocket: SocketLocalTransform | undefined =
    job.propPreset === 'hammer'
      ? side === 'L'
        ? { position: [0.07, 0.055, -0.035], quaternion: [-0.2873, 0.7119, -0.5410, -0.3435] }
        : { position: [-0.07, 0.055, -0.035], quaternion: [0.2873, 0.7119, 0.5410, -0.3435] }
      : job.propPreset === 'tongs'
        ? side === 'L'
          ? { position: [0.013, 0.049, -0.021], quaternion: [0.1625, 0.5466, 0.5901, 0.5715] }
          : { position: [-0.013, 0.049, -0.021], quaternion: [-0.1625, 0.5466, -0.5901, 0.5715] }
        : undefined;
  const resolvedSocket: SocketLocalTransform =
    parsedSocket?.socket ??
    parsedWeaponRig?.socket ??
    parsedGrip?.socket ??
    fallbackPresetSocket ??
    defaultSocket ?? {
      position: [0, 0.08, 0.025],
      quaternion: side === 'L' ? [0, 0, 0.7071, 0.7071] : [0, 0, -0.7071, 0.7071],
    };

  if (!job.propUrl && (!job.propPreset || job.propPreset === 'none')) {
    const aimFrame = parsedWeaponRig?.aim ?? parsedGrip?.aim ?? parsedSocket?.aim;
    return { side, socket: resolvedSocket, offHandSocket, offHandGrip, weaponAimFrame: aimFrame, fingerQuaternions, recipe };
  }

  const handPattern =
    side === 'L'
      ? /^(mixamorig:?LeftHand|hand_l|left_hand)$/i
      : /^(mixamorig:?RightHand|hand_r|right_hand)$/i;
  type HandBoneArg = Parameters<typeof mountPropWithGrip>[0];
  let handBone: HandBoneArg | null = null;
  let fallbackHandNode: HandBoneArg | null = null;
  sceneRoot.traverse((o) => {
    if (!handPattern.test(o.name)) return;
    if ((o as { isBone?: boolean }).isBone) {
      if (!handBone) handBone = o as HandBoneArg;
    } else if (!fallbackHandNode) {
      fallbackHandNode = o as HandBoneArg;
    }
  });
  handBone = handBone ?? fallbackHandNode;
  if (!handBone) return { side, socket: resolvedSocket, offHandSocket, fingerQuaternions, recipe };

  let propMesh: Parameters<typeof mountPropWithGrip>[1] | null = null;
  if (job.propUrl) {
    const loadedProp = await loadGlbAsset(job.propUrl);
    propMesh = loadedProp.scene;
  } else if (job.propPreset && job.propPreset !== 'none') {
    propMesh = buildFpsWeaponProxy(defaultFpsPropConfig(job.propPreset as FpsPropPresetId));
  }
  if (!propMesh) return { side, socket: resolvedSocket, offHandSocket, fingerQuaternions, recipe };

  const mounted = mountPropWithGrip(handBone, propMesh, resolvedSocket);
  sceneRoot.updateMatrixWorld(true);

  let weaponAimFrame: WeaponAimFrame | undefined =
    parsedWeaponRig?.aim ?? parsedGrip?.aim ?? parsedSocket?.aim;
  if (!weaponAimFrame) {
    weaponAimFrame = job.propUrl
      ? inferWeaponAimFromObject(propMesh, job.muzzleAxis)
      : defaultWeaponAimFrame(job.propPreset ?? 'rifle');
  } else if (job.muzzleAxis) {
    weaponAimFrame = {
      ...weaponAimFrame,
      axis: [...job.muzzleAxis],
    };
  }

  return {
    mountedPropObject: mounted,
    weaponAimFrame,
    socket: resolvedSocket,
    offHandSocket,
    offHandGrip,
    fingerQuaternions,
    side,
    recipe,
  };
}

async function resolveAndMountWeapon(
  sceneRoot: Parameters<typeof mountPropWithGrip>[1],
  job: MotionPreviewJob,
  defaultSocket?: SocketLocalTransform,
  defaultSecondarySocket?: SocketLocalTransform,
): Promise<{
  mountedPropObject?: Parameters<typeof mountPropWithGrip>[1];
  mountedSecondaryPropObject?: Parameters<typeof mountPropWithGrip>[1];
  weaponAimFrame?: WeaponAimFrame;
  socket?: SocketLocalTransform;
  offHandSocket?: [number, number, number];
  offHandGrip?: WeaponOffHandGrip;
  fingerQuaternions?: Record<string, [number, number, number, number]>;
  side: Side;
  recipe?: GripSocketExport['recipe'];
}> {
  const stationR = job.stationProps ? job.station?.props?.R : undefined;
  const stationL = job.stationProps ? job.station?.props?.L : undefined;
  const primaryCfg: SecondaryPropMountJob = {
    propUrl: job.propUrl,
    propPreset: job.propPreset || (!job.propUrl ? stationR?.preset : undefined),
    grip: job.grip,
    weaponRig: job.weaponRig,
    socket: job.socket,
    muzzleAxis: job.muzzleAxis,
  };
  const primary = await mountSingleProp(sceneRoot, primaryCfg, 'R', defaultSocket);

  const secSide: Side = job.secondaryProp?.side ?? (primary.side === 'L' ? 'R' : 'L');
  const stationSec = secSide === 'L' ? stationL : stationR;
  const secCfg: SecondaryPropMountJob | undefined =
    job.secondaryProp?.propUrl || job.secondaryProp?.propPreset
      ? { ...job.secondaryProp, side: secSide }
      : stationSec?.preset
        ? { ...(job.secondaryProp ?? {}), propPreset: stationSec.preset, side: secSide }
        : undefined;

  let secondaryMounted: Parameters<typeof mountPropWithGrip>[1] | undefined;
  if (secCfg) {
    const sec = await mountSingleProp(sceneRoot, secCfg, secSide, defaultSecondarySocket);
    secondaryMounted = sec.mountedPropObject;
  }

  return {
    ...primary,
    mountedSecondaryPropObject: secondaryMounted,
  };
}

async function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('canvas.toBlob returned null'))), 'image/png');
  });
}

async function streamVideoFrames(
  job: MotionPreviewJob,
  duration: number,
  renderSingleFrame: (t: number, renderer: ReturnType<typeof createMotionPreviewRenderer>) => { canvas: HTMLCanvasElement; width: number; height: number },
  extra: { report?: MotionReport; marks?: MotionClipMarks; events?: MotionSpec['events'] } = {},
): Promise<MotionPreviewJobResult> {
  const fps = Math.max(10, Math.min(60, Math.round(job.videoFps ?? 30)));
  const dur = Math.max(0.1, duration || 1.0);
  const frameCount = Math.max(2, Math.round(dur * fps));
  const renderer = createMotionPreviewRenderer();
  let width = 0;
  let height = 0;
  try {
    for (let i = 0; i < frameCount; i++) {
      const t = frameCount <= 1 ? 0 : (i / (frameCount - 1)) * dur;
      const frame = renderSingleFrame(t, renderer);
      width = frame.width;
      height = frame.height;
      const blob = await canvasToPngBlob(frame.canvas);
      const url = `${job.frameUploadUrl}?i=${i}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'image/png' },
        body: blob,
      });
      if (!res.ok) throw new Error(`Frame ${i} upload failed: HTTP ${res.status}`);
    }
  } finally {
    renderer.dispose();
  }
  return {
    ok: true,
    width,
    height,
    frameCount,
    videoFps: fps,
    duration: dur,
    marks: extra.marks,
    events: extra.events,
    report: extra.report,
  };
}

export async function runMotionPreviewJob(job: MotionPreviewJob): Promise<MotionPreviewJobResult> {
  try {
    const views = resolvePreviewViews(job.views ?? [], job.azimuth, job.elevation);
    const hasFpsView = views.some((v) => v.mode === 'fps');

    // Mode 1: Direct animated / creature / Parabot / fp-view-68 GLB preview mode (zero Parahuman packs required)
    if (job.glbUrl || job.clipsGlbUrl) {
      const clipsSourceUrl = job.clipsGlbUrl || job.glbUrl!;
      const loaded = await loadGlbAsset(clipsSourceUrl);
      const pickClip = (clips: typeof loaded.animations, name?: string) => {
        if (!clips.length) return undefined;
        if (!name) return clips[0];
        const lower = name.trim().toLowerCase();
        return clips.find((c) => c.name.toLowerCase() === lower) ?? clips.find((c) => c.name.toLowerCase().includes(lower)) ?? clips[0];
      };
      // `@rest` shows the character standing still, whatever clips the file carries.
      let primaryClip = job.clip === '@rest' ? undefined : pickClip(loaded.animations, job.clip);
      const displayUrl = job.characterGlbUrl || (job.clipsGlbUrl && job.glbUrl ? job.glbUrl : undefined);
      const display = displayUrl ? await loadGlbAsset(displayUrl) : loaded;
      if (job.sequence && loaded.animations.length > 0) {
        const byName = new Map(loaded.animations.map((c) => [c.name, c]));
        const rig = job.sequence.segments.some(s => s.handIntents?.length)
          ? extractSkeletonFromGlbScene(display.scene, display.skeletons, loaded.animations) : undefined;
        primaryClip = stitchClipsSequence(byName, job.sequence,rig?{root:rig.rootObject,skeleton:rig.skeleton}:undefined);
      } else if (primaryClip && job.loopCycles && job.loopCycles > 1) {
        primaryClip = repeatClipCycles(primaryClip, job.loopCycles, job.videoFps ?? 30);
      }

      // If `--character-glb` (or `--glb` with `--clips-glb`) was provided alongside a skeleton-only
      // motion pack GLB, play the clip on the skinned character mesh directly (matching bone names).
      const displayRoot = display.scene;
      const displayAssetExtras = display.asset?.extras ?? loaded.asset?.extras;
      const body = extractSkeletonFromGlbScene(display.scene, display.skeletons, loaded.animations)?.skeleton;
      const isFpDisplay = Boolean(body?.bones.some((b) => b.name === 'weapon_r') && !body?.bones.some((b) => b.name === 'head'));
      const eyeAnchorRest: [number, number, number] | undefined = isFpDisplay
        ? [0, 0, 0]
        : extractGlbEyeAnchor(displayAssetExtras);

      if (job.headless ?? hasFpsView) {
        applyHeadlessGlbVisibility(displayRoot);
      }

      const weaponJob = convertJobWeaponRigForSkeleton(job, body);
      const mounted = await resolveAndMountWeapon(displayRoot, weaponJob);
      // A clip that leaves the fingers alone is played by games with the saved grip on top.
      const fingers = Object.entries(mounted.fingerQuaternions ?? {});
      if (fingers.length && !primaryClip?.tracks.some((t) => fingers.some(([name]) => t.name === `${name}.quaternion`))) {
        const grip = buildGripAnimationClip({ side: mounted.side, recipe: mounted.recipe ?? 'sword', boneQuaternions: Object.fromEntries(fingers) });
        if (primaryClip) {
          grip.name = primaryClip.name;
          grip.duration = primaryClip.duration;
          grip.tracks.push(...primaryClip.tracks);
        }
        primaryClip = grip;
      }

      let reference: Parameters<typeof renderGlbMotionPreviewSheet>[0]['reference'];
      if (job.refUrl) {
        const refLoaded = await loadGlbAsset(job.refUrl);
        const refClip = pickClip(refLoaded.animations, job.refClip || job.clip);
        reference = {
          root: refLoaded.scene,
          clip: refClip,
          mode: job.refMode ?? 'side-by-side',
          label: job.refLabel || refClip?.name || 'Reference',
          showSkeleton: job.showSkeleton,
        };
      }
      const isQuadRequest =
        job.quadGrid === true ||
        (job.views ?? []).some((v) => v.trim() === 'quad' || v.trim() === 'quad-2x2');
      const fixedBounds = job.videoMode ? measureGlbClipBounds(displayRoot, primaryClip, 16) : undefined;
      const baseGlbOpts = {
        root: displayRoot,
        clip: primaryClip,
        label: job.label || primaryClip?.name || 'Baked',
        views,
        cellSize: job.cellSize,
        title: job.title,
        showSkeleton: job.showSkeleton,
        focusBone: job.focusBone,
        fpsCamera: job.fpsCamera,
        eyeAnchorRest,
        mountedPropObject: mounted.mountedPropObject,
        weaponAimFrame: mounted.weaponAimFrame,
        weaponRig: job.weaponRig,
        showWeaponGizmos: job.showWeaponGizmos,
        clean: job.clean,
        keepFloorGrid: job.keepFloorGrid,
        quadGrid: isQuadRequest,
        station: job.station,
        diagnosticsOverlay: job.diagnosticsOverlay,
        fixedBounds,
        reference,
      };
      if (job.videoMode && job.frameUploadUrl) {
        return await streamVideoFrames(job, primaryClip?.duration ?? 1.0, (t, renderer) =>
          renderGlbMotionPreviewSheet({ ...baseGlbOpts, times: [t], renderer }),
        );
      }
      const sheet = renderGlbMotionPreviewSheet({ ...baseGlbOpts, times: job.times });
      return {
        ok: true,
        png: sheet.canvas.toDataURL('image/png'),
        width: sheet.width,
        height: sheet.height,
        cells: sheet.cells,
      };
    }

    if (!job.spec) return { ok: false, error: 'MotionPreviewJob requires either spec or glbUrl' };
    if (!job.packsUrl) return { ok: false, error: 'MotionPreviewJob requires packsUrl in Parahuman spec mode' };
    await initMpfbPacksFromUrl(job.packsUrl);
    const preset = job.preset || job.recipe?.preset || 'mpfb-wayfarer';
    const dataBase = job.parahumanDataUrl?.replace(/\/+$/, '');
    const headless = job.headless ?? (hasFpsView ? true : Boolean(job.recipe?.headless));

    // Attach optional finger pose from weaponRig / grip (both hands) onto spec before baking/posing
    const preParsed = job.weaponRig ? parseSocketDocument(job.weaponRig) : job.grip ? parseSocketDocument(job.grip) : null;
    let previewSpec: MotionSpec = applyWeaponRigFingerGrip(job.spec, preParsed, false);
    const preParsedSec = job.secondaryProp?.weaponRig
      ? parseSocketDocument(job.secondaryProp.weaponRig)
      : job.secondaryProp?.grip
        ? parseSocketDocument(job.secondaryProp.grip)
        : null;
    if (preParsedSec) {
      previewSpec = applyWeaponRigFingerGrip(previewSpec, preParsedSec, false);
    }

    // Mode 2: WYSIWYG `.motion.json` spec retargeted directly onto a custom `--character-glb` (Parabot, UE5, or fp-view-68)
    if (job.characterGlbUrl) {
      const donorHuman = createHuman({
        params: humanParams(preset) as never,
        surfaceMode: 'stick',
        quality: 'low',
        headless: false,
      });
      donorHuman.root.updateMatrixWorld(true);
      let donorRig = createParahumanControlRig(donorHuman);
      const donorWeaponJob = convertJobWeaponRigForSkeleton(job, donorHuman.skeleton.skeleton);
      const donorParsed = donorWeaponJob.weaponRig
        ? parseSocketDocument(donorWeaponJob.weaponRig)
        : donorWeaponJob.grip
          ? parseSocketDocument(donorWeaponJob.grip)
          : null;
      let donorSpec: MotionSpec = applyWeaponRigFingerGrip(job.spec, donorParsed, false);
      if (job.anchorDoc) {
        donorSpec = inlineAnchorPoseIntoSpec(donorSpec, job.anchorDoc, donorRig, {
          at: job.anchorAt,
          atMark: job.anchorAtMark,
        });
      }

      const loadedChar = await loadGlbAsset(job.characterGlbUrl);
      const charExt = extractSkeletonFromGlbScene(loadedChar.scene, loadedChar.skeletons, loadedChar.animations);
      if (!charExt) {
        return { ok: false, error: 'characterGlb contains no skeleton' };
      }
      loadedChar.scene.updateMatrixWorld(true);
      const charBones = new Set(charExt.skeleton.bones.map((b) => b.name));
      const charIsFirstPerson = charBones.has('weapon_r') && !charBones.has('head');
      const charIsUe5 = charIsFirstPerson || (charBones.has('spine_05') && charBones.has('neck_02'));
      const charRefEye = charIsFirstPerson ? extractFirstPersonStandingEye(loadedChar.asset?.extras) : undefined;
      if (charRefEye) {
        loadedChar.scene.position.set(
          loadedChar.scene.position.x + charRefEye[0],
          loadedChar.scene.position.y + charRefEye[1],
          loadedChar.scene.position.z + charRefEye[2],
        );
        loadedChar.scene.updateMatrixWorld(true);
      }
      const bridge = extractWeaponIkRigBridge(loadedChar.scene, loadedChar.asset?.extras);
      if (charRefEye) {
        bridge.eyeAnchorRest = loadedChar.scene.position.clone().set(charRefEye[0], charRefEye[1], charRefEye[2]);
      }
      // Same rule as the bake: fit donor proportions onto the target skeleton (positionsOnly for UE5/fp-view-68).
      const fittedRest = fitParahumanRestToSkeleton(donorHuman, charExt.skeleton, { positionsOnly: charIsUe5 });
      if (charRefEye) {
        loadedChar.scene.position.set(
          loadedChar.scene.position.x - charRefEye[0],
          loadedChar.scene.position.y - charRefEye[1],
          loadedChar.scene.position.z - charRefEye[2],
        );
        loadedChar.scene.updateMatrixWorld(true);
      }
      if (fittedRest) donorRig = createParahumanControlRig(donorHuman, { restTransforms: fittedRest });
      const rigBridge = fittedRest ? undefined : bridge;
      if (headless) {
        applyHeadlessGlbVisibility(loadedChar.scene);
      }
      const charWeaponJob = convertJobWeaponRigForSkeleton(job, charExt.skeleton);
      const mounted = await resolveAndMountWeapon(loadedChar.scene, charWeaponJob);
      const solveSocket = fittedRest
        ? (donorWeaponJob.socket ? parseSocketDocument(donorWeaponJob.socket, mounted.side)?.socket : undefined) ?? donorParsed?.socket ?? mounted.socket
        : mounted.socket;
      const solveOffHandSocket = fittedRest ? donorParsed?.offHandSocket ?? mounted.offHandSocket : mounted.offHandSocket;
      const solveOffHandGrip = fittedRest ? donorParsed?.offHandGrip ?? mounted.offHandGrip : mounted.offHandGrip;
      const eyeAnchorRest: [number, number, number] | undefined = charIsFirstPerson
        ? [0, 0, 0]
        : extractGlbEyeAnchor(loadedChar.asset?.extras);
      const solveCam = job.fpsCamera ? { ...job.fpsCamera } : undefined;
      if (
        charIsFirstPerson &&
        solveCam?.eyeAnchorM &&
        Math.hypot(solveCam.eyeAnchorM[0], solveCam.eyeAnchorM[1], solveCam.eyeAnchorM[2]) < 1e-4
      ) {
        delete solveCam.eyeAnchorM;
      }

      const { report, clip: donorClip } = runMotion(donorSpec, donorRig, {
        diagnostics: false,
        bake: true,
        keepDigitsNeutral: donorSpec.keepDigitsNeutral === true,
        weaponIk: {
          camera: solveCam,
          socket: solveSocket,
          aimFrame: mounted.weaponAimFrame,
          offHandSocket: solveOffHandSocket,
          offHandGrip: solveOffHandGrip,
          weaponRig: donorWeaponJob.weaponRig,
          rigBridge,
          eyeAnchorRest: fittedRest ? bridge.eyeAnchorRest : undefined,
        },
      });
      if (report.errors.length || !donorClip) {
        return { ok: false, error: report.errors.join('\n') || 'Failed to bake donor clip', report };
      }
      donorRig.reset();
      donorHuman.root.updateMatrixWorld(true);

      let previewClip: import('three').AnimationClip;
      if (charIsFirstPerson) {
        const camera = defaultFpsCameraConfig(solveCam);
        const eye = resolveFpsEyePositionFromBase(bridge.eyeAnchorRest ?? donorHuman.getEyeAnchorRest(), camera);
        const view = firstPersonViewMatrix(eye, camera);
        const weapon =
          solveSocket && mounted.weaponAimFrame
            ? {
                side: mounted.side,
                socket: solveSocket,
                aim: mounted.weaponAimFrame,
                parts: (job.weaponRig as WeaponMetadataSpec | undefined)?.parts,
              }
            : undefined;
        previewClip = bakeFirstPersonClip(donorHuman.root, donorHuman.skeleton.skeleton, donorClip, loadedChar.scene, charExt.skeleton, {
          fps: donorSpec.fps ?? 30,
          view,
          weapon,
        });
      } else if (charIsUe5) {
        previewClip = retargetCanonicalHumanoid(
          donorHuman.root,
          donorHuman.skeleton.skeleton,
          donorClip,
          loadedChar.scene,
          charExt.skeleton,
          {
            fps: donorSpec.fps ?? 30,
            clipName: donorClip.name,
            handMode: 'source',
            applySoleClearance: false,
            applyGarmentClearance: false,
            trackDrift: false,
          },
        ).clip;
      } else {
        previewClip = retargetClipBetweenSkeletons(
          donorClip,
          donorHuman.root,
          donorHuman.skeleton.skeleton,
          loadedChar.scene,
          charExt.skeleton,
          { fps: donorSpec.fps ?? 30 },
        ).clip;
      }
      if (!charIsFirstPerson && mounted.socket && (mounted.offHandGrip || mounted.offHandSocket)) {
        const locked = postSolveTargetGlbOffHandLock(previewClip, loadedChar.scene, {
          spec: donorSpec,
          socket: mounted.socket,
          side: mounted.side,
          offHandSocket: mounted.offHandSocket,
          offHandGrip: mounted.offHandGrip,
          weaponRig: charWeaponJob.weaponRig,
          aimFrame: mounted.weaponAimFrame,
        });
        report.warnings.push(...offHandLockWarnings(locked));
      }

      let reference: Parameters<typeof renderGlbMotionPreviewSheet>[0]['reference'];
      if (job.refUrl) {
        const refLoaded = await loadGlbAsset(job.refUrl);
        const refClip = refLoaded.animations.find((c) => !job.refClip || c.name.toLowerCase() === job.refClip.toLowerCase()) ?? refLoaded.animations[0];
        reference = {
          root: refLoaded.scene,
          clip: refClip,
          mode: job.refMode ?? 'side-by-side',
          label: job.refLabel || refClip?.name || 'Reference',
          showSkeleton: job.showSkeleton,
        };
      }

      const baseCharOpts = {
        root: loadedChar.scene,
        clip: previewClip,
        label: job.label || donorSpec.name || 'Spec',
        views,
        cellSize: job.cellSize,
        title: job.title || `${donorSpec.name} (WYSIWYG)`,
        showSkeleton: job.showSkeleton,
        focusBone: job.focusBone,
        fpsCamera: job.fpsCamera,
        eyeAnchorRest,
        mountedPropObject: mounted.mountedPropObject,
        weaponAimFrame: mounted.weaponAimFrame,
        weaponRig: charWeaponJob.weaponRig,
        showWeaponGizmos: job.showWeaponGizmos,
        clean: job.clean,
        weaponPartPhasesAt: (t: number) => evaluateSpecWeaponPartPhases(donorSpec, t, mounted.side),
        reference,
      };
      if (job.videoMode && job.frameUploadUrl) {
        return await streamVideoFrames(
          job,
          donorSpec.duration,
          (t, renderer) => renderGlbMotionPreviewSheet({ ...baseCharOpts, times: [t], renderer }),
          { report, marks: donorSpec.marks, events: donorSpec.events },
        );
      }
      const sheet = renderGlbMotionPreviewSheet({ ...baseCharOpts, times: job.times });
      return {
        ok: true,
        png: sheet.canvas.toDataURL('image/png'),
        width: sheet.width,
        height: sheet.height,
        cells: sheet.cells,
        report,
      };
    }

    // Mode 3: Standard Parahuman spec preview
    let human;
    if (job.recipe) {
      const built = await buildParahumanFromRecipe(job.recipe, {
        packsUrl: job.packsUrl,
        surfaceMode: job.surface ?? job.recipe.surface ?? 'styled',
        quality: job.quality ?? job.recipe.quality ?? 'medium',
        headless,
        wardrobeUrl: dataBase ? `${dataBase}/wardrobe` : undefined,
        garmentsUrl: dataBase ? `${dataBase}/garments` : undefined,
        facesUrl: dataBase ? `${dataBase}/faces` : undefined,
      });
      human = built.human;
    } else {
      human = createHuman({
        params: humanParams(preset) as never,
        surfaceMode: job.surface ?? 'mannequin',
        quality: job.quality ?? 'medium',
        headless,
      });
    }
    human.root.updateMatrixWorld(true);

    // Convert UE5-authored weapon rigs (`handAxes: "ue5"`) into this Parahuman's hand axes before mounting & finger gripping.
    const bodyJob = convertJobWeaponRigForSkeleton(job, human.skeleton.skeleton);
    const bodyParsed = bodyJob.weaponRig
      ? parseSocketDocument(bodyJob.weaponRig)
      : bodyJob.grip
        ? parseSocketDocument(bodyJob.grip)
        : null;
    previewSpec = applyWeaponRigFingerGrip(job.spec, bodyParsed, false);
    const bodyParsedSec = bodyJob.secondaryProp?.weaponRig
      ? parseSocketDocument(bodyJob.secondaryProp.weaponRig)
      : bodyJob.secondaryProp?.grip
        ? parseSocketDocument(bodyJob.secondaryProp.grip)
        : null;
    if (bodyParsedSec) {
      previewSpec = applyWeaponRigFingerGrip(previewSpec, bodyParsedSec, false);
    }

    const anchors = human.getFirstPersonAnchors();
    const defaultSide: Side = bodyParsed?.side ?? 'R';
    const palm = defaultSide === 'L' ? anchors.palmL : anchors.palmR;
    const otherPalm = defaultSide === 'L' ? anchors.palmR : anchors.palmL;
    const mounted = await resolveAndMountWeapon(
      human.root,
      bodyJob,
      {
        position: [palm.localPosition.x, palm.localPosition.y, palm.localPosition.z],
        quaternion: [palm.localQuaternion.x, palm.localQuaternion.y, palm.localQuaternion.z, palm.localQuaternion.w],
      },
      {
        position: [otherPalm.localPosition.x, otherPalm.localPosition.y, otherPalm.localPosition.z],
        quaternion: [otherPalm.localQuaternion.x, otherPalm.localQuaternion.y, otherPalm.localQuaternion.z, otherPalm.localQuaternion.w],
      },
    );

    const rig = createParahumanControlRig(human);
    if (job.anchorDoc) {
      previewSpec = inlineAnchorPoseIntoSpec(previewSpec, job.anchorDoc, rig, {
        at: job.anchorAt,
        atMark: job.anchorAtMark,
      });
    }
    const weaponIkOpts = {
      camera: job.fpsCamera,
      eyeAnchorRest: human.getEyeAnchorRest(),
      socket: mounted.socket,
      aimFrame: mounted.weaponAimFrame,
      offHandSocket: mounted.offHandSocket,
      offHandGrip: mounted.offHandGrip,
      weaponRig: job.weaponRig,
    };
    const { report, frames } = runMotion(previewSpec, rig, { diagnostics: false, weaponIk: weaponIkOpts });
    if (report.errors.length) return { ok: false, error: report.errors.join('\n'), report };
    let reference: Parameters<typeof renderMotionPreviewSheet>[0]['reference'];
    if (job.refUrl) {
      const refHuman = createHuman({
        params: humanParams(preset) as never,
        surfaceMode: job.surface ?? 'mannequin',
        quality: job.quality ?? 'medium',
        headless,
      });
      refHuman.root.updateMatrixWorld(true);
      const loaded = await loadClipForParahuman(job.refUrl, refHuman, { clipName: job.refClip });
      reference = {
        root: refHuman.root,
        clip: loaded.clip,
        mode: job.refMode ?? 'overlay',
        postSolve: refHuman.skeleton.mpfbRig ? () => applyTwistAndHelperSolve(refHuman.skeleton.mpfbRig!) : undefined,
        label: loaded.sourceClipName,
      };
    }
    const baseSpecOpts = {
      root: human.root,
      rig,
      spec: previewSpec,
      views,
      cellSize: job.cellSize,
      title: job.title,
      focusBone: job.focusBone,
      fpsCamera: job.fpsCamera,
      eyeAnchorRest: human.getEyeAnchorRest(),
      mountedPropObject: mounted.mountedPropObject,
      weaponAimFrame: mounted.weaponAimFrame,
      weaponRig: job.weaponRig,
      showWeaponGizmos: job.showWeaponGizmos,
      clean: job.clean,
      weaponIk: weaponIkOpts,
      weaponIkTrack: frames,
      reference,
    };
    if (job.videoMode && job.frameUploadUrl) {
      return await streamVideoFrames(
        job,
        previewSpec.duration,
        (t, renderer) => renderMotionPreviewSheet({ ...baseSpecOpts, times: [t], renderer }),
        { report, marks: previewSpec.marks, events: previewSpec.events },
      );
    }
    const sheet = renderMotionPreviewSheet({ ...baseSpecOpts, times: job.times });
    return {
      ok: true,
      png: sheet.canvas.toDataURL('image/png'),
      width: sheet.width,
      height: sheet.height,
      cells: sheet.cells,
      report,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err) };
  }
}

/** Fetch a job, run it, and POST the result to `job.resultUrl` when set. */
export async function runMotionPreviewFromUrl(jobUrl: string): Promise<MotionPreviewJobResult> {
  let job: MotionPreviewJob | undefined;
  let result: MotionPreviewJobResult;
  try {
    const res = await fetch(jobUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${jobUrl}`);
    job = (await res.json()) as MotionPreviewJob;
    result = await runMotionPreviewJob(job);
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (job?.resultUrl) {
    await fetch(job.resultUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(result) });
  }
  return result;
}

export {
  renderGlbMotionPreviewSheet,
  renderMotionPreviewSheet,
  resolvePreviewViews,
  PREVIEW_VIEWS,
  PREVIEW_VIEW_SETS,
} from '@asset-studio/motion';
