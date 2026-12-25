import { packRelief } from '@asset-studio/parahuman/relief';
import { paintedColors } from '../paint';
import type { Subject } from './bake';

export function makeMaps(model: Subject) {
  const rows = model.variants[0];
  const tableHeight = Math.ceil(rows.length / 256);
  const colors = new Uint8ClampedArray(256 * tableHeight * 8);
  const art = paintedColors(rows, model.landmarks, true);
  const paint = art.image.data as Uint8Array;
  rows.forEach(([, , , , part, r, g, b, , , , ao], i) => {
    const j = i * 8;
    const at = i * 3;
    colors.set(
      [
        0.28 * r * 255 + 0.72 * paint[j + 4],
        0.28 * g * 255 + 0.72 * paint[j + 5],
        0.28 * b * 255 + 0.72 * paint[j + 6],
        ao * 255,
        (model.normals[at] + 1) * 127.5,
        (model.normals[at + 1] + 1) * 127.5,
        (model.normals[at + 2] + 1) * 127.5,
        part,
      ],
      j,
    );
  });
  art.dispose();
  return packRelief(rows, new Uint8Array(colors.buffer));
}

export { lookupGLSL } from '@asset-studio/parahuman/relief';
