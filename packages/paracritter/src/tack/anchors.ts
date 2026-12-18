/**
 * Default landmark-derived tack, rider, and cart attachment anchor synthesis
 * (`packages/paracritter-data/rig-contract.json` `attachmentSlots`).
 *
 * All anchors are expressed as reference-space landmark formulas
 * (`{ bone, formula: { from, to?, t?, offset? } }`) evaluated BEFORE spatial proportion
 * warps and then transformed cleanly through `warp.js` + grounding before re-projecting
 * into parent bone local coordinates.
 */
import type { Vector3Tuple } from 'three';
import type {
  CritterAnchorSpec,
  CritterBoundsSummary,
  CritterFittedBone,
  SpeciesRestPoseInfo,
} from '../kernel/types.js';
import { getContractRiderAnchors, getContractTackSlots } from '../pack/contract-data.js';
import { CANONICAL_TACK_SLOTS, type CanonicalTackSlotId } from './types.js';

export interface SynthesizeDefaultAnchorsInput {
  family: string;
  bones: readonly CritterFittedBone[];
  landmarks: Readonly<Record<string, Vector3Tuple>>;
  skinPositions: Float32Array;
  skinVerts: number;
  bounds: CritterBoundsSummary;
  restPose: SpeciesRestPoseInfo;
  boneMap?: Readonly<Record<string, string>>;
  explicitAnchors?: Readonly<Record<string, CritterAnchorSpec>>;
  /** Optional species-level list of explicitly unsupported tack slots. */
  disabledTackSlots?: readonly string[];
}

export interface SynthesizedTackCapabilities {
  /** Merged default + explicit anchor specs ready for `resolveCritterAnchors()`. */
  anchorSpecs: Record<string, CritterAnchorSpec>;
  /** Canonical tack slots supported by this species' bones & anchors. */
  supportedTackSlots: Set<string>;
  /** Canonical tack slots unsupported on this species with actionable reasons. */
  unsupportedTackSlots: Record<string, string>;
  /** Canonical rider/cart anchors supported by this species. */
  supportedRiderAnchors: Set<string>;
}

const r4 = (v: number): number => {
  const n = Math.round(v * 10000) / 10000;
  return Object.is(n, -0) ? 0 : n;
};

/** Resolve a canonical bone expression like `'mid_spine | chest'` onto an actual bone name present in `bones`. */
export function resolveSlotBoneExpression(
  slotExpr: string,
  actualBoneNames: ReadonlySet<string>,
  canonToSrc: ReadonlyMap<string, string>,
): string | null {
  const resolveOne = (canon: string): string | null => {
    if (actualBoneNames.has(canon)) return canon;
    const mapped = canonToSrc.get(canon);
    if (mapped && actualBoneNames.has(mapped)) return mapped;
    return null;
  };

  // Collect canonical spine chain bones in order
  const spineEntries: Array<{ canon: string; actual: string }> = [];
  for (const name of actualBoneNames) {
    if (/^spine_\d{2}$/.test(name)) {
      spineEntries.push({ canon: name, actual: name });
    }
  }
  for (const [canon, src] of canonToSrc.entries()) {
    if (/^spine_\d{2}$/.test(canon) && actualBoneNames.has(src)) {
      if (!spineEntries.some((e) => e.canon === canon)) {
        spineEntries.push({ canon, actual: src });
      }
    }
  }
  spineEntries.sort((a, b) => a.canon.localeCompare(b.canon));
  const midSpine =
    spineEntries.length > 0 ? spineEntries[Math.floor((spineEntries.length - 1) / 2)].actual : null;

  for (const part of slotExpr.split('|')) {
    const token = part.trim();
    if (!token) continue;
    if (token === 'mid_spine') {
      if (midSpine) return midSpine;
      continue;
    }
    const found = resolveOne(token);
    if (found) return found;
  }
  return null;
}

/** Measure lateral half-width (metres) of the mesh surface within a longitudinal slab around `targetZ`. */
function measureHalfWidthNear(
  positions: Float32Array,
  skinVerts: number,
  targetZ: number,
  halfBandZ: number,
  minY: number,
  maxY: number,
  fallback: number,
): number {
  let maxAbsX = 0;
  let found = false;
  for (let i = 0; i < skinVerts; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (Math.abs(z - targetZ) > halfBandZ) continue;
    if (y < minY || y > maxY) continue;
    const ax = Math.abs(x);
    if (ax > maxAbsX) {
      maxAbsX = ax;
      found = true;
    }
  }
  return found && maxAbsX > 0.01 ? maxAbsX : fallback;
}

