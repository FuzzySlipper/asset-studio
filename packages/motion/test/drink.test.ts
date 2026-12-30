import { describe, expect, it } from 'vitest';
import { Vector3 as V } from 'three';
import { added, beats, seatClock, vesselPose } from '../studies/motionbricks/drink.ts';
import { original, drinkStation, tabletopGap } from '../studies/motionbricks/drink-station.ts';
const { cupHeight, cupRadius, home, lipRadius, table } = original;

describe('seated cup interaction', () => {
  it('extends only the quiet hold and matches the source clock at both seams', () => {
    const hold = 1.8,
      duration = hold + added,
      dt = 0.0001;
    expect(seatClock(-0.2, hold)).toBe(-0.2);
    expect(seatClock(duration + 0.3, hold)).toBeCloseTo(hold + 0.3);
    for (const t of [0, duration]) {
      const slope = (seatClock(t + dt, hold) - seatClock(t - dt, hold)) / (2 * dt);
      expect(slope).toBeCloseTo(1, 3);
    }
    const samples = Array.from({ length: 841 }, (_, i) => seatClock(i / 120, hold));
    expect(samples.every((t, i) => !i || t > samples[i - 1])).toBe(true);
    const times = Object.values(beats);
    expect(times.every((t, i) => t < duration && (!i || t > times[i - 1]))).toBe(true);
  });
  it('holds the same upright prop on the table independent of character height', () => {
    for (const y of [1.18, 1.4]) {
      const { cup, cupQ } = vesselPose(new V(0, y, 0.14), 0, 0);
      expect(cup.distanceTo(home.clone().setY(table.top + cupHeight / 2))).toBeLessThan(1e-8);
      expect(new V(0, 1, 0).applyQuaternion(cupQ).y).toBeCloseTo(1);
      expect(Math.hypot(cup.x - table.x, cup.z - table.z) + cupRadius).toBeLessThan(table.radius);
    }
  });
  it('rotates around the rim while drinking and clears the work surface throughout lift', () => {
    const lip = new V(-0.035, 1.28, 0.2);
    for (let i = 0; i <= 60; i++) {
      const t = i / 60;
      const { cup, cupQ } = vesselPose(lip, 1, t);
      const p = lip.clone().sub(cup).applyQuaternion(cupQ.invert());
      expect(Math.hypot(Math.hypot(p.x, p.z) - lipRadius, p.y - cupHeight / 2)).toBeLessThan(0.001);
      const lift = vesselPose(lip, t, 0);
      const up = new V(0, 1, 0).applyQuaternion(lift.cupQ);
      const bottom = lift.cup.y - (up.y * cupHeight) / 2 - cupRadius * Math.hypot(up.x, up.z);
      expect(bottom).toBeGreaterThanOrEqual(table.top - 1e-7);
    }
  });
});

describe('changing the drink station', () => {
  it('uses the same surface for placement, collision and the fitted rim', () => {
    const station = drinkStation({
      schema: 'station-spec/1',
      id: 'long_table',
      standOrigin: [0, 0, 0.38],
      proxies: [
        { id: 'tabletop', shape: 'box', size: [1.2, 0.056, 0.7], center: [-0.84, 0.755, 0.935] },
        { id: 'cup', shape: 'cylinder', size: [0.064, 0.138, 0.064], center: [-0.361, 0.852, 0.666] },
      ],
    });
    const lip = new V(-0.05, 1.28, 0.23);
    const pt = vesselPose(lip, 0, 0, station);
    expect(pt.cup.y).toBeCloseTo(0.852);
    expect(pt.cup.x).toBeCloseTo(-0.361);
    const sample = vesselPose(lip, 1, 0.91, station);
    const local = lip.clone().sub(sample.cup).applyQuaternion(sample.cupQ.invert());
    expect(Math.hypot(local.x, local.z)).toBeCloseTo(0.0335, 2);
    expect(Math.abs(local.y - 0.069)).toBeLessThan(0.001);
    expect(tabletopGap(new V(-0.3, 0.75, 0.63), station.table)).toBeLessThan(0);
    expect(tabletopGap(new V(-0.2, 0.75, 0.63), station.table)).toBeGreaterThan(0);
    expect(tabletopGap(station.home, station.table)).toBeCloseTo(0);
  });
});
