import {
  BufferGeometry,
  Float32BufferAttribute,
  Material,
  Matrix4,
  Mesh,
  Vector3,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { buildProcMesh } from '@asset-studio/proc-mesh';
import {
  packGlbBinary,
  parseGlbBinary,
  type AuthoredMaterialTextures,
  type AuthoredTexturePayload,
} from './export.js';
import { isEmissiveZone, resolveZoneName } from './materials.js';
import type {
  ParabotChildSocketDef,
  ParabotCollider,
  ParabotDomain,
  ParabotFamilyId,
  ParabotMaterialBucket,
  ParabotMaterialZoneId,
  ParabotPartDef,
  Vec3,
} from './types.js';

export interface ExtractedPartChunk {
  geometry: BufferGeometry;
  zone: ParabotMaterialZoneId;
  bucket: ParabotMaterialBucket;
  customMaterial?: Material;
  customMaterialKey?: string;
  hasVertexWear: boolean;
}

export interface CatalogEntry {
  part: ParabotPartDef;
  glbBuffer?: ArrayBuffer;
  mirroredX?: boolean;
}

function swapSideSuffix(name: string): string {
  if (name.endsWith('_l')) return `${name.slice(0, -2)}_r`;
  if (name.endsWith('_r')) return `${name.slice(0, -2)}_l`;
  return name;
}

function swapSlugSide(slug: string): string {
  if (slug.endsWith('-l')) return `${slug.slice(0, -2)}-r`;
  if (slug.endsWith('-r')) return `${slug.slice(0, -2)}-l`;
  return `${slug}-r`;
}

function swapBoneSide(bone: string): string {
  if (bone.includes('Left')) return bone.replaceAll('Left', 'Right');
  if (bone.includes('Right')) return bone.replaceAll('Right', 'Left');
  return swapSideSuffix(bone);
}

function mirrorVec3X(v: Vec3): Vec3 {
  return [-v[0], v[1], v[2]];
}

function mirrorColliderX(c: ParabotCollider): ParabotCollider {
  return {
    ...c,
    center: mirrorVec3X(c.center),
    rotationDeg: c.rotationDeg ? [c.rotationDeg[0], -c.rotationDeg[1], -c.rotationDeg[2]] : undefined,
  };
}

/**
 * Synthesizes an X-mirrored counterpart `ParabotPartDef` (e.g. `_l` -> `_r`) for `mirrorable: true` parts.
 */
export function synthesizeMirroredPartDef(src: ParabotPartDef): ParabotPartDef {
  const mirroredId = src.mirrorOf ?? swapSlugSide(src.id);
  const mirroredSlot = swapSideSuffix(src.slot);
  const mirroredAttachTo = src.attachTo ? swapSideSuffix(src.attachTo) : null;

  const childSockets: Record<string, ParabotChildSocketDef> = {};
  for (const [k, s] of Object.entries(src.childSockets)) {
    const mk = swapSideSuffix(k);
    childSockets[mk] = {
      ...s,
      position: mirrorVec3X(s.position),
      rotationDeg: s.rotationDeg ? [s.rotationDeg[0], -s.rotationDeg[1], -s.rotationDeg[2]] : undefined,
      targetBone: s.targetBone ? swapBoneSide(s.targetBone) : undefined,
    };
  }

  let passThroughBones: Record<string, Vec3> | undefined;
  if (src.passThroughBones) {
    passThroughBones = {};
    for (const [b, p] of Object.entries(src.passThroughBones)) {
      passThroughBones[swapBoneSide(b)] = mirrorVec3X(p);
    }
  }

  const label = src.label.includes('(L)')
    ? src.label.replace('(L)', '(R)')
    : src.label.includes('(R)')
      ? src.label.replace('(R)', '(L)')
      : `${src.label} (Mirrored)`;

  const source =
    src.source.kind === 'glb'
      ? {
          ...src.source,
          nodeName: src.source.nodeName ? swapSideSuffix(src.source.nodeName) : undefined,
        }
      : src.source;

  return {
    ...src,
    id: mirroredId,
    label,
    slot: mirroredSlot,
    attachTo: mirroredAttachTo,
    mirrorable: false,
    mirrorOf: src.id,
    source,
    mountTransform: {
      ...src.mountTransform,
      position: mirrorVec3X(src.mountTransform.position),
      rotationDeg: src.mountTransform.rotationDeg
        ? [src.mountTransform.rotationDeg[0], -src.mountTransform.rotationDeg[1], -src.mountTransform.rotationDeg[2]]
        : undefined,
    },
    childSockets,
    owningBoneLocal: src.owningBoneLocal ? mirrorVec3X(src.owningBoneLocal) : undefined,
    passThroughBones,
    collider: src.collider ? mirrorColliderX(src.collider) : undefined,
    damage: {
      ...src.damage,
      debrisPivotLocal: src.damage.debrisPivotLocal ? mirrorVec3X(src.damage.debrisPivotLocal) : undefined,
    },
  };
}

function mirrorGeometryXInPlace(geo: BufferGeometry): void {
  const pos = geo.getAttribute('position');
  const norm = geo.getAttribute('normal');
  for (let i = 0; i < pos.count; i++) {
    pos.setX(i, -pos.getX(i));
    if (norm) {
      norm.setX(i, -norm.getX(i));
    }
  }
  pos.needsUpdate = true;
  if (norm) norm.needsUpdate = true;

  // Flip triangle winding to keep outward normals valid under reflection
  if (geo.index) {
    const arr = geo.index.array as Uint16Array | Uint32Array;
    for (let i = 0; i + 2 < arr.length; i += 3) {
      const tmp = arr[i + 1];
      arr[i + 1] = arr[i + 2];
      arr[i + 2] = tmp;
    }
    geo.index.needsUpdate = true;
  } else {
    const attrs = Object.values(geo.attributes);
    for (let i = 0; i + 2 < pos.count; i += 3) {
      for (const attr of attrs) {
        const itemSize = attr.itemSize;
        const arr = attr.array as Float32Array;
        const b = (i + 1) * itemSize;
        const c = (i + 2) * itemSize;
        for (let k = 0; k < itemSize; k++) {
          const tmp = arr[b + k];
          arr[b + k] = arr[c + k];
          arr[c + k] = tmp;
        }
        attr.needsUpdate = true;
      }
    }
  }
}

function normalizeChunkGeometry(rawGeo: BufferGeometry, worldMatrix: Matrix4, mirroredX: boolean): {
  geometry: BufferGeometry;
  hasVertexWear: boolean;
} {
  const g = rawGeo.index ? rawGeo.toNonIndexed() : rawGeo.clone();
  g.applyMatrix4(worldMatrix);
  if (mirroredX) {
    mirrorGeometryXInPlace(g);
  }
  if (!g.getAttribute('normal')) {
    g.computeVertexNormals();
  }
  const pos = g.getAttribute('position');
  if (!g.getAttribute('uv')) {
    g.setAttribute('uv', new Float32BufferAttribute(new Float32Array(pos.count * 2), 2));
  }

  // Normalize vertex color attribute to 3-component RGB float in [0..1]
  const rawColor = g.getAttribute('color');
  const hasVertexWear = Boolean(rawColor);
  if (rawColor) {
    const rgb = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      rgb[i * 3 + 0] = rawColor.getX(i);
      rgb[i * 3 + 1] = rawColor.getY(i);
      rgb[i * 3 + 2] = rawColor.getZ(i);
    }
    g.setAttribute('color', new Float32BufferAttribute(rgb, 3));
  } else {
    const rgb = new Float32Array(pos.count * 3);
    rgb.fill(1.0);
    g.setAttribute('color', new Float32BufferAttribute(rgb, 3));
  }

  return { geometry: g, hasVertexWear };
}

