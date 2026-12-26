// A final pass for the self-contained game exporter. It receives the
// indexed, single-buffer GLBs just written by Three, before distribution.
import { Quaternion, Vector3 } from 'three';
import {
  parseGlb,
  type GltfDocument,
  type GltfAccessor,
  type GltfBufferView,
  type GltfPrimitive,
} from '../../../core/src/glb';
import { keepKeys } from '../../../motion/src/retarget/keep-keys';

import profiles from './pack-settings.json';
export { profiles };
export type Profile = keyof typeof profiles;
type Settings = (typeof profiles)[Profile];
export type Encode = (jpeg: Uint8Array, width: number, height: number, quality: number) => Promise<Uint8Array | null>;
type Image = { bufferView: number; mimeType: string };
type GameDoc = GltfDocument & {
  images?: Image[];
  textures?: { source?: number; extensions?: object }[];
  materials?: { normalTexture?: { index: number } }[];
};
const align = (n: number) => (n + 3) & ~3;

function write(doc: GltfDocument, blocks: Uint8Array[], length: number) {
  doc.buffers = [{ byteLength: length }];
  const json = new TextEncoder().encode(JSON.stringify(doc)),
    offset = 20 + align(json.byteLength);
  const data = new Uint8Array(offset + 8 + length);
  const header = new DataView(data.buffer);
  const write = (at: number, v: number) => header.setUint32(at, v, true);
  write(0, 0x46546c67);
  write(4, 2);
  write(8, data.length);
  write(12, offset - 20);
  write(16, 0x4e4f534a);
  data.set(json, 20);
  data.fill(32, 20 + json.length, offset);
  write(offset, length);
  write(offset + 4, 0x004e4942);
  let p = offset + 8;
  for (const block of blocks) {
    data.set(block, p);
    p += align(block.byteLength);
  }
  return data.buffer;
}

// Evaluate at the real source timestamps, including sub-frame keys.
// Retain both ends of each sampler and all of the lip and blink keys.
function thin(times: Float32Array, values: Float32Array, path: string, settings: Settings) {
  if (!settings || (path !== 'rotation' && path !== 'translation')) return { times, values };
  const turn = path === 'rotation',
    stride = turn ? 4 : 3;
  const fraction = (a: number, b: number, i: number) => (times[i] - times[a]) / (times[b] - times[a]);
  const q = new Quaternion(),
    r = new Quaternion(),
    s = new Quaternion(),
    p = new Vector3(),
    v = new Vector3();
  const ids = turn
    ? keepKeys(
        times.length,
        (a, b, i) => {
          q.fromArray(values, a * 4)
            .normalize()
            .slerp(r.fromArray(values, b * 4).normalize(), fraction(a, b, i));
          return q.angleTo(s.fromArray(values, i * 4).normalize());
        },
        (settings.angle * Math.PI) / 180,
      )
    : keepKeys(
        times.length,
        (a, b, i) => {
          p.fromArray(values, a * 3).lerp(v.fromArray(values, b * 3), fraction(a, b, i));
          return p.distanceTo(v.fromArray(values, i * 3));
        },
        settings.mm / 1000,
      );
  const at = (k: number) => values[stride * ids[Math.floor(k / stride)] + (k % stride)];
  const count = ids.length * stride;
  return {
    times: Float32Array.from(ids, (i) => times[i]),
    values: turn
      ? Int16Array.from({ length: count }, (_, i) => Math.round(32767 * at(i)))
      : Float32Array.from({ length: count }, (_, i) => at(i)),
  };
}

// With the welded skin, most facial targets are zero everywhere below
// the neck. Sparse glTF accessors retain the exact nonzero offsets.
function sparse(a: GltfAccessor, values: Float32Array, put: (data: ArrayBufferView) => number) {
  const ids: number[] = [],
    xyz: number[] = [];
  for (let i = 0; i < a.count; i++) {
    const k = 3 * i,
      x = values[k],
      y = values[k + 1],
      z = values[k + 2];
    if (x || y || z) {
      ids.push(i);
      xyz.push(x, y, z);
    }
  }
  const large = a.count > 65535;
  if (!ids.length || ids.length * (large ? 16 : 14) + 160 >= values.byteLength) return;
  return {
    ...a,
    bufferView: undefined,
    byteOffset: undefined,
    sparse: {
      count: ids.length,
      indices: {
        bufferView: put(large ? Uint32Array.from(ids) : Uint16Array.from(ids)),
        componentType: large ? 5125 : 5123,
      },
      values: { bufferView: put(Float32Array.from(xyz)) },
    },
  };
}

function normalized(p: Float32Array, weights: boolean) {
  const out = Uint16Array.from(p, (x) => Math.round(x * 65535));
  // Absorb rounding into the largest influence so every vertex still
  // sums to exactly one after the normalized integer conversion.
  if (weights)
    for (let i = 0; i < out.length; i += 4) {
      let top = i,
        remaining = 65535;
      for (let j = i; j < i + 4; j++) {
        if (out[j] > out[top]) top = j;
        remaining -= out[j];
      }
      out[top] += remaining;
    }
  return out;
}

