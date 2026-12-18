/**
 * Generic `SpeciesKernel` factory (`createSpeciesKernel(pack: SpeciesPack)`).
 *
 * Mirrors `createExternalBodyKernel` from `@asset-studio/parahuman`, adapted for
 * multi-family creatures on the `creature-v1` rig contract:
 * - Zero hardcoded vertex counts, vertex tables, or species singletons.
 * - Self-describing `CritterTopology` on every `evaluateMorph(params)`.
 * - Automatic canonical landmark fallback synthesis and landmark-formula anchor resolution.
 * - Optional twist/helper rules (`compiledRules: null` by default) and guarded optional bones.
 * - Supports both 4-weight (Rusty Engine native) and 8-weight skinning buffers.
 */
import {
  Bone,
  BufferAttribute,
  BufferGeometry,
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  Matrix4,
  NearestFilter,
  Quaternion,
  RGBAFormat,
  SRGBColorSpace,
  Skeleton,
  UnsignedByteType,
  Vector3,
} from 'three';
import { getRigProfile, isKnownProfileBone, type CreatureFamilyId, type FootStyleId } from '@asset-studio/motion';
import { getCreatureFamilyContract } from '../pack/contract-data.js';
import type { CritterParams } from '../params.js';
import { synthesizeDefaultTackAndRiderAnchors } from '../tack/anchors.js';
import { resolveCritterAnchors, synthesizeCanonicalLandmarks } from './landmarks.js';
import type {
  EvaluateCritterMorphOptions,
  SpeciesKernel,
  SpeciesKernelCapabilities,
} from './species-kernel.js';
import {
  DEFAULT_SPECIES_VARIETY,
  type CritterBoundsSummary,
  type CritterFittedBone,
  type CritterFittedSkeleton,
  type CritterLiveRig,
  type CritterMorphEvaluation,
  type CritterQuality,
  type CritterSparseTarget,
  type CritterTargetWeight,
  type CritterTopology,
  type SpeciesCoatSurfaceCapabilities,
  type SpeciesFootStyleInfo,
  type SpeciesPack,
  type SpeciesPaintConventions,
  type SpeciesRestPoseInfo,
  type SpeciesVarietyConfig,
} from './types.js';
import {
  buildProportionWarps,
  transformEyePlacement,
  transformLandmarks,
  transformRig,
  warpMesh,
} from '../warp/spatial-warp.js';

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function computeSkinNormals(
  pos: Float32Array,
  skinTri: Uint16Array | Uint32Array,
  skinVerts: number,
): Float32Array {
  const n = new Float32Array(skinVerts * 3);
  for (let t = 0; t + 2 < skinTri.length; t += 3) {
    const a = skinTri[t] * 3;
    const b = skinTri[t + 1] * 3;
    const c = skinTri[t + 2] * 3;
    const abx = pos[b] - pos[a], aby = pos[b + 1] - pos[a + 1], abz = pos[b + 2] - pos[a + 2];
    const acx = pos[c] - pos[a], acy = pos[c + 1] - pos[a + 1], acz = pos[c + 2] - pos[a + 2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    n[a] += nx; n[a + 1] += ny; n[a + 2] += nz;
    n[b] += nx; n[b + 1] += ny; n[b + 2] += nz;
    n[c] += nx; n[c + 1] += ny; n[c + 2] += nz;
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]);
    if (l > 1e-8) {
      n[i] /= l;
      n[i + 1] /= l;
      n[i + 2] /= l;
    } else {
      n[i] = 0;
      n[i + 1] = 1;
      n[i + 2] = 0;
    }
  }
  return n;
}

function measureSkinBounds(P: Float32Array, skinVerts: number): CritterBoundsSummary {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < skinVerts; i++) {
    const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
  }
  if (!Number.isFinite(x0)) {
    return { min: [0, 0, 0], max: [0, 0, 0], heightM: 0, widthM: 0, depthM: 0 };
  }
  const r = (v: number) => Number(v.toFixed(4));
  return {
    min: [r(x0), r(y0), r(z0)],
    max: [r(x1), r(y1), r(z1)],
    heightM: r(y1 - y0),
    widthM: r(x1 - x0),
    depthM: r(z1 - z0),
  };
}

function normalizeSkinWeights4(
  skinIdx4: Uint16Array | undefined,
  skinW4: Float32Array | undefined,
  skinIdx8: Uint16Array | undefined,
  skinW8: Float32Array | undefined,
  skinVerts: number,
): { skinIdx4: Uint16Array; skinW4: Float32Array } {
  const outIdx = new Uint16Array(skinVerts * 4);
  const outW = new Float32Array(skinVerts * 4);

  if (skinIdx4 && skinW4) {
    for (let v = 0; v < skinVerts; v++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        outIdx[v * 4 + k] = skinIdx4[v * 4 + k];
        const w = Math.max(0, skinW4[v * 4 + k]);
        outW[v * 4 + k] = w;
        sum += w;
      }
      if (sum > 1e-6) {
        const inv = 1 / sum;
        for (let k = 0; k < 4; k++) outW[v * 4 + k] *= inv;
      } else {
        outW[v * 4] = 1;
      }
    }
    return { skinIdx4: outIdx, skinW4: outW };
  }

  if (skinIdx8 && skinW8) {
    for (let v = 0; v < skinVerts; v++) {
      const pairs: Array<[number, number]> = [];
      for (let k = 0; k < 8; k++) {
        const w = skinW8[v * 8 + k];
        if (w > 0) pairs.push([skinIdx8[v * 8 + k], w]);
      }
      pairs.sort((a, b) => b[1] - a[1]);
      let sum = 0;
      const take = Math.min(4, pairs.length);
      for (let k = 0; k < take; k++) sum += pairs[k][1];
      if (take > 0 && sum > 1e-6) {
        const inv = 1 / sum;
        for (let k = 0; k < take; k++) {
          outIdx[v * 4 + k] = pairs[k][0];
          outW[v * 4 + k] = pairs[k][1] * inv;
        }
      } else {
        outIdx[v * 4] = 0;
        outW[v * 4] = 1;
      }
    }
    return { skinIdx4: outIdx, skinW4: outW };
  }

  // Fallback: rigid root/first bone weighting if caller supplied neither buffer
  for (let v = 0; v < skinVerts; v++) {
    outIdx[v * 4] = 0;
    outW[v * 4] = 1;
  }
  return { skinIdx4: outIdx, skinW4: outW };
}