function extractGlbAuthoredTextures(buffer: ArrayBuffer): Map<string, AuthoredMaterialTextures> {
  const out = new Map<string, AuthoredMaterialTextures>();
  let parsed: { json: Record<string, unknown>; bin: Uint8Array };
  try {
    parsed = parseGlbBinary(buffer);
  } catch {
    return out;
  }
  const { json, bin } = parsed;
  const materials = (json.materials as Array<Record<string, unknown>>) ?? [];
  const textures = (json.textures as Array<{ source?: number; sampler?: number; name?: string }>) ?? [];
  const images = (json.images as Array<{ bufferView?: number; mimeType?: string; name?: string }>) ?? [];
  const bufferViews = (json.bufferViews as Array<{ byteOffset?: number; byteLength: number }>) ?? [];
  const samplers =
    (json.samplers as Array<{ magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number }>) ?? [];

  const resolveTex = (ref: unknown): AuthoredTexturePayload | undefined => {
    if (!ref || typeof ref !== 'object') return undefined;
    const r = ref as { index?: number; scale?: number; strength?: number };
    if (typeof r.index !== 'number') return undefined;
    const tex = textures[r.index];
    if (!tex || typeof tex.source !== 'number') return undefined;
    const img = images[tex.source];
    if (!img || typeof img.bufferView !== 'number') return undefined;
    const bv = bufferViews[img.bufferView];
    if (!bv) return undefined;
    const off = bv.byteOffset ?? 0;
    const bytes = new Uint8Array(bin.slice(off, off + bv.byteLength));
    const smp = typeof tex.sampler === 'number' ? samplers[tex.sampler] : undefined;
    return {
      bytes,
      mimeType: img.mimeType || 'image/png',
      name: img.name || tex.name,
      sampler: smp ? { ...smp } : undefined,
      ...(typeof r.scale === 'number' ? { scale: r.scale } : {}),
      ...(typeof r.strength === 'number' ? { strength: r.strength } : {}),
    };
  };

  materials.forEach((m, idx) => {
    const pbr = (m.pbrMetallicRoughness as Record<string, unknown>) ?? {};
    const entry: AuthoredMaterialTextures = {};
    const base = resolveTex(pbr.baseColorTexture);
    const mr = resolveTex(pbr.metallicRoughnessTexture);
    const norm = resolveTex(m.normalTexture);
    const emis = resolveTex(m.emissiveTexture);
    const occ = resolveTex(m.occlusionTexture);
    if (base) entry.baseColorTexture = base;
    if (mr) entry.metallicRoughnessTexture = mr;
    if (norm) entry.normalTexture = norm;
    if (emis) entry.emissiveTexture = emis;
    if (occ) entry.occlusionTexture = occ;
    if (Object.keys(entry).length > 0) {
      const mName = typeof m.name === 'string' && m.name ? m.name : `mat_${idx}`;
      out.set(mName, entry);
    }
  });
  return out;
}

