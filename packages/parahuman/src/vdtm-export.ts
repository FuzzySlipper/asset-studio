import {
  Bone,
  BufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
  Vector3,
} from 'three';
import { exportGLB } from './export';
import { isTailoredPiece } from './cloth/pieces';
import { holdsNeck } from './cloth/tailor';
import { getSkinnedVertex8 } from './kernel/builder';
import {
  extractClothConstraints,
  type ClothConstraintsSpec,
} from './kernel/cloth-constraints';
import type { HumanModel } from './human';

/** Exact 14-bone articulated runtime rig expected by Puppet Studio's VDTM pipeline (`orbit_vdtm.py`). */
export const VDTM_RUNTIME_BONES = [
  'pelvis',
  'spine1',
  'spine2',
  'head',
  'upperarm_r',
  'forearm_r',
  'upperarm_l',
  'forearm_l',
  'thigh_r',
  'shin_r',
  'foot_r',
  'thigh_l',
  'shin_l',
  'foot_l',
] as const;

export type VdtmRuntimeBone = (typeof VDTM_RUNTIME_BONES)[number];

export const VDTM_RUNTIME_PARENTS: readonly number[] = [
  -1, // 0 pelvis
  0,  // 1 spine1
  1,  // 2 spine2
  2,  // 3 head
  2,  // 4 upperarm_r
  4,  // 5 forearm_r
  2,  // 6 upperarm_l
  6,  // 7 forearm_l
  0,  // 8 thigh_r
  8,  // 9 shin_r
  9,  // 10 foot_r
  0,  // 11 thigh_l
  11, // 12 shin_l
  12, // 13 foot_l
];

export const VDTM_RUNTIME_BONE_INDEX: Readonly<Record<VdtmRuntimeBone, number>> = Object.fromEntries(
  VDTM_RUNTIME_BONES.map((name, idx) => [name, idx]),
) as Record<VdtmRuntimeBone, number>;

/** Rich per-triangle garment taxonomy carried by the VDTM export profile. */
export const VDTM_GARMENT_IDS = {
  skin_body: 0,
  skin_head: 1,
  skin_hand_r: 2,
  skin_hand_l: 3,
  eyes: 4,
  hair: 5,
  top: 6,
  bottom: 7,
  belt: 8,
  boots: 9,
  cloak: 10,
  tabard: 11,
  armor: 12,
  garment_cap: 13,
  coat: 14,
  waistcoat: 15,
  apron: 16,
  poncho: 17,
  hat: 18,
} as const;

export type VdtmGarmentName = keyof typeof VDTM_GARMENT_IDS;
export type VdtmGarmentId = (typeof VDTM_GARMENT_IDS)[VdtmGarmentName];

export type VdtmClothPieceType = 'robe_skirt' | 'cape' | 'tabard' | 'sleeves' | 'long_hair_hood';

export interface VdtmClothPiece {
  type: VdtmClothPieceType;
  sourceMesh: string;
  parentBone: VdtmRuntimeBone;
  triIndices: number[];
  vertexIndices: number[];
  /** Per-vertex looseness ramp in [0, 1] aligned 1:1 with vertexIndices. */
  looseness: number[];
}

export interface VdtmPartRange {
  name: string;
  garmentId: VdtmGarmentId;
  garmentName: VdtmGarmentName;
  vertStart: number;
  vertCount: number;
  triStart: number;
  triCount: number;
  /** Non-overlapping packed atlas tile `[uMin, vMin, uMax, vMax]` in `[0, 1]`. */
  uvRect?: [number, number, number, number];
  /**
   * The bounds of this part's own UVs before packing. A texture laid out in those UVs (a skin
   * painted in the mesh pack's layout, say) lands in `uvRect` by mapping these bounds onto it.
   */
  uvSource?: [number, number, number, number];
  /** Structural cloth physics metadata (layer order, seam pairs, fold/pleat hinges, tack closures) for NeDO drape. */
  clothConstraints?: ClothConstraintsSpec;
}

export interface VdtmExportStats {
  skinTrisBefore: number;
  skinTrisCulled: number;
  skinCullPct: number;
  garmentOpenLoopsClosed: number;
  garmentCapTris: number;
  mittenHands: boolean;
  mittenHandTris: number;
  totalVerts: number;
  totalTris: number;
  sourceBoneCount: number;
  runtimeBoneCount: number;
  clothPieceCount: number;
}

export interface VdtmSourceBuild {
  /** Short git commit hash of the rusty-human tree that produced this export (null if unavailable). */
  commit: string | null;
  /** Whether the rusty-human working tree had uncommitted changes at export time (null if unavailable). */
  dirty: boolean | null;
}

export interface VdtmMetadata {
  schema: 'parahuman-vdtm/1';
  backend: 'rusty-human';
  /** Provenance stamp of the rusty-human checkout that generated this export. */
  source_build?: VdtmSourceBuild;
  unified_body: true;
  outer_shell_only: true;
  rig_profile: string;
  height_m: number;
  bone_names: readonly VdtmRuntimeBone[];
  bone_parents: readonly number[];
  rest_pivots: [number, number, number][];
  joints: Record<string, [number, number, number]>;
  sockets: Record<string, [number, number, number]>;
  garment_id_table: Readonly<Record<VdtmGarmentName, VdtmGarmentId>>;
  part_ranges: VdtmPartRange[];
  /** Backwards-compatible 4-part semantic IDs (`0=body, 1=head, 2=hand_r, 3=hand_l`). */
  tri_part_ids: number[];
  /** Rich per-triangle garment IDs (`0..13`, see `garment_id_table`). */
  tri_garment_ids: number[];
  /** Collapsed 14-bone runtime weights (4 influences per vertex, Uint8 indices + Float32 normalized weights). */
  vertex_bone_ids_b64: string;
  vertex_bone_weights_b64: string;
  /** Explicit cloth piece masks & looseness ramps for `orbit_cloth`. */
  cloth_pieces: VdtmClothPiece[];
  cloth_config: Array<{ type: VdtmClothPieceType; source_mesh: string; parent_bone: VdtmRuntimeBone }>;
  stats: VdtmExportStats;
}

export interface VdtmExportOptions {
  /** Cull skin triangles covered beneath opaque garments/boots/armor (default true). */
  cullCoveredSkin?: boolean;
  /** Close open garment boundary loops with inward-recessed caps instead of shell doubling (default true). */
  closeGarmentOpenings?: boolean;
  /**
   * Replace the five separated fingers on each hand with a closed-finger mitten blade +
   * sculpted thumb fitted to the posed hand silhouette (default false). Ideal for VDTM
   * orbit painting projection where painted fingers drift slightly across angles.
   */
  mittenHands?: boolean;
  /** Optional git provenance stamp `{ commit, dirty }` forwarded into `metadata.source_build`. */
  sourceBuild?: VdtmSourceBuild;
}

export interface VdtmExportResult {
  glb: ArrayBuffer;
  metadata: VdtmMetadata;
  /** Raw typed arrays for direct programmatic inspection / tests. */
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  runtimeBoneIds: Uint8Array;
  runtimeBoneWeights: Float32Array;
  triPartIds: Uint8Array;
  triGarmentIds: Uint8Array;
}

// ── 1. Deterministic 123-bone MPFB & 52-bone legacy -> 14 VDTM runtime bone collapse ──

const DIRECT_BONE_MAP: Readonly<Record<string, VdtmRuntimeBone>> = {
  // MPFB 123-bone names
  Root: 'pelvis',
  pelvis: 'pelvis',
  spine_01: 'spine1',
  spine_02: 'spine1',
  spine_03: 'spine2',
  spine_04: 'spine2',
  spine_05: 'spine2',
  clavicle_l: 'spine2',
  clavicle_r: 'spine2',
  breast_l: 'spine2',
  breast_r: 'spine2',
  neck_01: 'head',
  head: 'head',
  upperarm_l: 'upperarm_l',
  upperarm_twist_01_l: 'upperarm_l',
  upperarm_twist_02_l: 'upperarm_l',
  lowerarm_l: 'forearm_l',
  lowerarm_twist_01_l: 'forearm_l',
  lowerarm_twist_02_l: 'forearm_l',
  hand_l: 'forearm_l',
  upperarm_r: 'upperarm_r',
  upperarm_twist_01_r: 'upperarm_r',
  upperarm_twist_02_r: 'upperarm_r',
  lowerarm_r: 'forearm_r',
  lowerarm_twist_01_r: 'forearm_r',
  lowerarm_twist_02_r: 'forearm_r',
  hand_r: 'forearm_r',
  thigh_l: 'thigh_l',
  thigh_twist_01_l: 'thigh_l',
  thigh_twist_02_l: 'thigh_l',
  calf_l: 'shin_l',
  calf_twist_01_l: 'shin_l',
  calf_twist_02_l: 'shin_l',
  foot_l: 'foot_l',
  ball_l: 'foot_l',
  thigh_r: 'thigh_r',
  thigh_twist_01_r: 'thigh_r',
  thigh_twist_02_r: 'thigh_r',
  calf_r: 'shin_r',
  calf_twist_01_r: 'shin_r',
  calf_twist_02_r: 'shin_r',
  foot_r: 'foot_r',
  ball_r: 'foot_r',
  // MPFB helper bones
  h_lowbelly: 'pelvis',
  h_lowback: 'pelvis',
  h_belly: 'spine1',
  h_neckfront: 'spine2',
  h_neckback: 'spine2',
  h_glute_l: 'pelvis',
  h_glutelow_l: 'pelvis',
  h_groin_l: 'pelvis',
  h_hipside_l: 'pelvis',
  h_glute_r: 'pelvis',
  h_glutelow_r: 'pelvis',
  h_groin_r: 'pelvis',
  h_hipside_r: 'pelvis',
  h_pec_l: 'spine2',
  h_lat_l: 'spine2',
  h_scap_l: 'spine2',
  h_trap_l: 'spine2',
  h_armpit_l: 'spine2',
  h_pec_r: 'spine2',
  h_lat_r: 'spine2',
  h_scap_r: 'spine2',
  h_trap_r: 'spine2',
  h_armpit_r: 'spine2',
  h_deltoid_l: 'upperarm_l',
  h_deltfront_l: 'upperarm_l',
  h_deltrear_l: 'upperarm_l',
  h_armtop_l: 'upperarm_l',
  h_bicep_l: 'upperarm_l',
  h_elbow_l: 'forearm_l',
  h_forearm_l: 'forearm_l',
  h_deltoid_r: 'upperarm_r',
  h_deltfront_r: 'upperarm_r',
  h_deltrear_r: 'upperarm_r',
  h_armtop_r: 'upperarm_r',
  h_bicep_r: 'upperarm_r',
  h_elbow_r: 'forearm_r',
  h_forearm_r: 'forearm_r',
  h_thighfront_l: 'thigh_l',
  h_thighback_l: 'thigh_l',
  h_thighmid_l: 'thigh_l',
  h_thighin_l: 'thigh_l',
  h_hamstring_l: 'thigh_l',
  h_knee_l: 'shin_l',
  h_kneeback_l: 'shin_l',
  h_thighfront_r: 'thigh_r',
  h_thighback_r: 'thigh_r',
  h_thighmid_r: 'thigh_r',
  h_thighin_r: 'thigh_r',
  h_hamstring_r: 'thigh_r',
  h_knee_r: 'shin_r',
  h_kneeback_r: 'shin_r',
  // Legacy 52-bone names
  hips: 'pelvis',
  spine: 'spine1',
  chest: 'spine2',
  neck: 'head',
  'shoulder.L': 'spine2',
  'shoulder.R': 'spine2',
  'upperarm.L': 'upperarm_l',
  'forearm.L': 'forearm_l',
  'hand.L': 'forearm_l',
  'upperarm.R': 'upperarm_r',
  'forearm.R': 'forearm_r',
  'hand.R': 'forearm_r',
  'thigh.L': 'thigh_l',
  'shin.L': 'shin_l',
  'foot.L': 'foot_l',
  'toe.L': 'foot_l',
  'thigh.R': 'thigh_r',
  'shin.R': 'shin_r',
  'foot.R': 'foot_r',
  'toe.R': 'foot_r',
};

