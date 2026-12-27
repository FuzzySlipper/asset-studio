/** Just enough glTF to take a finished figure apart and write a smaller one. */

export interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  count: number;
  type: string;
  normalized?: boolean;
  min?: number[];
  max?: number[];
  sparse?: { count: number; indices: { bufferView: number; byteOffset?: number; componentType: number }; values: { bufferView: number; byteOffset?: number } };
}
export interface GltfNode {
  name?: string;
  children?: number[];
  mesh?: number;
  skin?: number;
  weights?: number[];
  matrix?: number[];
  translation?: number[];
  rotation?: number[];
  scale?: number[];
  [key: string]: unknown;
}
export interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
  targets?: Record<string, number>[];
}
export interface GltfTextureInfo {
  index: number;
  texCoord?: number;
  extensions?: Record<string, unknown>;
}
export interface GltfMaterial {
  name?: string;
  alphaMode?: string;
  doubleSided?: boolean;
  normalTexture?: GltfTextureInfo;
  pbrMetallicRoughness?: {
    baseColorFactor?: number[];
    baseColorTexture?: GltfTextureInfo;
    metallicFactor?: number;
    roughnessFactor?: number;
    metallicRoughnessTexture?: GltfTextureInfo;
  };
  [key: string]: unknown;
}
export interface GltfAnimation {
  name?: string;
  channels: { sampler: number; target: { node?: number; path: string } }[];
  samplers: { input: number; output: number; interpolation?: string }[];
}
export interface GltfDocument {
  asset: Record<string, unknown>;
  scene?: number;
  scenes?: { nodes?: number[]; name?: string }[];
  nodes: GltfNode[];
  meshes: { name?: string; primitives: GltfPrimitive[]; weights?: number[]; extras?: { targetNames?: string[] } }[];
  materials?: GltfMaterial[];
  textures?: { source?: number; sampler?: number }[];
  images?: { bufferView?: number; mimeType?: string; uri?: string; name?: string }[];
  samplers?: Record<string, unknown>[];
  skins?: { joints: number[]; inverseBindMatrices?: number; skeleton?: number; name?: string }[];
  animations?: GltfAnimation[];
  accessors: GltfAccessor[];
  bufferViews: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number; target?: number }[];
  buffers: { byteLength: number; uri?: string }[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
}

const WIDTH: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const FULL: Record<number, number> = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };
const UNREADABLE = ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_texture_basisu', 'EXT_texture_webp'];

export class GlbReader {
  readonly doc: GltfDocument;
  private readonly bin: Uint8Array;
  private readonly view: DataView;

  constructor(bytes: Uint8Array) {
    const head = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 28 || head.getUint32(0, true) !== 0x46546c67) throw new Error('Not a GLB file.');
    const length = head.getUint32(12, true);
    this.doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length))) as GltfDocument;
    const at = 20 + length;
    this.bin = bytes.subarray(at + 8, at + 8 + head.getUint32(at, true));
    this.view = new DataView(this.bin.buffer, this.bin.byteOffset, this.bin.byteLength);
    const packed = (this.doc.extensionsUsed ?? []).filter((e) => UNREADABLE.includes(e));
    if (packed.length) throw new Error(`The figure is stored compressed (${packed.join(', ')}). Export it without compression first.`);
    if (this.doc.buffers.some((b) => b.uri)) throw new Error('The figure keeps its data in other files. Pack it into one GLB first.');
  }

  chunk(view: number): Uint8Array {
    const v = this.doc.bufferViews[view];
    return this.bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
  }

  /** The values of an accessor. Normalised integers become the fractions they stand for. */
  read(id: number): Float32Array {
    const a = this.doc.accessors[id];
    if (a.sparse) {
      const { count, indices, values } = a.sparse, n = WIDTH[a.type];
      const out = a.bufferView === undefined ? new Float32Array(a.count * n) : this.decode({ ...a, sparse: undefined });
      const at = this.decode({ ...indices, count, type: 'SCALAR' }), to = this.decode({ ...a, ...values, byteOffset: values.byteOffset ?? 0, sparse: undefined, count });
      at.forEach((v, i) => out.set(to.subarray(i * n, i * n + n), v * n));
      return out;
    }
    return a.bufferView === undefined ? new Float32Array(a.count * WIDTH[a.type]) : this.decode(a);
  }

  private decode(a: GltfAccessor): Float32Array {
    const n = WIDTH[a.type], size = BYTES[a.componentType], v = this.doc.bufferViews[a.bufferView!];
    const start = (v.byteOffset ?? 0) + (a.byteOffset ?? 0), stride = v.byteStride ?? n * size;
    const out = new Float32Array(a.count * n), d = this.view;
    const scale = a.normalized ? 1 / FULL[a.componentType] : 1;
    for (let i = 0; i < a.count; i++) {
      for (let c = 0; c < n; c++) {
        const at = start + i * stride + c * size;
        out[i * n + c] = scale * (a.componentType === 5126 ? d.getFloat32(at, true)
          : a.componentType === 5125 ? d.getUint32(at, true)
          : a.componentType === 5123 ? d.getUint16(at, true)
          : a.componentType === 5122 ? d.getInt16(at, true)
          : a.componentType === 5121 ? d.getUint8(at) : d.getInt8(at));
      }
    }
    return out;
  }

  indices(prim: GltfPrimitive): Uint32Array {
    if ((prim.mode ?? 4) !== 4) throw new Error('Only triangle lists are supported.');
    if (prim.indices === undefined) return Uint32Array.from({ length: this.doc.accessors[prim.attributes.POSITION].count }, (_, i) => i);
    return Uint32Array.from(this.read(prim.indices));
  }
}

