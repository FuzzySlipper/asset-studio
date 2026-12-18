/**
 * Built-in & custom bone-map adapters for adopting foreign-rigged creatures into `@asset-studio/paracritter`.
 *
 * Data is bundled directly from `@asset-studio/paracritter-data` (`bone-maps.json` and
 * `adapters/index.json`) with zero runtime filesystem or sibling-repo path dependencies.
 */
import { PropertyBinding } from 'three';
import {
  resolveCreatureProfileForBones,
  type CreatureBoneMapOverride,
  type CreatureFamilyId,
  type FootStyleId,
} from '@asset-studio/motion';
import adapterIndexJson from '@asset-studio/paracritter-data/adapters/index.json';
import boneMapsJson from '@asset-studio/paracritter-data/bone-maps.json';
import type { CritterConformanceLevel, CritterManifest } from '../kernel/types.js';

export const BONE_MAP_SCHEMA = 'paracritter-bone-map/1' as const;

export interface AdapterChainRule {
  sourcePattern: string;
  targetPattern: string;
  indexOffset?: number;
  note?: string;
  directionNote?: string;
}

export interface AdapterUnmappedNote {
  pattern: string;
  reason: string;
}

export interface AdapterCollapsedJoint {
  canonical: string[];
  collapsedInto: string[];
  reason: string;
}

export interface CreatureBoneMapAdapter {
  schema: string;
  contractVersion: string;
  id: string;
  aliases: string[];
  convention: string;
  profile: string;
  label: string;
  targetFamily: CreatureFamilyId;
  footStyle?: { front?: FootStyleId | 'none'; hind?: FootStyleId | 'none' };
  facingOffsetDeg: number;
  originMode: string;
  sourceAxes?: { up: string; forward: string; left: string; units: string; note?: string };
  sideNotation?: string;
  hasSidecarManifest?: boolean;
  rollupPolicy: string;
  boneMap: Record<string, string>;
  chainRules?: AdapterChainRule[];
  rollupToCanonical?: Record<string, string>;
  collapsedJoints?: AdapterCollapsedJoint[];
  missingContractBones?: string[];
  unmappedSourceBones?: AdapterUnmappedNote[];
  adapterNotes?: string[];
}

export interface CreatureAdapterSummary {
  id: string;
  file: string;
  aliases: string[];
  convention: string;
  profile: string;
  label: string;
  targetFamily: string;
  facingOffsetDeg: number;
  boneCount: number;
  hasSidecarManifest: boolean;
}

export interface ResolvedCreatureAdapter {
  conformance: CritterConformanceLevel;
  adapter: CreatureBoneMapAdapter | null;
  adapterId: string;
  label: string;
  targetFamily: CreatureFamilyId;
  footStyle: FootStyleId;
  facingOffsetDeg: number;
  autoDetected: boolean;
  /** Source bone name (exact Three.js or raw glTF name) -> canonical `creature-v1` bone name. */
  srcToCanon: Record<string, string>;
  /** Canonical `creature-v1` bone name -> source bone name. */
  canonToSrc: Record<string, string>;
  /** Explicit rollup mappings (`sourceBoneName -> canonicalParentName`). */
  rollupToCanonical: Record<string, string>;
  mappedCount: number;
  unmappedSourceBones: string[];
}

export interface RawGlbMetadata {
  rawNodeNames: string[];
  rawNameBySanitized: Map<string, string>;
  skinJointNames: string[];
  animationNames: string[];
  assetExtras: Record<string, unknown> | null;
  manifestFromExtras: CritterManifest | null;
  meshCount: number;
  primitiveCount: number;
  skinCount: number;
}

const GLB_MAGIC = 0x46546c67;
const GLB_JSON_CHUNK = 0x4e4f534a;

