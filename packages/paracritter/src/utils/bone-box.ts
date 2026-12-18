/**
 * Generic `bone-box` tack & anatomy slot attachment helper for `@asset-studio/paracritter`.
 *
 * One-time copied and adapted from Parahuman's modular `bone-box` wardrobe fitter
 * (per the standalone sibling-package policy — zero dependency on `@asset-studio/parahuman`),
 * generalized to canonical `creature-v1` bones and landmark-derived anchors.
 */
import * as THREE from 'three';

export interface BoneBoxFitSpec {
  /** Target canonical bone slot name (e.g. `'head'`, `'chest'`, `'neck_01'`, `'spine_02'`). */
  bone: string;
  /** Target fitting box min corner relative to the anchor origin (metres, at scale = 1). */
  boxMinM: readonly [number, number, number];
  /** Target fitting box max corner relative to the anchor origin (metres, at scale = 1). */
  boxMaxM: readonly [number, number, number];
  /** Pre-fit Euler rotation in degrees (`[rx, ry, rz]`, XYZ). */
  rotDeg?: readonly [number, number, number];
  /** Extra axis scale multiplier relative to the target box (`[sx, sy, sz]`). */
  scaleMult?: readonly [number, number, number];
  /** Post-fit translation offset in metres (scaled by `anchorScale`). */
  offsetM?: readonly [number, number, number];
  /** Mirror across X = 0 to produce a paired right-side piece (e.g. paired horns/saddlebags). */
  mirror?: boolean;
  /** Flip input source side before fitting (`'R'` mirrors to `'L'` first). */
  sourceSide?: 'L' | 'R';
}

export interface BoneBoxLiveTweak {
  scale?: number;
  offsetX?: number;
  offsetY?: number;
  offsetZ?: number;
  rotY?: number;
  rotZ?: number;
  swapLR?: boolean;
}

export interface FittedBoneBoxResult {
  left: THREE.BufferGeometry[];
  right?: THREE.BufferGeometry[];
  targetBox: THREE.Box3;
  fittedBox: THREE.Box3;
}

export function computeCombinedBounds(geoms: readonly THREE.BufferGeometry[]): THREE.Box3 {
  const box = new THREE.Box3();
  const tmp = new THREE.Box3();
  for (const g of geoms) {
    g.computeBoundingBox();
    if (g.boundingBox) {
      tmp.copy(g.boundingBox);
      box.union(tmp);
    }
  }
  return box;
}

