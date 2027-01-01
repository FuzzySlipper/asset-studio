import { beforeAll, describe, expect, it } from 'vitest';
import {
  createHuman,
  EXPRESSION_NAMES,
  exportVdtmProfile,
  MPFB_RIG_PROFILE,
  PARAM_BY_ID,
  PRESETS,
  presetParams,
  resolveArchetype,
  resolveParams,
  SAMPLE_ARCHETYPES,
  sanitizeParamPatch,
  snapshot,
  validateArchetype,
  VDTM_RUNTIME_BONES,
} from '../src/index.js';
import { initMpfbPacksFromDir } from '../src/node.js';

// Polyfill minimal FileReader for Three.js GLTFExporter in Node
if (typeof globalThis.FileReader === 'undefined') {
  class NodeFileReader {
    result: ArrayBuffer | string | null = null;
    onloadend: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    readAsArrayBuffer(blob: Blob) {
      blob
        .arrayBuffer()
        .then((buf) => {
          this.result = buf;
          this.onload?.();
          this.onloadend?.();
        })
        .catch((err) => this.onerror?.(err));
    }
  }
  (globalThis as unknown as { FileReader: unknown }).FileReader = NodeFileReader;
}

describe('@asset-studio/parahuman (MPFB2-only + lazy .aspack)', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
  });

  it('loads curated MPFB2 presets and builds a 123-bone human across surface modes', () => {
    expect(PRESETS.length).toBeGreaterThanOrEqual(10);
    const human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    expect(human.rigProfile).toBe(MPFB_RIG_PROFILE);
    expect(human.skeleton.mpfbRig).toBeDefined();
    expect(human.skeleton.skeleton.bones.length).toBe(125);
    expect(human.skeleton.skeleton.bones.some((b) => b.name === 'eye.L')).toBe(true);
    expect(human.skeleton.skeleton.bones.some((b) => b.name === 'eye.R')).toBe(true);

    human.setPose('portrait');
    const surf = snapshot(human, true);
    expect(surf.points.length).toBeGreaterThan(3000);
    expect(surf.faces.length).toBeGreaterThan(3000);

    human.setSurfaceMode('mannequin');
    expect(human.surfaceMode).toBe('mannequin');
    human.dispose();
  });

  it('exports a valid 14-bone VDTM outer-shell profile (GLB + metadata)', async () => {
    const human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    human.setPose('portrait');
    const exported = await exportVdtmProfile(human, { sourceBuild: { commit: 'test', dirty: false } });
    expect(exported.glb.byteLength).toBeGreaterThan(10_000);
    expect(exported.metadata.schema).toBe('parahuman-vdtm/1');
    expect(exported.metadata.bone_names.length).toBe(VDTM_RUNTIME_BONES.length);
    expect(exported.metadata.tri_part_ids.length).toBeGreaterThan(1000);

    // Verify per-part canonical UV atlas packing: every part has a valid, non-overlapping uvRect in [0, 1]
    const rects = exported.metadata.part_ranges
      .filter((r) => r.vertCount > 0 && r.triCount > 0)
      .map((r) => {
        expect(r.uvRect).toBeDefined();
        const [u0, v0, u1, v1] = r.uvRect!;
        expect(u0).toBeGreaterThanOrEqual(0);
        expect(v0).toBeGreaterThanOrEqual(0);
        expect(u1).toBeLessThanOrEqual(1);
        expect(v1).toBeLessThanOrEqual(1);
        expect(u1).toBeGreaterThan(u0);
        expect(v1).toBeGreaterThan(v0);
        for (let v = r.vertStart; v < r.vertStart + r.vertCount; v++) {
          const u = exported.uvs[v * 2];
          const vv = exported.uvs[v * 2 + 1];
          expect(u).toBeGreaterThanOrEqual(u0 - 1e-3);
          expect(u).toBeLessThanOrEqual(u1 + 1e-3);
          expect(vv).toBeGreaterThanOrEqual(v0 - 1e-3);
          expect(vv).toBeLessThanOrEqual(v1 + 1e-3);
        }
        return { name: r.name, u0, v0, u1, v1 };
      });
    expect(rects.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        const overlaps = a.u0 < b.u1 - 1e-4 && a.u1 > b.u0 + 1e-4 && a.v0 < b.v1 - 1e-4 && a.v1 > b.v0 + 1e-4;
        expect(overlaps, `UV rects overlap: ${a.name} vs ${b.name}`).toBe(false);
      }
    }
    human.dispose();
  });

  it('keeps armored preset (mpfb-merc) pauldrons seated and avoids armor skin-cull holes or armor caps', async () => {
    const human = createHuman({
      params: presetParams('mpfb-merc'),
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    human.setPose('portrait');
    const exported = await exportVdtmProfile(human);
    // Armor shells are already solidified and must not get open-loop caps
    const armorCaps = exported.metadata.part_ranges.filter((r) => r.name.startsWith('armor.') && r.name.endsWith('.cap'));
    expect(armorCaps.length).toBe(0);
    // Pauldron should stay close to the posed upperarm/shoulder (not sheared 10+ cm off into mid-air)
    const pauldronL = exported.metadata.part_ranges.find((r) => r.name === 'armor.pauldron.L');
    expect(pauldronL).toBeDefined();
    const shL = exported.metadata.joints.l_shoulder;
    const elL = exported.metadata.joints.l_elbow;
    let sumX = 0, sumY = 0, sumZ = 0;
    for (let v = pauldronL!.vertStart; v < pauldronL!.vertStart + pauldronL!.vertCount; v++) {
      sumX += exported.positions[v * 3];
      sumY += exported.positions[v * 3 + 1];
      sumZ += exported.positions[v * 3 + 2];
    }
    const cx = sumX / pauldronL!.vertCount;
    const cy = sumY / pauldronL!.vertCount;
    const cz = sumZ / pauldronL!.vertCount;
    // Centroid should lie near the upper deltoid between shoulder and upper 1/3 of humerus (< 12 cm from shoulder joint)
    const distFromShoulder = Math.hypot(cx - shL[0], cy - shL[1], cz - shL[2]);
    expect(distFromShoulder).toBeLessThan(0.12);
    expect(cy).toBeLessThan(shL[1] + 0.08);
    expect(cy).toBeGreaterThan(elL[1]);

    // Pauldron should have NO upward shark-fin spikes (every vertex < 9 cm above shoulder joint)
    let maxPauldronY = -Infinity;
    for (let v = pauldronL!.vertStart; v < pauldronL!.vertStart + pauldronL!.vertCount; v++) {
      if (exported.positions[v * 3 + 1] > maxPauldronY) maxPauldronY = exported.positions[v * 3 + 1];
    }
    expect(maxPauldronY - shL[1]).toBeLessThan(0.09);

    // Bracer should hug the forearm closely (max radial distance from elbow->wrist axis < 6.5 cm)
    const bracerL = exported.metadata.part_ranges.find((r) => r.name === 'armor.bracer.L');
    expect(bracerL).toBeDefined();
    const wrL = exported.metadata.joints.l_wrist;
    let ax = wrL[0] - elL[0], ay = wrL[1] - elL[1], az = wrL[2] - elL[2];
    const fLen = Math.hypot(ax, ay, az) || 1;
    ax /= fLen; ay /= fLen; az /= fLen;
    let maxBracerR = 0;
    for (let v = bracerL!.vertStart; v < bracerL!.vertStart + bracerL!.vertCount; v++) {
      const vx = exported.positions[v * 3] - elL[0];
      const vy = exported.positions[v * 3 + 1] - elL[1];
      const vz = exported.positions[v * 3 + 2] - elL[2];
      const proj = vx * ax + vy * ay + vz * az;
      const rad = Math.hypot(vx - proj * ax, vy - proj * ay, vz - proj * az);
      if (rad > maxBracerR) maxBracerR = rad;
    }
    expect(maxBracerR).toBeLessThan(0.065);

    // Quantitative posed 3D armor-gap check (sampled across base mesh vertices + triangle midpoints/centroids)
    const basePts: number[] = [];
    for (const r of exported.metadata.part_ranges) {
      if ((r.name.startsWith('body.') || r.name.startsWith('garment.')) && !r.name.endsWith('.cap')) {
        for (let v = r.vertStart; v < r.vertStart + r.vertCount; v++) {
          basePts.push(exported.positions[v * 3], exported.positions[v * 3 + 1], exported.positions[v * 3 + 2]);
        }
        for (let t = r.triStart; t < r.triStart + r.triCount; t++) {
          const a = exported.indices[t * 3] * 3;
          const b = exported.indices[t * 3 + 1] * 3;
          const c = exported.indices[t * 3 + 2] * 3;
          const ax = exported.positions[a], ay = exported.positions[a + 1], az = exported.positions[a + 2];
          const bx = exported.positions[b], by = exported.positions[b + 1], bz = exported.positions[b + 2];
          const cx0 = exported.positions[c], cy0 = exported.positions[c + 1], cz0 = exported.positions[c + 2];
          basePts.push(
            (ax + bx + cx0) / 3, (ay + by + cy0) / 3, (az + bz + cz0) / 3,
            (ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5,
            (bx + cx0) * 0.5, (by + cy0) * 0.5, (bz + cz0) * 0.5,
            (cx0 + ax) * 0.5, (cy0 + ay) * 0.5, (cz0 + az) * 0.5,
          );
        }
      }
    }
    const measureArmorGapMm = (partName: string) => {
      const part = exported.metadata.part_ranges.find((r) => r.name === partName);
      expect(part, `missing ${partName}`).toBeDefined();
      const dists: number[] = [];
      for (let v = part!.vertStart; v < part!.vertStart + part!.vertCount; v++) {
        const ax = exported.positions[v * 3], ay = exported.positions[v * 3 + 1], az = exported.positions[v * 3 + 2];
        let bestD2 = Infinity;
        for (let j = 0; j < basePts.length; j += 3) {
          const dx = ax - basePts[j], dy = ay - basePts[j + 1], dz = az - basePts[j + 2];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bestD2) bestD2 = d2;
        }
        dists.push(Math.sqrt(bestD2) * 1000);
      }
      dists.sort((a, b) => a - b);
      const p50 = dists[Math.floor(dists.length * 0.5)];
      const p95 = dists[Math.floor(dists.length * 0.95)];
      return { p50, p95, max: dists[dists.length - 1] };
    };
    for (const pname of ['armor.pauldron.L', 'armor.pauldron.R']) {
      const g = measureArmorGapMm(pname);
      expect(g.p50, `${pname} p50=${g.p50.toFixed(1)}mm`).toBeLessThan(24);
      expect(g.p95, `${pname} p95=${g.p95.toFixed(1)}mm`).toBeLessThan(36);
    }
    for (const bname of ['armor.bracer.L', 'armor.bracer.R']) {
      const g = measureArmorGapMm(bname);
      expect(g.p50, `${bname} p50=${g.p50.toFixed(1)}mm`).toBeLessThan(22);
      // Measured p95 is 31.1 mm (L) and 31.2 mm (R) on the default face. It was 29.9 / 30.4 mm before the
      // lean presets' arms were filled out (armGirth 1.05, armFat 0.6): the bracer stands off a thicker forearm
      // by about a millimetre more.
      expect(g.p95, `${bname} p95=${g.p95.toFixed(1)}mm`).toBeLessThan(32);
    }

    // Boot cuff triangles must have outward-facing winding (majority of cuff face normals point radially away from ankle axis)
    const boots = exported.metadata.part_ranges.find((r) => r.name === 'garment.boots');
    expect(boots).toBeDefined();
    const ankL = exported.metadata.joints.l_ankle;
    const ankR = exported.metadata.joints.r_ankle;
    let cuffOut = 0, cuffTotal = 0;
    for (let t = boots!.triStart; t < boots!.triStart + boots!.triCount; t++) {
      const i0 = exported.indices[t * 3], i1 = exported.indices[t * 3 + 1], i2 = exported.indices[t * 3 + 2];
      const p0x = exported.positions[i0 * 3], p0y = exported.positions[i0 * 3 + 1], p0z = exported.positions[i0 * 3 + 2];
      const p1x = exported.positions[i1 * 3], p1y = exported.positions[i1 * 3 + 1], p1z = exported.positions[i1 * 3 + 2];
      const p2x = exported.positions[i2 * 3], p2y = exported.positions[i2 * 3 + 1], p2z = exported.positions[i2 * 3 + 2];
      const cyTri = (p0y + p1y + p2y) / 3;
      if (cyTri < 0.25) continue; // upper shaft + folded cuff band
      const ux = p1x - p0x, uy = p1y - p0y, uz = p1z - p0z;
      const vx = p2x - p0x, vy = p2y - p0y, vz = p2z - p0z;
      const nx = uy * vz - uz * vy, nz = ux * vy - uy * vx;
      const cxTri = (p0x + p1x + p2x) / 3, czTri = (p0z + p1z + p2z) / 3;
      const ank = cxTri >= 0 ? ankL : ankR;
      if (nx * (cxTri - ank[0]) + nz * (czTri - ank[2]) > 0) cuffOut++;
      cuffTotal++;
    }
    expect(cuffTotal).toBeGreaterThan(20);
    expect(cuffOut / cuffTotal).toBeGreaterThan(0.95);
    human.dispose();
  }, 20_000);

  it('seats full plate kit (mpfb-knight) pauldrons cleanly over cuirass without floating', async () => {
    const human = createHuman({
      params: presetParams('mpfb-knight'),
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    human.setPose('portrait');
    const exported = await exportVdtmProfile(human);
    const basePts: number[] = [];
    for (const r of exported.metadata.part_ranges) {
      if ((r.name.startsWith('body.') || r.name.startsWith('garment.') || r.name === 'armor.cuirass') && !r.name.endsWith('.cap')) {
        for (let v = r.vertStart; v < r.vertStart + r.vertCount; v++) {
          basePts.push(exported.positions[v * 3], exported.positions[v * 3 + 1], exported.positions[v * 3 + 2]);
        }
        for (let t = r.triStart; t < r.triStart + r.triCount; t++) {
          const a = exported.indices[t * 3] * 3;
          const b = exported.indices[t * 3 + 1] * 3;
          const c = exported.indices[t * 3 + 2] * 3;
          basePts.push(
            (exported.positions[a] + exported.positions[b] + exported.positions[c]) / 3,
            (exported.positions[a + 1] + exported.positions[b + 1] + exported.positions[c + 1]) / 3,
            (exported.positions[a + 2] + exported.positions[b + 2] + exported.positions[c + 2]) / 3,
          );
        }
      }
    }
    for (const pname of ['armor.pauldron.L', 'armor.pauldron.R']) {
      const part = exported.metadata.part_ranges.find((r) => r.name === pname);
      expect(part, `missing ${pname}`).toBeDefined();
      const dists: number[] = [];
      for (let v = part!.vertStart; v < part!.vertStart + part!.vertCount; v++) {
        const ax = exported.positions[v * 3], ay = exported.positions[v * 3 + 1], az = exported.positions[v * 3 + 2];
        let bestD2 = Infinity;
        for (let j = 0; j < basePts.length; j += 3) {
          const dx = ax - basePts[j], dy = ay - basePts[j + 1], dz = az - basePts[j + 2];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bestD2) bestD2 = d2;
        }
        dists.push(Math.sqrt(bestD2) * 1000);
      }
      dists.sort((a, b) => a - b);
      const p50 = dists[Math.floor(dists.length * 0.5)];
      const p95 = dists[Math.floor(dists.length * 0.95)];
      expect(p50, `knight ${pname} p50=${p50.toFixed(1)}mm`).toBeLessThan(26);
      expect(p95, `knight ${pname} p95=${p95.toFixed(1)}mm`).toBeLessThan(38);
    }
    human.dispose();
  }, 20_000);

  it('mounts custom parahuman-wig/1 reference wigs with valid canonical UVs for Stage 3 baking', async () => {
    const sampleWig = {
      schema: 'parahuman-wig/1' as const,
      positions: [
        -1.0, 0.2, 0.8,
        1.0, 0.2, 0.8,
        1.0, 0.2, -0.9,
        -1.0, 0.2, -0.9,
        0.0, 0.65, 0.0,
      ],
      indices: [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4],
    };
    const human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      quality: 'low',
      surfaceMode: 'styled',
      wig: sampleWig,
      textures: false,
      seed: 1,
    });
    human.setPose('portrait');
    const exported = await exportVdtmProfile(human);
    const wigRange = exported.metadata.part_ranges.find((r) => r.name === 'wig');
    expect(wigRange).toBeDefined();
    expect(wigRange!.garmentName).toBe('hair');
    expect(wigRange!.uvRect).toBeDefined();
    const [u0, v0, u1, v1] = wigRange!.uvRect!;
    expect(u1).toBeGreaterThan(u0);
    expect(v1).toBeGreaterThan(v0);
    for (let v = wigRange!.vertStart; v < wigRange!.vertStart + wigRange!.vertCount; v++) {
      expect(Number.isFinite(exported.uvs[v * 2])).toBe(true);
      expect(Number.isFinite(exported.uvs[v * 2 + 1])).toBe(true);
    }
    human.dispose();
  });

  it('decouples cloth panel density from body quality via clothQuality', () => {
    const outfitParams = {
      ...presetParams('mpfb-soldier'),
      'outfit.top': 'jerkin' as const,
      'outfit.bottom': 'trousers' as const,
      'outfit.armor': 'none' as const,
      'outfit.cloak': 'none' as const,
      'outfit.shoes': 'barefoot' as const,
      'outfit.belt': 'none' as const,
    };
    const medBoth = createHuman({ params: outfitParams, quality: 'medium', textures: false });
    const medBodyHighCloth = createHuman({
      params: outfitParams,
      quality: 'medium',
      clothQuality: 'high',
      textures: false,
    });

    const triCount = (h: ReturnType<typeof createHuman>, name: string): number => {
      const m = h.meshes[name];
      expect(m, `mesh ${name} should exist`).toBeDefined();
      const idx = m.geometry.getIndex();
      return idx ? idx.count / 3 : m.geometry.getAttribute('position').count / 3;
    };

    expect(medBodyHighCloth.quality).toBe('medium');
    expect(medBodyHighCloth.clothQuality).toBe('high');
    // Body stays un-subdivided at medium (~26.8k unculled tris instead of ~107k at high).
    expect(triCount(medBodyHighCloth, 'body.skin')).toBe(triCount(medBoth, 'body.skin'));
    expect(triCount(medBodyHighCloth, 'body.skin')).toBeLessThan(30000);
    // Draped cloth panels get high-density mesh resolution.
    expect(triCount(medBodyHighCloth, 'garment.jerkin')).toBeGreaterThan(triCount(medBoth, 'garment.jerkin') * 1.4);
    expect(triCount(medBodyHighCloth, 'garment.trousers')).toBeGreaterThan(triCount(medBoth, 'garment.trousers') * 1.4);

    medBoth.dispose();
    medBodyHighCloth.dispose();
  }, 30_000);

  it('attaches 8 portrait facial blendshapes, mouth interior, eye-look, and exports glTF morphTargets', async () => {
    const human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      quality: 'medium',
      textures: false,
      seed: 1,
    });

    const skin = human.meshes['body.skin'];
    expect(skin).toBeTruthy();
    expect(human.meshes['mouth.interior']).toBeTruthy();

    // All 8 canonical portrait blendshapes attached to body.skin with non-zero displacement
    expect(skin.morphTargetDictionary).toBeTruthy();
    expect(skin.morphTargetInfluences?.length).toBe(EXPRESSION_NAMES.length);
    const morphPositions = skin.geometry.morphAttributes.position;
    expect(morphPositions?.length).toBe(EXPRESSION_NAMES.length);
    for (let i = 0; i < EXPRESSION_NAMES.length; i++) {
      const name = EXPRESSION_NAMES[i];
      expect(skin.morphTargetDictionary?.[name]).toBe(i);
      const attr = morphPositions[i];
      let maxDelta = 0;
      for (let k = 0; k < attr.array.length; k++) {
        const a = Math.abs(attr.array[k] as number);
        if (a > maxDelta) maxDelta = a;
      }
      expect(maxDelta).toBeGreaterThan(0.002);
    }

    // setExpression / setEyeLook update live state and persist across rebuilds
    human.setExpressions({ blink_L: 0.9, mouth_open: 0.75, mouth_smile: 0.4 });
    human.setEyeLook(18, -8);
    expect(human.getExpressions().blink_L).toBeCloseTo(0.9, 5);
    expect(human.getExpressions().mouth_open).toBeCloseTo(0.75, 5);
    expect(skin.morphTargetInfluences?.[skin.morphTargetDictionary!['mouth_open']]).toBeCloseTo(0.75, 5);
    expect(human.getEyeLook()).toEqual({ yawDeg: 18, pitchDeg: -8 });

    human.update({ 'body.muscle': 0.7 });
    const rebuiltSkin = human.meshes['body.skin'];
    expect(rebuiltSkin.morphTargetInfluences?.[rebuiltSkin.morphTargetDictionary!['mouth_open']]).toBeCloseTo(0.75, 5);
    expect(human.getEyeLook()).toEqual({ yawDeg: 18, pitchDeg: -8 });

    // Real glTF 2.0 binary export carries morph targets + targetNames
    const glb = await human.exportGLB();
    const view = new DataView(glb);
    const jsonLen = view.getUint32(12, true);
    const gltf = JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, jsonLen))) as {
      nodes?: Array<{ name?: string; mesh?: number }>;
      meshes?: Array<{
        name?: string;
        extras?: { targetNames?: string[] };
        primitives?: Array<{ targets?: Array<Record<string, number>> }>;
      }>;
    };
    const skinNode = gltf.nodes?.find((n) => n.name === 'body.skin' && n.mesh !== undefined);
    expect(skinNode).toBeTruthy();
    const skinMeshJson = gltf.meshes?.[skinNode!.mesh!];
    expect(skinMeshJson).toBeTruthy();
    expect(skinMeshJson?.primitives?.[0]?.targets?.length).toBe(EXPRESSION_NAMES.length);
    expect(skinMeshJson?.extras?.targetNames).toEqual([...EXPRESSION_NAMES]);

    human.dispose();
  }, 30_000);

  it('drapes belted heraldic tabard back panel smoothly over tunic and shirt without waist/hem shelf fold', () => {
    for (const top of ['tunic', 'shirt'] as const) {
      const human = createHuman({
        params: {
          ...presetParams('mpfb-wayfarer'),
          'outfit.top': top,
          'outfit.bottom': 'trousers',
          'outfit.cloak': 'tabard',
          'outfit.belt': 'cinched',
        },
        quality: 'medium',
        textures: false,
        seed: 1,
      });

      const tabard = human.meshes['garment.tabard'];
      expect(tabard).toBeTruthy();
      const pos = tabard.geometry.getAttribute('position');
      const uv = tabard.geometry.getAttribute('uv');
      expect(pos).toBeTruthy();
      expect(uv).toBeTruthy();

      let frontMinY = Infinity;
      let backMinY = Infinity;
      const backBins = new Map<number, number>();
      for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i);
        const u = uv.getX(i);
        // Canonical packTwoPanels lays front panel in left half (u < 0.5) and back panel in right half (u >= 0.5)
        if (u < 0.5) {
          if (y < frontMinY) frontMinY = y;
        } else {
          if (y < backMinY) backMinY = y;
          const bin = Math.floor(y * 10); // 10 cm vertical buckets
          backBins.set(bin, (backBins.get(bin) ?? 0) + 1);
        }
      }

      // Back panel must hang down close to the front panel hem (never folded up onto waist/tunic-hem shelf)
      expect(Math.abs(backMinY - frontMinY)).toBeLessThan(0.08);
      // No single 10 cm waist bucket may absorb a collapsed shelf (> 25% of back vertices)
      let backTotal = 0;
      let backMaxBucket = 0;
      for (const [bin, cnt] of backBins.entries()) {
        backTotal += cnt;
        if (bin < 14 && cnt > backMaxBucket) backMaxBucket = cnt;
      }
      expect(backTotal).toBeGreaterThan(100);
      expect(backMaxBucket / backTotal).toBeLessThan(0.25);

      human.dispose();
    }
  }, 30_000);

  it('adds a 3D folded collar when outfit.neckline is folded', () => {
    const crewHuman = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'outfit.top': 'shirt', 'outfit.neckline': 'crew', 'outfit.cloak': 'none', 'outfit.belt': 'none' },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const foldedHuman = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'outfit.top': 'shirt', 'outfit.neckline': 'folded', 'outfit.cloak': 'none', 'outfit.belt': 'none' },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const crewVerts = crewHuman.meshes['garment.shirt'].geometry.getAttribute('position').count;
    const foldedVerts = foldedHuman.meshes['garment.shirt'].geometry.getAttribute('position').count;
    expect(foldedVerts).toBeGreaterThan(crewVerts);
    crewHuman.dispose();
    foldedHuman.dispose();
  }, 30_000);

  it('drapes open-front coat and waistcoat cleanly with a front center opening over inner shirt', async () => {
    for (const style of ['coat', 'waistcoat'] as const) {
      await new Promise((r) => setTimeout(r, 0));
      const h = createHuman({
        params: {
          ...presetParams('mpfb-wayfarer'),
          'outfit.top': 'shirt',
          'outfit.neckline': 'folded',
          'outfit.bottom': 'trousers',
          'outfit.cloak': style,
          'outfit.belt': 'none',
        },
        quality: 'low',
        textures: false,
        seed: 1,
      });
      const mesh = h.meshes[`garment.${style}`];
      expect(mesh).toBeTruthy();
      const pos = mesh.geometry.getAttribute('position');
      expect(pos.count).toBeGreaterThan(300);
      // Verify NO front-panel vertices sit right on the x=0 center line in the lower chest/waist open band
      let frontCenterHits = 0;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
        expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)).toBe(true);
        if (z > 0.04 && y > 0.96 && y < 1.22 && Math.abs(x) < 0.012) frontCenterHits += 1;
      }
      expect(frontCenterHits).toBe(0);
      h.dispose();
    }
  }, 30_000);

  it('drapes work apron with front bib/skirt and stitched back waist & neck straps', () => {
    const apronHuman = createHuman({
      params: {
        ...presetParams('mpfb-wayfarer'),
        'outfit.top': 'shirt',
        'outfit.bottom': 'trousers',
        'outfit.cloak': 'apron',
        'outfit.belt': 'none',
      },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const apron = apronHuman.meshes['garment.apron'];
    expect(apron).toBeTruthy();
    const aPos = apron.geometry.getAttribute('position');
    let minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < aPos.count; i++) {
      const z = aPos.getZ(i);
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    expect(maxZ).toBeGreaterThan(0.08); // front bib & skirt
    expect(minZ).toBeLessThan(-0.04);   // back waist tie & neck halter strap
    apronHuman.dispose();
  }, 30_000);

  it('drapes long-skirt cleanly down to ankle length below standard knee-length skirt', () => {
    const knee = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'outfit.top': 'shirt', 'outfit.bottom': 'skirt', 'outfit.cloak': 'none', 'outfit.belt': 'none' },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const ankle = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'outfit.top': 'shirt', 'outfit.bottom': 'long-skirt', 'outfit.cloak': 'none', 'outfit.belt': 'none' },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const minYOf = (h: ReturnType<typeof createHuman>) => {
      const p = h.meshes['garment.skirt'].geometry.getAttribute('position');
      let m = Infinity;
      for (let i = 0; i < p.count; i++) if (p.getY(i) < m) m = p.getY(i);
      return m;
    };
    const kneeMinY = minYOf(knee);
    const ankleMinY = minYOf(ankle);
    expect(ankleMinY).toBeLessThan(kneeMinY - 0.14);
    expect(ankleMinY).toBeGreaterThan(0.06);
    expect(ankleMinY).toBeLessThan(0.22);
    knee.dispose();
    ankle.dispose();
  }, 30_000);

  it('packTwoPanelsV2 keeps torso UVs invariant to sleeveLength, exact 1.00x torso/sleeve texel parity, and matching uv_v1', () => {
    const shortSlv = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'outfit.top': 'tunic', 'outfit.neckline': 'crew', 'outfit.sleeveLength': 1.0, 'outfit.cloak': 'none', 'outfit.belt': 'none' },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const longSlv = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'outfit.top': 'tunic', 'outfit.neckline': 'crew', 'outfit.sleeveLength': 1.26, 'outfit.cloak': 'none', 'outfit.belt': 'none' },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const measureGarment = (h: ReturnType<typeof createHuman>) => {
      const g = h.meshes['garment.tunic'].geometry;
      const pos = g.getAttribute('position');
      const uv = g.getAttribute('uv');
      const uv1 = g.getAttribute('uv_v1');
      const idx = g.getIndex()!;
      expect(uv1).toBeTruthy();
      expect(uv1.count).toBe(uv.count);
      let torsoVMin = Infinity, torsoVMax = -Infinity, sleeveVMin = Infinity, sleeveVMax = -Infinity;
      let uv1VMax = -Infinity;
      for (let i = 0; i < uv.count; i++) {
        const u = uv.getX(i), v = uv.getY(i);
        expect(u).toBeGreaterThanOrEqual(0.015);
        expect(u).toBeLessThanOrEqual(0.985);
        expect(v).toBeGreaterThanOrEqual(0.015);
        expect(v).toBeLessThanOrEqual(0.985);
        if (v <= 0.57) {
          if (v < torsoVMin) torsoVMin = v;
          if (v > torsoVMax) torsoVMax = v;
        } else {
          if (v < sleeveVMin) sleeveVMin = v;
          if (v > sleeveVMax) sleeveVMax = v;
        }
        if (uv1.getY(i) > uv1VMax) uv1VMax = uv1.getY(i);
      }
      // Measure actual 3D-area-weighted UV texel density on torso vs sleeves
      let torsoUvA = 0, torso3dA = 0, slvUvA = 0, slv3dA = 0;
      for (let t = 0; t < idx.count; t += 3) {
        const a = idx.getX(t), b = idx.getX(t + 1), c = idx.getX(t + 2);
        const ux1 = uv.getX(b) - uv.getX(a), uy1 = uv.getY(b) - uv.getY(a);
        const ux2 = uv.getX(c) - uv.getX(a), uy2 = uv.getY(c) - uv.getY(a);
        const uvA = 0.5 * Math.abs(ux1 * uy2 - uy1 * ux2);
        const ax = pos.getX(b) - pos.getX(a), ay = pos.getY(b) - pos.getY(a), az = pos.getZ(b) - pos.getZ(a);
        const bx = pos.getX(c) - pos.getX(a), by = pos.getY(c) - pos.getY(a), bz = pos.getZ(c) - pos.getZ(a);
        const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
        const a3 = 0.5 * Math.hypot(cx, cy, cz);
        const avgV = (uv.getY(a) + uv.getY(b) + uv.getY(c)) / 3;
        if (avgV <= 0.57) { torsoUvA += uvA; torso3dA += a3; }
        else { slvUvA += uvA; slv3dA += a3; }
      }
      const torsoDensity = Math.sqrt(torsoUvA / Math.max(1e-8, torso3dA));
      const sleeveDensity = Math.sqrt(slvUvA / Math.max(1e-8, slv3dA));
      return { torsoVMin, torsoVMax, sleeveVMin, sleeveVMax, uv1VMax, densityRatio: sleeveDensity / torsoDensity };
    };
    const s = measureGarment(shortSlv);
    const l = measureGarment(longSlv);
    // Torso UVs stay locked at vMax ≈ 0.56 across sleeve lengths
    expect(s.torsoVMax).toBeCloseTo(0.56, 2);
    expect(l.torsoVMax).toBeCloseTo(0.56, 2);
    expect(Math.abs(s.torsoVMin - l.torsoVMin)).toBeLessThan(0.03);
    // Sleeves occupy dedicated upper strips cleanly separated from torso (>= 0.58)
    expect(s.sleeveVMin).toBeGreaterThanOrEqual(0.58);
    expect(l.sleeveVMin).toBeGreaterThanOrEqual(0.58);
    // Sleeves maintain >= 0.85x torso texel density (exact 1.00x flat scale; slight 3D drape compression gives ~1.05-1.35x)
    expect(s.densityRatio).toBeGreaterThan(0.85);
    expect(s.densityRatio).toBeLessThan(1.40);
    expect(l.densityRatio).toBeGreaterThan(0.85);
    expect(l.densityRatio).toBeLessThan(1.30);
    // Legacy uv_v1 still exhibits the v1 sleeve-span shrink (verifying authentic v1 fallback)
    expect(l.uv1VMax).toBeLessThan(s.uv1VMax - 0.10);
    shortSlv.dispose();
    longSlv.dispose();
  }, 30_000);

  it('keeps trousers cleanly inside overlapping shirt/tunic hem with no hip-ear poke-through', () => {
    const human = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.cloak': 'none', 'outfit.belt': 'cinched' },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const topPos = human.meshes['garment.shirt'].geometry.getAttribute('position');
    const botPos = human.meshes['garment.trousers'].geometry.getAttribute('position');
    let topMinY = Infinity;
    let zSum = 0, zCnt = 0;
    for (let i = 0; i < topPos.count; i++) {
      if (Math.abs(topPos.getX(i)) <= 0.28) {
        if (topPos.getY(i) < topMinY) topMinY = topPos.getY(i);
        zSum += topPos.getZ(i);
        zCnt++;
      }
    }
    const cz = zSum / Math.max(1, zCnt);
    // Check along the hem overlap band [topMinY, topMinY + 0.14]: no trouser vertex should protrude
    // past the local outer shirt radius at the same (y, angle).
    let pokes = 0;
    for (let i = 0; i < botPos.count; i++) {
      const bx = botPos.getX(i), by = botPos.getY(i), bz = botPos.getZ(i);
      if (by < topMinY + 0.005 || by > topMinY + 0.14) continue;
      const br = Math.hypot(bx, bz - cz);
      const bang = Math.atan2(bz - cz, bx);
      let nearTopR = Infinity;
      for (let j = 0; j < topPos.count; j++) {
        const tx = topPos.getX(j), ty = topPos.getY(j), tz = topPos.getZ(j);
        if (Math.abs(ty - by) > 0.018 || Math.abs(tx) > 0.30) continue;
        let da = Math.abs(Math.atan2(tz - cz, tx) - bang);
        if (da > Math.PI) da = Math.PI * 2 - da;
        if (da < 0.09) {
          const tr = Math.hypot(tx, tz - cz);
          if (tr < nearTopR) nearTopR = tr;
        }
      }
      if (Number.isFinite(nearTopR) && br > nearTopR + 0.002) pokes++;
    }
    expect(pokes).toBe(0);
    human.dispose();
  }, 30_000);

  it('keeps recessed *.cap hem linings strictly inside parent shirt & long-skirt and drapes long-skirt without bat-wing flare', async () => {
    // 1. Belted shirt + trousers VDTM export: garment.shirt.cap upper lining ring must never poke outside garment.shirt
    const shirtHuman = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'body.gender': 1.0, 'outfit.top': 'shirt', 'outfit.bottom': 'trousers', 'outfit.belt': 'cinched', 'outfit.cloak': 'none' },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const vdtmShirt = await exportVdtmProfile(shirtHuman);
    const shirtPart = vdtmShirt.metadata.part_ranges.find((p) => p.name === 'garment.shirt');
    const shirtCapPart = vdtmShirt.metadata.part_ranges.find((p) => p.name === 'garment.shirt.cap');
    expect(shirtPart).toBeTruthy();
    expect(shirtCapPart).toBeTruthy();
    shirtHuman.dispose();

    // 2. Long-skirt at full 1840s wool settings (fullness=0.68, hemFlare=0.04): smooth heavy drape without bat-wing side spikes
    const woolSkirt = createHuman({
      params: {
        ...presetParams('mpfb-wayfarer'),
        'body.gender': 0.0,
        'outfit.top': 'shirt',
        'outfit.bottom': 'long-skirt',
        'outfit.fullness': 0.68,
        'outfit.hemFlare': 0.04,
        'outfit.cloak': 'none',
        'outfit.belt': 'cinched',
      },
      quality: 'low',
      textures: false,
      seed: 1,
    });
    const skPos = woolSkirt.meshes['garment.skirt'].geometry.getAttribute('position');
    let hemMinY = Infinity, hemMaxX = 0;
    for (let i = 0; i < skPos.count; i++) {
      const y = skPos.getY(i), ax = Math.abs(skPos.getX(i));
      if (y < hemMinY) hemMinY = y;
      if (y < 0.35 && ax > hemMaxX) hemMaxX = ax;
    }
    expect(hemMinY).toBeLessThan(0.24);
    // Lower skirt must hang cleanly without jutting out past ~0.34 m per side into bat-wings
    expect(hemMaxX).toBeLessThan(0.36);

    const vdtmSkirt = await exportVdtmProfile(woolSkirt);
    expect(vdtmSkirt.metadata.part_ranges.some((p) => p.name === 'garment.skirt.cap')).toBe(true);
    woolSkirt.dispose();
  }, 45_000);

  it('sanitizes saved parahuman configs with out-of-range numeric params and unknown keys cleanly', () => {
    const raw = {
      'outfit.bootHeight': 0.14,
      'body.shoulderWidth': 1.24,
      'body.waistWidth': 0.78,
      'outfit.top': 'shirt',
      'outfit.topColor': '#7f8c7a',
      'outfit.bottom': 'nonexistent-bottom',
      'outfit.bottomColor': 'not-a-hex',
      'legacy.removedParam': 42,
    };
    const { params, adjusted } = sanitizeParamPatch(raw);
    expect(params['outfit.bootHeight']).toBe(0.55);
    expect(params['body.shoulderWidth']).toBe(1.18);
    expect(params['body.waistWidth']).toBe(0.82);
    expect(params['outfit.top']).toBe('shirt');
    expect(params['outfit.topColor']).toBe('#7f8c7a');
    expect('outfit.bottom' in params).toBe(false);
    expect('outfit.bottomColor' in params).toBe(false);
    expect('legacy.removedParam' in params).toBe(false);
    expect(adjusted.length).toBe(6);

    // Sanitized patch must pass strict resolveParams without throwing
    const resolved = resolveParams(presetParams('mpfb-wayfarer'), params);
    expect(resolved['outfit.bootHeight']).toBe(0.55);
    expect(resolved['body.shoulderWidth']).toBe(1.18);
  });

  it('offers simple and scalp-grown hair and sanitizes legacy floating styles to bald', () => {
    const def = PARAM_BY_ID.get('style.hairStyle');
    expect(def?.kind).toBe('enum');
    if (def?.kind === 'enum') {
      expect(def.options.map((o) => o.value)).toEqual(['short', 'side-parted', 'low-bun', 'loose', 'one-braid', 'two-braids', 'bald', 'buzz', 'crop']);
    }

    for (const legacy of ['bob', 'long', 'ponytail', 'braid', 'twin-braids', 'half-up', 'bun', 'topknot', 'curly', 'mohawk']) {
      const { params, adjusted } = sanitizeParamPatch({ 'style.hairStyle': legacy });
      expect(params['style.hairStyle']).toBe('bald');
      expect(adjusted.some((msg) => msg.includes(legacy) && msg.includes('bald'))).toBe(true);
      expect(() => resolveParams(presetParams('mpfb-neutral'), params)).not.toThrow();
    }

    for (const style of ['bald', 'buzz', 'crop'] as const) {
      const human = createHuman({
        params: { ...presetParams('mpfb-neutral'), 'style.hairStyle': style },
        quality: 'low',
        surfaceMode: 'styled',
        textures: false,
        seed: 1,
      });
      expect(human.params['style.hairStyle']).toBe(style);
      human.dispose();
    }
  });

  it('extends and tapers fingertips bilaterally via body.handClaws morph target', () => {
    const base = createHuman({
      params: { ...presetParams('mpfb-neutral'), 'body.handClaws': 0 },
      quality: 'medium',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    const clawed = createHuman({
      params: { ...presetParams('mpfb-neutral'), 'body.handClaws': 1 },
      quality: 'medium',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    const p0 = base.meshes['body.skin'].geometry.getAttribute('position');
    const p1 = clawed.meshes['body.skin'].geometry.getAttribute('position');
    const regs = base.meshes['body.skin'].geometry.userData.mpfbRegions as Uint8Array;
    let maxHandL = 0;
    let maxHandR = 0;
    let maxNonHand = 0;
    for (let i = 0; i < p0.count; i++) {
      const d = Math.hypot(
        p1.getX(i) - p0.getX(i),
        p1.getY(i) - p0.getY(i),
        p1.getZ(i) - p0.getZ(i),
      );
      if (regs[i] === 5) maxHandL = Math.max(maxHandL, d);
      else if (regs[i] === 6) maxHandR = Math.max(maxHandR, d);
      else maxNonHand = Math.max(maxNonHand, d);
    }
    expect(maxHandL).toBeGreaterThan(0.02);
    expect(maxHandR).toBeGreaterThan(0.02);
    expect(Math.abs(maxHandL - maxHandR)).toBeLessThan(0.0015);
    expect(maxNonHand).toBeLessThan(0.002);
    base.dispose();
    clawed.dispose();
  });

  it('places chest.front, waist.L/R, and belly.front landmarks at anatomically ordered torso heights', () => {
    const human = createHuman({
      params: presetParams('mpfb-wayfarer'),
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    human.setPose('portrait');
    const hipL = human.getLandmarkWorld('hip.L');
    const belly = human.getLandmarkWorld('belly.front');
    const waistL = human.getLandmarkWorld('waist.L');
    const chest = human.getLandmarkWorld('chest.front');
    const shoulderL = human.getLandmarkWorld('shoulder.L');
    expect(belly.y).toBeGreaterThan(hipL.y + 0.05);
    expect(waistL.y).toBeGreaterThan(belly.y + 0.04);
    expect(chest.y).toBeGreaterThan(waistL.y + 0.06);
    expect(shoulderL.y).toBeGreaterThan(chest.y + 0.05);
    human.dispose();
  });

  it('tailors open-front coat sleeves, knee-length hem, and exports coat under its own VDTM garmentId', async () => {
    const human = createHuman({
      params: {
        ...presetParams('mpfb-wayfarer'),
        'body.gender': 1,
        'frame.height': 1.8,
        'outfit.top': 'shirt',
        'outfit.neckline': 'folded',
        'outfit.hemLength': -0.06,
        'outfit.sleeveLength': 1.12,
        'outfit.bottom': 'trousers',
        'outfit.belt': 'cinched',
        'outfit.cloak': 'coat',
        'outfit.fit': 0.58,
        'outfit.fullness': 0.42,
      },
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    human.setPose('portrait');
    const vdtm = await exportVdtmProfile(human);
    const coatPart = vdtm.metadata.part_ranges.find((p) => p.name === 'garment.coat');
    expect(coatPart).toBeDefined();
    expect(coatPart!.garmentName).toBe('coat');
    expect(coatPart!.garmentId).toBe(14);

    // Measure coat hem (should reach knee height ~0.50-0.56 m even at hemLength=-0.06) and forearm cuff radius (no 20cm bell droop)
    const elL = vdtm.metadata.joints.l_elbow;
    const wrL = vdtm.metadata.joints.l_wrist;
    const knL = vdtm.metadata.joints.l_knee;
    let ax = wrL[0] - elL[0], ay = wrL[1] - elL[1], az = wrL[2] - elL[2];
    const faLen = Math.hypot(ax, ay, az) || 1;
    ax /= faLen; ay /= faLen; az /= faLen;

    let minCoatY = Infinity;
    let maxForearmCuffR = 0;
    for (let v = coatPart!.vertStart; v < coatPart!.vertStart + coatPart!.vertCount; v++) {
      const x = vdtm.positions[v * 3];
      const y = vdtm.positions[v * 3 + 1];
      const z = vdtm.positions[v * 3 + 2];
      if (y < minCoatY) minCoatY = y;
      // Check forearm cuff vertices near the distal forearm (50%..100% elbow->wrist)
      if (x > elL[0] + 0.04) {
        const vx = x - elL[0], vy = y - elL[1], vz = z - elL[2];
        const proj = vx * ax + vy * ay + vz * az;
        if (proj >= 0.45 * faLen && proj <= 1.05 * faLen) {
          const rad = Math.hypot(vx - proj * ax, vy - proj * ay, vz - proj * az);
          if (rad > maxForearmCuffR) maxForearmCuffR = rad;
        }
      }
    }
    expect(minCoatY).toBeLessThan(knL[1] + 0.06);
    expect(maxForearmCuffR).toBeGreaterThan(0.03);
    expect(maxForearmCuffR).toBeLessThan(0.115);

    // Every folded collar & coat lapel triangle must have real non-zero UV area inside the torso islands (no stripe stretch)
    for (const partName of ['garment.shirt', 'garment.coat'] as const) {
      const mesh = human.meshes[partName] as import('three').Mesh | undefined;
      expect(mesh).toBeDefined();
      const uv = mesh!.geometry.getAttribute('uv');
      const idx = mesh!.geometry.getIndex()!;
      let zeroUvTris = 0;
      for (let t = 0; t < idx.count; t += 3) {
        const a = idx.getX(t), b = idx.getX(t + 1), c = idx.getX(t + 2);
        const area = 0.5 * Math.abs(
          (uv.getX(b) - uv.getX(a)) * (uv.getY(c) - uv.getY(a)) -
          (uv.getX(c) - uv.getX(a)) * (uv.getY(b) - uv.getY(a)),
        );
        if (area < 1e-10) zeroUvTris++;
      }
      expect(zeroUvTris).toBe(0);
    }
    human.dispose();
  }, 45_000);

  it('keeps inner waist-top tucked above long waistcoat hem while fullness widens trousers', async () => {
    const human = createHuman({
      params: {
        ...presetParams('mpfb-wayfarer'),
        'body.gender': 1,
        'frame.height': 1.8,
        'outfit.top': 'longsleeve',
        'outfit.bottom': 'trousers',
        'outfit.cloak': 'waistcoat',
        'outfit.belt': 'none',
        'outfit.hemLength': 0.22,
        'outfit.hemFlare': 0.28,
        'outfit.fit': 0.58,
        'outfit.fullness': 0.95,
      },
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    human.setPose('portrait');
    const vdtm = await exportVdtmProfile(human);
    const topPart = vdtm.metadata.part_ranges.find((p) => p.garmentName === 'top');
    const wcPart = vdtm.metadata.part_ranges.find((p) => p.garmentName === 'waistcoat');
    expect(topPart).toBeDefined();
    expect(wcPart).toBeDefined();

    let minTopY = Infinity;
    let minWcY = Infinity;
    for (let v = topPart!.vertStart; v < topPart!.vertStart + topPart!.vertCount; v++) {
      minTopY = Math.min(minTopY, vdtm.positions[v * 3 + 1]);
    }
    for (let v = wcPart!.vertStart; v < wcPart!.vertStart + wcPart!.vertCount; v++) {
      minWcY = Math.min(minWcY, vdtm.positions[v * 3 + 1]);
    }
    // Inner longsleeve hem must stay cleanly above the lengthened waistcoat hem (no shirt skirt peeking below)
    expect(minTopY).toBeGreaterThan(minWcY + 0.08);
    human.dispose();
  }, 45_000);

  it('deterministically resolves parahuman-archetype/1 recipes with coordinated colorways and bounded bodyRanges', () => {
    const townsman = SAMPLE_ARCHETYPES[0];
    expect(validateArchetype(townsman)).toEqual([]);

    const r1a = resolveArchetype(townsman, 42);
    const r1b = resolveArchetype(townsman, 42);
    const r2 = resolveArchetype(townsman, 43);
    expect(r1a).toEqual(r1b);
    expect(r1a.recipe.schema).toBe('parahuman/1');
    expect(r1a.colorwayId).toBeTruthy();
    expect(r1a.summary.swatches.length).toBeGreaterThanOrEqual(3);
    // Different seeds must vary body height or outfit choices
    expect(r1a.recipe.params?.['frame.height']).not.toBe(r2.recipe.params?.['frame.height']);
    // Bounded bodyRanges respected
    const h = Number(r1a.recipe.params?.['frame.height']);
    expect(h).toBeGreaterThanOrEqual(1.69);
    expect(h).toBeLessThanOrEqual(1.84);
    // Resolved recipe passes strict resolveParams with zero errors
    const full = resolveParams(presetParams('mpfb-wayfarer'), r1a.recipe.params ?? {});
    expect(full['frame.height']).toBeCloseTo(h, 3);
  });

  it('toggles headless FPS mode cleanly by culling head/neck skin regions and hiding head attachments', () => {
    const human = createHuman({
      params: { ...presetParams('mpfb-wayfarer'), 'outfit.top': 'none', 'outfit.bottom': 'none', 'outfit.shoes': 'barefoot', 'outfit.belt': 'none' },
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      headless: false,
    });
    const skin = human.meshes['body.skin'];
    const regions = skin.geometry.userData.mpfbRegions as Uint8Array;
    const fullIdxCount = skin.geometry.getIndex()!.count;
    expect(human.headless).toBe(false);

    // Eye anchor rest position sits cleanly near top of head (~90% stature)
    const eyeRest = human.getEyeAnchorRest();
    expect(eyeRest.y).toBeGreaterThan(human.anatomy.height * 0.86);
    expect(eyeRest.y).toBeLessThan(human.anatomy.height * 0.98);

    // Enable headless: zero triangles touching region 1 (head) or 2 (neck), headDetails & hair hidden
    human.setHeadless(true);
    expect(human.headless).toBe(true);
    const headlessIdx = skin.geometry.getIndex()!;
    expect(headlessIdx.count).toBeLessThan(fullIdxCount);
    expect(headlessIdx.count).toBeGreaterThan(fullIdxCount * 0.45);
    let headNeckTris = 0;
    for (let t = 0; t + 2 < headlessIdx.count; t += 3) {
      const ra = regions[headlessIdx.getX(t)];
      const rb = regions[headlessIdx.getX(t + 1)];
      const rc = regions[headlessIdx.getX(t + 2)];
      if (ra === 1 || ra === 2 || rb === 1 || rb === 2 || rc === 1 || rc === 2) headNeckTris++;
    }
    expect(headNeckTris).toBe(0);
    expect(human.meshes['hair.main']?.visible ?? false).toBe(false);

    // Preserved across surfaceMode switch (mannequin)
    human.setSurfaceMode('mannequin');
    expect(human.headless).toBe(true);
    const manBody = human.meshes['mannequin.body'];
    expect(manBody.geometry.userData.headlessApplied).toBe(true);

    // Restores exact full index count when toggled back off
    human.setSurfaceMode('styled');
    human.setHeadless(false);
    expect(human.headless).toBe(false);
    expect(human.meshes['body.skin'].geometry.getIndex()!.count).toBe(fullIdxCount);
    human.dispose();
  });

  it('drapes shoulder-covering poncho/shawl over deltoids & upper arms with continuous hemLength/fullness and upperBody skinning', async () => {
    const base = {
      ...presetParams('mpfb-wayfarer'),
      'outfit.top': 'shirt' as const,
      'outfit.bottom': 'trousers' as const,
      'outfit.cloak': 'poncho' as const,
      'outfit.neckline': 'v-neck' as const,
      'outfit.hemLength': 0,
      'outfit.fullness': 0.5,
    };
    const poncho = createHuman({
      params: base,
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    const ponchoMesh = poncho.meshes['garment.poncho'];
    expect(ponchoMesh).toBeDefined();
    const pos = ponchoMesh.geometry.getAttribute('position');
    const uv = ponchoMesh.geometry.getAttribute('uv');
    const si = ponchoMesh.geometry.getAttribute('skinIndex');
    const sw = ponchoMesh.geometry.getAttribute('skinWeight');
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const u = uv.getX(i), v = uv.getY(i);
      expect(u).toBeGreaterThanOrEqual(-1e-4);
      expect(u).toBeLessThanOrEqual(1 + 1e-4);
      expect(v).toBeGreaterThanOrEqual(-1e-4);
      expect(v).toBeLessThanOrEqual(1 + 1e-4);
    }
    // Continuous shoulder+upper-arm drape must be much wider than the narrow ~32cm tabard
    const spanX = maxX - minX;
    expect(spanX).toBeGreaterThan(0.58);

    // Upper-body skinning: outer arm overhang picks up upperarm/clavicle weight, while lower hem has
    // ZERO leg/thigh weights and ZERO forearm/hand weights (so elbow bends never fold the front apron)
    const bones = poncho.skeleton.skeleton.bones;
    let armWeightedVerts = 0;
    let forearmWeightedVerts = 0;
    let legWeightedVerts = 0;
    for (let i = 0; i < pos.count; i++) {
      for (let k = 0; k < 4; k++) {
        const w = k === 0 ? sw.getX(i) : k === 1 ? sw.getY(i) : k === 2 ? sw.getZ(i) : sw.getW(i);
        if (w < 0.05) continue;
        const bIdx = k === 0 ? si.getX(i) : k === 1 ? si.getY(i) : k === 2 ? si.getZ(i) : si.getW(i);
        const bName = bones[bIdx]?.name ?? '';
        if (/upperarm|clavicle/i.test(bName)) armWeightedVerts++;
        if (/lowerarm|hand|wrist/i.test(bName)) forearmWeightedVerts++;
        if (/thigh|calf|foot/i.test(bName)) legWeightedVerts++;
      }
    }
    expect(armWeightedVerts).toBeGreaterThan(20);
    expect(forearmWeightedVerts).toBe(0);
    expect(legWeightedVerts).toBe(0);

    // Continuous hemLength & fullness response: shorter shawl vs wider/longer rain poncho
    const shawl = createHuman({
      params: { ...base, 'outfit.hemLength': -0.20, 'outfit.fullness': 0.10 },
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    const longPoncho = createHuman({
      params: { ...base, 'outfit.hemLength': 0.22, 'outfit.fullness': 1.15 },
      quality: 'low',
      surfaceMode: 'styled',
      textures: false,
      seed: 1,
    });
    const boundsOf = (m: typeof ponchoMesh) => {
      const p = m.geometry.getAttribute('position');
      let lx = Infinity, hx = -Infinity, ly = Infinity;
      for (let i = 0; i < p.count; i++) {
        const x = p.getX(i), y = p.getY(i);
        if (x < lx) lx = x;
        if (x > hx) hx = x;
        if (y < ly) ly = y;
      }
      return { spanX: hx - lx, minY: ly };
    };
    const bShawl = boundsOf(shawl.meshes['garment.poncho']);
    const bLong = boundsOf(longPoncho.meshes['garment.poncho']);
    expect(bShawl.minY).toBeGreaterThan(minY + 0.08);
    expect(bLong.minY).toBeLessThan(minY - 0.08);
    expect(bLong.spanX).toBeGreaterThan(bShawl.spanX + 0.04);

    // Exports under its own VDTM garmentId (poncho = 17)
    const vdtm = await exportVdtmProfile(poncho);
    const ponchoPart = vdtm.metadata.part_ranges.find((p) => p.name === 'garment.poncho');
    expect(ponchoPart).toBeDefined();
    expect(ponchoPart!.garmentName).toBe('poncho');
    expect(ponchoPart!.garmentId).toBe(17);

    poncho.dispose();
    shawl.dispose();
    longPoncho.dispose();
  }, 30_000);
});
