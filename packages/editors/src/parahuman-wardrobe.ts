import * as THREE from 'three';
import { fitBeltContour } from './parahuman-belt';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  attachBeardExpressions,
  getSkinnedVertex8,
  hatRoom,
  isHat,
  isScalpHair,
  measureFantasyAnchors,
  pressUnder,
  readSkull,
  type BoneId,
  type FaceAnchors,
  type HumanModel,
} from '@asset-studio/parahuman';
import { createShadowPreservingTintedTexture, type DyeTintMode } from './parahuman-tint';

export const WARDROBE_SLOTS = [
  'boots',
  'pauldrons',
  'bracers',
  'belt',
  'head',
  'helmet',
  'hat',
  'horns',
  'tusks',
  'hair',
  'beard',
  'neck',
  'pack',
  'satchel',
  'bandolier',
  'wings',
  'tail',
] as const;
export type BuiltinWardrobeSlot = (typeof WARDROBE_SLOTS)[number];
/** Open wardrobe slot name (built-in or product-defined via piece `attach` metadata). */
export type WardrobeSlot = string;

export type HairPolicy = 'hide' | 'keep' | 'tuck-crown';

export type WardrobeTintSource = 'skinTone' | 'hairColor' | 'none';

/**
 * Declarative secondary-motion spec for anatomical & dangling wardrobe slots
 * (`wings`, `tail`, pendulums). Drives either synthesized hinge/chain bones on rigid GLBs
 * or existing child bones on pre-skinned multi-bone wardrobe GLBs without modifying Mixamo-22 clips.
 */
export interface WardrobeSecondaryMotionSpec {
  mode: 'wing-flap' | 'tail-sway' | 'pendulum' | 'none';
  /** Peak wing flap rotation in degrees around scapular hinge (default `13`). */
  flapDeg?: number;
  /** Secondary forward/back wing sweep in degrees (default `5`). */
  sweepDeg?: number;
  /** Peak tail/pendulum lateral sway in degrees per link (default `14`). */
  swayDeg?: number;
  /** Peak tail/pendulum vertical pitch wave in degrees (default `5`). */
  pitchDeg?: number;
  /** Base cycle frequency in Hz (default `0.52` wings, `0.72` tail). */
  freqHz?: number;
  /** Optional phase offset in radians (default `0`). */
  phaseOffset?: number;
  /** Chain segment bone count for `tail-sway` / `pendulum` (default `3`, range `2..5`). */
  segments?: number;
  /** Normalized half-width of the rigid spine root for `wing-flap` (default `0.12` of half-span). */
  rootHalfFrac?: number;
}

export interface WardrobeAttachSpec {
  /** Fitting mode; defaults to `'bone-box'` for frontier & custom product slots. */
  mode?: 'bone-box' | 'head' | 'head-replace' | 'neck' | 'back-pack' | 'satchel' | 'bandolier' | 'horns' | 'tusks' | 'wings' | 'tail';
  /** Skeleton bone to parent this piece to (e.g. `'head'`, `'neck'`, `'chest'`, `'spine'`, `'hips'`, `'upperarm.L'`). */
  bone?: BoneId;
  /** Target bounding box min in metres relative to the anchor bone at 1.68 m height. */
  boxMinM?: [number, number, number];
  /** Target bounding box max in metres relative to the anchor bone at 1.68 m height. */
  boxMaxM?: [number, number, number];
  /** Optional procedural mesh names to hide when this piece is equipped. */
  hideProcedural?: string[];
  /** Optional other wardrobe slots to suppress when equipped (e.g. `['hair']` for closed helmets). */
  hidesSlots?: string[];
  /** Headwear hair interaction: `'hide'` (closed helmet), `'keep'`, or `'tuck-crown'` (keep hair framing ears/neck under hat brim). */
  hairPolicy?: HairPolicy;
  /** Height above the head joint (metres at 1.68 m height) where crown tucking starts (default `0.095`). */
  tuckCrownYM?: number;
  /** Radial/vertical crown compression factor for `'tuck-crown'` (default `0.78`). */
  tuckCrownScale?: number;
  /** Optional procedural secondary-motion controller (auto-enabled on `wings` and `tail` unless `mode: 'none'`). */
  motion?: WardrobeSecondaryMotionSpec;
  /** For `slot: 'head'` replacement meshes: also strip human neck (`region 2`) if the GLB includes its own full neck (default `false`). */
  cutNeck?: boolean;
  /** For `slot: 'head'` replacement meshes: keep procedural `fantasy.horns` visible (default `false`). */
  keepHorns?: boolean;
  /** For `slot: 'head'` replacement meshes: keep procedural hair visible (default `false`). */
  keepHair?: boolean;
  /** For `slot: 'head'` replacement meshes: keep procedural `head.tusks` visible (default `false`). */
  keepTusks?: boolean;
  /** For `slot: 'head'` replacement meshes: lower height fraction (`0..1`, default `0.18`) used to locate the piece's neck collar centroid. */
  neckBandFrac?: number;
  /** For rigid `slot: 'head'` meshes without `mouth_open` morphs: normalized height fraction (`0..1`) of a synthesized jaw hinge. */
  jawPivotFrac?: number;
}

export interface WardrobeIndexEntry {
  id: string;
  slot: WardrobeSlot;
  label: string;
  tags?: string[];
  file: string;
  meta: string;
  mirror: boolean;
  tris: number;
  uvIslands: number;
  tintable?: boolean;
  defaultTint?: string;
  glbBytes: number;
  source?: string;
  /** Base URL that supplied this entry when merged from overlay packs. */
  sourceUrl?: string;
}

export interface WardrobeIndex {
  schema: string;
  pieces: WardrobeIndexEntry[];
}

export interface WardrobeFitConfig {
  sourceSide?: 'L' | 'R';
  side?: 'L' | 'R' | 'both';
  rotDeg?: [number, number, number];
  scaleMult?: [number, number, number];
  offsetM?: [number, number, number];
  targetHeightM?: number;
  targetWidthM?: number;
  targetLengthM?: number;
  cuffFlare?: number;
  tuckMaxRadM?: number;
  radialClearanceM?: number;
  footwearMode?: 'boot' | 'low-shoe' | 'sandal';
  tintable?: boolean;
  /** Auto-inherit dye color from a character style parameter (`'skinTone'` or `'hairColor'`). */
  tintFrom?: WardrobeTintSource;
  /** Dye calibration mode: `'skin'` prevents white-wash pink shift on skin-matched anatomical slots. */
  tintParity?: DyeTintMode;
  /** Shorthand headwear hair interaction policy (overrides slot default if `attach.hairPolicy` is omitted). */
  hairPolicy?: HairPolicy;
  tuckCrownYM?: number;
  tuckCrownScale?: number;
}

export interface WardrobePieceMeta {
  schema?: string;
  id: string;
  slot: WardrobeSlot;
  label?: string;
  mirror?: boolean;
  tris?: number;
  uvIslands?: number;
  source?: string;
  /** Opt-in shadow-preserving runtime dye tinting (equivalent to `fit.tintable`). */
  tintable?: boolean;
  /** Auto-inherit dye color from a character style parameter (`'skinTone'` or `'hairColor'`). */
  tintFrom?: WardrobeTintSource;
  /** Dye calibration mode (`'skin'` auto-selected when `tintFrom === 'skinTone'` or on `wings`/`tail`). */
  tintParity?: DyeTintMode;
  /** Optional default dye swatch (#RRGGBB) when `tintable` is enabled. */
  defaultTint?: string;
  fit?: WardrobeFitConfig;
  /** Declarative bone-box attachment & slot interaction metadata (enables product-defined slots with zero code changes). */
  attach?: WardrobeAttachSpec;
}

export interface LoadedWardrobePart {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  /** Optional source bone hierarchy when the wardrobe GLB itself is pre-skinned (e.g. multi-bone wings/tail/creature heads). */
  sourceBones?: THREE.Bone[];
  /** Parent indices parallel to `sourceBones` (`-1` for root bones). */
  sourceBoneParents?: number[];
  /** Rest world positions parallel to `sourceBones` in the same space as `geometry`. */
  sourceBoneWorldPos?: [number, number, number][];
}

export interface LoadedWardrobePiece {
  slot: WardrobeSlot;
  id: string;
  meta: WardrobePieceMeta;
  /** Source meshes extracted from GLB (untransformed, local space). */
  parts: LoadedWardrobePart[];
}

export interface WardrobeLiveTweak {
  swapLR?: boolean;
  scale?: number;
  offsetX?: number;
  offsetY?: number;
  offsetZ?: number;
  rotY?: number;
  rotZ?: number;
}

export interface WigFitReport {
  ok: boolean;
  /** (wigMaxY - jawY) / headH — normal ~1.03..1.14; > 1.15 conehead, < 1.015 scalp clip. */
  coneR: number;
  /** (wigMaxY - skullCrownY) in mm — normal ~6..32 mm; > 36 mm floating/conehead, < 4 mm scalp clip. */
  liftMm: number;
  /** Cranial-band Z span (above ears) divided by bare skull Z depth — > 1.26 flags front-back Z stretch. */
  depthR: number;
  /** p98(wigForeZ) - p95(skullForeZ) in mm — > 22 mm visor overhang, < -4 mm forehead scalp clip. */
  foreOverhangMm: number;
  /** (skullBackZ - wigCranMinZ) in mm — > 34 mm occipital puffiness, < 2 mm rear scalp clip. */
  backBulgeMm: number;
  flags: string[];
  suggestedFit?: {
    scaleMult: [number, number, number];
    offsetM: [number, number, number];
  };
}

export interface FittedSlotDebugInfo {
  slot: WardrobeSlot;
  pieceId: string;
  tris: number;
  targetBox?: THREE.Box3;
  fittedBox?: THREE.Box3;
  bones: BoneId[];
  cuffOffsetMm?: number;
  ankleOffsetMm?: number;
  soleMinYMm?: number;
  culledSkinTris?: number;
  alignedOk?: boolean;
  wigFit?: WigFitReport;
}

export interface MountedSecondaryMotionController {
  slot: WardrobeSlot;
  pieceId: string;
  spec: WardrobeSecondaryMotionSpec;
  /** Synthesized or imported bone list driven by `updateWardrobeSecondaryMotion`. */
  bones: THREE.Bone[];
  /** Rest local quaternions corresponding 1:1 to `bones`. */
  restQuats: THREE.Quaternion[];
  /** Left & right wing hinge bones when `spec.mode === 'wing-flap'`. */
  wingL?: THREE.Bone;
  wingR?: THREE.Bone;
  wingLRest?: THREE.Quaternion;
  wingRRest?: THREE.Quaternion;
}

export interface MountedWardrobeState {
  attachedNodes: Array<{ parent: THREE.Object3D; node: THREE.Object3D }>;
  hiddenProcedural: Array<{ mesh: THREE.Object3D; prevVisible: boolean }>;
  /** Hair as it was before a hat pressed it flat. */
  restoredShapes: Array<{ geometry: THREE.BufferGeometry; position: THREE.BufferAttribute; normal: THREE.BufferAttribute }>;
  restoredIndices: Array<{ geometry: THREE.BufferGeometry; prevIndex: THREE.BufferAttribute | null }>;
  /** Restores human head visibility if a `slot: 'head'` replacement mesh was mounted. */
  restoredHeadReplace?: { human: HumanModel; prevReplaced: boolean };
  disposables: Array<{ dispose(): void }>;
  debugSlots: FittedSlotDebugInfo[];
  /** Active secondary-motion controllers (wings flapping, tail swaying, pendulums). */
  secondaryMotion: MountedSecondaryMotionController[];
}

const gltfLoader = new GLTFLoader();

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function makeEulerMatrix(rotDeg: [number, number, number]): THREE.Matrix4 {
  const rx = THREE.MathUtils.degToRad(rotDeg[0] || 0);
  const ry = THREE.MathUtils.degToRad(rotDeg[1] || 0);
  const rz = THREE.MathUtils.degToRad(rotDeg[2] || 0);
  // Matches fit_wardrobe.py: rot_z(rz) @ rot_y(ry) @ rot_x(rx) -> Euler XYZ
  return new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rx, ry, rz, 'XYZ'));
}

/**
 * Apply an affine transform matrix to `geometry` AND all of its `morphAttributes.position`
 * (using the linear 3x3 submatrix when `morphTargetsRelative` is true, or the full affine
 * matrix when absolute) so fitted custom heads preserve exact glTF facial morphs.
 */
function transformGeometryWithMorphs(src: THREE.BufferGeometry, mat: THREE.Matrix4): THREE.BufferGeometry {
  const g = src.clone();
  g.applyMatrix4(mat);
  const morphPos = g.morphAttributes.position;
  if (morphPos && morphPos.length > 0) {
    const relative = Boolean(g.morphTargetsRelative);
    const v = new THREE.Vector3();
    const linMat = relative ? new THREE.Matrix4().extractRotation(mat) : null;
    const scaleVec = new THREE.Vector3();
    if (relative) {
      const dummyPos = new THREE.Vector3();
      const dummyQuat = new THREE.Quaternion();
      mat.decompose(dummyPos, dummyQuat, scaleVec);
      linMat!.scale(scaleVec);
    }
    const nextMorphs: THREE.BufferAttribute[] = [];
    for (const attr of morphPos) {
      const arr = new Float32Array(attr.array.length);
      for (let i = 0; i < attr.count; i++) {
        v.fromBufferAttribute(attr, i);
        if (relative && linMat) v.applyMatrix4(linMat);
        else v.applyMatrix4(mat);
        arr[i * 3] = v.x;
        arr[i * 3 + 1] = v.y;
        arr[i * 3 + 2] = v.z;
      }
      const cloned = new THREE.BufferAttribute(arr, 3);
      cloned.name = (attr as THREE.BufferAttribute).name;
      nextMorphs.push(cloned);
    }
    g.morphAttributes.position = nextMorphs;
  }
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

function mirrorGeometryX(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = src.clone();
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    pos.setX(i, -pos.getX(i));
  }
  pos.needsUpdate = true;
  const idx = g.getIndex();
  if (idx) {
    for (let i = 0; i + 2 < idx.count; i += 3) {
      const b = idx.getX(i + 1);
      const c = idx.getX(i + 2);
      idx.setX(i + 1, c);
      idx.setX(i + 2, b);
    }
    idx.needsUpdate = true;
  } else {
    for (let i = 0; i + 2 < pos.count; i += 3) {
      const x1 = pos.getX(i + 1), y1 = pos.getY(i + 1), z1 = pos.getZ(i + 1);
      pos.setXYZ(i + 1, pos.getX(i + 2), pos.getY(i + 2), pos.getZ(i + 2));
      pos.setXYZ(i + 2, x1, y1, z1);
    }
    pos.needsUpdate = true;
  }
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

function mergeWorldBox(mesh: THREE.Object3D | undefined): THREE.Box3 | null {
  if (!mesh) return null;
  const prevVis = mesh.visible;
  mesh.visible = true;
  mesh.updateWorldMatrix(true, false);
  const box = new THREE.Box3();
  if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) {
    const sm = mesh as THREE.SkinnedMesh;
    const pos = sm.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (pos) {
      const v = new THREE.Vector3();
      // Sample skinned vertices cleanly so box reflects portrait pose
      const step = Math.max(1, Math.floor(pos.count / 1500));
      for (let i = 0; i < pos.count; i += step) {
        getSkinnedVertex8(sm, i, v);
        v.applyMatrix4(sm.matrixWorld);
        box.expandByPoint(v);
      }
    }
  } else {
    box.setFromObject(mesh);
  }
  mesh.visible = prevVis;
  return box.isEmpty() ? null : box;
}

function getBoneWorldPos(human: HumanModel, boneId: BoneId): THREE.Vector3 | null {
  const b = human.skeleton.bones.get(boneId);
  if (!b) return null;
  b.updateWorldMatrix(true, false);
  return new THREE.Vector3().setFromMatrixPosition(b.matrixWorld);
}

function computeCombinedBounds(geoms: THREE.BufferGeometry[]): THREE.Box3 {
  const box = new THREE.Box3();
  for (const g of geoms) {
    g.computeBoundingBox();
    if (g.boundingBox) box.union(g.boundingBox);
  }
  return box;
}

