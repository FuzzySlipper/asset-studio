import { describe, expect, it } from 'vitest';
import type { PixelPicture } from '../src/bake.js';
import { pieceReferences, putPiece, putPieceReferences, putTexturedSurface } from '../src/edits.js';
import { readKitDocument, type SurfaceSetSpec } from '../src/model.js';
import { effectiveColor, muddySurfaces, samplePalette } from '../src/palette.js';
import { compositeOver, cutPicture, hasTransparency, pictureBackdrop, pictureFromReference, shownOf } from '../src/picture-cut.js';
import { importPiece } from '../src/piece-import.js';
import { bled, drawnIn, frameOf, withoutBackdrop } from '../src/pixels.js';
import { BLANK_REFERENCES, pieceViews, placeIn, soundReferences } from '../src/references.js';
import { importViews, lotsOf } from '../src/view-import.js';
import { bakeModel, modelGlb, modelOfBody, readModel, type PictureSpec, type VoxelModelSpec } from '../src/models.js';

/** A picture of letters, a pixel each: r, g, b, w, k and a dot for clear. */
function picture(...rows: string[]): PixelPicture {
  const inks: Record<string, number[]> = { r: [200, 30, 30, 255], g: [30, 160, 40, 255], b: [30, 50, 220, 255], w: [230, 230, 230, 255], k: [0, 0, 0, 255], '.': [255, 0, 255, 0] };
  return { width: rows[0].length, height: rows.length, data: Uint8ClampedArray.from(rows.flatMap((row) => [...row].flatMap((ink) => inks[ink]))) };
}

const set: SurfaceSetSpec = { type: 'surface_set', id: 'set', surfaces: { red: { color: '#c81e1e' }, green: { color: '#1ea028' }, blue: { color: '#1e32dc' }, white: { color: '#e6e6e6' } } };
const pixel = ({ width, data }: PixelPicture, x: number, y: number) => [...data.slice(4 * (y * width + x), 4 * (y * width + x) + 4)];
const front = picture('.rr.', '.rr.', 'bbbb', 'b..b');
const side = picture('r..', 'r..', 'bbb', 'b.b');

