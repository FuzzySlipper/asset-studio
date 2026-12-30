import {
  Vector3,
  InterpolateDiscrete,
  AnimationClip,
  NumberKeyframeTrack,
  QuaternionKeyframeTrack,
  VectorKeyframeTrack,
  type Object3D,
  type Mesh,
  type Group,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { hz, type LiveSession, type LiveSetup } from './live-session.ts';
import type { MeetingPlan } from '../../src/authoring/rendezvous.ts';
import { obstacle } from './live-props.ts';

export type RunLog = {
  fps: number;
  changes: { time: number; setup: LiveSetup }[];
  plans: { time: number; plan?: MeetingPlan }[];
  events: { name: string; time: number }[];
  samples: { owner: string; stage: string; feet: number[]; revision: number }[];
};

// Capture the actual live decisions, including pauses for a new route.
// Sampling an exported file does not require the planner or the study API.
export function recording(session: LiveSession) {
  const tracks: { name: string; field: string; values: number[]; node: Object3D }[] = [];
  const transform = (node: Object3D) => {
    for (const field of ['position', 'quaternion'])
      tracks.push({ name: node.name + '.' + field, node, field, values: [] });
  };
  for (const p of session.people) {
    transform(p.group);
    for (const { node, field, name } of p.channels) tracks.push({ node, field, name, values: [] });
  }
  transform(session.cup);
  const history: ReturnType<LiveSession['info']>['setup']['obstacles'][] = [];
  const samples: RunLog['samples'] = [];
  const changes: RunLog['changes'] = [],
    plans: RunLog['plans'] = [];
  function log(): RunLog {
    return { fps: hz, events: session.info().events, changes, plans, samples };
  }
  // Record the moving root at the hip. Leaving metres of source travel
  // in the child while counter-translating the parent would move a
  // planted boot as the parent turns between exported keys.
  const position = new Map<Object3D, Vector3>();
  function capture() {
    for (const { group, pelvis } of session.people) {
      const centre = pelvis.getWorldPosition(new Vector3());
      const origin = group.getWorldPosition(new Vector3());
      position.set(group, group.parent!.worldToLocal(centre));
      position.set(pelvis, pelvis.parent!.worldToLocal(origin));
    }
    for (const t of tracks) {
      if (t.field === 'morphTargetInfluences') t.values.push(...(t.node as Mesh).morphTargetInfluences!);
      else if (t.field === 'position')
        (position.get(t.node) ?? t.node.position).toArray(t.values, t.values.length);
      else t.node.quaternion.toArray(t.values, t.values.length);
    }
    const { stage, owner, current, revision, setup, plan, time } = session.info();
    if (changes.at(-1)?.setup !== setup) changes.push({ time, setup });
    if (revision !== samples.at(-1)?.revision) plans.push({ time, plan });
    history.push(setup.obstacles);
    samples.push({ owner: owner ?? 'none', stage, feet: current.map((s) => s.swing), revision });
  }
  async function exportScene(body: Group) {
    const times = samples.map((_, i) => i / hz);
    const result = tracks.map(({ name, field, values }) =>
      field === 'quaternion'
        ? new QuaternionKeyframeTrack(name, times, values)
        : field === 'position'
          ? new VectorKeyframeTrack(name, times, values)
          : new NumberKeyframeTrack(name, times, values),
    );
    const liquid = body.getObjectByName('Liquid') as Mesh;
    liquid.morphTargetInfluences![0] = 0.0258;
    const count = Math.max(...history.map((obs) => obs.length));
    for (let i = 0; i < count; i++) {
      const row = history.map((obs) => obs[i]);
      const barrel = obstacle(row.find(Boolean)!, i);
      body.add(barrel);
      result.push(
        new VectorKeyframeTrack(
          barrel.name + '.position',
          times,
          row.flatMap((o) => (o ? [o.x, 0, o.z] : [0, -10, 0])),
          InterpolateDiscrete,
        ),
      );
    }
    const clip = new AnimationClip('Meet_on_Market_Lane', -1, result);
    body.updateMatrixWorld(true);
    return (await new GLTFExporter().parseAsync(body, {
      animations: [clip],
      binary: true,
      trs: true,
    })) as ArrayBuffer;
  }
  return { capture, exportScene, log };
}