/** Parse raw glTF JSON chunk metadata from a binary GLB buffer (preserving exact pre-sanitized node names). */
export function extractRawGlbMetadata(glbBuffer: ArrayBuffer): RawGlbMetadata {
  const empty: RawGlbMetadata = {
    rawNodeNames: [],
    rawNameBySanitized: new Map(),
    skinJointNames: [],
    animationNames: [],
    assetExtras: null,
    manifestFromExtras: null,
    meshCount: 0,
    primitiveCount: 0,
    skinCount: 0,
  };
  try {
    const bytes = new Uint8Array(glbBuffer);
    let doc: {
      asset?: { extras?: Record<string, unknown> };
      nodes?: Array<{ name?: string }>;
      meshes?: Array<{ primitives?: unknown[] }>;
      skins?: Array<{ joints?: number[] }>;
      animations?: Array<{ name?: string }>;
    } | null = null;
    if (bytes.byteLength >= 20) {
      const dv = new DataView(glbBuffer);
      if (dv.getUint32(0, true) === GLB_MAGIC && dv.getUint32(16, true) === GLB_JSON_CHUNK) {
        const len = dv.getUint32(12, true);
        if (20 + len <= bytes.byteLength) {
          doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + len)));
        }
      }
    }
    if (!doc) {
      const text = new TextDecoder().decode(bytes).trimStart();
      if (text.startsWith('{')) doc = JSON.parse(text);
    }
    if (!doc) return empty;

    const rawNodeNames: string[] = [];
    const rawNameBySanitized = new Map<string, string>();
    for (const n of doc.nodes ?? []) {
      if (!n?.name) continue;
      rawNodeNames.push(n.name);
      rawNameBySanitized.set(n.name, n.name);
      const san = PropertyBinding.sanitizeNodeName(n.name);
      if (!rawNameBySanitized.has(san)) rawNameBySanitized.set(san, n.name);
    }

    const skinJointNames: string[] = [];
    const seenJoint = new Set<string>();
    for (const sk of doc.skins ?? []) {
      for (const ji of sk.joints ?? []) {
        const nm = doc.nodes?.[ji]?.name;
        if (nm && !seenJoint.has(nm)) {
          seenJoint.add(nm);
          skinJointNames.push(nm);
        }
      }
    }

    const animationNames = (doc.animations ?? [])
      .map((a, idx) => a?.name || `clip_${idx}`)
      .filter(Boolean);

    const assetExtras =
      doc.asset?.extras && typeof doc.asset.extras === 'object'
        ? (doc.asset.extras as Record<string, unknown>)
        : null;
    const rawManifest = assetExtras?.paracritterManifest;
    const manifestFromExtras =
      rawManifest &&
      typeof rawManifest === 'object' &&
      (rawManifest as { schema?: unknown }).schema === 'paracritter-manifest/1'
        ? (rawManifest as CritterManifest)
        : null;

    let primitiveCount = 0;
    for (const m of doc.meshes ?? []) {
      primitiveCount += m?.primitives?.length ?? 0;
    }

    return {
      rawNodeNames,
      rawNameBySanitized,
      skinJointNames,
      animationNames,
      assetExtras,
      manifestFromExtras,
      meshCount: doc.meshes?.length ?? 0,
      primitiveCount,
      skinCount: doc.skins?.length ?? 0,
    };
  } catch {
    return empty;
  }
}

interface RawBoneMapConvention {
  label: string;
  sourceAxes?: { up: string; forward: string; left: string; units: string; note?: string };
  facingOffsetDeg?: number;
  originMode?: string;
  sideNotation?: string;
  profiles: Record<
    string,
    {
      targetFamily: string;
      footStyle?: { front?: string; hind?: string };
      boneMap: Record<string, string>;
      chainRules?: AdapterChainRule[];
      rollupToCanonical?: Record<string, string>;
      collapsedJoints?: AdapterCollapsedJoint[];
      missingContractBones?: string[];
      unmappedSourceBones?: AdapterUnmappedNote[];
      adapterNotes?: string[];
    }
  >;
}

const BUILTIN_ADAPTERS: CreatureBoneMapAdapter[] = [];
const ADAPTER_BY_KEY = new Map<string, CreatureBoneMapAdapter>();

