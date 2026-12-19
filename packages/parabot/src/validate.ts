import { Matrix4, Quaternion, Triangle, Vector3, type SkinnedMesh } from 'three';
import { auditGlbAnimation, type AuditGlbOptions, type AuditGlbReport } from '@asset-studio/motion';
import { getFamilySpec } from './data.js';
import { parseGlbBinary } from './export.js';
import type {
  ParabotCollider,
  ParabotFamilyId,
  ParabotManifest,
  ParabotModel,
  ParabotValidationIssue,
  ParabotValidationReport,
} from './types.js';

function isFiniteVec3(v: unknown): v is [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' &&
    Number.isFinite(v[0]) &&
    typeof v[1] === 'number' &&
    Number.isFinite(v[1]) &&
    typeof v[2] === 'number' &&
    Number.isFinite(v[2])
  );
}

function validateColliderSpec(
  collider: ParabotCollider | undefined,
  ownerLabel: string,
  err: (code: string, message: string, extra?: { partId?: number; socket?: string }) => void,
  extra?: { partId?: number },
): void {
  if (!collider || typeof collider !== 'object') {
    err('INVALID_COLLIDER', `${ownerLabel} is missing a collider object`, extra);
    return;
  }
  if (!isFiniteVec3(collider.center)) {
    err('INVALID_COLLIDER', `${ownerLabel} collider.center must be a finite [x,y,z] vector`, extra);
  }
  if (collider.rotationDeg !== undefined && !isFiniteVec3(collider.rotationDeg)) {
    err('INVALID_COLLIDER', `${ownerLabel} collider.rotationDeg must be a finite [rx,ry,rz] vector`, extra);
  }
  if (collider.axis !== undefined && collider.axis !== 'x' && collider.axis !== 'y' && collider.axis !== 'z') {
    err('INVALID_COLLIDER', `${ownerLabel} collider.axis must be "x", "y", or "z"`, extra);
  }

  switch (collider.shape) {
    case 'box': {
      if (!isFiniteVec3(collider.halfExtents) || collider.halfExtents.some((h) => h <= 0)) {
        err(
          'INVALID_COLLIDER',
          `${ownerLabel} box collider requires strictly positive finite halfExtents, got ${JSON.stringify(collider.halfExtents)}`,
          extra,
        );
      }
      break;
    }
    case 'capsule': {
      if (typeof collider.radius !== 'number' || !Number.isFinite(collider.radius) || collider.radius <= 0) {
        err(
          'INVALID_COLLIDER',
          `${ownerLabel} capsule collider requires strictly positive finite radius, got ${String(collider.radius)}`,
          extra,
        );
      }
      if (typeof collider.height !== 'number' || !Number.isFinite(collider.height) || collider.height <= 0) {
        err(
          'INVALID_COLLIDER',
          `${ownerLabel} capsule collider requires strictly positive finite height, got ${String(collider.height)}`,
          extra,
        );
      }
      break;
    }
    case 'sphere': {
      if (typeof collider.radius !== 'number' || !Number.isFinite(collider.radius) || collider.radius <= 0) {
        err(
          'INVALID_COLLIDER',
          `${ownerLabel} sphere collider requires strictly positive finite radius, got ${String(collider.radius)}`,
          extra,
        );
      }
      break;
    }
    default:
      err(
        'INVALID_COLLIDER',
        `${ownerLabel} collider has invalid shape "${String((collider as { shape?: unknown }).shape)}"`,
        extra,
      );
  }
}

function getBit64(mask: readonly [number, number], bit: number): boolean {
  if (bit < 32) return ((mask[0] >>> bit) & 1) === 1;
  return ((mask[1] >>> (bit - 32)) & 1) === 1;
}

export interface ValidateParabotOptions {
  /** Exported GLB binary to audit directly (verifies real GLB accessors, triangles, slices, and LUT). */
  glb?: ArrayBuffer;
  /** Optional manifest override (e.g. `splitExport.manifest` when auditing a split GLB). */
  manifest?: ParabotManifest;
  /** Maximum permitted surface-to-surface interface gap across a sealed parent-child socket seam (default 0.008 m). */
  maxSocketSealingGapM?: number;
  /** Run `@asset-studio/motion` `auditGlbAnimation` against the family's target rig profile when `glb` is supplied. */
  runMotionAudit?: boolean;
  /** Extra options forwarded to `auditGlbAnimation`. */
  motionAuditOptions?: Omit<AuditGlbOptions, 'targetRig'>;
}

interface DecodedMeshData {
  name: string;
  vertexCount: number;
  positions: Float32Array;
  skinIndices0: Int32Array;
  skinWeights: Float32Array; // 4 floats per vertex
  partIds: Float32Array | null;
  indices: Uint32Array;
  skinBoneIdxByName: Map<string, number> | null;
  skinJointCount: number;
  skinBindingError?: string;
}

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
}

