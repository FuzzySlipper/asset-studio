import { beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_PARAMS,
  extractForegroundMask,
  fitReferenceImages,
  renderFitDiagnostic,
  renderSyntheticReferenceView,
  type HumanParams,
} from '../src/index';
import { initMetaHumanPackFromDir, initMpfbPacksFromDir } from '../src/node';
import { decodePng, encodePng } from '../src/skin/png';

describe('Reference Auto-Align (ref-fit)', () => {
  beforeAll(async () => {
    await initMpfbPacksFromDir();
    try {
      initMetaHumanPackFromDir();
    } catch {
      // Optional local UE MetaHuman pack
    }
  });

  it('recovers synthetic Front + Side body & head proportions on MPFB2 with high IoU and low mm error', () => {
    const target: Partial<HumanParams> = {
      'frame.basis': 'mpfb',
      'frame.height': 1.78,
      'frame.headSize': 1.08,
      'frame.legLength': 0.94,
      'body.gender': 1.0,
      'body.fat': 0.68,
      'body.muscle': 0.80,
      'body.shoulderWidth': 1.12,
      'body.waistWidth': 1.12,
      'body.hipWidth': 1.08,
      'body.belly': 0.55,
      'head.width': 1.08,
    };

    const frontImg = renderSyntheticReferenceView(target, 'front', { armDropDeg: 66, legSpreadDeg: 3 });
    const sideImg = renderSyntheticReferenceView(target, 'side', { armDropDeg: 66, legSpreadDeg: 3, sideSign: 1 });

    // Start from neutral slim default and recover target
    const res = fitReferenceImages(
      [
        { kind: 'front', image: frontImg },
        { kind: 'side', image: sideImg },
      ],
      {
        basis: 'mpfb',
        baseParams: { ...DEFAULT_PARAMS, 'frame.basis': 'mpfb', 'frame.height': 1.78 },
        pinned: ['frame.height'],
        quality: 2,
      },
    );

    expect(res.basis).toBe('mpfb');
    expect(res.views).toHaveLength(2);
    expect(res.overallIou).toBeGreaterThan(0.91);
    expect(res.meanGapMm).toBeLessThan(6.0);
    expect(res.within4mmPct).toBeGreaterThan(55);
    // Recovered pose matches target arms-down stance
    expect(Math.abs(res.fittedPose.armDropDeg - 66)).toBeLessThan(12);
    // Recovered macro silhouette & high-res head alignment
    expect(res.params['body.fat']).toBeGreaterThan(0.45);
    expect(res.views[0]!.headIou).toBeGreaterThan(0.85);
    expect(res.params['frame.height']).toBe(1.78);

    // Diagnostic overlay encodes to a valid RGBA PNG
    const diag = renderFitDiagnostic(res, 384);
    expect(diag.width).toBeGreaterThan(500);
    expect(diag.height).toBeGreaterThan(400);
    const pngBytes = encodePng(diag);
    const decoded = decodePng(pngBytes);
    expect(decoded.width).toBe(diag.width);
    expect(decoded.height).toBe(diag.height);
  }, 30_000);

  it('respects pinned sliders and extracts opaque solid-background silhouettes cleanly', () => {
    const target: Partial<HumanParams> = {
      'frame.basis': 'mpfb',
      'frame.height': 1.66,
      'body.gender': 0.0,
      'body.fat': 0.20,
      'body.hourglass': 0.75,
      'body.hipWidth': 1.10,
      'body.waistWidth': 0.88,
    };
    const alphaFront = renderSyntheticReferenceView(target, 'front', { armDropDeg: 70 });
    // Flatten over opaque studio grey backdrop to exercise border-flood background extraction
    const opaqueData = new Uint8Array(alphaFront.width * alphaFront.height * 3);
    for (let i = 0; i < alphaFront.width * alphaFront.height; i++) {
      const a = alphaFront.data[i * 4 + 3]! / 255;
      opaqueData[i * 3] = Math.round(alphaFront.data[i * 4]! * a + 124 * (1 - a));
      opaqueData[i * 3 + 1] = Math.round(alphaFront.data[i * 4 + 1]! * a + 129 * (1 - a));
      opaqueData[i * 3 + 2] = Math.round(alphaFront.data[i * 4 + 2]! * a + 138 * (1 - a));
    }
    const opaqueImg = { width: alphaFront.width, height: alphaFront.height, channels: 3 as const, data: opaqueData };

    const sil = extractForegroundMask({ kind: 'front', image: opaqueImg });
    expect(sil.bbox[2] - sil.bbox[0]).toBeGreaterThan(40);
    expect(sil.bbox[3] - sil.bbox[1]).toBeGreaterThan(300);

    const res = fitReferenceImages([{ kind: 'front', image: opaqueImg }], {
      basis: 'mpfb',
      baseParams: { ...DEFAULT_PARAMS, 'frame.basis': 'mpfb', 'frame.height': 1.66, 'body.gender': 0.0, 'body.shoulderWidth': 0.96 },
      pinned: ['frame.height', 'body.gender', 'body.shoulderWidth'],
      quality: 1,
    });
    expect(res.params['frame.height']).toBe(1.66);
    expect(res.params['body.gender']).toBe(0.0);
    expect(res.params['body.shoulderWidth']).toBe(0.96);
    expect(res.overallIou).toBeGreaterThan(0.90);
  }, 30_000);

  it('works identically on swappable MetaHuman BodyKernel when local UE pack is present', () => {
    const mh = initMetaHumanPackFromDir();
    if (!mh) return;
    const target: Partial<HumanParams> = {
      'frame.basis': 'metahuman',
      'frame.height': 1.70,
      'body.gender': 0.0,
      'body.fat': 0.80,
      'body.chestShape': 0.85,
      'body.hipWidth': 1.08,
    };
    const frontImg = renderSyntheticReferenceView(target, 'front', { basis: 'metahuman', armDropDeg: 58 });
    const sideImg = renderSyntheticReferenceView(target, 'side', { basis: 'metahuman', armDropDeg: 58, sideSign: 1 });

    const res = fitReferenceImages(
      [
        { kind: 'front', image: frontImg },
        { kind: 'side', image: sideImg },
      ],
      {
        basis: 'metahuman',
        baseParams: { ...DEFAULT_PARAMS, 'frame.basis': 'metahuman', 'frame.height': 1.70, 'body.gender': 0.0 },
        pinned: ['frame.height', 'body.gender'],
        quality: 1,
      },
    );
    expect(res.basis).toBe('metahuman');
    expect(res.overallIou).toBeGreaterThan(0.91);
    expect(res.meanGapMm).toBeLessThan(6.5);
    expect(res.params['body.fat']).toBeGreaterThan(0.5);
  }, 30_000);
});
