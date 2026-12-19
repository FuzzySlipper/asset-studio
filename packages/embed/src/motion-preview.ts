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
  loadGlbAsset,
  mountPropWithGrip,
  renderGlbMotionPreviewSheet,
  renderMotionPreviewSheet,
  resolvePreviewViews,
  runMotion,
  type FpsCameraConfig,
  type FpsPropPresetId,
  type GlbMotionPreviewCell,
  type GripSocketExport,
  type MotionPreviewCell,
  type MotionReport,
  type MotionSpec,
} from '@asset-studio/motion';

export interface MotionPreviewJob {
  spec?: MotionSpec;
  /** Optional direct animated/creature GLB URL (skips Parahuman packs — zero-server creature preview). */
  glbUrl?: string;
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

export async function runMotionPreviewJob(job: MotionPreviewJob): Promise<MotionPreviewJobResult> {
  try {
    const views = resolvePreviewViews(job.views ?? [], job.azimuth, job.elevation);

    // Direct animated / creature / Parabot GLB preview mode (zero Parahuman packs required)
    if (job.glbUrl) {
      const loaded = await loadGlbAsset(job.glbUrl);
      const pickClip = (clips: typeof loaded.animations, name?: string) => {
        if (!clips.length) return undefined;
        if (!name) return clips[0];
        const lower = name.trim().toLowerCase();
        return clips.find((c) => c.name.toLowerCase() === lower) ?? clips.find((c) => c.name.toLowerCase().includes(lower)) ?? clips[0];
      };
      const primaryClip = pickClip(loaded.animations, job.clip);

      // Extract optional eyeMidpoint from Parabot/Parahuman glTF asset.extras
      const extras = (loaded.asset?.extras as Record<string, unknown> | undefined) ?? undefined;
      const parabotExtra = (extras?.parabot as Record<string, unknown> | undefined) ?? undefined;
      const rawEye = (parabotExtra?.eyeMidpoint ?? extras?.eyeMidpoint) as unknown;
      const eyeAnchorRest: [number, number, number] | undefined =
        Array.isArray(rawEye) && rawEye.length === 3 && rawEye.every((v) => typeof v === 'number' && Number.isFinite(v))
          ? [rawEye[0], rawEye[1], rawEye[2]]
          : undefined;

      // Mount optional weapon GLB or procedural proxy prop onto the hand bone in GLB mode
      if (job.propUrl || (job.propPreset && job.propPreset !== 'none')) {
        const side = job.grip?.side ?? 'R';
        const handPattern =
          side === 'L'
            ? /^(mixamorig:?LeftHand|hand_l|left_hand)$/i
            : /^(mixamorig:?RightHand|hand_r|right_hand)$/i;
        type HandBoneArg = Parameters<typeof mountPropWithGrip>[0];
        let handBone: HandBoneArg | null = null;
        let fallbackHandNode: HandBoneArg | null = null;
        loaded.scene.traverse((o) => {
          if (!handPattern.test(o.name)) return;
          if ((o as { isBone?: boolean }).isBone) {
            if (!handBone) handBone = o as HandBoneArg;
          } else if (!fallbackHandNode) {
            fallbackHandNode = o as HandBoneArg;
          }
        });
        handBone = handBone ?? fallbackHandNode;
        if (handBone) {
          let propMesh: Parameters<typeof mountPropWithGrip>[1] | null = null;
          if (job.propUrl) {
            const loadedProp = await loadGlbAsset(job.propUrl);
            propMesh = loadedProp.scene;
          } else if (job.propPreset && job.propPreset !== 'none') {
            propMesh = buildFpsWeaponProxy(defaultFpsPropConfig(job.propPreset as FpsPropPresetId));
          }
          if (propMesh) {
            const defaultSocket = {
              position: [0, 0.06, 0.03] as [number, number, number],
              quaternion: [0, 0, 0, 1] as [number, number, number, number],
            };
            const socket = job.grip?.handLocal ?? defaultSocket;
            mountPropWithGrip(handBone, propMesh, socket);
            loaded.scene.updateMatrixWorld(true);
          }
        }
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
      const sheet = renderGlbMotionPreviewSheet({
        root: loaded.scene,
        clip: primaryClip,
        label: job.label || primaryClip?.name || 'Baked',
        times: job.times,
        views,
        cellSize: job.cellSize,
        title: job.title,
        showSkeleton: job.showSkeleton,
        fpsCamera: job.fpsCamera,
        eyeAnchorRest,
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
    const hasFpsView = views.some((v) => v.mode === 'fps');
    const headless = job.headless ?? (hasFpsView ? true : Boolean(job.recipe?.headless));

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

    // If a weapon prop or grip.json socket is supplied, mount the weapon onto the target hand bone
    // and attach any grip finger pose onto the spec if not already present.
    let previewSpec: MotionSpec = job.spec;
    if (job.grip?.fingerQuaternions && (!previewSpec.handGrips || !previewSpec.handGrips[job.grip.side])) {
      previewSpec = {
        ...previewSpec,
        handGrips: {
          ...(previewSpec.handGrips ?? {}),
          [job.grip.side]: {
            side: job.grip.side,
            recipe: job.grip.recipe,
            boneQuaternions: job.grip.fingerQuaternions,
          },
        },
      };
    }
    if (job.propUrl || job.propPreset) {
      const side = job.grip?.side ?? 'R';
      const handBoneName = side === 'L' ? 'hand_l' : 'hand_r';
      const handBone = human.skeleton.skeleton.bones.find((b) => b.name === handBoneName);
      if (handBone) {
        let propMesh = null;
        if (job.propUrl) {
          const loaded = await loadGlbAsset(job.propUrl);
          propMesh = loaded.scene;
        } else if (job.propPreset && job.propPreset !== 'none') {
          propMesh = buildFpsWeaponProxy(defaultFpsPropConfig(job.propPreset as FpsPropPresetId));
        }
        if (propMesh) {
          const anchors = human.getFirstPersonAnchors();
          const palm = side === 'L' ? anchors.palmL : anchors.palmR;
          const socket = job.grip?.handLocal ?? {
            position: [palm.localPosition.x, palm.localPosition.y, palm.localPosition.z] as [number, number, number],
            quaternion: [palm.localQuaternion.x, palm.localQuaternion.y, palm.localQuaternion.z, palm.localQuaternion.w] as [number, number, number, number],
          };
          mountPropWithGrip(handBone, propMesh, socket);
          human.root.updateMatrixWorld(true);
        }
      }
    }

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
