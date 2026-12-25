import { markSolvedGarments } from './kernel/solved-garments';
import { clone } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { reduceDressedMesh } from './kernel/reduction';
import { copyMaterial } from './copy-material';
import { withPaint } from './texels/index';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import {
  BufferAttribute,
  type AnimationClip,
  type BufferGeometry,
  type Object3D,
  type Mesh,
  type MeshStandardMaterial,
  type Texture,
  type SkinnedMesh,
} from 'three';

export interface GLBExportOptions {
  /** Renderer cloth opt-in by garment name or slot. */
  solvedSlots?: readonly string[];
  animations?: AnimationClip[];
  /** Approximate total triangle target for a dressed GLB, retaining the live authoring mesh. */
  triangleBudget?: number;
  /** Export only visible objects. Defaults to false so hidden helper meshes are omitted by name. */
  onlyVisible?: boolean;
  /** Embed materials and geometry as one binary GLB. */
  binary?: boolean;
  /**
   * Optional maximum bone influences per vertex (e.g. `4` to emit strictly `JOINTS_0`/`WEIGHTS_0`
   * with top-4 weight renormalization and omit `JOINTS_1`/`WEIGHTS_1`, matching `rusty-engine`'s
   * animated GLB admission).
   */
  maxWeights?: number;
  /** Optional fitted base colour maps. Export a separate rig so async encoding never replaces editor materials. */
  colorMaps?: ReadonlyMap<Texture, Texture>;
}

/**
 * Returns a cloned BufferGeometry whose skin weights are reduced to at most 4 influences per vertex
 * (`skinIndex` + `skinWeight` only; `skinIndex1`/`skinWeight1` removed) with top-4 weights
 * renormalized to sum to 1.0.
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

    // Merge duplicate joint indices before selecting top 4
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

/** Browser- and Node-side GLB export for the current rig, pose and garments. */
export async function exportGLB(root: Object3D, options: GLBExportOptions = {}): Promise<ArrayBuffer> {
  const replacements = options.colorMaps;
  const budget = options.triangleBudget;
  const hasRelief = (obj: Object3D): boolean => Boolean(((obj as Mesh).material as MeshStandardMaterial | undefined)?.bumpMap);
  let relief = false;
  root.traverse((obj) => void (relief ||= hasRelief(obj)));
  if (replacements?.size || budget || options.solvedSlots?.length || relief) root = clone(root);
  if (relief) {
    // glTF has no height maps, and engines ignore the extension the exporter would write them to.
    root.traverse((obj) => {
      if (!hasRelief(obj)) return;
      const mesh = obj as Mesh;
      const flat = copyMaterial(mesh.material as MeshStandardMaterial);
      flat.bumpMap = null;
      flat.bumpScale = 1;
      mesh.material = flat;
    });
  }
  if (budget) await reduceDressedMesh(root, budget);
  if (options.solvedSlots?.length) markSolvedGarments(root, options.solvedSlots);
  if (replacements?.size) {
    root.traverse((obj) => {
      const mesh = obj as Mesh;
      if (!mesh.isMesh) return;
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map((m) => withPaint(m, replacements))
        : withPaint(mesh.material, replacements);
    });
  }
  const maxWeights = options.maxWeights ?? (budget ? 4 : undefined);
  const swapped: Array<{ mesh: SkinnedMesh; original: BufferGeometry; replacement: BufferGeometry }> = [];
  if (typeof maxWeights === 'number' && maxWeights > 0 && maxWeights <= 4) {
    root.traverse((obj) => {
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
        swapped.push({ mesh: sm, original: g, replacement });
        sm.geometry = replacement;
      }
    });
  }

  const restore = () => {
    for (const s of swapped) {
      s.mesh.geometry = s.original;
      s.replacement.dispose();
    }
  };

  return new Promise((resolve, reject) => {
    const exporter = new GLTFExporter();
    exporter.parse(
      root,
      (result) => {
        restore();
        if (result instanceof ArrayBuffer) resolve(result);
        else reject(new Error('GLB export returned JSON; binary export was expected.'));
      },
      (error) => {
        restore();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
      {
        binary: options.binary ?? true,
        onlyVisible: options.onlyVisible ?? Boolean(budget),
        animations: options.animations ?? [],
      },
    );
  });
}
