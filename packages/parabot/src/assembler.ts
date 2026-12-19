import {
  AnimationClip,
  Bone,
  BufferGeometry,
  Euler,
  Float32BufferAttribute,
  Group,
  Material,
  Matrix4,
  Mesh,
  Quaternion,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  Uint32BufferAttribute,
  Vector3,
} from 'three';
import {
  buildContractBoneWorldQuat,
  MIXAMO_22_BONE_SPECS,
} from '@asset-studio/motion';
import { getFamilySpec, getJointStyleSpec } from './data.js';
import { buildPackedZoneLutMaterials, lutUForZone, resolveMaterialPalette } from './materials.js';
import { buildStumpCapGeometry, buildTwoHalfJointGeometry } from './joints.js';
import type { ExtractedPartChunk, PartCatalog } from './catalog.js';
import type {
  ParabotCollider,
  ParabotDebrisPiece,
  ParabotDetachResult,
  ParabotFamilySpec,
  ParabotJointStyleId,
  ParabotManifest,
  ParabotManifestAnimation,
  ParabotManifestCrowdMesh,
  ParabotManifestPart,
  ParabotManifestPartDamage,
  ParabotManifestSlice,
  ParabotManifestWeakpoint,
  ParabotMaterialBucket,
  ParabotMaterialZoneId,
  ParabotModel,
  ParabotPartDef,
  ParabotRecipe,
  Vec3,
} from './types.js';

const DEG = Math.PI / 180;

