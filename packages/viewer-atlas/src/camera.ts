import type { AtlasBounds, AtlasCamera } from './types.js';

export function worldToScreen(
  wx: number,
  wy: number,
  cam: AtlasCamera,
  width: number,
  height: number,
): [number, number] {
  return [(wx - cam.cx) * cam.zoom + width * 0.5, (wy - cam.cy) * cam.zoom + height * 0.5];
}

export function screenToWorld(
  sx: number,
  sy: number,
  cam: AtlasCamera,
  width: number,
  height: number,
): [number, number] {
  return [(sx - width * 0.5) / cam.zoom + cam.cx, (sy - height * 0.5) / cam.zoom + cam.cy];
}

export function visibleWorldBounds(cam: AtlasCamera, width: number, height: number): AtlasBounds {
  const halfW = (width * 0.5) / cam.zoom;
  const halfH = (height * 0.5) / cam.zoom;
  return {
    minX: cam.cx - halfW,
    maxX: cam.cx + halfW,
    minY: cam.cy - halfH,
    maxY: cam.cy + halfH,
  };
}

/**
 * Zooms camera by `factor` while keeping the world point under cursor `(sx, sy)` anchored
 * to the exact same screen pixel.
 */
export function zoomAroundCursor(
  cam: AtlasCamera,
  sx: number,
  sy: number,
  factor: number,
  width: number,
  height: number,
  minZoom: number,
  maxZoom: number,
): AtlasCamera {
  const nextZoom = Math.max(minZoom, Math.min(maxZoom, cam.zoom * factor));
  if (nextZoom === cam.zoom) return cam;
  const [wx, wy] = screenToWorld(sx, sy, cam, width, height);
  return {
    cx: wx - (sx - width * 0.5) / nextZoom,
    cy: wy - (sy - height * 0.5) / nextZoom,
    zoom: nextZoom,
  };
}

export function fitBoundsCamera(
  bounds: AtlasBounds,
  width: number,
  height: number,
  paddingPx = 16,
  minZoom = 1e-6,
  maxZoom = 1e6,
): AtlasCamera {
  const bw = Math.max(1e-6, bounds.maxX - bounds.minX);
  const bh = Math.max(1e-6, bounds.maxY - bounds.minY);
  const availW = Math.max(1, width - paddingPx * 2);
  const availH = Math.max(1, height - paddingPx * 2);
  const zoom = Math.max(minZoom, Math.min(maxZoom, Math.min(availW / bw, availH / bh)));
  return {
    cx: (bounds.minX + bounds.maxX) * 0.5,
    cy: (bounds.minY + bounds.maxY) * 0.5,
    zoom,
  };
}

export function easeOutCubic(t: number): number {
  const u = Math.max(0, Math.min(1, t));
  return 1 - (1 - u) * (1 - u) * (1 - u);
}

export function interpolateCamera(a: AtlasCamera, b: AtlasCamera, t: number): AtlasCamera {
  const e = easeOutCubic(t);
  return {
    cx: a.cx + (b.cx - a.cx) * e,
    cy: a.cy + (b.cy - a.cy) * e,
    zoom: a.zoom + (b.zoom - a.zoom) * e,
  };
}

/** Compact URL encoding/decoding (`cam=cx,cy,zoom`) for shareable atlas views. */
export function encodeAtlasCamera(cam: AtlasCamera, decimals = 2): string {
  const f = (n: number) => Number(n.toFixed(decimals));
  return `${f(cam.cx)},${f(cam.cy)},${Number(cam.zoom.toPrecision(5))}`;
}

export function decodeAtlasCamera(raw: string | null | undefined): AtlasCamera | null {
  if (!raw) return null;
  const parts = raw.split(',').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n)) || parts[2] <= 0) {
    return null;
  }
  return { cx: parts[0], cy: parts[1], zoom: parts[2] };
}
