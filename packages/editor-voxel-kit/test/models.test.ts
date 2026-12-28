import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { VoxelGrid, type Size3 } from '../src/grid.js';
import { alongSide, cutAway, pick, reached, sculpted, type SculptTool } from '../src/sculpt.js';
import { parseJsonText, setJsonList } from '../src/json-text.js';
import { modelScene } from '../src/scenes.js';
import { readKitDocument, type SurfaceSetSpec } from '../src/model.js';
import {
  assetEntry,
  bakeModel,
  besideFile,
  boundsOf,
  boxesForChange,
  castRay,
  clipsOf,
  connected,
  decompose,
  findSubject,
  fittings,
  flatPatch,
  importVox,
  mirroredCubes,
  padded,
  unpadded,
  modelGlb,
  modelOfBody,
  onCubes,
  putBoxes,
  putCubes,
  putMark,
  addModel,
  entryOf,
  fitsBeside,
  groundOf,
  halved,
  putBody,
  putNamed,
  putPart,
  resized,
  roomFor,
  standing,
  symmetryFor,
  freeMotion,
  partNames,
  placeOf,
  propsFile,
  resolutionFor,
  removeModel,
  readBoxes,
  readModel,
  readVox,
  relativePath,
  rigOf,
  shapeOf,
  trimmed,
  writeBoxes,
  type BoxSpec,
  type CubeHit,
  type ModelBody,
  type MotionSpec,
  type Side,
  type VoxelModelSpec,
} from '../src/models.js';

const SET: SurfaceSetSpec = {
  type: 'surface_set',
  id: 'set',
  surfaces: {
    steel: { color: '#808080', metalness: 0.8, roughness: 0.4 },
    paint: { color: '#c03020', texture: 'checks', size: [0.5, 0.5] },
    lamp: { color: '#202020', glow: '#40ff40', glow_strength: 3 },
  },
} as SurfaceSetSpec;

/** A drum of 6 by 6 by 8 with a lamp of its own part on top. */
const DRUM: VoxelModelSpec = {
  type: 'voxel_model',
  id: 'drum',
  surfaces: 'set',
  cube: 0.0625,
  size: [6, 6, 8],
  legend: { s: 'steel', p: 'paint', l: { surface: 'lamp', part: 'cap' } },
  layers: [
    { rows: ['.ssss.', 'ssssss', 'ssssss', 'ssssss', 'ssssss', '.ssss.'] },
    { times: 5, rows: ['.pppp.', 'pppppp', 'pppppp', 'pppppp', 'pppppp', '.pppp.'] },
    { rows: ['.ssss.', 'ssssss', 'ssssss', 'ssssss', 'ssssss', '.ssss.'] },
    { rows: ['......', '......', '..ll..', '..ll..', '......', '......'] },
  ],
  clips: {
    idle: { motions: [{ motion: 'pulse', part: 'cap' }] },
    pain: { motions: [{ motion: 'wobble' }] },
    death: { motions: [{ motion: 'shatter' }] },
  },
};

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

const surfacesIn = (body: ModelBody): string[] => Array.from(body.grid.cells, (slot) => (slot ? body.marks[slot - 1].surface : ''));

function readGlb(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(0, true)).toBe(0x46546c67);
  expect(view.getUint32(8, true)).toBe(bytes.length);
  const long = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + long)));
  const start = 20 + long + 8;
  const numbers = (index: number): number[] => {
    const accessor = json.accessors[index];
    const wide = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[accessor.type as 'VEC3']!;
    const at = start + json.bufferViews[accessor.bufferView].byteOffset;
    const [size, get] = ({ 5126: [4, 'getFloat32'], 5121: [1, 'getUint8'], 5123: [2, 'getUint16'], 5125: [4, 'getUint32'] } as const)[accessor.componentType as 5126]!;
    return Array.from({ length: accessor.count * wide }, (_, k) => view[get](at + k * size, true));
  };
  const image = json.bufferViews[json.images[0].bufferView];
  return { json, numbers, png: bytes.slice(start + image.byteOffset, start + image.byteOffset + image.byteLength) };
}

describe('boxes', () => {
  it('make the same cubes again after a grid is taken apart', () => {
    const next = random(7);
    for (let round = 0; round < 16; round += 1) {
      const size = [2 + Math.floor(next() * 5), 2 + Math.floor(next() * 5), 2 + Math.floor(next() * 5)] as Size3;
      const grid = new VoxelGrid(size);
      for (let at = 0; at < grid.cells.length; at += 1) grid.cells[at] = next() < 0.6 ? 1 + Math.floor(next() * 3) : 0;
      if (!grid.cells.some(Boolean)) continue;
      const body: ModelBody = { id: 'a', cube: 0.0625, corner: [-3, 0, 2], grid, marks: ['steel', 'paint', 'lamp'].map((surface, at) => ({ mark: String(at), surface, part: 'body' })), parts: {}, clips: {} };
      const boxes = writeBoxes(body, 1);
      expect(onCubes(boxes, 16)).toBe(true);
      const [back, was] = [readBoxes('a', boxes, 16, 1), trimmed(body)];
      expect(back.corner).toEqual(was.corner);
      expect(surfacesIn(back)).toEqual(surfacesIn(was));
    }
  });

  it('are few: a frame with panels let in is one box, and what is let in', () => {
    const boxes: BoxSpec[] = [
      { min: [-0.5, -0.5, 0], max: [0.5, 0.5, 1], surface: 'steel' },
      { min: [-0.5, -0.375, 0.125], max: [0.5, 0.375, 0.875], surface: 'paint' },
      { min: [-0.375, -0.5, 0.125], max: [0.375, 0.5, 0.875], surface: 'paint' },
    ];
    expect(writeBoxes(readBoxes('crate', boxes, 16, 1), 1)).toHaveLength(3);
  });

  it('round to cubes as the game does, lay repeats, and cut where there is no surface', () => {
    const body = readBoxes('a', [{ min: [0, 0, 0], max: [0.25, 0.25, 0.09], surface: 'steel', repeat: { by: [0.5, 0, 0], times: 2 } }, { min: [0, 0, 0], max: [0.125, 0.25, 1] }], 8, 1);
    // 0.09 of a cell is 0.72 cubes, whose middle is under the edge.
    expect(body.grid.size).toEqual([6, 1, 2]);
    expect(surfacesIn(body).slice(0, 6)).toEqual(['', 'steel', '', '', 'steel', 'steel']);
  });

  it('that are laid over a prop give what was sculpted', () => {
    const was = readBoxes('a', [{ min: [-0.25, -0.25, 0], max: [0.25, 0.25, 0.5], surface: 'steel' }], 16, 1, 2);
    const now = was.grid.clone();
    const marks = [...was.marks, { mark: 'p', surface: 'paint', part: 'body' }];
    for (let x = 0; x < 4; x += 1) now.set(x, 0, 0, 2);
    const inside = [-was.corner[0], 7, -was.corner[2]] as Size3;
    now.set(...inside, 0);
    const added = boxesForChange(was.grid, now, marks, was.corner, 16);
    expect(added).toHaveLength(2);
    const after = readBoxes('a', [{ min: [-0.25, -0.25, 0], max: [0.25, 0.25, 0.5], surface: 'steel' }, ...added], 16, 1, 2);
    expect(surfacesIn(trimmed(after))).toEqual(surfacesIn(trimmed({ ...was, grid: now, marks })));
  });

  it('cover a solid with one', () => {
    const grid = new VoxelGrid([9, 9, 9]);
    grid.cells.fill(1);
    expect(decompose(grid)).toHaveLength(1);
  });
});

