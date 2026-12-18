/**
 * Browser- and Node-side binary GLB export for `@asset-studio/paracritter`.
 *
 * Carries `rigProfile`, `contractVersion`, `species`, `family`, `conformance`,
 * `renderPipeline`, and the full `paracritterManifest` inside glTF `asset.extras`
 * (using `@asset-studio/motion`'s `patchGlbExtras`), with optional top-4 skin-weight
 * quantization for Rusty Engine admission.
 */
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { clone as cloneSkeletonScene } from 'three/examples/jsm/utils/SkeletonUtils.js';
import {
  AnimationClip,
  BufferAttribute,
  PropertyBinding,
  type BufferGeometry,
  type Object3D,
  type Skeleton,
  type SkinnedMesh,
} from 'three';
import { patchGlbExtras } from '@asset-studio/motion';
import type { CritterManifest } from './kernel/types.js';
import type { CritterRecipe } from './recipes.js';

export interface CritterGLBExportOptions {
  /** Animation clips to embed (defaults to all clips registered on the CritterModel). */
  animations?: AnimationClip[];
  /** Export only visible objects (default `false`). */
  onlyVisible?: boolean;
  /** Embed materials and geometry as binary GLB (default `true`). */
  binary?: boolean;
  /**
   * Maximum bone influences per vertex (default `4` for Rusty Engine compatibility;
   * pass `8` or `0` to preserve 8-weight `JOINTS_1`/`WEIGHTS_1` attributes).
   */
  maxWeights?: number;
  /**
   * Whether to export in canonical rest pose (`'rest'`, default — recommended for rigged
   * animations and `audit-glb`) or freeze the current live pose (`'current'`).
   */
  poseMode?: 'rest' | 'current';
  /** Optional additional key/value metadata merged into glTF `asset.extras`. */
  assetExtras?: Record<string, unknown>;
  /**
   * Internal hook invoked synchronously on the isolated export scene clone before serialization
   * (e.g. resetting cloned bones to rest pose without mutating the live rig).
   */
  prepareExportRoot?: (exportRoot: Object3D) => void;
}

/**
 * Returns a cloned `BufferGeometry` whose skin weights are reduced to at most 4 influences
 * per vertex (`skinIndex` + `skinWeight` only; `JOINTS_1`/`WEIGHTS_1` stripped) with top-4
 * weights renormalized to sum to 1.0.
 */
export function quantizeSkinWeightsMax4(geom: BufferGeometry): BufferGeometry {
  const idx0 = geom.getAttribute('skinIndex');
  const w0 = geom.getAttribute('skinWeight');
  if (!idx0 || !w0) return geom.clone();

  const idx1 = geom.getAttribute('JOINTS_1') ?? geom.getAttribute('skinIndex1');
  const w1 = geom.getAttribute('WEIGHTS_1') ?? geom.getAttribute('skinWeight1');
  const count = idx0.count;
  const outIdx = new Uint16Array(count * 4);
  const outW = new Float32Array(count * 4);

  const pairs: Array<[number, number]> = [];
  for (let v = 0; v < count; v++) {
    pairs.length = 0;
    const n0 = Math.min(4, idx0.itemSize);
    for (let k = 0; k < n0; k++) {
      const wt = w0.getComponent(v, k);
      if (wt > 0) pairs.push([Math.max(0, Math.round(idx0.getComponent(v, k))), wt]);
    }
    if (idx1 && w1) {
      const n1 = Math.min(4, idx1.itemSize);
      for (let k = 0; k < n1; k++) {
        const wt = w1.getComponent(v, k);
        if (wt > 0) pairs.push([Math.max(0, Math.round(idx1.getComponent(v, k))), wt]);
      }
    }

    if (pairs.length > 1) {
      for (let i = 0; i < pairs.length; i++) {
        for (let j = pairs.length - 1; j > i; j--) {
          if (pairs[j][0] === pairs[i][0]) {
            pairs[i][1] += pairs[j][1];
            pairs.splice(j, 1);
          }
        }
      }
      pairs.sort((a, b) => b[1] - a[1]);
    }

    const take = Math.min(4, pairs.length);
    let sum = 0;
    for (let k = 0; k < take; k++) sum += pairs[k][1];

    const base = v * 4;
    if (take === 0 || sum <= 1e-12) {
      outIdx[base] = 0;
      outW[base] = 1;
    } else {
      const inv = 1 / sum;
      for (let k = 0; k < take; k++) {
        outIdx[base + k] = pairs[k][0];
        outW[base + k] = pairs[k][1] * inv;
      }
    }
  }

  const cloned = geom.clone();
  cloned.setAttribute('skinIndex', new BufferAttribute(outIdx, 4));
  cloned.setAttribute('skinWeight', new BufferAttribute(outW, 4));
  cloned.deleteAttribute('skinIndex1');
  cloned.deleteAttribute('skinWeight1');
  cloned.deleteAttribute('JOINTS_1');
  cloned.deleteAttribute('WEIGHTS_1');
  return cloned;
}

