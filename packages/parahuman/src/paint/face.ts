/**
 * The face as a portrait painter measures it: in eye distances from the point between the eyes,
 * with nose, mouth, chin and crown always at the same height whoever the sitter is. Lids and lips
 * are found on the model itself, so drawn lines sit on this face's own edges.
 */
import { behindRim } from './hairline';
import type { PaintDialId } from './style';
import type { PaintFrame, PaintSurface, Vec3 } from './types';
import type { Relief } from './relief';

const NOSE = -0.55, MOUTH = -1.17, CHIN = -1.95, CROWN = 1.7;
/** Depth picture of the face, looking straight at it. */
const PIXEL = 0.0005;

const ease = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const bump = (x: number, y: number, cx: number, cy: number, sx: number, sy: number): number => Math.exp(-(((x - cx) / sx) ** 2) - ((y - cy) / sy) ** 2);

export interface FaceSpot {
  /** Sideways and up in eye distances, and depth in front of the eyes. */
  u: number;
  v: number;
  w: number;
}

export interface FaceZones {
  /** 1 on the head, fading out down the neck. */
  head: number;
  flush: number;
  gold: number;
  socket: number;
  hollow: number;
  /** Under the cheekbone, wider than the hollow itself. */
  cheek: number;
  beard: number;
  lips: number;
  scalp: number;
  /** Metres behind the hairline of the hair that grows here, negative below it. */
  behind: number;
  freckles: number;
}

export interface Drop {
  p: Vec3;
  n: Vec3;
  /** Triangle and corner weights on the skin surface. */
  tri: number;
  a: number;
  b: number;
}

/** A drawn mark: a path across the face in metres, laid as short strokes. */
export interface Mark {
  path: [number, number][];
  /** Width in millimetres on a 63 mm eye distance. */
  width: number;
  alpha: number;
  /** Change in value, and Lab offset. */
  value: number;
  tint: readonly [number, number];
  /** Mix toward the hair colour. */
  hair?: number;
  /** One tapered stroke instead of a chain of short ones. */
  single?: boolean;
}

export class FaceSheet {
  readonly ipd: number;
  readonly eye: Vec3;
  private readonly f: PaintFrame;
  private readonly s: PaintSurface;
  private readonly r: Relief;
  private readonly x0: number;
  private readonly y0: number;
  private readonly w: number;
  private readonly h: number;
  private readonly depth: Float32Array;
  private readonly tri: Int32Array;
  private readonly wa: Float32Array;
  private readonly wb: Float32Array;
  /** Metres behind the hairline of the hair that grows here, negative below it. */
  private readonly behind: ((p: ArrayLike<number>) => number) | null;
  readonly lidTop: Record<'L' | 'R', [number, number][]>;
  readonly lidBottom: Record<'L' | 'R', [number, number][]>;
  /** The line between the lips, corner to corner. */
  readonly mouth: [number, number][];
  readonly mouthHalf: number;
  /** Where the lips part and where each lip stands furthest forward, on the middle line. */
  readonly lipsY: { line: number; upper: number; lower: number };

  constructor(surface: PaintSurface, relief: Relief, frame: PaintFrame) {
    this.s = surface;
    this.r = relief;
    this.f = frame;
    this.behind = frame.hairline ? behindRim(frame.hairline) : null;
    const { eyeL, eyeR } = frame;
    this.eye = [(eyeL[0] + eyeR[0]) / 2, (eyeL[1] + eyeR[1]) / 2, (eyeL[2] + eyeR[2]) / 2];
    this.ipd = Math.max(0.02, Math.hypot(eyeL[0] - eyeR[0], eyeL[1] - eyeR[1], eyeL[2] - eyeR[2]));
    this.x0 = this.eye[0] - 1.35 * this.ipd;
    this.y0 = frame.chinY - 0.4 * this.ipd;
    this.w = Math.ceil((2.7 * this.ipd) / PIXEL);
    this.h = Math.ceil((frame.crownY - this.y0) / PIXEL);
    this.depth = new Float32Array(this.w * this.h).fill(-Infinity);
    this.tri = new Int32Array(this.w * this.h).fill(-1);
    this.wa = new Float32Array(this.w * this.h);
    this.wb = new Float32Array(this.w * this.h);
    this.look();
    this.lidTop = { L: [], R: [] };
    this.lidBottom = { L: [], R: [] };
    for (const side of ['L', 'R'] as const) this.findLids(side);
    this.mouthHalf = 0;
    this.mouth = [];
    this.lipsY = this.findLips();
    this.mouthHalf = this.findMouth();
  }

