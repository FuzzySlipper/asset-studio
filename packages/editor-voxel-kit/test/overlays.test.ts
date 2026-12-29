import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { BAYER_4X4, applyFoliageGrazingDissolve, bayer4x4Threshold, foliageGrazingFactor } from '../src/overlay-stage.js';
import { clipAt, frameRegion, overlayLayers, overlaysOf, prefabFileOf, soundOverlays, type OverlayMesh, type OverlaySprite, type PrefabFile } from '../src/overlays.js';

const art: PrefabFile = {
  definitions: [
    { folder: 'modules/art', spec: { type: 'prefab', id: 'quill', anchor: 'floor', offset: [0.1, 0, 0], scale: 2, sprite: 'quill_sheet' } },
    { folder: 'modules/art', spec: { type: 'asset', id: 'quill_sheet', media: 'sheet', file: 'prefabs/quill.png', frame_size: [37, 30], height: 0.13, anchor: [4, 29], lit: true } },
    { folder: 'modules/art', spec: { type: 'prefab', id: 'leaves', anchor: 'wall', mesh: 'prefabs/leaves.glb', materials: { foliage: { texture: 'atlas', alpha_mode: 'mask', foliage_lighting: true }, '*': { color: '#112233', glow: '#ff0000' } } } },
    { folder: 'modules/art', spec: { type: 'asset', id: 'atlas', media: 'image', file: 'atlas.png', sampling: 'linear' } },
    {
      folder: 'modules/art',
      spec: {
        type: 'prefab', id: 'torch', default_state: 'out', sprite: 'quill_sheet', fx: ['art:flames'], scale: 3,
        states: [{ id: 'out', fx: [] }, { id: 'lit', tint: '#ffcc00', animation: 'burn' }, { id: 'gone', hidden: true }],
      },
    },
    {
      folder: 'modules/art',
      spec: {
        type: 'fx', id: 'flames', particles: [{}],
        sprites: [
          { asset: 'fire', height: 0.25, offset: [0, 0.5, 0], billboard: 'spherical', tint: '#b4c8a680', blend: 'additive', emission_color: '#ff8800', emission_intensity: 2 },
          { asset: 'fire' },
          { asset: 'smoke' },
        ],
      },
    },
    { folder: 'modules/fire', spec: { type: 'asset', id: 'fire', media: 'sheet', file: 'fire.png', frame_size: [8, 8], animations: { flicker: { frames: [2, 3], fps: 10 } } } },
  ],
};

