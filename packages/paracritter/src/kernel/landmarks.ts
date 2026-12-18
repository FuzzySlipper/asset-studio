/**
 * Canonical creature landmark contract & automatic fallback synthesis.
 *
 * Applies the #11828 lesson: minimal external or newly onboarded packs often omit
 * secondary landmarks (e.g. `withers`, `back_mid`, `belly`, `crown`, `snout_tip`,
 * `jaw`, `eye_l/r`, `ear_l/r`). Rather than crashing tack fitting, grounding, or
 * camera framing, every missing landmark is synthesized deterministically from:
 *   1. Present skeleton rest bone world positions, then
 *   2. Morphed mesh surface bounds & regional extrema.
 */
import { Matrix4, Quaternion, Vector3, type Vector3Tuple } from 'three';
import type {
  CritterAnchorSpec,
  CritterBoundsSummary,
  CritterEyePlacement,
  CritterFittedBone,
  CritterResolvedAnchor,
} from './types.js';

/** Core canonical landmark IDs guaranteed present across every creature species after synthesis. */
export const CORE_CANONICAL_LANDMARKS = [
  'root',
  'pelvis',
  'spine_mid',
  'chest',
  'withers',
  'back_mid',
  'belly',
  'neck',
  'head',
  'crown',
  'snout_tip',
  'jaw',
  'jaw_tip',
  'tail_base',
  'tail_tip',
  'eye_l',
  'eye_r',
] as const;

export type CoreCanonicalLandmarkId = (typeof CORE_CANONICAL_LANDMARKS)[number];

const r4 = (v: number): number => {
  const n = Math.round(v * 10000) / 10000;
  return Object.is(n, -0) ? 0 : n;
};

function tuple(x: number, y: number, z: number): Vector3Tuple {
  return [r4(x), r4(y), r4(z)];
}

function lerpTuple(a: Vector3Tuple, b: Vector3Tuple, t: number): Vector3Tuple {
  return tuple(
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  );
}

function boneWorldPos(bonesByName: ReadonlyMap<string, CritterFittedBone>, name: string): Vector3Tuple | null {
  const b = bonesByName.get(name);
  if (!b || b.world.length < 15) return null;
  return tuple(b.world[12], b.world[13], b.world[14]);
}