function countGeomTris(geoms: THREE.BufferGeometry[]): number {
  let n = 0;
  for (const g of geoms) {
    const idx = g.getIndex();
    n += idx ? idx.count / 3 : (g.getAttribute('position')?.count ?? 0) / 3;
  }
  return Math.round(n);
}

export async function fetchWardrobeIndex(wardrobeUrl: string): Promise<WardrobeIndex> {
  const base = wardrobeUrl.replace(/\/+$/, '');
  const resp = await fetch(`${base}/index.json`, { cache: 'no-cache' });
  if (!resp.ok) throw new Error(`Wardrobe index HTTP ${resp.status}`);
  const doc = (await resp.json()) as WardrobeIndex;
  const pieces = (Array.isArray(doc.pieces) ? doc.pieces : []).map((p) => ({ ...p, sourceUrl: p.sourceUrl ?? base }));
  return { schema: doc.schema || 'parahuman-wardrobe-index/1', pieces };
}

/**
 * Fetch and merge a base wardrobe catalog with one or more product overlay URLs.
 * Later overlays override earlier entries sharing the same `slot/id`, and custom
 * product-defined slots are preserved intact.
 */
export async function fetchMergedWardrobeIndex(wardrobeUrls: string[]): Promise<WardrobeIndex> {
  const merged = new Map<string, WardrobeIndexEntry>();
  let schema = 'parahuman-wardrobe-index/1';
  for (const rawUrl of wardrobeUrls) {
    const url = rawUrl.trim();
    if (!url) continue;
    try {
      const idx = await fetchWardrobeIndex(url);
      if (idx.schema) schema = idx.schema;
      for (const p of idx.pieces) {
        merged.set(`${p.slot}/${p.id}`, p);
      }
    } catch {
      // Optional overlay URLs may not exist yet in a fresh product repo; skip gracefully
      if (merged.size === 0 && wardrobeUrls.length === 1) throw new Error(`Failed to fetch wardrobe index from ${url}`);
    }
  }
  const pieces = Array.from(merged.values()).sort((a, b) =>
    a.slot === b.slot ? a.id.localeCompare(b.id) : a.slot.localeCompare(b.slot),
  );
  return { schema, pieces };
}

export async function loadWardrobePiece(
  wardrobeUrl: string,
  slot: WardrobeSlot,
  id: string,
  entry?: WardrobeIndexEntry,
): Promise<LoadedWardrobePiece> {
  const base = (entry?.sourceUrl ?? wardrobeUrl).replace(/\/+$/, '');
  const metaRel = entry?.meta || `${slot}/${id}.json`;
  const fileRel = entry?.file || `${slot}/${id}.glb`;
  let meta: WardrobePieceMeta = { id, slot, mirror: slot === 'boots' || slot === 'pauldrons' || slot === 'bracers' };
  try {
    const mResp = await fetch(`${base}/${metaRel}`, { cache: 'no-cache' });
    if (mResp.ok) meta = (await mResp.json()) as WardrobePieceMeta;
  } catch {
    // Optional metadata sidecar; fall back to defaults
  }

  const gltf = await gltfLoader.loadAsync(`${base}/${fileRel}`);
  gltf.scene.updateMatrixWorld(true);
  // Some catalog GLBs (including short-curly-black-amiga) supply one
  // textured material and UVs but omit the material index on every
  // primitive. GLTFLoader otherwise hands the bake a plain white mesh.
  const { materials, meshes } = gltf.parser.json;
  const unbound = materials?.length === 1 && materials[0].pbrMetallicRoughness?.baseColorTexture
    && meshes?.every((mesh: { primitives: { material?: number }[] }) =>
      mesh.primitives.every(primitive => primitive.material === undefined));
  const textureMaterial = unbound ? await gltf.parser.getDependency('material', 0) as THREE.Material : undefined;
  const parts: LoadedWardrobePart[] = [];
  gltf.scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const g = transformGeometryWithMorphs(mesh.geometry, mesh.matrixWorld);
    if (mesh.morphTargetDictionary && Object.keys(mesh.morphTargetDictionary).length > 0) {
      const names: string[] = [];
      for (const [k, idx] of Object.entries(mesh.morphTargetDictionary)) names[idx] = k;
      (g.userData as { expressionNames?: string[] }).expressionNames = names;
    }
    const matSrc = textureMaterial && g.hasAttribute('uv') ? textureMaterial
      : Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const mat = matSrc ? matSrc.clone() : new THREE.MeshStandardMaterial({ color: 0x8b6b4a, roughness: 0.65 });
    const sm = mesh as THREE.SkinnedMesh;
    let sourceBones: THREE.Bone[] | undefined;
    let sourceBoneParents: number[] | undefined;
    let sourceBoneWorldPos: [number, number, number][] | undefined;
    if (sm.isSkinnedMesh && sm.skeleton?.bones?.length) {
      const orig = sm.skeleton.bones;
      const boneIdx = new Map(orig.map((b, i) => [b, i]));
      sourceBones = orig.map((b) => b.clone(false));
      sourceBoneParents = orig.map((b) => (b.parent && boneIdx.has(b.parent as THREE.Bone) ? boneIdx.get(b.parent as THREE.Bone)! : -1));
      const tmp = new THREE.Vector3();
      sourceBoneWorldPos = orig.map((b) => {
        b.updateWorldMatrix(true, false);
        tmp.setFromMatrixPosition(b.matrixWorld);
        return [tmp.x, tmp.y, tmp.z];
      });
    }
    parts.push({ geometry: g, material: mat, sourceBones, sourceBoneParents, sourceBoneWorldPos });
  });
  if (parts.length === 0) {
    throw new Error(`No mesh geometry found in ${slot}/${id}.glb`);
  }
  return { slot, id, meta, parts };
}

export function unmountWardrobe(mounted: MountedWardrobeState | null): void {
  if (!mounted) return;
  for (const { parent, node } of mounted.attachedNodes) {
    parent.remove(node);
  }
  for (const { mesh, prevVisible } of mounted.hiddenProcedural) {
    mesh.visible = prevVisible;
  }
  for (const { geometry, position, normal } of mounted.restoredShapes) {
    geometry.setAttribute('position', position);
    geometry.setAttribute('normal', normal);
  }
  for (const { geometry, prevIndex } of mounted.restoredIndices) {
    geometry.setIndex(prevIndex);
  }
  if (mounted.restoredHeadReplace) {
    mounted.restoredHeadReplace.human.setHeadReplaced(mounted.restoredHeadReplace.prevReplaced);
  }
  for (const d of mounted.disposables) {
    d.dispose();
  }
}

function sampleSkinnedLeftLegRingXZ(
  mesh: THREE.Object3D | undefined,
  yLo: number,
  yHi: number,
): [number, number] | null {
  if (!mesh || !(mesh as THREE.SkinnedMesh).isSkinnedMesh) return null;
  const sm = mesh as THREE.SkinnedMesh;
  const pos = sm.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos) return null;
  sm.updateWorldMatrix(true, false);
  const v = new THREE.Vector3();
  let sx = 0, sz = 0, cnt = 0;
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    sm.applyBoneTransform(i, v);
    v.applyMatrix4(sm.matrixWorld);
    if (v.x > 0.02 && v.y >= yLo && v.y <= yHi) {
      sx += v.x;
      sz += v.z;
      cnt++;
    }
  }
  return cnt >= 6 ? [sx / cnt, sz / cnt] : null;
}

function cullSkinnedMeshBelowY(
  mesh: THREE.Object3D | undefined,
  yCut: number,
  mounted: MountedWardrobeState,
): number {
  if (!mesh || !(mesh as THREE.SkinnedMesh).isSkinnedMesh) return 0;
  const sm = mesh as THREE.SkinnedMesh;
  const geom = sm.geometry;
  const idx = geom.getIndex();
  const pos = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!idx || !pos) return 0;

  sm.updateWorldMatrix(true, false);
  const nVerts = pos.count;
  const wy = new Float32Array(nVerts);
  const v = new THREE.Vector3();
  for (let i = 0; i < nVerts; i++) {
    v.fromBufferAttribute(pos, i);
    sm.applyBoneTransform(i, v);
    v.applyMatrix4(sm.matrixWorld);
    wy[i] = v.y;
  }

  const kept: number[] = [];
  let dropped = 0;
  for (let i = 0; i + 2 < idx.count; i += 3) {
    const a = idx.getX(i), b = idx.getX(i + 1), c = idx.getX(i + 2);
    const cy = (wy[a] + wy[b] + wy[c]) / 3;
    if (cy >= yCut) {
      kept.push(a, b, c);
    } else {
      dropped++;
    }
  }
  if (dropped === 0) return 0;
  mounted.restoredIndices.push({ geometry: geom, prevIndex: idx });
  const arr = nVerts > 65535 ? new Uint32Array(kept) : new Uint16Array(kept);
  const nextIdx = new THREE.BufferAttribute(arr, 1);
  geom.setIndex(nextIdx);
  return dropped;
}

function buildFittedBootGeoms(
  piece: LoadedWardrobePiece,
  heightScale: number,
  lAnkle: THREE.Vector3,
  lKnee: THREE.Vector3,
  footYawDeg: number,
  legAnkleXZ: [number, number] | null,
  legCuffXZ: [number, number] | null,
  tweak?: WardrobeLiveTweak,
): {
  left: THREE.BufferGeometry[];
  right: THREE.BufferGeometry[];
  cuffOffsetMm: number;
  ankleOffsetMm: number;
  soleMinYMm: number;
  targetH: number;
} {
  const fit = piece.meta.fit ?? {};
  const rotDeg: [number, number, number] = [
    fit.rotDeg?.[0] ?? 0,
    (fit.rotDeg?.[1] ?? 0) + (tweak?.rotY ?? 0),
    (fit.rotDeg?.[2] ?? 0) + (tweak?.rotZ ?? 0),
  ];
  const rotM = makeEulerMatrix(rotDeg);
  const preFlip = (fit.sourceSide === 'R') !== Boolean(tweak?.swapLR);
  const clones = piece.parts.map((p) => {
    const g = p.geometry.clone();
    g.applyMatrix4(rotM);
    if (!preFlip) return g;
    const m = mirrorGeometryX(g);
    g.dispose();
    return m;
  });
  const rawBox = computeCombinedBounds(clones);
  const ext = new THREE.Vector3();
  rawBox.getSize(ext);

  const sMult = tweak?.scale ?? 1.0;
  const targetH = (fit.targetHeightM ?? 0.375) * heightScale * sMult;
  const targetW = (fit.targetWidthM ?? 0.168) * heightScale * sMult;
  const targetL = (fit.targetLengthM ?? 0.300) * heightScale * sMult;
  const sx = targetW / Math.max(ext.x, 1e-4);
  const sy = targetH / Math.max(ext.y, 1e-4);
  const sz = targetL / Math.max(ext.z, 1e-4);

  const yawRad = THREE.MathUtils.degToRad(footYawDeg);
  const cy = Math.cos(yawRad), syaw = Math.sin(yawRad);

  // First pass: scale + yaw + ground sole at Y=0, then measure boot's OWN ankle & top-cuff centroids
  let ankSumX = 0, ankSumZ = 0, ankCnt = 0;
  let cufSumX = 0, cufSumZ = 0, cufCnt = 0;
  for (const g of clones) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i) * sx;
      const ly = (pos.getY(i) - rawBox.min.y) * sy;
      const lz = pos.getZ(i) * sz;
      const rx = cy * lx + syaw * lz;
      const rz = -syaw * lx + cy * lz;
      pos.setXYZ(i, rx, ly, rz);
      if (ly >= 0.16 * targetH && ly <= 0.30 * targetH) {
        ankSumX += rx; ankSumZ += rz; ankCnt++;
      }
      if (ly >= 0.80 * targetH && ly <= 1.00 * targetH) {
        cufSumX += rx; cufSumZ += rz; cufCnt++;
      }
    }
  }
  const bootAnkleX = ankCnt >= 6 ? ankSumX / ankCnt : 0;
  const bootAnkleZ = ankCnt >= 6 ? ankSumZ / ankCnt : 0;
  const bootCuffX = cufCnt >= 6 ? cufSumX / cufCnt : bootAnkleX;
  const bootCuffZ = cufCnt >= 6 ? cufSumZ / cufCnt : bootAnkleZ;

  // Target ankle & cuff XZ from actual leg/trouser geometry (bone-interpolated fallback)
  const ox = ((fit.offsetM?.[0] ?? 0.0) + (tweak?.offsetX ?? 0)) * heightScale;
  const oy = (fit.offsetM?.[1] ?? 0.0005) + (tweak?.offsetY ?? 0);
  const oz = ((fit.offsetM?.[2] ?? 0.0) + (tweak?.offsetZ ?? 0)) * heightScale;

  const tgtAnkleX = (legAnkleXZ ? legAnkleXZ[0] : lAnkle.x + 0.008 * heightScale) + ox;
  const tgtAnkleZ = (legAnkleXZ ? legAnkleXZ[1] : lAnkle.z + 0.005 * heightScale) + oz;
  let tgtCuffX: number;
  let tgtCuffZ: number;
  if (legCuffXZ) {
    tgtCuffX = legCuffXZ[0] + ox;
    tgtCuffZ = legCuffXZ[1] + oz;
  } else {
    const tY = Math.max(0, Math.min(1, (0.9 * targetH - lAnkle.y) / Math.max(lKnee.y - lAnkle.y, 1e-4)));
    tgtCuffX = lAnkle.x + tY * (lKnee.x - lAnkle.x) + ox;
    tgtCuffZ = lAnkle.z + tY * (lKnee.z - lAnkle.z) - 0.022 * heightScale + oz;
  }

  const dAnkX = tgtAnkleX - bootAnkleX;
  const dAnkZ = tgtAnkleZ - bootAnkleZ;
  const dCufX = tgtCuffX - (bootCuffX + dAnkX);
  const dCufZ = tgtCuffZ - (bootCuffZ + dAnkZ);
  const cuffFlare = fit.cuffFlare ?? 0.14;

  // Second pass: exact 2-anchor alignment + smooth cuff flare + measure achieved error
  let finAnkX = 0, finAnkZ = 0, finAnkN = 0;
  let finCufX = 0, finCufZ = 0, finCufN = 0;
  let minY = Infinity;
  for (const g of clones) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const rx = pos.getX(i);
      const ly = pos.getY(i);
      const rz = pos.getZ(i);
      const wy = ly + oy;
      const wShear = smoothstep(0.18 * targetH, 0.90 * targetH, wy);
      let wx = rx + dAnkX + wShear * dCufX;
      let wz = rz + dAnkZ + wShear * dCufZ;

      if (cuffFlare !== 0) {
        const wCuff = smoothstep(0.54 * targetH, 0.96 * targetH, wy);
        const ax = tgtAnkleX + wShear * (tgtCuffX - tgtAnkleX);
        const az = tgtAnkleZ + wShear * (tgtCuffZ - tgtAnkleZ);
        wx = ax + (wx - ax) * (1 + cuffFlare * wCuff);
        wz = az + (wz - az) * (1 + cuffFlare * wCuff);
      }

      pos.setXYZ(i, wx, wy, wz);
      if (wy < minY) minY = wy;
      if (ly >= 0.16 * targetH && ly <= 0.30 * targetH) {
        finAnkX += wx; finAnkZ += wz; finAnkN++;
      }
      if (ly >= 0.80 * targetH && ly <= 1.00 * targetH) {
        finCufX += wx; finCufZ += wz; finCufN++;
      }
    }
    pos.needsUpdate = true;
    g.computeVertexNormals();
    g.computeBoundingBox();
  }

  const cuffOffsetMm = finCufN >= 6 ? Math.hypot(finCufX / finCufN - tgtCuffX, finCufZ / finCufN - tgtCuffZ) * 1000 : 0;
  const ankleOffsetMm = finAnkN >= 6 ? Math.hypot(finAnkX / finAnkN - tgtAnkleX, finAnkZ / finAnkN - tgtAnkleZ) * 1000 : 0;
  const right = clones.map((g) => mirrorGeometryX(g));
  return {
    left: clones,
    right,
    cuffOffsetMm: Math.round(cuffOffsetMm * 10) / 10,
    ankleOffsetMm: Math.round(ankleOffsetMm * 10) / 10,
    soleMinYMm: Math.round((Number.isFinite(minY) ? minY : 0) * 1000 * 10) / 10,
    targetH,
  };
}