  private look(): void {
    const { pos, weld } = this.r, tri = this.s.index;
    const back = this.eye[2] - 1.2 * this.ipd;
    for (let t = 0; t < tri.length; t += 3) {
      const a = weld[tri[t]] * 3, b = weld[tri[t + 1]] * 3, c = weld[tri[t + 2]] * 3;
      if (Math.max(pos[a + 1], pos[b + 1], pos[c + 1]) < this.y0 || Math.max(pos[a + 2], pos[b + 2], pos[c + 2]) < back) continue;
      const ax = (pos[a] - this.x0) / PIXEL, ay = (pos[a + 1] - this.y0) / PIXEL;
      const bx = (pos[b] - this.x0) / PIXEL, by = (pos[b + 1] - this.y0) / PIXEL;
      const cx = (pos[c] - this.x0) / PIXEL, cy = (pos[c + 1] - this.y0) / PIXEL;
      const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      // Only what faces the viewer: the inside of the lids and mouth turns away.
      if (area <= 1e-6) continue;
      for (let y = Math.max(0, Math.ceil(Math.min(ay, by, cy))); y <= Math.min(this.h - 1, Math.floor(Math.max(ay, by, cy))); y++) {
        for (let x = Math.max(0, Math.ceil(Math.min(ax, bx, cx))); x <= Math.min(this.w - 1, Math.floor(Math.max(ax, bx, cx))); x++) {
          const w0 = ((bx - x) * (cy - y) - (by - y) * (cx - x)) / area;
          const w1 = ((cx - x) * (ay - y) - (cy - y) * (ax - x)) / area;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const z = w0 * pos[a + 2] + w1 * pos[b + 2] + w2 * pos[c + 2], at = y * this.w + x;
          if (z <= this.depth[at]) continue;
          this.depth[at] = z;
          this.tri[at] = t / 3;
          this.wa[at] = w0;
          this.wb[at] = w1;
        }
      }
    }
  }

  private pixel(x: number, y: number): number {
    const px = Math.round((x - this.x0) / PIXEL), py = Math.round((y - this.y0) / PIXEL);
    return px < 0 || py < 0 || px >= this.w || py >= this.h ? -1 : py * this.w + px;
  }

  private z(x: number, y: number): number {
    const at = this.pixel(x, y);
    return at < 0 ? -Infinity : this.depth[at];
  }

  /** Put a point of the front view onto the skin. */
  drop(x: number, y: number): Drop | null {
    const at = this.pixel(x, y);
    if (at < 0 || this.tri[at] < 0 || this.depth[at] < this.eye[2] - 0.9 * this.ipd) return null;
    const t = this.tri[at], a = this.wa[at], b = this.wb[at], c = 1 - a - b;
    const { pos, nrm, weld } = this.r, tri = this.s.index;
    const p: Vec3 = [0, 0, 0], n: Vec3 = [0, 0, 0];
    for (const [k, w] of [[weld[tri[t * 3]], a], [weld[tri[t * 3 + 1]], b], [weld[tri[t * 3 + 2]], c]] as const) {
      for (let d = 0; d < 3; d++) {
        p[d] += pos[k * 3 + d] * w;
        n[d] += nrm[k * 3 + d] * w;
      }
    }
    const l = Math.hypot(...n) || 1;
    return { p, n: [n[0] / l, n[1] / l, n[2] / l], tri: t, a, b };
  }

