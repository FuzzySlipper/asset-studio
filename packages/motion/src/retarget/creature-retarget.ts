/**
 * Chain-based non-humanoid animation retargeter for Paracritter (`creature-v1`).
 *
 * Import adapter path for external/imported creature clips (Mesh2Motion CC0 fox/horse/dragon,
 * video-captured strides, hand-authored GLBs) targeting any conformant `creature-v1` skeleton:
 * 1. Detects source convention against `@asset-studio/paracritter-data/bone-maps.json` (or identity
 *    when source is already `creature-v1`).
 * 2. Normalizes source axes/scale/grounding (`+Y` up, `+Z` forward, `+X` left, metres, `|z_mid| <= 5 mm`).
 * 3. Maps by contract slot & chain, resampling declared-length chains (`spine`, `neck`, `tail`,
 *    `ear_l`, `ear_r`, `body`, `trunk`, `tongue`) smoothly via arc-length world-delta SLERP
 *    when source and target have different segment counts.
 * 4. Re-plants feet during stance intervals using the exact 2-bone `runtimeIk` chains and
 *    `poleDirection` declared in the rig contract (handling cyclic loop-seam wrap-around!),
 *    and reports scale-normalized foot slide BEFORE and AFTER re-planting.
 */
import {
  AnimationClip,
  AnimationMixer,
  Bone,
  Group,
  LoopOnce,
  Matrix4,
  type Object3D,
  PropertyBinding,
  Quaternion,
  QuaternionKeyframeTrack,
  Skeleton,
  Vector3,
  VectorKeyframeTrack,
} from 'three';
import {
  expandChainBones,
  type FootStyleId,
  PARACRITTER_BONE_MAPS,
  type ResolvedLegIk,
  resolveCreatureProfileForBones,
  resolveLegRuntimeIk,
  resolveRigProfile,
  type RigProfileDefinition,
} from '../authoring/rig-registry.js';
import { ensureQuaternionContinuity } from '../authoring/mixamo-rig.js';
import {
  classifyCreatureRootTranslation,
  measureCreatureBodyScaleM,
} from '../authoring/creature-audit.js';

export interface CreatureRetargetFootSlideSummary {
  slideMaxPctS: number;
  slideMeanPctS: number;
  slideFreeSpeedMps: number;
  stanceCount: number;
}

export interface CreatureChainResamplingInfo {
  chain: string;
  sourceCount: number;
  targetCount: number;
}

export interface CreatureBoneMapOverride {
  id?: string;
  targetFamily?: string;
  footStyle?: FootStyleId;
  facingOffsetDeg?: number;
  boneMap: Record<string, string>;
  chainRules?: Array<{ sourcePattern: string; targetPattern: string; indexOffset?: number }>;
}

export interface CreatureRetargetOptions {
  /** Target creature profile ID (`quad-v1`, `avian-v1`, `creature-v1`, etc.). Default `'quad-v1'`. */
  targetRig?: string;
  /** Optional explicit target conformant `creature-v1` skeleton (otherwise synthesized from mapped source). */
  targetSkeleton?: Skeleton;
  /** Optional explicit source convention key (`mesh2motion/fox`, `mesh2motion/horse`, `creature-v1`, etc.). */
  sourceConvention?: string;
  /** Optional custom bone-map adapter override (used by `--bone-map` and `paracritter adopt/convert`). */
  boneMapOverride?: CreatureBoneMapOverride;
  /** Optional foot-style override (`digitigrade` | `unguligrade` | `plantigrade` | `graviportal`). */
  footStyle?: FootStyleId;
  /** Sampling FPS for retargeted keyframes (default 30). */
  fps?: number;
  /** Enable 2-bone contract leg IK foot re-planting (default `true` for grounded `plantsFeet` clips). */
  replantFeet?: boolean;
  /** Explicit override for whether this clip plants feet during stance. */
  plantsFeet?: boolean;
  /** Explicit override for whether the clip loops seamlessly (auto-inferred from name if omitted). */
  loop?: boolean;
  /** Optional explicit ground speed (m/s) for in-place foot re-planting; auto-estimated if omitted. */
  clipSpeedMps?: number;
  /** Optional output clip name override (default: `sourceClip.name`). */
  clipName?: string;
}

export interface CreatureRetargetResult {
  clip: AnimationClip;
  targetRoot: Group;
  targetSkeleton: Skeleton;
  targetProfileId: string;
  sourceConvention: string;
  footStyle: FootStyleId;
  mappedBoneCount: number;
  unmappedSourceBones: string[];
  chainResamplings: CreatureChainResamplingInfo[];
  footSlideBefore: CreatureRetargetFootSlideSummary;
  footSlideAfter: CreatureRetargetFootSlideSummary;
  replanted: boolean;
}

export interface ConventionMatch {
  key: string;
  targetFamily: string;
  footStyle: FootStyleId;
  facingOffsetDeg: number;
  /** Source bone name -> canonical `creature-v1` bone name. */
  srcToCanon: Map<string, string>;
  /** Canonical `creature-v1` bone name -> source bone name. */
  canonToSrc: Map<string, string>;
}

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r3 = (n: number): number => Math.round(n * 1000) / 1000;

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

function inferPlantsFeet(clipName: string, override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  if (/sit|lie|lay|sleep|die|death|jump|swim|flap|glide|takeoff|land|fall|flip|play[-_ ]?bow|rear|hover/i.test(clipName)) {
    return false;
  }
  return true;
}

function inferLoops(clipName: string, override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  return /loop|idle|walk|run|trot|canter|gallop|sneak|stalk|swim|slither|flap|glide/i.test(clipName);
}

function inferIsLocomotion(clipName: string): boolean {
  return /walk|trot|canter|gallop|run|sneak|stalk|crawl|stride|slither|limp|hobble|drag|scuttle/i.test(clipName);
}

function resolveChainRuleTarget(
  targetPattern: string,
  m: RegExpMatchArray,
  indexOffset = 0,
): string | null {
  const captures = m.slice(1);
  let sideChar: string | null = null;
  for (let i = captures.length - 1; i >= 0; i--) {
    if (captures[i] && /^[lr]$/i.test(captures[i])) {
      sideChar = captures[i].toLowerCase();
      break;
    }
  }
  const numCaptures: number[] = [];
  const letterCaptures: string[] = [];
  const wordCaptures: string[] = [];
  for (const c of captures) {
    if (!c) continue;
    if (/^\d+$/.test(c)) {
      numCaptures.push(parseInt(c, 10));
    } else if (/^[a-z]$/i.test(c) && !/^[lr]$/i.test(c)) {
      letterCaptures.push(c.toLowerCase());
    } else if (/^[a-z]+$/i.test(c) && c.length > 1) {
      wordCaptures.push(c.toLowerCase());
    }
  }

  let numCursor = 0;
  let letterCursor = 0;
  let failed = false;

  const partAliasMap: Record<string, string> = {
    thigh: 'thigh',
    shin: 'shin',
    foot: 'paw',
    arm: 'upper',
    forearm: 'fore',
    pad: 'paw',
    coxa: 'coxa',
    troch: 'trochanter',
    femur: 'femur',
    patella: 'patella',
    tibia: 'tibia',
    meta: 'metatarsus',
    tarsus: 'tarsus',
  };

  const replaced = targetPattern.replace(/\{([^}]+)\}/g, (_whole, token: string) => {
    const t = token.trim();
    if (t === 's' || t === 'l|r') {
      if (!sideChar) {
        failed = true;
        return '';
      }
      return sideChar;
    }
    if (t.startsWith('ord(')) {
      const ch = letterCaptures[letterCursor++] ?? captures[0]?.toLowerCase();
      if (!ch || !/^[a-z]$/.test(ch)) {
        failed = true;
        return '';
      }
      return String(ch.charCodeAt(0) - 96 + indexOffset);
    }
    if (/^\d+\.\./.test(t)) {
      const raw = numCaptures[numCursor++];
      if (raw === undefined || !Number.isFinite(raw)) {
        failed = true;
        return '';
      }
      return String(raw + indexOffset).padStart(2, '0');
    }
    const arith = t.match(/^[a-z]+([+-]\d+)$/i);
    if (arith) {
      const raw = numCaptures[numCursor++];
      if (raw === undefined || !Number.isFinite(raw)) {
        failed = true;
        return '';
      }
      return String(raw + parseInt(arith[1], 10));
    }
    if (/^[a-z]$/i.test(t)) {
      const raw = numCaptures[numCursor++];
      if (raw === undefined || !Number.isFinite(raw)) {
        failed = true;
        return '';
      }
      return String(raw + indexOffset);
    }
    if (t.includes('|')) {
      const opts = t.split('|').map((s) => s.trim().toLowerCase());
      const word = wordCaptures[0];
      if (word) {
        const mapped = partAliasMap[word] ?? word;
        if (opts.includes(mapped)) return mapped;
      }
      const ch = letterCaptures[letterCursor++];
      if (ch && opts.every((o) => /^\d+$/.test(o))) {
        const idx = ch.charCodeAt(0) - 97;
        if (idx >= 0 && idx < opts.length) return opts[idx];
      }
      failed = true;
      return '';
    }
    failed = true;
    return '';
  });

  if (failed || !replaced || replaced.includes('{') || replaced.includes('}')) {
    return null;
  }
  return replaced;
}

/**
 * Matches a source skeleton's bone names against `@asset-studio/paracritter-data/bone-maps.json`
 * (or detects native `creature-v1` conformance directly).
 */