describe('models', () => {
  it('are written as they were read, equal layers as one', () => {
    const body = readModel(DRUM);
    expect(boundsOf(body.grid)).toEqual({ from: [0, 0, 0], to: [6, 8, 6] });
    const again = modelOfBody(body, 'set');
    expect(again.layers).toEqual(DRUM.layers);
    expect(again.legend).toEqual(DRUM.legend);
    expect(again.min).toBeUndefined();
    expect(surfacesIn(readModel(again))).toEqual(surfacesIn(body));
  });

  it('mirror cubes about the middle, each once', () => {
    expect(mirroredCubes([0, 2, 1], [6, 4, 6], 'xz')).toEqual([[0, 2, 1], [5, 2, 1], [0, 2, 4], [5, 2, 4]]);
    const turned = mirroredCubes([0, 2, 1], [6, 4, 6], 'radial').map((cube) => cube.join());
    expect(new Set(turned)).toEqual(new Set(['0,2,1', '4,2,0', '5,2,4', '1,2,5']));
    // Four quarter turns come back to the start for any cube.
    for (const at of [[1, 0, 1], [3, 0, 0], [2, 0, 3]] as Size3[]) expect(mirroredCubes(at, [6, 1, 6], 'radial')).toHaveLength(4);
  });

  it('find what hangs together, and the flat patch about a side', () => {
    const { grid } = readModel(DRUM);
    expect(connected(grid, [0, 3, 2])).toHaveLength(32 * 5);
    expect(connected(grid, [2, 0, 2])).toHaveLength(32);
    // The top of the drum about the lamp.
    expect(flatPatch(grid, [0, 6, 2], 2)).toHaveLength(28);
  });

  it('are met by a ray on the side it comes from', () => {
    const { grid } = readModel(DRUM);
    expect(castRay(grid, [3.5, 20, 3.5], [0, -1, 0])).toEqual({ cube: [3, 7, 3], side: 2 });
    expect(castRay(grid, [-5, 2.5, 2.5], [1, 0, 0])).toEqual({ cube: [0, 2, 2], side: 1 });
    expect(castRay(grid, [-5, 7.5, 0.5], [1, 0, 0])).toBeNull();
    expect(castRay(grid, [-5, 2.5, 2.5], [-1, 0, 0])).toBeNull();
    expect(castRay(grid, [12, 2.5, 12], [-1, 0, -1])?.side).toBe(0);
  });
});

const checks = { width: 2, height: 2, data: [255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255] };

