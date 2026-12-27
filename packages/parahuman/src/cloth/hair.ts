/**
 * Lays long hair down once with NeDO. The hair itself is hundreds of closed locks, which the solver cannot take, so it
 * moves strips of cloth that hang where the hair hangs, and the locks go along with the strips beside them.
 */
import type { HairLay, HairStrips } from '../kernel/scalp-hair';
import { solveCloth, type SolveContext } from './solver';

export interface HairSettleOptions { steps?: number; iterations?: number }

export interface HairSettleResult { moved: HairLay; report: { verts: number; steps: number; seconds: number; droppedContacts: number } }

/** Strips are let go this far off at most, in metres, each by its own amount, so that they come down unevenly as hair does. */
const LOFT = 0.03;

/** One mesh of all strips, two points for every point of a path. `start` is where they are let go. */
export function stripMesh({ strips, width }: HairStrips): { rest: Float32Array; start: Float32Array; tris: Uint32Array; pinned: Uint8Array } {
  const rest: number[] = [], start: number[] = [], tris: number[] = [], pinned: number[] = [];
  strips.forEach(({ path, side, out, held }, k) => {
    const base = rest.length / 3, far = LOFT * (0.3 + 0.7 * Math.abs(Math.sin(7.3 * k + 1)));
    path.forEach((p, i) => {
      const w = 0.5 * width * (1 - 0.5 * (i / (path.length - 1)) ** 2), f = Math.min(1, Math.max(0, (i - held) / 14)), up = far * f * f * (3 - 2 * f), aside = 0.5 * far * f * Math.sin(2.4 * k + 0.22 * i);
      for (const s of [-w, w]) for (let c = 0; c < 3; c++) {
        rest.push(p[c] + s * side[i][c]);
        start.push(p[c] + (s + aside) * side[i][c] + up * out[i][c]);
      }
      pinned.push(+(i < held), +(i < held));
      if (i + 1 < path.length) { const v = base + 2 * i; tris.push(v, v + 1, v + 2, v + 1, v + 3, v + 2); }
    });
  });
  return { rest: Float32Array.from(rest), start: Float32Array.from(start), tris: Uint32Array.from(tris), pinned: Uint8Array.from(pinned) };
}

/** Let the strips come to rest on what the figure wears. */
export async function settleStrips(hair: HairStrips, options: HairSettleOptions = {}, context: SolveContext = {}): Promise<HairSettleResult> {
  if (!hair.strips.length) throw new Error('There is no hair to lay down.');
  const mesh = stripMesh(hair), steps = options.steps ?? 420;
  const { points, seconds, droppedContacts } = await solveCloth({
    ...mesh, springs: [], folds: [], tacks: [], spare: null, flat: true, body: hair.ground, plates: null,
    material: { density: 0.35, stretch: 60, area: 60, bend: 5e-3, bodyFriction: 0.45, clothFriction: 0.25 },
    // Strips this narrow are not what the network was trained on. With less damping they crumple, and some fly up.
    steps, ramp: 0, rate: 300, iterations: options.iterations ?? 5, damping: 9, strainDamping: 0.001,
    contactRadius: 0.0015, queryRadius: 0.012, filterRings: 2,
  }, context);
  let v = 0;
  const moved = hair.strips.map(({ path }) => path.map((p): [number, number, number] => {
    const o = 6 * v++;
    return [0, 1, 2].map((c) => (points[o + c] + points[o + 3 + c]) / 2 - p[c]) as [number, number, number];
  }));
  return { moved, report: { verts: mesh.rest.length / 3, steps, seconds, droppedContacts } };
}
