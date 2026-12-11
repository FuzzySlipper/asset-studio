import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { BlockMeshCache, GenerationGuard, disposeOwnedSubtree, markOwnedObject } from './mesh-cache.js';
import type {
  BlockLayerSpec,
  BlockPickResult,
  BlockPlacement,
  BlockSceneHostOptions,
  Vec3Tuple,
} from './types.js';

const DEG2RAD = Math.PI / 180;
const LOAD_BATCH_SIZE = 24;

/**
 * Persistent Three.js 3D Block & Settlement Scene Host:
 * - Single WebGLRenderer + ResizeObserver + damped OrbitControls + optional WASD/QE fly
 * - Named visibility layer registry (`THREE.Group` per layer)
 * - Generation-guarded progressive mesh loading + GPU clone cache
 * - Horizontal cutaway clip plane, wireframe toggle, ghost-removal boxes, Box3Helper selection
 * - Raycast picking with click-vs-drag threshold and gizmo drag-end click suppression
 */
export class BlockSceneHost {
  readonly container: HTMLElement;
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  readonly meshCache: BlockMeshCache;
  readonly generation = new GenerationGuard();

  private readonly layers = new Map<string, THREE.Group>();
  private readonly placementsById = new Map<string, { root: THREE.Object3D; spec: BlockPlacement }>();
  private readonly overlayGroup = new THREE.Group();
  private readonly ghostGroup = new THREE.Group();
  private readonly raycaster = new THREE.Raycaster();
  private readonly clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e6);

  private selectionHelper: THREE.Box3Helper | null = null;
  private clipEnabled = false;
  private wireframeEnabled = false;
  private suppressNextClick = false;
  private pointerDownXY: [number, number] | null = null;
  private rafId = 0;
  private disposed = false;
  private resizeObserver: ResizeObserver | null = null;
  private readonly keysDown = new Set<string>();
  private readonly onPick?: (hit: BlockPickResult | null) => void;
  private readonly onProgress?: (progress: { loaded: number; total: number; failed: number }) => void;

  constructor(container: HTMLElement, options: BlockSceneHostOptions = {}) {
    this.container = container;
    this.onPick = options.onPick;
    this.onProgress = options.onProgress;
    this.meshCache = new BlockMeshCache(options.customLoaders, options.textureBase);

    const w = Math.max(1, container.clientWidth || 640);
    const h = Math.max(1, container.clientHeight || 420);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.localClippingEnabled = true;
    this.renderer.domElement.style.cssText = 'width:100%;height:100%;display:block;';
    container.innerHTML = '';
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(options.background || '#12161d');

    this.camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 4000);
    this.camera.position.set(24, 22, 24);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxDistance = 1600;

    const hemi = new THREE.HemisphereLight(0xdbe8ff, 0x3b3328, 0.9);
    const sun = new THREE.DirectionalLight(0xfff4df, 1.15);
    sun.position.set(35, 55, 28);
    this.scene.add(hemi, sun);

    this.overlayGroup.name = '__overlays';
    this.ghostGroup.name = '__ghosts';
    this.scene.add(this.overlayGroup, this.ghostGroup);

    for (const l of options.layers ?? []) {
      this.ensureLayer(l.id, l.visible !== false);
    }

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(container);
    }

    this.renderer.domElement.addEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.handlePointerUp);
    if (options.enableFlyKeys) {
      window.addEventListener('keydown', this.handleKeyDown);
      window.addEventListener('keyup', this.handleKeyUp);
    }

    this.startLoop();
  }

  private resize(): void {
    if (this.disposed) return;
    const w = Math.max(1, this.container.clientWidth || 640);
    const h = Math.max(1, this.container.clientHeight || 420);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  private startLoop(): void {
    let last = performance.now();
    const tick = (now: number) => {
      if (this.disposed) return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      if (this.keysDown.size > 0) {
        this.stepFlyKeys(dt);
      }
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stepFlyKeys(dt: number): void {
    const speed = (this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight') ? 28 : 10) * dt;
    const forward = new THREE.Vector3();
    this.camera.getWorldDirection(forward);
    forward.y = 0;
    if (forward.lengthSq() > 1e-6) forward.normalize();
    const right = new THREE.Vector3().crossVectors(forward, THREE.Object3D.DEFAULT_UP).normalize();
    const move = new THREE.Vector3();
    if (this.keysDown.has('KeyW')) move.add(forward);
    if (this.keysDown.has('KeyS')) move.sub(forward);
    if (this.keysDown.has('KeyD')) move.add(right);
    if (this.keysDown.has('KeyA')) move.sub(right);
    if (this.keysDown.has('KeyE')) move.y += 1;
    if (this.keysDown.has('KeyQ')) move.y -= 1;
    if (move.lengthSq() > 1e-6) {
      move.normalize().multiplyScalar(speed);
      this.camera.position.add(move);
      this.controls.target.add(move);
    }
  }

  private handleKeyDown = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    this.keysDown.add(e.code);
  };

  private handleKeyUp = (e: KeyboardEvent) => {
    this.keysDown.delete(e.code);
  };

  private handlePointerDown = (e: PointerEvent) => {
    if (e.button === 0) this.pointerDownXY = [e.clientX, e.clientY];
  };

  private handlePointerUp = (e: PointerEvent) => {
    if (e.button !== 0 || !this.pointerDownXY) return;
    const [dx, dy] = [e.clientX - this.pointerDownXY[0], e.clientY - this.pointerDownXY[1]];
    this.pointerDownXY = null;
    if (Math.hypot(dx, dy) > 4) return;
    if (this.suppressNextClick) {
      this.suppressNextClick = false;
      return;
    }
    const hit = this.pickAt(e.clientX, e.clientY);
    this.onPick?.(hit);
  };

  /** Suppresses the next canvas click pick (called on TransformControls drag end). */
  suppressNextPick(): void {
    this.suppressNextClick = true;
  }

  ensureLayer(id: string, visible = true): THREE.Group {
    let g = this.layers.get(id);
    if (!g) {
      g = new THREE.Group();
      g.name = `layer:${id}`;
      g.visible = visible;
      this.layers.set(id, g);
      this.scene.add(g);
    }
    return g;
  }

  setLayerVisible(id: string, visible: boolean): void {
    const g = this.layers.get(id);
    if (g) g.visible = visible;
  }

  setLayers(visibility: Record<string, boolean>): void {
    for (const [id, vis] of Object.entries(visibility)) {
      this.setLayerVisible(id, vis);
    }
  }

  setClipHeight(y: number | null): void {
    this.clipEnabled = y !== null && Number.isFinite(y);
    if (this.clipEnabled && y !== null) {
      this.clipPlane.constant = y;
    }
    this.applyMaterialFlags(this.scene);
  }

  setWireframe(enabled: boolean): void {
    this.wireframeEnabled = enabled;
    this.applyMaterialFlags(this.scene);
  }

  private applyMaterialFlags(root: THREE.Object3D): void {
    root.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (!m.isMesh || !m.material) return;
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      for (const mat of mats) {
        if ('wireframe' in mat) {
          (mat as THREE.MeshStandardMaterial).wireframe = this.wireframeEnabled;
        }
        mat.clippingPlanes = this.clipEnabled ? [this.clipPlane] : [];
      }
    });
  }

  clearScene(): number {
    const token = this.generation.next();
    this.clearSelection();
    this.clearGhosts();
    for (const g of this.layers.values()) {
      disposeOwnedSubtree(g);
      g.clear();
    }
    disposeOwnedSubtree(this.overlayGroup);
    this.overlayGroup.clear();
    this.placementsById.clear();
    return token;
  }

  addOverlay(obj: THREE.Object3D, layerId?: string): THREE.Object3D {
    markOwnedObject(obj);
    const parent = layerId ? this.ensureLayer(layerId) : this.overlayGroup;
    parent.add(obj);
    return obj;
  }

  /** Renders red wireframe ghost boxes for removed placements (e.g. Dagger ARCH3D variants). */
  setGhostBoxes(boxes: Array<{ min: Vec3Tuple; max: Vec3Tuple }>): void {
    this.clearGhosts();
    for (const b of boxes) {
      const size = [
        Math.max(0.05, b.max[0] - b.min[0]),
        Math.max(0.05, b.max[1] - b.min[1]),
        Math.max(0.05, b.max[2] - b.min[2]),
      ];
      const geo = new THREE.BoxGeometry(size[0], size[1], size[2]);
      const edges = new THREE.EdgesGeometry(geo);
      geo.dispose();
      const mat = new THREE.LineBasicMaterial({ color: 0xff5964 });
      const wire = new THREE.LineSegments(edges, mat);
      wire.position.set(
        (b.min[0] + b.max[0]) / 2,
        (b.min[1] + b.max[1]) / 2,
        (b.min[2] + b.max[2]) / 2,
      );
      markOwnedObject(wire);
      this.ghostGroup.add(wire);
    }
  }

  clearGhosts(): void {
    disposeOwnedSubtree(this.ghostGroup);
    this.ghostGroup.clear();
  }

  /**
   * Loads placements in progressive batches under a fresh generation token so rapid
   * block switches drop stale async loads cleanly without leaking cached GPU resources.
   */
  async showPlacements(placements: BlockPlacement[], opts?: { preserveCamera?: boolean }): Promise<void> {
    const token = this.clearScene();
    let loaded = 0;
    let failed = 0;
    const total = placements.length;
    this.onProgress?.({ loaded, total, failed });

    for (let i = 0; i < placements.length; i += LOAD_BATCH_SIZE) {
      if (!this.generation.isCurrent(token)) return;
      const batch = placements.slice(i, i + LOAD_BATCH_SIZE);
      await Promise.all(
        batch.map(async (spec) => {
          const holder = new THREE.Group();
          holder.name = `placement:${spec.id}`;
          holder.position.set(spec.position[0], spec.position[1] + (spec.yOffset ?? 0), spec.position[2]);
          if (spec.quaternion) {
            holder.quaternion.set(spec.quaternion[0], spec.quaternion[1], spec.quaternion[2], spec.quaternion[3]);
          } else if (spec.yawDeg) {
            holder.rotation.y = spec.yawDeg * DEG2RAD;
          }
          if (typeof spec.scale === 'number') {
            holder.scale.setScalar(spec.scale);
          } else if (Array.isArray(spec.scale)) {
            holder.scale.set(spec.scale[0], spec.scale[1], spec.scale[2]);
          }
          holder.userData = {
            ...(spec.userData ?? {}),
            asPickId: spec.id,
            asPickLayer: spec.layer,
          };

          try {
            if (spec.url) {
              const mesh = await this.meshCache.cloneMesh(spec.url);
              if (!this.generation.isCurrent(token)) return;
              holder.add(mesh);
            } else if (spec.fallbackObject) {
              const fb = markOwnedObject(spec.fallbackObject());
              holder.add(fb);
            }
            if (spec.attachments?.length) {
              for (const att of spec.attachments) {
                try {
                  const attObj = await this.meshCache.cloneMesh(att.url);
                  if (!this.generation.isCurrent(token)) return;
                  if (att.offset) attObj.position.set(att.offset[0], att.offset[1], att.offset[2]);
                  if (att.yawDeg) attObj.rotation.y = att.yawDeg * DEG2RAD;
                  holder.add(attObj);
                } catch {
                  // optional wear/attachment mesh missing
                }
              }
            }
            loaded += 1;
          } catch {
            failed += 1;
            if (spec.fallbackObject) {
              holder.add(markOwnedObject(spec.fallbackObject()));
            }
          }

          if (!this.generation.isCurrent(token)) return;
          holder.traverse((c) => {
            c.userData.asPickId = spec.id;
            c.userData.asPickLayer = spec.layer;
          });
          this.applyMaterialFlags(holder);
          this.ensureLayer(spec.layer).add(holder);
          this.placementsById.set(spec.id, { root: holder, spec });
        }),
      );
      if (!this.generation.isCurrent(token)) return;
      this.onProgress?.({ loaded, total, failed });
    }

    if (!opts?.preserveCamera && this.generation.isCurrent(token)) {
      this.frameAll();
    }
  }

  getPlacementObject(id: string): { root: THREE.Object3D; spec: BlockPlacement } | undefined {
    return this.placementsById.get(id);
  }

  setPlacementTransform(id: string, position: Vec3Tuple, yawDeg?: number): void {
    const entry = this.placementsById.get(id);
    if (!entry) return;
    entry.spec = { ...entry.spec, position, yawDeg: yawDeg ?? entry.spec.yawDeg };
    entry.root.position.set(position[0], position[1] + (entry.spec.yOffset ?? 0), position[2]);
    if (yawDeg !== undefined) {
      entry.root.rotation.set(0, yawDeg * DEG2RAD, 0);
    }
    this.refreshSelectionHelper(entry.root);
  }

  selectPlacement(id: string | null): THREE.Object3D | null {
    this.clearSelection();
    if (!id) return null;
    const entry = this.placementsById.get(id);
    if (!entry) return null;
    this.refreshSelectionHelper(entry.root);
    return entry.root;
  }

  private refreshSelectionHelper(obj: THREE.Object3D): void {
    this.clearSelection();
    const box = new THREE.Box3().setFromObject(obj);
    if (box.isEmpty()) return;
    this.selectionHelper = new THREE.Box3Helper(box, 0xe4a94c);
    this.scene.add(this.selectionHelper);
  }

  clearSelection(): void {
    if (this.selectionHelper) {
      this.scene.remove(this.selectionHelper);
      this.selectionHelper.geometry.dispose();
      (this.selectionHelper.material as THREE.Material).dispose();
      this.selectionHelper = null;
    }
  }

  pickAt(clientX: number, clientY: number): BlockPickResult | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const targets: THREE.Object3D[] = [];
    for (const g of this.layers.values()) {
      if (g.visible) targets.push(g);
    }
    const hits = this.raycaster.intersectObjects(targets, true);
    for (const h of hits) {
      const id = h.object.userData?.asPickId as string | undefined;
      const layer = h.object.userData?.asPickLayer as string | undefined;
      if (id && layer) {
        const entry = this.placementsById.get(id);
        return {
          id,
          layer,
          point: [h.point.x, h.point.y, h.point.z],
          object: entry?.root ?? h.object,
          userData: entry?.spec.userData ?? {},
        };
      }
    }
    return null;
  }

  frameAll(clampInsideBounds?: { min: Vec3Tuple; max: Vec3Tuple }): void {
    const box = new THREE.Box3();
    for (const g of this.layers.values()) {
      if (g.visible && g.children.length > 0) {
        box.expandByObject(g);
      }
    }
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(2, size.length() * 0.5);
    const dist = radius * 1.45;
    const pos = center.clone().add(new THREE.Vector3(dist * 0.65, dist * 0.55, dist * 0.65));
    if (clampInsideBounds) {
      const pad = 0.55;
      pos.x = Math.max(clampInsideBounds.min[0] + pad, Math.min(clampInsideBounds.max[0] - pad, pos.x));
      pos.y = Math.max(clampInsideBounds.min[1] + pad, Math.min(clampInsideBounds.max[1] - pad, pos.y));
      pos.z = Math.max(clampInsideBounds.min[2] + pad, Math.min(clampInsideBounds.max[2] - pad, pos.z));
    }
    this.controls.target.copy(center);
    this.camera.position.copy(pos);
    this.controls.update();
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver?.disconnect();
    this.renderer.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.handlePointerUp);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    this.clearScene();
    this.controls.dispose();
    this.renderer.dispose();
    this.container.innerHTML = '';
  }
}
