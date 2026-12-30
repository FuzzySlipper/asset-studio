import { Matrix4, Quaternion, Vector3 } from 'three';
import type { GlbReader, GltfMaterial } from './gltf';

export type Role = 'body' | 'eye' | 'teeth' | 'hair' | 'brow' | 'lining' | 'thread' | 'cloth';

/** One primitive of the figure, always with four joints a point on the one shared skeleton. */
export interface Part {
  name: string;
  role: Role;
  node: number;
  tri: Uint32Array;
  /** All its triangles, once those nobody sees have been taken out of `tri`. */
  whole?: Uint32Array;
  pos: Float32Array;
  nor: Float32Array;
  uv: Float32Array;
  col?: Float32Array;
  tan?: Float32Array;
  joints: Uint16Array;
  weights: Float32Array;
  morphs: Map<string, Float32Array>;
  materialId: number;
  material: GltfMaterial;
}

export interface Figure {
  parts: Part[];
  /** Node ids of the joints, and the matrices that take the bind pose to each joint. */
  joints: number[];
  jointNames: string[];
  inverseBind: Matrix4[];
  parents: Map<number, number>;
  /** Overall size against a 1.75 m adult, for the distances that were tuned on one. */
  scale: number;
}

/** What a part is, from the names an exporter gave it. Everything unknown is cloth, which is shared out by shape alone. */
export function roleOf(name: string): Role {
  const n = name.toLowerCase();
  if (/brow/.test(n)) return 'brow';
  if (/\.lining\b/.test(n)) return 'lining';
  if (/stitch|laces?\b/.test(n)) return 'thread';
  if (/teeth|tongue|gums?\b|mouth[._]interior|^mouth$|tusks?|fangs?/.test(n)) return 'teeth';
  if (/hair|\bwig|beard|moustache|mustache|whisker|lash/.test(n)) return 'hair';
  if (/sclera|cornea|(^|[^a-z])iris|(^|[^a-z])eyes?(balls?|left|right|[^a-z]|$)/.test(n)) return 'eye';
  if (/^(character|body|skin|head|human)\b/.test(n)) return 'body';
  return 'cloth';
}

const local = (n: { matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }) =>
  n.matrix ? new Matrix4().fromArray(n.matrix) : new Matrix4().compose(
    new Vector3(...(n.translation ?? [0, 0, 0])), new Quaternion(...(n.rotation ?? [0, 0, 0, 1])).normalize(), new Vector3(...(n.scale ?? [1, 1, 1])));

/** Matrices that carry bind-pose points into a pose: the figure at rest, or a clip at one time. */
export function poseMatrices(glb: GlbReader, figure: Pick<Figure, 'joints' | 'inverseBind' | 'parents'>, clip?: number, time = 0): Matrix4[] {
  const { doc } = glb, moved = new Map<number, { translation?: number[]; rotation?: number[]; scale?: number[] }>();
  if (clip !== undefined) {
    const a = doc.animations![clip];
    for (const c of a.channels) {
      const path = c.target.path as 'translation' | 'rotation' | 'scale' | 'weights';
      if (path === 'weights' || c.target.node === undefined) continue;
      const s = a.samplers[c.sampler], at = glb.read(s.input), n = path === 'rotation' ? 4 : 3, out = glb.read(s.output);
      let k = 0;
      while (k + 1 < at.length && Math.abs(at[k + 1] - time) <= Math.abs(at[k] - time)) k++;
      const from = s.interpolation === 'CUBICSPLINE' ? (3 * k + 1) * n : k * n;
      const node = moved.get(c.target.node) ?? {};
      node[path] = Array.from(out.subarray(from, from + n));
      moved.set(c.target.node, node);
    }
  }
  const world = new Map<number, Matrix4>();
  const at = (i: number): Matrix4 => {
    let m = world.get(i);
    if (m) return m;
    const own = doc.nodes[i], change = moved.get(i);
    m = local(change ? { translation: own.translation, rotation: own.rotation, scale: own.scale, ...change } : own);
    const p = figure.parents.get(i);
    if (p !== undefined) m.premultiply(at(p));
    world.set(i, m);
    return m;
  };
  return figure.joints.map((j, i) => at(j).clone().multiply(figure.inverseBind[i]));
}

