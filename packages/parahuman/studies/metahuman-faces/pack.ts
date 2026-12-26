import { gunzipSync, strFromU8 } from 'fflate';
import type { Frame, Fields, Mesh } from './model';
import { attachments } from './features';
import { smooth, smoothDelta } from '../gnm-anatomy/geometry';
import type { Registration } from './character';
import type { GameTemplate } from './game-rig';

export interface Catalog {
  rigs: GameTemplate;
  registration: Registration;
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
    infraorbital: m.infraorbital && Uint8Array.from(m.infraorbital),
  }));
}
export function decode(catalog: Catalog, meshes: Mesh[], name: string, bytes: Uint8Array, light: Uint8Array): Frame {
  const packed = gunzipSync(bytes);
  const last = meshes[meshes.length - 1];
  const base = new Float32Array(packed.buffer, packed.byteOffset, 3 * (last.offset + last.count)).slice();
  const n = 3 * (meshes[0].offset + meshes[0].count);
  const fields = {} as Fields;
  const head = meshes[0],
    start = 3 * head.offset;
  const jaw: number[] = [];
  // Resolve tension along the surface where the skin turns under the
  // chin, instead of leaving a narrow bulge along the projected grid.
  for (let i = 0; i < head.triangles.length; i += 3) {
    const a = head.map[head.triangles[i]];
    if (base[start + 3 * a + 1] < -27 && base[start + 3 * a + 2] > -55)
      jaw.push(a, head.map[head.triangles[i + 1]], head.map[head.triangles[i + 2]]);
  }
  catalog.fields.forEach((key, i) => {
    const data = new Int16Array(packed.buffer, packed.byteOffset + base.byteLength + 2 * i * n, n);
    const d = new Float32Array(n);
    for (let j = 0; j < n; j++) d[j] = data[j] * 0.0001;
    const skin = meshes[0];
    const mask = key === 'underEye' || key === 'underEyeFall' ? skin.infraorbital : skin.mobility;
    mask?.forEach((w, j) => {
      if (w === 255) return;
      const start = 3 * (skin.offset + j);
      for (let k = start; k < start + 3; k++) d[k] *= w / 255;
    });
    if (
      key === 'masseter' ||
      key === 'submental' ||
      key === 'neckPad' ||
      key === 'submentalFall' ||
      key === 'neckPadFall'
    ) {
      const neck = key.startsWith('neckPad');
      if (key !== 'masseter') smoothDelta(d.subarray(start), jaw, neck ? 13 : 10);
      // The projected jaw sheet also sees the ear lobe. Fade out before
      // its root so the muscle cannot squeeze the fold against the skull.
      const ears = skin.anatomy!.earWeights;
      for (let id = 0; id < skin.count; id++) {
        const j = 3 * (skin.offset + id);
        const posterior = smooth(-55, -23, base[j + 1]) * smooth(43, 16, base[j + 2]);
        const w = (1 - posterior) * smooth(0.52, 0.04, ears[id] / 255);
        for (let k = 0; k < 3; k++) d[j + k] *= w;
        // Spread the neck addition around the sides, away from the
        // midline of the throat. Leave the gravity component vertical.
        if (neck) {
          d[j] *= 1.75;
          d[j + 2] *= 0.55 + 0.45 * smooth(0, 50, Math.abs(base[j]));
        }
      }
      for (const i of catalog.fixed) d.fill(0, start + 3 * i, start + 3 * i + 3);
    }
    fields[key] = d;
  });
  // Share part of the pressure with the adjacent upper-cheek response
  // to avoid a hard lip where the two elastic sheets meet. Both inputs
  // are per mL and the combined volume is calibrated at evaluation.
  for (let j = 0; j < n; j++) {
    fields.submental[j] = 0.82 * fields.submental[j] + 0.18 * fields.neckPad[j];
    fields.submentalFall[j] = 0.82 * fields.submentalFall[j] + 0.18 * fields.neckPadFall[j];
    fields.underEye[j] = 0.64 * fields.underEye[j] + 0.36 * fields.malar[j];
    fields.underEyeFall[j] = 0.64 * fields.underEyeFall[j] + 0.36 * fields.malarFall[j];
  }
  return { name, base, fields, light: gunzipSync(light), shape: attachments(base, meshes) };
}
