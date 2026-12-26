/** What the clips of a model do: its moving parts as joints, and a few motions made into keys. */
import type { Size3, VoxelGrid } from './grid.js';
import { BODY, boundsOf, indexOf, type ClipSpec, type East, type ModelBody, type MotionName, type MotionSpec } from './voxel-model.js';
import { VoxelGrid as Grid } from './grid.js';

export interface Joint {
  name: string;
  parent: number;
  /** Where it rests, in metres of the model: x east, y up, z south. */
  at: Size3;
  /** One of the pieces a part breaks into. */
  piece?: boolean;
}

export interface Rig {
  joints: Joint[];
  /** The joint each cube of the grid hangs on. */
  jointOf: Uint16Array;
}

export interface Track {
  joint: number;
  path: 'translation' | 'rotation' | 'scale';
  times: number[];
  /** Three numbers a key, or four for turns. */
  values: number[];
}

export interface Clip {
  name: string;
  seconds: number;
  tracks: Track[];
}

/** What each motion moves, so that two of one part do not pull at the same. */
export const MOVES: Readonly<Record<MotionName, Track['path'][]>> = {
  bob: ['translation'],
  pulse: ['scale'],
  spin: ['rotation'],
  wobble: ['rotation'],
  burst: ['scale'],
  shatter: [],
};

/** What a motion pulls at: a part and how it moves, or all the pieces. One clip has each once, as glTF asks. */
export function targetOf({ motion, part }: MotionSpec): string {
  return motion === 'shatter' ? 'the pieces' : `the ${MOVES[motion][0]} of ${part ?? BODY}`;
}

/** Whether a motion may stand beside others in a clip. */
export function fitsBeside(motion: MotionSpec, others: readonly MotionSpec[]): boolean {
  return others.every((one) => targetOf(one) !== targetOf(motion));
}

/** A motion that pulls at what no other of a clip does; null where all are taken. */
export function freeMotion(motions: readonly MotionSpec[], parts: readonly string[]): MotionSpec | null {
  for (const part of parts) {
    for (const motion of ['bob', 'pulse', 'wobble'] as const) {
      const one: MotionSpec = part === BODY ? { motion } : { motion, part };
      if (fitsBeside(one, motions)) return one;
    }
  }
  return null;
}

const SECONDS: Readonly<Record<string, number>> = { idle: 2, pain: 0.4, death: 0.8 };

export function clipSeconds(name: string, clip: ClipSpec): number {
  return clip.seconds ?? SECONDS[name] ?? 1;
}

function chance(at: number, seed: number): number {
  let h = Math.imul(at + 1, 0x9e3779b1) ^ Math.imul(seed + 1, 0x85ebca77);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 8) / 16777216;
}

/** Whether the model breaks up in one of its clips, for which every part is made of pieces. */
export function shatters(body: ModelBody): boolean {
  return Object.values(body.clips).some((clip) => clip.motions.some((one) => one.motion === 'shatter'));
}

/** The names of the parts, the body first, then as the marks and the parts have them. */
export function partNames(body: ModelBody): string[] {
  return [...new Set([BODY, ...Object.keys(body.parts), ...body.marks.map((mark) => mark.part)])];
}

function cubesOfPart(body: ModelBody, part: string): VoxelGrid {
  return new Grid(
    body.grid.size,
    body.grid.cells.map((slot) => (slot && body.marks[slot - 1].part === part ? slot : 0)),
  );
}

/** Where a part turns, in cubes from the middle at the floor, east, south and up: its pivot, or the middle of its foot. */
export function pivotOf(body: ModelBody, part: string): East {
  const given = body.parts[part]?.pivot;
  if (given) return given;
  const bounds = part === BODY ? null : boundsOf(cubesOfPart(body, part));
  if (!bounds) return [0, 0, 0];
  const middle = (axis: number) => (bounds.from[axis] + bounds.to[axis]) / 2 + body.corner[axis];
  return [middle(0), middle(2), bounds.from[1] + body.corner[1]];
}

/** Half the width of the mark for a light, in cubes. */
const SPARK = 0.35;

/**
 * Where a model's hinges turn and its lights are, for the view to show: boxes in cubes from the origin, east, up and south.
 * An axis is as long as what turns on it, and a light that says no place is amid its cubes.
 */