function stripTexturesForNodeGlbLoad(buffer: ArrayBuffer): ArrayBuffer {
  const { json, bin } = parseGlbBinary(buffer);
  if (!Array.isArray(json.images) || json.images.length === 0) return buffer;
  const copy = structuredClone(json);
  delete copy.images;
  delete copy.textures;
  delete copy.samplers;
  const mats = (copy.materials as Array<Record<string, unknown>>) ?? [];
  for (const m of mats) {
    const pbr = m.pbrMetallicRoughness as Record<string, unknown> | undefined;
    if (pbr) {
      delete pbr.baseColorTexture;
      delete pbr.metallicRoughnessTexture;
    }
    delete m.normalTexture;
    delete m.emissiveTexture;
    delete m.occlusionTexture;
  }
  return packGlbBinary(copy, bin);
}

function parseGlbBuffer(buffer: ArrayBuffer): Promise<{ scene: { updateMatrixWorld(force?: boolean): void; traverse(cb: (obj: unknown) => void): void } }> {
  const loader = new GLTFLoader();
  const isNodeNoImage = typeof createImageBitmap === 'undefined' && typeof Image === 'undefined';
  const loadBuf = isNodeNoImage ? stripTexturesForNodeGlbLoad(buffer) : buffer.slice(0);
  return new Promise((resolve, reject) => {
    loader.parse(
      loadBuf,
      '',
      (gltf) => resolve(gltf),
      (err) => reject(err instanceof Error ? err : new Error(String(err))),
    );
  });
}

/**
 * Zero-server modular part registry shared identically by `sand3d`-compiled GLBs,
 * external sculpted/AI/Dust GLBs, and inline `@asset-studio/proc-mesh` parts.
 */
export class PartCatalog {
  private readonly entries = new Map<string, CatalogEntry>();
  private readonly syntheticMirrors = new Set<string>();

  registerPart(part: ParabotPartDef, glbBuffer?: ArrayBuffer): this {
    if (part.schema !== 'parabot-part/1') {
      throw new Error(`Unsupported part schema "${String((part as { schema?: unknown }).schema)}" on "${part.id}"`);
    }
    if (part.source.kind === 'glb' && !glbBuffer) {
      throw new Error(`GLB part "${part.id}" requires a glbBuffer when registering into PartCatalog`);
    }
    this.syntheticMirrors.delete(part.id);
    this.entries.set(part.id, { part, glbBuffer, mirroredX: false });

    // Auto-synthesize mirrored opposite-side counterpart unless an explicit part already exists
    if (part.mirrorable && (part.slot.endsWith('_l') || part.slot.endsWith('_r'))) {
      const mirrored = synthesizeMirroredPartDef(part);
      if (!this.entries.has(mirrored.id) || this.syntheticMirrors.has(mirrored.id)) {
        this.entries.set(mirrored.id, {
          part: mirrored,
          glbBuffer,
          mirroredX: true,
        });
        this.syntheticMirrors.add(mirrored.id);
      }
    }
    return this;
  }

  hasPart(id: string): boolean {
    return this.entries.has(id);
  }

  getEntry(id: string): CatalogEntry | undefined {
    return this.entries.get(id);
  }

  getPart(id: string): ParabotPartDef | undefined {
    return this.entries.get(id)?.part;
  }