describe('models of pictures', () => {
  it('fill what lies within all outlines, each view on its own side', () => {
    const { body } = importViews({ front: { picture: front }, side: { picture: side } }, 'chair', set, {}, { size: [4, 3, 4] });
    const { grid, marks } = body;
    expect(grid.size).toEqual([4, 4, 3]);
    const surface = (x: number, y: number, z: number) => marks[grid.get(x, y, z) - 1]?.surface ?? null;
    // The side is seen from the east, so its left is the south: the back of the chair is there.
    expect([surface(1, 3, 2), surface(1, 3, 0), surface(0, 3, 2)]).toEqual(['red', null, null]);
    expect([surface(0, 1, 0), surface(0, 0, 0), surface(0, 0, 1), surface(1, 0, 0)]).toEqual(['blue', 'blue', null, null]);
    expect(lotsOf(grid)).toHaveLength(1);
  });

  it('mirror a side that is drawn from the west', () => {
    const { body } = importViews({ front: { picture: front }, side: { picture: side, flip: true } }, 'chair', set, {}, { size: [4, 3, 4] });
    expect([body.grid.get(1, 3, 2), body.grid.get(1, 3, 0) > 0]).toEqual([0, true]);
  });

  it('leave out what only the back has cut away', () => {
    const cubes = (...back: string[]) => {
      const { body } = importViews({ front: { picture: picture('rrr', 'rrr') }, back: { picture: picture(...back) } }, 'a', set, {}, { size: [3, 2, 2] });
      return { grid: body.grid, count: body.grid.cells.filter(Boolean).length };
    };
    expect(cubes('bbb', 'bbb').count).toBe(12);
    expect(cubes('b.b', 'bbb').count).toBe(10);
    // The left of the back is the east.
    const { grid, count } = cubes('.bb', 'bbb');
    expect([count, grid.get(2, 1, 0), grid.get(2, 1, 1), grid.get(0, 1, 0) > 0]).toEqual([10, 0, 0, true]);
    expect(lotsOf(grid)).toHaveLength(1);
  });

  it('are round when they are turned', () => {
    const { body } = importViews({ front: { picture: picture('.gggg.', 'gggggg', 'gggggg') } }, 'bush', set, {}, { lathe: true, size: [6, 0, 3] });
    const { grid } = body;
    expect(grid.size).toEqual([6, 3, 6]);
    expect([grid.get(0, 0, 0), grid.get(0, 0, 3) > 0, grid.get(3, 0, 0) > 0]).toEqual([0, true, true]);
    for (let x = 0; x < 6; x += 1) for (let z = 0; z < 6; z += 1) expect(Boolean(grid.get(x, 0, z))).toBe(Boolean(grid.get(z, 0, x)));
  });

  it('are one body, unless loose cubes are asked for', () => {
    const apart = { front: { picture: picture('rrrr', '....', '....', 'bbbb') } };
    const tied = importViews(apart, 'lamp', set, {}, { size: [4, 2, 4] });
    expect(tied.bridged).toBe(2);
    expect(lotsOf(tied.body.grid)).toHaveLength(1);
    expect(lotsOf(importViews(apart, 'lamp', set, {}, { size: [4, 2, 4], loose: true }).body.grid)).toHaveLength(2);
  });

  it('do without a shadow, and with few surfaces', () => {
    const shaded = picture('.gg.', '.gg.', 'kkkk');
    expect(importViews({ front: { picture: shaded } }, 'a', set, {}, { size: [0, 1, 0], ignore: ['#000000'] }).views.front?.region).toEqual([1, 0, 2, 2]);
    expect(importViews({ front: { picture: front } }, 'a', set, {}, { size: [4, 1, 4], most: 1 }).body.marks).toHaveLength(1);
  });

  it('keep a sheet’s frame as the region of their reference', () => {
    const sheet = picture('.rr...bb', '.rr...bb');
    expect(importViews({ front: { picture: sheet, region: frameOf(sheet, 2, 2) } }, 'a', set, {}, { size: [2, 1, 2] }).views.front).toEqual({ region: [6, 0, 2, 2] });
  });
});