describe('strokes', () => {
  const block = () => {
    const grid = new VoxelGrid([8, 8, 8]);
    grid.fill([2, 0, 2], [6, 4, 6], 1);
    return grid;
  };
  const tool: SculptTool = { action: 'add', reach: 'cube', depth: 1, symmetry: 'none' };
  const count = (grid: VoxelGrid) => grid.cells.reduce((sum, slot) => sum + (slot ? 1 : 0), 0);

  it('start on what is in sight, or on the floor to add', () => {
    const floor = groundOf({ corner: [-4, 0, -4] });
    expect(pick(block(), floor, [4.5, 20, 4.5], [0, -1, 0], true)).toEqual({ cube: [4, 3, 4], side: 2 });
    expect(pick(block(), floor, [0.5, 20, 0.5], [0, -1, 0], true)).toEqual({ cube: [0, -1, 0], side: 2 });
    expect(pick(block(), floor, [0.5, 20, 0.5], [0, -1, 0], false)).toBeNull();
    expect(pick(block(), floor, [40, 20, 0.5], [0, -1, 0], true)).toBeNull();
  });

  it('start on the wall or under the ceiling where a thing hangs there', () => {
    const wall = groundOf({ stands: 'wall', corner: [-4, -4, 0] });
    const onWall = pick(block(), wall, [0.5, 6.5, 20], [0, 0, -1], true)!;
    expect(onWall).toEqual({ cube: [0, 6, -1], side: 4 });
    expect(reached(block(), tool, [onWall])).toEqual([[0, 6, 0]]);
    expect(pick(block(), wall, [0.5, 6.5, -20], [0, 0, 1], true)).toBeNull();
    const ceiling = groundOf({ stands: 'ceiling', corner: [-4, -8, -4] });
    const under = pick(block(), ceiling, [0.5, -20, 0.5], [0, 1, 0], true)!;
    expect(under).toEqual({ cube: [0, 8, 0], side: 3 });
    expect(reached(block(), tool, [under])).toEqual([[0, 7, 0]]);
  });

  it('push a whole side out, and in, by the depth', () => {
    const grid = block();
    const top: CubeHit = { cube: [3, 3, 3], side: 2 };
    const out = sculpted(grid, reached(grid, { ...tool, reach: 'fill', depth: 2 }, [top]), 'add', 2, 'none');
    expect(count(out)).toBe(64 + 32);
    expect(out.get(5, 5, 5)).toBe(2);
    const into = sculpted(grid, reached(grid, { ...tool, action: 'remove', reach: 'fill' }, [top]), 'remove', 2, 'none');
    expect(count(into)).toBe(48);
  });

  it('lay boxes along the side they start on, mirrored, and never over what stands', () => {
    const grid = block();
    const from: CubeHit = { cube: [2, 0, 5], side: 4 };
    const to = alongSide(grid, from, [3.5, 1.5, 20], [0, 0, -1])!;
    expect(to).toEqual([3, 1, 5]);
    const cubes = reached(grid, { ...tool, reach: 'box' }, [from, { cube: to, side: 4 }]);
    const out = sculpted(grid, cubes, 'add', 3, 'z');
    expect(count(out)).toBe(64 + 8);
    expect([out.get(2, 0, 6), out.get(2, 0, 1), out.get(2, 0, 5)]).toEqual([3, 3, 1]);
  });

  it('paint what stands, and all that hangs together when filling', () => {
    const grid = block();
    grid.set(0, 0, 0, 1);
    const side: CubeHit = { cube: [2, 0, 2], side: 1 };
    expect(count(sculpted(grid, reached(grid, { ...tool, action: 'paint', reach: 'fill' }, [side]), 'paint', 2, 'none'))).toBe(65);
    const out = sculpted(grid, reached(grid, { ...tool, action: 'paint', reach: 'fill' }, [side]), 'paint', 2, 'none');
    expect([out.get(5, 3, 5), out.get(0, 0, 0), out.get(1, 0, 1)]).toEqual([2, 1, 0]);
  });

  it('see into a model that is cut away', () => {
    expect(count(cutAway(block(), 'up', 1))).toBe(32);
    expect(count(cutAway(block(), 'east', 2))).toBe(16);
  });
});

describe('pictures', () => {
  /** A box of 3 by 4 by 2 cubes, the front of its upper east corner gone, with a lid of another mark. */
  const BOX: VoxelModelSpec = {
    type: 'voxel_model',
    id: 'box',
    surfaces: 'set',
    size: [3, 4, 3],
    legend: { a: 'steel', b: 'paint', x: 'lamp' },
    layers: [{ rows: ['aaa', 'aaa', 'aaa', 'aaa'] }, { rows: ['aaa', 'aaa', 'aaa', 'aa.'] }, { rows: ['bbb', 'bbb', '...', '...'] }],
    pictures: { front: { side: 'south', marks: ['a'], shows: 'fair', image: '../art/fair.png' }, lid: { side: 'top', marks: ['a', 'b'], turn: 1 } },
  };
  const at = (side: Side, turn?: number) => placeOf(readModel(BOX), { side, marks: ['a', 'b'], turn })!;

  it('lie on the first of their cubes on each line of sight, over the box about these', () => {
    const front = placeOf(readModel(BOX), BOX.pictures!.front)!;
    expect(front.cubes).toHaveLength(6);
    // Behind the corner that is gone.
    expect(front.cubes).toContainEqual([2, 1, 2]);
    expect([front.from, front.to]).toEqual([[0, 0, 2], [3, 2, 4]]);
    expect(shapeOf(front)).toEqual([3, 2]);
    expect(at('top').cubes.filter(([, y]) => y === 2)).toHaveLength(6);
    expect(at('under').cubes.every(([, y]) => y === 0)).toBe(true);
    expect(at('west').cubes.every(([x]) => x === 0)).toBe(true);
    expect(placeOf(readModel(BOX), { side: 'south', marks: ['x'] })).toBeNull();
  });

  it('are the right way round for whoever looks at the side', () => {
    expect(at('south')).toMatchObject({ right: [1, 0, 0], down: [0, -1, 0] });
    expect(at('north')).toMatchObject({ right: [-1, 0, 0], down: [0, -1, 0] });
    expect(at('east')).toMatchObject({ right: [0, 0, -1], down: [0, -1, 0] });
    expect(at('west')).toMatchObject({ right: [0, 0, 1], down: [0, -1, 0] });
    // Seen from above and from below the upper edge is to the north; a turn by the clock takes it to the viewer's right.
    expect(at('top')).toMatchObject({ right: [1, 0, 0], down: [0, 0, 1] });
    expect(at('top', 1)).toMatchObject({ right: [0, 0, 1], down: [-1, 0, 0] });
    expect(at('under')).toMatchObject({ right: [-1, 0, 0], down: [0, 0, 1] });
    expect(at('under', 1)).toMatchObject({ right: [0, 0, 1], down: [1, 0, 0] });
    expect(shapeOf(at('top', 1))).toEqual([4, 3]);
  });

  it('are drawn over the cubes that nothing covers, with an image from the folder of the file', () => {
    const { pictures } = modelScene(readModel(BOX), null, { file: 'art/models/box.json' });
    expect(pictures!.map(({ side, image, cubes }) => [side, image, cubes.length])).toEqual([
      ['south', 'art/art/fair.png', 6],
      ['top', undefined, 12],
    ]);
    const behind = modelScene(readModel({ ...BOX, pictures: { back: { side: 'south', marks: ['b'] }, foot: { side: 'under', marks: ['b'] } } }), null).pictures!;
    expect(behind.map(({ cubes }) => cubes.length)).toEqual([3, 0]);
    expect(besideFile('box.json', '../art/fair.png')).toBe('../art/fair.png');
    expect(besideFile('a/b/box.json', './c/../fair.png')).toBe('a/b/fair.png');
    expect(besideFile('http://host/a/box.json', '../fair.png')).toBe('http://host/fair.png');
  });

  it('stay in the file with their marks through changes', () => {
    const text = `${JSON.stringify([BOX], null, 2)}\n`;
    const document = readKitDocument([{ path: 'box.json', text }]);
    const [model] = document.models;
    const drawn = modelOfBody(readModel(BOX), 'set');
    expect(drawn.pictures).toEqual(BOX.pictures);
    const spare = { ...BOX, pictures: { spare: { side: 'east', marks: ['x'] } } } as VoxelModelSpec;
    expect(modelOfBody(readModel(spare), 'set').legend).toHaveProperty('x');
    const spec = (files: { path: string; text: string }[]) => readKitDocument(files).models[0].spec;
    expect(spec(putBody(document, model, halved(readModel(BOX)))).pictures).toEqual(BOX.pictures);
    expect(spec(putNamed(document, model, 'pictures', 'lid', undefined)).pictures).toEqual({ front: BOX.pictures!.front });
  });

  it('open the model whatever a file says of them', () => {
    for (const odd of [null, 'on', 7, [], {}, { marks: null }, { side: 'front', marks: [3, 'a'], turn: 'x', image: 4 }, { side: 'toString', marks: ['a'] }]) {
      const body = readModel({ ...BOX, pictures: { one: odd } } as unknown as VoxelModelSpec);
      expect(body.pictures!.one.side).toBe('south');
      expect(() => modelScene(body, null)).not.toThrow();
    }
    expect(readModel({ ...BOX, pictures: 'none' } as unknown as VoxelModelSpec).pictures).toBeUndefined();
  });
});

