/**
 * The rules that decide where each stroke goes, which way it runs and what colour it carries.
 * Three layers: a block-in with big brushes, the forms, then accents and drawn lines.
 */
import { fbm } from '../skin/noise';
import { LOCAL_VALUE, labToSrgb, shade, srgbToLab, type Mix } from './color';
import { FaceSheet, type FaceZones } from './face';
import { EDGE_REACH, type Relief } from './relief';
import type { PaintDialId, PaintStyle } from './style';
import { readSheet, Stencil, type GarmentPaint, type Sheet } from './stencil';
import { ANY, COVERED, StrokeList, texelIndex, type Canvas, type Mask, type TexelMap } from './texels';
import type { PaintFrame, PaintKind, PaintSurface, Vec3 } from './types';

export interface Painter {
  style: PaintStyle;
  dials: Record<PaintDialId, number>;
  seed: number;
  frame: PaintFrame;
}

const ease = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Small fast generator. Each triangle gets its own, so a slider that moves the body leaves its strokes where they were. */
export function dice(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const nameSeed = (id: string, seed: number): number => {
  let h = Math.imul(seed + 1, 0x9e3779b1);
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  return h;
};
const bell = (r: () => number): number => (r() + r() + r() + r() - 2) * 1.73;

/** Neighbouring colours broken into every area, as Lab offsets: blue-grey, rose, ochre, olive. */
const BREAKS: Record<PaintKind, readonly (readonly [number, number])[]> = {
  cloth: [[-0.014, -0.03], [0.034, 0.012], [0.008, 0.045], [-0.026, 0.024]],
  leather: [[0.032, 0.01], [0.004, 0.032], [-0.008, -0.022], [0.012, 0.026]],
  metal: [[-0.006, -0.03], [0.02, 0.032], [-0.012, 0.004], [0.004, 0.014]],
  skin: [[0.024, 0.013], [0.004, 0.026], [-0.024, 0.002], [0.01, -0.017]],
};
/** Felt is one colour all through, and a hat is small enough to be seen whole. Rose beside olive, which enlivens a coat,
 * is camouflage there, so it gets near neighbours and less of them: slate, russet, straw, moss. */
const FELT = { breaks: [[-0.008, -0.022], [0.018, 0.012], [0.005, 0.03], [-0.01, 0.014]], share: 0.55 } as const;
/** Patches of colour run with the hang of the cloth, this many times longer than wide. Round ones read as camouflage. */
const STREAK: Record<PaintKind, number> = { cloth: 3, leather: 1.6, metal: 1.4, skin: 1 };
/** Width of a colour patch in metres. */
const PATCH: Record<PaintKind, number> = { cloth: 0.1, leather: 0.09, metal: 0.07, skin: 0.045 };
/** The value an open, unfolded area comes out at. It is moved to where a surface shows its own colour. */
const OPEN_VALUE: Record<PaintKind, number> = { cloth: 0.72, leather: 0.72, metal: 0.66, skin: 0.7 };
/** How strongly folds and hollows count. */
const SHAPE: Record<PaintKind, number> = { cloth: 1, leather: 0.9, metal: 1.25, skin: 0.55 };
/** A shoe or a hat is round and open to the sky all over, so what is light on a sleeve is its plain colour. */
/** How much smaller each layer's brush is on the head than on the body. The eyes and mouth take off half again. */
const FACE_BRUSH = [-0.2, -0.15, 0.35] as const;
/** The widest brush a style may bring to a face. Wider ones drag the shadow of the eye down the cheek. */
const FACE_WIDEST = [9.5, 4.6, 1.5] as const;
const FORMED = { open: 0.93, shape: 0.45, rub: 0.3 };

/**
 * A collar that borrows the texture space of the shirt under it folds over itself there, so its
 * dark inside lands in slivers next to its lit outside. Keep such flaps out of deep shadow.
 */
function lightenFlaps(s: PaintSurface, r: Relief, map: TexelMap): Relief {
  if (!map.flaps.includes(1)) return r;
  const near = r.near.slice(), mid = r.mid.slice(), sky = r.sky.slice();
  map.flaps.forEach((flap, t) => {
    if (flap) for (let k = 0; k < 3; k++) {
      const v = r.weld[s.index[t * 3 + k]];
      near[v] = Math.max(near[v], 0.8);
      mid[v] = Math.max(mid[v], 0.65);
      sky[v] = Math.max(sky[v], 0.55);
    }
  });
  return { ...r, near, mid, sky };
}

export class SurfaceRules {
  readonly strokes = new StrokeList();
  private readonly mix: Mix;
  private readonly base: Vec3;
  private readonly hair: Vec3;
  private readonly sheet: FaceSheet | null;
  /** Slow noise per welded vertex: one per broken colour, one for wear, one that roughens the edges of face zones. */
  private readonly patches: Float32Array[];
  private readonly patchy: Float32Array;
  private readonly wobble: Float32Array;
  /** Per welded vertex: nearness to the hands, to the joints that redden or rub pale, and the way the limb or cloth runs. */
  private readonly hands: Float32Array;
  private readonly joints: Float32Array;
  private readonly runs: Float32Array;
  private readonly r: Relief;
  private readonly rows: { joints: Vec3[]; id: string }[];
  private readonly stencil: Stencil | null = null;
  /** Lab of the art at each texel, with single speckles averaged out. */
  private readonly tone: Float32Array | null = null;
  /** The texel at each pixel, kept when a stencil or art has to be looked up. */
  private readonly texelAt: Int32Array | null = null;
  /** Share of the usual broken colour. Small shapes stay cleaner so they can be read. */
  private lively = 1;

  constructor(
    private readonly s: PaintSurface,
    r: Relief,
    private readonly map: TexelMap,
    private readonly k: Painter,
    paint?: GarmentPaint,
    sheets?: Map<string, Sheet>,
  ) {
    r = this.r = lightenFlaps(s, r, map);
    const { style, dials } = k;
    const warm = dials.warmth * 0.03;
    const skin = s.kind === 'skin';
    this.mix = {
      contrast: style.contrast * (0.35 + 0.65 * dials.contrast),
      // Flesh keeps its blood in the shadows whatever the style does with cloth.
      shadow: skin ? [style.shadow[0] * 0.4 + 0.006, style.shadow[1] * 0.3 - 0.012 + warm * 0.4] : [style.shadow[0] + warm * 0.4, style.shadow[1] + warm],
      light: [style.light[0] + warm * 0.15, style.light[1] + warm * 0.6],
      lightChroma: skin ? 0.62 : s.kind === 'metal' ? 0.4 : 0.72,
      halfChroma: skin ? 0.06 : 0.1,
    };
    this.base = srgbToLab(s.color);
    this.hair = srgbToLab(k.frame.hair);
    this.sheet = skin ? new FaceSheet(s, r, k.frame) : null;
    const seed = nameSeed(s.id, k.seed) & 0xffff;
    const field = (f: number, salt: number, octaves: number, streak = 1): Float32Array => {
      const out = new Float32Array(r.count);
      for (let i = 0; i < out.length; i++) out[i] = fbm(r.pos[i * 3], r.pos[i * 3 + 1] / streak, r.pos[i * 3 + 2], f, seed + salt, octaves);
      return out;
    };
    this.patches = BREAKS[s.kind].map((_, i) => field(0.55 / PATCH[s.kind], 31 * i, 2, STREAK[s.kind]));
    this.patchy = skin ? new Float32Array(r.count) : field(26, 7, 3);
    this.wobble = skin ? field(70, 5, 2) : this.patchy;
    this.rows = k.frame.limbs;
    this.hands = new Float32Array(r.count);
    this.joints = new Float32Array(r.count);
    this.runs = new Float32Array(r.count * 3);
    const p: Vec3 = [0, 0, 0], n: Vec3 = [0, 0, 0], run: Vec3 = [0, 0, 0];
    const near = (id: 'arm' | 'leg', joint: number, radius: number): number => this.nearJoint(p, id, joint, radius);
    for (let i = 0; i < r.count; i++) {
      for (let d = 0; d < 3; d++) {
        p[d] = r.pos[i * 3 + d];
        n[d] = r.nrm[i * 3 + d];
      }
      if (skin) {
        this.hands[i] = near('arm', 2, 0.075) + near('arm', 3, 0.09);
        this.joints[i] = Math.max(near('arm', 1, 0.05), near('leg', 1, 0.075), near('leg', 3, 0.07));
      } else this.joints[i] = 0.5 * near('arm', 1, 0.06) + 0.45 * near('leg', 1, 0.09) + 0.3 * near('arm', 0, 0.07);
      this.flow(p, n, run);
      this.runs.set(run, i * 3);
    }
    if (skin || (!s.art && !paint)) return;
    this.texelAt = texelIndex(map);
    if (s.art) this.tone = this.readTone(s.art);
    if (paint) {
      const sheet = sheets?.get(s.id) ?? readSheet(s, r, k.frame, this.runs);
      sheets?.set(s.id, sheet);
      const [length, width] = style.brushes[s.kind][1];
      this.stencil = new Stencil(s, map, sheet, paint, this.base, [(length * dials.size) / 1000, (width * dials.size) / 1000]);
    }
  }

  private readTone(art: NonNullable<PaintSurface['art']>): Float32Array {
    const { at, count, size } = this.map, out = new Float32Array(count * 3);
    // About one pixel of the art either side: dithering averages out, a drawn line does not.
    const sx = art.width / size, sy = art.height / size, reach = Math.max(1, Math.round(Math.max(1, 1 / sx) * 0.7)) * Math.max(sx, 1);
    for (let i = 0; i < count; i++) {
      const x = (at[i] % size) + 0.5, y = Math.floor(at[i] / size) + 0.5;
      const mean: Vec3 = [0, 0, 0];
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const px = clamp(Math.floor(x * sx + dx * reach), 0, art.width - 1), py = clamp(Math.floor(y * sy + dy * reach), 0, art.height - 1);
        const o = (py * art.width + px) * 4, w = dx || dy ? 1 / 16 : 0.5;
        for (let d = 0; d < 3; d++) mean[d] += (w * art.data[o + d]) / 255;
      }
      out.set(srgbToLab(mean), i * 3);
    }
    return out;
  }

  /** What holds the strokes in place while they are stamped. */
  mask(): Mask {
    const keep = this.k.dials.edges;
    return { region: this.stencil?.region, tone: keep > 0.02 ? this.tone : null, fade: [0.085 / keep, 0.15 / keep] };
  }

  private texel(u: number, v: number): number {
    const { size } = this.map;
    return this.texelAt ? this.texelAt[clamp(Math.floor(v * size), 0, size - 1) * size + clamp(Math.floor(u * size), 0, size - 1)] : -1;
  }

  /** The colour already on the surface at a texture position, or the plain colour. */
  private under(u: number, v: number, out: Vec3): Vec3 {
    const art = this.s.art;
    const at = this.tone ? this.texel(u, v) : -1;
    if (at >= 0) {
      for (let d = 0; d < 3; d++) out[d] = this.tone![at * 3 + d];
      return out;
    }
    if (!art) {
      out[0] = this.base[0];
      out[1] = this.base[1];
      out[2] = this.base[2];
      return out;
    }
    const x = clamp(Math.floor(u * art.width), 0, art.width - 1), y = clamp(Math.floor(v * art.height), 0, art.height - 1);
    const o = (y * art.width + x) * 4;
    const lab = srgbToLab([art.data[o] / 255, art.data[o + 1] / 255, art.data[o + 2] / 255]);
    out[0] = lab[0];
    out[1] = lab[1];
    out[2] = lab[2];
    return out;
  }

  /** Which way cloth hangs or a limb runs here. */
  private flow(p: Vec3, n: Vec3, out: Vec3): Vec3 {
    let best = Infinity;
    out[0] = 0;
    out[1] = -1;
    out[2] = 0;
    for (const { joints, id } of this.rows) {
      const girth = id === 'spine' ? 0.17 : id === 'leg' ? 0.1 : 0.065;
      for (let j = 0; j + 1 < joints.length; j++) {
        const a = joints[j], b = joints[j + 1];
        const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], l2 = dx * dx + dy * dy + dz * dz || 1e-6;
        const t = clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy + (p[2] - a[2]) * dz) / l2, 0, 1);
        const d = Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy, p[2] - a[2] - t * dz) / girth;
        if (d >= best) continue;
        best = d;
        const l = Math.sqrt(l2);
        out[0] = dx / l;
        out[1] = dy / l;
        out[2] = dz / l;
      }
    }
    if (this.s.kind !== 'skin' && Math.abs(p[0]) < 0.2) {
      // Off the arms, cloth hangs.
      out[0] = 0;
      out[1] = -1;
      out[2] = 0;
    }
    const h = out[0] * n[0] + out[1] * n[1] + out[2] * n[2];
    for (let d = 0; d < 3; d++) out[d] -= h * n[d];
    const l = Math.hypot(out[0], out[1], out[2]);
    if (l < 0.08) {
      // Facing straight along the limb (a shoulder top, a toe): run across instead.
      out[0] = n[1];
      out[1] = -n[0];
      out[2] = 0;
      const m = Math.hypot(out[0], out[1]) || 1;
      out[0] /= m;
      out[1] /= m;
    } else for (let d = 0; d < 3; d++) out[d] /= l;
    return out;
  }

  private nearJoint(p: Vec3, id: 'arm' | 'leg', joint: number, radius: number): number {
    let w = 0;
    for (const row of this.rows) {
      const j = row.id === id ? row.joints[joint] : undefined;
      if (j) w = Math.max(w, Math.exp(-(((p[0] - j[0]) ** 2 + (p[1] - j[1]) ** 2 + (p[2] - j[2]) ** 2) / radius ** 2)));
    }
    return w;
  }

  /** Light and shadow at a place, before any stroke-to-stroke variation. 0 dark, 1 light. */
  private value(n: Vec3, fine: number, broad: number, near: number, mid: number, sky: number): number {
    const { kind } = this.s;
    const shape = SHAPE[kind] * (this.s.formed ? FORMED.shape : 1) * (kind === 'skin' ? 1 : 0.4 + 0.6 * this.k.dials.folds);
    let v = 0.1 + 0.4 * sky ** 0.8 * (1.1 + 0.25 * n[1]) + 0.16 * mid + 0.14 * near + 0.05 * n[1] + shape * (0.15 * Math.tanh(broad / 14) + 0.1 * Math.tanh(fine / 30));
    if (kind === 'metal') {
      // Polished plate mirrors its surroundings: a dark band where it looks at the horizon, light above.
      v += 0.2 * ease(0.05, 0.6, n[1]) - 0.2 * Math.exp(-(((n[1] + 0.12) / 0.2) ** 2)) + 0.08 * ease(-0.4, -0.9, n[1]);
    }
    // Cloth under other cloth keeps some light: it shows as soon as the figure moves.
    if (kind === 'cloth') v = Math.max(v, 0.24 + 0.4 * v);
    return LOCAL_VALUE + (v - (this.s.formed ? FORMED.open : OPEN_VALUE[kind])) * this.k.dials.form;
  }

  /** Shadow on a head stays open. Hollow cheeks and eye corners painted as dark as they are deep look bruised once
   * the scene's own light falls on them. Lines drawn on the face go darker than this. */
  private open(v: number, zones: FaceZones | null): number {
    return zones && v < 0.58 ? v + (0.5 + 0.35 * zones.cheek) * zones.head * (0.58 - v) : v;
  }

  /** Mix the colour of one stroke. `lab` holds the colour under it and is overwritten. */
  private colour(lab: Vec3, p: Vec3, n: Vec3, v: number, zones: FaceZones | null, edge: number, mixed: (field: Float32Array) => number, r: () => number, out: Vec3): Vec3 {
    const { kind } = this.s;
    const { dials, style, frame } = this.k;
    const felt = kind === 'cloth' && this.s.formed, set = felt ? FELT.breaks : BREAKS[kind];
    let pick = 0, top = -Infinity;
    for (let i = 0; i < set.length; i++) {
      const w = mixed(this.patches[i]) + 0.34 * r();
      if (w > top) {
        top = w;
        pick = i;
      }
    }
    // Broken colour shows in the half-tones. Deep shadow and full light stay pure.
    const half = clamp(1 - 0.75 * Math.abs(2 * clamp(v, 0, 1) - 1.05) ** 2, 0.1, 1);
    let much = this.lively * (felt ? FELT.share : 1) * style.breaks * dials.breaks * half * (0.25 + 0.9 * r()) * (0.55 + 0.6 * lab[0]);
    let da = 0, db = 0;
    if (kind === 'skin') {
      const { flush, sallow, veins } = dials;
      const hand = mixed(this.hands), joint = mixed(this.joints);
      const lively = 0.7 + 0.6 * r();
      const z = zones;
      // Blood shows through in patches. An even spot of it reads as rouge.
      const patch = z ? clamp(0.8 + 1.1 * mixed(this.wobble), 0.25, 1.4) : 1;
      const red = flush * lively * (0.6 * Math.min(1, hand) + 0.45 * joint + (z ? z.flush * patch : 0)) * (0.5 + 0.5 * lab[0]);
      const gold = sallow * lively * (z ? z.gold : 0.12);
      const cool = veins * lively * (z ? 0.8 * z.socket + 0.3 * z.hollow : 0) + 0.06 * veins * (z ? z.beard * Math.min(1, dials.stubble) : 0);
      da += 0.036 * red - 0.003 * gold + 0.002 * cool;
      db += 0.015 * red + 0.022 * gold - 0.026 * cool;
      v += 0.02 * gold - 0.008 * red;
      if (z) {
        much *= 0.6 - 0.15 * z.head;
        // The sides of a head turn away into a cooler half-tone.
        const side = z.head * ease(0.45, 0.95, Math.abs(n[0])), turn = z.head * (r() - 0.5) * style.breaks;
        da += 0.012 * turn;
        db += 0.02 * turn;
        v -= 0.035 * side * (1 - 0.6 * z.cheek) * dials.form;
        db -= 0.006 * side;
        const beard = z.beard * dials.stubble;
        v -= 0.07 * z.socket * (0.4 + 0.6 * dials.eyes) + 0.05 * beard * (1 - 0.6 * z.cheek) + 0.05 * z.hollow * Math.max(0, dials.age - 0.4);
        da -= 0.009 * beard;
        db -= 0.012 * beard;
        const lip = z.lips * dials.lips;
        // Where the lips meet it goes dark, not red.
        da += 0.034 * lip * ease(0.05, 0.45, v);
        db += 0.002 * lip;
        v -= 0.13 * lip;
      }
    } else {
      // Knees, elbows, shoulders and edges rub pale. Mud climbs from the ground.
      const rub = dials.wear * (mixed(this.joints) + 0.4 * (this.s.formed ? FORMED.rub : 1) * ease(0.03, 0.004, edge));
      const patchy = 0.5 + 0.5 * mixed(this.patchy);
      const worn = clamp(rub * (0.35 + 1.1 * patchy), 0, 1);
      lab[0] += (0.72 - lab[0]) * 0.32 * worn;
      lab[1] *= 1 - 0.35 * worn;
      lab[2] *= 1 - 0.3 * worn;
      const up = (p[1] - frame.groundY) / frame.heightM;
      const mud = clamp(dials.dirt * (1.25 * ease(0.34, 0.0, up) + 0.3 * ease(0.02, 0.0, edge) * ease(0.6, 0.2, up)) * (0.25 + 1.2 * patchy), 0, 0.85);
      lab[0] += (0.36 - lab[0]) * 0.62 * mud;
      lab[1] += (0.014 - lab[1]) * 0.8 * mud;
      lab[2] += (0.042 - lab[2]) * 0.8 * mud;
    }
    const [ba, bb] = set[pick], chroma = Math.hypot(lab[1], lab[2]);
    // Against a strong colour the opposite hue only makes grey. Neighbouring hues may go all the way.
    if (kind !== 'skin' && ba * lab[1] + bb * lab[2] < 0) much *= 1 - 0.65 * Math.min(1, chroma / 0.055);
    da += ba * much;
    db += bb * much;
    lab[1] += da;
    lab[2] += db;
    shade(lab, v, this.mix, out);
    const crop = zones ? zones.scalp * Math.min(1, dials.crop) : 0;
    if (crop > 0.02) {
      // Hair is laid in over the scalp in its own colour.
      // Under grown hair it lies in the shadow of the locks.
      const strand = shade([...this.hair], v - (this.k.frame.hairline ? 0.4 : 0.2) + 0.26 * (r() - 0.5), { ...this.mix, shadow: [0.004, 0.004] }, [0, 0, 0]);
      for (let d = 0; d < 3; d++) out[d] += (strand[d] - out[d]) * crop;
    }
    const lit = 1 + 0.06 * (r() - 0.5);
    // Sky from above, bounce from below.
    const c = labToSrgb(clamp(out[0] * lit, 0.02, 0.985), out[1] - 0.003 * n[1], out[2] - 0.009 * n[1]);
    out[0] = c[0];
    out[1] = c[1];
    out[2] = c[2];
    return out;
  }

  /** Bare canvas under the strokes, one colour per corner, so a gap shows the area's own shadow colour. */
  ground(): Float32Array {
    const { s, r } = this;
    const nv = s.positions.length / 3;
    const c = new Float32Array(nv * 3);
    const lab: Vec3 = [0, 0, 0], out: Vec3 = [0, 0, 0], p: Vec3 = [0, 0, 0], n: Vec3 = [0, 0, 0];
    const flat = (): number => 0.4;
    for (let i = 0; i < nv; i++) {
      const w = r.weld[i];
      for (let d = 0; d < 3; d++) {
        p[d] = r.pos[w * 3 + d];
        n[d] = r.nrm[w * 3 + d];
      }
      this.under(s.uv[i * 2], s.uv[i * 2 + 1], lab);
      const zones = this.sheet ? this.sheet.zones(p, this.wobble[w]) : null;
      const v = this.open(this.value(n, r.fine[w], r.broad[w], r.near[w], r.mid[w], r.sky[w]), zones) - 0.05;
      this.colour(lab, p, n, v, zones, r.edge[w], (f) => f[w], flat, out);
      c.set(out, i * 3);
    }
    return c;
  }

  /** Scatter one layer over the surface. Yields every few hundred triangles so a page can stay responsive. */
  *layer(layer: 0 | 1 | 2): Generator<void> {
    const { s, r, map, sheet } = this;
    const { style, dials, seed } = this.k;
    const [length, width] = style.brushes[s.kind][layer];
    const L0 = (length * dials.size) / 1000, W0 = (width * dials.size) / 1000;
    const { index: tri, uv } = s, { weld, pos, nrm } = r;
    const skin = s.kind === 'skin';
    const key = nameSeed(s.id, seed) + layer * 7919;
    const p: Vec3 = [0, 0, 0], n: Vec3 = [0, 0, 0], t: Vec3 = [0, 0, 0], down: Vec3 = [0, 0, 0], lab: Vec3 = [0, 0, 0], rgb: Vec3 = [0, 0, 0];
    const gate = skin ? 26 : 16;
    for (let q = 0; q < tri.length; q += 3) {
      if (q % 1200 === 0) yield;
      if (!map.owned[q / 3]) continue;
      const a = weld[tri[q]], b = weld[tri[q + 1]], c = weld[tri[q + 2]];
      // Skin shut in under clothes keeps its ground colour. Nobody sees the strokes.
      if (skin && r.sky[a] + r.sky[b] + r.sky[c] < 0.015 && r.near[a] + r.near[b] + r.near[c] < 1.2) continue;
      const ux = pos[b * 3] - pos[a * 3], uy = pos[b * 3 + 1] - pos[a * 3 + 1], uz = pos[b * 3 + 2] - pos[a * 3 + 2];
      const vx = pos[c * 3] - pos[a * 3], vy = pos[c * 3 + 1] - pos[a * 3 + 1], vz = pos[c * 3 + 2] - pos[a * 3 + 2];
      const area = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
      const mid: Vec3 = [(pos[a * 3] + pos[b * 3] + pos[c * 3]) / 3, (pos[a * 3 + 1] + pos[b * 3 + 1] + pos[c * 3 + 1]) / 3, (pos[a * 3 + 2] + pos[b * 3 + 2] + pos[c * 3 + 2]) / 3];
      let scale = 1;
      if (sheet) {
        const spot = sheet.spot(mid);
        const head = ease(-2.75, -2.1, spot.v);
        // Smaller brushes on the face, smallest at the eyes and mouth. Hands and feet in between.
        const focus = head * ease(-0.9, -0.4, spot.w) * Math.max(Math.exp(-(((Math.abs(spot.u) - 0.5) / 0.38) ** 2) - (spot.v / 0.24) ** 2), Math.exp(-((spot.u / 0.5) ** 2) - ((spot.v + 1.17) / 0.22) ** 2));
        scale = (1 - FACE_BRUSH[layer] * head) * (1 - (1 - Math.min(1, FACE_WIDEST[layer] / width)) * head) * (1 - 0.5 * focus);
        if (head < 0.5) scale *= 1 - 0.38 * Math.min(1, 1.15 * this.hands[a]);
      }
      const L = L0 * scale, W = W0 * scale;
      const r0 = dice(Math.imul(q / 3 + 1, 0x9e3779b1) ^ key);
      const count = Math.floor((area * style.cover[layer]) / (L * W) + r0());
      for (let k = 0; k < count; k++) {
        let u = r0(), v = r0();
        if (u + v > 1) {
          u = 1 - u;
          v = 1 - v;
        }
        const w = 1 - u - v;
        let nl = 0;
        for (let d = 0; d < 3; d++) {
          p[d] = w * pos[a * 3 + d] + u * pos[b * 3 + d] + v * pos[c * 3 + d];
          n[d] = w * nrm[a * 3 + d] + u * nrm[b * 3 + d] + v * nrm[c * 3 + d];
          nl += n[d] * n[d];
        }
        nl = Math.sqrt(nl) || 1;
        for (let d = 0; d < 3; d++) n[d] /= nl;
        const mixed = (x: Float32Array): number => w * x[a] + u * x[b] + v * x[c];
        const fine = mixed(r.fine), near = mixed(r.near), sky = mixed(r.sky);
        const ridge = fine > gate, hollow = fine < -gate;
        // Accents belong on ridges, in hollows and in hair. Settle that before working anything out.
        const idle = layer === 2 && !ridge && !hollow;
        if (idle && !this.k.dials.crop && r0() > 0.06) continue;
        const broad = mixed(r.broad), edge = mixed(r.edge);
        const zones = sheet ? sheet.zones(p, mixed(this.wobble)) : null;
        const known = this.k.frame.hairline !== undefined;
        // Single hairs thin out towards the forehead, over a wash of their colour that fades with them.
        const dense = zones && known ? zones.scalp : 1;
        const strand = zones !== null && (known ? this.k.dials.crop > 0.3 && dense > 0.12 && (dense > 0.97 || (layer > 0 && r0() < dense ** 1.5)) : zones.scalp * this.k.dials.crop > (this.k.frame.haired ? 0.8 : 0.5));
        // Loose dabs of the wash would look like dirt on the forehead.
        if (layer === 2 && !strand && zones && known && dense * this.k.dials.crop > 0.03) continue;
        // Hair goes on after the skin around it. Skin laid over it would leave flecks in front of the hairline.
        const over = known && strand ? 1 : 0;
        let value = this.open(this.value(n, fine, broad, near, mixed(r.mid), sky), zones);
        let alpha = style.opacity[layer] * (0.8 + 0.2 * r0());
        if (layer === 2) {
          if (idle && !strand && this.k.dials.crop && r0() > 0.06) continue;
          const g = clamp((Math.abs(fine) - gate) / 40, 0, 1);
          const push = skin ? 0.55 : s.kind === 'metal' ? 1.2 : s.formed ? FORMED.shape : 1;
          value += (ridge ? 0.1 + 0.16 * g : hollow ? -0.1 - 0.18 * g : 0) * push * (skin ? 1 : dials.folds) * dials.form;
          alpha *= strand ? 0.9 : 0.35 + 0.65 * g;
          if (skin && !strand && sheet && zones && zones.head > 0.5) alpha *= 0.6;
        }
        // Strokes on a face differ in warmth more than in value. Steps of light leave dark blots on a cheek.
        const face = zones && !strand ? zones.head : 0;
        value += bell(r0) * style.flicker[layer] * (1 - 0.35 * face);
        const step = style.steps[layer] * (1 - 0.8 * face);
        value += step * (Math.round(value * 6) / 6 - value);

        // Along the fold where there is one, along the limb or the hang of the cloth where not.
        const onFace = zones !== null && zones.head > 0.5 && !strand;
        if (onFace && sheet) sheet.flow(p, down);
        else if (strand) {
          down[0] = p[0] * 3;
          down[1] = -1;
          down[2] = -0.6;
        } else for (let d = 0; d < 3; d++) down[d] = w * this.runs[a * 3 + d] + u * this.runs[b * 3 + d] + v * this.runs[c * 3 + d];
        let h = down[0] * n[0] + down[1] * n[1] + down[2] * n[2];
        for (let d = 0; d < 3; d++) down[d] -= h * n[d];
        const dl = Math.hypot(down[0], down[1], down[2]) || 1;
        for (let d = 0; d < 3; d++) down[d] /= dl;
        const near3 = w > u && w > v ? a : u > v ? b : c;
        const sure = strand ? 0 : clamp(mixed(r.certain) / (skin ? 40 : 14), 0, onFace ? 0.45 : 1);
        const sign = r.fold[near3 * 3] * down[0] + r.fold[near3 * 3 + 1] * down[1] + r.fold[near3 * 3 + 2] * down[2] < 0 ? -1 : 1;
        for (let d = 0; d < 3; d++) t[d] = sign * r.fold[near3 * 3 + d] * sure + down[d] * (1 - sure) * 0.8;
        h = t[0] * n[0] + t[1] * n[1] + t[2] * n[2];
        for (let d = 0; d < 3; d++) t[d] -= h * n[d];
        const tl = Math.hypot(t[0], t[1], t[2]) || 1;
        const turn = bell(r0) * style.stray[layer] * (strand ? 0.5 : 1);
        const co = Math.cos(turn) / tl, si = Math.sin(turn) / tl;
        const tx = t[0], ty = t[1], tz = t[2];
        t[0] = co * tx + si * (n[1] * tz - n[2] * ty);
        t[1] = co * ty + si * (n[2] * tx - n[0] * tz);
        t[2] = co * tz + si * (n[0] * ty - n[1] * tx);

        const tu = w * uv[tri[q] * 2] + u * uv[tri[q + 1] * 2] + v * uv[tri[q + 2] * 2], tv = w * uv[tri[q] * 2 + 1] + u * uv[tri[q + 1] * 2 + 1] + v * uv[tri[q + 2] * 2 + 1];
        this.under(tu, tv, lab);
        const tone: Vec3 | null = this.tone && [...lab];
        if (this.stencil) {
          const at = this.texel(tu, tv);
          if (at >= 0) {
            // Another ink covers this spot, and gets strokes of its own.
            if (this.stencil.region[at]) continue;
            value += this.stencil.press(at) * dials.form;
          }
        }
        if (over) {
          zones!.scalp = 0.5 + 0.5 * dense;
          alpha *= 0.25 + 0.75 * dense;
        }
        this.colour(lab, p, n, value, zones, edge, mixed, r0, rgb);
        // Strokes shorten towards an edge so they do not smear past it.
        let room = skin || edge >= EDGE_REACH ? 1 : clamp(0.45 + edge / L, 0.45, 1);
        // Neither do strokes from under a collar or a lapel reach out into the light.
        if (!skin) room *= 0.3 + 0.7 * ease(0.02, 0.24, mixed(r.sky));
        // Short, fine hairs at the hairline. None from further back reaches far over it.
        let half = 0.5 * L * room * Math.exp(0.22 * bell(r0)) * (strand ? 1.5 : 1), thin = 1;
        if (over) {
          half = Math.min(half, Math.max(0.0035, zones!.behind + 0.004) * (0.7 + 0.6 * r0()));
          thin = 0.3 + 0.7 * ease(-0.004, 0.022, zones!.behind);
        }
        this.strokes.add(
          p, n, t,
          half, 0.5 * W * thin * Math.exp(0.2 * bell(r0)),
          alpha, r0(), rgb, style.thick * dials.ridge * thin * (layer === 0 ? 0.7 : 1), (r0() - 0.5) * 0.9, layer + over + 0.62 * r0() + 0.35 * clamp(value, 0, 1),
          this.stencil ? 0 : ANY, tone,
        );
      }
    }
  }

  /**
   * Strokes in the stencilled inks. They follow the edge or the weave and are cut to fit, but land
   * as loosely as any others: the stencil keeps what falls outside.
   */
  *inlay(): Generator<void> {
    const { stencil, map, s, r } = this;
    if (!stencil) return;
    const { style, dials, seed } = this.k;
    const { index: tri } = s, { weld } = r, { region, inks, sheet } = stencil;
    const key = nameSeed(s.id + '.inlay', seed);
    const lab: Vec3 = [0, 0, 0], rgb: Vec3 = [0, 0, 0], t: Vec3 = [0, 0, 0];
    this.lively = 0.55;
    for (let i = 0; i < map.count; i++) {
      if (i % 20000 === 0) yield;
      if (!region[i]) continue;
      const ink = inks[region[i] - 1], [L, W] = ink.brush, q = map.tri[i];
      const texel = (sheet.panels[sheet.panel[q]].metres / map.size) ** 2;
      const r0 = dice(Math.imul(map.at[i] + 1, 0x9e3779b1) ^ key);
      for (let k = Math.floor(((W < 0.0016 ? 2 : 3.4) * texel) / (L * W) + r0()); k > 0; k--) {
        const a = weld[tri[q * 3]], b = weld[tri[q * 3 + 1]], c = weld[tri[q * 3 + 2]], u = map.wa[i], v = map.wb[i], w = 1 - u - v;
        const mixed = (x: Float32Array): number => u * x[a] + v * x[b] + w * x[c];
        const p: Vec3 = [map.pos[i * 3], map.pos[i * 3 + 1], map.pos[i * 3 + 2]], n: Vec3 = [map.nrm[i * 3], map.nrm[i * 3 + 1], map.nrm[i * 3 + 2]];
        const fine = mixed(r.fine), late = r0();
        let value = this.value(n, fine, mixed(r.broad), mixed(r.near), mixed(r.mid), mixed(r.sky)) + bell(r0) * style.flicker[1] * 1.3;
        // The last strokes catch the folds, as the accents do on bare cloth.
        if (late > 0.6) value += clamp(fine / 160, -0.14, 0.14) * dials.folds * dials.form;
        for (let d = 0; d < 3; d++) lab[d] = ink.lab[d];
        this.colour(lab, p, n, value, null, mixed(r.edge), mixed, r0, rgb);
        stencil.direction(i, t);
        let h = t[0] * n[0] + t[1] * n[1] + t[2] * n[2];
        for (let d = 0; d < 3; d++) t[d] -= h * n[d];
        h = Math.hypot(...t) || 1;
        const turn = bell(r0) * style.stray[1] * 0.8 + (ink.run === 'out' && r0() < 0.5 ? Math.PI : 0), co = Math.cos(turn) / h, si = Math.sin(turn) / h;
        const [x, y, z] = t;
        t[0] = co * x + si * (n[1] * z - n[2] * y);
        t[1] = co * y + si * (n[2] * x - n[0] * z);
        t[2] = co * z + si * (n[0] * y - n[1] * x);
        this.strokes.add(
          p, n, t, 0.5 * L * Math.exp(0.25 * bell(r0)), 0.5 * W * Math.exp(0.2 * bell(r0)), 0.72 + 0.24 * r0(), r0(), rgb,
          style.thick * dials.ridge * 1.1, (r0() - 0.5) * 0.6, late < 0.6 ? 1 + 0.9 * r0() : 2 + 0.9 * r0(), region[i],
        );
      }
    }
    this.lively = 1;
  }

  /** Fill what still shows between strokes, and finish the stencil's borders and relief. */
  finish(canvas: Canvas): void {
    const { stencil, tone, map, s, r } = this;
    if (!stencil && !tone) return;
    const { rgb, left, height } = canvas, { index: tri } = s, { weld } = r;
    const lab: Vec3 = [0, 0, 0], out: Vec3 = [0, 0, 0], flat = (): number => 0.4;
    for (let i = 0; i < map.count; i++) {
      const ink = stencil && stencil.region[i] ? stencil.inks[stencil.region[i] - 1] : null;
      if (ink) height[i] += 0.45 * ink.lift;
      if (left[i] < COVERED) continue;
      const q = map.tri[i] * 3, a = weld[tri[q]], b = weld[tri[q + 1]], c = weld[tri[q + 2]], u = map.wa[i], v = map.wb[i], w = 1 - u - v;
      const mixed = (x: Float32Array): number => u * x[a] + v * x[b] + w * x[c];
      const p: Vec3 = [map.pos[i * 3], map.pos[i * 3 + 1], map.pos[i * 3 + 2]], n: Vec3 = [map.nrm[i * 3], map.nrm[i * 3 + 1], map.nrm[i * 3 + 2]];
      for (let d = 0; d < 3; d++) lab[d] = ink ? ink.lab[d] : tone ? tone[i * 3 + d] : this.base[d];
      const value = this.value(n, mixed(r.fine), mixed(r.broad), mixed(r.near), mixed(r.mid), mixed(r.sky)) - 0.05 + (stencil ? stencil.press(i) * this.k.dials.form : 0);
      this.colour(lab, p, n, value, null, mixed(r.edge), mixed, flat, out);
      for (let d = 0; d < 3; d++) rgb[i * 3 + d] += left[i] * out[d];
      left[i] = 0;
    }
    stencil?.blendBorders(rgb, this.texelAt!);
  }

  /** The drawn layer: lids, lips, brows and creases on a face, seams and hems on cloth. */
  lines(): void {
    if (this.s.kind === 'skin') this.faceLines();
    else this.tailoring();
  }

  private faceLines(): void {
    const { sheet, r, s } = this;
    if (!sheet) return;
    const { dials, seed } = this.k;
    const rand = dice(nameSeed(s.id + '.lines', seed));
    const unit = sheet.ipd / 0.063;
    const fixed = (): number => 0.5;
    const rgb: Vec3 = [0, 0, 0], lab: Vec3 = [0, 0, 0];
    const put = (x: number, y: number, dx: number, dy: number, half: number, width: number, alpha: number, shift: number, tint: readonly [number, number], hair: number, order: number): void => {
      const d = sheet.drop(x, y);
      if (!d) return;
      const { p, n, tri, a, b } = d, c = 1 - a - b;
      const w = [r.weld[s.index[tri * 3]], r.weld[s.index[tri * 3 + 1]], r.weld[s.index[tri * 3 + 2]]];
      const mixed = (f: Float32Array): number => a * f[w[0]] + b * f[w[1]] + c * f[w[2]];
      const t: Vec3 = [dx, dy, 0];
      const h = t[0] * n[0] + t[1] * n[1];
      for (let k = 0; k < 3; k++) t[k] -= h * n[k];
      const l = Math.hypot(...t) || 1;
      for (let k = 0; k < 3; k++) t[k] /= l;
      const uv = s.uv, i = s.index;
      this.under(a * uv[i[tri * 3] * 2] + b * uv[i[tri * 3 + 1] * 2] + c * uv[i[tri * 3 + 2] * 2], a * uv[i[tri * 3] * 2 + 1] + b * uv[i[tri * 3 + 1] * 2 + 1] + c * uv[i[tri * 3 + 2] * 2 + 1], lab);
      for (let k = 0; k < 3; k++) lab[k] += (this.hair[k] - lab[k]) * hair;
      lab[1] += tint[0];
      lab[2] += tint[1];
      const zones = sheet.zones(p, 0);
      const v = this.open(this.value(n, 0, mixed(r.broad), mixed(r.near), mixed(r.mid), mixed(r.sky)), zones) + shift;
      zones.scalp = 0;
      if (hair) zones.beard = zones.socket = 0;
      this.colour(lab, p, n, v, zones, EDGE_REACH, mixed, fixed, rgb);
      this.strokes.add(p, n, t, half, width, alpha, rand(), rgb, 0.25, 0, order);
    };

    if (dials.freckles > 0) {
      const { chinY } = this.k.frame;
      const tri = s.index;
      for (let q = 0; q < tri.length; q += 3) {
        const a = r.weld[tri[q]] * 3, b = r.weld[tri[q + 1]] * 3, c = r.weld[tri[q + 2]] * 3;
        if (r.pos[a + 1] < chinY) continue;
        const area = 0.5 * Math.abs((r.pos[b] - r.pos[a]) * (r.pos[c + 1] - r.pos[a + 1]) - (r.pos[b + 1] - r.pos[a + 1]) * (r.pos[c] - r.pos[a]));
        for (let k = Math.floor(area * 90000 * dials.freckles + rand()); k > 0; k--) {
          let u = rand(), v = rand();
          if (u + v > 1) {
            u = 1 - u;
            v = 1 - v;
          }
          const x = r.pos[a] * (1 - u - v) + r.pos[b] * u + r.pos[c] * v, y = r.pos[a + 1] * (1 - u - v) + r.pos[b + 1] * u + r.pos[c + 1] * v;
          const d = sheet.drop(x, y);
          if (!d || rand() > sheet.zones(d.p, 0).freckles) continue;
          const size = (0.45 + 0.75 * rand() ** 2) * 0.001 * unit;
          put(x, y, 1, rand() - 0.5, size * 1.25, size, 0.3 + 0.35 * rand(), -0.17, [0.018, 0.026], 0, 3 + rand());
        }
      }
    }
    if (dials.stubble > 0.05) {
      const [left, low] = sheet.place(-1.05, -2.3), [right, high] = sheet.place(1.05, -0.8);
      const n = Math.round(11000 * dials.stubble);
      for (let k = 0; k < n; k++) {
        const x = left + (right - left) * rand(), y = low + (high - low) * rand();
        const d = sheet.drop(x, y);
        if (!d || rand() > sheet.zones(d.p, 0).beard) continue;
        put(x, y, (x - sheet.eye[0]) * 6 + (rand() - 0.5) * 0.9, -1, (0.5 + 0.55 * rand()) * 0.001 * unit, 0.00034 * unit, 0.1 + 0.2 * rand(), -0.16, [0, 0], 0.5, 3 + rand());
      }
    }
    for (const m of sheet.marks(dials, rand)) {
      const width = (m.width * unit) / 1000;
      const { path } = m;
      if (path.length < 2) continue;
      if (m.single) {
        const [a, b] = [path[0], path[path.length - 1]];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        put((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, b[0] - a[0], b[1] - a[1], len / 2, width / 2, m.alpha, m.value, m.tint, m.hair ?? 0, 5 + rand());
        continue;
      }
      let total = 0;
      for (let i = 1; i < path.length; i++) total += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
      const step = Math.max(0.0011 * unit, width * 0.9);
      let i = 1, done = 0;
      for (let g = step * 0.3; g < total; g += step) {
        let seg = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
        while (done + seg < g && i < path.length - 1) {
          done += seg;
          i++;
          seg = Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
        }
        const f = clamp((g - done) / (seg || 1), 0, 1);
        const dx = path[i][0] - path[i - 1][0], dy = path[i][1] - path[i - 1][1];
        const thin = Math.sin(Math.PI * clamp((g / total) * 0.8 + 0.1, 0, 1)) ** 0.6;
        put(path[i - 1][0] + f * dx + (rand() - 0.5) * width * 0.12, path[i - 1][1] + f * dy + (rand() - 0.5) * width * 0.12, dx, dy, Math.max(0.0016 * unit, step * 1.35), 0.5 * width * thin, m.alpha, m.value, m.tint, m.hair ?? 0, 4 + rand());
      }
    }
  }

  private tailoring(): void {
    const { r, s } = this;
    const { dials, style, seed } = this.k;
    const rand = dice(nameSeed(s.id + '.lines', seed));
    const { pos, nrm } = r;
    const lab: Vec3 = [0, 0, 0], rgb: Vec3 = [0, 0, 0];
    // Panels meet along triangle edges, which zigzag. Stitching runs true, so even the line out.
    const even = pos.slice(), links = new Map<number, number[]>();
    for (let e = 0; e < r.seams.length; e += 3) for (const [a, b] of [[r.seams[e], r.seams[e + 1]], [r.seams[e + 1], r.seams[e]]]) (links.get(a) ?? links.set(a, []).get(a)!).push(b);
    for (let round = 0; round < 24; round++) {
      const last = even.slice();
      for (const [v, next] of links) if (next.length > 1) for (let k = 0; k < 3; k++) even[v * 3 + k] = 0.4 * last[v * 3 + k] + (0.6 * next.reduce((sum, w) => sum + last[w * 3 + k], 0)) / next.length;
    }
    const along = (edges: Uint32Array, corners: Uint32Array, faces: Uint32Array, inset: number, length: number, width: number, gap: number, alpha: number, shift: number): void => {
      if (alpha <= 0.02) return;
      const pos = edges === r.seams ? even : r.pos;
      for (let e = 0; e < edges.length; e += 3) {
        if (!this.map.owned[faces[e / 3]]) continue;
        const a = edges[e] * 3, b = edges[e + 1] * 3, c = edges[e + 2] * 3;
        const d: Vec3 = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]];
        const len = Math.hypot(...d);
        if (len < 1e-5) continue;
        for (let k = 0; k < 3; k++) d[k] /= len;
        // Into the cloth: from the edge towards the triangle's third corner.
        const m: Vec3 = [pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]];
        const g = m[0] * d[0] + m[1] * d[1] + m[2] * d[2];
        for (let k = 0; k < 3; k++) m[k] -= g * d[k];
        const ml = Math.hypot(...m) || 1;
        for (let at = gap * rand(); at < len; at += gap) {
          const f = at / len;
          const p: Vec3 = [0, 0, 0], n: Vec3 = [0, 0, 0];
          for (let k = 0; k < 3; k++) {
            p[k] = pos[a + k] + d[k] * at + (m[k] / ml) * Math.min(inset, ml * 0.7);
            n[k] = nrm[a + k] * (1 - f) + nrm[b + k] * f;
          }
          const nl = Math.hypot(...n) || 1;
          for (let k = 0; k < 3; k++) n[k] /= nl;
          const mixed = (x: Float32Array): number => x[a / 3] * (1 - f) + x[b / 3] * f;
          const into = Math.min(inset, ml * 0.7) / ml, [i, j, o] = [corners[e] * 2, corners[e + 1] * 2, corners[e + 2] * 2];
          // The same point on the flat cloth: along the edge, then in towards the third corner.
          const spot = (k: number): number => {
            const foot = s.uv[i + k] + (s.uv[j + k] - s.uv[i + k]) * (g / len);
            return s.uv[i + k] + (s.uv[j + k] - s.uv[i + k]) * f + (s.uv[o + k] - foot) * into;
          };
          const tu = spot(0), tv = spot(1), texel = this.stencil ? this.texel(tu, tv) : -1, ink = texel >= 0 ? this.stencil!.region[texel] : 0;
          // A trim is sewn over the stitching of the hem.
          if (ink && inset > 0.008) continue;
          this.under(tu, tv, lab);
          if (ink) for (let k = 0; k < 3; k++) lab[k] = this.stencil!.inks[ink - 1].lab[k];
          const v = this.value(n, 0, mixed(r.broad), mixed(r.near), mixed(r.mid), mixed(r.sky)) + shift + 0.05 * (rand() - 0.5);
          this.colour(lab, p, n, v, null, EDGE_REACH, mixed, rand, rgb);
          this.strokes.add(p, n, d, length / 2, width / 2, alpha * (0.75 + 0.25 * rand()), rand(), rgb, style.thick * dials.ridge, 0, 4 + rand(), texel >= 0 ? ink : ANY);
        }
      }
    };
    const k = Math.sqrt(dials.size);
    const h = Math.min(1.5, dials.hems), q = Math.min(1.5, dials.seams);
    // A turned hem: dark stitching a little way in, a rubbed light edge outside it.
    along(r.hems, r.hemCorners, r.hemFaces, 0.011, 0.02 * k, 0.0028 * k, 0.012, 0.5 * h, -0.2);
    along(r.hems, r.hemCorners, r.hemFaces, 0.004, 0.026 * k, 0.007 * k, 0.012, 0.62 * h, 0.1);
    along(r.hems, r.hemCorners, r.hemFaces, 0.0004, 0.02 * k, 0.0022 * k, 0.012, 0.5 * h, -0.16);
    along(r.seams, r.seamCorners, r.seamFaces, 0, 0.018 * k, 0.003 * k, 0.011, 0.55 * q, -0.2);
    along(r.seams, r.seamCorners, r.seamFaces, 0.0036, 0.02 * k, 0.003 * k, 0.013, 0.34 * q, 0.09);
  }
}
