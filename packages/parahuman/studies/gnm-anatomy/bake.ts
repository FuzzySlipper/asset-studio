import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unpackExternalBodyPack, unpackExternalBodyLod } from '../../src/kernel/metahuman-kernel';
import { openClothDevice } from '../../src/cloth/solver';
import { abdomenFields } from './abdomen';
import { readAtlas } from './atlas';
import { armFields } from './arm';
import { joint } from './geometry';

export interface Packet {
  pack: string;
  high?: string;
  fields: Record<string, string>;
}

export async function bake(gpu: GPU, inputs: string, frames: string[], zip: Uint8Array, gnm: boolean) {
  const atlas = readAtlas(zip);
  const gpuInfo = await openClothDevice(gpu);
  // Without WebGPU there is no simulation data to embed in the viewer.
  if (!gpuInfo) throw Error('NeDO study needs a hardware WebGPU adapter for its volume solves.');
  const { device, name } = gpuInfo;
  console.log(name);
  const result: Record<string, Packet> = {};
  try {
    for (const id of frames) {
      const bytes = readFileSync(gnm ? join(inputs, id + '.aspack') : join(inputs, id, 'metahuman.aspack'));
      const high = gnm ? undefined : readFileSync(join(inputs, id, 'metahuman-high.aspack'));
      const body = unpackExternalBodyPack(new Uint8Array(bytes));
      if (high) Object.assign(body, unpackExternalBodyLod(new Uint8Array(high)).mesh);
      const arm = joint(body, 'upperarm_r').distanceTo(joint(body, 'lowerarm_r'));
      console.log(id, (arm * 1000).toFixed(1), 'mm shoulder to elbow');
      const modes = { ...(await armFields(device, body, atlas)), ...(await abdomenFields(device, body)) };
      const fields: Record<string, string> = {};
      for (const [key, delta] of Object.entries(modes)) {
        // Quantizing NaN produces zero and overflow wraps around, corrupting the surface.
        if (!delta.every((v) => Number.isFinite(v) && Math.abs(v) < 0.32767))
          throw Error('Invalid skin displacement for ' + id + ' ' + key);
        if (!delta.some((v) => Math.abs(v) > 0.0001)) console.warn(id, key, 'has no visible movement');
        const integers = Int16Array.from(delta, (v) => Math.round(v * 100000));
        fields[key] = Buffer.from(integers.buffer).toString('base64');
      }
      result[id] = { pack: bytes.toString('base64'), high: high?.toString('base64'), fields };
    }
  } finally {
    device.destroy();
  }
  return result;
}