describe('pieces of pictures', () => {
  const banner = picture('kkkk', 'kbbk', 'kbwk', 'kkbk');

  it('stand out of the wall, or are cut into it', () => {
    const proud = importPiece(banner, set, {}, { resolution: 16, size: [2, 3], depth: 2, ignore: ['#000000'] });
    expect(proud.region).toEqual([1, 1, 2, 3]);
    expect(proud.piece.rows).toHaveLength(3);
    const legend = Object.values(proud.piece.legend).flat();
    expect(new Set(legend.map(({ surface }) => surface))).toEqual(new Set(['blue', 'white']));
    expect(legend.every(({ from, to }) => from === 0 && to === 2)).toBe(true);
    expect(proud.piece.rows[2][0]).toBe(' ');
    const cut = importPiece(banner, set, {}, { resolution: 16, size: [2, 3], depth: -2, ignore: ['#000000'] });
    expect(Object.values(cut.piece.legend)[0]).toEqual([{ from: -2, to: 0 }, { from: -3, to: -2, surface: 'blue' }]);
  });

  it('are as deep as a mask says', () => {
    const { piece } = importPiece(picture('bb'), set, {}, { resolution: 16, size: [2, 1], depth: 3, mask: picture('wk') });
    const depths = [...piece.rows[0]].map((mark) => Math.max(...piece.legend[mark].map(({ to }) => to)));
    expect(depths).toEqual([3, 0]);
  });

  it('show the picture itself in the middle of a cell, with nothing of what lay about it', () => {
    const { piece, texture } = importPiece(banner, set, {}, { resolution: 8, size: [2, 3], depth: 1, ignore: ['#000000'], texture: { surface: 'banner', asset: 'banner_picture', height: 2, cell: 1 } });
    expect(texture!.surface).toMatchObject({ texture: 'banner_picture', size: [1, 1] });
    expect(Object.values(piece.legend)).toEqual([[{ from: 0, to: 1, surface: 'banner' }]]);
    const canvas = texture!.picture;
    expect([canvas.width, canvas.height]).toEqual([8, 8]);
    // Its foot is two cubes up, and its left edge three in.
    expect([pixel(canvas, 3, 3), pixel(canvas, 4, 4)]).toEqual([[30, 50, 220, 255], [230, 230, 230, 255]]);
    for (let at = 0; at < 64; at += 1) expect(pixel(canvas, at % 8, Math.floor(at / 8))[2]).toBeGreaterThan(200);
  });

  it('refuse a texture that could not lie right', () => {
    const texture = { surface: 'a', asset: 'b', height: 0, cell: 1 };
    expect(() => importPiece(banner, set, {}, { resolution: 8, size: [3, 3], depth: 1, texture })).toThrow('--size');
  });

  const kit = '{"type": "voxel_kit", "id": "kit", "surfaces": "set", "pieces": {"old": {"rows": ["#"], "legend": {"#": []}}}, "styles": {}}\n';
  const surfaces = '[\n  {"type": "surface_set", "id": "set", "surfaces": {"stone": {}}}\n]\n';

  it('go into a kit with their surface, and what they are drawn after beside it', () => {
    const files = [{ path: 'a/kit.json', text: kit }, { path: 'a/set.json', text: surfaces }, { path: 'a/kit.voxelrefs', text: BLANK_REFERENCES }];
    let document = readKitDocument(files);
    const step = (now: typeof files) => (document = readKitDocument(now));
    step(putPiece(document, document.kits[0], 'banner', { rows: ['b'], legend: { b: [{ from: 0, to: 1, surface: 'banner' }] } }));
    step(putTexturedSurface(document, document.sets[0], 'banner', { texture: 'p' }, { type: 'asset', id: 'p', file: 'p.png' }));
    step(putPieceReferences(document, 'kit', 'banner', { views: { front: { image: 'b.png' } }, height: 4 }));
    expect(Object.keys(document.kits[0].spec.pieces)).toEqual(['old', 'banner']);
    expect(document.sets[0].spec.surfaces).toEqual({ stone: {}, banner: { texture: 'p' } });
    expect(document.textures.has('p')).toBe(true);
    expect(pieceReferences(document, 'kit', 'banner')).toEqual({ views: { front: { image: 'b.png' } }, height: 4 });
    expect(document.files[0].text).not.toContain('b.png');
    step(putPieceReferences(document, 'kit', 'banner', { views: {} }));
    expect(document.references!.pieces).toEqual({});
  });

  it('keep to files that may be written', () => {
    const document = readKitDocument([{ path: 'kit.json', text: kit }, { path: 'b/set.json', text: surfaces, readonly: true }]);
    expect(() => putTexturedSurface(document, document.sets[0], 'banner', {}, { id: 'p' })).toThrow('another folder');
  });
});

describe('references', () => {
  it('are read without what is not sound', () => {
    expect(soundReferences({ views: { front: { image: 'a.png', region: [1, 2, 3] }, side: { image: '' }, left: { image: 'b' }, back: { image: 'b.png', region: [0, 0, 4, 4], flip: true } }, opacity: 4, fit: 'aspect' })).toEqual({
      views: { front: { image: 'a.png' }, back: { image: 'b.png', region: [0, 0, 4, 4], flip: true } }, fit: 'aspect',
    });
    expect(soundReferences(undefined)).toEqual({ views: {} });
  });

  it('are stretched over a grid or stand on its lower edge', () => {
    expect(placeIn([10, 20], [10, 10], 'bounds')).toEqual([0, 0, 10, 20]);
    expect(placeIn([10, 20], [10, 10], 'aspect')).toEqual([0, 10, 10, 10]);
    expect(placeIn([10, 20], [10, 10], 'aspect', false)).toEqual([0, 5, 10, 10]);
  });
});

