import { describe, expect, it } from 'vitest';
import {
  ROOM_PLANS,
  bareKit,
  furnish,
  footprintOf,
  meshFaces,
  meshRooms,
  modelFile,
  modelOfProp,
  propSetFiles,
  putProp,
  putTheme,
  putTileset,
  readKitDocument,
  removeProp,
  renameModel,
  renameProp,
  roomScene,
  sceneHalves,
  standFor,
  stands,
  styleForRole,
  styleOfTileset,
  tagsOf,
  themeLook,
  tilesetLook,
  viewOfCell,
  writtenIn,
  type FaceMesh,
  type PropSpec,
} from '../src/index.js';

const row = (mark: string, count = 4) => mark.repeat(count);
const piece = (rows: string[], legend: object, repeat?: object) => ({ rows, legend, ...(repeat ? { repeat } : {}) });
const raised = [{ from: 0, to: 1, surface: 'trim' }];

/** Four cubes to a cell, to be quick. */
const ART = JSON.stringify([
  { type: 'surface_set', id: 'base', reliefs: { nicks: { picture: ['.#', '##'] } }, surfaces: { stone: { color: '#808080', relief: 'nicks' }, trim: { color: '#a08040' } } },
  { type: 'surface_set', id: 'moss', extends: 'base', surfaces: { trim: { color: '#208020' }, oak: { color: '#604020' } } },
  {
    type: 'voxel_kit', id: 'common', surfaces: 'base', resolution: 4,
    pieces: {
      panel: piece(['####', '#  #', '#  #', '####'], { '#': raised }, { columns: [1, 2], rows: [1, 2] }),
      kerb: piece(['#'], { '#': raised }, { columns: [0, 0] }),
      rib: piece(['##', '##'], { '#': raised }, { rows: [0, 0] }),
      slab: piece([row('#'), row('#'), row('#'), row('#')], { '#': raised }),
      frame: piece(['###', '# #'], { '#': raised }, { columns: [1, 1], rows: [1, 1] }),
    },
    styles: { plain: { bands: [{ id: 'base', piece: 'kerb' }], panels: [{ piece: 'panel' }] }, pier: {} },
  },
  {
    type: 'voxel_kit', id: 'ruin', extends: ['common'], surfaces: 'moss', pieces: {}, styles: { hall: { panels: [{ piece: 'panel' }], rib: 'rib', bay: 2 } },
    themes: { crypt: { tags: ['undead'], surfaces: { walls: 'stone', floors: 'trim' }, roles: { hall: 'hall', pillar: 'pier' } } },
  },
  {
    type: 'voxel_tileset', id: 'cellar', name: 'Cellar', kit: 'ruin', height: 3, surfaces: { wall: 'stone', floor: 'trim', ceiling: 'stone', door: 'oak' },
    wall: [{ piece: 'panel', weight: 2 }], floor: 'slab', base: 'kerb', top: 'kerb', pillar: 'rib', bay: 2, corner: 'rib', door: { frame: 'frame' }, lamp: { piece: 'slab', every: 3 },
  },
  { type: 'voxel_model', id: 'crate', surfaces: 'moss', cube: 0.125, size: [2, 2, 2], legend: { o: 'oak' }, layers: [{ times: 2, rows: ['oo', 'oo'] }] },
  { type: 'voxel_model', id: 'bottle', surfaces: 'moss', cube: 0.0625, size: [1, 1, 3], legend: { o: 'oak' }, layers: [{ times: 3, rows: ['o'] }] },
  { type: 'prop_set', id: 'shared', name: 'Shared', props: { drum: { mesh: 'drum_model' } } },
  {
    type: 'prop_set', id: 'things', name: 'Things', extends: 'shared', surfaces: 'moss',
    props: {
      crate: { object: 'crate', breakable: true, tags: ['crypt', 'cave'], materials: { oak: 'trim' } },
      bottle: { mesh: 'bottle_model', scale: 2, anchor: 'wall', yaw: 'wall' },
      bench: { shapes: [{ min: [-0.5, -0.25, 0], max: [0.5, 0.25, 0.5], surface: 'oak' }], tags: ['lab'], anchor: 'corner', footprint: [2, 1] },
      lamp: { object: 'other:lamp' },
    },
  },
]);

const read = () => readKitDocument([{ path: 'art.json', text: ART }]);
const byId = <T extends { spec: { id: string } }>(list: T[], id: string): T => list.find((one) => one.spec.id === id)!;