export function detectSourceCreatureConvention(
  sourceBones: readonly Bone[],
  explicitKey?: string,
  boneMapOverride?: CreatureBoneMapOverride,
): ConventionMatch {
  const srcNameSet = new Set(sourceBones.map((b) => b.name));
  const srcLowerToExact = new Map<string, string>();
  const srcSanLowerToExact = new Map<string, string>();
  for (const b of sourceBones) {
    srcLowerToExact.set(b.name.toLowerCase(), b.name);
    const san = PropertyBinding.sanitizeNodeName(b.name).toLowerCase();
    if (!srcSanLowerToExact.has(san)) srcSanLowerToExact.set(san, b.name);
  }
  const resolveSrcBone = (rawKey: string): string | undefined => {
    if (srcNameSet.has(rawKey)) return rawKey;
    const low = srcLowerToExact.get(rawKey.toLowerCase());
    if (low) return low;
    const sanLow = PropertyBinding.sanitizeNodeName(rawKey).toLowerCase();
    return srcSanLowerToExact.get(sanLow);
  };

  if (boneMapOverride) {
    const srcToCanon = new Map<string, string>();
    const canonToSrc = new Map<string, string>();
    for (const [srcName, canonName] of Object.entries(boneMapOverride.boneMap)) {
      const exact = resolveSrcBone(srcName);
      if (exact) {
        srcToCanon.set(exact, canonName);
        if (!canonToSrc.has(canonName)) canonToSrc.set(canonName, exact);
      }
    }
    if (boneMapOverride.chainRules) {
      for (const rule of boneMapOverride.chainRules) {
        const re = new RegExp(rule.sourcePattern, 'i');
        const offset = rule.indexOffset ?? 0;
        for (const b of sourceBones) {
          if (srcToCanon.has(b.name)) continue;
          const m = b.name.match(re);
          if (!m) continue;
          const canonName = resolveChainRuleTarget(rule.targetPattern, m, offset);
          if (!canonName) continue;
          srcToCanon.set(b.name, canonName);
          if (!canonToSrc.has(canonName)) canonToSrc.set(canonName, b.name);
        }
      }
    }
    return {
      key: boneMapOverride.id ?? explicitKey ?? 'custom-bone-map',
      targetFamily: boneMapOverride.targetFamily ?? 'quad-v1',
      footStyle: boneMapOverride.footStyle ?? 'digitigrade',
      facingOffsetDeg: boneMapOverride.facingOffsetDeg ?? 0,
      srcToCanon,
      canonToSrc,
    };
  }

  // Check if source is already native creature-v1 across any of the 7 contract families
  const nativeCreatureMarkers = [
    'pelvis', 'chest', 'front_upperarm_l', 'front_forearm_l', 'front_metacarpus_l', 'hind_thigh_l', 'hind_shin_l',
    'body_01', 'body_02', 'body_03', 'body_04',
    'wing_upper_l', 'wing_fore_l', 'wing_hand_l', 'wing_upper_r', 'wing_fore_r', 'wing_hand_r',
    'abdomen_01', 'leg_01_femur_l', 'leg_01_tibia_l', 'leg_01_tarsus_l',
    'leg_01_thigh_l', 'leg_01_shin_l', 'leg_01_paw_l',
    'hind_thigh_c', 'hind_shin_c',
  ];
  const nativeHits = nativeCreatureMarkers.filter((m) => srcLowerToExact.has(m)).length;

  const conventions = PARACRITTER_BONE_MAPS.conventions as Record<
    string,
    {
      facingOffsetDeg?: number;
      profiles: Record<
        string,
        {
          targetFamily: string;
          footStyle?: { front?: string; hind?: string };
          boneMap: Record<string, string>;
          chainRules?: Array<{ sourcePattern: string; targetPattern: string; indexOffset?: number }>;
        }
      >;
    }
  >;

  let bestScore = -1;
  let bestMatch: ConventionMatch | null = null;

  if (!explicitKey || explicitKey === 'creature-v1') {
    if (nativeHits >= 3 || explicitKey === 'creature-v1') {
      const srcToCanon = new Map<string, string>();
      const canonToSrc = new Map<string, string>();
      for (const b of sourceBones) {
        const low = b.name.toLowerCase();
        srcToCanon.set(b.name, low);
        canonToSrc.set(low, b.name);
      }
      const fam = resolveCreatureProfileForBones('creature-v1', sourceBones.map((b) => b.name)).id;
      const fs: FootStyleId =
        srcLowerToExact.has('front_hoof_l') || srcLowerToExact.has('hind_hoof_l') ? 'unguligrade' : 'digitigrade';
      bestScore = nativeHits * 10;
      bestMatch = {
        key: 'creature-v1',
        targetFamily: fam,
        footStyle: fs,
        facingOffsetDeg: 0,
        srcToCanon,
        canonToSrc,
      };
      if (explicitKey === 'creature-v1') return bestMatch;
    }
  }

  for (const [convId, conv] of Object.entries(conventions)) {
    for (const [profId, prof] of Object.entries(conv.profiles)) {
      const fullKey = `${convId}/${profId}`;
      const dashKey = `${convId}-${profId}`;
      if (explicitKey && explicitKey !== fullKey && explicitKey !== dashKey && explicitKey !== profId) continue;

      const srcToCanon = new Map<string, string>();
      const canonToSrc = new Map<string, string>();
      let hits = 0;

      for (const [srcName, canonName] of Object.entries(prof.boneMap)) {
        const exact = resolveSrcBone(srcName);
        if (exact) {
          srcToCanon.set(exact, canonName);
          if (!canonToSrc.has(canonName)) canonToSrc.set(canonName, exact);
          hits++;
        }
      }

      // Apply chain rules (e.g. `^tail(\d+)$` -> `tail_01..N`, `^leg_([a-d])_1_(l|r)$` -> `leg_01..04_femur_{s}`)
      if (prof.chainRules) {
        for (const rule of prof.chainRules) {
          const re = new RegExp(rule.sourcePattern, 'i');
          const offset = rule.indexOffset ?? 0;
          for (const b of sourceBones) {
            if (srcToCanon.has(b.name)) continue;
            const m = b.name.match(re);
            if (!m) continue;
            const canonName = resolveChainRuleTarget(rule.targetPattern, m, offset);
            if (!canonName) continue;
            srcToCanon.set(b.name, canonName);
            if (!canonToSrc.has(canonName)) canonToSrc.set(canonName, b.name);
            hits++;
          }
        }
      }

      const score = explicitKey ? hits + 1000 : hits;
      if (score > bestScore && hits > 0) {
        bestScore = score;
        const fsRaw = prof.footStyle?.front ?? 'digitigrade';
        const fs: FootStyleId =
          fsRaw === 'unguligrade' || fsRaw === 'plantigrade' || fsRaw === 'graviportal' ? fsRaw : 'digitigrade';
        bestMatch = {
          key: fullKey,
          targetFamily: prof.targetFamily,
          footStyle: fs,
          facingOffsetDeg: conv.facingOffsetDeg ?? 0,
          srcToCanon,
          canonToSrc,
        };
      }
    }
  }

  if (bestMatch) return bestMatch;

  // Fallback identity mapping
  const srcToCanon = new Map<string, string>();
  const canonToSrc = new Map<string, string>();
  for (const b of sourceBones) {
    srcToCanon.set(b.name, b.name);
    canonToSrc.set(b.name, b.name);
  }
  return {
    key: 'custom-identity',
    targetFamily: 'quad-v1',
    footStyle: 'digitigrade',
    facingOffsetDeg: 0,
    srcToCanon,
    canonToSrc,
  };
}

/**
 * Construct canonical `creature-v1` bone world orientation (`+Y` along bone `head -> tail`,
 * `+X` closest to animal left `+X` world, `+Z = (+X) x (+Y)`).
 */
function buildContractBoneWorldQuat(head: Vector3, tail: Vector3): Quaternion {
  const y = tail.clone().sub(head);
  if (y.lengthSq() < 1e-8) {
    return new Quaternion();
  }
  y.normalize();
  const xHint = Math.abs(y.x) < 0.92 ? new Vector3(1, 0, 0) : new Vector3(0, 0, 1);
  const z = new Vector3().crossVectors(xHint, y).normalize();
  const x = new Vector3().crossVectors(y, z).normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z)).normalize();
}

/**
 * Synthesizes a clean, contract-conformant `creature-v1` target skeleton from a mapped source
 * skeleton's world rest joint positions (`+Y` up, `+Z` forward, `+X` left, metres, `root` at
 * `(0, 0, 0)` on `y = 0` under `z_mid` so `|z_mid| <= 5 mm`).
 */
