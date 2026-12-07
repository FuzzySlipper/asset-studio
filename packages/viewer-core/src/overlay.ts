export interface OverlayCanvasHandle {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  resize(): void;
  clear(): void;
  dispose(): void;
}

/**
 * Creates a DPR-aware transparent 2D overlay canvas mounted over a stage container
 * for skeleton joints, socket gizmo labels, safe-frame guides, or defect boxes.
 */
export function createOverlayCanvas(container: HTMLElement, zIndex = 4): OverlayCanvasHandle {
  const canvas = document.createElement('canvas');
  canvas.style.position = 'absolute';
  canvas.style.inset = '0';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.pointerEvents = 'none';
  canvas.style.zIndex = String(zIndex);

  const pos = getComputedStyle(container).position;
  if (pos === 'static') {
    container.style.position = 'relative';
  }
  container.appendChild(canvas);

  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not acquire 2D context for overlay canvas');
  }

  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  resize();
  const observer = new ResizeObserver(resize);
  observer.observe(container);

  return {
    canvas,
    ctx,
    resize,
    clear() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    },
    dispose() {
      observer.disconnect();
      canvas.remove();
    },
  };
}
