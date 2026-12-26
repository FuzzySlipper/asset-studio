import { beforeAll, describe, expect, it } from 'vitest';
import {
  computeDihedralAngle,
  createHuman,
  exportVdtmProfile,
  extractClothConstraints,
  garmentLayerOrder,
  measureClothResiduals,
  scatterAndComputeNormals,
  weldPatternMesh,
} from '../src/index';
import { initMpfbPacksFromDir } from '../src/node';

describe('UV-preserving seam welding, fold/pleat/tack constraints, and multi-layer cloth ordering (#11826)', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
  });

  it('sews a split seam that folds sharply, as the crest of a poncho does', () => {
    // Two panels hang back to back from one edge. Each has its own copy of the edge.
    const pos = new Float32Array([0, 1, 0, 0.1, 1, 0, 0, 0.9, 0.001, 0, 1, 0, 0.1, 1, 0, 0, 0.9, -0.001]);
    const welded = weldPatternMesh(pos, new Uint32Array([0, 2, 1, 3, 4, 5]));
    expect(welded.renderToSim[3]).toBe(welded.renderToSim[0]);
    expect(welded.renderToSim[4]).toBe(welded.renderToSim[1]);
    expect(welded.renderToSim[5]).not.toBe(welded.renderToSim[2]);
  });

  it('welds split UV seam vertices across hash boundaries while refusing to weld opposing folded flaps', () => {
    // Two coplanar triangles sharing a UV-split seam right across a 0.0005m grid boundary,
    // PLUS a folded lapel flap sitting 0.2mm in front with an opposite normal.
    const pos = new Float32Array([
      // Panel A (left of seam, normal +Z): verts 0,1,2
      -0.1, 0.0, 0.0,
      0.00049, 0.0, 0.0,
      0.00049, 0.1, 0.0,
      // Panel B (right of seam, normal +Z, seam at x=0.00051 straddling cell boundary 0.0005): verts 3,4,5
      0.00051, 0.0, 0.0,
      0.1, 0.0, 0.0,
      0.00051, 0.1, 0.0,
      // Folded lapel flap (normal -Z, flipped back right over the seam at z=0.0001): verts 6,7,8
      0.00050, 0.0, 0.0001,
      0.00050, 0.1, 0.0001,
      0.08, 0.05, 0.0001,
    ]);
    const tris = new Uint32Array([
      0, 1, 2, // +Z normal
      3, 4, 5, // +Z normal
      6, 7, 8, // -Z normal (opposing folded flap!)
    ]);

    const welded = weldPatternMesh(pos, tris, { toleranceM: 0.0005, normalMinDot: 0.25 });
    // Verts 1&3 and 2&5 MUST weld across the 0.0005 cell boundary (2 seams merged)
    expect(welded.renderToSim[1]).toBe(welded.renderToSim[3]);
    expect(welded.renderToSim[2]).toBe(welded.renderToSim[5]);
    // Opposing folded flap verts 6&7 MUST NOT weld onto Panel A/B!
    expect(welded.renderToSim[6]).not.toBe(welded.renderToSim[1]);
    expect(welded.renderToSim[7]).not.toBe(welded.renderToSim[2]);
    expect(welded.blockedFoldWelds).toBeGreaterThanOrEqual(2);
    expect(welded.weldedSeams).toBe(2);

    // Scatter deformed sim positions back to split UV render vertices -> zero seam gap
    const deformedSim = new Float32Array(welded.simPositions);
    deformedSim[welded.renderToSim[1]! * 3 + 2]! += 0.025;
    const { positions: outPos } = scatterAndComputeNormals(deformedSim, welded.renderToSim, tris);
    const gap = Math.hypot(
      outPos[1 * 3]! - outPos[3 * 3]!,
      outPos[1 * 3 + 1]! - outPos[3 * 3 + 1]!,
      outPos[1 * 3 + 2]! - outPos[3 * 3 + 2]!,
    );
    expect(gap).toBeCloseTo(0, 6);
  });

  it('computes exact signed dihedral angles for mountain (+90°) and valley (-90°) folds', () => {
    // Hinge edge along +X: (0,0,0) -> (1,0,0); tri1 in XY plane (+Y), tri2 folded up (+Z) or down (-Z)
    const posFlat = new Float32Array([0, 0, 0, 1, 0, 0, 0.5, 1, 0, 0.5, -1, 0]);
    expect(computeDihedralAngle(posFlat, 0, 1, 2, 3)).toBeCloseTo(0, 5);

    const posFoldUp = new Float32Array([0, 0, 0, 1, 0, 0, 0.5, 1, 0, 0.5, 0, 1]);
    const posFoldDown = new Float32Array([0, 0, 0, 1, 0, 0, 0.5, 1, 0, 0.5, 0, -1]);
    const aUp = computeDihedralAngle(posFoldUp, 0, 1, 2, 3);
    const aDown = computeDihedralAngle(posFoldDown, 0, 1, 2, 3);
    expect(Math.abs(aUp)).toBeCloseTo(Math.PI / 2, 4);
    expect(aUp).toBeCloseTo(-aDown, 4);
  });

  it('assigns canonical garment layer orders and emits clothConstraints in exportVdtmProfile', async () => {
    expect(garmentLayerOrder('garment.bottom')).toBe(0);
    expect(garmentLayerOrder('garment.top')).toBe(1);
    expect(garmentLayerOrder('garment.waistcoat')).toBe(2);
    expect(garmentLayerOrder('garment.tabard')).toBe(2);
    expect(garmentLayerOrder('garment.coat')).toBe(3);

    const human = createHuman({
      quality: 'low',
      textures: false,
      params: {
        'body.gender': 0,
        'outfit.top': 'shirt',
        'outfit.neckline': 'folded',
        'outfit.bottom': 'long-skirt',
        'outfit.cloak': 'waistcoat',
        'outfit.shoes': 'boots',
      },
    });
    try {
      const vdtm = await exportVdtmProfile(human, { pose: 'a-pose' });
      const softRanges = vdtm.metadata.part_ranges.filter((r) =>
        ['bottom', 'top', 'waistcoat', 'coat', 'tabard'].includes(r.garmentName),
      );
      expect(softRanges.length).toBeGreaterThanOrEqual(3);
      for (const r of softRanges) {
        expect(r.clothConstraints).toBeDefined();
      }
      const skirtRange = softRanges.find((r) => r.garmentName === 'bottom')!;
      const wcRange = softRanges.find((r) => r.garmentName === 'waistcoat')!;
      expect(skirtRange.clothConstraints!.layerOrder).toBe(0);
      expect(skirtRange.clothConstraints!.folds.some((f) => f.kind === 'pleat')).toBe(true);
      expect(wcRange.clothConstraints!.layerOrder).toBe(2);
      expect(wcRange.clothConstraints!.tacks.length).toBeGreaterThan(0);

      // Measure residuals on rest mesh: seam gaps must start tiny
      const topMesh = human.meshes['garment.top'];
      if (topMesh) {
        const pos = topMesh.geometry.getAttribute('position').array as Float32Array;
        const idx = new Uint32Array(topMesh.geometry.getIndex()!.array);
        const cc = extractClothConstraints(pos, idx, 'garment.top');
        const rep = measureClothResiduals(pos, cc);
        expect(rep.seamMaxGapMm).toBeLessThan(1.0);
      }
    } finally {
      human.dispose();
    }
  }, 30_000);
});
