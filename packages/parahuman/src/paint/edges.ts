/**
 * The free edges of a garment as runs of cloth edge: which ones are a neckline, a front opening,
 * a cuff or a hem, and how far along the run each piece lies. Told apart by landmarks and
 * direction only, so any cut on any body works.
 */
import { PointGrid } from '../cloth/geometry';
import type { Relief } from './relief';
import type { PaintFrame, PaintSurface, Vec3 } from './types';

export type EdgeKind = 'neck' | 'front' | 'cuff' | 'hem' | 'waist' | 'lapel' | 'pocket';

export interface EdgeRun {
  kind: EdgeKind;
  closed: boolean;
  /** Metres from one end of the run to the other. */
  length: number;
  /** Surface vertices of each segment, for their texture coordinates, and where the segment starts and ends along the run. */
  a: number[];
  b: number[];
  from: number[];
  to: number[];
}

/** Short stretches take the kind of what surrounds them within this distance. */
const BLUR = 0.05;

/** Closest point on a chain of joints: how far away it is, and how far along the chain (in joints). */
function onChain(p: ArrayLike<number>, joints: readonly Vec3[]): { distance: number; at: number } {
  let distance = Infinity, at = 0;
  for (let j = 0; j + 1 < joints.length; j++) {
    const a = joints[j], b = joints[j + 1];
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const l2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2 || 1e-9;
    const t = Math.min(1, Math.max(0, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1] + (p[2] - a[2]) * d[2]) / l2));
    const q = Math.hypot(p[0] - a[0] - t * d[0], p[1] - a[1] - t * d[1], p[2] - a[2] - t * d[2]);
    if (q < distance) {
      distance = q;
      at = j + t;
    }
  }
  return { distance, at };
}

