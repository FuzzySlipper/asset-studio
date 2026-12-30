import { describe, expect, it } from 'vitest';
import {
  marketNavigation,
  planRendezvous,
  groundDistance,
  separateRoutes,
  segmentDistance,
  type Pair,
  type GroundPose,
  type WalkerStart,
} from '../src/authoring/rendezvous.js';
import { limits } from '../studies/motionbricks/live-session.ts';
import { presets } from '../studies/motionbricks/live-presets.ts';
import { steps, restStep } from '../studies/motionbricks/live-stride.ts';

const formation: Pair<GroundPose> = [
  { x: -0.3389, z: -0.41086, yaw: 1.153963 },
  { x: 0.26448, z: 0.4016, yaw: -1.8887 },
];
const radius = 0.447;
describe('two-sided navigation to a handoff', () => {
  it('keeps the calibrated pair rigid through translation and rotation', () => {
    const navigation = marketNavigation({ ...limits, obstacles: [] });
    for (let i = 0; i < 24; i++) {
      const yaw = (i * Math.PI) / 12,
        x = Math.sin(yaw),
        z = Math.cos(yaw);
      const walkers: Pair<WalkerStart> = [
        { x: -2 * x, z: -2 * z, yaw: 0, speed: 1.2 },
        { x: 2 * x, z: 2 * z, yaw: 2.1, speed: 0.9 },
      ];
      const plan = planRendezvous({ walkers, formation, navigation, radius, candidates: [{ x: 0.2, z: -0.1 }] })!;
      const [a, b] = plan.stops;
      expect(groundDistance(a, b)).toBeCloseTo(groundDistance(...formation), 7);
      expect(a.yaw - b.yaw).toBeCloseTo(formation[0].yaw - formation[1].yaw, 7);
      expect(groundDistance(plan.centre, a)).toBeCloseTo(Math.hypot(formation[0].x, formation[0].z), 7);
      expect(plan.routes.map((p) => p.at(-1))).toEqual(plan.stops);
    }
  });
  it('shifts the rendezvous toward the slower walker and revises it around an occupied target', () => {
    const { walkers } = presets['Open lane'];
    const plan = (speed: number, obstacles: { x: number; z: number; radius: number }[] = []) =>
      planRendezvous({
        walkers: [{ ...walkers[0], speed }, walkers[1]],
        navigation: marketNavigation({ ...limits, obstacles }),
        formation,
        radius,
      })!;
    const a = plan(0.7),
      b = plan(1.4);
    expect(a.centre.x).toBeLessThan(b.centre.x - 0.6);
    const blocked = plan(1.4, [{ ...b.centre, radius: 0.42 }]);
    expect(groundDistance(blocked.centre, b.centre)).toBeGreaterThan(0.69);
  });
  it('does not let a short path cross the other approach or a solid barrier', () => {
    expect(
      separateRoutes(
        [
          [
            { x: 0, z: -2 },
            { x: 0, z: 2 },
          ],
          [
            { x: 2, z: 0 },
            { x: -2, z: 0 },
          ],
        ],
        0.3,
      ),
    ).toBe(false);
    const { walkers, obstacles } = presets['Road closed'];
    const plan = (obs: typeof obstacles) =>
      planRendezvous({ walkers, formation, radius, navigation: marketNavigation({ ...limits, obstacles: obs }) });
    expect(plan(obstacles)).toBeUndefined();
    expect(plan(obstacles.filter((o) => Math.abs(o.z) > 0.9))).toBeDefined();
  });
  it('keeps each segment outside the inflated obstacles for arbitrary starts and headings', () => {
    let seed = 123;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let connected = 0,
      blocked = 0;
    for (const { obstacles } of Object.values(presets)) {
      const navigation = marketNavigation({ ...limits, obstacles });
      const walker = () => {
        for (;;) {
          const p = {
            x: -4.53 + 9.06 * random(),
            z: -2.63 + 5.26 * random(),
            yaw: (random() * 2 - 1) * Math.PI,
            speed: 0.73 + 0.67 * random(),
          };
          if (navigation.clear(p, p, 0.469)) return p;
        }
      };
      for (let i = 0; i < 144; ) {
        const a = walker(),
          b = walker();
        if (groundDistance(a, b) < 0.96) continue;
        i++;
        const plan = planRendezvous({ walkers: [a, b], navigation, formation, radius });
        if (!navigation.from(a, radius)(b)) {
          expect(plan).toBeUndefined();
          blocked++;
          continue;
        }
        expect(plan).toBeDefined();
        connected++;
        expect(separateRoutes(plan!.routes, 2 * radius)).toBe(true);
        for (const path of plan!.routes)
          for (let j = 1; j < path.length; j++)
            for (const o of obstacles)
              expect(segmentDistance(o, path[j - 1], path[j])).toBeGreaterThanOrEqual(o.radius + radius - 1e-7);
      }
    }
    expect(connected + blocked).toBe(864);
    expect(blocked).toBeGreaterThan(0);
  }, 30000);
  it('steps around on planted feet, including at a reversal and the final stance', () => {
    const start = { x: 0, z: 0, yaw: Math.PI };
    const end = { x: 1, z: 2, yaw: Math.PI / 2 };
    const motion = steps([start, { x: 0, z: 2 }, end], restStep(start), end, 1, 0.9);
    let prev = motion.sample(0);
    for (let t = 1 / 120; t <= motion.duration; t += 1 / 120) {
      const frame = motion.sample(t);
      const changes = frame.feet.map(
        (p, i) => groundDistance(p, prev.feet[i]) + Math.abs(Math.sin((p.yaw - prev.feet[i].yaw) / 2)),
      );
      if (frame.swing === prev.swing) expect(Math.min(...changes)).toBeLessThan(1e-7);
      expect(Math.max(...changes)).toBeLessThan(0.08);
      prev = frame;
    }
    expect(motion.sample(motion.duration)).toEqual(restStep(end));
  });
});
