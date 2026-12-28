/**
 * Hats made on the figure's own head, the way a hatter works on a block. The band runs round the head at a set
 * height with a little room for hair, and crown and brim are formed from that outline. The hair is told how much
 * room there is, so it lies flat inside and falls free below the band.
 */
import type { HumanQuality } from '../surfaces';
import type { HairMeshData } from './hair';
import { weldedNormals } from '../cloth/geometry';
import { bandHeight, clamp, ease, lerp, type HatRoom, type Skull } from './skull';

export const HATS = ['top-hat', 'wide-brim', 'bowler', 'slouch'] as const;
export type HatShape = (typeof HATS)[number];
export const isHat = (style: unknown): style is HatShape => (HATS as readonly unknown[]).includes(style);

export interface HatOptions {
  style: HatShape;
  /** Height of the crown and width of the brim, as shares of what the style usually has. */
  crown?: number;
  brim?: number;
  /** Hair takes room under a hat; a bare head does not. */
  haired?: boolean;
  quality?: HumanQuality;
}

/** A thumb pressed into the crown: which way it faces in degrees (0 is the front, 90 the left), how high over the band,
 * how deep and how wide. */
interface Dent { turn: number; up: number; depth: number; width: number }

/** Measures in metres, on a usual adult head. How to make a new one: docs/parahuman/hats.md. */
interface Block {
  seat: HatRoom;
  /** The crown from the band up: height, and share of the band's outline. The side ends at `edge`, where the top begins. */
  crown: [number, number][];
  edge: number;
  /**
   * Width of the brim, the share of it kept in front and behind, how far it dips there and how far the sides turn up.
   * `bend` keeps the turn for the rim: 2.2 is an even curve, 3 and more a rolled edge. `cock` turns the left side up
   * and the right side down by that much, and `wave` is the unevenness of a brim gone soft.
   */
  brim: { width: number; ends: number; dip: number; curl: number; bend?: number; cock?: number; wave?: number };
  ribbon: number;
  /** What holds the ribbon on the left side. */
  tie?: 'bow' | 'knot';
  /** Width of a ribbon sewn round the rim of the brim. */
  bound?: number;
  /** Depth of the crease along the top. */
  crease: number;
  dents?: Dent[];
  /** How far soft felt sags out of round, away from the band. */
  sag?: number;
}

const BLOCKS: Record<HatShape, Block> = {
  'top-hat': {
    seat: { front: 0.068, back: 0.03, room: 0.009 }, edge: 5, ribbon: 0.022, crease: 0,
    crown: [[0, 1], [0.03, 1], [0.08, 0.98], [0.13, 0.99], [0.152, 1.015], [0.157, 1.005], [0.159, 0.96], [0.16, 0.5], [0.16, 0]],
    brim: { width: 0.045, ends: 0.8, dip: 0.008, curl: 0.016 },
  },
  'wide-brim': {
    seat: { front: 0.068, back: 0.028, room: 0.009 }, edge: 4, ribbon: 0.02, crease: 0.022,
    crown: [[0, 1], [0.03, 0.99], [0.065, 0.955], [0.09, 0.9], [0.107, 0.8], [0.117, 0.62], [0.12, 0.42], [0.12, 0.2], [0.12, 0]],
    brim: { width: 0.085, ends: 1, dip: 0.014, curl: 0.018 },
  },
  // Stiff felt pressed over a round block, with a narrow brim rolled at the sides.
  bowler: {
    seat: { front: 0.066, back: 0.026, room: 0.009 }, edge: 4, ribbon: 0.029, tie: 'bow', bound: 0.0055, crease: 0,
    crown: [[0, 1], [0.03, 1.01], [0.058, 1], [0.08, 0.955], [0.097, 0.87], [0.11, 0.735], [0.119, 0.54], [0.1235, 0.29], [0.125, 0]],
    brim: { width: 0.043, ends: 0.92, dip: 0.009, curl: 0.022, bend: 3 },
  },
  // Soft wool felt, out of shape from rain and handling: pinched in front, creased on top, one side of the brim up.
  slouch: {
    seat: { front: 0.064, back: 0.022, room: 0.011 }, edge: 4, ribbon: 0.013, tie: 'knot', crease: 0.031, sag: 0.008,
    crown: [[0, 1], [0.028, 1.015], [0.06, 1], [0.083, 0.95], [0.1, 0.85], [0.11, 0.68], [0.114, 0.46], [0.115, 0.22], [0.115, 0]],
    dents: [{ turn: 40, up: 0.09, depth: 0.022, width: 0.033 }, { turn: -36, up: 0.093, depth: 0.019, width: 0.03 }, { turn: 158, up: 0.1, depth: 0.012, width: 0.04 }],
    brim: { width: 0.08, ends: 1.04, dip: 0.032, curl: -0.003, bend: 1.8, cock: 0.017, wave: 0.014 },
  },
};
const COLUMNS: Record<HumanQuality, number> = { low: 24, medium: 40, high: 64 };

