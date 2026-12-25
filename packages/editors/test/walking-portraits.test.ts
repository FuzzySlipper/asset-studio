import { expect, it } from 'vitest';
import { actionAt, forward, glance } from '../studies/voxel-villager/expressions/glance';
import { duration } from '../studies/voxel-villager/expressions/performance';

it('leads the turn with the eyes and settles back on the same target', () => {
  const lead = glance(0.42, 0);
  expect(lead.yaw).toBe(0);
  expect(lead.yawDeg).toBeGreaterThan(15);
  const settled = glance(1, 0);
  expect(settled.yaw).toBeGreaterThan(20);
  expect(settled.yawDeg).toBeLessThan(lead.yawDeg);
  const approaching = glance(0.7, 0);
  expect(approaching.yaw + approaching.yawDeg).toBeCloseTo(settled.yaw + settled.yawDeg);
});

it('loops each walk, glance and facial performance together', () => {
  for (let actor = 0; actor < 3; actor++) {
    const start = actionAt(0, actor),
      end = actionAt(duration, actor);
    expect(start.look).toEqual(forward);
    expect(end.look).toEqual(start.look);
    expect(end.stride).toBeCloseTo(start.stride);
    for (const [key, value] of Object.entries(start.expression)) {
      expect(end.expression[key as keyof typeof start.expression]).toBeCloseTo(value);
    }
    let strideCount = 0,
      previous = start;
    for (let i = 1; i <= 312; i++) {
      const frame = actionAt(i / 30, actor);
      if (frame.stride < previous.stride) strideCount++;
      expect(Math.abs(frame.look.yawDeg)).toBeLessThanOrEqual(26);
      expect(Math.abs(frame.look.pitchDeg)).toBeLessThanOrEqual(16);
      previous = frame;
    }
    expect(strideCount).toBe(10);
  }
});
