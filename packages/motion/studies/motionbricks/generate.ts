import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chairExample } from './chair.ts';
import { openModel } from './model.ts';
import { fps, joints, parents, offsets } from './soma.ts';

const [upstream, deps, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const model = await openModel(upstream, deps);
const sequence = chairExample(upstream);
const start = performance.now();
try {
  for (const degrees of [0, -55, 55])
    for (const speed of [0.82, 1.08])
      for (const lead of ['L', 'R'] as const) {
        const { frames, marks, approach } = await sequence(model, { degrees, speed, lead });
        const name = ['Chair', degrees, speed === 0.82 ? 'slow' : 'brisk', lead].join('_');
        // A non-finite model prediction would otherwise be serialized as null and corrupt the bake.
        if (
          frames.some(
            (f) => f.q.some((q) => !Number.isFinite(q.lengthSq())) || !Number.isFinite(f.p[0].lengthSq()),
          )
        )
          throw new Error('Invalid network prediction for ' + name);
        const sample = {
          schema: 'soma-motion/1',
          skeleton: 'soma-30',
          name,
          fps,
          unit: 'm',
          upAxis: '+Y',
          jointNames: joints,
          parentIndices: parents,
          restOffsets: offsets(frames[0]).map((p) => p.toArray()),
          stationRef: { stationId: 'chair_table', seatHeightM: 0.45, origin: [0, 0, 0], yawDeg: 0 },
          approach,
          marks,
          frames: frames.map((f) => ({
            rootPos: f.p[0].toArray(),
            globalQuats: f.q.map((q) => q.toArray()),
            contacts: f.contacts,
          })),
        };
        writeFileSync(resolve(out, name + '.soma.json'), JSON.stringify(sample));
        console.log(name, marks.lower, marks.seated, marks.rise, marks.stand, marks.end);
      }
} finally {
  await model.close();
}
console.log('Generation and export (seconds)', (performance.now() - start) / 1000);