export interface ExportCritterMetadata {
  species: string;
  family: string;
  rigProfile: string;
  conformance: string;
  renderPipeline: string;
  boneCount: number;
  manifest: CritterManifest;
  recipe?: CritterRecipe | null;
}

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function collectSourceToCloneUuidMap(source: Object3D, clone: Object3D, out: Map<string, string>): void {
  out.set(source.uuid, clone.uuid);
  out.set(source.uuid.toLowerCase(), clone.uuid);
  const count = Math.min(source.children.length, clone.children.length);
  for (let i = 0; i < count; i++) {
    collectSourceToCloneUuidMap(source.children[i], clone.children[i], out);
  }
}

function remapTrackNameForClone(trackName: string, uuidMap: ReadonlyMap<string, string>): string {
  // First replace any standard UUID tokens (covers `${uuid}.prop`, `a/${uuid}.prop`, `.bones[${uuid}].prop`)
  let remapped = trackName.replace(UUID_PATTERN, (match) => {
    return uuidMap.get(match) ?? uuidMap.get(match.toLowerCase()) ?? match;
  });
  // Also handle non-standard custom `.uuid` strings targeted via Three.js track nodeName
  const parsed = PropertyBinding.parseTrackName(remapped);
  if (parsed.nodeName) {
    const mapped = uuidMap.get(parsed.nodeName) ?? uuidMap.get(parsed.nodeName.toLowerCase());
    if (mapped && mapped !== parsed.nodeName) {
      remapped = remapped.replace(parsed.nodeName, mapped);
    }
  }
  return remapped;
}

function cloneClipUserData(userData: unknown): Record<string, unknown> {
  if (!userData || typeof userData !== 'object') return {};
  try {
    return JSON.parse(JSON.stringify(userData)) as Record<string, unknown>;
  } catch {
    return { ...(userData as Record<string, unknown>) };
  }
}

function remapAnimationsForClone(
  animations: readonly AnimationClip[],
  uuidMap: ReadonlyMap<string, string>,
): AnimationClip[] {
  return animations.map((clip) => {
    const remappedTracks = clip.tracks.map((track) => {
      const nextName = remapTrackNameForClone(track.name, uuidMap);
      if (nextName === track.name) return track;
      const clonedTrack = track.clone();
      clonedTrack.name = nextName;
      return clonedTrack;
    });
    const copy = new AnimationClip(clip.name, clip.duration, remappedTracks, clip.blendMode);
    copy.userData = cloneClipUserData(clip.userData);
    return copy;
  });
}

/**
 * Export a rigged creature `Object3D` tree to a binary GLB with `asset.extras` metadata.
 *
 * Operates strictly on an isolated `SkeletonUtils.clone(root)` snapshot so concurrent or
 * overlapping exports (e.g. default 4-weight alongside opt-in 8-weight) never interfere with
 * each other or mutate the live creature's pose, skeleton, or `SkinnedMesh` geometry.
 * Any animation tracks targeting source node UUIDs are remapped onto export-owned clip copies.
 */
