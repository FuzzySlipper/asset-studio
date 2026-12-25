import { vertexNormals } from '@asset-studio/parahuman/cloth';
import type { RasterImage } from '@asset-studio/parahuman/skin';

export interface ProofPart {
  points: Float32Array;
  tris: Uint32Array;
  color: [number, number, number];
}

interface View {
  yaw: number;
  /** Height of the view centre and the visible span, in metres. */
  y: number;
  span: number;
}

const unit = (v: number[]) => v.map((x) => x / Math.hypot(...v));
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** One orthographic view with a key, a fill and a little self-shadow in the folds. */
export function renderView(parts: ProofPart[], view: View, width: number, height: number): Uint8Array {
  const yaw = (view.yaw * Math.PI) / 180;
  const right = [Math.cos(yaw), 0, -Math.sin(yaw)], toward = [Math.sin(yaw), 0, Math.cos(yaw)];
  const key = unit([0, 1, 2].map((c) => -0.75 * right[c] + (c === 1 ? 0.55 : 0) + 0.45 * toward[c]));
  const fill = unit([0, 1, 2].map((c) => 0.7 * right[c] + (c === 1 ? 0.15 : 0) + 0.6 * toward[c]));
  const out = new Uint8Array(width * height * 3);
  for (let i = 0; i < out.length; i += 3) out.set([30, 33, 40], i);
  const depth = new Float32Array(width * height).fill(-Infinity);
  const scale = height / view.span;
  for (const { points, tris, color } of parts) {
    const normals = vertexNormals(points, tris);
    const n = points.length / 3;
    const px = new Float32Array(n), py = new Float32Array(n), pz = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = [points[i * 3], points[i * 3 + 1], points[i * 3 + 2]];
      px[i] = width / 2 + dot(p, right) * scale;
      py[i] = height / 2 - (p[1] - view.y) * scale;
      pz[i] = dot(p, toward);
    }
    for (let t = 0; t < tris.length; t += 3) {
      const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
      const area = (px[b] - px[a]) * (py[c] - py[a]) - (py[b] - py[a]) * (px[c] - px[a]);
      if (Math.abs(area) < 1e-6) continue;
      const x0 = Math.max(0, Math.ceil(Math.min(px[a], px[b], px[c]))), x1 = Math.min(width - 1, Math.floor(Math.max(px[a], px[b], px[c])));
      const y0 = Math.max(0, Math.ceil(Math.min(py[a], py[b], py[c]))), y1 = Math.min(height - 1, Math.floor(Math.max(py[a], py[b], py[c])));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const u = ((px[b] - x) * (py[c] - y) - (py[b] - y) * (px[c] - x)) / area;
        const v = ((px[c] - x) * (py[a] - y) - (py[c] - y) * (px[a] - x)) / area;
        const w = 1 - u - v;
        if (u < 0 || v < 0 || w < 0) continue;
        const z = u * pz[a] + v * pz[b] + w * pz[c], at = y * width + x;
        if (z <= depth[at]) continue;
        depth[at] = z;
        let m = unit([0, 1, 2].map((k) => u * normals[a * 3 + k] + v * normals[b * 3 + k] + w * normals[c * 3 + k]));
        // Cloth is seen from both sides.
        if (dot(m, toward) < 0) m = m.map((k) => -k);
        const light = 0.2 + 0.85 * Math.max(0, dot(m, key)) + 0.22 * Math.max(0, dot(m, fill));
        for (let k = 0; k < 3; k++) out[at * 3 + k] = Math.min(255, color[k] * light);
      }
    }
  }
  return out;
}

/** Rows of front, back and three-quarter views, one row for each version of the figure. */
export function renderProof(rows: ProofPart[][], size = 620): RasterImage {
  let low = Infinity, high = -Infinity;
  for (const { points } of rows[0]) for (let i = 1; i < points.length; i += 3) {
    low = Math.min(low, points[i]);
    high = Math.max(high, points[i]);
  }
  const tall = (high - low) * 1.05, middle = (high + low) / 2;
  const chest = low + 0.68 * (high - low);
  const views: View[] = [{ yaw: 0, y: middle, span: tall }, { yaw: 180, y: middle, span: tall }, { yaw: 35, y: chest, span: tall * 0.5 }, { yaw: 145, y: chest, span: tall * 0.5 }];
  const width = Math.round(size * 0.72);
  const sheet = new Uint8Array(width * views.length * size * rows.length * 3);
  rows.forEach((parts, r) => views.forEach((view, v) => {
    const image = renderView(parts, view, width, size);
    for (let y = 0; y < size; y++) sheet.set(image.subarray(y * width * 3, (y + 1) * width * 3), ((r * size + y) * views.length + v) * width * 3);
  }));
  return { width: width * views.length, height: size * rows.length, channels: 3, data: sheet };
}
