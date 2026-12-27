import type { RasterImage } from '../skin/png';

/** Blur of one channel, with the border held. */
export function blur(src: Float32Array, w: number, h: number, across: number, down = across): Float32Array {
  const pass = (from: Float32Array, n: number, lines: number, step: number, next: number, sigma: number) => {
    const r = Math.max(1, Math.ceil(sigma * 3)), k = Float32Array.from({ length: r + 1 }, (_, i) => Math.exp(-(i * i) / (2 * sigma * sigma)));
    const sum = k[0] + 2 * k.slice(1).reduce((a, b) => a + b, 0), to = new Float32Array(from.length);
    for (let l = 0; l < lines; l++) for (let i = 0; i < n; i++) {
      let v = from[l * next + i * step] * k[0];
      for (let j = 1; j <= r; j++) v += k[j] * (from[l * next + Math.max(0, i - j) * step] + from[l * next + Math.min(n - 1, i + j) * step]);
      to[l * next + i * step] = v / sum;
    }
    return to;
  };
  return pass(pass(src, w, h, 1, w, across), h, w, w, 1, down);
}

/** Distance in pixels to the nearest marked one, up to `reach`. */
export function distance(mark: Uint8Array, w: number, h: number, reach: number): Float32Array {
  const out = new Float32Array(w * h).fill(Infinity), r = Math.ceil(reach);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!mark[y * w + x]) continue;
    for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++) for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) {
      const d = Math.hypot(i - x, j - y);
      if (d <= reach && d < out[j * w + i]) out[j * w + i] = d;
    }
  }
  return out;
}

/** Marks the pixels inside a triangle given in pixels. */
export function fill(mark: Uint8Array, w: number, h: number, p: number[]): void {
  const [ax, ay, bx, by, cx, cy] = p, turn = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (!turn) return;
  for (let y = Math.max(0, Math.floor(Math.min(ay, by, cy))); y <= Math.min(h - 1, Math.ceil(Math.max(ay, by, cy))); y++) {
    for (let x = Math.max(0, Math.floor(Math.min(ax, bx, cx))); x <= Math.min(w - 1, Math.ceil(Math.max(ax, bx, cx))); x++) {
      const px = x + 0.5, py = y + 0.5;
      const u = ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / turn, v = ((cy - ay) * (px - ax) - (cx - ax) * (py - ay)) / turn;
      if (u > -0.02 && v > -0.02 && u + v < 1.02) mark[y * w + x] = 1;
    }
  }
}

/** A box of a picture at a new size, sharp (Lanczos), wrapping round the picture's edges. */
export function resized(image: RasterImage, x0: number, y0: number, x1: number, y1: number, w: number, h: number): Uint8Array {
  const kernel = (x: number) => (x === 0 ? 1 : Math.abs(x) >= 3 ? 0 : (3 * Math.sin(Math.PI * x) * Math.sin((Math.PI * x) / 3)) / (Math.PI * x) ** 2);
  const plan = (from: number, to: number, n: number) => {
    const step = (to - from) / n, wide = Math.max(1, step);
    return Array.from({ length: n }, (_, i) => {
      const c = from + (i + 0.5) * step, lo = Math.ceil(c - 3 * wide - 0.5), hi = Math.floor(c + 3 * wide - 0.5);
      const at: number[] = [], k: number[] = [];
      // Stay inside the box: what lies beside it belongs to another part.
      for (let s = lo; s <= hi; s++) {
        at.push(Math.min(to - 1, Math.max(from, s)));
        k.push(kernel((s + 0.5 - c) / wide));
      }
      const sum = k.reduce((a, b) => a + b, 0);
      return { at, k: k.map((v) => v / sum) };
    });
  };
  const cols = plan(x0, x1, w), rows = plan(y0, y1, h), H = y1 - y0, mid = new Float32Array(3 * w * H);
  const wrap = (v: number, n: number) => ((v % n) + n) % n;
  for (let y = 0; y < H; y++) {
    const row = wrap(y + y0, image.height) * image.width;
    for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
      let s = 0;
      const { at, k } = cols[x];
      for (let i = 0; i < at.length; i++) s += k[i] * image.data[4 * (row + wrap(at[i], image.width)) + c];
      mid[3 * (y * w + x) + c] = s;
    }
  }
  const out = new Uint8Array(4 * w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const { at, k } = rows[y];
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (let i = 0; i < at.length; i++) s += k[i] * mid[3 * ((at[i] - y0) * w + x) + c];
      out[4 * (y * w + x) + c] = Math.max(0, Math.min(255, Math.round(s)));
    }
    out[4 * (y * w + x) + 3] = 255;
  }
  return out;
}
