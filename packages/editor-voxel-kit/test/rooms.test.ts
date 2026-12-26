import { describe, expect, it } from 'vitest';
import {
  ROOM_PLANS,
  bareKit,
  furnish,
  footprintOf,
  meshFaces,
  meshRooms,
  modelOfProp,
  propSetFiles,
  putProp,
  putTheme,
  putTileset,
  readKitDocument,
  removeProp,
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

  it('keep the names of what stays behind when they go to another module', () => {
    const set = JSON.parse(propSetFiles(doc, 'things', 'art').text).pop();
    expect([set.surfaces, set.extends, set.props.lamp.object, set.props.crate.object]).toEqual(['art:moss', 'art:shared', 'other:lamp', 'crate']);
  });
});