/** Deterministically map any MPFB 123-bone or legacy 52-bone name to its VDTM runtime bone index [0..13]. */
export function mapSourceBoneToVdtmRuntime(boneName: string, parentBone?: Bone | null): number {
  const direct = DIRECT_BONE_MAP[boneName];
  if (direct) return VDTM_RUNTIME_BONE_INDEX[direct];

  // Pattern rules for fingers, eyes, toes, etc.
  if (/^(index|middle|ring|pinky|thumb)_(?:0[123]|1|2|3)_l$/i.test(boneName) || /\.(index|middle|ring|pinky|thumb)\..*\.L$/i.test(boneName) || /^(index|middle|ring|pinky|thumb)\.[123]\.L$/i.test(boneName)) {
    return VDTM_RUNTIME_BONE_INDEX.forearm_l;
  }
  if (/^(index|middle|ring|pinky|thumb)_(?:0[123]|1|2|3)_r$/i.test(boneName) || /\.(index|middle|ring|pinky|thumb)\..*\.R$/i.test(boneName) || /^(index|middle|ring|pinky|thumb)\.[123]\.R$/i.test(boneName)) {
    return VDTM_RUNTIME_BONE_INDEX.forearm_r;
  }
  if (/^(eye|jaw|brow|ear|tongue)/i.test(boneName)) return VDTM_RUNTIME_BONE_INDEX.head;
  if (/^wing_/i.test(boneName)) return VDTM_RUNTIME_BONE_INDEX.spine2;
  if (/^(tail|coil|spider)_/i.test(boneName)) return VDTM_RUNTIME_BONE_INDEX.pelvis;
  if (/^toe.*_l$/i.test(boneName) || /^toe.*\.L$/i.test(boneName)) return VDTM_RUNTIME_BONE_INDEX.foot_l;
  if (/^toe.*_r$/i.test(boneName) || /^toe.*\.R$/i.test(boneName)) return VDTM_RUNTIME_BONE_INDEX.foot_r;

  // Walk bone parent hierarchy until hitting a mapped bone
  let cur: Bone | null | undefined = parentBone;
  let guard = 0;
  while (cur && guard++ < 16) {
    const m = DIRECT_BONE_MAP[cur.name];
    if (m) return VDTM_RUNTIME_BONE_INDEX[m];
    cur = cur.parent instanceof Bone ? cur.parent : null;
  }
  return VDTM_RUNTIME_BONE_INDEX.pelvis;
}

function collapseVertexWeights(
  mesh: Mesh,
  vertexIndex: number,
  boneToRuntime: Int32Array | null,
  fallbackRuntimeBone: number,
): { ids: [number, number, number, number]; weights: [number, number, number, number] } {
  const buckets = new Float64Array(VDTM_RUNTIME_BONES.length);
  if (mesh instanceof SkinnedMesh && boneToRuntime) {
    const g = mesh.geometry;
    const si0 = g.getAttribute('skinIndex');
    const sw0 = g.getAttribute('skinWeight');
    const si1 = g.getAttribute('JOINTS_1');
    const sw1 = g.getAttribute('WEIGHTS_1');
    if (si0 && sw0) {
      for (let k = 0; k < 4; k++) {
        const w = sw0.getComponent(vertexIndex, k);
        if (w <= 0) continue;
        const b = si0.getComponent(vertexIndex, k);
        const rb = b >= 0 && b < boneToRuntime.length ? boneToRuntime[b] : fallbackRuntimeBone;
        buckets[rb] += w;
      }
    }
    if (si1 && sw1) {
      for (let k = 0; k < 4; k++) {
        const w = sw1.getComponent(vertexIndex, k);
        if (w <= 0) continue;
        const b = si1.getComponent(vertexIndex, k);
        const rb = b >= 0 && b < boneToRuntime.length ? boneToRuntime[b] : fallbackRuntimeBone;
        buckets[rb] += w;
      }
    }
  }

  // Pick top 4 non-zero runtime bones and normalize
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < buckets.length; i++) {
    if (buckets[i] > 1e-5) pairs.push([i, buckets[i]]);
  }
  if (!pairs.length) {
    return { ids: [fallbackRuntimeBone, 0, 0, 0], weights: [1, 0, 0, 0] };
  }
  pairs.sort((a, b) => b[1] - a[1]);
  const top = pairs.slice(0, 4);
  const sum = top.reduce((acc, [, w]) => acc + w, 0) || 1;
  const ids: [number, number, number, number] = [0, 0, 0, 0];
  const weights: [number, number, number, number] = [0, 0, 0, 0];
  for (let k = 0; k < top.length; k++) {
    ids[k] = top[k][0];
    weights[k] = top[k][1] / sum;
  }
  return { ids, weights };
}

// ── 2. Garment & 4-part semantic classification ──────────────────────────────

export function classifyMeshGarment(part: string): VdtmGarmentName {
  // The inside of thick cloth belongs to its garment.
  const name = part.replace(/^(garment\.[a-z]+)\.lining$|^(garment\.boots)\.[a-z]+$/, '$1$2');
  if (name === 'body.skin') return 'skin_body';
  if (name === 'body.head' || name === 'body.neck') return 'skin_head';
  if (name === 'body.hand.L') return 'skin_hand_l';
  if (name === 'body.hand.R') return 'skin_hand_r';
  if (/^eye|^face\.eye|^iris|^sclera|^pupil|^mouth\.interior/i.test(name)) return 'eyes';
  if (name === 'wig' || /^(hair|brow|facial|bang|ponytail)/i.test(name)) return 'hair';
  if (/^garment\.(tunic|robe|shirt|longsleeve|tee|tank|jerkin|captured)(\.(pieces|buttons))?$/.test(name) || /^outfit\.(top|sleeve)/.test(name)) return 'top';
  if (/^garment\.(trousers|breeches|jeans|shorts|skirt|kilt|loincloth)$/.test(name) || /^outfit\.(pant|pelvis)/.test(name)) return 'bottom';
  if (name === 'garment.belt' || name === 'outfit.belt') return 'belt';
  if (name === 'garment.boots' || name === 'garment.sneakers' || /^outfit\.(shoe|sole|laces)/.test(name)) return 'boots';
  if (name === 'garment.cloak') return 'cloak';
  if (name === 'garment.tabard') return 'tabard';
  if (name === 'garment.poncho') return 'poncho';
  // Lapels, cuffs and buttons belong to the coat they hang on.
  if (/^garment\.coat(\.|$)/.test(name)) return 'coat';
  if (/^garment\.waistcoat(\.|$)/.test(name)) return 'waistcoat';
  if (name === 'garment.apron') return 'apron';
  if (/^garment\.hat(\.|$)/.test(name)) return 'hat';
  if (/^armor\./.test(name)) return 'armor';
  return 'skin_body';
}

function fallbackBoneForMesh(mesh: Mesh): number {
  const n = mesh.name;
  if (/^(eye|hair|brow|facial|wig|body\.head|face\.|mouth\.interior|garment\.hat|head\.tusks|fantasy\.horns)/i.test(n)) return VDTM_RUNTIME_BONE_INDEX.head;
  if (/^fantasy\.wings/i.test(n)) return VDTM_RUNTIME_BONE_INDEX.spine2;
  if (/^fantasy\.(tail|lower)/i.test(n)) return VDTM_RUNTIME_BONE_INDEX.pelvis;
  let cur = mesh.parent;
  while (cur) {
    if (cur instanceof Bone) return mapSourceBoneToVdtmRuntime(cur.name, cur.parent instanceof Bone ? cur.parent : null);
    if (cur.name === 'head-details' || cur.name === 'hair') return VDTM_RUNTIME_BONE_INDEX.head;
    cur = cur.parent;
  }
  return VDTM_RUNTIME_BONE_INDEX.pelvis;
}

// ── 3. Covered skin culling (outer shell only) ───────────────────────────────

interface ExtractedMesh {
  name: string;
  mesh: Mesh;
  garmentName: VdtmGarmentName;
  garmentId: VdtmGarmentId;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  runtimeIds: Uint8Array;
  runtimeWeights: Float32Array;
  /** Per-vertex MPFB region (-1 if not MPFB skin). */
  mpfbRegion: Int8Array;
  color: [number, number, number];
}

function computeSmoothNormals(pos: Float32Array, idx: Uint32Array): Float32Array {
  const n = new Float32Array(pos.length);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    n[a] += nx; n[a + 1] += ny; n[a + 2] += nz;
    n[b] += nx; n[b + 1] += ny; n[b + 2] += nz;
    n[c] += nx; n[c + 1] += ny; n[c + 2] += nz;
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
  }
  return n;
}

function cullCoveredSkinMesh(
  skin: ExtractedMesh,
  coverMeshes: readonly ExtractedMesh[],
  hasFootwear: boolean,
  neckCutoffY: number,
): { keptIndices: Uint32Array; culledTris: number; totalTris: number } {
  const totalTris = skin.indices.length / 3;
  if (!coverMeshes.length || totalTris === 0) {
    return { keptIndices: skin.indices, culledTris: 0, totalTris };
  }

  // Build spatial hash of opaque garment sample points (vertices + triangle centroids)
  const cell = 0.032;
  const inv = 1 / cell;
  const grid = new Map<string, number[]>();
  const samplePts: number[] = [];
  const key = (ix: number, iy: number, iz: number) => `${ix},${iy},${iz}`;
  const addSample = (x: number, y: number, z: number) => {
    const id = samplePts.length / 3;
    samplePts.push(x, y, z);
    const k = key(Math.floor(x * inv), Math.floor(y * inv), Math.floor(z * inv));
    let bucket = grid.get(k);
    if (!bucket) grid.set(k, (bucket = []));
    bucket.push(id);
  };

  for (const cm of coverMeshes) {
    const p = cm.positions;
    for (let i = 0; i < p.length; i += 3) addSample(p[i], p[i + 1], p[i + 2]);
    const ix = cm.indices;
    for (let t = 0; t < ix.length; t += 3) {
      const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
      addSample(
        (p[a] + p[b] + p[c]) / 3,
        (p[a + 1] + p[b + 1] + p[c + 1]) / 3,
        (p[a + 2] + p[b + 2] + p[c + 2]) / 3,
      );
    }
  }

  const nV = skin.positions.length / 3;
  const covered = new Uint8Array(nV);
  const sp = skin.positions;
  const sn = skin.normals;
  const reg = skin.mpfbRegion;

  for (let v = 0; v < nV; v++) {
    const r = reg[v];
    // Never cull exposed face/head (above neck cutoff) or hands!
    if (r === 5 || r === 6) continue;
    const vx = sp[v * 3], vy = sp[v * 3 + 1], vz = sp[v * 3 + 2];
    if ((r === 1 || skin.garmentName === 'skin_head') && vy > neckCutoffY) continue;
    // Foot vertices are fully enclosed whenever wearing shoes/boots
    if (hasFootwear && (r === 9 || r === 10)) {
      covered[v] = 1;
      continue;
    }

    const nx = sn[v * 3], ny = sn[v * 3 + 1], nz = sn[v * 3 + 2];
    const gx = Math.floor(vx * inv), gy = Math.floor(vy * inv), gz = Math.floor(vz * inv);
    let hit = false;
    for (let dx = -2; dx <= 2 && !hit; dx++) {
      for (let dy = -2; dy <= 2 && !hit; dy++) {
        for (let dz = -2; dz <= 2 && !hit; dz++) {
          const bucket = grid.get(key(gx + dx, gy + dy, gz + dz));
          if (!bucket) continue;
          for (const sid of bucket) {
            const o = sid * 3;
            const px = samplePts[o] - vx;
            const py = samplePts[o + 1] - vy;
            const pz = samplePts[o + 2] - vz;
            const d2 = px * px + py * py + pz * pz;
            if (d2 > 0.036 * 0.036) continue;
            const alongN = px * nx + py * ny + pz * nz;
            if (alongN < 0.0005 || alongN > 0.034) continue;
            const perp2 = d2 - alongN * alongN;
            if (perp2 <= 0.016 * 0.016) {
              hit = true;
              break;
            }
          }
        }
      }
    }
    if (hit) covered[v] = 1;
  }

  // Erode coverage by 5 vertex rings (~4-5cm) so skin continues well inside every collar,
  // sleeve cuff, and tunic hem from first-person and low camera angles before culling deep interior skin.
  let eroded = new Uint8Array(covered);
  const idx = skin.indices;
  for (let pass = 0; pass < 5; pass++) {
    const next = new Uint8Array(eroded);
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      if (!eroded[a] || !eroded[b] || !eroded[c]) {
        next[a] = 0;
        next[b] = 0;
        next[c] = 0;
      }
    }
    eroded = next;
  }

  const kept: number[] = [];
  let culledTris = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    if (eroded[a] && eroded[b] && eroded[c]) {
      culledTris++;
    } else {
      kept.push(a, b, c);
    }
  }
  return { keptIndices: new Uint32Array(kept), culledTris, totalTris };
}