describe('things of the game', () => {
  /** A lamp on a wall: a plate that is held, an arm glued to it, and a shade that shines. */
  const LAMP: VoxelModelSpec = {
    type: 'voxel_model',
    id: 'sconce',
    surfaces: 'set',
    cube: 0.03125,
    size: [4, 3, 4],
    stands: 'wall',
    min: [-2, 0, -2],
    legend: { s: { surface: 'steel', held: true }, a: { surface: 'steel', part: 'arm', turn: 1, variant: 2 }, l: { surface: 'lamp', part: 'arm' }, d: { surface: 'paint', part: 'arm' } },
    layers: [
      { times: 2, rows: ['ssss', '....', '....'] },
      { times: 2, rows: ['ssss', '.aa.', '.ll.'] },
    ],
    parts: { arm: { pivot: [0, 1, 1], joint: { glue: 0.25 } } },
    lamps: { light: { at: [0, 2.5, 1], candela: 30, marks: ['l'], spent: { l: 'd' } } },
  };
  const FILE = `[\n  ${JSON.stringify(LAMP, null, 2)},\n  { "type": "note", "keep":   "as it is" }\n]\n`;
  const opened = () => {
    const document = readKitDocument([{ path: 'models.json', text: FILE }]);
    return { document, model: document.models[0] };
  };
  const spec = (files: { path: string; text: string }[]) => readKitDocument(files).models[0].spec;

  it('are read and written with all that the game has of them', () => {
    const body = readModel(LAMP);
    expect(body.marks[1]).toEqual({ mark: 'a', surface: 'steel', part: 'arm', turn: 1, variant: 2 });
    // Nothing is drawn with the mark of the dark lamp yet, and it stays.
    expect(modelOfBody(body, 'set')).toEqual(LAMP);
    const { document, model } = opened();
    expect(putBody(document, model, body)[0].text).toBe(FILE);
    expect(entryOf({ surface: 'steel', part: 'body', held: false, turn: 0 })).toBe('steel');
  });

  it('open with whatever a file says of them, and keep it until it is changed', () => {
    for (const joint of [null, 3, 'nailed', [], {}, { hinge: null }, { hinge: 'up', to: '9' }, { glue: 'much' }]) {
      for (const lamp of [null, 'on', 7, [], {}, { marks: null }, { marks: 'l' }, { marks: [3, 'l'], at: [1, 2], aim: 'down', spent: 'd', color: 4, candela: {} }]) {
        for (const part of [{ joint }, { pivot: 'here', parent: 4, joint }, null, 'body']) {
          const odd = { ...LAMP, parts: { arm: part }, lamps: { light: lamp } } as unknown as VoxelModelSpec;
          const body = readModel(odd);
          expect(() => fittings(body)).not.toThrow();
          expect(body.lamps!.light.marks.every((mark) => typeof mark === 'string')).toBe(true);
          for (const stands of ['floor', 'ceiling'] as const) expect(() => standing(body, stands)).not.toThrow();
          expect(() => halved(body)).not.toThrow();
          const document = readKitDocument([{ path: 'models.json', text: JSON.stringify([odd]) }]);
          expect(spec(putCubes(document, document.models[0], body))).toEqual(odd);
        }
      }
    }
    for (const nothing of [null, 'none', 4, []]) expect(readModel({ ...LAMP, parts: nothing, lamps: nothing } as unknown as VoxelModelSpec)).toMatchObject({ parts: {}, lamps: undefined });
  });

  it('open and are drawn on whatever a file says of their clips, corner and marks', () => {
    const odd = [null, 3, 'no', [], [null], {}, { idle: null }, { idle: {} }, { idle: { motions: 'bob' } }, { idle: { seconds: 'long', motions: [null, 'bob', { motion: 'fly' }, { motion: 'bob', part: 4, amount: 'much' }] } }];
    for (const field of ['clips', 'min', 'parts', 'lamps'] as const) {
      for (const value of odd) {
        const said = { ...LAMP, [field]: value } as unknown as VoxelModelSpec;
        const body = readModel(said);
        expect(body.corner.every(Number.isFinite)).toBe(true);
        for (const { motions } of Object.values(body.clips)) expect(() => freeMotion(motions, partNames(body))).not.toThrow();
        expect(() => clipsOf(body, rigOf(body))).not.toThrow();
        const document = readKitDocument([{ path: 'models.json', text: JSON.stringify([said]) }]);
        const [model] = document.models;
        const idle = { motions: [{ motion: 'spin' as const }] };
        expect(spec(putNamed(document, model, 'clips', 'idle', idle)).clips!.idle).toEqual(idle);
        for (const mark of ['a', 'l', 'd']) expect(spec(putPart(document, model, mark, 'rod')).legend[mark]).toMatchObject({ part: 'rod' });
        expect(spec(putCubes(document, model, body))).toMatchObject({ size: LAMP.size });
      }
    }
    const { idle } = readModel({ ...LAMP, clips: odd[9] } as unknown as VoxelModelSpec).clips;
    expect(idle).toEqual({ motions: [{ motion: 'bob' }] });
    expect(readModel({ ...LAMP, legend: { ...LAMP.legend, s: null } } as unknown as VoxelModelSpec).marks[0]).toEqual({ mark: 's', surface: '', part: 'body' });
  });

  it('wear at the edge below unless they stand on the floor', () => {
    const set = { type: 'surface_set', id: 'set', surfaces: { steel: { worn: 'lamp' }, lamp: {}, paint: {} } } as unknown as SurfaceSetSpec;
    const block = { ...LAMP, size: [24, 24, 24], min: undefined, stands: undefined, parts: undefined, lamps: undefined, legend: { s: 'steel' }, layers: [{ times: 24, rows: Array.from({ length: 24 }, () => 's'.repeat(24)) }] } as unknown as VoxelModelSpec;
    const below = (stands: 'floor' | 'wall' | 'ceiling') => {
      const { grid } = modelScene(standing(readModel(block), stands), set, { worn: true });
      let worn = 0;
      for (let z = 0; z < 24; z += 1) for (let x = 0; x < 24; x += 1) worn += Number(grid.get(x, 0, z) !== grid.get(12, 12, 12));
      return worn;
    };
    expect(below('floor')).toBeLessThan(below('ceiling') / 2);
    expect(below('wall')).toBe(below('ceiling'));
  });

  it('show where their hinges turn and their lights are', () => {
    const { light } = LAMP.lamps!;
    const hinged = readModel({ ...LAMP, parts: { arm: { pivot: [0, 1, 1], joint: { hinge: 'east', to: 90 } } }, lamps: { light, lamp: { marks: ['l'] }, none: { marks: ['d'] } } });
    const [axis, placed, amid, ...rest] = fittings(hinged);
    // As long as the two cubes of the arm and one more to each side, through its pivot.
    expect(axis).toEqual({ kind: 'hinge', name: 'arm', from: [-2, 1, 1], to: [2, 1, 1] });
    const middle = ({ from, to }: typeof amid) => from.map((edge, at) => (edge + to[at]) / 2);
    expect(middle(placed)).toEqual([0, 1, 2.5]);
    expect(middle(amid)).toEqual([0, 1, 2.5]);
    expect(rest).toEqual([]);
  });

  it('grow from what they stand on, and about their middle', () => {
    for (const stands of ['floor', 'wall', 'ceiling'] as const) {
      const body = standing(readModel(DRUM), stands);
      const room = roomFor(body, 8);
      expect(room).toBe(8);
      expect(surfacesIn(unpadded(padded(body, room), room))).toEqual(surfacesIn(body));
      expect(unpadded(padded(body, room), room).corner).toEqual(body.corner);
      const large = resized(body, [8, 12, 10]);
      expect(large.corner).toEqual({ floor: [-4, 0, -5], wall: [-4, -4, 0], ceiling: [-4, -12, -5] }[stands]);
      expect(surfacesIn(trimmed(large))).toEqual(surfacesIn(trimmed(body)));
      expect(trimmed(large).corner).toEqual(trimmed(body).corner);
    }
    // Past the wall there is nothing, and what is put on one end does not lengthen the other.
    const lamp = padded(readModel(LAMP), 4);
    const grid = lamp.grid.clone();
    grid.set(5, 4, 6, 1);
    const longer = unpadded({ ...lamp, grid }, 4);
    expect([longer.grid.size, longer.corner]).toEqual([[4, 4, 7], [-2, -2, 0]]);
    expect(symmetryFor('radial', 'wall')).toBe('none');
    expect(symmetryFor('xz', 'wall')).toBe('x');
  });

  it('keep pivots and lights where they are among the cubes', () => {
    const { document, model } = opened();
    const fine = spec(putBody(document, model, halved(readModel(LAMP))));
    expect([fine.cube, fine.size, fine.min]).toEqual([0.015625, [8, 6, 8], [-4, 0, -4]]);
    expect(fine.parts!.arm).toEqual({ pivot: [0, 2, 2], joint: { glue: 0.25 } });
    expect(fine.lamps!.light.at).toEqual([0, 5, 2]);
    const stood = spec(putBody(document, model, standing(readModel(LAMP), 'floor')));
    expect([stood.stands, stood.min]).toEqual([undefined, undefined]);
    expect(stood.lamps!.light.at).toEqual([0, 1.5, 3]);
    expect(stood.parts!.arm.pivot).toEqual([0, 0, 3]);
  });

  it('take a part by another name with its joint', () => {
    const { document, model } = opened();
    // Its other marks are of the arm still.
    expect(spec(putPart(document, model, 'a', 'rod')).parts).toEqual(LAMP.parts);
    const one = { ...LAMP, legend: { s: LAMP.legend.s, a: LAMP.legend.a }, parts: { ...LAMP.parts, shade: { parent: 'arm' } }, clips: { idle: { motions: [{ motion: 'spin', part: 'arm' }] } } };
    const alone = readKitDocument([{ path: 'models.json', text: JSON.stringify([one]) }]);
    const named = spec(putPart(alone, alone.models[0], 'a', 'rod'));
    expect(named.legend.a).toEqual({ surface: 'steel', part: 'rod', turn: 1, variant: 2 });
    expect(named.parts).toEqual({ rod: LAMP.parts!.arm, shade: { parent: 'rod' } });
    expect(named.clips!.idle.motions).toEqual([{ motion: 'spin', part: 'rod' }]);
  });

  it('have lights put on and taken away', () => {
    const { document, model } = opened();
    const two = spec(putNamed(document, model, 'lamps', 'lamp', { marks: ['a'] }));
    expect(two.lamps).toEqual({ ...LAMP.lamps, lamp: { marks: ['a'] } });
    expect(spec(putNamed(document, model, 'lamps', 'light', undefined)).lamps).toBeUndefined();
  });
});

