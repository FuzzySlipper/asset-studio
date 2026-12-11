import * as THREE from 'three';
import { disposeObject3D, loadMeshSource } from './viewer.js';

export interface MeshThumbnailOptions {
  /** Explicit loader format/extension, as for `<as-mesh-viewer format>`. */
  format?: string;
  /** Explicit texture base URL, as for `<as-mesh-viewer texture-base>`. */
  textureBase?: string;
  /** Square output size in pixels. Default 256. */
  size?: number;
  /** Background colour; `null` renders transparent. Default `null`. */
  background?: string | null;
  /** Output image type passed to `canvas.toBlob`. Default `image/webp`. */
  type?: string;
  quality?: number;
}

/**
 * Bump when lighting, framing or output settings change so callers that cache
 * thumbnails (keyed on file content) re-render instead of serving stale images.
 */
export const MESH_THUMBNAIL_VERSION = 3;

let sharedRenderer: THREE.WebGLRenderer | null = null;
let queue: Promise<unknown> = Promise.resolve();

function getRenderer(): THREE.WebGLRenderer {
  if (sharedRenderer && !sharedRenderer.getContext().isContextLost()) return sharedRenderer;
  sharedRenderer?.dispose();
  const canvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  sharedRenderer = renderer;
  return renderer;
}

function buildScene(background: string | null): THREE.Scene {
  // Same lighting rig as the interactive mesh viewer so thumbnails match the stage.
  const scene = new THREE.Scene();
  scene.background = background ? new THREE.Color(background) : null;
  scene.add(new THREE.HemisphereLight(0xf6f3ec, 0x343d4c, 1.55));
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.6);
  keyLight.position.set(2.5, 4.5, 3.5);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(0x9fc2ff, 0.55);
  rimLight.position.set(-2.5, 2.5, -3.0);
  scene.add(rimLight);
  return scene;
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('thumbnail encode failed'))),
      type,
      quality,
    );
  });
}

function textureReady(tex: THREE.Texture): boolean {
  const img = tex.image as { complete?: boolean } | null | undefined;
  if (!img) return false;
  return typeof img.complete === 'boolean' ? img.complete : true;
}

/**
 * Loaders often return before their textures arrive (`TextureLoader.load` is
 * fire-and-forget). The interactive viewer redraws every frame so it catches up; a single
 * thumbnail render would draw untextured, or fully discarded under `alphaTest`. Wait for
 * every material texture to have its image, up to `timeoutMs`.
 */
async function waitForTextures(root: THREE.Object3D, timeoutMs: number): Promise<void> {
  const textures = new Set<THREE.Texture>();
  root.traverse((obj) => {
    const material = (obj as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
    if (!material) return;
    for (const m of Array.isArray(material) ? material : [material]) {
      for (const value of Object.values(m)) {
        if (value instanceof THREE.Texture) textures.add(value);
      }
    }
  });
  const deadline = performance.now() + timeoutMs;
  while ([...textures].some((t) => !textureReady(t)) && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

/** Up to ~4k world-space vertex positions from visible meshes, for framing. */
function sampleWorldPoints(root: THREE.Object3D): THREE.Vector3[] {
  const meshes: THREE.Mesh[] = [];
  let total = 0;
  root.traverseVisible((obj) => {
    if (obj instanceof THREE.Mesh && obj.geometry.getAttribute('position')) {
      meshes.push(obj);
      total += obj.geometry.getAttribute('position').count;
    }
  });
  const stride = Math.max(1, Math.floor(total / 4096));
  const out: THREE.Vector3[] = [];
  for (const mesh of meshes) {
    const pos = mesh.geometry.getAttribute('position');
    for (let i = 0; i < pos.count; i += stride) {
      out.push(new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld));
    }
  }
  return out;
}

/**
 * Re-aim and dolly the camera so the projected vertices fill the frame. The bounding
 * sphere alone leaves long, thin assets (swords, arrows) tiny in a square thumbnail.
 */
function tightenFraming(camera: THREE.PerspectiveCamera, center: THREE.Vector3, points: THREE.Vector3[]): void {
  if (points.length < 2) return;
  const target = center.clone();
  const fill = 0.86;
  const ndc = new THREE.Vector3();
  for (let pass = 0; pass < 3; pass++) {
    camera.updateMatrixWorld(true);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of points) {
      ndc.copy(p).project(camera);
      if (ndc.z > 1) continue;
      minX = Math.min(minX, ndc.x);
      maxX = Math.max(maxX, ndc.x);
      minY = Math.min(minY, ndc.y);
      maxY = Math.max(maxY, ndc.y);
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) return;
    const extent = Math.max(maxX - minX, maxY - minY) / 2;
    if (extent < 1e-6) return;
    const offset = camera.position.clone().sub(target);
    const dist = offset.length();
    // Shift the aim point to the centre of the projected extent (camera-plane offset).
    const halfH = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * dist;
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    const shift = right
      .multiplyScalar(((minX + maxX) / 2) * halfH * camera.aspect)
      .add(up.multiplyScalar(((minY + maxY) / 2) * halfH));
    target.add(shift);
    const nextDist = Math.max(camera.near * 4, dist * (extent / fill));
    camera.position.copy(target).add(offset.normalize().multiplyScalar(nextDist));
    camera.lookAt(target);
  }
  camera.updateMatrixWorld(true);
}

async function renderOnce(src: string, opts: MeshThumbnailOptions): Promise<Blob> {
  const size = Math.max(16, Math.round(opts.size ?? 256));
  const { object } = await loadMeshSource(src, opts.format, opts.textureBase);
  try {
    await waitForTextures(object, 6000);
    const scene = buildScene(opts.background ?? null);
    scene.add(object);
    object.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(object);
    if (box.isEmpty()) throw new Error('mesh has no visible geometry');
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() * 0.5, 1e-4);

    // Three-quarter view matching the viewer's default fit (azimuth 22°, pitch 14°),
    // pulled in tighter since a thumbnail has no grid or toolbar to leave room for.
    const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 500);
    const dist = (radius * 1.15) / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2));
    const az = THREE.MathUtils.degToRad(22);
    const pitch = THREE.MathUtils.degToRad(14);
    camera.position.set(
      center.x + dist * Math.sin(az) * Math.cos(pitch),
      center.y + dist * Math.sin(pitch),
      center.z + dist * Math.cos(az) * Math.cos(pitch),
    );
    camera.near = Math.max(0.001, dist / 150);
    camera.far = Math.max(50, dist * 100);
    camera.updateProjectionMatrix();
    camera.lookAt(center);
    tightenFraming(camera, center, sampleWorldPoints(object));

    const renderer = getRenderer();
    renderer.setSize(size, size, false);
    renderer.setClearColor(0x000000, 0);
    renderer.render(scene, camera);
    return await canvasToBlob(renderer.domElement, opts.type ?? 'image/webp', opts.quality ?? 0.85);
  } finally {
    disposeObject3D(object);
  }
}

/**
 * Render a still three-quarter thumbnail of a mesh to an image Blob.
 *
 * Uses one shared offscreen WebGL context and runs renders one at a time, so a grid of
 * hundreds of cards never exhausts the browser's WebGL context limit. Works through the
 * same loader registry as `<as-mesh-viewer>`, so plugin formats (e.g. `.rstatmsh`) render
 * once their loader is registered.
 */
export function renderMeshThumbnail(src: string, opts: MeshThumbnailOptions = {}): Promise<Blob> {
  const job = queue.then(() => renderOnce(src, opts));
  queue = job.catch(() => undefined);
  return job;
}
