/**
 * Hats made on the figure's own head, the way a hatter works on a block. The band runs round the head at a set
 * height with a little room for hair, and crown and brim are formed from that outline. The hair is told how much
 * room there is, so it lies flat inside and falls free below the band.
 */
import type { HumanQuality } from '../surfaces';
import type { HairMeshData } from './hair';
import { weldedNormals } from '../cloth/geometry';
import { bandHeight, clamp, ease, lerp, type HatRoom, type Skull } from './skull';

export const HATS = ['top-hat', 'wide-brim'] as const;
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

/** Measures in metres, on a usual adult head. */
interface Block {
  seat: HatRoom;
  /** The crown from the band up: height, and share of the band's outline. The side ends at `edge`, where the top begins. */
  crown: [number, number][];
  edge: number;
  /** Width of the brim, the share of it kept in front and behind, how far it dips there and how far the sides turn up. */
  brim: { width: number; ends: number; dip: number; curl: number };
  ribbon: number;
  /** Depth of the crease along the top. */
  crease: number;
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
  constructor(private readonly place: (turn: number, column: number, out: number, up: number) => [number, number, number], private readonly columns: number) {}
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

  const place = (turn: number, i: number, out: number, up: number): [number, number, number] => {
    const r = ring[i] + out, z = Math.cos(turn);
    return [centre[0] + Math.sin(turn) * r, bandHeight(skull, seat, centre[2] + z * ring[i] * clamp(r / ring[i], 0, 1.6)) + up, centre[2] + z * r];
  };
  const tall = size * (opts.crown ?? 1), wide = block.brim.width * size * (opts.brim ?? 1), round = Math.max(...ring), felt = 0.0026 * size;

  // Laid out flat in metres and then fitted into the unit square: the side of the crown as a strip, below it the two
  // faces of the brim, and the top of the crown beside them.
  const girth = 2 * Math.PI * (ring.reduce((a, b) => a + b, 0) / columns), rim = round + wide + 2 * felt, gap = 0.012;
  const slant: number[] = [0];
  for (let j = 1; j < block.crown.length; j++) slant.push(slant[j - 1] + Math.hypot((block.crown[j][0] - block.crown[j - 1][0]) * tall, (block.crown[j][1] - block.crown[j - 1][1]) * round));
  const strip = slant[block.edge], top = slant[slant.length - 1] - strip;
  const span = Math.max(girth + 2 * gap, 4 * rim + 3 * gap, strip + 2 * rim + 2 * top + 4 * gap);
  const flat = (x: number, y: number): [number, number] => [x / span, y / span];
  const disc = (x: number, y: number, r: number, turn: number, mirror = 1): [number, number] => flat(x + mirror * Math.sin(turn) * r, y + Math.cos(turn) * r);

  const crease = (turn: number, share: number): number => block.crease * tall * Math.exp(-((Math.sin(turn) * share) ** 2) / 0.06) * ease(1, 0.55, share);
  const crown = (j: number, onTop: boolean): Row => (i, turn) => {
    const [h, share] = block.crown[j];
    return {
      out: ring[i] * (share - 1), up: h * tall - crease(turn, share),
      uv: onTop ? disc(gap + top, strip + 2 * rim + 3 * gap + top, slant[slant.length - 1] - slant[j], turn) : flat(gap + girth * (turn / (2 * Math.PI)), gap + slant[j]),
    };
  };
  const rows = block.crown.map((_, j) => j).filter((j) => !low || opts.style === 'wide-brim' || j !== 1);
  const crownFelt = new Felt(place, columns);
  crownFelt.sheet(rows.filter((j) => j <= block.edge).map((j) => crown(j, false)));
  crownFelt.sheet(rows.filter((j) => j >= block.edge).map((j) => crown(j, true)));

  const { ends, dip, curl } = block.brim;
  const brim = (f: number, below: number, under: boolean, edge = 0): Row => (i, turn) => {
    const w = wide * lerp(1, ends, Math.cos(turn) ** 2), sides = Math.sin(turn) ** 2, r = ring[i] + f * w + edge;
    return {
      out: f * w, up: (-dip * f * f * (1 - sides) + curl * sides * f ** 2.2) * size - below,
      uv: under ? disc(3 * rim + 2 * gap, strip + rim + 2 * gap, r, turn, -1) : disc(rim + gap, strip + rim + 2 * gap, r, turn),
    };
  };
  const steps = low ? [0, 0.35, 0.7, 1] : [0, 0.18, 0.4, 0.62, 0.82, 1], brimFelt = new Felt(place, columns);
  brimFelt.sheet([...steps].reverse().map((f) => brim(f, 0, false)));
  brimFelt.sheet([...steps.map((f) => brim(f, felt, true)), brim(1 + (0.45 * felt) / wide, felt / 2, true, 0.3 * felt), brim(1, 0, true, 1.4 * felt)]);

  const lining = new Felt(place, columns);
  const inner = (out: number, up: number): Row => (_, turn) => ({ out, up, uv: [turn / (2 * Math.PI), up] });
  lining.sheet([inner(-0.0012 * size, 0.05 * size), inner(-0.0012 * size, -felt)], 0.6);

  const ribbon = new Felt(place, columns), at = (h: number): number => {
    const j = Math.max(1, block.crown.findIndex(([y]) => y * tall >= h)), [a, b] = [block.crown[j - 1], block.crown[j]];
    return round * (lerp(a[1], b[1], (h / tall - a[0]) / (b[0] - a[0])) - 1);
  };
  const wrap = (h: number, proud: number): Row => (_, turn) => ({ out: at(h) + proud * size, up: h, uv: [turn / (2 * Math.PI), 0.05 + h / girth] });
  const high = block.ribbon * size;
  ribbon.sheet([wrap(0.0004 * size, 0.0013), wrap(0.45 * high, 0.0017), wrap(high, 0.0013), wrap(high + 0.0006 * size, -0.0006)]);
  return [
    { name: 'garment.hat', materialKind: 'hat', ...join([crownFelt.done(), brimFelt.done()]) },
    { name: 'garment.hat.band', materialKind: 'hatBand', ...ribbon.done() },
    { name: 'garment.hat.lining', materialKind: 'hatLining', ...lining.done() },
  ];
}
