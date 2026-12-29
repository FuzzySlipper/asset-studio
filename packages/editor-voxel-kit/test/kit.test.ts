import { describe, expect, it } from 'vitest';
import {
  VoxelPiece,
  bayScene,
  defaultWallSurface,
  firstStyleOf,
  frontOf,
  meshFaces,
  partsOf,
  pieceScene,
  readKitDocument,
  reliefWall,
  sceneHalves,
  setOfKit,
  stylesOf,
  type SurfaceSetSpec,
  type VoxelKitSpec,
} from '../src/index.js';

const set: SurfaceSetSpec = {
  type: 'surface_set',
  id: 'set',
  reliefs: { plate: { picture: ['####', '#..#', '#..#', '####'], border: 1 } },
  surfaces: { stone: { worn: 'stone_worn', relief: 'plate' }, stone_worn: { relief: 'plate' }, iron: {}, lamp: { glow: '#ffffff' } },
};

const kit: VoxelKitSpec = {
  type: 'voxel_kit',
  id: 'kit',
  surfaces: 'art:set',
  resolution: 8,
  materials: { trim: 'iron' },
  pieces: {
    kerb: { rows: ['#', '#'], legend: { '#': [{ from: 0, to: 1, surface: 'trim' }] } },
    rib: { rows: ['#', '=', '#'], legend: { '#': [{ from: 0, to: 2, surface: 'trim' }], '=': [{ from: 0, to: 1, surface: 'main' }] }, repeat: { rows: [1, 1] } },
    plate: { rows: ['###', '#.#', '###'], legend: { '#': [{ from: 0, to: 1, surface: 'main' }], '.': [{ from: -1, to: 0 }] }, repeat: { columns: [1, 1], rows: [1, 1] } },
    niche: { rows: ['....', '.oo.'], legend: { '.': [{ from: -2, to: 0 }], o: [{ from: -2, to: 0 }, { from: -2, to: -1, surface: 'lamp' }] }, light: { at: [1, 1] } },
  },
  styles: { hall: { bands: [{ id: 'kerb', piece: 'kerb' }], bay: 2, rib: 'rib', panels: [{ piece: 'plate' }] }, bare: { materials: { trim: 'stone' } } },
};

const count = (cells: ArrayLike<number>) => Array.from(cells).filter(Boolean).length;

describe('reading files', () => {
  it('finds the set a kit names in another file, and where each stands', () => {
    const document = readKitDocument([
      { path: 'kit.json', text: JSON.stringify([{ type: 'note', id: 'x' }, kit]) },
      { path: 'set.json', text: JSON.stringify(set) },
    ]);
    expect(document.kits[0].path).toEqual([1]);
    expect(setOfKit(document, document.kits[0].spec)).toMatchObject({ file: 1, path: [] });
    expect(() => readKitDocument([{ path: 'bad.json', text: '{' }])).toThrow('bad.json');
  });
});

describe('pieces', () => {
  it('says what stands foremost', () => {
    expect(frontOf([])).toEqual({ depth: 0 });
    expect(frontOf([{ from: 0, to: 2, surface: 'a' }, { from: 1, to: 3, surface: 'b' }])).toEqual({ depth: 3, surface: 'b' });
    expect(frontOf([{ from: -3, to: 0 }])).toEqual({ depth: -3 });
    expect(frontOf([{ from: -3, to: 0 }, { from: -3, to: -2, surface: 'a' }])).toEqual({ depth: -2, surface: 'a' });
    expect(frontOf([{ from: 0, to: 1, surface: 'a' }, { from: 0, to: 1 }])).toEqual({ depth: 0 });
  });

  it('stretches only what repeats', () => {
    const plate = new VoxelPiece('plate', kit.pieces.plate);
    expect([plate.fits(9, 5), plate.fits(2, 3), plate.fits(1, 3)]).toEqual([true, true, false]);
    const cutColumns = Array.from({ length: 9 }, (_, column) => plate.at(column, 2, 9, 5)[0].surface === undefined);
    expect(cutColumns).toEqual([false, ...Array(7).fill(true), false]);
    expect(new VoxelPiece('kerb', kit.pieces.kerb).fits(1, 3)).toBe(false);
  });

  it('is laid on a wall that it cuts into and lights', () => {
    const scene = pieceScene(kit, set, 'niche', { main: 'stone', worn: false })!;
    expect(scene.surfaces).toEqual(['stone', 'lamp']);
    expect(scene.lamps).toHaveLength(1);
    // Eight cells of two cubes deep, two of them filled again by a cube of lamp.
    const [width, height] = scene.grid.size;
    expect(count(scene.grid.cells)).toBe(width * height * 4 - 8 * 2 + 2);
    expect(pieceScene(kit, set, 'nothing')).toBeNull();
  });

  it('knows its styles', () => {
    expect(stylesOf(kit, 'plate')).toEqual(['hall']);
    expect(firstStyleOf(kit, 'niche')).toBeNull();
    expect(partsOf(kit.styles.hall).map(({ part }) => part)).toEqual(['Bands', 'Uprights', 'Panels']);
  });
});

