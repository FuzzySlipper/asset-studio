/**
 * Layer 4: Surface-space coat pattern & marking mask evaluator (`coatKit`-based).
 *
 * Evaluates all 8 canonical patterns (`solid`, `bicolor`, `piebald`, `spotted`,
 * `dappled`, `striped`, `brindle`, `countershaded`) plus composable marking overlays
 * (`blaze`, `socks`, dorsal stripe) purely in rest-pose 3D surface space using
 * `CritterTopology.regions`, rest positions/normals, and landmarks/bones.
 *
 * Exposes TWO evaluation entry points from the exact same surface-space formulation:
 * 1. `createCoatPatternEvaluator()` — continuous 3D point evaluator `sample(pos, nrm, region)`
 *    used by the default barycentric per-texel UV albedo baker (crisp edges even on low-poly meshes).
 * 2. `evaluateCritterPatternMasks()` — per-vertex `Float32Array` masks (`secondaryMask`, `markingMask`,
 *    `patternSdf`) for fast TS editor preview or opt-in `procedural-coat-v1` vertex attribute export.
 */
import type { Vector3Tuple } from 'three';
import type {
  CritterBoundsSummary,
  CritterRegionId,
  SpeciesRestPoseInfo,
} from '../kernel/types.js';
import type { CoatPatternId, CritterParams } from '../params.js';
import {
  buildVertexNeighbors,
  computeSurfaceCombField,
  distPolyline,
  featureDistance,
  organicNoise3,
  poissonFeatures,
  smoothField,
  type PoissonFeatureSet,
  type Vec3,
} from './coat-kit.js';

export interface CoatMarkingOverlays {
  /** Facial forehead-to-snout blaze (`0..1` strength). */
  blaze?: number;
  /** Distal lower-limb socks (`0..1` height/strength along legs). */
  socks?: number;
  /** Dorsal spine stripe (`0..1` strength). */
  dorsalStripe?: number;
}

export interface CoatPatternConfig {
  pattern: CoatPatternId;
  /** Feature density / frequency multiplier (`0.4 .. 2.5`, default `1.0`). */
  patternScale: number;
  /** Marking coverage fraction (`0 .. 1`, default `0.45`). */
  patternCoverage: number;
  /** Edge feathering softness (`0 .. 1`, default `0.35`). */
  patternSoftness: number;
  /** Ventral belly / throat / muzzle countershading intensity (`0 .. 1`, default `0.4`). */
  countershading: number;
  /** Deterministic pattern seed (wired to `'pattern'` RNG stream). */
  seed: number;
  /** Optional composable marking overlays (blazes, socks, dorsal stripe). */
  markings?: CoatMarkingOverlays;
}

export interface CoatPatternSurfaceInput {
  skinPositions: Float32Array;
  skinNormals: Float32Array;
  skinTri: Uint16Array | Uint32Array;
  regions: Uint8Array;
  bounds: CritterBoundsSummary;
  landmarks?: Readonly<Record<string, Vector3Tuple>>;
  restPose?: Partial<SpeciesRestPoseInfo>;
}

export interface CoatMaskSample {
  /** Ventral / secondary coat color blend factor in `[0, 1]`. */
  secondaryMask: number;
  /** Primary pattern / marking blend factor in `[0, 1]`. */
  markingMask: number;
  /** Raw signed distance (metres, negative inside marking) for shader/SDF consumers. */
  patternSdf: number;
}

export interface CoatPatternEvaluator {
  readonly config: CoatPatternConfig;
  readonly featureCount: number;
  sample(p: Vec3, n: Vec3, region: number): CoatMaskSample;
}

export interface EvaluatedCritterPatternMasks {
  readonly skinVerts: number;
  readonly config: CoatPatternConfig;
  readonly featureCount: number;
  /** Per-skin-vertex secondary/belly/sock blend mask in `[0, 1]`. */
  readonly secondaryMask: Float32Array;
  /** Per-skin-vertex marking/spot/stripe/blaze blend mask in `[0, 1]`. */
  readonly markingMask: Float32Array;
  /** Per-skin-vertex signed distance (metres) for optional `aCoat.x` / `procedural-coat-v1`. */
  readonly patternSdf: Float32Array;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  if (Math.abs(span) < 1e-12) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / span);
  return t * t * (3 - 2 * t);
}

