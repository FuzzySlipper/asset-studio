import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import '../../test/node-file-reader';
import { decode, evaluate, exportSkin, type Frame } from './model';
import { examples, bodyKey, describeFrame } from './recipes';
import { preview } from './previews';
import type { Packet } from './bake';

export function loadFrame(out: string, id: string): Frame {
  const load = (kind: string) =>
    JSON.parse(gunzipSync(readFileSync(join(out, 'inputs', id + '.' + kind + '.gz'))).toString());
  const packet: Packet = load('primary');
  Object.assign(packet.fields, load('physique'));
  return decode(packet, id);
}

// Each file stands alone. The viewer, edit recipes, simulation fields and
// pose solvers stay outside the library consumed by a game.
export async function library(out: string, ids: string[]) {
  const entries = [];
  const base = join(out, 'library');
  const cards = join(out, 'cards');
  mkdirSync(base, { recursive: true });
  mkdirSync(cards, { recursive: true });
  for (const id of ids) {
    const frame = loadFrame(out, id);
    for (const [name, r] of Object.entries(examples)) {
      const key = bodyKey(id, name);
      const points = evaluate(frame, r);
      const mesh = key + '.glb';
      writeFileSync(join(base, mesh), new Uint8Array(await exportSkin(frame, r, points)));
      writeFileSync(join(cards, key + '.png'), preview(frame, points));
      entries.push({ key, frame: id, label: describeFrame(id), build: name, statureM: frame.height, mesh });
    }
    console.log('Baked', id, '·', describeFrame(id), entries.length);
  }
  writeFileSync(
    join(base, 'index.json'),
    JSON.stringify({ format: 'parahuman-body-library/1', bodies: entries }, null, 2),
  );
}
