import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VoxelGrid, type Size3 } from '../src/grid.js';
import { Reliefs, carveRelief, cubeRelief, reliefReach } from '../src/relief.js';

interface EngineCase {
  name: string;
  size: Size3;
  first: Size3;
  reliefs: { slot: number; picture: string[]; border: number; wear: number }[];
  cells: string;
  halves: string;
}

/** Written by the Engine's own `svc_mesh::relief_cells`. */
const cases = JSON.parse(
  fs.readFileSync(new URL('./fixtures/engine-relief.json', import.meta.url), 'utf8'),
) as EngineCase[];

function unpack(runs: string): Uint16Array {
  return Uint16Array.from(
    runs.split(' ').flatMap((run) => {
      const [slot, count] = run.split('*').map(Number);
      return new Array<number>(count).fill(slot);
    }),
  );
}

describe('relief of half cubes', () => {
  it.each(cases)('cuts what the Engine cuts: $name', (one) => {
    const reliefs = new Reliefs();
    for (const relief of one.reliefs) reliefs.add(relief.slot, cubeRelief(relief)!);
    const halves = carveRelief(new VoxelGrid(one.size, unpack(one.cells)), reliefs, one.first);
    const expected = unpack(one.halves);
    expect(halves.cells.length).toBe(expected.length);
    expect(halves.cells.findIndex((slot, at) => slot !== expected[at])).toBe(-1);
  });

  it('is drawn as far as a half cube is two pixels wide', () => {
    expect(reliefReach(0.0625)).toBeCloseTo(14.6, 1);
  });
});
