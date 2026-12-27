/** About what colour surfaces are, for drawing pieces flat. */
import type { SurfaceSetSpec } from './model.js';
import type { PixelPicture } from './bake.js';
import { shownOf } from './picture-cut.js';
import type { TextureSource } from './stage.js';
import { besideFile, type ModelBody } from './voxel-model.js';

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

/** The pixels of the pictures that surfaces of a set have, by texture; those that are not found are left out. */
export async function picturesOf(set: SurfaceSetSpec | null, surfaces: Iterable<string>, pixels: (texture: string) => Promise<PixelPicture | null>): Promise<Record<string, PixelPicture>> {
  const ids = [...new Set([...surfaces].map((name) => set?.surfaces[name]?.texture).filter((id): id is string => Boolean(id)))];
  const found = await Promise.all(ids.map(async (id) => [id, await pixels(id)] as const));
  return Object.fromEntries(found.filter((one): one is [string, PixelPicture] => one[1] !== null));
}

/** Reads pictures as pixels, each once: textures by their ids, or images by their paths. */
export function pixelReader(textures: TextureSource, of: 'texture' | 'image' = 'texture'): (name: string) => Promise<PixelPicture | null> {
  const kept = new Map<string, Promise<PixelPicture | null>>();
  const read = async (name: string): Promise<PixelPicture | null> => {
    const texture = await textures(name, of).catch(() => null);
    const image = texture?.image as (CanvasImageSource & { width: number; height: number }) | undefined;
    if (!image) return null;
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ink = canvas.getContext('2d', { willReadFrequently: true })!;
    ink.drawImage(image, 0, 0);
    texture!.dispose();
    return ink.getImageData(0, 0, image.width, image.height);
  };
  return (name) => {
    let picture = kept.get(name);
    if (!picture) {
      kept.set(name, (picture = read(name)));
      // One that is not there yet may be by the next time.
      void picture.then((found) => found || kept.delete(name));
    }
    return picture;
  };
}

/** What a model's pictures show, by their names. `file` is the model's, for the paths of its images. */
export async function imagesOf(body: ModelBody, file: string, pixels: (path: string) => Promise<PixelPicture | null>): Promise<Record<string, PixelPicture>> {
  const found = await Promise.all(
    Object.entries(body.pictures ?? {}).map(async ([name, spec]) => {
      const image = spec.image ? await pixels(besideFile(file, spec.image)) : null;
      return image && ([name, shownOf(spec, image)] as const);
    }),
  );
  return Object.fromEntries(found.filter((one) => one !== null));
}