function sampleSkinnedLeftForearm(
  mesh: THREE.Object3D | undefined,
  lElbow: THREE.Vector3,
  lWrist: THREE.Vector3,
): { pProx: THREE.Vector3; pDist: THREE.Vector3; rProx: number; rDist: number } {
  const boneVec = lWrist.clone().sub(lElbow);
  const boneLen = Math.max(boneVec.length(), 1e-5);
  const uEw = boneVec.clone().divideScalar(boneLen);

  let pProx = lElbow.clone().addScaledVector(boneVec, 0.28);
  let pDist = lElbow.clone().addScaledVector(boneVec, 0.82);
  let rProx = 0.056;
  let rDist = 0.039;

  if (!mesh || !(mesh as THREE.SkinnedMesh).isSkinnedMesh) {
    return { pProx, pDist, rProx, rDist };
  }
  const sm = mesh as THREE.SkinnedMesh;
  const pos = sm.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos) return { pProx, pDist, rProx, rDist };

  sm.updateWorldMatrix(true, false);
  const proxPts: THREE.Vector3[] = [];
  const distPts: THREE.Vector3[] = [];
  const v = new THREE.Vector3();
  const rel = new THREE.Vector3();
  const radV = new THREE.Vector3();

  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    sm.applyBoneTransform(i, v);
    v.applyMatrix4(sm.matrixWorld);
    if (v.x < 0.05) continue;
    rel.copy(v).sub(lElbow);
    const proj = rel.dot(uEw);
    const t = proj / boneLen;
    if (t < 0.22 || t > 0.90) continue;
    radV.copy(rel).addScaledVector(uEw, -proj);
    const rad = radV.length();
    if (t <= 0.42 && rad < 0.085) proxPts.push(v.clone());
    else if (t >= 0.72 && rad < 0.075) distPts.push(v.clone());
  }

  const measureRing = (pts: THREE.Vector3[]): { center: THREE.Vector3; r90: number } | null => {
    if (pts.length < 8) return null;
    const ctr = new THREE.Vector3();
    for (const pt of pts) ctr.add(pt);
    ctr.divideScalar(pts.length);
    const rs: number[] = [];
    for (const pt of pts) {
      rel.copy(pt).sub(ctr);
      const pr = rel.dot(uEw);
      radV.copy(rel).addScaledVector(uEw, -pr);
      rs.push(radV.length());
    }
    rs.sort((a, b) => a - b);
    return { center: ctr, r90: rs[Math.min(rs.length - 1, Math.floor(rs.length * 0.9))] };
  };

  const mp = measureRing(proxPts);
  const md = measureRing(distPts);
  if (mp) { pProx = mp.center; rProx = mp.r90; }
  if (md) { pDist = md.center; rDist = md.r90; }
  return { pProx, pDist, rProx, rDist };
}

function buildFittedBracerGeoms(
  piece: LoadedWardrobePiece,
  heightScale: number,
  lElbow: THREE.Vector3,
  lWrist: THREE.Vector3,
  skinMesh: THREE.Object3D | undefined,
  tweak?: WardrobeLiveTweak,
): {
  left: THREE.BufferGeometry[];
  right: THREE.BufferGeometry[];
  axisOffsetMm: number;
} {
  const fit = piece.meta.fit ?? {};
  const rotDeg: [number, number, number] = [
    fit.rotDeg?.[0] ?? 0,
    (fit.rotDeg?.[1] ?? 0) + (tweak?.rotY ?? 0),
    (fit.rotDeg?.[2] ?? 0) + (tweak?.rotZ ?? 0),
  ];
  const rotM = makeEulerMatrix(rotDeg);
  const preFlip = (fit.sourceSide === 'R') !== Boolean(tweak?.swapLR);
  const clones = piece.parts.map((p) => {
    const g = p.geometry.clone();
    g.applyMatrix4(rotM);
    if (!preFlip) return g;
    const m = mirrorGeometryX(g);
    g.dispose();
    return m;
  });

  const rawBox = computeCombinedBounds(clones);
  const y0 = rawBox.min.y;
  const y1 = rawBox.max.y;
  const yh = Math.max(y1 - y0, 1e-4);
  const yMid = 0.5 * (y0 + y1);

  // Pass 1: normalize Y to [-0.5, +0.5] and measure closed-tube ring centroids
  let loX = 0, loZ = 0, loN = 0;
  let hiX = 0, hiZ = 0, hiN = 0;
  for (const g of clones) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i) / yh;
      const ly = (pos.getY(i) - yMid) / yh;
      const lz = pos.getZ(i) / yh;
      pos.setXYZ(i, lx, ly, lz);
      if (ly >= -0.44 && ly <= -0.14) { loX += lx; loZ += lz; loN++; }
      if (ly >= 0.06 && ly <= 0.30) { hiX += lx; hiZ += lz; hiN++; }
    }
  }
  const cLoX = loN >= 6 ? loX / loN : 0;
  const cLoZ = loN >= 6 ? loZ / loN : 0;
  const cHiX = hiN >= 6 ? hiX / hiN : cLoX;
  const cHiZ = hiN >= 6 ? hiZ / hiN : cLoZ;

  // Center tube along local (0, y, 0) & measure 75th-percentile proximal/distal radii
  const rProxArr: number[] = [];
  const rDistArr: number[] = [];
  for (const g of clones) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const ly = pos.getY(i);
      const t = smoothstep(-0.32, 0.22, ly);
      const lx = pos.getX(i) - (cLoX + t * (cHiX - cLoX));
      const lz = pos.getZ(i) - (cLoZ + t * (cHiZ - cLoZ));
      pos.setXYZ(i, lx, ly, lz);
      const r = Math.hypot(lx, lz);
      if (ly >= -0.44 && ly <= -0.14) rDistArr.push(r);
      if (ly >= 0.06 && ly <= 0.30) rProxArr.push(r);
    }
  }
  const pct75 = (arr: number[], fb: number) => {
    if (arr.length === 0) return fb;
    arr.sort((a, b) => a - b);
    return arr[Math.min(arr.length - 1, Math.floor(arr.length * 0.75))];
  };
  const rBrProx = pct75(rProxArr, 0.28);
  const rBrDist = pct75(rDistArr, rBrProx);

  const { pProx, pDist, rProx: rSkinProx, rDist: rSkinDist } = sampleSkinnedLeftForearm(skinMesh, lElbow, lWrist);
  const ey = pProx.clone().sub(pDist).normalize();
  const outHint = new THREE.Vector3(0.85, 0.45, 0.25);
  const ez = outHint.clone().addScaledVector(ey, -outHint.dot(ey)).normalize();
  const ex = new THREE.Vector3().crossVectors(ey, ez).normalize();

  const boneLen = lWrist.distanceTo(lElbow);
  const sMult = tweak?.scale ?? 1.0;
  const sm = fit.scaleMult ?? [1.0, 1.0, 1.0];
  const targetLen = (fit.targetLengthM ?? Math.min(0.185 * heightScale, boneLen * 0.68)) * sMult;
  const clearanceM = (fit.radialClearanceM ?? 0.008) * heightScale;
  const radScale = Math.max(
    (rSkinProx + clearanceM) / Math.max(rBrProx, 1e-4),
    (rSkinDist + clearanceM) / Math.max(rBrDist, 1e-4),
  ) * sMult;

  const midCtr = pProx.clone().add(pDist).multiplyScalar(0.5);
  const ox = ((fit.offsetM?.[0] ?? 0) + (tweak?.offsetX ?? 0)) * heightScale;
  const oy = ((fit.offsetM?.[1] ?? 0) + (tweak?.offsetY ?? 0)) * heightScale;
  const oz = ((fit.offsetM?.[2] ?? 0) + (tweak?.offsetZ ?? 0)) * heightScale;

  let finHiX = 0, finHiZ = 0, finHiN = 0;
  let finLoX = 0, finLoZ = 0, finLoN = 0;
  for (const g of clones) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const lx = pos.getX(i) * radScale * sm[0];
      const ly = pos.getY(i) * targetLen * sm[1];
      const lz = pos.getZ(i) * radScale * sm[2];
      const wx = ex.x * lx + ey.x * ly + ez.x * lz + midCtr.x + ox;
      const wy = ex.y * lx + ey.y * ly + ez.y * lz + midCtr.y + oy;
      const wz = ex.z * lx + ey.z * ly + ez.z * lz + midCtr.z + oz;
      pos.setXYZ(i, wx, wy, wz);
      if (ly >= 0.06 * targetLen && ly <= 0.30 * targetLen) { finHiX += lx; finHiZ += lz; finHiN++; }
      if (ly >= -0.44 * targetLen && ly <= -0.14 * targetLen) { finLoX += lx; finLoZ += lz; finLoN++; }
    }
    pos.needsUpdate = true;
    g.computeVertexNormals();
    g.computeBoundingBox();
  }

  const proxMm = finHiN >= 6 ? Math.hypot(finHiX / finHiN, finHiZ / finHiN) * 1000 : 0;
  const distMm = finLoN >= 6 ? Math.hypot(finLoX / finLoN, finLoZ / finLoN) * 1000 : 0;
  const right = clones.map((g) => mirrorGeometryX(g));
  return {
    left: clones,
    right,
    axisOffsetMm: Math.round(Math.max(proxMm, distMm) * 10) / 10,
  };
}

function buildFittedBoxGeoms(
  piece: LoadedWardrobePiece,
  targetBox: THREE.Box3,
  heightScale: number,
  tweak?: WardrobeLiveTweak,
): { left: THREE.BufferGeometry[]; right?: THREE.BufferGeometry[] } {
  const fit = piece.meta.fit ?? {};
  const rotDeg: [number, number, number] = [
    fit.rotDeg?.[0] ?? 0,
    (fit.rotDeg?.[1] ?? 0) + (tweak?.rotY ?? 0),
    (fit.rotDeg?.[2] ?? 0) + (tweak?.rotZ ?? 0),
  ];
  const rotM = makeEulerMatrix(rotDeg);
  const preFlip = (fit.sourceSide === 'R') !== Boolean(tweak?.swapLR);
  const rawClones = piece.parts.map((p) => p.geometry.clone());
  const origBox = computeCombinedBounds(rawClones);
  const origCenter = new THREE.Vector3();
  origBox.getCenter(origCenter);
  const clones = rawClones.map((g) => {
    g.translate(-origCenter.x, -origCenter.y, -origCenter.z);
    g.applyMatrix4(rotM);
    if (!preFlip) return g;
    const m = mirrorGeometryX(g);
    g.dispose();
    return m;
  });

  const pBox = computeCombinedBounds(clones);
  const pExt = new THREE.Vector3();
  const tExt = new THREE.Vector3();
  pBox.getSize(pExt);
  targetBox.getSize(tExt);

  const sMult = tweak?.scale ?? 1.0;
  const sm = fit.scaleMult ?? [1.05, 1.05, 1.05];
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

  const ox = ((fit.offsetM?.[0] ?? 0) + (tweak?.offsetX ?? 0)) * heightScale;
  const oy = ((fit.offsetM?.[1] ?? 0) + (tweak?.offsetY ?? 0)) * heightScale;
  const oz = ((fit.offsetM?.[2] ?? 0) + (tweak?.offsetZ ?? 0)) * heightScale;

  for (const g of clones) {
    g.translate(tCenter.x - pCenter.x + ox, tCenter.y - pCenter.y + oy, tCenter.z - pCenter.z + oz);
    g.computeVertexNormals();
    g.computeBoundingBox();
  }

  const mirror = piece.meta.mirror ?? (piece.slot === 'pauldrons' || piece.slot === 'bracers');
  const right = mirror ? clones.map((g) => mirrorGeometryX(g)) : undefined;
  return { left: clones, right };
}

interface ResolvedBoneBoxPreset {
  bone: BoneId;
  boxMinM: [number, number, number];
  boxMaxM: [number, number, number];
  defaultHairPolicy?: HairPolicy;
  defaultHideProc?: string[];
  defaultTintFrom?: WardrobeTintSource;
  defaultMotion?: WardrobeSecondaryMotionSpec;
}

const DEFAULT_SLOT_ATTACH_PRESETS: Record<string, ResolvedBoneBoxPreset> = {
  head: {
    bone: 'head',
    boxMinM: [-0.14, 0.0, -0.14],
    boxMaxM: [0.14, 0.26, 0.16],
    defaultHairPolicy: 'hide',
    defaultTintFrom: 'skinTone',
  },
  hat: {
    bone: 'head',
    boxMinM: [-0.145, 0.075, -0.155],
    boxMaxM: [0.145, 0.245, 0.155],
    defaultHairPolicy: 'tuck-crown',
  },
  neck: {
    bone: 'neck',
    boxMinM: [-0.11, -0.095, -0.095],
    boxMaxM: [0.11, 0.045, 0.115],
  },
  pack: {
    bone: 'chest',
    boxMinM: [-0.16, -0.22, -0.26],
    boxMaxM: [0.16, 0.14, -0.07],
  },
  satchel: {
    bone: 'hips',
    boxMinM: [0.11, -0.18, -0.11],
    boxMaxM: [0.27, 0.04, 0.11],
  },
  bandolier: {
    bone: 'chest',
    boxMinM: [-0.18, -0.22, -0.15],
    boxMaxM: [0.18, 0.18, 0.16],
  },
  eyewear: {
    bone: 'head',
    boxMinM: [-0.078, 0.068, -0.022],
    boxMaxM: [0.078, 0.114, 0.110],
  },
  horns: {
    bone: 'head',
    boxMinM: [-0.22, 0.085, -0.14],
    boxMaxM: [0.22, 0.34, 0.14],
    defaultHairPolicy: 'keep',
    defaultHideProc: ['fantasy.horns'],
  },
  tusks: {
    bone: 'head',
    boxMinM: [-0.048, -0.042, 0.078],
    boxMaxM: [0.048, 0.015, 0.135],
    defaultHairPolicy: 'keep',
    defaultHideProc: ['head.tusks'],
  },
  wings: {
    bone: 'chest',
    boxMinM: [-0.68, -0.34, -0.46],
    boxMaxM: [0.68, 0.44, -0.08],
    defaultHideProc: ['fantasy.wings', 'fantasy.wings.claws', 'fantasy.wings.membrane', 'fantasy.wings.feathers'],
    defaultTintFrom: 'skinTone',
    defaultMotion: { mode: 'wing-flap', flapDeg: 13, sweepDeg: 5, freqHz: 0.52 },
  },
  tail: {
    bone: 'hips',
    boxMinM: [-0.14, -0.52, -0.62],
    boxMaxM: [0.14, 0.08, -0.07],
    defaultHideProc: ['fantasy.tail', 'fantasy.tail.accent'],
    defaultTintFrom: 'skinTone',
    defaultMotion: { mode: 'tail-sway', swayDeg: 14, pitchDeg: 5, freqHz: 0.72, segments: 3 },
  },
};

export function resolveSecondaryMotionSpec(
  slot: WardrobeSlot,
  piece: LoadedWardrobePiece,
): WardrobeSecondaryMotionSpec | null {
  const explicit = piece.meta.attach?.motion;
  if (explicit) {
    return explicit.mode === 'none' ? null : explicit;
  }
  const preset = DEFAULT_SLOT_ATTACH_PRESETS[slot];
  if (preset?.defaultMotion && preset.defaultMotion.mode !== 'none') {
    return preset.defaultMotion;
  }
  return null;
}

/**
 * Synthesize a lightweight runtime skinning rig for rigid `wings` (`wing.root -> wing.L/R`)
 * or `tail` / `pendulum` (`tail.01 -> tail.02 -> ...`) wardrobe geometries so static GLBs
 * animate smoothly in the editor & export with real glTF bones + secondary-motion metadata.
 */
