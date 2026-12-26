import { Quaternion, Vector3 } from 'three';
import { smooth, vector } from '../gnm-anatomy/geometry';
import { globe, type Eye } from './eyes';
import type { Mesh } from './model';

export function lidContacts(meshes: Mesh[]) {
  const head = meshes[0],
    anatomy = head.anatomy!;
  const next: Set<number>[] = Array.from({ length: head.offset + head.count }, () => new Set());
  const tri = Uint16Array.from(head.triangles, (i) => head.map[i] + head.offset);
  for (let i = 0; i < tri.length; i += 3)
    for (let j = 0; j < 3; j++) {
      const a = tri[i + j],
        b = tri[i + ((j + 1) % 3)];
      next[a].add(b);
      next[b].add(a);
    }
  // Flood from the nose to both rims. The template also has a skin cap
  // inside each eye, which should never be pushed out of the socket.
  const edge = new Set(anatomy.eyes.flatMap((e) => [...e.upper, ...e.lower]));
  const exterior = new Set([anatomy.bridge]);
  for (const i of exterior) for (const j of next[i]) if (!edge.has(j)) exterior.add(j);
  return anatomy.eyes.map((eye) => lidContact(meshes, eye, neighborhood(eye, next, exterior)));
}

// Named margins are unordered vertex sets. Walk the actual edge chains
// from the tear duct to pair the lids even on tilted or very narrow eyes.
function neighborhood(eye: Eye, next: Set<number>[], exterior: Set<number>) {
  function chain(ids: number[]) {
    const path = [eye.inner],
      remaining = new Set(ids);
    remaining.delete(eye.inner);
    while (remaining.size) {
      const id = [...next[path[path.length - 1]]].find((i) => remaining.has(i))!;
      path.push(id);
      remaining.delete(id);
    }
    return path;
  }
  const upper = chain(eye.upper),
    lower = chain(eye.lower);
  const rim = [...new Set([...upper, ...lower])];
  // Diffuse pin displacements into the surrounding loops, including the
  // thickness of the lids. A distance mask in space would cross the fold.
  const rings = new Map(rim.map((i) => [i, 0]));
  for (const [i, ring] of rings) {
    if (ring >= 24) continue;
    for (const j of next[i]) if (!rings.has(j)) rings.set(j, ring + 1);
  }
  const ids = [...rings.keys()].filter((i) => rings.get(i)! <= 12);
  const index = new Map(ids.map((v, i) => [v, i]));
  let basis = ids.map((_, i) => Float32Array.from(rim, (_, j) => +(i === j)));
  const neighbors = ids.map((v) => [...next[v]].map((i) => index.get(i)!).filter((i) => i != null));
  for (let step = 0; step < 48; step++) {
    basis = basis.map((row, i) => {
      if (i < rim.length) return row;
      const avg = new Float32Array(rim.length);
      for (const j of neighbors[i]) for (let k = 0; k < avg.length; k++) avg[k] += basis[j][k];
      return avg;
    });
    for (let i = rim.length; i < ids.length; i++) {
      const row = basis[i],
        total = row.reduce((s, w) => s + w, 0);
      if (total) for (let k = 0; k < row.length; k++) row[k] /= total;
    }
  }
  const weights: number[] = [];
  for (let i = rim.length; i < ids.length; i++) {
    const fade = smooth(13, 2, rings.get(ids[i])!);
    basis[i].forEach((w, k) => {
      if (w > 0.0001) weights.push(3 * ids[i], 3 * rim[k], w * fade);
    });
  }
  return { upper, lower, rim, weights, skin: [...rings.keys()].filter((i) => exterior.has(i)) };
}

function lidContact(meshes: Mesh[], eye: Eye, band: ReturnType<typeof neighborhood>) {
  const { upper, lower, rim, weights, skin } = band;
  const shells = new WeakMap<Float32Array, ReturnType<typeof globe>>();
  const delta = new Float32Array((meshes[0].offset + meshes[0].count) * 3);
  const adjust = new Vector3(),
    d = new Vector3(),
    ray = new Vector3();
  return function fit(
    rest: Float32Array,
    points: Float32Array,
    turn: { rotation: Quaternion; center: Vector3 },
    open: Float32Array,
    blink: number,
  ) {
    const contact = Math.min(1, blink * 4 + (1 - turn.rotation.w) * 60);
    if (contact <= 0) return;
    let shell = shells.get(rest);
    if (!shell) {
      shell = globe(rest, meshes[eye.mesh], vector(rest, eye.joint));
      shells.set(rest, shell);
    }
    const inverse = turn.rotation.clone().invert();
    // Preserve the rig's gaze, cheek and corner motion. Only correct the
    // separation error: the open gap on this particular edited face goes
    // to zero over a blink. The upper lid takes most of the extra travel.
    for (let k = 0; k < upper.length; k++) {
      const a = upper[k],
        b = lower[k];
      adjust.fromArray(points, 3 * b).sub(d.fromArray(points, 3 * a));
      adjust.addScaledVector(d.fromArray(open, 3 * a).sub(ray.fromArray(open, 3 * b)), 1 - blink);
      adjust.toArray(delta, 3 * a);
      for (let j = 0; j < 3; j++) {
        const w = j === 1 ? 0.72 : 0.5;
        delta[3 * b + j] = -(1 - w) * delta[3 * a + j];
        delta[3 * a + j] *= w;
      }
    }
    // Support the margin on the turned cornea, retaining room for the
    // inner corner. The hidden skin cap behind the lids stays inside.
    for (const i of rim) {
      const j = 3 * i;
      d.fromArray(points, j).add(adjust.fromArray(delta, j)).sub(turn.center);
      ray.copy(d).applyQuaternion(inverse);
      const r = shell.radius(ray.x, ray.y, ray.z);
      const length = d.length();
      const push = Math.max(0, r + 0.12 - length) * contact;
      adjust.addScaledVector(d, push / length).toArray(delta, j);
      for (let k = 0; k < 3; k++) points[j + k] += delta[j + k];
    }
    for (let i = 0; i < weights.length; i += 3) {
      const j = weights[i],
        k = weights[i + 1],
        w = weights[i + 2];
      points[j] += w * delta[k];
      points[j + 1] += w * delta[k + 1];
      points[j + 2] += w * delta[k + 2];
    }
    // Even with a closed margin the bulge of a turned cornea can come
    // through the thin mid-lid or cheek. Support the exterior separately,
    // leaving enough space for the chord between adjacent skin vertices.
    for (const i of skin) {
      d.fromArray(points, 3 * i).sub(turn.center);
      const length = d.length();
      if (length > shell.mean + 2.4) continue;
      ray.copy(d).applyQuaternion(inverse);
      const gap = length - shell.radius(ray.x, ray.y, ray.z);
      const min = 0.3,
        ease = 0.22;
      if (gap > min + ease) continue;
      const push = gap < min - ease ? min - gap : (min + ease - gap) ** 2 / (4 * ease);
      d.multiplyScalar(1 + (push * contact) / length)
        .add(turn.center)
        .toArray(points, 3 * i);
    }
  };
}
