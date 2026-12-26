import { BufferAttribute, type BufferGeometry, type InterleavedBufferAttribute, type Mesh, type Texture } from 'three';
import type { GarmentTextureEntry } from './parahuman-garments';

type Uv = BufferAttribute | InterleavedBufferAttribute;
type Paint = Pick<GarmentTextureEntry, 'uvLayout' | 'uvBounds'> & { garment?: string };
const MIN_SPAN = 1e-4;

// Keep the unmodified atlas with its drape. Changing paint, tinting or rebinding
// after a fetch must never rescale an already aligned attribute.
const layouts = new WeakMap<BufferGeometry, {
  primary: Uv;
  apron?: BufferAttribute;
  panels?: { paint: Paint; texture?: Texture; uv: Uv };
  aligned?: { source: Uv; min: number; max: number; uv: BufferAttribute };
}>();

// On v2 two-panel maps, horizontal color extrusion continues far outside
// each painted edge. Look for the start of actual detail on all four sides
// near the hem. Leave plain or asymmetric art alone.
export function panelInset(rgba: Uint8ClampedArray, width: number, height: number): number {
  const margins: number[] = [];
  const quarter = Math.floor(width / 4);
  for (let side = 0; side < 4; side++) {
    const recent: boolean[] = [];
    for (let d = 0; d < quarter - 1; d++) {
      const x = side % 2 ? quarter * (side + 1) - 2 - d : quarter * side + d;
      let changes = 0;
      for (let y = 0; y < height; y++) {
        const i = 4 * (y * width + x);
        if (rgba[i] !== rgba[i + 4] || rgba[i + 1] !== rgba[i + 5] || rgba[i + 2] !== rgba[i + 6]) changes++;
      }
      recent.push(changes > height / 2);
      if (recent.length > 6) recent.shift();
      // Four of six columns with detail reject a lone transition in the padding.
      if (recent.filter(Boolean).length >= 4) {
        margins.push((d - 3) / width);
        break;
      }
    }
  }
  if (margins.length !== 4) return 0;
  const low = Math.min(...margins), high = Math.max(...margins);
  return low > 0.04 && high < 0.15 && high - low < 0.016 ? high : 0;
}

// V2 packs four sleeve islands into two rows. Find the common cuff
// boundary in the artwork, ignoring single edges in the extruded gutters.
export function cuffSpan(rgba: Uint8ClampedArray, width: number, height: number): number {
  const ends: number[] = [];
  for (const row of [0.68, 0.885]) {
    for (const start of [0, 0.5]) {
      const x0 = Math.round(width * start);
      const y0 = Math.round((row - 0.025) * height), y1 = Math.round((row + 0.025) * height);
      const recent: boolean[] = [];
      for (let x = Math.floor(width * 0.48); x > 0.10 * width; x--) {
        let varying = 0;
        for (let y = y0; y < y1; y++) {
          const i = (y * width + x0 + x) * 4;
          if (rgba[i] !== rgba[i - 4] || rgba[i + 1] !== rgba[i - 3] || rgba[i + 2] !== rgba[i - 2]) varying++;
        }
        recent.push(varying > 0.4 * (y1 - y0));
        // The gap between the left and right islands can itself have
        // four to six columns of blended extrusion. Require a wider run.
        if (recent.length > 10) recent.shift();
        if (recent.filter(Boolean).length >= 8) {
          ends.push((x + 6) / width);
          break;
        }
      }
    }
  }
  if (ends.length !== 4 || Math.max(...ends) - Math.min(...ends) > 0.025) return 0;
  return Math.min(...ends) - 0.02;
}

const cuffCache = new WeakMap<Texture, number>();
const marginCache = new WeakMap<Texture, number>();
function paintedInset(texture: Texture, hem: number, coat: boolean): number {
  const known = marginCache.get(texture);
  if (known !== undefined && (!coat || cuffCache.has(texture))) return known;
  const image = texture.image as HTMLImageElement;
  if (!image?.width || typeof document === 'undefined') return 0;
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  const stripHeight = Math.max(3, Math.round(image.height * 0.055));
  const start = Math.round((hem + 0.014) * image.height);
  canvas.height = coat ? image.height : stripHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return 0;
  let inset = 0;
  try {
    ctx.drawImage(image, 0, coat ? 0 : -start);
    const strip = ctx.getImageData(0, coat ? start : 0, canvas.width, stripHeight);
    if (coat) cuffCache.set(texture, cuffSpan(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height));
    inset = panelInset(strip.data, strip.width, strip.height);
  } catch {
    // A host can supply a texture without readable pixels. Use its UV metadata.
  }
  marginCache.set(texture, inset);
  return inset;
}

