/// <reference types="@webgpu/types" />
import './node-file-reader';
import { BoxGeometry, PlaneGeometry } from 'three';
import { expect, it } from 'vitest';
import { openClothDevice, settleCloth, type ClothPart, type ClothScene } from '../src/cloth/index';
import { singleSheet } from '../src/cloth/geometry';
import { createHuman, type HumanParams } from '../src/index';
import { refineGarment, settleNedoDrape } from '../src/nedo';
import { initGnmPackFromDir } from '../src/node';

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
  const body = new BoxGeometry(0.2, 0.6, 0.2), skirt = new PlaneGeometry(0.16, 0.2, 4, 5).translate(0, 0.1, 0.112), flap = new PlaneGeometry(0.05, 0.03, 4, 2).translate(0, 0.06, 0.114);
  const positions = Float32Array.from([...body.attributes.position.array, ...skirt.attributes.position.array, ...flap.attributes.position.array]);
  const from = body.attributes.position.count, over = from + skirt.attributes.position.count;
  const indices = Uint32Array.from([...body.index!.array, ...Array.from(skirt.index!.array, (v) => v + from), ...Array.from(flap.index!.array, (v) => v + over)]);
  const part = (name: string, garmentName: string, vertStart: number, geo: BoxGeometry | PlaneGeometry, triStart: number): ClothPart =>
    ({ name, garmentName, vertStart, vertCount: geo.attributes.position.count, triStart, triCount: geo.index!.count / 3 });
  const scene: ClothScene = {
    positions, indices,
    parts: [part('body.skin', 'skin_body', 0, body, 0), part('garment.skirt', 'bottom', from, skirt, body.index!.count / 3),
      part('garment.skirt.pieces', 'bottom', over, flap, (body.index!.count + skirt.index!.count) / 3)],
  };
  const { garments, report } = await settleCloth(scene, { steps: 60 }, { device, deviceName: 'test' });
  const got = garments['garment.skirt'];
  expect(report).toMatchObject({ device: 'test', fit: 'loose', fabric: 'linen', steps: 60, droppedContacts: 0 });
  expect(got.subdivisions).toBeGreaterThan(0);
  expect(got.positions.length / 3).toBe(refineGarment(skirt, got.subdivisions).attributes.position.count);
  expect(got.positions.every(Number.isFinite)).toBe(true);
  for (let v = 0; v < got.positions.length; v += 3) expect(got.positions[v + 2]).toBeGreaterThan(0.099);
  // A pocket flap is no cloth of its own: it rides on the skirt and keeps its shape.
  const laid = garments['garment.skirt.pieces'], point = (i: number) => [0, 1, 2].map((c) => laid.positions[i * 3 + c]);
  expect(report.parts.map((p) => p.name)).toEqual(['garment.skirt']);
  expect(laid.positions.length / 3).toBe(flap.attributes.position.count);
  const width = Math.hypot(...point(0).map((x, c) => x - point(4)[c]));
  expect(width).toBeGreaterThan(0.04);
  expect(width).toBeLessThan(0.06);
  for (let i = 0; i < flap.attributes.position.count; i++) {
    let near = Infinity;
    for (let v = 0; v < got.positions.length; v += 3) near = Math.min(near, Math.hypot(...point(i).map((x, c) => x - got.positions[v + c])));
    expect(near).toBeLessThan(0.03);
  }
  await expect(settleCloth({ ...scene, parts: scene.parts.slice(0, 1) }, {}, { device })).rejects.toThrow('no soft garment');
  device.destroy();
}, 60_000);

it('leaves out doubled faces and third faces on an edge, and nothing else', () => {
  expect([...singleSheet([0, 1, 2, 2, 1, 3, 1, 2, 0, 1, 2, 4, 3, 1, 5])]).toEqual([0, 1, 2, 2, 1, 3, 3, 1, 5]);
});

it('settles a long skirt over boots made of several layers', async ({ skip }) => {
  const found = await openDevice();
  if (!found) return skip('no WebGPU adapter');
  initGnmPackFromDir();
  // Where their layers meet, the boots have edges with more than two triangles, which the solver refuses in cloth.
  const params: Partial<HumanParams> = { 'frame.basis': 'gnm', 'outfit.top': 'shirt', 'outfit.bottom': 'long-skirt', 'outfit.shoes': 'laced-boots', 'outfit.belt': 'none', 'style.hairStyle': 'bald' };
  const h = createHuman({ params, quality: 'low', textures: false }), kept: ClothScene[] = [];
  await expect(settleNedoDrape(h, async (scene) => { kept.push(scene); throw new Error('kept'); }, { fit: 'loose' })).rejects.toThrow('kept');
  const { garments } = await settleCloth(kept[0], { steps: 2, fit: 'loose' }, { device: found.device });
  expect(garments['garment.skirt'].positions.every(Number.isFinite)).toBe(true);
  h.dispose();
  found.device.destroy();
}, 120_000);
