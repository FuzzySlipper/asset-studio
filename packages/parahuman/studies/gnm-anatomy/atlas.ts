import { unzipSync } from 'fflate';
import { Vector3 } from 'three';
import { joint, smooth, vector, type Body } from './geometry';

export const muscles = ['deltoid', 'biceps', 'triceps', 'brachialis', 'forearm'] as const;
const bodyGroups = {
  chest: 'pecs',
  lats: 'lats',
  traps: 'traps',
  upper_back: 'lats',
  lower_back: 'erectors',
  neck: 'neck',
  abs: 'abs',
  obliques: 'obliques',
  serratus: 'obliques',
  glutes: 'glutes',
  hip_abductors: 'glutes',
  quads: 'quads',
  adductors: 'adductors',
  hamstrings: 'hamstrings',
  calves: 'calves',
  shins: 'shins',
  peroneals: 'shins',
} as const;
export type BodyGroup = (typeof bodyGroups)[keyof typeof bodyGroups];
type ArmGroup = (typeof muscles)[number];
type Muscle = ArmGroup | BodyGroup;
type TriangleSink = (a: Vector3, b: Vector3, c: Vector3) => void;
export type Atlas = ReturnType<typeof readAtlas>;

interface Structure {
  base: string;
  group: string;
  cell: number;
  side: string;
}
function muscle(s: Structure): Muscle | undefined {
  if (s.base.startsWith('deltoid_')) return 'deltoid';
  if (s.base.startsWith('triceps_')) return 'triceps';
  if (s.base.startsWith('biceps_brachii_')) return 'biceps';
  if (s.base === 'brachialis') return 'brachialis';
  if (s.group.startsWith('forearm_')) return 'forearm';
  return bodyGroups[s.group as keyof typeof bodyGroups];
}

// Read only the uncompressed muscle primitive from the pinned 1.1.1 release.
// It addresses individual structures through the U coordinate of a palette.
export function readAtlas(zip: Uint8Array) {
  const prefix = 'human-muscle-rig-male-1.1.1/human-muscle-rig.';
  const files = unzipSync(zip, { filter: (e) => ['glb', 'json'].some((ext) => e.name === prefix + ext) });
  const decode = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b));
  const meta = decode(files[prefix + 'json']);
  const glb = files[prefix + 'glb'];
  const end = 20 + new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
  const json = decode(glb.subarray(20, end));
  const { attributes, indices } = json.meshes[0].primitives.find(
    (p: { extras: { layer: string } }) => p.extras.layer === 'muscles',
  );
  function buffer(id: number) {
    const a = json.accessors[id],
      b = json.bufferViews[a.bufferView];
    const offset = glb.byteOffset + end + 8 + b.byteOffset + (a.byteOffset || 0);
    return new Uint8Array(glb.buffer, offset, b.byteLength);
  }
  const float = (b: Uint8Array) => new Float32Array(b.buffer, b.byteOffset, b.length / 4);
  const pos = float(buffer(attributes.POSITION)),
    uv = float(buffer(attributes.TEXCOORD_0));
  const index = buffer(indices);
  const tri = new Uint16Array(index.buffer, index.byteOffset, index.length / 2);
  const byCell = new Map<number, { id: Muscle; faces: number[] }>();
  for (const s of meta.structures as Structure[]) {
    const id = muscle(s);
    if (id && s.side === 'right') byCell.set(s.cell, { id, faces: [] });
  }
  for (let i = 0; i < tri.length; i += 3) {
    byCell.get(Math.floor(uv[2 * tri[i]] * meta.palette.cells))?.faces.push(tri[i], tri[i + 1], tri[i + 2]);
  }
  const point = (name: string) =>
    new Vector3().fromArray(meta.joints.find((j: { name: string }) => j.name === name).position);
  return {
    points: pos,
    structures: [...byCell.values()].filter((s) => muscles.includes(s.id as ArmGroup)),
    trunk: [...byCell.values()].filter((s) => !muscles.includes(s.id as ArmGroup)),
    head: point('head'),
    hip: point('thigh_r'),
    knee: point('shin_r'),
    ankle: point('foot_r'),
    shoulder: point('upper_arm_r'),
    elbow: point('forearm_r'),
    wrist: point('hand_r'),
  };
}

export function segment(start: Vector3, end: Vector3) {
  const length = start.distanceTo(end);
  const axis = end.clone().sub(start).normalize();
  const inner = new Vector3(0, 0, 1).cross(axis).normalize();
  const front = axis.clone().cross(inner);
  const along = (p: Vector3) => (p.dot(axis) - start.dot(axis)) / length;
  const radial = (p: Vector3) =>
    p
      .clone()
      .sub(start)
      .addScaledVector(axis, -length * along(p));
  return { start, length, axis, inner, front, along, radial };
}

// Shoulder, elbow and wrist span two coordinate frames. Blend their mappings
// around the elbow so a muscle crossing the joint stays one connected volume.
export function fitAtlas(body: Body, atlas: Atlas) {
  const shoulder = joint(body, 'upperarm_r'),
    elbow = joint(body, 'lowerarm_r'),
    wrist = joint(body, 'hand_r');
  const upper = segment(shoulder, elbow),
    lower = segment(elbow, wrist);
  const src = segment(atlas.shoulder, atlas.elbow),
    fore = segment(atlas.elbow, atlas.wrist);
  function scale(frame: typeof upper, reference: number) {
    let sum = 0,
      count = 0;
    body.regions.forEach((r, i) => {
      if (r !== 4) return;
      const p = vector(body.basePositions, i);
      if (Math.abs(frame.along(p) - 0.49) < 0.12) {
        sum += frame.radial(p).length();
        count++;
      }
    });
    return sum / count / reference;
  }
  const u = scale(upper, 0.046),
    l = scale(lower, 0.034);
  function transfer(p: Vector3, a: typeof src, b: typeof src, size: number) {
    const off = a.radial(p);
    return b.start
      .clone()
      .addScaledVector(b.axis, a.along(p) * b.length)
      .addScaledVector(b.inner, off.dot(a.inner) * size)
      .addScaledVector(b.front, off.dot(a.front) * size);
  }
  const points = new Map<number, Vector3>();
  function place(i: number) {
    if (!points.has(i)) {
      const p = vector(atlas.points, i);
      const blend = smooth(0.85, 1.15, src.along(p));
      points.set(i, transfer(p, src, upper, u).lerp(transfer(p, fore, lower, l), blend));
    }
    return points.get(i)!;
  }
  return {
    upper,
    lower,
    surfaces: atlas.structures.map(({ id, faces }) => ({
      id,
      draw: (emit: TriangleSink) => {
        for (let i = 0; i < faces.length; i += 3) emit(place(faces[i]), place(faces[i + 1]), place(faces[i + 2]));
      },
    })),
  };
}