function initBuiltinAdapters(): void {
  if (BUILTIN_ADAPTERS.length > 0) return;
  const conventions = (boneMapsJson as unknown as { conventions: Record<string, RawBoneMapConvention> }).conventions;
  const indexList = (adapterIndexJson as { adapters: CreatureAdapterSummary[] }).adapters;

  for (const entry of indexList) {
    const conv = conventions[entry.convention];
    const prof = conv?.profiles?.[entry.profile];
    if (!conv || !prof) continue;
    const adapter: CreatureBoneMapAdapter = {
      schema: BONE_MAP_SCHEMA,
      contractVersion: 'creature-v1',
      id: entry.id,
      aliases: [...entry.aliases],
      convention: entry.convention,
      profile: entry.profile,
      label: entry.label,
      targetFamily: prof.targetFamily as CreatureFamilyId,
      footStyle: prof.footStyle as CreatureBoneMapAdapter['footStyle'],
      facingOffsetDeg: conv.facingOffsetDeg ?? 0,
      originMode: conv.originMode ?? 'ground-plane',
      sourceAxes: conv.sourceAxes,
      sideNotation: conv.sideNotation,
      hasSidecarManifest: entry.hasSidecarManifest,
      rollupPolicy: (boneMapsJson as { rollupPolicy?: string }).rollupPolicy ?? 'walk-parent-chain',
      boneMap: { ...prof.boneMap },
      ...(prof.chainRules ? { chainRules: prof.chainRules } : {}),
      ...(prof.rollupToCanonical ? { rollupToCanonical: { ...prof.rollupToCanonical } } : {}),
      ...(prof.collapsedJoints ? { collapsedJoints: prof.collapsedJoints } : {}),
      ...(prof.missingContractBones ? { missingContractBones: prof.missingContractBones } : {}),
      ...(prof.unmappedSourceBones ? { unmappedSourceBones: prof.unmappedSourceBones } : {}),
      ...(prof.adapterNotes ? { adapterNotes: prof.adapterNotes } : {}),
    };
    BUILTIN_ADAPTERS.push(adapter);
    const keys = [
      adapter.id,
      `${adapter.convention}/${adapter.profile}`,
      `${adapter.convention}-${adapter.profile}`,
      ...adapter.aliases,
    ];
    for (const k of keys) {
      ADAPTER_BY_KEY.set(k.toLowerCase(), adapter);
    }
  }
}

/** List summary metadata for all built-in shipped bone-map adapters. */
export function listCreatureAdapters(): readonly CreatureAdapterSummary[] {
  initBuiltinAdapters();
  return (adapterIndexJson as { adapters: CreatureAdapterSummary[] }).adapters.map((a) => ({
    ...a,
    aliases: [...a.aliases],
  }));
}

/** Return the full built-in `CreatureBoneMapAdapter` objects. */
export function getAllCreatureAdapters(): readonly CreatureBoneMapAdapter[] {
  initBuiltinAdapters();
  return BUILTIN_ADAPTERS;
}

/** Look up a built-in adapter by ID or alias (case-insensitive). Returns `null` if not found. */
export function getCreatureAdapter(nameOrAlias: string): CreatureBoneMapAdapter | null {
  initBuiltinAdapters();
  const key = nameOrAlias.trim().toLowerCase();
  if (!key) return null;
  return ADAPTER_BY_KEY.get(key) ?? null;
}

/**
 * Parse a user-supplied `--bone-map` JSON document.
 * Accepts either a full `paracritter-bone-map/1` adapter object, a partial object with
 * `{ boneMap: { ... }, targetFamily?, facingOffsetDeg?, rollupToCanonical? }`, or a flat
 * `{ "srcBone": "canonicalBone" }` dictionary.
 */
