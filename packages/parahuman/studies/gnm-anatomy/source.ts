import { gunzipSync, strFromU8 } from 'fflate';
import { unpackExternalBodyPack, unpackExternalBodyLod } from '../../src/kernel/metahuman-kernel';
import type { Packet } from './bake';
import type { FrameSource } from './model';

// The project editor and the batch worker read the same two NeDO responses.
// Only the active LOD is needed to evaluate a saved recipe.
export function unpackSource(primary: Uint8Array, physique: Uint8Array): FrameSource {
  const packet: Packet = JSON.parse(strFromU8(gunzipSync(primary)));
  Object.assign(packet.fields, JSON.parse(strFromU8(gunzipSync(physique))));
  const bytes = (s: string) => {
    const raw = atob(s);
    const data = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
    return data;
  };
  const pack = unpackExternalBodyPack(bytes(packet.pack));
  if (packet.high) Object.assign(pack, unpackExternalBodyLod(bytes(packet.high)).mesh);
  const fields: FrameSource['fields'] = {};
  for (const [key, field] of Object.entries(packet.fields)) fields[key] = new Int16Array(bytes(field).buffer);
  return { pack, fields, height: packet.height };
}