export function buildConformantTargetFromMappedSource(
  sourceSkeleton: Skeleton,
  match: ConventionMatch,
  profile: RigProfileDefinition,
  options: { chainCounts?: Partial<Record<string, number>> } = {},
): { root: Group; skeleton: Skeleton; bones: Bone[]; worldOffset: Vector3; facingRotY: number } {
  const srcTop = findHierarchyTop(sourceSkeleton.bones[0]);
  srcTop.updateMatrixWorld(true);

  const facingRotY = ((match.facingOffsetDeg ?? 0) * Math.PI) / 180;
  const rotQ = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), facingRotY);

  const srcByName = new Map<string, Bone>(sourceSkeleton.bones.map((b) => [b.name, b]));
  const rawPosByCanon = new Map<string, Vector3>();
  const wp = new Vector3();

  for (const [canonName, srcName] of match.canonToSrc.entries()) {
    const sb = srcByName.get(srcName);
    if (!sb) continue;
    sb.getWorldPosition(wp);
    wp.applyQuaternion(rotQ);
    rawPosByCanon.set(canonName, wp.clone());
  }

  // Compute grounding minY and longitudinal z_mid per family contactLayout so conformant root sits at (0,0,0)
  const foreZs: number[] = [];
  const hindZs: number[] = [];
  const radialZs: number[] = [];
  let minFootY = Infinity;
  for (const leg of profile.ikLegs) {
    const tipP = rawPosByCanon.get(leg.leaf) ?? rawPosByCanon.get(leg.requiredBones[leg.requiredBones.length - 1] ?? leg.bones[leg.bones.length - 1]);
    if (!tipP) continue;
    if (tipP.y < minFootY) minFootY = tipP.y;
    if (leg.kind === 'fore') foreZs.push(tipP.z);
    else if (leg.kind === 'hind') hindZs.push(tipP.z);
    else radialZs.push(tipP.z);
  }
  const mean = (arr: number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const resolveAnchorRawPos = (): Vector3 | undefined => {
    if (profile.torsoAnchor === 'mid(body)') {
      const bodyEntries: Array<{ idx: number; p: Vector3 }> = [];
      for (const [cn, p] of rawPosByCanon.entries()) {
        const m = cn.match(/^body_(\d{2})$/);
        if (m) bodyEntries.push({ idx: parseInt(m[1], 10), p });
      }
      bodyEntries.sort((a, b) => a.idx - b.idx);
      if (bodyEntries.length > 0) return bodyEntries[Math.floor((bodyEntries.length - 1) / 2)].p;
    }
    return rawPosByCanon.get(profile.torsoAnchor) ?? rawPosByCanon.get(profile.primaryRoot);
  };
  let zMid = 0;
  if (profile.contactLayout === 'fore_hind' && foreZs.length > 0 && hindZs.length > 0) {
    zMid = 0.5 * (mean(foreZs) + mean(hindZs));
  } else if (profile.contactLayout === 'bipedal_hind' && hindZs.length > 0) {
    zMid = mean(hindZs);
  } else if (profile.contactLayout === 'radial' && radialZs.length > 0) {
    zMid = 0.5 * (Math.max(...radialZs) + Math.min(...radialZs));
  } else {
    zMid = resolveAnchorRawPos()?.z ?? 0;
  }
  // Keep small natural toe-tip clearance above floor if source already grounded; only lift if meaningfully negative
  const yShift = Number.isFinite(minFootY) && minFootY < -1e-5 ? -minFootY + 0.01 : 0;
  const xCenter = (resolveAnchorRawPos() ?? rawPosByCanon.get(profile.primaryRoot))?.x ?? 0;
  const worldOffset = new Vector3(-xCenter, yShift, -zMid);

  const posByCanon = new Map<string, Vector3>();
  for (const [cn, p] of rawPosByCanon.entries()) {
    posByCanon.set(cn, p.clone().add(worldOffset));
  }
  posByCanon.set('root', new Vector3(0, 0, 0));

  // Helper: extract ordered existing chain positions and optionally resample to custom count
  const resolveChainPoints = (stem: string, side: 'l' | 'r' | undefined, leaf?: string, desiredCount?: number): { names: string[]; positions: Vector3[]; leafPos?: Vector3 } => {
    const suffix = side ? `_${side}` : '';
    const found: Array<{ idx: number; name: string; pos: Vector3 }> = [];
    const re = new RegExp(`^${stem}_(\\d{2})${suffix}$`);
    for (const [cn, p] of posByCanon.entries()) {
      const m = cn.match(re);
      if (m) found.push({ idx: parseInt(m[1], 10), name: cn, pos: p });
    }
    found.sort((a, b) => a.idx - b.idx);
    const leafPos = leaf ? posByCanon.get(leaf) : undefined;
    if (found.length === 0) return { names: [], positions: [], leafPos };
    const targetCount = desiredCount ?? found.length;
    if (targetCount === found.length) {
      return { names: found.map((f) => f.name), positions: found.map((f) => f.pos), leafPos };
    }
    // Resample joint positions evenly along polyline from first bone to leaf/next anchor
    const poly = found.map((f) => f.pos);
    if (leafPos) poly.push(leafPos);
    const names = expandChainBones(stem, targetCount, side);
    const resampled: Vector3[] = [];
    for (let i = 0; i < targetCount; i++) {
      const u = targetCount > 1 ? (i / (leafPos ? targetCount : targetCount - 1)) * (poly.length - 1) : 0;
      const idx0 = Math.min(poly.length - 2, Math.floor(u));
      const frac = u - idx0;
      resampled.push(poly[idx0].clone().lerp(poly[idx0 + 1], frac));
    }
    return { names, positions: resampled, leafPos };
  };

  // Assemble parent-before-child canonical spec list
  interface BuiltSpec {
    name: string;
    parent: string | null;
    head: Vector3;
    tail: Vector3;
  }
  const specs: BuiltSpec[] = [];
  const addSpec = (name: string, parent: string | null, head: Vector3, tail: Vector3) => {
    specs.push({ name, parent, head: head.clone(), tail: tail.clone() });
  };

  addSpec('root', null, new Vector3(0, 0, 0), new Vector3(0, 0, 0.25));

  const pelvisP = posByCanon.get('pelvis');
  const chestP = posByCanon.get('chest');
  const headP = posByCanon.get('head');
  const addedNames = new Set<string>(['root']);
  const addSpecUnique = (name: string, parent: string | null, head: Vector3, tail: Vector3) => {
    if (addedNames.has(name)) return;
    addedNames.add(name);
    addSpec(name, parent, head, tail);
  };

  // Helper: attach head + cranial optional features (`head_tip`, `jaw`, `tongue`, `ears`, `eyes`, `trunk`, `fangs`)
  const addHeadHierarchy = (headParent: string) => {
    if (!headP) return;
    const headTipP = posByCanon.get('head_tip') ?? headP.clone().add(new Vector3(0, -0.05, 0.22));
    addSpecUnique('head', headParent, headP, headTipP);
    addSpecUnique('head_tip', 'head', headTipP, headTipP.clone().add(new Vector3(0, 0, 0.04)));

    const jawP = posByCanon.get('jaw');
    if (jawP) {
      const jawTipP = posByCanon.get('jaw_tip') ?? jawP.clone().add(new Vector3(0, -0.03, 0.14));
      addSpecUnique('jaw', 'head', jawP, jawTipP);
      addSpecUnique('jaw_tip', 'jaw', jawTipP, jawTipP.clone().add(new Vector3(0, 0, 0.03)));

      const tongue = resolveChainPoints('tongue', undefined, 'tongue_tip', options.chainCounts?.tongue);
      let prevTongue = 'jaw';
      for (let i = 0; i < tongue.names.length; i++) {
        const nextP = tongue.positions[i + 1] ?? tongue.leafPos ?? tongue.positions[i].clone().add(new Vector3(0, 0, 0.05));
        addSpecUnique(tongue.names[i], prevTongue, tongue.positions[i], nextP);
        prevTongue = tongue.names[i];
      }
      if (tongue.names.length > 0 && tongue.leafPos) {
        addSpecUnique('tongue_tip', prevTongue, tongue.leafPos, tongue.leafPos.clone().add(new Vector3(0, 0, 0.02)));
      }
    }

    const trunk = resolveChainPoints('trunk', undefined, 'trunk_tip', options.chainCounts?.trunk);
    let prevTrunk = 'head';
    for (let i = 0; i < trunk.names.length; i++) {
      const nextP = trunk.positions[i + 1] ?? trunk.leafPos ?? trunk.positions[i].clone().add(new Vector3(0, -0.06, 0.06));
      addSpecUnique(trunk.names[i], prevTrunk, trunk.positions[i], nextP);
      prevTrunk = trunk.names[i];
    }
    if (trunk.names.length > 0 && trunk.leafPos) {
      addSpecUnique('trunk_tip', prevTrunk, trunk.leafPos, trunk.leafPos.clone().add(new Vector3(0, -0.03, 0.03)));
    }

    for (const side of ['l', 'r'] as const) {
      const eyeP = posByCanon.get(`eye_${side}`);
      if (eyeP) addSpecUnique(`eye_${side}`, 'head', eyeP, eyeP.clone().add(new Vector3(0, 0, 0.03)));
      const fangP = posByCanon.get(`fang_${side}`);
      if (fangP) addSpecUnique(`fang_${side}`, 'head', fangP, fangP.clone().add(new Vector3(0, -0.03, 0.01)));
      const ear = resolveChainPoints('ear', side, `ear_tip_${side}`, options.chainCounts?.ear);
      let prevEar = 'head';
      for (let i = 0; i < ear.names.length; i++) {
        const nextP = ear.positions[i + 1] ?? ear.leafPos ?? ear.positions[i].clone().add(new Vector3(0, 0.06, 0));
        addSpecUnique(ear.names[i], prevEar, ear.positions[i], nextP);
        prevEar = ear.names[i];
      }
      if (ear.names.length > 0 && ear.leafPos) {
        addSpecUnique(`ear_tip_${side}`, prevEar, ear.leafPos, ear.leafPos.clone().add(new Vector3(0, 0.03, 0)));
      }
    }
  };

  // Helper: attach wing hierarchy (`wing_upper -> wing_fore -> wing_hand -> wing_tip`, plus optional digits/feathers)
  const addWingHierarchy = (wingParent: string) => {
    for (const side of ['l', 'r'] as const) {
      const sx = side === 'l' ? 1 : -1;
      const coreWing = [`wing_upper_${side}`, `wing_fore_${side}`, `wing_hand_${side}`].filter((bn) =>
        posByCanon.has(bn),
      );
      if (coreWing.length === 0) continue;
      let prevWing = wingParent;
      const wingTipP = posByCanon.get(`wing_tip_${side}`);
      for (let i = 0; i < coreWing.length; i++) {
        const curName = coreWing[i];
        const curP = posByCanon.get(curName)!;
        const nextP =
          i + 1 < coreWing.length
            ? posByCanon.get(coreWing[i + 1])!
            : wingTipP ?? curP.clone().add(new Vector3(sx * 0.2, 0, -0.04));
        addSpecUnique(curName, prevWing, curP, nextP);
        prevWing = curName;
      }
      const tipPos = wingTipP ?? posByCanon.get(coreWing[coreWing.length - 1])!.clone().add(new Vector3(sx * 0.2, 0, -0.04));
      addSpecUnique(`wing_tip_${side}`, prevWing, tipPos, tipPos.clone().add(new Vector3(sx * 0.04, 0, 0)));

      // Optional wing digit spars (`wing_digit_{k:02d}_{seg:02d}_{side}`)
      const handAnchor = addedNames.has(`wing_hand_${side}`) ? `wing_hand_${side}` : prevWing;
      for (let k = 1; k <= 5; k++) {
        const kk = String(k).padStart(2, '0');
        const segs: Array<{ idx: number; name: string; pos: Vector3 }> = [];
        const re = new RegExp(`^wing_digit_${kk}_(\\d{2})_${side}$`);
        for (const [cn, p] of posByCanon.entries()) {
          const m = cn.match(re);
          if (m) segs.push({ idx: parseInt(m[1], 10), name: cn, pos: p });
        }
        segs.sort((a, b) => a.idx - b.idx);
        let prevD = handAnchor;
        const dTip = posByCanon.get(`wing_digit_${kk}_tip_${side}`);
        for (let i = 0; i < segs.length; i++) {
          const nextP = segs[i + 1]?.pos ?? dTip ?? segs[i].pos.clone().add(new Vector3(sx * 0.08, 0, -0.04));
          addSpecUnique(segs[i].name, prevD, segs[i].pos, nextP);
          prevD = segs[i].name;
        }
        if (segs.length > 0 && dTip) {
          addSpecUnique(`wing_digit_${kk}_tip_${side}`, prevD, dTip, dTip.clone().add(new Vector3(sx * 0.02, 0, -0.02)));
        }
      }
    }
  };

  if (profile.primaryRoot === 'body_01' || (!pelvisP && posByCanon.has('body_01'))) {
    // Serpent / legless swimmer family (`serpent-v1`): root -> body_01..N (-> tail_tip), head -> body_01
    const body = resolveChainPoints('body', undefined, 'tail_tip', options.chainCounts?.body);
    let prevBody = 'root';
    for (let i = 0; i < body.names.length; i++) {
      const nextP = body.positions[i + 1] ?? body.leafPos ?? body.positions[i].clone().add(new Vector3(0, 0, -0.15));
      addSpecUnique(body.names[i], prevBody, body.positions[i], nextP);
      prevBody = body.names[i];
    }
    if (body.names.length > 0 && body.leafPos) {
      addSpecUnique('tail_tip', prevBody, body.leafPos, body.leafPos.clone().add(new Vector3(0, 0, -0.04)));
    }
    const headParent = addedNames.has('body_01') ? 'body_01' : 'root';
    addHeadHierarchy(headParent);

    // Optional serpent / fish fins & opercula
    for (const side of ['l', 'r'] as const) {
      const sx = side === 'l' ? 1 : -1;
      for (const fn of [`fin_pectoral_${side}`, `fin_pelvic_${side}`, `operculum_${side}`]) {
        const fp = posByCanon.get(fn);
        if (fp) addSpecUnique(fn, headParent, fp, fp.clone().add(new Vector3(sx * 0.08, 0, -0.04)));
      }
    }
  } else if (pelvisP) {
    // Pelvis-rooted families (`quad-v1`, `avian-v1`, `flyer-v1`, `arachnid-v1`, `tripod-v1`, `polypod-v1`)
    let spine = resolveChainPoints('spine', undefined, undefined, options.chainCounts?.spine);
    if (spine.names.length === 0 && (profile.declaredChains.spine?.min ?? 0) >= 1 && chestP) {
      // Synthesize missing required `spine_01` midway between pelvis and chest (e.g. rusty-dagger horse)
      spine = { names: ['spine_01'], positions: [pelvisP.clone().lerp(chestP, 0.5)], leafPos: undefined };
    }
    const pelvisTail = spine.positions[0] ?? chestP ?? headP ?? pelvisP.clone().add(new Vector3(0, 0, 0.2));
    addSpecUnique('pelvis', 'root', pelvisP, pelvisTail);

    let prevAxial = 'pelvis';
    for (let i = 0; i < spine.names.length; i++) {
      const nextP = spine.positions[i + 1] ?? chestP ?? spine.positions[i].clone().add(new Vector3(0, 0, 0.15));
      addSpecUnique(spine.names[i], prevAxial, spine.positions[i], nextP);
      prevAxial = spine.names[i];
    }

    if (chestP) {
      let neck = resolveChainPoints('neck', undefined, undefined, options.chainCounts?.neck);
      if (neck.names.length === 0 && (profile.declaredChains.neck?.min ?? 0) >= 1 && headP) {
        neck = { names: ['neck_01'], positions: [chestP.clone().lerp(headP, 0.5)], leafPos: undefined };
      }
      const chestTail = neck.positions[0] ?? headP ?? chestP.clone().add(new Vector3(0, 0.1, 0.15));
      addSpecUnique('chest', prevAxial, chestP, chestTail);
      prevAxial = 'chest';
      for (let i = 0; i < neck.names.length; i++) {
        const nextP = neck.positions[i + 1] ?? headP ?? neck.positions[i].clone().add(new Vector3(0, 0.1, 0.1));
        addSpecUnique(neck.names[i], prevAxial, neck.positions[i], nextP);
        prevAxial = neck.names[i];
      }
      const crestP = posByCanon.get('crest');
      if (crestP) {
        const crestTipP = posByCanon.get('crest_tip') ?? crestP.clone().add(new Vector3(0, 0.12, -0.04));
        addSpecUnique('crest', 'chest', crestP, crestTipP);
        addSpecUnique('crest_tip', 'crest', crestTipP, crestTipP.clone().add(new Vector3(0, 0.03, 0)));
      }
    }

    addHeadHierarchy(prevAxial);

    // Optional arachnid abdomen chain (`pelvis -> abdomen_01..N -> abdomen_tip`)
    const abdomen = resolveChainPoints('abdomen', undefined, 'abdomen_tip', options.chainCounts?.abdomen);
    let prevAbdomen = 'pelvis';
    for (let i = 0; i < abdomen.names.length; i++) {
      const nextP = abdomen.positions[i + 1] ?? abdomen.leafPos ?? abdomen.positions[i].clone().add(new Vector3(0, 0, -0.15));
      addSpecUnique(abdomen.names[i], prevAbdomen, abdomen.positions[i], nextP);
      prevAbdomen = abdomen.names[i];
    }
    if (abdomen.names.length > 0 && abdomen.leafPos) {
      addSpecUnique('abdomen_tip', prevAbdomen, abdomen.leafPos, abdomen.leafPos.clone().add(new Vector3(0, 0, -0.04)));
    }

    // Tail chain (`pelvis` or `last(abdomen)` -> `tail_01..T` -> `tail_tip`)
    const tail = resolveChainPoints('tail', undefined, 'tail_tip', options.chainCounts?.tail);
    let prevTail =
      profile.declaredChains.tail?.parent === 'last(abdomen)' && abdomen.names.length > 0
        ? abdomen.names[abdomen.names.length - 1]
        : 'pelvis';
    for (let i = 0; i < tail.names.length; i++) {
      const nextP = tail.positions[i + 1] ?? tail.leafPos ?? tail.positions[i].clone().add(new Vector3(0, -0.04, -0.12));
      addSpecUnique(tail.names[i], prevTail, tail.positions[i], nextP);
      prevTail = tail.names[i];
    }
    if (tail.names.length > 0 && tail.leafPos) {
      addSpecUnique('tail_tip', prevTail, tail.leafPos, tail.leafPos.clone().add(new Vector3(0, 0, -0.04)));
    }

    // Wings (`flyer-v1`, winged `quad-v1` dragons/pegasi, winged `avian-v1`)
    addWingHierarchy(addedNames.has('chest') ? 'chest' : 'pelvis');

    // Legs (fore + hind + all radial pairs declared in `profile.ikLegs`)
    for (const leg of profile.ikLegs) {
      // Synthesize any missing required intermediate leg bone (e.g. collapsed hind_metatarsus on plantigrade rigs)
      const reqSet = new Set(leg.requiredBones);
      const legPositions = new Map<string, Vector3>();
      for (const bn of leg.bones) {
        const p = posByCanon.get(bn);
        if (p) legPositions.set(bn, p);
      }
      if (legPositions.size >= 2) {
        for (let i = 0; i < leg.bones.length; i++) {
          const bn = leg.bones[i];
          if (legPositions.has(bn) || !reqSet.has(bn)) continue;
          let prevP: Vector3 | undefined;
          for (let j = i - 1; j >= 0; j--) {
            if (legPositions.has(leg.bones[j])) { prevP = legPositions.get(leg.bones[j]); break; }
          }
          let nextP: Vector3 | undefined;
          for (let j = i + 1; j < leg.bones.length; j++) {
            if (legPositions.has(leg.bones[j])) { nextP = legPositions.get(leg.bones[j]); break; }
          }
          if (prevP && nextP) {
            legPositions.set(bn, prevP.clone().lerp(nextP, 0.55));
          } else if (prevP) {
            legPositions.set(bn, prevP.clone().add(new Vector3(0, -0.06, 0.04)));
          }
        }
      }
      const present = leg.bones.filter((bn) => legPositions.has(bn));
      if (present.length === 0) continue;
      let prevLeg = addedNames.has(leg.parent) ? leg.parent : 'pelvis';
      const leafP = posByCanon.get(leg.leaf);
      for (let i = 0; i < present.length; i++) {
        const curName = present[i];
        const curP = legPositions.get(curName)!;
        const nextP =
          i + 1 < present.length
            ? legPositions.get(present[i + 1])!
            : leafP ?? curP.clone().add(new Vector3(0, -0.02, 0.06));
        addSpecUnique(curName, prevLeg, curP, nextP);
        prevLeg = curName;
      }
      if (leafP) {
        addSpecUnique(leg.leaf, prevLeg, leafP, leafP.clone().add(new Vector3(0, 0, 0.03)));
      }
    }
  }

  // Instantiate Three.js Bone hierarchy with canonical contract local frames
  const rootGroup = new Group();
  rootGroup.name = `Paracritter_${profile.id}`;
  const worldPosByName = new Map<string, Vector3>();
  const worldQuatByName = new Map<string, Quaternion>();
  for (const sp of specs) {
    worldPosByName.set(sp.name, sp.head);
    worldQuatByName.set(sp.name, sp.name === 'root' ? new Quaternion() : buildContractBoneWorldQuat(sp.head, sp.tail));
  }

  const boneByName = new Map<string, Bone>();
  const bones: Bone[] = [];
  for (const sp of specs) {
    const b = new Bone();
    b.name = sp.name;
    const wpCur = worldPosByName.get(sp.name)!;
    const wqCur = worldQuatByName.get(sp.name)!;
    if (sp.parent && boneByName.has(sp.parent)) {
      const pPos = worldPosByName.get(sp.parent)!;
      const pQuat = worldQuatByName.get(sp.parent)!;
      const invP = pQuat.clone().invert();
      b.position.copy(wpCur).sub(pPos).applyQuaternion(invP);
      b.quaternion.copy(invP).multiply(wqCur).normalize();
      boneByName.get(sp.parent)!.add(b);
    } else {
      b.position.copy(wpCur);
      b.quaternion.copy(wqCur);
      rootGroup.add(b);
    }
    boneByName.set(sp.name, b);
    bones.push(b);
  }
  rootGroup.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();
  return { root: rootGroup, skeleton, bones, worldOffset, facingRotY };
}

