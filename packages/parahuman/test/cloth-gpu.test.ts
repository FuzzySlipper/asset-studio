/// <reference types="@webgpu/types" />
import { BoxGeometry, PlaneGeometry } from 'three';
import { expect, it } from 'vitest';
import { openClothDevice, settleCloth, type ClothPart, type ClothScene } from '../src/cloth/index';
import { refineGarment } from '../src/nedo';

// Dawn aborts the process if its entry object is collected.
let gpu: GPU | undefined;

async function openDevice() {
  const { create, globals } = await import('webgpu');
  Object.assign(globalThis, globals);
  gpu = create([]) as GPU;
  return openClothDevice(gpu);
}

it('settles a skirt outside the body and returns every garment vertex first', async ({ skip }) => {
  const found = await openDevice();
  if (!found) return skip('no WebGPU adapter');
  const { device } = found;
  const body = new BoxGeometry(0.2, 0.6, 0.2), skirt = new PlaneGeometry(0.16, 0.2, 4, 5).translate(0, 0.1, 0.112);
  const positions = Float32Array.from([...body.attributes.position.array, ...skirt.attributes.position.array]);
  const from = body.attributes.position.count;
  const indices = Uint32Array.from([...body.index!.array, ...Array.from(skirt.index!.array, (v) => v + from)]);
  const part = (name: string, garmentName: string, vertStart: number, geo: BoxGeometry | PlaneGeometry, triStart: number): ClothPart =>
    ({ name, garmentName, vertStart, vertCount: geo.attributes.position.count, triStart, triCount: geo.index!.count / 3 });
  const scene: ClothScene = {
    positions, indices,
    parts: [part('body.skin', 'skin_body', 0, body, 0), part('garment.skirt', 'bottom', from, skirt, body.index!.count / 3)],
  };
  const { garments, report } = await settleCloth(scene, { steps: 60 }, { device, deviceName: 'test' });
  const got = garments['garment.skirt'];
  expect(report).toMatchObject({ device: 'test', fit: 'loose', fabric: 'linen', steps: 60, droppedContacts: 0 });
  expect(got.subdivisions).toBeGreaterThan(0);
  expect(got.positions.length / 3).toBe(refineGarment(skirt, got.subdivisions).attributes.position.count);
  expect(got.positions.every(Number.isFinite)).toBe(true);
  for (let v = 0; v < got.positions.length; v += 3) expect(got.positions[v + 2]).toBeGreaterThan(0.099);
  await expect(settleCloth({ ...scene, parts: scene.parts.slice(0, 1) }, {}, { device })).rejects.toThrow('no soft garment');
  device.destroy();
}, 60_000);
