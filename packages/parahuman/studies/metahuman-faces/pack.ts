import { gunzipSync, strFromU8 } from 'fflate';
import type { Frame, Fields, Mesh } from './model';

export interface Catalog {
  names: string[];
  fields: (keyof Fields)[];
  markers: Record<string, number>;
  fixed: number[];
}
export function topology(bytes: Uint8Array): Mesh[] {
  const data: Mesh[] = JSON.parse(strFromU8(gunzipSync(bytes)));
  return data.map((m) => ({
    ...m,
    map: Uint16Array.from(m.map),
    triangles: Uint32Array.from(m.triangles),
    uv: Float32Array.from(m.uv),
    mobility: m.mobility && Uint8Array.from(m.mobility),
  }));
}
export function decode(catalog: Catalog, meshes: Mesh[], name: string, bytes: Uint8Array, light: Uint8Array): Frame {
  const packed = gunzipSync(bytes);
  const last = meshes[meshes.length - 1];
  const base = new Float32Array(packed.buffer, packed.byteOffset, 3 * (last.offset + last.count)).slice();
  const n = 3 * (meshes[0].offset + meshes[0].count);
  const fields = {} as Fields;
  catalog.fields.forEach((key, i) => {
    const data = new Int16Array(packed.buffer, packed.byteOffset + base.byteLength + 2 * i * n, n);
    const d = new Float32Array(n);
    for (let j = 0; j < n; j++) d[j] = data[j] * 0.0001;
    const skin = meshes[0];
    skin.mobility?.forEach((w, j) => {
      if (w === 255) return;
      const start = 3 * (skin.offset + j);
      for (let k = start; k < start + 3; k++) d[k] *= w / 255;
    });
    fields[key] = d;
  });
  return { name, base, fields, light: gunzipSync(light) };
}
