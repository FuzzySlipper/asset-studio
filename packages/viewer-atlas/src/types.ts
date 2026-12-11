export interface AtlasBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/**
 * 2D Atlas camera: `(cx, cy)` in world coordinates (world metres for Wandering,
 * map pixels for Dagger) and `zoom` in CSS screen pixels per world unit
 * (`unitsPerPixel = 1 / zoom`, matching Wandering's `metresPerPixel`).
 */
export interface AtlasCamera {
  cx: number;
  cy: number;
  zoom: number;
}

export interface AtlasViewport {
  width: number;
  height: number;
  dpr: number;
  camera: AtlasCamera;
  visibleBounds: AtlasBounds;
}

export interface AtlasRasterLayer {
  id: string;
  source: CanvasImageSource;
  bounds: AtlasBounds;
  opacity?: number;
  smoothing?: boolean;
  visible?: boolean;
  zIndex?: number;
}

export interface AtlasPin {
  id: string;
  x: number;
  y: number;
  label?: string;
  category?: string;
  color?: string;
  shape?: 'dot' | 'diamond' | 'square';
  radius?: number;
  minLabelZoom?: number;
  priority?: number;
  data?: unknown;
}

export interface AtlasPinLayerOptions {
  fastDotThreshold?: number;
  fastDotMaxZoom?: number;
  maxLabels?: number;
}

export interface AtlasDrawContext {
  ctx: CanvasRenderingContext2D;
  viewport: AtlasViewport;
  worldToScreen: (wx: number, wy: number) => [number, number];
  screenToWorld: (sx: number, sy: number) => [number, number];
}

export type AtlasOverlayDraw = (draw: AtlasDrawContext) => void;

export interface AtlasPickResult {
  kind: string;
  id: string;
  label?: string;
  wx: number;
  wy: number;
  data?: unknown;
}

export type AtlasHitTester = (
  sx: number,
  sy: number,
  wx: number,
  wy: number,
  viewport: AtlasViewport,
) => AtlasPickResult | null;

export interface AtlasFlyToOptions {
  bounds?: AtlasBounds;
  cx?: number;
  cy?: number;
  zoom?: number;
  durationMs?: number;
  paddingPx?: number;
}

export interface AtlasCanvasOptions {
  bounds: AtlasBounds;
  initialCamera?: Partial<AtlasCamera>;
  minZoom?: number;
  maxZoom?: number;
  wheelFactor?: number;
  background?: string;
  onCameraChange?: (camera: AtlasCamera, viewport: AtlasViewport) => void;
  onCameraSettled?: (camera: AtlasCamera, viewport: AtlasViewport) => void;
  onPick?: (hit: AtlasPickResult | null, wx: number, wy: number) => void;
  onHover?: (hit: AtlasPickResult | null, wx: number, wy: number) => void;
}