describe('definitions that extend others', () => {
  it('have the entries of both, their own over the others', () => {
    const doc = read();
    const kit = byId(doc.kits, 'ruin').spec;
    expect(Object.keys(kit.pieces)).toEqual(['panel', 'kerb', 'rib', 'slab', 'frame']);
    expect(Object.keys(kit.styles)).toEqual(['plain', 'pier', 'hall']);
    expect(kit.resolution).toBe(4);
    expect(kit.surfaces).toBe('moss');
    const moss = byId(doc.sets, 'moss').spec;
    expect(moss.surfaces.trim.color).toBe('#208020');
    expect(moss.surfaces.stone.relief).toBe('nicks');
    expect(Object.keys(moss.reliefs ?? {})).toEqual(['nicks']);
  });

  it('are edited where an entry is written, and a new one goes to the definition itself', () => {
    const doc = read();
    const set = byId(doc.propSets, 'things');
    expect(writtenIn(set, 'props', 'drum').spec.id).toBe('shared');
    expect(writtenIn(set, 'props', 'crate').spec.id).toBe('things');
    const moved = readKitDocument(putProp(doc, set, 'drum', { spacing: 2 }));
    expect(byId(moved.propSets, 'shared').spec.props.drum).toEqual({ mesh: 'drum_model', spacing: 2 });
    const added = readKitDocument(putProp(doc, set, 'stool', { object: 'stool' }));
    expect(Object.keys(byId(added.propSets, 'shared').spec.props)).toEqual(['drum']);
    expect(byId(added.propSets, 'things').spec.props.stool).toEqual({ object: 'stool' });
  });

  it('that lead back to themselves are read once', () => {
    const doc = readKitDocument([{ path: 'a.json', text: JSON.stringify([
      { type: 'surface_set', id: 'a', extends: 'b', surfaces: { one: {} } },
      { type: 'surface_set', id: 'b', extends: ['a', 'gone'], surfaces: { two: {} } },
    ]) }]);
    expect(Object.keys(byId(doc.sets, 'a').spec.surfaces).sort()).toEqual(['one', 'two']);
    expect(byId(doc.sets, 'b').missing).toEqual(['gone']);
  });
});

describe('themes', () => {
  it('have a style for a role, and are a tag themselves', () => {
    const theme = byId(read().kits, 'ruin').spec.themes!.crypt;
    expect(styleForRole(theme, 'hall')).toBe('hall');
    expect(styleForRole(theme, 'duct')).toBeNull();
    expect(styleForRole(theme)).toBe('hall');
    expect(styleForRole(theme, undefined, true)).toBe('pier');
    expect(tagsOf('crypt', theme.tags)).toEqual(['crypt', 'undead']);
  });

  it('are changed without touching the rest of the text', () => {
    const doc = read();
    const [file] = putTheme(doc, byId(doc.kits, 'ruin'), 'crypt', { name: 'Crypt' });
    expect(JSON.parse(file.text)[3].themes.crypt).toEqual({ ...JSON.parse(ART)[3].themes.crypt, name: 'Crypt' });
  });
});

describe('a tileset', () => {
  it('becomes the style that Tales makes of it', () => {
    const doc = read();
    const tileset = byId(doc.tilesets, 'cellar').spec;
    expect(styleOfTileset(tileset, byId(doc.kits, 'ruin').spec)).toEqual({
      bands: [{ id: 'base', piece: 'kerb', at: 0 }, { id: 'top', piece: 'kerb', at: -1 }],
      bay: 2, rib: 'rib', post: 'rib',
      panels: [{ piece: 'panel', weight: 2 }], panel_width: 4,
      doorway: { frame: 'frame' },
      floor: { rows: ['.'], tiles: { '.': [{ piece: 'slab' }] } },
      ceiling: { rows: ['   ', ' L ', '   '], tiles: { L: [{ piece: 'slab' }] } },
    });
    expect(styleOfTileset({ ...tileset, kit: undefined }, null)).toBeNull();
  });

  it('keeps what it has where a field is changed', () => {
    const doc = read();
    const changed = readKitDocument(putTileset(doc, byId(doc.tilesets, 'cellar'), { height: 2.5 }));
    expect(byId(changed.tilesets, 'cellar').spec).toEqual({ ...byId(doc.tilesets, 'cellar').spec, height: 2.5 });
  });
});

