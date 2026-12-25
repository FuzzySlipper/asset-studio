import { encodePng } from '../../src/skin/png';
import { vertexNormals } from '../../src/cloth/geometry';
import { type Frame } from './model';

// Fixed orthographic projection, common ground line and scale across every
// card. Rasterize the actual rest skin instead of a proxy or a stick figure.
export function preview(frame: Frame, points: Float32Array) {
  const w = 256,
    h = 384;
  const img = new Uint8Array(w * h * 4);
  const zBuffer = new Float32Array(w * h).fill(-1);
  const F = frame.pack.skinTri;
  const N = vertexNormals(points, Uint32Array.from(F));
  const x = new Float32Array(points.length / 3),
    y = x.slice(),
    z = x.slice(),
    light = x.slice();
  const c = Math.cos(0.38),
    s = Math.sin(0.38),
    scale = (h - 24) / 1.83;
  for (let j = 0; j < x.length; j++) {
    const i = 3 * j;
    x[j] = w / 2 + (c * points[i] + s * points[i + 2]) * scale;
    y[j] = h - 10 - points[i + 1] * scale;
    z[j] = c * points[i + 2] - s * points[i];
    const nx = c * N[i] + s * N[i + 2],
      ny = N[i + 1],
      nz = c * N[i + 2] - s * N[i];
    light[j] =
      0.42 +
      0.56 * Math.max(0, -0.56 * nx + 0.6 * ny + 0.59 * nz) +
      0.18 * Math.max(0, 0.9 * nx + 0.44 * ny - 0.16 * nz);
  }
  const clay = [234, 204, 178],
    fabric = [106, 145, 157];
  for (let j = 0; j < F.length; j += 3) {
    const a = F[j],
      b = F[j + 1],
      d = F[j + 2];
    const u = x[b] - x[a],
      v = y[b] - y[a],
      m = x[d] - x[a],
      n = y[d] - y[a],
      det = u * n - v * m;
    if (det >= 0) continue;
    const loX = Math.max(0, Math.ceil(Math.min(x[a], x[b], x[d]))),
      hiX = Math.min(w - 1, Math.floor(Math.max(x[a], x[b], x[d])));
    const loY = Math.max(0, Math.ceil(Math.min(y[a], y[b], y[d]))),
      hiY = Math.min(h - 1, Math.floor(Math.max(y[a], y[b], y[d])));
    for (let py = loY; py <= hiY; py++)
      for (let px = loX; px <= hiX; px++) {
        const B = ((px - x[a]) * n - (py - y[a]) * m) / det,
          C = ((py - y[a]) * u - (px - x[a]) * v) / det,
          A = 1 - B - C;
        if (A < 0 || B < 0 || C < 0) continue;
        const depth = A * z[a] + B * z[b] + C * z[d],
          at = w * py + px;
        if (depth <= zBuffer[at]) continue;
        zBuffer[at] = depth;
        const l = A * light[a] + B * light[b] + C * light[d];
        const distance = frame.kit[a] * A + frame.kit[b] * B + frame.kit[d] * C;
        const mask = Math.max(0, Math.min(1, 0.5 + 180 * distance));
        for (let k = 0; k < 3; k++) img[at * 4 + k] = Math.min(255, l * ((1 - mask) * clay[k] + mask * fabric[k]));
        img[at * 4 + 3] = 255;
      }
  }
  return encodePng({ width: w, height: h, data: img, channels: 4 });
}
