/**
 * Layer 5b: Articulated grown coat pieces on their own bones (`ruff`, `crest`, `mane`).
 *
 * Inspired by rusty-wandering's `add_ruff.py` and `add_crest.py` (ported purely into
 * TypeScript with zero Blender or sibling-repo dependencies):
 * - Loose fur flaps, neck ruffs, dorsal crests, and mane locks break volumetric heat
 *   skinning when sculpted directly into the body mesh.
 * - Growing each piece on its own dedicated bone (`ruff_01..NN`, `crest_01..NN`, `mane_01..NN`)
 *   weighted 1.0 to that bone guarantees crisp deformation, independent flaring/sway animation,
 *   and zero UV chart disruption on the base body.
 */
import type { Vector3Tuple } from 'three';
import type {
  CritterBoneSpec,
  CritterQuality,
  CritterRegionId,
  SpeciesLodMesh,
  SpeciesPack,
} from '../kernel/types.js';

export type GrownPieceKind = 'ruff' | 'crest' | 'mane';

export interface GrownPieceSpec {
  /** Piece kind (`'ruff'`, `'crest'`, or `'mane'`). */
  kind: GrownPieceKind;
  /** Optional custom name prefix for generated bones (defaults to `kind`). */
  id?: string;
  /** Parent canonical (or source) bone name (`neck_01`, `head`, `chest`, etc.). */
  parentBone?: string;
  /** Number of individual articulated pieces/frills/locks to grow (default `6`). */
  count?: number;
  /** Length of each piece in metres (default `0.18`). */
  lengthM?: number;
  /** Maximum width of each piece in metres (default `0.07`). */
  widthM?: number;
  /** Thickness of each solid leaf/lock in metres (default `0.014`). */
  thicknessM?: number;
  /** Ring radius around neck axis for `'ruff'` (metres, default `0.10`). */
  radiusM?: number;
  /** Arc span in degrees around the ring for `'ruff'` (default `[-120, 120]`, `0` = dorsal top). */
  arcDeg?: [number, number];
  /** Rearward slope angle in degrees (default `35`). */
  slopeDeg?: number;
  /** Outward splay angle in degrees (default `18`). */
  splayDeg?: number;
  /** Longitudinal spacing along the ridge for `'crest'` / `'mane'` (metres, default `0.06`). */
  spacingM?: number;
  /** Optional UV rect `[u0, v0, u1, v1]` sampling a body swatch or paint strip. */
  uvRect?: [number, number, number, number];
  /** Optional local offset from parent bone origin in metres `[x, y, z]`. */
  offsetM?: Vector3Tuple;
}

export interface AttachedGrownPiecesResult {
  pack: SpeciesPack;
  addedBoneNames: string[];
  addedVertices: number;
  addedTriangles: number;
}

const DEG_TO_RAD = Math.PI / 180;

// Serrated leaf silhouette `(t along length, half-width fraction)` inspired by add_ruff.py
const RUFF_OUTLINE: ReadonlyArray<[number, number]> = [
  [0.0, 0.25],
  [0.2, 0.72],
  [0.42, 1.0],
  [0.62, 0.82],
  [0.82, 0.48],
  [1.0, 0.0],
];

// Tapered filament silhouette for crests and mane locks
const LOCK_OUTLINE: ReadonlyArray<[number, number]> = [
  [0.0, 0.45],
  [0.25, 0.9],
  [0.55, 0.65],
  [0.82, 0.3],
  [1.0, 0.0],
];

function makeWorldMatrix(pos: Vector3Tuple): number[] {
  return [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    pos[0], pos[1], pos[2], 1,
  ];
}

function normalize3(v: Vector3Tuple): Vector3Tuple {
  const l = Math.hypot(v[0], v[1], v[2]);
  return l > 1e-8 ? [v[0] / l, v[1] / l, v[2] / l] : [0, 1, 0];
}