/** What the hair has to fit under. */
export function hatRoom(skull: Skull, opts: HatOptions): HatRoom {
  const { front, back, room } = BLOCKS[opts.style].seat;
  return { front: front * skull.size, back: back * skull.size, room: (opts.haired === false ? 0.004 : room) * skull.size };
}

/** A row runs round the hat: distance out from the band, height over it, and where it lies in the layout. */
type Row = (column: number, turn: number) => { out: number; up: number; uv: [number, number] };

class Felt {
  readonly positions: number[] = [];
  readonly uvs: number[] = [];
  readonly indices: number[] = [];
  readonly shade: number[] = [];
  constructor(private readonly place: (turn: number, column: number | null, out: number, up: number) => [number, number, number], private readonly columns: number) {}
  /** Rows are given so that the sheet faces outwards when they climb. */
  sheet(rows: Row[], shade = 1): void {
    const from = this.shade.length, n = this.columns + 1;
    for (const row of rows) for (let i = 0; i < n; i++) {
      const turn = (i / this.columns) * 2 * Math.PI, { out, up, uv } = row(i % this.columns, turn);
      this.positions.push(...this.place(turn, i % this.columns, out, up));
      this.uvs.push(...uv);
      this.shade.push(shade);
    }
    for (let j = 0; j + 1 < rows.length; j++) for (let i = 0; i + 1 < n; i++) {
      const a = from + j * n + i;
      for (const t of [[a, a + 1, a + n + 1], [a, a + n + 1, a + n]]) if (this.area(t) > 1e-10) this.indices.push(...t);
    }
  }
  /** A small padded piece on the side of the hat, laid from one turn to another, with its rim tucked in. */
  pad(across: number, up: number, at: (u: number, v: number) => { turn: number; out: number; up: number; uv: [number, number] }): void {
    const from = this.shade.length, n = across + 1;
    for (let j = 0; j <= up; j++) for (let i = 0; i <= across; i++) {
      const { turn, out, up: h, uv } = at(i / across, j / up);
      this.positions.push(...this.place(turn, null, out, h));
      this.uvs.push(...uv);
      this.shade.push(1);
    }
    for (let j = 0; j < up; j++) for (let i = 0; i < across; i++) {
      const a = from + j * n + i;
      for (const t of [[a, a + 1, a + n + 1], [a, a + n + 1, a + n]]) if (this.area(t) > 1e-10) this.indices.push(...t);
    }
  }
  private area([a, b, c]: number[]): number {
    const p = this.positions, e = [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]), f = [0, 1, 2].map((k) => p[c * 3 + k] - p[a * 3 + k]);
    return Math.hypot(e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]) / 2;
  }
  done(): Omit<HairMeshData, 'name' | 'materialKind'> {
    const positions = Float32Array.from(this.positions), indices = Uint32Array.from(this.indices);
    return { positions, indices, normals: weldedNormals(positions, indices), uvs: Float32Array.from(this.uvs), colors: Float32Array.from(this.shade.flatMap((s) => [s, s, s])), torsoBlend: new Float32Array(this.shade.length) };
  }
}

const join = (parts: Omit<HairMeshData, 'name' | 'materialKind'>[]): Omit<HairMeshData, 'name' | 'materialKind'> => {
  const all = (k: 'positions' | 'normals' | 'uvs' | 'colors' | 'torsoBlend'): Float32Array => Float32Array.from(parts.flatMap((p) => [...p[k]]));
  let from = 0;
  const indices = parts.flatMap((p) => { const own = [...p.indices].map((v) => v + from); from += p.positions.length / 3; return own; });
  return { positions: all('positions'), normals: all('normals'), uvs: all('uvs'), colors: all('colors'), torsoBlend: all('torsoBlend'), indices: Uint32Array.from(indices) };
};

/** The profile of the crown at a height, as a share of the outline. */
const profileOf = ({ crown }: Block, h: number): number => {
  const j = Math.max(1, crown.findIndex(([y]) => y >= h)), [a, b] = [crown[j - 1], crown[j]];
  return lerp(a[1], b[1], (h - a[0]) / (b[0] - a[0]));
};