function buildSecondaryMotionSkinnedGroup(
  geoms: THREE.BufferGeometry[],
  mats: THREE.Material[],
  piece: LoadedWardrobePiece,
  anchorWorld: THREE.Vector3,
  spec: WardrobeSecondaryMotionSpec,
  groupName: string,
): { group: THREE.Group; controller: MountedSecondaryMotionController } {
  const group = new THREE.Group();
  group.name = groupName;
  group.userData.wardrobeSlot = piece.slot;
  group.userData.parahumanSecondaryMotion = { ...spec };

  const box = computeCombinedBounds(geoms);
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  box.getCenter(center);
  box.getSize(size);

  const rootBone = new THREE.Bone();
  const bones: THREE.Bone[] = [rootBone];
  const restQuats: THREE.Quaternion[] = [];
  let wingL: THREE.Bone | undefined;
  let wingR: THREE.Bone | undefined;

  if (spec.mode === 'wing-flap') {
    const rootHalf = Math.max(0.025, size.x * 0.5 * (spec.rootHalfFrac ?? 0.12));
    // Root sits at center spine on back of chest; L/R hinge bones sit right at scapular wing roots
    rootBone.name = `${piece.slot}.root`;
    rootBone.position.set(anchorWorld.x, center.y, box.max.z);
    wingL = new THREE.Bone();
    wingL.name = `${piece.slot}.L`;
    wingL.position.set(rootHalf, 0, 0);
    wingR = new THREE.Bone();
    wingR.name = `${piece.slot}.R`;
    wingR.position.set(-rootHalf, 0, 0);
    rootBone.add(wingL, wingR);
    bones.push(wingL, wingR);
    group.add(rootBone);
    group.updateMatrixWorld(true);

    const skeleton = new THREE.Skeleton(bones);
    const invMats = bones.map((b) => b.matrixWorld.clone().invert());
    skeleton.boneInverses = invMats;

    const blendBand = Math.max(0.03, rootHalf * 1.15);
    geoms.forEach((g, idx) => {
      const pos = g.getAttribute('position') as THREE.BufferAttribute;
      const n = pos.count;
      const si = new Uint16Array(n * 4);
      const sw = new Float32Array(n * 4);
      for (let i = 0; i < n; i++) {
        const dx = pos.getX(i) - anchorWorld.x;
        const absX = Math.abs(dx);
        const wingW = smoothstep(rootHalf * 0.35, rootHalf + blendBand, absX);
        const rootW = 1 - wingW;
        const wingIdx = dx >= 0 ? 1 : 2;
        si[i * 4] = 0;
        sw[i * 4] = rootW;
        si[i * 4 + 1] = wingIdx;
        sw[i * 4 + 1] = wingW;
      }
      g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
      g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
      const sm = new THREE.SkinnedMesh(g, mats[idx]!);
      sm.name = `${groupName}.${idx}`;
      sm.castShadow = true;
      sm.receiveShadow = true;
      sm.bind(skeleton, new THREE.Matrix4());
      group.add(sm);
    });
  } else {
    // Tail / pendulum chain: detect root (closest to anchor bone) and tip (farthest vertex from anchor)
    let rootPt = anchorWorld.clone();
    let tipPt = new THREE.Vector3(anchorWorld.x, box.min.y, box.min.z);
    let minDistSq = Infinity;
    let maxDistSq = -1;
    const v = new THREE.Vector3();
    for (const g of geoms) {
      const pos = g.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i);
        const d2 = v.distanceToSquared(anchorWorld);
        if (d2 < minDistSq) { minDistSq = d2; rootPt.copy(v); }
        if (d2 > maxDistSq) { maxDistSq = d2; tipPt.copy(v); }
      }
    }
    const segCount = Math.max(2, Math.min(5, Math.round(spec.segments ?? 3)));
    const axis = tipPt.clone().sub(rootPt);
    const axisLen = Math.max(0.05, axis.length());
    const axisDir = axis.clone().divideScalar(axisLen);

    rootBone.name = `${piece.slot}.01`;
    rootBone.position.copy(rootPt);
    let prev = rootBone;
    const bonePts: THREE.Vector3[] = [rootPt.clone()];
    for (let s = 1; s < segCount; s++) {
      const b = new THREE.Bone();
      b.name = `${piece.slot}.0${s + 1}`;
      const stepVec = axisDir.clone().multiplyScalar(axisLen / segCount);
      b.position.copy(stepVec);
      prev.add(b);
      bones.push(b);
      bonePts.push(rootPt.clone().addScaledVector(axisDir, (axisLen * s) / segCount));
      prev = b;
    }
    group.add(rootBone);
    group.updateMatrixWorld(true);

    const skeleton = new THREE.Skeleton(bones);
    skeleton.boneInverses = bones.map((b) => b.matrixWorld.clone().invert());

    geoms.forEach((g, idx) => {
      const pos = g.getAttribute('position') as THREE.BufferAttribute;
      const n = pos.count;
      const si = new Uint16Array(n * 4);
      const sw = new Float32Array(n * 4);
      for (let i = 0; i < n; i++) {
        v.fromBufferAttribute(pos, i);
        const t = Math.max(0, Math.min(1, v.sub(rootPt).dot(axisDir) / axisLen));
        const f = t * (segCount - 1);
        const b0 = Math.min(segCount - 1, Math.floor(f));
        const b1 = Math.min(segCount - 1, b0 + 1);
        const frac = f - b0;
        // Smoothstep blend between adjacent chain bones for organic S-curve sway
        const w1 = frac * frac * (3 - 2 * frac);
        const w0 = 1 - w1;
        si[i * 4] = b0;
        sw[i * 4] = w0;
        si[i * 4 + 1] = b1;
        sw[i * 4 + 1] = b1 === b0 ? 0 : w1;
      }
      g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(si, 4));
      g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
      const sm = new THREE.SkinnedMesh(g, mats[idx]!);
      sm.name = `${groupName}.${idx}`;
      sm.castShadow = true;
      sm.receiveShadow = true;
      sm.bind(skeleton, new THREE.Matrix4());
      group.add(sm);
    });
  }

  for (const b of bones) restQuats.push(b.quaternion.clone());
  return {
    group,
    controller: {
      slot: piece.slot,
      pieceId: piece.id,
      spec,
      bones,
      restQuats,
      wingL,
      wingR,
      wingLRest: wingL?.quaternion.clone(),
      wingRRest: wingR?.quaternion.clone(),
    },
  };
}

const _secEuler = new THREE.Euler();
const _secQuat = new THREE.Quaternion();

/**
 * Drive procedural secondary motion on mounted anatomical wardrobe pieces (`wings`, `tail`,
 * `pendulum`) at `timeSec`. `activity` (`0..1`) scales tempo and amplitude from calm idle
 * breathing (`0.25`) up to vigorous walk/run/attack beats (`0.7..1.0`).
 */
export function updateWardrobeSecondaryMotion(
  mounted: MountedWardrobeState | null | undefined,
  timeSec: number,
  activity = 0.25,
): void {
  if (!mounted || mounted.secondaryMotion.length === 0) return;
  const act = Math.max(0, Math.min(1, activity));
  const ampScale = 0.72 + 0.95 * act;
  const freqScale = 0.85 + 0.65 * act;

  for (const ctrl of mounted.secondaryMotion) {
    const spec = ctrl.spec;
    const phase = spec.phaseOffset ?? 0;
    if (spec.mode === 'wing-flap' && ctrl.wingL && ctrl.wingR && ctrl.wingLRest && ctrl.wingRRest) {
      const freq = (spec.freqHz ?? 0.52) * freqScale;
      const w = timeSec * Math.PI * 2 * freq + phase;
      const flapRad = THREE.MathUtils.degToRad((spec.flapDeg ?? 13) * ampScale) * Math.sin(w);
      const sweepRad = THREE.MathUtils.degToRad((spec.sweepDeg ?? 5) * ampScale) * Math.cos(w);
      // Left wing (+X): +Y sweep back/forward, +Z dihedral lift/drop
      _secEuler.set(sweepRad * 0.35, -flapRad, flapRad * 0.45, 'XYZ');
      _secQuat.setFromEuler(_secEuler);
      ctrl.wingL.quaternion.copy(ctrl.wingLRest).multiply(_secQuat);
      // Right wing (-X): mirror Y and Z symmetrically
      _secEuler.set(sweepRad * 0.35, flapRad, -flapRad * 0.45, 'XYZ');
      _secQuat.setFromEuler(_secEuler);
      ctrl.wingR.quaternion.copy(ctrl.wingRRest).multiply(_secQuat);
    } else if (spec.mode === 'tail-sway' || spec.mode === 'pendulum') {
      const freq = (spec.freqHz ?? 0.72) * freqScale;
      const wBase = timeSec * Math.PI * 2 * freq + phase;
      const swayRad = THREE.MathUtils.degToRad((spec.swayDeg ?? 14) * ampScale);
      const pitchRad = THREE.MathUtils.degToRad((spec.pitchDeg ?? 5) * ampScale);
      const n = ctrl.bones.length;
      for (let i = 0; i < n; i++) {
        const b = ctrl.bones[i]!;
        const rest = ctrl.restQuats[i]!;
        // Traveling S-wave with progressive phase lag & slightly wider tip swing
        const linkGain = 0.65 + 0.55 * (i / Math.max(1, n - 1));
        const yaw = swayRad * linkGain * Math.sin(wBase - i * 0.78);
        const pitch = pitchRad * linkGain * Math.sin(wBase * 2 - i * 0.62);
        _secEuler.set(pitch, yaw, yaw * 0.22, 'XYZ');
        _secQuat.setFromEuler(_secEuler);
        b.quaternion.copy(rest).multiply(_secQuat);
      }
    }
  }
}

/** Snap all mounted secondary-motion bones back to their exact rest pose (e.g. before deterministic export/fitting). */
export function resetWardrobeSecondaryMotion(mounted: MountedWardrobeState | null | undefined): void {
  if (!mounted) return;
  for (const ctrl of mounted.secondaryMotion) {
    for (let i = 0; i < ctrl.bones.length; i++) {
      ctrl.bones[i]!.quaternion.copy(ctrl.restQuats[i]!);
    }
  }
}

function resolveHeadwearHairPolicy(piece: LoadedWardrobePiece): HairPolicy {
  const p = piece.meta.attach?.hairPolicy ?? piece.meta.fit?.hairPolicy;
  if (p === 'hide' || p === 'keep' || p === 'tuck-crown') return p;
  if (piece.slot === 'helmet') return 'hide';
  if (piece.slot === 'hat') return 'tuck-crown';
  return 'keep';
}

/**
 * Softly tuck hair vertices above the hatband (`head.y + tuckStartYM * heightScale`)
 * radially inward & slightly down so hair stays cleanly visible around the ears, cheeks,
 * and nape underneath brims/bonnets/caps without poking through the hat crown.
 */
export function applyHatCrownTuck(
  geoms: THREE.BufferGeometry[],
  headPos: THREE.Vector3,
  heightScale: number,
  tuckStartYM = 0.095,
  tuckScale = 0.78,
): void {
  const yStart = headPos.y + tuckStartYM * heightScale;
  const bandH = 0.048 * heightScale;
  const clampScale = Math.max(0.55, Math.min(0.98, tuckScale));
  for (const g of geoms) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos) continue;
    for (let i = 0; i < pos.count; i++) {
      const vx = pos.getX(i);
      const vy = pos.getY(i);
      const vz = pos.getZ(i);
      if (vy <= yStart) continue;
      const w = smoothstep(yStart, yStart + bandH, vy);
      const rx = vx - headPos.x;
      const rz = vz - headPos.z;
      const s = 1 - (1 - clampScale) * w;
      const dy = (vy - yStart) * (1 - clampScale) * 0.45 * w;
      pos.setXYZ(i, headPos.x + rx * s, vy - dy, headPos.z + rz * s);
    }
    pos.needsUpdate = true;
    g.computeVertexNormals();
    g.computeBoundingBox();
  }
}

interface SkullBounds {
  crownY: number;
  jawY: number;
  eyeY: number;
  headH: number;
  skullScale: number;
  skullCx: number;
  skullHalfX: number;
  skullBackZ: number;
  skullFrontZ: number;
  skullHalfZ: number;
  skullCz: number;
  skullForeZ: number;
  skullOrigin: THREE.Vector3;
}

/**
 * Measure real cranial bounds directly from `body.skin` in the current portrait pose
 * so hair, helmets, hats, and eyewear stay seated on the scalp across any
 * `body.proportions`, `frame.headSize`, `body.age`, or stature.
 */
function measureSkullBounds(human: HumanModel, headPos: THREE.Vector3, heightScale: number): SkullBounds {
  const skinMesh = human.meshes['body.skin'];
  const anchors = (skinMesh?.geometry?.userData as { faceAnchors?: FaceAnchors } | undefined)?.faceAnchors;
  const fallbackHeadH = 0.226 * heightScale;
  const fallbackCrownY = headPos.y + 0.185 * heightScale;
  const fallbackJawY = anchors?.jawY ?? (fallbackCrownY - fallbackHeadH);
  const fallbackEyeY = anchors?.eyeY ?? (fallbackCrownY - 0.104 * heightScale);

  if (!skinMesh || !(skinMesh as THREE.SkinnedMesh).isSkinnedMesh) {
    const headH = Math.max(0.15, Math.min(0.30, fallbackCrownY - fallbackJawY));
    const skullScale = headH / 0.226;
    return {
      crownY: fallbackCrownY,
      jawY: fallbackJawY,
      eyeY: fallbackEyeY,
      headH,
      skullScale,
      skullCx: headPos.x,
      skullHalfX: 0.084 * skullScale,
      skullBackZ: headPos.z - 0.091 * skullScale,
      skullFrontZ: headPos.z + 0.102 * skullScale,
      skullHalfZ: 0.0965 * skullScale,
      skullCz: headPos.z + 0.0055 * skullScale,
      skullForeZ: headPos.z + 0.098 * skullScale,
      skullOrigin: new THREE.Vector3(headPos.x, fallbackCrownY - 0.855 * headH, headPos.z + 0.005 * skullScale),
    };
  }

  const sm = skinMesh as THREE.SkinnedMesh;
  const pos = sm.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!pos) {
    const skullScale = heightScale;
    return {
      crownY: fallbackCrownY,
      jawY: fallbackJawY,
      eyeY: fallbackEyeY,
      headH: fallbackHeadH,
      skullScale,
      skullCx: headPos.x,
      skullHalfX: 0.084 * skullScale,
      skullBackZ: headPos.z - 0.091 * skullScale,
      skullFrontZ: headPos.z + 0.102 * skullScale,
      skullHalfZ: 0.0965 * skullScale,
      skullCz: headPos.z + 0.0055 * skullScale,
      skullForeZ: headPos.z + 0.098 * skullScale,
      skullOrigin: new THREE.Vector3(headPos.x, fallbackCrownY - 0.855 * fallbackHeadH, headPos.z + 0.005 * skullScale),
    };
  }

  sm.updateWorldMatrix(true, false);
  const v = new THREE.Vector3();
  const yLo = headPos.y - 0.14 * heightScale;
  const yHi = headPos.y + 0.30 * heightScale;
  const xLim = 0.18 * heightScale;

  let crownY = -Infinity;
  const headPts: Array<[number, number, number]> = [];
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    sm.applyBoneTransform(i, v);
    v.applyMatrix4(sm.matrixWorld);
    if (v.y < yLo || v.y > yHi || Math.abs(v.x - headPos.x) > xLim) continue;
    headPts.push([v.x, v.y, v.z]);
    if (v.y > crownY) crownY = v.y;
  }
  if (!Number.isFinite(crownY)) crownY = fallbackCrownY;

  const eyeY = anchors?.eyeY ?? (crownY - 0.104 * heightScale);
  const eyeZ = anchors?.mouthZ ? anchors.mouthZ - 0.02 : headPos.z + 0.085 * heightScale;
  let jawY = anchors?.jawY ?? Infinity;
  if (!Number.isFinite(jawY)) {
    for (const [px, py, pz] of headPts) {
      if (Math.abs(px - headPos.x) < 0.025 && py < eyeY - 0.055 && pz > eyeZ - 0.035 && py < jawY) {
        jawY = py;
      }
    }
    if (!Number.isFinite(jawY)) jawY = eyeY - 0.115 * heightScale;
  }
  const headH = Math.max(0.15, Math.min(0.30, crownY - jawY));
  const skullScale = headH / 0.226;

  const cranX: number[] = [];
  const cranAbsX: number[] = [];
  const cranZ: number[] = [];
  const browZ: number[] = [];
  for (const [px, py, pz] of headPts) {
    if (py >= eyeY - 0.015 * heightScale) {
      cranX.push(px);
      cranZ.push(pz);
    }
    if (py >= eyeY + 0.015 * heightScale) {
      browZ.push(pz);
    }
  }
  const pct = (arr: number[], q: number, fb: number): number => {
    if (arr.length === 0) return fb;
    arr.sort((a, b) => a - b);
    return arr[Math.min(arr.length - 1, Math.max(0, Math.floor(arr.length * q)))];
  };
  const skullCx = cranX.length >= 12 ? pct(cranX, 0.5, headPos.x) : headPos.x;
  for (const px of cranX) cranAbsX.push(Math.abs(px - skullCx));
  const skullHalfX = cranAbsX.length >= 12
    ? Math.max(0.055, Math.min(0.13, pct(cranAbsX, 0.98, 0.084 * skullScale)))
    : 0.084 * skullScale;
  const skullBackZ = cranZ.length >= 12 ? pct(cranZ, 0.01, headPos.z - 0.091 * skullScale) : headPos.z - 0.091 * skullScale;
  const skullFrontZ = browZ.length >= 8 ? pct(browZ, 0.99, headPos.z + 0.102 * skullScale) : headPos.z + 0.102 * skullScale;
  const skullForeZ = browZ.length >= 8 ? pct(browZ, 0.95, skullFrontZ - 0.004 * skullScale) : skullFrontZ - 0.004 * skullScale;
  const skullHalfZ = Math.max(0.07, 0.5 * (skullFrontZ - skullBackZ));
  const skullCz = 0.5 * (skullBackZ + skullFrontZ);
  return {
    crownY,
    jawY,
    eyeY,
    headH,
    skullScale,
    skullCx,
    skullHalfX,
    skullBackZ,
    skullFrontZ,
    skullHalfZ,
    skullCz,
    skullForeZ,
    skullOrigin: new THREE.Vector3(skullCx, crownY - 0.855 * headH, skullCz),
  };
}