function normalizeSkinWeights8(
  skinIdx8: Uint16Array,
  skinW8: Float32Array,
  skinVerts: number,
): { skinIdx8: Uint16Array; skinW8: Float32Array } {
  const outIdx = new Uint16Array(skinVerts * 8);
  const outW = new Float32Array(skinVerts * 8);
  for (let v = 0; v < skinVerts; v++) {
    let sum = 0;
    for (let k = 0; k < 8; k++) {
      outIdx[v * 8 + k] = skinIdx8[v * 8 + k];
      const w = Math.max(0, skinW8[v * 8 + k]);
      outW[v * 8 + k] = w;
      sum += w;
    }
    if (sum > 1e-6) {
      const inv = 1 / sum;
      for (let k = 0; k < 8; k++) outW[v * 8 + k] *= inv;
    } else {
      outIdx[v * 8] = 0;
      outW[v * 8] = 1;
    }
  }
  return { skinIdx8: outIdx, skinW8: outW };
}

function inferRestPose(pack: SpeciesPack, boneNames: ReadonlySet<string>): SpeciesRestPoseInfo {
  const famSummary = getCreatureFamilyContract(pack.family);
  const hasWings = boneNames.has('wing_upper_l') || boneNames.has('wing_upper_r');
  const defaultWingState: SpeciesRestPoseInfo['wingState'] =
    pack.family === 'flyer-v1' ? 'spread' : hasWings ? 'folded' : 'none';
  return {
    grounded: pack.restPose?.grounded ?? (famSummary ? famSummary.contactLayout !== 'none' : true),
    facing: pack.restPose?.facing ?? '+Z',
    jawState: pack.restPose?.jawState ?? 'closed',
    wingState: pack.restPose?.wingState ?? defaultWingState,
  };
}

function inferFootStyle(pack: SpeciesPack, boneNames: ReadonlySet<string>): SpeciesFootStyleInfo | undefined {
  if (pack.footStyle) return pack.footStyle;
  const family = pack.family as CreatureFamilyId;
  if (family === 'serpent-v1' || family === 'flyer-v1') {
    return {
      front: 'none',
      hind: 'none',
      posture: family === 'serpent-v1' ? 'serpentine' : 'aerial',
    };
  }
  if (family === 'arachnid-v1' || family === 'polypod-v1') {
    return { front: 'none', hind: 'none', posture: 'radial' };
  }
  if (family === 'avian-v1') {
    return { front: 'none', hind: 'digitigrade', posture: 'bipedal' };
  }
  const hasHoof =
    boneNames.has('front_hoof_l') ||
    boneNames.has('front_hoof_r') ||
    boneNames.has('hind_hoof_l') ||
    boneNames.has('hind_hoof_r');
  const style: FootStyleId = hasHoof ? 'unguligrade' : 'digitigrade';
  return {
    front: boneNames.has('front_upperarm_l') || boneNames.has('front_paw_l') ? style : 'none',
    hind: boneNames.has('hind_thigh_l') || boneNames.has('hind_paw_l') ? style : 'none',
    posture: 'parasagittal',
  };
}

function computeSupportHeightFromBones(
  family: string,
  bones: readonly CritterFittedBone[],
  bounds: CritterBoundsSummary,
): number {
  const byName = new Map<string, CritterFittedBone>();
  for (const b of bones) byName.set(b.name, b);

  const famSummary = getCreatureFamilyContract(family);
  const refBones = famSummary?.supportReferenceBones?.length
    ? famSummary.supportReferenceBones
    : ['pelvis', 'chest'];

  const supportYs: number[] = [];
  for (const name of refBones) {
    const b = byName.get(name);
    if (b) supportYs.push(b.world[13]);
  }
  const footCandidates = [
    'front_toe_tip_l', 'front_toe_tip_r', 'hind_toe_tip_l', 'hind_toe_tip_r',
    'front_hoof_l', 'front_hoof_r', 'hind_hoof_l', 'hind_hoof_r',
    'front_paw_l', 'front_paw_r', 'hind_paw_l', 'hind_paw_r',
    'hind_toe_tip_c', 'hind_paw_c',
  ];
  const footYs: number[] = [];
  for (const name of footCandidates) {
    const b = byName.get(name);
    if (b) footYs.push(b.world[13]);
  }
  const meanSupportY = supportYs.length
    ? supportYs.reduce((a, b) => a + b, 0) / supportYs.length
    : bounds.min[1] + bounds.heightM * 0.55;
  const meanFootY = footYs.length
    ? footYs.reduce((a, b) => a + b, 0) / footYs.length
    : bounds.min[1];
  return Number(Math.max(0, meanSupportY - meanFootY).toFixed(4));
}