function round6(n: number): number {
  const r = Math.round(n * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

function toVec3(v: Vector3): Vec3 {
  return [round6(v.x), round6(v.y), round6(v.z)];
}

function buildMixamoBoneWorldQuat(
  dirArr: readonly [number, number, number],
  fwdArr: readonly [number, number, number],
): Quaternion {
  const y = new Vector3(dirArr[0], dirArr[1], dirArr[2]).normalize();
  const zHint = new Vector3(fwdArr[0], fwdArr[1], fwdArr[2]).normalize();
  const x = new Vector3().crossVectors(y, zHint);
  if (x.lengthSq() < 1e-6) x.set(1, 0, 0);
  else x.normalize();
  const z = new Vector3().crossVectors(x, y).normalize();
  const m = new Matrix4().makeBasis(x, y, z);
  return new Quaternion().setFromRotationMatrix(m).normalize();
}

function sanitizeSnake(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(s) ? s : `p_${s || 'part'}`;
}

/** Ensures manifest `parts[].name` strictly satisfies `^(part|armor|stump|weakpoint|joint)_[a-z0-9_]+$`. */
function makeManifestPartName(kind: ParabotManifestPart['kind'], slot: string): string {
  const clean = sanitizeSnake(slot);
  if (kind === 'armor') {
    return clean.startsWith('armor_') ? clean : `armor_${clean}`;
  }
  if (kind === 'stump') {
    return clean.startsWith('stump_') ? clean : `stump_${clean}`;
  }
  if (kind === 'joint_proximal' || kind === 'joint_distal') {
    return clean.startsWith('joint_') ? clean : `joint_${clean}`;
  }
  if (kind === 'weakpoint') {
    return clean.startsWith('weakpoint_') ? clean : `weakpoint_${clean}`;
  }
  return clean.startsWith('part_') ? clean : `part_${clean}`;
}

function setBit64(mask: [number, number], bit: number, on: boolean): void {
  if (bit < 0 || bit >= 64) return;
  if (bit < 32) {
    if (on) mask[0] = (mask[0] | (1 << bit)) >>> 0;
    else mask[0] = (mask[0] & ~(1 << bit)) >>> 0;
  } else {
    const hi = bit - 32;
    if (on) mask[1] = (mask[1] | (1 << hi)) >>> 0;
    else mask[1] = (mask[1] & ~(1 << hi)) >>> 0;
  }
}

function getBit64(mask: readonly [number, number], bit: number): boolean {
  if (bit < 0 || bit >= 64) return false;
  if (bit < 32) return ((mask[0] >>> bit) & 1) === 1;
  return ((mask[1] >>> (bit - 32)) & 1) === 1;
}

interface PlacedSlot {
  slotName: string;
  catalogPartId: string;
  part: ParabotPartDef;
  parentSlotName: string | null;
  parentSocketName: string | null;
  boneName: string;
  mountWorldPos: Vector3;
  worldQuat: Quaternion;
  scaleVec: Vector3;
  worldMatrix: Matrix4;
  chunks: ExtractedPartChunk[];
  childSocketWorldPos: Map<string, Vector3>;
  childSocketWorldQuat: Map<string, Quaternion>;
  detachable: boolean;
  jointStyleOverride?: ParabotJointStyleId;
}

interface GeometryContribution {
  partId: number;
  boneName: string;
  bucket: ParabotMaterialBucket;
  meshName: string;
  zone: ParabotMaterialZoneId;
  customMaterial?: Material;
  customMaterialKey?: string;
  geometry: BufferGeometry;
}

interface LogicalPartBuildRecord {
  partId: number;
  catalogPartId?: string;
  slot: string;
  name: string;
  kind: ParabotManifestPart['kind'];
  bone: string;
  parentSocket: string | null;
  parentPartId: number | null;
  roleTag: ParabotManifestPartDamage['roleTag'];
  armorTier: ParabotManifestPartDamage['armorTier'];
  detachable: boolean;
  initialVisible: boolean;
  hpRatio: number;
  cascadeChildren: boolean;
  debrisMode: 'whole-subtree' | 'shatter-children';
  revealStumpPartId: number | null;
  massKg: number;
  vfxTag?: string;
  sfxTag?: string;
  authoredCollider?: ParabotCollider;
  authoredPivotLocal?: Vec3;
  scaleVec?: Vector3;
  partWorldQuat?: Quaternion;
  foldedProximalSockets: string[];
  foldedDistalSocket?: string;
  contributions: GeometryContribution[];
}

function topoSortSlots(family: ParabotFamilySpec, enabledSlots: Set<string>): string[] {
  const ordered: string[] = [];
  const visited = new Set<string>();

  const visit = (slotName: string) => {
    if (visited.has(slotName) || !enabledSlots.has(slotName)) return;
    const spec = family.slots[slotName];
    if (!spec) return;
    if (spec.attachTo) {
      const sock = family.sockets[spec.attachTo];
      if (sock && enabledSlots.has(sock.ownerSlot)) {
        visit(sock.ownerSlot);
      }
    }
    visited.add(slotName);
    ordered.push(slotName);
  };

  for (const s of Object.keys(family.slots)) {
    visit(s);
  }
  return ordered;
}

function getSlotProportionScale(slotName: string, recipe: ParabotRecipe): Vector3 {
  const base = recipe.frame.scale ?? 1.0;
  const p = recipe.frame.proportions;
  if (!p) return new Vector3(base, base, base);

  let sx = base;
  let sy = base;
  let sz = base;
  if (slotName === 'chassis' || slotName === 'thorax' || slotName === 'pelvis') {
    sx *= p.torso_width ?? 1.0;
    sy *= p.torso_height ?? 1.0;
    sz *= p.torso_width ?? 1.0;
  } else if (slotName === 'head') {
    const hs = p.head_scale ?? 1.0;
    sx *= hs;
    sy *= hs;
    sz *= hs;
  } else if (slotName.startsWith('arm_') || slotName.startsWith('hand_') || slotName.startsWith('forelimb_')) {
    sx *= p.arm_length ?? 1.0;
  } else if (slotName.startsWith('leg_') || slotName.startsWith('foot_')) {
    sy *= p.leg_length ?? 1.0;
  } else if (slotName.startsWith('abdomen')) {
    const as = p.abdomen_scale ?? 1.0;
    sx *= as;
    sy *= as;
    sz *= as;
  }
  return new Vector3(sx, sy, sz);
}

interface BucketVertexData {
  meshName: string;
  bucket: ParabotMaterialBucket;
  material: Material;
  zones: Set<string>;
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  skinIndices: number[];
  skinWeights: number[];
  partIds: number[];
  indices: number[];
  partSlices: Map<number, ParabotManifestSlice>;
}

function createBucketData(
  meshName: string,
  bucket: ParabotMaterialBucket,
  material: Material,
): BucketVertexData {
  return {
    meshName,
    bucket,
    material,
    zones: new Set<string>(),
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    skinIndices: [],
    skinWeights: [],
    partIds: [],
    indices: [],
    partSlices: new Map(),
  };
}

function appendContributionToBucket(
  bucketData: BucketVertexData,
  contrib: GeometryContribution,
  boneIndex: number,
  wear: number,
): void {
  const geo = contrib.geometry;
  const pos = geo.getAttribute('position');
  const norm = geo.getAttribute('normal');
  const uv = geo.getAttribute('uv');
  const col = geo.getAttribute('color');
  const count = pos.count;
  if (count === 0) return;

  bucketData.zones.add(contrib.zone);
  const baseVertex = bucketData.positions.length / 3;
  const baseIndex = bucketData.indices.length;
  const lutU = lutUForZone(contrib.zone);

  for (let i = 0; i < count; i++) {
    bucketData.positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
    if (norm) {
      bucketData.normals.push(norm.getX(i), norm.getY(i), norm.getZ(i));
    } else {
      bucketData.normals.push(0, 1, 0);
    }

    if (bucketData.bucket === 'opaque') {
      bucketData.uvs.push(lutU, 0.5);
    } else if (uv) {
      bucketData.uvs.push(uv.getX(i), uv.getY(i));
    } else {
      bucketData.uvs.push(0.5, 0.5);
    }

    if (col) {
      const r = 1 - wear * (1 - col.getX(i));
      const g = 1 - wear * (1 - col.getY(i));
      const b = 1 - wear * (1 - col.getZ(i));
      bucketData.colors.push(r, g, b);
    } else {
      bucketData.colors.push(1, 1, 1);
    }

    // Strict 1-bone rigid skin weight invariant: WEIGHTS_0 = [1, 0, 0, 0]
    bucketData.skinIndices.push(boneIndex, 0, 0, 0);
    bucketData.skinWeights.push(1, 0, 0, 0);
    bucketData.partIds.push(contrib.partId);
  }

  for (let i = 0; i < count; i++) {
    bucketData.indices.push(baseVertex + i);
  }

  const prev = bucketData.partSlices.get(contrib.partId);
  if (prev) {
    prev.vertexCount += count;
    prev.indexCount += count;
  } else {
    bucketData.partSlices.set(contrib.partId, {
      meshName: bucketData.meshName,
      materialBucket: bucketData.bucket,
      indexStart: baseIndex,
      indexCount: count,
      vertexStart: baseVertex,
      vertexCount: count,
    });
  }
}

function buildSkinnedMeshFromBucket(bucketData: BucketVertexData, skeleton: Skeleton): SkinnedMesh {
  const geo = new BufferGeometry();
  geo.name = bucketData.meshName;
  geo.setAttribute('position', new Float32BufferAttribute(bucketData.positions, 3));
  geo.setAttribute('normal', new Float32BufferAttribute(bucketData.normals, 3));
  geo.setAttribute('uv', new Float32BufferAttribute(bucketData.uvs, 2));
  geo.setAttribute('color', new Float32BufferAttribute(bucketData.colors, 3));
  geo.setAttribute('skinIndex', new Uint16BufferAttribute(bucketData.skinIndices, 4));
  geo.setAttribute('skinWeight', new Float32BufferAttribute(bucketData.skinWeights, 4));
  geo.setAttribute('_PARABOT_PART_ID', new Float32BufferAttribute(bucketData.partIds, 1));

  const useU32 = bucketData.positions.length / 3 > 65535;
  geo.setIndex(
    useU32
      ? new Uint32BufferAttribute(bucketData.indices, 1)
      : new Uint16BufferAttribute(bucketData.indices, 1),
  );
  geo.computeBoundingBox();
  geo.computeBoundingSphere();

  const mesh = new SkinnedMesh(geo, bucketData.material);
  mesh.name = bucketData.meshName;
  mesh.userData.__parabotFullIndices = bucketData.indices;
  mesh.frustumCulled = false;
  mesh.bind(skeleton);
  return mesh;
}

function buildDefaultAnimationBlock(family: ParabotFamilySpec): ParabotManifestAnimation {
  if (family.rigContractVersion === 'humanoid-v1') {
    return {
      mode: 'shared-pack',
      rigProfile: family.rigProfile,
      manifestSchema: 'asset-studio.motion-pack/1',
      clipPackUri: '../motion-packs/mixamo-22/humanoid.clips.glb',
    };
  }
  return {
    mode: 'external-manifest',
    rigProfile: family.rigProfile,
    manifestSchema: 'paracritter-manifest/1',
    manifestUri: `./${family.rigProfile}.manifest.json`,
    clipPackUri: `./${family.rigProfile}.clips.glb`,
  };
}

export interface AssembleParabotOptions {
  exportMode?: 'merged' | 'split';
  jointRepresentation?: 'folded-into-owner' | 'explicit-entries' | 'hybrid';
  autoFillJoints?: boolean;
  includeStumps?: boolean;
  includeWeakpoints?: boolean;
  embedRecipeInManifest?: boolean;
  /**
   * Strip head/helmet/neck geometry & neck-socket joint hardware for first-person rigs while
   * preserving the full canonical skeleton and recording `eyeMidpoint` in manifest & extras.
   */
  headless?: boolean;
  animation?: ParabotManifestAnimation;
}

/** Returns true if a Parabot slot or owning bone belongs to the head/helmet/neck FPS strip zone. */
export function isHeadlessParabotPart(slotName: string, boneName?: string, socketName?: string | null): boolean {
  const s = slotName.toLowerCase();
  if (s === 'head' || s === 'neck' || /^head[_-]|^helmet|^visor|^neck[_-]/.test(s)) return true;
  if (socketName && /^(head|neck)($|[_-])/.test(socketName.toLowerCase())) return true;
  if (boneName) {
    const b = boneName.toLowerCase();
    if (b === 'mixamorig:head' || b === 'mixamorig:neck' || b === 'head' || b === 'head_tip' || b === 'neck') {
      return true;
    }
  }
  return false;
}

/**
 * Assembles a complete modular robot or exoskeleton bug (`ParabotModel`) from a `parabot-recipe/1`
 * and a `PartCatalog`.
 */
export async function assembleParabot(
  recipe: ParabotRecipe,
  catalog: PartCatalog,
  options: AssembleParabotOptions = {},
): Promise<ParabotModel> {
  if (recipe.schema !== 'parabot-recipe/1') {
    throw new Error(`Unsupported recipe schema "${String((recipe as { schema?: unknown }).schema)}"`);
  }
  const family = getFamilySpec(recipe.family);
  const palette = resolveMaterialPalette(recipe.family, recipe.finish);
  const lutBundle = buildPackedZoneLutMaterials(palette);

  const enabledSlots = new Set<string>();
  for (const [slotName, sel] of Object.entries(recipe.slots)) {
    if (sel && !sel.disabled) {
      if (!family.slots[slotName]) {
        throw new Error(`Recipe slot "${slotName}" does not exist in family "${recipe.family}"`);
      }
      enabledSlots.add(slotName);
    }
  }
  for (const [slotName, spec] of Object.entries(family.slots)) {
    if (spec.required && !enabledSlots.has(slotName)) {
      throw new Error(`Missing required slot "${slotName}" for family "${recipe.family}"`);
    }
  }

  const orderedSlots = topoSortSlots(family, enabledSlots);
  const placedSlots = new Map<string, PlacedSlot>();
  const globalSocketWorldPos = new Map<string, Vector3>();
  const globalSocketWorldQuat = new Map<string, Quaternion>();

  // 2. Place parts socket-to-socket in world space
  for (const slotName of orderedSlots) {
    const sel = recipe.slots[slotName];
    const slotSpec = family.slots[slotName];
    const part = catalog.getPart(sel.partId);
    if (!part) {
      throw new Error(`Recipe slot "${slotName}" references unknown catalog part "${sel.partId}"`);
    }

    const chunks = await catalog.extractPartChunks(sel.partId, family.domain);
    const parentSocketName = slotSpec.attachTo;
    let parentSlotName: string | null = null;
    let socketWorldPos = new Vector3(0, 0, 0);
    let socketWorldQuat = new Quaternion();

    if (parentSocketName !== null) {
      const famSock = family.sockets[parentSocketName];
      if (!famSock) {
        throw new Error(`Slot "${slotName}" attachTo socket "${parentSocketName}" is not declared in family "${recipe.family}"`);
      }
      parentSlotName = famSock.ownerSlot;
      const parentPos = globalSocketWorldPos.get(parentSocketName);
      const parentQuat = globalSocketWorldQuat.get(parentSocketName);
      if (!parentPos || !parentQuat) {
        for (const c of chunks) c.geometry.dispose();
        continue;
      }
      socketWorldPos = parentPos.clone();
      socketWorldQuat = parentQuat.clone();
    }

    const propScale = getSlotProportionScale(slotName, recipe);
    const slotScale = sel.scale ? new Vector3(sel.scale[0], sel.scale[1], sel.scale[2]) : new Vector3(1, 1, 1);
    const mountScale = part.mountTransform.scale
      ? new Vector3(part.mountTransform.scale[0], part.mountTransform.scale[1], part.mountTransform.scale[2])
      : new Vector3(1, 1, 1);
    const totalScale = new Vector3(
      propScale.x * slotScale.x * mountScale.x,
      propScale.y * slotScale.y * mountScale.y,
      propScale.z * slotScale.z * mountScale.z,
    );

    const mountRot = part.mountTransform.rotationDeg
      ? new Quaternion().setFromEuler(
          new Euler(
            part.mountTransform.rotationDeg[0] * DEG,
            part.mountTransform.rotationDeg[1] * DEG,
            part.mountTransform.rotationDeg[2] * DEG,
          ),
        )
      : new Quaternion();
    const worldQuat = socketWorldQuat.clone().multiply(mountRot).normalize();

    const mountOffsetLocal = new Vector3(
      part.mountTransform.position[0] * totalScale.x,
      part.mountTransform.position[1] * totalScale.y,
      part.mountTransform.position[2] * totalScale.z,
    ).applyQuaternion(socketWorldQuat);
    const mountWorldPos = socketWorldPos.clone().add(mountOffsetLocal);

    const worldMatrix = new Matrix4().compose(mountWorldPos, worldQuat, totalScale);

    for (const c of chunks) {
      c.geometry.applyMatrix4(worldMatrix);
      c.geometry.computeVertexNormals();
    }

    const childSocketWorldPos = new Map<string, Vector3>();
    const childSocketWorldQuat = new Map<string, Quaternion>();
    for (const [csName, csDef] of Object.entries(part.childSockets)) {
      const localP = new Vector3(
        csDef.position[0] * totalScale.x,
        csDef.position[1] * totalScale.y,
        csDef.position[2] * totalScale.z,
      ).applyQuaternion(worldQuat);
      const wp = mountWorldPos.clone().add(localP);
      const csRot = csDef.rotationDeg
        ? new Quaternion().setFromEuler(
            new Euler(csDef.rotationDeg[0] * DEG, csDef.rotationDeg[1] * DEG, csDef.rotationDeg[2] * DEG),
          )
        : new Quaternion();
      const wq = worldQuat.clone().multiply(csRot).normalize();
      childSocketWorldPos.set(csName, wp);
      childSocketWorldQuat.set(csName, wq);
      globalSocketWorldPos.set(csName, wp.clone());
      globalSocketWorldQuat.set(csName, wq.clone());
    }

    placedSlots.set(slotName, {
      slotName,
      catalogPartId: part.id,
      part,
      parentSlotName,
      parentSocketName,
      boneName: slotSpec.bone,
      mountWorldPos,
      worldQuat,
      scaleVec: totalScale,
      worldMatrix,
      chunks,
      childSocketWorldPos,
      childSocketWorldQuat,
      detachable: part.damage.detachable,
      jointStyleOverride: sel.jointStyle,
    });
  }

  // 3. Derive canonical bone world positions from definesBoneOrigin slots + passThroughBones
  const rawBoneWorldPos = new Map<string, Vector3>();
  for (const placed of placedSlots.values()) {
    const slotSpec = family.slots[placed.slotName];
    if (slotSpec.definesBoneOrigin) {
      const ownLocal = placed.part.owningBoneLocal
        ? new Vector3(placed.part.owningBoneLocal[0], placed.part.owningBoneLocal[1], placed.part.owningBoneLocal[2])
        : new Vector3(0, 0, 0);
      const bonePos = ownLocal.clone().applyMatrix4(placed.worldMatrix);
      rawBoneWorldPos.set(slotSpec.bone, bonePos);
    }
    if (placed.part.passThroughBones) {
      for (const [bName, bLocal] of Object.entries(placed.part.passThroughBones)) {
        const bp = new Vector3(bLocal[0], bLocal[1], bLocal[2]).applyMatrix4(placed.worldMatrix);
        rawBoneWorldPos.set(bName, bp);
      }
    }
  }

  // 4. Compute grounding Y offset (and Z recentering for creature-v1)
  let minVertY = Infinity;
  for (const placed of placedSlots.values()) {
    for (const c of placed.chunks) {
      const pos = c.geometry.getAttribute('position');
      for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i);
        if (y < minVertY) minVertY = y;
      }
    }
  }
  for (const bp of rawBoneWorldPos.values()) {
    if (bp.y < minVertY) minVertY = bp.y;
  }
  const shiftY = family.restPose.grounded && Number.isFinite(minVertY) ? -minVertY : 0;

  let shiftZ = 0;
  if (family.rigContractVersion === 'creature-v1') {
    let minFootZ = Infinity;
    let maxFootZ = -Infinity;
    for (const [bName, bp] of rawBoneWorldPos.entries()) {
      if (/_tip_[lr]$/.test(bName) || /_tarsus_[lr]$/.test(bName) || /foot_[lr]$/.test(bName)) {
        if (bp.z < minFootZ) minFootZ = bp.z;
        if (bp.z > maxFootZ) maxFootZ = bp.z;
      }
    }
    if (Number.isFinite(minFootZ) && Number.isFinite(maxFootZ)) {
      shiftZ = -0.5 * (minFootZ + maxFootZ);
    }
  }

  const globalShift = new Vector3(0, shiftY, shiftZ);
  const shiftMat = new Matrix4().makeTranslation(globalShift.x, globalShift.y, globalShift.z);

  for (const placed of placedSlots.values()) {
    placed.mountWorldPos.add(globalShift);
    placed.worldMatrix.premultiply(shiftMat);
    for (const c of placed.chunks) {
      c.geometry.applyMatrix4(shiftMat);
    }
    for (const wp of placed.childSocketWorldPos.values()) {
      wp.add(globalShift);
    }
  }
  for (const wp of globalSocketWorldPos.values()) {
    wp.add(globalShift);
  }
  for (const bp of rawBoneWorldPos.values()) {
    bp.add(globalShift);
  }

  // 5. Build canonical skeleton hierarchy with canonical rest orientations
  const root = new Group();
  root.name = sanitizeSnake(recipe.id || family.label);
  const bones: Bone[] = [];
  const boneByName = new Map<string, Bone>();
  const boneWorldPos = new Map<string, Vector3>();
  const boneWorldQuat = new Map<string, Quaternion>();
  const boneParentName = new Map<string, string | null>();
  const frameScale = recipe.frame.scale ?? 1.0;

  if (family.rigProfile === 'mixamo-22') {
    const canonicalByName = new Map(MIXAMO_22_BONE_SPECS.map((s) => [s.name, s]));
    for (const spec of MIXAMO_22_BONE_SPECS) {
      let wPos = rawBoneWorldPos.get(spec.name);
      if (!wPos) {
        if (spec.parent && boneWorldPos.has(spec.parent)) {
          const pSpec = canonicalByName.get(spec.parent)!;
          const rel = new Vector3(
            (spec.worldPos[0] - pSpec.worldPos[0]) * frameScale,
            (spec.worldPos[1] - pSpec.worldPos[1]) * frameScale,
            (spec.worldPos[2] - pSpec.worldPos[2]) * frameScale,
          );
          wPos = boneWorldPos.get(spec.parent)!.clone().add(rel);
        } else {
          wPos = new Vector3(spec.worldPos[0] * frameScale, spec.worldPos[1] * frameScale, spec.worldPos[2] * frameScale);
        }
      }
      const wQuat = buildMixamoBoneWorldQuat(spec.boneDir, spec.forwardHint);
      boneWorldPos.set(spec.name, wPos);
      boneWorldQuat.set(spec.name, wQuat);
      boneParentName.set(spec.name, spec.parent);
    }
  } else if (family.rigProfile === 'arachnid-v1') {
    interface CreatureBonePlan {
      name: string;
      parent: string | null;
      head: Vector3;
      tail: Vector3;
    }
    const plans: CreatureBonePlan[] = [];
    const pelvisPos = rawBoneWorldPos.get('pelvis') ?? new Vector3(0, 0.34, 0);
    const headPos = rawBoneWorldPos.get('head') ?? pelvisPos.clone().add(new Vector3(0, 0, 0.18));
    const headTipPos = rawBoneWorldPos.get('head_tip') ?? headPos.clone().add(new Vector3(0, -0.02, 0.16));
    const abdPos = rawBoneWorldPos.get('abdomen_01') ?? pelvisPos.clone().add(new Vector3(0, 0.01, -0.17));
    const abdTipPos = rawBoneWorldPos.get('abdomen_tip') ?? abdPos.clone().add(new Vector3(0, 0.02, -0.36));

    plans.push({ name: 'root', parent: null, head: new Vector3(0, 0, 0), tail: new Vector3(0, 0.1, 0) });
    plans.push({ name: 'pelvis', parent: 'root', head: pelvisPos, tail: headPos });
    plans.push({ name: 'head', parent: 'pelvis', head: headPos, tail: headTipPos });
    plans.push({ name: 'head_tip', parent: 'head', head: headTipPos, tail: headTipPos.clone().add(new Vector3(0, 0, 0.04)) });
    plans.push({ name: 'abdomen_01', parent: 'pelvis', head: abdPos, tail: abdTipPos });
    plans.push({ name: 'abdomen_tip', parent: 'abdomen_01', head: abdTipPos, tail: abdTipPos.clone().add(new Vector3(0, 0, -0.04)) });

    for (const [side, sx] of [['l', 1], ['r', -1]] as const) {
      const bName = `pedipalp_01_${side}`;
      const pPos = rawBoneWorldPos.get(bName);
      if (pPos) {
        plans.push({
          name: bName,
          parent: 'pelvis',
          head: pPos,
          tail: pPos.clone().add(new Vector3(sx * 0.05, -0.02, 0.2)),
        });
      }
    }

    const pairCount = family.legPairCount ?? 3;
    for (let p = 1; p <= pairCount; p++) {
      const pid = String(p).padStart(2, '0');
      for (const [side, sx] of [['l', 1], ['r', -1]] as const) {
        const coxaName = `leg_${pid}_coxa_${side}`;
        const femurName = `leg_${pid}_femur_${side}`;
        const tibiaName = `leg_${pid}_tibia_${side}`;
        const tarsusName = `leg_${pid}_tarsus_${side}`;
        const tipName = `leg_${pid}_tip_${side}`;

        const hipSock = globalSocketWorldPos.get(`leg_${pid}_hip_${side}`);
        const kneeSock = globalSocketWorldPos.get(`leg_${pid}_knee_${side}`);
        const ankleSock = globalSocketWorldPos.get(`leg_${pid}_ankle_${side}`);

        const coxa = rawBoneWorldPos.get(coxaName) ?? hipSock ?? pelvisPos.clone().add(new Vector3(sx * 0.14, -0.02, 0));
        const femur = rawBoneWorldPos.get(femurName) ?? coxa.clone().add(new Vector3(sx * 0.05, 0.04, 0));
        const tibia = rawBoneWorldPos.get(tibiaName) ?? kneeSock ?? femur.clone().add(new Vector3(sx * 0.14, 0.16, 0));
        const tarsus = rawBoneWorldPos.get(tarsusName) ?? ankleSock ?? tibia.clone().add(new Vector3(sx * 0.16, -0.3, 0));
        const tip = rawBoneWorldPos.get(tipName) ?? new Vector3(tarsus.x + sx * 0.06, 0, tarsus.z);

        plans.push({ name: coxaName, parent: 'pelvis', head: coxa, tail: femur });
        plans.push({ name: femurName, parent: coxaName, head: femur, tail: tibia });
        plans.push({ name: tibiaName, parent: femurName, head: tibia, tail: tarsus });
        plans.push({ name: tarsusName, parent: tibiaName, head: tarsus, tail: tip });
        plans.push({ name: tipName, parent: tarsusName, head: tip, tail: tip.clone().add(new Vector3(0, 0, 0.03)) });
      }
    }

    for (const plan of plans) {
      boneWorldPos.set(plan.name, plan.head.clone());
      boneWorldQuat.set(
        plan.name,
        plan.name === 'root' ? new Quaternion() : buildContractBoneWorldQuat(plan.head, plan.tail),
      );
      boneParentName.set(plan.name, plan.parent);
    }
  } else {
    const rootBoneName = family.rigContractVersion === 'creature-v1' ? 'root' : 'pelvis';
    boneWorldPos.set(rootBoneName, new Vector3(0, 0, 0));
    boneWorldQuat.set(rootBoneName, new Quaternion());
    boneParentName.set(rootBoneName, null);
    for (const slotName of orderedSlots) {
      const placed = placedSlots.get(slotName);
      if (!placed) continue;
      const spec = family.slots[slotName];
      if (!boneWorldPos.has(spec.bone)) {
        const pBone = placed.parentSlotName ? family.slots[placed.parentSlotName].bone : rootBoneName;
        const pos = rawBoneWorldPos.get(spec.bone) ?? placed.mountWorldPos.clone();
        boneWorldPos.set(spec.bone, pos);
        boneWorldQuat.set(spec.bone, new Quaternion());
        boneParentName.set(spec.bone, pBone === spec.bone ? rootBoneName : pBone);
      }
    }
  }

  for (const [bName, wPos] of boneWorldPos.entries()) {
    const b = new Bone();
    b.name = bName;
    const pName = boneParentName.get(bName) ?? null;
    const wQuat = boneWorldQuat.get(bName)!;
    if (pName && boneByName.has(pName)) {
      const pPos = boneWorldPos.get(pName)!;
      const pQuat = boneWorldQuat.get(pName)!;
      const invP = pQuat.clone().invert();
      b.position.copy(wPos).sub(pPos).applyQuaternion(invP);
      b.quaternion.copy(invP).multiply(wQuat).normalize();
      boneByName.get(pName)!.add(b);
    } else {
      b.position.copy(wPos);
      b.quaternion.copy(wQuat);
      root.add(b);
    }
    boneByName.set(bName, b);
    bones.push(b);
  }

  root.updateMatrixWorld(true);
  const skeleton = new Skeleton(bones);
  skeleton.calculateInverses();
  const boneIndexByName = new Map<string, number>();
  bones.forEach((b, i) => boneIndexByName.set(b.name, i));

  // 6. Build logical part records (slots + auto-filled 2-half joints + recessed stump caps)
  const includeStumps = options.includeStumps ?? true;
  const autoFillJoints = options.autoFillJoints ?? true;
  const jointRep = options.jointRepresentation ?? 'folded-into-owner';
  const records: LogicalPartBuildRecord[] = [];
  const slotToPartId = new Map<string, number>();

  const nextPartId = () => {
    const id = records.length;
    if (id >= 64) {
      throw new Error('Parabot exceeded maximum 64 logical partIds (uvec2 crowd bitmask limit)');
    }
    return id;
  };

  const headlessAssemble = Boolean(options.headless);

  // Compute rest-space `eyeMidpoint` BEFORE any headless stripping so the FPS camera tether
  // sits at the exact visor / eye height of the assembled helmet or head bone.
  const computeEyeMidpoint = (): Vec3 => {
    const placedHead = placedSlots.get('head');
    if (placedHead && placedHead.chunks.length > 0) {
      let optMinZ = Infinity;
      let optMaxZ = -Infinity;
      let optSumX = 0;
      let optSumY = 0;
      let optCount = 0;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const ch of placedHead.chunks) {
        const pos = ch.geometry.getAttribute('position');
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i);
          const y = pos.getY(i);
          const z = pos.getZ(i);
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
          if (ch.zone === 'emissiveOptics' || ch.bucket === 'emissive') {
            optSumX += x;
            optSumY += y;
            if (z < optMinZ) optMinZ = z;
            if (z > optMaxZ) optMaxZ = z;
            optCount++;
          }
        }
      }
      if (optCount > 0 && Number.isFinite(optMaxZ)) {
        return [
          round6(optSumX / optCount),
          round6(optSumY / optCount),
          round6(optMaxZ - 0.015 * frameScale),
        ];
      }
      if (Number.isFinite(minY) && Number.isFinite(maxY)) {
        return [
          round6(0.5 * (minX + maxX)),
          round6(minY + 0.56 * (maxY - minY)),
          round6(minZ + 0.72 * (maxZ - minZ)),
        ];
      }
    }
    const headBonePos = boneWorldPos.get('mixamorig:Head') ?? boneWorldPos.get('head');
    if (headBonePos) {
      return [
        round6(headBonePos.x),
        round6(headBonePos.y + 0.06 * frameScale),
        round6(headBonePos.z + 0.08 * frameScale),
      ];
    }
    return [0, round6(1.62 * frameScale), round6(0.08 * frameScale)];
  };

  const eyeMidpoint = computeEyeMidpoint();
  const shoulderLPos = boneWorldPos.get('mixamorig:LeftArm') ?? boneWorldPos.get('mixamorig:LeftShoulder');
  const shoulderRPos = boneWorldPos.get('mixamorig:RightArm') ?? boneWorldPos.get('mixamorig:RightShoulder');
  const handLPos = boneWorldPos.get('mixamorig:LeftHand');
  const handRPos = boneWorldPos.get('mixamorig:RightHand');

  for (const slotName of orderedSlots) {
    const placed = placedSlots.get(slotName);
    if (!placed) continue;
    const slotSpec = family.slots[slotName];
    if (headlessAssemble && isHeadlessParabotPart(slotName, placed.boneName, placed.parentSocketName)) {
      for (const ch of placed.chunks) ch.geometry.dispose();
      continue;
    }
    const partId = nextPartId();
    slotToPartId.set(slotName, partId);

    const parentPartId = placed.parentSlotName ? (slotToPartId.get(placed.parentSlotName) ?? null) : null;
    const kind: ParabotManifestPart['kind'] =
      slotSpec.role === 'armor'
        ? 'armor'
        : slotSpec.role === 'weapon' || placed.part.damage.roleTag === 'weapon'
          ? 'weapon'
          : 'structural';

    const rec: LogicalPartBuildRecord = {
      partId,
      catalogPartId: placed.catalogPartId,
      slot: slotName,
      name: makeManifestPartName(kind, slotName),
      kind,
      bone: placed.boneName,
      parentSocket: placed.parentSocketName,
      parentPartId,
      roleTag: placed.part.damage.roleTag,
      armorTier: placed.part.damage.armorTier,
      detachable: placed.detachable,
      initialVisible: true,
      hpRatio: placed.part.damage.hpRatio,
      cascadeChildren: placed.part.damage.cascadeChildren,
      debrisMode: placed.part.damage.debrisMode,
      revealStumpPartId: null,
      massKg: Math.max(0.1, placed.part.damage.massKg ?? 2.0),
      vfxTag: placed.part.damage.vfxTag,
      sfxTag: placed.part.damage.sfxTag,
      authoredCollider: placed.part.collider,
      authoredPivotLocal: placed.part.damage.debrisPivotLocal,
      scaleVec: placed.scaleVec,
      partWorldQuat: placed.worldQuat,
      foldedProximalSockets: [],
      contributions: [],
    };

    for (const chunk of placed.chunks) {
      const meshName =
        chunk.bucket === 'opaque'
          ? 'parabot_opaque'
          : chunk.bucket === 'emissive'
            ? 'parabot_emissive'
            : sanitizeSnake(`custom_${chunk.customMaterialKey ?? partId}`);
      rec.contributions.push({
        partId,
        boneName: placed.boneName,
        bucket: chunk.bucket,
        meshName,
        zone: chunk.zone,
        customMaterial: chunk.customMaterial,
        customMaterialKey: chunk.customMaterialKey,
        geometry: chunk.geometry,
      });
    }

    records.push(rec);
  }

  // Second pass: two-half rigid overlapping joints + recessed non-gore stump caps
  const slotRecordsSnapshot = [...records];
  for (const childRec of slotRecordsSnapshot) {
    const placed = placedSlots.get(childRec.slot);
    if (!placed || !placed.parentSocketName || !placed.parentSlotName) continue;
    const parentPlaced = placedSlots.get(placed.parentSlotName);
    const parentPartId = slotToPartId.get(placed.parentSlotName);
    if (!parentPlaced || parentPartId === undefined) continue;
    const parentRec = records[parentPartId];

    const socketName = placed.parentSocketName;
    const socketPos = globalSocketWorldPos.get(socketName);
    if (!socketPos) continue;

    const childBounds = new Vector3();
    let vc = 0;
    for (const c of childRec.contributions) {
      const p = c.geometry.getAttribute('position');
      for (let i = 0; i < p.count; i++) {
        childBounds.x += p.getX(i);
        childBounds.y += p.getY(i);
        childBounds.z += p.getZ(i);
        vc++;
      }
    }
    if (vc > 0) childBounds.divideScalar(vc);
    const outwardAxis = childBounds.clone().sub(socketPos);
    if (outwardAxis.lengthSq() < 1e-6) outwardAxis.set(0, 1, 0);
    else outwardAxis.normalize();

    const famSock = family.sockets[socketName];
    const partSockDef = parentPlaced.part.childSockets[socketName];
    const jointStyle: ParabotJointStyleId | undefined =
      placed.jointStyleOverride ??
      recipe.joints.overrides?.[socketName] ??
      partSockDef?.jointStyle ??
      famSock?.defaultJointStyle ??
      recipe.joints.defaultStyle;
    const jointRadiusM =
      (partSockDef?.jointRadiusM ?? (jointStyle ? getJointStyleSpec(jointStyle).defaultRadiusM : 0.045)) * frameScale;

    if (autoFillJoints && jointStyle && famSock && famSock.role !== 'armor') {
      const twoHalf = buildTwoHalfJointGeometry(jointStyle, jointRadiusM, outwardAxis);
      const sockShift = new Matrix4().makeTranslation(socketPos.x, socketPos.y, socketPos.z);

      const emitHalf = (
        halfChunks: typeof twoHalf.proximal,
        targetPartId: number,
        targetRec: LogicalPartBuildRecord,
        boneName: string,
      ) => {
        for (const hc of halfChunks) {
          hc.geometry.applyMatrix4(sockShift);
          const bucket: ParabotMaterialBucket =
            hc.zone === 'emissiveOptics' || hc.zone === 'emissiveAccents' ? 'emissive' : 'opaque';
          targetRec.contributions.push({
            partId: targetPartId,
            boneName,
            bucket,
            meshName: bucket === 'emissive' ? 'parabot_emissive' : 'parabot_opaque',
            zone: hc.zone,
            geometry: hc.geometry,
          });
        }
      };

      const splitProximalForHeadless =
        isHeadlessParabotPart(childRec.slot, childRec.bone, socketName) &&
        !isHeadlessParabotPart(parentRec.slot, parentRec.bone, parentRec.parentSocket);

      const emitExplicitProximal = () => {
        const proxId = nextPartId();
        const proxRec: LogicalPartBuildRecord = {
          partId: proxId,
          slot: `${socketName}_joint_prox`,
          name: makeManifestPartName('joint_proximal', `${socketName}_prox`),
          kind: 'joint_proximal',
          bone: parentRec.bone,
          parentSocket: socketName,
          parentPartId: parentRec.partId,
          roleTag: parentRec.roleTag,
          armorTier: parentRec.armorTier,
          detachable: false,
          initialVisible: true,
          hpRatio: 0,
          cascadeChildren: false,
          debrisMode: 'whole-subtree',
          revealStumpPartId: null,
          massKg: 0.4,
          foldedProximalSockets: [],
          contributions: [],
        };
        emitHalf(twoHalf.proximal, proxId, proxRec, parentRec.bone);
        records.push(proxRec);
      };

      if (jointRep === 'folded-into-owner') {
        if (splitProximalForHeadless) {
          // Keep the chassis-side head/neck collar on its own logical partId so runtime
          // firstPerson.headVisMask and export-time headless stripping remove it cleanly
          // without affecting the chassis or leaving neck in chassis.foldedJoints.
          emitExplicitProximal();
        } else {
          emitHalf(twoHalf.proximal, parentRec.partId, parentRec, parentRec.bone);
          parentRec.foldedProximalSockets.push(socketName);
        }
        emitHalf(twoHalf.distal, childRec.partId, childRec, childRec.bone);
        childRec.foldedDistalSocket = socketName;
      } else {
        emitExplicitProximal();

        const distId = nextPartId();
        const distRec: LogicalPartBuildRecord = {
          partId: distId,
          slot: `${socketName}_joint_dist`,
          name: makeManifestPartName('joint_distal', `${socketName}_dist`),
          kind: 'joint_distal',
          bone: childRec.bone,
          parentSocket: socketName,
          parentPartId: childRec.partId,
          roleTag: childRec.roleTag,
          armorTier: childRec.armorTier,
          detachable: false,
          initialVisible: true,
          hpRatio: 0,
          cascadeChildren: false,
          debrisMode: 'whole-subtree',
          revealStumpPartId: null,
          massKg: 0.4,
          foldedProximalSockets: [],
          contributions: [],
        };
        emitHalf(twoHalf.distal, distId, distRec, childRec.bone);
        records.push(distRec);
      }
    }

    if (includeStumps && childRec.detachable && placed.part.damage.stumpCap) {
      const sc = placed.part.damage.stumpCap;
      const stumpPartId = nextPartId();
      const stumpChunks = buildStumpCapGeometry(sc.style, jointRadiusM, sc.recessedDepthM * frameScale, outwardAxis);
      const sockShift = new Matrix4().makeTranslation(socketPos.x, socketPos.y, socketPos.z);

      const stumpRec: LogicalPartBuildRecord = {
        partId: stumpPartId,
        slot: `${socketName}_stump`,
        name: makeManifestPartName('stump', socketName),
        kind: 'stump',
        bone: parentRec.bone,
        parentSocket: socketName,
        parentPartId: parentRec.partId,
        roleTag: parentRec.roleTag,
        armorTier: parentRec.armorTier,
        detachable: false,
        initialVisible: false,
        hpRatio: 0,
        cascadeChildren: false,
        debrisMode: 'whole-subtree',
        revealStumpPartId: null,
        massKg: 0.25,
        foldedProximalSockets: [],
        contributions: [],
      };

      for (const scChunk of stumpChunks) {
        scChunk.geometry.applyMatrix4(sockShift);
        const bucket: ParabotMaterialBucket =
          scChunk.zone === 'emissiveOptics' || scChunk.zone === 'emissiveAccents' ? 'emissive' : 'opaque';
        stumpRec.contributions.push({
          partId: stumpPartId,
          boneName: parentRec.bone,
          bucket,
          meshName: bucket === 'emissive' ? 'parabot_emissive' : 'parabot_opaque',
          zone: scChunk.zone,
          geometry: scChunk.geometry,
        });
      }

      childRec.revealStumpPartId = stumpPartId;
      records.push(stumpRec);
    }
  }

  // 7. Compute cascadePartIds
  const childrenByPartId = new Map<number, number[]>();
  for (const r of records) {
    if (r.parentPartId !== null) {
      const arr = childrenByPartId.get(r.parentPartId) ?? [];
      arr.push(r.partId);
      childrenByPartId.set(r.parentPartId, arr);
    }
  }

  const collectDescendants = (partId: number): number[] => {
    const out: number[] = [];
    const stack = [...(childrenByPartId.get(partId) ?? [])];
    while (stack.length > 0) {
      const cid = stack.shift()!;
      out.push(cid);
      const grand = childrenByPartId.get(cid);
      if (grand) stack.push(...grand);
    }
    return out.sort((a, b) => a - b);
  };

  // 8. Pack merged crowd-fast buckets + split per-part meshes
  const buckets = new Map<string, BucketVertexData>();
  const ensureBucket = (contrib: GeometryContribution): BucketVertexData => {
    let b = buckets.get(contrib.meshName);
    if (!b) {
      if (contrib.bucket === 'opaque') {
        b = createBucketData('parabot_opaque', 'opaque', lutBundle.opaqueMaterial);
      } else if (contrib.bucket === 'emissive') {
        b = createBucketData('parabot_emissive', 'emissive', lutBundle.emissiveMaterial);
      } else {
        b = createBucketData(contrib.meshName, 'custom', contrib.customMaterial ?? lutBundle.opaqueMaterial);
      }
      buckets.set(contrib.meshName, b);
    }
    return b;
  };

  for (const rec of records) {
    const bIdx = boneIndexByName.get(rec.bone) ?? 0;
    for (const contrib of rec.contributions) {
      const bData = ensureBucket(contrib);
      appendContributionToBucket(bData, contrib, bIdx, palette.wear);
    }
  }

  const orderedBucketKeys = Array.from(buckets.keys()).sort((a, b) => {
    if (a === 'parabot_opaque') return -1;
    if (b === 'parabot_opaque') return 1;
    if (a === 'parabot_emissive') return -1;
    if (b === 'parabot_emissive') return 1;
    return a.localeCompare(b);
  });

  const skinnedMeshes: SkinnedMesh[] = [];
  const bucketDataByMeshName = new Map<string, BucketVertexData>();
  const crowdMeshes: ParabotManifestCrowdMesh[] = [];
  const allMaterials: Material[] = [lutBundle.opaqueMaterial, lutBundle.emissiveMaterial];

  for (const key of orderedBucketKeys) {
    const bData = buckets.get(key)!;
    if (bData.positions.length === 0) continue;
    bucketDataByMeshName.set(bData.meshName, bData);
    const sm = buildSkinnedMeshFromBucket(bData, skeleton);
    sm.userData.__parabotMergedMeta = {
      bucket: bData.bucket,
      zones: Array.from(bData.zones).sort(),
      partSlices: Array.from(bData.partSlices.entries()),
      indexCount: bData.indices.length,
    };
    root.add(sm);
    skinnedMeshes.push(sm);
    if (!allMaterials.includes(bData.material)) {
      allMaterials.push(bData.material);
    }
    crowdMeshes.push({
      meshName: bData.meshName,
      materialBucket: bData.bucket,
      primitiveCount: 1,
      vertexCount: bData.positions.length / 3,
      indexCount: bData.indices.length,
      zones: Array.from(bData.zones).sort(),
    });
  }

  const splitMeshes: SkinnedMesh[] = [];
  for (const rec of records) {
    if (rec.contributions.length === 0) continue;
    // Group contributions per distinct material bucket/custom material so multi-bucket parts
    // (e.g. opaque housing + emissive plasma coils) preserve every material cleanly in split export!
    const grouped = new Map<
      string,
      { bucket: ParabotMaterialBucket; mat: Material; contribs: GeometryContribution[] }
    >();
    for (const c of rec.contributions) {
      const key =
        c.bucket === 'custom'
          ? `custom_${sanitizeSnake(c.customMaterialKey ?? String(rec.partId))}`
          : c.bucket;
      let g = grouped.get(key);
      if (!g) {
        const mat =
          c.bucket === 'emissive'
            ? lutBundle.emissiveMaterial
            : c.bucket === 'custom' && c.customMaterial
              ? c.customMaterial
              : lutBundle.opaqueMaterial;
        g = { bucket: c.bucket, mat, contribs: [] };
        grouped.set(key, g);
      }
      g.contribs.push(c);
    }

    const bIdx = boneIndexByName.get(rec.bone) ?? 0;
    const multiBucket = grouped.size > 1;
    const orderedKeys = Array.from(grouped.keys()).sort((a, b) => {
      if (a === 'opaque') return -1;
      if (b === 'opaque') return 1;
      if (a === 'emissive') return -1;
      if (b === 'emissive') return 1;
      return a.localeCompare(b);
    });
    for (const key of orderedKeys) {
      const grp = grouped.get(key)!;
      const splitName = multiBucket ? `${rec.name}_${key}` : rec.name;
      const splitBucket = createBucketData(splitName, grp.bucket, grp.mat);
      for (const c of grp.contribs) {
        appendContributionToBucket(splitBucket, c, bIdx, palette.wear);
      }
      const sm = buildSkinnedMeshFromBucket(splitBucket, skeleton);
      sm.userData.__parabotSplitMeta = {
        partId: rec.partId,
        bucket: grp.bucket,
        zones: Array.from(splitBucket.zones).sort(),
      };
      sm.visible = rec.initialVisible;
      splitMeshes.push(sm);
    }
  }

  // 9. Build manifest sockets (with worldPosition + exact canonical bone-local localOffset)
  const manifestSockets: ParabotManifest['sockets'] = {};
  for (const [sockName, famSock] of Object.entries(family.sockets)) {
    const wPos = globalSocketWorldPos.get(sockName);
    if (!wPos) continue;
    const ownerSlotSpec = family.slots[famSock.ownerSlot];
    const ownerBone = ownerSlotSpec?.bone ?? bones[0].name;
    const bPos = boneWorldPos.get(ownerBone) ?? new Vector3();
    const bQuat = boneWorldQuat.get(ownerBone) ?? new Quaternion();
    const invBQuat = bQuat.clone().invert();
    const localOffset = wPos.clone().sub(bPos).applyQuaternion(invBQuat);

    const ownerPlaced = placedSlots.get(famSock.ownerSlot);
    const partSockDef = ownerPlaced?.part.childSockets[sockName];
    const resolvedStyle =
      recipe.joints.overrides?.[sockName] ?? partSockDef?.jointStyle ?? famSock.defaultJointStyle;

    manifestSockets[sockName] = {
      parentSocket: famSock.parentSocket,
      ownerSlot: famSock.ownerSlot,
      bone: ownerBone,
      worldPosition: toVec3(wPos),
      localOffset: toVec3(localOffset),
      ...(resolvedStyle ? { jointStyle: resolvedStyle } : {}),
      role: famSock.role,
    };
  }

  // 10. Compute bone-local colliders, debrisPivotLocal, initialVisMask, weakpoints, and roleSummary
  const initialVisMask: [number, number] = [0, 0];
  const manifestParts: ParabotManifestPart[] = [];

  for (const rec of records) {
    setBit64(initialVisMask, rec.partId, rec.initialVisible);

    const bPos = boneWorldPos.get(rec.bone) ?? new Vector3();
    const bQuat = boneWorldQuat.get(rec.bone) ?? new Quaternion();
    const invBQuat = bQuat.clone().invert();

    const minBL = new Vector3(Infinity, Infinity, Infinity);
    const maxBL = new Vector3(-Infinity, -Infinity, -Infinity);
    const tmpV = new Vector3();
    for (const c of rec.contributions) {
      const pos = c.geometry.getAttribute('position');
      for (let i = 0; i < pos.count; i++) {
        tmpV.set(pos.getX(i), pos.getY(i), pos.getZ(i)).sub(bPos).applyQuaternion(invBQuat);
        minBL.min(tmpV);
        maxBL.max(tmpV);
      }
    }

    // Exact non-uniform linear map transforming owning bone-local offsets/axes through the
    // part's local scale frame: L = R_bone^T * R_part * diag(scaleVec) * R_part^T * R_bone
    const scaleVec = rec.scaleVec ?? new Vector3(1, 1, 1);
    const partQuat = rec.partWorldQuat ?? new Quaternion();
    const invPartQuat = partQuat.clone().invert();
    const scaleBoneLocalVec = (v: Vec3): Vec3 => {
      const vec = new Vector3(v[0], v[1], v[2])
        .applyQuaternion(bQuat)
        .applyQuaternion(invPartQuat)
        .multiply(scaleVec)
        .applyQuaternion(partQuat)
        .applyQuaternion(invBQuat);
      return toVec3(vec);
    };

    let collider: ParabotCollider;
    if (rec.authoredCollider) {
      // Authored collider in parabot-part/1 is already in owning bone-local space — honor shape & non-uniform scale!
      const ac = rec.authoredCollider;
      const colRotQ = ac.rotationDeg
        ? new Quaternion().setFromEuler(
            new Euler(ac.rotationDeg[0] * DEG, ac.rotationDeg[1] * DEG, ac.rotationDeg[2] * DEG, 'XYZ'),
          )
        : new Quaternion();
      const invColRotQ = colRotQ.clone().invert();
      const transformBoneDir = (v: Vector3): Vector3 =>
        v
          .clone()
          .applyQuaternion(bQuat)
          .applyQuaternion(invPartQuat)
          .multiply(scaleVec)
          .applyQuaternion(partQuat)
          .applyQuaternion(invBQuat);

      if (ac.shape === 'box' && ac.halfExtents) {
        const [hx, hy, hz] = ac.halfExtents;
        const e0 = transformBoneDir(new Vector3(hx, 0, 0).applyQuaternion(colRotQ));
        const e1 = transformBoneDir(new Vector3(0, hy, 0).applyQuaternion(colRotQ));
        const e2 = transformBoneDir(new Vector3(0, 0, hz).applyQuaternion(colRotQ));
        const l0 = e0.length();
        const l1 = e1.length();
        const l2 = e2.length();
        const isOrthogonal =
          Math.abs(e0.dot(e1)) <= 1e-5 * l0 * l1 &&
          Math.abs(e0.dot(e2)) <= 1e-5 * l0 * l2 &&
          Math.abs(e1.dot(e2)) <= 1e-5 * l1 * l2;

        if (isOrthogonal) {
          // Zero oblique shear: retain authored orientation & exact scaled half-extents
          collider = {
            shape: 'box',
            center: scaleBoneLocalVec(ac.center),
            halfExtents: [
              round6(Math.max(0.004, l0)),
              round6(Math.max(0.004, l1)),
              round6(Math.max(0.004, l2)),
            ],
            ...(ac.rotationDeg ? { rotationDeg: [...ac.rotationDeg] as Vec3 } : {}),
          };
        } else {
          // Oblique shear on a rotated box: transform all 8 corners and choose the tighter enclosing OBB/AABB
          // so 100% of the transformed hitbox is contained with zero clipping.
          let aaX = 0, aaY = 0, aaZ = 0;
          let rotX = 0, rotY = 0, rotZ = 0;
          for (const sx of [-1, 1]) {
            for (const sy of [-1, 1]) {
              for (const sz of [-1, 1]) {
                const c = new Vector3()
                  .addScaledVector(e0, sx)
                  .addScaledVector(e1, sy)
                  .addScaledVector(e2, sz);
                aaX = Math.max(aaX, Math.abs(c.x));
                aaY = Math.max(aaY, Math.abs(c.y));
                aaZ = Math.max(aaZ, Math.abs(c.z));
                const cr = c.clone().applyQuaternion(invColRotQ);
                rotX = Math.max(rotX, Math.abs(cr.x));
                rotY = Math.max(rotY, Math.abs(cr.y));
                rotZ = Math.max(rotZ, Math.abs(cr.z));
              }
            }
          }
          const volAA = aaX * aaY * aaZ;
          const volRot = rotX * rotY * rotZ;
          if (ac.rotationDeg && volRot <= volAA) {
            collider = {
              shape: 'box',
              center: scaleBoneLocalVec(ac.center),
              halfExtents: [
                round6(Math.max(0.004, rotX)),
                round6(Math.max(0.004, rotY)),
                round6(Math.max(0.004, rotZ)),
              ],
              rotationDeg: [...ac.rotationDeg] as Vec3,
            };
          } else {
            collider = {
              shape: 'box',
              center: scaleBoneLocalVec(ac.center),
              halfExtents: [
                round6(Math.max(0.004, aaX)),
                round6(Math.max(0.004, aaY)),
                round6(Math.max(0.004, aaZ)),
              ],
            };
          }
        }
      } else if (ac.shape === 'capsule') {
        const ax = ac.axis ?? 'y';
        const baseAxis = ax === 'x' ? new Vector3(1, 0, 0) : ax === 'z' ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
        const origAxisDir = baseAxis.clone().applyQuaternion(colRotQ).normalize();
        const scaledAxisVec = transformBoneDir(origAxisDir);
        const sLong = Math.max(1e-4, scaledAxisVec.length());
        const newAxisDir = scaledAxisVec.clone().divideScalar(sLong);
        const tilted = Math.abs(newAxisDir.dot(origAxisDir)) < 1 - 1e-5;
        const rOrig = ac.radius ?? 0.04;
        const hOrig = ac.height ?? 0.1;
        const halfCyl = Math.max(0, hOrig * 0.5 - rOrig);
        // Exact operator norm (max singular value) of L = Q^T * diag(scaleVec) * Q is always max(|sx|,|sy|,|sz|)
        const sigmaMax = Math.max(Math.abs(scaleVec.x), Math.abs(scaleVec.y), Math.abs(scaleVec.z));

        if (!tilted) {
          // Exact 2x2 largest singular value of L restricted to the plane perpendicular to origAxisDir
          // (100% invariant to rolling the capsule around its axis!)
          const ref = Math.abs(origAxisDir.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
          const p1 = new Vector3().crossVectors(origAxisDir, ref).normalize();
          const p2 = new Vector3().crossVectors(origAxisDir, p1).normalize();
          const aVec = transformBoneDir(p1);
          const bVec = transformBoneDir(p2);
          const m00 = aVec.dot(aVec);
          const m11 = bVec.dot(bVec);
          const m01 = aVec.dot(bVec);
          const disc = Math.sqrt((m00 - m11) * (m00 - m11) + 4 * m01 * m01);
          const sPerp = Math.sqrt(Math.max(1e-8, 0.5 * (m00 + m11 + disc)));

          const rScaled = rOrig * sPerp;
          const hScaled =
            sLong > sPerp ? hOrig * sLong : 2 * (halfCyl * sLong + rScaled);

          collider = {
            shape: 'capsule',
            center: scaleBoneLocalVec(ac.center),
            radius: round6(Math.max(0.004, rScaled)),
            height: round6(Math.max(2 * rScaled, hScaled)),
            ...(ac.axis ? { axis: ac.axis } : {}),
            ...(ac.rotationDeg ? { rotationDeg: [...ac.rotationDeg] as Vec3 } : {}),
          };
        } else {
          // Re-align capsule orientation to the sheared axis and use exact operator norm sigmaMax for radius
          // so every point t*(L*u) + L*w is within rOrig*sigmaMax of the transformed spine segment.
          const rScaled = rOrig * sigmaMax;
          const hScaled = 2 * (halfCyl * sLong + rScaled);
          const newQ = new Quaternion().setFromUnitVectors(baseAxis, newAxisDir);
          const newE = new Euler().setFromQuaternion(newQ, 'XYZ');
          collider = {
            shape: 'capsule',
            center: scaleBoneLocalVec(ac.center),
            radius: round6(Math.max(0.004, rScaled)),
            height: round6(Math.max(2 * rScaled, hScaled)),
            ...(ac.axis ? { axis: ac.axis } : {}),
            rotationDeg: [
              round6(newE.x / DEG),
              round6(newE.y / DEG),
              round6(newE.z / DEG),
            ],
          };
        }
      } else {
        // sphere: exact operator norm (max singular value) of L = Q^T * diag(scaleVec) * Q
        const sigmaMax = Math.max(Math.abs(scaleVec.x), Math.abs(scaleVec.y), Math.abs(scaleVec.z));
        collider = {
          shape: 'sphere',
          center: scaleBoneLocalVec(ac.center),
          radius: round6(Math.max(0.004, (ac.radius ?? 0.05) * sigmaMax)),
          ...(ac.rotationDeg ? { rotationDeg: [...ac.rotationDeg] as Vec3 } : {}),
        };
      }
    } else {
      const centerBL = Number.isFinite(minBL.x)
        ? new Vector3().addVectors(minBL, maxBL).multiplyScalar(0.5)
        : new Vector3(0, 0, 0);
      const halfBL = Number.isFinite(minBL.x)
        ? new Vector3().subVectors(maxBL, minBL).multiplyScalar(0.5).max(new Vector3(0.008, 0.008, 0.008))
        : new Vector3(0.02, 0.02, 0.02);

      collider = {
        shape: 'box',
        center: toVec3(centerBL),
        halfExtents: toVec3(halfBL),
      };
    }

    // Authored debrisPivotLocal is in owning bone-local space — transform through exact bone-local scale map!
    const debrisPivotLocal: Vec3 = rec.authoredPivotLocal
      ? scaleBoneLocalVec(rec.authoredPivotLocal)
      : [...collider.center];

    const slices: ParabotManifestSlice[] = [];
    for (const key of orderedBucketKeys) {
      const bData = buckets.get(key)!;
      const sl = bData.partSlices.get(rec.partId);
      if (sl) slices.push({ ...sl });
    }

    const cascadePartIds = rec.cascadeChildren ? collectDescendants(rec.partId) : [];
    const damageBlock: ParabotManifestPartDamage | undefined =
      rec.kind === 'stump' || rec.kind === 'joint_proximal' || rec.kind === 'joint_distal'
        ? undefined
        : {
            detachable: rec.detachable,
            roleTag: rec.roleTag,
            armorTier: rec.armorTier,
            hpRatio: rec.hpRatio,
            cascadeChildren: rec.cascadeChildren,
            cascadePartIds,
            ...(rec.revealStumpPartId !== null ? { revealStumpPartId: rec.revealStumpPartId } : {}),
            debrisMode: rec.debrisMode,
            ...(rec.vfxTag ? { vfxTag: rec.vfxTag } : {}),
            ...(rec.sfxTag ? { sfxTag: rec.sfxTag } : {}),
          };

    const foldedJoints =
      rec.foldedProximalSockets.length > 0 || rec.foldedDistalSocket
        ? {
            ...(rec.foldedProximalSockets.length > 0 ? { proximalSockets: rec.foldedProximalSockets } : {}),
            ...(rec.foldedDistalSocket ? { distalSocket: rec.foldedDistalSocket } : {}),
          }
        : undefined;

    manifestParts.push({
      partId: rec.partId,
      name: rec.name,
      ...(rec.catalogPartId ? { catalogPartId: rec.catalogPartId } : {}),
      slot: rec.slot,
      socket: rec.parentSocket,
      bone: rec.bone,
      kind: rec.kind,
      slices,
      initialVisible: rec.initialVisible,
      ...(foldedJoints ? { foldedJoints } : {}),
      collider,
      debrisPivotLocal,
      massKg: rec.massKg,
      ...(damageBlock ? { damage: damageBlock } : {}),
    });
  }

  // Weakpoints (only emit weakpoints that have at least one active protecting armor part!)
  const manifestWeakpoints: ParabotManifestWeakpoint[] = [];
  if (options.includeWeakpoints !== false) {
    for (const placed of placedSlots.values()) {
      const wp = placed.part.damage.exposeWeakpoint;
      if (!wp) continue;
      const ownerPartId = slotToPartId.get(placed.slotName);
      if (ownerPartId === undefined) continue;
      const ownerRec = records[ownerPartId];
      const bPos = boneWorldPos.get(ownerRec.bone) ?? new Vector3();
      const bQuat = boneWorldQuat.get(ownerRec.bone) ?? new Quaternion();
      const invBQuat = bQuat.clone().invert();

      const protectedByPartIds: number[] = [];
      for (const mp of manifestParts) {
        if (mp.damage?.detachable && mp.socket && wp.protectedBySockets.includes(mp.socket)) {
          protectedByPartIds.push(mp.partId);
          mp.damage.exposeWeakpointIds = [...(mp.damage.exposeWeakpointIds ?? []), wp.id];
        }
      }
      if (protectedByPartIds.length === 0) continue;

      const wpLocalInPart = wp.localPosition
        ? new Vector3(wp.localPosition[0], wp.localPosition[1], wp.localPosition[2])
        : new Vector3(0, 0, 0);
      const ownLocal = placed.part.owningBoneLocal
        ? new Vector3(placed.part.owningBoneLocal[0], placed.part.owningBoneLocal[1], placed.part.owningBoneLocal[2])
        : new Vector3(0, 0, 0);
      const wpWorld = ownLocal.clone().add(wpLocalInPart).applyMatrix4(placed.worldMatrix);
      const wpBoneLocal = wpWorld.sub(bPos).applyQuaternion(invBQuat);

      const radius = (wp.collider?.radius ?? 0.06) * frameScale;
      const wpCollider: ParabotCollider =
        wp.collider?.shape === 'box' && wp.collider.halfExtents
          ? {
              shape: 'box',
              center: toVec3(wpBoneLocal),
              halfExtents: [
                round6(wp.collider.halfExtents[0] * frameScale),
                round6(wp.collider.halfExtents[1] * frameScale),
                round6(wp.collider.halfExtents[2] * frameScale),
              ],
            }
          : {
              shape: 'sphere',
              center: toVec3(wpBoneLocal),
              radius: round6(Math.max(0.015, radius)),
            };

      manifestWeakpoints.push({
        id: wp.id,
        partId: ownerPartId,
        bone: ownerRec.bone,
        protectedByPartIds,
        damageMultiplier: wp.damageMultiplier,
        collider: wpCollider,
        ...(wp.vfxTag ? { vfxTag: wp.vfxTag } : {}),
      });
    }
  }

  const roleSummary: ParabotManifest['roleSummary'] = {
    mobilityPartIds: [],
    weaponPartIds: [],
    sensorPartIds: [],
    armorPartIds: [],
    coreWeakpointIds: manifestWeakpoints.map((w) => w.id),
  };
  for (const mp of manifestParts) {
    const rt = mp.damage?.roleTag;
    if (!rt) continue;
    if (rt === 'mobility') roleSummary.mobilityPartIds.push(mp.partId);
    else if (rt === 'weapon') roleSummary.weaponPartIds.push(mp.partId);
    else if (rt === 'sensor') roleSummary.sensorPartIds.push(mp.partId);
    else if (rt === 'armor') roleSummary.armorPartIds.push(mp.partId);
  }

  const headPartIds: number[] = [];
  const headVisMask: [number, number] = [0, 0];
  for (const mp of manifestParts) {
    if (isHeadlessParabotPart(mp.slot, mp.bone, mp.socket)) {
      headPartIds.push(mp.partId);
      setBit64(headVisMask, mp.partId, true);
    }
  }

  const exportMode = options.exportMode ?? 'merged';
  const manifest: ParabotManifest = {
    schema: 'parabot-manifest/1',
    contractVersion: 'parabot-v1',
    id: recipe.id,
    family: recipe.family,
    domain: family.domain,
    rigProfile: family.rigProfile,
    rigContractVersion: family.rigContractVersion,
    exportMode,
    ...(headlessAssemble ? { headless: true } : {}),
    eyeMidpoint,
    firstPerson: {
      eyeMidpoint,
      headPartIds,
      headVisMask,
      ...(shoulderLPos ? { shoulderLRest: toVec3(shoulderLPos) } : {}),
      ...(shoulderRPos ? { shoulderRRest: toVec3(shoulderRPos) } : {}),
      ...(handLPos ? { handLRest: toVec3(handLPos) } : {}),
      ...(handRPos ? { handRRest: toVec3(handRPos) } : {}),
    },
    axes: {
      up: '+Y',
      forward: '+Z',
      left: '+X',
      units: 'meters',
    },
    crowd: {
      partIdAttribute: '_PARABOT_PART_ID',
      maxParts: 64,
      partCount: manifestParts.length,
      drawCallCount: crowdMeshes.reduce((acc, m) => acc + m.primitiveCount, 0),
      materialConsolidation: 'packed-zone-lut',
      jointRepresentation: jointRep,
      initialVisMask: [initialVisMask[0], initialVisMask[1]],
      meshes: crowdMeshes,
    },
    sockets: manifestSockets,
    parts: manifestParts,
    weakpoints: manifestWeakpoints,
    roleSummary,
    animation: options.animation ?? buildDefaultAnimationBlock(family),
    ...(options.embedRecipeInManifest ? { recipe: structuredClone(recipe) } : {}),
  };

  const mergedSlicesByPartId = new Map<number, ParabotManifestSlice[]>(
    manifestParts.map((mp) => [mp.partId, mp.slices.map((s) => ({ ...s }))]),
  );

  if (exportMode === 'split') {
    applySplitManifestLayout(manifest, splitMeshes);
  }

  for (const rec of records) {
    for (const c of rec.contributions) {
      c.geometry.dispose();
    }
  }

  // 11. Live detach/repair state machine
  // Keep structural damage visibility (`damageVisMask`) separate from the first-person
  // render overlay (`liveHeadless` masking out `headVisMask`) so toggling perspective
  // preserves detached parts and exposed stumps without resurrection.
  const damageVisMask: [number, number] = [initialVisMask[0], initialVisMask[1]];
  let liveHeadless = headlessAssemble;
  const partById = new Map<number, ParabotManifestPart>(manifestParts.map((p) => [p.partId, p]));

  const getEffectiveVisMask = (): [number, number] =>
    liveHeadless
      ? [(damageVisMask[0] & ~headVisMask[0]) >>> 0, (damageVisMask[1] & ~headVisMask[1]) >>> 0]
      : [damageVisMask[0], damageVisMask[1]];

  const syncLiveMeshIndices = () => {
    const effectiveVisMask = getEffectiveVisMask();
    for (const sm of skinnedMeshes) {
      const bData = bucketDataByMeshName.get(sm.name);
      if (!bData) continue;
      const activeIndices: number[] = [];
      for (const [pId, slice] of bData.partSlices.entries()) {
        if (!getBit64(effectiveVisMask, pId)) continue;
        for (let i = slice.indexStart; i < slice.indexStart + slice.indexCount; i++) {
          activeIndices.push(bData.indices[i]);
        }
      }
      const useU32 = bData.positions.length / 3 > 65535;
      sm.geometry.setIndex(
        useU32 ? new Uint32BufferAttribute(activeIndices, 1) : new Uint16BufferAttribute(activeIndices, 1),
      );
      sm.geometry.index!.needsUpdate = true;
    }
    for (const sm of splitMeshes) {
      const meta = sm.userData.__parabotSplitMeta as { partId: number } | undefined;
      if (meta) sm.visible = getBit64(effectiveVisMask, meta.partId);
    }
  };

  syncLiveMeshIndices();

  const isWeakpointExposed = (weakpointId: string): boolean => {
    const wp = manifestWeakpoints.find((w) => w.id === weakpointId);
    if (!wp) return false;
    return wp.protectedByPartIds.every((pid) => !getBit64(damageVisMask, pid));
  };

  const extractDebrisCluster = (
    rootPart: ParabotManifestPart,
    debrisPartIds: number[],
  ): ParabotDebrisPiece => {
    root.updateMatrixWorld(true);
    const rootBone = boneByName.get(rootPart.bone);
    const rootBoneIdx = boneIndexByName.get(rootPart.bone) ?? 0;
    const mLiveRoot = rootBone ? rootBone.matrixWorld.clone() : new Matrix4();
    const pivotArr: Vec3 = rootPart.debrisPivotLocal;
    const pivotMat = new Matrix4().makeTranslation(pivotArr[0], pivotArr[1], pivotArr[2]);
    const mDebrisWorld = mLiveRoot.clone().multiply(pivotMat);
    const invMDebrisWorld = mDebrisWorld.clone().invert();

    const bucketOrder: Array<{ mat: Material; pos: number[]; norm: number[]; uv: number[]; col: number[] }> = [];
    const bucketIdxByMat = new Map<Material, number>();
    const ensureDebrisBucket = (mat: Material) => {
      let idx = bucketIdxByMat.get(mat);
      if (idx === undefined) {
        idx = bucketOrder.length;
        bucketIdxByMat.set(mat, idx);
        bucketOrder.push({ mat, pos: [], norm: [], uv: [], col: [] });
      }
      return bucketOrder[idx];
    };

    const tmpP = new Vector3();
    const tmpN = new Vector3();
    const normalMat = new Matrix4();

    let totalMass = 0;
    for (const pid of debrisPartIds) {
      const mp = partById.get(pid);
      if (!mp) continue;
      totalMass += mp.massKg;
      const pBone = boneByName.get(mp.bone);
      const pBoneIdx = boneIndexByName.get(mp.bone) ?? rootBoneIdx;
      const mLivePart = pBone ? pBone.matrixWorld.clone() : new Matrix4();
      const mInvBindPart = skeleton.boneInverses[pBoneIdx] ?? new Matrix4();

      const vTransform = invMDebrisWorld.clone().multiply(mLivePart).multiply(mInvBindPart);
      normalMat.extractRotation(vTransform);

      for (const sl of mergedSlicesByPartId.get(pid) ?? mp.slices) {
        const bData = bucketDataByMeshName.get(sl.meshName);
        if (!bData) continue;
        const db = ensureDebrisBucket(bData.material);
        for (let i = sl.indexStart; i < sl.indexStart + sl.indexCount; i++) {
          const vi = bData.indices[i];
          tmpP
            .set(bData.positions[vi * 3], bData.positions[vi * 3 + 1], bData.positions[vi * 3 + 2])
            .applyMatrix4(vTransform);
          tmpN
            .set(bData.normals[vi * 3], bData.normals[vi * 3 + 1], bData.normals[vi * 3 + 2])
            .applyMatrix4(normalMat)
            .normalize();
          db.pos.push(tmpP.x, tmpP.y, tmpP.z);
          db.norm.push(tmpN.x, tmpN.y, tmpN.z);
          db.uv.push(bData.uvs[vi * 2], bData.uvs[vi * 2 + 1]);
          db.col.push(bData.colors[vi * 3], bData.colors[vi * 3 + 1], bData.colors[vi * 3 + 2]);
        }
      }
    }

    const posOut: number[] = [];
    const normOut: number[] = [];
    const uvOut: number[] = [];
    const colOut: number[] = [];
    const debrisGeo = new BufferGeometry();
    const debrisMats: Material[] = [];
    let vertCursor = 0;
    for (let mi = 0; mi < bucketOrder.length; mi++) {
      const db = bucketOrder[mi];
      const count = db.pos.length / 3;
      if (count === 0) continue;
      posOut.push(...db.pos);
      normOut.push(...db.norm);
      uvOut.push(...db.uv);
      colOut.push(...db.col);
      debrisGeo.addGroup(vertCursor, count, debrisMats.length);
      debrisMats.push(db.mat);
      vertCursor += count;
    }

    debrisGeo.setAttribute('position', new Float32BufferAttribute(posOut, 3));
    debrisGeo.setAttribute('normal', new Float32BufferAttribute(normOut, 3));
    debrisGeo.setAttribute('uv', new Float32BufferAttribute(uvOut, 2));
    debrisGeo.setAttribute('color', new Float32BufferAttribute(colOut, 3));
    debrisGeo.computeBoundingBox();
    debrisGeo.computeBoundingSphere();

    const debrisMesh = new Mesh(
      debrisGeo,
      debrisMats.length <= 1 ? (debrisMats[0] ?? lutBundle.opaqueMaterial) : debrisMats,
    );
    debrisMesh.name = `debris_${rootPart.name}`;
    debrisMesh.matrixAutoUpdate = false;
    debrisMesh.matrix.copy(mDebrisWorld);
    debrisMesh.matrixWorld.copy(mDebrisWorld);

    const debrisCollider: ParabotCollider = {
      ...rootPart.collider,
      center: [
        round6(rootPart.collider.center[0] - pivotArr[0]),
        round6(rootPart.collider.center[1] - pivotArr[1]),
        round6(rootPart.collider.center[2] - pivotArr[2]),
      ],
    };

    return {
      partId: rootPart.partId,
      slot: rootPart.slot,
      name: rootPart.name,
      bone: rootPart.bone,
      massKg: Math.max(0.1, totalMass),
      debrisPivotLocal: pivotArr,
      collider: debrisCollider,
      worldMatrix: mDebrisWorld,
      mesh: debrisMesh,
      includedPartIds: debrisPartIds,
    };
  };

  const detachPart = (partIdOrSlot: number | string): ParabotDetachResult => {
    const target =
      typeof partIdOrSlot === 'number'
        ? partById.get(partIdOrSlot)
        : manifestParts.find((p) => p.slot === partIdOrSlot || p.name === partIdOrSlot);
    if (!target) {
      throw new Error(`Cannot detach unknown part "${String(partIdOrSlot)}"`);
    }
    if (!target.damage?.detachable) {
      throw new Error(`Part "${target.slot}" (partId=${target.partId}) is not detachable`);
    }
    if (!getBit64(damageVisMask, target.partId)) {
      return {
        detachedPartId: target.partId,
        debrisPartIds: [],
        clearedPartIds: [],
        revealedStumpPartId: null,
        newlyExposedWeakpoints: [],
        visMask: getEffectiveVisMask(),
        debris: [],
      };
    }

    const preExposed = new Set(manifestWeakpoints.filter((w) => isWeakpointExposed(w.id)).map((w) => w.id));

    const debrisPartIds: number[] = [target.partId];
    for (const cid of target.damage.cascadePartIds) {
      if (getBit64(damageVisMask, cid)) {
        debrisPartIds.push(cid);
      }
    }

    const debris: ParabotDebrisPiece[] = [];
    if (target.damage.debrisMode === 'shatter-children') {
      for (const pid of debrisPartIds) {
        const p = partById.get(pid);
        if (p) debris.push(extractDebrisCluster(p, [pid]));
      }
    } else {
      debris.push(extractDebrisCluster(target, debrisPartIds));
    }

    const clearedPartIds = [target.partId, ...target.damage.cascadePartIds];
    for (const cid of clearedPartIds) {
      setBit64(damageVisMask, cid, false);
    }
    const revealedStumpPartId =
      target.damage.revealStumpPartId !== undefined ? target.damage.revealStumpPartId : null;
    if (revealedStumpPartId !== null) {
      setBit64(damageVisMask, revealedStumpPartId, true);
    }

    syncLiveMeshIndices();

    const newlyExposedWeakpoints = manifestWeakpoints
      .filter((w) => !preExposed.has(w.id) && isWeakpointExposed(w.id))
      .map((w) => w.id);

    return {
      detachedPartId: target.partId,
      debrisPartIds,
      clearedPartIds,
      revealedStumpPartId,
      newlyExposedWeakpoints,
      visMask: getEffectiveVisMask(),
      debris,
    };
  };

  const setHeadless = (enabled: boolean) => {
    const next = Boolean(enabled);
    if (headlessAssemble) {
      // Geometry was stripped at assembly time; always headless
      liveHeadless = true;
      return;
    }
    if (next === liveHeadless) return;
    liveHeadless = next;
    syncLiveMeshIndices();
  };

  const repairAll = () => {
    damageVisMask[0] = initialVisMask[0];
    damageVisMask[1] = initialVisMask[1];
    syncLiveMeshIndices();
  };

  return {
    id: recipe.id,
    family: recipe.family,
    recipe,
    manifest,
    root,
    skeleton,
    bones,
    boneByName,
    skinnedMeshes,
    splitMeshes,
    palette,
    textures: lutBundle.textures,
    materials: allMaterials,
    get headless() {
      return liveHeadless;
    },
    eyeMidpoint,
    headPartIds,
    setHeadless,
    getVisMask: () => getEffectiveVisMask(),
    isPartVisible: (pid) => getBit64(getEffectiveVisMask(), pid),
    isWeakpointExposed,
    detachPart,
    repairAll,
    dispose() {
      for (const sm of skinnedMeshes) sm.geometry.dispose();
      for (const sm of splitMeshes) sm.geometry.dispose();
      for (const m of allMaterials) m.dispose();
      for (const t of lutBundle.textures) t.dispose();
      root.clear();
    },
  };
}

