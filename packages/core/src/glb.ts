/**
 * Zero-dependency glTF 2.0 binary (.glb) parser & lightweight inspector.
 * Used both for quick asset diagnostics and zero-dep GLB extraction inside viewer-vdtm.
 */

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

export interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4' | 'MAT2' | 'MAT3' | 'MAT4';
  min?: number[];
  max?: number[];
}

export interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
}

export interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
}

export interface GltfMesh {
  name?: string;
  primitives: GltfPrimitive[];
}

export interface GltfNode {
  name?: string;
  mesh?: number;
  skin?: number;
  children?: number[];
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
  matrix?: number[];
}

export interface GltfSkin {
  name?: string;
  joints: number[];
  inverseBindMatrices?: number;
  skeleton?: number;
}

export interface GltfAnimation {
  name?: string;
  channels: Array<{
    sampler: number;
    target: { node?: number; path: string };
  }>;
  samplers: Array<{
    input: number;
    interpolation?: string;
    output: number;
  }>;
}

export interface GltfDocument {
  asset: { version: string; generator?: string };
  scene?: number;
  scenes?: Array<{ name?: string; nodes?: number[] }>;
  nodes?: GltfNode[];
  meshes?: GltfMesh[];
  skins?: GltfSkin[];
  animations?: GltfAnimation[];
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
  buffers?: Array<{ byteLength: number; uri?: string }>;
  [key: string]: unknown;
}

export interface ParsedGlb {
  version: number;
  json: GltfDocument;
  bin: Uint8Array;
}

export interface GlbSummary {
  version: number;
  generator?: string;
  meshCount: number;
  primitiveCount: number;
  vertexCount: number;
  triangleCount: number;
  jointNames: string[];
  animationNames: string[];
  boundsMin: [number, number, number] | null;
  boundsMax: [number, number, number] | null;
}

export function isGlbBuffer(buffer: ArrayBuffer | Uint8Array): boolean {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 12) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return dv.getUint32(0, true) === GLB_MAGIC;
}

export function parseGlb(buffer: ArrayBuffer): ParsedGlb {
  const dv = new DataView(buffer);
  if (buffer.byteLength < 20) {
    throw new Error('Buffer too small for GLB header');
  }
  const magic = dv.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error('Invalid GLB magic header');
  }
  const version = dv.getUint32(4, true);
  const totalLen = dv.getUint32(8, true);
  if (totalLen > buffer.byteLength) {
    throw new Error(`Truncated GLB: header declares ${totalLen} bytes, buffer has ${buffer.byteLength}`);
  }

  let offset = 12;
  let json: GltfDocument | null = null;
  let bin = new Uint8Array(0);

  while (offset + 8 <= totalLen) {
    const chunkLen = dv.getUint32(offset, true);
    const chunkType = dv.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd > buffer.byteLength) {
      throw new Error('GLB chunk extends beyond buffer');
    }
    if (chunkType === CHUNK_JSON) {
      const text = new TextDecoder().decode(new Uint8Array(buffer, dataStart, chunkLen));
      json = JSON.parse(text) as GltfDocument;
    } else if (chunkType === CHUNK_BIN) {
      bin = new Uint8Array(buffer, dataStart, chunkLen);
    }
    offset = dataEnd;
  }

  if (!json) {
    throw new Error('GLB missing JSON chunk');
  }
  return { version, json, bin };
}

const COMPONENTS_PER_TYPE: Record<GltfAccessor['type'], number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

function bytesPerComponent(componentType: number): number {
  switch (componentType) {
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
      throw new Error(`Unsupported glTF componentType: ${componentType}`);
  }
}

