import './node-file-reader';
import { BufferGeometry, Float32BufferAttribute, Group, Mesh } from 'three';
import { expect, it } from 'vitest';
import { exportGLB } from '../src/export';
import { heldWeight, markSolvedGarments } from '../src/kernel/solved-garments';

function sheet(name: string, z: number) {
  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute([
    -.2, .2, z, .2, .2, z, .2, 1, z, -.2, 1, z,
  ], 3));
  geo.setIndex([0,1,2,0,2,3]);
  const mesh = new Mesh(geo);
  mesh.name = name;
  return mesh;
}

it('keeps the waistband and sleeves held and leaves the hem loose', () => {
  expect(heldWeight('tunic', .65, 1, 1.4, .9)).toBe(1);
  expect(heldWeight('tunic', .65, 1, 1.4, 0)).toBe(0);
  expect(heldWeight('skirt', .94, 1, 1.4, 0)).toBeGreaterThan(0);
  const root = new Group(), skirt = sheet('garment.skirt', .02);
  root.add(sheet('body.skin',0),skirt);
  markSolvedGarments(root,['skirt']);
  expect([...skirt.geometry.attributes._HELD.array]).toEqual([0,0,1,1]);
});

it('masks skin behind held fabric and leaves the outside of that fabric available', () => {
  const root = new Group(), body = sheet('body.skin',0), shirt = sheet('garment.shirt',.01);
  root.add(body,shirt,sheet('garment.skirt',.02));
  markSolvedGarments(root,['bottom']);
  expect([...body.geometry.attributes._OUTSIDE.array]).toEqual([0,0,0,0]);
  expect([...shirt.geometry.attributes._OUTSIDE.array]).toEqual([1,1,1,1]);
  expect(shirt.geometry.hasAttribute('_HELD')).toBe(false);
});

it('writes the Engine scalar attributes without changing the live geometry', async () => {
  const root = new Group(), body = sheet('body.skin',0), skirt = sheet('garment.skirt',.01);
  root.add(body,skirt);
  const bytes = await exportGLB(root,{solvedSlots:['skirt']});
  const length = new DataView(bytes).getUint32(12,true);
  const glb = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes,20,length)));
  for (const [i,attr] of [[0,'_OUTSIDE'],[1,'_HELD']] as const) {
    const index = glb.meshes[i].primitives[0].attributes[attr];
    expect(glb.accessors[index]).toMatchObject({ type:'SCALAR', componentType:5126, count:4 });
  }
  expect(body.geometry.hasAttribute('_OUTSIDE')).toBe(false);
  expect(skirt.geometry.hasAttribute('_HELD')).toBe(false);
});

it('keeps a skirt pinned under a solved coat without changing the exposed hem or other outfits', () => {
  const build = (slots: string[], offset: number) => {
    const root = new Group(), skirt = sheet('garment.skirt', 0), coat = sheet('garment.coat', offset);
    root.add(sheet('body.skin', -.01), skirt, coat);
    // The top of the skirt is at 78 cm. Its left corner is covered, the
    // right one lies under the opening and the bottom is fully loose.
    skirt.geometry.attributes.position.setY(3, .66);
    skirt.geometry.attributes.position.setY(1, .66);
    skirt.geometry.attributes.position.setY(2, .78);
    coat.geometry.attributes.position.setY(3, .68);
    markSolvedGarments(root, slots);
    return [...skirt.geometry.attributes._HELD.array];
  };
  const alone = build(['skirt'], .02);
  const both = build(['skirt', 'coat'], .02);
  expect(both[3]).toBeGreaterThan(alone[3]);
  expect(both.slice(0, 3)).toEqual(alone.slice(0, 3));
  expect(build(['skirt', 'coat'], .07)).toEqual(alone);
});
