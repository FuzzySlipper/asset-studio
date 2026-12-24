import { faceSize, faceOrigin, type ReliefFace } from '@asset-studio/parahuman/relief';
import { pattern, swatches } from '../paint';
import { iris, shades } from '../finish';

// Transfer just the original innkeeper marks with the old eye-distance
// scaling. Use the current mesh and illumination for an apples-to-apples view.
export function originalPaint(face: ReliefFace, out: Uint8Array) {
  out.fill(0);
  for (let y = 0; y < faceSize; y++)
    for (let x = 0; x < faceSize; x++) {
      const u = Math.round(((x - faceOrigin[0]) * 9) / face.eyeX);
      const v = Math.round(((y - faceOrigin[1]) * 9) / face.eyeX);
      const id = pattern.get(v * 64 + u);
      const pixel = iris[y - faceOrigin[1] + 2]?.[Math.abs(x - faceOrigin[0]) - Math.round(face.eyeX) + 5];
      if (!id && !pixel?.trim()) continue;
      const eye = Boolean(pixel?.trim());
      const [color, alpha] = eye ? [shades[pixel!], 1] : swatches[id!];
      out.set(
        [color >> 16, (color >> 8) & 255, color & 255, Math.round(alpha * 255)],
        4 * (y * faceSize + x),
      );
    }
}