  listParts(filter?: {
    family?: ParabotFamilyId;
    slot?: string;
    domain?: ParabotDomain;
    includeMirrors?: boolean;
  }): ParabotPartDef[] {
    const out: ParabotPartDef[] = [];
    for (const [id, entry] of this.entries.entries()) {
      if (filter?.includeMirrors === false && this.syntheticMirrors.has(id)) continue;
      if (filter?.family && !entry.part.families.includes(filter.family)) continue;
      if (filter?.slot && entry.part.slot !== filter.slot) continue;
      if (filter?.domain && entry.part.domain !== 'shared' && entry.part.domain !== filter.domain) continue;
      out.push(entry.part);
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  findPartsForSlot(family: ParabotFamilyId, slot: string): ParabotPartDef[] {
    return this.listParts({ family, slot, includeMirrors: true });
  }

  /**
   * Loads and normalizes geometry chunks (with resolved material zones/buckets and vertex wear)
   * for any catalog part (`glb` or `proc-mesh`) in part-local glTF Y-up metres.
   */
  async extractPartChunks(partId: string, familyDomain: ParabotDomain): Promise<ExtractedPartChunk[]> {
    const entry = this.entries.get(partId);
    if (!entry) {
      throw new Error(`Part "${partId}" not found in PartCatalog`);
    }
    const { part, glbBuffer, mirroredX = false } = entry;
    const preserveAuthored = Boolean(part.materials?.preserveAuthoredMaterials);
    const chunks: ExtractedPartChunk[] = [];

    const authoredTexturesByMat =
      preserveAuthored && part.source.kind === 'glb' && glbBuffer
        ? extractGlbAuthoredTextures(glbBuffer)
        : new Map<string, AuthoredMaterialTextures>();

    const collectFromMesh = (mesh: Mesh, index: number) => {
      const matList = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const primaryMat = matList[0];
      const matName = primaryMat?.name || mesh.name;
      const zone = resolveZoneName(
        matName,
        mesh.userData?.materialZone,
        part.materials?.zoneMap,
        familyDomain,
      );
      const { geometry, hasVertexWear } = normalizeChunkGeometry(mesh.geometry, mesh.matrixWorld, mirroredX);
      if (geometry.getAttribute('position').count === 0) {
        geometry.dispose();
        return;
      }

      if (preserveAuthored && primaryMat && !matName.startsWith('zone:')) {
        const clonedMat = primaryMat.clone();
        const isSharedMat = matName.startsWith('tex:') || matName.startsWith('shared:');
        const key = isSharedMat ? matName : `${part.id}__${matName || `mat_${index}`}`;
        const safeKey = key.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
        clonedMat.name = `parabot_custom_${safeKey}`;
        const authoredTex = authoredTexturesByMat.get(matName);
        if (authoredTex) {
          clonedMat.userData = { ...(clonedMat.userData ?? {}), __parabotAuthoredTextures: authoredTex };
        }
        chunks.push({
          geometry,
          zone,
          bucket: 'custom',
          customMaterial: clonedMat,
          customMaterialKey: key,
          hasVertexWear,
        });
      } else {
        chunks.push({
          geometry,
          zone,
          bucket: isEmissiveZone(zone) ? 'emissive' : 'opaque',
          hasVertexWear,
        });
      }
    };

    if (part.source.kind === 'glb') {
      if (!glbBuffer) {
        throw new Error(`Missing GLB ArrayBuffer for part "${part.id}"`);
      }
      const gltf = await parseGlbBuffer(glbBuffer);
      gltf.scene.updateMatrixWorld(true);
      let idx = 0;
      gltf.scene.traverse((obj) => {
        if (obj instanceof Mesh) {
          collectFromMesh(obj, idx++);
        }
      });
    } else {
      const built = buildProcMesh(part.source.recipe);
      built.group.updateMatrixWorld(true);
      let idx = 0;
      built.group.traverse((obj) => {
        if (obj instanceof Mesh) {
          collectFromMesh(obj, idx++);
        }
      });
      built.dispose();
    }

    if (chunks.length === 0) {
      throw new Error(`Part "${part.id}" produced zero mesh geometry chunks`);
    }
    return chunks;
  }

  /** Helper to compute the part-local bounding box center & half-extents of extracted chunks. */
  static computeChunksBounds(chunks: readonly ExtractedPartChunk[]): {
    min: Vector3;
    max: Vector3;
    center: Vector3;
    halfExtents: Vector3;
  } {
    const min = new Vector3(Infinity, Infinity, Infinity);
    const max = new Vector3(-Infinity, -Infinity, -Infinity);
    const tmp = new Vector3();
    for (const c of chunks) {
      const pos = c.geometry.getAttribute('position');
      for (let i = 0; i < pos.count; i++) {
        tmp.set(pos.getX(i), pos.getY(i), pos.getZ(i));
        min.min(tmp);
        max.max(tmp);
      }
    }
    const center = new Vector3().addVectors(min, max).multiplyScalar(0.5);
    const halfExtents = new Vector3().subVectors(max, min).multiplyScalar(0.5);
    return { min, max, center, halfExtents };
  }
}

export function createPartCatalog(): PartCatalog {
  return new PartCatalog();
}