/** Where the thumbs press on this head. A dent also takes some of the height, `GIVE` of its depth. */
const thumbsOn = (block: Block, size: number, outline: (turn: number) => number): { x: number; up: number; z: number; depth: number; width: number }[] => (block.dents ?? []).map(({ turn, up, depth, width }) => {
  const t = (turn * Math.PI) / 180, r = outline(t) * profileOf(block, up);
  return { x: Math.sin(t) * r, up, z: Math.cos(t) * r, depth: depth * size, width: width * size };
});
const GIVE = 0.35;

/** The crease along the top at a place on the crown: how deep it is there. */
const creased = (block: Block, turn: number, share: number): number => block.crease * Math.exp(-((Math.sin(turn) * share) ** 2) / 0.06) * ease(1, 0.55, share);

/** How low the crown may be made, as a share of its height, before the head comes through the top. */
function lowest(skull: Skull, block: Block, seat: HatRoom, outline: (turn: number) => number): number {
  const { centre, size } = skull, { crown } = block;
  const thumbs = thumbsOn(block, size, outline);
  let least = 0;
  for (let i = 0; i < 24; i++) for (let k = 0; k <= 12; k++) {
    const turn = (i / 24) * 2 * Math.PI, rise = lerp(0.35, 1.57, k / 12), u: [number, number, number] = [Math.sin(turn) * Math.cos(rise), Math.sin(rise), Math.cos(turn) * Math.cos(rise)];
    const p = skull.on(u, 0.4 * seat.room), up = p[1] - bandHeight(skull, seat, p[2]), share = Math.hypot(p[0] - centre[0], p[2] - centre[2]) / outline(turn);
    // Where the top of the crown is this far from the middle.
    const j = crown.length - 1 - [...crown].reverse().findIndex(([, s]) => s >= share);
    if (j + 1 >= crown.length || up <= 0) continue;
    const [a, b] = [crown[j], crown[j + 1]], over = lerp(a[0], b[0], (a[1] - share) / (a[1] - b[1] || 1)) - creased(block, turn, share);
    const push = thumbs.reduce((sum, d) => sum + GIVE * d.depth * Math.exp(-((p[0] - centre[0] - d.x) ** 2 + (p[2] - centre[2] - d.z) ** 2) / d.width ** 2), 0);
    least = Math.max(least, (up + push) / (over * size));
  }
  return least;
}

