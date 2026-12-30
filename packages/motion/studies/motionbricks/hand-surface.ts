import { Ray, Triangle, Vector3 as V, type SkinnedMesh } from 'three';
const mm = (m: number) => Math.round(m * 10000) / 10;
export function handSurface(mesh: SkinnedMesh, prefix = '', include = (name: string) => name.includes('thigh')) {
  const { skinIndex, position } = mesh.geometry.attributes;
  const indices = mesh.geometry.index!.array;
  const which = Array.from({ length: position.count }, (_, i) =>
    mesh.skeleton.bones[skinIndex.getX(i)].name.slice(prefix.length),
  );
  const p = which.map(() => new V());
  const lap = which.map(include);
  const hand = which.map((n) => /^(?:hand|(?:index|middle|ring|pinky|thumb|palm)_\d+)_[lr]$/.test(n));
  const palm = which.map((n) => n.startsWith('hand_'));
  const vertices = new Set<number>();
  const hands = ['l', 'r'].map((s) => {
    const points = [...new Set(indices)].filter((i) => hand[i] && which[i].endsWith(s));
    const edges = new Map<number, [number, number]>();
    for (let i = 0; i < indices.length; i += 3)
      for (let j = 0; j < 3; j++) {
        const a = indices[i + j],
          b = indices[i + ((j + 1) % 3)];
        if (hand[a] && hand[b] && which[a].endsWith(s) && which[b].endsWith(s))
          edges.set(Math.min(a, b) * position.count + Math.max(a, b), [a, b]);
      }
    for (const i of points) vertices.add(i);
    return { points, edges: [...edges.values()] };
  });
  const faces: { tri: Triangle; min: V; max: V }[] = [];
  const fingerFaces: [typeof faces, typeof faces] = [[], []];
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i],
      b = indices[i + 1],
      c = indices[i + 2];
    if (hand[a] && hand[b] && hand[c]) {
      const side = which[a].endsWith('_l') ? 0 : 1;
      fingerFaces[side].push({ tri: new Triangle(p[a], p[b], p[c]), min: new V(), max: new V() });
    }
    if (lap[a] && lap[b] && lap[c]) {
      vertices.add(a);
      vertices.add(b);
      vertices.add(c);
      faces.push({ tri: new Triangle(p[a], p[b], p[c]), min: new V(), max: new V() });
    }
  }
  const grid = new Map<number, typeof faces>();
  const bin = (x: number) => Math.floor(x / 0.025);
  function refresh() {
    for (const i of vertices) mesh.getVertexPosition(i, p[i]);
    indexFaces(faces);
  }
  function indexFaces(target: typeof faces) {
    grid.clear();
    for (const f of target) {
      const {
        tri: { a, b, c },
        min,
        max,
      } = f;
      min.copy(a).min(b).min(c);
      max.copy(a).max(b).max(c);
      for (let x = bin(min.x); x <= bin(max.x); x++)
        for (let z = bin(min.z); z <= bin(max.z); z++) {
          const key = x * 1024 + z;
          const list = grid.get(key);
          if (list) list.push(f);
          else grid.set(key, [f]);
        }
    }
  }
  const ray = new Ray(),
    hit = new V();
  function intersects(a: V, b: V) {
    const len = a.distanceTo(b);
    if (len < 0.0004) return false;
    ray.origin.copy(a);
    ray.direction.subVectors(b, a).normalize();
    for (let x = bin(Math.min(a.x, b.x)); x <= bin(Math.max(a.x, b.x)); x++)
      for (let z = bin(Math.min(a.z, b.z)); z <= bin(Math.max(a.z, b.z)); z++) {
        const candidates = grid.get(x * 1024 + z);
        if (!candidates) continue;
        for (const { tri, min, max } of candidates) {
          if (
            (a.x < min.x && b.x < min.x) ||
            (a.x > max.x && b.x > max.x) ||
            (a.y < min.y && b.y < min.y) ||
            (a.y > max.y && b.y > max.y) ||
            (a.z < min.z && b.z < min.z) ||
            (a.z > max.z && b.z > max.z)
          )
            continue;
          if (ray.intersectTriangle(tri.a, tri.b, tri.c, false, hit)) {
            const d = a.distanceTo(hit);
            if (d > 0.0002 && d < len - 0.0002) return true;
          }
        }
      }
    return false;
  }
  function crossing(k: number) {
    let palmHit = false,
      digitHit = false;
    for (const [i, j] of hands[k].edges) {
      const strict = palm[i] && palm[j];
      if ((strict ? palmHit : digitHit) || !intersects(p[i], p[j])) continue;
      if (strict) palmHit = true;
      else digitHit = true;
      if (palmHit && digitHit) break;
    }
    return { palmHit, digitHit };
  }
  // Hands can overlap in the front view while remaining separated in
  // depth. Check both sets of edges against the opposite hand after lift.
  function otherHand(refreshHands: boolean) {
    const boxes = hands.map((h) => {
      const min = new V(Infinity, Infinity, Infinity),
        max = new V(-Infinity, -Infinity, -Infinity);
      for (const i of h.points) {
        if (refreshHands) mesh.getVertexPosition(i, p[i]);
        min.min(p[i]);
        max.max(p[i]);
      }
      return { min, max };
    });
    for (const axis of ['x', 'y', 'z'] as const) {
      if (boxes[0].min[axis] > boxes[1].max[axis] || boxes[1].min[axis] > boxes[0].max[axis]) return false;
    }
    for (let k = 0; k < 2; k++) {
      indexFaces(fingerFaces[1 - k]);
      if (hands[k].edges.some(([i, j]) => intersects(p[i], p[j]))) return true;
    }
    return false;
  }
  // Nearest unsigned vertex-to-triangle gaps. Track the SAME pair of
  // material points over time rather than swapping to a closer face.
  function distances(k: number) {
    let base = Infinity,
      tip = Infinity;
    let pair: (() => V) | undefined;
    for (const i of hands[k].points) {
      if (!palm[i] && !which[i].includes('_03_')) continue;
      const v = p[i];
      for (const { tri, min, max } of faces) {
        const d = palm[i] ? base : tip;
        if (
          v.x < min.x - d ||
          v.x > max.x + d ||
          v.y < min.y - d ||
          v.y > max.y + d ||
          v.z < min.z - d ||
          v.z > max.z + d
        )
          continue;
        const gap = tri.closestPointToPoint(v, hit).distanceTo(v);
        if (gap >= d) continue;
        if (!palm[i]) {
          tip = gap;
          continue;
        }
        base = gap;
        const w = tri.getBarycoord(hit, new V());
        if (w)
          pair = () =>
            v.clone().addScaledVector(tri.a, -w.x).addScaledVector(tri.b, -w.y).addScaledVector(tri.c, -w.z);
      }
    }
    const initial = pair?.();
    return { palmMm: mm(base), tipMm: mm(tip), drift: () => (initial ? mm(pair!().distanceTo(initial)) : NaN) };
  }
  return { refresh, crossing, distances, otherHand };
}
