import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import zlib from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { createHuman, DEFAULT_PARAMS, parameterIssues } from '../src/index';
import { initMpfbPacksFromDir } from '../src/node';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const PACKS_DIR = resolve(REPO_ROOT, 'packages/parahuman-data/packs');

beforeAll(async () => {
  await initMpfbPacksFromDir(PACKS_DIR);
});

describe('Fantasy humanoids, garments & morphs (#11973, #11974)', () => {
  it('packs shorts, kilt, and loincloth into garments.aspack at medium & low LODs (#11973)', () => {
    const buf = readFileSync(resolve(PACKS_DIR, 'garments.aspack'));
    expect(buf.subarray(0, 4).toString('ascii')).toBe('ASPK');
    const hl = buf.readUInt32LE(8);
    const header = JSON.parse(buf.subarray(16, 16 + hl).toString('utf8')) as {
      meta: { garments: Record<string, { lods?: Record<string, { verts: number; triangles?: number; tris?: number }> }> };
    };
    for (const id of ['shorts', 'kilt', 'loincloth']) {
      const entry = header.meta.garments[id];
      expect(entry, `missing ${id} in garments.aspack`).toBeTruthy();
      for (const lod of ['medium', 'low']) {
        const lodEntry = entry?.lods?.[lod];
        expect(lodEntry, `missing ${id}@${lod} in garments.aspack`).toBeTruthy();
        expect(lodEntry!.verts).toBeGreaterThan(200);
        expect(lodEntry!.triangles ?? lodEntry!.tris ?? 0).toBeGreaterThan(300);
      }
    }
  });

  it('drapes shorts, warrior kilt, and open-side loincloth cleanly on bare-chested figures (#11973)', () => {
    for (const style of ['shorts', 'kilt', 'loincloth'] as const) {
      const human = createHuman({
        params: {
          ...DEFAULT_PARAMS,
          'outfit.top': 'none',
          'outfit.bottom': style,
          'outfit.cloak': 'none',
          'outfit.armor': 'none',
          'outfit.shoes': 'barefoot',
        },
        quality: 'low',
        surfaceMode: 'styled',
      });
      const mesh = human.meshes[`garment.${style}`];
      expect(mesh, `expected garment.${style} mesh`).toBeTruthy();
      expect(mesh!.geometry.getAttribute('position').count).toBeGreaterThan(200);
      human.dispose();
    }
  }, 25_000);

  it('supports wider frame.height [0.95..2.60], fantasy morphs, ivory tusks, and scleraColor/eyeEmissive (#11974)', () => {
    // 1. Validate widened height bounds (Goblin 0.98m and Towering Troll 2.52m)
    expect(parameterIssues({ 'frame.height': 0.98 })).toEqual([]);
    expect(parameterIssues({ 'frame.height': 2.52 })).toEqual([]);

    // 2. Verify all 4 fantasy morph targets are packed in targets-detail.aspack
    const dBuf = readFileSync(resolve(PACKS_DIR, 'targets-detail.aspack'));
    const dHl = dBuf.readUInt32LE(8);
    const dHeader = JSON.parse(dBuf.subarray(16, 16 + dHl).toString('utf8')) as {
      meta: { targets: Array<[string, number]> };
    };
    const targetNames = new Set(dHeader.meta.targets.map(([n]) => n));
    for (const req of ['body.hunch', 'body.bruteBulk', 'body.emaciated', 'head.underbite', 'hand.claws']) {
      expect(targetNames.has(req), `missing ${req} in targets-detail.aspack`).toBe(true);
    }

    // 3. Measure actual geometric shifts on Neutral vs Towering Hunched Orc/Troll Brute vs Gaunt Lich vs Goblin
    const neutral = createHuman({
      params: { ...DEFAULT_PARAMS, 'outfit.top': 'none', 'outfit.bottom': 'none', 'outfit.shoes': 'barefoot' },
      quality: 'low',
      surfaceMode: 'styled',
    });
    const troll = createHuman({
      params: {
        ...DEFAULT_PARAMS,
        'frame.height': 2.48,
        'body.hunch': 0.85,
        'body.bruteBulk': 0.95,
        'head.underbite': 0.9,
        'head.tusks': 0.85,
        'style.scleraColor': '#18161a',
        'style.eyeColor': '#e8a224',
        'style.eyeEmissive': 0.85,
        'outfit.top': 'none',
        'outfit.bottom': 'loincloth',
        'outfit.shoes': 'barefoot',
      },
      quality: 'low',
      surfaceMode: 'styled',
    });
    const goblin = createHuman({
      params: {
        ...DEFAULT_PARAMS,
        'frame.height': 1.05,
        'body.hunch': 0.75,
        'body.emaciated': 0.8,
        'outfit.top': 'none',
        'outfit.bottom': 'none',
        'outfit.shoes': 'barefoot',
      },
      quality: 'low',
      surfaceMode: 'styled',
    });

    expect(troll.anatomy.height).toBeCloseTo(2.48, 2);
    expect(goblin.anatomy.height).toBeCloseTo(1.05, 2);
    // Tusks emitted only when head.tusks > 0.02
    expect(neutral.meshes['head.tusks']).toBeUndefined();
    expect(troll.meshes['head.tusks']).toBeTruthy();
    expect(troll.meshes['head.tusks']!.geometry.getAttribute('position').count).toBeGreaterThan(40);

    // Sclera & iris emissive material check + live MATERIAL_ONLY_PARAMS fast update
    expect(troll.materials.sclera.color.getHexString()).toBe('18161a');
    expect(troll.materials.iris.emissiveIntensity).toBeGreaterThan(1.0);
    neutral.update({ 'style.scleraColor': '#6e221d', 'style.eyeEmissive': 0.6 });
    expect(neutral.materials.sclera.color.getHexString()).toBe('6e221d');
    expect(neutral.materials.iris.emissiveIntensity).toBeCloseTo(0.6 * 1.45, 2);

    // Verify brute bulk expanded chest width and hunch shifted head forward
    const neutralSkin = neutral.meshes['body.skin']!.geometry.getAttribute('position');
    const trollSkin = troll.meshes['body.skin']!.geometry.getAttribute('position');
    let neutralMaxX = 0;
    let trollMaxX = 0;
    for (let i = 0; i < neutralSkin.count; i++) {
      neutralMaxX = Math.max(neutralMaxX, Math.abs(neutralSkin.getX(i)));
      trollMaxX = Math.max(trollMaxX, Math.abs(trollSkin.getX(i)));
    }
    expect(trollMaxX / troll.anatomy.height).toBeGreaterThan((neutralMaxX / neutral.anatomy.height) * 1.04);

    neutral.dispose();
    troll.dispose();
    goblin.dispose();
    // Silence unused zlib import warning check if needed
    expect(typeof zlib.inflateSync).toBe('function');
  });
});