/**
 * Evaluate fitted wig geometry against bare skull cranial bounds (above ear level) to detect
 * conehead/floating crown, front-to-back Z-stretch, brow visor overhang, forehead clipping,
 * and occipital puffiness, returning a suggested `scaleMult`/`offsetM` correction when flagged.
 */
export function evaluateWigFit(
  wigGeoms: THREE.BufferGeometry[],
  sk: SkullBounds,
  pieceMeta?: WardrobePieceMeta,
): WigFitReport {
  // Measure cranial depth strictly in the upper cranial band (above the top of the ears / brow line)
  // using robust 2nd/98th percentiles so low ponytails, nape hair, and single stray wisps don't skew depthR.
  const cranY = sk.eyeY + 0.015 * sk.skullScale;
  let wigMaxY = -Infinity;
  let wigMinY = Infinity;
  const cranZs: number[] = [];
  const foreZs: number[] = [];

  for (const g of wigGeoms) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!pos) continue;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      const z = pos.getZ(i);
      if (y > wigMaxY) wigMaxY = y;
      if (y < wigMinY) wigMinY = y;
      if (y >= cranY) {
        cranZs.push(z);
        if (z > sk.skullCz) {
          foreZs.push(z);
        }
      }
    }
  }
  if (!Number.isFinite(wigMaxY)) {
    return { ok: true, coneR: 1.06, liftMm: 14, depthR: 1.12, foreOverhangMm: 8, backBulgeMm: 14, flags: [] };
  }
  let cranMinZ = sk.skullBackZ - 0.014 * sk.skullScale;
  let cranMaxZ = sk.skullFrontZ + 0.010 * sk.skullScale;
  if (cranZs.length >= 12) {
    cranZs.sort((a, b) => a - b);
    cranMinZ = cranZs[Math.floor(cranZs.length * 0.02)];
    cranMaxZ = cranZs[Math.min(cranZs.length - 1, Math.floor(cranZs.length * 0.98))];
  }
  foreZs.sort((a, b) => a - b);
  const p98ForeZ = foreZs.length >= 6
    ? foreZs[Math.min(foreZs.length - 1, Math.floor(foreZs.length * 0.98))]
    : cranMaxZ;

  const skullDepthZ = Math.max(0.14, 2 * sk.skullHalfZ);
  const coneR = (wigMaxY - sk.jawY) / Math.max(sk.headH, 0.12);
  const liftMm = (wigMaxY - sk.crownY) * 1000;
  const depthR = (cranMaxZ - cranMinZ) / skullDepthZ;
  const foreOverhangMm = (p98ForeZ - sk.skullForeZ) * 1000;
  const backBulgeMm = (sk.skullBackZ - cranMinZ) * 1000;

  const flags: string[] = [];
  if (coneR > 1.15 || liftMm > 36) flags.push('conehead');
  if (coneR < 1.015 || liftMm < 4) flags.push('scalp-clip');
  if (depthR > 1.26) flags.push('z-stretch');
  if (foreOverhangMm > 22) flags.push('visor-overhang');
  if (foreOverhangMm < -4) flags.push('forehead-clip');
  if (backBulgeMm > 42) flags.push('back-bulge');

  const r1 = (v: number) => Math.round(v * 10) / 10;
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  const r4 = (v: number) => Math.round(v * 10000) / 10000;

  let suggestedFit: WigFitReport['suggestedFit'];
  if (flags.length > 0) {
    const curSm = pieceMeta?.fit?.scaleMult ?? [1.05, 1.05, 1.05];
    const curOff = pieceMeta?.fit?.offsetM ?? [0, 0, 0];
    let sx = curSm[0];
    let sy = curSm[1];
    let sz = curSm[2];
    let ox = curOff[0];
    let oy = curOff[1];
    let oz = curOff[2];

    const wigSpanY = Math.max(wigMaxY - wigMinY, 0.16);
    if (coneR > 1.15 || liftMm > 36) {
      const targetLiftM = 0.015;
      const excessM = (liftMm / 1000) - targetLiftM;
      if (sy > 1.12) {
        const shrink = Math.max(0.72, 1 - (excessM * 1.4) / wigSpanY);
        sy = Math.max(0.92, sy * shrink);
        oy -= (excessM * 0.35) / sk.skullScale;
      } else {
        oy -= excessM / sk.skullScale;
      }
    } else if (coneR < 1.015 || liftMm < 4) {
      oy += (0.014 - liftMm / 1000) / sk.skullScale;
    }

    const cranSpanZ = Math.max(cranMaxZ - cranMinZ, 0.12);
    if (depthR > 1.26 || (foreOverhangMm > 22 && backBulgeMm > 24)) {
      const targetDepthZ = skullDepthZ * 1.14;
      const zScaleFactor = Math.max(0.65, Math.min(1.0, targetDepthZ / cranSpanZ));
      sz = Math.max(0.82, sz * zScaleFactor);
      const scaledForeDeltaM = ((p98ForeZ - sk.skullCz) * (1 - zScaleFactor));
      const remainingForeMm = foreOverhangMm - scaledForeDeltaM * 1000;
      if (remainingForeMm > 14 || remainingForeMm < 4) {
        oz += ((10 - remainingForeMm) / 1000) / sk.skullScale;
      }
    } else if (foreOverhangMm > 22) {
      const excessForeM = (foreOverhangMm - 10) / 1000;
      if (backBulgeMm > 20) {
        const zFactor = Math.max(0.75, 1 - excessForeM / cranSpanZ);
        sz = Math.max(0.85, sz * zFactor);
      }
      oz -= (excessForeM * 0.65) / sk.skullScale;
    } else if (foreOverhangMm < -4) {
      const deficitM = (8 - foreOverhangMm) / 1000;
      oz += deficitM / sk.skullScale;
    } else if (backBulgeMm > 42) {
      const excessBackM = (backBulgeMm - 22) / 1000;
      const zFactor = Math.max(0.75, 1 - excessBackM / cranSpanZ);
      sz = Math.max(0.85, sz * zFactor);
      oz += (excessBackM * 0.40) / sk.skullScale;
    }

    suggestedFit = {
      scaleMult: [r3(sx), r3(sy), r3(sz)],
      offsetM: [r4(ox), r4(oy), r4(oz)],
    };
  }

  return {
    ok: flags.length === 0,
    coneR: r3(coneR),
    liftMm: r1(liftMm),
    depthR: r3(depthR),
    foreOverhangMm: r1(foreOverhangMm),
    backBulgeMm: r1(backBulgeMm),
    flags,
    suggestedFit,
  };
}

interface EyewearLandmarks {
  eyeMid: THREE.Vector3;
  noseBridgeZ: number;
  templeHalfX: number;
  earBackZ: number;
  skullScale: number;
}

/**
 * Measure exact eye midpoint, upper nose-bridge surface Z, bony temple width (strictly in front
 * of the ears), and ear-back Z directly from the live posed human so spectacles, goggles, and
 * monocles center on the pupils, rest on the bridge, and hook over the ears across any gender,
 * age, headSize, or stature.
 */
function measureEyewearLandmarks(human: HumanModel, headPos: THREE.Vector3, heightScale: number): EyewearLandmarks {
  const sk = measureSkullBounds(human, headPos, heightScale);
  const eyeMid = new THREE.Vector3(sk.skullCx, sk.eyeY, headPos.z + 0.078 * sk.skullScale);
  try {
    const eL = human.getLandmarkWorld('eye.L');
    const eR = human.getLandmarkWorld('eye.R');
    eyeMid.copy(eL).add(eR).multiplyScalar(0.5);
  } catch {
    // Fallback to skull-measured eyeY
  }

  let noseBridgeZ = eyeMid.z + 0.018 * sk.skullScale;
  let templeHalfX = Math.max(0.062, Math.min(0.092, sk.skullHalfX * 0.90));
  const earBackZ = sk.skullCz - 0.038 * sk.skullScale;

  const skinMesh = human.meshes['body.skin'];
  if (skinMesh && (skinMesh as THREE.SkinnedMesh).isSkinnedMesh) {
    const sm = skinMesh as THREE.SkinnedMesh;
    const pos = sm.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (pos) {
      sm.updateWorldMatrix(true, false);
      const v = new THREE.Vector3();
      let maxBridgeZ = -Infinity;
      const templeXs: number[] = [];
      const bandY = 0.018 * sk.skullScale;
      const bridgeBandY = 0.006 * sk.skullScale;
      const zMinTemple = headPos.z + 0.015 * sk.skullScale;
      const zMaxTemple = eyeMid.z - 0.010 * sk.skullScale;
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i);
        sm.applyBoneTransform(i, v);
        v.applyMatrix4(sm.matrixWorld);
        if (Math.abs(v.y - eyeMid.y) > bandY) continue;
        const ax = Math.abs(v.x - eyeMid.x);
        // Strictly measure the upper nose bridge (nasion) right at eye level, NOT the lower nose tip!
        if (ax < 0.011 * sk.skullScale && Math.abs(v.y - eyeMid.y) <= bridgeBandY && v.z > headPos.z) {
          if (v.z > maxBridgeZ) maxBridgeZ = v.z;
        }
        if (v.z >= zMinTemple && v.z <= zMaxTemple && ax < 0.14 * sk.skullScale) {
          templeXs.push(ax);
        }
      }
      if (Number.isFinite(maxBridgeZ) && maxBridgeZ > eyeMid.z + 0.002 * sk.skullScale) {
        noseBridgeZ = maxBridgeZ;
      }
      if (templeXs.length >= 16) {
        templeXs.sort((a, b) => a - b);
        const p98 = templeXs[Math.min(templeXs.length - 1, Math.floor(templeXs.length * 0.98))];
        templeHalfX = Math.max(0.060, Math.min(0.098, p98));
      }
    }
  }
  return { eyeMid, noseBridgeZ, templeHalfX, earBackZ, skullScale: sk.skullScale };
}

function buildFittedEyewearGeoms(
  piece: LoadedWardrobePiece,
  lm: EyewearLandmarks,
  tweak?: WardrobeLiveTweak,
): { left: THREE.BufferGeometry[]; targetBox: THREE.Box3 } {
  const fit = piece.meta.fit ?? {};
  const rotDeg: [number, number, number] = [
    fit.rotDeg?.[0] ?? 0,
    (fit.rotDeg?.[1] ?? 0) + (tweak?.rotY ?? 0),
    (fit.rotDeg?.[2] ?? 0) + (tweak?.rotZ ?? 0),
  ];
  const rotM = makeEulerMatrix(rotDeg);
  const preFlip = (fit.sourceSide === 'R') !== Boolean(tweak?.swapLR);
  const clones = piece.parts.map((p) => {
    const g = p.geometry.clone();
    g.applyMatrix4(rotM);
    if (!preFlip) return g;
    const m = mirrorGeometryX(g);
    g.dispose();
    return m;
  });

  const pBox = computeCombinedBounds(clones);
  const pExt = new THREE.Vector3();
  const pCenter = new THREE.Vector3();
  pBox.getSize(pExt);
  pBox.getCenter(pCenter);

  // Measure the front-rim (lens) vertical midpoint so lenses center dead-on the pupils
  // even when ear hooks drop lower behind the ears.
  const zFrontCut = pBox.max.z - Math.max(pExt.z * 0.25, 1e-4);
  let frontYMin = Infinity;
  let frontYMax = -Infinity;
  for (const g of clones) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      if (pos.getZ(i) >= zFrontCut) {
        const y = pos.getY(i);
        if (y < frontYMin) frontYMin = y;
        if (y > frontYMax) frontYMax = y;
      }
    }
  }
  const frontRimMidY = Number.isFinite(frontYMin) ? 0.5 * (frontYMin + frontYMax) : pCenter.y;

  const sMult = tweak?.scale ?? 1.0;
  const sm = fit.scaleMult ?? [1.0, 1.0, 1.0];
  const targetW = 2 * lm.templeHalfX * 1.04;
  const frontBridgeZ = lm.noseBridgeZ + 0.005 * lm.skullScale;
  const targetD = Math.max(0.085 * lm.skullScale, frontBridgeZ - lm.earBackZ);

  // Preserve natural X:Y lens aspect ratio by scaling Y isotropically with X (respecting sm[1]/sm[0]).
  const sx = (targetW * sm[0] * sMult) / Math.max(pExt.x, 1e-4);
  const sy = sx * (sm[1] / Math.max(sm[0], 1e-4));
  const sz = (targetD * sm[2] * sMult) / Math.max(pExt.z, 1e-4);

  const ox = ((fit.offsetM?.[0] ?? 0) + (tweak?.offsetX ?? 0)) * lm.skullScale;
  const oy = ((fit.offsetM?.[1] ?? 0) + (tweak?.offsetY ?? 0)) * lm.skullScale;
  const oz = ((fit.offsetM?.[2] ?? 0) + (tweak?.offsetZ ?? 0)) * lm.skullScale;

  // Anchor X at eyeMid.x, front-rim Y at eyeMid.y, and front max-Z directly at the nose bridge!
  for (const g of clones) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const wx = lm.eyeMid.x + (pos.getX(i) - pCenter.x) * sx + ox;
      const wy = lm.eyeMid.y + (pos.getY(i) - frontRimMidY) * sy + oy;
      const wz = frontBridgeZ + (pos.getZ(i) - pBox.max.z) * sz + oz;
      pos.setXYZ(i, wx, wy, wz);
    }
    pos.needsUpdate = true;
    g.computeVertexNormals();
    g.computeBoundingBox();
  }

  const targetH = pExt.y * sy;
  const targetBox = new THREE.Box3(
    new THREE.Vector3(lm.eyeMid.x - 0.5 * targetW, lm.eyeMid.y - 0.5 * targetH, lm.earBackZ),
    new THREE.Vector3(lm.eyeMid.x + 0.5 * targetW, lm.eyeMid.y + 0.5 * targetH, frontBridgeZ),
  );
  return { left: clones, targetBox };
}

/**
 * Fit a custom non-human replacement head GLB (`slot: 'head'`) isotropically onto the
 * measured upper-neck socket (`neckTopWorld`) so long snouts, insect mandibles, crests,
 * and antennae keep their exact authored proportions without squashing into a human skull box.
 */