describe('overlays of a model', () => {
  it('put a prefab where the game does, in cells of its area', () => {
    const { layers, notes } = overlayLayers({ prefab: 'quill', file: 'x', offset: [-0.05, 0.3, 0.1], cell_size: 3, scale: 0.5 }, art);
    const quill = layers[0] as OverlaySprite;
    expect(notes).toEqual([]);
    expect(quill.at.map((edge) => Number(edge.toFixed(6)))).toEqual([0.15, 0.9, 0.3]);
    expect(quill.height).toBeCloseTo(0.13 * 3);
    // A sheet that does not say how it is drawn larger is nearest, and cut out.
    expect(quill).toMatchObject({ kind: 'sprite', image: 'modules/art/prefabs/quill.png', nearest: true, frame: [37, 30], anchor: [4, 29], billboard: 'cylindrical', blend: 'mask', cutoff: 0.5, clip: null });
  });

  it('stand to a model as they do where an area turns it', () => {
    const at = (turn: number) => (overlayLayers({ prefab: 'leaves', file: 'x', offset: [-0.05, 0, 0.1], turn }, art, 'wall').layers[0] as OverlayMesh);
    // Turned clockwise by the area, what is west there is south of the model.
    expect([0, 1, 2, 3].map((turn) => at(turn).at)).toEqual([[-0.05, 0, 0.1], [0.1, 0, 0.05], [0.05, 0, -0.1], [-0.1, 0, -0.05]]);
    expect(at(3).turnDeg).toBe(270);
  });

  it('have the materials of the prefab in place of those of its mesh', () => {
    const { layers } = overlayLayers({ prefab: 'leaves', file: 'x', facing: 'east', cell_size: 3 }, art);
    const leaves = layers[0] as OverlayMesh;
    expect(leaves).toMatchObject({ kind: 'mesh', file: 'modules/art/prefabs/leaves.glb', scale: 3, turnDeg: -90 });
    expect(leaves.at[1]).toBeCloseTo(0.45 * 3);
    expect(leaves.materials.foliage).toMatchObject({ texture: { image: 'modules/art/atlas.png', nearest: false }, alpha: 'mask', cutoff: 0.5, doubleSided: true, lift: 0.28, roughness: 0.9, foliageLighting: true });
    expect(leaves.materials['*']).toMatchObject({ texture: null, color: '#112233', glow: '#ff0000', doubleSided: false, lift: 0, alpha: 'opaque', foliageLighting: false });
    // What hangs on a wall has its origin there, and not at the floor of the cell.
    expect(overlayLayers({ prefab: 'leaves', file: 'x' }, art, 'wall').layers[0].at[1]).toBe(0);
  });

  it('show a prefab as it starts, or in a state', () => {
    const shown = (state?: string) => overlayLayers({ prefab: 'torch', file: 'x', ...(state && { state }) }, art);
    expect(shown().layers).toHaveLength(1);
    const { layers, notes } = shown('lit');
    expect(layers).toHaveLength(3);
    expect(layers[0]).toMatchObject({ tint: '#ffcc00' });
    // The scale of a prefab is not that of its effects.
    expect(layers[1]).toMatchObject({ at: [0, 0.5, 0], height: 0.25, billboard: 'spherical', blend: 'additive', tint: '#b4c8a680', glow: { color: '#ff8800', strength: 2 }, image: 'modules/fire/fire.png', clip: { frames: [2, 3], ms: [100, 100] } });
    expect(layers[2]).toMatchObject({ at: [0, 0, 0], height: 0.75, billboard: 'cylindrical', blend: 'alpha', tint: '#ffffff', glow: null });
    expect(notes).toEqual(['art:flames shows smoke, which is not found.', 'The particles of art:flames show in the game alone.']);
    expect(shown('gone')).toEqual({ layers: [], notes: ['torch is hidden while it is gone.'] });
    expect(shown('wet').notes[0]).toBe('torch has no state wet.');
  });

  it('are an effect alone, all of it as large as is said', () => {
    const { layers } = overlayLayers({ fx: 'flames', file: 'x', scale: 2, offset: [1, 0, 0] }, art);
    expect(layers[0]).toMatchObject({ at: [1, 1, 0], height: 0.5 });
  });

  it('have the effects of a prefab as large as is said, beside its own scale', () => {
    const { layers } = overlayLayers({ prefab: 'torch', file: 'x', state: 'lit', scale: 2, offset: [1, 0, 0] }, art);
    expect(layers.slice(1)).toEqual(overlayLayers({ fx: 'flames', file: 'x', scale: 2, offset: [1, 0, 0] }, art).layers);
    expect((layers[0] as OverlaySprite).height).toBeCloseTo(0.13 * 3 * 2);
  });

  it('are told of where their file has no prefabs left', async () => {
    const { layers, notes } = await overlaysOf([{ prefab: 'quill', file: 'moved.json' }, { prefab: 'quill', file: 'art.json' }], 'desk.json', async (path) => (path === 'art.json' ? art : { definitions: [] }));
    expect(layers).toHaveLength(1);
    expect(notes).toEqual(['There is no prefab quill.']);
  });

  it('keep their places in the list beside what is not sound', () => {
    expect(soundOverlays([{ prefab: 'a' }, { fx: 'b', file: 'f.json', offset: [1, 2], scale: -1, facing: 'up' }, 4])).toEqual([{ at: 1, spec: { fx: 'b', file: 'f.json', offset: [0, 0, 0] } }]);
    expect(soundOverlays({})).toEqual([]);
  });

  it('are read from the file they name, seen from that of the model', async () => {
    const asked: string[] = [];
    const { layers, notes } = await overlaysOf([{ prefab: 'quill', file: '../../art.json' }, { prefab: 'quill', file: 'gone.json' }], 'modules/art/source/props/desk.json', async (path) => (asked.push(path), path === 'modules/art/art.json' ? art : null));
    expect(asked).toEqual(['modules/art/art.json', 'modules/art/source/props/gone.json']);
    expect(layers).toHaveLength(1);
    expect(notes).toEqual(['gone.json, with quill, is not found.']);
  });

  it('find what they show in the files a page was given', () => {
    const files = [
      { path: 'https://host/a/desk.json', text: '[]' },
      { path: 'https://host/a/prefabs.json', text: JSON.stringify([{ type: 'prefab', id: 'quill', sprite: 'sheet' }]) },
      { path: 'https://host/a/assets.json', text: JSON.stringify({ type: 'asset', id: 'sheet', file: 'img/q.png', height: 1 }) },
    ];
    const file = prefabFileOf('https://host/a/prefabs.json', files)!;
    const { layers } = overlayLayers({ prefab: 'quill', file: 'prefabs.json' }, file);
    expect(new URL((layers[0] as OverlaySprite).image).href).toBe('https://host/a/img/q.png');
    expect(prefabFileOf('https://host/a/none.json', files)).toBeNull();
  });
});