/** Square metres of a mesh, by what it is of and which way it faces. */
function areas(mesh: FaceMesh): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { slot, start, count } of mesh.groups) {
    for (let i = start; i < start + count; i += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((axis) => mesh.positions[mesh.indices[i + k] * 3 + axis]));
      const [u, v] = [b, c].map((corner) => corner.map((edge, axis) => edge - a[axis]));
      const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const key = `${slot} ${cross.map(Math.sign).join(' ')}`;
      out[key] = (out[key] ?? 0) + Math.hypot(...cross) / 2;
    }
  }
  return Object.fromEntries(Object.entries(out).map(([key, area]) => [key, Math.round(area * 1e3) / 1e3]));
}

describe('rooms', () => {
  const doc = read();
  const [kit, set] = [byId(doc.kits, 'ruin').spec, byId(doc.sets, 'moss').spec];
  const tileset = byId(doc.tilesets, 'cellar').spec;

  it.each(ROOM_PLANS.map((plan) => [plan.id, plan] as const))('of %s are dressed, with and without a ceiling', (_, plan) => {
    const look = tilesetLook(tileset, kit, set);
    for (const ceiling of [false, true]) {
      const scene = roomScene(kit, set, plan, { look: () => look, ceiling });
      const { cells } = scene.grid;
      expect(cells.some((cell) => cell > 0)).toBe(true);
      const plain = roomScene(bareKit(set, 4), set, plan, { look: () => ({ ...look, style: null }), ceiling });
      expect(plain.grid.cells).not.toEqual(cells);
      // Joining faces makes fewer of them, and leaves out none.
      const [one, many] = [meshRooms(scene.grid, 1, 1, scene.focus), meshFaces(scene.grid, 1, 1, scene.focus)];
      expect(areas(one)).toEqual(areas(many));
      expect(one.indices.length).toBeLessThan(many.indices.length);
    }
  });

  it('are seen into past walls and pillars', () => {
    const plan = ROOM_PLANS[0];
    const scene = roomScene(kit, set, plan, { look: () => themeLook(kit, set, kit.themes!.crypt, ['hall'], false, 2) });
    for (const { at, side } of Object.values(plan.stands)) {
      const { pitchDeg, away } = viewOfCell(scene, at[0], at[1], side);
      expect(pitchDeg).toBeLessThan(80); // where nothing is clear
      expect(away * Math.sin((pitchDeg * Math.PI) / 180) + scene.corner[1]).toBeGreaterThan(scene.grid.size[1]);
    }
  });

  it('have the same faces joined where relief is cut', () => {
    const theme = kit.themes!.crypt;
    const scene = roomScene(kit, set, ROOM_PLANS[2], { look: () => themeLook(kit, set, theme, ['hall'], false, 3) });
    const halves = sceneHalves(scene, set, true);
    expect(areas(meshRooms(halves, 1, 0.5, scene.focus))).toEqual(areas(meshFaces(halves, 1, 0.5, scene.focus)));
  });
});

describe('jambs', () => {
  const doc = read();
  const set = byId(doc.sets, 'moss').spec;
  const cellar = byId(doc.tilesets, 'cellar').spec;
  const bare = { ...cellar, kit: undefined, wall: undefined, floor: undefined, base: undefined, top: undefined, pillar: undefined, corner: undefined, lamp: undefined, door: undefined };
  const kit = { ...bareKit(set, 4) };
  const plan = ROOM_PLANS[0];
  const scene = (tileset: typeof cellar) => roomScene(kit, set, plan, { look: () => tilesetLook(tileset, kit, set), worn: false });
  const plain = scene(bare);
  /** What a cube beside, over or away from the first door is of, seen from the cell at its side. */
  const named = (room: typeof plain, right: number, up: number) => {
    const { at: [x, y] } = plan.doors[0]; // on its east side
    const r = room.resolution;
    return room.surfaces[room.grid.get(room.corner[0] + (x + 1) * r - 1, room.corner[1] + up, room.corner[2] + y * r + right) - 1];
  };

  it('wear the surface that a tileset gives them, beside the door and over it', () => {
    const top = tilesetLook(bare, kit, set).height - 1;
    for (const tileset of [{ ...bare, surfaces: { ...bare.surfaces, jamb: 'trim' } }, { ...bare, door: { jamb_surface: 'trim' } }]) {
      const room = scene(tileset);
      for (const [right, up] of [[0, 0], [0, top], [3, 0], [3, top], [1, top]]) {
        expect([named(plain, right, up), named(room, right, up)]).toEqual(['stone', 'trim']);
      }
      expect(named(room, 1, 0)).toBe('oak'); // the door itself
      // Nothing is added or taken away, and little of the walls is of it.
      expect(room.grid.cells.map((slot) => (slot ? 1 : 0))).toEqual(plain.grid.cells.map((slot) => (slot ? 1 : 0)));
    }
  });
});