function buildFittedHeadReplacementGeoms(
  piece: LoadedWardrobePiece,
  neckTopWorld: THREE.Vector3,
  headSizeScale: number,
  tweak?: WardrobeLiveTweak,
): { left: THREE.BufferGeometry[]; fitMatrix: THREE.Matrix4; targetBox: THREE.Box3 } {
  const fit = piece.meta.fit ?? {};
  const attach = piece.meta.attach ?? {};
  const rotDeg: [number, number, number] = [
    fit.rotDeg?.[0] ?? 0,
    (fit.rotDeg?.[1] ?? 0) + (tweak?.rotY ?? 0),
    (fit.rotDeg?.[2] ?? 0) + (tweak?.rotZ ?? 0),
  ];
  const rotM = makeEulerMatrix(rotDeg);
  const preFlip = (fit.sourceSide === 'R') !== Boolean(tweak?.swapLR);
  const flipM = preFlip ? new THREE.Matrix4().makeScale(-1, 1, 1) : new THREE.Matrix4();
  const preM = new THREE.Matrix4().multiplyMatrices(flipM, rotM);

  const preGeoms = piece.parts.map((p) => {
    const g = transformGeometryWithMorphs(p.geometry, preM);
    if (preFlip) {
      const idx = g.getIndex();
      if (idx) {
        for (let i = 0; i + 2 < idx.count; i += 3) {
          const b = idx.getX(i + 1);
          idx.setX(i + 1, idx.getX(i + 2));
          idx.setX(i + 2, b);
        }
        idx.needsUpdate = true;
      }
      g.computeVertexNormals();
    }
    return g;
  });

  const pBox = computeCombinedBounds(preGeoms);
  const pExt = new THREE.Vector3();
  const pCenter = new THREE.Vector3();
  pBox.getSize(pExt);
  pBox.getCenter(pCenter);

  // Locate the piece's actual neck socket centroid in its lower vertical band (so protruding snouts never offset the neck!)
  const neckBandFrac = Math.max(0.05, Math.min(0.40, attach.neckBandFrac ?? 0.18));
  const yCut = pBox.min.y + pExt.y * neckBandFrac;
  let sx = 0, sz = 0, nCnt = 0;
  for (const g of preGeoms) {
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      if (pos.getY(i) <= yCut) {
        sx += pos.getX(i);
        sz += pos.getZ(i);
        nCnt++;
      }
    }
  }
  const neckLocalX = nCnt >= 4 ? sx / nCnt : pCenter.x;
  const neckLocalY = pBox.min.y;
  const neckLocalZ = nCnt >= 4 ? sz / nCnt : pCenter.z;

  // Isotropic scale by default (respecting explicit per-axis `scaleMult` when authored)
  const sMult = tweak?.scale ?? 1.0;
  const sm = fit.scaleMult ?? [1, 1, 1];
  const targetH = (fit.targetHeightM ?? 0.255) * headSizeScale * sMult;
  const iso = targetH / Math.max(pExt.y, 1e-4);
  const scaleX = iso * sm[0];
  const scaleY = iso * sm[1];
  const scaleZ = iso * sm[2];

  const ox = ((fit.offsetM?.[0] ?? 0) + (tweak?.offsetX ?? 0)) * headSizeScale;
  const oy = ((fit.offsetM?.[1] ?? 0) + (tweak?.offsetY ?? 0)) * headSizeScale;
  const oz = ((fit.offsetM?.[2] ?? 0) + (tweak?.offsetZ ?? 0)) * headSizeScale;
  // Seat collar 32 mm down over the upper neck column so there is zero floating gap across GNM, MetaHuman, and MPFB2
  const neckSeatOverlap = 0.032 * headSizeScale;

  const scaleM = new THREE.Matrix4().makeScale(scaleX, scaleY, scaleZ);
  const transM = new THREE.Matrix4().makeTranslation(
    neckTopWorld.x - neckLocalX * scaleX + ox,
    neckTopWorld.y - neckSeatOverlap - neckLocalY * scaleY + oy,
    neckTopWorld.z - neckLocalZ * scaleZ + oz,
  );
  const postM = new THREE.Matrix4().multiplyMatrices(transM, scaleM);
  const fitMatrix = new THREE.Matrix4().multiplyMatrices(postM, preM);

  const left = preGeoms.map((g) => {
    const fitted = transformGeometryWithMorphs(g, postM);
    g.dispose();
    return fitted;
  });

  // Optional synthesized jaw hinge morph for rigid sculpted creature heads that specify `attach.jawPivotFrac`
  if (typeof attach.jawPivotFrac === 'number' && Number.isFinite(attach.jawPivotFrac)) {
    const fBox = computeCombinedBounds(left);
    const fSize = new THREE.Vector3();
    fBox.getSize(fSize);
    const jawPivotY = fBox.min.y + fSize.y * Math.max(0.18, Math.min(0.85, attach.jawPivotFrac));
    const jawPivotZ = neckTopWorld.z + 0.042 * headSizeScale;
    for (const g of left) {
      if (g.morphAttributes.position && g.morphAttributes.position.length > 0) continue;
      const pos = g.getAttribute('position') as THREE.BufferAttribute;
      const nv = pos.count;
      const makeJawTarget = (angRad: number): Float32Array => {
        const out = new Float32Array(nv * 3);
        const ca = Math.cos(angRad), sa = Math.sin(angRad);
        for (let i = 0; i < nv; i++) {
          const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
          // Hinge everything below `jawPivotY` and forward of the neck front (`jawPivotZ`) cleanly downward
          const w = smoothstep(jawPivotY + 0.010 * headSizeScale, jawPivotY - 0.010 * headSizeScale, y)
            * smoothstep(jawPivotZ - 0.010 * headSizeScale, jawPivotZ + 0.024 * headSizeScale, z);
          if (w <= 1e-4) {
            out[i * 3] = x; out[i * 3 + 1] = y; out[i * 3 + 2] = z;
          } else {
            const ry = y - jawPivotY, rz = z - jawPivotZ;
            const ny = jawPivotY + ry * ca - rz * sa;
            const nz = jawPivotZ + ry * sa + rz * ca;
            out[i * 3] = x;
            out[i * 3 + 1] = y + (ny - y) * w;
            out[i * 3 + 2] = z + (nz - z) * w;
          }
        }
        return out;
      };
      const openAttr = new THREE.BufferAttribute(makeJawTarget(0.32), 3);
      openAttr.name = 'mouth_open';
      const ohAttr = new THREE.BufferAttribute(makeJawTarget(0.20), 3);
      ohAttr.name = 'mouth_oh';
      g.morphAttributes.position = [openAttr, ohAttr];
      g.morphTargetsRelative = false;
      (g.userData as { expressionNames?: string[] }).expressionNames = ['mouth_open', 'mouth_oh'];
    }
  }

  const targetBox = computeCombinedBounds(left);
  return { left, fitMatrix, targetBox };
}

function mirrorBoneId(bone: BoneId): BoneId | null {
  if (bone.endsWith('.L')) return `${bone.slice(0, -2)}.R` as BoneId;
  if (bone.endsWith('.R')) return `${bone.slice(0, -2)}.L` as BoneId;
  return null;
}

/**
 * Fits, mirrors, and attaches loaded wardrobe pieces onto `human`'s skeleton bones in
 * canonical portrait pose, then restores the user's active pose so every piece moves
 * cleanly with all poses (`portrait`, `tpose`, `walk`, `run`, `sit`, etc.).
 */