/**
 * Rewrites `manifest.crowd` and `manifest.parts[].slices[]` to match the actual per-part/per-bucket
 * split `SkinnedMesh`es. Used both during `assembleParabot(..., { exportMode: 'split' })` and
 * during `exportParabotGLB(model, { exportMode: 'split' })`.
 */
export function applySplitManifestLayout(
  manifest: ParabotManifest,
  splitMeshes: readonly SkinnedMesh[],
): void {
  manifest.exportMode = 'split';
  manifest.crowd.materialConsolidation = 'per-material-primitive';
  const slicesByPartId = new Map<number, ParabotManifestSlice[]>();
  manifest.crowd.meshes = splitMeshes.map((sm) => {
    const meta = sm.userData.__parabotSplitMeta as
      | { partId: number; bucket: ParabotMaterialBucket; zones: string[] }
      | undefined;
    const bucket = meta?.bucket ?? 'opaque';
    const vertexCount = sm.geometry.getAttribute('position').count;
    const indexCount = sm.geometry.index?.count ?? vertexCount;
    if (meta) {
      const list = slicesByPartId.get(meta.partId) ?? [];
      list.push({
        meshName: sm.name,
        materialBucket: bucket,
        indexStart: 0,
        indexCount,
        vertexStart: 0,
        vertexCount,
      });
      slicesByPartId.set(meta.partId, list);
    }
    return {
      meshName: sm.name,
      materialBucket: bucket,
      primitiveCount: 1,
      vertexCount,
      indexCount,
      ...(meta?.zones?.length ? { zones: [...meta.zones] } : {}),
    };
  });
  manifest.crowd.drawCallCount = manifest.crowd.meshes.length;
  for (const mp of manifest.parts) {
    const splitSlices = slicesByPartId.get(mp.partId);
    if (splitSlices && splitSlices.length > 0) {
      mp.slices = splitSlices;
    }
  }
}