export function fittings(body: ModelBody): { kind: 'hinge' | 'lamp'; name: string; from: Size3; to: Size3 }[] {
  const upright = ([east, south, up]: East): Size3 => [east, up, south];
  const out: ReturnType<typeof fittings> = [];
  for (const [name, { joint }] of Object.entries(body.parts)) {
    if (typeof joint !== 'object' || !('hinge' in joint)) continue;
    const bounds = boundsOf(cubesOfPart(body, name));
    if (!bounds) continue;
    const at = upright(pivotOf(body, name));
    const [from, to]: Size3[] = [[...at], [...at]];
    const axis = { east: 0, up: 1, south: 2 }[joint.hinge];
    [from[axis], to[axis]] = [bounds.from[axis] + body.corner[axis] - 1, bounds.to[axis] + body.corner[axis] + 1];
    out.push({ kind: 'hinge', name, from, to });
  }
  for (const [name, { at, marks }] of Object.entries(body.lamps ?? {})) {
    let middle = at && upright(at);
    if (!middle) {
      const slots = new Set(body.marks.flatMap(({ mark }, slot) => (marks.includes(mark) ? [slot + 1] : [])));
      const [sum, { size, cells }] = [[0, 0, 0], body.grid];
      let count = 0;
      cells.forEach((slot, index) => {
        if (!slots.has(slot)) return;
        const cube = [index % size[0], Math.floor(index / size[0]) % size[1], Math.floor(index / (size[0] * size[1]))];
        cube.forEach((edge, axis) => (sum[axis] += edge + 0.5 + body.corner[axis]));
        count += 1;
      });
      if (!count) continue;
      middle = sum.map((edge) => edge / count) as Size3;
    }
    out.push({ kind: 'lamp', name, from: middle.map((edge) => edge - SPARK) as Size3, to: middle.map((edge) => edge + SPARK) as Size3 });
  }
  return out;
}

export function rigOf(body: ModelBody): Rig {
  const names = partNames(body);
  const joints: Joint[] = [{ name: 'root', parent: -1, at: [0, 0, 0] }];
  const placed = new Map<string, number>();
  const place = (part: string, below: readonly string[]): number => {
    const there = placed.get(part);
    if (there !== undefined) return there;
    const up = part === BODY ? null : (body.parts[part]?.parent ?? BODY);
    // Parts that hang on each other in a ring hang on the body instead.
    const parent = up === null ? 0 : place(names.includes(up) && !below.includes(up) && up !== part ? up : BODY, [...below, part]);
    const [east, south, high] = pivotOf(body, part);
    const at = joints.push({ name: part, parent, at: [east * body.cube, high * body.cube, south * body.cube] }) - 1;
    placed.set(part, at);
    return at;
  };
  for (const part of names) place(part, []);
  const jointOf = new Uint16Array(body.grid.cells.length);
  body.grid.cells.forEach((slot, at) => {
    if (slot) jointOf[at] = placed.get(body.marks[slot - 1].part)!;
  });
  if (shatters(body)) for (const part of names) breakUp(body, part, placed.get(part)!, joints, jointOf);
  return { joints, jointOf };
}

/** Takes a part apart into pieces about cubes that lie far from each other. */
function breakUp(body: ModelBody, part: string, parent: number, joints: Joint[], jointOf: Uint16Array): void {
  const [width, height] = body.grid.size;
  const cubes: Size3[] = [];
  body.grid.cells.forEach((slot, at) => {
    if (slot && body.marks[slot - 1].part === part) cubes.push([at % width, Math.floor(at / width) % height, Math.floor(at / (width * height))]);
  });
  if (!cubes.length) return;
  const count = Math.max(1, Math.min(14, Math.round(cubes.length / 90)));
  const far = new Float64Array(cubes.length).fill(Infinity);
  const piece = new Uint8Array(cubes.length);
  let seed = Math.floor(chance(cubes.length, 3) * cubes.length);
  for (let one = 0; one < count; one += 1) {
    const from = cubes[seed];
    let next = 0;
    cubes.forEach((cube, at) => {
      const away = (cube[0] - from[0]) ** 2 + (cube[1] - from[1]) ** 2 + (cube[2] - from[2]) ** 2;
      if (away < far[at]) [far[at], piece[at]] = [away, one];
      if (far[at] > far[next]) next = at;
    });
    seed = next;
  }
  for (let one = 0; one < count; one += 1) {
    const mine = cubes.filter((_, at) => piece[at] === one);
    if (!mine.length) continue;
    const at = [0, 1, 2].map((axis) => (mine.reduce((sum, cube) => sum + cube[axis] + 0.5, 0) / mine.length + body.corner[axis]) * body.cube) as Size3;
    let name = `${part}_piece_${one + 1}`;
    while (joints.some((other) => other.name === name)) name += '_'; // a part may be called that
    const joint = joints.push({ name, parent, at, piece: true }) - 1;
    for (const cube of mine) jointOf[indexOf(body.grid, ...cube)] = joint;
  }
}

const keys = (count: number): number[] => Array.from({ length: count + 1 }, (_, at) => at / count);
const turn = (axis: Size3, angle: number): number[] => [...axis.map((part) => part * Math.sin(angle / 2)), Math.cos(angle / 2)];