export function mountWardrobeOnHuman(
  human: HumanModel,
  activePieces: Partial<Record<WardrobeSlot, LoadedWardrobePiece>>,
  tweaks: Partial<Record<WardrobeSlot, WardrobeLiveTweak>> = {},
  wireframe = false,
  cullOccluded = true,
  options: { beardColor?: string; hairColor?: string; wardrobeTints?: Partial<Record<WardrobeSlot, string>> } = {},
): MountedWardrobeState {
  const state: MountedWardrobeState = {
    attachedNodes: [],
    hiddenProcedural: [],
    restoredIndices: [],
    restoredShapes: [],
    disposables: [],
    debugSlots: [],
    secondaryMotion: [],
  };
  const slots = Object.keys(activePieces) as WardrobeSlot[];
  if (slots.length === 0) return state;

  // Evaluate cross-slot suppression & headwear hair interaction before mounting individual slots
  const suppressedSlots = new Set<string>();
  let activeHairPolicy: HairPolicy = 'keep';
  let activeTuckStartYM = 0.095;
  let activeTuckScale = 0.78;
  for (const slot of slots) {
    const piece = activePieces[slot];
    if (!piece) continue;
    for (const s of piece.meta.attach?.hidesSlots ?? []) {
      suppressedSlots.add(s);
    }
    if (slot === 'helmet' || slot === 'hat' || piece.meta.attach?.hairPolicy || piece.meta.fit?.hairPolicy) {
      const pol = resolveHeadwearHairPolicy(piece);
      if (pol === 'hide') {
        activeHairPolicy = 'hide';
      } else if (pol === 'tuck-crown' && activeHairPolicy !== 'hide') {
        activeHairPolicy = 'tuck-crown';
        activeTuckStartYM = piece.meta.attach?.tuckCrownYM ?? piece.meta.fit?.tuckCrownYM ?? activeTuckStartYM;
        activeTuckScale = piece.meta.attach?.tuckCrownScale ?? piece.meta.fit?.tuckCrownScale ?? activeTuckScale;
      }
    }
  }
  if (activePieces.head) {
    const hAttach = activePieces.head.meta.attach;
    if (!hAttach?.keepHair) suppressedSlots.add('hair');
    suppressedSlots.add('beard');
    suppressedSlots.add('eyewear');
    if (!hAttach?.keepTusks) suppressedSlots.add('tusks');
    if (!hAttach?.keepHorns) suppressedSlots.add('horns');
  }
  if (activeHairPolicy === 'hide') suppressedSlots.add('hair');

  // Capture user's current pose, snap to portrait pose for deterministic fitting
  const savedPose = human.getPose();
  human.setPose('portrait');
  human.root.updateMatrixWorld(true);

  const heightScale = (human.anatomy.height || 1.68) / 1.68;

  const hideProc = (name: string) => {
    const m = human.meshes[name];
    // One mesh can go by two names.
    if (m && !state.hiddenProcedural.some((h) => h.mesh === m)) {
      state.hiddenProcedural.push({ mesh: m, prevVisible: m.visible });
      m.visible = false;
    }
  };

  const hideHair = () => {
    for (const name of ['hair', 'hair.main', 'hair.scalp', 'hair.tie', 'hair.bangs', 'wig']) hideProc(name);
  };

  // A hat made on the head gives way to one from the wardrobe. Hair goes flat under whichever is worn.
  const madeHat = human.params['outfit.hat'], wornOver = Boolean(activePieces.hat || activePieces.helmet);
  if (wornOver) for (const name of ['garment.hat', 'garment.hat.band', 'garment.hat.lining']) hideProc(name);
  const skull = isHat(madeHat) || (isScalpHair(human.params['style.hairStyle']) && !activePieces.hair) ? readSkull(human.kernel.evaluateMorph(human.params)) : null;
  // Pieces are fitted in the portrait pose, and the skull is measured as the body was built.
  const headAt = human.skeleton.skeleton.bones.findIndex((b) => b.name === 'head');
  const fromBuilt = headAt < 0 ? new THREE.Matrix4() : human.skeleton.skeleton.bones[headAt].matrixWorld.clone().multiply(human.skeleton.skeleton.boneInverses[headAt]);
  const pressWig = (geoms: THREE.BufferGeometry[]): void => {
    if (!skull || !isHat(madeHat) || wornOver) return;
    for (const g of geoms) {
      const position = g.getAttribute('position') as THREE.BufferAttribute;
      position.applyMatrix4(fromBuilt.clone().invert());
      pressUnder(skull, hatRoom(skull, { style: madeHat }), position.array as Float32Array);
      position.applyMatrix4(fromBuilt);
      g.computeVertexNormals();
    }
  };
  if (skull && activeHairPolicy === 'tuck-crown' && !activePieces.hair) {
    const g = human.meshes['hair.main']?.geometry, head = getBoneWorldPos(human, 'head');
    if (g && head) {
      const over = head.clone().applyMatrix4(fromBuilt.clone().invert()).y + activeTuckStartYM * heightScale - skull.eyeY, position = g.getAttribute('position') as THREE.BufferAttribute;
      state.restoredShapes.push({ geometry: g, position, normal: g.getAttribute('normal') as THREE.BufferAttribute });
      g.setAttribute('position', position.clone());
      pressUnder(skull, { front: over, back: over, room: 0.012 * skull.size }, g.getAttribute('position').array as Float32Array);
      g.setAttribute('normal', (g.getAttribute('normal') as THREE.BufferAttribute).clone());
      g.computeVertexNormals();
    }
  }

  const isPieceTintable = (piece: LoadedWardrobePiece): boolean =>
    Boolean(piece.meta.tintable || piece.meta.fit?.tintable);

  const resolveSlotTint = (
    slot: WardrobeSlot,
    piece: LoadedWardrobePiece,
  ): { hex: string; parity: DyeTintMode } | undefined => {
    if (!isPieceTintable(piece)) return undefined;
    const preset = DEFAULT_SLOT_ATTACH_PRESETS[slot];
    const tintFrom: WardrobeTintSource | undefined =
      piece.meta.tintFrom ?? piece.meta.fit?.tintFrom ?? preset?.defaultTintFrom;
    const parity: DyeTintMode =
      piece.meta.tintParity ??
      piece.meta.fit?.tintParity ??
      (tintFrom === 'skinTone' ? 'skin' : 'cloth');

    const explicit = options.wardrobeTints?.[slot]?.trim();
    if (explicit) return { hex: explicit, parity };
    if (tintFrom === 'skinTone') {
      return { hex: String(human.serialize()['style.skinTone'] ?? '#c58e67'), parity: 'skin' };
    }
    if (tintFrom === 'hairColor') {
      return { hex: options.hairColor ?? String(human.serialize()['style.hairColor'] ?? '#ffffff'), parity };
    }
    if (slot === 'hair') {
      return { hex: options.hairColor ?? String(human.serialize()['style.hairColor'] ?? '#ffffff'), parity: 'cloth' };
    }
    if (slot === 'beard') {
      return { hex: options.beardColor ?? String(human.serialize()['style.hairColor'] ?? '#ffffff'), parity: 'cloth' };
    }
    const defTint = piece.meta.defaultTint?.trim();
    return defTint ? { hex: defTint, parity } : undefined;
  };

  // Evaluate surface-measured fantasy anchors once when mounting wings/tail/horns/tusks/head
  const hasFantasySlot = slots.some((s) => s === 'wings' || s === 'tail' || s === 'horns' || s === 'tusks' || s === 'head');
  const fantasyAnchors = hasFantasySlot
    ? measureFantasyAnchors(
        human.kernel.evaluateMorph(human.params),
        human.skeleton.skeleton.bones.map((b) => b.name),
      )
    : null;
  const resolveRawBoneMatrix = (boneName: string): { bone: THREE.Bone | null; mat: THREE.Matrix4 } => {
    const skel = human.skeleton.skeleton;
    const idx = skel.bones.findIndex((b) => b.name === boneName);
    if (idx < 0) return { bone: null, mat: new THREE.Matrix4() };
    const bone = skel.bones[idx]!;
    bone.updateWorldMatrix(true, false);
    const inv = skel.boneInverses[idx];
    const mat = inv ? bone.matrixWorld.clone().multiply(inv) : new THREE.Matrix4();
    return { bone, mat };
  };

  const attachGeomsToBone = (
    geoms: THREE.BufferGeometry[],
    piece: LoadedWardrobePiece,
    boneId: BoneId,
    groupName: string,
    tint?: { hex: string; parity: DyeTintMode },
    overrideBone?: THREE.Object3D | null,
    anchorWorldOverride?: THREE.Vector3 | null,
  ): THREE.Group => {
    const tintHex = tint?.hex;
    const tintParity: DyeTintMode = tint?.parity ?? 'cloth';
    const applyTint = Boolean(tintHex && tintHex.trim() && tintHex.trim().toLowerCase() !== '#ffffff');
    const preparedMats = geoms.map((_g, idx) => {
      const mat = piece.parts[idx]?.material.clone() ?? new THREE.MeshStandardMaterial({ color: 0x777777 });
      if ('wireframe' in mat) (mat as THREE.MeshStandardMaterial).wireframe = wireframe;
      if (applyTint && 'color' in mat && !mat.userData?.noTint) {
        const stdMat = mat as THREE.MeshStandardMaterial;
        const tintedTex = stdMat.map
          ? createShadowPreservingTintedTexture(stdMat.map, tintHex!, { mode: tintParity })
          : null;
        if (tintedTex) {
          stdMat.map = tintedTex;
          stdMat.color.setHex(0xffffff);
          stdMat.needsUpdate = true;
          state.disposables.push(tintedTex);
        } else {
          stdMat.color.set(tintHex!);
        }
      }
      state.disposables.push(mat);
      return mat;
    });
    for (const g of geoms) state.disposables.push(g);

    const bone = overrideBone ?? human.skeleton.bones.get(boneId) ?? human.root;
    bone.updateWorldMatrix(true, false);
    const anchorWorld =
      anchorWorldOverride?.clone() ??
      (overrideBone
        ? new THREE.Vector3().setFromMatrixPosition(overrideBone.matrixWorld)
        : (getBoneWorldPos(human, boneId) ?? new THREE.Vector3()));
    const motionSpec = resolveSecondaryMotionSpec(piece.slot, piece);

    let group: THREE.Group;
    if (motionSpec && geoms.length > 0) {
      const built = buildSecondaryMotionSkinnedGroup(geoms, preparedMats, piece, anchorWorld, motionSpec, groupName);
      group = built.group;
      group.userData.attachBone = overrideBone?.name || boneId;
      state.secondaryMotion.push(built.controller);
    } else {
      group = new THREE.Group();
      group.name = groupName;
      group.userData.wardrobeSlot = piece.slot;
      group.userData.attachBone = overrideBone?.name || boneId;
      geoms.forEach((g, idx) => {
        const m = new THREE.Mesh(g, preparedMats[idx]!);
        if (g.morphAttributes.position && g.morphAttributes.position.length > 0) {
          m.updateMorphTargets();
          const names = (g.userData as { expressionNames?: string[] }).expressionNames;
          if (names && m.morphTargetDictionary) {
            m.morphTargetDictionary = {};
            names.forEach((n, i) => {
              m.morphTargetDictionary![n] = i;
            });
          }
        }
        m.castShadow = true;
        m.receiveShadow = true;
        m.name = `${groupName}.${idx}`;
        group.add(m);
      });
    }

    human.root.add(group);
    group.updateMatrixWorld(true);
    bone.attach(group);
    if (human.headless && boneId === 'head') {
      group.visible = false;
      group.userData.hiddenByHeadless = true;
    }
    state.attachedNodes.push({ parent: bone, node: group });
    return group;
  };

  for (const slot of slots) {
    if (suppressedSlots.has(slot)) continue;
    const piece = activePieces[slot];
    if (!piece) continue;
    const tw = tweaks[slot];

    if (slot === 'boots') {
      if ((human.params['fantasy.lowerBody'] ?? 'biped') !== 'biped') continue;
      const lAnkle = getBoneWorldPos(human, 'foot.L') ?? new THREE.Vector3(0.24, 0.08, 0.01);
      const lKnee = getBoneWorldPos(human, 'shin.L') ?? new THREE.Vector3(0.16, 0.47, 0.04);
      const targetBox = mergeWorldBox(human.meshes['garment.boots']) ?? undefined;
      const estH = (piece.meta.fit?.targetHeightM ?? 0.375) * heightScale * (tw?.scale ?? 1.0);
      const legCuffXZ =
        sampleSkinnedLeftLegRingXZ(human.meshes['garment.trousers'], estH - 0.03 * heightScale, estH + 0.04 * heightScale) ??
        sampleSkinnedLeftLegRingXZ(human.meshes['body.skin'], estH - 0.03 * heightScale, estH + 0.04 * heightScale);
      const legAnkleXZ =
        sampleSkinnedLeftLegRingXZ(human.meshes['body.skin'], 0.065 * heightScale, 0.11 * heightScale) ??
        sampleSkinnedLeftLegRingXZ(human.meshes['garment.trousers'], 0.08 * heightScale, 0.14 * heightScale);

      const built = buildFittedBootGeoms(piece, heightScale, lAnkle, lKnee, 8.8, legAnkleXZ, legCuffXZ, tw);
      const fitBox = computeCombinedBounds([...built.left, ...built.right]);
      const bootTint = resolveSlotTint(slot, piece);
      attachGeomsToBone(built.left, piece, 'shin.L', `wardrobe.boots.L.${piece.id}`, bootTint);
      attachGeomsToBone(built.right, piece, 'shin.R', `wardrobe.boots.R.${piece.id}`, bootTint);
      hideProc('garment.boots');
      for (const part of ['cap', 'lining', 'sole', 'laces', 'stitching', 'buttons']) hideProc(`garment.boots.${part}`);
      let culledSkinTris = 0;
      if (cullOccluded) {
        const yCut = built.targetH - 0.025 * heightScale;
        culledSkinTris += cullSkinnedMeshBelowY(human.meshes['body.skin'], yCut, state);
        // Also hide trouser triangles strictly below mid-boot cuff so wide pants don't poke through boots in preview
        cullSkinnedMeshBelowY(human.meshes['garment.trousers'], built.targetH - 0.06 * heightScale, state);
        cullSkinnedMeshBelowY(human.meshes['garment.trousers.cap'], built.targetH - 0.06 * heightScale, state);
      }
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(built.left) + countGeomTris(built.right),
        targetBox,
        fittedBox: fitBox,
        bones: ['shin.L', 'shin.R'],
        cuffOffsetMm: built.cuffOffsetMm,
        ankleOffsetMm: built.ankleOffsetMm,
        soleMinYMm: built.soleMinYMm,
        culledSkinTris,
        alignedOk: built.cuffOffsetMm <= 6.0 && built.ankleOffsetMm <= 8.0 && Math.abs(built.soleMinYMm) <= 5.0,
      });
    } else if (slot === 'pauldrons') {
      const procBox = mergeWorldBox(human.meshes['armor.pauldron.L']);
      const lShoulder = getBoneWorldPos(human, 'upperarm.L') ?? new THREE.Vector3(0.22, 1.33, 0.0);
      const targetBox =
        procBox ??
        new THREE.Box3(
          lShoulder.clone().add(new THREE.Vector3(-0.095, -0.04, -0.095).multiplyScalar(heightScale)),
          lShoulder.clone().add(new THREE.Vector3(0.105, 0.085, 0.095).multiplyScalar(heightScale)),
        );
      const { left, right } = buildFittedBoxGeoms(piece, targetBox, heightScale, tw);
      const fitBox = computeCombinedBounds(right ? [...left, ...right] : left);
      const pTint = resolveSlotTint(slot, piece);
      attachGeomsToBone(left, piece, 'upperarm.L', `wardrobe.pauldrons.L.${piece.id}`, pTint);
      if (right) attachGeomsToBone(right, piece, 'upperarm.R', `wardrobe.pauldrons.R.${piece.id}`, pTint);
      hideProc('armor.pauldron.L');
      hideProc('armor.pauldron.R');
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left) + (right ? countGeomTris(right) : 0),
        targetBox,
        fittedBox: fitBox,
        bones: ['upperarm.L', 'upperarm.R'],
      });
    } else if (slot === 'bracers') {
      const lElbow = getBoneWorldPos(human, 'forearm.L') ?? new THREE.Vector3(0.36, 1.13, 0.01);
      const lWrist = getBoneWorldPos(human, 'hand.L') ?? new THREE.Vector3(0.49, 0.98, 0.21);
      const targetBox = mergeWorldBox(human.meshes['armor.bracer.L']) ?? undefined;
      const built = buildFittedBracerGeoms(piece, heightScale, lElbow, lWrist, human.meshes['body.skin'], tw);
      const fitBox = computeCombinedBounds([...built.left, ...built.right]);
      const brTint = resolveSlotTint(slot, piece);
      attachGeomsToBone(built.left, piece, 'forearm.L', `wardrobe.bracers.L.${piece.id}`, brTint);
      attachGeomsToBone(built.right, piece, 'forearm.R', `wardrobe.bracers.R.${piece.id}`, brTint);
      hideProc('armor.bracer.L');
      hideProc('armor.bracer.R');
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(built.left) + countGeomTris(built.right),
        targetBox,
        fittedBox: fitBox,
        bones: ['forearm.L', 'forearm.R'],
        cuffOffsetMm: built.axisOffsetMm,
        alignedOk: built.axisOffsetMm <= 6.0,
      });
    } else if (slot === 'belt') {
      const procBox = mergeWorldBox(human.meshes['garment.belt']);
      const hips = getBoneWorldPos(human, 'hips') ?? new THREE.Vector3(0, 0.92, 0);
      const targetBox =
        procBox ??
        new THREE.Box3(
          hips.clone().add(new THREE.Vector3(-0.18, -0.04, -0.13).multiplyScalar(heightScale)),
          hips.clone().add(new THREE.Vector3(0.18, 0.06, 0.13).multiplyScalar(heightScale)),
        );
      const { left } = buildFittedBoxGeoms(piece, targetBox, heightScale, tw);
      // An explicit placement tweak remains an artist override.
      const waistY = targetBox.getCenter(new THREE.Vector3()).y;
      if (procBox && !tw) fitBeltContour(human, left, waistY);
      const spine = getBoneWorldPos(human, 'spine');
      const anchor = !tw && spine && Math.abs(spine.y - waistY) < Math.abs(hips.y - waistY) ? 'spine' : 'hips';
      const fitBox = computeCombinedBounds(left);
      attachGeomsToBone(left, piece, anchor, `wardrobe.belt.${piece.id}`, resolveSlotTint(slot, piece));
      hideProc('garment.belt');
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left),
        targetBox,
        fittedBox: fitBox,
        bones: [anchor],
      });
    } else if (slot === 'head' && fantasyAnchors) {
      const attach = piece.meta.attach ?? {};
      const { mat: headMat } = resolveRawBoneMatrix('head');
      const neckTopWorld = new THREE.Vector3(...fantasyAnchors.neck.topCenter).applyMatrix4(headMat);
      const { left, fitMatrix, targetBox } = buildFittedHeadReplacementGeoms(
        piece,
        neckTopWorld,
        fantasyAnchors.neck.headSizeScale,
        tw,
      );
      const headTint = resolveSlotTint(slot, piece);
      const prevReplaced = human.headReplaced;
      human.setHeadReplaced(true, {
        cutNeck: Boolean(attach.cutNeck),
        keepHorns: Boolean(attach.keepHorns),
        keepHair: Boolean(attach.keepHair),
        keepTusks: Boolean(attach.keepTusks),
      });
      state.restoredHeadReplace = { human, prevReplaced };

      // Check if any part brings a pre-skinned creature-head bone hierarchy (jaw, mandibles, antennae)
      const hasPreSkinned = piece.parts.some(
        (p, idx) => Boolean(p.sourceBones?.length && left[idx]?.getAttribute('skinIndex')),
      );
      if (hasPreSkinned) {
        const group = new THREE.Group();
        group.name = `wardrobe.head.${piece.id}`;
        group.userData.wardrobeSlot = 'head';
        group.userData.attachBone = 'head';
        const tintHex = headTint?.hex;
        const tintParity: DyeTintMode = headTint?.parity ?? 'skin';
        const applyTint = Boolean(tintHex && tintHex.trim() && tintHex.trim().toLowerCase() !== '#ffffff');
        const swayBones: THREE.Bone[] = [];
        const swayRests: THREE.Quaternion[] = [];

        left.forEach((g, idx) => {
          state.disposables.push(g);
          const part = piece.parts[idx]!;
          const mat = part.material.clone();
          if ('wireframe' in mat) (mat as THREE.MeshStandardMaterial).wireframe = wireframe;
          if (applyTint && 'color' in mat && !mat.userData?.noTint) {
            const stdMat = mat as THREE.MeshStandardMaterial;
            const tintedTex = stdMat.map
              ? createShadowPreservingTintedTexture(stdMat.map, tintHex!, { mode: tintParity })
              : null;
            if (tintedTex) {
              stdMat.map = tintedTex;
              stdMat.color.setHex(0xffffff);
              stdMat.needsUpdate = true;
              state.disposables.push(tintedTex);
            } else {
              stdMat.color.set(tintHex!);
            }
          }
          state.disposables.push(mat);

          if (part.sourceBones?.length && g.getAttribute('skinIndex')) {
            const worldPositions = (part.sourceBoneWorldPos ?? part.sourceBones.map(() => [0, 0, 0] as [number, number, number])).map(
              (wp) => new THREE.Vector3(...wp).applyMatrix4(fitMatrix),
            );
            const parents = part.sourceBoneParents ?? part.sourceBones.map((_, i) => i - 1);
            const liveBones = part.sourceBones.map((sb) => {
              const b = new THREE.Bone();
              b.name = sb.name;
              return b;
            });
            liveBones.forEach((b, bi) => {
              const pIdx = parents[bi] ?? -1;
              if (pIdx >= 0 && pIdx < liveBones.length) {
                b.position.copy(worldPositions[bi]!).sub(worldPositions[pIdx]!);
                liveBones[pIdx]!.add(b);
              } else {
                b.position.copy(worldPositions[bi]!);
                group.add(b);
              }
            });
            group.updateMatrixWorld(true);
            const skel = new THREE.Skeleton(liveBones);
            skel.boneInverses = liveBones.map((b) => b.matrixWorld.clone().invert());
            // Wire expression-driven jaw/mandible bones and secondary-motion antenna/frill bones
            for (const b of liveBones) {
              const bn = b.name.toLowerCase();
              if (bn.includes('jaw')) {
                b.userData.headExprBone = 'jaw';
                b.userData.headExprRestQuat = b.quaternion.clone();
              } else if (bn.includes('mandible') && /(_l|\.l|left)/.test(bn)) {
                b.userData.headExprBone = 'mandible_l';
                b.userData.headExprRestQuat = b.quaternion.clone();
              } else if (bn.includes('mandible') && /(_r|\.r|right)/.test(bn)) {
                b.userData.headExprBone = 'mandible_r';
                b.userData.headExprRestQuat = b.quaternion.clone();
              } else if (/antenna|frill|crest|ear|whisker/.test(bn)) {
                swayBones.push(b);
                swayRests.push(b.quaternion.clone());
              }
            }
            const sm = new THREE.SkinnedMesh(g, mat);
            sm.name = `${group.name}.${idx}`;
            sm.castShadow = true;
            sm.receiveShadow = true;
            sm.bind(skel, new THREE.Matrix4());
            if (g.morphAttributes.position && g.morphAttributes.position.length > 0) {
              sm.updateMorphTargets();
              const names = (g.userData as { expressionNames?: string[] }).expressionNames;
              if (names && sm.morphTargetDictionary) {
                sm.morphTargetDictionary = {};
                names.forEach((n, i) => { sm.morphTargetDictionary![n] = i; });
              }
            }
            group.add(sm);
          } else {
            const m = new THREE.Mesh(g, mat);
            m.name = `${group.name}.${idx}`;
            m.castShadow = true;
            m.receiveShadow = true;
            if (g.morphAttributes.position && g.morphAttributes.position.length > 0) {
              m.updateMorphTargets();
              const names = (g.userData as { expressionNames?: string[] }).expressionNames;
              if (names && m.morphTargetDictionary) {
                m.morphTargetDictionary = {};
                names.forEach((n, i) => { m.morphTargetDictionary![n] = i; });
              }
            }
            group.add(m);
          }
        });

        const headBone = human.skeleton.bones.get('head') ?? human.root;
        human.root.add(group);
        group.updateMatrixWorld(true);
        headBone.attach(group);
        if (human.headless) {
          group.visible = false;
          group.userData.hiddenByHeadless = true;
        }
        state.attachedNodes.push({ parent: headBone, node: group });
        if (swayBones.length > 0) {
          state.secondaryMotion.push({
            slot: 'head',
            pieceId: piece.id,
            spec: attach.motion ?? { mode: 'pendulum', swayDeg: 9, pitchDeg: 4, freqHz: 0.9 },
            bones: swayBones,
            restQuats: swayRests,
          });
        }
      } else {
        attachGeomsToBone(left, piece, 'head', `wardrobe.head.${piece.id}`, headTint);
      }

      // Sync any currently active facial expressions onto the newly mounted custom head
      human.setExpressions(human.getExpressions());
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left),
        targetBox,
        fittedBox: computeCombinedBounds(left),
        bones: ['head'],
      });
    } else if (slot === 'helmet') {
      const head = getBoneWorldPos(human, 'head') ?? new THREE.Vector3(0, 1.52 * heightScale, 0);
      const sk = measureSkullBounds(human, head, heightScale);
      const targetBox = new THREE.Box3(
        new THREE.Vector3(sk.skullCx - sk.skullHalfX * 1.25, sk.jawY - 0.03 * sk.headH, sk.skullBackZ - 0.26 * sk.skullHalfZ),
        new THREE.Vector3(sk.skullCx + sk.skullHalfX * 1.25, sk.crownY - 0.015 * sk.headH, sk.skullFrontZ + 0.14 * sk.skullHalfZ),
      );
      const { left } = buildFittedBoxGeoms(piece, targetBox, sk.skullScale, tw);
      const fitBox = computeCombinedBounds(left);
      attachGeomsToBone(left, piece, 'head', `wardrobe.helmet.${piece.id}`, resolveSlotTint(slot, piece));
      const helPol = resolveHeadwearHairPolicy(piece);
      if (cullOccluded && helPol === 'hide') {
        hideHair();
      }
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left),
        targetBox,
        fittedBox: fitBox,
        bones: ['head'],
      });
    } else if (slot === 'hair') {
      const head = getBoneWorldPos(human, 'head') ?? new THREE.Vector3(0, 1.52 * heightScale, 0);
      const sk = measureSkullBounds(human, head, heightScale);
      const targetBox = new THREE.Box3(
        new THREE.Vector3(sk.skullCx - sk.skullHalfX * 1.33, sk.jawY - 0.145 * sk.headH, sk.skullBackZ - 0.36 * sk.skullHalfZ),
        new THREE.Vector3(sk.skullCx + sk.skullHalfX * 1.33, sk.crownY + 0.012 * sk.headH, sk.skullFrontZ + 0.10 * sk.skullHalfZ),
      );
      const { left } = buildFittedBoxGeoms(piece, targetBox, sk.skullScale, tw);
      if (activeHairPolicy === 'tuck-crown') {
        applyHatCrownTuck(left, sk.skullOrigin, sk.skullScale, activeTuckStartYM, activeTuckScale);
      }
      pressWig(left);
      const fitBox = computeCombinedBounds(left);
      const wigFit = evaluateWigFit(left, sk, piece.meta);
      const hairTintHex = resolveSlotTint(slot, piece);
      attachGeomsToBone(left, piece, 'head', `wardrobe.hair.${piece.id}`, hairTintHex);
      hideHair();
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left),
        targetBox,
        fittedBox: fitBox,
        bones: ['head'],
        alignedOk: wigFit.ok,
        wigFit,
      });
    } else if (slot === 'beard') {
      const head = getBoneWorldPos(human, 'head') ?? new THREE.Vector3(0, 1.52 * heightScale, 0);
      const skinMesh = human.meshes['body.skin'];
      const anchors = (skinMesh?.geometry?.userData as { faceAnchors?: FaceAnchors } | undefined)?.faceAnchors;
      const eyeY = anchors?.eyeY ?? (head.y + 0.042 * heightScale);
      const jawY = anchors?.jawY ?? (eyeY - 0.115 * heightScale);
      const mouthZ = anchors?.mouthZ ?? (head.z + 0.105 * heightScale);
      let jawHalfW = (anchors?.eyeX ?? 0.032 * heightScale) * 2.28;
      let beardBottom = jawY - 0.028 * heightScale;
      let beardFront = mouthZ + 0.015 * heightScale;
      // Interocular distance alone misses broad lower jaws. Fit the beard
      // against the actual cheek and chin in the same space as the lip seam.
      if (anchors && human.kernel.capabilities.skinStrategy === 'gnm-procedural') {
        const points = skinMesh.geometry.attributes.position;
        let chinZ = mouthZ;
        for (let i = 0; i < points.count; i++) {
          const x = Math.abs(points.getX(i)), y = points.getY(i), z = points.getZ(i);
          if (y < jawY || y > anchors.mouthSlitY + 0.014 * heightScale || z < anchors.eyeZ - 0.051 * heightScale) continue;
          jawHalfW = Math.max(jawHalfW, x + 0.003 * heightScale);
          if (x < anchors.eyeX && y < anchors.lowerLipY) chinZ = Math.max(chinZ, z);
        }
        beardFront = chinZ + 0.022 * heightScale;
        beardBottom = Math.max(beardBottom, anchors.mouthSlitY - 0.071 * heightScale);
      }
      const targetBox = new THREE.Box3(
        new THREE.Vector3(-jawHalfW * 1.04, beardBottom, head.z - 0.008 * heightScale),
        new THREE.Vector3(+jawHalfW * 1.04, eyeY - 0.018 * heightScale, beardFront),
      );
      const { left } = buildFittedBoxGeoms(piece, targetBox, heightScale, tw);
      if (anchors) {
        for (const g of left) {
          attachBeardExpressions(g, anchors);
        }
      }
      const fitBox = computeCombinedBounds(left);
      const tintHex = resolveSlotTint(slot, piece);
      attachGeomsToBone(left, piece, 'head', `wardrobe.beard.${piece.id}`, tintHex);
      hideProc('hair.beard');
      hideProc('hair.stubble');
      hideProc('hair.moustache');
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left),
        targetBox,
        fittedBox: fitBox,
        bones: ['head'],
      });
    } else if (slot === 'eyewear') {
      const head = getBoneWorldPos(human, 'head') ?? new THREE.Vector3(0, 1.52 * heightScale, 0);
      const lm = measureEyewearLandmarks(human, head, heightScale);
      const { left, targetBox } = buildFittedEyewearGeoms(piece, lm, tw);
      const fitBox = computeCombinedBounds(left);
      const eyeTint = resolveSlotTint(slot, piece);
      attachGeomsToBone(left, piece, 'head', `wardrobe.eyewear.${piece.id}`, eyeTint);
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left),
        targetBox,
        fittedBox: fitBox,
        bones: ['head'],
      });
    } else if (slot === 'wings' && fantasyAnchors) {
      const attach = piece.meta.attach;
      const preset = DEFAULT_SLOT_ATTACH_PRESETS.wings!;
      const bMin = attach?.boxMinM ?? preset.boxMinM;
      const bMax = attach?.boxMaxM ?? preset.boxMaxM;
      const { bone: wingBone, mat: wingMat } = resolveRawBoneMatrix(fantasyAnchors.wings.boneName);
      const scapWorld = new THREE.Vector3(0, fantasyAnchors.wings.scapY, fantasyAnchors.wings.backZ).applyMatrix4(wingMat);
      const depth = Math.max(0.12 * heightScale, (bMax[2] - bMin[2]) * heightScale);
      const frontZ = scapWorld.z + 0.015 * heightScale;
      const targetBox = new THREE.Box3(
        new THREE.Vector3(scapWorld.x + bMin[0] * heightScale, scapWorld.y + bMin[1] * heightScale, frontZ - depth),
        new THREE.Vector3(scapWorld.x + bMax[0] * heightScale, scapWorld.y + bMax[1] * heightScale, frontZ),
      );
      const { left } = buildFittedBoxGeoms(piece, targetBox, heightScale, tw);
      const wingTint = resolveSlotTint(slot, piece);
      attachGeomsToBone(left, piece, 'chest', `wardrobe.wings.${piece.id}`, wingTint, wingBone, scapWorld);
      for (const procName of attach?.hideProcedural ?? preset.defaultHideProc ?? []) hideProc(procName);
      const fitBox = computeCombinedBounds(left);
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left),
        targetBox,
        fittedBox: fitBox,
        bones: ['chest'],
      });
    } else if (slot === 'tail' && fantasyAnchors) {
      const attach = piece.meta.attach;
      const preset = DEFAULT_SLOT_ATTACH_PRESETS.tail!;
      const bMin = attach?.boxMinM ?? preset.boxMinM;
      const bMax = attach?.boxMaxM ?? preset.boxMaxM;
      const { bone: tailBone, mat: tailMat } = resolveRawBoneMatrix(fantasyAnchors.tail.boneName);
      const sacrumWorld = new THREE.Vector3(0, fantasyAnchors.tail.sacrumY, fantasyAnchors.tail.backZ).applyMatrix4(tailMat);
      const depth = Math.max(0.18 * heightScale, (bMax[2] - bMin[2]) * heightScale);
      const frontZ = sacrumWorld.z + 0.015 * heightScale;
      const minY = Math.max(0.02 * heightScale, sacrumWorld.y + bMin[1] * heightScale);
      const maxY = Math.max(minY + 0.16 * heightScale, sacrumWorld.y + bMax[1] * heightScale);
      const targetBox = new THREE.Box3(
        new THREE.Vector3(sacrumWorld.x + bMin[0] * heightScale, minY, frontZ - depth),
        new THREE.Vector3(sacrumWorld.x + bMax[0] * heightScale, maxY, frontZ),
      );
      const { left } = buildFittedBoxGeoms(piece, targetBox, heightScale, tw);
      const tailTint = resolveSlotTint(slot, piece);
      attachGeomsToBone(left, piece, 'hips', `wardrobe.tail.${piece.id}`, tailTint, tailBone, sacrumWorld);
      for (const procName of attach?.hideProcedural ?? preset.defaultHideProc ?? []) hideProc(procName);
      const fitBox = computeCombinedBounds(left);
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left),
        targetBox,
        fittedBox: fitBox,
        bones: ['hips'],
      });
    } else if (slot === 'tusks' && fantasyAnchors) {
      const attach = piece.meta.attach;
      const preset = DEFAULT_SLOT_ATTACH_PRESETS.tusks!;
      const { mat: headMat } = resolveRawBoneMatrix('head');
      const lowerL = new THREE.Vector3(...fantasyAnchors.canine.lowerL).applyMatrix4(headMat);
      const lowerR = new THREE.Vector3(...fantasyAnchors.canine.lowerR).applyMatrix4(headMat);
      const upperL = new THREE.Vector3(...fantasyAnchors.canine.upperL).applyMatrix4(headMat);
      const midX = 0.5 * (lowerL.x + lowerR.x);
      const halfW = Math.max(0.024 * heightScale, Math.abs(lowerL.x - lowerR.x) * 0.72);
      const lipMidY = 0.5 * (lowerL.y + upperL.y);
      const lipZ = Math.max(lowerL.z, upperL.z);
      const targetBox = new THREE.Box3(
        new THREE.Vector3(midX - halfW, lipMidY - 0.026 * heightScale, lipZ - 0.018 * heightScale),
        new THREE.Vector3(midX + halfW, lipMidY + 0.028 * heightScale, lipZ + 0.036 * heightScale),
      );
      const { left } = buildFittedBoxGeoms(piece, targetBox, heightScale, tw);
      const skinMesh = human.meshes['body.skin'];
      const anchors = (skinMesh?.geometry?.userData as { faceAnchors?: FaceAnchors } | undefined)?.faceAnchors;
      if (anchors) {
        for (const g of left) attachBeardExpressions(g, anchors);
      }
      const tuskTint = resolveSlotTint(slot, piece);
      attachGeomsToBone(left, piece, 'head', `wardrobe.tusks.${piece.id}`, tuskTint);
      for (const procName of attach?.hideProcedural ?? preset.defaultHideProc ?? []) hideProc(procName);
      const fitBox = computeCombinedBounds(left);
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left),
        targetBox,
        fittedBox: fitBox,
        bones: ['head'],
      });
    } else {
      // Generic data-driven bone-box fitter: handles frontier slots (hat, neck, pack, satchel, bandolier, eyewear)
      // and any custom product-defined slot carrying an `attach` block in its piece metadata.
      const attach = piece.meta.attach;
      const preset = DEFAULT_SLOT_ATTACH_PRESETS[slot];
      const boneId: BoneId = attach?.bone ?? preset?.bone ?? 'chest';
      const anchor = getBoneWorldPos(human, boneId) ?? new THREE.Vector3(0, 1.25 * heightScale, 0);
      const bMin = attach?.boxMinM ?? preset?.boxMinM ?? [-0.14, -0.14, -0.14];
      const bMax = attach?.boxMaxM ?? preset?.boxMaxM ?? [0.14, 0.14, 0.14];
      let boxOrigin = anchor;
      let boxScale = heightScale;
      if (boneId === 'head') {
        const sk = measureSkullBounds(human, anchor, heightScale);
        boxOrigin = sk.skullOrigin;
        boxScale = sk.skullScale;
      }
      const targetBox = new THREE.Box3(
        boxOrigin.clone().add(new THREE.Vector3(bMin[0], bMin[1], bMin[2]).multiplyScalar(boxScale)),
        boxOrigin.clone().add(new THREE.Vector3(bMax[0], bMax[1], bMax[2]).multiplyScalar(boxScale)),
      );
      const { left, right } = buildFittedBoxGeoms(piece, targetBox, boxScale, tw);
      const bonesUsed: BoneId[] = [boneId];
      const genTint = resolveSlotTint(slot, piece);
      attachGeomsToBone(left, piece, boneId, `wardrobe.${slot}.${piece.id}`, genTint);
      if (right) {
        const rBone = mirrorBoneId(boneId) ?? boneId;
        attachGeomsToBone(right, piece, rBone, `wardrobe.${slot}.R.${piece.id}`, genTint);
        if (!bonesUsed.includes(rBone)) bonesUsed.push(rBone);
      }
      for (const procName of attach?.hideProcedural ?? preset?.defaultHideProc ?? []) {
        hideProc(procName);
      }
      if (cullOccluded && resolveHeadwearHairPolicy(piece) === 'hide') {
        hideHair();
      }
      const fitBox = computeCombinedBounds(right ? [...left, ...right] : left);
      state.debugSlots.push({
        slot,
        pieceId: piece.id,
        tris: countGeomTris(left) + (right ? countGeomTris(right) : 0),
        targetBox,
        fittedBox: fitBox,
        bones: bonesUsed,
      });
    }
  }

  // Restore user's active pose so attached pieces move cleanly with the rig
  human.setPose(savedPose);
  human.root.updateMatrixWorld(true);
  return state;
}

