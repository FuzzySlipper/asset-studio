import { Vector3, type AnimationClip } from 'three';
import { loadGlbAsset } from '@asset-studio/motion';
import { bindClipToParabot } from './assembler.js';
import { getBundledClipPackGlb, getBundledFpsClipPackGlb } from './browser-kits.js';
import type { ParabotFamilyId, ParabotModel } from './types.js';

interface LoadedClipPack {
  clips: AnimationClip[];
  restRootY?: number;
}

const cachedPacks = new Map<ParabotFamilyId, Promise<LoadedClipPack>>();
const cachedFpsPacks = new Map<ParabotFamilyId, Promise<LoadedClipPack>>();

function findPackRestRootY(scene: { updateMatrixWorld(force?: boolean): void; traverse(cb: (o: unknown) => void): void }): number | undefined {
  scene.updateMatrixWorld(true);
  const wp = new Vector3();
  let found: number | undefined;
  scene.traverse((obj) => {
    if (found !== undefined) return;
    const o = obj as { name?: string; getWorldPosition?: (t: Vector3) => Vector3 };
    if (o.name && /^(mixamorig:?Hips|pelvis)$/i.test(o.name) && typeof o.getWorldPosition === 'function') {
      o.getWorldPosition(wp);
      if (wp.y > 0.05) found = wp.y;
    }
  });
  return found;
}

/**
 * Loads (and memoizes) the bundled authored clip pack for a Parabot family with zero procedural
 * fallback animations and zero server calls:
 * - `biped-bot`: Motion Builder clips (`Standing-Idle`, `Walk`, `Wave`, `Point`) + CC0 Mesh2Motion damage clips (`Limp`, `Crawl`) on `mixamo-22`.
 * - `hexapod-bug`: CC0 Mesh2Motion spider clips (`Walk`, `Idle`, `Threat`, `Bite`) + damage locomotion clips (`Limp`, `Drag_Rear`, `Crawl`) on `arachnid-v1`.
 */
export async function getAuthoredParabotClipPack(family: ParabotFamilyId): Promise<LoadedClipPack> {
  let promise = cachedPacks.get(family);
  if (!promise) {
    promise = (async () => {
      const glb = getBundledClipPackGlb(family);
      const loaded = await loadGlbAsset(glb);
      const restRootY = findPackRestRootY(loaded.scene);
      return { clips: loaded.animations, restRootY };
    })();
    cachedPacks.set(family, promise);
  }
  const pack = await promise;
  return {
    clips: pack.clips.map((c) => c.clone()),
    restRootY: pack.restRootY,
  };
}

/**
 * Binds the family's canonical authored clip pack onto an assembled `ParabotModel`
 * (scaling root locomotion height proportionally to the model's bind pose so feet stay grounded):
 * - `biped-bot`: Motion Builder + Mesh2Motion `Standing-Idle`, `Walk`, `Wave`, `Point`, `Limp`, `Crawl` (`mixamo-22`).
 * - `hexapod-bug`: Mesh2Motion CC0 Spider `Walk`, `Idle`, `Threat`, `Bite`, `Limp`, `Drag_Rear`, `Crawl` (`arachnid-v1`).
 */
export async function buildBuiltinClipsForParabot(model: ParabotModel): Promise<AnimationClip[]> {
  const pack = await getAuthoredParabotClipPack(model.family);
  return pack.clips.map((clip) =>
    bindClipToParabot(model, clip, { sourceRestRootY: pack.restRootY }),
  );
}

/**
 * Loads (and memoizes) the bundled FPS camera-staged weapon clip pack for a Parabot family
 * (`biped-bot` / `biped-bug` on `mixamo-22`: `FPS_Rifle_Idle`, `FPS_Rifle_Walk`, `FPS_Rifle_Fire`,
 * `FPS_Pistol_Idle`, `FPS_Pistol_Fire`, `FPS_Melee_Slash`, `FPS_Kick`).
 */
export async function getAuthoredParabotFpsClipPack(family: ParabotFamilyId): Promise<LoadedClipPack> {
  let promise = cachedFpsPacks.get(family);
  if (!promise) {
    promise = (async () => {
      const glb = getBundledFpsClipPackGlb(family);
      const loaded = await loadGlbAsset(glb);
      const restRootY = findPackRestRootY(loaded.scene);
      return { clips: loaded.animations, restRootY };
    })();
    cachedFpsPacks.set(family, promise);
  }
  const pack = await promise;
  return {
    clips: pack.clips.map((c) => c.clone()),
    restRootY: pack.restRootY,
  };
}

/**
 * Binds the family's camera-staged FPS weapon clip pack onto an assembled `ParabotModel`
 * (compatible with both full-body and `headless: true` rigs on `mixamo-22`).
 */
export async function buildFpsClipsForParabot(model: ParabotModel): Promise<AnimationClip[]> {
  const pack = await getAuthoredParabotFpsClipPack(model.family);
  return pack.clips.map((clip) =>
    bindClipToParabot(model, clip, { sourceRestRootY: pack.restRootY }),
  );
}