export function parseCustomBoneMap(raw: unknown, fallbackId = 'custom-bone-map'): CreatureBoneMapAdapter {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Custom bone-map JSON must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const hasExplicitMap = obj.boneMap && typeof obj.boneMap === 'object' && !Array.isArray(obj.boneMap);
  const boneMap: Record<string, string> = {};
  const srcEntries = hasExplicitMap
    ? Object.entries(obj.boneMap as Record<string, unknown>)
    : Object.entries(obj).filter(([, v]) => typeof v === 'string');
  for (const [k, v] of srcEntries) {
    if (typeof v === 'string' && v.trim()) {
      boneMap[k] = v.trim();
    }
  }
  if (Object.keys(boneMap).length === 0) {
    throw new Error('Custom bone-map JSON contains no bone mappings');
  }

  const rollupToCanonical: Record<string, string> = {};
  if (obj.rollupToCanonical && typeof obj.rollupToCanonical === 'object') {
    for (const [k, v] of Object.entries(obj.rollupToCanonical as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) rollupToCanonical[k] = v.trim();
    }
  }

  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : fallbackId;
  const targetFamily =
    typeof obj.targetFamily === 'string' && obj.targetFamily.trim()
      ? (obj.targetFamily.trim() as CreatureFamilyId)
      : 'quad-v1';

  return {
    schema: typeof obj.schema === 'string' ? obj.schema : BONE_MAP_SCHEMA,
    contractVersion: 'creature-v1',
    id,
    aliases: Array.isArray(obj.aliases) ? obj.aliases.map(String) : [],
    convention: typeof obj.convention === 'string' && obj.convention.trim() ? obj.convention.trim() : 'custom',
    profile: typeof obj.profile === 'string' && obj.profile.trim() ? obj.profile.trim() : id,
    label: typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : `Custom bone-map (${id})`,
    targetFamily,
    footStyle:
      obj.footStyle && typeof obj.footStyle === 'object'
        ? (obj.footStyle as CreatureBoneMapAdapter['footStyle'])
        : undefined,
    facingOffsetDeg:
      typeof obj.facingOffsetDeg === 'number' && Number.isFinite(obj.facingOffsetDeg)
        ? obj.facingOffsetDeg
        : 0,
    originMode: typeof obj.originMode === 'string' ? obj.originMode : 'custom',
    rollupPolicy: typeof obj.rollupPolicy === 'string' ? obj.rollupPolicy : 'walk-parent-chain',
    boneMap,
    chainRules: Array.isArray(obj.chainRules) ? (obj.chainRules as AdapterChainRule[]) : undefined,
    ...(Object.keys(rollupToCanonical).length > 0 ? { rollupToCanonical } : {}),
  };
}

function applyChainRuleToName(rawName: string, rule: AdapterChainRule): string | null {
  let re: RegExp;
  try {
    re = new RegExp(rule.sourcePattern, 'i');
  } catch {
    return null;
  }
  const m = rawName.match(re);
  if (!m) return null;

  const offset = rule.indexOffset ?? 0;

  // Special multi-group patterns in bone-maps.json
  if (rule.targetPattern.includes('leg_0{k}')) {
    const partMap: Record<string, string> = { thigh: 'thigh', shin: 'shin', foot: 'paw' };
    const part = partMap[m[1]?.toLowerCase() ?? ''];
    const idx = parseInt(m[2] ?? '', 10);
    const side = m[3]?.toLowerCase();
    if (part && Number.isFinite(idx) && (side === 'l' || side === 'r')) {
      return `leg_0${idx}_${part}_${side}`;
    }
  }
  if (rule.targetPattern.includes('arm_0{k}')) {
    const partMap: Record<string, string> = { arm: 'upper', forearm: 'fore', pad: 'paw' };
    const part = partMap[m[1]?.toLowerCase() ?? ''];
    const idx = parseInt(m[2] ?? '', 10);
    const side = m[3]?.toLowerCase();
    if (part && Number.isFinite(idx) && (side === 'l' || side === 'r')) {
      return `arm_0${idx}_${part}_${side}`;
    }
  }
  if (rule.targetPattern.includes('wing_digit_0{k}_0{seg+1}_{s}')) {
    const k = parseInt(m[1] ?? '', 10);
    const seg = parseInt(m[2] ?? '', 10) + 1;
    const side = m[3]?.toLowerCase();
    if (Number.isFinite(k) && Number.isFinite(seg) && (side === 'l' || side === 'r')) {
      return `wing_digit_0${k}_0${seg}_${side}`;
    }
  }
  if (rule.targetPattern.includes('wing_digit_0{k}_tip_{s}')) {
    const k = parseInt(m[1] ?? '', 10);
    const side = m[2]?.toLowerCase();
    if (Number.isFinite(k) && (side === 'l' || side === 'r')) {
      return `wing_digit_0${k}_tip_${side}`;
    }
  }

  // Standard single-index chain pattern (e.g. `^tail(\d+)$` -> `tail_01..N`)
  const idx = parseInt(m[1] ?? '', 10) + offset;
  if (!Number.isFinite(idx) || idx < 1) return null;
  const stem = rule.targetPattern.split('_')[0];
  return `${stem}_${String(idx).padStart(2, '0')}`;
}