export function buildHat(skull: Skull, opts: HatOptions): HairMeshData[] {
  const block = BLOCKS[opts.style], { size, centre, half } = skull, columns = COLUMNS[opts.quality ?? 'medium'], seat = hatRoom(skull, opts), low = opts.quality === 'low';
  // The outline of the head where the band sits, without its hollows: a hat is stiff.
  let ring = Array.from({ length: columns }, (_, i) => {
    const turn = (i / columns) * 2 * Math.PI;
    let y = skull.eyeY + seat.front, r = half[0];
    for (let k = 0; k < 8; k++) {
      const x = Math.sin(turn) * r, z = Math.cos(turn) * r, h = y - centre[1], l = Math.hypot(x, h, z);
      r *= skull.radius([x / l, h / l, z / l]) / l;
      y = bandHeight(skull, seat, centre[2] + Math.cos(turn) * r);
    }
    return r;
  });
  for (let k = 0; k < Math.round(columns / 8); k++) ring = ring.map((r, i) => Math.max(r, 0.5 * r + 0.25 * (ring[(i + 1) % columns] + ring[(i + columns - 1) % columns])));
  ring = ring.map((r) => r + seat.room);

  /** The outline between two columns. */
  const outline = (turn: number): number => {
    const x = (((turn / (2 * Math.PI)) % 1) + 1) % 1 * columns, i = Math.floor(x) % columns;
    return lerp(ring[i], ring[(i + 1) % columns], x - Math.floor(x));
  };
  const place = (turn: number, i: number | null, out: number, up: number): [number, number, number] => {
    const own = i === null ? outline(turn) : ring[i], r = own + out, z = Math.cos(turn);
    return [centre[0] + Math.sin(turn) * r, bandHeight(skull, seat, centre[2] + z * own * clamp(r / own, 0, 1.6)) + up, centre[2] + z * r];
  };
  const tall = size * Math.max(opts.crown ?? 1, lowest(skull, block, seat, outline)), wide = block.brim.width * size * (opts.brim ?? 1), round = Math.max(...ring), felt = 0.0026 * size;

  // Laid out flat in metres and then fitted into the unit square: the side of the crown as a strip, below it the two
  // faces of the brim, and the top of the crown beside them.
  const girth = 2 * Math.PI * (ring.reduce((a, b) => a + b, 0) / columns), rim = round + wide + 2 * felt, gap = 0.012;
  const slant: number[] = [0];
  for (let j = 1; j < block.crown.length; j++) slant.push(slant[j - 1] + Math.hypot((block.crown[j][0] - block.crown[j - 1][0]) * tall, (block.crown[j][1] - block.crown[j - 1][1]) * round));
  const strip = slant[block.edge], top = slant[slant.length - 1] - strip;
  const span = Math.max(girth + 2 * gap, 4 * rim + 3 * gap, strip + 2 * rim + 2 * top + 4 * gap);
  const flat = (x: number, y: number): [number, number] => [x / span, y / span];
  const disc = (x: number, y: number, r: number, turn: number, mirror = 1): [number, number] => flat(x + mirror * Math.sin(turn) * r, y + Math.cos(turn) * r);

  const crease = (turn: number, share: number): number => tall * creased(block, turn, share);
  const thumbs = thumbsOn(block, size, outline);
  /** How far the thumbs push in the felt at a point of the crown. */
  const pressed = (turn: number, r: number, up: number): number => thumbs.reduce((sum, d) =>
    sum + d.depth * Math.exp(-((Math.sin(turn) * r - d.x) ** 2 + (up - d.up * tall) ** 2 + (Math.cos(turn) * r - d.z) ** 2) / d.width ** 2), 0);
  /** Soft felt keeps the marks of the hand that took it off. Slow waves, so that they are there at any quality. */
  const sagged = (turn: number, h: number): number => (block.sag ?? 0) * size * ease(0.03, 0.09, h) * (0.6 * Math.sin(2 * turn + 0.9) + 0.4 * Math.sin(3 * turn - 1.7));
  const crown = (j: number, onTop: boolean): Row => (i, turn) => {
    const [h, share] = block.crown[j], push = pressed(turn, ring[i] * share, h * tall), loose = sagged(turn, h);
    return {
      out: ring[i] * (share - 1) + share * (loose - push), up: h * tall - crease(turn, share) + share * loose - GIVE * push,
      uv: onTop ? disc(gap + top, strip + 2 * rim + 3 * gap + top, slant[slant.length - 1] - slant[j], turn) : flat(gap + girth * (turn / (2 * Math.PI)), gap + slant[j]),
    };
  };
  const rows = block.crown.map((_, j) => j).filter((j) => !low || opts.style !== 'top-hat' || j !== 1);
  const crownFelt = new Felt(place, columns);
  crownFelt.sheet(rows.filter((j) => j <= block.edge).map((j) => crown(j, false)));
  crownFelt.sheet(rows.filter((j) => j >= block.edge).map((j) => crown(j, true)));

  const { ends, dip, curl, bend = 2.2, cock = 0, wave = 0 } = block.brim;
  const brim = (f: number, below: number, under: boolean, edge = 0): Row => (i, turn) => {
    const w = wide * lerp(1, ends, Math.cos(turn) ** 2), sides = Math.sin(turn) ** 2, r = ring[i] + f * w + edge;
    return {
      out: f * w, up: (-dip * f * f * (1 - sides) + (curl + cock * Math.sign(Math.sin(turn))) * sides * f ** bend + wave * f * f * (0.6 * Math.sin(2 * turn + 2.1) + 0.4 * Math.sin(3 * turn + 0.4))) * size - below,
      uv: under ? disc(3 * rim + 2 * gap, strip + rim + 2 * gap, r, turn, -1) : disc(rim + gap, strip + rim + 2 * gap, r, turn),
    };
  };
  // The felt has a row where the binding ends, or it would show through between two others.
  const bound = block.bound && 1 - (block.bound * size) / wide;
  const steps = low ? [0, 0.35, bound ?? 0.7, 1] : [0, 0.18, 0.4, 0.62, bound ?? 0.82, 1], brimFelt = new Felt(place, columns);
  brimFelt.sheet([...steps].reverse().map((f) => brim(f, 0, false)));
  brimFelt.sheet([...steps.map((f) => brim(f, felt, true)), brim(1 + (0.45 * felt) / wide, felt / 2, true, 0.3 * felt), brim(1, 0, true, 1.4 * felt)]);

  /** How far the felt stands out from the band at a height on the side of the crown. */
  const at = (h: number): number => round * (profileOf(block, Math.max(0, h) / tall) - 1), side = block.crown[block.edge][0] * tall;
  // It follows the crown and stops below the first row, over which soft felt sags, or it would come through.
  const lining = new Felt(place, columns), hem = Math.min(0.9 * block.crown[1][0], 0.4 * block.crown[block.edge][0]) * tall;
  const inner = (up: number): Row => (_, turn) => ({ out: at(up) - 0.0014 * size, up, uv: [turn / (2 * Math.PI), Math.max(0, up)] });
  lining.sheet([inner(hem), inner(0.5 * hem), inner(-felt)], 0.6);

  const ribbon = new Felt(place, columns);
  const wrap = (h: number, proud: number): Row => (_, turn) => ({ out: at(h) + proud * size, up: h, uv: [turn / (2 * Math.PI), 0.05 + h / girth] });
  // On a low crown it leaves some felt to be seen above it.
  const high = Math.min(block.ribbon * size, 0.42 * side);
  ribbon.sheet([wrap(0.0004 * size, 0.0013), wrap(0.45 * high, 0.0017), wrap(high, 0.0013), wrap(high + 0.0006 * size, -0.0006)]);
  // The layout of the ribbon has room above the band for the binding, and above that for the bow.
  if (block.bound && bound) {
    const back = bound, proud = 0.0007 * size, edge = (f: number, up: number, out: number, v: number): Row => (i, turn) => {
      const lies = brim(f, 0, false)(i, turn);
      return { out: lies.out + out, up: lies.up + up, uv: [turn / (2 * Math.PI), 0.3 + v / girth] };
    };
    const b = block.bound * size;
    ribbon.sheet([edge(back, -felt, 0, 0), edge(back, -felt - proud, 0, 0.0006), edge(1, -felt - proud, 0.3 * felt, b), edge(1, -felt / 2, 0.8 * felt + proud, b + felt), edge(1, proud, 0.3 * felt, b + 2 * felt), edge(back, proud, 0, 2 * b + 2 * felt), edge(back, 0, 0, 2 * b + 2 * felt + 0.0006)]);
  }
  if (block.tie) {
    const left = Math.PI / 2, reach = outline(left), mid = high / 2, thin = 0.0014 * size;
    /** From `a` to `b` along the ribbon in metres, `half` as high as given at each end, and as thick as `puff`. */
    const loop = (a: number, b: number, half: (u: number) => number, puff: number, v0: number, drop = 0): void => ribbon.pad(6, 4, (u, v) => {
      const across = 2 * v - 1, h = mid + across * half(u) + drop * u, tuck = (1 - across ** 4) * (1 - (2 * u - 1) ** 6);
      // Turns run from front to back on the left side, so a piece that runs that way is seen from outside.
      return { turn: left + lerp(a, b, u) / reach, out: at(h) + thin * 0.4 + puff * tuck, up: h, uv: [0.05 + 0.9 * ((lerp(a, b, u) + 0.05 * size) / (0.1 * size)), v0 + 0.1 * v] };
    });
    if (block.tie === 'bow') {
      loop(-0.026 * size, -0.002 * size, (u) => high * lerp(0.52, 0.26, u ** 2), 0.0045 * size, 0.45);
      loop(0.002 * size, 0.026 * size, (u) => high * lerp(0.26, 0.52, 1 - (1 - u) ** 2), 0.0045 * size, 0.45);
      loop(-0.0045 * size, 0.0045 * size, () => high * 0.34, 0.0066 * size, 0.6);
    } else {
      loop(0.002 * size, 0.034 * size, (u) => high * lerp(0.3, 0.42, u), 0.0026 * size, 0.45, -0.004 * size);
      loop(0.002 * size, 0.024 * size, (u) => high * lerp(0.3, 0.4, u), 0.0036 * size, 0.6, 0.007 * size);
      loop(-0.0055 * size, 0.0055 * size, () => high * 0.62, 0.0056 * size, 0.75);
    }
  }
  return [
    { name: 'garment.hat', materialKind: 'hat', ...join([crownFelt.done(), brimFelt.done()]) },
    { name: 'garment.hat.band', materialKind: 'hatBand', ...ribbon.done() },
    { name: 'garment.hat.lining', materialKind: 'hatLining', ...lining.done() },
  ];
}