/** Read any glTF accessor out of the GLB BIN chunk as tightly packed Float32Array. */
export function readGlbAccessorAsFloat32(glb: ParsedGlb, accessorIndex: number): Float32Array {
  const acc = glb.json.accessors?.[accessorIndex];
  if (!acc) throw new Error(`Missing accessor ${accessorIndex}`);
  if (acc.bufferView === undefined) {
    return new Float32Array(acc.count * COMPONENTS_PER_TYPE[acc.type]);
  }
  const bv = glb.json.bufferViews?.[acc.bufferView];
  if (!bv) throw new Error(`Missing bufferView ${acc.bufferView}`);

  const comps = COMPONENTS_PER_TYPE[acc.type];
  const compBytes = bytesPerComponent(acc.componentType);
  const elemBytes = comps * compBytes;
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : elemBytes;
  const base = glb.bin.byteOffset + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const dv = new DataView(glb.bin.buffer);
  const out = new Float32Array(acc.count * comps);
  const norm = Boolean(acc.normalized);

  for (let i = 0; i < acc.count; i++) {
    const row = base + i * stride;
    for (let c = 0; c < comps; c++) {
      const p = row + c * compBytes;
      let v = 0;
      switch (acc.componentType) {
        case 5126:
          v = dv.getFloat32(p, true);
          break;
        case 5121:
          v = dv.getUint8(p);
          if (norm) v /= 255;
          break;
        case 5120:
          v = dv.getInt8(p);
          if (norm) v = Math.max(v / 127, -1);
          break;
        case 5123:
          v = dv.getUint16(p, true);
          if (norm) v /= 65535;
          break;
        case 5122:
          v = dv.getInt16(p, true);
          if (norm) v = Math.max(v / 32767, -1);
          break;
        case 5125:
          v = dv.getUint32(p, true);
          break;
      }
      out[i * comps + c] = v;
    }
  }
  return out;
}

/** Read a scalar index accessor as Uint32Array. */
export function readGlbIndices(glb: ParsedGlb, accessorIndex: number): Uint32Array {
  const acc = glb.json.accessors?.[accessorIndex];
  if (!acc || acc.bufferView === undefined) {
    throw new Error(`Missing index accessor ${accessorIndex}`);
  }
  const bv = glb.json.bufferViews?.[acc.bufferView];
  if (!bv) throw new Error(`Missing bufferView ${acc.bufferView}`);

  const compBytes = bytesPerComponent(acc.componentType);
  const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : compBytes;
  const base = glb.bin.byteOffset + (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const dv = new DataView(glb.bin.buffer);
  const out = new Uint32Array(acc.count);

  for (let i = 0; i < acc.count; i++) {
    const p = base + i * stride;
    if (acc.componentType === 5121) out[i] = dv.getUint8(p);
    else if (acc.componentType === 5123) out[i] = dv.getUint16(p, true);
    else if (acc.componentType === 5125) out[i] = dv.getUint32(p, true);
    else throw new Error(`Invalid index componentType ${acc.componentType}`);
  }
  return out;
}

export function inspectGlb(buffer: ArrayBuffer): GlbSummary {
  const glb = parseGlb(buffer);
  const meshes = glb.json.meshes ?? [];
  const accessors = glb.json.accessors ?? [];
  const nodes = glb.json.nodes ?? [];

  let primitiveCount = 0;
  let vertexCount = 0;
  let triangleCount = 0;
  let bMin: [number, number, number] | null = null;
  let bMax: [number, number, number] | null = null;

  for (const mesh of meshes) {
    for (const prim of mesh.primitives) {
      primitiveCount++;
      const posIdx = prim.attributes.POSITION;
      if (posIdx !== undefined && accessors[posIdx]) {
        const posAcc = accessors[posIdx];
        vertexCount += posAcc.count;
        if (posAcc.min && posAcc.min.length >= 3) {
          if (!bMin) bMin = [posAcc.min[0], posAcc.min[1], posAcc.min[2]];
          else {
            bMin[0] = Math.min(bMin[0], posAcc.min[0]);
            bMin[1] = Math.min(bMin[1], posAcc.min[1]);
            bMin[2] = Math.min(bMin[2], posAcc.min[2]);
          }
        }
        if (posAcc.max && posAcc.max.length >= 3) {
          if (!bMax) bMax = [posAcc.max[0], posAcc.max[1], posAcc.max[2]];
          else {
            bMax[0] = Math.max(bMax[0], posAcc.max[0]);
            bMax[1] = Math.max(bMax[1], posAcc.max[1]);
            bMax[2] = Math.max(bMax[2], posAcc.max[2]);
          }
        }
        if (prim.indices !== undefined && accessors[prim.indices]) {
          triangleCount += Math.floor(accessors[prim.indices].count / 3);
        } else {
          triangleCount += Math.floor(posAcc.count / 3);
        }
      }
    }
  }

  const jointNames: string[] = [];
  for (const skin of glb.json.skins ?? []) {
    for (const jIdx of skin.joints) {
      jointNames.push(nodes[jIdx]?.name || `joint_${jIdx}`);
    }
  }

  const animationNames = (glb.json.animations ?? []).map((a, i) => a.name || `clip_${i}`);

  return {
    version: glb.version,
    generator: glb.json.asset?.generator,
    meshCount: meshes.length,
    primitiveCount,
    vertexCount,
    triangleCount,
    jointNames,
    animationNames,
    boundsMin: bMin,
    boundsMax: bMax,
  };
}