function evaluateAdapterAgainstBones(
  adapter: CreatureBoneMapAdapter,
  boneNames: readonly string[],
  rawNameBySanitized?: ReadonlyMap<string, string>,
): {
  srcToCanon: Record<string, string>;
  canonToSrc: Record<string, string>;
  rollupToCanonical: Record<string, string>;
  hits: number;
  unmapped: string[];
} {
  const exactMap = new Map<string, string>();
  const lowerMap = new Map<string, string>();
  const sanLowerMap = new Map<string, string>();
  for (const [srcKey, canonVal] of Object.entries(adapter.boneMap)) {
    exactMap.set(srcKey, canonVal);
    lowerMap.set(srcKey.toLowerCase(), canonVal);
    sanLowerMap.set(PropertyBinding.sanitizeNodeName(srcKey).toLowerCase(), canonVal);
  }

  const rollupExact = new Map<string, string>();
  const rollupLower = new Map<string, string>();
  if (adapter.rollupToCanonical) {
    for (const [srcKey, canonVal] of Object.entries(adapter.rollupToCanonical)) {
      rollupExact.set(srcKey, canonVal);
      rollupLower.set(srcKey.toLowerCase(), canonVal);
      rollupLower.set(PropertyBinding.sanitizeNodeName(srcKey).toLowerCase(), canonVal);
    }
  }

  const srcToCanon: Record<string, string> = {};
  const canonToSrc: Record<string, string> = {};
  const rollupToCanonical: Record<string, string> = {};
  const unmapped: string[] = [];
  let hits = 0;

  for (const bn of boneNames) {
    const raw = rawNameBySanitized?.get(bn) ?? bn;
    let canon =
      exactMap.get(raw) ??
      exactMap.get(bn) ??
      lowerMap.get(raw.toLowerCase()) ??
      lowerMap.get(bn.toLowerCase()) ??
      sanLowerMap.get(PropertyBinding.sanitizeNodeName(raw).toLowerCase()) ??
      sanLowerMap.get(bn.toLowerCase());

    if (!canon && adapter.chainRules) {
      for (const rule of adapter.chainRules) {
        const mapped = applyChainRuleToName(raw, rule) ?? applyChainRuleToName(bn, rule);
        if (mapped) {
          canon = mapped;
          break;
        }
      }
    }

    if (canon) {
      srcToCanon[bn] = canon;
      if (raw !== bn) srcToCanon[raw] = canon;
      if (!canonToSrc[canon]) canonToSrc[canon] = bn;
      hits++;
    } else {
      const rollup =
        rollupExact.get(raw) ??
        rollupExact.get(bn) ??
        rollupLower.get(raw.toLowerCase()) ??
        rollupLower.get(bn.toLowerCase());
      if (rollup) {
        rollupToCanonical[bn] = rollup;
        if (raw !== bn) rollupToCanonical[raw] = rollup;
      }
      unmapped.push(raw);
    }
  }

  return { srcToCanon, canonToSrc, rollupToCanonical, hits, unmapped };
}

const NATIVE_CREATURE_MARKERS = [
  'pelvis', 'spine_01', 'chest', 'front_upperarm_l', 'front_forearm_l', 'front_metacarpus_l', 'front_paw_l',
  'hind_thigh_l', 'hind_shin_l', 'hind_metatarsus_l', 'hind_paw_l',
  'body_01', 'body_02', 'body_03', 'body_04',
  'wing_upper_l', 'wing_fore_l', 'wing_hand_l', 'wing_upper_r', 'wing_fore_r', 'wing_hand_r',
  'abdomen_01', 'leg_01_femur_l', 'leg_01_tibia_l', 'leg_01_tarsus_l',
  'leg_01_thigh_l', 'leg_01_shin_l', 'leg_01_paw_l',
  'hind_thigh_c', 'hind_shin_c',
];

function inferFootStyleFromAdapter(
  adapter: CreatureBoneMapAdapter | null,
  canonBoneNames: ReadonlySet<string>,
): FootStyleId {
  const f = adapter?.footStyle?.front ?? adapter?.footStyle?.hind;
  if (f === 'digitigrade' || f === 'unguligrade' || f === 'plantigrade' || f === 'graviportal') {
    return f;
  }
  if (
    canonBoneNames.has('front_hoof_l') ||
    canonBoneNames.has('front_hoof_r') ||
    canonBoneNames.has('hind_hoof_l') ||
    canonBoneNames.has('hind_hoof_r')
  ) {
    return 'unguligrade';
  }
  return 'digitigrade';
}

