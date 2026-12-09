import { beforeAll, describe, expect, it } from 'vitest';
import { presetParams, type HumanParams } from '../src/index.js';
import { loadMpfbMesh } from '../src/kernel/pack-reader.js';
import { initMpfbPacksFromDir } from '../src/node.js';
import {
  anatomyFields,
  blendArtOverSkin,
  decodeLineSet,
  decodePng,
  DEFAULT_SKIN_STYLE,
  encodeLineSet,
  encodePng,
  FIELD_NAMES,
  liftFromPackedAtlas,
  liftLineSet,
  LINE_NEUTRAL,
  matchStyleToArt,
  measureStyle,
  muscleDefinition,
  paintSkin,
  placeInPackedAtlas,
  placeSkinInExportAtlas,
  retoneStyle,
  skinAtlas,
  skinPlacement,
  skinUvBounds,
  validateSkinStyle,
  type AnatomyFields,
  type SkinLineSet,
} from '../src/skin/index.js';

const SIZE = 512;
const style = DEFAULT_SKIN_STYLE;
const body = (preset: string): HumanParams => presetParams(preset) as HumanParams;
const reference = (): HumanParams => ({ ...presetParams(style.reference.preset), ...style.reference.params }) as HumanParams;
const neutralLines = (size: number): SkinLineSet => ({ name: 'neutral', size, data: new Uint8Array(size * size * 3).fill(LINE_NEUTRAL) });

/** The texel that shows a given skin vertex, by scanning the atlas for the triangle corner nearest it. */
function texelOfVertex(vertex: number, size: number): number {
  const mesh = loadMpfbMesh();
  let render = -1;
  for (let r = 0; r < mesh.renderVerts; r++) {
    if (mesh.uvMap[r] === vertex) {
      render = r;
      break;
    }
  }
  const x = Math.round(mesh.uv[render * 2] * (size - 1));
  const y = Math.round(mesh.uv[render * 2 + 1] * (size - 1));
  return y * size + x;
}