// ── 4. Close open garment boundary loops with inward-recessed caps ───────────

interface CapGeometry {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  runtimeIds: Uint8Array;
  runtimeWeights: Float32Array;
  loopsClosed: number;
}

/**
 * Find closed open-boundary loops on a single-sided garment mesh (collar, sleeve cuffs,
 * hems, boot rim) and seal them with an inward-recessed bevel ring + cap so backface
 * culling (`wgpu::Face::Back`) sees solid garment openings without doubling the shell.
 */
function buildOpeningCaps(m: ExtractedMesh): CapGeometry {
  // Weld coincident UV-seam vertices by quantized 3D position so boundary loop tracing is continuous.
  const nV = m.positions.length / 3;
  const posToWeld = new Map<string, number>();
  const vertToWeld = new Int32Array(nV);
  const weldRep: number[] = [];
  for (let v = 0; v < nV; v++) {
    const k = `${Math.round(m.positions[v * 3] * 2000)},${Math.round(m.positions[v * 3 + 1] * 2000)},${Math.round(m.positions[v * 3 + 2] * 2000)}`;
    let w = posToWeld.get(k);
    if (w === undefined) {
      w = weldRep.length;
      posToWeld.set(k, w);
      weldRep.push(v);
    }
    vertToWeld[v] = w;
  }

  const directed = new Set<string>();
  const edgeList: Array<[number, number]> = [];
  const idx = m.indices;
  for (let t = 0; t < idx.length; t += 3) {
    const tri = [vertToWeld[idx[t]], vertToWeld[idx[t + 1]], vertToWeld[idx[t + 2]]];
    for (let e = 0; e < 3; e++) {
      const a = tri[e], b = tri[(e + 1) % 3];
      if (a === b) continue;
      directed.add(`${a}_${b}`);
      edgeList.push([a, b]);
    }
  }

  const nextMap = new Map<number, number[]>();
  for (const [a, b] of edgeList) {
    if (!directed.has(`${b}_${a}`)) {
      let arr = nextMap.get(a);
      if (!arr) nextMap.set(a, (arr = []));
      arr.push(b);
    }
  }

  const usedEdges = new Set<string>();
  const loops: number[][] = [];
  for (const [start, outs] of nextMap) {
    for (const firstNext of outs) {
      const firstKey = `${start}_${firstNext}`;
      if (usedEdges.has(firstKey)) continue;
      const loop: number[] = [start];
      let prev = start;
      let cur = firstNext;
      usedEdges.add(firstKey);
      let steps = 0;
      while (cur !== start && steps++ < 4096) {
        loop.push(cur);
        const candidates = nextMap.get(cur);
        if (!candidates || !candidates.length) break;
        let chosen: number | undefined;
        for (const cand of candidates) {
          if (!usedEdges.has(`${cur}_${cand}`) && cand !== prev) {
            chosen = cand;
            break;
          }
        }
        if (chosen === undefined) break;
        usedEdges.add(`${cur}_${chosen}`);
        prev = cur;
        cur = chosen;
      }
      if (cur === start && loop.length >= 6) {
        loops.push(loop);
      }
    }
  }

  const capPos: number[] = [];
  const capUv: number[] = [];
  const capIds: number[] = [];
  const capWts: number[] = [];
  const capIdx: number[] = [];
  let loopsClosed = 0;

  // Build vertex adjacency on welded mesh so each opening loop can compute its true inward axial direction
  // (pointing into the garment cavity rather than sitting flat across the hem/cuff plane).
  const adj = new Map<number, Set<number>>();
  const addAdj = (u: number, v: number) => {
    let s = adj.get(u);
    if (!s) adj.set(u, (s = new Set<number>()));
    s.add(v);
  };
  for (let t = 0; t < idx.length; t += 3) {
    const a = vertToWeld[idx[t]], b = vertToWeld[idx[t + 1]], c = vertToWeld[idx[t + 2]];
    addAdj(a, b); addAdj(b, a);
    addAdj(b, c); addAdj(c, b);
    addAdj(c, a); addAdj(a, c);
  }

  for (const loop of loops) {
    // Skip very large outer borders (e.g., full cloak perimeter > 2.6m) that aren't tubular openings
    let perim = 0;
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < loop.length; i++) {
      const ra = weldRep[loop[i]];
      const rb = weldRep[loop[(i + 1) % loop.length]];
      perim += Math.hypot(
        m.positions[rb * 3] - m.positions[ra * 3],
        m.positions[rb * 3 + 1] - m.positions[ra * 3 + 1],
        m.positions[rb * 3 + 2] - m.positions[ra * 3 + 2],
      );
      cx += m.positions[ra * 3];
      cy += m.positions[ra * 3 + 1];
      cz += m.positions[ra * 3 + 2];
    }
    if (perim > 2.4 || perim < 0.04) continue;
    cx /= loop.length;
    cy /= loop.length;
    cz /= loop.length;

    // Estimate the garment's inward axis at this opening from loop vertices -> interior neighbors
    const loopSet = new Set<number>(loop);
    let ax = 0, ay = 0, az = 0;
    let axCount = 0;
    for (let i = 0; i < loop.length; i++) {
      const w = loop[i];
      const rw = weldRep[w];
      const wx = m.positions[rw * 3], wy = m.positions[rw * 3 + 1], wz = m.positions[rw * 3 + 2];
      const nbrs = adj.get(w);
      if (!nbrs) continue;
      for (const nb of nbrs) {
        if (loopSet.has(nb)) continue;
        const rn = weldRep[nb];
        ax += m.positions[rn * 3] - wx;
        ay += m.positions[rn * 3 + 1] - wy;
        az += m.positions[rn * 3 + 2] - wz;
        axCount++;
      }
    }
    const axLen = Math.hypot(ax, ay, az);
    if (axCount > 0 && axLen > 1e-6) {
      ax /= axLen;
      ay /= axLen;
      az /= axLen;
    } else {
      ax = 0; ay = 1; az = 0;
    }

    const k = loop.length;
    const isNeckCollar = (m.garmentName === 'top' || m.garmentName === 'tabard' || m.garmentName === 'poncho' || m.garmentName === 'coat' || m.garmentName === 'waistcoat') && ay < -0.30;
    const isWideHem = perim > 0.62 || isNeckCollar;
    const lipInsetFrac = isNeckCollar
      ? 0.03
      : isWideHem
        ? Math.min(0.06, Math.max(0.025, 0.005 / Math.max(0.08, perim / (2 * Math.PI))))
        : Math.min(0.14, Math.max(0.05, 0.005 / Math.max(0.03, perim / (2 * Math.PI))));
    const recessDepth = isNeckCollar ? 0.018 : isWideHem ? 0.038 : 0.030;

    // Build an orthonormal basis (e1, e2) perpendicular to the cavity axis (ax, ay, az)
    // and sample the parent garment's innermost radial envelope along [0, recessDepth + 0.015]
    // so Ring 1 (lip) and Ring 2 (inner lining wall) stay STRICTLY inside the draped parent
    // garment even when a belted waist or pleated skirt curves inward above the hem.
    let e1x = Math.abs(ay) < 0.9 ? 0 : 1;
    let e1y = Math.abs(ay) < 0.9 ? 1 : 0;
    let e1z = 0;
    // Gram-Schmidt e1 against a
    const d1 = e1x * ax + e1y * ay + e1z * az;
    e1x -= d1 * ax; e1y -= d1 * ay; e1z -= d1 * az;
    const e1l = Math.hypot(e1x, e1y, e1z) || 1;
    e1x /= e1l; e1y /= e1l; e1z /= e1l;
    const e2x = ay * e1z - az * e1y;
    const e2y = az * e1x - ax * e1z;
    const e2z = ax * e1y - ay * e1x;

    const envSlices = 10;
    const envAngles = 48;
    const envDepthMax = recessDepth + 0.016;
    const envMinR = new Float32Array(envSlices * envAngles).fill(Infinity);
    const maxLoopR = (() => {
      let mr = 0;
      for (let i = 0; i < k; i++) {
        const rep = weldRep[loop[i]];
        const dx = m.positions[rep * 3] - cx, dy = m.positions[rep * 3 + 1] - cy, dz = m.positions[rep * 3 + 2] - cz;
        const p1 = dx * e1x + dy * e1y + dz * e1z;
        const p2 = dx * e2x + dy * e2y + dz * e2z;
        const r = Math.hypot(p1, p2);
        if (r > mr) mr = r;
      }
      return mr;
    })();

    const splatParent = (px: number, py: number, pz: number) => {
      const dx = px - cx, dy = py - cy, dz = pz - cz;
      const along = dx * ax + dy * ay + dz * az;
      if (along < -0.012 || along > envDepthMax) return;
      const p1 = dx * e1x + dy * e1y + dz * e1z;
      const p2 = dx * e2x + dy * e2y + dz * e2z;
      const r = Math.hypot(p1, p2);
      if (r > maxLoopR * 1.45 + 0.05) return;
      const si = Math.max(0, Math.min(envSlices - 1, Math.floor((Math.max(0, along) / envDepthMax) * envSlices)));
      let ang = Math.atan2(p2, p1);
      if (ang < 0) ang += Math.PI * 2;
      const ai = Math.floor((ang / (Math.PI * 2)) * envAngles) % envAngles;
      const idx = si * envAngles + ai;
      if (r < envMinR[idx]) envMinR[idx] = r;
    };

    for (let t = 0; t < m.indices.length; t += 3) {
      const ia = m.indices[t] * 3, ib = m.indices[t + 1] * 3, ic = m.indices[t + 2] * 3;
      const pax = m.positions[ia], pay = m.positions[ia + 1], paz = m.positions[ia + 2];
      const pbx = m.positions[ib], pby = m.positions[ib + 1], pbz = m.positions[ib + 2];
      const pcx = m.positions[ic], pcy = m.positions[ic + 1], pcz = m.positions[ic + 2];
      splatParent(pax, pay, paz);
      splatParent(pbx, pby, pbz);
      splatParent(pcx, pcy, pcz);
      splatParent((pax + pbx) * 0.5, (pay + pby) * 0.5, (paz + pbz) * 0.5);
      splatParent((pbx + pcx) * 0.5, (pby + pcy) * 0.5, (pbz + pcz) * 0.5);
      splatParent((pcx + pax) * 0.5, (pcy + pay) * 0.5, (pcz + paz) * 0.5);
      splatParent((pax + pbx + pcx) / 3, (pay + pby + pcy) / 3, (paz + pbz + pcz) / 3);
    }

    // Fill sparse bins conservatively (taking minimum of neighboring bins so inward pleats are never under-clamped)
    for (let pass = 0; pass < 2; pass++) {
      const copy = Float32Array.from(envMinR);
      for (let si = 0; si < envSlices; si++) {
        for (let ai = 0; ai < envAngles; ai++) {
          const idx = si * envAngles + ai;
          if (Number.isFinite(copy[idx])) continue;
          let best = Infinity;
          for (const [ds, da] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
            const ns = si + ds;
            if (ns < 0 || ns >= envSlices) continue;
            const na = (ai + da + envAngles) % envAngles;
            const v = copy[ns * envAngles + na];
            if (v < best) best = v;
          }
          if (Number.isFinite(best)) envMinR[idx] = best;
        }
      }
    }

    const clampInsideParent = (
      px: number,
      py: number,
      pz: number,
      minClear: number,
      maxAllowedR?: number,
    ): [number, number, number] => {
      const dx = px - cx, dy = py - cy, dz = pz - cz;
      const along = dx * ax + dy * ay + dz * az;
      const p1 = dx * e1x + dy * e1y + dz * e1z;
      const p2 = dx * e2x + dy * e2y + dz * e2z;
      const r = Math.hypot(p1, p2);
      if (r < 1e-5) return [px, py, pz];
      let ang = Math.atan2(p2, p1);
      if (ang < 0) ang += Math.PI * 2;
      const ai = Math.floor((ang / (Math.PI * 2)) * envAngles) % envAngles;
      const sMax = Math.max(0, Math.min(envSlices - 1, Math.ceil((Math.max(0, along) / envDepthMax) * (envSlices - 1))));
      // Take the minimum parent radius across slices up to `along` and immediate angular neighbors
      // so the lining wall never clips through a local pleat or inward waist taper.
      let parentR = Infinity;
      for (let si = Math.max(0, sMax - 1); si <= Math.min(envSlices - 1, sMax + 1); si++) {
        for (let da = -1; da <= 1; da++) {
          const na = (ai + da + envAngles) % envAngles;
          const v = envMinR[si * envAngles + na];
          if (v < parentR) parentR = v;
        }
      }
      let targetR = r;
      if (Number.isFinite(parentR)) {
        targetR = Math.min(targetR, Math.max(0.012, parentR - minClear));
      }
      if (maxAllowedR !== undefined) {
        targetR = Math.min(targetR, Math.max(0.012, maxAllowedR));
      }
      if (targetR >= r - 1e-6) return [px, py, pz];
      const sc = targetR / r;
      const np1 = p1 * sc;
      const np2 = p2 * sc;
      return [
        cx + ax * along + e1x * np1 + e2x * np2,
        cy + ay * along + e1y * np1 + e2y * np2,
        cz + az * along + e1z * np1 + e2z * np2,
      ];
    };

    const pushVert = (px: number, py: number, pz: number, u: number, v: number, rep: number) => {
      capPos.push(px, py, pz);
      capUv.push(u, v);
      for (let b = 0; b < 4; b++) {
        capIds.push(m.runtimeIds[rep * 4 + b]);
        capWts.push(m.runtimeWeights[rep * 4 + b]);
      }
    };

    // Ring 0: outer cloth rim (coincident with garment boundary)
    const baseOuter = capPos.length / 3;
    const outerR = new Float32Array(k);
    for (let i = 0; i < k; i++) {
      const rep = weldRep[loop[i]];
      const vx = m.positions[rep * 3], vy = m.positions[rep * 3 + 1], vz = m.positions[rep * 3 + 2];
      const dx = vx - cx, dy = vy - cy, dz = vz - cz;
      outerR[i] = Math.hypot(dx * e1x + dy * e1y + dz * e1z, dx * e2x + dy * e2y + dz * e2z);
      const theta = (2 * Math.PI * i) / k;
      pushVert(vx, vy, vz, 0.5 + 0.45 * Math.cos(theta), 0.5 + 0.45 * Math.sin(theta), rep);
    }

    // Ring 1: crisp 4-5mm fabric thickness lip folded slightly inward at the rim (clamped strictly inside parent)
    const baseLip = capPos.length / 3;
    const lipR = new Float32Array(k);
    for (let i = 0; i < k; i++) {
      const rep = weldRep[loop[i]];
      const vx = m.positions[rep * 3], vy = m.positions[rep * 3 + 1], vz = m.positions[rep * 3 + 2];
      const theta = (2 * Math.PI * i) / k;
      const rawLx = vx + (cx - vx) * lipInsetFrac + ax * 0.003;
      const rawLy = vy + (cy - vy) * lipInsetFrac + ay * 0.003;
      const rawLz = vz + (cz - vz) * lipInsetFrac + az * 0.003;
      const [lx, ly, lz] = clampInsideParent(rawLx, rawLy, rawLz, isWideHem ? 0.005 : 0.003, outerR[i] - 0.003);
      const ldx = lx - cx, ldy = ly - cy, ldz = lz - cz;
      lipR[i] = Math.hypot(ldx * e1x + ldy * e1y + ldz * e1z, ldx * e2x + ldy * e2y + ldz * e2z);
      pushVert(lx, ly, lz, 0.5 + 0.36 * Math.cos(theta), 0.5 + 0.36 * Math.sin(theta), rep);
    }

    // Ring 2: deep inward-recessed inner lining wall extending into the garment cavity,
    // clamped strictly inside the parent garment's surface so belted/pleated garments never show dark cap poke-through!
    const baseRecess = capPos.length / 3;
    const recessInset = isWideHem ? Math.max(0.08, lipInsetFrac * 2.2) : Math.min(0.45, lipInsetFrac * 2.2);
    for (let i = 0; i < k; i++) {
      const rep = weldRep[loop[i]];
      const vx = m.positions[rep * 3], vy = m.positions[rep * 3 + 1], vz = m.positions[rep * 3 + 2];
      const theta = (2 * Math.PI * i) / k;
      const rawRx = vx + (cx - vx) * recessInset + ax * recessDepth;
      const rawRy = vy + (cy - vy) * recessInset + ay * recessDepth;
      const rawRz = vz + (cz - vz) * recessInset + az * recessDepth;
      const [rx, ry, rz] = clampInsideParent(rawRx, rawRy, rawRz, isWideHem ? 0.011 : 0.006, lipR[i] - 0.004);
      pushVert(rx, ry, rz, 0.5 + 0.22 * Math.cos(theta), 0.5 + 0.22 * Math.sin(theta), rep);
    }

    // Connect outer rim -> thickness lip -> deep inner lining wall
    for (let i = 0; i < k; i++) {
      const j = (i + 1) % k;
      const o0 = baseOuter + i, o1 = baseOuter + j;
      const l0 = baseLip + i, l1 = baseLip + j;
      const r0 = baseRecess + i, r1 = baseRecess + j;
      capIdx.push(o1, o0, l0, o1, l0, l1);
      capIdx.push(l1, l0, r0, l1, r0, r1);
    }

    // For narrow tubular openings (cuffs, boot rims, collars), seal deep inside the recessed cavity;
    // for wide skirt/tunic hems (perim > 0.62m), leave the inner lining open around the legs/trousers
    // so first-person upward angles never see a flat dark disc sealing the bottom of a tunic!
    if (!isWideHem) {
      const centerIdx = capPos.length / 3;
      pushVert(cx + ax * (recessDepth + 0.01), cy + ay * (recessDepth + 0.01), cz + az * (recessDepth + 0.01), 0.5, 0.5, weldRep[loop[0]]);
      for (let i = 0; i < k; i++) {
        const j = (i + 1) % k;
        capIdx.push(baseRecess + j, baseRecess + i, centerIdx);
      }
    }
    loopsClosed++;
  }

  const positions = new Float32Array(capPos);
  const indices = new Uint32Array(capIdx);
  const normals = computeSmoothNormals(positions, indices);
  return {
    positions,
    normals,
    uvs: new Float32Array(capUv),
    indices,
    runtimeIds: new Uint8Array(capIds),
    runtimeWeights: new Float32Array(capWts),
    loopsClosed,
  };
}