  /** The visible ball ends where skin stands in front of it. */
  private findLids(side: 'L' | 'R'): void {
    const [ex, ey, ez] = side === 'L' ? this.f.eyeL : this.f.eyeR;
    const R = this.f.eyeRadius;
    const open = (x: number, y: number): boolean => {
      const q = R * R - (x - ex) ** 2 - (y - ey) ** 2;
      return q > 0 && this.z(x, y) < ez + Math.sqrt(q) - 0.0002;
    };
    for (let x = ex - R; x <= ex + R; x += PIXEL) {
      let y = ey;
      if (!open(x, y)) {
        // The slit may sit a little above or below the middle of the ball.
        for (let d = 1; d < 9 && !open(x, y); d++) y = ey + (d % 2 ? 1 : -1) * Math.ceil(d / 2) * PIXEL * 2;
        if (!open(x, y)) continue;
      }
      let hi = y, lo = y;
      while (open(x, hi + PIXEL)) hi += PIXEL;
      while (open(x, lo - PIXEL)) lo -= PIXEL;
      this.lidTop[side].push([x, hi]);
      this.lidBottom[side].push([x, lo]);
    }
    // The model's lid edge is a run of short straight pieces. Draw through it, not along it.
    for (const line of [this.lidTop[side], this.lidBottom[side]]) {
      for (let pass = 0; pass < 3; pass++) {
        const y = line.map((q) => q[1]);
        for (let i = 2; i + 2 < line.length; i++) line[i][1] = (y[i - 2] + y[i - 1] + y[i] + y[i + 1] + y[i + 2]) / 5;
      }
    }
    if (this.lidTop[side].length < 8) {
      // No opening found (closed or covered eye): fall back to a plain almond.
      this.lidTop[side].length = this.lidBottom[side].length = 0;
      for (let k = -10; k <= 10; k++) {
        const c = Math.sqrt(1 - (k / 10) ** 2);
        this.lidTop[side].push([ex + (k / 10) * R * 0.95, ey + 0.42 * R * c]);
        this.lidBottom[side].push([ex + (k / 10) * R * 0.95, ey - 0.4 * R * c]);
      }
    }
  }

  /**
   * Down the middle of the face, the lips part at the sharpest notch between nose and chin: the
   * only place that stands behind the skin a few millimetres both above and below it. Landmarks
   * from the body are only the fallback, because on some faces they land under the nose.
   */
  private findLips(): { line: number; upper: number; lower: number } {
    const { noseTipY, chinY, mouthY, upperLipY, lowerLipY } = this.f, x = this.eye[0];
    const reach = 0.055 * this.ipd;
    let line = mouthY, best = 0.0006;
    for (let y = chinY + 0.3 * this.ipd; y < noseTipY - 0.22 * this.ipd; y += PIXEL) {
      const z = this.z(x, y);
      const notch = Math.min(this.z(x, y + reach), this.z(x, y - reach)) - z;
      if (Number.isFinite(notch) && notch > best) {
        best = notch;
        line = y;
      }
    }
    if (best <= 0.0006) return { line: mouthY, upper: upperLipY, lower: lowerLipY };
    const crest = (sign: 1 | -1): number => {
      let at = line + sign * 0.08 * this.ipd, high = -Infinity;
      for (let d = 0.03 * this.ipd; d < 0.17 * this.ipd; d += PIXEL) {
        const z = this.z(x, line + sign * d);
        if (z > high + 1e-5) {
          high = z;
          at = line + sign * d;
        }
      }
      return at;
    };
    return { line, upper: crest(1), lower: crest(-1) };
  }