describe('proof sheets of pieces', () => {
  const seen = (...names: Parameters<typeof pieceViews>[0]) => {
    const { beside, usual } = pieceViews(names);
    return [beside.map(({ azimuthDeg, pitchDeg }) => [azimuthDeg, pitchDeg]), usual.map(({ caption }) => caption)];
  };

  it('look straight at each side that has a reference, and only there', () => {
    const others = ['From the right', 'Along the wall', 'From above'];
    expect(seen()).toEqual([[], ['Front', ...others]]);
    expect(seen('side')).toEqual([[[90, 0]], ['Front', ...others]]);
    expect(seen('front', 'side', 'back', 'top')).toEqual([[[0, 0], [90, 0], [180, 0], [0, 89]], others]);
  });
});

describe('pictures over some cubes', () => {
  const model = (pictures: Record<string, PictureSpec>): VoxelModelSpec => ({
    type: 'voxel_model', id: 'box', surfaces: 'set', cube: 0.125, size: [4, 1, 2], legend: { r: 'red', b: 'blue' }, layers: [{ rows: ['rrrr'] }, { rows: ['rbbr'] }], pictures,
  });
  const image = picture('rrggwwbb', 'rrggwwbb', 'kkkkkkkk', 'kkkkkkkk');

  it('take from a reference what lies over them, mirrored from behind', () => {
    const body = readModel(model({}));
    const spec: PictureSpec = { side: 'south', marks: ['b'] };
    const views = { front: { image: 'sheet.png' } };
    expect(pictureFromReference(body, spec, views, image)).toEqual({ ...spec, image: 'sheet.png', region: [2, 0, 4, 2] });
    const behind = pictureFromReference(body, { ...spec, side: 'north' }, views, image)!;
    expect(behind).toMatchObject({ region: [2, 0, 4, 2], flip: true });
    expect(pixel(shownOf(behind, image), 0, 0)).toEqual([230, 230, 230, 255]);
    expect(pictureFromReference(body, { ...spec, side: 'top' }, views, image)).toBeNull();
  });

  it('are in the mesh, and on no other cube', async () => {
    const body = readModel(model({ sign: { side: 'south', marks: ['b'], image: 'sheet.png' } }));
    const plain = bakeModel(body, set, {}, { texels: 2 });
    const shown = bakeModel(body, set, {}, { texels: 2, images: { sign: picture('gg', 'gg') } });
    const count = (baked: typeof plain) => {
      let green = 0;
      for (let at = 0; at < baked.atlas.rgb.length; at += 3) if (baked.atlas.rgb[at + 1] > 100 && baked.atlas.rgb[at] < 60) green += 1;
      return green;
    };
    expect(count(plain)).toBe(0);
    expect(count(shown)).toBeGreaterThanOrEqual(8); // two cubes of 2 by 2 texels
    const glb = await modelGlb(body, set, {}, { images: { sign: picture('gg', 'gg') } });
    expect(glb.bytes.byteLength).toBeGreaterThan(100);
  });

  it('keep their part and their mirror when a model is read and written', () => {
    const pictures: Record<string, PictureSpec> = { sign: { side: 'south', marks: ['b'], image: 'sheet.png', region: [2, 0, 4, 2], flip: true } };
    expect(modelOfBody(readModel(model(pictures)), 'set').pictures).toEqual(pictures);
  });

  it('composite transparent RGBA pictures over explicit hex or underlying surface/texture colour', () => {
    const sprite = picture('..', '.r');
    expect(hasTransparency(sprite)).toBe(true);

    // 1. Explicit hex background preserves opaque pixels bit-for-bit and fills transparent pixels opaque.
    const explicit = cutPicture({ side: 'south', marks: ['b'] }, sprite, { background: '#204060', opaque: true });
    expect(hasTransparency(explicit)).toBe(false);
    expect(pixel(explicit, 0, 0)).toEqual([32, 64, 96, 255]);
    expect(pixel(explicit, 1, 1)).toEqual([200, 30, 30, 255]);

    // 2. Auto-backdrop over untextured solid-colour voxel surface (mark 'b' -> blue #1e32dc).
    const spec: PictureSpec = { side: 'south', marks: ['b'], image: 'ankh.png' };
    const autoSolid = pictureBackdrop(model({ sign: spec }), spec, set, {})!;
    expect(autoSolid).not.toBeNull();
    const overBlue = cutPicture(spec, sprite, { background: autoSolid, opaque: true });
    expect(pixel(overBlue, 0, 0)).toEqual([30, 50, 220, 255]);
    expect(pixel(overBlue, 1, 1)).toEqual([200, 30, 30, 255]);

    // 3. Auto-backdrop over textured + tinted voxel surface uses average texture colour × tint.
    const texturedSet: SurfaceSetSpec = {
      type: 'surface_set',
      id: 'ts',
      surfaces: { tinted: { texture: 'grey', color: '#ff0000' } },
    };
    const texturedModel: VoxelModelSpec = {
      type: 'voxel_model', id: 'm', surfaces: 'ts', cube: 0.125, size: [2, 1, 1],
      legend: { t: 'tinted' }, layers: [{ rows: ['tt'] }],
    };
    const greyTex: PixelPicture = { width: 1, height: 1, data: Uint8ClampedArray.from([224, 224, 224, 255]) };
    const autoTex = pictureBackdrop(texturedModel, { side: 'south', marks: ['t'] }, texturedSet, { grey: greyTex })!;
    const overTex = cutPicture({ side: 'south', marks: ['t'] }, sprite, { background: autoTex, opaque: true });
    expect(pixel(overTex, 0, 0)).toEqual([224, 0, 0, 255]);

    // 4. Semi-transparent edge pixel blends cleanly in linear light and outputs alpha=255.
    const semi: PixelPicture = { width: 1, height: 1, data: Uint8ClampedArray.from([255, 255, 255, 128]) };
    const blended = compositeOver(semi, '#000000');
    expect(pixel(blended, 0, 0)[3]).toBe(255);
    expect(pixel(blended, 0, 0)[0]).toBeGreaterThan(150);
  });
});

