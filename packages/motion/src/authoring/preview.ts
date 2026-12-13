/**
 * Rendered motion previews (docs/motion/authoring-v1.md "Previews"): pose a control rig at chosen times,
 * render it from named directions or an azimuth/elevation, and lay the cells out on a labelled contact
 * sheet. Browser-only at call time (WebGL + 2D canvas); shared by `studio motion preview` (headless
 * Chromium) and the Motion Studio Author tab.
 */
import {
  AmbientLight,
  AnimationMixer,
  ArrowHelper,
  Box3,
  Color,
  DirectionalLight,
  GridHelper,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Sphere,
  Vector2,
  Vector3,
  WebGLRenderer,
  type AnimationClip,
  type Material,
  type Object3D,
} from 'three';
import { createCollisionChecker } from './collision.js';
import { compileMotion, evaluateMotionAt, type MotionSpec } from './spec.js';
import type { ClampReport, ControlRig } from './control-rig.js';
import type { ControlValues } from './types.js';

export interface PreviewView {
  label: string;
  /** Degrees around the character. 0 = camera in front (character faces the camera); positive = the camera moves to the character's left. */
  azimuth: number;
  /** Degrees above the horizon. */
  elevation: number;
}

/** Named directions. Elevation 8 gives a slight look-down so the ground grid reads. */
export const PREVIEW_VIEWS: Record<string, { azimuth: number; elevation: number }> = {
  front: { azimuth: 0, elevation: 8 },
  'three-quarter-left': { azimuth: 45, elevation: 8 },
  left: { azimuth: 90, elevation: 8 },
  back: { azimuth: 180, elevation: 8 },
  right: { azimuth: -90, elevation: 8 },
  'three-quarter-right': { azimuth: -45, elevation: 8 },
  top: { azimuth: 0, elevation: 89 },
};

export const PREVIEW_VIEW_SETS: Record<string, string[]> = {
  turnaround: ['front', 'right', 'back', 'left'],
  'turnaround-8': ['front', 'three-quarter-right', 'right', 'back', 'left', 'three-quarter-left'],
};

/**
 * Resolve `--views` names (comma list, named sets) and an optional explicit azimuth/elevation into views.
 * An explicit azimuth adds one custom view; an explicit elevation overrides named views' elevation.
 */
export function resolvePreviewViews(names: string[] = [], azimuth?: number, elevation?: number): PreviewView[] {
  const out: PreviewView[] = [];
  const expanded = names.flatMap((n) => PREVIEW_VIEW_SETS[n.trim()] ?? [n.trim()]).filter(Boolean);
  for (const name of expanded) {
    const v = PREVIEW_VIEWS[name];
    if (!v) {
      const known = [...Object.keys(PREVIEW_VIEWS), ...Object.keys(PREVIEW_VIEW_SETS)].join(', ');
      throw new Error(`unknown preview view "${name}" (known: ${known})`);
    }
    out.push({ label: name, azimuth: v.azimuth, elevation: elevation ?? v.elevation });
  }
  if (azimuth !== undefined && Number.isFinite(azimuth)) {
    const el = elevation ?? 8;
    out.push({ label: `az ${fmt(azimuth)}${el ? ` el ${fmt(el)}` : ''}`, azimuth, elevation: el });
  }
  if (!out.length) out.push({ label: 'front', ...PREVIEW_VIEWS.front });
  return out;
}

export interface MotionPreviewOptions {
  /** Character root (already in the scene graph or not; it is re-parented temporarily). */
  root: Object3D;
  rig: ControlRig;
  /** Motion to pose. Without a spec, the rig's current values are rendered at every time. */
  spec?: MotionSpec;
  times: number[];
  views: PreviewView[];
  /** Cell size in pixels (square). Default 384. */
  cellSize?: number;
  /** Sheet title; defaults to the spec name. */
  title?: string;
  background?: string;
  /** Reuse a renderer (the Author tab passes its own). */
  renderer?: WebGLRenderer;
  /** Optional bone name to frame closely (e.g. `hand_r`, `head`) instead of full body. */
  focusBone?: string;
  /** Optional reference clip rendered on a second character as a translucent overlay or side-by-side. */
  reference?: {
    root: Object3D;
    clip: AnimationClip;
    mode?: 'overlay' | 'side-by-side';
    postSolve?: () => void;
    label?: string;
  };
}

