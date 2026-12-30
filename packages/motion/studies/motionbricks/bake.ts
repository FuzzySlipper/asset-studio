import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Vector3 as V, Quaternion as Q } from 'three';
import { exportSkeletonOnlyClipsGlb } from '../../src/authoring/fps-rig.ts';
import { type Sequence } from './chair.ts';
import { pose, fps } from './soma.ts';
import { handPhase } from './lap.ts';
import { actor } from './fit.ts';

if (!globalThis.FileReader)
  Object.assign(globalThis, {
    FileReader: class {
      result?: ArrayBuffer;
      onloadend?: () => void;
      async readAsArrayBuffer(blob: Blob) {
        this.result = await blob.arrayBuffer();
        this.onloadend?.();
      }
    },
  });

export function take(file: string): Sequence {
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const rest = doc.restOffsets.map((p: number[]) => new V().fromArray(p));
  const frames = doc.frames.map((f: { globalQuats: number[][]; rootPos: number[]; contacts?: number[] }) =>
    pose(
      new V().fromArray(f.rootPos),
      f.globalQuats.map((a) => new Q().fromArray(a)),
      rest,
      f.contacts,
    ),
  );
  return { frames, marks: doc.marks, approach: doc.approach };
}

const [source, bodies, out, rules, actors = 'man,keeper,maid,woman', pattern = '', height = '0.45', priorFile] =
  process.argv.slice(2);
const seatHeight = Number(height);
const priors = priorFile ? JSON.parse(readFileSync(priorFile, 'utf8')) : {};
const files = readdirSync(source)
  .filter((f) => f.endsWith('.soma.json') && f.includes(pattern))
  .sort();
mkdirSync(out, { recursive: true });
for (const id of actors.split(',')) {
  const target = await actor(resolve(bodies, id + '.glb'), rules);
  const results = files.map((file) => {
    const seq = take(resolve(source, file));
    const name = file.split('.')[0];
    // Partial predictions would jump back to neutral midway through a step.
    const prior = priors[name];
    const synchronized = prior?.length === seq.frames.length;
    if (priorFile && !synchronized) console.warn(name, 'missing or mismatched prior, using relaxed fingers');
    const { clip, lift, gap, reach, feet, roots } = target.bake(
      seq,
      name,
      seatHeight,
      synchronized ? prior : undefined,
    );
    const { marks } = seq;
    const locks = (side: number) =>
      feet[side].locks.map(({ from, to }) => ({
        startSec: from / fps,
        endSec: to / fps,
        startNorm: from / marks.end,
        endNorm: to / marks.end,
        zone: 'full',
      }));
    // Separate the initial forward weight shift from visible vertical lift.
    const rise = roots.findIndex((p, i) => i > marks.rise && p.y >= roots[marks.rise].y + 0.035);
    const events = Object.entries(marks).map(([name, frame]) => ({
      name: name === 'rise' ? 'lean' : name,
      time: frame / fps,
    }));
    if (rise >= 0) events.push({ name: 'rise', time: rise / fps });
    for (const [k, side] of ['L', 'R'].entries()) {
      const { landing, release } = handPhase(0, marks, k);
      events.push(
        { name: 'handRest' + side, time: landing / fps },
        { name: 'handRelease' + side, time: release / fps },
      );
    }
    events.sort((a, b) => a.time - b.time);
    const meta = {
      id: clip.name,
      name: clip.name,
      duration: clip.duration,
      marks: { start: 0, end: clip.duration },
      events,
      stationId: 'chair_table',
      stationAnchors: { seatHeightM: seatHeight, standOrigin: [0, 0, 0.38], workSurface: [0, seatHeight, 0] },
      footContacts: { left: locks(0), right: locks(1) },
    };
    const mm = (m: number) => Math.round(m * 10000) / 10;
    console.log(
      id,
      clip.name,
      'seat lift',
      mm(lift),
      'gap',
      mm(Math.min(...gap)),
      mm(Math.max(...gap)),
      'reach',
      mm(Math.max(...reach)),
    );
    return { clip, meta };
  });
  const pack = await exportSkeletonOnlyClipsGlb(target.skeleton, results, { rig: 'mpfb-123' });
  writeFileSync(resolve(out, id + '.motions.glb'), new Uint8Array(pack));
  writeFileSync(
    resolve(out, id + '.motions.marks.json'),
    JSON.stringify({ schema: 'motion-marks/1', rig: 'mpfb-123', clips: results.map((r) => r.meta) }, null, 2),
  );
}