  /** The lips part along a valley in the front view. Follow it outwards until it closes. */
  private findMouth(): number {
    const mouthY = this.lipsY.line, cx = this.eye[0];
    const guess = 0.42 * this.ipd;
    const valley = (x: number, from: number): [number, number] => {
      let best = from, low = Infinity;
      for (let d = -5; d <= 5; d++) {
        const z = this.z(x, from + d * PIXEL);
        if (z > -Infinity && z < low - 1e-6) {
          low = z;
          best = from + d * PIXEL;
        }
      }
      const reach = 0.0032;
      return [best, Math.min(this.z(x, best + reach), this.z(x, best - reach)) - low];
    };
    const wings: [number, number][][] = [];
    for (const sign of [1, -1]) {
      const wing: [number, number][] = [];
      let y = mouthY;
      let shallow = 0;
      for (let d = 0; d < 1.35 * guess; d += PIXEL) {
        const [at, deep] = valley(cx + sign * d, y);
        shallow = deep < 0.0004 ? shallow + 1 : 0;
        if (shallow > 5 && d > 0.6 * guess) break;
        y += Math.max(-PIXEL, Math.min(PIXEL, at - y)) * 0.6;
        wing.push([cx + sign * d, y]);
      }
      wings.push(wing);
    }
    // A face is close to even: trust the shorter wing when one runs off into a crease.
    const half = Math.max(0.75 * guess, Math.min(1.25 * guess, Math.min(wings[0].length, wings[1].length) * PIXEL));
    const n = Math.min(Math.round(half / PIXEL), wings[0].length, wings[1].length);
    this.mouth.push(...wings[1].slice(1, n).reverse(), ...wings[0].slice(0, n));
    return half;
  }

  mouthLineY(x: number): number {
    const m = this.mouth;
    if (!m.length) return this.lipsY.line;
    const i = Math.round((x - m[0][0]) / PIXEL);
    return m[Math.max(0, Math.min(m.length - 1, i))][1];
  }

  spot(p: ArrayLike<number>): FaceSpot {
    const { f, eye, ipd } = this, mouthY = this.lipsY.line;
    const y = p[1];
    const line = (a: number, b: number, va: number, vb: number): number => va + ((y - a) / (b - a || 1e-6)) * (vb - va);
    const v = y >= eye[1] ? line(eye[1], f.crownY, 0, CROWN)
      : y >= f.noseTipY ? line(f.noseTipY, eye[1], NOSE, 0)
      : y >= mouthY ? line(mouthY, f.noseTipY, MOUTH, NOSE)
      : line(f.chinY, mouthY, CHIN, MOUTH);
    return { u: (p[0] - eye[0]) / ipd, v, w: (p[2] - eye[2]) / ipd };
  }

  /** Metres in the front view for a place given in face units. */
  place(u: number, v: number): [number, number] {
    const { f, eye, ipd } = this, mouthY = this.lipsY.line;
    const y = v >= 0 ? eye[1] + (v / CROWN) * (f.crownY - eye[1])
      : v >= NOSE ? eye[1] + (v / NOSE) * (f.noseTipY - eye[1])
      : v >= MOUTH ? f.noseTipY + ((v - NOSE) / (MOUTH - NOSE)) * (mouthY - f.noseTipY)
      : mouthY + ((v - MOUTH) / (CHIN - MOUTH)) * (f.chinY - mouthY);
    return [eye[0] + u * ipd, y];
  }

  /** Red of the lips: 1 inside, 0 outside, with a cupid's bow. */
  lip(x: number, y: number): number {
    const t = Math.abs(x - this.eye[0]) / (this.mouthHalf * 0.98);
    if (t >= 1.05) return 0;
    const line = this.mouthLineY(x);
    const up = Math.min(0.13 * this.ipd, Math.max(0.05 * this.ipd, this.lipsY.upper - this.lipsY.line)) * 1.25, down = Math.min(0.14 * this.ipd, Math.max(0.055 * this.ipd, this.lipsY.line - this.lipsY.lower)) * 1.55;
    const arch = Math.max(0, 1 - t * t);
    const height = y > line ? up * arch ** 0.75 * (1 - 0.2 * Math.exp(-((t / 0.13) ** 2))) : down * arch ** 0.6;
    return 1 - ease(height - 0.0006, height + 0.0008, Math.abs(y - line));
  }