interface WorldTri {
  a: Vector3;
  b: Vector3;
  c: Vector3;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

function typeComponentCount(t: string): number {
  switch (t) {
    case 'SCALAR':
      return 1;
    case 'VEC2':
      return 2;
    case 'VEC3':
      return 3;
    case 'VEC4':
      return 4;
    default:
      return 1;
  }
}

function componentByteSize(ct: number): number {
  switch (ct) {
    case 5120:
    case 5121:
      return 1;
    case 5122:
    case 5123:
      return 2;
    case 5125:
    case 5126:
      return 4;
    default:
      return 4;
  }
}

function readGltfAccessorAsFloat32(
  json: Record<string, unknown>,
  bin: Uint8Array,
  accessorIndex: number,
): Float32Array {
  const accessors = (json.accessors as GltfAccessor[]) ?? [];
  const bufferViews = (json.bufferViews as GltfBufferView[]) ?? [];
  const acc = accessors[accessorIndex];
  if (!acc || acc.bufferView === undefined) return new Float32Array(0);
  const bv = bufferViews[acc.bufferView];
  if (!bv) return new Float32Array(0);

  const comps = typeComponentCount(acc.type);
  const compBytes = componentByteSize(acc.componentType);
  const stride = bv.byteStride ?? comps * compBytes;
  const baseOff = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const out = new Float32Array(acc.count * comps);

  for (let i = 0; i < acc.count; i++) {
    const elemOff = baseOff + i * stride;
    for (let c = 0; c < comps; c++) {
      const o = elemOff + c * compBytes;
      let val = 0;
      switch (acc.componentType) {
        case 5120:
          val = dv.getInt8(o);
          break;
        case 5121:
          val = dv.getUint8(o);
          break;
        case 5122:
          val = dv.getInt16(o, true);
          break;
        case 5123:
          val = dv.getUint16(o, true);
          break;
        case 5125:
          val = dv.getUint32(o, true);
          break;
        case 5126:
          val = dv.getFloat32(o, true);
          break;
      }
      out[i * comps + c] = val;
    }
  }
  return out;
}

function extractLiveMeshData(sm: SkinnedMesh): DecodedMeshData {
  const posAttr = sm.geometry.getAttribute('position');
  const siAttr = sm.geometry.getAttribute('skinIndex');
  const swAttr = sm.geometry.getAttribute('skinWeight');
  const pidAttr = sm.geometry.getAttribute('_PARABOT_PART_ID');
  const count = posAttr?.count ?? 0;

  const positions = new Float32Array(count * 3);
  const skinIndices0 = new Int32Array(count);
  const skinWeights = new Float32Array(count * 4);
  const partIds = pidAttr ? new Float32Array(count) : null;

  for (let i = 0; i < count; i++) {
    positions[i * 3 + 0] = posAttr.getX(i);
    positions[i * 3 + 1] = posAttr.getY(i);
    positions[i * 3 + 2] = posAttr.getZ(i);
    skinIndices0[i] = siAttr ? Math.round(siAttr.getX(i)) : -1;
    if (swAttr) {
      skinWeights[i * 4 + 0] = swAttr.getX(i);
      skinWeights[i * 4 + 1] = swAttr.getY(i);
      skinWeights[i * 4 + 2] = swAttr.getZ(i);
      skinWeights[i * 4 + 3] = swAttr.getW(i);
    }
    if (partIds && pidAttr) {
      partIds[i] = pidAttr.getX(i);
    }
  }

  const fullIdx = sm.userData.__parabotFullIndices as number[] | undefined;
  let indices: Uint32Array;
  if (fullIdx && fullIdx.length > 0) {
    indices = Uint32Array.from(fullIdx);
  } else if (sm.geometry.index) {
    indices = Uint32Array.from(sm.geometry.index.array);
  } else {
    indices = new Uint32Array(count);
    for (let i = 0; i < count; i++) indices[i] = i;
  }

  let skinBoneIdxByName: Map<string, number> | null = null;
  let skinJointCount = 0;
  let skinBindingError: string | undefined;
  if (sm.skeleton && sm.skeleton.bones.length > 0) {
    skinBoneIdxByName = new Map<string, number>();
    sm.skeleton.bones.forEach((b, idx) => skinBoneIdxByName!.set(b.name, idx));
    skinJointCount = sm.skeleton.bones.length;
  } else {
    skinBindingError = 'has no bound skeleton';
  }

  return {
    name: sm.name,
    vertexCount: count,
    positions,
    skinIndices0,
    skinWeights,
    partIds,
    indices,
    skinBoneIdxByName,
    skinJointCount,
    skinBindingError,
  };
}

export interface ValidateParabotGlbOptions {
  /** Optional explicit manifest (otherwise extracted from `gltf.asset.extras.parabot`). */
  manifest?: ParabotManifest;
  /** Optional expected rig profile (`mixamo-22`, `creature-v1`, etc.); defaults to the manifest family's rigProfile. */
  rig?: string;
  /** Maximum permitted surface-to-surface interface gap across a sealed parent-child socket seam (default 0.008 m). */
  maxSocketSealingGapM?: number;
  /** Run `@asset-studio/motion` `auditGlbAnimation` against the target rig profile (defaults to `true` when GLB contains animations or `false` otherwise unless explicitly set). */
  runMotionAudit?: boolean;
  /** Extra options forwarded to `auditGlbAnimation`. */
  motionAuditOptions?: Omit<AuditGlbOptions, 'targetRig'>;
}

interface GltfNodeRaw {
  name?: string;
  mesh?: number;
  skin?: number;
  children?: number[];
  matrix?: number[];
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
}

function computeGltfNodeLocalMatrix(n: GltfNodeRaw): Matrix4 {
  const m = new Matrix4();
  if (Array.isArray(n.matrix) && n.matrix.length === 16) {
    m.fromArray(n.matrix);
    return m;
  }
  const t = n.translation ? new Vector3(n.translation[0], n.translation[1], n.translation[2]) : new Vector3(0, 0, 0);
  const q = n.rotation
    ? new Quaternion(n.rotation[0], n.rotation[1], n.rotation[2], n.rotation[3])
    : new Quaternion(0, 0, 0, 1);
  const s = n.scale ? new Vector3(n.scale[0], n.scale[1], n.scale[2]) : new Vector3(1, 1, 1);
  m.compose(t, q, s);
  return m;
}

function computeGltfNodeWorldMatrices(nodes: GltfNodeRaw[]): Matrix4[] {
  const local = nodes.map(computeGltfNodeLocalMatrix);
  const world: Matrix4[] = nodes.map(() => new Matrix4());
  const parentOf = new Int32Array(nodes.length).fill(-1);
  for (let i = 0; i < nodes.length; i++) {
    for (const c of nodes[i].children ?? []) {
      if (c >= 0 && c < nodes.length) parentOf[c] = i;
    }
  }
  const visited = new Uint8Array(nodes.length);
  const visit = (idx: number) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    const p = parentOf[idx];
    if (p >= 0) {
      visit(p);
      world[idx].multiplyMatrices(world[p], local[idx]);
    } else {
      world[idx].copy(local[idx]);
    }
  };
  for (let i = 0; i < nodes.length; i++) visit(i);
  return world;
}