function validatePackBuffers(pack: SpeciesPack): void {
  if (!pack.id || typeof pack.id !== 'string') {
    throw new Error('SpeciesPack requires a non-empty string id');
  }
  if (!Array.isArray(pack.bones) || pack.bones.length === 0) {
    throw new Error(`SpeciesPack "${pack.id}" requires at least one skeleton bone`);
  }
  if (pack.skinVerts <= 0 || pack.basePositions.length < pack.skinVerts * 3) {
    throw new Error(`SpeciesPack "${pack.id}" has invalid basePositions for skinVerts=${pack.skinVerts}`);
  }
  if (pack.renderVerts <= 0 || pack.uvMap.length < pack.renderVerts) {
    throw new Error(`SpeciesPack "${pack.id}" has invalid uvMap for renderVerts=${pack.renderVerts}`);
  }
  if (pack.regions.length < pack.skinVerts) {
    throw new Error(`SpeciesPack "${pack.id}" regions length (${pack.regions.length}) < skinVerts (${pack.skinVerts})`);
  }
  for (let i = 0; i < pack.bones.length; i++) {
    const b = pack.bones[i];
    if (b.parent >= i) {
      throw new Error(
        `SpeciesPack "${pack.id}" bone "${b.name}" (index ${i}) must appear after its parent (index ${b.parent})`,
      );
    }
    if (!Array.isArray(b.world) || b.world.length !== 16) {
      throw new Error(`SpeciesPack "${pack.id}" bone "${b.name}" requires a 16-element world matrix`);
    }
  }
}

/**
 * Construct a pluggable `SpeciesKernel` from an in-memory `SpeciesPack`.
 */