describe('GLBs of models', () => {

  it('have every face that shows, turned outward, and no other', async () => {
    const body = readModel(DRUM);
    const baked = bakeModel(body, SET, { checks });
    let area = 0;
    for (const { indices } of baked.groups) {
      for (let at = 0; at < indices.length; at += 3) {
        const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((axis) => baked.positions[indices[at + k] * 3 + axis]));
        const [u, v] = [b.map((edge, axis) => edge - a[axis]), c.map((edge, axis) => edge - a[axis])];
        const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const normal = [0, 1, 2].map((axis) => baked.normals[indices[at] * 3 + axis]);
        const out = cross.reduce((sum, part, axis) => sum + part * normal[axis], 0);
        expect(out).toBeGreaterThan(0);
        area += out / 2;
      }
    }
    let faces = 0;
    body.grid.cells.forEach((slot, at) => {
      if (!slot) return;
      const [x, y, z] = [at % 6, Math.floor(at / 6) % 8, Math.floor(at / 48)];
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) if (!body.grid.get(x + dx, y + dy, z + dz)) faces += 1;
    });
    // Faces lap over each other by a hair.
    expect(area / 0.0625 ** 2 / faces).toBeGreaterThan(1);
    expect(area / 0.0625 ** 2 / faces).toBeLessThan(1.005);
  });

  it('look the same when the model has more room about it', () => {
    const body = readModel(DRUM);
    const [one, other] = [body, padded(body, 5)].map((each) => bakeModel(each, SET, { checks }));
    expect(other.atlas).toEqual(one.atlas);
    expect(other.positions).toEqual(one.positions);
    const back = unpadded(padded(body, 5), 5);
    expect([back.corner, back.grid]).toEqual([body.corner, body.grid]);
  });

  it('are static by default: one node, a material for each surface, pixels kept sharp', async () => {
    const glb = await modelGlb(readModel(DRUM), SET, { checks });
    const { json, png } = readGlb(glb.bytes);
    expect(json.nodes).toEqual([{ name: 'drum', mesh: 0 }]);
    expect(json.skins).toBeUndefined();
    expect(json.materials.map((one: { name: string }) => one.name)).toEqual(['steel', 'paint', 'lamp']);
    expect(json.materials[0].pbrMetallicRoughness).toMatchObject({ metallicFactor: 0.8, roughnessFactor: 0.4 });
    expect(json.materials[2].extensions.KHR_materials_emissive_strength.emissiveStrength).toBe(3);
    expect(json.samplers).toEqual([{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }]);
    expect(glb.size.map((edge) => Math.round(edge * 1e4) / 1e4)).toEqual([0.375, 0.375, 0.5]);
    expect(assetEntry('drum', glb)).toEqual({ type: 'asset', id: 'drum_model', media: 'mesh', file: 'meshes/props/drum.glb' });
    // The picture is a sound PNG of the size it says.
    const view = new DataView(png.buffer, png.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual(glb.atlas);
    const data = Buffer.from(png);
    const from = data.indexOf('IDAT');
    expect(inflateSync(data.subarray(from + 4, from + 4 + data.readUInt32BE(from - 4))).length).toBe(glb.atlas[1] * (glb.atlas[0] * 3 + 1));
  });

  it('with a skin hang every vertex on one joint and have the clips', async () => {
    const body = readModel(DRUM);
    const glb = await modelGlb(body, SET, { checks }, { rigged: true });
    const { json, numbers } = readGlb(glb.bytes);
    expect(new Set(glb.joints).size).toBe(glb.joints.length);
    expect(glb.joints.slice(0, 3)).toEqual(['root', 'body', 'cap']);
    expect(json.skins[0].joints).toHaveLength(glb.joints.length);
    expect(json.animations.map((one: { name: string }) => one.name)).toEqual(['idle', 'pain', 'death']);
    const { JOINTS_0, WEIGHTS_0, POSITION } = json.meshes[0].primitives[0].attributes;
    const joints = numbers(JOINTS_0);
    expect(Math.max(...joints)).toBeLessThan(glb.joints.length);
    expect(numbers(WEIGHTS_0).filter((_, at) => at % 4 === 0).every((weight) => weight === 1)).toBe(true);
    expect(json.accessors[POSITION].count).toBe(glb.vertices);
    for (const { samplers, channels } of json.animations) {
      // glTF lets a joint have one track for each of place, turn and size.
      const targets = channels.map(({ target }: { target: { node: number; path: string } }) => `${target.node}/${target.path}`);
      expect(new Set(targets).size).toBe(targets.length);
      for (const { input, output } of samplers) {
        expect(json.accessors[input].count).toBe(json.accessors[output].count);
        expect(json.accessors[input].min[0]).toBe(0);
        expect(numbers(output).every(Number.isFinite)).toBe(true);
      }
    }
    expect(assetEntry('drum', glb)).toMatchObject({ media: 'model', figure: { kind: 'rigged_glb', height: 0.5, clips: { idle: { clip: 'idle', loop: true }, die: { clip: 'death', loop: false } } } });
  });

  it('stand still at the start of every clip, and end an idle where it began', () => {
    const body = readModel(DRUM);
    const rig = rigOf(body);
    for (const clip of clipsOf(body, rig)) {
      for (const { path, values, joint } of clip.tracks) {
        const wide = path === 'rotation' ? 4 : 3;
        const { at, parent } = rig.joints[joint];
        const rest = path === 'rotation' ? [0, 0, 0, 1] : path === 'scale' ? [1, 1, 1] : at.map((edge, axis) => edge - rig.joints[parent].at[axis]);
        values.slice(0, wide).forEach((part, k) => expect(part).toBeCloseTo(rest[k], 6));
        if (clip.name === 'idle') values.slice(-wide).forEach((part, k) => expect(part).toBeCloseTo(rest[k], 6));
      }
    }
  });
});

