import { BufferAttribute, type BufferGeometry, type InterleavedBufferAttribute } from 'three';
import type { GarmentTextureEntry } from './parahuman-editor';

type Uv = BufferAttribute | InterleavedBufferAttribute;
type Paint = Pick<GarmentTextureEntry, 'uvLayout' | 'uvBounds'>;
const MIN_SPAN = 1e-4;

// Keep the unmodified atlas with its drape. Changing paint, tinting or rebinding
// after a fetch must never rescale an already aligned attribute.
const layouts = new WeakMap<BufferGeometry, {
  primary: Uv;
  aligned?: { source: Uv; min: number; max: number; uv: BufferAttribute };
}>();

/** Use the artwork's vertical range, preserving the authored U positions of both cuffs. */
export function applyGarmentUvLayout(geometry: BufferGeometry, paint?: Paint): void {
  const current = geometry.getAttribute('uv');
  if (!current) return;
  let layout = layouts.get(geometry);
  if (!layout) {
    layout = { primary: current };
    layouts.set(geometry, layout);
  }

  let uv = layout.primary;
  if (paint && (paint.uvLayout ?? 'v1') === 'v1') {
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
