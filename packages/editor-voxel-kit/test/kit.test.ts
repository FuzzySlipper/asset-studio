import { describe, expect, it } from 'vitest';
import {
  VoxelPiece,
  bayScene,
  chooseKitAndSet,
  defaultFloorSurface,
  defaultWallSurface,
  firstStyleOf,
  frontOf,
  meshFaces,
  partsOf,
  pieceScene,
  readKitDocument,
  reliefDistances,
  reliefReach,
  reliefWall,
  resolveKitScale,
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

  it('keeps defaultWallSurface consistent with both kit and surface_set references on shared sets', () => {
    const sharedSet: SurfaceSetSpec = {
      type: 'surface_set',
      id: 'shared_set',
      surfaces: { first_stone: {}, b_wall: {}, conflict_wall: {}, unbound_wall: {} },
    };
    const otherSet: SurfaceSetSpec = {
      type: 'surface_set',
      id: 'other_set',
      surfaces: { first_stone: {}, conflict_wall: {} },
    };
    const kitA: VoxelKitSpec = {
      type: 'voxel_kit',
      id: 'kit_a',
      surfaces: 'shared_set',
      pieces: { wall: { rows: ['#'], legend: { '#': [{ from: 0, to: 1, surface: 'main' }] } } },
      styles: { a: {} },
    };
    const kitB: VoxelKitSpec = {
      type: 'voxel_kit',
      id: 'kit_b',
      surfaces: 'shared_set',
      pieces: { wall: { rows: ['#'], legend: { '#': [{ from: 0, to: 1, surface: 'main' }] } } },
      styles: { b: {} },
    };

    // Kit B has a tileset declaring BOTH kit: kit_b and surface_set: shared_set,
    // while Kit A has no main and only a tileset pointing at a conflicting surface_set.
    const docBound = readKitDocument([
      {
        path: 'shared.json',
        text: JSON.stringify([
          sharedSet,
          otherSet,
          kitA,
          kitB,
          { type: 'voxel_tileset', id: 'ts_a_other', name: 'A Other', kit: 'kit_a', surface_set: 'other_set', surfaces: { wall: 'conflict_wall' } },
          { type: 'voxel_tileset', id: 'ts_b', name: 'B Tiles', kit: 'kit_b', surface_set: 'shared_set', surfaces: { wall: 'b_wall' } },
        ]),
      },
    ]);
    // Kit A must NOT inherit Kit B's wall or its own conflicting-set tileset; falls back to firstSurface.
    expect(defaultWallSurface(docBound, kitA, sharedSet, kitA.styles.a)).toBe('first_stone');
    // Kit B matches its own tileset with consistent kit + surface_set.
    expect(defaultWallSurface(docBound, kitB, sharedSet, kitB.styles.b)).toBe('b_wall');

    // Adding an unbound tileset (surface_set only, no kit) provides the fallback for Kit A without overriding Kit B.
    const docWithUnbound = readKitDocument([
      {
        path: 'shared_unbound.json',
        text: JSON.stringify([
          sharedSet,
          otherSet,
          kitA,
          kitB,
          { type: 'voxel_tileset', id: 'ts_b', name: 'B Tiles', kit: 'kit_b', surface_set: 'shared_set', surfaces: { wall: 'b_wall' } },
          { type: 'voxel_tileset', id: 'ts_shared', name: 'Shared Fallback', surface_set: 'shared_set', surfaces: { wall: 'unbound_wall' } },
        ]),
      },
    ]);
    expect(defaultWallSurface(docWithUnbound, kitA, sharedSet, kitA.styles.a)).toBe('unbound_wall');
    expect(defaultWallSurface(docWithUnbound, kitB, sharedSet, kitB.styles.b)).toBe('b_wall');
  });

  it('infers physical voxel scale, LOD cutoffs across display heights, and default floor surfaces', () => {
    const townSet: SurfaceSetSpec = {
      type: 'surface_set',
      id: 'w7_set',
      surfaces: { town_wall: {}, town_grass: {}, theme_floor: {} },
    };
    const kit80: VoxelKitSpec = {
      type: 'voxel_kit',
      id: 'w7_town_kit_80',
      surfaces: 'w7_set',
      resolution: 80,
      pieces: { wall: { rows: ['#'], legend: { '#': [{ from: 0, to: 1, surface: 'main' }] } } },
      styles: { w7_town: {} },
      themes: { old_town: { surfaces: { floors: 'theme_floor' }, roles: { hall: 'w7_town' } } },
    };
    const kit24: VoxelKitSpec = { ...kit80, id: 'w7_town_kit_24', resolution: 24, themes: undefined };
    const kit16: VoxelKitSpec = { ...kit80, id: 'classic_16', resolution: 16, themes: undefined };

    const docWithTileset = readKitDocument([
      {
        path: 'town.json',
        text: JSON.stringify([
          townSet,
          kit80,
          kit24,
          kit16,
          { type: 'voxel_tileset', id: 'town_80_ts', name: 'Town 80', kit: 'w7_town_kit_80', cell_size: 3, surfaces: { wall: 'town_wall', floor: 'town_grass' } },
        ]),
      },
    ]);

    // 80-res kit with 3 m tileset -> 3.75 cm cubes (1.875 cm half-cubes).
    const scale80 = resolveKitScale(docWithTileset, kit80, townSet);
    expect(scale80.cubeMetres).toBeCloseTo(0.0375, 6);
    expect(scale80.cellMetres).toBe(3);

    // 24-res grid kit without tileset -> 3 m / 24 = 12.5 cm cubes; classic 16-res -> 1 m / 16 = 6.25 cm.
    expect(resolveKitScale(docWithTileset, kit24, townSet).cubeMetres).toBeCloseTo(0.125, 6);
    expect(resolveKitScale(docWithTileset, kit16, townSet).cubeMetres).toBeCloseTo(0.0625, 6);

    // Explicit --voxel-cm overrides inferred kit/tileset scale.
    expect(resolveKitScale(docWithTileset, kit80, townSet, { voxelCm: 4.6875 }).cubeMetres).toBeCloseTo(0.046875, 6);

    // SmallestCube=2px LOD cutoffs at 3.75 cm cubes: ~8.8 m @ 1080p, ~13.0 m @ 1600p, ~17.5 m @ 2160p.
    expect(reliefReach(0.0375, 1080)).toBeCloseTo(8.7685, 2);
    expect(reliefReach(0.0375, 1600)).toBeCloseTo(12.9904, 2);
    expect(reliefReach(0.0375, 2160)).toBeCloseTo(17.537, 2);
    const stops1600 = reliefDistances(0.0375, 1600);
    expect(stops1600.justInside).toBeLessThan(stops1600.reach);
    expect(stops1600.justPast).toBeGreaterThan(stops1600.reach);

    // reliefWall honours explicit cubeMetres, including sub-0.5 cm scales (bounding extent instead of clamping cubeMetres).
    const wall80 = reliefWall(townSet, 'town_wall', 'wide', { cubeMetres: 0.0375, worn: false });
    expect(wall80.cubeMetres).toBeCloseTo(0.0375, 6);
    expect(wall80.grid.size[1]).toBe(80); // 3 m / 0.0375 m = 80 cubes tall

    const wallFine = reliefWall(townSet, 'town_wall', 'blast', { cubeMetres: 0.004, worn: false });
    expect(wallFine.cubeMetres).toBeCloseTo(0.004, 6);
    expect(wallFine.grid.size[0]).toBeLessThanOrEqual(100);
    expect(wallFine.grid.size[1]).toBeLessThanOrEqual(150);
    expect(wallFine.grid.size[2]).toBeLessThanOrEqual(20);
    const fineStops2160 = reliefDistances(wallFine.cubeMetres, 2160);
    expect(fineStops2160.reach).toBeCloseTo(1.8706, 3);
    expect(fineStops2160.justInside).toBeLessThan(fineStops2160.reach);
    expect(fineStops2160.justPast).toBeGreaterThan(fineStops2160.reach);

    const fineStops1080 = reliefDistances(0.002, 1080);
    expect(fineStops1080.justInside).toBeLessThan(fineStops1080.reach);
    expect(fineStops1080.justPast).toBeGreaterThan(fineStops1080.reach);

    // 24-res (12.5 cm) kit cutoffs exceed 40 m at 1600p (43.3 m) and 2160p (58.5 m).
    const stops24_1600 = reliefDistances(0.125, 1600);
    const stops24_2160 = reliefDistances(0.125, 2160);
    expect(stops24_1600.reach).toBeCloseTo(43.301, 2);
    expect(stops24_1600.justPast).toBeGreaterThan(43.301);
    expect(stops24_2160.reach).toBeCloseTo(58.457, 2);
    expect(stops24_2160.justPast).toBeGreaterThan(58.457);

    // defaultFloorSurface prefers tileset floor, then theme floors, else null (for neutral matte ground).
    expect(defaultFloorSurface(docWithTileset, kit80, townSet, 'w7_town')).toBe('town_grass');
    expect(defaultFloorSurface(docWithTileset, kit24, townSet, 'w7_town')).toBeNull();
    const docThemeOnly = readKitDocument([{ path: 'theme.json', text: JSON.stringify([townSet, kit80]) }]);
    expect(defaultFloorSurface(docThemeOnly, kit80, townSet, 'w7_town')).toBe('theme_floor');

    // bayScene at 3 m cell / 3.75 cm cubes uses physical 6 m × 3 m bay (~2 cells × 1 cell) and separate floor surface.
    const bay80 = bayScene(kit80, townSet, 'w7_town', { wall: 'town_wall', floor: 'town_grass', cellMetres: 3, cubeMetres: 0.0375, worn: false })!;
    expect(bay80.cubeMetres).toBeCloseTo(0.0375, 6);
    expect(bay80.surfaces).toContain('town_grass');
    expect(bay80.grid.size[0]).toBe(160); // 2 cells * 80 = 6 m wide
  });

  it('auto-matches unique --piece/--style across multi-kit files and hints --kit on ambiguity (#13233)', () => {
    const multiDoc = readKitDocument([
      {
        path: 'multi.json',
        text: JSON.stringify([
          { type: 'surface_set', id: 'set16', surfaces: { stone: {} } },
          { type: 'surface_set', id: 'set32', surfaces: { marble: {} } },
          {
            type: 'voxel_kit',
            id: 'kit16',
            surfaces: 'set16',
            resolution: 16,
            pieces: {
              plinth16: { rows: ['#'], legend: { '#': [{ from: 0, to: 1, surface: 'stone' }] } },
              shared_trim: { rows: ['#'], legend: { '#': [{ from: 0, to: 1, surface: 'stone' }] } },
            },
            styles: { hall16: {}, shared_style: {} },
          },
          {
            type: 'voxel_kit',
            id: 'kit32',
            surfaces: 'set32',
            resolution: 32,
            pieces: {
              banner32: { rows: ['#'], legend: { '#': [{ from: 0, to: 1, surface: 'marble' }] } },
              shared_trim: { rows: ['#'], legend: { '#': [{ from: 0, to: 1, surface: 'marble' }] } },
            },
            styles: { street32: {}, shared_style: {} },
          },
        ]),
      },
    ]);

    // Unique piece in second kit auto-selects kit32 AND its linked surface_set set32.
    const byPiece = chooseKitAndSet(multiDoc, { piece: 'banner32' });
    expect(byPiece.kit?.id).toBe('kit32');
    expect(byPiece.set.id).toBe('set32');

    // Unique style in second kit auto-selects kit32 AND set32.
    const byStyle = chooseKitAndSet(multiDoc, { style: 'street32' });
    expect(byStyle.kit?.id).toBe('kit32');
    expect(byStyle.set.id).toBe('set32');

    // Shared piece disambiguated by a unique --style auto-selects kit32.
    const byBoth = chooseKitAndSet(multiDoc, { piece: 'shared_trim', style: 'street32' });
    expect(byBoth.kit?.id).toBe('kit32');

    // Ambiguous piece/style without --kit names matching kit IDs and hints --kit.
    expect(() => chooseKitAndSet(multiDoc, { piece: 'shared_trim' })).toThrow(/kit16, kit32.*--kit/);
    expect(() => chooseKitAndSet(multiDoc, { style: 'shared_style' })).toThrow(/kit16, kit32.*--kit/);

    // Missing piece across multi-kit lists kits and hints --kit.
    expect(() => chooseKitAndSet(multiDoc, { piece: 'ghost' })).toThrow(/kit16.*kit32.*--kit/);

    // Explicit --kit chooses that kit cleanly.
    const explicit = chooseKitAndSet(multiDoc, { kit: 'kit16', piece: 'shared_trim' });
    expect(explicit.kit?.id).toBe('kit16');
    expect(explicit.set.id).toBe('set16');
  });
});
