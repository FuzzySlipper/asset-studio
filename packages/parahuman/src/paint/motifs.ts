/**
 * Shapes a stencil can be cut to. A print covers the cloth and is drawn on its flat pattern, so it
 * hangs and folds the way printed or woven cloth does. A trim follows a free edge.
 * Every shape answers one question: which ink, if any, belongs at this spot.
 */

/** 0 is bare cloth, 1..n is an ink. */
export type InkNumber = number;

/** `run` is the way strokes lie in this ink; `size` is the narrowest part of the shape as a share of the motif. */
export interface InkSpec {
  from: 'color' | 'second' | 'blend' | 'pale';
  run: 'edge' | 'out' | 'grain' | 'across';
  size: number;
  /** How far the ink stands proud of the cloth, 0..1. */
  lift?: number;
}

export interface PrintDef {
  id: string;
  label: string;
  /** Usual repeat in millimetres. */
  mm: number;
  /** Colours that suit it when none are picked: hex, or a lightness step away from the cloth itself. */
  color: string | number;
  second: string | number;
  inks: readonly InkSpec[];
  /** `x` runs across the grain and `y` along it, both in repeats. */
  at(x: number, y: number): InkNumber;
  /** Light and shadow pressed into the cloth itself, -1..1. */
  press?(x: number, y: number): number;
}

export interface TrimDef {
  id: string;
  label: string;
  /** Usual width in millimetres. */
  mm: number;
  /** Repeat along the edge as a multiple of the width. */
  repeat: number;
  inks: readonly InkSpec[];
  /** `across` is 0 at the outer side and 1 at the inner; `along` counts repeats. */
  at(along: number, across: number): InkNumber;
}