// ── 5. Main VDTM Export Profile Builder ──────────────────────────────────────

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function round3(v: number): number {
  return Number(v.toFixed(4));
}

function round6(v: number): number {
  return Number(v.toFixed(6));
}

/**
 * Deterministically packs per-part canonical UVs into disjoint, padded tiles inside `[0, 1]^2`,
 * weighted by 3D surface area (with a modest density boost for head/hair/eyes).
 */
function packPartRangesAtlasUvs(
  allPos: number[],
  allUv: number[],
  allIdx: number[],
  partRanges: VdtmPartRange[],
  pad = 0.006,
): void {
  interface PartBox {
    range: VdtmPartRange;
    uMin: number;
    vMin: number;
    uSpan: number;
    vSpan: number;
    baseW: number;
    baseH: number;
  }

  const boxes: PartBox[] = [];
  for (const range of partRanges) {
    if (range.vertCount <= 0 || range.triCount <= 0) continue;

    // 1. Compute 3D surface area for proportional texel density
    let area3d = 0;
    for (let t = range.triStart; t < range.triStart + range.triCount; t++) {
      const a = allIdx[t * 3] * 3;
      const b = allIdx[t * 3 + 1] * 3;
      const c = allIdx[t * 3 + 2] * 3;
      const ux = allPos[b] - allPos[a], uy = allPos[b + 1] - allPos[a + 1], uz = allPos[b + 2] - allPos[a + 2];
      const vx = allPos[c] - allPos[a], vy = allPos[c + 1] - allPos[a + 1], vz = allPos[c + 2] - allPos[a + 2];
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
      area3d += 0.5 * Math.hypot(cx, cy, cz);
    }

    // 2. Measure existing UV bounds (generate cylindrical fallback if degenerate)
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    for (let v = range.vertStart; v < range.vertStart + range.vertCount; v++) {
      const u = allUv[v * 2], vv = allUv[v * 2 + 1];
      if (Number.isFinite(u) && Number.isFinite(vv)) {
        if (u < uMin) uMin = u;
        if (u > uMax) uMax = u;
        if (vv < vMin) vMin = vv;
        if (vv > vMax) vMax = vv;
      }
    }
    if (!Number.isFinite(uMin) || uMax - uMin < 1e-4 || vMax - vMin < 1e-4) {
      let cx = 0, cz = 0, yMin = Infinity, yMax = -Infinity;
      for (let v = range.vertStart; v < range.vertStart + range.vertCount; v++) {
        cx += allPos[v * 3];
        cz += allPos[v * 3 + 2];
        const y = allPos[v * 3 + 1];
        if (y < yMin) yMin = y;
        if (y > yMax) yMax = y;
      }
      cx /= range.vertCount;
      cz /= range.vertCount;
      const ySpan = Math.max(1e-4, yMax - yMin);
      for (let v = range.vertStart; v < range.vertStart + range.vertCount; v++) {
        const ang = Math.atan2(allPos[v * 3] - cx, allPos[v * 3 + 2] - cz);
        allUv[v * 2] = (ang + Math.PI) / (2 * Math.PI);
        allUv[v * 2 + 1] = (allPos[v * 3 + 1] - yMin) / ySpan;
      }
      uMin = 0; uMax = 1; vMin = 0; vMax = 1;
    }

    const uSpan = Math.max(1e-4, uMax - uMin);
    const vSpan = Math.max(1e-4, vMax - vMin);
    const aspect = Math.max(0.35, Math.min(2.8, uSpan / vSpan));
    let weight = Math.max(area3d, 0.012);
    if (range.garmentName === 'skin_head' || range.garmentName === 'hair' || range.garmentName === 'eyes') {
      weight *= 1.6;
    } else if (range.garmentName === 'garment_cap') {
      weight = Math.min(weight, 0.015);
    }
    const baseH = Math.sqrt(weight / aspect);
    const baseW = baseH * aspect;
    boxes.push({ range, uMin, vMin, uSpan, vSpan, baseW, baseH });
  }

  if (boxes.length === 0) return;

  // Sort tallest-first for clean shelf packing
  const sorted = [...boxes].sort((a, b) => b.baseH - a.baseH || b.baseW - a.baseW);

  const tryPack = (scale: number): Array<{ box: PartBox; u0: number; v0: number; w: number; h: number }> | null => {
    let x = pad;
    let y = pad;
    let rowH = 0;
    const placed: Array<{ box: PartBox; u0: number; v0: number; w: number; h: number }> = [];
    for (const box of sorted) {
      const w = box.baseW * scale;
      const h = box.baseH * scale;
      if (w + 2 * pad > 1 || h + 2 * pad > 1) return null;
      if (x + w + pad > 1) {
        x = pad;
        y += rowH + pad;
        rowH = 0;
      }
      if (y + h + pad > 1) return null;
      placed.push({ box, u0: x, v0: y, w, h });
      x += w + pad;
      if (h > rowH) rowH = h;
    }
    return placed;
  };

  // Binary search maximum uniform scale that fits inside [0, 1]^2
  let lo = 0.01;
  let hi = 4.0;
  let best = tryPack(lo);
  while (tryPack(hi) !== null && hi < 64) hi *= 2;
  for (let iter = 0; iter < 28; iter++) {
    const mid = 0.5 * (lo + hi);
    const p = tryPack(mid);
    if (p) {
      best = p;
      lo = mid;
    } else {
      hi = mid;
    }
  }
  if (!best) return;

  for (const { box, u0, v0, w, h } of best) {
    const { range, uMin, vMin, uSpan, vSpan } = box;
    for (let v = range.vertStart; v < range.vertStart + range.vertCount; v++) {
      const nu = Math.max(0, Math.min(1, (allUv[v * 2] - uMin) / uSpan));
      const nv = Math.max(0, Math.min(1, (allUv[v * 2 + 1] - vMin) / vSpan));
      allUv[v * 2] = u0 + nu * w;
      allUv[v * 2 + 1] = v0 + nv * h;
    }
    range.uvRect = [round3(u0), round3(v0), round3(u0 + w), round3(v0 + h)];
    range.uvSource = [round6(uMin), round6(vMin), round6(uMin + uSpan), round6(vMin + vSpan)];
  }
}

