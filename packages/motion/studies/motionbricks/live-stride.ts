import {
  angleDelta,
  bearing,
  groundDistance,
  type GroundPose,
  type Pair,
  type Path,
} from '../../src/authoring/rendezvous.ts';
import { ramp } from './exchange.ts';

export interface Plant extends GroundPose {
  width: number;
}
export interface Stride {
  root: GroundPose;
  feet: Pair<Plant>;
  swing: number;
  progress: number;
  drive: number;
  sway: number;
  lift: number;
  pitch: number;
}
type Node = GroundPose & { time: number };
const lerp = (a: number, b: number, u: number) => a + (b - a) * u;
function between(a: GroundPose, b: GroundPose, u: number) {
  return { x: lerp(a.x, b.x, u), z: lerp(a.z, b.z, u), yaw: a.yaw + angleDelta(a.yaw, b.yaw) * u };
}
export function restStep(root: GroundPose): Stride {
  const plant = { ...root, width: 1 };
  return { root, feet: [plant, plant], swing: -1, progress: 0, drive: 0, sway: 0, lift: 0, pitch: 0 };
}

/** Plan alternating support in world space. The midpoint of the next
 * stride is a footprint, never a moving offset on the pelvis. */
export function steps(path: Path, start: Stride, goal: GroundPose, speed: number, scale: number) {
  const knots: Node[] = [{ ...start.root, time: 0 }];
  const last = () => knots.at(-1)!;
  function next(target: GroundPose, dt: number) {
    knots.push({ ...target, yaw: last().yaw + angleDelta(last().yaw, target.yaw), time: last().time + dt });
  }
  function face(yaw: number, allow: number) {
    const p = last(),
      delta = angleDelta(p.yaw, yaw),
      turn = delta - Math.sign(delta) * Math.min(allow, Math.abs(delta));
    const n = Math.ceil(Math.abs(turn) / 0.74);
    for (let i = 1; i <= n; i++) next({ ...p, yaw: p.yaw + (turn * i) / n }, 0.33 + 0.07 * Math.abs(turn / n));
  }
  for (const p of path.slice(1)) {
    const d = groundDistance(last(), p);
    if (d < 1e-6) continue;
    const yaw = bearing(last(), p);
    face(yaw, 0.47);
    const here = last();
    // From double support, take a half step before asking the back leg
    // to leave the floor. A full first stride pulls the hips down sharply.
    const first = d > 0.25;
    const n = Math.max(1, Math.ceil(d / (0.535 * scale) + (first ? 0.65 : 0)));
    const run = n - (first ? 0.65 : 0);
    for (let k = 1; k <= n; k++) {
      const fraction = (k - (first ? 0.65 : 0)) / run;
      next(
        { x: lerp(here.x, p.x, fraction), z: lerp(here.z, p.z, fraction), yaw },
        Math.max(0.394, d / (speed * run)),
      );
    }
  }
  face(goal.yaw, 0);
  if (knots.length === 1 && start.swing === -1)
    return { duration: 0, sample: () => restStep(goal), boundary: () => 0 };
  if (knots.length === 1) next(goal, 0.29);
  next(goal, 0.36);
  const duration = last().time;
  const first = start.swing === -1 ? (knots[1].yaw > knots[0].yaw ? 0 : 1) : 1 - start.swing;
  const landings: Pair<Plant>[] = [start.feet];
  for (let i = 0; i < knots.length - 1; i++) {
    const end = knots[i + 1],
      after = knots[i + 2] ?? end;
    const feet: Pair<Plant> = [...landings[i]];
    const width = 1 - 0.35 * ramp(groundDistance(end, after), 0.06, 0.34);
    feet[(first + i) % 2] = { ...between(end, after, 0.5), width };
    landings.push(feet);
  }
  const segment = (t: number) => {
    for (let i = 1; i < knots.length; i++) if (t <= knots[i].time + 1e-8) return i - 1;
    return knots.length - 2;
  };
  function sample(t: number): Stride {
    if (t <= 0) return start;
    if (t >= duration - 1e-8) return restStep(goal);
    const i = segment(t),
      a = knots[i],
      b = knots[i + 1],
      dt = b.time - a.time;
    const u = Math.min(1, (t - a.time) / dt),
      side = (first + i) % 2;
    // Monotone Hermite tangents stop the hips cutting a corner.
    function coordinate(key: 'x' | 'z' | 'yaw') {
      const speed = (b[key] - a[key]) / dt;
      const tangent = (k: number) => {
        if (k <= 0 || k >= knots.length - 1) return 0;
        const x = (knots[k][key] - knots[k - 1][key]) / (knots[k].time - knots[k - 1].time);
        const y = (knots[k + 1][key] - knots[k][key]) / (knots[k + 1].time - knots[k].time);
        return x * y > 0 ? (2 * x * y) / (x + y) : 0;
      };
      return (
        a[key] +
        dt * (speed * u * u * (3 - 2 * u) + tangent(i) * u * (1 - u) ** 2 - tangent(i + 1) * u * u * (1 - u))
      );
    }
    const root = { x: coordinate('x'), z: coordinate('z'), yaw: coordinate('yaw') };
    const feet: Pair<Plant> = [...landings[i]];
    // Let the heel lift before the foot travels. Starting horizontal
    // motion immediately scuffs the toe over the first few centimetres.
    const from = feet[side],
      to = landings[i + 1][side],
      f = ramp(u, 0.035, 0.972);
    feet[side] = { ...between(from, to, f), width: lerp(from.width, to.width, f) };
    const amount = Math.min(
      1,
      groundDistance(from, to) / (0.9 * scale) + Math.abs(angleDelta(from.yaw, to.yaw)) * 0.18,
    );
    const move = Math.sin(Math.PI * u) ** 2;
    const fade = ramp(t, 0, 0.42) * ramp(duration - t, 0, 0.52);
    const drive = lerp(start.drive, 1, ramp(t, 0, 0.49)) * ramp(duration - t, 0, 0.54);
    const sway = (side === 0 ? -1 : 1) * Math.sin(Math.PI * u) * fade;
    return {
      root,
      feet,
      swing: side,
      progress: u,
      drive,
      sway,
      lift: move * (0.031 + 0.049 * amount) * scale,
      pitch: move * (0.14 + 0.32 * amount) * Math.cos(Math.PI * u),
    };
  }
  const boundary = (time: number) => (time >= duration ? duration : knots[segment(time) + 1].time);
  return { duration, sample, boundary };
}
