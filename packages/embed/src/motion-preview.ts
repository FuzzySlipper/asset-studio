/**
 * Motion preview page bundle (`studio motion preview`). Zero-server: every URL comes from the job, so
 * any static host or the CLI's loopback server can drive it.
 */
import { applyTwistAndHelperSolve, createHuman, initMpfbPacksFromUrl, presetParams, type SurfaceMode } from '@asset-studio/parahuman';
import { createParahumanControlRig, loadClipForParahuman } from '@asset-studio/motion/parahuman';
import { buildParahumanFromRecipe, type ParahumanRecipeInput } from '@asset-studio/editors';
import {
  buildFpsWeaponProxy,
  defaultFpsPropConfig,
  defaultWeaponAimFrame,
  extractSkeletonFromGlbScene,
  inferWeaponAimFromObject,
  loadGlbAsset,
  mountPropWithGrip,
  parseSocketDocument,
  renderGlbMotionPreviewSheet,
  renderMotionPreviewSheet,
  resolvePreviewViews,
  retargetClipBetweenSkeletons,
  runMotion,
  type FpsCameraConfig,
  type FpsPropPresetId,
  type GlbMotionPreviewCell,
  type GripSocketExport,
  type MotionPreviewCell,
  type MotionReport,
  type MotionSpec,
  type Side,
  type SocketLocalTransform,
  type WeaponAimFrame,
  type WeaponRigSpec,
} from '@asset-studio/motion';