/**
 * Rewrites `manifest.crowd` and `manifest.parts[].slices[]` to match the merged crowd-fast
 * `SkinnedMesh`es (needed when a model assembled in `split` mode is subsequently exported `merged`).
 */
export function applyMergedManifestLayout(
  manifest: ParabotManifest,
  skinnedMeshes: readonly SkinnedMesh[],
): void {
  manifest.exportMode = 'merged';
  manifest.crowd.materialConsolidation = 'packed-zone-lut';
  const slicesByPartId = new Map<number, ParabotManifestSlice[]>();
  manifest.crowd.meshes = skinnedMeshes.map((sm) => {
    const meta = sm.userData.__parabotMergedMeta as
      | {
          bucket: ParabotMaterialBucket;
          zones: string[];
          partSlices: Array<[number, ParabotManifestSlice]>;
          indexCount: number;
        }
      | undefined;
    const bucket = meta?.bucket ?? 'opaque';
    const vertexCount = sm.geometry.getAttribute('position').count;
    const indexCount = meta?.indexCount ?? sm.geometry.index?.count ?? vertexCount;
    if (meta) {
      for (const [pid, sl] of meta.partSlices) {
        const list = slicesByPartId.get(pid) ?? [];
        list.push({ ...sl });
        slicesByPartId.set(pid, list);
      }
    }
    return {
      meshName: sm.name,
      materialBucket: bucket,
      primitiveCount: 1,
      vertexCount,
      indexCount,
      ...(meta?.zones?.length ? { zones: [...meta.zones] } : {}),
    };
  });
  manifest.crowd.drawCallCount = manifest.crowd.meshes.length;
  for (const mp of manifest.parts) {
    const mergedSlices = slicesByPartId.get(mp.partId);
    if (mergedSlices && mergedSlices.length > 0) {
      mp.slices = mergedSlices;
    }
  }
}