/** Points of a part in a pose, with some of its morphs on. */
export function posed(part: Part, mats: Matrix4[], shapes: Record<string, number> = {}): Float32Array {
  const src = Float32Array.from(part.pos), out = new Float32Array(src.length);
  for (const [name, w] of Object.entries(shapes)) {
    const d = part.morphs.get(name);
    if (d) for (let i = 0; i < src.length; i++) src[i] += w * d[i];
  }
  for (let v = 0; v < src.length / 3; v++) {
    const x = src[3 * v], y = src[3 * v + 1], z = src[3 * v + 2];
    for (let k = 0; k < 4; k++) {
      const w = part.weights[4 * v + k];
      if (!w) continue;
      const m = mats[part.joints[4 * v + k]].elements;
      out[3 * v] += w * (m[0] * x + m[4] * y + m[8] * z + m[12]);
      out[3 * v + 1] += w * (m[1] * x + m[5] * y + m[9] * z + m[13]);
      out[3 * v + 2] += w * (m[2] * x + m[6] * y + m[10] * z + m[14]);
    }
  }
  return out;
}

export function faceNormals(pos: Float32Array, tri: Uint32Array): { normal: Float32Array; area: Float32Array } {
  const n = tri.length / 3, normal = new Float32Array(3 * n), area = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    const a = 3 * tri[3 * t], b = 3 * tri[3 * t + 1], c = 3 * tri[3 * t + 2];
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z);
    area[t] = l / 2;
    if (l) normal.set([x / l, y / l, z / l], 3 * t);
  }
  return { normal, area };
}

function smoothNormals(pos: Float32Array, tri: Uint32Array): Float32Array {
  const { normal, area } = faceNormals(pos, tri), out = new Float32Array(pos.length);
  tri.forEach((v, i) => {
    const t = Math.floor(i / 3);
    for (let c = 0; c < 3; c++) out[3 * v + c] += normal[3 * t + c] * area[t];
  });
  for (let i = 0; i < out.length; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
    for (let c = 0; c < 3; c++) out[i + c] /= l;
  }
  return out;
}