export interface DetectCreatureAdapterOptions {
  /** Explicit built-in adapter name or alias (e.g. `rusty-dagger-horse`, `asset-pipeline-wolf`). */
  adapter?: string;
  /** Explicit custom bone-map adapter object (e.g. parsed from `--bone-map`). */
  boneMap?: CreatureBoneMapAdapter;
  /** Optional map from Three.js sanitized bone name -> original glTF node name. */
  rawNameBySanitized?: ReadonlyMap<string, string>;
  /** Optional conformance hint from glTF extras or sidecar manifest. */
  conformanceHint?: CritterConformanceLevel;
}

/**
 * Detect whether a skeleton is natively `creature-v1` conformant or matches a known foreign
 * convention adapter, returning exact bone mappings (`srcToCanon`, `canonToSrc`, rollups).
 */
export function detectCreatureAdapter(
  boneNames: readonly string[],
  options: DetectCreatureAdapterOptions = {},
): ResolvedCreatureAdapter {
  initBuiltinAdapters();

  // 1. Explicit custom bone-map override
  if (options.boneMap) {
    const ev = evaluateAdapterAgainstBones(options.boneMap, boneNames, options.rawNameBySanitized);
    const canonSet = new Set(Object.keys(ev.canonToSrc));
    return {
      conformance: 'adopted',
      adapter: options.boneMap,
      adapterId: options.boneMap.id,
      label: options.boneMap.label,
      targetFamily: options.boneMap.targetFamily,
      footStyle: inferFootStyleFromAdapter(options.boneMap, canonSet),
      facingOffsetDeg: options.boneMap.facingOffsetDeg,
      autoDetected: false,
      srcToCanon: ev.srcToCanon,
      canonToSrc: ev.canonToSrc,
      rollupToCanonical: ev.rollupToCanonical,
      mappedCount: ev.hits,
      unmappedSourceBones: ev.unmapped,
    };
  }

  // 2. Explicit built-in adapter name / alias
  if (options.adapter && options.adapter.trim()) {
    const want = options.adapter.trim();
    if (want.toLowerCase() === 'creature-v1' || want.toLowerCase() === 'conformant') {
      return buildNativeConformantResult(boneNames, options.rawNameBySanitized, false);
    }
    const found = getCreatureAdapter(want);
    if (!found) {
      const avail = BUILTIN_ADAPTERS.map((a) => a.id).join(', ');
      throw new Error(`Unknown creature bone-map adapter "${want}". Available adapters: ${avail}`);
    }
    const ev = evaluateAdapterAgainstBones(found, boneNames, options.rawNameBySanitized);
    const canonSet = new Set(Object.keys(ev.canonToSrc));
    return {
      conformance: 'adopted',
      adapter: found,
      adapterId: found.id,
      label: found.label,
      targetFamily: found.targetFamily,
      footStyle: inferFootStyleFromAdapter(found, canonSet),
      facingOffsetDeg: found.facingOffsetDeg,
      autoDetected: false,
      srcToCanon: ev.srcToCanon,
      canonToSrc: ev.canonToSrc,
      rollupToCanonical: ev.rollupToCanonical,
      mappedCount: ev.hits,
      unmappedSourceBones: ev.unmapped,
    };
  }

  // 3. Auto-detect native creature-v1 vs built-in foreign conventions
  const lowerSet = new Set<string>();
  for (const bn of boneNames) {
    const raw = options.rawNameBySanitized?.get(bn) ?? bn;
    lowerSet.add(bn.toLowerCase());
    lowerSet.add(raw.toLowerCase());
  }
  const nativeHits = NATIVE_CREATURE_MARKERS.filter((m) => lowerSet.has(m)).length;

  let bestAdapter: CreatureBoneMapAdapter | null = null;
  let bestEval: ReturnType<typeof evaluateAdapterAgainstBones> | null = null;
  let bestScore = -1;

  for (const adapter of BUILTIN_ADAPTERS) {
    const ev = evaluateAdapterAgainstBones(adapter, boneNames, options.rawNameBySanitized);
    if (ev.hits === 0) continue;
    // Prefer higher hit count, breaking ties by higher coverage ratio of the adapter's boneMap
    const coverageBonus = ev.hits / Math.max(1, Object.keys(adapter.boneMap).length);
    const score = ev.hits * 10 + coverageBonus;
    if (score > bestScore) {
      bestScore = score;
      bestAdapter = adapter;
      bestEval = ev;
    }
  }

  // Native creature-v1 wins when >= 4 canonical markers are present and beats any foreign adapter
  // (or when explicitly tagged conformant and >= 3 markers match)
  const nativeStrong =
    (nativeHits >= 4 && (!bestEval || nativeHits * 10 >= bestScore)) ||
    (options.conformanceHint === 'conformant' && nativeHits >= 3);
  if (nativeStrong) {
    return buildNativeConformantResult(boneNames, options.rawNameBySanitized, true);
  }

  if (bestAdapter && bestEval) {
    const canonSet = new Set(Object.keys(bestEval.canonToSrc));
    return {
      conformance: 'adopted',
      adapter: bestAdapter,
      adapterId: bestAdapter.id,
      label: bestAdapter.label,
      targetFamily: bestAdapter.targetFamily,
      footStyle: inferFootStyleFromAdapter(bestAdapter, canonSet),
      facingOffsetDeg: bestAdapter.facingOffsetDeg,
      autoDetected: true,
      srcToCanon: bestEval.srcToCanon,
      canonToSrc: bestEval.canonToSrc,
      rollupToCanonical: bestEval.rollupToCanonical,
      mappedCount: bestEval.hits,
      unmappedSourceBones: bestEval.unmapped,
    };
  }

  // Fallback: unmapped foreign rig treated as adopted identity
  const srcToCanon: Record<string, string> = {};
  const canonToSrc: Record<string, string> = {};
  for (const bn of boneNames) {
    srcToCanon[bn] = bn;
    canonToSrc[bn] = bn;
  }
  return {
    conformance: 'adopted',
    adapter: null,
    adapterId: 'unmapped-foreign',
    label: 'Unmapped foreign rig (identity fallback)',
    targetFamily: 'quad-v1',
    footStyle: 'digitigrade',
    facingOffsetDeg: 0,
    autoDetected: true,
    srcToCanon,
    canonToSrc,
    rollupToCanonical: {},
    mappedCount: 0,
    unmappedSourceBones: boneNames.map((bn) => options.rawNameBySanitized?.get(bn) ?? bn),
  };
}

