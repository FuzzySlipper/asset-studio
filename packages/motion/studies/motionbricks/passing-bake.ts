import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AnimationClip, Group, Vector3 as V } from 'three';
import { createHandIntentGroup, type ActorHandCommand } from '../../src/authoring/hand-intent.ts';
import { createPropHandoff, planPassingStops } from '../../src/authoring/prop-handoff.ts';
import { openModel } from './model.ts';
import { walkingSources } from './passing-walk.ts';
import { offerAngle, walker } from './passing-actor.ts';
import { secureContact } from './exchange-grip.ts';
import { clock, ramp, sides, trials, frameRate, worldPoint, yaw, type ExchangeTake } from './exchange.ts';

const [upstream, deps, bodies, pack, out, filter = ''] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const model = await openModel(upstream, deps);
const source = walkingSources(upstream);
const walks = [];
try {
  for (let k = 0; k < 2; k++) walks.push(await source(model, k));
} finally {
  await model.close();
}
const prop = 'DrinkingCup',
  from = { actor: 'giver', side: 'R' } as const,
  to = { actor: 'receiver', side: 'R' } as const;
const options = [...trials, { a: 'man', b: 'woman', label: 'Out of reach', timing: 'miss' } as const];
for (const [order, { a, b, label, timing }] of options.entries()) {
  const name = 'standing_' + [a, b, timing].join('_');
  if (!name.includes(filter)) continue;
  const giver = await walker(a, 0, walks[0], bodies, pack, false);
  const receiver = await walker(b, 1, walks[1], bodies, pack, timing === 'late');
  const people = [giver, receiver];
  const height = (giver.reach.shoulder.y + receiver.reach.shoulder.y) / 2 - 0.166;
  const plan = planPassingStops([giver.reach, receiver.reach], height);
  const stops = plan.stops.map(({ forward }, k) => {
    const sign = k === 0 ? 1 : -1;
    return {
      x: -sign * (forward + (timing === 'miss' && k === 1 ? 0.34 : 0)),
      z: sign * people[k].reach.across,
      yaw: (sign * Math.PI) / 2,
    };
  });
  const offer = giver.arrive - 0.27;
  const receive = Math.max(offer + 0.6, receiver.arrive + 0.07);
  const deadline = offer + 2.8;
  const cup = new Group();
  cup.name = prop;
  const hands = createHandIntentGroup(
    {
      giver: { root: giver.body.scene, skeleton: giver.body.skeleton },
      receiver: { root: receiver.body.scene, skeleton: receiver.body.skeleton },
    },
    { [prop]: cup },
  );
  const pass = createPropHandoff({ prop, from, to, deadlineSec: deadline, secureSec: clock.wait, blendSec: 0 });
  const frames: ExchangeTake['frames'] = [];
  const events: ExchangeTake['events'] = [];
  const event = (name: string, time: number) => events.push({ name, time });
  event('walk', 0);
  event('stop', giver.arrive);
  event('offer', offer + 0.86);
  event('reply', receive + 0.41);
  let end = deadline + 3.68,
    peak = 0;
  const meeting = new V(0, height, 0);
  for (let i = 0; i <= Math.round(end * frameRate); i++) {
    const time = i / frameRate,
      decision = pass.decidedAt,
      withdraw = pass.phase === 'withdrawn';
    const u = decision === undefined ? -1 : time - decision;
    let closed = false;
    hands.update(
      time,
      () => {
        const base = people.map((p) => p.prepare(time, decision));
        const positions = base.map((f, k) => worldPoint(f.root, k, stops[k]));
        const arms = people.map((p, k) =>
          p.pose(
            {
              time,
              decision,
              offer,
              receive,
              withdraw,
              partnerEye: people[1 - k].eyeHeight,
              peer: positions[1 - k],
              stop: stops[k],
              timing,
              withinReach: plan.stops[k].reachable && Math.abs(stops[k].x) <= plan.stops[k].maxForward,
            },
            base[k],
          ),
        );
        const support = meeting
          .clone()
          .add(new V(0.006 * Math.sin(3 * time), 0.005 * Math.sin(4 * time), 0.004 * Math.cos(3 * time)));
        const center = arms[0].carry.center.clone(),
          q = arms[0].carry.q.clone();
        const presented = ramp(time, offer, offer + 0.86) * (withdraw ? 1 - ramp(u, 0.24, 1.13) : 1);
        center.lerp(support, presented);
        q.slerp(yaw(offerAngle), presented);
        if (pass.phase === 'transferred') {
          const draw = ramp(u, 0.4, 1.27);
          center.lerp(arms[1].carry.center, draw);
          q.slerp(arms[1].carry.q, draw);
          center.y += 0.04 * 4 * draw * (1 - draw);
        }
        if (i === 0) {
          cup.position.copy(center);
          cup.quaternion.copy(q);
          cup.updateMatrixWorld(true);
        }
        const errors = arms.map((r) => r.finish(center, q));
        peak = Math.max(peak, ...errors);
        closed = arms.every((r) => r.close > 0.99) && Math.max(...errors) < 0.002;
      },
      () => {
        const batch: ActorHandCommand[] = [];
        if (i === 0) batch.push({ ...from, mode: 'hold', prop });
        if (time >= offer && decision === undefined) {
          const phase = pass.phase;
          const ready = plan.reachable && closed && people.every((p) => secureContact(p, cup));
          batch.push(
            ...pass.advance(time, {
              owner: hands.owner(cup),
              ready,
              cancel: timing === 'decline' && time >= receive + 0.65,
            }),
          );
          if (phase !== pass.phase)
            event(
              pass.phase === 'shared' ? 'contact' : pass.phase === 'transferred' ? 'transfer' : pass.phase,
              time,
            );
          if (pass.decidedAt !== undefined) {
            event('retract', time + 0.66);
            event('step out', time + 1.58);
            event('pass', time + 2.36);
            end = time + 3.68;
          }
        }
        return batch;
      },
    );
    people.forEach((p) => p.record());
    const owner = hands.owner(cup)?.actor;
    frames.push({
      p: cup.position.toArray(),
      q: cup.quaternion.toArray(),
      phase: pass.phase,
      owner: owner === 'receiver' || owner === 'giver' ? owner : 'table',
      fill: 0.65,
    });
  }
  const duration = (frames.length - 1) / frameRate;
  const passing = {
    stops,
    meeting: meeting.toArray(),
    deadline,
    walkers: people.map((p) => p.marks(pass.decidedAt!, duration)),
  };
  const spec: ExchangeTake = {
    name,
    label,
    timing,
    events: events.sort((a, b) => a.time - b.time),
    frames,
    fps: frameRate,
    duration,
    actors: people.map((p) => ({ id: p.id, band: p.band, lip: 0 })),
    passing,
  };
  for (const [k, p] of people.entries())
    writeFileSync(
      resolve(out, name + '.' + sides[k] + '.json'),
      JSON.stringify(AnimationClip.toJSON(p.clip(name))),
    );
  writeFileSync(resolve(out, name + '.exchange.json'), JSON.stringify(spec));
  console.log(
    order,
    name,
    pass.phase,
    pass.decidedAt,
    duration,
    'reach mm',
    Math.round(peak * 10000) / 10,
    'x',
    stops.map((s) => s.x.toFixed(2)),
    'height',
    height.toFixed(2),
  );
}
