import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { Mesh, SkinnedMesh, Vector3 } from 'three';
import { applyReduction, compact, openCorners } from '../../src/kernel/reduction';
import { lidTopology } from './contacts';
import { smooth } from '../gnm-anatomy/geometry';
import type { Mesh as Shape } from './model';
import type { Body } from './character';

// Shares of the *whole* dressed budget. Spend the balance on the skin,
// including any savings from parts already below their share.
function fraction(mesh: Mesh) {
  if (mesh.name.startsWith('eye')) return 0.021;
  if (mesh.name.startsWith('teeth')) return 0.045;
  if (mesh.name.startsWith('garment.boots')) {
    if (mesh.name.endsWith('lining')) return 0.004;
    if (mesh.name.endsWith('laces')) return 0.032;
    if (mesh.name.endsWith('sole')) return 0.02;
    return 0.055;
  }
  return 0.085; // hair
}

type Skin = Pick<Body['frame']['pack'], 'regions' | 'uvMap'>;
type Face = { pack: Skin; head: Shape };

// The lid's edge sits just behind the skin over the eye. Also retain
// samples across the fold. Follow the mesh outwards instead of picking
// a radius in space, which would include the cap inside the socket.
function lidSupport(head: Shape, target: number, protect: Set<number>) {
  const { next, edge, exterior } = lidTopology(head);
  const distance = new Map([...edge].map((i) => [i, 0]));
  for (const [i, d] of distance) {
    if (d === 18) continue;
    for (const j of next[i]) if (exterior.has(j) && !distance.has(j)) distance.set(j, d + 1);
  }
  for (const [i, d] of distance) {
    if (
      d === 0 ||
      (d === 6 && target >= 5000) ||
      (d === 11 && target >= 5000) ||
      (d === 3 && target >= 19000) ||
      (d <= 12 && target >= 38000)
    )
      protect.add(i - head.offset);
  }
  return distance;
}

// In a uniform reduction, one thigh can take more triangles than the
// entire head. Split only for error evaluation and pin the cut on both
// sides so UVs, weights and the welded seam agree on the output mesh.
function zones(indices: Uint32Array, pack: Skin, lock: Uint8Array) {
  const parts: number[][] = [[], [], []],
    visited = new Uint8Array(pack.regions.length);
  const zone = (v: number) => {
    const region = pack.regions[pack.uvMap[v]];
    return region === 1 ? 0 : region === 5 || region === 6 ? 1 : 2;
  };
  for (let k = 0; k < indices.length; k += 3) {
    const a = indices[k],
      b = indices[k + 1],
      c = indices[k + 2];
    const region = Math.min(zone(a), zone(b), zone(c));
    parts[region].push(a, b, c);
    for (const i of [a, b, c]) {
      visited[pack.uvMap[i]] |= 1 << region;
    }
  }
  for (const [i, id] of pack.uvMap.entries()) if (visited[id] & (visited[id] - 1)) lock[i] = 1;
  return parts.map((x) => Uint32Array.from(x));
}