describe('motions of one clip', () => {
  it('that are added each move something of their own, until nothing is left', async () => {
    const parts = partNames(readModel(DRUM));
    const motions: MotionSpec[] = [{ motion: 'pulse' }];
    for (let free = freeMotion(motions, parts); free; free = freeMotion(motions, parts)) motions.push(free);
    expect(motions).toHaveLength(3 * parts.length);
    const { json } = readGlb((await modelGlb(readModel({ ...DRUM, clips: { idle: { motions } } }), SET, { checks }, { rigged: true })).bytes);
    const targets = json.animations[0].channels.map(({ target }: { target: { node: number; path: string } }) => `${target.node}/${target.path}`);
    expect([targets.length, new Set(targets).size]).toEqual([motions.length, motions.length]);
  });

  it('that move the same are not exported', async () => {
    const glb = (motions: MotionSpec[], rigged = true) => modelGlb(readModel({ ...DRUM, clips: { idle: { motions } } }), SET, { checks }, { rigged });
    const pairs: MotionSpec[][] = [
      [{ motion: 'pulse' }, { motion: 'bob' }, { motion: 'pulse' }],
      [{ motion: 'pulse', part: 'body' }, { motion: 'burst' }],
      [{ motion: 'spin', part: 'cap' }, { motion: 'wobble', part: 'cap' }],
      [{ motion: 'shatter' }, { motion: 'shatter', part: 'cap' }],
    ];
    for (const motions of pairs) await expect(glb(motions)).rejects.toThrow(/Two motions of idle/);
    await expect(glb(pairs[0], false)).resolves.toBeTruthy(); // a static mesh has no clips
    expect(fitsBeside({ motion: 'burst' }, [{ motion: 'pulse', part: 'cap' }, { motion: 'bob' }])).toBe(true);
  });

  it('leave a part that is called like a piece alone when the rest breaks up', () => {
    const body = readModel({ ...DRUM, legend: Object.fromEntries(Object.entries(DRUM.legend).map(([mark, entry]) => [mark, typeof entry === 'object' && entry.part === 'cap' ? { ...entry, part: 'body_piece_1' } : entry])), parts: {}, clips: { death: { motions: [{ motion: 'shatter' }, { motion: 'bob', part: 'body_piece_1' }] } } });
    const rig = rigOf(body);
    expect(new Set(rig.joints.map(({ name }) => name)).size).toBe(rig.joints.length);
    const targets = clipsOf(body, rig)[0].tracks.map(({ joint, path }) => `${joint}/${path}`);
    expect(new Set(targets).size).toBe(targets.length);
  });
});