describe('frames of overlays', () => {
  it('follow one another as the clip says', () => {
    const clip = { frames: [5, 6, 7], ms: [100, 50, 50], loop: true, loopFrom: 1 };
    expect(clipAt(clip, 0)).toEqual({ frame: 5, next: 100 });
    expect(clipAt(clip, 120)).toEqual({ frame: 6, next: 30 });
    expect(clipAt(clip, 210)).toEqual({ frame: 6, next: 40 });
    expect(clipAt(clip, 290)).toEqual({ frame: 7, next: 10 });
    expect(clipAt({ ...clip, loop: false }, 999)).toEqual({ frame: 7, next: Infinity });
  });

  it('are cut from the sheet row by row, and smooth ones clear of their neighbours', () => {
    expect(frameRegion(3, [8, 8], [16, 32], true)).toEqual([0.5, 0.25, 1, 0.5]);
    expect(frameRegion(0, [8, 8], [16, 8], false)).toEqual([0.5 / 16, 0, 7.5 / 16, 1]);
    expect(frameRegion(0, null, [16, 8], false)).toEqual([0, 0, 1, 1]);
  });
});

describe('foliage grazing-angle 4x4 Bayer dissolve', () => {
  it('covers all 16 ordered thresholds cleanly and wraps modulo 4', () => {
    expect(BAYER_4X4).toHaveLength(16);
    const seen = new Set<number>();
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        const t = bayer4x4Threshold(x, y);
        expect(t).toBeGreaterThan(0);
        expect(t).toBeLessThan(1);
        expect(bayer4x4Threshold(x + 4, y + 8)).toBe(t);
        seen.add(Math.round(t * 32));
      }
    }
    expect(seen.size).toBe(16);
  });

  it('dissolves edge-on grazing angles and preserves face-on leaf cards', () => {
    expect(foliageGrazingFactor(0)).toBe(0);
    expect(foliageGrazingFactor(0.08)).toBe(0);
    expect(foliageGrazingFactor(0.215)).toBeCloseTo(0.5, 3);
    expect(foliageGrazingFactor(0.35)).toBe(1);
    expect(foliageGrazingFactor(1)).toBe(1);
    expect(foliageGrazingFactor(-0.5)).toBe(1);
  });

  it('injects dFdx/dFdy and 4x4 Bayer dissolve into onBeforeCompile shader', () => {
    const material = new THREE.MeshStandardMaterial();
    const uniform = { value: 1 };
    applyFoliageGrazingDissolve(material, uniform);
    expect(material.customProgramCacheKey()).toBe('overlay-foliage-bayer');
    const shader = {
      uniforms: {} as Record<string, { value: number }>,
      fragmentShader: '#include <common>\nvoid main() {\n#include <alphatest_fragment>\n}',
      vertexShader: '',
    };
    material.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(shader.uniforms.uFoliageDissolve).toBe(uniform);
    expect(shader.fragmentShader).toContain('dFdx(vViewPosition)');
    expect(shader.fragmentShader).toContain('dFdy(vViewPosition)');
    expect(shader.fragmentShader).toContain('asVkBayer4x4(gl_FragCoord.xy)');
    expect(shader.fragmentShader).toContain('discard');
  });
});