/** Mirror a BufferGeometry cleanly across the animal sagittal plane (`X = 0`), reversing triangle winding. */
export function mirrorGeometryX(geom: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = geom.clone();
  const pos = out.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (pos) {
    for (let i = 0; i < pos.count; i++) {
      pos.setX(i, -pos.getX(i));
    }
    pos.needsUpdate = true;
  }
  const nrm = out.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (nrm) {
    for (let i = 0; i < nrm.count; i++) {
      nrm.setX(i, -nrm.getX(i));
    }
    nrm.needsUpdate = true;
  }
  const idx = out.getIndex();
  if (idx) {
    const arr = idx.array as Uint16Array | Uint32Array;
    for (let i = 0; i + 2 < arr.length; i += 3) {
      const tmp = arr[i + 1];
      arr[i + 1] = arr[i + 2];
      arr[i + 2] = tmp;
    }
    idx.needsUpdate = true;
  } else if (pos) {
    for (let i = 0; i + 2 < pos.count; i += 3) {
      for (const attrName of Object.keys(out.attributes)) {
        const attr = out.getAttribute(attrName) as THREE.BufferAttribute;
        const size = attr.itemSize;
        for (let c = 0; c < size; c++) {
          const a = attr.getComponent(i + 1, c);
          const b = attr.getComponent(i + 2, c);
          attr.setComponent(i + 1, c, b);
          attr.setComponent(i + 2, c, a);
        }
        attr.needsUpdate = true;
      }
    }
  }
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/** Mirror a canonical `creature-v1` left/right bone name (`_l` <-> `_r`), or return `null` if midline. */
export function mirrorCreatureBoneName(boneName: string): string | null {
  if (boneName.endsWith('_l')) return `${boneName.slice(0, -2)}_r`;
  if (boneName.endsWith('_r')) return `${boneName.slice(0, -2)}_l`;
  return null;
}

function makeEulerMatrix(rotDeg: readonly [number, number, number]): THREE.Matrix4 {
  const rad = Math.PI / 180;
  return new THREE.Matrix4().makeRotationFromEuler(
    new THREE.Euler(rotDeg[0] * rad, rotDeg[1] * rad, rotDeg[2] * rad, 'XYZ'),
  );
}

/**
 * Fit one or more source geometries into a world-space target box anchored at `anchorOrigin`,
 * returning cloned world-positioned geometries (and optional X-mirrored right pair) ready to
 * parent under the target `Bone` via `bone.attach(...)`.
 */
export function fitBoneBoxGeometries(
  sourceGeoms: readonly THREE.BufferGeometry[],
  anchorOrigin: THREE.Vector3,
  spec: BoneBoxFitSpec,
  anchorScale = 1.0,
  tweak?: BoneBoxLiveTweak,
): FittedBoneBoxResult {
  const targetBox = new THREE.Box3(
    anchorOrigin.clone().add(
      new THREE.Vector3(spec.boxMinM[0], spec.boxMinM[1], spec.boxMinM[2]).multiplyScalar(anchorScale),
    ),
    anchorOrigin.clone().add(
      new THREE.Vector3(spec.boxMaxM[0], spec.boxMaxM[1], spec.boxMaxM[2]).multiplyScalar(anchorScale),
    ),
  );

  const rotDeg: [number, number, number] = [
    spec.rotDeg?.[0] ?? 0,
    (spec.rotDeg?.[1] ?? 0) + (tweak?.rotY ?? 0),
    (spec.rotDeg?.[2] ?? 0) + (tweak?.rotZ ?? 0),
  ];
  const rotM = makeEulerMatrix(rotDeg);
  const preFlip = (spec.sourceSide === 'R') !== Boolean(tweak?.swapLR);

  const rawClones = sourceGeoms.map((g) => g.clone());
  const origBox = computeCombinedBounds(rawClones);
  const origCenter = new THREE.Vector3();
  origBox.getCenter(origCenter);

  const clones = rawClones.map((g) => {
    g.translate(-origCenter.x, -origCenter.y, -origCenter.z);
    g.applyMatrix4(rotM);
    if (!preFlip) return g;
    const mirrored = mirrorGeometryX(g);
    g.dispose();
    return mirrored;
  });

  const pBox = computeCombinedBounds(clones);
  const pExt = new THREE.Vector3();
  const tExt = new THREE.Vector3();
  pBox.getSize(pExt);
  targetBox.getSize(tExt);

  const sMult = tweak?.scale ?? 1.0;
  const sm = spec.scaleMult ?? [1.0, 1.0, 1.0];
  const sx = (tExt.x * sm[0] * sMult) / Math.max(pExt.x, 1e-4);
  const sy = (tExt.y * sm[1] * sMult) / Math.max(pExt.y, 1e-4);
  const sz = (tExt.z * sm[2] * sMult) / Math.max(pExt.z, 1e-4);

  for (const g of clones) {
    g.scale(sx, sy, sz);
  }

  const scaledBox = computeCombinedBounds(clones);
  const pCenter = new THREE.Vector3();
  const tCenter = new THREE.Vector3();
  scaledBox.getCenter(pCenter);
  targetBox.getCenter(tCenter);

  const ox = ((spec.offsetM?.[0] ?? 0) + (tweak?.offsetX ?? 0)) * anchorScale;
  const oy = ((spec.offsetM?.[1] ?? 0) + (tweak?.offsetY ?? 0)) * anchorScale;
  const oz = ((spec.offsetM?.[2] ?? 0) + (tweak?.offsetZ ?? 0)) * anchorScale;

  for (const g of clones) {
    g.translate(tCenter.x - pCenter.x + ox, tCenter.y - pCenter.y + oy, tCenter.z - pCenter.z + oz);
    g.computeVertexNormals();
    g.computeBoundingBox();
    g.computeBoundingSphere();
  }

  const right = spec.mirror ? clones.map((g) => mirrorGeometryX(g)) : undefined;
  const fittedBox = computeCombinedBounds(right ? [...clones, ...right] : clones);

  return { left: clones, right, targetBox, fittedBox };
}