export function readFigure(glb: GlbReader): Figure {
  const { doc } = glb;
  if (!doc.skins?.length) throw new Error('A light copy needs a rigged figure, and this GLB has no skeleton.');
  const parents = new Map<number, number>();
  doc.nodes.forEach((n, i) => n.children?.forEach((c) => parents.set(c, i)));

  // Exporters may give each garment a skin of its own on the same bones. Bring them all onto one list.
  const joints: number[] = [], inverseBind: Matrix4[] = [], slot = new Map<number, number>();
  const skins = doc.skins.map((s) => {
    const ib = s.inverseBindMatrices === undefined ? undefined : glb.read(s.inverseBindMatrices);
    return s.joints.map((node, i) => {
      const m = ib ? new Matrix4().fromArray(ib, 16 * i) : new Matrix4();
      const known = slot.get(node);
      if (known === undefined) {
        slot.set(node, joints.length);
        joints.push(node);
        inverseBind.push(m);
        return joints.length - 1;
      }
      if (m.elements.some((x, k) => Math.abs(x - inverseBind[known].elements[k]) > 1e-3)) {
        throw new Error(`The parts of this figure were bound to "${doc.nodes[node].name}" in different poses.`);
      }
      return known;
    });
  });
  const rest = poseMatrices(glb, { joints, inverseBind, parents });

  const parts: Part[] = [];
  doc.nodes.forEach((node, id) => {
    if (node.mesh === undefined) return;
    const mesh = doc.meshes[node.mesh];
    for (const prim of mesh.primitives) {
      const a = prim.attributes, pos = glb.read(a.POSITION), count = pos.length / 3, tri = glb.indices(prim);
      const jointsOf = new Uint16Array(4 * count), weights = new Float32Array(4 * count);
      const morphs = new Map<string, Float32Array>();
      prim.targets?.forEach((t, i) => {
        if (t.POSITION !== undefined) morphs.set(mesh.extras?.targetNames?.[i] ?? `morph_${i}`, glb.read(t.POSITION));
      });
      let nor = a.NORMAL === undefined ? smoothNormals(pos, tri) : glb.read(a.NORMAL);
      if (node.skin !== undefined && a.JOINTS_0 !== undefined) {
        const sets = ['0', '1'].filter((s) => a[`JOINTS_${s}`] !== undefined).map((s) => [glb.read(a[`JOINTS_${s}`]), glb.read(a[`WEIGHTS_${s}`])]);
        for (let v = 0; v < count; v++) {
          const pull = new Map<number, number>();
          for (const [j, w] of sets) for (let k = 0; k < 4; k++) if (w[4 * v + k] > 0) pull.set(skins[node.skin][j[4 * v + k]], (pull.get(skins[node.skin][j[4 * v + k]]) ?? 0) + w[4 * v + k]);
          const top = [...pull].sort((p, q) => q[1] - p[1]).slice(0, 4), sum = top.reduce((s, p) => s + p[1], 0) || 1;
          if (!top.length) top.push([0, 1]);
          top.forEach(([j, w], k) => {
            jointsOf[4 * v + k] = j;
            weights[4 * v + k] = w / sum;
          });
        }
      } else {
        // A rigid piece hung on a bone: hold it there with one full weight.
        let up: number | undefined = id;
        while (up !== undefined && !slot.has(up)) up = parents.get(up);
        const bone = up === undefined ? 0 : slot.get(up)!;
        const world = local(node);
        for (let p = parents.get(id); p !== undefined; p = parents.get(p)) world.premultiply(local(doc.nodes[p]));
        const toBind = rest[bone].clone().invert().multiply(world), p = new Vector3();
        nor = Float32Array.from(nor);
        const turn = (data: Float32Array, how: (v: Vector3) => void) => {
          for (let i = 0; i < data.length; i += 3) {
            p.fromArray(data, i);
            how(p);
            p.toArray(data, i);
          }
        };
        turn(pos, (v) => v.applyMatrix4(toBind));
        turn(nor, (v) => v.transformDirection(toBind));
        const origin = new Vector3().applyMatrix4(toBind);
        for (const d of morphs.values()) turn(d, (v) => v.applyMatrix4(toBind).sub(origin));
        for (let v = 0; v < count; v++) {
          jointsOf[4 * v] = bone;
          weights[4 * v] = 1;
        }
      }
      const material = doc.materials?.[prim.material ?? -1] ?? {};
      const coord = material.pbrMetallicRoughness?.baseColorTexture?.texCoord ?? 0;
      let col = a.COLOR_0 === undefined ? undefined : glb.read(a.COLOR_0);
      if (col && doc.accessors[a.COLOR_0].type === 'VEC3') {
        const rgb = col;
        col = Float32Array.from({ length: 4 * count }, (_, i) => (i % 4 === 3 ? 1 : rgb[3 * (i >> 2) + (i % 4)]));
      }
      const name = node.name ?? mesh.name ?? `part_${parts.length}`;
      const named = [name, mesh.name ?? '', material.name ?? ''].map(roleOf).find((r) => r !== 'cloth') ?? 'cloth';
      parts.push({
        name, role: named, node: id, tri, pos, nor, col, joints: jointsOf, weights, morphs, material,
        uv: a[`TEXCOORD_${coord}`] === undefined ? new Float32Array(2 * count) : glb.read(a[`TEXCOORD_${coord}`]),
        tan: a.TANGENT === undefined ? undefined : glb.read(a.TANGENT),
        materialId: prim.material ?? -1,
      });
    }
  });
  if (!parts.length) throw new Error('The GLB has no meshes.');
  // The skin is what carries the face, or failing that the part on the most bones.
  if (!parts.some((p) => p.role === 'body')) {
    const reach = (p: Part) => 1000 * p.morphs.size + new Set(p.joints).size;
    const cloth = parts.filter((p) => p.role === 'cloth').sort((a, b) => reach(b) - reach(a));
    if (cloth[0]) cloth[0].role = 'body';
  }
  let lo = Infinity, hi = -Infinity;
  for (const p of parts) for (let i = 1; i < p.pos.length; i += 3) {
    lo = Math.min(lo, p.pos[i]);
    hi = Math.max(hi, p.pos[i]);
  }
  return { parts, joints, inverseBind, parents, jointNames: joints.map((j) => doc.nodes[j].name ?? ''), scale: (hi - lo) / 1.75 };
}

/** Joints of the head and the hands, with everything that hangs from them, and how low the throat reaches. */
export function regions(figure: Figure): { head: Set<number>; hands: Set<number>; throat: number; thighs: [Set<number>, Set<number>] } {
  const { joints, jointNames, parents, inverseBind, scale } = figure;
  const slot = new Map(joints.map((j, i) => [j, i]));
  const under = (test: RegExp) => new Set(joints.flatMap((node, i) => {
    for (let n: number | undefined = node; n !== undefined; n = parents.get(n)) {
      const s = slot.get(n);
      if (s !== undefined && test.test(jointNames[s])) return [i];
    }
    return [];
  }));
  const where = (i: number) => new Vector3().setFromMatrixPosition(inverseBind[i].clone().invert());
  const top = jointNames.findIndex((n) => /(^|[:_. ])neck/i.test(n));
  const own = (test: RegExp) => new Set(jointNames.flatMap((n, i) => (test.test(n) ? [i] : [])));
  return {
    head: under(/(^|[:_. ])head$/i),
    hands: under(/hand([_. ]?[lr])?$/i),
    throat: top < 0 ? Infinity : where(top).y - 0.1 * scale,
    thighs: [own(/(thigh|upleg|upperleg).*l$|left(up|upper)?(leg|thigh)$/i), own(/(thigh|upleg|upperleg).*r$|right(up|upper)?(leg|thigh)$/i)],
  };
}