const frac = (x: number): number => x - Math.floor(x);
/** Distance to the nearest whole number. */
const near = (x: number): number => Math.abs(x - Math.round(x));
const even = (x: number): boolean => (Math.floor(x) & 1) === 0;
const roll = (x: number, y: number, salt: number): number => {
  let h = Math.imul(x | 0, 0x9e3779b1) ^ Math.imul((y | 0) + salt * 977, 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};
/** Is (x, y) inside an ellipse at (cx, cy), `a` long along the angle and `b` wide? */
const oval = (x: number, y: number, cx: number, cy: number, angle: number, a: number, b: number): boolean => {
  const dx = x - cx, dy = y - cy, c = Math.cos(angle), s = Math.sin(angle);
  return ((dx * c + dy * s) / a) ** 2 + ((dy * c - dx * s) / b) ** 2 < 1;
};

/** A small flower with leaves, drawn round the middle of a cell of size 1. */
function sprig(x: number, y: number, turn: number): InkNumber {
  const c = Math.cos(turn), s = Math.sin(turn);
  const u = x * c + y * s, v = y * c - x * s;
  const r = Math.hypot(u, v);
  if (r < 0.055) return 3;
  const petal = Math.atan2(v, u);
  if (r < 0.13 + 0.065 * Math.cos(5 * petal)) return 1;
  // A curved stem with a leaf either side and a bud at the end.
  if (Math.abs(u - 0.5 * v * v) < 0.022 && v < -0.08 && v > -0.4) return 2;
  if (oval(u, v, 0.1, -0.24, 0.8, 0.105, 0.042) || oval(u, v, -0.08, -0.31, 2.3, 0.09, 0.038)) return 2;
  return Math.hypot(u - 0.09, v + 0.42) < 0.05 ? 1 : 0;
}

export const PRINTS: readonly PrintDef[] = [
  {
    id: 'pinstripe', label: 'Pinstripe', mm: 22, color: 0.2, second: 0.1,
    inks: [{ from: 'color', run: 'grain', size: 0.13 }],
    at: (x) => (near(x) < 0.065 ? 1 : 0),
  },
  {
    id: 'ticking', label: 'Ticking stripe', mm: 34, color: '#35456b', second: '#35456b',
    inks: [{ from: 'color', run: 'grain', size: 0.24 }, { from: 'second', run: 'grain', size: 0.07 }],
    at: (x) => (near(x) < 0.12 ? 1 : Math.abs(near(x) - 0.22) < 0.035 ? 2 : 0),
  },
  {
    id: 'stripe', label: 'Broad stripe', mm: 60, color: '#7a2f2b', second: '#b98f45',
    inks: [{ from: 'color', run: 'grain', size: 0.42 }, { from: 'second', run: 'grain', size: 0.06 }],
    at: (x) => (near(x) < 0.21 ? 1 : Math.abs(near(x) - 0.27) < 0.03 ? 2 : 0),
  },
  {
    id: 'gingham', label: 'Gingham check', mm: 30, color: '#4a5f86', second: '#4a5f86',
    inks: [{ from: 'color', run: 'grain', size: 0.5 }, { from: 'blend', run: 'grain', size: 0.5 }, { from: 'blend', run: 'across', size: 0.5 }],
    at: (x, y) => {
      const a = frac(x + 0.25) < 0.5, b = frac(y + 0.25) < 0.5;
      return a && b ? 1 : a ? 2 : b ? 3 : 0;
    },
  },
  {
    id: 'tartan', label: 'Tartan', mm: 120, color: '#2f4a38', second: '#b58c3c',
    inks: [
      { from: 'color', run: 'grain', size: 0.34 }, { from: 'blend', run: 'grain', size: 0.34 },
      { from: 'blend', run: 'across', size: 0.34 }, { from: 'second', run: 'grain', size: 0.035 }, { from: 'second', run: 'across', size: 0.035 },
    ],
    at: (x, y) => {
      const a = near(x), b = near(y);
      if (Math.abs(a - 0.36) < 0.0175) return 4;
      if (Math.abs(b - 0.36) < 0.0175) return 5;
      const wide = a < 0.17, long = b < 0.17;
      return wide && long ? 1 : wide ? 2 : long ? 3 : 0;
    },
  },
  {
    id: 'sprig', label: 'Calico sprigs', mm: 46, color: '#a4473f', second: '#5d6b3d',
    inks: [{ from: 'color', run: 'across', size: 0.13 }, { from: 'second', run: 'grain', size: 0.07 }, { from: 'pale', run: 'grain', size: 0.08 }],
    at: (x, y) => {
      const row = Math.floor(y * 1.15), shift = even(row) ? 0 : 0.5;
      const col = Math.floor(x + shift);
      const cx = x + shift - col - 0.5, cy = y * 1.15 - row - 0.5;
      return sprig(cx + 0.1 * (roll(col, row, 1) - 0.5), cy - 0.1 + 0.08 * (roll(col, row, 2) - 0.5), (roll(col, row, 3) - 0.5) * 2.4);
    },
  },
  {
    id: 'dots', label: 'Spots', mm: 30, color: '#efe6d2', second: '#efe6d2',
    inks: [{ from: 'color', run: 'across', size: 0.3 }],
    at: (x, y) => {
      const row = Math.round(y * 1.15);
      return Math.hypot(near(x + (even(row) ? 0 : 0.5)), y * 1.15 - row) < 0.15 ? 1 : 0;
    },
  },
  {
    id: 'brocade', label: 'Brocade', mm: 74, color: 0.09, second: '#b08d4a',
    inks: [{ from: 'color', run: 'grain', size: 0.09, lift: 0.25 }, { from: 'second', run: 'across', size: 0.08, lift: 0.3 }],
    at: (x, y) => {
      // Ogee lattice with a palmette in each opening.
      const v = y * 0.72, row = Math.floor(v), shift = even(row) ? 0 : 0.5;
      const cx = frac(x + shift) - 0.5, cy = frac(v) - 0.5;
      const lattice = Math.abs(Math.cos(Math.PI * x * 2) + Math.cos(Math.PI * v * 2) * 0.9);
      if (lattice < 0.13) return 1;
      const r = Math.hypot(cx, cy * 1.25), t = Math.atan2(cy * 1.25, cx);
      if (r < 0.045) return 2;
      return r < 0.19 + 0.05 * Math.cos(6 * t) && r > 0.09 ? 1 : 0;
    },
  },
  {
    id: 'tweed', label: 'Herringbone tweed', mm: 24, color: 0.1, second: '#77614a',
    inks: [{ from: 'color', run: 'grain', size: 0.11 }, { from: 'second', run: 'across', size: 0.08 }],
    at: (x, y) => {
      const column = Math.floor(x * 2), lean = even(column) ? 1 : -1;
      if (roll(Math.floor(x * 6), Math.floor(y * 6), 5) < 0.018) return 2;
      return frac(y * 4.2 + lean * frac(x * 2) * 2.1) < 0.45 ? 1 : 0;
    },
  },
  {
    id: 'quilt', label: 'Quilted diamonds', mm: 52, color: -0.16, second: -0.16,
    inks: [{ from: 'color', run: 'grain', size: 0.045 }],
    at: (x, y) => (near(x + y * 0.8) < 0.022 || near(x - y * 0.8) < 0.022 ? 1 : 0),
    press: (x, y) => 1.5 * Math.min(near(x + y * 0.8), near(x - y * 0.8)) ** 0.5 - 0.62,
  },
];

const KEY = ['#######.', '#.....#.', '#.###.#.', '#.#...#.', '#.#####.', '#.......'];

export const TRIMS: readonly TrimDef[] = [
  { id: 'plain', label: 'Plain band', mm: 24, repeat: 1, inks: [{ from: 'color', run: 'edge', size: 1, lift: 0.4 }], at: () => 1 },
  {
    id: 'piped', label: 'Piped band', mm: 26, repeat: 1,
    inks: [{ from: 'color', run: 'edge', size: 0.68, lift: 0.35 }, { from: 'second', run: 'edge', size: 0.16, lift: 0.7 }],
    at: (_, v) => (v < 0.16 || v > 0.84 ? 2 : 1),
  },
  {
    id: 'lines', label: 'Rows of braid', mm: 34, repeat: 1,
    inks: [{ from: 'color', run: 'edge', size: 0.17, lift: 0.7 }],
    at: (_, v) => (v < 0.17 || (v > 0.42 && v < 0.59) || v > 0.83 ? 1 : 0),
  },
  {
    id: 'scallop', label: 'Scallops', mm: 30, repeat: 1.1,
    inks: [{ from: 'color', run: 'out', size: 0.5, lift: 0.35 }, { from: 'second', run: 'edge', size: 0.12, lift: 0.6 }],
    at: (u, v) => {
      const lip = 0.48 + 0.5 * Math.sqrt(Math.max(0, 1 - (2 * frac(u) - 1) ** 2));
      return v < 0.12 ? 2 : v > lip ? 0 : v > lip - 0.12 ? 2 : 1;
    },
  },
  {
    id: 'points', label: 'Pointed edge', mm: 30, repeat: 0.8,
    inks: [{ from: 'color', run: 'out', size: 0.4, lift: 0.35 }, { from: 'second', run: 'edge', size: 0.14, lift: 0.6 }],
    at: (u, v) => (v < 0.14 ? 2 : v < 0.3 + 0.7 * (1 - Math.abs(2 * frac(u) - 1)) ? 1 : 0),
  },
  {
    id: 'key', label: 'Greek key', mm: 40, repeat: 1.05,
    inks: [{ from: 'color', run: 'edge', size: 0.4, lift: 0.3 }, { from: 'second', run: 'edge', size: 0.12, lift: 0.5 }],
    at: (u, v) => {
      if (v < 0.09 || v > 0.91) return 2;
      const row = Math.floor(((v - 0.17) / 0.66) * 6);
      return row >= 0 && row < 6 && KEY[row][Math.floor(frac(u) * 8)] === '#' ? 2 : 1;
    },
  },
  {
    id: 'vine', label: 'Embroidered vine', mm: 38, repeat: 1.9,
    inks: [{ from: 'color', run: 'edge', size: 0.5, lift: 0.3 }, { from: 'second', run: 'edge', size: 0.12, lift: 0.7 }],
    at: (u, v) => {
      if ((v > 0.06 && v < 0.12) || (v > 0.88 && v < 0.94)) return 2;
      const t = frac(u), y = (v - 0.5) * 0.53, stem = 0.115 * Math.sin(2 * Math.PI * t);
      if (Math.abs(y - stem) < 0.024) return 2;
      for (const [x, side] of [[0.12, -1], [0.38, 1], [0.62, 1], [0.88, -1]]) {
        if (oval(t, y, x, side * (x > 0.5 ? -1 : 1) * 0.02 + 0.115 * Math.sin(2 * Math.PI * x) * 0.2 + side * 0.1, side * 0.7, 0.085, 0.034)) return 2;
      }
      return Math.hypot(t - 0.25, y) < 0.04 || Math.hypot(t - 0.75, y) < 0.04 ? 2 : 1;
    },
  },
  {
    id: 'plait', label: 'Plaited braid', mm: 24, repeat: 1.3,
    inks: [{ from: 'color', run: 'edge', size: 0.3, lift: 0.7 }, { from: 'second', run: 'edge', size: 0.3, lift: 0.7 }],
    at: (u, v) => {
      const a = 0.5 + 0.32 * Math.sin(2 * Math.PI * u), b = 1 - a, over = Math.cos(2 * Math.PI * u) > 0;
      const one = Math.abs(v - a) < 0.17, two = Math.abs(v - b) < 0.17;
      return one && (over || !two) ? 1 : two ? 2 : 0;
    },
  },
  {
    id: 'stitch', label: 'Saddle stitch', mm: 14, repeat: 1.1,
    inks: [{ from: 'color', run: 'edge', size: 0.26, lift: 0.8 }],
    at: (u, v) => (v > 0.5 && v < 0.82 && frac(u) < 0.62 ? 1 : 0),
  },
  { id: 'fur', label: 'Fur', mm: 55, repeat: 1, inks: [{ from: 'color', run: 'out', size: 0.35, lift: 0.9 }], at: () => 1 },
];
