import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AnimationClip, Group, Vector3 as V, Quaternion as Q } from 'three';
import { createHandIntentGroup, type ActorHandCommand } from '../../src/authoring/hand-intent.ts';
import { createPropHandoff } from '../../src/authoring/prop-handoff.ts';
import { participant } from './exchange-actor.ts';
import {
  trials,
  sides,
  home,
  layout,
  frameRate,
  clock,
  ramp,
  exchangePoint,
  yaw,
  placements,
  angleBetween,
  worldPoint,
  finish,
  type ExchangeTake,
} from './exchange.ts';

import { vesselPose } from './drink.ts';
import type { HandoffPhase } from '../../src/authoring/prop-handoff.ts';

// One path in station space. There is no second cup at the handover.
// Move it gently between the two hands during the shared contact.
function path(t: number, phase: HandoffPhase, decision: number | undefined, lip: V) {
  const offer = ramp(t, clock.lift, clock.offer);
  const u = decision === undefined ? -1 : t - decision;
  const back = phase === 'withdrawn' ? ramp(u, 0.56, clock.return) : 0;
  const away = offer * (1 - back);
  const center = home.clone().lerp(exchangePoint, away);
  const arc = 4 * away * (1 - away);
  center.y += arc * 0.071;
  center.z += arc * 0.046;
  const hover = (time: number) => 0.007 * Math.sin(3.2 * (time - clock.offer));
  const leave = phase === 'transferred' ? ramp(u, 0.45, 1.91) : 0;
  center.x += hover(t) * away * (1 - leave);
  center.y += 0.004 * Math.sin(4.4 * t) * away * (1 - leave);
  const q = yaw(placements[0].yaw + 0.04 + 0.27 * away);
  if (phase !== 'transferred') return { center, q, fill: 0.74 };
  const sip = ramp(u, 1.92, 2.8) * ramp(u, 3.59, 3.05);
  const down = ramp(u, 3.02, clock.put);
  const drink = vesselPose(lip, 1, sip, layout);
  const cupYaw = yaw(placements[1].yaw);
  const atMouth = worldPoint(drink.cup, 1);
  const tip = cupYaw.clone().multiply(drink.cupQ).multiply(yaw(angleBetween));
  const atTable = cupYaw.multiply(yaw(0.38 + angleBetween));
  center.lerp(atMouth, leave).lerp(finish, down);
  q.slerp(tip, leave).slerp(atTable, down);
  // Lift in the clear before approaching the face. Come back down
  // on the recipient's side, with zero velocity at both endpoints.
  center.y += 0.043 * 4 * leave * (1 - leave) + 0.072 * 4 * down * (1 - down);
  center.x -= 0.052 * 4 * down * (1 - down);
  center.z -= 0.069 * (4 * leave * (1 - leave) + 4 * down * (1 - down));
  const tilt = 0.34 + 0.6 * ramp(u, 1.92, 2.8);
  return { center, q, fill: Math.min(0.74, 1 - (0.005 + layout.interior * Math.tan(tilt)) / layout.cupHeight) };
}

function secureContact({ body, zones }: Awaited<ReturnType<typeof participant>>, cup: Group) {
  const mesh = body.mesh,
    v = new V(),
    inverse = cup.matrixWorld.clone().invert();
  let thumb = Infinity,
    finger = Infinity,
    palm = Infinity,
    min = Infinity;
  for (const { i, name } of zones) {
    mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld).applyMatrix4(inverse);
    const gap = Math.max(Math.hypot(v.x, v.z) - layout.cupRadius, Math.abs(v.y) - layout.cupHeight / 2);
    min = Math.min(min, gap);
    if (name.startsWith('thumb')) thumb = Math.min(thumb, gap);
    else if (name === 'hand_r') palm = Math.min(palm, gap);
    else finger = Math.min(finger, gap);
  }
  return Math.max(thumb, finger, palm) < 0.004 && min > -0.001;
}

const [bodies, bank, rules, out, filter = ''] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const prop = 'DrinkingCup';
const from = { actor: 'giver', side: 'R' } as const,
  to = { actor: 'receiver', side: 'R' } as const;