function findHierarchyTop(bone: Bone | undefined): Object3D {
  let cur: Object3D | null = bone ?? null;
  while (cur?.parent) cur = cur.parent;
  return cur ?? new Group();
}

function cloneBoneHierarchyClean(sourceSkeleton: Skeleton, groupName: string): { root: Group; skeleton: Skeleton; bones: Bone[] } {
  const srcTop = findHierarchyTop(sourceSkeleton.bones[0]);
  srcTop.updateMatrixWorld(true);

  const srcSet = new Set<Bone>(sourceSkeleton.bones);
  const root = new Group();
  root.name = groupName;
  const clonedBySrc = new Map<Bone, Bone>();
  const bones: Bone[] = [];

  for (const sb of sourceSkeleton.bones) {
    const dst = new Bone();
    dst.name = sb.name;
    clonedBySrc.set(sb, dst);
    bones.push(dst);
  }

  const wp = new Vector3();
  const wq = new Quaternion();
  const pp = new Vector3();
  const pq = new Quaternion();

  for (const sb of sourceSkeleton.bones) {
    const dst = clonedBySrc.get(sb)!;
    sb.getWorldPosition(wp);
    sb.getWorldQuaternion(wq);
    const parentBone = sb.parent && (sb.parent as Bone).isBone && srcSet.has(sb.parent as Bone) ? (sb.parent as Bone) : null;
    if (parentBone) {
      parentBone.getWorldPosition(pp);
      parentBone.getWorldQuaternion(pq);
      const invP = pq.clone().invert();
      dst.position.copy(wp).sub(pp).applyQuaternion(invP);
      dst.quaternion.copy(invP).multiply(wq).normalize();
      clonedBySrc.get(parentBone)!.add(dst);
    } else {
      dst.position.copy(wp);
      dst.quaternion.copy(wq);
      root.add(dst);
    }
  }
  root.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();
  return { root, skeleton, bones };
}

/**
 * Computes normalized arc-length coordinates `u in [0, 1]` along an ordered bone chain.
 */
function chainArcParams(bones: readonly Bone[]): number[] {
  const n = bones.length;
  if (n <= 1) return n === 1 ? [0.5] : [];
  const pts = bones.map((b) => {
    const v = new Vector3();
    b.getWorldPosition(v);
    return v;
  });
  const cum: number[] = [0];
  for (let i = 1; i < n; i++) {
    cum.push(cum[i - 1] + Math.max(1e-4, pts[i].distanceTo(pts[i - 1])));
  }
  const total = cum[n - 1] || 1;
  return cum.map((c) => c / total);
}

/**
 * Sample a chain's world-space rotation delta `dq(u)` at normalized arc-length `u in [0, 1]`
 * via SLERP between surrounding source chain segments.
 */
function sampleChainDelta(srcParams: readonly number[], srcDeltas: readonly Quaternion[], u: number): Quaternion {
  const n = srcDeltas.length;
  if (n === 0) return new Quaternion();
  if (n === 1 || u <= srcParams[0]) return srcDeltas[0].clone();
  if (u >= srcParams[n - 1]) return srcDeltas[n - 1].clone();
  for (let i = 0; i < n - 1; i++) {
    if (u >= srcParams[i] && u <= srcParams[i + 1]) {
      const span = srcParams[i + 1] - srcParams[i];
      const alpha = span > 1e-6 ? (u - srcParams[i]) / span : 0;
      const q0 = srcDeltas[i].clone();
      const q1 = srcDeltas[i + 1].clone();
      if (q0.dot(q1) < 0) q1.set(-q1.x, -q1.y, -q1.z, -q1.w);
      return q0.slerp(q1, alpha).normalize();
    }
  }
  return srcDeltas[n - 1].clone();
}

/**
 * Analytic 2-bone IK solver on `[rootBone, midBone, endBone]` (moving `endBone` so `contactPoint`
 * hits `desiredContactWorld`, oriented strictly along `poleWorld`, preserving natural twist).
 * Optionally nudges `proximalParent` slightly if target exceeds 2-bone reach.
 */
function solveTwoBoneLegIk(
  rootBone: Bone,
  midBone: Bone,
  endBone: Bone,
  contactOffsetWorld: Vector3,
  desiredContactWorld: Vector3,
  poleWorld: Vector3,
  proximalParent?: Bone,
): void {
  rootBone.parent?.updateMatrixWorld(true);
  const rawEndWorldQ = new Quaternion();
  endBone.getWorldQuaternion(rawEndWorldQ);

  const p0 = new Vector3();
  const p1 = new Vector3();
  const p2 = new Vector3();
  rootBone.getWorldPosition(p0);
  midBone.getWorldPosition(p1);
  endBone.getWorldPosition(p2);

  const l1 = p0.distanceTo(p1);
  const l2 = p1.distanceTo(p2);
  if (l1 < 1e-4 || l2 < 1e-4) return;

  const targetEnd = desiredContactWorld.clone().sub(contactOffsetWorld);
  const maxReach = 0.992 * (l1 + l2);
  const comfortReach = 0.965 * (l1 + l2);

  // If the target approaches or exceeds the 2-bone reach, swing the proximal segment (`front_upperarm`/`hind_thigh`)
  // first so the lower 2-bone runtimeIk chain can hit `targetEnd` cleanly without clamping short.
  if (proximalParent && p0.distanceTo(targetEnd) > comfortReach) {
    const pp = new Vector3();
    for (let iter = 0; iter < 2; iter++) {
      if (p0.distanceTo(targetEnd) <= comfortReach) break;
      proximalParent.getWorldPosition(pp);
      const curDir = p2.clone().sub(pp);
      const wantDir = targetEnd.clone().sub(pp);
      if (curDir.lengthSq() <= 1e-6 || wantDir.lengthSq() <= 1e-6) break;
      curDir.normalize();
      wantDir.normalize();
      const fullDelta = new Quaternion().setFromUnitVectors(curDir, wantDir);
      const ang = 2 * Math.acos(Math.min(1, Math.abs(fullDelta.w)));
      const maxStep = 0.45; // ~26 deg per iter
      const clampedFrac = ang > maxStep ? maxStep / ang : 0.85;
      const nudge = new Quaternion().slerp(fullDelta, clampedFrac);
      const pwq = new Quaternion();
      proximalParent.getWorldQuaternion(pwq);
      const parQ = new Quaternion();
      if (proximalParent.parent) proximalParent.parent.getWorldQuaternion(parQ);
      proximalParent.quaternion.copy(parQ.invert()).multiply(nudge).multiply(pwq).normalize();
      proximalParent.updateMatrixWorld(true);
      rootBone.getWorldPosition(p0);
      midBone.getWorldPosition(p1);
      endBone.getWorldPosition(p2);
    }
  }

  const D = targetEnd.clone().sub(p0);
  const minReach = Math.max(1e-3, Math.abs(l1 - l2) + 0.015 * (l1 + l2));
  const dist = Math.max(minReach, Math.min(maxReach, D.length()));
  const dir = D.lengthSq() > 1e-8 ? D.clone().normalize() : new Vector3(0, -1, 0);

  const cosA = Math.max(-1, Math.min(1, (l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist)));
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));

  // Project pole perpendicular to dir
  const perp = poleWorld.clone().addScaledVector(dir, -poleWorld.dot(dir));
  if (perp.lengthSq() < 1e-6) {
    // Fallback to existing mid-joint offset perpendicular to dir
    perp.copy(p1).sub(p0).addScaledVector(dir, -p1.clone().sub(p0).dot(dir));
  }
  if (perp.lengthSq() < 1e-6) perp.set(0, 0, 1);
  perp.normalize();

  const p1New = p0.clone().addScaledVector(dir, l1 * cosA).addScaledVector(perp, l1 * sinA);
  const p2New = p0.clone().addScaledVector(dir, dist);

  // Rotate rootBone so (p0 -> p1) aligns with (p0 -> p1New)
  const curU = p1.clone().sub(p0).normalize();
  const newU = p1New.clone().sub(p0).normalize();
  const dq0 = new Quaternion().setFromUnitVectors(curU, newU);
  const rWorldQ = new Quaternion();
  rootBone.getWorldQuaternion(rWorldQ);
  const rParentQ = new Quaternion();
  if (rootBone.parent) rootBone.parent.getWorldQuaternion(rParentQ);
  rootBone.quaternion.copy(rParentQ.invert()).multiply(dq0).multiply(rWorldQ).normalize();
  rootBone.updateMatrixWorld(true);

  // Rotate midBone so (p1_cur -> p2_cur) aligns with (p1_cur -> p2New).
  // Use midBone's ACTUAL parent (not rootBone!) so intermediate optional joints like arachnid
  // `patella` (between femur and tibia) preserve exact local-to-world orientation!
  midBone.getWorldPosition(p1);
  endBone.getWorldPosition(p2);
  const curV = p2.clone().sub(p1);
  const newV = p2New.clone().sub(p1);
  if (curV.lengthSq() > 1e-8 && newV.lengthSq() > 1e-8) {
    const dq1 = new Quaternion().setFromUnitVectors(curV.normalize(), newV.normalize());
    const mWorldQ = new Quaternion();
    midBone.getWorldQuaternion(mWorldQ);
    const mParentQ = new Quaternion();
    if (midBone.parent) midBone.parent.getWorldQuaternion(mParentQ);
    midBone.quaternion.copy(mParentQ.invert()).multiply(dq1).multiply(mWorldQ).normalize();
    midBone.updateMatrixWorld(true);
  }

  // Counter-rotate endBone (`front_paw` / `hind_paw` / `tarsus`) to preserve its world orientation during stance
  // using endBone's ACTUAL parent (handles intermediate optional joints like arachnid `metatarsus`!)
  const endParentQ = new Quaternion();
  if (endBone.parent) endBone.parent.getWorldQuaternion(endParentQ);
  endBone.quaternion.copy(endParentQ.invert()).multiply(rawEndWorldQ).normalize();
  endBone.updateMatrixWorld(true);
}