/** Collects accessors and pictures, then writes them as one GLB. */
export class GlbWriter {
  readonly accessors: GltfAccessor[] = [];
  readonly bufferViews: GltfDocument['bufferViews'] = [];
  private readonly chunks: Uint8Array[] = [];
  private length = 0;

  bytes(data: Uint8Array, target?: number, byteStride?: number): number {
    this.bufferViews.push({ buffer: 0, byteOffset: this.length, byteLength: data.byteLength, ...(byteStride && { byteStride }), ...(target && { target }) });
    const pad = -data.byteLength & 3;
    this.chunks.push(data);
    if (pad) this.chunks.push(new Uint8Array(pad));
    this.length += data.byteLength + pad;
    return this.bufferViews.length - 1;
  }

  put(data: Float32Array | Uint16Array | Uint32Array, type: string, options: { vertex?: boolean; index?: boolean; bounds?: boolean } = {}): number {
    const n = WIDTH[type], raw = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const target = options.vertex ? 34962 : options.index ? 34963 : undefined;
    const a: GltfAccessor = {
      bufferView: this.bytes(raw, target, options.vertex ? n * data.BYTES_PER_ELEMENT : undefined),
      componentType: data instanceof Float32Array ? 5126 : data instanceof Uint16Array ? 5123 : 5125,
      count: data.length / n,
      type,
    };
    if (options.bounds) {
      a.min = new Array<number>(n).fill(Infinity);
      a.max = new Array<number>(n).fill(-Infinity);
      data.forEach((x, i) => {
        a.min![i % n] = Math.min(a.min![i % n], x);
        a.max![i % n] = Math.max(a.max![i % n], x);
      });
    }
    this.accessors.push(a);
    return this.accessors.length - 1;
  }

  finish(doc: Omit<GltfDocument, 'accessors' | 'bufferViews' | 'buffers'>): Uint8Array {
    const full = { ...doc, accessors: this.accessors, bufferViews: this.bufferViews, buffers: [{ byteLength: this.length }] };
    const text = new TextEncoder().encode(JSON.stringify(full)), pad = -text.length & 3, size = 28 + text.length + pad + this.length;
    const out = new Uint8Array(size), head = new DataView(out.buffer);
    head.setUint32(0, 0x46546c67, true);
    head.setUint32(4, 2, true);
    head.setUint32(8, size, true);
    head.setUint32(12, text.length + pad, true);
    head.setUint32(16, 0x4e4f534a, true);
    out.set(text, 20);
    out.fill(32, 20 + text.length, 20 + text.length + pad);
    let at = 20 + text.length + pad;
    head.setUint32(at, this.length, true);
    head.setUint32(at + 4, 0x004e4942, true);
    at += 8;
    for (const c of this.chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }
}