describe('rule-based skin', () => {
  let fields: AnatomyFields;

  beforeAll(async () => {
    await initMpfbPacksFromDir();
    fields = anatomyFields(reference(), { scales: style.fieldScales });
  }, 60_000);

  it('ships a usable default style', () => {
    expect(validateSkinStyle(style)).toEqual([]);
    expect(style.ramp.length).toBe(style.shadeEdges.length);
  });

  it('keeps the bundled style in step with the kernel', () => {
    // The tone curve and field scales are measurements of the reference body. If the mesh, the
    // morph targets or a field change, they go stale and every body is painted off-tone:
    // re-measure with the worker's parahuman.skin_style and commit the result.
    const measured = measureStyle(style, reference());
    expect(measured.definition).toBeCloseTo(style.reference.definition, 3);
    for (const [name, value] of Object.entries(measured.fieldScales)) {
      expect(value / style.fieldScales[name as keyof typeof style.fieldScales], `fieldScales.${name}`).toBeCloseTo(1, 2);
    }
    measured.shadeEdges.forEach((edge, i) => expect(edge, `shadeEdges[${i}]`).toBeCloseTo(style.shadeEdges[i], 2));
  }, 60_000);

  it('lays every skin triangle into the atlas', () => {
    const atlas = skinAtlas(2048);
    const mesh = loadMpfbMesh();
    const seen = new Uint8Array(mesh.triangles);
    for (let i = 0; i < atlas.tri.length; i++) if (atlas.tri[i] >= 0) seen[atlas.tri[i]] = 1;
    // Measured 98.7% at 2048: the rest are finger and toe slivers thinner than a texel, painted
    // through their neighbours' padding.
    expect(seen.reduce((a, b) => a + b, 0) / mesh.triangles).toBeGreaterThan(0.97);
    expect(atlas.covered / (2048 * 2048)).toBeGreaterThan(0.5);
    expect(skinAtlas(2048)).toBe(atlas);
  });

  it('computes every field for every vertex, within its range', () => {
    expect(fields.nv).toBe(13380);
    for (const name of FIELD_NAMES) {
      const f = fields.fields[name];
      expect(f.length, name).toBe(fields.nv);
      expect(f.every(Number.isFinite), `${name} is finite`).toBe(true);
    }
    for (const name of ['ao', 'light', 'nipple', 'blush', 'head', 'extremity'] as const) {
      const f = fields.fields[name];
      expect(Math.min(...f), name).toBeGreaterThanOrEqual(0);
      expect(Math.max(...f), name).toBeLessThanOrEqual(1.0001);
    }
  });

  it('puts the regions where the body has them', () => {
    const mesh = loadMpfbMesh();
    const mean = (field: Float32Array, region: number): number => {
      let sum = 0;
      let n = 0;
      for (let v = 0; v < fields.nv; v++) {
        if (mesh.regions[v] === region) {
          sum += field[v];
          n++;
        }
      }
      return sum / n;
    };
    const f = fields.fields;
    expect(mean(f.extremity, 5), 'left hand').toBeGreaterThan(0.9);
    expect(mean(f.extremity, 10), 'right foot').toBeGreaterThan(0.9);
    expect(mean(f.extremity, 0), 'torso').toBeLessThan(0.02);
    expect(mean(f.head, 1), 'head').toBeGreaterThan(0.6);
    expect(mean(f.head, 0), 'torso').toBeLessThan(0.02);
    // Briefs sit on the lower torso and nowhere near the head or the hands.
    expect(Math.max(...f.briefs)).toBeGreaterThan(0.03);
    for (let v = 0; v < fields.nv; v++) {
      if (mesh.regions[v] === 1 || mesh.regions[v] === 5 || mesh.regions[v] === 6) expect(f.briefs[v]).toBe(-1);
    }
  });

  it('treats the left and right side of a symmetric body alike', () => {
    const mesh = loadMpfbMesh();
    const key = (x: number, y: number, z: number): string => `${Math.round(x * 2e4)},${Math.round(y * 2e4)},${Math.round(z * 2e4)}`;
    const at = new Map<string, number>();
    for (let v = 0; v < fields.nv; v++) at.set(key(mesh.base[v * 3], mesh.base[v * 3 + 1], mesh.base[v * 3 + 2]), v);
    for (const name of ['ao', 'light', 'blush', 'briefs', 'mlight'] as const) {
      const f = fields.fields[name];
      let diff = 0;
      for (let v = 0; v < fields.nv; v++) {
        const m = at.get(key(-mesh.base[v * 3], mesh.base[v * 3 + 1], mesh.base[v * 3 + 2]))!;
        diff += Math.abs(f[v] - f[m]);
      }
      // Occlusion is sampled from directions that are not mirror images, so allow it some noise.
      expect(diff / fields.nv, name).toBeLessThan(name === 'ao' ? 0.03 : 0.02);
    }
  });

  it('draws muscle by how defined the body is', () => {
    expect(muscleDefinition(body('mpfb-warrior'))).toBeGreaterThan(muscleDefinition(body('mpfb-rogue')));
    expect(muscleDefinition(body('mpfb-rogue'))).toBeGreaterThan(muscleDefinition(body('mpfb-innkeeper')));
    expect(muscleDefinition({ 'body.muscle': 1, 'body.heroicMuscle': 1, 'body.fat': 1 } as Partial<HumanParams>)).toBeLessThan(
      muscleDefinition({ 'body.muscle': 1, 'body.heroicMuscle': 1, 'body.fat': 0 } as Partial<HumanParams>),
    );
    const warrior = paintSkin(reference(), { size: 64, fields, style: { ...style, muscleGain: 50 } });
    expect(warrior.report.muscleScale).toBe(style.muscleMax);
  });

  it('paints the same skin for the same seed, and a different one for another', () => {
    const a = paintSkin(reference(), { size: SIZE, seed: 4, fields });
    const b = paintSkin(reference(), { size: SIZE, seed: 4, fields });
    const c = paintSkin(reference(), { size: SIZE, seed: 5, fields });
    expect(Buffer.from(a.rgb).equals(Buffer.from(b.rgb))).toBe(true);
    let changed = 0;
    let drift = 0;
    for (let i = 0; i < a.rgb.length; i++) {
      if (a.rgb[i] !== c.rgb[i]) changed++;
      drift += Math.abs(a.rgb[i] - c.rgb[i]);
    }
    // Variety inside boundaries: most texels move, none of them far.
    expect(changed / a.rgb.length).toBeGreaterThan(0.3);
    expect(drift / a.rgb.length).toBeLessThan(6);
    expect(a.report.lines).toBeNull();
  });

  it('fills the whole texture, gutters included, near seams', () => {
    const p = paintSkin(reference(), { size: SIZE, fields });
    const atlas = skinAtlas(SIZE);
    for (let i = 0; i < atlas.tri.length; i++) {
      if (atlas.tri[i] !== -1) expect(p.rgb[i * 3] + p.rgb[i * 3 + 1] + p.rgb[i * 3 + 2]).toBeGreaterThan(0);
    }
  });

  it('follows the skin tone of a retoned style', () => {
    const mean = (rgb: Uint8Array): number => rgb.reduce((a, b) => a + b, 0) / rgb.length;
    const light = paintSkin(reference(), { size: 128, fields, underwear: 'none' });
    const dark = paintSkin(reference(), { size: 128, fields, underwear: 'none', style: retoneStyle(style, 1.6, [0.9, 0.8, 0.74]) });
    expect(mean(dark.rgb)).toBeLessThan(mean(light.rgb) * 0.8);
  });

  it('paints underwear only when asked', () => {
    const bare = paintSkin(reference(), { size: SIZE, fields, underwear: 'none' });
    const briefs = paintSkin(reference(), { size: SIZE, fields, underwear: 'briefs' });
    const both = paintSkin(reference(), { size: SIZE, fields, underwear: 'briefs+top' });
    const differ = (a: Uint8Array, b: Uint8Array): number => {
      let n = 0;
      for (let i = 0; i < a.length; i += 3) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
      return n;
    };
    const briefsTexels = differ(bare.rgb, briefs.rgb);
    expect(briefsTexels).toBeGreaterThan(SIZE * SIZE * 0.02);
    expect(differ(bare.rgb, both.rgb)).toBeGreaterThan(briefsTexels * 1.3);
  });

  it('leaves the skin alone under a neutral line set and darkens it under a drawn line', () => {
    const plain = paintSkin(reference(), { size: SIZE, fields });
    const neutral = paintSkin(reference(), { size: SIZE, fields, lines: neutralLines(SIZE) });
    expect(Buffer.from(neutral.rgb).equals(Buffer.from(plain.rgb))).toBe(true);
    expect(neutral.report.lines).toBe('neutral');
    const drawn = neutralLines(SIZE);
    drawn.data.fill(90);
    const lined = paintSkin(reference(), { size: SIZE, fields, lines: drawn });
    const atlas = skinAtlas(SIZE);
    let darker = 0;
    let inside = 0;
    for (let i = 0; i < atlas.tri.length; i++) {
      if (atlas.tri[i] < 0) continue;
      inside++;
      if (lined.rgb[i * 3] < plain.rgb[i * 3]) darker++;
    }
    // Cloth is painted over the lines, so the briefs do not darken.
    expect(darker / inside).toBeGreaterThan(0.8);
  });

  it('stores a line set and reads it back unchanged', () => {
    const set = neutralLines(64);
    set.data[1000] = 40;
    set.source = { art: 'test' };
    const back = decodeLineSet(encodeLineSet(set));
    expect(back.name).toBe('neutral');
    expect(back.size).toBe(64);
    expect(back.source).toEqual({ art: 'test' });
    expect(Buffer.from(back.data).equals(Buffer.from(set.data))).toBe(true);
    expect(() => decodeLineSet(new Uint8Array(64))).toThrow(/aspack/);
  });

  it('lifts drawing from art and nothing from flat paint', () => {
    const mesh = loadMpfbMesh();
    const flat = new Uint8Array(SIZE * SIZE * 3).fill(180);
    const none = liftLineSet(flat, SIZE, reference(), { scales: style.fieldScales });
    expect(none.data.every((v) => Math.abs(v - LINE_NEUTRAL) <= 1)).toBe(true);

    // Draw a dark dot on the upper chest/sternum (away from nipples), one on the nipple, and one on the crown.
    let chest = -1;
    let nipple = -1;
    let crown = -1;
    for (let v = 0; v < fields.nv; v++) {
      const y = mesh.base[v * 3 + 1];
      const z = mesh.base[v * 3 + 2];
      if (mesh.regions[v] === 0 && y > 0.44 && y < 0.54 && Math.abs(mesh.base[v * 3]) < 0.04 && fields.fields.nipple[v] < 0.01 && (chest < 0 || z > mesh.base[chest * 3 + 2])) chest = v;
      if (nipple < 0 || fields.fields.nipple[v] > fields.fields.nipple[nipple]) nipple = v;
      if (mesh.regions[v] === 1 && (crown < 0 || y > mesh.base[crown * 3 + 1])) crown = v;
    }
    const art = Uint8Array.from(flat);
    const dot = (texel: number): void => {
      const cx = texel % SIZE;
      const cy = (texel - cx) / SIZE;
      for (let y = cy - 2; y <= cy + 2; y++) for (let x = cx - 2; x <= cx + 2; x++) art.fill(60, (y * SIZE + x) * 3, (y * SIZE + x) * 3 + 3);
    };
    const chestTexel = texelOfVertex(chest, SIZE);
    const nippleTexel = texelOfVertex(nipple, SIZE);
    const crownTexel = texelOfVertex(crown, SIZE);
    dot(chestTexel);
    dot(nippleTexel);
    dot(crownTexel);
    const lifted = liftLineSet(art, SIZE, reference(), { scales: style.fieldScales });
    expect(lifted.data[chestTexel * 3], 'a line on the chest is kept').toBeLessThan(100);
    expect(lifted.data[nippleTexel * 3], 'art nipples are masked out so they never double up').toBe(LINE_NEUTRAL);
    expect(lifted.data[crownTexel * 3], 'the head is left to art transfer').toBe(LINE_NEUTRAL);
  }, 60_000);

  describe('tone matching', () => {
    const TONE = 512;
    /** Art for the reference body: the skin as `artStyle` paints it, in the pack's UV layout. */
    const artOf = (artStyle: typeof style): { rgb: Uint8Array; head: Uint8Array } => {
      const painted = paintSkin(reference(), { size: TONE, fields, underwear: 'none', lines: null, style: artStyle, seed: 5 });
      return { rgb: painted.rgb, head: painted.head };
    };
    /** What a bake leaves where the art never reached: one colour, repeated. */
    const fillBody = (art: { rgb: Uint8Array; head: Uint8Array }, colour: [number, number, number]): Uint8Array => {
      const out = art.rgb.slice();
      for (let i = 0; i < TONE * TONE; i++) if (art.head[i] < 128) out.set(colour, i * 3);
      return out;
    };

    it('leaves the style alone when the art is already in its tone', () => {
      const { match, style: matched } = matchStyleToArt(style, reference(), artOf(style).rgb, TONE, fields);
      expect(match?.source).toBe('body');
      expect(match!.bodyPainted).toBeGreaterThan(0.9);
      expect(match!.gamma).toBeGreaterThan(0.93);
      expect(match!.gamma).toBeLessThan(1.07);
      for (const t of match!.tint) expect(Math.abs(t - 1)).toBeLessThan(0.04);
      for (let k = 0; k < style.ramp.length; k++) for (let c = 0; c < 3; c++) expect(Math.abs(matched.ramp[k][c] - style.ramp[k][c])).toBeLessThan(12);
    }, 60_000);

    it('recovers the complexion and contrast of bare-body art', () => {
      const wanted = retoneStyle(style, 1.5, [0.85, 0.78, 0.72]);
      const { match, style: matched } = matchStyleToArt(style, reference(), artOf(wanted).rgb, TONE, fields);
      expect(match?.source).toBe('body');
      expect(Math.abs(match!.gamma - 1.5)).toBeLessThan(0.12);
      // The middle of the ramp is what the eye reads as the skin's colour.
      const mid = Math.floor(style.ramp.length / 2);
      for (let c = 0; c < 3; c++) expect(Math.abs(matched.ramp[mid][c] - wanted.ramp[mid][c])).toBeLessThan(10);
    }, 60_000);

    it('reads the complexion from the face when the body is dressed', () => {
      const wanted = retoneStyle(style, 1, [0.8, 0.74, 0.7]);
      const art = fillBody(artOf(wanted), [40, 60, 30]);
      const { match, style: matched } = matchStyleToArt(style, reference(), art, TONE, fields);
      expect(match?.source).toBe('face');
      expect(match!.bodyPainted).toBeLessThan(0.05);
      expect(match!.gamma, 'a face cannot say how the body is shaded').toBe(1);
      for (let c = 0; c < 3; c++) expect(Math.abs(match!.tint[c] - [0.8, 0.74, 0.7][c])).toBeLessThan(0.05);
      const mid = Math.floor(style.ramp.length / 2);
      for (let c = 0; c < 3; c++) expect(Math.abs(matched.ramp[mid][c] - wanted.ramp[mid][c])).toBeLessThan(10);
    }, 60_000);

    it('keeps the style and says why when the art shows no skin', () => {
      const flat = new Uint8Array(TONE * TONE * 3).fill(90);
      const result = matchStyleToArt(style, reference(), flat, TONE, fields);
      expect(result.match).toBeNull();
      expect(result.reason).toMatch(/not enough to read a skin tone/);
      expect(result.style).toBe(style);
      const black = matchStyleToArt(style, reference(), new Uint8Array(TONE * TONE * 3), TONE, fields);
      expect(black.match).toBeNull();
    }, 60_000);
  });

  it('moves a texture into an export tile and back', () => {
    const image = new Uint8Array(128 * 128 * 3);
    for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) image.set([x * 2, y * 2, 100], (y * 128 + x) * 3);
    const placement = { uvSource: skinUvBounds(), uvRect: [0.1, 0.2, 0.7, 0.9] as [number, number, number, number] };
    const packed = placeInPackedAtlas(image, 128, 3, placement, 256, [0, 0, 0]);
    expect(packed.data[0]).toBe(0);
    const back = liftFromPackedAtlas(packed.data, 256, 3, placement, 128);
    let worst = 0;
    // Away from the pack's UV border, where the tile ends.
    for (let y = 8; y < 120; y++) for (let x = 8; x < 120; x++) worst = Math.max(worst, Math.abs(back[(y * 128 + x) * 3] - image[(y * 128 + x) * 3]));
    expect(worst).toBeLessThanOrEqual(3);
  });

  it('finds the skin tile of an export, and says so when it cannot', () => {
    const whole = loadMpfbMesh().renderVerts;
    const rect: [number, number, number, number] = [0.006, 0.006, 0.9, 0.89];
    expect(skinPlacement([{ name: 'body.skin', vertCount: 900, uvRect: rect, uvSource: [0.1, 0.1, 0.9, 0.9] }]).uvSource).toEqual([0.1, 0.1, 0.9, 0.9]);
    expect(skinPlacement([{ name: 'body.skin', vertCount: whole, uvRect: rect }]).uvSource).toEqual(skinUvBounds());
    expect(() => skinPlacement([{ name: 'body.skin', vertCount: 900, uvRect: rect }])).toThrow(/Export the body again/);
    expect(() => skinPlacement([{ name: 'hair.eyebrows', vertCount: 10, uvRect: rect }])).toThrow(/body.skin/);
  });

  it('keeps art on the head and on parts that are not skin', () => {
    const whole = loadMpfbMesh().renderVerts;
    const painted = paintSkin(reference(), { size: 256, fields });
    const texture = placeSkinInExportAtlas(
      painted,
      [
        { name: 'body.skin', vertCount: whole, uvRect: [0.006, 0.006, 0.9, 0.88] },
        { name: 'sclera.L', vertCount: 10, uvRect: [0.92, 0.92, 0.98, 0.98] },
      ],
      style,
    );
    const art = new Uint8Array(texture.rgb.length).fill(7);
    const blended = blendArtOverSkin(texture, art);
    const last = texture.size * texture.size - 1;
    expect(texture.art[last], 'outside the skin tile').toBe(255);
    expect(blended[last * 3]).toBe(7);
    const sclera = Math.round(0.95 * 255) * 256 + Math.round(0.95 * 255);
    expect(Array.from(texture.rgb.subarray(sclera * 3, sclera * 3 + 3))).toEqual([236, 230, 222]);
    // Somewhere on the body the rules' paint survives untouched.
    let kept = 0;
    for (let i = 0; i < texture.art.length; i++) if (texture.art[i] === 0 && blended[i * 3] === texture.rgb[i * 3] && blended[i * 3] !== 7) kept++;
    expect(kept).toBeGreaterThan(256 * 256 * 0.3);
  });

  it('writes PNGs it can read back', () => {
    const rgb = new Uint8Array(40 * 30 * 3).map((_, i) => (i * 37) & 0xff);
    const back = decodePng(encodePng({ width: 40, height: 30, channels: 3, data: rgb }));
    expect([back.width, back.height, back.channels]).toEqual([40, 30, 3]);
    expect(Buffer.from(back.data).equals(Buffer.from(rgb))).toBe(true);
    const grey = new Uint8Array(16 * 16).map((_, i) => i);
    expect(Buffer.from(decodePng(encodePng({ width: 16, height: 16, channels: 1, data: grey })).data).equals(Buffer.from(grey))).toBe(true);
    expect(() => decodePng(new Uint8Array(32))).toThrow(/not a PNG/);
    expect(() => encodePng({ width: 4, height: 4, channels: 3, data: new Uint8Array(5) })).toThrow(/is not 4x4x3/);
  });
});
