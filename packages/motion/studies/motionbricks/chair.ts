import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Quaternion as Q, Vector3 as V } from 'three';
import { bvh, flat, fps, angle, place, yaw, type Pose } from './soma.ts';
import type { openModel } from './model.ts';

export type Approach = { degrees: number; speed: number; lead: 'L' | 'R' };
export type Sequence = { frames: Pose[]; marks: Record<string, number>; approach: Approach };

type Node = {
  name: string;
  children: Node[];
  components: {
    clip: string;
    sample_time_seconds: number;
    num_poses_to_use: number;
    transition_early_by_frames: number;
  }[];
};
export function chairExample(upstream: string) {
  const file = resolve(upstream, 'assets/smart_primitives/soma/sit.smart_primitive.json');
  const tree = JSON.parse(readFileSync(file, 'utf8'));
  const nodes = (node: Node): Node[] => [node, ...node.children.flatMap(nodes)];
  function anchor(name: string) {
    const spec = nodes(tree.root).find((n) => n.name === name)!.components[0];
    const clip = bvh(resolve(dirname(file), spec.clip));
    return { clip, t: spec.sample_time_seconds, n: spec.num_poses_to_use, early: spec.transition_early_by_frames };
  }
  const down = anchor('ToSit'),
    sit = anchor('Sit'),
    up = anchor('ToStand');
  const walk = bvh(
    resolve(upstream, 'assets/motions/soma/locomotion/bs_1d_linear/Neutral_walk_forward_002__A057.bvh'),
  );
  // The chair is fixed facing +Z. Register each take by its seated hips.
  const seat = new V(0, 0, -0.03);
  function seated(clip: ReturnType<typeof bvh>, at: number) {
    const origin = flat(clip.at(at).p[0]);
    return (t: number) => place(clip.at(t), new Q(), seat.clone().sub(origin));
  }
  const lower = seated(down.clip, 3.5),
    hold = seated(sit.clip, 0),
    rise = seated(up.clip, 0);
  const sample = (at: (t: number) => Pose, count: number, start: number) =>
    Array.from({ length: count }, (_, i) => at(start + i / fps));
  function incoming({ lead, speed, degrees }: Approach) {
    // Pick the stride extremum for the requested leading foot.
    const side = lead === 'L' ? 1 : -1;
    const strides = sample((t) => walk.at(t), 36, 3).map((f) => side * (f.p[24].z - f.p[28].z));
    const t = 3 + strides.indexOf(Math.max(...strides)) / fps;
    const dir = walk.at(t + 0.4).p[0].sub(walk.at(t - 0.4).p[0]);
    const turn = yaw((degrees * Math.PI) / 180);
    const offset = new V(0, 0, 1.48 * speed).applyQuaternion(turn);
    const rot = yaw(Math.PI + (degrees * Math.PI) / 180 - angle(dir));
    offset.sub(flat(walk.at(t).p[0]).applyQuaternion(rot));
    return sample((s) => place(walk.at(t + (s - 1) * speed), rot, offset), 31, 0);
  }
  return async (model: Awaited<ReturnType<typeof openModel>>, approach: Approach): Promise<Sequence> => {
    const frames = incoming(approach);
    const marks: Record<string, number> = { approach: 0, turn: frames.length - 1 };
    const advance = async (target: Pose[], name: string, early = 0) => {
      const seq = await model.step(frames, target);
      frames.push(...seq.slice(1, seq.length - early));
      marks[name] = frames.length - 1;
    };
    await advance(sample(lower, down.n, down.t), 'lower', down.early);
    await advance([hold(0)], 'seated');
    frames.push(...sample(hold, 54, 1 / fps));
    marks.rise = frames.length - 1;
    await advance(sample(rise, up.n, up.t), 'stand');
    frames.push(...sample(rise, 32, up.t + 1 / fps));
    marks.end = frames.length - 1;
    return { frames, marks, approach };
  };
}
