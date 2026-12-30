import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadGlbAsset } from '../../src/pack-loader.ts';
import { exportSkeletonOnlyClipsGlb } from '../../src/authoring/fps-rig.ts';
import { followThighs } from './chair-hands.ts';
import { actor } from './fit.ts';
import { added, beats, cupActor } from './drink.ts';
import { drinkStation, roundTable } from './drink-station.ts';
import { validateStationSpec } from '../../src/authoring/foundry-schemas.ts';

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

const [bodies, bank, out, pack, ids = 'man,keeper,woman,maid', pattern = 'Chair_55_', stationFile] =
  process.argv.slice(2);
const raw = stationFile ? JSON.parse(readFileSync(stationFile, 'utf8')) : roundTable;
const parsed = validateStationSpec(raw);
// Prevent a malformed proxy size or centre from turning all IK targets into NaNs.
if (!parsed.spec) throw new Error(parsed.errors.join(', '));
const spec = parsed.spec,
  station = drinkStation(spec);
const { table, home } = station;
mkdirSync(out, { recursive: true });
type Contact = { startSec: number; endSec: number; startNorm: number; endNorm: number };
type Marks = {
  name: string;
  events: { name: string; time: number }[];
  footContacts: Record<string, Contact[]>;
  stationAnchors: Record<string, unknown>;
};

for (const id of ids.split(',')) {
  const body = await actor(resolve(bodies, id + '.glb'), pack);
  const fitter = cupActor(body, station);
  const { animations } = await loadGlbAsset(
    new Uint8Array(readFileSync(resolve(bank, id + '.motions.glb'))).buffer,
  );
  const marks = JSON.parse(readFileSync(resolve(bank, id + '.motions.marks.json'), 'utf8'));
  const seat = station.seat;
  if (seat && !station.backrest) {
    const height = marks.clips[0]?.stationAnchors.seatHeightM;
    if (Math.abs(seat.center[1] + seat.size[1] / 2 - height) > 0.001) {
      console.warn(
        id,
        'using the source seat height of',
        height,
        'm. Refit the chair bank to change the seat height.',
      );
    }
  }
  const results = animations
    .filter((c) => c.name.includes(pattern))
    .map((source) => {
      const previous: Marks = marks.clips.find((c: Marks) => c.name === source.name);
      const at = (label: string) => previous.events.find((e) => e.name === label)!.time;
      const name = source.name.replace('Chair_', 'Drink_');
      const start = at('seated'),
        end = at('lean');
      const { clip, track, reachMm } = fitter.bake(source, start, end, name);
      followThighs(body, clip, start, end + added);
      const shift = (t: number) => (t >= end - 1e-5 ? t + added : t);
      const events = previous.events.map((e) => ({ ...e, time: shift(e.time) }));
      for (const [n, t] of Object.entries(beats)) events.push({ name: n, time: start + t });
      events.sort((a, b) => a.time - b.time);
      const contacts = Object.fromEntries(
        Object.entries(previous.footContacts).map(([k, v]) => [
          k,
          v.map((c) => {
            const from = shift(c.startSec),
              to = shift(c.endSec);
            return {
              ...c,
              startSec: from,
              endSec: to,
              startNorm: from / clip.duration,
              endNorm: to / clip.duration,
            };
          }),
        ]),
      );
      const meta = {
        ...previous,
        stationId: spec.id,
        name,
        id: name,
        duration: clip.duration,
        events,
        marks: { start: 0, end: clip.duration },
        footContacts: contacts,
        stationAnchors: {
          ...previous.stationAnchors,
          workSurface: [table.x, table.top, table.z],
          cupHome: home.toArray(),
        },
      };
      console.log(id, name, 'reach error', reachMm.toFixed(2), 'mm');
      return { clip, track, meta };
    });
  if (!results.length) {
    console.warn(id, 'no matching chair clips');
    continue;
  }
  const glb = await exportSkeletonOnlyClipsGlb(body.skeleton, results, { rig: 'mpfb-123' });
  writeFileSync(resolve(out, id + '.motions.glb'), new Uint8Array(glb));
  writeFileSync(
    resolve(out, id + '.motions.marks.json'),
    JSON.stringify({ ...marks, clips: results.map((v) => v.meta) }, null, 2),
  );
  writeFileSync(
    resolve(out, id + '.drink.json'),
    JSON.stringify({ station: spec, clips: results.map((v) => v.track) }),
  );
}