describe('props in files of their own', () => {
  const reopened = (body: ModelBody, cell: number, wanted?: number) => {
    const boxes = writeBoxes(body, cell);
    const text = JSON.stringify(propsFile('prop', boxes, resolutionFor(boxes, cell / body.cube, wanted), cell));
    const [shape] = readKitDocument([{ path: 'prop.json', text }]).shapes;
    return { shape, body: readBoxes(shape.name, shape.boxes, shape.resolution, shape.cellMetres) };
  };

  it('come back as the same cubes, half cubes and other cells too', () => {
    for (const [cube, cell] of [[1 / 32, 1], [1 / 16, 1], [1 / 8, 1], [1 / 32, 3], [0.05, 1]]) {
      const was = trimmed(readModel({ ...DRUM, cube }));
      const now = trimmed(reopened(was, cell).body);
      expect(now.cube).toBeCloseTo(cube, 9);
      expect([now.grid.size, now.corner]).toEqual([was.grid.size, was.corner]);
      expect(now.grid.cells.map((slot) => slot && 1)).toEqual(was.grid.cells.map((slot) => slot && 1));
    }
  });

  it('keep a single half cube, and the cubes that were asked for where it fits them', () => {
    const one: ModelBody = { ...readModel(DRUM), cube: 1 / 32, corner: [0, 0, 0], grid: new VoxelGrid([1, 1, 1], [1]), clips: {} };
    const { shape, body } = reopened(one, 1);
    expect([shape.resolution, boundsOf(body.grid)]).toMatchObject([32, { to: expect.anything() }]);
    expect(reopened(one, 1, 16).shape.resolution).toBe(32);
    expect(reopened(one, 1, 64).shape.resolution).toBe(64);
  });
});