function extractGlbMeshes(glb: ArrayBuffer): {
  json: Record<string, unknown>;
  meshesByName: Map<string, DecodedMeshData>;
  boneIndexByName: Map<string, number>;
  boneWorldMatrixByName: Map<string, Matrix4>;
  primitiveCountByMeshName: Map<string, number>;
  animationCount: number;
} {
  const { json, bin } = parseGlbBinary(glb);
  const nodes = (json.nodes as GltfNodeRaw[]) ?? [];
  const nodeWorldMatrices = computeGltfNodeWorldMatrices(nodes);
  const skins = (json.skins as Array<{ joints?: number[] }>) ?? [];

  const skinBoneMaps: Array<Map<string, number>> = skins.map((sk) => {
    const map = new Map<string, number>();
    if (Array.isArray(sk?.joints)) {
      sk.joints.forEach((nodeIdx, jointIdx) => {
        const n = nodes[nodeIdx]?.name;
        if (n) map.set(n, jointIdx);
      });
    }
    return map;
  });

  const boneIndexByName = new Map<string, number>();
  const boneWorldMatrixByName = new Map<string, Matrix4>();
  for (let sIdx = 0; sIdx < skins.length; sIdx++) {
    const sk = skins[sIdx];
    if (!Array.isArray(sk?.joints)) continue;
    sk.joints.forEach((nodeIdx, jointIdx) => {
      const n = nodes[nodeIdx]?.name;
      if (n) {
        if (sIdx === 0 || !boneIndexByName.has(n)) boneIndexByName.set(n, jointIdx);
        if (!boneWorldMatrixByName.has(n)) {
          boneWorldMatrixByName.set(n, nodeWorldMatrices[nodeIdx] ?? new Matrix4());
        }
      }
    });
  }

  const gltfMeshes =
    (json.meshes as Array<{
      name?: string;
      primitives?: Array<{ attributes?: Record<string, number>; indices?: number }>;
    }>) ?? [];

  const nodesByMesh = new Map<number, GltfNodeRaw[]>();
  const nodeNameByMesh = new Map<number, string>();
  for (const n of nodes) {
    if (n.mesh !== undefined) {
      const list = nodesByMesh.get(n.mesh) ?? [];
      list.push(n);
      nodesByMesh.set(n.mesh, list);
      if (n.name && !nodeNameByMesh.has(n.mesh)) {
        nodeNameByMesh.set(n.mesh, n.name);
      }
    }
  }

  const meshesByName = new Map<string, DecodedMeshData>();
  const primitiveCountByMeshName = new Map<string, number>();

  gltfMeshes.forEach((gm, mIdx) => {
    const name = gm.name || nodeNameByMesh.get(mIdx) || `mesh_${mIdx}`;
    const prims = gm.primitives ?? [];
    primitiveCountByMeshName.set(name, prims.length);
    if (prims.length === 0) return;

    const prim = prims[0];
    const attrs = prim.attributes ?? {};
    const positions = attrs.POSITION !== undefined ? readGltfAccessorAsFloat32(json, bin, attrs.POSITION) : new Float32Array(0);
    const vertexCount = positions.length / 3;
    const jointsRaw = attrs.JOINTS_0 !== undefined ? readGltfAccessorAsFloat32(json, bin, attrs.JOINTS_0) : new Float32Array(0);
    const skinWeights =
      attrs.WEIGHTS_0 !== undefined ? readGltfAccessorAsFloat32(json, bin, attrs.WEIGHTS_0) : new Float32Array(vertexCount * 4);
    const partIds =
      attrs['_PARABOT_PART_ID'] !== undefined ? readGltfAccessorAsFloat32(json, bin, attrs['_PARABOT_PART_ID']) : null;

    const skinIndices0 = new Int32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) {
      skinIndices0[i] = jointsRaw.length >= (i + 1) * 4 ? Math.round(jointsRaw[i * 4]) : -1;
    }

    let indices: Uint32Array;
    if (prim.indices !== undefined) {
      const idxF = readGltfAccessorAsFloat32(json, bin, prim.indices);
      indices = new Uint32Array(idxF.length);
      for (let i = 0; i < idxF.length; i++) indices[i] = Math.round(idxF[i]);
    } else {
      indices = new Uint32Array(vertexCount);
      for (let i = 0; i < vertexCount; i++) indices[i] = i;
    }

    // Validate the actual glTF node(s) drawing this mesh have a valid skin binding and capture that skin's joint table
    const refNodes = nodesByMesh.get(mIdx) ?? [];
    let skinBoneIdxByName: Map<string, number> | null = null;
    let skinJointCount = 0;
    let skinBindingError: string | undefined;

    if (refNodes.length === 0) {
      skinBindingError = 'is not referenced by any glTF node';
    } else {
      let resolvedSkinIdx: number | null = null;
      for (const rn of refNodes) {
        if (rn.skin === undefined || !Number.isInteger(rn.skin) || rn.skin < 0 || rn.skin >= skins.length) {
          skinBindingError = `node "${rn.name ?? name}" has no valid skin binding (node.skin=${String(rn.skin)})`;
          resolvedSkinIdx = null;
          break;
        }
        const skJoints = skins[rn.skin]?.joints;
        if (!Array.isArray(skJoints) || skJoints.length === 0) {
          skinBindingError = `node "${rn.name ?? name}" binds to empty skin ${rn.skin}`;
          resolvedSkinIdx = null;
          break;
        }
        if (resolvedSkinIdx !== null && resolvedSkinIdx !== rn.skin) {
          skinBindingError = `is referenced by multiple nodes with conflicting skin indices (${resolvedSkinIdx} vs ${rn.skin})`;
          resolvedSkinIdx = null;
          break;
        }
        resolvedSkinIdx = rn.skin;
      }
      if (resolvedSkinIdx !== null) {
        skinBoneIdxByName = skinBoneMaps[resolvedSkinIdx];
        skinJointCount = skins[resolvedSkinIdx].joints!.length;
      }
    }

    meshesByName.set(name, {
      name,
      vertexCount,
      positions,
      skinIndices0,
      skinWeights,
      partIds,
      indices,
      skinBoneIdxByName,
      skinJointCount,
      skinBindingError,
    });
  });

  const animations = Array.isArray(json.animations) ? json.animations : [];

  return {
    json,
    meshesByName,
    boneIndexByName,
    boneWorldMatrixByName,
    primitiveCountByMeshName,
    animationCount: animations.length,
  };
}

function collectPartTriangles(
  part: ParabotManifest['parts'][number],
  meshMap: Map<string, DecodedMeshData>,
): WorldTri[] {
  const tris: WorldTri[] = [];
  for (const sl of part.slices) {
    const m = meshMap.get(sl.meshName);
    if (!m) continue;
    const end = Math.min(m.indices.length, sl.indexStart + sl.indexCount);
    for (let k = sl.indexStart; k + 2 < end; k += 3) {
      const i0 = m.indices[k];
      const i1 = m.indices[k + 1];
      const i2 = m.indices[k + 2];
      if (i0 >= m.vertexCount || i1 >= m.vertexCount || i2 >= m.vertexCount) continue;
      const a = new Vector3(m.positions[i0 * 3], m.positions[i0 * 3 + 1], m.positions[i0 * 3 + 2]);
      const b = new Vector3(m.positions[i1 * 3], m.positions[i1 * 3 + 1], m.positions[i1 * 3 + 2]);
      const c = new Vector3(m.positions[i2 * 3], m.positions[i2 * 3 + 1], m.positions[i2 * 3 + 2]);
      tris.push({
        a,
        b,
        c,
        minX: Math.min(a.x, b.x, c.x),
        minY: Math.min(a.y, b.y, c.y),
        minZ: Math.min(a.z, b.z, c.z),
        maxX: Math.max(a.x, b.x, c.x),
        maxY: Math.max(a.y, b.y, c.y),
        maxZ: Math.max(a.z, b.z, c.z),
      });
    }
  }
  return tris;
}

function triAabbDistSq(t1: WorldTri, t2: WorldTri): number {
  const dx = t1.maxX < t2.minX ? t2.minX - t1.maxX : t2.maxX < t1.minX ? t1.minX - t2.maxX : 0;
  const dy = t1.maxY < t2.minY ? t2.minY - t1.maxY : t2.maxY < t1.minY ? t1.minY - t2.maxY : 0;
  const dz = t1.maxZ < t2.minZ ? t2.minZ - t1.maxZ : t2.maxZ < t1.minZ ? t1.minZ - t2.maxZ : 0;
  return dx * dx + dy * dy + dz * dz;
}

function triAabbDistSqToPoint(t: WorldTri, p: Vector3): number {
  const dx = p.x < t.minX ? t.minX - p.x : p.x > t.maxX ? p.x - t.maxX : 0;
  const dy = p.y < t.minY ? t.minY - p.y : p.y > t.maxY ? p.y - t.maxY : 0;
  const dz = p.z < t.minZ ? t.minZ - p.z : p.z > t.maxZ ? p.z - t.maxZ : 0;
  return dx * dx + dy * dy + dz * dz;
}

/** Exact Möller–Trumbore segment-triangle intersection test. */
function segmentIntersectsTriangle(p0: Vector3, p1: Vector3, t: WorldTri): boolean {
  const dir = new Vector3().subVectors(p1, p0);
  const e1 = new Vector3().subVectors(t.b, t.a);
  const e2 = new Vector3().subVectors(t.c, t.a);
  const h = new Vector3().crossVectors(dir, e2);
  const det = e1.dot(h);
  if (Math.abs(det) < 1e-10) return false;
  const invDet = 1 / det;
  const s = new Vector3().subVectors(p0, t.a);
  const u = s.dot(h) * invDet;
  if (u < -1e-6 || u > 1 + 1e-6) return false;
  const q = new Vector3().crossVectors(s, e1);
  const v = dir.dot(q) * invDet;
  if (v < -1e-6 || u + v > 1 + 1e-6) return false;
  const param = e2.dot(q) * invDet;
  return param >= -1e-6 && param <= 1 + 1e-6;
}

