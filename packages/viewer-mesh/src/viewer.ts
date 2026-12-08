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
  context: { three: typeof THREE },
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
  return async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} loading prop-mesh ${url}`);
    const data = (await res.json()) as PropMeshDoc;
    const group = new THREE.Group();
    const texLoader = new THREE.TextureLoader();
    const base = textureBaseUrl ?? new URL('./', new URL(url, globalThis.location?.href ?? 'http://localhost/')).href;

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

export interface MeshViewerOptions {
  src?: string;
  format?: string;
  background?: string;
  showGrid?: boolean;
  wireframe?: boolean;
  autoRotate?: boolean;
  projection?: 'perspective' | 'ortho';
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

export interface MeshViewerHandle extends ViewportHandle {
  load(src: string, format?: string): Promise<void>;
  setWireframe(enabled: boolean): void;
  setGrid(visible: boolean): void;
  setAutoRotate(enabled: boolean): void;
  setProjection(projection: 'perspective' | 'ortho'): void;
  applyPreset(preset: CameraPresetName): void;
  setSocketTransform(transform: SocketTransform): void;
  setSocketGizmoMode(mode: 'translate' | 'rotate' | 'scale' | 'off'): void;
  getSocketTransform(): SocketTransform | null;
}

function disposeObject3D(obj: THREE.Object3D): void {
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
  let currentRoot: THREE.Object3D | null = null;
  let mixer: THREE.AnimationMixer | null = null;
  let animations: THREE.AnimationClip[] = [];
  let activeClip = '';
  let playing = true;
  let orthoHeight = 2.2;
  let fitCenter = new THREE.Vector3(0, 0.85, 0);
  let fitRadius = 1.0;

  // Optional 3D Socket / Attachment Nudge Gizmo
  let socketAnchor: THREE.Group | null = null;
  let transformControls: TransformControls | null = null;
  let currentSocket: SocketTransform | null = options.socketGizmo?.transform
    ? { ...options.socketGizmo.transform }
    : null;
  const socketOnChange = options.socketGizmo?.onChange;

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
    if (!socketAnchor) {
      socketAnchor = new THREE.Group();
      socketAnchor.name = 'as-socket-anchor';
      const axes = new THREE.AxesHelper(0.22);
      const marker = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.035, 0),
        new THREE.MeshBasicMaterial({ color: 0xf59e0b, wireframe: true }),
      );
      socketAnchor.add(axes, marker);
      scene.add(socketAnchor);
      if (currentSocket) {
        applySocketToAnchor(currentSocket);
      } else {
        currentSocket = {
          socket: 'hand_r',
          offset: [0, 0.9, 0],
          rotation: [0, 0, 0],
          scale: 1,
        };
        applySocketToAnchor(currentSocket);
      }
    }
    if (!transformControls) {
      transformControls = new TransformControls(activeCamera, renderer.domElement);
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
    currentSocket = { ...t };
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

  const applyWireframe = (enabled: boolean) => {
    wireframe = enabled;
    currentRoot?.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if ('wireframe' in m) (m as THREE.MeshStandardMaterial).wireframe = enabled;
        }
      }
    });
  };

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

  const load = async (src: string, format?: string): Promise<void> => {
    const token = gate.next();
    try {
      const custom = findCustomLoader(src, format);
      let loadedObj: THREE.Object3D;
      let loadedClips: THREE.AnimationClip[] = [];

      if (custom) {
        const res = await custom(src, { three: THREE });
        loadedObj = res.object;
        loadedClips = res.animations ?? [];
      } else {
        const gltf = await gltfLoader.loadAsync(src);
        loadedObj = gltf.scene;
        loadedClips = gltf.animations ?? [];
      }

      if (!gate.isCurrent(token) || disposed) {
        disposeObject3D(loadedObj);
        return;
      }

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
      // Hybrid GLBs carry both a skinned PBR base mesh (`splatBaseMesh`) and a Gaussian splat
      // `mode: 0` POINTS primitive. Three.js GLTFLoader instantiates POINTS unskinned as 1px dots,
      // which sit frozen next to the animated mesh; hide raw splat POINTS when a mesh is present.
      let hasTriangleMesh = false;
      currentRoot.traverse((obj) => {
        if (obj instanceof THREE.Mesh) hasTriangleMesh = true;
      });
      if (hasTriangleMesh) {
        currentRoot.traverse((obj) => {
          if (obj instanceof THREE.Points) {
            const geo = obj.geometry;
            const isSplatCloud =
              Boolean(obj.userData?.gaussianSplats) ||
              (Boolean(geo?.getAttribute('_scale')) && Boolean(geo?.getAttribute('_rotation'))) ||
              (Boolean(geo?.getAttribute('_SCALE')) && Boolean(geo?.getAttribute('_ROTATION')));
            if (isSplatCloud) {
              obj.visible = false;
            }
          }
        });
      }
      mixer = animations.length ? new THREE.AnimationMixer(currentRoot) : null;
      activeClip = '';
      scene.add(currentRoot);

      if (wireframe) applyWireframe(true);

      const box = new THREE.Box3().setFromObject(currentRoot);
      const size = box.getSize(new THREE.Vector3());
      fitCenter = box.getCenter(new THREE.Vector3());
      fitRadius = Math.max(size.length() * 0.5, 0.15);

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
    void load(options.src, options.format);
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

  const animate = () => {
    if (disposed) return;
    rafId = requestAnimationFrame(animate);
    const dt = clock.getDelta();
    if (mixer && playing) mixer.update(dt);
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
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      camListeners.clear();
      if (transformControls) {
        transformControls.dispose();
        transformControls = null;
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