function buildNativeConformantResult(
  boneNames: readonly string[],
  rawNameBySanitized: ReadonlyMap<string, string> | undefined,
  autoDetected: boolean,
): ResolvedCreatureAdapter {
  const srcToCanon: Record<string, string> = {};
  const canonToSrc: Record<string, string> = {};
  const rawNames: string[] = [];
  for (const bn of boneNames) {
    const raw = rawNameBySanitized?.get(bn) ?? bn;
    rawNames.push(raw);
    srcToCanon[bn] = raw;
    srcToCanon[raw] = raw;
    if (!canonToSrc[raw]) canonToSrc[raw] = bn;
  }
  const prof = resolveCreatureProfileForBones('creature-v1', rawNames);
  const canonSet = new Set(Object.keys(canonToSrc));
  return {
    conformance: 'conformant',
    adapter: null,
    adapterId: 'creature-v1',
    label: `Native creature-v1 (${prof.id})`,
    targetFamily: prof.id as CreatureFamilyId,
    footStyle: inferFootStyleFromAdapter(null, canonSet),
    facingOffsetDeg: 0,
    autoDetected,
    srcToCanon,
    canonToSrc,
    rollupToCanonical: {},
    mappedCount: boneNames.length,
    unmappedSourceBones: [],
  };
}

/** Convert a `ResolvedCreatureAdapter` into `@asset-studio/motion`'s `CreatureBoneMapOverride`. */
export function toMotionBoneMapOverride(resolved: ResolvedCreatureAdapter): CreatureBoneMapOverride {
  return {
    id: resolved.adapterId,
    targetFamily: resolved.targetFamily,
    footStyle: resolved.footStyle,
    facingOffsetDeg: resolved.facingOffsetDeg,
    boneMap: { ...resolved.srcToCanon },
    chainRules: resolved.adapter?.chainRules,
  };
}