function alignPanels(uv: Uv, hem: number, top: number, inset: number, cuff = 0, vMax = 0): Uv {
  let span = 0, wing = 0;
  let lo = Infinity, side = 0;
  for (let i = 0; i < uv.count; i++) {
    if (uv.getY(i) > top + MIN_SPAN) {
      span = Math.max(span, uv.getX(i) % 0.5 - 0.02);
      wing = Math.max(wing, uv.getY(i) - 0.885);
      continue;
    }
    lo = Math.min(lo, uv.getY(i));
    side = Math.max(side, Math.abs((uv.getX(i) % 0.5) - 0.25));
  }
  if (top - lo <= MIN_SPAN || top - hem <= MIN_SPAN) return uv;
  const scale = Math.min(1, (0.25 - inset) / Math.max(side, MIN_SPAN));
  // Keep the four sleeve origins and the paired front/back seam fixed.
  // The atlas top (vMax) describes sleeve breadth, not the torso height.
  const sx = span > 0 && cuff ? cuff / span : 1;
  const sy = wing > 0 && vMax > 0.885 && vMax <= 0.981 ? (vMax - 0.885) / wing : 1;
  if (scale === 1 && Math.abs(lo - hem) < 0.002 && sx === 1 && sy === 1) return uv;
  const mapped = new BufferAttribute(new Float32Array(uv.count * 2), 2);
  for (let i = 0; i < uv.count; i++) {
    const u = uv.getX(i), v = uv.getY(i);
    const center = u < 0.5 ? 0.25 : 0.75;
    if (v > top + MIN_SPAN) {
      const x = center - 0.23, y = v < 0.78 ? 0.68 : 0.885;
      mapped.setXY(i, x + (u - x) * sx, y + (v - y) * sy);
    } else mapped.setXY(i, center + (u - center) * scale, top - (top - v) * (top - hem) / (top - lo));
  }
  return mapped;
}

const linings = new WeakMap<BufferGeometry, Uv>();

/** Lay out a garment for its artwork, and the lining of thick cloth with it. */
export function layOutGarment(meshes: Readonly<Record<string, Mesh>>, mesh: Mesh, paint?: Paint, texture?: Texture): void {
  applyGarmentUvLayout(mesh.geometry, paint, texture);
  const lining = meshes[`${mesh.name}.lining`]?.geometry, under = lining?.userData.under as Uint32Array | undefined;
  if (!lining || !under) return;
  const own = linings.get(lining) ?? lining.getAttribute('uv'), uv = mesh.geometry.getAttribute('uv');
  linings.set(lining, own);
  if (!uv || uv === layouts.get(mesh.geometry)?.primary) {
    lining.setAttribute('uv', own);
    return;
  }
  const moved = new BufferAttribute(new Float32Array(under.length * 2), 2);
  under.forEach((v, i) => moved.setXY(i, uv.getX(v), uv.getY(v)));
  lining.setAttribute('uv', moved);
}

/** Align the original cut to the artwork, including independently packed coat sleeves. */
export function applyGarmentUvLayout(geometry: BufferGeometry, paint?: Paint, texture?: Texture): void {
  const current = geometry.getAttribute('uv');
  if (!current) return;
  let layout = layouts.get(geometry);
  if (!layout) {
    layout = { primary: current };
    layouts.set(geometry, layout);
  }

  let uv = layout.primary;
  if (paint?.garment === 'apron' && paint.uvLayout === 'v2') {
    // The painted bib occupies the first quarter of this atlas. A broader
    // pattern can otherwise sample the horizontal edge padding on the right.
    // Keep the separately packed neck and waist ties in their original UVs.
    if (!layout.apron) {
      let right = 0;
      for (let i = 0; i < uv.count; i++) if (uv.getX(i) < 0.5) right = Math.max(right, uv.getX(i));
      if (right > 0.25) {
        const mapped = new BufferAttribute(new Float32Array(uv.count * 2), 2);
        for (let i = 0; i < uv.count; i++) {
          const u = uv.getX(i);
          mapped.setXY(i, u < 0.5 ? 0.03 + (u - 0.03) * 0.22 / (right - 0.03) : u, uv.getY(i));
        }
        layout.apron = mapped;
      }
    }
    uv = layout.apron ?? uv;
  } else if (paint?.uvLayout === 'v2' && paint.uvBounds && geometry.hasAttribute('uv_v1') &&
      ['coat', 'waistcoat', 'tunic', 'shirt', 'longsleeve', 'robe'].includes(paint.garment ?? '')) {
    if (layout.panels?.paint !== paint || layout.panels.texture !== texture) {
      const hem = paint.uvBounds.vMin;
      const top = paint.garment === 'waistcoat' ? 0.98 : 0.56;
      const coat = paint.garment === 'coat';
      const inset = texture ? paintedInset(texture, hem, coat) : 0;
      const cuff = coat && texture ? cuffCache.get(texture) : undefined;
      layout.panels = { paint, texture, uv: alignPanels(uv, hem, top, inset, cuff, coat ? paint.uvBounds.vMax : 0) };
    }
    uv = layout.panels.uv;
  } else if (paint && (paint.uvLayout ?? 'v1') === 'v1') {
    // Dual-atlas shells have a separate legacy attribute. Single-atlas
    // garments such as trousers are packed with v1 as their primary UVs.
    const source = geometry.getAttribute('uv_v1') ?? layout.primary;
    uv = source;
    const bounds = paint.uvBounds;
    if (bounds && bounds.vMax - bounds.vMin > MIN_SPAN) {
      const { vMin, vMax } = bounds;
      const cached = layout.aligned;
      if (cached && cached.source === source && cached.min === vMin && cached.max === vMax) {
        uv = cached.uv;
      } else {
        let lo = Infinity, hi = -Infinity;
        for (let i = 0; i < source.count; i++) {
          lo = Math.min(lo, source.getY(i));
          hi = Math.max(hi, source.getY(i));
        }
        if (hi - lo > MIN_SPAN) {
          const scale = (vMax - vMin) / (hi - lo);
          const mapped = new BufferAttribute(new Float32Array(source.count * 2), 2);
          for (let i = 0; i < source.count; i++) {
            mapped.setXY(i, source.getX(i), vMin + (source.getY(i) - lo) * scale);
          }
          layout.aligned = { source, min: vMin, max: vMax, uv: mapped };
          uv = mapped;
        }
      }
    }
  }
  if (current !== uv) geometry.setAttribute('uv', uv);
}
