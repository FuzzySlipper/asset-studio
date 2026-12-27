/** The colours of a picture as surfaces, and what a tint makes of a texture. */
import type { PixelPicture } from './bake.js';
import { hexOfLight, labOf, meanOf } from './matcher.js';
import type { SurfaceSetSpec, SurfaceSpec } from './model.js';
import { OPAQUE } from './pixels.js';
import { LINEAR, linearHex, type Rgb } from './tones.js';

export interface PaletteColor {
  name: string;
  color: string;
  /** Of the drawn pixels, 0 to 1. */
  share: number;
  /** The colour is brighter than the texture under it can show. */
  clipped?: boolean;
  surface: SurfaceSpec;
}

const HUES: [number, string][] = [[20, 'pink'], [48, 'red'], [75, 'orange'], [115, 'yellow'], [165, 'green'], [215, 'teal'], [280, 'blue'], [325, 'purple'], [361, 'pink']];

/** A word or two for a colour, that can be part of an id. */
export function colorName(light: Rgb): string {
  const [bright, a, b] = labOf(light);
  const strength = Math.hypot(a, b);
  if (strength < 0.025) return bright < 0.25 ? 'black' : bright < 0.45 ? 'dark_grey' : bright < 0.7 ? 'grey' : bright < 0.9 ? 'light_grey' : 'white';
  const angle = ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  let hue = HUES.find(([to]) => angle < to)![1];
  if ((hue === 'orange' || hue === 'yellow') && bright < 0.62 && strength < 0.13) hue = 'brown';
  else if (hue === 'red' && bright < 0.5 && strength < 0.09) hue = 'brown';
  else if ((hue === 'orange' || hue === 'yellow') && strength < 0.07) hue = 'tan';
  return bright < 0.4 ? `dark_${hue}` : bright > 0.8 && hue !== 'yellow' && hue !== 'tan' ? `light_${hue}` : hue;
}

/**
 * The colours that say the most of a picture, the most common first, each as an entry of a surface set. Over a texture, whose
 * pixels are given, the tint is what makes the two together the colour that was seen.
 */
export function samplePalette(picture: PixelPicture, count: number, texture?: { id: string; picture?: PixelPicture; size?: [number, number] }): PaletteColor[] {
  const seen = new Map<number, number>();
  let drawn = 0;
  for (let at = 0; at < picture.width * picture.height; at += 1) {
    if (picture.data[at * 4 + 3] < OPAQUE) continue;
    drawn += 1;
    const key = picture.data[at * 4] + 256 * (picture.data[at * 4 + 1] + 256 * picture.data[at * 4 + 2]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  if (!drawn) throw new Error('nothing is drawn on the picture');
  const colors = [...seen].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([key, weight]) => {
    const light: Rgb = [LINEAR[key % 256], LINEAR[(key >> 8) % 256], LINEAR[key >> 16]];
    return { light, lab: labOf(light), weight };
  });
  const far = (a: Rgb, b: Rgb) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 * 2 + (a[2] - b[2]) ** 2 * 2;
  // Starts from the most common colour, then from whichever says the most that those before it do not.
  const middles: Rgb[] = [colors[0].lab];
  while (middles.length < Math.min(count, colors.length)) {
    let [next, most] = [colors[0], -1];
    for (const one of colors) {
      const worth = Math.min(...middles.map((middle) => far(one.lab, middle))) * Math.sqrt(one.weight);
      if (worth > most) [next, most] = [one, worth];
    }
    if (most <= 0) break;
    middles.push(next.lab);
  }
  let groups: (typeof colors)[] = [];
  for (let round = 0; round < 12; round += 1) {
    groups = middles.map(() => []);
    for (const one of colors) {
      let best = 0;
      middles.forEach((middle, at) => far(one.lab, middle) < far(one.lab, middles[best]) && (best = at));
      groups[best].push(one);
    }
    groups.forEach((group, at) => {
      const weight = group.reduce((sum, one) => sum + one.weight, 0);
      if (weight) middles[at] = [0, 1, 2].map((part) => group.reduce((sum, one) => sum + one.lab[part] * one.weight, 0) / weight) as Rgb;
    });
  }
  const under = texture?.picture ? meanOf(texture.picture) : null;
  const taken = new Set<string>();
  return groups
    .filter((group) => group.length)
    .map((group) => {
      const weight = group.reduce((sum, one) => sum + one.weight, 0);
      return { weight, light: [0, 1, 2].map((part) => group.reduce((sum, one) => sum + one.light[part] * one.weight, 0) / weight) as Rgb };
    })
    .sort((a, b) => b.weight - a.weight)
    .map(({ weight, light }) => {
      const word = colorName(light);
      let name = word;
      for (let number = 2; taken.has(name); number += 1) name = `${word}_${number}`;
      taken.add(name);
      const tint = under ? (light.map((part, at) => part / Math.max(under[at], 0.004)) as Rgb) : light;
      return {
        name,
        color: hexOfLight(light),
        share: weight / drawn,
        ...(tint.some((part) => part > 1.02) ? { clipped: true } : {}),
        surface: { ...(texture ? { texture: texture.id, ...(texture.size ? { size: texture.size } : {}) } : {}), color: hexOfLight(tint.map((part) => Math.min(1, part)) as Rgb), roughness: 0.9 },
      };
    });
}

/** What a surface looks like as a whole: its texture's mean colour times its tint, as a colour. */
export function effectiveColor(spec: SurfaceSpec, picture: PixelPicture | null | undefined): string {
  if (spec.glow !== undefined) return hexOfLight(linearHex(spec.glow, '#ffffff'));
  const tint = linearHex(spec.color, '#ffffff');
  return hexOfLight(picture ? (meanOf(picture).map((part, at) => part * tint[at]) as Rgb) : tint);
}

/** From how bright on a tint asks for a bright surface, and the shares by which a texture spoils it: as `muddied` in tint.go. */
const BRIGHT_TINT = 0.55;
const PALE_TINT = 0.05;
const DARK_TEXTURE = 0.36;
const STRONG_TEXTURE = 0.1;

/**
 * Why a surface is not the colour its tint says, or null where it is near enough: a tint only takes light away, so over a texture
 * that is dark, or strongly of another colour, a bright one comes out as mud.
 */
export function muddied(spec: SurfaceSpec | undefined, mean: Rgb | null): 'dark' | 'colored' | null {
  if (!spec?.color || !mean || spec.glow !== undefined) return null;
  const [tint, under] = [labOf(linearHex(spec.color, '#ffffff')), labOf(mean)];
  if (tint[0] < BRIGHT_TINT || Math.hypot(tint[1], tint[2]) < PALE_TINT) return null;
  if (under[0] < DARK_TEXTURE) return 'dark';
  // Of the same colour it only gets stronger.
  const strength = Math.hypot(under[1], under[2]);
  const along = (tint[1] * under[1] + tint[2] * under[2]) / (Math.hypot(tint[1], tint[2]) * Math.max(strength, 1e-6));
  return strength > STRONG_TEXTURE && along < 0.7 ? 'colored' : null;
}

/** The surfaces of a set that come out as mud. */
export function muddySurfaces(set: SurfaceSetSpec, pictures: Readonly<Record<string, PixelPicture>>): string[] {
  return Object.keys(set.surfaces).filter((name) => {
    const picture = pictures[set.surfaces[name].texture ?? ''];
    return picture !== undefined && muddied(set.surfaces[name], meanOf(picture)) !== null;
  });
}