function findChainBones(bones: readonly CritterFittedBone[], regex: RegExp): CritterFittedBone[] {
  return bones
    .filter((b) => regex.test(b.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function firstPresentPos(
  bonesByName: ReadonlyMap<string, CritterFittedBone>,
  candidates: readonly string[],
): Vector3Tuple | null {
  for (const name of candidates) {
    const p = boneWorldPos(bonesByName, name);
    if (p) return p;
  }
  return null;
}

/** Measure surface Y extremum (`'max'` or `'min'`) within a longitudinal Z slab around `targetZ`. */
function sampleSurfaceYAtZ(
  positions: Float32Array,
  skinVerts: number,
  targetZ: number,
  halfBandZ: number,
  mode: 'max' | 'min',
  maxAbsX?: number,
  regions?: Uint8Array,
  allowedRegions?: ReadonlySet<number>,
  minYClamp?: number,
  maxYClamp?: number,
): number | null {
  let best = mode === 'max' ? -Infinity : Infinity;
  let found = false;
  for (let i = 0; i < skinVerts; i++) {
    if (regions && allowedRegions && allowedRegions.size > 0 && !allowedRegions.has(regions[i])) continue;
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (Math.abs(z - targetZ) > halfBandZ) continue;
    if (maxAbsX !== undefined && Math.abs(x) > maxAbsX) continue;
    if (minYClamp !== undefined && y < minYClamp) continue;
    if (maxYClamp !== undefined && y > maxYClamp) continue;
    found = true;
    if (mode === 'max' ? y > best : y < best) best = y;
  }
  return found ? best : null;
}

export interface SynthesizeLandmarksInput {
  /** Transformed explicit landmarks provided by the species pack (may be empty/partial). */
  explicit: Readonly<Record<string, Vector3Tuple>>;
  bones: readonly CritterFittedBone[];
  skinPositions: Float32Array;
  skinVerts: number;
  bounds: CritterBoundsSummary;
  eyeL: CritterEyePlacement | null;
  eyeR: CritterEyePlacement | null;
  /** Optional per-skin-vertex region IDs (`0=torso, 1=head, 2=neck, ...`) to prevent limbs/neck contaminating torso landmarks. */
  regions?: Uint8Array;
  /** Optional bone-map adapter (`sourceBoneName -> canonicalBoneName`) for adopted species. */
  boneMap?: Readonly<Record<string, string>>;
  /** Forward axis sign in rest pose (`'+Z'` canonical, `'-Z'` for adopted rigs facing `-Z`). */
  facing?: '+Z' | '-Z';
}

export interface SynthesizedLandmarksResult {
  landmarks: Record<string, Vector3Tuple>;
  synthesizedIds: string[];
  eyeL: CritterEyePlacement;
  eyeR: CritterEyePlacement;
}

/**
 * Guarantee the full canonical creature landmark set on any species pack (including
 * minimal external packs) by filling omitted primary/secondary landmarks from bone rest
 * matrices and morphed mesh bounds.
 */
export function synthesizeCanonicalLandmarks(
  input: SynthesizeLandmarksInput,
): SynthesizedLandmarksResult {
  const { explicit, bones, skinPositions, skinVerts, bounds, regions, boneMap, facing } = input;
  const TORSO_ONLY = new Set<number>([0]);
  const HEAD_ONLY = new Set<number>([1]);
  const facingSign = facing === '-Z' ? -1 : 1;
  const leftSign = facingSign; // right-handed: up(+Y) x forward(facingSign*Z) = facingSign*X
  const bonesByName = new Map<string, CritterFittedBone>();
  const aliasedBones: CritterFittedBone[] = [];
  for (const b of bones) {
    bonesByName.set(b.name, b);
    const canon = boneMap?.[b.name];
    if (canon && !bonesByName.has(canon)) {
      bonesByName.set(canon, b);
      aliasedBones.push({ ...b, name: canon });
    } else {
      aliasedBones.push(b);
    }
  }

  const out: Record<string, Vector3Tuple> = {};
  for (const [k, v] of Object.entries(explicit)) {
    out[k] = tuple(v[0], v[1], v[2]);
  }
  const synthesizedIds: string[] = [];
  const ensure = (id: string, compute: () => Vector3Tuple | null) => {
    if (out[id]) return;
    const val = compute();
    if (val) {
      out[id] = val;
      synthesizedIds.push(id);
    }
  };

  const H = Math.max(bounds.heightM, 0.05);
  const L = Math.max(bounds.depthM, 0.05);
  const W = Math.max(bounds.widthM, 0.04);
  const cx = 0.5 * (bounds.min[0] + bounds.max[0]);
  const cy = 0.5 * (bounds.min[1] + bounds.max[1]);
  const cz = 0.5 * (bounds.min[2] + bounds.max[2]);

  const spineChain = findChainBones(aliasedBones, /^spine_\d{2}$/);
  const neckChain = findChainBones(aliasedBones, /^neck_\d{2}$/);
  const tailChain = findChainBones(aliasedBones, /^tail_\d{2}$/);
  const bodyChain = findChainBones(aliasedBones, /^body_\d{2}$/);

  ensure('root', () => boneWorldPos(bonesByName, 'root') ?? tuple(cx, bounds.min[1], cz));

  ensure('pelvis', () =>
    boneWorldPos(bonesByName, 'pelvis') ??
    (bodyChain.length > 0 ? boneWorldPos(bonesByName, bodyChain[0].name) : null) ??
    tuple(cx, bounds.min[1] + H * 0.58, cz - facingSign * L * 0.18),
  );

  ensure('chest', () =>
    boneWorldPos(bonesByName, 'chest') ??
    (bodyChain.length > 0
      ? boneWorldPos(bonesByName, bodyChain[Math.floor((bodyChain.length - 1) / 2)].name)
      : null) ??
    boneWorldPos(bonesByName, 'pelvis') ??
    tuple(cx, bounds.min[1] + H * 0.62, cz + facingSign * L * 0.16),
  );

  ensure('spine_mid', () => {
    if (spineChain.length > 0) {
      const midBone = spineChain[Math.floor((spineChain.length - 1) / 2)];
      const p = boneWorldPos(bonesByName, midBone.name);
      if (p) return p;
    }
    return lerpTuple(out.pelvis, out.chest, 0.5);
  });

  ensure('neck', () => {
    if (neckChain.length > 0) {
      const p = boneWorldPos(bonesByName, neckChain[0].name);
      if (p) return p;
    }
    const headPos = boneWorldPos(bonesByName, 'head');
    if (headPos) return lerpTuple(out.chest, headPos, 0.5);
    return tuple(out.chest[0], out.chest[1] + H * 0.08, out.chest[2] + facingSign * L * 0.10);
  });

  ensure('head', () =>
    boneWorldPos(bonesByName, 'head') ??
    tuple(cx, bounds.min[1] + H * 0.78, facingSign > 0 ? bounds.max[2] - L * 0.16 : bounds.min[2] + L * 0.16),
  );

  ensure('snout_tip', () => {
    const explicitTip = boneWorldPos(bonesByName, 'head_tip') ?? out.head_tip;
    if (explicitTip) return explicitTip;
    const forwardExtremeZ = facingSign > 0 ? bounds.max[2] : bounds.min[2];
    const snoutZ =
      facingSign > 0
        ? Math.max(out.head[2] + L * 0.10, forwardExtremeZ)
        : Math.min(out.head[2] - L * 0.10, forwardExtremeZ);
    // Estimate muzzle height near the forward extreme of the mesh
    const band = Math.max(0.05, L * 0.08);
    let ySum = 0;
    let yCnt = 0;
    for (let i = 0; i < skinVerts; i++) {
      const z = skinPositions[i * 3 + 2];
      if (Math.abs(z - forwardExtremeZ) <= band) {
        ySum += skinPositions[i * 3 + 1];
        yCnt++;
      }
    }
    const snoutY = yCnt > 0 ? ySum / yCnt : out.head[1] - H * 0.04;
    return tuple(out.head[0], snoutY, snoutZ);
  });
  if (!out.head_tip) {
    out.head_tip = [...out.snout_tip];
  }

  ensure('crown', () => {
    const headBand = Math.max(0.04, L * 0.10);
    const maxY =
      sampleSurfaceYAtZ(skinPositions, skinVerts, out.head[2], headBand, 'max', W * 0.35, regions, HEAD_ONLY) ??
      sampleSurfaceYAtZ(skinPositions, skinVerts, out.head[2], headBand, 'max', W * 0.35);
    if (maxY !== null && maxY >= out.head[1]) {
      return tuple(out.head[0], maxY, out.head[2]);
    }
    return tuple(out.head[0], Math.max(out.head[1] + H * 0.08, bounds.max[1]), out.head[2]);
  });

  ensure('jaw', () =>
    boneWorldPos(bonesByName, 'jaw') ??
    lerpTuple(out.head, out.snout_tip, 0.35).map((v, idx) =>
      idx === 1 ? r4(v - H * 0.04) : v,
    ) as Vector3Tuple,
  );

  ensure('jaw_tip', () =>
    boneWorldPos(bonesByName, 'jaw_tip') ??
    tuple(
      out.snout_tip[0],
      Math.min(out.jaw[1], out.snout_tip[1] - H * 0.025),
      out.snout_tip[2] - facingSign * L * 0.01,
    ),
  );

  ensure('tail_base', () =>
    (tailChain.length > 0 ? boneWorldPos(bonesByName, tailChain[0].name) : null) ??
    out.pelvis,
  );

  ensure('tail_tip', () =>
    boneWorldPos(bonesByName, 'tail_tip') ??
    (tailChain.length > 0 ? boneWorldPos(bonesByName, tailChain[tailChain.length - 1].name) : null) ??
    (bodyChain.length > 0 ? boneWorldPos(bonesByName, bodyChain[bodyChain.length - 1].name) : null) ??
    out.tail_base,
  );

  const trunkBand = Math.max(0.05, Math.abs(out.chest[2] - out.pelvis[2]) * 0.35 + L * 0.06);
  const trunkSpineMinY = Math.min(out.pelvis[1], out.chest[1], out.spine_mid[1]);
  const trunkFloorClamp = Math.max(bounds.min[1] + H * 0.22, trunkSpineMinY - H * 0.34);

  ensure('withers', () => {
    const topY =
      sampleSurfaceYAtZ(skinPositions, skinVerts, out.chest[2], trunkBand, 'max', W * 0.45, regions, TORSO_ONLY) ??
      sampleSurfaceYAtZ(skinPositions, skinVerts, out.chest[2], trunkBand, 'max', W * 0.45);
    return tuple(out.chest[0], topY ?? out.chest[1] + H * 0.12, out.chest[2]);
  });

  ensure('back_mid', () => {
    const topY =
      sampleSurfaceYAtZ(skinPositions, skinVerts, out.spine_mid[2], trunkBand, 'max', W * 0.45, regions, TORSO_ONLY) ??
      sampleSurfaceYAtZ(skinPositions, skinVerts, out.spine_mid[2], trunkBand, 'max', W * 0.45);
    return tuple(out.spine_mid[0], topY ?? out.spine_mid[1] + H * 0.10, out.spine_mid[2]);
  });

  ensure('belly', () => {
    const minY =
      sampleSurfaceYAtZ(
        skinPositions,
        skinVerts,
        out.spine_mid[2],
        trunkBand,
        'min',
        W * 0.26,
        regions,
        TORSO_ONLY,
        trunkFloorClamp,
      ) ??
      sampleSurfaceYAtZ(
        skinPositions,
        skinVerts,
        out.spine_mid[2],
        trunkBand,
        'min',
        W * 0.26,
        undefined,
        undefined,
        trunkFloorClamp,
      );
    const fallbackY = Math.max(trunkFloorClamp, out.spine_mid[1] - H * 0.16);
    const y = minY !== null && minY < out.spine_mid[1] ? minY : fallbackY;
    return tuple(out.spine_mid[0], y, out.spine_mid[2]);
  });

  // Optional limb, ear, and wing landmarks synthesized whenever corresponding bones exist
  ensure('shoulder_l', () => firstPresentPos(bonesByName, ['front_upperarm_l', 'front_scapula_l']));
  ensure('shoulder_r', () => firstPresentPos(bonesByName, ['front_upperarm_r', 'front_scapula_r']));
  ensure('hip_l', () => firstPresentPos(bonesByName, ['hind_thigh_l']));
  ensure('hip_r', () => firstPresentPos(bonesByName, ['hind_thigh_r']));
  ensure('fore_foot_l', () => firstPresentPos(bonesByName, ['front_toe_tip_l', 'front_hoof_l', 'front_paw_l']));
  ensure('fore_foot_r', () => firstPresentPos(bonesByName, ['front_toe_tip_r', 'front_hoof_r', 'front_paw_r']));
  ensure('hind_foot_l', () => firstPresentPos(bonesByName, ['hind_toe_tip_l', 'hind_hoof_l', 'hind_paw_l']));
  ensure('hind_foot_r', () => firstPresentPos(bonesByName, ['hind_toe_tip_r', 'hind_hoof_r', 'hind_paw_r']));
  ensure('ear_l', () => firstPresentPos(bonesByName, ['ear_01_l', 'ear_tip_l']));
  ensure('ear_r', () => firstPresentPos(bonesByName, ['ear_01_r', 'ear_tip_r']));
  ensure('wing_root_l', () => firstPresentPos(bonesByName, ['wing_upper_l']));
  ensure('wing_root_r', () => firstPresentPos(bonesByName, ['wing_upper_r']));
  ensure('wing_tip_l', () => firstPresentPos(bonesByName, ['wing_tip_l', 'wing_hand_l']));
  ensure('wing_tip_r', () => firstPresentPos(bonesByName, ['wing_tip_r', 'wing_hand_r']));

  // Synthesize eyes cleanly when pack omits eyeL/eyeR or eye_l/eye_r bones
  const headSpan = Math.max(0.05, Math.hypot(
    out.snout_tip[0] - out.head[0],
    out.snout_tip[1] - out.head[1],
    out.snout_tip[2] - out.head[2],
  ));
  const defaultEyeRadius = r4(Math.max(0.006, headSpan * 0.08));

  const eyeLBonePos = boneWorldPos(bonesByName, 'eye_l');
  const eyeRBonePos = boneWorldPos(bonesByName, 'eye_r');
  const eyeOffsetX = Math.max(0.015, headSpan * 0.24);
  const eyeOffsetY = headSpan * 0.10;
  const eyeMid = lerpTuple(out.head, out.snout_tip, 0.38);

  const resolvedEyeL: CritterEyePlacement = input.eyeL
    ? { center: tuple(...input.eyeL.center), radius: input.eyeL.radius }
    : {
        center: eyeLBonePos ?? tuple(eyeMid[0] + leftSign * eyeOffsetX, eyeMid[1] + eyeOffsetY, eyeMid[2]),
        radius: defaultEyeRadius,
      };
  const resolvedEyeR: CritterEyePlacement = input.eyeR
    ? { center: tuple(...input.eyeR.center), radius: input.eyeR.radius }
    : {
        center: eyeRBonePos ?? tuple(eyeMid[0] - leftSign * eyeOffsetX, eyeMid[1] + eyeOffsetY, eyeMid[2]),
        radius: defaultEyeRadius,
      };

  ensure('eye_l', () => resolvedEyeL.center);
  ensure('eye_r', () => resolvedEyeR.center);

  return {
    landmarks: out,
    synthesizedIds,
    eyeL: resolvedEyeL,
    eyeR: resolvedEyeR,
  };
}

/**
 * Resolve landmark-derived anchor specs (`{ bone, formula: { from, to?, t?, offset? } }`)
 * into both reference-space world coordinates and parent-bone local coordinates.
 * Guarded: anchors targeting a bone absent on this species are cleanly skipped.
 */
export function resolveCritterAnchors(
  anchorSpecs: Readonly<Record<string, CritterAnchorSpec>> | undefined,
  landmarks: Readonly<Record<string, Vector3Tuple>>,
  bones: readonly CritterFittedBone[],
  scale = 1.0,
  boneMap?: Readonly<Record<string, string>>,
): Record<string, CritterResolvedAnchor> {
  if (!anchorSpecs) return {};
  const bonesByName = new Map<string, CritterFittedBone>();
  const canonToActual = new Map<string, CritterFittedBone>();
  for (const b of bones) {
    bonesByName.set(b.name, b);
    const canon = boneMap?.[b.name];
    if (canon && !canonToActual.has(canon)) {
      canonToActual.set(canon, b);
    }
  }

  const resolveBone = (name: string): CritterFittedBone | null => {
    return bonesByName.get(name) ?? canonToActual.get(name) ?? null;
  };

  const resolvePoint = (key: string): Vector3Tuple | null => {
    if (landmarks[key]) return landmarks[key];
    const b = resolveBone(key);
    if (!b || b.world.length < 15) return null;
    return tuple(b.world[12], b.world[13], b.world[14]);
  };

  const resolved: Record<string, CritterResolvedAnchor> = {};
  const mat = new Matrix4();
  const invMat = new Matrix4();
  const v = new Vector3();

  for (const [id, spec] of Object.entries(anchorSpecs)) {
    const targetBone = resolveBone(spec.bone);
    if (!targetBone) continue; // guarded optional bone

    mat.fromArray(targetBone.world);
    invMat.copy(mat).invert();

    let worldPos: Vector3Tuple;
    let localPos: Vector3Tuple;

    if (spec.formula) {
      const fromPt = resolvePoint(spec.formula.from);
      if (!fromPt) continue;
      const toPt = spec.formula.to ? resolvePoint(spec.formula.to) : null;
      const t = spec.formula.t ?? 0;
      const basePt = toPt ? lerpTuple(fromPt, toPt, t) : fromPt;
      const off = spec.formula.offset ?? [0, 0, 0];
      worldPos = tuple(
        basePt[0] + off[0] * scale,
        basePt[1] + off[1] * scale,
        basePt[2] + off[2] * scale,
      );
      v.set(worldPos[0], worldPos[1], worldPos[2]).applyMatrix4(invMat);
      localPos = tuple(v.x, v.y, v.z);
    } else if (spec.localPosition) {
      localPos = tuple(
        spec.localPosition[0] * scale,
        spec.localPosition[1] * scale,
        spec.localPosition[2] * scale,
      );
      v.set(localPos[0], localPos[1], localPos[2]).applyMatrix4(mat);
      worldPos = tuple(v.x, v.y, v.z);
    } else {
      worldPos = tuple(targetBone.world[12], targetBone.world[13], targetBone.world[14]);
      localPos = [0, 0, 0];
    }

    const q = spec.localRotation
      ? new Quaternion(
          spec.localRotation[0],
          spec.localRotation[1],
          spec.localRotation[2],
          spec.localRotation[3],
        ).normalize()
      : new Quaternion();

    resolved[id] = {
      id,
      bone: targetBone.name,
      worldPosition: worldPos,
      localPosition: localPos,
      localRotation: [r4(q.x), r4(q.y), r4(q.z), r4(q.w)],
      ...(spec.formula ? { formula: spec.formula } : {}),
    };
  }

  return resolved;
}