/** The clips of a model as keys for the joints of its rig. Throws where two motions of a clip pull at the same. */
export function clipsOf(body: ModelBody, rig: Rig): Clip[] {
  return Object.entries(body.clips).map(([name, clip]) => {
    const twice = clip.motions.find((one, at) => !fitsBeside(one, clip.motions.slice(0, at)));
    if (twice) throw new Error(`Two motions of ${name} move ${targetOf(twice)}; change or remove one of them.`);
    const seconds = clipSeconds(name, clip);
    const tracks = clip.motions.flatMap(({ motion, part, amount }) => {
      if (motion === 'shatter') return shatter(body, rig, seconds, amount ?? 1);
      const joint = rig.joints.findIndex((one, at) => at > 0 && one.name === (part ?? BODY));
      return joint < 0 ? [] : [moved(motion, rig, joint, seconds, amount ?? 1, body.cube)];
    });
    return { name, seconds, tracks };
  });
}

/** Where a joint is from the one it hangs on. */
export function restOf(rig: Rig, joint: number): Size3 {
  const { at, parent } = rig.joints[joint];
  return parent < 0 ? at : (at.map((edge, axis) => edge - rig.joints[parent].at[axis]) as Size3);
}

function moved(motion: MotionName, rig: Rig, joint: number, seconds: number, amount: number, cube: number): Track {
  const track = (path: Track['path'], when: number[], at: (key: number, t: number) => number[]): Track => ({
    joint,
    path,
    times: when.map((t) => t * seconds),
    values: when.flatMap((t, key) => at(key, t)),
  });
  const wave = (t: number) => (1 - Math.cos(2 * Math.PI * t)) / 2;
  if (motion === 'bob') {
    const [x, y, z] = restOf(rig, joint);
    return track('translation', keys(8), (_, t) => [x, y + wave(t) * cube * amount, z]);
  }
  if (motion === 'pulse') return track('scale', keys(8), (_, t) => [1 + 0.02 * amount * wave(t), 1 + 0.05 * amount * wave(t), 1 + 0.02 * amount * wave(t)]);
  if (motion === 'spin') return track('rotation', keys(4), (_, t) => turn([0, 1, 0], 2 * Math.PI * t));
  if (motion === 'wobble') {
    const angles = [0, 0.14, -0.1, 0.05, 0];
    return track('rotation', [0, 0.18, 0.4, 0.7, 1], (key) => turn([0.36, 0, 0.933], angles[key] * amount));
  }
  const swell = [
    [1, 1, 1],
    [1 + 0.24 * amount, 1 + 0.15 * amount, 1 + 0.24 * amount],
    [1 + 0.42 * amount, 0.28, 1 + 0.42 * amount],
    [0.05, 0.02, 0.05],
  ];
  return track('scale', [0, 0.23, 0.52, 1], (key) => swell[key]);
}

/** Every piece thrown outward, fallen, and gone by the end. */
function shatter(body: ModelBody, rig: Rig, seconds: number, amount: number): Track[] {
  const bounds = boundsOf(body.grid);
  if (!bounds) return [];
  const middle = [0, 1, 2].map((axis) => ((bounds.from[axis] + bounds.to[axis]) / 2 + body.corner[axis]) * body.cube);
  const floor = body.cube * 1.5;
  return rig.joints.flatMap((joint, at) => {
    if (!joint.piece) return [];
    const [dx, dz] = [joint.at[0] - middle[0], joint.at[2] - middle[2]];
    const around = Math.hypot(dx, dz) > body.cube ? Math.atan2(dz, dx) : chance(at, 5) * 2 * Math.PI;
    const [out, up] = [(0.8 + 0.7 * chance(at, 7)) * amount, (1.3 + 1.1 * chance(at, 11)) * amount];
    const spin = (3 + 5 * chance(at, 13)) * (chance(at, 17) < 0.5 ? -1 : 1);
    const axis: Size3 = [Math.sin(around), 0, -Math.cos(around)];
    const rest = restOf(rig, at);
    const when = keys(10);
    const times = when.map((t) => t * seconds);
    const path = times.flatMap((t) => {
      const high = Math.max(Math.min(floor, joint.at[1]) - joint.at[1], up * t - 4.9 * t * t);
      return [rest[0] + Math.cos(around) * out * t, rest[1] + high, rest[2] + Math.sin(around) * out * t];
    });
    return [
      { joint: at, path: 'translation' as const, times, values: path },
      { joint: at, path: 'rotation' as const, times, values: times.flatMap((t) => turn(axis, spin * t)) },
      { joint: at, path: 'scale' as const, times, values: when.flatMap((t) => Array<number>(3).fill(t < 0.6 ? 1 : 1 - 0.96 * ((t - 0.6) / 0.4))) },
    ];
  });
}