  zones(p: ArrayLike<number>, wobble: number): FaceZones {
    const { u, v, w } = this.spot(p);
    const a = Math.abs(u);
    const head = ease(-2.75, -2.1, v) * (a < 2.2 ? 1 : 0);
    if (head === 0) return { head: 0, flush: 0, gold: 0, socket: 0, hollow: 0, cheek: 0, beard: 0, lips: 0, scalp: 0, behind: 0, freckles: 0 };
    const front = ease(-1.6, -0.9, w) * head;
    const lips = w > -0.3 ? this.lip(p[0], p[1]) * front : 0;
    const off = 1 - lips;
    const ear = ease(1.1, 1.26, a) * ease(-1.1, -0.8, v) * ease(0.2, -0.06, v) * ease(-0.7, -0.95, w) * head;
    // The beard line drops from the sideburn to the corner of the mouth, and is thin on the cheek.
    const rim = -1.04 + 0.56 * ease(0.72, 1.18, a) + 0.1 * bump(a, 0, 0, 0, 0.35, 1) + 0.09 * wobble;
    const beard = ease(rim + 0.24, rim - 0.42, v) * ease(-1.75, -1.2, w) * head * ease(-2.6, -1.95, v) * off * (1 - 0.8 * ear);
    // Along the cheekbone, from beside the nose up towards the ear. Lower down it would meet the hollow of the cheek
    // and the beard, and the reddest place would be the darkest one too.
    const s = Math.min(1, Math.max(0, ((a - 0.5) * 0.52 + (v + 0.5) * 0.2) / (0.52 ** 2 + 0.2 ** 2)));
    const bone = Math.exp(-(((a - 0.5 - 0.52 * s) / 0.24) ** 2) - ((v + 0.5 - 0.2 * s) / 0.2) ** 2) * (1 - 0.45 * s);
    const flush = front * off * (0.7 * bone + 0.6 * bump(a, v, 0, -0.54, 0.2, 0.17) + 0.2 * bump(a, v, 0, -1.85, 0.3, 0.16)) + 0.6 * ear;
    // Hairline: a low front, receding temples, down past the ear to the nape.
    const temple = 0.16 * bump(a, 0, 0.62, 0, 0.2, 1);
    // Hair that grows here has a hairline already. A painted one of its own would leave bare skin over the fringe.
    const behind = this.behind ? this.behind(p) : 0;
    const scalp = this.behind ? ease(-0.016, 0.009, behind + 0.0015 * wobble) * (1 - ear) * head : Math.max(
      ease(0.98, 1.16, v - temple + 0.045 * wobble - (this.f.haired ? 0.06 : 0)) * ease(1.02, 0.9, a),
      ease(-0.35, -0.6, w + 0.09 * wobble + 0.62 * (1 - Math.min(1, Math.max(-0.4, v)))) * ease(-0.95, -0.55, v + 0.1 * wobble) * (1 - ear) * ease(0.6, 0.9, a),
      ease(-1.3, -1.6, w) * ease(-1.3, -0.95, v + 0.1 * wobble),
    ) * head;
    return {
      head,
      flush,
      gold: front * (0.75 * bump(a, v, 0, 0.75, 0.95, 0.45) + 0.45 * bump(a, v, 0, -0.2, 0.13, 0.3) + 0.25 * bump(a, v, 0.55, -0.32, 0.25, 0.12)),
      socket: front * (0.75 * bump(a, v, 0.52, 0.08, 0.34, 0.18) + 0.35 * bump(a, v, 0.46, -0.24, 0.24, 0.09)),
      cheek: front * bump(a, v, 0.82, -0.85, 0.4, 0.5),
      hollow: front * bump(a, v, 0.74, -1.02, 0.2, 0.34),
      beard: beard * (1 - 0.65 * bump(a, v, 0.62, -0.95, 0.14, 0.14)),
      lips,
      scalp,
      behind,
      freckles: front * off * (1 - scalp) * Math.min(1, bump(a, v, 0.55, -0.42, 0.42, 0.24) + 0.8 * bump(a, v, 0, -0.35, 0.3, 0.25) + 0.25 * bump(a, v, 0, 0.6, 0.8, 0.35)),
    };
  }