/**
 * Binds any external `AnimationClip` (including `GLTFLoader`-loaded `mixamo-22` shared-pack clips
 * whose `:` characters were stripped by Three.js `PropertyBinding.sanitizeNodeName`) onto a live
 * `ParabotModel` for immediate `AnimationMixer` playback without mutating bone names.
 */
export function bindClipToParabot(
  model: ParabotModel,
  clip: AnimationClip,
  options?: { sourceRestRootY?: number },
): AnimationClip {
  const uuidByKey = new Map<string, string>();
  const boneByKey = new Map<string, Bone>();
  for (const b of model.bones) {
    uuidByKey.set(b.name, b.uuid);
    uuidByKey.set(b.name.replaceAll(':', ''), b.uuid);
    boneByKey.set(b.name, b);
    boneByKey.set(b.name.replaceAll(':', ''), b);
  }
  const cloned = clip.clone();
  const srcRootY = options?.sourceRestRootY;
  const boundTracks = [];
  for (const tr of cloned.tracks) {
    const dot = tr.name.lastIndexOf('.');
    if (dot <= 0) continue;
    const target = tr.name.slice(0, dot);
    const prop = tr.name.slice(dot + 1);
    const uuid = uuidByKey.get(target);
    const bone = boneByKey.get(target);
    if (!uuid || !bone) continue;
    tr.name = `${uuid}.${prop}`;
    if (
      prop === 'position' &&
      srcRootY !== undefined &&
      srcRootY > 0.05 &&
      /^(mixamorig:?Hips|pelvis)$/i.test(bone.name)
    ) {
      const targetY = bone.position.y;
      if (targetY > 0.05) {
        const scale = targetY / srcRootY;
        if (Math.abs(scale - 1) > 1e-4) {
          const vals = tr.values as Float32Array;
          for (let i = 0; i < vals.length; i++) {
            vals[i] *= scale;
          }
        }
      }
    }
    boundTracks.push(tr);
  }
  cloned.tracks = boundTracks;
  return cloned;
}