/** Pure Mulberry32 PRNG domain-separated to the `'pattern'` stream. */
function createPatternRng(seed: number): () => number {
  let x = ((Math.trunc(seed) >>> 0) ^ 0x9e3779b9 ^ 0x70617474) >>> 0; // 'patt'
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  let a = (x ^ (x >>> 16)) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Extract a `CoatPatternConfig` cleanly from semantic `CritterParams` + optional recipe pattern seed. */
export function coatPatternConfigFromParams(
  params: CritterParams,
  options?: { seed?: number; markings?: CoatMarkingOverlays },
): CoatPatternConfig {
  return {
    pattern: params['coat.pattern'] ?? 'solid',
    patternScale: clamp(Number.isFinite(params['coat.patternScale']) ? params['coat.patternScale'] : 1.0, 0.4, 2.5),
    patternCoverage: clamp01(Number.isFinite(params['coat.patternCoverage']) ? params['coat.patternCoverage'] : 0.45),
    patternSoftness: clamp01(Number.isFinite(params['coat.patternSoftness']) ? params['coat.patternSoftness'] : 0.35),
    countershading: clamp01(Number.isFinite(params['coat.countershading']) ? params['coat.countershading'] : 0.4),
    seed: Math.trunc(options?.seed ?? 1) >>> 0,
    markings: options?.markings,
  };
}

/**
 * Create a continuous 3D surface-space coat pattern evaluator backed by MIT `coatKit`
 * (`poissonFeatures`, anisotropic `featureDistance`, `distPolyline`, comb flow).
 */
export function createCoatPatternEvaluator(
  surface: CoatPatternSurfaceInput,
  config: CoatPatternConfig,
): CoatPatternEvaluator {
  const { skinPositions, skinNormals, regions, bounds, landmarks, restPose } = surface;
  const skinVerts = Math.floor(skinPositions.length / 3);
  const facingSign: 1 | -1 = restPose?.facing === '-Z' ? -1 : 1;

  const heightM = Math.max(0.15, bounds.heightM);
  const widthM = Math.max(0.1, bounds.widthM);
  const depthM = Math.max(0.15, bounds.depthM);
  const charScale = Math.max(0.25, Math.cbrt(heightM * widthM * depthM));

  const scale = clamp(config.patternScale, 0.4, 2.5);
  const coverage = clamp01(config.patternCoverage);
  const softness = clamp01(config.patternSoftness);
  const countershading = clamp01(config.countershading);
  const seed = Math.trunc(config.seed) >>> 0;
  const rng = createPatternRng(seed);

  const comb = computeSurfaceCombField(skinNormals, regions, skinVerts, facingSign);

  // Derive anatomical anchors for polylines, ventral countershading, and socks
  const getLm = (id: string): Vec3 | null => {
    const pt = landmarks?.[id];
    return pt ? [pt[0], pt[1], pt[2]] : null;
  };
  const pelvisPt = getLm('pelvis') ?? [0, bounds.min[1] + heightM * 0.55, bounds.min[2] + depthM * 0.3];
  const chestPt = getLm('chest') ?? [0, bounds.min[1] + heightM * 0.58, bounds.min[2] + depthM * 0.72];
  const crownPt = getLm('crown') ?? getLm('head') ?? [0, bounds.max[1] - heightM * 0.12, facingSign > 0 ? bounds.max[2] - depthM * 0.15 : bounds.min[2] + depthM * 0.15];
  const snoutPt = getLm('snout_tip') ?? [0, crownPt[1] - heightM * 0.08, crownPt[2] + facingSign * depthM * 0.14];
  const bellyY = getLm('belly')?.[1] ?? bounds.min[1] + heightM * 0.42;
  const backY = getLm('back_mid')?.[1] ?? getLm('withers')?.[1] ?? bounds.max[1] - heightM * 0.12;
  const spineSpanY = Math.max(0.08, backY - bellyY);

  // Build dorsal spine polyline & facial blaze polyline
  const dorsalPoly: Vec3[] = [
    [0, backY, pelvisPt[2]],
    [0, backY, (pelvisPt[2] + chestPt[2]) * 0.5],
    [0, backY, chestPt[2]],
  ];
  const dorsalWidths = [charScale * 0.055, charScale * 0.07, charScale * 0.06];

  const blazePoly: Vec3[] = [
    crownPt,
    [(crownPt[0] + snoutPt[0]) * 0.5, (crownPt[1] + snoutPt[1]) * 0.5, (crownPt[2] + snoutPt[2]) * 0.5],
    snoutPt,
  ];
  const blazeWidths = [charScale * 0.032, charScale * 0.042, charScale * 0.028];

  // Build Poisson-disc surface feature set for feature-driven patterns
  let features: PoissonFeatureSet | null = null;
  if (
    config.pattern === 'spotted' ||
    config.pattern === 'piebald' ||
    config.pattern === 'dappled' ||
    config.pattern === 'brindle'
  ) {
    const invScale = 1 / scale;
    const isPiebald = config.pattern === 'piebald';
    const isDappled = config.pattern === 'dappled';
    const isBrindle = config.pattern === 'brindle';

    const baseR = isPiebald
      ? charScale * 0.145 * invScale * (0.65 + coverage * 0.75)
      : isDappled
        ? charScale * 0.058 * invScale * (0.7 + coverage * 0.65)
        : isBrindle
          ? charScale * 0.032 * invScale * (0.7 + coverage * 0.6)
          : charScale * 0.048 * invScale * (0.65 + coverage * 0.75);

    const spacing = isPiebald
      ? 1.12 - coverage * 0.35
      : isBrindle
        ? 1.35 - coverage * 0.3
        : 1.75 - coverage * 0.68;

    const torsoZMin = Math.min(pelvisPt[2], chestPt[2]);
    const torsoZMax = Math.max(pelvisPt[2], chestPt[2]);

    features = poissonFeatures({
      pos: skinPositions,
      nrm: skinNormals,
      nV: skinVerts,
      rng,
      spacing: Math.max(0.72, spacing),
      gap: charScale * 0.004,
      skip: (v) => {
        const reg = regions[v] as CritterRegionId;
        // Keep tiny ear tips/jaws clean on spotted/dappled unless piebald
        if (!isPiebald && (reg === 10 || reg === 11)) return true;
        if (isDappled) {
          // Concentrate dapples on flanks, rump, and upper torso (skip lower legs & belly)
          const py = skinPositions[v * 3 + 1];
          const pz = skinPositions[v * 3 + 2];
          if (py < bellyY - spineSpanY * 0.12) return true;
          if (pz < torsoZMin - depthM * 0.25 || pz > torsoZMax + depthM * 0.2) return true;
        }
        return false;
      },
      radius: (v) => {
        const reg = regions[v] as CritterRegionId;
        // Smaller spots on head/neck/limbs for natural biological scaling
        if (reg === 1 || reg === 2) return baseR * 0.62;
        if (reg >= 4 && reg <= 7) return baseR * 0.68;
        return baseR;
      },
      extra: (v) => {
        const cx = comb[v * 3];
        const cy = comb[v * 3 + 1];
        const cz = comb[v * 3 + 2];
        if (isBrindle) {
          // Brindle streaks run perpendicular to the comb vector (dorso-ventral bands)
          const nx = skinNormals[v * 3];
          const ny = skinNormals[v * 3 + 1];
          const nz = skinNormals[v * 3 + 2];
          const px = ny * cz - nz * cy;
          const py = nz * cx - nx * cz;
          const pz = nx * cy - ny * cx;
          const pl = Math.hypot(px, py, pz);
          const dir: Vec3 = pl > 1e-6 ? [px / pl, py / pl, pz / pl] : [0, 1, 0];
          return { c: dir, el: 3.4 };
        }
        if (isDappled) {
          return { c: [cx, cy, cz], el: 1.55 };
        }
        if (isPiebald) {
          return { c: [cx, cy, cz], el: 1.35 };
        }
        return { c: [cx, cy, cz], el: 1.15 };
      },
    });
  }

  const edgeWidth = Math.max(charScale * 0.008, charScale * (0.012 + softness * 0.065));
  const noiseFreq = (3.5 * scale) / charScale;
  const socksHeight = clamp01(config.markings?.socks ?? 0);
  const blazeStrength = clamp01(config.markings?.blaze ?? 0);
  const dorsalStrength = clamp01(config.markings?.dorsalStripe ?? 0);

  // Sock upper cut height (above ground min Y up to ~36% of body height)
  const sockCutY = bounds.min[1] + heightM * (0.14 + socksHeight * 0.24);

  function evalCountershading(p: Vec3, n: Vec3, region: number): number {
    if (countershading <= 1e-4) return 0;
    // Ventral facing (n.y < 0) + lower half of torso + underside of muzzle/jaw
    const downFactor = smoothstep(0.28, -0.58, n[1]);
    const heightFactor = smoothstep(bellyY + spineSpanY * 0.55, bellyY - spineSpanY * 0.1, p[1]);
    let mask = downFactor * 0.65 + heightFactor * 0.55;
    if (region === 11) {
      // Muzzle/jaw underside lightens softly
      mask = Math.max(mask, 0.72);
    } else if (region === 1) {
      const dSnout = Math.hypot(p[0] - snoutPt[0], p[1] - snoutPt[1], p[2] - snoutPt[2]);
      const muzzleMask = 1 - smoothstep(charScale * 0.06, charScale * 0.18, dSnout);
      mask = Math.max(mask, muzzleMask * 0.65);
    }
    return clamp01(mask * countershading);
  }

  function sample(p: Vec3, n: Vec3, region: number): CoatMaskSample {
    const wob = 1 + organicNoise3(p[0] * noiseFreq, p[1] * noiseFreq, p[2] * noiseFreq, seed) * 0.24;
    let secondaryMask = evalCountershading(p, n, region);
    let markingMask = 0;
    let patternSdf = 1.0;

    switch (config.pattern) {
      case 'solid': {
        patternSdf = 1.0;
        break;
      }
      case 'countershaded': {
        // Emphasized countershading using belly/muzzle lift even if countershading slider is modest
        const effCs = Math.max(countershading, 0.35 + coverage * 0.55);
        const downFactor = smoothstep(0.32, -0.55, n[1]);
        const heightFactor = smoothstep(bellyY + spineSpanY * 0.6, bellyY - spineSpanY * 0.08, p[1]);
        secondaryMask = Math.max(secondaryMask, clamp01((downFactor * 0.6 + heightFactor * 0.6) * effCs));
        patternSdf = (p[1] - bellyY) / spineSpanY;
        break;
      }
      case 'bicolor': {
        // Bold dorsal/ventral split with gentle organic wave
        const splitY = bellyY + (coverage - 0.5) * spineSpanY * 0.9;
        const wave = organicNoise3(p[0] * noiseFreq * 0.6, p[1] * noiseFreq * 0.6, p[2] * noiseFreq * 0.6, seed + 17) * charScale * 0.04;
        const sd = p[1] - (splitY + wave);
        patternSdf = sd;
        // Below splitY takes secondary coat color
        secondaryMask = Math.max(secondaryMask, 1 - smoothstep(-edgeWidth, edgeWidth, sd));
        break;
      }
      case 'spotted':
      case 'piebald':
      case 'brindle': {
        if (features && features.spots.length > 0) {
          const [sd] = featureDistance(features, p, n, wob);
          patternSdf = sd;
          markingMask = 1 - smoothstep(-edgeWidth, edgeWidth, sd);
        }
        break;
      }
      case 'dappled': {
        if (features && features.spots.length > 0) {
          const [sd, spot] = featureDistance(features, p, n, wob);
          patternSdf = sd;
          // Dapples show a soft pale center or lacy ring contrast
          const fill = 1 - smoothstep(-edgeWidth, edgeWidth, sd);
          const ringBoost = spot ? smoothstep(-spot.r * 0.85, -spot.r * 0.25, sd) : 1;
          markingMask = clamp01(fill * (0.55 + 0.45 * ringBoost));
        }
        break;
      }
      case 'striped': {
        // Longitudinal zebra/tiger bands perpendicular to torso axis + organic warp
        const stripePeriod = Math.max(0.05, (charScale * 0.14) / scale);
        const warp =
          organicNoise3(p[0] * noiseFreq * 0.8, p[1] * noiseFreq * 0.8, p[2] * noiseFreq * 0.8, seed + 31) *
          stripePeriod *
          0.35;
        // On legs (regions 4..7) stripes wrap horizontally around Y; on body they run across Z
        const coord = region >= 4 && region <= 7 ? p[1] + warp : p[2] + warp;
        const phase = Math.cos((coord * Math.PI * 2) / stripePeriod);
        const threshold = 1 - coverage * 1.85; // higher coverage -> wider stripes
        const sd = (threshold - phase) * (stripePeriod * 0.25);
        patternSdf = sd;
        markingMask = 1 - smoothstep(-edgeWidth * 0.7, edgeWidth * 0.7, sd);
        // Soften stripes on extreme underside belly
        if (n[1] < -0.55) {
          markingMask *= 1 - smoothstep(-0.55, -0.85, n[1]) * 0.7;
        }
        break;
      }
    }

    // Optional composable marking overlays:
    // 1. Facial blaze (forehead -> snout polyline)
    if (blazeStrength > 1e-4 && (region === 1 || region === 11 || region === 2)) {
      const bSd = distPolyline(p, blazePoly, blazeWidths);
      if (bSd < edgeWidth * 2) {
        const bMask = (1 - smoothstep(-edgeWidth * 0.6, edgeWidth * 0.6, bSd)) * blazeStrength;
        secondaryMask = Math.max(secondaryMask, bMask);
        if (bSd < patternSdf) patternSdf = bSd;
      }
    }

    // 2. Dorsal spine stripe (pelvis -> chest polyline)
    if (dorsalStrength > 1e-4 && n[1] > 0.2 && (region === 0 || region === 2 || region === 3)) {
      const dSd = distPolyline(p, dorsalPoly, dorsalWidths);
      if (dSd < edgeWidth * 2) {
        const dMask = (1 - smoothstep(-edgeWidth * 0.6, edgeWidth * 0.6, dSd)) * dorsalStrength;
        markingMask = Math.max(markingMask, dMask);
        if (dSd < patternSdf) patternSdf = dSd;
      }
    }

    // 3. Lower-limb socks (regions 4..7 below knee/hock)
    if (socksHeight > 1e-4 && region >= 4 && region <= 7) {
      const sockWave = organicNoise3(p[0] * noiseFreq, p[1] * noiseFreq, p[2] * noiseFreq, seed + 53) * charScale * 0.018;
      const sockMask = 1 - smoothstep(sockCutY - edgeWidth + sockWave, sockCutY + edgeWidth + sockWave, p[1]);
      secondaryMask = Math.max(secondaryMask, sockMask);
    }

    return {
      secondaryMask: clamp01(secondaryMask),
      markingMask: clamp01(markingMask),
      patternSdf,
    };
  }

  return {
    config,
    featureCount: features ? features.spots.length : 0,
    sample,
  };
}

/**
 * Evaluate per-skin-vertex pattern masks (`secondaryMask`, `markingMask`, `patternSdf`) with
 * optional mesh-graph Laplacian smoothing (`smoothField`) for fast TS editor preview or
 * opt-in `procedural-coat-v1` vertex attribute packing.
 */
export function evaluateCritterPatternMasks(
  surface: CoatPatternSurfaceInput,
  config: CoatPatternConfig,
  options?: { smoothIters?: number },
): EvaluatedCritterPatternMasks {
  const evaluator = createCoatPatternEvaluator(surface, config);
  const skinVerts = Math.floor(surface.skinPositions.length / 3);
  const secondaryMask = new Float32Array(skinVerts);
  const markingMask = new Float32Array(skinVerts);
  const patternSdf = new Float32Array(skinVerts);

  for (let v = 0; v < skinVerts; v++) {
    const p: Vec3 = [
      surface.skinPositions[v * 3],
      surface.skinPositions[v * 3 + 1],
      surface.skinPositions[v * 3 + 2],
    ];
    const n: Vec3 = [
      surface.skinNormals[v * 3],
      surface.skinNormals[v * 3 + 1],
      surface.skinNormals[v * 3 + 2],
    ];
    const res = evaluator.sample(p, n, surface.regions[v] ?? 0);
    secondaryMask[v] = res.secondaryMask;
    markingMask[v] = res.markingMask;
    patternSdf[v] = res.patternSdf;
  }

  const smoothIters =
    options?.smoothIters ??
    (config.pattern === 'piebald' ? 2 : config.patternSoftness > 0.65 ? 1 : 0);
  if (smoothIters > 0 && surface.skinTri.length >= 3) {
    const neighbors = buildVertexNeighbors(skinVerts, surface.skinTri);
    smoothField(secondaryMask, neighbors, smoothIters);
    smoothField(markingMask, neighbors, smoothIters);
  }

  return {
    skinVerts,
    config,
    featureCount: evaluator.featureCount,
    secondaryMask,
    markingMask,
    patternSdf,
  };
}