interface FootTraceEval {
  scaleS: number;
  isInPlace: boolean;
  slideFreeSpeedMps: number;
  slideMaxPctS: number;
  slideMeanPctS: number;
  stanceCount: number;
  intervalsByLeg: Array<Array<{ frames: number[]; cyclic: boolean }>>;
  bindContactYByLeg: number[];
  bindGroundYByLeg: number[];
  footWorldFrames: Vector3[][];
  footBodyFrames: Array<Array<{ bx: number; bz: number; y: number; lift: number }>>;
  rootWorldXZ: Array<[number, number]>;
  bodyYawQFrames: Quaternion[];
}

/**
 * Evaluates per-leg foot trajectories and scale-normalized stance foot slide directly on sampled
 * target bone poses (used both BEFORE and AFTER IK foot re-planting!).
 */
function evaluateSampledFootSlide(
  targetRoot: Group,
  targetBones: readonly Bone[],
  boneLocalPosFrames: readonly Map<string, Vector3>[],
  boneLocalQuatFrames: readonly Map<string, Quaternion>[],
  ikLegs: readonly ResolvedLegIk[],
  profile: RigProfileDefinition,
  duration: number,
  isLocomotion: boolean,
  isLoop: boolean,
  explicitSpeedMps?: number,
  stanceBandPctS = 0.015,
): FootTraceEval {
  const nF = boneLocalQuatFrames.length;
  const dt = nF > 1 ? duration / (nF - 1) : 1 / 30;
  const boneByName = new Map<string, Bone>(targetBones.map((b) => [b.name, b]));

  // Snapshot rest pose & compute body scale S + rest bind contact heights
  const restSnap = targetBones.map((b) => ({ p: b.position.clone(), q: b.quaternion.clone() }));
  const restoreRest = () => {
    for (let i = 0; i < targetBones.length; i++) {
      targetBones[i].position.copy(restSnap[i].p);
      targetBones[i].quaternion.copy(restSnap[i].q);
    }
    targetRoot.updateMatrixWorld(true);
  };
  targetRoot.updateMatrixWorld(true);

  const bindContactYByLeg: number[] = [];
  const bindLeafYByLeg: number[] = [];
  const tmpA = new Vector3();
  const tmpB = new Vector3();

  for (const ik of ikLegs) {
    const lb = boneByName.get(ik.leaf);
    const cb = boneByName.get(ik.groundContactBone) ?? boneByName.get(ik.chain[2]);
    cb?.getWorldPosition(tmpA);
    (lb ?? cb)?.getWorldPosition(tmpB);
    bindContactYByLeg.push(cb ? tmpA.y : 0);
    bindLeafYByLeg.push(lb ? tmpB.y : cb ? tmpA.y : 0);
  }
  const scaleS = measureCreatureBodyScaleM(profile, targetBones);

  const bindGroundYByLeg = bindContactYByLeg.map((cy, idx) => Math.min(cy, bindLeafYByLeg[idx] ?? cy));
  // Use global ground-plane reference across all legs (clamped near y = 0) rather than per-leg rest Y,
  // because imported animation GLBs (e.g. Mesh2Motion walk.glb) often store frame 0 as rest pose with
  // swing legs raised 10–25 cm off the floor!
  const minRestLegY = bindGroundYByLeg.length > 0 ? Math.min(...bindGroundYByLeg) : 0;
  // Preserve genuine grounded rest contact joint heights (e.g. 0.05..0.19 m when export_leaf_bone=False
  // omits distal *_tip bones so the sole extends below the ankle/fetlock joint); only clamp floating mid-air rigs.
  const groundRefY =
    minRestLegY > 0 && minRestLegY <= 0.30 * scaleS
      ? minRestLegY
      : Math.max(0, Math.min(minRestLegY, 0.02 * scaleS));

  const primaryRoot = boneByName.get(profile.primaryRoot) ?? boneByName.get('pelvis') ?? targetBones[0];
  const torsoAnchor = boneByName.get(profile.torsoAnchor) ?? boneByName.get('chest') ?? primaryRoot;

  const footWorldFrames: Vector3[][] = ikLegs.map(() => []);
  const footBodyFrames: Array<Array<{ bx: number; bz: number; y: number; lift: number }>> = ikLegs.map(() => []);
  const rootWorldXZ: Array<[number, number]> = [];
  const bodyYawQFrames: Quaternion[] = [];
  const rootPos = new Vector3();
  const relV = new Vector3();

  for (let f = 0; f < nF; f++) {
    const qMap = boneLocalQuatFrames[f];
    const pMap = boneLocalPosFrames[f];
    for (const b of targetBones) {
      const q = qMap.get(b.name);
      if (q) b.quaternion.copy(q);
      const p = pMap.get(b.name);
      if (p) b.position.copy(p);
    }
    targetRoot.updateMatrixWorld(true);

    primaryRoot.getWorldPosition(rootPos);
    rootWorldXZ.push([rootPos.x, rootPos.z]);

    const fwd = new Vector3(0, 0, 1);
    if (torsoAnchor && torsoAnchor !== primaryRoot) {
      torsoAnchor.getWorldPosition(tmpB);
      fwd.subVectors(tmpB, rootPos);
      fwd.y = 0;
      if (fwd.lengthSq() > 1e-6) fwd.normalize();
      else fwd.set(0, 0, 1);
    }
    const bodyYaw = Math.atan2(fwd.x, fwd.z);
    bodyYawQFrames.push(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), bodyYaw));
    const yawInv = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -bodyYaw);

    for (let li = 0; li < ikLegs.length; li++) {
      const ik = ikLegs[li];
      const cb = boneByName.get(ik.groundContactBone) ?? boneByName.get(ik.chain[2]);
      const lb = boneByName.get(ik.leaf) ?? cb;
      if (!cb || !lb) {
        footWorldFrames[li].push(new Vector3());
        footBodyFrames[li].push({ bx: 0, bz: 0, y: 0, lift: 0 });
        continue;
      }
      cb.getWorldPosition(tmpA);
      lb.getWorldPosition(tmpB);
      const hm = tmpA.y;
      const ht = tmpB.y;
      const w = Math.min(1, Math.max(0, 0.5 + (hm - ht) / (0.02 * scaleS)));
      const gx = tmpA.x + (tmpB.x - tmpA.x) * w;
      const gy = Math.min(hm, ht);
      const gz = tmpA.z + (tmpB.z - tmpA.z) * w;
      const lift = gy - groundRefY;
      footWorldFrames[li].push(new Vector3(gx, gy, gz));
      relV.set(gx - rootPos.x, 0, gz - rootPos.z).applyQuaternion(yawInv);
      footBodyFrames[li].push({ bx: relV.x, bz: relV.z, y: gy, lift });
    }
  }
  restoreRest();

  const rootClass = classifyCreatureRootTranslation(rootWorldXZ, scaleS);
  const rootPathLenM = rootClass.pathLenM;
  const isInPlace = !rootClass.isTranslating;

  // Detect per-leg stance intervals (with cyclic wrap merge for looping clips!)
  const intervalsByLeg: Array<Array<{ frames: number[]; cyclic: boolean }>> = ikLegs.map(() => []);
  const sweepSpeeds: number[] = [];

  for (let li = 0; li < ikLegs.length; li++) {
    const lf = footBodyFrames[li];
    if (lf.length < 2) continue;
    let minLift = Infinity;
    let maxLift = -Infinity;
    for (const s of lf) {
      if (s.lift < minLift) minLift = s.lift;
      if (s.lift > maxLift) maxLift = s.lift;
    }
    const liftRange = Math.max(0, maxLift - minLift);
    const stanceThresh =
      Math.max(0, minLift) + Math.min(stanceBandPctS * scaleS, Math.max(0.012 * scaleS, stanceBandPctS * 10 * liftRange));
    const maxY = groundRefY + Math.max(0.035 * scaleS, stanceThresh + 0.015 * scaleS);
    const on = lf.map((s) => s.lift <= stanceThresh && s.y <= maxY);
    // Fill isolated 1-frame contact micro-bounces only during IK detection pass (stanceBandPctS > 0.015)
    // so the measurement pass (`0.015`) matches `auditCreatureClip` 1-to-1.
    if (stanceBandPctS > 0.0155) {
      for (let f = 1; f < nF - 1; f++) {
        if (!on[f] && on[f - 1] && on[f + 1] && lf[f].lift <= stanceThresh + 0.015 * scaleS) {
          on[f] = true;
        }
      }
    }

    // Split into contiguous runs (keep length-1 runs temporarily so cyclic wrap merges `[0]` with `[..nF-1]`!)
    const rawRuns: number[][] = [];
    let cur: number[] = [];
    for (let f = 0; f < nF; f++) {
      if (on[f]) {
        cur.push(f);
      } else if (cur.length > 0) {
        rawRuns.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) rawRuns.push(cur);

    // Merge wrap-around run across the loop seam (f = nF-1 === f = 0) ONLY for in-place looping clips.
    // For translating root-motion clips, frame nF-1 is +1 stride ahead in world space so merging would
    // compare foot anchors from two different world positions!
    if (
      isLoop &&
      isInPlace &&
      rawRuns.length >= 2 &&
      rawRuns[0][0] === 0 &&
      rawRuns[rawRuns.length - 1][rawRuns[rawRuns.length - 1].length - 1] === nF - 1
    ) {
      const tailRun = rawRuns.pop()!;
      const headRun = rawRuns.shift()!;
      const merged = [...tailRun.slice(0, -1), ...headRun];
      if (merged.length >= 2) {
        intervalsByLeg[li].push({ frames: merged, cyclic: true });
      }
    }
    for (const run of rawRuns) {
      if (run.length >= 2) {
        intervalsByLeg[li].push({ frames: run, cyclic: false });
      }
    }

    const wfLeg = footWorldFrames[li];
    for (const iv of intervalsByLeg[li]) {
      const f0 = iv.frames[0];
      const f1 = iv.frames[iv.frames.length - 1];
      const dz = isInPlace ? wfLeg[f1].z - wfLeg[f0].z : lf[f1].bz - lf[f0].bz;
      const dur = (iv.frames.length - 1) * dt;
      if (dz < -0.004 * scaleS && dur > 1e-4) {
        sweepSpeeds.push(-dz / dur);
      }
    }
  }

  const slideFreeSpeedMps =
    !isInPlace && duration > 1e-4
      ? rootPathLenM / duration
      : isLocomotion && sweepSpeeds.length > 0
        ? median(sweepSpeeds)
        : 0;
  const evalSpeed = explicitSpeedMps !== undefined && explicitSpeedMps >= 0 ? explicitSpeedMps : slideFreeSpeedMps;

  let slideMaxPctS = 0;
  let slideSumPctS = 0;
  let stanceCount = 0;

  for (let li = 0; li < ikLegs.length; li++) {
    const lf = footBodyFrames[li];
    const wf = footWorldFrames[li];
    for (const iv of intervalsByLeg[li]) {
      if (iv.frames.length < 2) continue;
      const startF = iv.frames[0];
      const a0 = lf[startF];
      const w0 = wf[startF];
      let maxD = 0;
      for (let k = 1; k < iv.frames.length; k++) {
        const f = iv.frames[k];
        const c = lf[f];
        const wc = wf[f];
        const up = Math.max(0, c.lift - Math.max(0, a0.lift));
        let dx: number;
        let dz: number;
        if (isInPlace) {
          // Compare world treadmill foot travel against constant-speed moving ground belt (-evalSpeed along Z),
          // matching `auditCreatureClip` so natural pelvic sway is never treated as foot slide.
          const expectedWz = w0.z - evalSpeed * (k * dt);
          dx = wc.x - w0.x;
          dz = wc.z - expectedWz;
        } else {
          dx = wc.x - w0.x;
          dz = wc.z - w0.z;
        }
        const d = Math.hypot(dx, dz, up);
        if (d > maxD) maxD = d;
      }
      const pctS = (100 * maxD) / scaleS;
      if (pctS > slideMaxPctS) slideMaxPctS = pctS;
      slideSumPctS += pctS;
      stanceCount++;
    }
  }

  const uniformGroundYByLeg = bindGroundYByLeg.map((y) =>
    y > 0 && y <= 0.30 * scaleS ? y : groundRefY,
  );

  return {
    scaleS,
    isInPlace,
    slideFreeSpeedMps: r3(slideFreeSpeedMps),
    slideMaxPctS: r2(slideMaxPctS),
    slideMeanPctS: stanceCount > 0 ? r2(slideSumPctS / stanceCount) : 0,
    stanceCount,
    intervalsByLeg,
    bindContactYByLeg,
    bindGroundYByLeg: uniformGroundYByLeg,
    footWorldFrames,
    footBodyFrames,
    rootWorldXZ,
    bodyYawQFrames,
  };
}

