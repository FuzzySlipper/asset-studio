import {
  fitBoundsCamera,
  interpolateCamera,
  screenToWorld,
  visibleWorldBounds,
  worldToScreen,
  zoomAroundCursor,
} from './camera.js';
import { tryPlaceLabelBox, type LabelBox } from './tile-cache.js';
import type {
  AtlasBounds,
  AtlasCamera,
  AtlasCanvasOptions,
  AtlasDrawContext,
  AtlasFlyToOptions,
  AtlasHitTester,
  AtlasOverlayDraw,
  AtlasPickResult,
  AtlasPin,
  AtlasPinLayerOptions,
  AtlasRasterLayer,
  AtlasViewport,
} from './types.js';

export interface AtlasCanvasHandle {
  canvas: HTMLCanvasElement;
  getCamera: () => AtlasCamera;
  getViewport: () => AtlasViewport;
  setCamera: (cam: AtlasCamera, opts?: { emitSettled?: boolean }) => void;
  fit: (bounds?: AtlasBounds, paddingPx?: number) => void;
  flyTo: (opts: AtlasFlyToOptions) => void;
  setRasterLayer: (layer: AtlasRasterLayer) => void;
  removeRasterLayer: (id: string) => void;
  setPins: (pins: AtlasPin[], opts?: AtlasPinLayerOptions) => void;
  addOverlay: (id: string, zIndex: number, draw: AtlasOverlayDraw) => () => void;
  addHitTester: (id: string, tester: AtlasHitTester) => () => void;
  redraw: () => void;
  dispose: () => void;
}

/**
 * Mounts a high-DPI 2D pan/zoom Atlas canvas supporting:
 * - Cursor-anchored wheel zoom, pointer-capture drag pan (>3px click threshold), smooth `flyTo`
 * - Ordered raster layer stack, composable overlay draw callbacks
 * - High-density pin renderer (15k+ pins with `fastDotMode` + AABB label collision avoidance)
 * - Pluggable spatial picking (`addHitTester`) + camera settle callback for URL sync
 */