describe('edits of models and props', () => {
  const MODELS = `[\n  ${JSON.stringify({ ...DRUM, name: 'Drum' }, null, 2)},\n  { "type": "note", "keep":   "as it is" }\n]\n`;
  const PROPS = `{
  "prop_shapes": {
    "crate": [
      { "min": [-0.5, -0.5, 0],   "max": [0.5, 0.5, 1], "surface": "steel" },
      {
        "min": [-0.25, -0.25, 0.5],
        "max": [0.25, 0.25, 1]
      }
    ]
  }
}
`;

  it('draw a model anew and leave the rest of the file', () => {
    const document = readKitDocument([{ path: 'models.json', text: MODELS }]);
    const [model] = document.models;
    const body = readModel(model.spec);
    const grid = body.grid.clone();
    grid.set(0, 7, 0, 2);
    const [file] = putCubes(document, model, { ...body, grid });
    expect(file.text).toContain('{ "type": "note", "keep":   "as it is" }');
    const after = readKitDocument([file]).models[0].spec;
    expect(after.layers[3].rows[0]).toBe('p.....');
    expect({ ...after, layers: null }).toEqual({ ...model.spec, layers: null });
    // The same cubes give the same text.
    expect(putCubes(document, model, body)[0].text).toBe(MODELS);
  });

  it('put marks, and models beside others', () => {
    const document = readKitDocument([{ path: 'models.json', text: MODELS }]);
    const [model] = document.models;
    const files = putMark(document, model, 'x', { surface: 'steel', part: 'lid' });
    expect(readKitDocument(files).models[0].spec.legend.x).toEqual({ surface: 'steel', part: 'lid' });
    const two = readKitDocument(addModel(document, 0, { ...DRUM, id: 'other' }, model));
    expect(two.models.map(({ spec }) => spec.id)).toEqual(['drum', 'other']);
    expect(readKitDocument(removeModel(two, two.models[0])).models.map(({ spec }) => spec.id)).toEqual(['other']);
    const fresh = readKitDocument(addModel(readKitDocument([{ path: 'new.json', text: '[]\n' }]), 0, DRUM));
    expect(fresh.models[0].spec).toEqual(DRUM);
  });

  it('lay a box over a prop and keep the text of the others', () => {
    const document = readKitDocument([{ path: 'props.json', text: PROPS }]);
    const [shape] = document.shapes;
    expect([shape.key, shape.resolution, shape.cellMetres]).toEqual(['crate', 16, 1]);
    const [file] = putBoxes(document, shape, [...shape.boxes, { min: [0, 0, 0], max: [0.125, 0.125, 0.125], surface: 'paint' }]);
    expect(file.text).toContain('{ "min": [-0.5, -0.5, 0],   "max": [0.5, 0.5, 1], "surface": "steel" },');
    expect(file.text).toContain('        "min": [-0.25, -0.25, 0.5],\n');
    expect(readKitDocument([file]).shapes[0].boxes).toHaveLength(3);
    expect(putBoxes(document, shape, shape.boxes)[0].text).toBe(PROPS);
  });

  it('keep the text of what stays when a list is changed in the middle', () => {
    const text = '{"list": [ 1,\n  2 , 3 ]}';
    const cut = setJsonList(text, ['list'], [1, 3]);
    expect(JSON.parse(cut)).toEqual({ list: [1, 3] });
    expect(JSON.parse(setJsonList(text, ['list'], [1, 9, 2, 3]))).toEqual({ list: [1, 9, 2, 3] });
    expect(JSON.parse(setJsonList(text, ['list'], []))).toEqual({ list: [] });
    expect(JSON.parse(setJsonList('{"list": []}', ['list'], [4]))).toEqual({ list: [4] });
    expect(parseJsonText(cut)).toBeTruthy();
  });

  it('find an area\'s props with what it says of its cubes, and name them for export', () => {
    const area = { type: 'generator', id: 'phobos', emit: { area: { voxels: { surfaces: 'art:set', resolution: 8, detail: 2, cell_size: 1, prop_shapes: { crate: [{ min: [0, 0, 0], max: [1, 1, 1], surface: 'steel' }] } } } } };
    const document = readKitDocument([{ path: 'a.json', text: JSON.stringify([SET, area]) }]);
    expect(document.shapes[0]).toMatchObject({ key: 'phobos/crate', resolution: 16, cellMetres: 1, surfaces: 'art:set' });
    for (const key of ['crate', 'phobos/crate', undefined]) expect(findSubject(document, key)).toMatchObject({ key: 'phobos/crate', set: SET });
    expect(() => findSubject(document, 'barrel')).toThrow('phobos/crate');
  });

  it('say how one file is reached from another', () => {
    expect(relativePath('/m/art/source/props/a.json', '/m/art/relief.json')).toBe('../../relief.json');
    expect(relativePath('/m/art/a.json', '/m/art/relief.json')).toBe('relief.json');
  });
});

describe('MagicaVoxel files', () => {
  const chunk = (name: string, content: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + content.length);
    out.set(new TextEncoder().encode(name));
    new DataView(out.buffer).setUint32(4, content.length, true);
    out.set(content, 12);
    return out;
  };
  const words = (...list: number[]) => new Uint8Array(Uint32Array.from(list).buffer);
  const palette = new Uint8Array(1024);
  palette.set([0x80, 0x80, 0x80, 255], 0); // colour 1
  palette.set([0xc0, 0x30, 0x20, 255], 4); // colour 2
  const cubes = new Uint8Array([3, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 2, 2]);
  const body = [chunk('SIZE', words(2, 2, 3)), chunk('XYZI', cubes), chunk('RGBA', palette)];
  const inner = Uint8Array.from(body.flatMap((part) => [...part]));
  const main = chunk('MAIN', new Uint8Array(0));
  new DataView(main.buffer).setUint32(8, inner.length, true);
  const file = Uint8Array.from([...new TextEncoder().encode('VOX '), ...words(150), ...main, ...inner]);

  it('keeps the cube at 255 on a 256-cell axis', () => {
    const build = (edge: number) => {
      const shape = chunk('SIZE', words(edge, 1, 1));
      const ends = chunk('XYZI', new Uint8Array([2,0,0,0, 0,0,0,1, 255,0,0,2]));
      const data = Uint8Array.from([...file.subarray(0,20), ...shape, ...ends, ...chunk('RGBA', palette)]);
      new DataView(data.buffer).setUint32(16, data.length - 20, true);
      return importVox(data, 'house', SET, {}, { cube: 0.0625 }).body.grid;
    };
    expect(build(256).size).toEqual([256, 1, 1]);
    expect(() => build(257)).toThrow('256 a side');
  });

  it('stand upright, look the same way, and take the nearest surfaces', () => {
    const { body: model, colors } = importVox(file, 'thing', SET, {}, { cube: 0.0625 });
    expect(model.grid.size).toEqual([2, 3, 2]);
    // Its front is our south; its y runs north.
    expect(model.marks[model.grid.get(0, 0, 1) - 1].surface).toBe('steel');
    expect(model.marks[model.grid.get(1, 0, 1) - 1].surface).toBe('steel');
    expect(model.marks[model.grid.get(0, 2, 0) - 1].surface).toBe('paint');
    expect(colors).toEqual([{ color: '#808080', surface: 'steel', cubes: 2 }, { color: '#c03020', surface: 'paint', cubes: 1 }]);
  });

  it('that are cut short or are something else are refused', () => {
    expect(() => readVox(file.slice(0, 60))).toThrow();
    expect(() => readVox(new TextEncoder().encode('{"type": "surface_set", "id": "x"}'))).toThrow('no MagicaVoxel');
  });
});
