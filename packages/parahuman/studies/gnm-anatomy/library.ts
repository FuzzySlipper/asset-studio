import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import '../../test/node-file-reader';
import { unpackSource } from './source';
import { decode, evaluate, exportSkin, type FrameSource } from './model';
import { examples, bodyKey, describeFrame, type Recipe } from './recipes';
import { preview } from './previews';

export function loadSource(out: string, id: string): FrameSource {
  const read = (kind: string) => readFileSync(join(out, 'inputs', id + '.' + kind + '.gz'));
  return unpackSource(read('primary'), read('physique'));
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

type Configured = { key: string; frame: string; name: string; recipe: Recipe };

// Group by frame to unpack each skeleton once. Preserve the game's order
// in its index even if the artist alternated frames while selecting.
async function bake(source: string, bodies: Configured[], out?: string, cards?: string) {
  const thumbnails: Record<string, string> = {};
  const entries = new Map<
    string,
    { key: string; frame: string; label: string; build: string; statureM: number; mesh: string }
  >();
  for (const id of new Set(bodies.map((b) => b.frame))) {
    const frame = decode(loadSource(source, id), id);
    for (const { key, frame: frameID, name, recipe } of bodies) {
      if (frameID !== id) continue;
      const surface = evaluate(frame, recipe);
      if (out) {
        const mesh = key + '.glb';
        writeFileSync(join(out, mesh), new Uint8Array(await exportSkin(frame, recipe, surface)));
        entries.set(key, { key, frame: id, label: describeFrame(id), build: name, statureM: frame.height, mesh });
      }
      if (cards || !out) {
        const png = preview(frame, surface.points);
        if (cards) writeFileSync(join(cards, key + '.png'), png);
        else thumbnails[key] = Buffer.from(png).toString('base64');
      }
    }
  }
  return out ? bodies.map((b) => entries.get(b.key)) : thumbnails;
}

export function bakeBodies({ source, bodies, out }: { source: string; bodies: Configured[]; out: string }) {
  return bake(source, bodies, out);
}

export async function library(out: string, ids: string[], cardsOnly = false) {
  const base = join(out, 'library');
  const cards = join(out, 'cards');
  if (!cardsOnly) mkdirSync(base, { recursive: true });
  mkdirSync(cards, { recursive: true });
  const all = ids.flatMap((frame) =>
    Object.entries(examples).map(([name, recipe]) => ({
      key: bodyKey(frame, name),
      frame,
      name,
      recipe,
    })),
  );
  const bodies = await bake(out, all, cardsOnly ? undefined : base, cards);
  if (!cardsOnly)
    writeFileSync(join(base, 'index.json'), JSON.stringify({ format: 'parahuman-body-library/1', bodies }, null, 2));
}