export async function packGame(input: ArrayBuffer, profile: Profile, encode: Encode) {
  const { json, bin } = parseGlb(input),
    doc = json as GameDoc;
  const old = doc.accessors!,
    views = doc.bufferViews!;
  const blocks: Uint8Array[] = [],
    buffers: GltfBufferView[] = [],
    accessors: GltfAccessor[] = [];
  let length = 0;
  function put(block: ArrayBufferView, target?: number) {
    const data = new Uint8Array(block.buffer, block.byteOffset, block.byteLength);
    const id = buffers.push({ buffer: 0, byteOffset: length, byteLength: data.length, target }) - 1;
    blocks.push(data);
    length += align(data.length);
    return id;
  }
  function bytes(i: number) {
    const b = views[i],
      start = b.byteOffset ?? 0;
    return bin.subarray(start, start + b.byteLength);
  }
  function floats(i: number) {
    const src = bytes(old[i].bufferView!);
    return new Float32Array(src.buffer, src.byteOffset, src.byteLength / 4);
  }
  const settings = profiles[profile];
  const mapped = new Map<number, number>();
  function geometry(index: number, key: string) {
    const prior = mapped.get(index);
    if (prior !== undefined) return prior;
    const a = old[index],
      n = a.bufferView!,
      target = views[n].target;
    const basic = (data: ArrayBufferView, componentType: number, normalized?: boolean) => ({
      type: a.type,
      count: a.count,
      componentType,
      normalized,
      bufferView: put(data, target),
    });
    let next: GltfAccessor | undefined;
    if (key === 'delta') next = sparse(a, floats(index), put);
    if (key === 'JOINTS_0' && a.componentType === 5123) {
      const src = bytes(n),
        ids = new Uint16Array(src.buffer, src.byteOffset, src.byteLength / 2);
      if (ids.every((i) => i < 256)) next = basic(Uint8Array.from(ids), 5121);
    }
    if (settings && (key === 'TEXCOORD_0' || key === 'WEIGHTS_0') && a.componentType === 5126) {
      const src = floats(index);
      if (src.every((x) => x >= 0 && x <= 1)) next = basic(normalized(src, key === 'WEIGHTS_0'), 5123, true);
    }
    const id = accessors.push(next ?? { ...a, bufferView: put(bytes(n), target) }) - 1;
    mapped.set(index, id);
    return id;
  }
  for (const mesh of doc.meshes ?? [])
    for (const p of mesh.primitives) {
      for (const [key, id] of Object.entries(p.attributes)) p.attributes[key] = geometry(id, key);
      if (p.indices !== undefined) p.indices = geometry(p.indices, 'indices');
      for (const t of (p as GltfPrimitive & { targets?: { POSITION: number }[] }).targets ?? [])
        t.POSITION = geometry(t.POSITION, 'delta');
    }
  for (const skin of doc.skins ?? [])
    if (skin.inverseBindMatrices !== undefined) skin.inverseBindMatrices = geometry(skin.inverseBindMatrices, 'bind');

  // Game GLBs embed a color atlas, a linear normal atlas and a square
  // dental texture. A missing encoder leaves the original JPEG intact.
  for (const [i, img] of (doc.images ?? []).entries()) {
    const src = bytes(img.bufferView);
    // Existing catalog clothing is already laid out and painted at its
    // own resolution. Keep its PNG intact, including transparency.
    if (!settings || img.mimeType !== 'image/jpeg') {
      img.bufferView = put(src);
      continue;
    }
    const isNormal = doc.materials?.some((m) => m.normalTexture?.index === i);
    const [height, quality] = isNormal ? settings.normal : i === 0 ? settings.color : settings.dental;
    const width = i === 0 || isNormal ? height * 2 : height;
    const image = await encode(src, width, height, quality);
    if (!image || image.length >= src.length) {
      img.bufferView = put(src);
      continue;
    }
    img.bufferView = put(image);
    img.mimeType = 'image/webp';
    doc.extensionsUsed = doc.extensionsRequired = ['EXT_texture_webp'];
    const texture = doc.textures![i];
    texture.extensions = { EXT_texture_webp: { source: i } };
    delete texture.source;
  }
  // Share identical samples across channels and clips (idle also drives
  // the talking demo). One packed, aligned view covers the animation data.
  const shared = new Map<string, number>();
  const start = length;
  const stream = buffers.length;
  function samples(data: Float32Array | Int16Array, type: GltfAccessor['type'], time: boolean) {
    const key = (time ? 'time' : type) + ':' + data.join(',');
    const hit = shared.get(key);
    if (hit !== undefined) return hit;
    const count = data.length / (type === 'VEC4' ? 4 : type === 'VEC3' ? 3 : 1);
    const accessor: GltfAccessor = {
      type,
      bufferView: stream,
      byteOffset: length - start,
      count,
      componentType: data instanceof Int16Array ? 5122 : 5126,
    };
    if (data instanceof Int16Array) accessor.normalized = true;
    if (time) {
      accessor.min = [data[0]];
      accessor.max = [data[data.length - 1]];
    }
    const id = accessors.push(accessor) - 1;
    shared.set(key, id);
    blocks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    length += align(data.byteLength);
    return id;
  }
  for (const clip of doc.animations ?? []) {
    const paths = clip.channels.reduce((map, c) => map.set(c.sampler, c.target.path), new Map<number, string>());
    for (const [i, s] of clip.samplers.entries()) {
      const { times, values } = thin(floats(s.input), floats(s.output), paths.get(i)!, settings);
      s.input = samples(times, 'SCALAR', true);
      s.output = samples(values, old[s.output].type, false);
      if (s.interpolation === 'LINEAR') delete s.interpolation;
    }
  }
  if (length > start) buffers.push({ buffer: 0, byteOffset: start, byteLength: length - start });
  doc.bufferViews = buffers;
  doc.accessors = accessors;
  return write(doc, blocks, length);
}