  /** Brush direction on the face: around the eyes and mouth, across the forehead, down the nose. */
  flow(p: ArrayLike<number>, out: Vec3): Vec3 {
    const { u, v } = this.spot(p);
    const side = u < 0 ? -1 : 1, a = Math.abs(u);
    let x = 0, y = 0;
    const ring = (cu: number, cv: number, sx: number, sy: number, weight: number): void => {
      const dx = a - cu, dy = v - cv, near = weight * Math.exp(-((dx / sx) ** 2) - (dy / sy) ** 2);
      const l = Math.hypot(dx, dy) + 0.02;
      // Rings meet from both sides, so sum doubled angles instead of plain directions.
      const tx = -dy / l, ty = dx / l;
      x += near * (tx * tx - ty * ty);
      y += near * 2 * tx * ty;
    };
    ring(0.5, 0, 0.5, 0.35, 1.4);
    ring(0, MOUTH, 0.62, 0.42, 1.2);
    const along = (angle: number, weight: number): void => {
      x += weight * Math.cos(2 * angle);
      y += weight * Math.sin(2 * angle);
    };
    along(Math.PI / 2, 1.1 * bump(a, v, 0, -0.3, 0.14, 0.35));
    along(0.12, 1 * ease(0.45, 0.8, v));
    along(-0.95, 0.75 * bump(a, v, 0.85, -0.85, 0.45, 0.6));
    along(-0.35, 0.6 * bump(a, v, 0.35, -1.95, 0.6, 0.3));
    const angle = 0.5 * Math.atan2(y, x);
    out[0] = side * Math.cos(angle);
    out[1] = Math.sin(angle);
    out[2] = 0;
    return out;
  }