function ensureNodeFileReader(): void {
  if (typeof FileReader === 'undefined') {
    Object.defineProperty(globalThis, 'FileReader', {
      configurable: true,
      value: class {
        result?: ArrayBuffer;
        onloadend?: () => void;
        async readAsArrayBuffer(blob: Blob) {
          this.result = await blob.arrayBuffer();
          this.onloadend?.();
        }
      },
    });
  }
}

function distToSegSq(p: Vector3, a: Vector3, b: Vector3): number {
  const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
  const apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z;
  const l2 = abx * abx + aby * aby + abz * abz;
  const t = l2 > 1e-10 ? Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / l2)) : 0;
  const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t;
  return dx * dx + dy * dy + dz * dz;
}

interface MittenHandChunk {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  runtimeIds: Uint8Array;
  runtimeWeights: Float32Array;
}

/**
 * Builds a watertight closed-finger mitten blade + sculpted thumb fitted directly to the
 * character's actual posed hand vertices and finger curl curve. Outward triangle winding
 * is guaranteed for single-sided backface culling (`wgpu::Face::Back`).
 */
function buildMittenHandChunk(
  human: HumanModel,
  side: 'L' | 'R',
  handPoints: Vector3[],
  pelvisX: number,
  minY: number,
  pelvisZ: number,
): MittenHandChunk | null {
  if (handPoints.length < 16) return null;

  const getBonePos = (id: string): Vector3 | null => {
    const b = human.skeleton.bones.get(id as never);
    if (!b) return null;
    const v = new Vector3();
    b.getWorldPosition(v);
    v.x -= pelvisX;
    v.y -= minY;
    v.z -= pelvisZ;
    return v;
  };

  const W = getBonePos(`hand.${side}`);
  const idx0 = getBonePos(`index.01.${side}`);
  const mid0 = getBonePos(`middle.01.${side}`);
  const mid1 = getBonePos(`middle.02.${side}`);
  const mid2 = getBonePos(`middle.03.${side}`);
  const pnk0 = getBonePos(`pinky.01.${side}`);
  const th0 = getBonePos(`thumb.01.${side}`);
  const th1 = getBonePos(`thumb.02.${side}`);
  const th2 = getBonePos(`thumb.03.${side}`);
  if (!W || !idx0 || !mid0 || !mid1 || !mid2 || !pnk0) return null;

  const midDir = mid2.clone().sub(mid1).normalize();
  const midTip = mid2.clone().addScaledVector(midDir, Math.max(0.018, mid2.distanceTo(mid1) * 0.92));

  // Right-handed local hand frame: across (e_x), palmDir (e_y), palmN = across x palmDir (e_z)
  const palmDir = mid0.clone().sub(W).normalize();
  const acrossRaw = idx0.clone().sub(pnk0);
  const across = acrossRaw.clone().addScaledVector(palmDir, -acrossRaw.dot(palmDir)).normalize();
  const palmN = new Vector3().crossVectors(across, palmDir).normalize();

  // Classify hand vertices into thumb vs. 4-finger/palm blade using distance to posed bone segments
  const thumbPts: Vector3[] = [];
  const bladePts: Vector3[] = [];
  const thTip =
    th1 && th2
      ? th2.clone().addScaledVector(th2.clone().sub(th1).normalize(), Math.max(0.018, th2.distanceTo(th1) * 0.95))
      : null;

  const fingerSegs: Array<[Vector3, Vector3]> = [
    [W, mid0],
    [W, idx0],
    [W, pnk0],
    [mid0, mid1],
    [mid1, mid2],
    [mid2, midTip],
  ];
  for (const f of ['index', 'ring', 'pinky'] as const) {
    const a = getBonePos(`${f}.01.${side}`);
    const b = getBonePos(`${f}.02.${side}`);
    const c = getBonePos(`${f}.03.${side}`);
    if (a && b) fingerSegs.push([a, b]);
    if (b && c) fingerSegs.push([b, c]);
  }
  const thumbSegs: Array<[Vector3, Vector3]> = [];
  if (th0 && th1) thumbSegs.push([th0, th1]);
  if (th1 && th2) thumbSegs.push([th1, th2]);
  if (th2 && thTip) thumbSegs.push([th2, thTip]);

  for (const p of handPoints) {
    let dFinger = Infinity;
    for (const [a, b] of fingerSegs) dFinger = Math.min(dFinger, distToSegSq(p, a, b));
    let dThumb = Infinity;
    for (const [a, b] of thumbSegs) dThumb = Math.min(dThumb, distToSegSq(p, a, b));
    if (thumbSegs.length > 0 && dThumb < dFinger * 0.72) {
      thumbPts.push(p);
    } else {
      bladePts.push(p);
    }
  }

  // Extend the 4-finger centerline slightly proximal into wrist (-5 mm) and distal to fingertip extent
  const wristStart = W.clone().addScaledVector(palmDir, -0.005);
  let maxTipReach = midTip.clone().sub(mid2).dot(midDir);
  for (const p of bladePts) {
    const d = p.clone().sub(mid2).dot(midDir);
    if (d > maxTipReach) maxTipReach = d;
  }
  const tipEnd = mid2.clone().addScaledVector(midDir, Math.max(0.018, maxTipReach + 0.002));
  const spineCtrl = [wristStart, W.clone(), mid0.clone(), mid1.clone(), mid2.clone(), tipEnd];

  const arcLens = [0];
  for (let i = 1; i < spineCtrl.length; i++) {
    arcLens.push(arcLens[i - 1] + spineCtrl[i].distanceTo(spineCtrl[i - 1]));
  }
  const totalLen = Math.max(0.08, arcLens[arcLens.length - 1]);

  const sampleSpine = (s: number): { pos: Vector3; tan: Vector3 } => {
    const cs = Math.max(0, Math.min(totalLen, s));
    let seg = 0;
    while (seg < spineCtrl.length - 2 && arcLens[seg + 1] < cs) seg++;
    const segLen = Math.max(1e-6, arcLens[seg + 1] - arcLens[seg]);
    const t = (cs - arcLens[seg]) / segLen;
    const pos = spineCtrl[seg].clone().lerp(spineCtrl[seg + 1], t);
    const tan = spineCtrl[seg + 1].clone().sub(spineCtrl[seg]).normalize();
    return { pos, tan };
  };

  const posArr: number[] = [];
  const uvArr: number[] = [];
  const idxArr: number[] = [];

  const emitClosedLoft = (
    rings: Array<{ center: Vector3; ex: Vector3; ez: Vector3; rxNeg: number; rxPos: number; rzNeg: number; rzPos: number; superExp: number; vCoord: number }>,
    nSeg: number,
  ) => {
    const baseVert = posArr.length / 3;
    const ringCount = rings.length;
    const tmpP = new Vector3();

    for (let r = 0; r < ringCount; r++) {
      const st = rings[r];
      const pwr = 2 / st.superExp;
      for (let k = 0; k < nSeg; k++) {
        const theta = (k / nSeg) * Math.PI * 2;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        const sx = Math.sign(c) * Math.pow(Math.abs(c), pwr);
        const sz = Math.sign(s) * Math.pow(Math.abs(s), pwr);
        const dx = sx >= 0 ? sx * st.rxPos : sx * st.rxNeg;
        const dz = sz >= 0 ? sz * st.rzPos : sz * st.rzNeg;
        tmpP.copy(st.center).addScaledVector(st.ex, dx).addScaledVector(st.ez, dz);
        posArr.push(tmpP.x, tmpP.y, tmpP.z);
        uvArr.push(k / nSeg, st.vCoord);
      }
    }

    for (let r = 0; r < ringCount - 1; r++) {
      const r0 = baseVert + r * nSeg;
      const r1 = baseVert + (r + 1) * nSeg;
      for (let k = 0; k < nSeg; k++) {
        const kn = (k + 1) % nSeg;
        idxArr.push(r0 + k, r1 + k, r1 + kn);
        idxArr.push(r0 + k, r1 + kn, r0 + kn);
      }
    }

    const startPole = posArr.length / 3;
    const first = rings[0];
    posArr.push(first.center.x, first.center.y, first.center.z);
    uvArr.push(0.5, 0);
    for (let k = 0; k < nSeg; k++) {
      const kn = (k + 1) % nSeg;
      idxArr.push(baseVert + k, baseVert + kn, startPole);
    }

    const endPole = posArr.length / 3;
    const last = rings[ringCount - 1];
    const lastTan = ringCount >= 2 ? last.center.clone().sub(rings[ringCount - 2].center).normalize() : palmDir;
    const tipPt = last.center.clone().addScaledVector(lastTan, Math.min(0.008, 0.35 * (last.rzNeg + last.rzPos)));
    posArr.push(tipPt.x, tipPt.y, tipPt.z);
    uvArr.push(0.5, 1);
    const lastRing = baseVert + (ringCount - 1) * nSeg;
    for (let k = 0; k < nSeg; k++) {
      const kn = (k + 1) % nSeg;
      idxArr.push(lastRing + k, endPole, lastRing + kn);
    }
  };

  // 1. Measure 13 cross-sections along the 4-finger mitten blade directly from posed hand vertices
  const nBladeStations = 13;
  const rawBlade = Array.from({ length: nBladeStations }, (_, i) => {
    const frac = i / (nBladeStations - 1);
    const s = frac * totalLen;
    const { pos: c0, tan } = sampleSpine(s);
    const ex = across.clone().addScaledVector(tan, -across.dot(tan)).normalize();
    const ez = new Vector3().crossVectors(ex, tan).normalize();

    const bandHalf = Math.max(0.015, (totalLen / nBladeStations) * 1.15);
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    let hits = 0;
    for (const p of bladePts) {
      const rel = p.clone().sub(c0);
      const along = rel.dot(tan);
      if (Math.abs(along) > bandHalf) continue;
      const u = rel.dot(ex);
      const v = rel.dot(ez);
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
      hits++;
    }
    if (hits < 4) {
      const taper = 1 - 0.55 * Math.pow(frac, 2);
      uMin = -0.036 * taper; uMax = 0.036 * taper;
      vMin = -0.012 * taper; vMax = 0.012 * taper;
    }
    const pad = frac > 0.75 ? 0.0 : 0.001;
    return {
      c0,
      ex,
      ez,
      uMid: 0.5 * (uMin + uMax),
      vMid: 0.5 * (vMin + vMax),
      rx: Math.max(0.011, 0.5 * (uMax - uMin) + pad),
      rz: Math.max(0.0055, 0.5 * (vMax - vMin) + pad),
      frac,
    };
  });

  // Cap distal finger-blade width to the natural closed-finger knuckle taper so splayed rest fingers
  // never inflate the mitten into an overly wide paddle, and taper the wrist entry snugly into the forearm.
  const knuckleIdx = Math.round(nBladeStations * 0.44);
  const knuckleRx = rawBlade[knuckleIdx].rx;
  const knuckleU = rawBlade[knuckleIdx].uMid;
  for (let i = 0; i < nBladeStations; i++) {
    const b = rawBlade[i];
    if (i === 0) {
      b.rx *= 0.84;
      b.rz *= 0.88;
    } else if (i === 1) {
      b.rx *= 0.93;
      b.rz *= 0.94;
    } else if (i > knuckleIdx) {
      const df = (i - knuckleIdx) / (nBladeStations - 1 - knuckleIdx);
      const maxClosedRx = knuckleRx * (0.98 - 0.34 * Math.pow(df, 1.5));
      if (b.rx > maxClosedRx) b.rx = maxClosedRx;
      b.uMid = b.uMid * (1 - 0.45 * df) + knuckleU * (0.45 * df);
      b.rz = Math.min(b.rz, rawBlade[knuckleIdx].rz * (0.95 - 0.30 * df));
    }
  }

  for (let pass = 0; pass < 2; pass++) {
    const prevRx = rawBlade.map((b) => b.rx);
    const prevRz = rawBlade.map((b) => b.rz);
    const prevU = rawBlade.map((b) => b.uMid);
    const prevV = rawBlade.map((b) => b.vMid);
    for (let i = 1; i < nBladeStations - 1; i++) {
      rawBlade[i].rx = 0.25 * prevRx[i - 1] + 0.5 * prevRx[i] + 0.25 * prevRx[i + 1];
      rawBlade[i].rz = 0.25 * prevRz[i - 1] + 0.5 * prevRz[i] + 0.25 * prevRz[i + 1];
      rawBlade[i].uMid = 0.25 * prevU[i - 1] + 0.5 * prevU[i] + 0.25 * prevU[i + 1];
      rawBlade[i].vMid = 0.25 * prevV[i - 1] + 0.5 * prevV[i] + 0.25 * prevV[i + 1];
    }
  }
  const tipSt = rawBlade[nBladeStations - 1];
  tipSt.rx *= 0.65;
  tipSt.rz *= 0.72;

  emitClosedLoft(
    rawBlade.map((b) => ({
      center: b.c0.clone().addScaledVector(b.ex, b.uMid).addScaledVector(b.ez, b.vMid),
      ex: b.ex,
      ez: b.ez,
      rxNeg: b.rx,
      rxPos: b.rx,
      rzNeg: b.rz,
      rzPos: b.rz,
      superExp: b.frac < 0.18 ? 2.1 : 2.55,
      vCoord: b.frac,
    })),
    16,
  );

  // 2. Sculpted thumb lobe rooted cleanly inside the palm
  if (th0 && th1 && th2 && thTip && thumbPts.length >= 6) {
    const thRoot = W.clone().lerp(th0, 0.55);
    const thCtrl = [thRoot, th0.clone(), th1.clone(), th2.clone(), thTip.clone()];
    const thLens = [0];
    for (let i = 1; i < thCtrl.length; i++) thLens.push(thLens[i - 1] + thCtrl[i].distanceTo(thCtrl[i - 1]));
    const thTotal = Math.max(0.04, thLens[thLens.length - 1]);

    const nThumbStations = 8;
    const thRings = Array.from({ length: nThumbStations }, (_, i) => {
      const frac = i / (nThumbStations - 1);
      const s = frac * thTotal;
      let seg = 0;
      while (seg < thCtrl.length - 2 && thLens[seg + 1] < s) seg++;
      const segLen = Math.max(1e-6, thLens[seg + 1] - thLens[seg]);
      const t = (s - thLens[seg]) / segLen;
      const c0 = thCtrl[seg].clone().lerp(thCtrl[seg + 1], t);
      const tan = thCtrl[seg + 1].clone().sub(thCtrl[seg]).normalize();
      const ref = Math.abs(tan.dot(palmN)) < 0.85 ? palmN : across;
      const ex = ref.clone().addScaledVector(tan, -ref.dot(tan)).normalize();
      const ez = new Vector3().crossVectors(ex, tan).normalize();

      const bandHalf = Math.max(0.012, (thTotal / nThumbStations) * 1.2);
      let maxR = 0;
      let sumR = 0;
      let cnt = 0;
      for (const p of thumbPts) {
        const rel = p.clone().sub(c0);
        if (Math.abs(rel.dot(tan)) > bandHalf) continue;
        const r = Math.hypot(rel.dot(ex), rel.dot(ez));
        if (r > maxR) maxR = r;
        sumR += r;
        cnt++;
      }
      const baseR = cnt >= 3 ? Math.max(0.0055, 0.55 * (sumR / cnt) + 0.45 * maxR) * 0.90 : 0.010 * (1 - 0.35 * frac);
      const rFinal = frac > 0.88 ? baseR * 0.68 : baseR;
      return {
        center: c0,
        ex,
        ez,
        rxNeg: rFinal,
        rxPos: rFinal,
        rzNeg: rFinal * 0.92,
        rzPos: rFinal * 0.92,
        superExp: 2.0,
        vCoord: frac,
      };
    });
    emitClosedLoft(thRings, 10);
  }

  const positions = Float32Array.from(posArr);
  const uvs = Float32Array.from(uvArr);
  const indices = Uint32Array.from(idxArr);
  const normals = computeSmoothNormals(positions, indices);
  const nv = positions.length / 3;
  const boneIdx = side === 'L' ? VDTM_RUNTIME_BONE_INDEX.forearm_l : VDTM_RUNTIME_BONE_INDEX.forearm_r;
  const runtimeIds = new Uint8Array(nv * 4);
  const runtimeWeights = new Float32Array(nv * 4);
  for (let i = 0; i < nv; i++) {
    runtimeIds[i * 4] = boneIdx;
    runtimeWeights[i * 4] = 1;
  }

  return { positions, normals, uvs, indices, runtimeIds, runtimeWeights };
}

