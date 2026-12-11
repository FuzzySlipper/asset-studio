import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { SocketTransform } from '@asset-studio/core';
import {
  CAMERA_PRESETS,
  GenerationGate,
  type AnnotationContext,
  type CameraPresetName,
  type CameraState,
  type ViewportHandle,
} from '@asset-studio/viewer-core';

export interface CustomMeshLoadResult {
  object: THREE.Object3D;
  animations?: THREE.AnimationClip[];
}

export type CustomMeshLoader = (
  url: string,
  context: { three: typeof THREE; textureBase?: string },
) => Promise<CustomMeshLoadResult>;

const customLoaders = new Map<string, CustomMeshLoader>();

/**
 * Register a custom 3D mesh loader for project-specific formats
 * (e.g. `.prop-mesh.json` in rusty-wandering or `.rstatmsh` in rusty-dagger).
 */
export function registerMeshLoader(extensionOrKind: string, loader: CustomMeshLoader): void {
  customLoaders.set(extensionOrKind.toLowerCase(), loader);
}

/** Built-in `.prop-mesh.json` loader (compatible with rusty-wandering / rusty-dagger procedural props). */
interface PropMeshPart {
  role: string;
  positions: number[];
  normals?: number[];
  uvs?: number[];
  colors?: number[];
  indices: number[];
}

interface PropMeshDoc {
  name?: string;
  parts: PropMeshPart[];
  textures?: Record<string, string>;
}

