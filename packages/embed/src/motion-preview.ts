/**
 * Motion preview page bundle (`studio motion preview`). Zero-server: every URL comes from the job, so
 * any static host or the CLI's loopback server can drive it.
 */
import { applyTwistAndHelperSolve, createHuman, initMpfbPacksFromUrl, presetParams, type SurfaceMode } from '@asset-studio/parahuman';
import { createParahumanControlRig, loadClipForParahuman } from '@asset-studio/motion/parahuman';
import { buildParahumanFromRecipe, type ParahumanRecipeInput } from '@asset-studio/editors';
import {
  renderMotionPreviewSheet,
  resolvePreviewViews,
  runMotion,
  type FpsCameraConfig,
  type MotionPreviewCell,
  type MotionReport,
  type MotionSpec,
} from '@asset-studio/motion';

export interface MotionPreviewJob {
  spec: MotionSpec;
  /** Base URL of the parahuman-data packs. */
  packsUrl: string;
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
  cells?: MotionPreviewCell[];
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
    await initMpfbPacksFromUrl(job.packsUrl);
    const preset = job.preset || job.recipe?.preset || 'mpfb-wayfarer';
    const dataBase = job.parahumanDataUrl?.replace(/\/+$/, '');
    const views = resolvePreviewViews(job.views ?? [], job.azimuth, job.elevation);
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
    const rig = createParahumanControlRig(human);
    const { report } = runMotion(job.spec, rig, { diagnostics: false });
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
      spec: job.spec,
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

export { renderMotionPreviewSheet, resolvePreviewViews, PREVIEW_VIEWS, PREVIEW_VIEW_SETS } from '@asset-studio/motion';