/**
 * Synthesize canonical landmark-derived tack, rider, and cart anchors plus guarded
 * `supportedTackSlots` / `unsupportedTackSlots` capability tables for any `SpeciesPack`.
 */
export function synthesizeDefaultTackAndRiderAnchors(
  input: SynthesizeDefaultAnchorsInput,
): SynthesizedTackCapabilities {
  const {
    bones,
    landmarks,
    skinPositions,
    skinVerts,
    bounds,
    restPose,
    boneMap,
    explicitAnchors,
    disabledTackSlots,
  } = input;

  const actualBoneNames = new Set<string>(bones.map((b) => b.name));
  const canonToSrc = new Map<string, string>();
  if (boneMap) {
    for (const [src, canon] of Object.entries(boneMap)) {
      if (actualBoneNames.has(src) && !canonToSrc.has(canon)) {
        canonToSrc.set(canon, src);
      }
    }
  }

  const resolveActualBone = (boneOrCanon: string): string | null => {
    if (actualBoneNames.has(boneOrCanon)) return boneOrCanon;
    const mapped = canonToSrc.get(boneOrCanon);
    if (mapped && actualBoneNames.has(mapped)) return mapped;
    return null;
  };

  const canResolveFormulaPoint = (key: string): boolean => {
    return Boolean(landmarks[key]) || resolveActualBone(key) !== null;
  };

  /** Validate that an explicit or synthesized anchor spec will actually resolve (R11911-3). */
  const validateAnchorSpec = (spec: CritterAnchorSpec): { ok: true; bone: string } | { ok: false; reason: string } => {
    const actualBone = resolveActualBone(spec.bone);
    if (!actualBone) {
      return { ok: false, reason: `anchor bone "${spec.bone}" is absent on this species` };
    }
    if (spec.formula) {
      if (!canResolveFormulaPoint(spec.formula.from)) {
        return {
          ok: false,
          reason: `anchor formula references absent landmark/bone "${spec.formula.from}"`,
        };
      }
      if (spec.formula.to && !canResolveFormulaPoint(spec.formula.to)) {
        return {
          ok: false,
          reason: `anchor formula references absent landmark/bone "${spec.formula.to}"`,
        };
      }
    }
    return { ok: true, bone: actualBone };
  };

  const disabledSet = new Set((disabledTackSlots ?? []).map((s) => s.trim().toLowerCase()));
  const facingSign = restPose.facing === '-Z' ? -1 : 1;
  const leftSign = facingSign;

  const H = Math.max(bounds.heightM, 0.1);
  const L = Math.max(bounds.depthM, 0.1);
  const W = Math.max(bounds.widthM, 0.05);

  const pelvis = landmarks.pelvis ?? [0, H * 0.55, -facingSign * L * 0.18];
  const chest = landmarks.chest ?? [0, H * 0.62, facingSign * L * 0.16];
  const backMid = landmarks.back_mid ?? [0, H * 0.72, 0];
  const belly = landmarks.belly ?? [0, H * 0.44, 0];
  const head = landmarks.head ?? [0, H * 0.8, facingSign * L * 0.34];
  const snout = landmarks.snout_tip ?? [0, H * 0.76, facingSign * L * 0.48];
  const jaw = landmarks.jaw ?? [head[0], head[1] - H * 0.04, head[2] + facingSign * L * 0.05];

  const spineSpan = Math.max(0.08, Math.abs(chest[2] - pelvis[2]));
  const headSpan = Math.max(
    0.05,
    Math.hypot(snout[0] - head[0], snout[1] - head[1], snout[2] - head[2]),
  );
  const trunkBand = Math.max(0.06, spineSpan * 0.3);
  const trunkHalfW = measureHalfWidthNear(
    skinPositions,
    skinVerts,
    backMid[2],
    trunkBand,
    belly[1] - 0.02,
    backMid[1] + 0.05,
    W * 0.38,
  );
  const chestHalfW = measureHalfWidthNear(
    skinPositions,
    skinVerts,
    chest[2],
    trunkBand,
    belly[1] - 0.02,
    backMid[1] + 0.08,
    trunkHalfW,
  );
  const headHalfW = measureHalfWidthNear(
    skinPositions,
    skinVerts,
    (jaw[2] + snout[2]) * 0.5,
    Math.max(0.04, headSpan * 0.35),
    Math.min(jaw[1], snout[1]) - headSpan * 0.25,
    Math.max(head[1], snout[1]) + headSpan * 0.35,
    Math.min(W * 0.22, headSpan * 0.26),
  );

  const contractTackSlots = getContractTackSlots();
  const contractRiderAnchors = getContractRiderAnchors();

  const anchorSpecs: Record<string, CritterAnchorSpec> = {};
  const supportedTackSlots = new Set<string>();
  const unsupportedTackSlots: Record<string, string> = {};
  const supportedRiderAnchors = new Set<string>();

  // 1. Resolve canonical tack slots with landmark-derived default formulas (explicit pack.anchors take precedence)
  const hasNeckBone =
    actualBoneNames.has('neck_01') || canonToSrc.has('neck_01');
  const defaultTackFormulas: Record<CanonicalTackSlotId, CritterAnchorSpec['formula']> = {
    saddle: { from: 'back_mid', to: 'withers', t: 0.22, offset: [0, 0, 0] },
    saddlebags: { from: 'back_mid', to: 'pelvis', t: 0.45, offset: [0, 0, 0] },
    collar: hasNeckBone
      ? { from: 'neck', to: 'head', t: 0.18, offset: [0, 0, 0] }
      : { from: 'chest', to: 'head', t: 0.35, offset: [0, 0, 0] },
    bridle: { from: 'head', to: 'snout_tip', t: 0.45, offset: [0, 0, 0] },
    horns: { from: 'crown', offset: [0, 0, r4(-facingSign * headSpan * 0.08)] },
    mane_crest: { from: 'withers', to: 'crown', t: 0.45, offset: [0, 0, 0] },
    barding: { from: 'chest', to: 'withers', t: 0.35, offset: [0, 0, r4(facingSign * spineSpan * 0.16)] },
    harness: { from: 'chest', offset: [0, 0, r4(facingSign * spineSpan * 0.2)] },
  };

  const canonicalSlotSet = new Set<string>(CANONICAL_TACK_SLOTS);
  for (const slotId of CANONICAL_TACK_SLOTS) {
    if (disabledSet.has(slotId)) {
      unsupportedTackSlots[slotId] = `slot "${slotId}" explicitly disabled by species pack`;
      continue;
    }
    const explicit = explicitAnchors?.[slotId];
    if (explicit) {
      const check = validateAnchorSpec(explicit);
      if (check.ok) {
        anchorSpecs[slotId] = { ...explicit, bone: check.bone };
        supportedTackSlots.add(slotId);
      } else {
        unsupportedTackSlots[slotId] = `explicit ${check.reason}`;
      }
      continue;
    }

    const contractDef = contractTackSlots[slotId];
    const expr = contractDef?.defaultBoneSlot ?? 'chest';
    const bone = resolveSlotBoneExpression(expr, actualBoneNames, canonToSrc);
    if (!bone) {
      unsupportedTackSlots[slotId] = `missing required contract bone (${expr})`;
      continue;
    }

    const candidateSpec: CritterAnchorSpec = {
      bone,
      formula: defaultTackFormulas[slotId],
    };
    const check = validateAnchorSpec(candidateSpec);
    if (!check.ok) {
      unsupportedTackSlots[slotId] = check.reason;
      continue;
    }

    anchorSpecs[slotId] = candidateSpec;
    supportedTackSlots.add(slotId);
  }

  // 2. Resolve canonical rider & cart attachment anchors
  const saddleBone = resolveSlotBoneExpression(
    contractRiderAnchors.rider_seat?.defaultBoneSlot ?? 'mid_spine | chest',
    actualBoneNames,
    canonToSrc,
  );
  const chestBone = resolveSlotBoneExpression(
    contractRiderAnchors.cart_shaft_l?.defaultBoneSlot ?? 'chest',
    actualBoneNames,
    canonToSrc,
  );
  const headBone = resolveSlotBoneExpression(
    contractRiderAnchors.bit_l?.defaultBoneSlot ?? 'head',
    actualBoneNames,
    canonToSrc,
  );

  const bitOffsetX = r4(Math.max(0.025, Math.min(headHalfW * 0.92, headSpan * 0.32)));
  const reinApartX = r4(Math.max(0.055, Math.min(0.11, trunkHalfW * 0.32)));
  const reinAheadZ = r4(Math.max(0.16, Math.min(0.42, spineSpan * 0.45)));
  const reinRiseY = r4(Math.max(0.14, Math.min(0.36, H * 0.16)));
  const stirrupOffsetX = r4(trunkHalfW + Math.max(0.04, trunkHalfW * 0.16));
  const shaftOffsetX = r4(chestHalfW + Math.max(0.05, chestHalfW * 0.22));

  const defaultRiderSpecs: Record<string, CritterAnchorSpec | null> = {
    rider_seat: saddleBone
      ? {
          bone: saddleBone,
          formula: { from: 'back_mid', to: 'withers', t: 0.22, offset: [0, r4(Math.max(0.025, H * 0.025)), 0] },
        }
      : null,
    stirrup_l: saddleBone
      ? {
          bone: saddleBone,
          formula: {
            from: 'back_mid',
            to: 'belly',
            t: 0.72,
            offset: [r4(leftSign * stirrupOffsetX), r4(-Math.max(0.015, H * 0.012)), r4(facingSign * spineSpan * 0.05)],
          },
        }
      : null,
    stirrup_r: saddleBone
      ? {
          bone: saddleBone,
          formula: {
            from: 'back_mid',
            to: 'belly',
            t: 0.72,
            offset: [r4(-leftSign * stirrupOffsetX), r4(-Math.max(0.015, H * 0.012)), r4(facingSign * spineSpan * 0.05)],
          },
        }
      : null,
    bit_l: headBone
      ? {
          bone: headBone,
          formula: { from: 'jaw', to: 'snout_tip', t: 0.76, offset: [r4(leftSign * bitOffsetX), 0, 0] },
        }
      : null,
    bit_r: headBone
      ? {
          bone: headBone,
          formula: { from: 'jaw', to: 'snout_tip', t: 0.76, offset: [r4(-leftSign * bitOffsetX), 0, 0] },
        }
      : null,
    rein_hand_l: saddleBone
      ? {
          bone: saddleBone,
          formula: {
            from: 'back_mid',
            to: 'withers',
            t: 0.22,
            offset: [r4(leftSign * reinApartX), reinRiseY, r4(facingSign * reinAheadZ)],
          },
        }
      : null,
    rein_hand_r: saddleBone
      ? {
          bone: saddleBone,
          formula: {
            from: 'back_mid',
            to: 'withers',
            t: 0.22,
            offset: [r4(-leftSign * reinApartX), reinRiseY, r4(facingSign * reinAheadZ)],
          },
        }
      : null,
    cart_shaft_l: chestBone
      ? {
          bone: chestBone,
          formula: {
            from: 'chest',
            offset: [r4(leftSign * shaftOffsetX), r4(-H * 0.04), r4(-facingSign * spineSpan * 0.1)],
          },
        }
      : null,
    cart_shaft_r: chestBone
      ? {
          bone: chestBone,
          formula: {
            from: 'chest',
            offset: [r4(-leftSign * shaftOffsetX), r4(-H * 0.04), r4(-facingSign * spineSpan * 0.1)],
          },
        }
      : null,
    mouth_hold: headBone
      ? {
          bone: headBone,
          formula: { from: 'jaw_tip', to: 'snout_tip', t: 0.5, offset: [0, 0, r4(facingSign * 0.02)] },
        }
      : null,
    back_carry: saddleBone
      ? {
          bone: saddleBone,
          formula: { from: 'back_mid', offset: [0, r4(Math.max(0.015, H * 0.015)), 0] },
        }
      : null,
  };

  for (const [anchorId, defaultSpec] of Object.entries(defaultRiderSpecs)) {
    const explicit = explicitAnchors?.[anchorId];
    if (explicit) {
      const check = validateAnchorSpec(explicit);
      if (check.ok) {
        anchorSpecs[anchorId] = { ...explicit, bone: check.bone };
        supportedRiderAnchors.add(anchorId);
      }
      continue;
    }
    if (defaultSpec) {
      const check = validateAnchorSpec(defaultSpec);
      if (check.ok) {
        anchorSpecs[anchorId] = { ...defaultSpec, bone: check.bone };
        supportedRiderAnchors.add(anchorId);
      }
    }
  }

  // 3. Preserve any extra custom non-canonical anchors declared on the SpeciesPack
  //    (never resurrecting disabled or unresolved canonical tack slots — R11911-3)
  if (explicitAnchors) {
    for (const [anchorId, spec] of Object.entries(explicitAnchors)) {
      if (anchorSpecs[anchorId]) continue;
      if (canonicalSlotSet.has(anchorId) || disabledSet.has(anchorId.trim().toLowerCase())) continue;
      if (anchorId in defaultRiderSpecs) continue;
      const check = validateAnchorSpec(spec);
      if (check.ok) {
        anchorSpecs[anchorId] = { ...spec, bone: check.bone };
        supportedTackSlots.add(anchorId);
      }
    }
  }

  return {
    anchorSpecs,
    supportedTackSlots,
    unsupportedTackSlots,
    supportedRiderAnchors,
  };
}