describe('props', () => {
  const doc = read();
  const things = byId(doc.propSets, 'things').spec;
  const wide = ROOM_PLANS[0];

  it('are made of the models of their assets', () => {
    expect(modelOfProp(doc, things.props.crate)?.spec.id).toBe('crate');
    expect(modelOfProp(doc, things.props.bottle)?.spec.id).toBe('bottle');
    expect(modelOfProp(doc, things.props.drum)).toBeNull();
  });

  it('stand where their anchor says', () => {
    const at = (anchor: PropSpec['anchor'], x: number, y: number, side: 'north' | 'south' | 'west') => stands(wide, { anchor }, { at: [x, y], side });
    expect(at('floor', 7, 3, 'north')).toBe(true);
    expect(at('wall', 7, 3, 'north')).toBe(false);
    expect(at('wall', 8, 0, 'north')).toBe(true);
    expect(at('corner', 8, 0, 'north')).toBe(false);
    expect(at('corner', 10, 0, 'north')).toBe(true);
    expect(at('floor', 2, 0, 'north')).toBe(false); // rock
    expect(at('floor', 5, 2, 'north')).toBe(false); // before the door
    expect(footprintOf(things.props.bench, 'west')).toEqual([1, 2]);
    for (const anchor of ['floor', 'wall', 'corner', 'ceiling'] as const) expect(standFor(wide, { anchor })).not.toBeNull();
  });

  it('furnish a room with what goes with it, none on top of another', () => {
    const tags = tagsOf('crypt', ['undead']);
    for (const seed of [1, 2, 3]) {
      const all = furnish(wide, things, tags, seed);
      expect(all.length).toBeGreaterThan(0);
      const cells = all.flatMap(({ id, stand }) => {
        expect(id).not.toBe('bench'); // which is for labs
        expect(stands(wide, things.props[id], stand)).toBe(true);
        const [east, south] = footprintOf(things.props[id], stand.side);
        return Array.from({ length: east * south }, (_, one) => `${stand.at[0] + (one % east)} ${stand.at[1] + Math.floor(one / east)}`);
      });
      expect(new Set(cells).size).toBe(cells.length);
      expect(furnish(wide, things, tags, seed)).toEqual(all);
    }
  });

  it('are taken out and called otherwise', () => {
    const set = byId(doc.propSets, 'things');
    expect(Object.keys(byId(readKitDocument(removeProp(doc, set, 'bench')).propSets, 'things').spec.props)).not.toContain('bench');
    expect(Object.keys(JSON.parse(renameProp(doc, set, 'crate', 'box')[0].text)[8].props)).toEqual(['box', 'bottle', 'bench', 'lamp']);
  });

  it('go to a module with an entry for each asset that is made here', () => {
    const files = propSetFiles(doc, 'things');
    expect(files.objects.map(({ asset, file, model }) => [asset, file, model.id])).toEqual([['crate', 'objects/crate.cubeobject', 'crate']]);
    expect(files.meshes.map(({ asset, file, model }) => [asset, file, model.id])).toEqual([['bottle_model', 'meshes/props/bottle.glb', 'bottle']]);
    expect(files.elsewhere).toEqual(['other:lamp']);
    const [crate, bottle, set, ...more] = JSON.parse(files.text);
    expect(more).toEqual([]);
    expect(crate).toEqual({ type: 'asset', id: 'crate', media: 'cube_object', file: 'objects/crate.cubeobject' });
    expect(bottle).toEqual({ type: 'asset', id: 'bottle_model', media: 'mesh', file: 'meshes/props/bottle.glb' });
    expect(set).toEqual(JSON.parse(ART)[8]); // without what is another's
    expect(files.text).toContain('"tags": ["crypt", "cave"]');
  });

  it('name an image for each picture of what breaks', () => {
    const all = JSON.parse(ART) as Record<string, unknown>[];
    const label = { side: 'south', marks: ['w'], image: 'wine.png' };
    all.find(({ type, id }) => type === 'voxel_model' && id === 'crate')!.pictures = { label: { ...label, shows: 'Old wine' }, back: { ...label, side: 'north', shows: 'Old wine' }, lid: { ...label, side: 'top' } };
    all.find(({ type, id }) => type === 'voxel_model' && id === 'bottle')!.pictures = { label };
    const files = propSetFiles(readKitDocument([{ path: 'art.json', text: JSON.stringify(all) }]), 'things');
    expect(files.images.map(({ asset, file, model, name }) => [asset, file, model, name])).toEqual([
      ['crate_old_wine', 'objects/crate_old_wine.png', 'crate', 'label'],
      ['crate_lid', 'objects/crate_lid.png', 'crate', 'lid'],
    ]);
    const [wine, , crate, bottle] = JSON.parse(files.text);
    expect(wine).toEqual({ type: 'asset', id: 'crate_old_wine', media: 'image', file: 'objects/crate_old_wine.png', sampling: 'linear' });
    expect(crate).toEqual({ type: 'asset', id: 'crate', media: 'cube_object', file: 'objects/crate.cubeobject', pictures: { 'Old wine': 'crate_old_wine', lid: 'crate_lid' } });
    expect(bottle).not.toHaveProperty('pictures');
  });

  it('keep the names of what stays behind when they go to another module', () => {
    const set = JSON.parse(propSetFiles(doc, 'things', 'art').text).pop();
    expect([set.surfaces, set.extends, set.props.lamp.object, set.props.crate.object]).toEqual(['art:moss', 'art:shared', 'other:lamp', 'crate']);
  });

  it('of another module are made there, whatever models of that name are here', () => {
    const own = [{ path: 'art.json', text: ART, module: 'art' }];
    const art = readKitDocument(own);
    expect(modelOfProp(art, { mesh: 'other:crate_model' })).toBeNull();
    expect(modelOfProp(art, { object: 'other:crate' })).toBeNull();
    expect(modelOfProp(doc, { mesh: 'art:crate_model' })).toBeNull(); // which nobody says is this one
    expect(modelOfProp(art, { mesh: 'art:crate_model' })?.spec.id).toBe('crate');
    const files = propSetFiles(readKitDocument(putProp(art, byId(art.propSets, 'things'), 'crate', { object: undefined, mesh: 'other:crate_model' })), 'things');
    expect([files.objects, files.elsewhere]).toEqual([[], ['other:crate_model', 'other:lamp']]);
    expect(JSON.parse(files.text).pop().props.crate.mesh).toBe('other:crate_model');
  });

  it('keep their models when these are called otherwise', () => {
    const more = JSON.stringify([
      { type: 'surface_set', id: 'late', surfaces: {} },
      { type: 'prop_set', id: 'beside', props: { a: { mesh: 'art:crate_model' }, b: { mesh: 'other:crate_model' }, c: { mesh: 'crate' }, d: { object: 'bottle' } } },
    ]);
    const art = readKitDocument([{ path: 'art.json', text: ART, module: 'art' }, { path: 'more.json', text: more }, { path: 'far.json', text: more, readonly: true }]);
    const files = renameModel(art, byId(art.models, 'crate'), 'chest');
    const now = readKitDocument(files);
    const { props } = byId(now.propSets, 'things').spec;
    expect([props.crate.object, props.bottle.mesh]).toEqual(['chest', 'bottle_model']);
    expect(modelOfProp(now, props.crate)?.spec.id).toBe('chest');
    expect(JSON.parse(files[1].text)[1].props).toEqual({ a: { mesh: 'art:chest_model' }, b: { mesh: 'other:crate_model' }, c: { mesh: 'chest' }, d: { object: 'bottle' } });
    expect(files[2].text).toBe(more);
    expect(propSetFiles(now, 'things').objects.map(({ asset }) => asset)).toEqual(['chest']);
  });

  it('leave a file one that more models may go in', () => {
    const all = JSON.parse(ART) as { type: string; id: string }[];
    const model = all.find(({ id }) => id === 'crate')!;
    const [shared, things] = all.filter(({ type }) => type === 'prop_set');
    const at = (...files: unknown[]) => modelFile(readKitDocument(files.map((file, one) => ({ path: `${one}.json`, text: JSON.stringify(file) }))));
    const surfaces = all[0];
    expect(at([model, shared], [surfaces])).toBe(0);
    expect(at([model, things], [surfaces])).toBe(0);
    expect(at([shared], [surfaces])).toBe(0);
    expect(at([], [surfaces])).toBe(0);
    expect(at([things], [surfaces])).toBe(-1); // it may be the game's own
    expect(at([{ type: 'asset', id: 'a', file: 'a.glb' }, shared], [surfaces])).toBe(-1);
    expect(at([{ type: 'area', id: 'hall' }], [shared])).toBe(-1);
  });
});
