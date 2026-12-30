// CPU implementation of the public SOMA ONNX interface (docs/onnx_inference.md).
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Matrix4, Quaternion as Q, Vector3 as V } from 'three';
import { flat, fps, heading, joints, offsets, parents, place, pose, rotation6d, yaw, type Pose } from './soma.ts';

type Tensor = { data: Float32Array | Int32Array };
type Ort = {
  Tensor: new (dtype: string, values: Float32Array | Int32Array, dims: number[]) => Tensor;
  InferenceSession: {
    create(
      file: string,
      options: object,
    ): Promise<{
      run(inputs: Record<string, Tensor>): Promise<Record<string, Tensor>>;
      release(): Promise<void>;
    }>;
  };
};

export function encode(history: Pose[], target: Pose[]) {
  const last = history.at(-1)!;
  const origin = flat(last.p[0]),
    rot = yaw(heading(last) - Math.PI / 2);
  const inv = rot.clone().invert();
  const window = history.slice(-4).concat(target);
  const samples = window.map((f) => place(f, inv, origin.clone().negate().applyQuaternion(inv)));
  const g = new Float32Array(8 * 5),
    r = new Float32Array(8 * 4),
    a = new Float32Array(8 * 267);
  const mask = new Int32Array(8),
    vel = new Int32Array(8);
  samples.forEach((f, i) => {
    const h = heading(f),
      hip = f.p[0];
    mask[i] = 1;
    g.set([hip.x, hip.y, hip.z, Math.cos(h), Math.sin(h)], i * 5);
    if (i !== 3 && i !== samples.length - 1) {
      const next = samples[i + 1],
        d = heading(next) - h;
      vel[i] = 1;
      r.set(
        [Math.atan2(Math.sin(d), Math.cos(d)) * fps, (next.p[0].x - hip.x) * fps, (next.p[0].z - hip.z) * fps],
        i * 4,
      );
    }
    r[i * 4 + 3] = hip.y;
    const center = flat(hip);
    f.q.forEach((q, j) => {
      if (j)
        f.p[j]
          .clone()
          .sub(center)
          .toArray(a, i * 267 + 3 * (j - 1));
      const m = new Matrix4().makeRotationFromQuaternion(q).elements;
      a.set([m[0], m[1], m[2], m[4], m[5], m[6]], i * 267 + 87 + 6 * j);
    });
  });
  // Masked target rows still pass through rotation normalization before masking.
  for (let i = samples.length; i < 8; i++) {
    for (const [v, w] of [
      [a, 267],
      [g, 5],
      [r, 4],
    ] as const)
      v.copyWithin(i * w, (i - 1) * w, i * w);
  }
  return { origin, rot, g, r, a, mask, vel };
}

function local(f: Pose, j: number) {
  return j ? f.q[parents[j]].clone().invert().multiply(f.q[j]) : f.q[0].clone();
}

export function correct(raw: Pose[], start: Pose, end: Pose) {
  const rest = offsets(start);
  const delta = (goal: Pose, pred: Pose) => ({
    pos: goal.p[0].clone().sub(pred.p[0]),
    q: joints.map((_, j) => local(goal, j).multiply(local(pred, j).invert())),
  });
  const from = delta(start, raw[0]),
    to = delta(end, raw.at(-1)!);
  return raw.map((f, i) => {
    const t = i / (raw.length - 1);
    const root = f.p[0].clone().add(from.pos.clone().lerp(to.pos, t));
    const q: Q[] = [];
    for (let j = 0; j < joints.length; j++) {
      const rotation = local(f, j).premultiply(from.q[j].clone().slerp(to.q[j], t));
      q.push(j ? rotation.premultiply(q[parents[j]]) : rotation);
    }
    return pose(root, q, rest, f.contacts);
  });
}

export async function openModel(upstream: string, dependencies: string) {
  const ort: Ort = createRequire(resolve(dependencies, 'package.json'))('onnxruntime-node');
  const model = resolve(upstream, 'motionbricks/assets/onnx/soma/mmm_v6_soma_fp32.onnx');
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 2,
    interOpNumThreads: 1,
  });
  const floats = (a: Float32Array) => new ort.Tensor('float32', a, [1, 8, a.length / 8]);
  const ints = (a: Int32Array) => new ort.Tensor('int32', a, [1, a.length]);
  return {
    close: () => session.release(),
    async step(history: Pose[], target: Pose[], min = 6, max = 14) {
      const { origin, rot, g, r, a, mask, vel } = encode(history, target);
      const result = await session.run({
        global_root_values: floats(g),
        local_root_values: floats(r),
        local_poses: floats(a),
        has_global_root_values: ints(mask),
        has_local_root_values: ints(vel),
        has_local_poses: ints(mask),
        allowed_pred_num_tokens: ints(
          Int32Array.from({ length: 11 }, (_, i) => Number(i + 6 >= min && i + 6 <= max)),
        ),
      });
      const values = result.pred_global_motions.data as Float32Array;
      const tokens = Number(result.pred_num_tokens.data[0]);
      const rest = offsets(history.at(-1)!);
      const raw = Array.from({ length: tokens * 4 - 6 }, (_, i) => {
        const k = (i + 3) * 366;
        const root = new V().fromArray(values, k).applyQuaternion(rot).add(origin);
        const q = joints.map((_, j) => rotation6d(values, k + 92 + j * 6).premultiply(rot));
        return pose(
          root,
          q,
          rest,
          Array.from(values.slice(k + 362, k + 366), (v) => Math.min(1, Math.max(0, v))),
        );
      });
      return correct(raw, history.at(-1)!, target[0]);
    },
  };
}