function cross3(a: Vector3Tuple, b: Vector3Tuple): Vector3Tuple {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function resolveParentBoneIndex(pack: SpeciesPack, candidates: readonly string[]): number {
  const canonToSrc = new Map<string, string>();
  if (pack.boneMap) {
    for (const [src, canon] of Object.entries(pack.boneMap)) {
      if (!canonToSrc.has(canon)) canonToSrc.set(canon, src);
    }
  }
  for (const name of candidates) {
    const direct = pack.bones.findIndex((b) => b.name === name);
    if (direct >= 0) return direct;
    const mapped = canonToSrc.get(name);
    if (mapped) {
      const idx = pack.bones.findIndex((b) => b.name === mapped);
      if (idx >= 0) return idx;
    }
  }
  return 0;
}

/**
 * Build a solid double-sided tapered leaf/lock strip mesh in world space rooted at `origin`,
 * extending along unit `dir` with lateral axis `side` and thickness axis `thick`.
 */
function buildLeafGeometry(
  origin: Vector3Tuple,
  dir: Vector3Tuple,
  side: Vector3Tuple,
  thick: Vector3Tuple,
  lengthM: number,
  widthM: number,
  thicknessM: number,
  outline: ReadonlyArray<[number, number]>,
  uvRect: [number, number, number, number],
): { positions: number[]; uvs: number[]; triangles: number[] } {
  const positions: number[] = [];
  const uvs: number[] = [];
  const triangles: number[] = [];

  const [u0, v0, u1, v1] = uvRect;
  const du = u1 - u0;
  const dv = v1 - v0;
  const halfW = widthM * 0.5;
  const halfT = thicknessM * 0.5;

  // Build rings along outline (4 verts per intermediate ring: left, top-mid, right, bottom-mid)
  // plus a single tip vertex at outline[last].
  const ringCount = outline.length - 1;
  for (let r = 0; r < ringCount; r++) {
    const [t, wf] = outline[r];
    const dist = t * lengthM;
    const w = wf * halfW;
    const th = halfT * Math.max(0.25, 1 - t * 0.7);
    const cx = origin[0] + dir[0] * dist;
    const cy = origin[1] + dir[1] * dist;
    const cz = origin[2] + dir[2] * dist;

    // 0: left edge, 1: outer spine, 2: right edge, 3: inner spine
    const ringPts: Vector3Tuple[] = [
      [cx - side[0] * w, cy - side[1] * w, cz - side[2] * w],
      [cx + thick[0] * th, cy + thick[1] * th, cz + thick[2] * th],
      [cx + side[0] * w, cy + side[1] * w, cz + side[2] * w],
      [cx - thick[0] * th, cy - thick[1] * th, cz - thick[2] * th],
    ];
    const ringUs = [0.0, 0.5, 1.0, 0.5];
    for (let k = 0; k < 4; k++) {
      positions.push(ringPts[k][0], ringPts[k][1], ringPts[k][2]);
      uvs.push(u0 + du * ringUs[k], v0 + dv * t);
    }
  }

  // Tip vertex
  const tipIdx = ringCount * 4;
  positions.push(
    origin[0] + dir[0] * lengthM,
    origin[1] + dir[1] * lengthM,
    origin[2] + dir[2] * lengthM,
  );
  uvs.push(u0 + du * 0.5, v1);

  // Connect adjacent rings
  for (let r = 0; r < ringCount - 1; r++) {
    const a0 = r * 4;
    const b0 = (r + 1) * 4;
    for (let k = 0; k < 4; k++) {
      const kn = (k + 1) % 4;
      triangles.push(a0 + k, b0 + k, b0 + kn);
      triangles.push(a0 + k, b0 + kn, a0 + kn);
    }
  }

  // Cap base ring
  triangles.push(0, 2, 1);
  triangles.push(0, 3, 2);

  // Cap tip cone
  const last0 = (ringCount - 1) * 4;
  for (let k = 0; k < 4; k++) {
    const kn = (k + 1) % 4;
    triangles.push(last0 + k, tipIdx, last0 + kn);
  }

  return { positions, uvs, triangles };
}

/**
 * Attach one or more articulated bone-mounted grown pieces (`ruff`, `crest`, `mane`) onto a
 * `SpeciesPack`, returning a new self-contained `SpeciesPack` ready for `createSpeciesKernel()`,
 * `.aspack` serialization, spatial warping, and GLB export.
 */
export function attachGrownPiecesToSpeciesPack(
  pack: SpeciesPack,
  specs: readonly GrownPieceSpec[],
): AttachedGrownPiecesResult {
  if (!specs.length) {
    return { pack, addedBoneNames: [], addedVertices: 0, addedTriangles: 0 };
  }

  const nextBones: CritterBoneSpec[] = pack.bones.map((b) => ({ ...b, world: b.world.slice() }));
  const addedBoneNames: string[] = [];
  const addedGroupIds = new Set<string>(pack.coatSurface?.grownPieces ?? []);

  const extraPositions: number[] = [];
  const extraUvs: number[] = [];
  const extraRegions: number[] = [];
  const extraSkinIdx4: number[] = [];
  const extraSkinW4: number[] = [];
  const extraSkinIdx8: number[] = [];
  const extraSkinW8: number[] = [];
  const extraLocalTri: number[] = [];

  const facingSign = pack.restPose?.facing === '-Z' ? -1 : 1;
  let extraVertCount = 0;

  for (const spec of specs) {
    const groupId = (spec.id?.trim() || spec.kind).toLowerCase();
    addedGroupIds.add(groupId);
    const defaultParents =
      spec.kind === 'crest'
        ? ['head', 'neck_01', 'chest']
        : ['neck_01', 'chest', 'head'];
    const parentIdx = resolveParentBoneIndex(
      pack,
      spec.parentBone ? [spec.parentBone, ...defaultParents] : defaultParents,
    );
    const parentBone = nextBones[parentIdx];
    const basePos: Vector3Tuple = [
      parentBone.world[12] + (spec.offsetM?.[0] ?? 0),
      parentBone.world[13] + (spec.offsetM?.[1] ?? 0),
      parentBone.world[14] + (spec.offsetM?.[2] ?? 0),
    ];

    const count = Math.max(1, Math.round(spec.count ?? (spec.kind === 'ruff' ? 7 : 5)));
    const lengthM = Math.max(0.02, spec.lengthM ?? 0.18);
    const widthM = Math.max(0.01, spec.widthM ?? (spec.kind === 'crest' ? 0.03 : 0.07));
    const thicknessM = Math.max(0.004, spec.thicknessM ?? 0.014);
    const uvRect: [number, number, number, number] = spec.uvRect ?? [0.02, 0.02, 0.08, 0.08];
    const regionId: CritterRegionId = spec.kind === 'crest' ? 1 : 2;
    const outline = spec.kind === 'ruff' ? RUFF_OUTLINE : LOCK_OUTLINE;

    for (let k = 0; k < count; k++) {
      const boneName = `${groupId}_${String(k + 1).padStart(2, '0')}`;
      const frac = count > 1 ? k / (count - 1) : 0.5;

      let rootPos: Vector3Tuple;
      let dir: Vector3Tuple;
      let side: Vector3Tuple;
      let thick: Vector3Tuple;

      if (spec.kind === 'ruff') {
        const [a0, a1] = spec.arcDeg ?? [-120, 120];
        const angleRad = (a0 + (a1 - a0) * frac) * DEG_TO_RAD;
        const radius = spec.radiusM ?? 0.10;
        const radial: Vector3Tuple = [Math.sin(angleRad), Math.cos(angleRad), 0];
        const tangent: Vector3Tuple = [Math.cos(angleRad), -Math.sin(angleRad), 0];
        rootPos = [
          basePos[0] + radial[0] * radius,
          basePos[1] + radial[1] * radius,
          basePos[2],
        ];
        const splayRad = (spec.splayDeg ?? 22) * DEG_TO_RAD;
        const backZ = -facingSign * Math.cos(splayRad);
        const outR = Math.sin(splayRad);
        dir = normalize3([radial[0] * outR, radial[1] * outR, backZ]);
        side = normalize3(tangent);
        thick = normalize3(cross3(side, dir));
      } else {
        // Dorsal crest or mane locks arrayed backward from parent along the dorsal ridge
        const spacing = spec.spacingM ?? 0.06;
        const slopeRad = (spec.slopeDeg ?? (spec.kind === 'crest' ? 28 : 48)) * DEG_TO_RAD;
        const offsetAlong = (frac - 0.5) * spacing * Math.max(1, count - 1);
        rootPos = [
          basePos[0],
          basePos[1] + (spec.radiusM ?? 0.07),
          basePos[2] - facingSign * offsetAlong,
        ];
        dir = normalize3([0, Math.cos(slopeRad), -facingSign * Math.sin(slopeRad)]);
        side = [1, 0, 0];
        thick = normalize3(cross3(side, dir));
      }

      const newBoneIdx = nextBones.length;
      nextBones.push({
        name: boneName,
        parent: parentIdx,
        kind: 'optional',
        world: makeWorldMatrix(rootPos),
      });
      addedBoneNames.push(boneName);

      const leaf = buildLeafGeometry(
        rootPos,
        dir,
        side,
        thick,
        lengthM,
        widthM,
        thicknessM,
        outline,
        uvRect,
      );
      const localVerts = leaf.positions.length / 3;
      for (let v = 0; v < localVerts; v++) {
        extraPositions.push(leaf.positions[v * 3], leaf.positions[v * 3 + 1], leaf.positions[v * 3 + 2]);
        extraUvs.push(leaf.uvs[v * 2], leaf.uvs[v * 2 + 1]);
        extraRegions.push(regionId);
        extraSkinIdx4.push(newBoneIdx, 0, 0, 0);
        extraSkinW4.push(1, 0, 0, 0);
        extraSkinIdx8.push(newBoneIdx, 0, 0, 0, 0, 0, 0, 0);
        extraSkinW8.push(1, 0, 0, 0, 0, 0, 0, 0);
      }
      for (let t = 0; t < leaf.triangles.length; t++) {
        extraLocalTri.push(extraVertCount + leaf.triangles[t]);
      }
      extraVertCount += localVerts;
    }
  }

  const addedVertices = extraVertCount;
  const addedTriangles = extraLocalTri.length / 3;

  const appendToSurface = (surf: SpeciesLodMesh): SpeciesLodMesh => {
    const nextSkinVerts = surf.skinVerts + extraVertCount;
    const nextRenderVerts = surf.renderVerts + extraVertCount;

    const basePositions = new Float32Array(nextSkinVerts * 3);
    basePositions.set(surf.basePositions, 0);
    basePositions.set(extraPositions, surf.skinVerts * 3);

    const uv = new Float32Array(nextRenderVerts * 2);
    uv.set(surf.uv, 0);
    uv.set(extraUvs, surf.renderVerts * 2);

    const regions = new Uint8Array(nextSkinVerts);
    regions.set(surf.regions, 0);
    regions.set(extraRegions, surf.skinVerts);

    const useU32 = nextSkinVerts > 65535 || nextRenderVerts > 65535;
    const uvMap = useU32 ? new Uint32Array(nextRenderVerts) : new Uint16Array(nextRenderVerts);
    uvMap.set(surf.uvMap, 0);
    for (let i = 0; i < extraVertCount; i++) {
      uvMap[surf.renderVerts + i] = surf.skinVerts + i;
    }

    const tri = useU32
      ? new Uint32Array(surf.tri.length + extraLocalTri.length)
      : new Uint16Array(surf.tri.length + extraLocalTri.length);
    tri.set(surf.tri, 0);
    for (let i = 0; i < extraLocalTri.length; i++) {
      tri[surf.tri.length + i] = surf.renderVerts + extraLocalTri[i];
    }

    const skinTri = useU32
      ? new Uint32Array(surf.skinTri.length + extraLocalTri.length)
      : new Uint16Array(surf.skinTri.length + extraLocalTri.length);
    skinTri.set(surf.skinTri, 0);
    for (let i = 0; i < extraLocalTri.length; i++) {
      skinTri[surf.skinTri.length + i] = surf.skinVerts + extraLocalTri[i];
    }

    let skinIdx4: Uint16Array | undefined;
    let skinW4: Float32Array | undefined;
    if (surf.skinIdx4 && surf.skinW4) {
      skinIdx4 = new Uint16Array(nextSkinVerts * 4);
      skinW4 = new Float32Array(nextSkinVerts * 4);
      skinIdx4.set(surf.skinIdx4, 0);
      skinW4.set(surf.skinW4, 0);
      skinIdx4.set(extraSkinIdx4, surf.skinVerts * 4);
      skinW4.set(extraSkinW4, surf.skinVerts * 4);
    } else if (!surf.skinIdx8 || !surf.skinW8) {
      skinIdx4 = new Uint16Array(nextSkinVerts * 4);
      skinW4 = new Float32Array(nextSkinVerts * 4);
      for (let v = 0; v < surf.skinVerts; v++) skinW4[v * 4] = 1;
      skinIdx4.set(extraSkinIdx4, surf.skinVerts * 4);
      skinW4.set(extraSkinW4, surf.skinVerts * 4);
    }

    let skinIdx8: Uint16Array | undefined;
    let skinW8: Float32Array | undefined;
    if (surf.skinIdx8 && surf.skinW8) {
      skinIdx8 = new Uint16Array(nextSkinVerts * 8);
      skinW8 = new Float32Array(nextSkinVerts * 8);
      skinIdx8.set(surf.skinIdx8, 0);
      skinW8.set(surf.skinW8, 0);
      skinIdx8.set(extraSkinIdx8, surf.skinVerts * 8);
      skinW8.set(extraSkinW8, surf.skinVerts * 8);
    }

    return {
      skinVerts: nextSkinVerts,
      renderVerts: nextRenderVerts,
      basePositions,
      uvMap,
      uv,
      tri,
      skinTri,
      regions,
      ...(skinIdx4 && skinW4 ? { skinIdx4, skinW4 } : {}),
      ...(skinIdx8 && skinW8 ? { skinIdx8, skinW8 } : {}),
    };
  };

  const nextBase = appendToSurface({
    skinVerts: pack.skinVerts,
    renderVerts: pack.renderVerts,
    basePositions: pack.basePositions,
    uvMap: pack.uvMap,
    uv: pack.uv,
    tri: pack.tri,
    skinTri: pack.skinTri,
    regions: pack.regions,
    skinIdx4: pack.skinIdx4,
    skinW4: pack.skinW4,
    skinIdx8: pack.skinIdx8,
    skinW8: pack.skinW8,
  });

  let nextLods: Partial<Record<CritterQuality, SpeciesLodMesh>> | undefined;
  if (pack.lods) {
    nextLods = {};
    for (const [q, lodSurf] of Object.entries(pack.lods) as Array<[CritterQuality, SpeciesLodMesh | undefined]>) {
      if (lodSurf) {
        nextLods[q] = appendToSurface(lodSurf);
      }
    }
  }

  const nextPack: SpeciesPack = {
    ...pack,
    skinVerts: nextBase.skinVerts,
    renderVerts: nextBase.renderVerts,
    basePositions: nextBase.basePositions,
    uvMap: nextBase.uvMap,
    uv: nextBase.uv,
    tri: nextBase.tri,
    skinTri: nextBase.skinTri,
    regions: nextBase.regions,
    bones: nextBones,
    skinIdx4: nextBase.skinIdx4,
    skinW4: nextBase.skinW4,
    skinIdx8: nextBase.skinIdx8,
    skinW8: nextBase.skinW8,
    lods: nextLods,
    coatSurface: {
      sculptedSurface: pack.coatSurface?.sculptedSurface ?? true,
      grownPieces: [...addedGroupIds],
      proceduralCoat: pack.coatSurface?.proceduralCoat ?? null,
    },
  };

  return {
    pack: nextPack,
    addedBoneNames,
    addedVertices,
    addedTriangles,
  };
}