export interface AttachpointDescriptor {
  id: string;
  kind: 'socket' | 'wardrobe';
  bone: string;
  object: THREE.Object3D;
  color: number;
}

/** Enumerate all native sockets + wardrobe attachpoints on a HumanModel for debug gizmos & labels. */
export function collectAttachpoints(human: HumanModel): AttachpointDescriptor[] {
  const list: AttachpointDescriptor[] = [];
  for (const [id, obj] of Object.entries(human.sockets)) {
    list.push({ id: `socket.${id}`, kind: 'socket', bone: id, object: obj, color: 0x38bdf8 });
  }
  const wardrobeBones: Array<[string, BoneId]> = [
    ['attach.pauldron.L', 'upperarm.L'],
    ['attach.pauldron.R', 'upperarm.R'],
    ['attach.bracer.L', 'forearm.L'],
    ['attach.bracer.R', 'forearm.R'],
    ['attach.boot.L', 'foot.L'],
    ['attach.boot.R', 'foot.R'],
    ['attach.knee.L', 'shin.L'],
    ['attach.knee.R', 'shin.R'],
    ['attach.belt', 'hips'],
    ['attach.head', 'head'],
    ['attach.helmet', 'head'],
    ['attach.hat', 'head'],
    ['attach.horns', 'head'],
    ['attach.tusks', 'head'],
    ['attach.neck', 'neck'],
    ['attach.pack', 'chest'],
    ['attach.satchel', 'hips'],
    ['attach.bandolier', 'chest'],
    ['attach.wings', 'chest'],
    ['attach.tail', 'hips'],
  ];
  for (const [id, boneId] of wardrobeBones) {
    const b = human.skeleton.bones.get(boneId);
    if (b) list.push({ id, kind: 'wardrobe', bone: boneId, object: b, color: 0xf59e0b });
  }
  return list;
}