/** Exact 3D segment-to-segment squared distance (Ericson, Real-Time Collision Detection §5.1.9). */
function segmentSegmentDistSq(p1: Vector3, q1: Vector3, p2: Vector3, q2: Vector3): number {
  const d1 = new Vector3().subVectors(q1, p1);
  const d2 = new Vector3().subVectors(q2, p2);
  const r = new Vector3().subVectors(p1, p2);
  const a = d1.dot(d1);
  const e = d2.dot(d2);
  const f = d2.dot(r);
  let s = 0;
  let t = 0;
  if (a <= 1e-12 && e <= 1e-12) return r.lengthSq();
  if (a <= 1e-12) {
    t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = d1.dot(r);
    if (e <= 1e-12) {
      s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = d1.dot(d2);
      const denom = a * e - b * b;
      s = denom !== 0 ? Math.max(0, Math.min(1, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }
  const c1 = p1.clone().addScaledVector(d1, s);
  const c2 = p2.clone().addScaledVector(d2, t);
  return c1.distanceToSquared(c2);
}

const _triTmp = new Triangle();
const _closestTmp = new Vector3();

function triangleTriangleDistSq(t1: WorldTri, t2: WorldTri): number {
  // Fast intersection check (returns 0 immediately for touching/overlapping joint collars!)
  if (
    segmentIntersectsTriangle(t1.a, t1.b, t2) ||
    segmentIntersectsTriangle(t1.b, t1.c, t2) ||
    segmentIntersectsTriangle(t1.c, t1.a, t2) ||
    segmentIntersectsTriangle(t2.a, t2.b, t1) ||
    segmentIntersectsTriangle(t2.b, t2.c, t1) ||
    segmentIntersectsTriangle(t2.c, t2.a, t1)
  ) {
    return 0;
  }

  let best = Infinity;
  // 6 vertex-to-triangle distances
  _triTmp.set(t2.a, t2.b, t2.c);
  for (const v of [t1.a, t1.b, t1.c]) {
    _triTmp.closestPointToPoint(v, _closestTmp);
    const d = v.distanceToSquared(_closestTmp);
    if (d < best) best = d;
  }
  _triTmp.set(t1.a, t1.b, t1.c);
  for (const v of [t2.a, t2.b, t2.c]) {
    _triTmp.closestPointToPoint(v, _closestTmp);
    const d = v.distanceToSquared(_closestTmp);
    if (d < best) best = d;
  }

  // 9 edge-to-edge distances
  const e1: Array<[Vector3, Vector3]> = [
    [t1.a, t1.b],
    [t1.b, t1.c],
    [t1.c, t1.a],
  ];
  const e2: Array<[Vector3, Vector3]> = [
    [t2.a, t2.b],
    [t2.b, t2.c],
    [t2.c, t2.a],
  ];
  for (const [p1, q1] of e1) {
    for (const [p2, q2] of e2) {
      const d = segmentSegmentDistSq(p1, q1, p2, q2);
      if (d < best) best = d;
    }
  }
  return best;
}

/**
 * Computes exact minimum Euclidean surface-to-surface distance between two sets of triangles
 * focused around `sockPt` (returns `0` when the parent and child meshes touch or overlap).
 */
function minInterfaceGapBetweenTriSets(
  parentTrisAll: readonly WorldTri[],
  childTrisAll: readonly WorldTri[],
  sockPt: Vector3,
): number {
  if (parentTrisAll.length === 0 || childTrisAll.length === 0) return Infinity;
  // Local seam filter for speed; fall back to full set if no triangles are near the socket
  const rSq = 0.22 * 0.22;
  const nearParent = parentTrisAll.filter((t) => triAabbDistSqToPoint(t, sockPt) <= rSq);
  const nearChild = childTrisAll.filter((t) => triAabbDistSqToPoint(t, sockPt) <= rSq);
  const pSet = nearParent.length > 0 ? nearParent : parentTrisAll;
  const cSet = nearChild.length > 0 ? nearChild : childTrisAll;

  let bestSq = Infinity;
  for (const t1 of pSet) {
    for (const t2 of cSet) {
      if (triAabbDistSq(t1, t2) >= bestSq) continue;
      const dSq = triangleTriangleDistSq(t1, t2);
      if (dSq < bestSq) {
        bestSq = dSq;
        if (bestSq <= 1e-10) return 0;
      }
    }
  }
  return Number.isFinite(bestSq) ? Math.sqrt(bestSq) : Infinity;
}

function minPointToTrisDist(pt: Vector3, tris: readonly WorldTri[]): number {
  let bestSq = Infinity;
  for (const t of tris) {
    if (triAabbDistSqToPoint(t, pt) >= bestSq) continue;
    _triTmp.set(t.a, t.b, t.c);
    _triTmp.closestPointToPoint(pt, _closestTmp);
    const dSq = pt.distanceToSquared(_closestTmp);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Number.isFinite(bestSq) ? Math.sqrt(bestSq) : Infinity;
}

interface AuditMeshSet {
  source: 'live' | 'glb';
  meshesByName: Map<string, DecodedMeshData>;
  boneIdxByName: Map<string, number>;
}

async function runCoreValidation(params: {
  manifest: ParabotManifest;
  familyId: ParabotFamilyId;
  boneWorldMatrixByName: Map<string, Matrix4>;
  boneCount: number;
  auditMeshSets: AuditMeshSet[];
  glbPrimitiveCountByMeshName?: Map<string, number>;
  glb?: ArrayBuffer;
  rigOverride?: string;
  maxSocketSealingGapM: number;
  runMotionAudit: boolean;
  motionAuditOptions?: Omit<AuditGlbOptions, 'targetRig'>;
}): Promise<ParabotValidationReport> {
  const {
    manifest,
    familyId,
    boneWorldMatrixByName,
    boneCount,
    auditMeshSets,
    glbPrimitiveCountByMeshName,
    glb,
    rigOverride,
    maxSocketSealingGapM: maxAllowedSealingGapM,
    runMotionAudit,
    motionAuditOptions,
  } = params;
  const issues: ParabotValidationIssue[] = [];
  const family = getFamilySpec(familyId);

  const err = (code: string, message: string, extra?: { partId?: number; socket?: string }) =>
    issues.push({ severity: 'error', code, message, ...extra });

  if (rigOverride && manifest.rigProfile !== rigOverride) {
    err(
      'RIG_PROFILE_MISMATCH',
      `Manifest rigProfile "${manifest.rigProfile}" does not match requested --rig "${rigOverride}"`,
    );
  }

  if (manifest.headless) {
    if (!isFiniteVec3(manifest.eyeMidpoint)) {
      err('HEADLESS_MISSING_EYE_MIDPOINT', 'Headless Parabot manifest must record a finite eyeMidpoint [x, y, z]');
    }
    const headBoneNames = new Set(['mixamorig:head', 'mixamorig:neck', 'head', 'head_tip', 'neck']);
    const isHeadSocketName = (s: string) => /^(head|neck)($|[_-])/.test(s.toLowerCase());
    for (const p of manifest.parts) {
      if (
        headBoneNames.has(p.bone.toLowerCase()) ||
        isHeadSocketName(p.slot) ||
        (p.socket && isHeadSocketName(p.socket))
      ) {
        err(
          'HEADLESS_HEAD_PART_PRESENT',
          `Headless Parabot must not contain head/neck part "${p.slot}" (bone "${p.bone}"${p.socket ? `, socket "${p.socket}"` : ''})`,
          { partId: p.partId, ...(p.socket ? { socket: p.socket } : {}) },
        );
      }
      for (const sock of p.foldedJoints?.proximalSockets ?? []) {
        if (isHeadSocketName(sock)) {
          err(
            'HEADLESS_HEAD_JOINT_PRESENT',
            `Headless Parabot part "${p.slot}" must not retain folded head/neck proximal joint on socket "${sock}"`,
            { partId: p.partId, socket: sock },
          );
        }
      }
      if (p.foldedJoints?.distalSocket && isHeadSocketName(p.foldedJoints.distalSocket)) {
        err(
          'HEADLESS_HEAD_JOINT_PRESENT',
          `Headless Parabot part "${p.slot}" must not retain folded head/neck distal joint on socket "${p.foldedJoints.distalSocket}"`,
          { partId: p.partId, socket: p.foldedJoints.distalSocket },
        );
      }
    }
    for (const set of auditMeshSets) {
      const prefix = set.source === 'glb' ? 'GLB_' : '';
      for (const m of set.meshesByName.values()) {
        const boneMap = m.skinBoneIdxByName ?? set.boneIdxByName;
        const forbiddenIndices = new Set<number>();
        for (const [bName, bIdx] of boneMap.entries()) {
          if (headBoneNames.has(bName.toLowerCase())) forbiddenIndices.add(bIdx);
        }
        if (forbiddenIndices.size === 0) continue;
        let headTriCount = 0;
        for (let t = 0; t + 2 < m.indices.length; t += 3) {
          const a = m.indices[t];
          const b = m.indices[t + 1];
          const c = m.indices[t + 2];
          if (
            forbiddenIndices.has(m.skinIndices0[a]) ||
            forbiddenIndices.has(m.skinIndices0[b]) ||
            forbiddenIndices.has(m.skinIndices0[c])
          ) {
            headTriCount++;
          }
        }
        if (headTriCount > 0) {
          err(
            `${prefix}HEADLESS_HEAD_TRIANGLES`,
            `Headless mesh "${m.name}" still contains ${headTriCount} triangle(s) weighted to head/neck bones`,
          );
        }
      }
    }
  }

  const partById = new Map(manifest.parts.map((p) => [p.partId, p]));
  const partBySlot = new Map(manifest.parts.map((p) => [p.slot, p]));
  const seenIds = new Set<number>();
  let stumpCount = 0;

  // 1. Part IDs, visMask, cascade/stump/weakpoint references
  for (const p of manifest.parts) {
    if (p.partId < 0 || p.partId > 63 || !Number.isInteger(p.partId)) {
      err('PART_ID_RANGE', `Invalid partId ${p.partId} on "${p.slot}" (must be integer 0..63)`, { partId: p.partId });
    }
    if (seenIds.has(p.partId)) {
      err('DUPLICATE_PART_ID', `Duplicate partId ${p.partId}`, { partId: p.partId });
    }
    seenIds.add(p.partId);

    const bit = getBit64(manifest.crowd.initialVisMask, p.partId);
    if (bit !== p.initialVisible) {
      err(
        'VISMASK_MISMATCH',
        `partId ${p.partId} (${p.slot}) has initialVisible=${p.initialVisible} but initialVisMask bit is ${bit ? 1 : 0}`,
        { partId: p.partId },
      );
    }

    if (p.kind === 'stump') {
      stumpCount++;
      if (p.initialVisible) {
        err('STUMP_INITIALLY_VISIBLE', `Stump partId ${p.partId} (${p.slot}) must have initialVisible=false`, {
          partId: p.partId,
        });
      }
    }

    if (p.damage?.revealStumpPartId !== undefined) {
      const target = partById.get(p.damage.revealStumpPartId);
      if (!target || target.kind !== 'stump') {
        err(
          'INVALID_REVEAL_STUMP',
          `partId ${p.partId} (${p.slot}) revealStumpPartId=${p.damage.revealStumpPartId} does not resolve to a stump`,
          { partId: p.partId },
        );
      }
    }

    for (const cid of p.damage?.cascadePartIds ?? []) {
      if (!partById.has(cid)) {
        err('INVALID_CASCADE_PART', `partId ${p.partId} cascadePartIds references missing partId ${cid}`, {
          partId: p.partId,
        });
      }
    }

    if (!boneWorldMatrixByName.has(p.bone)) {
      err('UNKNOWN_PART_BONE', `partId ${p.partId} (${p.slot}) references unknown bone "${p.bone}"`, {
        partId: p.partId,
      });
    }

    validateColliderSpec(p.collider, `partId ${p.partId} (${p.slot})`, err, { partId: p.partId });
    if (!isFiniteVec3(p.debrisPivotLocal)) {
      err('INVALID_DEBRIS_PIVOT', `partId ${p.partId} (${p.slot}) debrisPivotLocal must be a finite [x,y,z] vector`, {
        partId: p.partId,
      });
    }
    if (typeof p.massKg !== 'number' || !Number.isFinite(p.massKg) || p.massKg <= 0) {
      err('INVALID_PART_MASS', `partId ${p.partId} (${p.slot}) massKg must be > 0, got ${String(p.massKg)}`, {
        partId: p.partId,
      });
    }
  }

  for (const wp of manifest.weakpoints) {
    if (!partById.has(wp.partId)) {
      err('INVALID_WEAKPOINT_OWNER', `Weakpoint "${wp.id}" partId=${wp.partId} not found`);
    }
    if (!Array.isArray(wp.protectedByPartIds) || wp.protectedByPartIds.length === 0) {
      err('INVALID_WEAKPOINT_PROTECTOR', `Weakpoint "${wp.id}" requires at least one protectedByPartId`);
    }
    for (const pid of wp.protectedByPartIds ?? []) {
      const blocker = partById.get(pid);
      if (!blocker || !blocker.damage?.detachable) {
        err('INVALID_WEAKPOINT_PROTECTOR', `Weakpoint "${wp.id}" protectedByPartId=${pid} must be a detachable part`);
      }
    }
    if (typeof wp.damageMultiplier !== 'number' || !Number.isFinite(wp.damageMultiplier) || wp.damageMultiplier <= 1) {
      err('INVALID_WEAKPOINT_MULTIPLIER', `Weakpoint "${wp.id}" damageMultiplier must be > 1, got ${String(wp.damageMultiplier)}`);
    }
    validateColliderSpec(wp.collider, `weakpoint "${wp.id}"`, err);
  }

  if (manifest.animation.mode === 'external-manifest') {
    if (!manifest.animation.manifestUri || !manifest.animation.clipPackUri) {
      err('INVALID_ANIMATION_REF', 'external-manifest animation mode requires both manifestUri and clipPackUri');
    }
  } else if (manifest.animation.mode === 'shared-pack' && !manifest.animation.clipPackUri) {
    err('INVALID_ANIMATION_REF', 'shared-pack animation mode requires clipPackUri');
  }

  // 2. Contiguous slices[] and mesh totals check
  const drawSum = manifest.crowd.meshes.reduce((acc, m) => acc + m.primitiveCount, 0);
  if (drawSum !== manifest.crowd.drawCallCount) {
    err('DRAW_CALL_SUM_MISMATCH', `drawCallCount=${manifest.crowd.drawCallCount} !== sum(primitiveCount)=${drawSum}`);
  }
  const declaredMeshNames = new Set(manifest.crowd.meshes.map((m) => m.meshName));
  for (const p of manifest.parts) {
    for (const sl of p.slices) {
      if (!declaredMeshNames.has(sl.meshName)) {
        err(
          'STALE_SLICE_MESH',
          `partId ${p.partId} (${p.slot}) slice references mesh "${sl.meshName}" absent from crowd.meshes`,
          { partId: p.partId },
        );
      }
    }
  }

  for (const cm of manifest.crowd.meshes) {
    if (manifest.exportMode === 'merged' && cm.primitiveCount !== 1) {
      err('NON_SINGLE_PRIMITIVE', `Merged mesh "${cm.meshName}" must have primitiveCount=1, got ${cm.primitiveCount}`);
    }
    const bucketSlices = manifest.parts
      .flatMap((p) => p.slices.filter((s) => s.meshName === cm.meshName))
      .sort((a, b) => a.indexStart - b.indexStart);
    let cursorI = 0;
    let cursorV = 0;
    for (const sl of bucketSlices) {
      if (sl.indexCount % 3 !== 0) {
        err('SLICE_INDEX_MOD3', `Slice on "${cm.meshName}" has indexCount=${sl.indexCount} not divisible by 3`);
      }
      if (sl.indexStart !== cursorI) {
        err('SLICE_INDEX_GAP', `Slice gap/overlap on "${cm.meshName}": expected indexStart=${cursorI}, got ${sl.indexStart}`);
      }
      if (sl.vertexStart !== cursorV) {
        err('SLICE_VERTEX_GAP', `Slice gap/overlap on "${cm.meshName}": expected vertexStart=${cursorV}, got ${sl.vertexStart}`);
      }
      cursorI += sl.indexCount;
      cursorV += sl.vertexCount;
    }
    if (cursorI !== cm.indexCount || cursorV !== cm.vertexCount) {
      err(
        'SLICE_TOTAL_MISMATCH',
        `Mesh "${cm.meshName}" slices sum to (${cursorV}v, ${cursorI}i) !== crowd.meshes (${cm.vertexCount}v, ${cm.indexCount}i)`,
      );
    }
  }

  // 3. GLB single-primitive and per-mesh rigid weights / _PARABOT_PART_ID / slice checks
  if (glbPrimitiveCountByMeshName) {
    for (const [mName, primCount] of glbPrimitiveCountByMeshName.entries()) {
      if (manifest.exportMode === 'merged' && primCount !== 1) {
        err('GLB_MULTI_PRIMITIVE', `Exported GLB mesh "${mName}" has ${primCount} primitives (expected 1)`);
      }
    }
  }

  let maxWeightsPerVertex = 0;

  for (const set of auditMeshSets) {
    const prefix = set.source === 'glb' ? 'GLB_' : '';

    // 3a. Per-mesh skin binding, rigid weights, exact integer _PARABOT_PART_ID, and per-triangle homogeneity
    for (const m of set.meshesByName.values()) {
      if (!m.skinBoneIdxByName) {
        err(
          `${prefix}MISSING_SKIN_BINDING`,
          `Mesh "${m.name}" (${set.source}) ${m.skinBindingError ?? 'has no valid skin binding'}`,
        );
      }
      if (!m.partIds) {
        err(`${prefix}MISSING_PART_ID_ATTR`, `Mesh "${m.name}" (${set.source}) missing _PARABOT_PART_ID attribute`);
      }
      let reportedNonRigid = false;
      let reportedOobJoint = false;
      let reportedNonIntPid = false;
      let reportedUnknownPid = false;

      for (let i = 0; i < m.vertexCount; i++) {
        if (!reportedOobJoint && m.skinBoneIdxByName && (m.skinIndices0[i] < 0 || m.skinIndices0[i] >= m.skinJointCount)) {
          err(
            `${prefix}INVALID_JOINT_INDEX`,
            `Vertex ${i} on "${m.name}" (${set.source}) references joint index ${m.skinIndices0[i]} outside bound skin joint range [0..${m.skinJointCount})`,
          );
          reportedOobJoint = true;
        }
        const w0 = m.skinWeights[i * 4 + 0];
        const w1 = m.skinWeights[i * 4 + 1];
        const w2 = m.skinWeights[i * 4 + 2];
        const w3 = m.skinWeights[i * 4 + 3];
        let active = 0;
        if (w0 > 1e-6) active++;
        if (w1 > 1e-6) active++;
        if (w2 > 1e-6) active++;
        if (w3 > 1e-6) active++;
        if (active > maxWeightsPerVertex) maxWeightsPerVertex = active;
        if (!reportedNonRigid && (Math.abs(w0 - 1) > 1e-5 || w1 > 1e-6 || w2 > 1e-6 || w3 > 1e-6)) {
          err(`${prefix}NON_RIGID_WEIGHT`, `Vertex ${i} on "${m.name}" (${set.source}) violates strict [1,0,0,0] rigid weight`);
          reportedNonRigid = true;
        }
        if (m.partIds) {
          const rawPid = m.partIds[i];
          if (!Number.isInteger(rawPid)) {
            if (!reportedNonIntPid) {
              err(
                `${prefix}NON_INTEGER_PART_ID`,
                `Vertex ${i} on "${m.name}" (${set.source}) carries non-integer _PARABOT_PART_ID=${rawPid}`,
              );
              reportedNonIntPid = true;
            }
          } else if (!seenIds.has(rawPid)) {
            if (!reportedUnknownPid) {
              err(
                `${prefix}UNKNOWN_VERTEX_PART_ID`,
                `Vertex ${i} on "${m.name}" (${set.source}) carries unknown _PARABOT_PART_ID=${rawPid}`,
              );
              reportedUnknownPid = true;
            }
          }
        }
      }

      let reportedCrossBone = false;
      let reportedCrossPart = false;
      for (let k = 0; k + 2 < m.indices.length; k += 3) {
        const i0 = m.indices[k];
        const i1 = m.indices[k + 1];
        const i2 = m.indices[k + 2];
        if (i0 >= m.vertexCount || i1 >= m.vertexCount || i2 >= m.vertexCount) {
          err(`${prefix}INDEX_OUT_OF_BOUNDS`, `Triangle at index ${k} on "${m.name}" (${set.source}) references OOB vertex`);
          break;
        }
        if (!reportedCrossBone) {
          const b0 = m.skinIndices0[i0];
          const b1 = m.skinIndices0[i1];
          const b2 = m.skinIndices0[i2];
          if (b0 !== b1 || b0 !== b2) {
            err(
              `${prefix}CROSS_BONE_TRIANGLE`,
              `Triangle at index ${k} on "${m.name}" (${set.source}) mixes bones [${b0}, ${b1}, ${b2}] (must be 100% single-bone rigid)`,
            );
            reportedCrossBone = true;
          }
        }
        if (!reportedCrossPart && m.partIds) {
          const p0 = m.partIds[i0];
          const p1 = m.partIds[i1];
          const p2 = m.partIds[i2];
          if (p0 !== p1 || p0 !== p2) {
            err(
              `${prefix}CROSS_PART_TRIANGLE`,
              `Triangle at index ${k} on "${m.name}" (${set.source}) mixes _PARABOT_PART_ID [${p0}, ${p1}, ${p2}]`,
            );
            reportedCrossPart = true;
          }
        }
      }
    }

    // 3b. Per-slice exact vertex partId (exact integer, zero rounding), per-mesh skin bone ownership, and index containment
    for (const part of manifest.parts) {
      for (const sl of part.slices) {
        const m = set.meshesByName.get(sl.meshName);
        if (!m) {
          err(
            `${prefix}MISSING_SLICE_MESH`,
            `partId ${part.partId} (${part.slot}) references missing ${set.source} mesh "${sl.meshName}"`,
            { partId: part.partId },
          );
          continue;
        }
        const expectedBoneIdx = m.skinBoneIdxByName?.get(part.bone);
        if (m.skinBoneIdxByName && expectedBoneIdx === undefined) {
          err(
            `${prefix}SLICE_BONE_MISSING_IN_SKIN`,
            `partId ${part.partId} (${part.slot}) bone "${part.bone}" is absent from mesh "${m.name}"'s bound skin (${set.source})`,
            { partId: part.partId },
          );
        }
        if (sl.vertexStart + sl.vertexCount > m.vertexCount) {
          err(
            `${prefix}SLICE_VERTEX_OOB`,
            `partId ${part.partId} slice [${sl.vertexStart}..${sl.vertexStart + sl.vertexCount}) exceeds "${m.name}" vertexCount=${m.vertexCount}`,
            { partId: part.partId },
          );
          continue;
        }
        if (sl.indexStart + sl.indexCount > m.indices.length) {
          err(
            `${prefix}SLICE_INDEX_OOB`,
            `partId ${part.partId} slice indices [${sl.indexStart}..${sl.indexStart + sl.indexCount}) exceed "${m.name}" indexCount=${m.indices.length}`,
            { partId: part.partId },
          );
          continue;
        }

        let reportedSlicePid = false;
        let reportedSliceBone = false;
        for (let v = sl.vertexStart; v < sl.vertexStart + sl.vertexCount; v++) {
          if (!reportedSlicePid && m.partIds && m.partIds[v] !== part.partId) {
            err(
              `${prefix}SLICE_PART_ID_MISMATCH`,
              `partId ${part.partId} (${part.slot}) slice vertex ${v} in "${m.name}" (${set.source}) has _PARABOT_PART_ID=${m.partIds[v]}`,
              { partId: part.partId },
            );
            reportedSlicePid = true;
          }
          if (!reportedSliceBone && expectedBoneIdx !== undefined && m.skinIndices0[v] !== expectedBoneIdx) {
            err(
              `${prefix}SLICE_BONE_MISMATCH`,
              `partId ${part.partId} (${part.slot}) slice vertex ${v} in "${m.name}" (${set.source}) binds to boneIndex=${m.skinIndices0[v]}, expected ${expectedBoneIdx} ("${part.bone}")`,
              { partId: part.partId },
            );
            reportedSliceBone = true;
          }
          if (reportedSlicePid && reportedSliceBone) break;
        }

        for (let k = sl.indexStart; k < sl.indexStart + sl.indexCount; k++) {
          const vi = m.indices[k];
          if (vi < sl.vertexStart || vi >= sl.vertexStart + sl.vertexCount) {
            err(
              `${prefix}SLICE_INDEX_OWNERSHIP`,
              `partId ${part.partId} (${part.slot}) slice index ${k} references vertex ${vi} outside slice [${sl.vertexStart}..${sl.vertexStart + sl.vertexCount}) in "${m.name}" (${set.source})`,
              { partId: part.partId },
            );
            break;
          }
        }
      }
    }
  }

  // 4. Socket reconstruction AND true parent↔child triangle-to-triangle interface sealing check
  let maxSocketGapM = 0;

  const sealingMeshMap = auditMeshSets[auditMeshSets.length - 1].meshesByName;

  for (const [sockName, sock] of Object.entries(manifest.sockets)) {
    const bMat = boneWorldMatrixByName.get(sock.bone);
    if (!bMat) {
      err('UNKNOWN_SOCKET_BONE', `Socket "${sockName}" references unknown bone "${sock.bone}"`, { socket: sockName });
      continue;
    }
    const worldP = new Vector3(sock.localOffset[0], sock.localOffset[1], sock.localOffset[2]).applyMatrix4(bMat);
    const declP = new Vector3(sock.worldPosition[0], sock.worldPosition[1], sock.worldPosition[2]);
    const reconErr = worldP.distanceTo(declP);
    if (reconErr > maxSocketGapM) maxSocketGapM = reconErr;
    if (reconErr > 1e-4) {
      err(
        'SOCKET_RECON_DRIFT',
        `Socket "${sockName}" bone-local reconstruction differs from worldPosition by ${(reconErr * 1000).toFixed(3)}mm`,
        { socket: sockName },
      );
    }

    for (const [slotName, slotSpec] of Object.entries(family.slots)) {
      if (slotSpec.attachTo === sockName && slotSpec.definesBoneOrigin && !slotSpec.passThroughBones) {
        const childPart = partBySlot.get(slotName);
        if (childPart) {
          const cbMat = boneWorldMatrixByName.get(childPart.bone);
          if (cbMat) {
            const cbPos = new Vector3().setFromMatrixPosition(cbMat);
            const gap = cbPos.distanceTo(worldP);
            if (gap > maxSocketGapM) maxSocketGapM = gap;
            if (gap > 0.002) {
              err(
                'SOCKET_GAP',
                `Slot "${slotName}" bone "${childPart.bone}" gap to socket "${sockName}" is ${(gap * 1000).toFixed(2)}mm (> 2mm)`,
                { socket: sockName, partId: childPart.partId },
              );
            }
          }
        }
      }
    }
  }

  // Precompute world-space triangles per partId for exact interface sealing checks
  const trisByPartId = new Map<number, WorldTri[]>();
  for (const p of manifest.parts) {
    trisByPartId.set(p.partId, collectPartTriangles(p, sealingMeshMap));
  }

  // Group explicit joint parts by socket for explicit-entries / hybrid representations
  const jointProxBySocket = new Map<string, WorldTri[]>();
  const jointDistBySocket = new Map<string, WorldTri[]>();
  for (const p of manifest.parts) {
    if (!p.socket) continue;
    if (p.kind === 'joint_proximal') {
      const list = jointProxBySocket.get(p.socket) ?? [];
      list.push(...(trisByPartId.get(p.partId) ?? []));
      jointProxBySocket.set(p.socket, list);
    } else if (p.kind === 'joint_distal') {
      const list = jointDistBySocket.get(p.socket) ?? [];
      list.push(...(trisByPartId.get(p.partId) ?? []));
      jointDistBySocket.set(p.socket, list);
    }
  }

  for (const part of manifest.parts) {
    const slotSpec = family.slots[part.slot];
    const isSlottedPart = part.kind === 'structural' || part.kind === 'armor' || part.kind === 'weapon';
    const expectedSocket = part.socket ?? (isSlottedPart ? slotSpec?.attachTo : undefined);
    if (!expectedSocket) continue;

    if (!part.socket) {
      err(
        'MISSING_MOUNT_SOCKET',
        `Part "${part.slot}" (partId=${part.partId}) is missing required mount socket "${expectedSocket}"`,
        { partId: part.partId, socket: expectedSocket },
      );
      continue;
    }

    const sock = manifest.sockets[part.socket];
    if (!sock) {
      err(
        'MISSING_MOUNT_SOCKET',
        `Part "${part.slot}" (partId=${part.partId}) references unresolved mount socket "${part.socket}" absent from manifest.sockets`,
        { partId: part.partId, socket: part.socket },
      );
      continue;
    }

    if (part.kind === 'stump') continue;

    const sockPt = new Vector3(sock.worldPosition[0], sock.worldPosition[1], sock.worldPosition[2]);
    const childTris = trisByPartId.get(part.partId) ?? [];

    // 4a. Check proximity of part geometry to its mount socket pivot (prevents far-off accidental contact)
    const sockDist = minPointToTrisDist(sockPt, childTris);
    if (!Number.isFinite(sockDist) || sockDist > 0.08) {
      if (Number.isFinite(sockDist) && sockDist > maxSocketGapM) maxSocketGapM = sockDist;
      err(
        'FLOATING_PART_GEOMETRY',
        `Part "${part.slot}" (partId=${part.partId}) geometry is ${(sockDist * 1000).toFixed(1)}mm away from mount socket "${part.socket}"`,
        { partId: part.partId, socket: part.socket },
      );
      continue;
    }

    // 4b. Check TRUE surface-to-surface triangle interface sealing between parent side and child side!
    const parentPart = partBySlot.get(sock.ownerSlot);
    if (!parentPart) {
      err(
        'MISSING_SOCKET_OWNER',
        `Mount socket "${part.socket}" declares ownerSlot "${sock.ownerSlot}" which is absent from manifest.parts`,
        { partId: part.partId, socket: part.socket },
      );
      continue;
    }
    const parentTris: WorldTri[] = [...(trisByPartId.get(parentPart.partId) ?? [])];

    if (part.kind !== 'joint_proximal') {
      const jp = jointProxBySocket.get(part.socket);
      if (jp) parentTris.push(...jp);
    }
    if (part.kind !== 'joint_proximal' && part.kind !== 'joint_distal') {
      const jd = jointDistBySocket.get(part.socket);
      if (jd) parentTris.push(...jd);
    }

    if (parentTris.length > 0) {
      const interfaceGap = minInterfaceGapBetweenTriSets(parentTris, childTris, sockPt);
      if (Number.isFinite(interfaceGap) && interfaceGap > maxSocketGapM) {
        maxSocketGapM = interfaceGap;
      }
      if (!Number.isFinite(interfaceGap) || interfaceGap > maxAllowedSealingGapM) {
        err(
          'FLOATING_PART_GEOMETRY',
          `Part "${part.slot}" (partId=${part.partId}) has a ${(interfaceGap * 1000).toFixed(2)}mm surface gap to parent interface at socket "${part.socket}" (limit ${(maxAllowedSealingGapM * 1000).toFixed(1)}mm)`,
          { partId: part.partId, socket: part.socket },
        );
      }
    }
  }

  // 5. Optional @asset-studio/motion auditGlbAnimation
  let motionAudit: AuditGlbReport | undefined;
  if (glb && runMotionAudit) {
    const targetRig = rigOverride ?? family.rigProfile;
    motionAudit = await auditGlbAnimation(glb, {
      targetRig,
      ...motionAuditOptions,
    });
    if (!motionAudit.ok) {
      const failMsgs = motionAudit.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `[${i.code}] ${i.message}`)
        .join('; ');
      err('MOTION_AUDIT_FAILED', `auditGlbAnimation(${targetRig}) failed: ${failMsgs || motionAudit.status}`);
    }
  }

  return {
    ok: issues.every((i) => i.severity !== 'error'),
    issues,
    stats: {
      partCount: manifest.parts.length,
      boneCount,
      drawCallCount: manifest.crowd.drawCallCount,
      maxWeightsPerVertex,
      maxSocketGapM,
      stumpCount,
      weakpointCount: manifest.weakpoints.length,
    },
    ...(motionAudit ? { motionAudit } : {}),
  };
}

/**
 * Validates a `ParabotModel` (and optional exported GLB/manifest) against all `parabot-v1` contract invariants:
 * - Unique integer `partId` in `0..63`, exact `initialVisMask` bit agreement, valid cascade/stump/weakpoint refs.
 * - Single-primitive buckets (`primitiveCount === 1`), contiguous non-overlapping `slices[]` matching actual meshes.
 * - Strict 1-bone rigid weights (`WEIGHTS_0 === [1,0,0,0]`), exact non-rounded integer `_PARABOT_PART_ID`,
 *   per-slice bone/partId/index containment, and zero cross-bone or cross-part triangles (both live and GLB).
 * - Exact triangle-to-triangle parent↔child interface sealing across every socket seam (catches floating gaps!).
 * - Optional `@asset-studio/motion` `auditGlbAnimation` pass on the family's rig profile.
 */
export async function validateParabotModel(
  model: ParabotModel,
  options: ValidateParabotOptions = {},
): Promise<ParabotValidationReport> {
  const manifest: ParabotManifest = options.manifest ?? model.manifest;
  const maxAllowedSealingGapM = options.maxSocketSealingGapM ?? 0.008;

  model.root.updateMatrixWorld(true);
  const boneWorldMatrixByName = new Map<string, Matrix4>();
  const liveBoneIdxByName = new Map<string, number>();
  model.bones.forEach((b, i) => {
    liveBoneIdxByName.set(b.name, i);
    boneWorldMatrixByName.set(b.name, b.matrixWorld.clone());
  });

  const liveMeshMap = new Map<string, DecodedMeshData>();
  const sourceLiveMeshes = manifest.exportMode === 'split' ? model.splitMeshes : model.skinnedMeshes;
  for (const sm of sourceLiveMeshes) {
    liveMeshMap.set(sm.name, extractLiveMeshData(sm));
  }

  const auditMeshSets: AuditMeshSet[] = [
    { source: 'live', meshesByName: liveMeshMap, boneIdxByName: liveBoneIdxByName },
  ];

  let glbPrimitiveCountByMeshName: Map<string, number> | undefined;
  if (options.glb) {
    const glbExtracted = extractGlbMeshes(options.glb);
    glbPrimitiveCountByMeshName = glbExtracted.primitiveCountByMeshName;
    auditMeshSets.push({
      source: 'glb',
      meshesByName: glbExtracted.meshesByName,
      boneIdxByName: glbExtracted.boneIndexByName.size > 0 ? glbExtracted.boneIndexByName : liveBoneIdxByName,
    });
  }

  return runCoreValidation({
    manifest,
    familyId: model.family,
    boneWorldMatrixByName,
    boneCount: model.bones.length,
    auditMeshSets,
    glbPrimitiveCountByMeshName,
    glb: options.glb,
    maxSocketSealingGapM: maxAllowedSealingGapM,
    runMotionAudit: Boolean(options.runMotionAudit),
    motionAuditOptions: options.motionAuditOptions,
  });
}

/**
 * Standalone validator for any exported Parabot `.glb` binary (used by `studio parabot validate`).
 * Extracts the manifest from `options.manifest` or `gltf.asset.extras.parabot`, reconstructs the GLB
 * skeleton world transforms, and executes every contract invariant (part IDs, `initialVisMask`,
 * colliders, stumps, weakpoints, single-primitive buckets, contiguous `slices[]`, strict 1-bone rigid
 * weights, exact integer `_PARABOT_PART_ID`, exact triangle-to-triangle socket sealing, and optional
 * `@asset-studio/motion` `auditGlbAnimation`).
 */
export async function validateParabotGlb(
  glb: ArrayBuffer,
  options: ValidateParabotGlbOptions = {},
): Promise<ParabotValidationReport> {
  const glbExtracted = extractGlbMeshes(glb);
  const embeddedManifest = (
    glbExtracted.json.asset as { extras?: { parabot?: ParabotManifest } } | undefined
  )?.extras?.parabot;
  const manifest = options.manifest ?? embeddedManifest;

  if (!manifest || manifest.schema !== 'parabot-manifest/1') {
    return {
      ok: false,
      issues: [
        {
          severity: 'error',
          code: 'MISSING_MANIFEST',
          message:
            'GLB does not contain an embedded parabot-manifest/1 in asset.extras.parabot and no --manifest file was supplied',
        },
      ],
      stats: {
        partCount: 0,
        boneCount: glbExtracted.boneIndexByName.size,
        drawCallCount: glbExtracted.meshesByName.size,
        maxWeightsPerVertex: 0,
        maxSocketGapM: 0,
        stumpCount: 0,
        weakpointCount: 0,
      },
    };
  }

  const runMotionAudit = options.runMotionAudit ?? glbExtracted.animationCount > 0;

  return runCoreValidation({
    manifest,
    familyId: manifest.family,
    boneWorldMatrixByName: glbExtracted.boneWorldMatrixByName,
    boneCount: glbExtracted.boneIndexByName.size,
    auditMeshSets: [
      {
        source: 'glb',
        meshesByName: glbExtracted.meshesByName,
        boneIdxByName: glbExtracted.boneIndexByName,
      },
    ],
    glbPrimitiveCountByMeshName: glbExtracted.primitiveCountByMeshName,
    glb,
    rigOverride: options.rig,
    maxSocketSealingGapM: options.maxSocketSealingGapM ?? 0.008,
    runMotionAudit,
    motionAuditOptions: options.motionAuditOptions,
  });
}