function simplify(mesh: Mesh, target: number, face?: Face) {
  const geo = mesh.geometry;
  const triangles = geo.index!;
  if (triangles.count <= target * 3) return;
  const { position, normal, uv, color, skinIndex, skinWeight } = geo.attributes;
  const morphs = geo.morphAttributes.position ?? [];
  const n = position.count;
  const lock = new Uint8Array(n);
  // Closed eyelids and lips have paired edge loops. Keep the corresponding
  // vertices on both sides through the whole blink and the talking shapes.
  const protect = new Set<number>();
  const lids = face ? lidSupport(face.head, target, protect) : undefined;
  if (face) {
    const a = face.head.anatomy!;
    for (const i of [...a.seal, ...a.corners, a.upperLip, a.lowerLip, a.nose]) protect.add(i - face.head.offset);
    // Brow texture landmarks are already indexed in skin space.
    for (const brow of a.brows) for (let j = 0; j < brow.length; j += target < 5000 ? 5 : 1) protect.add(brow[j]);
    for (let j = 0; j < a.nostrils.length; j += target < 5000 ? 4 : 1) protect.add(a.nostrils[j] - face.head.offset);
    // When a complete pair of loops would crowd out the nose and ears,
    // keep spaced supports on both loops instead.
    if (target < 5000) {
      const samples: Vector3[][] = [[], []];
      for (const [i, id] of face.pack.uvMap.entries()) {
        const d = lids!.get(id + face.head.offset);
        if (d !== 6 && d !== 11) continue;
        const row = samples[d === 6 ? 0 : 1],
          p = new Vector3().fromBufferAttribute(position, i);
        if (row.every((other) => other.distanceTo(p) > 0.003)) {
          row.push(p);
          protect.add(id);
        }
      }
    }
  }
  // Use the interpolated bind pivot as a smooth skinning signal. Joint
  // indices themselves are categorical and their numerical distance has
  // no relation to how far a vertex moves at a bend.
  const pivots = mesh instanceof SkinnedMesh ? mesh.skeleton.bones.map((b) => b.getWorldPosition(new Vector3())) : [];
  const pivot = new Vector3(),
    v = new Vector3();
  const eye = mesh.name.startsWith('eye');
  const tint = eye ? 5 : 0.25;
  const weights = [
    0.45,
    0.45,
    0.06,
    0.06,
    0.06,
    tint,
    tint,
    tint,
    0.52,
    0.52,
    0.52,
    ...morphs.flatMap(() => [6, 6, 6]),
  ];
  const stride = weights.length;
  const attr = new Float32Array(n * stride);
  const textured = Boolean(uv && !color);
  for (let i = 0; i < n; i++) {
    const k = i * stride;
    const id = face?.pack.uvMap[i];
    if (id !== undefined && protect.has(id)) lock[i] = 1;
    if (textured) {
      attr[k] = uv.getX(i);
      attr[k + 1] = uv.getY(i);
    }

    let focus = 1;
    if (eye) focus = 0.2 + 8 * Math.max(0, normal.getZ(i) - 0.48);
    if (face && id !== undefined && face.pack.regions[id] === 1) {
      const travel = Math.max(...morphs.map((m) => Math.hypot(m.getX(i), m.getY(i), m.getZ(i))));
      focus += Math.min(5, travel * 700);
      if (lids!.has(id + face.head.offset)) focus += 5;
    }
    if (normal)
      v.fromBufferAttribute(normal, i)
        .multiplyScalar(focus)
        .toArray(attr, k + 2);
    if (color) v.fromBufferAttribute(color, i).toArray(attr, k + 5);
    if (skinWeight) {
      pivot.set(0, 0, 0);
      for (let j = 4 * i; j < 4 * i + 4; j++) pivot.addScaledVector(pivots[skinIndex.array[j]], skinWeight.array[j]);
      pivot.toArray(attr, k + 8);
    }
    for (let j = 0; j < morphs.length; j++) v.fromBufferAttribute(morphs[j], i).toArray(attr, k + 11 + j * 3);
  }
  // The tinted hair and boots use no texture. Their many chart breaks and
  // hard edges can collapse freely. Preserve chart boundaries on the skin.
  const source = Uint32Array.from(triangles.array);
  const parts = face ? zones(source, face.pack, lock) : [source];
  let remaining = target;
  const reduced = parts.map((part, i) => {
    const budget = parts.length === 1 || i === 2 ? remaining : Math.round(target * (i === 0 ? 0.41 : 0.18));
    if (!part.length) return part;
    const run = () =>
      MeshoptSimplifier.simplifyWithAttributes(
        part,
        position.array as Float32Array,
        3,
        attr,
        stride,
        weights,
        lock,
        Math.max(12, budget) * 3,
        1,
        textured ? ['Regularize'] : ['Regularize', 'Permissive'],
      )[0];
    let kept = run();
    // A shortcut across a fold can double a directed edge. Re-solve
    // with that edge's original neighbours held, allowing open cuffs.
    if (face)
      for (let attempt = 0; attempt < 3; attempt++) {
        const { uvMap, regions } = face.pack;
        const bad = openCorners(kept, uvMap, regions.length, true);
        if (!bad.size) break;
        for (let t = 0; t < part.length; t += 3) {
          const a = part[t],
            b = part[t + 1],
            c = part[t + 2];
          if (bad.has(uvMap[a]) || bad.has(uvMap[b]) || bad.has(uvMap[c])) lock[a] = lock[b] = lock[c] = 1;
        }
        kept = run();
      }
    if (!kept.length) kept = part;
    remaining -= kept.length / 3;
    return kept;
  });
  const out = new Uint32Array(reduced.reduce((n, arr) => n + arr.length, 0));
  let offset = 0;
  for (const arr of reduced) {
    out.set(arr, offset);
    offset += arr.length;
  }
  const plan = compact(out);
  mesh.geometry = applyReduction(geo, plan);
  if (face && lids) {
    // A long chord cuts inside the curve of the closed lid. Allow a
    // little extra depth only in the blink target and taper it into the
    // orbital fold. The coincident upper and lower rims move together.
    const clearance = Math.min(0.0015, 0.00012 + 4.8 / target);
    const blink = mesh.geometry.morphAttributes.position!;
    for (const [i, from] of plan.source.entries()) {
      const d = lids.get(face.pack.uvMap[from] + face.head.offset);
      if (d === undefined) continue;
      const side = position.getX(from) > 0 ? 0 : 1,
        delta = blink[side];
      delta.setZ(i, delta.getZ(i) + clearance * smooth(18, 10, d));
    }
  }
  return plan.source;
}

/** Rust derives both body levels from these same source corners. Keep
 * their welded ids for garment refits and the selected UVs for shading. */
export async function bodyLevel(skin: SkinnedMesh, target: number, pack: Skin, head: Shape) {
  await MeshoptSimplifier.ready;
  const copy = new SkinnedMesh(skin.geometry, skin.material);
  copy.bind(skin.skeleton, skin.bindMatrix);
  const source = simplify(copy, target, { pack, head }) ?? Uint32Array.from(pack.uvMap, (_, i) => i);
  return { geometry: copy.geometry, map: Uint16Array.from(source, (i) => pack.uvMap[i]) };
}

export async function reduceGame(skin: SkinnedMesh, budget: number, pack: Skin, head: Shape, fps: boolean) {
  await MeshoptSimplifier.ready;
  const parts: Mesh[] = [];
  skin.traverse((o) => {
    if (o instanceof Mesh && o !== skin) parts.push(o);
  });
  const full = parts.reduce((n, m) => n + m.geometry.index!.count / 3, skin.geometry.index!.count / 3);
  if (budget >= full) return full;
  let remaining = budget;
  for (const part of parts) {
    simplify(part, Math.max(16, Math.round(budget * fraction(part))));
    remaining -= part.geometry.index!.count / 3;
  }
  simplify(skin, Math.max(512, remaining), fps ? undefined : { pack, head });
  return budget - remaining + skin.geometry.index!.count / 3;
}
