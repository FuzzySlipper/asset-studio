import { Quaternion as Q, Vector3 as V, type AnimationClip, type Group } from 'three';
import {
  marketNavigation,
  planRendezvous,
  groundDistance,
  inFrame,
  separateRoutes,
  type MeetingPlan,
  type RoundObstacle,
  type WalkerStart,
  type Pair,
  type GroundPose,
  type Path,
} from '../../src/authoring/rendezvous.ts';
import { createPropHandoff } from '../../src/authoring/prop-handoff.ts';
import { createHandIntentGroup, type ActorHandCommand } from '../../src/authoring/hand-intent.ts';
import { entry, exit, liveRig, reader } from './live-rig.ts';
import { restStep, steps, type Stride } from './live-stride.ts';
import { secureContact } from './exchange-grip.ts';
import { type ExchangeTake } from './exchange.ts';
import { world } from './arm.ts';
export const hz = 60;
const radius = 0.447;
const from = { actor: 'giver', side: 'R' } as const,
  to = { actor: 'receiver', side: 'R' } as const;
export type LiveSetup = { walkers: Pair<WalkerStart>; obstacles: RoundObstacle[] };
export const limits = { min: { x: -5.0, z: -3.1 }, max: { x: 5.0, z: 3.1 } };
type Stage = 'approach' | 'blocked' | 'exchange' | 'departure' | 'complete' | 'held';
export function liveSession(scene: Group, clip: AnimationClip, base: ExchangeTake) {
  const cup = scene.getObjectByName('DrinkingCup') as Group;
  const people: Pair<ReturnType<typeof liveRig>> = [
    liveRig(scene, clip, 'giver'),
    liveRig(scene, clip, 'receiver'),
  ];
  const contact = base.events.find((e) => e.name === 'contact')!.time;
  const switchAt = base.events.find((e) => e.name === 'transfer')!.time;
  const formation: Pair<GroundPose> = [people[0].start.base, people[1].start.base];
  const hands = createHandIntentGroup(
    Object.fromEntries(people.map((p) => [p.role, { root: p.group, skeleton: p.skeleton }])),
    { DrinkingCup: cup },
  );
  const mount = people.map((p, k) => {
    const t = k === 0 ? entry : exit;
    p.place(t, { x: 0, z: 0, yaw: 0 });
    const position = new V().fromArray(
      reader(clip.tracks.find((tr) => tr.name === 'DrinkingCup.position')!).evaluate(t),
    );
    const orientation = new Q().fromArray(
      reader(clip.tracks.find((tr) => tr.name === 'DrinkingCup.quaternion')!).evaluate(t),
    );
    return { offset: p.wrist.worldToLocal(position), rotation: world(p.wrist).invert().multiply(orientation) };
  });
  const liquid = scene.getObjectByName('Liquid') as import('three').Mesh;
  const levels = reader(clip.tracks.find((tr) => tr.name === 'Liquid.morphTargetInfluences')!).evaluate(entry);
  liquid.morphTargetInfluences!.splice(0, levels.length, ...Array.from(levels));
  type Traversal = ReturnType<typeof steps>;
  let paths: Pair<Traversal>, routes: Pair<Path>, current: Pair<Stride>, plan: MeetingPlan | undefined;
  let setup: LiveSetup,
    tick = 0,
    stage: Stage = 'blocked',
    since = 0,
    arrivedAt = Infinity,
    revision = 0;
  type Brake = { begin: number; end: number; duration: number };
  let pending: Pair<Brake> | undefined;
  function sampleTime(elapsed: number, k: number) {
    const stop = pending?.[k];
    if (!stop || elapsed <= stop.begin) return elapsed;
    const x = Math.min(1, (elapsed - stop.begin) / stop.duration);
    return stop.begin + (stop.end - stop.begin) * (2 * x - x * x);
  }
  let pass: ReturnType<typeof createPropHandoff>;
  const events: { name: string; time: number }[] = [];
  function mark(name: string) {
    events.push({ time: tick / hz, name });
  }
  const now = () => tick / hz;
  function navigate() {
    const walkers = current.map((s, i) => ({ ...s.root, speed: setup.walkers[i].speed })) as Pair<WalkerStart>;
    const navigation = marketNavigation({ ...limits, obstacles: setup.obstacles });
    plan = planRendezvous({ walkers, formation, navigation, radius });
    routes = plan?.routes ?? [
      [walkers[0], walkers[0]],
      [walkers[1], walkers[1]],
    ];
    paths = people.map((p, k) =>
      steps(routes[k], current[k], plan?.stops[k] ?? current[k].root, walkers[k].speed, p.scale),
    ) as Pair<Traversal>;
    since = now();
    revision++;
    pending = undefined;
    stage = plan ? 'approach' : 'blocked';
    mark(!plan ? 'blocked' : revision > 1 ? 'replan' : 'start');
  }
  function reset(input: LiveSetup) {
    hands.reset();
    setup = structuredClone(input);
    tick = 0;
    revision = 0;
    arrivedAt = Infinity;
    events.length = 0;
    current = [restStep(input.walkers[0]), restStep(input.walkers[1])];
    navigate();
    hands.update(
      0,
      () => {
        people.forEach((p, k) => {
          p.walk(current[k], false);
          if (k === 0) p.level(mount[k].rotation);
        });
        const wrist = people[0].wrist;
        cup.position.copy(wrist.localToWorld(mount[0].offset.clone()));
        cup.quaternion.copy(world(wrist)).multiply(mount[0].rotation);
        cup.updateMatrixWorld(true);
      },
      [{ ...from, mode: 'hold', prop: cup.name }],
    );
  }
  function change(input: LiveSetup) {
    if (stage !== 'approach' && stage !== 'blocked') return false;
    const elapsed = now() - since;
    const ends =
      pending ??
      (paths.map((p) => {
        const first = p.boundary(elapsed);
        const end = first - elapsed < 0.115 ? p.boundary(first + 0.001) : first;
        return { begin: elapsed, end: Math.max(elapsed, end), duration: Math.max(0.001, 2 * (end - elapsed)) };
      }) as Pair<Brake>);
    // An obstacle may close a future route but cannot materialize inside
    // either walker or the step already being taken.
    const nav = marketNavigation({ ...limits, obstacles: input.obstacles });
    if (
      current.some((s, k) => {
        const path = paths[k],
          end = ends[k].end;
        const boundary = path.sample(Math.min(end, path.boundary(sampleTime(elapsed, k)))).root;
        return !nav.clear(s.root, boundary, radius) || !nav.clear(boundary, path.sample(end).root, radius);
      })
    )
      return false;
    setup = structuredClone(input);
    pending = ends;
    return true;
  }
  function depart() {
    const frame = plan!.centre;
    const nav = marketNavigation({ ...limits, obstacles: setup.obstacles });
    current = people.map((p) => restStep(inFrame(frame, p.end.base))) as Pair<Stride>;
    const choices = current.map(({ root }, k) => {
      const result: GroundPose[] = [];
      for (const angle of [0.18, 0.48, 0.87, 1.3, 1.9, 2.6]) {
        const yaw = frame.yaw + ((k === 0 ? 1 : -1) * Math.PI) / 2 + angle;
        for (const d of [1.94, 1.42, 1.03, 0.64]) {
          const goal = { x: root.x + Math.sin(yaw) * d, z: root.z + Math.cos(yaw) * d, yaw };
          if (nav.clear(root, goal, radius)) {
            result.push(goal);
            break;
          }
        }
      }
      result.push(root);
      return result;
    });
    let best = -Infinity,
      targets: Pair<GroundPose> = [current[0].root, current[1].root];
    for (const a of choices[0])
      for (const b of choices[1]) {
        const pair: Pair<Path> = [
          [current[0].root, a],
          [current[1].root, b],
        ];
        const cost =
          groundDistance(a, current[0].root) +
          groundDistance(b, current[1].root) +
          0.16 * groundDistance(a, b) -
          0.16 * (choices[0].indexOf(a) + choices[1].indexOf(b));
        if (cost > best && separateRoutes(pair, 2 * radius)) {
          best = cost;
          targets = [a, b];
        }
      }
    routes = [
      [current[0].root, targets[0]],
      [current[1].root, targets[1]],
    ];
    paths = people.map((p, k) =>
      steps(routes[k], current[k], targets[k], setup.walkers[k].speed, p.scale),
    ) as Pair<Traversal>;
    since = now();
    stage = 'departure';
    mark('leave');
  }
  function advance() {
    if (
      stage === 'complete' ||
      stage === 'held' ||
      (stage === 'blocked' && !pending && now() - since >= Math.max(...paths.map((p) => p.duration)))
    )
      return;
    tick++;
    const t = now(),
      elapsed = t - since;
    if (stage === 'approach' || stage === 'departure' || stage === 'blocked') {
      const after = stage === 'departure';
      current = paths.map((p, k) => p.sample(sampleTime(elapsed, k))) as Pair<Stride>;
      hands.update(t, () => {
        for (const [k, p] of people.entries()) {
          p.walk(current[k], after);
          if ((k === 1) === after) p.level(mount[k].rotation);
        }
      });
      if (pending && elapsed >= Math.max(...pending.map((s) => s.begin + s.duration)) - 1e-8) {
        navigate();
        return;
      }
      if (!pending && elapsed >= Math.max(...paths.map((p) => p.duration)) - 1e-8) {
        if (after) {
          stage = 'complete';
          mark('end');
        } else if (stage === 'approach') {
          arrivedAt = t;
          stage = 'exchange';
          mark('both planted');
          pass = createPropHandoff({
            prop: cup.name,
            from,
            to,
            secureSec: 0.22,
            deadlineSec: t + 3.2,
            blendSec: 0,
          });
        }
      }
      return;
    }
    const soften = (d: number) => (d >= 0.24 ? d : (d * d * (2 - d / 0.24)) / 0.24);
    const at =
      pass.decidedAt === undefined
        ? Math.min(entry + soften(t - arrivedAt), switchAt)
        : exit - soften(Math.max(0, exit - switchAt - t + pass.decidedAt));
    hands.update(
      t,
      () => {
        for (const p of people) p.place(at, plan!.centre);
      },
      () => {
        const cmds: ActorHandCommand[] = [];
        if (at >= contact - 1e-7 && pass.decidedAt === undefined) {
          const last = pass.phase;
          const ready = people.every((p) => secureContact(p.hand, cup));
          cmds.push(...pass.advance(t, { owner: hands.owner(cup), ready }));
          if (last !== pass.phase) mark(pass.phase);
        }
        return cmds;
      },
    );
    if (pass.phase === 'withdrawn') stage = 'held';
    if (at >= exit - 1e-7 && pass.phase === 'transferred') depart();
  }
  function info() {
    return {
      time: now(),
      stage,
      setup,
      revision,
      events,
      plan,
      routes,
      current,
      stationary: !pending && now() - since >= Math.max(...paths.map((p) => p.duration)),
      owner: hands.owner(cup)?.actor,
      pending: !!pending,
      shared: stage === 'exchange' && pass.phase === 'shared',
      arrivals: paths.map((p) => since + p.duration),
    };
  }
  return { reset, change, advance, info, cup, people, formation };
}
export type LiveSession = ReturnType<typeof liveSession>;