export interface MotionPreviewJob {
  spec?: MotionSpec;
  /** Optional direct animated/creature GLB URL (skips Parahuman packs — zero-server creature preview). */
  glbUrl?: string;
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
  /** Optional procedural weapon proxy preset (`sword|pistol|rifle|axe|dagger`). */
  propPreset?: string;
  /** Optional custom weapon GLB URL to mount in hand during preview. */
  propUrl?: string;
  /** Optional `grip.json` socket + finger pose contract from `studio motion grip`. */
  grip?: GripSocketExport;
  /** Optional `weapon-rig/1` sidecar (socket + aim axis + off-hand socket + fingers). */
  weaponRig?: WeaponRigSpec;
  /** Optional explicit game socket JSON (`{ offset, rotation }` or `{ position, quaternion }` or `assets.json`). */
  socket?: Record<string, unknown>;
  /** Optional muzzle/barrel forward axis override `[x, y, z]` in weapon-local space. */
  muzzleAxis?: [number, number, number];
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
  /** PNG data URL of the contact sheet. */
  png?: string;
  width?: number;
  height?: number;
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

async function resolveAndMountWeapon(
  sceneRoot: Parameters<typeof mountPropWithGrip>[1],
  job: MotionPreviewJob,
  defaultSocket?: SocketLocalTransform,
): Promise<{
  mountedPropObject?: Parameters<typeof mountPropWithGrip>[1];
  weaponAimFrame?: WeaponAimFrame;
  fingerQuaternions?: Record<string, [number, number, number, number]>;
  side: Side;
  recipe?: GripSocketExport['recipe'];
}> {
  const parsedWeaponRig = job.weaponRig ? parseSocketDocument(job.weaponRig) : null;
  const parsedGrip = job.grip ? parseSocketDocument(job.grip) : null;
  const baseSide: Side = parsedWeaponRig?.side ?? parsedGrip?.side ?? 'R';
  const parsedSocket = job.socket ? parseSocketDocument(job.socket, baseSide) : null;

  const side: Side = parsedSocket?.side ?? baseSide;
  const fingerQuaternions = parsedWeaponRig?.fingerQuaternions ?? parsedGrip?.fingerQuaternions;
  const recipe = parsedWeaponRig?.recipe ?? parsedGrip?.recipe;

  if (!job.propUrl && (!job.propPreset || job.propPreset === 'none')) {
    return { side, fingerQuaternions, recipe };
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
  if (!handBone) return { side, fingerQuaternions, recipe };

  let propMesh: Parameters<typeof mountPropWithGrip>[1] | null = null;
  if (job.propUrl) {
    const loadedProp = await loadGlbAsset(job.propUrl);
    propMesh = loadedProp.scene;
  } else if (job.propPreset && job.propPreset !== 'none') {
    propMesh = buildFpsWeaponProxy(defaultFpsPropConfig(job.propPreset as FpsPropPresetId));
  }
  if (!propMesh) return { side, fingerQuaternions, recipe };

  const socket: SocketLocalTransform =
    parsedSocket?.socket ??
    parsedWeaponRig?.socket ??
    parsedGrip?.socket ??
    defaultSocket ?? {
      position: [0, 0.06, 0.03],
      quaternion: [0, 0, 0, 1],
    };

  const mounted = mountPropWithGrip(handBone, propMesh, socket);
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
    fingerQuaternions,
    side,
    recipe,
  };
}

export async function runMotionPreviewJob(job: MotionPreviewJob): Promise<MotionPreviewJobResult> {
  try {
    const views = resolvePreviewViews(job.views ?? [], job.azimuth, job.elevation);
    const hasFpsView = views.some((v) => v.mode === 'fps');

    // Mode 1: Direct animated / creature / Parabot GLB preview mode (zero Parahuman packs required)
    if (job.glbUrl) {
      const loaded = await loadGlbAsset(job.glbUrl);
      const pickClip = (clips: typeof loaded.animations, name?: string) => {
        if (!clips.length) return undefined;
        if (!name) return clips[0];
        const lower = name.trim().toLowerCase();
        return clips.find((c) => c.name.toLowerCase() === lower) ?? clips.find((c) => c.name.toLowerCase().includes(lower)) ?? clips[0];
      };
      const primaryClip = pickClip(loaded.animations, job.clip);
      const eyeAnchorRest = extractGlbEyeAnchor(loaded.asset?.extras);

      if (job.headless ?? hasFpsView) {
        applyHeadlessGlbVisibility(loaded.scene);
      }

      const mounted = await resolveAndMountWeapon(loaded.scene, job);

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
      const sheet = renderGlbMotionPreviewSheet({
        root: loaded.scene,
        clip: primaryClip,
        label: job.label || primaryClip?.name || 'Baked',
        times: job.times,
        views,
        cellSize: job.cellSize,
        title: job.title,
        showSkeleton: job.showSkeleton,
        focusBone: job.focusBone,
        fpsCamera: job.fpsCamera,
        eyeAnchorRest,
        mountedPropObject: mounted.mountedPropObject,
        weaponAimFrame: mounted.weaponAimFrame,
        reference,
      });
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

    // Attach optional finger pose from weaponRig / grip onto spec before baking/posing
    let previewSpec: MotionSpec = job.spec;
    const preParsed = job.weaponRig ? parseSocketDocument(job.weaponRig) : job.grip ? parseSocketDocument(job.grip) : null;
    if (preParsed?.fingerQuaternions && (!previewSpec.handGrips || !previewSpec.handGrips[preParsed.side])) {
      previewSpec = {
        ...previewSpec,
        handGrips: {
          ...(previewSpec.handGrips ?? {}),
          [preParsed.side]: {
            side: preParsed.side,
            recipe: preParsed.recipe ?? 'sword',
            boneQuaternions: preParsed.fingerQuaternions,
          },
        },
      };
    }

    // Mode 2: WYSIWYG `.motion.json` spec retargeted directly onto a custom `--character-glb` (e.g. Parabot or exported Parahuman)
    if (job.characterGlbUrl) {
      const donorHuman = createHuman({
        params: humanParams(preset) as never,
        surfaceMode: 'stick',
        quality: 'low',
        headless: false,
      });
      donorHuman.root.updateMatrixWorld(true);
      const donorRig = createParahumanControlRig(donorHuman);
      const { report, clip: donorClip } = runMotion(previewSpec, donorRig, {
        diagnostics: false,
        bake: true,
        keepDigitsNeutral: previewSpec.keepDigitsNeutral === true,
      });
      if (report.errors.length || !donorClip) {
        return { ok: false, error: report.errors.join('\n') || 'Failed to bake donor clip', report };
      }
      donorRig.reset();
      donorHuman.root.updateMatrixWorld(true);

      const loadedChar = await loadGlbAsset(job.characterGlbUrl);
      const charExt = extractSkeletonFromGlbScene(loadedChar.scene, loadedChar.skeletons, loadedChar.animations);
      if (!charExt) {
        return { ok: false, error: 'characterGlb contains no skeleton', report };
      }
      loadedChar.scene.updateMatrixWorld(true);
      const retargeted = retargetClipBetweenSkeletons(
        donorClip,
        donorHuman.root,
        donorHuman.skeleton.skeleton,
        loadedChar.scene,
        charExt.skeleton,
        { fps: previewSpec.fps ?? 30 },
      );

      if (headless) {
        applyHeadlessGlbVisibility(loadedChar.scene);
      }
      const mounted = await resolveAndMountWeapon(loadedChar.scene, job);
      const eyeAnchorRest = extractGlbEyeAnchor(loadedChar.asset?.extras);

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

      const sheet = renderGlbMotionPreviewSheet({
        root: loadedChar.scene,
        clip: retargeted.clip,
        label: job.label || previewSpec.name || 'Spec',
        times: job.times,
        views,
        cellSize: job.cellSize,
        title: job.title || `${previewSpec.name} (WYSIWYG)`,
        showSkeleton: job.showSkeleton,
        focusBone: job.focusBone,
        fpsCamera: job.fpsCamera,
        eyeAnchorRest,
        mountedPropObject: mounted.mountedPropObject,
        weaponAimFrame: mounted.weaponAimFrame,
        reference,
      });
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
        surfaceMode: job.surface ?? job.recipe.surface ?? 'styled',
        quality: job.quality ?? job.recipe.quality ?? 'medium',
        headless,
        wardrobeUrl: dataBase ? `${dataBase}/wardrobe` : undefined,
        garmentsUrl: dataBase ? `${dataBase}/garments` : undefined,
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

    const anchors = human.getFirstPersonAnchors();
    const defaultSide: Side = preParsed?.side ?? 'R';
    const palm = defaultSide === 'L' ? anchors.palmL : anchors.palmR;
    const mounted = await resolveAndMountWeapon(human.root, job, {
      position: [palm.localPosition.x, palm.localPosition.y, palm.localPosition.z],
      quaternion: [palm.localQuaternion.x, palm.localQuaternion.y, palm.localQuaternion.z, palm.localQuaternion.w],
    });

    const rig = createParahumanControlRig(human);
    const { report } = runMotion(previewSpec, rig, { diagnostics: false });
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
    const sheet = renderMotionPreviewSheet({
      root: human.root,
      rig,
      spec: previewSpec,
      times: job.times,
      views,
      cellSize: job.cellSize,
      title: job.title,
      focusBone: job.focusBone,
      fpsCamera: job.fpsCamera,
      eyeAnchorRest: human.getEyeAnchorRest(),
      mountedPropObject: mounted.mountedPropObject,
      weaponAimFrame: mounted.weaponAimFrame,
      reference,
    });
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
