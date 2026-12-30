/** Ground coordinates in metres, yaw in radians from +Z towards +X. */
export type GroundPoint = { x: number; z: number };
export type GroundPose = GroundPoint & { yaw: number };
export type WalkerStart = GroundPose & { speed: number };
export type RoundObstacle = GroundPoint & { radius: number };
export type WalkArea = { min: GroundPoint; max: GroundPoint; obstacles: readonly RoundObstacle[] };
export type Path = GroundPoint[];
export type Pair<T> = [T, T];
export type MeetingPlan = {
  centre: GroundPose;
  stops: Pair<GroundPose>;
  routes: Pair<Path>;
  cost: number;
};

/** A game can provide its own navmesh queries. Routes include both ends,
 * in travel order, with standing clearance already accounted for. */
export interface MeetingNavigation {
  clear(a: GroundPoint, b: GroundPoint, radius: number): boolean;
  from(start: GroundPoint, radius: number): (end: GroundPoint) => Path | undefined;
}
export const groundDistance = (a: GroundPoint, b: GroundPoint) => Math.hypot(a.x - b.x, a.z - b.z);
export const bearing = (a: GroundPoint, b: GroundPoint) => Math.atan2(b.x - a.x, b.z - a.z);
export const angleDelta = (a: number, b: number) => Math.atan2(Math.sin(b - a), Math.cos(b - a));
export function inFrame(origin: GroundPose, local: GroundPose): GroundPose {
  const c = Math.cos(origin.yaw),
    s = Math.sin(origin.yaw);
  return {
    x: origin.x + local.x * c + local.z * s,
    z: origin.z - local.x * s + local.z * c,
    yaw: origin.yaw + local.yaw,
  };
}
export function segmentDistance(p: GroundPoint, a: GroundPoint, b: GroundPoint) {
  const x = b.x - a.x,
    z = b.z - a.z;
  const t = Math.min(1, Math.max(0, ((p.x - a.x) * x + (p.z - a.z) * z) / (x * x + z * z || 1)));
  return Math.hypot(p.x - a.x - x * t, p.z - a.z - z * t);
}
function apart(a: GroundPoint, b: GroundPoint, c: GroundPoint, d: GroundPoint, space: number) {
  const cross = (p: GroundPoint, q: GroundPoint, r: GroundPoint) =>
    (q.x - p.x) * (r.z - p.z) - (q.z - p.z) * (r.x - p.x);
  if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return false;
  return (
    segmentDistance(a, c, d) >= space &&
    segmentDistance(b, c, d) >= space &&
    segmentDistance(c, a, b) >= space &&
    segmentDistance(d, a, b) >= space
  );
}
export function separateRoutes([a, b]: Pair<Path>, space: number) {
  for (let i = 1; i < a.length; i++)
    for (let j = 1; j < b.length; j++) if (!apart(a[i - 1], a[i], b[j - 1], b[j], space)) return false;
  return true;
}

/** Static visibility graph per start. Each goal query connects to the
 * shortest reachable vertex. Check real segments, including edges
 * between samples on neighbouring obstacle rings. */
export function marketNavigation(area: WalkArea): MeetingNavigation {
  const inside = (p: GroundPoint, r: number) =>
    p.x >= area.min.x + r && p.x <= area.max.x - r && p.z >= area.min.z + r && p.z <= area.max.z - r;
  const clear = (a: GroundPoint, b: GroundPoint, r: number) =>
    inside(a, r) && inside(b, r) && area.obstacles.every((o) => segmentDistance(o, a, b) >= o.radius + r - 1e-8);
  function from(start: GroundPoint, r: number) {
    const nodes = [start],
      count = 16;
    for (const ob of area.obstacles) {
      const radius = (ob.radius + r + 0.035) / Math.cos(Math.PI / count);
      for (let i = 0; i < count; i++) {
        const ang = (i * 2 * Math.PI) / count;
        const p = { x: ob.x + radius * Math.cos(ang), z: ob.z + radius * Math.sin(ang) };
        if (clear(p, p, r)) nodes.push(p);
      }
    }
    const costs = nodes.map(() => Infinity),
      previous = nodes.map(() => -1),
      done = new Set<number>();
    costs[0] = 0;
    while (done.size < nodes.length) {
      let cur = -1,
        best = Infinity;
      for (let i = 0; i < nodes.length; i++)
        if (!done.has(i) && costs[i] < best) {
          cur = i;
          best = costs[i];
        }
      if (cur < 0) break;
      done.add(cur);
      for (let i = 1; i < nodes.length; i++) {
        if (done.has(i)) continue;
        const via = best + groundDistance(nodes[cur], nodes[i]);
        if (via < costs[i] && clear(nodes[cur], nodes[i], r)) {
          costs[i] = via;
          previous[i] = cur;
        }
      }
    }
    return (end: GroundPoint) => {
      if (clear(start, end, r)) return [start, end];
      if (!clear(end, end, r)) return;
      let at = -1,
        cost = Infinity;
      for (let i = 1; i < nodes.length; i++) {
        const score = costs[i] + groundDistance(nodes[i], end);
        if (score < cost && clear(nodes[i], end, r)) {
          at = i;
          cost = score;
        }
      }
      if (at < 0) return;
      const path = [end];
      for (; at >= 0; at = previous[at]) path.push(nodes[at]);
      return path.reverse();
    };
  }
  return { clear, from };
}