export async function exportCritterGLB(
  root: Object3D,
  metadata: ExportCritterMetadata,
  options: CritterGLBExportOptions = {},
): Promise<ArrayBuffer> {
  root.updateMatrixWorld(true);
  const exportRoot = cloneSkeletonScene(root);
  const uuidMap = new Map<string, string>();
  collectSourceToCloneUuidMap(root, exportRoot, uuidMap);
  const exportAnimations = remapAnimationsForClone(options.animations ?? [], uuidMap);
  const tempGeoms: BufferGeometry[] = [];
  const tempSkeletons: Skeleton[] = [];

  const cleanup = () => {
    for (const g of tempGeoms) g.dispose();
    for (const s of tempSkeletons) s.dispose();
  };

  let rawGlb: ArrayBuffer;
  try {
    // Isolate boneInverses arrays on cloned skeletons and collect them for disposal
    exportRoot.traverse((obj) => {
      const sm = obj as SkinnedMesh;
      if (!sm.isSkinnedMesh || !sm.skeleton) return;
      sm.skeleton.boneInverses = sm.skeleton.boneInverses.map((m) => m.clone());
      tempSkeletons.push(sm.skeleton);
    });

    if (options.prepareExportRoot) {
      options.prepareExportRoot(exportRoot);
    }

    const maxWeights = options.maxWeights ?? 4;
    if (typeof maxWeights === 'number' && maxWeights > 0 && maxWeights <= 4) {
      exportRoot.traverse((obj) => {
        const sm = obj as SkinnedMesh;
        if (!sm.isSkinnedMesh || !sm.geometry) return;
        const g = sm.geometry;
        if (
          g.getAttribute('JOINTS_1') ||
          g.getAttribute('WEIGHTS_1') ||
          g.getAttribute('skinIndex1') ||
          g.getAttribute('skinWeight1') ||
          (g.getAttribute('skinIndex')?.itemSize ?? 0) > 4
        ) {
          const replacement = quantizeSkinWeightsMax4(g);
          tempGeoms.push(replacement);
          sm.geometry = replacement;
        }
      });
    } else {
      // Opt-in 8-weight GLB export: expand retained normalized 8-weight channels strictly on the clone
      exportRoot.traverse((obj) => {
        const sm = obj as SkinnedMesh;
        if (!sm.isSkinnedMesh || !sm.geometry) return;
        const g = sm.geometry;
        const s8 = (g.userData as {
          critterSkin8?: { idx0: Uint16Array; w0: Float32Array; idx1: Uint16Array; w1: Float32Array };
        }).critterSkin8;
        if (s8) {
          const replacement = g.clone();
          replacement.setAttribute('skinIndex', new BufferAttribute(Uint16Array.from(s8.idx0), 4));
          replacement.setAttribute('skinWeight', new BufferAttribute(Float32Array.from(s8.w0), 4));
          replacement.setAttribute('JOINTS_1', new BufferAttribute(Uint16Array.from(s8.idx1), 4));
          replacement.setAttribute('WEIGHTS_1', new BufferAttribute(Float32Array.from(s8.w1), 4));
          tempGeoms.push(replacement);
          sm.geometry = replacement;
        }
      });
    }

    exportRoot.updateMatrixWorld(true);

    rawGlb = await new Promise<ArrayBuffer>((resolve, reject) => {
      const exporter = new GLTFExporter();
      exporter.parse(
        exportRoot,
        (result) => {
          if (result instanceof ArrayBuffer) resolve(result);
          else reject(new Error('GLB export returned JSON; binary export was expected.'));
        },
        (error) => {
          reject(error instanceof Error ? error : new Error(String(error)));
        },
        {
          binary: options.binary ?? true,
          onlyVisible: options.onlyVisible ?? false,
          animations: exportAnimations,
        },
      );
    });
  } finally {
    cleanup();
  }

  const assetExtras: Record<string, unknown> = {
    rigProfile: metadata.rigProfile,
    contractVersion: 'creature-v1',
    species: metadata.species,
    family: metadata.family,
    conformance: metadata.conformance,
    renderPipeline: metadata.renderPipeline,
    boneCount: metadata.boneCount,
    paracritterManifest: metadata.manifest,
    ...(metadata.recipe ? { paracritterRecipe: metadata.recipe } : {}),
    ...(options.assetExtras ?? {}),
  };

  return patchGlbExtras(rawGlb, { assetExtras });
}

/**
 * Parse glTF JSON chunk `asset.extras` from an exported binary GLB buffer (useful for
 * round-trip inspection and tests without requiring a full scene loader).
 */
export function readGlbAssetExtras(glbBuffer: ArrayBuffer): Record<string, unknown> | null {
  const view = new DataView(glbBuffer);
  if (glbBuffer.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) return null;
  const jsonLen = view.getUint32(12, true);
  if (20 + jsonLen > glbBuffer.byteLength) return null;
  const doc = JSON.parse(
    new TextDecoder().decode(new Uint8Array(glbBuffer, 20, jsonLen)),
  ) as { asset?: { extras?: Record<string, unknown> } };
  return doc.asset?.extras ?? null;
}