/** Follow the free edges round the garment and name each stretch. */
export function traceEdges(s: PaintSurface, r: Relief, frame: PaintFrame): EdgeRun[] {
  const { hems, hemCorners, pos, nrm } = r;
  const count = hems.length / 3;
  const ends = new Map<number, number[]>();
  for (let e = 0; e < count; e++) for (const v of [hems[e * 3], hems[e * 3 + 1]]) (ends.get(v) ?? ends.set(v, []).get(v)!).push(e);
  const used = new Uint8Array(count);
  // A piece laid on a garment has a hidden edge inside its fold as well. Leave that out.
  if (s.rim) for (let e = 0; e < count; e++) if (!s.rim[hemCorners[e * 3]] || !s.rim[hemCorners[e * 3 + 1]]) used[e] = 1;
  // Fronts buttoned to each other lie under the lap, whose own edge is the one to see.
  if (s.shut) {
    const near = new PointGrid(s.shut, 0.03);
    for (let e = 0; e < count; e++) {
      if ([hems[e * 3], hems[e * 3 + 1]].every((v) => near.closest(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2], 0.02).length)) used[e] = 1;
    }
  }
  const spine = frame.limbs.find((l) => l.id === 'spine')?.joints;
  const arms = frame.limbs.filter((l) => l.id === 'arm');
  const neck = spine?.[0], pelvis = spine?.[1];
  const lowest = r.pos.reduce((lo, y, i) => (i % 3 === 1 ? Math.min(lo, y) : lo), Infinity);
  const highest = r.pos.reduce((hi, y, i) => (i % 3 === 1 ? Math.max(hi, y) : hi), -Infinity);
  const out: EdgeRun[] = [];

  const walk = (first: number): { edges: number[]; flip: boolean[]; closed: boolean } => {
    // Start from a loose end if there is one, so an open run is not cut in the middle.
    const edges: number[] = [], flip: boolean[] = [];
    let edge = first, v = hems[first * 3];
    const start = v;
    for (;;) {
      used[edge] = 1;
      const forward = hems[edge * 3] === v;
      edges.push(edge);
      flip.push(!forward);
      v = hems[edge * 3 + (forward ? 1 : 0)];
      if (v === start) return { edges, flip, closed: true };
      const next = ends.get(v)!.find((e) => !used[e]);
      if (next === undefined) return { edges, flip, closed: false };
      edge = next;
    }
  };
  const seeds = [...Array(count).keys()].sort((a, b) => {
    const loose = (e: number): number => (ends.get(hems[e * 3])!.length === 1 ? 0 : 1);
    return loose(a) - loose(b);
  });
  for (const seed of seeds) {
    if (used[seed]) continue;
    const { edges, flip, closed } = walk(seed);
    const at = [0];
    const middle: Vec3 = [0, 0, 0];
    const mids: Vec3[] = [], lean: number[] = [], face: number[] = [];
    for (const e of edges) {
      const a = hems[e * 3] * 3, b = hems[e * 3 + 1] * 3;
      const d = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]];
      const l = Math.hypot(...d);
      at.push(at[at.length - 1] + l);
      const m: Vec3 = [(pos[a] + pos[b]) / 2, (pos[a + 1] + pos[b + 1]) / 2, (pos[a + 2] + pos[b + 2]) / 2];
      mids.push(m);
      lean.push(Math.abs(d[1]) / (l || 1));
      face.push(nrm[a + 2] + nrm[b + 2]);
      for (let k = 0; k < 3; k++) middle[k] += m[k] * l;
    }
    const length = at[at.length - 1];
    if (length < 0.01) continue;
    for (let k = 0; k < 3; k++) middle[k] /= length;

    // A loop round an arm is a cuff, wherever it ends.
    const sleeve = closed && arms.some(({ joints }) => {
      const { distance, at: along } = onChain(middle, joints);
      return distance < 0.07 && along > 0.03 && length < 1.1;
    });
    const kinds: EdgeKind[] = mids.map((m, i) => {
      if (sleeve) return 'cuff';
      if (s.rim?.[hemCorners[edges[i] * 3]] === 2) return 'front';
      if (s.rim) return pelvis && middle[1] < pelvis[1] + 0.12 ? 'pocket' : 'lapel';
      if (neck && m[1] > neck[1] - 0.16 && Math.hypot(m[0] - neck[0], m[2] - neck[2]) < 0.19 && (closed || lean[i] < 0.75 || m[2] < neck[2])) {
        // An open coat runs from the front edge into the collar. Below the collarbone it is front.
        if (!(length > 1.6 && m[2] > neck[2] + 0.02 && m[1] < neck[1] - 0.03)) return 'neck';
      }
      if (s.slot === 'bottom' && pelvis && m[1] > pelvis[1] - 0.02 && m[1] > highest - 0.12) return 'waist';
      if (lean[i] > 0.62 && face[i] > 0 && m[1] > lowest + 0.03) return 'front';
      return 'hem';
    });
    if (!sleeve) {
      const raw = kinds.slice();
      for (let i = 0; i < raw.length; i++) {
        const votes = new Map<EdgeKind, number>();
        for (let j = 0; j < raw.length; j++) {
          let gap = Math.abs(at[i] - at[j]);
          if (closed) gap = Math.min(gap, length - gap);
          if (gap <= BLUR) votes.set(raw[j], (votes.get(raw[j]) ?? 0) + at[j + 1] - at[j]);
        }
        kinds[i] = [...votes].sort((x, y) => y[1] - x[1])[0]?.[0] ?? raw[i];
      }
    }

    // Cut the loop where its kind changes. A loop of one kind stays closed.
    const cut = kinds.findIndex((k, i) => k !== kinds[(i + kinds.length - 1) % kinds.length]);
    const turn = cut < 0 ? 0 : closed ? cut : 0;
    let run: EdgeRun | null = null;
    for (let i = 0; i < edges.length; i++) {
      const j = (i + turn) % edges.length, e = edges[j], l = at[j + 1] - at[j];
      if (!run || run.kind !== kinds[j]) {
        run = { kind: kinds[j], closed: closed && cut < 0, length: 0, a: [], b: [], from: [], to: [] };
        out.push(run);
      }
      const x = hemCorners[e * 3], y = hemCorners[e * 3 + 1];
      run.a.push(flip[j] ? y : x);
      run.b.push(flip[j] ? x : y);
      run.from.push(run.length);
      run.length += l;
      run.to.push(run.length);
    }
  }
  return out;
}