export interface MotionPreviewCell {
  row: number;
  col: number;
  time: number;
  view: PreviewView;
  camera: { position: [number, number, number]; target: [number, number, number]; fov: number };
  values: ControlValues;
  clamps: ClampReport[];
  overlaps: Array<{ a: string; b: string; depthMm: number }>;
}

export interface MotionPreviewResult {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  cellSize: number;
  title: string;
  cells: MotionPreviewCell[];
}

const fmt = (n: number) => String(Math.round(n * 100) / 100);
const r3 = (v: Vector3): [number, number, number] => [
  Math.round(v.x * 1000) / 1000,
  Math.round(v.y * 1000) / 1000,
  Math.round(v.z * 1000) / 1000,
];

const HEADER = 34;
const LABEL = 22;

/** Render a contact sheet: rows = times, columns = views. The rig is reset afterwards. */
export function renderMotionPreviewSheet(options: MotionPreviewOptions): MotionPreviewResult {
  const { root, rig } = options;
  const cellSize = Math.max(96, Math.min(2048, Math.round(options.cellSize ?? 384)));
  const times = options.times.length ? options.times : [0];
  const views = options.views.length ? options.views : resolvePreviewViews();
  const compiled = options.spec ? compileMotion(options.spec, rig) : undefined;
  if (compiled?.errors.length) throw new Error(`motion spec has errors:\n${compiled.errors.join('\n')}`);
  const title = options.title ?? options.spec?.name ?? 'Pose';

  const prevParent = root.parent;
  const prevRootPos = root.position.clone();
  const scene = new Scene();
  scene.background = new Color(options.background ?? '#2b2f36');
  scene.add(new HemisphereLight(0xdfe8ff, 0x3a3228, 1.6));
  scene.add(new AmbientLight(0xffffff, 0.25));
  const key = new DirectionalLight(0xffffff, 2.2);
  key.position.set(1.5, 3, 2.5);
  scene.add(key);
  const rim = new DirectionalLight(0xbfd4ff, 0.9);
  rim.position.set(-2, 2, -2.5);
  scene.add(rim);
  scene.add(root);

  // Optional reference character (overlay ghost or side-by-side).
  const ref = options.reference;
  const refMode = ref?.mode ?? 'overlay';
  const refPrevParent = ref?.root.parent ?? null;
  const refPrevPos = ref?.root.position.clone() ?? null;
  const refSavedMats = new Map<Mesh, Material | Material[]>();
  let refGhostMat: MeshStandardMaterial | null = null;
  let refMixer: AnimationMixer | null = null;
  if (ref) {
    if (refMode === 'side-by-side') {
      root.position.x -= 0.48;
      ref.root.position.x += 0.48;
    } else {
      refGhostMat = new MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0c4a6e,
        emissiveIntensity: 0.35,
        roughness: 0.5,
        metalness: 0.0,
        transparent: true,
        opacity: 0.38,
        depthWrite: false,
      });
      ref.root.traverse((o) => {
        const m = o as Mesh;
        if (m.isMesh) {
          refSavedMats.set(m, m.material);
          m.material = refGhostMat!;
          m.renderOrder = 2;
        }
      });
    }
    scene.add(ref.root);
    refMixer = new AnimationMixer(ref.root);
    refMixer.clipAction(ref.clip).play();
  }

  // Pose every time first so the framing is shared by all cells (consistent scale across the sheet).
  const checker = createCollisionChecker(rig, rig.profile.collision);
  const poses: Array<{ values: ControlValues; clamps: ClampReport[]; overlaps: MotionPreviewCell['overlaps'] }> = [];
  const bounds = new Box3();
  const tmp = new Box3();
  const p = new Vector3();
  for (const t of times) {
    let applied: { values: ControlValues; clamps: ClampReport[] };
    if (compiled) {
      const raw = evaluateMotionAt(compiled, Math.min(Math.max(t, 0), compiled.duration));
      applied = rig.apply(raw, raw);
    } else {
      applied = { values: rig.measure(), clamps: [] };
    }
    root.updateMatrixWorld(true);
    tmp.setFromObject(root, true);
    if (!tmp.isEmpty()) bounds.union(tmp);
    for (const b of rig.bones) bounds.expandByPoint(b.getWorldPosition(p));
    if (ref && refMixer) {
      refMixer.setTime(Math.min(Math.max(t, 0), Math.max(0, ref.clip.duration - 1e-5)));
      ref.postSolve?.();
      ref.root.updateMatrixWorld(true);
      tmp.setFromObject(ref.root, true);
      if (!tmp.isEmpty()) bounds.union(tmp);
    }
    const overlaps = checker.check().map((h) => ({ a: h.a, b: h.b, depthMm: Math.round(h.depth * 10000) / 10 }));
    poses.push({ values: applied.values, clamps: applied.clamps, overlaps });
  }
  if (bounds.isEmpty()) bounds.set(new Vector3(-0.5, 0, -0.5), new Vector3(0.5, 1.8, 0.5));
  const floorY = bounds.min.y;
  const sphere = bounds.getBoundingSphere(new Sphere());
  if (options.focusBone) {
    // Frame tightly around the requested bone (and its immediate children, e.g. hand + fingers).
    const focusBounds = new Box3();
    const fp = new Vector3();
    for (const b of rig.bones) {
      if (b.name === options.focusBone || b.parent?.name === options.focusBone || b.parent?.parent?.name === options.focusBone) {
        focusBounds.expandByPoint(b.getWorldPosition(fp));
      }
    }
    if (!focusBounds.isEmpty()) {
      focusBounds.expandByScalar(0.06);
      focusBounds.getBoundingSphere(sphere);
    }
  }
  const fov = 30;
  const dist = (sphere.radius * 1.08) / Math.sin((fov * Math.PI) / 360);

  const grid = new GridHelper(4, 16, 0x6b7380, 0x454b55);
  grid.position.y = floorY;
  scene.add(grid);
  // Facing marker: the character faces +Z.
  const facing = new ArrowHelper(new Vector3(0, 0, 1), new Vector3(0, floorY + 0.002, 0), 0.45, 0xf0b429, 0.1, 0.06);
  scene.add(facing);

  const renderer = options.renderer ?? new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  const ownRenderer = !options.renderer;
  const prevSize = renderer.getSize(new Vector2());
  const prevRatio = renderer.getPixelRatio();
  renderer.setPixelRatio(1);
  renderer.setSize(cellSize, cellSize, false);

  const camera = new PerspectiveCamera(fov, 1, 0.01, 100);
  const sheet = document.createElement('canvas');
  // Single-view filmstrips lay out horizontally (up to 6 per row); multi-view grids keep rows = times, cols = views.
  const filmstrip = views.length === 1 && times.length > 1;
  const cols = filmstrip ? Math.min(6, times.length) : views.length;
  const rows = filmstrip ? Math.ceil(times.length / cols) : times.length;
  const width = cols * cellSize;
  const height = HEADER + rows * (cellSize + LABEL);
  sheet.width = width;
  sheet.height = height;
  const ctx = sheet.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.fillStyle = '#16181c';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#e8eaed';
  ctx.font = 'bold 16px sans-serif';
  ctx.textBaseline = 'middle';
  const refBadge = ref
    ? refMode === 'side-by-side'
      ? `  ·  Author (left) vs Ref${ref.label ? ' ' + ref.label : ''} (right)`
      : `  ·  Ref ghost (cyan)${ref.label ? ': ' + ref.label : ''}`
    : '';
  ctx.fillText(`${title}  ·  ${rig.profile.id}${refBadge}`, 10, HEADER / 2);

  const cells: MotionPreviewCell[] = [];
  times.forEach((t, timeIdx) => {
    const pose = poses[timeIdx];
    if (compiled) rig.apply(pose.values, pose.values);
    root.updateMatrixWorld(true);
    if (ref && refMixer) {
      refMixer.setTime(Math.min(Math.max(t, 0), Math.max(0, ref.clip.duration - 1e-5)));
      ref.postSolve?.();
      ref.root.updateMatrixWorld(true);
    }
    views.forEach((view, viewIdx) => {
      const row = filmstrip ? Math.floor(timeIdx / cols) : timeIdx;
      const col = filmstrip ? timeIdx % cols : viewIdx;
      const az = (view.azimuth * Math.PI) / 180;
      const el = (Math.min(89.5, Math.max(-89.5, view.elevation)) * Math.PI) / 180;
      camera.position.set(
        sphere.center.x + dist * Math.cos(el) * Math.sin(az),
        sphere.center.y + dist * Math.sin(el),
        sphere.center.z + dist * Math.cos(el) * Math.cos(az),
      );
      camera.up.set(0, 1, 0);
      camera.lookAt(sphere.center);
      camera.updateProjectionMatrix();
      renderer.render(scene, camera);
      const x = col * cellSize;
      const y = HEADER + row * (cellSize + LABEL);
      ctx.drawImage(renderer.domElement, 0, 0, cellSize, cellSize, x, y, cellSize, cellSize);

      // Label strip under the cell.
      ctx.fillStyle = '#1f2228';
      ctx.fillRect(x, y + cellSize, cellSize, LABEL);
      ctx.font = '12px sans-serif';
      ctx.fillStyle = '#cfd3da';
      ctx.fillText(`t=${t.toFixed(2)}s · ${view.label} (az ${fmt(view.azimuth)}, el ${fmt(view.elevation)})`, x + 6, y + cellSize + LABEL / 2);
      if (pose.overlaps.length) {
        ctx.fillStyle = 'rgba(200,40,40,0.85)';
        ctx.fillRect(x, y, cellSize, 18);
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 11px sans-serif';
        const txt = pose.overlaps.map((o) => `${o.a}×${o.b} ${o.depthMm}mm`).join(', ');
        ctx.fillText(`overlap: ${txt}`, x + 4, y + 9, cellSize - 8);
      }
      ctx.strokeStyle = '#000';
      ctx.strokeRect(x + 0.5, y + 0.5, cellSize - 1, cellSize + LABEL - 1);

      cells.push({
        row,
        col,
        time: t,
        view,
        camera: { position: r3(camera.position), target: r3(sphere.center), fov },
        values: pose.values,
        clamps: pose.clamps,
        overlaps: pose.overlaps,
      });
    });
  });

  // Restore.
  scene.remove(root);
  root.position.copy(prevRootPos);
  if (prevParent) prevParent.add(root);
  if (ref) {
    refMixer?.stopAllAction();
    scene.remove(ref.root);
    if (refPrevPos) ref.root.position.copy(refPrevPos);
    for (const [m, mat] of refSavedMats) {
      m.material = mat;
      m.renderOrder = 0;
    }
    refGhostMat?.dispose();
    if (refPrevParent) refPrevParent.add(ref.root);
  }
  grid.geometry.dispose();
  (Array.isArray(grid.material) ? grid.material : [grid.material]).forEach((m) => m.dispose());
  facing.dispose();
  rig.reset();
  root.updateMatrixWorld(true);
  if (ownRenderer) renderer.dispose();
  else {
    renderer.setPixelRatio(prevRatio);
    renderer.setSize(prevSize.x, prevSize.y, false);
  }
  return { canvas: sheet, width, height, cellSize, title, cells };
}
