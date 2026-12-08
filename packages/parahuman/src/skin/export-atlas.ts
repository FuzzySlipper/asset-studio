/**
 * Fitting a painted skin to an export: the export packs every part into its own tile of one
 * atlas, so the skin (painted in the mesh pack's UVs) is moved into the `body.skin` tile and the
 * small parts that have no anatomy of their own (eyes, brows) get flat colours by rule.
 */
import { loadMpfbMesh } from '../kernel/pack-reader';
import { placeInPackedAtlas, skinUvBounds, type AtlasPlacement } from './atlas';
import { smoothstep } from './fields';
import type { PaintedSkin } from './paint';
import type { Rgb, SkinStyle } from './style';

/** The fields of an export's `part_ranges` entries this module reads. */
export interface ExportPartRange {
  name: string;
  vertCount: number;
  uvRect?: [number, number, number, number];
  uvSource?: [number, number, number, number];
}

export interface ExportSkinTexture {
  size: number;
  /** sRGB, `size * size * 3` bytes. Parts the rules do not paint (cloth, armour) are mid grey. */
  rgb: Uint8Array;
  /** 0..255: how much each texel should come from art instead: the head, and everything that is not skin. */
  art: Uint8Array;
}

const IRIS: Rgb[] = [
  [92, 70, 48],
  [70, 96, 112],
  [78, 104, 70],
  [60, 44, 34],
];

/** Where the skin sits in an export's atlas. Throws with a way forward when the export cannot say. */
export function skinPlacement(partRanges: ExportPartRange[]): AtlasPlacement {
  const skin = partRanges.find((r) => r.name === 'body.skin');
  if (!skin || !skin.uvRect) throw new Error('This export has no body.skin part with an atlas tile');
  if (skin.uvSource) return { uvSource: skin.uvSource, uvRect: skin.uvRect };
  // Exports from before `uvSource` was recorded: a whole, medium-quality skin is known to span the pack's own UVs.
  if (skin.vertCount === loadMpfbMesh().renderVerts) return { uvSource: skinUvBounds(), uvRect: skin.uvRect };
  throw new Error(
    'This export does not record where its skin UVs came from (uvSource) and its skin is not the whole medium-quality body. Export the body again and retry.',
  );
}

export function placeSkinInExportAtlas(
  painted: PaintedSkin,
  partRanges: ExportPartRange[],
  style: SkinStyle,
  size = painted.size,
): ExportSkinTexture {
  const placement = skinPlacement(partRanges);
  const rgb = placeInPackedAtlas(painted.rgb, painted.size, 3, placement, size, [128, 128, 128]).data;
  const art = placeInPackedAtlas(painted.head, painted.size, 1, placement, size, [255]).data;
  const iris = IRIS[Math.abs(Math.imul(painted.report.seed + 1, 2654435761) >> 8) % IRIS.length];
  const darkest = style.ramp[0];
  const k = size - 1;
  for (const range of partRanges) {
    if (!range.uvRect || range.name === 'body.skin') continue;
    let colour: Rgb | null = null;
    if (range.name.startsWith('sclera')) colour = [236, 230, 222];
    else if (range.name.startsWith('iris')) colour = iris;
    else if (range.name.startsWith('pupil')) colour = [16, 13, 12];
    else if (range.name.startsWith('hair.eyebrow')) colour = [darkest[0] * 0.35, darkest[1] * 0.35, darkest[2] * 0.35];
    if (!colour) continue;
    const [u0, v0, u1, v1] = range.uvRect;
    for (let y = Math.max(0, Math.floor(v0 * k) - 2); y <= Math.min(k, Math.ceil(v1 * k) + 2); y++) {
      for (let x = Math.max(0, Math.floor(u0 * k) - 2); x <= Math.min(k, Math.ceil(u1 * k) + 2); x++) {
        const o = (y * size + x) * 3;
        rgb[o] = colour[0];
        rgb[o + 1] = colour[1];
        rgb[o + 2] = colour[2];
      }
    }
  }
  return { size, rgb, art };
}

/**
 * Keep art where the rules do not reach: the head (a face is a likeness) and every part that is
 * not skin. `artRgb` is the baked art texture for the same export, same size.
 */
export function blendArtOverSkin(texture: ExportSkinTexture, artRgb: Uint8Array): Uint8Array {
  if (artRgb.length !== texture.rgb.length) throw new Error('The art texture and the painted skin are not the same size');
  const out = new Uint8Array(texture.rgb.length);
  for (let i = 0; i < texture.art.length; i++) {
    const w = smoothstep(0.35, 0.8, texture.art[i] / 255);
    for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.round(texture.rgb[i * 3 + c] * (1 - w) + artRgb[i * 3 + c] * w);
  }
  return out;
}