export function createSpeciesKernel(pack: SpeciesPack): SpeciesKernel {
  validatePackBuffers(pack);

  const normalized4 = normalizeSkinWeights4(
    pack.skinIdx4,
    pack.skinW4,
    pack.skinIdx8,
    pack.skinW8,
    pack.skinVerts,
  );
  const boneNames = new Set(pack.bones.map((b) => b.name));
  const canonicalBoneNames = new Set(boneNames);
  if (pack.boneMap) {
    for (const [src, canon] of Object.entries(pack.boneMap)) {
      if (boneNames.has(src)) canonicalBoneNames.add(canon);
    }
  }
  const profile = getRigProfile(pack.rigProfile ?? pack.family);
  const optionalBonesSet = new Set<string>();
  for (const b of pack.bones) {
    const canonName = pack.boneMap?.[b.name] ?? b.name;
    if (b.kind === 'optional' || b.kind === 'eye') {
      optionalBonesSet.add(canonName);
      continue;
    }
    if (profile && !profile.requiredJoints.includes(canonName) && isKnownProfileBone(profile, canonName)) {
      optionalBonesSet.add(canonName);
    }
  }

  const restPose = inferRestPose(pack, canonicalBoneNames);
  const footStyle = inferFootStyle(pack, canonicalBoneNames);

  const baseBounds = measureSkinBounds(pack.basePositions, pack.skinVerts);
  const baseFittedBones = transformRig(pack.bones, null, { groundShiftY: 0 });
  const baseSynthesized = synthesizeCanonicalLandmarks({
    explicit: pack.landmarks ?? {},
    bones: baseFittedBones,
    skinPositions: pack.basePositions,
    skinVerts: pack.skinVerts,
    bounds: baseBounds,
    eyeL: pack.eyeL ?? null,
    eyeR: pack.eyeR ?? null,
    regions: pack.regions,
    boneMap: pack.boneMap,
    facing: restPose.facing,
  });

  // Synthesize canonical tack & rider/cart landmark-formula anchors + guarded support tables
  const synthesizedTackCaps = synthesizeDefaultTackAndRiderAnchors({
    family: pack.family,
    bones: baseFittedBones,
    landmarks: baseSynthesized.landmarks,
    skinPositions: pack.basePositions,
    skinVerts: pack.skinVerts,
    bounds: baseBounds,
    restPose,
    boneMap: pack.boneMap,
    explicitAnchors: pack.anchors,
    disabledTackSlots: pack.disabledTackSlots,
  });
  const effectiveAnchorSpecs = synthesizedTackCaps.anchorSpecs;
  const supportedTackSlots = synthesizedTackCaps.supportedTackSlots;
  const unsupportedTackSlots = synthesizedTackCaps.unsupportedTackSlots;
  const supportedRiderAnchors = synthesizedTackCaps.supportedRiderAnchors;

  const paint: Readonly<SpeciesPaintConventions> = {
    masterTexelsPerMetre: pack.paint?.masterTexelsPerMetre ?? 128,
    reducedTexelsPerMetre: pack.paint?.reducedTexelsPerMetre ?? 64,
    ...(pack.paint?.paletteColors !== undefined ? { paletteColors: pack.paint.paletteColors } : {}),
    sampler: pack.paint?.sampler ?? (pack.skinStrategy === 'pbr-baked-uv' ? 'linear' : 'nearest'),
    format: pack.paint?.format ?? 'rgba8',
    ...(pack.paint?.variants ? { variants: [...pack.paint.variants] } : {}),
  };

  const variety: Readonly<SpeciesVarietyConfig> = {
    sizeShare: pack.variety?.sizeShare ?? DEFAULT_SPECIES_VARIETY.sizeShare,
    brightnessShare: pack.variety?.brightnessShare ?? DEFAULT_SPECIES_VARIETY.brightnessShare,
    warmthShare: pack.variety?.warmthShare ?? DEFAULT_SPECIES_VARIETY.warmthShare,
  };

  const coatSurface: SpeciesCoatSurfaceCapabilities = {
    sculptedSurface: pack.coatSurface?.sculptedSurface ?? true,
    grownPieces: pack.coatSurface?.grownPieces ? [...pack.coatSurface.grownPieces] : [],
    proceduralCoat: pack.coatSurface?.proceduralCoat ?? null,
  };

  const capabilities: SpeciesKernelCapabilities = {
    supportedParams: pack.supportedParams ?? 'all',
    optionalBones: optionalBonesSet,
    skinStrategy: pack.skinStrategy ?? 'pbr-baked-uv',
    rigProfile: pack.rigProfile ?? pack.family,
    renderPipeline: pack.renderPipeline ?? 'pbr-mesh-v1',
    family: pack.family,
    conformance: pack.conformance ?? 'conformant',
    footStyle,
    restPose,
    supportedTackSlots,
    unsupportedTackSlots,
    supportedRiderAnchors,
    ...(pack.boneMap ? { boneMap: { ...pack.boneMap } } : {}),
    ...(typeof pack.facingOffsetDeg === 'number' ? { facingOffsetDeg: pack.facingOffsetDeg } : {}),
    paint,
    variety,
    coatSurface,
  };

  const baseResolvedAnchors = resolveCritterAnchors(
    effectiveAnchorSpecs,
    baseSynthesized.landmarks,
    baseFittedBones,
    1.0,
    pack.boneMap,
  );

  interface ActiveSurfaceBuffers {
    quality: CritterQuality;
    isLod: boolean;
    skinVerts: number;
    renderVerts: number;
    basePositions: Float32Array;
    uvMap: Uint16Array | Uint32Array;
    uv: Float32Array;
    tri: Uint16Array | Uint32Array;
    skinTri: Uint16Array | Uint32Array;
    regions: Uint8Array;
    skinIdx4: Uint16Array;
    skinW4: Float32Array;
    skinIdx8?: Uint16Array;
    skinW8?: Float32Array;
    topology: CritterTopology;
    /** Pre-warp anchors resolved against this specific LOD surface (R11910-9). */
    resolvedAnchors: typeof baseResolvedAnchors;
  }

  const baseNorm8 =
    pack.skinIdx8 && pack.skinW8
      ? normalizeSkinWeights8(pack.skinIdx8, pack.skinW8, pack.skinVerts)
      : null;

  const baseSurface: ActiveSurfaceBuffers = {
    quality: 'medium',
    isLod: false,
    skinVerts: pack.skinVerts,
    renderVerts: pack.renderVerts,
    basePositions: pack.basePositions,
    uvMap: pack.uvMap,
    uv: pack.uv,
    tri: pack.tri,
    skinTri: pack.skinTri,
    regions: pack.regions,
    skinIdx4: normalized4.skinIdx4,
    skinW4: normalized4.skinW4,
    ...(baseNorm8 ? { skinIdx8: baseNorm8.skinIdx8, skinW8: baseNorm8.skinW8 } : {}),
    topology: {
      speciesId: pack.id,
      skinVerts: pack.skinVerts,
      renderVerts: pack.renderVerts,
      skinTri: pack.skinTri,
      regions: pack.regions,
    },
    resolvedAnchors: baseResolvedAnchors,
  };

  const lodSurfaceCache = new Map<CritterQuality, ActiveSurfaceBuffers>();

  function selectActiveSurface(quality: CritterQuality = 'medium'): ActiveSurfaceBuffers {
    if (quality === 'medium' || !pack.lods?.[quality]) {
      return baseSurface;
    }
    const cached = lodSurfaceCache.get(quality);
    if (cached) return cached;
    const lod = pack.lods[quality]!;
    const lodNorm4 = normalizeSkinWeights4(
      lod.skinIdx4,
      lod.skinW4,
      lod.skinIdx8,
      lod.skinW8,
      lod.skinVerts,
    );
    const lodNorm8 =
      lod.skinIdx8 && lod.skinW8
        ? normalizeSkinWeights8(lod.skinIdx8, lod.skinW8, lod.skinVerts)
        : null;
    const lodBounds = measureSkinBounds(lod.basePositions, lod.skinVerts);
    const lodSynth = synthesizeCanonicalLandmarks({
      explicit: pack.landmarks ?? {},
      bones: baseFittedBones,
      skinPositions: lod.basePositions,
      skinVerts: lod.skinVerts,
      bounds: lodBounds,
      eyeL: pack.eyeL ?? null,
      eyeR: pack.eyeR ?? null,
      regions: lod.regions,
      boneMap: pack.boneMap,
      facing: restPose.facing,
    });
    const lodResolvedAnchors = resolveCritterAnchors(
      effectiveAnchorSpecs,
      lodSynth.landmarks,
      baseFittedBones,
      1.0,
      pack.boneMap,
    );
    const surf: ActiveSurfaceBuffers = {
      quality,
      isLod: true,
      skinVerts: lod.skinVerts,
      renderVerts: lod.renderVerts,
      basePositions: lod.basePositions,
      uvMap: lod.uvMap,
      uv: lod.uv,
      tri: lod.tri,
      skinTri: lod.skinTri,
      regions: lod.regions,
      skinIdx4: lodNorm4.skinIdx4,
      skinW4: lodNorm4.skinW4,
      ...(lodNorm8 ? { skinIdx8: lodNorm8.skinIdx8, skinW8: lodNorm8.skinW8 } : {}),
      topology: {
        speciesId: pack.id,
        skinVerts: lod.skinVerts,
        renderVerts: lod.renderVerts,
        skinTri: lod.skinTri,
        regions: lod.regions,
      },
      resolvedAnchors: lodResolvedAnchors,
    };
    lodSurfaceCache.set(quality, surf);
    return surf;
  }

  function evaluateMorph(
    params: CritterParams,
    options?: EvaluateCritterMorphOptions,
  ): CritterMorphEvaluation {
    const requestedQuality: CritterQuality = options?.quality ?? 'medium';
    const surf = selectActiveSurface(requestedQuality);

    const P = new Float32Array(surf.skinVerts * 3);
    P.set(surf.basePositions);

    const targetsApplied: CritterTargetWeight[] = [];

    // 1. Apply optional sparse morph targets (base topology indices map to base skinVerts)
    if (!surf.isLod && pack.targets && pack.sliderBindings) {
      for (const bind of pack.sliderBindings) {
        const raw = Number(params[bind.param]);
        if (!Number.isFinite(raw)) continue;
        let tName: string | undefined;
        let w = 0;
        if (bind.mode === 'unipolar') {
          const z = bind.zero ?? 0;
          const o = bind.one ?? 1;
          w = clamp01((raw - z) / (o - z || 1));
          tName = bind.target;
        } else {
          const v = clamp((raw - bind.neutral) / (bind.span || 1), -1, 1);
          if (v > 1e-4 && bind.posTarget) {
            tName = bind.posTarget;
            w = v;
          } else if (v < -1e-4 && bind.negTarget) {
            tName = bind.negTarget;
            w = -v;
          }
        }
        if (!tName || w <= 1e-5) continue;
        const target: CritterSparseTarget | undefined = pack.targets.get(tName);
        if (!target) continue;
        for (let j = 0; j < target.indices.length; j++) {
          const vi = target.indices[j] * 3;
          const di = j * 3;
          P[vi] += w * target.deltas[di];
          P[vi + 1] += w * target.deltas[di + 1];
          P[vi + 2] += w * target.deltas[di + 2];
        }
        targetsApplied.push({ id: tName, weight: Number(w.toFixed(4)) });
      }
    }

    // 1b. Resolve pre-warp anchors on the active surface (including authored LODs, R11910-9)
    //     so nonlinear spatial warps transform every attachment anchor in exact lockstep with its surface (R11910-7).
    let preWarpAnchors = surf.resolvedAnchors;
    if (targetsApplied.length > 0 && Object.keys(effectiveAnchorSpecs).length > 0) {
      const preWarpBounds = measureSkinBounds(P, surf.skinVerts);
      const preWarpSynth = synthesizeCanonicalLandmarks({
        explicit: pack.landmarks ?? {},
        bones: baseFittedBones,
        skinPositions: P,
        skinVerts: surf.skinVerts,
        bounds: preWarpBounds,
        eyeL: pack.eyeL ?? null,
        eyeR: pack.eyeR ?? null,
        regions: surf.regions,
        boneMap: pack.boneMap,
        facing: restPose.facing,
      });
      preWarpAnchors = resolveCritterAnchors(
        effectiveAnchorSpecs,
        preWarpSynth.landmarks,
        baseFittedBones,
        1.0,
        pack.boneMap,
      );
    }

    // 2. Compute smooth pre-warp normals, then apply composable C2 spatial warps (Layer 6, MIT warp.js)
    //    warping positions + analytical Jacobian inverse-transpose normals in lockstep.
    const skinNormals = computeSkinNormals(P, surf.skinTri, surf.skinVerts);
    const derivedWarps = buildProportionWarps({
      params,
      bones: pack.bones,
      bounds: baseBounds,
      restPose,
      boneMap: pack.boneMap,
      landmarks: pack.landmarks,
    });
    if (derivedWarps.warp) {
      warpMesh(P, skinNormals, derivedWarps.warp);
    }

    const scale = derivedWarps.effectiveScale;
    let minYBeforeGround = Infinity;
    for (let i = 0; i < surf.skinVerts; i++) {
      if (P[i * 3 + 1] < minYBeforeGround) minYBeforeGround = P[i * 3 + 1];
    }

    // Preserve rest grounding when sparse morphs or non-uniform warps lift/sink feet off y = 0
    const needsGroundCheck =
      restPose.grounded &&
      (targetsApplied.length > 0 || derivedWarps.specs.some((s) => s.type !== 'scale'));
    const groundShiftY =
      needsGroundCheck && Number.isFinite(minYBeforeGround) && Math.abs(minYBeforeGround) > 1e-4
        ? -minYBeforeGround
        : 0;
    if (groundShiftY !== 0) {
      for (let i = 0; i < surf.skinVerts; i++) {
        P[i * 3 + 1] += groundShiftY;
      }
    }

    const skinPositions = P;
    const renderPositions = new Float32Array(surf.renderVerts * 3);
    const renderNormals = new Float32Array(surf.renderVerts * 3);
    for (let r = 0; r < surf.renderVerts; r++) {
      const sv = surf.uvMap[r];
      renderPositions[r * 3] = skinPositions[sv * 3];
      renderPositions[r * 3 + 1] = skinPositions[sv * 3 + 1];
      renderPositions[r * 3 + 2] = skinPositions[sv * 3 + 2];
      renderNormals[r * 3] = skinNormals[sv * 3];
      renderNormals[r * 3 + 1] = skinNormals[sv * 3 + 1];
      renderNormals[r * 3 + 2] = skinNormals[sv * 3 + 2];
    }

    const bounds = measureSkinBounds(skinPositions, surf.skinVerts);
    const fittedBones = transformRig(pack.bones, derivedWarps.warp, { groundShiftY });

    // Transform explicit pack landmarks & eyes in lockstep with spatial warps and grounding
    const explicitLandmarks = transformLandmarks(pack.landmarks, derivedWarps.warp, groundShiftY);
    const scaledEyeL = transformEyePlacement(pack.eyeL, derivedWarps.warp, groundShiftY);
    const scaledEyeR = transformEyePlacement(pack.eyeR, derivedWarps.warp, groundShiftY);

    const synthesized = synthesizeCanonicalLandmarks({
      explicit: explicitLandmarks,
      bones: fittedBones,
      skinPositions,
      skinVerts: surf.skinVerts,
      bounds,
      eyeL: scaledEyeL,
      eyeR: scaledEyeR,
      regions: surf.regions,
      boneMap: pack.boneMap,
      facing: restPose.facing,
    });

    // Warp each fitted anchor's world position through the exact same spatial warp + grounding
    // and re-derive its bone-local offset against the warped parent bone (R11910-7).
    const fittedByName = new Map<string, CritterFittedBone>();
    for (const b of fittedBones) fittedByName.set(b.name, b);
    const invBoneMat = new Matrix4();
    const tmpAnchorVec = new Vector3();
    const anchors: typeof baseResolvedAnchors = {};
    for (const [anchorId, baseAnchor] of Object.entries(preWarpAnchors)) {
      const wp0 = baseAnchor.worldPosition;
      const wpWarped = derivedWarps.warp
        ? derivedWarps.warp([wp0[0], wp0[1], wp0[2]])
        : ([wp0[0], wp0[1], wp0[2]] as [number, number, number]);
      const worldPosition: [number, number, number] = [
        Number(wpWarped[0].toFixed(4)),
        Number((wpWarped[1] + groundShiftY).toFixed(4)),
        Number(wpWarped[2].toFixed(4)),
      ];
      let localPosition: [number, number, number] = [...worldPosition];
      const ownerBone = fittedByName.get(baseAnchor.bone);
      if (ownerBone) {
        invBoneMat.fromArray(ownerBone.world).invert();
        tmpAnchorVec.set(worldPosition[0], worldPosition[1], worldPosition[2]).applyMatrix4(invBoneMat);
        localPosition = [
          Number(tmpAnchorVec.x.toFixed(4)),
          Number(tmpAnchorVec.y.toFixed(4)),
          Number(tmpAnchorVec.z.toFixed(4)),
        ];
      }
      anchors[anchorId] = {
        ...baseAnchor,
        worldPosition,
        localPosition,
      };
    }
    const supportHeightM = computeSupportHeightFromBones(pack.family, fittedBones, bounds);

    return {
      quality: surf.quality,
      topology: surf.topology,
      skinPositions,
      skinNormals,
      renderPositions,
      renderNormals,
      bounds,
      supportHeightM,
      scale,
      groundShiftY,
      eyeL: synthesized.eyeL,
      eyeR: synthesized.eyeR,
      landmarks: synthesized.landmarks,
      anchors,
      targetsApplied,
    };
  }

  function fitSkeleton(morph: CritterMorphEvaluation, params: CritterParams): CritterFittedSkeleton {
    const surf = selectActiveSurface(morph.quality);
    const derivedWarps = buildProportionWarps({
      params,
      bones: pack.bones,
      bounds: baseBounds,
      restPose,
      boneMap: pack.boneMap,
      landmarks: pack.landmarks,
    });
    const bones = transformRig(pack.bones, derivedWarps.warp, { groundShiftY: morph.groundShiftY });
    return {
      bones,
      skinIdx4: surf.skinIdx4,
      skinW4: surf.skinW4,
      ...(surf.skinIdx8 && surf.skinW8 ? { skinIdx8: surf.skinIdx8, skinW8: surf.skinW8 } : {}),
      scale: derivedWarps.effectiveScale,
    };
  }

  function buildLiveRig(fitted: CritterFittedSkeleton, supportHeightM: number): CritterLiveRig {
    const n = fitted.bones.length;
    const worldMats = fitted.bones.map((b) => new Matrix4().fromArray(b.world));
    const worldInvs = worldMats.map((m) => m.clone().invert());

    const threeBones: Bone[] = [];
    const bonesByName = new Map<string, Bone>();
    const indexByName = new Map<string, number>();
    const restLocalPos = new Map<string, Vector3>();
    const restLocalQuat = new Map<string, Quaternion>();
    const restWorldQuat = new Map<string, Quaternion>();
    const restWorldCol = new Map<string, number[]>();

    for (let i = 0; i < n; i++) {
      const spec = fitted.bones[i];
      const bone = new Bone();
      bone.name = spec.name;
      const localMat =
        spec.parent >= 0
          ? worldInvs[spec.parent].clone().multiply(worldMats[i])
          : worldMats[i].clone();
      const lp = new Vector3();
      const lq = new Quaternion();
      const ls = new Vector3();
      localMat.decompose(lp, lq, ls);
      const wp = new Vector3();
      const wq = new Quaternion();
      const ws = new Vector3();
      worldMats[i].decompose(wp, wq, ws);

      bone.position.copy(lp);
      bone.quaternion.copy(lq);
      threeBones.push(bone);
      bonesByName.set(spec.name, bone);
      indexByName.set(spec.name, i);
      restLocalPos.set(spec.name, lp.clone());
      restLocalQuat.set(spec.name, lq.clone());
      restWorldQuat.set(spec.name, wq.clone());
      restWorldCol.set(spec.name, spec.world.slice());
    }

    let rootBone: Bone | null = null;
    for (let i = 0; i < n; i++) {
      const p = fitted.bones[i].parent;
      if (p >= 0) threeBones[p].add(threeBones[i]);
      else if (!rootBone) rootBone = threeBones[i];
      else rootBone.add(threeBones[i]);
    }
    if (!rootBone) {
      throw new Error(`SpeciesKernel "${pack.id}" skeleton has no root bone`);
    }

    rootBone.updateMatrixWorld(true);
    const skeleton = new Skeleton(threeBones);
    skeleton.calculateInverses();

    const liveRig: CritterLiveRig = {
      rootBone,
      skeleton,
      bonesByName,
      indexByName,
      restLocalPos,
      restLocalQuat,
      restWorldQuat,
      restWorldCol,
      compiledRules: pack.compiledRules ?? null,
      supportHeightM,
      fitted,
    };

    if (liveRig.compiledRules) {
      liveRig.compiledRules.solve(liveRig);
      liveRig.rootBone.updateMatrixWorld(true);
    }

    return liveRig;
  }

  function refitLiveRig(
    live: CritterLiveRig,
    fitted: CritterFittedSkeleton,
    supportHeightM: number,
  ): void {
    const n = fitted.bones.length;
    const worldMats = fitted.bones.map((b) => new Matrix4().fromArray(b.world));
    const worldInvs = worldMats.map((m) => m.clone().invert());

    const restLocalPos = live.restLocalPos as Map<string, Vector3>;
    const restLocalQuat = live.restLocalQuat as Map<string, Quaternion>;
    const restWorldQuat = live.restWorldQuat as Map<string, Quaternion>;
    const restWorldCol = live.restWorldCol as Map<string, number[]>;

    for (let i = 0; i < n; i++) {
      const spec = fitted.bones[i];
      const bone = live.bonesByName.get(spec.name);
      if (!bone) continue;
      const localMat =
        spec.parent >= 0
          ? worldInvs[spec.parent].clone().multiply(worldMats[i])
          : worldMats[i].clone();
      const lp = new Vector3();
      const lq = new Quaternion();
      const ls = new Vector3();
      localMat.decompose(lp, lq, ls);
      const wp = new Vector3();
      const wq = new Quaternion();
      const ws = new Vector3();
      worldMats[i].decompose(wp, wq, ws);

      bone.position.copy(lp);
      bone.quaternion.copy(lq);
      restLocalPos.set(spec.name, lp.clone());
      restLocalQuat.set(spec.name, lq.clone());
      restWorldQuat.set(spec.name, wq.clone());
      restWorldCol.set(spec.name, spec.world.slice());
    }

    live.supportHeightM = supportHeightM;
    live.fitted = fitted;
    live.rootBone.updateMatrixWorld(true);
    live.skeleton.calculateInverses();
    if (live.compiledRules) {
      live.compiledRules.solve(live);
      live.rootBone.updateMatrixWorld(true);
    }
  }

  function buildGeometryFromBuffers(
    renderVerts: number,
    renderPositions: Float32Array,
    renderNormals: Float32Array,
    uv: Float32Array,
    tri: Uint16Array | Uint32Array,
    uvMap: Uint16Array | Uint32Array,
    regions: Uint8Array,
    skinIdx4: Uint16Array,
    skinW4: Float32Array,
    skinIdx8?: Uint16Array,
    skinW8?: Float32Array,
  ): BufferGeometry {
    const geom = new BufferGeometry();
    geom.setAttribute('position', new BufferAttribute(renderPositions, 3));
    geom.setAttribute('normal', new BufferAttribute(renderNormals, 3));
    geom.setAttribute('uv', new BufferAttribute(Float32Array.from(uv), 2));
    geom.setIndex(
      new BufferAttribute(
        tri instanceof Uint32Array ? Uint32Array.from(tri) : Uint16Array.from(tri),
        1,
      ),
    );

    const idx0 = new Uint16Array(renderVerts * 4);
    const w0 = new Float32Array(renderVerts * 4);
    const renderRegions = new Uint8Array(renderVerts);
    const has8 = Boolean(skinIdx8 && skinW8);
    const idx8_0 = has8 ? new Uint16Array(renderVerts * 4) : null;
    const w8_0 = has8 ? new Float32Array(renderVerts * 4) : null;
    const idx8_1 = has8 ? new Uint16Array(renderVerts * 4) : null;
    const w8_1 = has8 ? new Float32Array(renderVerts * 4) : null;

    // Always feed stock Three.js SkinnedMesh normalized top-4 weights summing to 1.0
    // so live rendering never shrinks/deforms at rest; retain full 8-weight channels
    // separately in userData for opt-in 8-weight GLB export.
    for (let r = 0; r < renderVerts; r++) {
      const s = uvMap[r];
      renderRegions[r] = regions[s];
      for (let k = 0; k < 4; k++) {
        idx0[r * 4 + k] = skinIdx4[s * 4 + k];
        w0[r * 4 + k] = skinW4[s * 4 + k];
      }
      if (has8 && skinIdx8 && skinW8 && idx8_0 && w8_0 && idx8_1 && w8_1) {
        for (let k = 0; k < 4; k++) {
          idx8_0[r * 4 + k] = skinIdx8[s * 8 + k];
          w8_0[r * 4 + k] = skinW8[s * 8 + k];
          idx8_1[r * 4 + k] = skinIdx8[s * 8 + 4 + k];
          w8_1[r * 4 + k] = skinW8[s * 8 + 4 + k];
        }
      }
    }

    geom.setAttribute('skinIndex', new BufferAttribute(idx0, 4));
    geom.setAttribute('skinWeight', new BufferAttribute(w0, 4));
    if (idx8_0 && w8_0 && idx8_1 && w8_1) {
      geom.userData.critterSkin8 = {
        idx0: idx8_0,
        w0: w8_0,
        idx1: idx8_1,
        w1: w8_1,
      };
    }
    geom.userData.critterRegions = renderRegions;
    geom.userData.critterUvMap = uvMap;
    geom.userData.speciesId = pack.id;
    geom.computeBoundingSphere();
    geom.computeBoundingBox();
    return geom;
  }

  function buildSkinGeometry(
    morph: CritterMorphEvaluation,
    fitted: CritterFittedSkeleton,
    params: CritterParams,
    quality?: CritterQuality,
  ): BufferGeometry {
    const requestedQuality = quality ?? morph.quality;
    const surf = selectActiveSurface(requestedQuality);
    const activeMorph = surf.quality === morph.quality ? morph : evaluateMorph(params, { quality: surf.quality });
    const activeFitted =
      surf.quality === morph.quality && fitted.skinIdx4.length === surf.skinVerts * 4
        ? fitted
        : fitSkeleton(activeMorph, params);

    return buildGeometryFromBuffers(
      surf.renderVerts,
      Float32Array.from(activeMorph.renderPositions),
      Float32Array.from(activeMorph.renderNormals),
      surf.uv,
      surf.tri,
      surf.uvMap,
      surf.regions,
      activeFitted.skinIdx4,
      activeFitted.skinW4,
      activeFitted.skinIdx8,
      activeFitted.skinW8,
    );
  }

  // Lazily construct a Three.js DataTexture from embedded `pack.basePaint` when no custom resolveSkinMaps is supplied
  let cachedBasePaintTex: DataTexture | null = null;
  const resolveEffectiveSkinMaps = pack.resolveSkinMaps
    ? pack.resolveSkinMaps
    : pack.basePaint
      ? () => {
          if (!cachedBasePaintTex && pack.basePaint) {
            const bp = pack.basePaint;
            const tex = new DataTexture(
              new Uint8Array(bp.rgba),
              bp.width,
              bp.height,
              RGBAFormat,
              UnsignedByteType,
            );
            tex.colorSpace = SRGBColorSpace;
            tex.flipY = false;
            tex.wrapS = ClampToEdgeWrapping;
            tex.wrapT = ClampToEdgeWrapping;
            const useNearest = (bp.sampler ?? paint.sampler) === 'nearest';
            tex.magFilter = useNearest ? NearestFilter : LinearFilter;
            tex.minFilter = useNearest ? NearestFilter : LinearFilter;
            tex.generateMipmaps = false;
            tex.needsUpdate = true;
            cachedBasePaintTex = tex;
          }
          return cachedBasePaintTex ? { map: cachedBasePaintTex } : null;
        }
      : undefined;

  return {
    id: pack.id,
    label: pack.label,
    description: pack.description ?? `${pack.label} (${pack.family})`,
    capabilities,
    provenance: pack.provenance,
    packIntegrity: pack.packIntegrity,
    ...(pack.hidden ? { hidden: true } : {}),
    isReady: () => true,
    evaluateMorph,
    fitSkeleton,
    buildLiveRig,
    refitLiveRig,
    buildSkinGeometry,
    resolveSkinMaps: resolveEffectiveSkinMaps,
    getDefaultClips: pack.clips ? () => pack.clips! : undefined,
    getClipMetadata: pack.clipMeta ? () => pack.clipMeta! : undefined,
    getManifestOverrides: pack.manifestOverrides ? () => pack.manifestOverrides : undefined,
    getBasePaint: pack.basePaint ? () => pack.basePaint! : undefined,
  };
}
