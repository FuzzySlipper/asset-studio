import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import '../../test/node-file-reader';
import { unpackExternalBodyPack, unpackExternalBodyLod } from '../../src/kernel/metahuman-kernel';
import { decode, evaluate, exportSkin, type FrameSource } from './model';
import { examples, bodyKey, describeFrame } from './recipes';
import { preview } from './previews';
import type { Packet } from './bake';

export function loadSource(out: string, id: string): FrameSource {
  const load = (kind: string) =>
    JSON.parse(gunzipSync(readFileSync(join(out, 'inputs', id + '.' + kind + '.gz'))).toString());
  const packet: Packet = load('primary');
  Object.assign(packet.fields, load('physique'));
  const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
  const pack = unpackExternalBodyPack(bytes(packet.pack));
  if (packet.high) Object.assign(pack, unpackExternalBodyLod(bytes(packet.high)).mesh);
  const fields: FrameSource['fields'] = {};
  for (const [key, field] of Object.entries(packet.fields)) fields[key] = new Int16Array(bytes(field).buffer);
  return { pack, fields, height: packet.height };
}

// A link can open a copy of just the HTML file. Embed the active LOD,
// authoring fields and gallery cards as inert data. Share identical blocks
// (in particular topology and UVs) across frames without losing precision.
export function embeddedData(out: string, ids: string[]) {
  const blocks = new Map<string, number>();
  const parts: string[] = [];
  const add = (id: string, data: string) =>
    parts.push('<script type="application/octet-stream" id="' + id + '">' + data + '</script>');
  for (const id of ids) {
    const json = JSON.stringify(loadSource(out, id), (_, value) => {
      if (!ArrayBuffer.isView(value)) return value;
      const encoded = gzipSync(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)).toString('base64');
      if (!blocks.has(encoded)) {
        add('block-' + blocks.size, encoded);
        blocks.set(encoded, blocks.size);
      }
      return { arrayBlock: blocks.get(encoded), type: value.constructor.name };
    });
    add('frame-' + id, gzipSync(json).toString('base64'));
    for (const name of Object.keys(examples)) {
      const key = bodyKey(id, name);
      add('card-' + key, readFileSync(join(out, 'cards', key + '.png'), 'base64'));
    }
  }
  return parts.join('\n');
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
    const frame = decode(loadSource(out, id), id);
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