export function createPropMeshLoader(textureBaseUrl?: string): CustomMeshLoader {
  return async (url, context) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} loading prop-mesh ${url}`);
    const data = (await res.json()) as PropMeshDoc;
    const group = new THREE.Group();
    const texLoader = new THREE.TextureLoader();
    const origin = globalThis.location?.href ?? 'http://localhost/';
    const rawBase = context?.textureBase || textureBaseUrl;
    const base = rawBase
      ? new URL(rawBase.endsWith('/') ? rawBase : rawBase + '/', origin).href
      : new URL('./', new URL(url, origin)).href;

    for (const part of data.parts ?? []) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(part.positions, 3));
      if (part.normals?.length) {
        geo.setAttribute('normal', new THREE.Float32BufferAttribute(part.normals, 3));
      }
      if (part.uvs?.length) {
        geo.setAttribute('uv', new THREE.Float32BufferAttribute(part.uvs, 2));
      }
      if (part.colors?.length && part.positions.length >= 3) {
        const stride = Math.max(3, Math.round(part.colors.length / (part.positions.length / 3)));
        geo.setAttribute('color', new THREE.Float32BufferAttribute(part.colors, stride));
      }
      geo.setIndex(part.indices);
      if (!part.normals?.length) geo.computeVertexNormals();

      const mat = new THREE.MeshStandardMaterial({
        vertexColors: Boolean(part.colors?.length),
        roughness: 0.88,
        side: THREE.DoubleSide,
        alphaTest: 0.4,
      });
      const texRel = data.textures?.[part.role];
      if (texRel) {
        const texUrl = new URL(texRel, base).href;
        const tex = texLoader.load(texUrl);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
        mat.map = tex;
      }
      group.add(new THREE.Mesh(geo, mat));
    }
    return { object: group };
  };
}

registerMeshLoader('.prop-mesh.json', createPropMeshLoader());

export type MeshTextureFilter = 'linear' | 'nearest';
export type MeshShadingMode = 'lit' | 'unlit' | 'flat';

export interface MeshViewerOptions {
  src?: string;
  format?: string;
  textureBase?: string;
  background?: string;
  showGrid?: boolean;
  wireframe?: boolean;
  autoRotate?: boolean;
  projection?: 'perspective' | 'ortho';
  textureFilter?: MeshTextureFilter;
  shading?: MeshShadingMode;
  pixelScale?: number;
  cameraPreset?: CameraPresetName;
  socketGizmo?: {
    enabled: boolean;
    mode?: 'translate' | 'rotate' | 'scale';
    transform?: SocketTransform;
    attachmentSrc?: string;
    onChange?: (transform: SocketTransform) => void;
  };
  onLoad?: (info: { clips: string[]; vertices: number; triangles: number; bones: string[] }) => void;
  onError?: (err: Error) => void;
}

export interface AttachmentVisualSpec {
  meshUrl?: string;
  spriteUrl?: string;
  height?: number;
  pivot?: [number, number];
}

export type ReviewPaintMode = 'off' | 'smooth' | 'fix' | 'protect' | 'erase';

export interface ReviewPaintMark {
  kind: 'smooth' | 'fix' | 'protect';
  point: [number, number, number];
  uv: [number, number];
  camera: CameraState;
}

export interface MeshViewerHandle extends ViewportHandle {
  load(src: string, format?: string, textureBase?: string): Promise<void>;
  setWireframe(enabled: boolean): void;
  setTextureFilter(filter: MeshTextureFilter): void;
  setShadingMode(mode: MeshShadingMode): void;
  setPixelScale(scale: number): void;
  setGrid(visible: boolean): void;
  setAutoRotate(enabled: boolean): void;
  setProjection(projection: 'perspective' | 'ortho'): void;
  applyPreset(preset: CameraPresetName): void;
  setSocketTransform(transform: SocketTransform): void;
  setSocketGizmoMode(mode: 'translate' | 'rotate' | 'scale' | 'off'): void;
  getSocketTransform(): SocketTransform | null;
  setAttachmentVisual(visual: AttachmentVisualSpec | null): Promise<void>;
  setPaintMode(mode: ReviewPaintMode): void;
  setBrushRadius(radiusPx: number): void;
  clearPaintMask(): void;
  clearPaintChannel(kind: 'smooth' | 'fix' | 'protect'): void;
  hasPaintChannel(kind: 'smooth' | 'fix' | 'protect'): boolean;
  undoPaintStroke(): void;
  loadPaintMask(srcUrl: string): Promise<void>;
  exportPaintMaskPng(): string | null;
  getPaintMarks(): ReviewPaintMark[];
}

export function disposeObject3D(obj: THREE.Object3D): void {
  obj.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      child.geometry.dispose();
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial;
        std.map?.dispose();
        std.normalMap?.dispose();
        std.roughnessMap?.dispose();
        std.metalnessMap?.dispose();
        std.emissiveMap?.dispose();
        m.dispose();
      }
    }
  });
}

const sharedGltfLoader = new GLTFLoader();

/**
 * Load a mesh source through the registered custom loaders (by explicit format or
 * extension) or fall back to glTF/GLB. Raw Gaussian-splat POINTS primitives that ride
 * alongside a triangle mesh in hybrid GLBs are hidden, because Three.js would draw them
 * as frozen 1px dots next to the animated mesh.
 */
export async function loadMeshSource(
  src: string,
  format?: string,
  textureBase?: string,
): Promise<CustomMeshLoadResult> {
  const custom = findCustomLoader(src, format);
  let object: THREE.Object3D;
  let animations: THREE.AnimationClip[] = [];
  if (custom) {
    const res = await custom(src, { three: THREE, textureBase });
    object = res.object;
    animations = res.animations ?? [];
  } else {
    const gltf = await sharedGltfLoader.loadAsync(src);
    object = gltf.scene;
    animations = gltf.animations ?? [];
  }
  hideSplatPointsBesideMeshes(object);
  return { object, animations };
}

function hideSplatPointsBesideMeshes(root: THREE.Object3D): void {
  let hasTriangleMesh = false;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) hasTriangleMesh = true;
  });
  if (!hasTriangleMesh) return;
  root.traverse((obj) => {
    if (obj instanceof THREE.Points) {
      const geo = obj.geometry;
      const isSplatCloud =
        Boolean(obj.userData?.gaussianSplats) ||
        (Boolean(geo?.getAttribute('_scale')) && Boolean(geo?.getAttribute('_rotation'))) ||
        (Boolean(geo?.getAttribute('_SCALE')) && Boolean(geo?.getAttribute('_ROTATION')));
      if (isSplatCloud) obj.visible = false;
    }
  });
}

function findCustomLoader(url: string, explicitFormat?: string): CustomMeshLoader | null {
  if (explicitFormat) {
    const direct = customLoaders.get(explicitFormat.toLowerCase());
    if (direct) return direct;
  }
  const cleanUrl = url.split('?')[0].split('#')[0].toLowerCase();
  for (const [ext, loader] of customLoaders.entries()) {
    if (cleanUrl.endsWith(ext)) return loader;
  }
  return null;
}

export function mountMeshViewer(container: HTMLElement, options: MeshViewerOptions = {}): MeshViewerHandle {
  const width = Math.max(1, container.clientWidth || 640);
  const height = Math.max(1, container.clientHeight || 420);

  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  renderer.domElement.style.display = 'block';
  container.replaceChildren(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(options.background ?? '#12161d');

  scene.add(new THREE.HemisphereLight(0xf6f3ec, 0x343d4c, 1.55));
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.6);
  keyLight.position.set(2.5, 4.5, 3.5);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(0x9fc2ff, 0.55);
  rimLight.position.set(-2.5, 2.5, -3.0);
  scene.add(rimLight);

  let projection: 'perspective' | 'ortho' = options.projection ?? 'perspective';
  const perspCamera = new THREE.PerspectiveCamera(35, width / height, 0.01, 500);
  const orthoCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01, 500);
  let activeCamera: THREE.PerspectiveCamera | THREE.OrthographicCamera =
    projection === 'ortho' ? orthoCamera : perspCamera;

  let controls = new OrbitControls(activeCamera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = Boolean(options.autoRotate);
  controls.autoRotateSpeed = 2.5;

  let grid: THREE.GridHelper | null = null;
  let showGrid = options.showGrid !== false;
  let wireframe = Boolean(options.wireframe);
  let textureFilter: MeshTextureFilter = options.textureFilter ?? 'linear';
  let shadingMode: MeshShadingMode = options.shading ?? 'lit';
  let pixelScale = Math.max(1, Math.min(8, Math.round(options.pixelScale ?? 1)));
  let currentRoot: THREE.Object3D | null = null;
  let mixer: THREE.AnimationMixer | null = null;
  let animations: THREE.AnimationClip[] = [];
  let activeClip = '';
  let playing = true;
  let orthoHeight = 2.2;
  let fitCenter = new THREE.Vector3(0, 0.85, 0);
  let fitRadius = 1.0;

  // Optional 3D Socket / Attachment Nudge Gizmo
  // `socketFrame` tracks the resolved character bone/socket in world space;
  // `socketAnchor` is its child so `socketAnchor.position/rotation/scale` stay strictly socket-local.
  let socketFrame: THREE.Group | null = null;
  let socketAnchor: THREE.Group | null = null;
  let attachmentVisualRoot: THREE.Group | null = null;
  let resolvedBone: THREE.Object3D | null = null;
  let modelBox = new THREE.Box3(new THREE.Vector3(-0.35, 0, -0.25), new THREE.Vector3(0.35, 1.75, 0.25));
  let transformControls: TransformControls | null = null;
  let currentSocket: SocketTransform | null = options.socketGizmo?.transform
    ? { ...options.socketGizmo.transform }
    : null;
  const socketOnChange = options.socketGizmo?.onChange;
  const attachGate = new GenerationGate();
  const textureLoader = new THREE.TextureLoader();
  const tmpWorldPos = new THREE.Vector3();
  const tmpWorldQuat = new THREE.Quaternion();

  const camListeners = new Set<(state: CameraState) => void>();
  const gate = new GenerationGate();
  const gltfLoader = new GLTFLoader();
  const clock = new THREE.Clock();
  let rafId = 0;
  let disposed = false;
  let suppressEmit = false;

  const getCameraState = (): CameraState => {
    const offset = activeCamera.position.clone().sub(controls.target);
    const dist = Math.max(0.01, offset.length());
    const pitchRad = Math.asin(Math.max(-1, Math.min(1, offset.y / dist)));
    const azRad = Math.atan2(offset.x, offset.z);
    return {
      azimuthDeg: THREE.MathUtils.radToDeg(azRad),
      pitchDeg: THREE.MathUtils.radToDeg(pitchRad),
      distance: dist,
      target: [controls.target.x, controls.target.y, controls.target.z],
      projection,
      orthoHeight,
      fovDeg: perspCamera.fov,
    };
  };

  const emitCamera = () => {
    if (suppressEmit) return;
    const state = getCameraState();
    for (const cb of camListeners) cb(state);
  };

  const updateOrthoFrustum = () => {
    const w = Math.max(1, container.clientWidth || width);
    const h = Math.max(1, container.clientHeight || height);
    const aspect = w / h;
    const halfH = orthoHeight * 0.5;
    orthoCamera.left = -halfH * aspect;
    orthoCamera.right = halfH * aspect;
    orthoCamera.top = halfH;
    orthoCamera.bottom = -halfH;
    orthoCamera.updateProjectionMatrix();
  };

  const bindControls = () => {
    controls.addEventListener('change', emitCamera);
  };
  bindControls();

  const applyCameraState = (next: Partial<CameraState>) => {
    const cur = getCameraState();
    const merged: CameraState = {
      ...cur,
      ...next,
      target: next.target ? [...next.target] : cur.target,
    };
    if (merged.projection !== projection) {
      setProjectionInternal(merged.projection);
    }
    if (merged.orthoHeight && merged.orthoHeight > 0) {
      orthoHeight = merged.orthoHeight;
      updateOrthoFrustum();
    }
    const az = THREE.MathUtils.degToRad(merged.azimuthDeg);
    const pitch = THREE.MathUtils.degToRad(Math.max(-85, Math.min(85, merged.pitchDeg)));
    const dist = Math.max(0.05, merged.distance);
    const cp = Math.cos(pitch);
    suppressEmit = true;
    try {
      controls.target.set(merged.target[0], merged.target[1], merged.target[2]);
      activeCamera.position.set(
        merged.target[0] + dist * cp * Math.sin(az),
        merged.target[1] + dist * Math.sin(pitch),
        merged.target[2] + dist * cp * Math.cos(az),
      );
      activeCamera.lookAt(controls.target);
      controls.update();
    } finally {
      suppressEmit = false;
    }
  };

  const setProjectionInternal = (nextProj: 'perspective' | 'ortho') => {
    if (nextProj === projection) return;
    const prev = getCameraState();
    projection = nextProj;
    activeCamera = projection === 'ortho' ? orthoCamera : perspCamera;
    controls.dispose();
    controls = new OrbitControls(activeCamera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.autoRotate = Boolean(options.autoRotate);
    bindControls();
    if (transformControls) {
      transformControls.camera = activeCamera;
    }
    updateOrthoFrustum();
    applyCameraState({ ...prev, projection });
  };

  const SOCKET_BONE_CANDIDATES: Record<string, string[]> = {
    hand_r: ['hand_r', 'righthand', 'hand.r', 'handr', 'r_hand', 'wrist_r', 'forearm_r', 'lowerarm_r', 'rightforearm'],
    weapon_r: ['weapon_r', 'hand_r', 'righthand', 'hand.r', 'handr', 'r_hand', 'wrist_r', 'forearm_r', 'lowerarm_r'],
    hand_l: ['hand_l', 'lefthand', 'hand.l', 'handl', 'l_hand', 'wrist_l', 'forearm_l', 'lowerarm_l', 'leftforearm'],
    weapon_l: ['weapon_l', 'hand_l', 'lefthand', 'hand.l', 'handl', 'l_hand', 'wrist_l', 'forearm_l', 'lowerarm_l'],
    offhand: ['offhand', 'hand_l', 'lefthand', 'hand.l', 'forearm_l', 'lowerarm_l'],
    head: ['head', 'neck'],
    back: ['back', 'spine2', 'chest', 'upperchest', 'spine1', 'torso', 'spine'],
    waist: ['waist', 'pelvis', 'hips', 'root'],
  };

  const SOCKET_FALLBACK_FRAC: Record<string, [number, number, number]> = {
    hand_r: [0.22, 0.52, 0.08],
    weapon_r: [0.22, 0.52, 0.08],
    hand_l: [-0.22, 0.52, 0.08],
    weapon_l: [-0.22, 0.52, 0.08],
    offhand: [-0.22, 0.52, 0.08],
    head: [0, 0.88, 0.02],
    back: [0, 0.68, -0.14],
    waist: [0, 0.50, 0.04],
  };

  const resolveSocketBone = (socketName: string): THREE.Object3D | null => {
    if (!currentRoot) return null;
    const key = (socketName || 'hand_r').toLowerCase();
    const candidates = SOCKET_BONE_CANDIDATES[key] ?? [key];
    const nodes: Array<{ norm: string; obj: THREE.Object3D }> = [];
    currentRoot.traverse((obj) => {
      if (obj.name) {
        nodes.push({ norm: obj.name.toLowerCase().replace(/^mixamorig:?/, ''), obj });
      }
    });
    for (const cand of candidates) {
      const exact = nodes.find((n) => n.norm === cand);
      if (exact) return exact.obj;
    }
    for (const cand of candidates) {
      const sub = nodes.find((n) => n.norm.includes(cand));
      if (sub) return sub.obj;
    }
    return null;
  };

  const updateSocketFrame = () => {
    if (!socketFrame) return;
    if (resolvedBone) {
      currentRoot?.updateMatrixWorld(true);
      resolvedBone.getWorldPosition(tmpWorldPos);
      resolvedBone.getWorldQuaternion(tmpWorldQuat);
      socketFrame.position.copy(tmpWorldPos);
      socketFrame.quaternion.copy(tmpWorldQuat);
      return;
    }
    const size = modelBox.getSize(new THREE.Vector3());
    const center = modelBox.getCenter(new THREE.Vector3());
    const h = Math.max(0.5, size.y || 1.75);
    const key = (currentSocket?.socket || 'hand_r').toLowerCase();
    const frac = SOCKET_FALLBACK_FRAC[key] ?? [0.22, 0.52, 0.08];
    socketFrame.position.set(
      center.x + frac[0] * h,
      (Number.isFinite(modelBox.min.y) ? modelBox.min.y : 0) + frac[1] * h,
      center.z + frac[2] * h,
    );
    socketFrame.quaternion.identity();
  };

  const setupSocketGizmo = (mode: 'translate' | 'rotate' | 'scale' | 'off') => {
    if (mode === 'off') {
      if (transformControls) {
        transformControls.detach();
        scene.remove(transformControls.getHelper());
        transformControls.dispose();
        transformControls = null;
      }
      return;
    }
    if (!socketFrame) {
      socketFrame = new THREE.Group();
      socketFrame.name = 'as-socket-frame';
      scene.add(socketFrame);
    }
    if (!socketAnchor) {
      socketAnchor = new THREE.Group();
      socketAnchor.name = 'as-socket-anchor';
      const axes = new THREE.AxesHelper(0.18);
      const marker = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.025, 0),
        new THREE.MeshBasicMaterial({ color: 0xf59e0b, wireframe: true }),
      );
      attachmentVisualRoot = new THREE.Group();
      attachmentVisualRoot.name = 'as-attachment-visual';
      socketAnchor.add(axes, marker, attachmentVisualRoot);
      socketFrame.add(socketAnchor);
      if (currentSocket) {
        applySocketToAnchor(currentSocket);
      } else {
        currentSocket = {
          socket: 'hand_r',
          offset: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: 1,
        };
        applySocketToAnchor(currentSocket);
      }
      resolvedBone = resolveSocketBone(currentSocket.socket);
      updateSocketFrame();
    }
    if (!transformControls) {
      transformControls = new TransformControls(activeCamera, renderer.domElement);
      transformControls.setSpace('local');
      transformControls.addEventListener('dragging-changed', (ev) => {
        controls.enabled = !ev.value;
      });
      transformControls.addEventListener('objectChange', () => {
        if (!socketAnchor || !currentSocket) return;
        const p = socketAnchor.position;
        const r = socketAnchor.rotation;
        const s = (socketAnchor.scale.x + socketAnchor.scale.y + socketAnchor.scale.z) / 3;
        currentSocket = {
          ...currentSocket,
          offset: [Number(p.x.toFixed(4)), Number(p.y.toFixed(4)), Number(p.z.toFixed(4))],
          rotation: [
            Number(THREE.MathUtils.radToDeg(r.x).toFixed(2)),
            Number(THREE.MathUtils.radToDeg(r.y).toFixed(2)),
            Number(THREE.MathUtils.radToDeg(r.z).toFixed(2)),
          ],
          scale: Number(Math.max(0.01, s).toFixed(4)),
        };
        socketOnChange?.(currentSocket);
      });
      scene.add(transformControls.getHelper());
      transformControls.attach(socketAnchor);
    }
    transformControls.setMode(mode);
  };

  const applySocketToAnchor = (t: SocketTransform) => {
    const socketChanged = currentSocket?.socket !== t.socket;
    currentSocket = { ...t };
    if (socketChanged) {
      resolvedBone = resolveSocketBone(t.socket);
      updateSocketFrame();
    }
    if (!socketAnchor) return;
    socketAnchor.position.set(t.offset[0], t.offset[1], t.offset[2]);
    socketAnchor.rotation.set(
      THREE.MathUtils.degToRad(t.rotation[0]),
      THREE.MathUtils.degToRad(t.rotation[1]),
      THREE.MathUtils.degToRad(t.rotation[2]),
    );
    const sc = Math.max(0.01, t.scale || 1);
    socketAnchor.scale.set(sc, sc, sc);
  };

  const setAttachmentVisual = async (visual: AttachmentVisualSpec | null): Promise<void> => {
    const token = attachGate.next();
    if (!attachmentVisualRoot) {
      setupSocketGizmo('translate');
    }
    if (!attachmentVisualRoot) return;
    while (attachmentVisualRoot.children.length > 0) {
      const child = attachmentVisualRoot.children[0];
      attachmentVisualRoot.remove(child);
      disposeObject3D(child);
    }
    if (!visual) return;

    if (visual.meshUrl) {
      try {
        const gltf = await gltfLoader.loadAsync(visual.meshUrl);
        if (!attachGate.isCurrent(token) || disposed || !attachmentVisualRoot) {
          disposeObject3D(gltf.scene);
          return;
        }
        attachmentVisualRoot.add(gltf.scene);
      } catch {
        // Ignore broken/missing mesh preview without crashing viewport
      }
      return;
    }

    if (visual.spriteUrl) {
      try {
        const tex = await textureLoader.loadAsync(visual.spriteUrl);
        if (!attachGate.isCurrent(token) || disposed || !attachmentVisualRoot) {
          tex.dispose();
          return;
        }
        tex.colorSpace = THREE.SRGBColorSpace;
        const img = tex.image as { width?: number; height?: number } | undefined;
        const aspect = img && img.width && img.height ? img.width / img.height : 1;
        const h = Math.max(0.08, visual.height ?? 0.5);
        const w = h * aspect;
        const [pu, pv] = visual.pivot ?? [0.5, 0.25];
        const geo = new THREE.PlaneGeometry(w, h);
        // Shift plane so normalized grip pivot [u, v] sits at local (0, 0, 0)
        geo.translate((0.5 - pu) * w, (0.5 - pv) * h, 0);
        const mat = new THREE.MeshBasicMaterial({
          map: tex,
          transparent: true,
          alphaTest: 0.08,
          side: THREE.DoubleSide,
        });
        attachmentVisualRoot.add(new THREE.Mesh(geo, mat));
      } catch {
        // Ignore missing sprite texture
      }
    }
  };

  interface CachedMeshMaterials {
    original: THREE.Material | THREE.Material[];
    unlit: THREE.Material | THREE.Material[];
    origFlatShading: boolean[];
  }
  const meshMaterialCache = new Map<THREE.Mesh, CachedMeshMaterials>();

  const buildUnlitClone = (src: THREE.Material): THREE.Material => {
    const std = src as THREE.MeshStandardMaterial;
    const basic = new THREE.MeshBasicMaterial({
      color: std.color ? std.color.clone() : new THREE.Color(0xffffff),
      map: std.map ?? null,
      vertexColors: Boolean(std.vertexColors),
      side: src.side,
      transparent: src.transparent,
      opacity: src.opacity,
      alphaTest: src.alphaTest,
      wireframe,
    });
    basic.name = src.name ? `${src.name}__unlit` : '__unlit';
    return basic;
  };

  const ensureCachedMaterials = (mesh: THREE.Mesh): CachedMeshMaterials => {
    const existing = meshMaterialCache.get(mesh);
    if (existing) return existing;
    const orig = mesh.material;
    const origArr = Array.isArray(orig) ? orig : [orig];
    const origFlatShading = origArr.map((m) => Boolean((m as THREE.MeshStandardMaterial).flatShading));
    const unlit = Array.isArray(orig) ? orig.map(buildUnlitClone) : buildUnlitClone(orig);
    const entry: CachedMeshMaterials = { original: orig, unlit, origFlatShading };
    meshMaterialCache.set(mesh, entry);
    return entry;
  };

  const restoreAndClearMaterialCache = () => {
    for (const [mesh, entry] of meshMaterialCache.entries()) {
      mesh.material = entry.original;
      const unlitArr = Array.isArray(entry.unlit) ? entry.unlit : [entry.unlit];
      for (const m of unlitArr) {
        (m as THREE.MeshBasicMaterial).map = null;
        m.dispose();
      }
    }
    meshMaterialCache.clear();
  };

  const applyTextureFilterToMaterial = (mat: THREE.Material, filter: MeshTextureFilter) => {
    const std = mat as THREE.MeshStandardMaterial;
    const maps = [
      std.map,
      std.emissiveMap,
      std.normalMap,
      std.roughnessMap,
      std.metalnessMap,
      std.aoMap,
    ];
    for (const tex of maps) {
      if (!tex) continue;
      if (!tex.userData.__asOrigFilter) {
        tex.userData.__asOrigFilter = {
          minFilter: tex.minFilter,
          magFilter: tex.magFilter,
          generateMipmaps: tex.generateMipmaps,
        };
      }
      if (filter === 'nearest') {
        tex.minFilter = THREE.NearestFilter;
        tex.magFilter = THREE.NearestFilter;
        tex.generateMipmaps = false;
      } else {
        const orig = tex.userData.__asOrigFilter as {
          minFilter: THREE.MinificationTextureFilter;
          magFilter: THREE.MagnificationTextureFilter;
          generateMipmaps: boolean;
        };
        tex.minFilter = orig.minFilter;
        tex.magFilter = orig.magFilter;
        tex.generateMipmaps = orig.generateMipmaps;
      }
      tex.needsUpdate = true;
    }
  };

  const applyRenderSettingsToRoot = () => {
    if (!currentRoot) return;
    currentRoot.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || obj.name === '__review_paint_overlay__') return;
      const entry = ensureCachedMaterials(obj);
      const origArr = Array.isArray(entry.original) ? entry.original : [entry.original];
      const unlitArr = Array.isArray(entry.unlit) ? entry.unlit : [entry.unlit];
      for (let i = 0; i < origArr.length; i++) {
        const m = origArr[i] as THREE.MeshStandardMaterial;
        applyTextureFilterToMaterial(m, textureFilter);
        if ('wireframe' in m) m.wireframe = wireframe;
        if ('flatShading' in m) {
          const wantFlat = shadingMode === 'flat' ? true : entry.origFlatShading[i];
          if (m.flatShading !== wantFlat) {
            m.flatShading = wantFlat;
            m.needsUpdate = true;
          }
        }
      }
      for (const um of unlitArr) {
        if ('wireframe' in um) (um as THREE.MeshBasicMaterial).wireframe = wireframe;
      }
      obj.material = shadingMode === 'unlit' ? entry.unlit : entry.original;
    });
  };

  const applyPixelScale = (scale: number) => {
    pixelScale = Math.max(1, Math.min(8, Math.round(scale || 1)));
    const w = Math.max(1, container.clientWidth || width);
    const h = Math.max(1, container.clientHeight || height);
    const pr = pixelScale > 1 ? 1 / pixelScale : Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(pr);
    renderer.setSize(w, h, false);
    renderer.domElement.style.imageRendering = pixelScale > 1 ? 'pixelated' : '';
  };

  const applyWireframe = (enabled: boolean) => {
    wireframe = enabled;
    applyRenderSettingsToRoot();
  };

  const applyTextureFilter = (filter: MeshTextureFilter) => {
    textureFilter = filter;
    applyRenderSettingsToRoot();
  };

  const applyShadingMode = (mode: MeshShadingMode) => {
    shadingMode = mode;
    applyRenderSettingsToRoot();
  };

  applyPixelScale(pixelScale);

  const fit = () => {
    const dist = (fitRadius * 1.6) / Math.sin(THREE.MathUtils.degToRad(perspCamera.fov / 2));
    orthoHeight = Math.max(0.2, fitRadius * 2.35);
    perspCamera.near = Math.max(0.005, dist / 150);
    perspCamera.far = Math.max(50, dist * 100);
    perspCamera.updateProjectionMatrix();
    updateOrthoFrustum();
    applyCameraState({
      azimuthDeg: 22,
      pitchDeg: 14,
      distance: dist,
      target: [fitCenter.x, fitCenter.y, fitCenter.z],
      orthoHeight,
    });
  };

  const load = async (src: string, format?: string, textureBase?: string): Promise<void> => {
    const token = gate.next();
    try {
      const loaded = await loadMeshSource(src, format, textureBase ?? options.textureBase);
      const loadedObj = loaded.object;
      const loadedClips = loaded.animations ?? [];

      if (!gate.isCurrent(token) || disposed) {
        disposeObject3D(loadedObj);
        return;
      }

      clearPaintOverlayMeshes();
      restoreAndClearMaterialCache();
      if (currentRoot) {
        scene.remove(currentRoot);
        disposeObject3D(currentRoot);
      }
      if (grid) {
        scene.remove(grid);
        grid.geometry.dispose();
        (grid.material as THREE.Material).dispose();
        grid = null;
      }

      currentRoot = loadedObj;
      animations = loadedClips;
      mixer = animations.length ? new THREE.AnimationMixer(currentRoot) : null;
      activeClip = '';
      scene.add(currentRoot);
      attachPaintOverlayToRoot(currentRoot);

      applyRenderSettingsToRoot();

      const box = new THREE.Box3().setFromObject(currentRoot);
      modelBox = box.clone();
      const size = box.getSize(new THREE.Vector3());
      fitCenter = box.getCenter(new THREE.Vector3());
      fitRadius = Math.max(size.length() * 0.5, 0.15);

      if (currentSocket) {
        resolvedBone = resolveSocketBone(currentSocket.socket);
        updateSocketFrame();
      }

      const gridSize = Math.max(2, Math.ceil(fitRadius * 4));
      grid = new THREE.GridHelper(gridSize, Math.min(32, gridSize * 2), 0x4b5563, 0x262d38);
      grid.position.y = Number.isFinite(box.min.y) ? box.min.y : 0;
      grid.visible = showGrid;
      scene.add(grid);

      fit();
      if (options.cameraPreset) {
        const p = CAMERA_PRESETS[options.cameraPreset];
        if (p) applyCameraState(p);
      }

      if (animations.length && mixer) {
        activeClip = animations[0].name;
        mixer.clipAction(animations[0]).play();
      }

      let vertices = 0;
      let triangles = 0;
      const bones: string[] = [];
      currentRoot.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          const pos = obj.geometry.getAttribute('position');
          if (pos) vertices += pos.count;
          const idx = obj.geometry.getIndex();
          triangles += idx ? Math.floor(idx.count / 3) : pos ? Math.floor(pos.count / 3) : 0;
        }
        if (obj instanceof THREE.Bone) bones.push(obj.name);
      });

      options.onLoad?.({
        clips: animations.map((a) => a.name),
        vertices,
        triangles,
        bones,
      });
    } catch (err) {
      if (!gate.isCurrent(token) || disposed) return;
      const error = err instanceof Error ? err : new Error(String(err));
      options.onError?.(error);
      throw error;
    }
  };

  if (options.socketGizmo?.enabled) {
    setupSocketGizmo(options.socketGizmo.mode ?? 'translate');
  }
  if (options.src) {
    void load(options.src, options.format, options.textureBase);
  }

  const resizeObserver = new ResizeObserver(() => {
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (!w || !h || disposed) return;
    renderer.setSize(w, h, false);
    perspCamera.aspect = w / h;
    perspCamera.updateProjectionMatrix();
    updateOrthoFrustum();
  });
  resizeObserver.observe(container);

  // ── 3D Orbit Review-Mask Brush (zero-server UV overlay: Blue=Smooth, Red=Fix, Green=Protect) ──
  const PAINT_SIZE = 1024;
  let paintMode: ReviewPaintMode = 'off';
  let brushRadiusPx = 18;
  let paintCanvas: HTMLCanvasElement | null = null;
  let paintCtx: CanvasRenderingContext2D | null = null;
  let paintTex: THREE.CanvasTexture | null = null;
  let paintOverlayMat: THREE.MeshBasicMaterial | null = null;
  const paintOverlayMeshes: THREE.Mesh[] = [];
  const paintUndoStack: ImageData[] = [];
  let paintMarks: ReviewPaintMark[] = [];
  let isPainting = false;
  let lastPaintUv: THREE.Vector2 | null = null;
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();

  function ensurePaintCanvas(): CanvasRenderingContext2D | null {
    if (paintCtx) return paintCtx;
    paintCanvas = document.createElement('canvas');
    paintCanvas.width = PAINT_SIZE;
    paintCanvas.height = PAINT_SIZE;
    paintCtx = paintCanvas.getContext('2d', { willReadFrequently: true });
    if (!paintCtx) return null;
    paintTex = new THREE.CanvasTexture(paintCanvas);
    paintTex.flipY = false; // Match glTF UV convention (V=0 at top)
    paintTex.colorSpace = THREE.SRGBColorSpace;
    paintOverlayMat = new THREE.MeshBasicMaterial({
      map: paintTex,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    return paintCtx;
  }

  function clearPaintOverlayMeshes(): void {
    for (const om of paintOverlayMeshes) {
      om.parent?.remove(om);
    }
    paintOverlayMeshes.length = 0;
  }

  function attachPaintOverlayToRoot(root: THREE.Object3D): void {
    clearPaintOverlayMeshes();
    const ctx = ensurePaintCanvas();
    if (!ctx || !paintOverlayMat) return;
    const sources: THREE.Mesh[] = [];
    root.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.geometry?.getAttribute('uv') && obj.material !== paintOverlayMat) {
        sources.push(obj);
      }
    });
    for (const src of sources) {
      let overlay: THREE.Mesh;
      if (src instanceof THREE.SkinnedMesh && src.skeleton) {
        const sm = new THREE.SkinnedMesh(src.geometry, paintOverlayMat);
        sm.bind(src.skeleton, src.bindMatrix);
        overlay = sm;
      } else {
        overlay = new THREE.Mesh(src.geometry, paintOverlayMat);
      }
      overlay.name = '__review_paint_overlay__';
      overlay.renderOrder = 20;
      overlay.frustumCulled = false;
      overlay.raycast = () => {}; // Never block raycasting on the base mesh
      src.add(overlay);
      paintOverlayMeshes.push(overlay);
    }
  }

  function paintColorForMode(mode: ReviewPaintMode): string | null {
    if (mode === 'smooth') return 'rgba(40, 140, 255, 1)';
    if (mode === 'fix') return 'rgba(255, 55, 70, 1)';
    if (mode === 'protect') return 'rgba(40, 230, 110, 1)';
    return null;
  }

  function stampUvDot(u: number, v: number): void {
    const ctx = ensurePaintCanvas();
    if (!ctx || !paintTex) return;
    const x = u * PAINT_SIZE;
    const y = v * PAINT_SIZE;
    const r = Math.max(2, brushRadiusPx);
    ctx.save();
    if (paintMode === 'erase') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = 'rgba(0,0,0,1)';
      ctx.beginPath();
      ctx.arc(x, y, r * 1.25, 0, Math.PI * 2);
      ctx.fill();
    } else {
      const col = paintColorForMode(paintMode);
      if (col) {
        ctx.globalCompositeOperation = 'source-over';
        const grad = ctx.createRadialGradient(x, y, r * 0.35, x, y, r);
        grad.addColorStop(0, col);
        grad.addColorStop(1, col.replace(', 1)', ', 0)'));
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
    paintTex.needsUpdate = true;
  }

  function raycastPaintHit(ev: PointerEvent): THREE.Intersection | null {
    if (!currentRoot) return null;
    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, activeCamera);
    const meshes: THREE.Object3D[] = [];
    currentRoot.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.visible && obj.name !== '__review_paint_overlay__') {
        meshes.push(obj);
      }
    });
    const hits = raycaster.intersectObjects(meshes, false);
    for (const h of hits) {
      if (h.uv) return h;
    }
    return null;
  }

  function onPaintPointerDown(ev: PointerEvent): void {
    if (paintMode === 'off' || ev.button !== 0 || ev.altKey) return;
    const hit = raycastPaintHit(ev);
    if (!hit || !hit.uv) return;
    const ctx = ensurePaintCanvas();
    if (!ctx) return;
    // Snapshot undo state before starting stroke
    paintUndoStack.push(ctx.getImageData(0, 0, PAINT_SIZE, PAINT_SIZE));
    if (paintUndoStack.length > 20) paintUndoStack.shift();
    isPainting = true;
    controls.enabled = false;
    lastPaintUv = hit.uv.clone();
    stampUvDot(hit.uv.x, hit.uv.y);
    if (paintMode === 'smooth' || paintMode === 'fix' || paintMode === 'protect') {
      paintMarks.push({
        kind: paintMode,
        point: [Number(hit.point.x.toFixed(4)), Number(hit.point.y.toFixed(4)), Number(hit.point.z.toFixed(4))],
        uv: [Number(hit.uv.x.toFixed(4)), Number(hit.uv.y.toFixed(4))],
        camera: getCameraState(),
      });
    }
    ev.preventDefault();
  }

  function onPaintPointerMove(ev: PointerEvent): void {
    if (!isPainting || paintMode === 'off') return;
    const hit = raycastPaintHit(ev);
    if (!hit || !hit.uv) {
      lastPaintUv = null;
      return;
    }
    if (lastPaintUv) {
      const dx = (hit.uv.x - lastPaintUv.x) * PAINT_SIZE;
      const dy = (hit.uv.y - lastPaintUv.y) * PAINT_SIZE;
      const dist = Math.hypot(dx, dy);
      // Avoid bridging across UV island seams (> 90px sudden jump in UV space)
      if (dist > 0.5 && dist < 90) {
        const steps = Math.max(1, Math.ceil(dist / Math.max(2, brushRadiusPx * 0.35)));
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          stampUvDot(lastPaintUv.x + (hit.uv.x - lastPaintUv.x) * t, lastPaintUv.y + (hit.uv.y - lastPaintUv.y) * t);
        }
      } else {
        stampUvDot(hit.uv.x, hit.uv.y);
      }
    } else {
      stampUvDot(hit.uv.x, hit.uv.y);
    }
    lastPaintUv = hit.uv.clone();
  }

  function onPaintPointerUp(): void {
    if (!isPainting) return;
    isPainting = false;
    lastPaintUv = null;
    controls.enabled = true;
  }

  renderer.domElement.addEventListener('pointerdown', onPaintPointerDown);
  window.addEventListener('pointermove', onPaintPointerMove);
  window.addEventListener('pointerup', onPaintPointerUp);

  const animate = () => {
    if (disposed) return;
    rafId = requestAnimationFrame(animate);
    const dt = clock.getDelta();
    if (mixer && playing) mixer.update(dt);
    if (socketFrame && resolvedBone) updateSocketFrame();
    controls.update();
    renderer.render(scene, activeCamera);
  };
  animate();

  return {
    load,
    fit,
    setCamera: applyCameraState,
    getCamera: getCameraState,
    onCameraChange(cb) {
      camListeners.add(cb);
      return () => camListeners.delete(cb);
    },
    setClip(clipId) {
      if (!mixer) return;
      mixer.stopAllAction();
      activeClip = clipId;
      const clip = animations.find((a) => a.name === clipId);
      if (clip) mixer.clipAction(clip).play();
    },
    setPlaying(nextPlaying) {
      playing = nextPlaying;
    },
    getClips() {
      return animations.map((a) => a.name);
    },
    setWireframe: applyWireframe,
    setTextureFilter: applyTextureFilter,
    setShadingMode: applyShadingMode,
    setPixelScale: applyPixelScale,
    setGrid(visible) {
      showGrid = visible;
      if (grid) grid.visible = visible;
    },
    setAutoRotate(enabled) {
      controls.autoRotate = enabled;
    },
    setProjection: setProjectionInternal,
    applyPreset(preset) {
      const p = CAMERA_PRESETS[preset];
      if (p) applyCameraState(p);
    },
    setSocketTransform(transform) {
      applySocketToAnchor(transform);
    },
    setSocketGizmoMode: setupSocketGizmo,
    getSocketTransform() {
      return currentSocket ? { ...currentSocket } : null;
    },
    setAttachmentVisual,
    setPaintMode(mode: ReviewPaintMode) {
      paintMode = mode;
      renderer.domElement.style.cursor = mode === 'off' ? '' : 'crosshair';
      if (mode !== 'off' && currentRoot && paintOverlayMeshes.length === 0) {
        attachPaintOverlayToRoot(currentRoot);
      }
    },
    setBrushRadius(radiusPx: number) {
      brushRadiusPx = Math.max(3, Math.min(80, radiusPx));
    },
    clearPaintMask() {
      const ctx = ensurePaintCanvas();
      if (!ctx || !paintTex) return;
      paintUndoStack.push(ctx.getImageData(0, 0, PAINT_SIZE, PAINT_SIZE));
      if (paintUndoStack.length > 20) paintUndoStack.shift();
      ctx.clearRect(0, 0, PAINT_SIZE, PAINT_SIZE);
      paintTex.needsUpdate = true;
      paintMarks = [];
    },
    clearPaintChannel(kind: 'smooth' | 'fix' | 'protect') {
      const ctx = ensurePaintCanvas();
      if (!ctx || !paintTex) return;
      const img = ctx.getImageData(0, 0, PAINT_SIZE, PAINT_SIZE);
      paintUndoStack.push(new ImageData(new Uint8ClampedArray(img.data), img.width, img.height));
      if (paintUndoStack.length > 20) paintUndoStack.shift();
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3];
        if (a === 0) continue;
        const r = d[i];
        const g = d[i + 1];
        const b = d[i + 2];
        const margin = a <= 24 ? 2 : 14;
        const match =
          kind === 'smooth'
            ? b > Math.max(r, g) + margin
            : kind === 'fix'
              ? r > Math.max(g, b) + margin
              : g > Math.max(r, b) + margin;
        if (match) {
          d[i] = 0;
          d[i + 1] = 0;
          d[i + 2] = 0;
          d[i + 3] = 0;
        }
      }
      ctx.putImageData(img, 0, 0);
      paintTex.needsUpdate = true;
      paintMarks = paintMarks.filter((m) => m.kind !== kind);
    },
    hasPaintChannel(kind: 'smooth' | 'fix' | 'protect') {
      if (!paintCtx) return false;
      const d = paintCtx.getImageData(0, 0, PAINT_SIZE, PAINT_SIZE).data;
      let count = 0;
      for (let i = 0; i < d.length; i += 4) {
        const a = d[i + 3];
        if (a <= 14) continue;
        const r = d[i];
        const g = d[i + 1];
        const b = d[i + 2];
        const match =
          kind === 'smooth'
            ? b > Math.max(r, g) + 18
            : kind === 'fix'
              ? r > Math.max(g, b) + 18
              : g > Math.max(r, b) + 18;
        if (match && ++count >= 8) return true;
      }
      return false;
    },
    undoPaintStroke() {
      const ctx = ensurePaintCanvas();
      if (!ctx || !paintTex || paintUndoStack.length === 0) return;
      const prev = paintUndoStack.pop()!;
      ctx.putImageData(prev, 0, 0);
      paintTex.needsUpdate = true;
      if (paintMarks.length > 0) paintMarks.pop();
    },
    async loadPaintMask(srcUrl: string) {
      const ctx = ensurePaintCanvas();
      if (!ctx || !paintTex) return;
      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Failed to load paint mask'));
        img.src = srcUrl;
      });
      ctx.clearRect(0, 0, PAINT_SIZE, PAINT_SIZE);
      ctx.drawImage(img, 0, 0, PAINT_SIZE, PAINT_SIZE);
      paintTex.needsUpdate = true;
    },
    exportPaintMaskPng() {
      if (!paintCanvas) return null;
      return paintCanvas.toDataURL('image/png');
    },
    getPaintMarks() {
      return [...paintMarks];
    },
    async captureFrame(mime = 'image/png') {
      renderer.render(scene, activeCamera);
      return new Promise((resolve) => renderer.domElement.toBlob((blob) => resolve(blob), mime));
    },
    getAnnotationContext(): AnnotationContext {
      return {
        assetKind: 'mesh',
        viewportSize: [renderer.domElement.clientWidth, renderer.domElement.clientHeight],
        camera: getCameraState(),
        clip: activeClip || undefined,
      };
    },
    dispose() {
      disposed = true;
      gate.invalidate();
      attachGate.invalidate();
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onPaintPointerDown);
      window.removeEventListener('pointermove', onPaintPointerMove);
      window.removeEventListener('pointerup', onPaintPointerUp);
      clearPaintOverlayMeshes();
      restoreAndClearMaterialCache();
      paintTex?.dispose();
      paintOverlayMat?.dispose();
      camListeners.clear();
      if (transformControls) {
        transformControls.dispose();
        transformControls = null;
      }
      if (attachmentVisualRoot) {
        disposeObject3D(attachmentVisualRoot);
        attachmentVisualRoot = null;
      }
      if (currentRoot) {
        disposeObject3D(currentRoot);
        currentRoot = null;
      }
      controls.dispose();
      renderer.dispose();
    },
  };
}