describe('scenes', () => {
  it('dresses a bay the same way every time, and otherwise with another style', () => {
    const one = bayScene(kit, set, 'hall', { length: 4, seed: 3 })!;
    const again = bayScene(kit, set, 'hall', { length: 4, seed: 3 })!;
    expect(one.grid.cells).toEqual(again.grid.cells);
    expect(one.surfaces).toContain('iron');
    expect(count(one.grid.cells)).not.toBe(count(bayScene(kit, set, 'bare', { length: 4, seed: 3 })!.grid.cells));
    expect(bayScene(kit, set, 'nothing')).toBeNull();
  });

  it('cuts relief only where a surface has it, and never where it is off', () => {
    for (const wall of ['wide', 'strip', 'blast'] as const) {
      const scene = reliefWall(set, 'stone', wall, { resolution: 8 });
      const whole = count(sceneHalves(scene, set, false).cells);
      expect(whole).toBe(count(scene.grid.cells) * 8);
      expect(count(sceneHalves(scene, set, true).cells)).toBeLessThan(whole);
      const plain = reliefWall(set, 'iron', wall, { resolution: 8 });
      expect(count(sceneHalves(plain, set, true).cells)).toBe(count(plain.grid.cells) * 8);
    }
  });

  it('meshes faces that point outward and close the solid', () => {
    const scene = reliefWall(set, 'stone', 'strip', { resolution: 8, worn: false });
    const faces = meshFaces(sceneHalves(scene, set, true), 0.0625, 0.5, [0, 0, 0]);
    let volume = 0;
    for (let at = 0; at < faces.indices.length; at += 3) {
      const [a, b, c] = [0, 1, 2].map((corner) => Array.from(faces.positions.slice(faces.indices[at + corner] * 3, faces.indices[at + corner] * 3 + 3)));
      volume += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
    // The volume its triangles enclose is that of its half cubes, which holds only for a closed mesh wound outward.
    expect(volume).toBeCloseTo(count(sceneHalves(scene, set, true).cells) * 0.0625 ** 3, 5);
  });

  it('resolves default wall surface from style/kit materials.main and tileset surfaces.wall before firstSurface', () => {
    const multiSet: SurfaceSetSpec = {
      type: 'surface_set',
      id: 'w7_set',
      surfaces: { maze_brick: {}, town_cobble: {}, keep_stone: {}, style_plaster: {} },
    };
    const townKit: VoxelKitSpec = {
      type: 'voxel_kit',
      id: 'w7_town_kit',
      surfaces: 'w7_set',
      materials: { main: 'town_cobble' },
      pieces: { wall: { rows: ['#'], legend: { '#': [{ from: 0, to: 1, surface: 'main' }] } } },
      styles: {
        w7_town: {},
        w7_plaster: { materials: { main: 'style_plaster' } },
      },
    };
    const bareKit: VoxelKitSpec = {
      type: 'voxel_kit',
      id: 'w7_keep_kit',
      surfaces: 'w7_set',
      pieces: { wall: { rows: ['#'], legend: { '#': [{ from: 0, to: 1, surface: 'main' }] } } },
      styles: { w7_keep: {} },
    };
    const doc = readKitDocument([
      {
        path: 'w7.json',
        text: JSON.stringify([
          multiSet,
          townKit,
          bareKit,
          { type: 'voxel_tileset', id: 'keep_tiles', name: 'Keep', kit: 'w7_keep_kit', surfaces: { wall: 'keep_stone' } },
        ]),
      },
    ]);
    // Kit materials.main overrides firstSurface (maze_brick -> town_cobble).
    expect(defaultWallSurface(doc, townKit, multiSet, townKit.styles.w7_town)).toBe('town_cobble');
    // Style materials.main takes highest precedence over kit materials.main.
    expect(defaultWallSurface(doc, townKit, multiSet, townKit.styles.w7_plaster)).toBe('style_plaster');
    // Tileset surfaces.wall applies when kit does not declare materials.main.
    expect(defaultWallSurface(doc, bareKit, multiSet, bareKit.styles.w7_keep)).toBe('keep_stone');
    // bayScene uses kit.materials.main automatically when options.wall is omitted.
    const townBay = bayScene(townKit, multiSet, 'w7_town', { length: 2, worn: false })!;
    expect(townBay.surfaces[0]).toBe('town_cobble');
  });
});