describe('colours', () => {
  const dark: PixelPicture = { width: 1, height: 1, data: Uint8ClampedArray.from([40, 24, 14, 255]) };
  const pale: PixelPicture = { width: 1, height: 1, data: Uint8ClampedArray.from([224, 224, 224, 255]) };

  it('of a tint over a dark texture come out as mud, and over a pale one do not', () => {
    const tinted: SurfaceSetSpec = { type: 'surface_set', id: 's', surfaces: { gold: { texture: 'wood', color: '#f0c040' }, good: { texture: 'grey', color: '#f0c040' }, plain: { texture: 'wood' }, lit: { texture: 'wood', color: '#f0c040', glow: '#f0c040' }, dim: { texture: 'wood', color: '#403010' } } };
    expect(muddySurfaces(tinted, { wood: dark, grey: pale })).toEqual(['gold']);
    expect(effectiveColor({ color: '#ff0000' }, pale)).toBe('#e00000');
  });

  it('of a picture make surfaces whose tint makes up for the texture', () => {
    const found = samplePalette(picture('bbbb', 'bbrr', '....'), 2, { id: 'grey', picture: pale });
    expect(found.map(({ share }) => share)).toEqual([0.75, 0.25]);
    expect(found[0].surface).toMatchObject({ texture: 'grey' });
    expect(effectiveColor(found[1].surface, pale)).toBe('#c81e1e');
  });
});

describe('pixels', () => {
  it('are cleared from the outside, and bleed under what is clear', () => {
    const cleared = withoutBackdrop(picture('kkk', 'kwk', 'kkk'), ['#000']);
    expect(drawnIn(cleared)).toEqual([1, 1, 1, 1]);
    expect(pixel(withoutBackdrop(picture('www', 'wkw', 'www'), ['#000']), 1, 1)[3]).toBe(255);
    expect(pixel(bled(cleared), 0, 0)).toEqual([230, 230, 230, 0]);
  });
});