function travelTime(start: WalkerStart, goal: GroundPose, path: Path) {
  let length = 0,
    turn = 0,
    yaw = start.yaw;
  for (let i = 1; i < path.length; i++) {
    const d = groundDistance(path[i - 1], path[i]);
    if (d < 0.001) continue;
    const dir = bearing(path[i - 1], path[i]);
    length += d;
    turn += Math.abs(angleDelta(yaw, dir));
    yaw = dir;
  }
  return length / start.speed + 0.31 * turn + 0.43 * Math.abs(angleDelta(yaw, goal.yaw));
}

export interface MeetingRequest {
  walkers: Pair<WalkerStart>;
  /** Fitted stop poses relative to the shared object in its reference scene. */
  formation: Pair<GroundPose>;
  navigation: MeetingNavigation;
  radius: number;
  /** Optional world candidates, for example a game-provided interaction zone. */
  candidates?: readonly GroundPoint[];
}
function suggestedCentres([a, b]: Pair<WalkerStart>) {
  const yaw = bearing(a, b),
    len = groundDistance(a, b);
  const centre = { x: a.x, z: a.z, yaw };
  const split = a.speed / (a.speed + b.speed);
  const points: GroundPoint[] = [];
  for (const fraction of [split, 0.5, 0.32, 0.68, 0.17, 0.83]) {
    for (const side of [0, 0.46, -0.46, 0.93, -0.93, 1.55, -1.55, 2.25, -2.25]) {
      points.push(inFrame(centre, { x: side, z: fraction * len, yaw: 0 }));
    }
  }
  return points;
}
/** Place one calibrated interaction in the world. Both approach corridors
 * must fit at once, even if one walker pauses en route. */
export function planRendezvous({
  walkers,
  formation,
  navigation,
  radius,
  candidates,
}: MeetingRequest): MeetingPlan | undefined {
  const [a, b] = walkers;
  const direction = bearing(a, b) - bearing(formation[0], formation[1]);
  const queries = walkers.map((w) => navigation.from(w, radius));
  let best: MeetingPlan | undefined;
  for (const p of candidates ?? suggestedCentres(walkers)) {
    if (!navigation.clear(p, p, 0.28)) continue;
    for (let i = 0; i < 24; i++) {
      const centre = { x: p.x, z: p.z, yaw: direction + (i * Math.PI) / 12 };
      const stops: Pair<GroundPose> = [inFrame(centre, formation[0]), inFrame(centre, formation[1])];
      if (!stops.every((s) => navigation.clear(s, s, radius) && navigation.clear(s, centre, 0.28))) continue;
      const first = queries[0](stops[0]);
      if (!first) continue;
      const second = queries[1](stops[1]);
      if (!second) continue;
      const routes: Pair<Path> = [first, second];
      const x = travelTime(a, stops[0], first),
        z = travelTime(b, stops[1], second);
      const cost = Math.max(x, z) + 0.22 * (x + z) + 0.15 * Math.abs(x - z);
      if (best && cost >= best.cost) continue;
      if (!separateRoutes(routes, 2 * radius)) continue;
      best = { centre, stops, routes, cost };
    }
  }
  return best;
}
