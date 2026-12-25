import { describe, expect, it } from 'vitest';
import {
  defaultPaint, paintFigure, PRINTS, readFigure, readPaintSettings, TRIMS, usualInks,
  type GarmentPaint, type PaintFrame, type PaintSurface,
} from '../src/paint/index';
import { hexToSrgb, srgbToLab } from '../src/paint/color';

const frame: PaintFrame = {
  eyeL: [0.03, 1.6, 0.08], eyeR: [-0.03, 1.6, 0.08], eyeRadius: 0.012, noseTipY: 1.56, mouthY: 1.53, upperLipY: 1.535, lowerLipY: 1.525,
  chinY: 1.49, crownY: 1.72, limbs: [], groundY: 0, heightM: 1.75, masculine: 0.5, hair: [0.2, 0.15, 0.1], haired: false,
};
const SIDE = 0.4, SIZE = 256;

/** A square of cloth hanging free, laid out over the whole texture. */
function cloth(color: string, extra: Partial<PaintSurface> = {}): PaintSurface {
  const n = 20, positions: number[] = [], uv: number[] = [], index: number[] = [];
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) {
    positions.push((x / n - 0.5) * SIDE, 1 + (y / n - 0.5) * SIDE, 0.2 + 0.004 * Math.sin(x));
    uv.push(0.02 + 0.96 * (x / n), 0.02 + 0.96 * (y / n));
    if (x < n && y < n) {
      const a = y * (n + 1) + x;
      index.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1);
    }
  }
  return { id: 'garment.coat', kind: 'cloth', slot: 'coat', color: hexToSrgb(color), positions: Float32Array.from(positions), uv: Float32Array.from(uv), index: Uint32Array.from(index), ...extra };
}

/** How red each texel of the painted cloth is, away from the outermost edge. */
async function redness(paint: GarmentPaint, extra?: Partial<PaintSurface>): Promise<{ at(x: number, y: number): number; all: number[] }> {
  const figure = (await readFigure({ surfaces: [cloth('#e8e2d0', extra)], frame }))!;
  const { surfaces: [s] } = (await paintFigure(figure, { ...defaultPaint(), garments: { coat: paint } }, { wearSize: SIZE, sliceMs: 1e9 }))!;
  const at = (x: number, y: number): number => {
    const i = (Math.floor((0.02 + 0.96 * y) * s.size) * s.size + Math.floor((0.02 + 0.96 * x) * s.size)) * 4;
    return srgbToLab([s.rgba[i] / 255, s.rgba[i + 1] / 255, s.rgba[i + 2] / 255])[1];
  };
  const all: number[] = [];
  for (let y = 0.02; y < 0.98; y += 0.004) for (let x = 0.02; x < 0.98; x += 0.004) all.push(at(x, y));
  return { at, all };
}

describe('stencils', () => {
  it('keeps loose strokes inside the shape they are painted through', async () => {
    const { all } = await redness({ print: { motif: 'stripe', size: 100, color: '#a01818', second: '#a01818' } });
    const red = all.filter((a) => a > 0.1).length / all.length, between = all.filter((a) => a > 0.045 && a <= 0.1).length / all.length;
    // The band is 42% of the repeat and the line beside it 6% on each side.
    expect(red).toBeGreaterThan(0.38);
    expect(red).toBeLessThan(0.62);
    // Texels that are neither colour lie only on the borders.
    expect(between).toBeLessThan(0.08);
  });

  it('runs a trim along the edge at the width that was asked for', async () => {
    const { at } = await redness({ trims: [{ motif: 'plain', edges: ['all'], width: 40, color: '#a01818' }] });
    const row = (y: number, from: number, to: number): number => {
      let red = 0, n = 0;
      for (let x = from; x < to; x += 0.005, n++) if (at(x, y) > 0.08) red++;
      return red / n;
    };
    // 40 mm of a 400 mm cloth, on both sides.
    expect(row(0.5, 0.02, 0.085)).toBeGreaterThan(0.95);
    expect(row(0.5, 0.125, 0.875)).toBe(0);
    expect(row(0.5, 0.915, 0.98)).toBeGreaterThan(0.95);
  });

  it('trims only the outer edge of a laid-on piece, and leaves a facing without the print', async () => {
    const rim = new Uint8Array(21 * 21).map((_, i) => (i % 21 === 20 ? 1 : 0));
    const trims = [{ motif: 'plain', edges: ['lapel' as const], width: 40, color: '#a01818' }];
    const { at } = await redness({ print: { motif: 'stripe', size: 100, color: '#a01818' }, trims }, { rim, faced: true });
    expect(at(0.96, 0.5)).toBeGreaterThan(0.1);
    for (const x of [0.04, 0.2, 0.35, 0.5, 0.65, 0.8]) expect(at(x, 0.5)).toBeLessThan(0.05);
  });

  it('has a usual colour for every print and trim, on dark and pale cloth', () => {
    for (const cloth of ['#101010', '#f4f0e6', '#5f6b4a']) for (const def of [...PRINTS, ...TRIMS]) {
      for (const ink of usualInks(def, {}, cloth)) expect(ink).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(usualInks(TRIMS[0], { color: '#a01818' }, '#5f6b4a')[0]).toBe('#a01818');
  });

  it('saves patterns with the paint and drops what it does not know', () => {
    const garments = { top: { print: { motif: 'sprig', size: 34, color: '#a4473f' } }, coat: { trims: [{ motif: 'plain', edges: ['cuff', 'lapel'], width: 9 }] } };
    const saved = { ...defaultPaint(), garments };
    expect(readPaintSettings(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    const odd = { ...saved, garments: { top: { print: { motif: 'camouflage' } }, coat: { trims: [{ motif: 'plain', edges: ['elbow'] }, { motif: 'key', edges: ['hem', 'elbow'], width: 9000, color: 'red' }] } } };
    expect(readPaintSettings(odd)!.garments).toEqual({ coat: { trims: [{ motif: 'key', edges: ['hem'], width: 200 }] } });
  });
});