export function mountAtlasCanvas(container: HTMLElement, options: AtlasCanvasOptions): AtlasCanvasHandle {
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'width:100%;height:100%;display:block;touch-action:none;cursor:grab;';
  container.innerHTML = '';
  container.appendChild(canvas);

  const ctx = canvas.getContext('2d')!;
  const wheelFactor = options.wheelFactor ?? 1.2;
  const minZoom = options.minZoom ?? 1e-5;
  const maxZoom = options.maxZoom ?? 256;
  const background = options.background ?? '#0e131a';

  let width = Math.max(1, container.clientWidth || 640);
  let height = Math.max(1, container.clientHeight || 420);
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  let camera: AtlasCamera = fitBoundsCamera(options.bounds, width, height, 16, minZoom, maxZoom);
  if (options.initialCamera) {
    camera = {
      cx: options.initialCamera.cx ?? camera.cx,
      cy: options.initialCamera.cy ?? camera.cy,
      zoom: options.initialCamera.zoom ?? camera.zoom,
    };
  }

  const rasters = new Map<string, AtlasRasterLayer>();
  const overlays = new Map<string, { zIndex: number; draw: AtlasOverlayDraw }>();
  const hitTesters = new Map<string, AtlasHitTester>();
  let pins: AtlasPin[] = [];
  let pinOpts: AtlasPinLayerOptions = {};

  let dirty = true;
  let disposed = false;
  let rafId = 0;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let flyAnim: { from: AtlasCamera; to: AtlasCamera; startMs: number; durationMs: number } | null = null;

  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragCamX = 0;
  let dragCamY = 0;
  let movedPx = 0;

  const currentViewport = (): AtlasViewport => ({
    width,
    height,
    dpr,
    camera,
    visibleBounds: visibleWorldBounds(camera, width, height),
  });

  const scheduleSettle = () => {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      if (!disposed) options.onCameraSettled?.(camera, currentViewport());
    }, 150);
  };

  const syncSize = () => {
    width = Math.max(1, container.clientWidth || 640);
    height = Math.max(1, container.clientHeight || 420);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    dirty = true;
  };
  syncSize();

  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
  ro?.observe(container);

  const drawPins = (drawCtx: AtlasDrawContext) => {
    if (!pins.length) return;
    const { viewport } = drawCtx;
    const vb = viewport.visibleBounds;
    const pad = 6 / viewport.camera.zoom;
    const visible: AtlasPin[] = [];
    for (const p of pins) {
      if (p.x >= vb.minX - pad && p.x <= vb.maxX + pad && p.y >= vb.minY - pad && p.y <= vb.maxY + pad) {
        visible.push(p);
      }
    }
    const fastDot =
      visible.length > (pinOpts.fastDotThreshold ?? 1800) &&
      viewport.camera.zoom < (pinOpts.fastDotMaxZoom ?? 3.0);

    for (const p of visible) {
      const [sx, sy] = drawCtx.worldToScreen(p.x, p.y);
      const r = p.radius ?? 3.5;
      ctx.fillStyle = p.color || '#e4a94c';
      if (fastDot && p.shape !== 'diamond') {
        ctx.fillRect(sx - 1.5, sy - 1.5, 3, 3);
      } else if (p.shape === 'diamond') {
        ctx.beginPath();
        ctx.moveTo(sx, sy - r - 1);
        ctx.lineTo(sx + r + 1, sy);
        ctx.lineTo(sx, sy + r + 1);
        ctx.lineTo(sx - r - 1, sy);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.65)';
        ctx.lineWidth = 1;
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.65)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    const maxLabels = pinOpts.maxLabels ?? 70;
    const labelCandidates = visible
      .filter((p) => p.label && (p.minLabelZoom === undefined || viewport.camera.zoom >= p.minLabelZoom))
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

    if (labelCandidates.length > 0) {
      const placed: LabelBox[] = [];
      ctx.font = '600 11px system-ui, sans-serif';
      ctx.textBaseline = 'middle';
      for (const p of labelCandidates) {
        if (placed.length >= maxLabels) break;
        const [sx, sy] = drawCtx.worldToScreen(p.x, p.y);
        const w = ctx.measureText(p.label!).width;
        const lx = sx + (p.radius ?? 4) + 4;
        const box: LabelBox = { x0: lx, y0: sy - 7, x1: lx + w, y1: sy + 7 };
        if (!tryPlaceLabelBox(placed, box)) continue;
        ctx.fillStyle = 'rgba(10,14,20,0.72)';
        ctx.fillRect(box.x0 - 2, box.y0, w + 4, 14);
        ctx.fillStyle = '#eef2f8';
        ctx.fillText(p.label!, lx, sy);
      }
    }
  };

  const renderFrame = () => {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, width, height);

    const vp = currentViewport();
    const w2s = (wx: number, wy: number) => worldToScreen(wx, wy, camera, width, height);
    const s2w = (sx: number, sy: number) => screenToWorld(sx, sy, camera, width, height);

    // 1. Raster layers sorted by zIndex
    const sortedRasters = Array.from(rasters.values())
      .filter((l) => l.visible !== false)
      .sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
    for (const layer of sortedRasters) {
      const [x0, y0] = w2s(layer.bounds.minX, layer.bounds.minY);
      const [x1, y1] = w2s(layer.bounds.maxX, layer.bounds.maxY);
      ctx.save();
      ctx.globalAlpha = layer.opacity ?? 1;
      ctx.imageSmoothingEnabled = Boolean(layer.smoothing);
      ctx.drawImage(layer.source, x0, y0, x1 - x0, y1 - y0);
      ctx.restore();
    }

    const drawCtx: AtlasDrawContext = { ctx, viewport: vp, worldToScreen: w2s, screenToWorld: s2w };

    // 2. Composable overlays sorted by zIndex
    const sortedOverlays = Array.from(overlays.values()).sort((a, b) => a.zIndex - b.zIndex);
    for (const ov of sortedOverlays) {
      ctx.save();
      ov.draw(drawCtx);
      ctx.restore();
    }

    // 3. Pin layer
    drawPins(drawCtx);
  };

  const runHitTest = (sx: number, sy: number): { hit: AtlasPickResult | null; wx: number; wy: number } => {
    const vp = currentViewport();
    const [wx, wy] = screenToWorld(sx, sy, camera, width, height);

    // Nearest visible pin within 10px
    let bestPin: AtlasPin | null = null;
    let bestD2 = 100;
    for (const p of pins) {
      const [px, py] = worldToScreen(p.x, p.y, camera, width, height);
      const d2 = (px - sx) ** 2 + (py - sy) ** 2;
      if (d2 <= bestD2) {
        bestD2 = d2;
        bestPin = p;
      }
    }
    if (bestPin) {
      return {
        hit: { kind: bestPin.category || 'pin', id: bestPin.id, label: bestPin.label, wx: bestPin.x, wy: bestPin.y, data: bestPin.data },
        wx,
        wy,
      };
    }

    for (const tester of hitTesters.values()) {
      const h = tester(sx, sy, wx, wy, vp);
      if (h) return { hit: h, wx, wy };
    }
    return { hit: null, wx, wy };
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    flyAnim = null;
    dragging = true;
    movedPx = 0;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragCamX = camera.cx;
    dragCamY = camera.cy;
    canvas.setPointerCapture(e.pointerId);
    canvas.style.cursor = 'grabbing';
  };

  const onPointerMove = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    if (dragging) {
      const dx = e.clientX - dragStartX;
      const dy = e.clientY - dragStartY;
      movedPx = Math.max(movedPx, Math.hypot(dx, dy));
      camera = {
        cx: dragCamX - dx / camera.zoom,
        cy: dragCamY - dy / camera.zoom,
        zoom: camera.zoom,
      };
      dirty = true;
      options.onCameraChange?.(camera, currentViewport());
      scheduleSettle();
      return;
    }
    if (options.onHover) {
      const { hit, wx, wy } = runHitTest(sx, sy);
      options.onHover(hit, wx, wy);
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    canvas.style.cursor = 'grab';
    if (movedPx <= 3 && options.onPick) {
      const rect = canvas.getBoundingClientRect();
      const { hit, wx, wy } = runHitTest(e.clientX - rect.left, e.clientY - rect.top);
      options.onPick(hit, wx, wy);
    }
  };

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    flyAnim = null;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? wheelFactor : 1 / wheelFactor;
    camera = zoomAroundCursor(camera, sx, sy, factor, width, height, minZoom, maxZoom);
    dirty = true;
    options.onCameraChange?.(camera, currentViewport());
    scheduleSettle();
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });

  const tick = (now: number) => {
    if (disposed) return;
    if (flyAnim) {
      const t = (now - flyAnim.startMs) / Math.max(1, flyAnim.durationMs);
      camera = interpolateCamera(flyAnim.from, flyAnim.to, t);
      dirty = true;
      options.onCameraChange?.(camera, currentViewport());
      if (t >= 1) {
        camera = flyAnim.to;
        flyAnim = null;
        scheduleSettle();
      }
    }
    if (dirty) {
      dirty = false;
      renderFrame();
    }
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);

  return {
    canvas,
    getCamera: () => ({ ...camera }),
    getViewport: currentViewport,
    setCamera: (next, opts) => {
      flyAnim = null;
      camera = { ...next, zoom: Math.max(minZoom, Math.min(maxZoom, next.zoom)) };
      dirty = true;
      options.onCameraChange?.(camera, currentViewport());
      if (opts?.emitSettled) scheduleSettle();
    },
    fit: (bounds = options.bounds, paddingPx = 16) => {
      flyAnim = null;
      camera = fitBoundsCamera(bounds, width, height, paddingPx, minZoom, maxZoom);
      dirty = true;
      options.onCameraChange?.(camera, currentViewport());
      scheduleSettle();
    },
    flyTo: (opts) => {
      const target = opts.bounds
        ? fitBoundsCamera(opts.bounds, width, height, opts.paddingPx ?? 24, minZoom, maxZoom)
        : {
            cx: opts.cx ?? camera.cx,
            cy: opts.cy ?? camera.cy,
            zoom: Math.max(minZoom, Math.min(maxZoom, opts.zoom ?? camera.zoom)),
          };
      const dur = opts.durationMs ?? 360;
      if (dur <= 0) {
        camera = target;
        flyAnim = null;
        dirty = true;
        options.onCameraChange?.(camera, currentViewport());
        scheduleSettle();
        return;
      }
      flyAnim = { from: { ...camera }, to: target, startMs: performance.now(), durationMs: dur };
      dirty = true;
    },
    setRasterLayer: (layer) => {
      rasters.set(layer.id, layer);
      dirty = true;
    },
    removeRasterLayer: (id) => {
      rasters.delete(id);
      dirty = true;
    },
    setPins: (nextPins, opts) => {
      pins = nextPins;
      if (opts) pinOpts = opts;
      dirty = true;
    },
    addOverlay: (id, zIndex, draw) => {
      overlays.set(id, { zIndex, draw });
      dirty = true;
      return () => {
        overlays.delete(id);
        dirty = true;
      };
    },
    addHitTester: (id, tester) => {
      hitTesters.set(id, tester);
      return () => {
        hitTesters.delete(id);
      };
    },
    redraw: () => {
      dirty = true;
    },
    dispose: () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      if (settleTimer) clearTimeout(settleTimer);
      ro?.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      container.innerHTML = '';
    },
  };
}