/**
 * Retargets an imported creature `AnimationClip` from `sourceSkeleton` onto a contract-conformant
 * `creature-v1` target skeleton via chain-based world-delta transfer, declared-length chain
 * resampling, and contract-driven 2-bone leg IK foot re-planting.
 */
export function retargetCreatureClip(
  sourceSkeleton: Skeleton,
  sourceClip: AnimationClip,
  options: CreatureRetargetOptions = {},
): CreatureRetargetResult {
  const fps = options.fps && options.fps > 0 ? options.fps : 30;
  const clipName = options.clipName ?? sourceClip.name;
  const match = detectSourceCreatureConvention(
    sourceSkeleton.bones,
    options.sourceConvention,
    options.boneMapOverride,
  );

  // Resolve target profile (`quad-v1` / `avian-v1` / `flyer-v1` / `serpent-v1` / etc.)
  const requestedRig = options.targetRig ?? match.targetFamily ?? 'quad-v1';
  const reqLow = requestedRig.trim().toLowerCase();
  const isUmbrellaRig = reqLow === 'creature-v1' || reqLow === 'creature' || reqLow === 'paracritter';
  const profile: RigProfileDefinition = options.targetSkeleton
    ? resolveCreatureProfileForBones(requestedRig, options.targetSkeleton.bones.map((b) => b.name))
    : resolveRigProfile(isUmbrellaRig ? match.targetFamily : requestedRig, 'quad-v1');
  const footStyle: FootStyleId = options.footStyle ?? match.footStyle;

  // Build or clone target skeleton cleanly
  let targetRoot: Group;
  let targetSkeleton: Skeleton;
  let targetBones: Bone[];
  let facingRotY = ((match.facingOffsetDeg ?? 0) * Math.PI) / 180;

  if (options.targetSkeleton) {
    const cloned = cloneBoneHierarchyClean(options.targetSkeleton, `Paracritter_${profile.id}`);
    targetRoot = cloned.root;
    targetSkeleton = cloned.skeleton;
    targetBones = cloned.bones;
  } else {
    const built = buildConformantTargetFromMappedSource(sourceSkeleton, match, profile);
    targetRoot = built.root;
    targetSkeleton = built.skeleton;
    targetBones = built.bones;
    facingRotY = built.facingRotY;
  }

  const facingQ = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), facingRotY);
  const facingInvQ = facingQ.clone().invert();

  // Prepare pristine cloned source hierarchy so AnimationMixer never mutates caller's scene
  const srcTopOriginal = findHierarchyTop(sourceSkeleton.bones[0]);
  srcTopOriginal.updateMatrixWorld(true);
  const srcClone = srcTopOriginal.clone(true);
  srcClone.updateMatrixWorld(true);
  const srcBones: Bone[] = [];
  const srcBoneByName = new Map<string, Bone>();
  srcClone.traverse((o) => {
    if ((o as Bone).isBone) {
      srcBones.push(o as Bone);
      srcBoneByName.set(o.name, o as Bone);
    }
  });

  // Record source rest world quaternions & positions (rotated into +Z forward canonical space)
  const srcRestWorldQ = new Map<string, Quaternion>();
  const srcRestWorldP = new Map<string, Vector3>();
  const tmpP = new Vector3();
  const tmpQ = new Quaternion();
  for (const sb of srcBones) {
    sb.getWorldPosition(tmpP);
    sb.getWorldQuaternion(tmpQ);
    srcRestWorldP.set(sb.name, tmpP.clone().applyQuaternion(facingQ));
    srcRestWorldQ.set(sb.name, facingQ.clone().multiply(tmpQ).normalize());
  }

  // Record target rest world quaternions & positions + parent-before-child ordering
  targetRoot.updateMatrixWorld(true);
  const dstBoneByName = new Map<string, Bone>(targetBones.map((b) => [b.name, b]));
  const dstRestWorldQ = new Map<string, Quaternion>();
  const dstRestWorldP = new Map<string, Vector3>();
  const dstRestLocalP = new Map<string, Vector3>();
  const dstRestLocalQ = new Map<string, Quaternion>();
  for (const db of targetBones) {
    db.getWorldPosition(tmpP);
    db.getWorldQuaternion(tmpQ);
    dstRestWorldP.set(db.name, tmpP.clone());
    dstRestWorldQ.set(db.name, tmpQ.clone());
    dstRestLocalP.set(db.name, db.position.clone());
    dstRestLocalQ.set(db.name, db.quaternion.clone());
  }

  // Identify declared chains present in both source (via canonical map) and target for arc-length resampling!
  interface ChainPair {
    id: string;
    srcBones: Bone[];
    srcParams: number[];
    dstBones: Bone[];
    dstParams: number[];
  }
  const chainPairs: ChainPair[] = [];
  const dstChainBoneSet = new Set<string>();
  const chainResamplings: CreatureChainResamplingInfo[] = [];

  for (const [cid, cspec] of Object.entries(profile.declaredChains)) {
    const suffix = cspec.side ? `_${cspec.side}` : '';
    const re = new RegExp(`^${cspec.stem}_(\\d{2})${suffix}$`);

    const srcChainEntries: Array<{ idx: number; bone: Bone }> = [];
    for (const [canonName, srcName] of match.canonToSrc.entries()) {
      const m = canonName.match(re);
      if (!m) continue;
      const sb = srcBoneByName.get(srcName);
      if (sb) srcChainEntries.push({ idx: parseInt(m[1], 10), bone: sb });
    }
    srcChainEntries.sort((a, b) => a.idx - b.idx);

    const dstChainEntries: Array<{ idx: number; bone: Bone }> = [];
    for (const db of targetBones) {
      const m = db.name.match(re);
      if (m) dstChainEntries.push({ idx: parseInt(m[1], 10), bone: db });
    }
    dstChainEntries.sort((a, b) => a.idx - b.idx);

    if (srcChainEntries.length > 0 && dstChainEntries.length > 0) {
      const sbList = srcChainEntries.map((e) => e.bone);
      const dbList = dstChainEntries.map((e) => e.bone);
      chainPairs.push({
        id: cid,
        srcBones: sbList,
        srcParams: chainArcParams(sbList),
        dstBones: dbList,
        dstParams: chainArcParams(dbList),
      });
      for (const db of dbList) dstChainBoneSet.add(db.name);
      if (sbList.length !== dbList.length) {
        chainResamplings.push({ chain: cid, sourceCount: sbList.length, targetCount: dbList.length });
      }
    }
  }

  // Compute target-to-source support scale for root/pelvis position transfer.
  // For radial / low-slung crawlers (e.g. arachnid-v1 where a 3 m wide spider has hips at y = 0.11 m
  // while a 1.1 m hexapod bug has thorax/pelvis at y = 0.34 m), `dstPelvisY / srcPelvisY` would invert
  // the real body scale by ~7x; use mean leg-chain body scale `dstBodyScaleS / srcBodyScaleS` instead.
  const srcPelvisName = match.canonToSrc.get(profile.primaryRoot) ?? match.canonToSrc.get('pelvis');
  const dstPelvisBone = dstBoneByName.get(profile.primaryRoot) ?? dstBoneByName.get('pelvis');
  const srcPelvisRestP = srcPelvisName ? srcRestWorldP.get(srcPelvisName) : undefined;
  const dstPelvisRestP = dstPelvisBone ? dstRestWorldP.get(dstPelvisBone.name) : undefined;
  const srcAliasRecord = Object.fromEntries(match.srcToCanon);
  const srcBodyScaleS = measureCreatureBodyScaleM(profile, srcBones, srcAliasRecord);
  const dstBodyScaleS = measureCreatureBodyScaleM(profile, targetBones);
  const useBodyScaleRatio =
    profile.contactLayout === 'radial' ||
    (srcPelvisRestP !== undefined && srcBodyScaleS > 1e-4 && srcPelvisRestP.y < 0.25 * srcBodyScaleS);
  const heightRatio =
    options.targetSkeleton && useBodyScaleRatio && srcBodyScaleS > 1e-4 && dstBodyScaleS > 1e-4
      ? dstBodyScaleS / srcBodyScaleS
      : options.targetSkeleton && srcPelvisRestP && dstPelvisRestP && srcPelvisRestP.y > 0.05
        ? dstPelvisRestP.y / srcPelvisRestP.y
        : 1.0;

  // Sample source animation at target fps
  const duration = Math.max(0, sourceClip.duration);
  const frameCount = duration > 1e-4 ? Math.max(2, Math.round(duration * fps) + 1) : 1;
  const times = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    times[f] = frameCount > 1 ? (f / (frameCount - 1)) * duration : 0;
  }

  const mixer = new AnimationMixer(srcClone);
  const srcAction = mixer.clipAction(sourceClip);
  srcAction.setLoop(LoopOnce, 1);
  srcAction.clampWhenFinished = true;
  srcAction.play();

  // If targeting an explicit symmetric standing `targetSkeleton` from an imported animation GLB whose
  // rest pose was exported mid-stride (e.g. Mesh2Motion walk.glb where swing legs are lifted 10-25 cm
  // off the floor in rest!), calibrate each source leg's neutral reference quaternion to its mid-stance
  // grounded frame so world deltas align cleanly onto the standing target rig without phase/height bias.
  if (options.targetSkeleton && profile.ikLegs.length >= 2 && frameCount >= 4) {
    const srcFootRestYs: number[] = [];
    const dstFootRestYs: number[] = [];
    for (const leg of profile.ikLegs) {
      const sLeafName = match.canonToSrc.get(leg.leaf) ?? match.canonToSrc.get(leg.bones[leg.bones.length - 1]);
      const sP = sLeafName ? srcRestWorldP.get(sLeafName) : undefined;
      if (sP) srcFootRestYs.push(sP.y);
      const dP = dstRestWorldP.get(leg.leaf) ?? dstRestWorldP.get(leg.bones[leg.bones.length - 1]);
      if (dP) dstFootRestYs.push(dP.y);
    }
    const srcSpanY = srcFootRestYs.length >= 2 ? Math.max(...srcFootRestYs) - Math.min(...srcFootRestYs) : 0;
    const dstSpanY = dstFootRestYs.length >= 2 ? Math.max(...dstFootRestYs) - Math.min(...dstFootRestYs) : 0;
    const srcRefH = Math.max(0.25, srcPelvisRestP?.y ?? 0.6);

    if (srcSpanY > 0.03 * srcRefH && dstSpanY <= 0.03 * Math.max(0.25, dstPelvisRestP?.y ?? 0.6)) {
      const legFootTraces: Array<Array<{ f: number; y: number; relZ: number }>> = profile.ikLegs.map(() => []);
      const tmpP2 = new Vector3();
      const tmpRootP = new Vector3();
      const srcRootBone = srcPelvisName ? srcBoneByName.get(srcPelvisName) : undefined;

      for (let f = 0; f < frameCount; f++) {
        const evalT = f === frameCount - 1 && duration > 1e-4 ? Math.max(0, duration - 1e-5) : times[f];
        mixer.setTime(evalT);
        srcClone.updateMatrixWorld(true);
        if (srcRootBone) {
          srcRootBone.getWorldPosition(tmpRootP);
          tmpRootP.applyQuaternion(facingQ);
        } else {
          tmpRootP.set(0, 0, 0);
        }
        for (let li = 0; li < profile.ikLegs.length; li++) {
          const leg = profile.ikLegs[li];
          const sLeafName = match.canonToSrc.get(leg.leaf) ?? match.canonToSrc.get(leg.bones[leg.bones.length - 1]);
          const sb = sLeafName ? srcBoneByName.get(sLeafName) : undefined;
          if (!sb) continue;
          sb.getWorldPosition(tmpP2);
          tmpP2.applyQuaternion(facingQ);
          legFootTraces[li].push({ f, y: tmpP2.y, relZ: tmpP2.z - tmpRootP.z });
        }
      }

      for (let li = 0; li < profile.ikLegs.length; li++) {
        const trace = legFootTraces[li];
        if (trace.length < 3) continue;
        const minY = Math.min(...trace.map((e) => e.y));
        const grounded = trace.filter((e) => e.y <= minY + 0.025 * srcRefH);
        if (grounded.length === 0) continue;
        const midZ = median(grounded.map((e) => e.relZ));
        let bestFrame = grounded[0].f;
        let bestErr = Infinity;
        for (const g of grounded) {
          const err = Math.abs(g.relZ - midZ);
          if (err < bestErr) {
            bestErr = err;
            bestFrame = g.f;
          }
        }
        const evalT = bestFrame === frameCount - 1 && duration > 1e-4 ? Math.max(0, duration - 1e-5) : times[bestFrame];
        mixer.setTime(evalT);
        srcClone.updateMatrixWorld(true);
        for (const canonBone of profile.ikLegs[li].bones) {
          const srcName = match.canonToSrc.get(canonBone);
          const sb = srcName ? srcBoneByName.get(srcName) : undefined;
          if (!sb) continue;
          sb.getWorldQuaternion(tmpQ);
          srcRestWorldQ.set(sb.name, facingQ.clone().multiply(tmpQ).normalize());
        }
      }
    }
  }

  const boneLocalQuatFrames: Array<Map<string, Quaternion>> = [];
  const boneLocalPosFrames: Array<Map<string, Vector3>> = [];

  const curWorldQByDst = new Map<string, Quaternion>();
  const deltaQ = new Quaternion();
  const invSrcRest = new Quaternion();
  const srcCurQ = new Quaternion();
  const srcCurP = new Vector3();

  for (let f = 0; f < frameCount; f++) {
    mixer.setTime(times[f]);
    srcClone.updateMatrixWorld(true);

    // Precompute world-space rotation deltas for every mapped source bone:
    // dq_world = Q_src_posed_world * inv(Q_src_rest_world)
    const srcDeltaByName = new Map<string, Quaternion>();
    for (const sb of srcBones) {
      const rq = srcRestWorldQ.get(sb.name);
      if (!rq) continue;
      sb.getWorldQuaternion(srcCurQ);
      srcCurQ.premultiply(facingQ).normalize();
      deltaQ.copy(srcCurQ).multiply(invSrcRest.copy(rq).invert()).normalize();
      srcDeltaByName.set(sb.name, deltaQ.clone());
    }

    // Precompute chain-resampled world deltas for every declared chain bone
    const chainDeltaByDst = new Map<string, Quaternion>();
    for (const cp of chainPairs) {
      const sDeltas = cp.srcBones.map((sb) => srcDeltaByName.get(sb.name) ?? new Quaternion());
      for (let i = 0; i < cp.dstBones.length; i++) {
        const d = sampleChainDelta(cp.srcParams, sDeltas, cp.dstParams[i]);
        chainDeltaByDst.set(cp.dstBones[i].name, d);
      }
    }

    const qFrame = new Map<string, Quaternion>();
    const pFrame = new Map<string, Vector3>();
    curWorldQByDst.clear();

    for (const db of targetBones) {
      const dstRestQ = dstRestWorldQ.get(db.name)!;
      const parentBone = db.parent && (db.parent as Bone).isBone ? (db.parent as Bone) : null;
      const parentWorldQ = parentBone ? (curWorldQByDst.get(parentBone.name) ?? new Quaternion()) : new Quaternion();

      if (db.name === 'root') {
        curWorldQByDst.set(db.name, dstRestQ.clone());
        qFrame.set(db.name, dstRestLocalQ.get(db.name)!.clone());
        pFrame.set(db.name, dstRestLocalP.get(db.name)!.clone());
        continue;
      }

      // Compute target posed world quaternion:
      // - For chain bones: arc-length resampled world delta * dstRestWorldQ
      // - For direct mapped bones: source world delta * dstRestWorldQ
      // - For leaf/unmapped bones: inherit parent motion cleanly (local rest quaternion unchanged!)
      let wDelta: Quaternion | undefined;
      if (dstChainBoneSet.has(db.name)) {
        wDelta = chainDeltaByDst.get(db.name);
      } else {
        const srcName = match.canonToSrc.get(db.name);
        if (srcName) wDelta = srcDeltaByName.get(srcName);
      }

      let dstWorldQ: Quaternion;
      let dstLocalQ: Quaternion;
      if (wDelta) {
        dstWorldQ = wDelta.clone().multiply(dstRestQ).normalize();
        dstLocalQ = parentWorldQ.clone().invert().multiply(dstWorldQ).normalize();
      } else {
        dstLocalQ = dstRestLocalQ.get(db.name)!.clone();
        dstWorldQ = parentWorldQ.clone().multiply(dstLocalQ).normalize();
      }
      curWorldQByDst.set(db.name, dstWorldQ);
      qFrame.set(db.name, dstLocalQ);

      // Position transfer for primaryRoot (`pelvis` / `body_01`) scaled by heightRatio
      if (db.name === profile.primaryRoot && srcPelvisName && srcPelvisRestP && dstPelvisRestP) {
        const sb = srcBoneByName.get(srcPelvisName);
        if (sb) {
          sb.getWorldPosition(srcCurP);
          srcCurP.applyQuaternion(facingQ);
          const worldDeltaP = srcCurP.clone().sub(srcPelvisRestP).multiplyScalar(heightRatio);
          const targetWorldP = dstPelvisRestP.clone().add(worldDeltaP);
          const parentWorldP = parentBone ? (dstRestWorldP.get(parentBone.name) ?? new Vector3()) : new Vector3();
          const localP = targetWorldP.sub(parentWorldP).applyQuaternion(parentWorldQ.clone().invert());
          pFrame.set(db.name, localP);
        } else {
          pFrame.set(db.name, dstRestLocalP.get(db.name)!.clone());
        }
      } else {
        pFrame.set(db.name, dstRestLocalP.get(db.name)!.clone());
      }
    }

    boneLocalQuatFrames.push(qFrame);
    boneLocalPosFrames.push(pFrame);
  }
  mixer.stopAllAction();
  void facingInvQ;

  // Resolve contract IK legs & target body scale S BEFORE loop closure so root-translation
  // classification uses the exact same `classifyCreatureRootTranslation(rootXZ, scaleS)` criterion
  // as speed measurement (`evaluateSampledFootSlide`) and audit (`auditGlbAnimation` / `auditCreatureClip`)!
  const presentTargetSet = new Set(targetBones.map((b) => b.name));
  const resolvedLegs: ResolvedLegIk[] = [];
  for (const leg of profile.ikLegs) {
    const ik = resolveLegRuntimeIk(leg, footStyle, presentTargetSet);
    if (ik && presentTargetSet.has(ik.chain[0]) && presentTargetSet.has(ik.chain[1]) && presentTargetSet.has(ik.chain[2])) {
      resolvedLegs.push(ik);
    }
  }

  targetRoot.updateMatrixWorld(true);
  const targetScaleS = measureCreatureBodyScaleM(profile, targetBones);

  // Detect whether the clip translates across world XZ (root-motion locomotion) BEFORE loop closure!
  // Sample primaryRoot world XZ identically to `evaluateSampledFootSlide` and `auditCreatureClip`,
  // and never rewind a translating straight or smooth curved root's XZ position back to frame 0.
  const isLoop = inferLoops(clipName, options.loop);
  const isLocomotion = inferIsLocomotion(clipName);
  const plantsFeet = inferPlantsFeet(clipName, options.plantsFeet);
  const primaryRootBone = dstBoneByName.get(profile.primaryRoot) ?? dstBoneByName.get('pelvis') ?? targetBones[0];
  const primaryRootKey = primaryRootBone?.name ?? profile.primaryRoot;
  const rawRootXZFrames: Array<[number, number]> = [];
  const tmpRootWorld = new Vector3();
  for (let f = 0; f < frameCount; f++) {
    const qMap = boneLocalQuatFrames[f];
    const pMap = boneLocalPosFrames[f];
    for (const db of targetBones) {
      const q = qMap.get(db.name);
      if (q) db.quaternion.copy(q);
      const p = pMap.get(db.name);
      if (p) db.position.copy(p);
    }
    targetRoot.updateMatrixWorld(true);
    primaryRootBone.getWorldPosition(tmpRootWorld);
    rawRootXZFrames.push([tmpRootWorld.x, tmpRootWorld.z]);
  }
  for (const db of targetBones) {
    db.position.copy(dstRestLocalP.get(db.name)!);
    db.quaternion.copy(dstRestLocalQ.get(db.name)!);
  }
  targetRoot.updateMatrixWorld(true);

  const rawRootClass = classifyCreatureRootTranslation(rawRootXZFrames, targetScaleS);
  const isTranslatingRoot = rawRootClass.isTranslating;
  // Only close primaryRoot's final-frame position to frame 0 when the clip is genuinely in-place
  // (sub-2.5% S drift). Never overwrite primaryRoot position across a >= 2.5% S displacement,
  // which would inject a large single-frame rewind discontinuity!
  const canCloseRootPosition = !isTranslatingRoot && rawRootClass.netTravelM < 0.025 * targetScaleS;

  if (isLoop && frameCount >= 2) {
    if (canCloseRootPosition) {
      // In-place loop: enforce exact seam closure on both rotations and positions
      for (const db of targetBones) {
        boneLocalQuatFrames[frameCount - 1].set(db.name, boneLocalQuatFrames[0].get(db.name)!.clone());
        boneLocalPosFrames[frameCount - 1].set(db.name, boneLocalPosFrames[0].get(db.name)!.clone());
      }
    } else {
      // Translating or large-displacement clip: preserve authored root XZ trajectory through the
      // final sample; only close cyclic limb/spine rotations if root heading itself did not turn sharply.
      const q0Root = boneLocalQuatFrames[0].get(primaryRootKey);
      const qEndRoot = boneLocalQuatFrames[frameCount - 1].get(primaryRootKey);
      const rootTurnDeg =
        q0Root && qEndRoot ? 2 * Math.acos(Math.min(1, Math.abs(q0Root.dot(qEndRoot)))) * (180 / Math.PI) : 0;
      if (rootTurnDeg < 20) {
        for (const db of targetBones) {
          boneLocalQuatFrames[frameCount - 1].set(db.name, boneLocalQuatFrames[0].get(db.name)!.clone());
        }
      }
    }
  }

  // Evaluate foot slide BEFORE IK re-planting (using auditor's 0.015*S contact band for apples-to-apples comparison)
  const beforeMeasure = evaluateSampledFootSlide(
    targetRoot,
    targetBones,
    boneLocalPosFrames,
    boneLocalQuatFrames,
    resolvedLegs,
    profile,
    duration,
    isLocomotion,
    isLoop,
    options.clipSpeedMps,
    0.015,
  );
  // Detect IK planting intervals with a slightly wider 0.018*S contact band so every audited stance frame is planted
  const beforeEval = evaluateSampledFootSlide(
    targetRoot,
    targetBones,
    boneLocalPosFrames,
    boneLocalQuatFrames,
    resolvedLegs,
    profile,
    duration,
    isLocomotion,
    isLoop,
    options.clipSpeedMps,
    0.018,
  );
  const footSlideBefore: CreatureRetargetFootSlideSummary = {
    slideMaxPctS: beforeMeasure.slideMaxPctS,
    slideMeanPctS: beforeMeasure.slideMeanPctS,
    slideFreeSpeedMps: beforeMeasure.slideFreeSpeedMps,
    stanceCount: beforeMeasure.stanceCount,
  };

  // Contract-driven 2-bone IK foot re-planting
  const shouldReplant = (options.replantFeet ?? true) && plantsFeet && resolvedLegs.length > 0 && frameCount >= 2;
  let replanted = false;

  let preIkQuatsSnapshot: Array<Map<string, Quaternion>> | null = null;
  if (shouldReplant) {
    preIkQuatsSnapshot = boneLocalQuatFrames.map((m) => {
      const snap = new Map<string, Quaternion>();
      for (const [k, q] of m) snap.set(k, q.clone());
      return snap;
    });
    const dt = duration / (frameCount - 1);
    const evalSpeed = options.clipSpeedMps !== undefined && options.clipSpeedMps >= 0 ? options.clipSpeedMps : beforeEval.slideFreeSpeedMps;
    const primaryRoot = dstBoneByName.get(profile.primaryRoot) ?? dstBoneByName.get('pelvis') ?? targetBones[0];
    const torsoAnchor = dstBoneByName.get(profile.torsoAnchor) ?? dstBoneByName.get('chest') ?? primaryRoot;

    // Build per-leg per-frame IK target map for all stance frames (full alpha = 1.0)
    // and track exact boundary frames so we can ease the IK quaternion delta smoothly
    // into adjacent swing frames WITHOUT extrapolating the ground belt into mid-air!
    const ikTargetsByLegFrame: Array<Map<number, Vector3>> = resolvedLegs.map(() => new Map());
    interface StanceEdge {
      legIdx: number;
      startFrame: number;
      endFrame: number;
    }
    const stanceEdges: StanceEdge[] = [];
    const beltOffset = new Vector3();

    for (let li = 0; li < resolvedLegs.length; li++) {
      const bf = beforeEval.footBodyFrames[li];
      const wf = beforeEval.footWorldFrames[li];
      const bindGroundY = Math.max(0.002 * Math.min(1, beforeEval.scaleS), beforeEval.bindGroundYByLeg[li]);

      for (const iv of beforeEval.intervalsByLeg[li]) {
        const len = iv.frames.length;
        if (len < 2) continue;

        // Anchor the constant-velocity ground trajectory at the stance midpoint (minimizes max IK excursion!)
        const midK = Math.floor(len / 2);
        const midF = iv.frames[midK];
        const midBodyX = bf[midF].bx;
        const midBodyZ = bf[midF].bz;
        const midWorldX = wf[midF].x;
        const midWorldZ = wf[midF].z;

        for (let k = 0; k < len; k++) {
          const f = iv.frames[k];
          let targetWorld: Vector3;
          if (beforeEval.isInPlace) {
            // Plant feet cleanly on the world-space moving ground belt (-evalSpeed along Z), keeping
            // X locked in world space so natural pelvic sway does not drag planted feet sideways.
            targetWorld = new Vector3(midWorldX, bindGroundY, midWorldZ - evalSpeed * ((k - midK) * dt));
          } else {
            targetWorld = new Vector3(midWorldX, bindGroundY, midWorldZ);
          }
          ikTargetsByLegFrame[li].set(f, targetWorld);
        }
        stanceEdges.push({
          legIdx: li,
          startFrame: iv.frames[0],
          endFrame: iv.frames[len - 1],
        });
      }
    }

    // Snapshot raw leg quaternions before IK so boundary correction deltas can ease into adjacent swing frames
    const rawLegQuatsByFrame: Array<Map<string, Quaternion>> = boneLocalQuatFrames.map((m) => {
      const snap = new Map<string, Quaternion>();
      for (const [k, q] of m) snap.set(k, q.clone());
      return snap;
    });

    // Solve 2-bone IK on every stance frame
    const rPos = new Vector3();
    const tPos = new Vector3();
    const cPos = new Vector3();
    const lPos = new Vector3();
    const ePos = new Vector3();

    for (let f = 0; f < frameCount; f++) {
      const qMap = boneLocalQuatFrames[f];
      const pMap = boneLocalPosFrames[f];
      for (const b of targetBones) {
        const q = qMap.get(b.name);
        if (q) b.quaternion.copy(q);
        const p = pMap.get(b.name);
        if (p) b.position.copy(p);
      }
      targetRoot.updateMatrixWorld(true);

      // Current body heading quaternion for rotating contract poleDirection into world space
      primaryRoot.getWorldPosition(rPos);
      const fwd = new Vector3(0, 0, 1);
      if (torsoAnchor && torsoAnchor !== primaryRoot) {
        torsoAnchor.getWorldPosition(tPos);
        fwd.subVectors(tPos, rPos);
        fwd.y = 0;
        if (fwd.lengthSq() > 1e-6) fwd.normalize();
        else fwd.set(0, 0, 1);
      }
      const bodyYawQ = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.atan2(fwd.x, fwd.z));

      for (let li = 0; li < resolvedLegs.length; li++) {
        const targetWorld = ikTargetsByLegFrame[li].get(f);
        if (!targetWorld) continue;
        const ik = resolvedLegs[li];
        const bRoot = dstBoneByName.get(ik.chain[0])!;
        const bMid = dstBoneByName.get(ik.chain[1])!;
        const bEnd = dstBoneByName.get(ik.chain[2])!;
        const bContact = dstBoneByName.get(ik.groundContactBone) ?? bEnd;
        const bLeaf = dstBoneByName.get(ik.leaf) ?? bContact;
        const bProx = bRoot.parent && (bRoot.parent as Bone).isBone && bRoot.parent.name !== 'chest' && bRoot.parent.name !== 'pelvis'
          ? (bRoot.parent as Bone)
          : undefined;

        bContact.getWorldPosition(cPos);
        bLeaf.getWorldPosition(lPos);
        bEnd.getWorldPosition(ePos);
        const w = Math.min(1, Math.max(0, 0.5 + (cPos.y - lPos.y) / (0.02 * beforeEval.scaleS)));
        const curContact = new Vector3(
          cPos.x + (lPos.x - cPos.x) * w,
          Math.min(cPos.y, lPos.y),
          cPos.z + (lPos.z - cPos.z) * w,
        );
        const contactOffset = curContact.sub(ePos);
        const poleWorld = new Vector3(...ik.poleDirection).applyQuaternion(bodyYawQ).normalize();

        solveTwoBoneLegIk(bRoot, bMid, bEnd, contactOffset, targetWorld, poleWorld, bProx);

        if (bProx) qMap.set(bProx.name, bProx.quaternion.clone());
        qMap.set(bRoot.name, bRoot.quaternion.clone());
        qMap.set(bMid.name, bMid.quaternion.clone());
        qMap.set(bEnd.name, bEnd.quaternion.clone());
        replanted = true;
      }
    }

    // Ease the boundary IK quaternion deltas smoothly into the 2 adjacent swing frames outside each stance
    // (eliminates touchdown/liftoff pops without extrapolating ground targets into mid-air!)
    const wrapIdx = (idx: number): number | null => {
      if (isLoop && beforeEval.isInPlace && frameCount >= 3) {
        const period = frameCount - 1;
        return ((idx % period) + period) % period;
      }
      if (idx >= 0 && idx < frameCount) return idx;
      return null;
    };
    const edgeWeights = [0.35, 0.12];
    const idQ = new Quaternion();
    const deltaQ = new Quaternion();
    const fadedDelta = new Quaternion();

    for (const edge of stanceEdges) {
      const ik = resolvedLegs[edge.legIdx];
      const bRoot = dstBoneByName.get(ik.chain[0])!;
      const bProx = bRoot.parent && (bRoot.parent as Bone).isBone && bRoot.parent.name !== 'chest' && bRoot.parent.name !== 'pelvis'
        ? (bRoot.parent as Bone)
        : undefined;
      const legBoneNames = [...(bProx ? [bProx.name] : []), ik.chain[0], ik.chain[1], ik.chain[2]];

      const applyBoundaryFade = (boundaryFrame: number, stepDir: -1 | 1) => {
        for (let d = 1; d <= edgeWeights.length; d++) {
          const swingF = wrapIdx(boundaryFrame + stepDir * d);
          if (swingF === null || ikTargetsByLegFrame[edge.legIdx].has(swingF)) continue;
          const weight = edgeWeights[d - 1];
          for (const bn of legBoneNames) {
            const rawEdge = rawLegQuatsByFrame[boundaryFrame].get(bn);
            const ikEdge = boneLocalQuatFrames[boundaryFrame].get(bn);
            const rawSwing = boneLocalQuatFrames[swingF].get(bn);
            if (!rawEdge || !ikEdge || !rawSwing) continue;
            // Local correction delta: qIkEdge = delta * qRawEdge  =>  delta = qIkEdge * inv(qRawEdge)
            deltaQ.copy(ikEdge).multiply(rawEdge.clone().invert()).normalize();
            if (deltaQ.w < 0) deltaQ.set(-deltaQ.x, -deltaQ.y, -deltaQ.z, -deltaQ.w);
            fadedDelta.copy(idQ).slerp(deltaQ, weight).normalize();
            boneLocalQuatFrames[swingF].set(bn, fadedDelta.clone().multiply(rawSwing).normalize());
          }
        }
      };

      applyBoundaryFade(edge.startFrame, -1);
      applyBoundaryFade(edge.endFrame, 1);
    }

    // Re-enforce exact loop seam match after IK re-planting (for sub-threshold in-place loops only;
    // preserve translating or large-displacement root trajectories without injecting a rewind!)
    if (isLoop && canCloseRootPosition && frameCount >= 2) {
      for (const db of targetBones) {
        boneLocalQuatFrames[frameCount - 1].set(db.name, boneLocalQuatFrames[0].get(db.name)!.clone());
        boneLocalPosFrames[frameCount - 1].set(db.name, boneLocalPosFrames[0].get(db.name)!.clone());
      }
    }
  }

  // Evaluate foot slide AFTER IK re-planting (using the same 0.015*S contact band & speed baseline for apples-to-apples comparison!)
  let afterEval = replanted
    ? evaluateSampledFootSlide(
        targetRoot,
        targetBones,
        boneLocalPosFrames,
        boneLocalQuatFrames,
        resolvedLegs,
        profile,
        duration,
        isLocomotion,
        isLoop,
        options.clipSpeedMps ?? beforeEval.slideFreeSpeedMps,
        0.015,
      )
    : beforeMeasure;

  // Never keep an IK replant that degrades an already-clean (< 2% S) clip's foot slide
  if (
    replanted &&
    preIkQuatsSnapshot &&
    beforeMeasure.slideMaxPctS <= 2.0 &&
    afterEval.slideMaxPctS > beforeMeasure.slideMaxPctS + 0.15
  ) {
    for (let f = 0; f < frameCount; f++) {
      boneLocalQuatFrames[f] = preIkQuatsSnapshot[f];
    }
    replanted = false;
    afterEval = beforeMeasure;
  }

  // Restore target skeleton to pristine rest pose AFTER all evaluations so exported bind matrices are exact!
  for (const db of targetBones) {
    db.position.copy(dstRestLocalP.get(db.name)!);
    db.quaternion.copy(dstRestLocalQ.get(db.name)!);
  }
  targetRoot.updateMatrixWorld(true);
  targetSkeleton.calculateInverses();

  const footSlideAfter: CreatureRetargetFootSlideSummary = {
    slideMaxPctS: afterEval.slideMaxPctS,
    slideMeanPctS: afterEval.slideMeanPctS,
    slideFreeSpeedMps: afterEval.slideFreeSpeedMps,
    stanceCount: afterEval.stanceCount,
  };

  // Emit smooth Three.js KeyframeTracks (skipping static non-deforming root/tip bones)
  const tracks: Array<QuaternionKeyframeTrack | VectorKeyframeTrack> = [];
  for (const db of targetBones) {
    if (db.name === 'root' || db.name.endsWith('_tip')) continue;

    // Emit quaternion track
    const qVals = new Float32Array(frameCount * 4);
    for (let f = 0; f < frameCount; f++) {
      const q = boneLocalQuatFrames[f].get(db.name) ?? dstRestLocalQ.get(db.name)!;
      qVals[f * 4] = q.x;
      qVals[f * 4 + 1] = q.y;
      qVals[f * 4 + 2] = q.z;
      qVals[f * 4 + 3] = q.w;
    }
    tracks.push(new QuaternionKeyframeTrack(`${db.name}.quaternion`, times, qVals));

    // Emit position track on primaryRoot (`pelvis` / `body_01`)
    if (db.name === profile.primaryRoot) {
      const pVals = new Float32Array(frameCount * 3);
      for (let f = 0; f < frameCount; f++) {
        const p = boneLocalPosFrames[f].get(db.name) ?? dstRestLocalP.get(db.name)!;
        pVals[f * 3] = p.x;
        pVals[f * 3 + 1] = p.y;
        pVals[f * 3 + 2] = p.z;
      }
      tracks.push(new VectorKeyframeTrack(`${db.name}.position`, times, pVals));
    }
  }

  const outClip = ensureQuaternionContinuity(new AnimationClip(clipName, duration, tracks));
  const unmappedSourceBones = sourceSkeleton.bones
    .map((b) => b.name)
    .filter((n) => !match.srcToCanon.has(n));

  return {
    clip: outClip,
    targetRoot,
    targetSkeleton,
    targetProfileId: profile.id,
    sourceConvention: match.key,
    footStyle,
    mappedBoneCount: match.srcToCanon.size,
    unmappedSourceBones,
    chainResamplings,
    footSlideBefore,
    footSlideAfter,
    replanted,
  };
}
