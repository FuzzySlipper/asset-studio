/** About what colour surfaces are, for drawing pieces flat. */
import type { SurfaceSetSpec } from './model.js';
import type { TextureSource } from './stage.js';

type Rgb = readonly [number, number, number];

function hex(color: string | undefined): Rgb | null {
  const digits = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color ?? '')?.[1];
  if (!digits) return null;
  const wide = digits.length === 3 ? [...digits].map((digit) => digit + digit).join('') : digits;
  return [0, 2, 4].map((at) => parseInt(wide.slice(at, at + 2), 16)) as unknown as Rgb;
}

export class SurfaceColors {
  private readonly means = new Map<string, Rgb | null>();

  constructor(
    private readonly textures: TextureSource,
    /** Told when a picture is in and colours are better known. */
    private readonly onlearned: () => void,
  ) {}

  /** The colour of a surface, `light` 1 as it is and less for darker. */
  of(set: SurfaceSetSpec, name: string, light = 1): string {
    const surface = set.surfaces[name];
    if (!surface) return '#ff00ff';
    const tint = hex(surface.glow) ?? hex(surface.color) ?? [255, 255, 255];
    const mean = (surface.texture && !surface.glow && this.mean(surface.texture)) || [150, 150, 150];
    const plain = surface.glow || !surface.texture;
    return `rgb(${tint.map((part, at) => Math.round(Math.min(255, (plain ? part : (part * mean[at]) / 255) * light))).join(', ')})`;
  }

  private mean(texture: string): Rgb | null {
    const known = this.means.get(texture);
    if (known !== undefined) return known;
    this.means.set(texture, null);
    void this.textures(texture)
      .then((picture) => {
        const image = picture?.image as CanvasImageSource | undefined;
        if (!image) return;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 16;
        const ink = canvas.getContext('2d', { willReadFrequently: true })!;
        ink.drawImage(image, 0, 0, 16, 16);
        const { data } = ink.getImageData(0, 0, 16, 16);
        const sum = [0, 0, 0];
        for (let at = 0; at < data.length; at += 1) if (at % 4 < 3) sum[at % 4] += data[at];
        // A little lighter than it is, or dark metals tell nothing apart.
        this.means.set(texture, sum.map((part) => Math.min(255, (part / 256) * 1.35 + 14)) as unknown as Rgb);
        this.onlearned();
      })
      .catch(() => undefined);
    return null;
  }
}