/**
 * Export a posed `HumanModel` using the Puppet Studio VDTM profile:
 *  - Outer shell only: culls covered interior skin and closes garment openings cleanly (no shell doubling).
 *  - Rich per-triangle garment IDs (`0..13`) alongside backwards-compatible 4-part IDs (`0..3`).
 *  - Authored 123-bone MPFB (or 52-bone legacy) skin weights collapsed directly onto the 14 VDTM runtime bones.
 *  - Explicit `cloth_pieces` masks & looseness ramps (`robe_skirt`, `cape`, `tabard`, `sleeves`, `long_hair_hood`).
 */
export async function exportVdtmProfile(
  human: HumanModel,
  options: VdtmExportOptions = {},
): Promise<VdtmExportResult> {
  const doCullSkin = options.cullCoveredSkin ?? true;
  const doCloseOpenings = options.closeGarmentOpenings ?? true;
  const doMittenHands = options.mittenHands ?? false;

  human.root.updateMatrixWorld(true);

  // Determine canonical grounding transform (pelvis X/Z centered at 0, lowest vertex at Y = 0)
  const tmp = new Vector3();
  let pelvisX = 0, pelvisZ = 0;
  const pelvisBone = human.skeleton.bones.get('hips');
  if (pelvisBone) {
    pelvisBone.getWorldPosition(tmp);
    pelvisX = tmp.x;
    pelvisZ = tmp.z;
  }

  // Pass 1: extract posed 8-weight vertices and collapse bone weights onto the 14 VDTM runtime bones
  const extracted: ExtractedMesh[] = [];
  let minY = Infinity;
  let maxY = -Infinity;

  human.root.traverseVisible((obj) => {
    if (!(obj instanceof Mesh) || !obj.geometry) return;
    const g = obj.geometry;
    const posAttr = g.getAttribute('position');
    if (!posAttr || posAttr.count === 0) return;
    const count = posAttr.count;
    const uvAttr = g.getAttribute('uv');
    const useSkin8 = obj instanceof SkinnedMesh && Boolean(g.getAttribute('JOINTS_1') && g.getAttribute('WEIGHTS_1'));
    if (obj instanceof SkinnedMesh) obj.skeleton.update();

    let boneToRuntime: Int32Array | null = null;
    if (obj instanceof SkinnedMesh) {
      const bones = obj.skeleton.bones;
      boneToRuntime = new Int32Array(bones.length);
      for (let b = 0; b < bones.length; b++) {
        const parentObj = bones[b].parent;
        boneToRuntime[b] = mapSourceBoneToVdtmRuntime(
          bones[b].name,
          parentObj instanceof Bone ? (parentObj as Bone) : null,
        );
      }
    }
    const fallbackBone = fallbackBoneForMesh(obj);

    const positions = new Float32Array(count * 3);
    const uvs = new Float32Array(count * 2);
    const runtimeIds = new Uint8Array(count * 4);
    const runtimeWeights = new Float32Array(count * 4);
    const mpfbRegion = new Int8Array(count).fill(-1);

    // Every kernel emits regions in render-vertex order, including UV splits
    // and companion LODs. Logical vertex indices differ between these meshes.
    const isSkin = obj.name === 'body.skin';
    const regions = isSkin ? g.userData.mpfbRegions as Uint8Array | undefined : undefined;

    for (let i = 0; i < count; i++) {
      if (useSkin8 && obj instanceof SkinnedMesh) getSkinnedVertex8(obj, i, tmp);
      else obj.getVertexPosition(i, tmp);
      tmp.applyMatrix4(obj.matrixWorld);
      positions[i * 3] = tmp.x;
      positions[i * 3 + 1] = tmp.y;
      positions[i * 3 + 2] = tmp.z;
      if (tmp.y < minY) minY = tmp.y;
      if (tmp.y > maxY) maxY = tmp.y;

      if (uvAttr) {
        uvs[i * 2] = uvAttr.getX(i);
        uvs[i * 2 + 1] = uvAttr.getY(i);
      }

      const collapsed = collapseVertexWeights(obj, i, boneToRuntime, fallbackBone);
      for (let k = 0; k < 4; k++) {
        runtimeIds[i * 4 + k] = collapsed.ids[k];
        runtimeWeights[i * 4 + k] = collapsed.weights[k];
      }

      if (regions && regions.length === count) {
        mpfbRegion[i] = regions[i];
      } else if (isSkin) {
        // Legacy geometry without region metadata.
        const b0 = collapsed.ids[0];
        if (b0 === VDTM_RUNTIME_BONE_INDEX.head) mpfbRegion[i] = 1;
        else if (b0 === VDTM_RUNTIME_BONE_INDEX.foot_l) mpfbRegion[i] = 9;
        else if (b0 === VDTM_RUNTIME_BONE_INDEX.foot_r) mpfbRegion[i] = 10;
        else if (b0 === VDTM_RUNTIME_BONE_INDEX.upperarm_l) mpfbRegion[i] = 3;
        else if (b0 === VDTM_RUNTIME_BONE_INDEX.upperarm_r) mpfbRegion[i] = 4;
        else if (b0 === VDTM_RUNTIME_BONE_INDEX.forearm_l) {
          // Distinguish hand_l vs forearm_l via raw MPFB skinIndex
          const si = g.getAttribute('skinIndex');
          const bName = si && obj instanceof SkinnedMesh ? obj.skeleton.bones[si.getX(i)]?.name ?? '' : '';
          mpfbRegion[i] = /^(hand_l|(?:index|middle|ring|pinky|thumb)_0[123]_l)$/.test(bName) ? 5 : 3;
        } else if (b0 === VDTM_RUNTIME_BONE_INDEX.forearm_r) {
          const si = g.getAttribute('skinIndex');
          const bName = si && obj instanceof SkinnedMesh ? obj.skeleton.bones[si.getX(i)]?.name ?? '' : '';
          mpfbRegion[i] = /^(hand_r|(?:index|middle|ring|pinky|thumb)_0[123]_r)$/.test(bName) ? 6 : 4;
        } else if (b0 === VDTM_RUNTIME_BONE_INDEX.thigh_l || b0 === VDTM_RUNTIME_BONE_INDEX.shin_l) mpfbRegion[i] = 7;
        else if (b0 === VDTM_RUNTIME_BONE_INDEX.thigh_r || b0 === VDTM_RUNTIME_BONE_INDEX.shin_r) mpfbRegion[i] = 8;
        else mpfbRegion[i] = 0;
      }
    }

    const idxAttr = g.index;
    const indices = new Uint32Array(idxAttr ? idxAttr.count : count);
    if (idxAttr) {
      for (let i = 0; i < idxAttr.count; i++) indices[i] = idxAttr.getX(i);
    } else {
      for (let i = 0; i < count; i++) indices[i] = i;
    }

    const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    const col = (mat as { color?: { r: number; g: number; b: number } } | undefined)?.color;
    const color: [number, number, number] = col ? [col.r, col.g, col.b] : [0.75, 0.72, 0.68];
    const garmentName = classifyMeshGarment(obj.name);

    extracted.push({
      name: obj.name || garmentName,
      mesh: obj,
      garmentName,
      garmentId: VDTM_GARMENT_IDS[garmentName],
      positions,
      normals: new Float32Array(0),
      uvs,
      indices,
      runtimeIds,
      runtimeWeights,
      mpfbRegion,
      color,
    });
  });

  if (!Number.isFinite(minY)) minY = 0;
  if (!Number.isFinite(maxY)) maxY = human.params['frame.height'];
  const heightM = maxY - minY;

  // Center X/Z around pelvis and ground soles at Y = 0, then compute smooth outward normals
  for (const m of extracted) {
    for (let i = 0; i < m.positions.length; i += 3) {
      m.positions[i] -= pelvisX;
      m.positions[i + 1] -= minY;
      m.positions[i + 2] -= pelvisZ;
    }
    m.normals = computeSmoothNormals(m.positions, m.indices);
  }

  // Canonical joints (16 Puppet Studio joints) + 14 runtime bone rest pivots
  const worldJoint = (boneId: string, fallback: [number, number, number]): [number, number, number] => {
    const b = human.skeleton.bones.get(boneId as never);
    if (!b) return fallback;
    b.getWorldPosition(tmp);
    return [round3(tmp.x - pelvisX), round3(tmp.y - minY), round3(tmp.z - pelvisZ)];
  };

  const jPelvis = worldJoint('hips', [0, round3(heightM * 0.52), 0]);
  const jSpine1 = worldJoint('spine', [0, round3(heightM * 0.61), 0]);
  const jSpine2 = worldJoint('chest', [0, round3(heightM * 0.72), 0]);
  const jNeck = worldJoint('neck', [0, round3(heightM * 0.83), 0]);
  const jHead = worldJoint('head', [0, round3(heightM * 0.88), 0]);
  const jShR = worldJoint('upperarm.R', [-0.18, round3(heightM * 0.81), 0]);
  const jElR = worldJoint('forearm.R', [-0.26, round3(heightM * 0.65), 0]);
  const jWrR = worldJoint('hand.R', [-0.30, round3(heightM * 0.50), 0]);
  const jShL = worldJoint('upperarm.L', [0.18, round3(heightM * 0.81), 0]);
  const jElL = worldJoint('forearm.L', [0.26, round3(heightM * 0.65), 0]);
  const jWrL = worldJoint('hand.L', [0.30, round3(heightM * 0.50), 0]);
  const jHipR = worldJoint('thigh.R', [-0.09, round3(heightM * 0.50), 0]);
  const jKneeR = worldJoint('shin.R', [-0.10, round3(heightM * 0.27), 0]);
  const jAnkR = worldJoint('foot.R', [-0.10, round3(heightM * 0.05), 0]);
  const jHipL = worldJoint('thigh.L', [0.09, round3(heightM * 0.50), 0]);
  const jKneeL = worldJoint('shin.L', [0.10, round3(heightM * 0.27), 0]);
  const jAnkL = worldJoint('foot.L', [0.10, round3(heightM * 0.05), 0]);

  const joints: Record<string, [number, number, number]> = {
    pelvis: jPelvis,
    spine1: jSpine1,
    spine2: jSpine2,
    neck: jNeck,
    head: jHead,
    r_shoulder: jShR,
    r_elbow: jElR,
    r_wrist: jWrR,
    l_shoulder: jShL,
    l_elbow: jElL,
    l_wrist: jWrL,
    r_hip: jHipR,
    r_knee: jKneeR,
    r_ankle: jAnkR,
    l_hip: jHipL,
    l_knee: jKneeL,
    l_ankle: jAnkL,
  };

  const restPivots: [number, number, number][] = [
    jPelvis,
    jSpine1,
    jSpine2,
    jNeck,
    jShR,
    jElR,
    jShL,
    jElL,
    jHipR,
    jKneeR,
    jAnkR,
    jHipL,
    jKneeL,
    jAnkL,
  ];

  const sockets: Record<string, [number, number, number]> = {
    hand_r: jWrR,
    hand_l: jWrL,
    head: jHead,
    chest: [jSpine2[0], jSpine2[1], round3(jSpine2[2] + 0.10)],
    back: [jSpine2[0], jSpine2[1], round3(jSpine2[2] - 0.12)],
    waist: [jSpine1[0], round3(jPelvis[1] + 0.06), jPelvis[2]],
  };

  // Pass 2: cull covered skin triangles (outer shell only).
  // Rigid armor pieces (pauldrons, bracers, greaves) float over cloth/skin and must NEVER carve holes in the limbs underneath.
  const coverGarments = extracted.filter(
    (m) =>
      m.garmentName === 'top' ||
      m.garmentName === 'bottom' ||
      m.garmentName === 'belt' ||
      m.garmentName === 'boots',
  );
  const hasFootwear = human.params['outfit.shoes'] !== 'barefoot' && coverGarments.some((m) => m.garmentName === 'boots');
  const neckCutoffY = jNeck[1] - 0.04;

  let skinTrisBefore = 0;
  let skinTrisCulled = 0;

  if (doCullSkin && coverGarments.length > 0) {
    for (const m of extracted) {
      if (m.garmentName !== 'skin_body') continue;
      const res = cullCoveredSkinMesh(m, coverGarments, hasFootwear, neckCutoffY);
      skinTrisBefore += res.totalTris;
      skinTrisCulled += res.culledTris;
      m.indices = res.keptIndices;
    }
  } else {
    for (const m of extracted) {
      if (m.garmentName === 'skin_body') skinTrisBefore += m.indices.length / 3;
    }
  }

  // Pass 3: close single-sided garment openings (armor shells are already solidified, so skip 'armor')
  const capAdditions: Array<{ source: ExtractedMesh; cap: CapGeometry }> = [];
  let garmentOpenLoopsClosed = 0;
  let garmentCapTris = 0;
  if (doCloseOpenings) {
    for (const m of extracted) {
      // A collar is open all round by design.
      if (
        !isTailoredPiece(m.name) &&
        // Thick cloth has closed edges of its own.
        !extracted.some((o) => o.name === `${m.name}.lining`) &&
        (m.garmentName === 'top' || m.garmentName === 'bottom' || m.garmentName === 'boots')
      ) {
        const cap = buildOpeningCaps(m);
        if (cap.indices.length > 0) {
          capAdditions.push({ source: m, cap });
          garmentOpenLoopsClosed += cap.loopsClosed;
          garmentCapTris += cap.indices.length / 3;
        }
      }
    }
  }

  // Pass 3b: optional closed-finger mitten hand proxy replacement (eliminates inter-finger gaps for VDTM painting)
  const mittenAdditions: Array<{ side: 'L' | 'R'; chunk: MittenHandChunk; color: [number, number, number] }> = [];
  let mittenHandTris = 0;
  if (doMittenHands) {
    const skinMesh = extracted.find((m) => m.name === 'body.skin');
    const skinColor: [number, number, number] = skinMesh?.color ?? [0.78, 0.62, 0.50];
    for (const side of ['L', 'R'] as const) {
      const regionCode = side === 'L' ? 5 : 6;
      const legacyName = side === 'L' ? 'skin_hand_l' : 'skin_hand_r';
      const handPoints: Vector3[] = [];

      if (skinMesh && skinMesh.mpfbRegion) {
        const P = skinMesh.positions;
        for (let v = 0; v < skinMesh.mpfbRegion.length; v++) {
          if (skinMesh.mpfbRegion[v] === regionCode) {
            handPoints.push(new Vector3(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]));
          }
        }
      } else {
        const legacyHand = extracted.find((m) => m.garmentName === legacyName);
        if (legacyHand) {
          const P = legacyHand.positions;
          for (let v = 0; v < P.length / 3; v++) {
            handPoints.push(new Vector3(P[v * 3], P[v * 3 + 1], P[v * 3 + 2]));
          }
        }
      }

      const chunk = buildMittenHandChunk(human, side, handPoints, pelvisX, minY, pelvisZ);
      if (!chunk) continue;

      // Remove the 5-finger triangles distally past the wrist rim so forearm skin meets the mitten cleanly.
      const wrPos = side === 'L' ? new Vector3(...jWrL) : new Vector3(...jWrR);
      const midBone = human.skeleton.bones.get(`middle.01.${side}` as never);
      const palmDir = new Vector3(0, -1, 0);
      if (midBone) {
        midBone.getWorldPosition(tmp);
        palmDir.set(tmp.x - pelvisX - wrPos.x, tmp.y - minY - wrPos.y, tmp.z - pelvisZ - wrPos.z).normalize();
      }
      if (skinMesh && skinMesh.mpfbRegion) {
        const kept: number[] = [];
        const P = skinMesh.positions;
        const R = skinMesh.mpfbRegion;
        for (let t = 0; t < skinMesh.indices.length; t += 3) {
          const a = skinMesh.indices[t], b = skinMesh.indices[t + 1], c = skinMesh.indices[t + 2];
          const inHand = (R[a] === regionCode ? 1 : 0) + (R[b] === regionCode ? 1 : 0) + (R[c] === regionCode ? 1 : 0);
          if (inHand >= 2) {
            const cx = (P[a * 3] + P[b * 3] + P[c * 3]) / 3;
            const cy = (P[a * 3 + 1] + P[b * 3 + 1] + P[c * 3 + 1]) / 3;
            const cz = (P[a * 3 + 2] + P[b * 3 + 2] + P[c * 3 + 2]) / 3;
            const along = (cx - wrPos.x) * palmDir.x + (cy - wrPos.y) * palmDir.y + (cz - wrPos.z) * palmDir.z;
            if (along > 0.012) continue;
          }
          kept.push(a, b, c);
        }
        skinMesh.indices = Uint32Array.from(kept);
      } else {
        for (const m of extracted) {
          if (m.garmentName === legacyName) m.indices = new Uint32Array(0);
        }
      }

      mittenAdditions.push({ side, chunk, color: skinColor });
      mittenHandTris += chunk.indices.length / 3;
    }
  }

  // Pass 4: compact used vertices per mesh and assemble unified single-sided VDTM mesh
  const allPos: number[] = [];
  const allNorm: number[] = [];
  const allUv: number[] = [];
  const allCol: number[] = [];
  const allIds: number[] = [];
  const allWts: number[] = [];
  const allIdx: number[] = [];
  const triPartIdsArr: number[] = [];
  const triGarmentIdsArr: number[] = [];
  const partRanges: VdtmPartRange[] = [];

  const appendChunk = (
    name: string,
    garmentName: VdtmGarmentName,
    garmentId: VdtmGarmentId,
    pos: Float32Array,
    norm: Float32Array,
    uv: Float32Array,
    rIds: Uint8Array,
    rWts: Float32Array,
    idx: Uint32Array,
    color: [number, number, number],
    mpfbRegion?: Int8Array,
  ): { vertStart: number; vertCount: number; triStart: number; triCount: number; local: (vertex: number) => number } => {
    const nV = pos.length / 3;
    const remap = new Int32Array(nV).fill(-1);
    const vertStart = allPos.length / 3;
    const triStart = allIdx.length / 3;
    let localCount = 0;

    for (let i = 0; i < idx.length; i++) {
      const oldV = idx[i];
      let nv = remap[oldV];
      if (nv < 0) {
        nv = vertStart + localCount++;
        remap[oldV] = nv;
        allPos.push(pos[oldV * 3], pos[oldV * 3 + 1], pos[oldV * 3 + 2]);
        allNorm.push(norm[oldV * 3], norm[oldV * 3 + 1], norm[oldV * 3 + 2]);
        allUv.push(uv[oldV * 2], uv[oldV * 2 + 1]);
        allCol.push(color[0], color[1], color[2]);
        for (let k = 0; k < 4; k++) {
          allIds.push(rIds[oldV * 4 + k]);
          allWts.push(rWts[oldV * 4 + k]);
        }
      }
      allIdx.push(nv);
    }

    const triCount = idx.length / 3;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      // Legacy 4-part semantic tag (`0=body, 1=head, 2=hand_r, 3=hand_l`) + refined skin garment ID
      let partCode = 0;
      let gId: VdtmGarmentId = garmentId;

      if (garmentName === 'skin_head' || garmentName === 'eyes' || garmentName === 'hair') {
        partCode = 1;
      } else if (garmentName === 'skin_hand_r') {
        partCode = 2;
      } else if (garmentName === 'skin_hand_l') {
        partCode = 3;
      } else if (garmentName === 'skin_body' && mpfbRegion) {
        const ra = mpfbRegion[a], rb = mpfbRegion[b], rc = mpfbRegion[c];
        if (ra === 1 && rb === 1 && rc === 1) {
          partCode = 1;
          gId = VDTM_GARMENT_IDS.skin_head;
        } else if (ra === 6 || rb === 6 || rc === 6) {
          partCode = 2;
          gId = VDTM_GARMENT_IDS.skin_hand_r;
        } else if (ra === 5 || rb === 5 || rc === 5) {
          partCode = 3;
          gId = VDTM_GARMENT_IDS.skin_hand_l;
        }
      }
      triPartIdsArr.push(partCode);
      triGarmentIdsArr.push(gId);
    }

    partRanges.push({
      name,
      garmentId,
      garmentName,
      vertStart,
      vertCount: localCount,
      triStart,
      triCount,
    });
    return { vertStart, vertCount: localCount, triStart, triCount, local: (v) => remap[v] - vertStart };
  };

  const closures = new Map<string, [number, number][]>();
  for (const m of extracted) {
    if (m.indices.length === 0) continue;
    const { local } = appendChunk(
      m.name,
      m.garmentName,
      m.garmentId,
      m.positions,
      m.normals,
      m.uvs,
      m.runtimeIds,
      m.runtimeWeights,
      m.indices,
      m.color,
      m.mpfbRegion,
    );
    const closure = m.mesh.geometry.userData.closure as [number, number][] | undefined;
    if (closure) closures.set(m.name, closure.map(([a, b]) => [local(a), local(b)]));
  }
  for (const { side, chunk, color } of mittenAdditions) {
    const gName: VdtmGarmentName = side === 'L' ? 'skin_hand_l' : 'skin_hand_r';
    appendChunk(
      `hand.mitten.${side}`,
      gName,
      VDTM_GARMENT_IDS[gName],
      chunk.positions,
      chunk.normals,
      chunk.uvs,
      chunk.runtimeIds,
      chunk.runtimeWeights,
      chunk.indices,
      color,
    );
  }
  for (const { source, cap } of capAdditions) {
    appendChunk(
      `${source.name}.cap`,
      'garment_cap',
      VDTM_GARMENT_IDS.garment_cap,
      cap.positions,
      cap.normals,
      cap.uvs,
      cap.runtimeIds,
      cap.runtimeWeights,
      cap.indices,
      [source.color[0] * 0.55, source.color[1] * 0.55, source.color[2] * 0.55],
    );
  }

  // Pass 5: explicit cloth piece labels & looseness ramps for `orbit_cloth`
  const clothPieces: VdtmClothPiece[] = [];
  const waistY = jPelvis[1] + 0.08;

  const collectPiece = (
    type: VdtmClothPieceType,
    range: VdtmPartRange,
    parentBone: VdtmRuntimeBone,
    loosenessAt: (x: number, y: number, z: number) => number,
  ): void => {
    const vIdx: number[] = [];
    const vLoose: number[] = [];
    const activeVerts = new Set<number>();
    for (let v = range.vertStart; v < range.vertStart + range.vertCount; v++) {
      const l = Math.max(0, Math.min(1, loosenessAt(allPos[v * 3], allPos[v * 3 + 1], allPos[v * 3 + 2])));
      if (l > 0.02) {
        activeVerts.add(v);
        vIdx.push(v);
        vLoose.push(Number(l.toFixed(3)));
      }
    }
    if (vIdx.length < 6) return;
    const tIdx: number[] = [];
    for (let t = range.triStart; t < range.triStart + range.triCount; t++) {
      const a = allIdx[t * 3], b = allIdx[t * 3 + 1], c = allIdx[t * 3 + 2];
      if (activeVerts.has(a) || activeVerts.has(b) || activeVerts.has(c)) tIdx.push(t);
    }
    if (tIdx.length < 4) return;
    clothPieces.push({
      type,
      sourceMesh: range.name,
      parentBone,
      triIndices: tIdx,
      vertexIndices: vIdx,
      looseness: vLoose,
    });
  };

  const smoothstep = (e0: number, e1: number, x: number): number => {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0 || 1e-6)));
    return t * t * (3 - 2 * t);
  };

  for (const range of partRanges) {
    if (range.triCount === 0) continue;
    let rMinY = Infinity, rMaxY = -Infinity;
    for (let v = range.vertStart; v < range.vertStart + range.vertCount; v++) {
      const y = allPos[v * 3 + 1];
      if (y < rMinY) rMinY = y;
      if (y > rMaxY) rMaxY = y;
    }

    if (range.garmentName === 'cloak') {
      collectPiece('cape', range, 'spine2', (_x, y) => smoothstep(rMaxY - 0.04, rMinY, y));
    } else if (range.garmentName === 'tabard') {
      collectPiece('tabard', range, 'pelvis', (_x, y) => smoothstep(waistY, rMinY, y));
    } else if (range.garmentName === 'poncho') {
      collectPiece('cape', range, 'spine2', (_x, y) => smoothstep(rMaxY - 0.08, rMinY, y));
    } else if (range.garmentName === 'coat') {
      collectPiece('robe_skirt', range, 'pelvis', (_x, y) => (y < waistY ? smoothstep(waistY, rMinY, y) : 0));
    } else if (range.name === 'garment.skirt' || range.name === 'garment.robe' || range.name === 'garment.tunic') {
      if (rMinY < waistY - 0.04) {
        collectPiece('robe_skirt', range, 'pelvis', (_x, y) => smoothstep(waistY, rMinY, y));
      }
    }
    if (
      range.garmentName === 'top' &&
      (human.params['outfit.fullness'] >= 0.70 || human.params['outfit.top'] === 'robe')
    ) {
      const armSpanX = Math.max(Math.abs(jShL[0]), Math.abs(jShR[0])) + 0.04;
      collectPiece('sleeves', range, 'forearm_l', (x, y) =>
        x > armSpanX && y > waistY - 0.05 ? smoothstep(armSpanX, armSpanX + 0.14, x) : 0,
      );
      collectPiece('sleeves', range, 'forearm_r', (x, y) =>
        x < -armSpanX && y > waistY - 0.05 ? smoothstep(armSpanX, armSpanX + 0.14, -x) : 0,
      );
    }
    if (
      range.garmentName === 'hair' &&
      rMinY < jNeck[1] - 0.02
    ) {
      collectPiece('long_hair_hood', range, 'head', (_x, y) => smoothstep(jNeck[1] + 0.02, rMinY, y));
    }
  }

  // Pass 5b: pack every part's canonical UVs into non-overlapping atlas tiles in [0, 1] x [0, 1].
  // Preserves MPFB2 skin UVs and pattern garment 2D UVs while preventing cross-part UV overlap.
  packPartRangesAtlasUvs(allPos, allUv, allIdx, partRanges);

  // Pass 5c: attach structural cloth constraints (layerOrder, UV seam pairs, fold/pleat hinges, tacks)
  // onto every soft cloth part for the cloth settle and Cloth Lab.
  const SOFT_CLOTH_PARTS = new Set<VdtmGarmentName>([
    'bottom',
    'top',
    'cloak',
    'tabard',
    'poncho',
    'coat',
    'waistcoat',
    'apron',
  ]);
  for (const range of partRanges) {
    if (!SOFT_CLOTH_PARTS.has(range.garmentName) || isTailoredPiece(range.name) || range.vertCount <= 0 || range.triCount <= 0) continue;
    const vs = range.vertStart;
    const vc = range.vertCount;
    const ts = range.triStart * 3;
    const tc = range.triCount * 3;
    const pPos = new Float32Array(vc * 3);
    for (let i = 0; i < vc * 3; i++) pPos[i] = allPos[vs * 3 + i]!;
    const pTri = new Uint32Array(tc);
    for (let i = 0; i < tc; i++) pTri[i] = allIdx[ts + i]! - vs;
    const label =
      range.garmentName === 'bottom' &&
      (human.params['outfit.bottom'] === 'skirt' ||
        human.params['outfit.bottom'] === 'long-skirt' ||
        human.params['outfit.bottom'] === 'kilt' ||
        human.params['outfit.bottom'] === 'loincloth')
        ? `${range.name}:skirt`
        : range.name || range.garmentName;
    range.clothConstraints = extractClothConstraints(pPos, pTri, label, { closure: closures.get(range.name) });
    if (holdsNeck(range.garmentName, human.params)) range.clothConstraints.holdNeck = true;
  }

  // Pass 6: assemble single-sided Three.js SkinnedMesh on the 14-bone VDTM runtime skeleton and export GLB
  const positions = new Float32Array(allPos);
  const normals = new Float32Array(allNorm);
  const uvs = new Float32Array(allUv);
  const colors = new Float32Array(allCol);
  const indices = new Uint32Array(allIdx);
  const runtimeBoneIds = new Uint8Array(allIds);
  const runtimeBoneWeights = new Float32Array(allWts);
  const triPartIds = new Uint8Array(triPartIdsArr);
  const triGarmentIds = new Uint8Array(triGarmentIdsArr);

  const geom = new BufferGeometry();
  geom.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geom.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  geom.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  geom.setAttribute('color', new Float32BufferAttribute(colors, 3));
  geom.setAttribute('skinIndex', new Uint16BufferAttribute(Uint16Array.from(runtimeBoneIds), 4));
  geom.setAttribute('skinWeight', new BufferAttribute(runtimeBoneWeights, 4));
  geom.setIndex(new Uint32BufferAttribute(indices, 1));

  const runtimeBones: Bone[] = VDTM_RUNTIME_BONES.map((name) => {
    const b = new Bone();
    b.name = name;
    return b;
  });
  for (let i = 0; i < runtimeBones.length; i++) {
    const pIdx = VDTM_RUNTIME_PARENTS[i];
    const piv = restPivots[i];
    if (pIdx < 0) {
      runtimeBones[i].position.set(piv[0], piv[1], piv[2]);
    } else {
      const pPiv = restPivots[pIdx];
      runtimeBones[i].position.set(piv[0] - pPiv[0], piv[1] - pPiv[1], piv[2] - pPiv[2]);
      runtimeBones[pIdx].add(runtimeBones[i]);
    }
  }

  const exportRoot = new Group();
  exportRoot.name = 'ParahumanVDTM';
  exportRoot.add(runtimeBones[0]);
  exportRoot.updateMatrixWorld(true);

  const mat = new MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.78,
    metalness: 0.04,
  });
  const skinned = new SkinnedMesh(geom, mat);
  skinned.name = 'vdtm.outer_shell';
  const skel = new Skeleton(runtimeBones);
  skinned.bind(skel, new Matrix4());
  exportRoot.add(skinned);
  exportRoot.updateMatrixWorld(true);

  ensureNodeFileReader();
  const glb = await exportGLB(exportRoot, { binary: true, onlyVisible: false });

  geom.dispose();
  mat.dispose();
  skel.dispose();

  const stats: VdtmExportStats = {
    skinTrisBefore,
    skinTrisCulled,
    skinCullPct: skinTrisBefore > 0 ? Number(((skinTrisCulled / skinTrisBefore) * 100).toFixed(2)) : 0,
    garmentOpenLoopsClosed,
    garmentCapTris,
    mittenHands: doMittenHands && mittenAdditions.length > 0,
    mittenHandTris,
    totalVerts: positions.length / 3,
    totalTris: indices.length / 3,
    sourceBoneCount: human.skeleton.skeleton.bones.length,
    runtimeBoneCount: VDTM_RUNTIME_BONES.length,
    clothPieceCount: clothPieces.length,
  };

  const metadata: VdtmMetadata = {
    schema: 'parahuman-vdtm/1',
    backend: 'rusty-human',
    ...(options.sourceBuild ? { source_build: options.sourceBuild } : {}),
    unified_body: true,
    outer_shell_only: true,
    rig_profile: human.rigProfile,
    height_m: round3(heightM),
    bone_names: VDTM_RUNTIME_BONES,
    bone_parents: VDTM_RUNTIME_PARENTS,
    rest_pivots: restPivots,
    joints,
    sockets,
    garment_id_table: VDTM_GARMENT_IDS,
    part_ranges: partRanges,
    tri_part_ids: triPartIdsArr,
    tri_garment_ids: triGarmentIdsArr,
    vertex_bone_ids_b64: toBase64(runtimeBoneIds),
    vertex_bone_weights_b64: toBase64(new Uint8Array(runtimeBoneWeights.buffer, runtimeBoneWeights.byteOffset, runtimeBoneWeights.byteLength)),
    cloth_pieces: clothPieces,
    cloth_config: clothPieces.map((p) => ({
      type: p.type,
      source_mesh: p.sourceMesh,
      parent_bone: p.parentBone,
    })),
    stats,
  };

  return {
    glb,
    metadata,
    positions,
    normals,
    uvs,
    indices,
    runtimeBoneIds,
    runtimeBoneWeights,
    triPartIds,
    triGarmentIds,
  };
}