for (const trial of trials) {
  const { a, b, timing, label } = trial;
  const name = [a, b, timing].join('_');
  if (filter && !name.includes(filter)) continue;
  const give = await participant(a, 0, timing, bodies, bank, rules),
    take = await participant(b, 1, timing, bodies, bank, rules);
  const cup = new Group();
  cup.name = prop;
  cup.position.copy(home);
  cup.quaternion.copy(path(0, 'offered', undefined, new V()).q);
  const people = [give, take];
  const arms = createHandIntentGroup(
    Object.fromEntries(people.map((p, k) => [sides[k], { root: p.body.scene, skeleton: p.body.skeleton }])),
    { [prop]: cup },
  );
  // Both authored wrist paths already match position AND velocity at the
  // transfer. A second ease from the captured pose would brake the cup.
  const handoff = createPropHandoff({
    prop,
    from,
    to,
    deadlineSec: clock.deadline,
    secureSec: clock.wait,
    blendSec: 0,
  });
  const events: ExchangeTake['events'] = [];
  const frames: ExchangeTake['frames'] = [];
  let end = clock.deadline + 6.5,
    placed = false,
    peak = 0;
  const event = (name: string, time: number) => events.push({ name, time });
  event('look', 0);
  event('reach', 0.51);
  event('grasp', clock.pick);
  event('lift', clock.lift);
  event('offer', clock.offer);
  for (let i = 0; i <= Math.ceil(end * frameRate); i++) {
    const time = i / frameRate,
      decision = handoff.decidedAt;
    const returned = handoff.phase === 'withdrawn';
    let fill = 0.74;
    let closing = false;
    arms.update(
      time,
      () => {
        const poses = people.map((person, k) => person.pose(time, decision, returned, people[1 - k].eyeHeight));
        const target = path(time, handoff.phase, decision, poses[1].mouth);
        fill = target.fill;
        const errors = poses.map((p) => p.finish(target.center, target.q));
        peak = Math.max(peak, ...errors);
        closing = poses.every((p) => p.closed > 0.99) && Math.max(...errors) < 0.002;
      },
      () => {
        const cmds: ActorHandCommand[] = [];
        if (i === Math.round(clock.pick * frameRate)) cmds.push({ ...from, mode: 'hold', prop });
        if (time >= clock.offer && decision === undefined) {
          // Read the held cup and both deformed skins after the driver
          // and support have moved, before issuing any new commands.
          const ready = closing && people.every((p) => secureContact(p, cup));
          const phase = handoff.phase;
          cmds.push(
            ...handoff.advance(time, {
              owner: arms.owner(cup),
              ready,
              cancel: timing === 'decline' && time >= clock.decline,
            }),
          );
          if (phase !== handoff.phase)
            event(
              handoff.phase === 'shared'
                ? 'contact'
                : handoff.phase === 'transferred'
                  ? 'transfer'
                  : handoff.phase,
              time,
            );
          if (handoff.decidedAt !== undefined) {
            const accepted = handoff.phase === 'transferred';
            if (accepted) event('sip', time + 2.49);
            const place = time + (accepted ? clock.put : clock.return);
            event('place', Math.ceil(place * frameRate) / frameRate);
            event('settle', place + 1.38);
            end = place + 2.03;
          }
        }
        if (decision !== undefined && !placed && time - decision >= (returned ? clock.return : clock.put)) {
          cmds.push({ ...(returned ? from : to), mode: 'release', blendSec: 0 });
          placed = true;
        }
        return cmds;
      },
    );
    for (const p of people) p.record();
    const owner = arms.owner(cup)?.actor;
    frames.push({
      p: cup.position.toArray(),
      q: cup.quaternion.toArray(),
      phase: handoff.phase,
      owner: owner === 'giver' || owner === 'receiver' ? owner : 'table',
      fill,
    });
  }
  const duration = (frames.length - 1) / frameRate;
  const spec: ExchangeTake = {
    name,
    label,
    timing,
    fps: frameRate,
    events,
    duration,
    actors: people.map((p) => ({ id: p.id, band: p.band, lip: p.lip })),
    frames,
  };
  for (const [k, p] of people.entries()) {
    writeFileSync(
      resolve(out, name + '.' + sides[k] + '.json'),
      JSON.stringify(AnimationClip.toJSON(p.clip(name))),
    );
  }
  writeFileSync(resolve(out, name + '.exchange.json'), JSON.stringify(spec));
  console.log(
    name,
    handoff.phase,
    handoff.decidedAt,
    'duration',
    duration,
    'peak reach error mm',
    Math.round(peak * 1e4) / 10,
    'bands',
    people.map((p) => Math.round(p.band * 1e3)),
  );
}