  /** Every line drawn on this face. `rand` gives 0..1. */
  marks(dials: Record<PaintDialId, number>, rand: () => number): Mark[] {
    const { ipd } = this;
    const out: Mark[] = [];
    const both = (points: [number, number][], width: number, alpha: number, value: number, tint: readonly [number, number] = [0, 0]): void => {
      if (alpha <= 0.02) return;
      for (const s of [1, -1]) out.push({ path: points.map(([u, v]) => this.place(s * u, v)), width, alpha, value, tint });
    };
    const red = [0.03, 0.012] as const, dark = [0.012, 0.004] as const, pale = [-0.004, 0.004] as const;

    const age = dials.age;
    if (age > 0) {
      const k = age <= 1 ? age : 1 + 0.75 * (age - 1);
      both([[0.3, -0.56], [0.41, -0.72], [0.5, -1.0]], 3.8, 0.3 * k, -0.13, [0.018, 0.004]);
      both([[0.37, -0.52], [0.49, -0.7], [0.58, -0.98]], 4.2, 0.24 * k, 0.07, pale);
      both([[0.09, 0.26], [0.075, 0.48]], 2.4, 0.36 * k, -0.12, dark);
      both([[0.44, -1.24], [0.49, -1.42]], 2.6, 0.32 * k, -0.12, dark);
      both([[0.12, -0.12], [0.3, -0.3], [0.5, -0.36], [0.68, -0.28]], 3, 0.42 * Math.max(0, k - 0.8), -0.13, dark);
      both([[0.56, -0.62], [0.66, -0.86], [0.66, -1.14]], 3, 0.4 * Math.max(0, k - 0.9), -0.12, dark);
      for (const u of [0.07, 0.17, 0.27]) both([[u, -1.0], [u * 1.06, -1.1]], 1.3, 0.4 * Math.max(0, k - 0.9), -0.12, dark);
      for (const v of [0.66, 0.82, 0.97]) both([[0, v + 0.02], [0.35, v], [0.66, v - 0.06]], 2.4, 0.36 * Math.max(0, k - 0.25), -0.12, dark);
      for (const [dv, len] of [[0.05, 0.2], [-0.04, 0.17], [-0.12, 0.13]]) both([[0.84, dv], [0.84 + len, dv * 2 + 0.01]], 1.6, 0.36 * Math.max(0, k - 0.15), -0.12, dark);
      both([[0.8, -0.74], [0.69, -1.06], [0.54, -1.36]], 7.5, 0.3 * Math.max(0, k - 0.3), -0.1, dark);
    }

    // Nose: a light down the bridge, a spark on the tip, dark in the nostrils.
    both([[0.012, 0.04], [0.02, -0.38]], 3, 0.28, 0.1, pale);
    out.push({ path: [this.place(-0.05, -0.52), this.place(0.05, -0.52)], width: 3.2, alpha: 0.42, value: 0.18, tint: pale });
    both([[0.1, -0.74], [0.19, -0.72]], 2.6, 0.42, -0.26, dark);
    both([[0.25, -0.52], [0.29, -0.61], [0.26, -0.7]], 2.2, 0.26, -0.11, [0.018, 0.004]);
    both([[0.055, -0.82], [0.065, -0.98]], 2.2, 0.22, -0.07, dark);
    out.push({ path: [this.place(-0.2, -1.47), this.place(0, -1.45), this.place(0.2, -1.47)], width: 4, alpha: 0.32, value: -0.12, tint: red });

    const e = dials.eyes;
    if (e > 0) {
      for (const side of ['L', 'R'] as const) {
        const [ex, ey] = side === 'L' ? this.f.eyeL : this.f.eyeR;
        const out1 = side === 'L' ? 1 : -1;
        const R = this.f.eyeRadius;
        const inner = (x: number): number => ((x - ex) * out1) / R;
        const arc = (line: [number, number][], from: number, to: number, lift: (t: number) => number): [number, number][] => {
          const q = line.filter(([x]) => inner(x) >= from && inner(x) <= to).map(([x, y]) => [x, y + lift(inner(x)) * ipd] as [number, number]);
          return q.filter((_, i) => i % 4 === 0 || i === q.length - 1);
        };
        const top = this.lidTop[side], bottom = this.lidBottom[side];
        out.push({ path: arc(top, -1, 1, () => 0.012), width: 1.9, alpha: Math.min(0.95, 0.74 * e), value: -0.42, tint: [0.012, 0.006] });
        out.push({ path: arc(top, -0.1, 1, () => 0.022), width: 1.7, alpha: Math.min(0.9, 0.5 * e), value: -0.4, tint: [0.01, 0.004] });
        out.push({ path: arc(top, -0.8, 1, (t) => 0.085 + 0.02 * t), width: 2, alpha: Math.min(0.8, 0.42 * e), value: -0.2, tint: [0.014, 0.004] });
        out.push({ path: arc(top, -0.6, 0.9, () => 0.05), width: 2.2, alpha: 0.3 * Math.min(1.4, e), value: 0.09, tint: pale });
        out.push({ path: arc(bottom, -0.9, 0.95, () => -0.012), width: 1.4, alpha: Math.min(0.8, 0.4 * e), value: -0.17, tint: [0.02, 0.004] });
        out.push({ path: arc(bottom, -0.8, 0.8, () => -0.034), width: 1.7, alpha: 0.3 * Math.min(1.4, e), value: 0.07, tint: pale });
        out.push({ path: arc(bottom, -0.95, 0.6, (t) => -0.13 - 0.05 * (1 - t * t)), width: 2.6, alpha: 0.3 * Math.min(1.2, 0.5 + 0.8 * age) * Math.min(1.2, e), value: -0.1, tint: [0.008, -0.006] });
        const corner = top.reduce((m, q) => (inner(q[0]) < inner(m[0]) ? q : m), top[0]);
        out.push({ path: [[corner[0] - out1 * 0.0008, ey + (corner[1] - ey) * 0.5], [corner[0] + out1 * 0.0014, ey + (corner[1] - ey) * 0.7]], width: 1.8, alpha: 0.55, value: -0.05, tint: [0.045, 0.01] });
      }
    }

    const b = dials.brows;
    if (b > 0) {
      // A man's brow is heavier and lies flatter.
      const heavy = 1 + 0.45 * this.f.masculine, lift = 0.27 - 0.03 * this.f.masculine;
      const arch = (t: number): number => lift + (0.115 - 0.035 * this.f.masculine) * Math.sin(Math.min(1, t * 1.18) * Math.PI * 0.62) - 0.085 * Math.max(0, t - 0.62);
      // Its mass goes in first. Hairs alone look combed on.
      for (const [rise, width] of [[-0.012, 3.6], [0.012, 3]] as const) {
        for (const s of [1, -1]) {
          out.push({ path: [0.04, 0.2, 0.4, 0.6, 0.8, 0.94].map((t) => this.place(s * (0.18 + 0.66 * t), arch(t) + rise * (1 - 0.7 * t))), width: width * heavy, alpha: Math.min(0.6, 0.3 * b), value: -0.2, tint: [0, 0], hair: 0.6 });
        }
      }
      for (const s of [1, -1]) {
        for (let row = 0; row < 4; row++) {
          for (let u = 0.17; u < 0.86; u += 0.021) {
            const t = (u - 0.17) / 0.69;
            const thick = 0.075 * heavy * (1 - 0.72 * t * t) * (0.55 + 0.45 * Math.min(1, t * 7));
            const v = arch(t) + ((row - 1.5) / 1.5) * thick * 0.5 + (rand() - 0.5) * 0.015;
            const angle = 1.15 - 1.25 * Math.min(1, t * 1.6) - 0.35 * Math.max(0, t - 0.6) + (rand() - 0.5) * 0.3 - (row > 1 ? 0.15 : -0.1);
            const len = 0.075 + 0.05 * rand();
            const at = u + (rand() - 0.5) * 0.02;
            out.push({
              path: [this.place(s * at, v), this.place(s * (at + len * Math.cos(angle)), v + len * Math.sin(angle))],
              width: 0.85 + 0.35 * rand(), alpha: Math.min(0.95, b * (0.5 + 0.35 * rand())), value: -0.32 + 0.12 * rand(), tint: [0, 0], hair: 0.85, single: true,
            });
          }
        }
      }
    }

    const l = dials.lips;
    if (l > 0) {
      const m = this.mouth;
      const thin = m.filter((_, i) => i % 5 === 0 || i === m.length - 1);
      out.push({ path: thin, width: 2.1, alpha: Math.min(0.95, 0.55 + 0.3 * l), value: -0.34, tint: [0.004, 0.002] });
      const cx = this.eye[0], H = this.mouthHalf;
      for (const s of [1, -1]) out.push({ path: [[cx + s * H * 0.94, this.mouthLineY(cx + s * H * 0.94)], [cx + s * H * 1.08, this.mouthLineY(cx + s * H) - 0.0008]], width: 2.2, alpha: 0.3, value: -0.11, tint: [0.004, 0.004] });
      const { line, lower } = this.lipsY, low = line - lower;
      out.push({ path: [[cx - H * 0.35, line - low * 0.9], [cx, line - low], [cx + H * 0.3, line - low * 0.9]], width: 2.6, alpha: 0.3 + 0.12 * l, value: 0.13, tint: [0.006, 0.002] });
    }
    return out;
  }
}
