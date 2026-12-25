/** One canvas that shows a voxel scene in raking light, at the size on the screen the game would draw it. */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { AnnotationContext, CameraState, ViewportHandle } from '@asset-studio/viewer-core';
import { surfaceMaterial } from './materials.js';
import { meshFaces } from './mesher.js';
import type { SurfaceSetSpec } from './model.js';
import { reliefReach } from './relief.js';
import { sceneHalves, type VoxelScene } from './scenes.js';

/** The screen the game is judged on, by which distances mean what they do there. */
export const GAME_SCREEN = { height: 1080, fovDeg: 60 };

export interface RakingLight {
  /** Degrees from straight ahead to the right; 90 lies along the wall. */
  azimuthDeg: number;
  /** Degrees above level. */
  elevationDeg: number;
  strength: number;
  /** Light from all about, from 0. */
  fill: number;
}

export const DEFAULT_LIGHT: RakingLight = { azimuthDeg: -66, elevationDeg: 38, strength: 8, fill: 2.4 };

export type ReliefMode = 'auto' | 'on' | 'off';

/** Gives the picture of a texture asset, or null where there is none. */
export type TextureSource = (textureId: string) => Promise<THREE.Texture | null>;

export interface StageOptions {
  textures?: TextureSource;
  background?: string;
  /** No controls and no loop of its own: `render` draws it, as the proofs do. */
  still?: boolean;
}

const MAX_LAMPS = 6;

export class VoxelStage implements ViewportHandle {
  readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly three = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(35, 1, 0.02, 200);
  private readonly sun = new THREE.DirectionalLight(0xfff4e6, 1);
  private readonly sky = new THREE.HemisphereLight(0xeef1f5, 0x8a8178, 1);
  private readonly lamps: THREE.PointLight[] = [];
  private readonly controls: OrbitControls | null;
  private readonly listeners = new Set<(state: CameraState) => void>();
  private readonly observer: ResizeObserver | null;
  private readonly textures: TextureSource;
  private readonly pictures = new Map<string, Promise<THREE.Texture | null>>();
  private readonly materials = new Map<string, THREE.MeshStandardMaterial>();
  private content: { carved: THREE.Mesh; whole: THREE.Mesh } | null = null;
  private scene: VoxelScene | null = null;
  private light = DEFAULT_LIGHT;
  private reliefMode: ReliefMode = 'auto';
  private lampsOn = true;
  private wantsFrame = 0;
  private disposed = false;
  private sized = false;
  private fitWhenSized: number | null = null;
  private turn = 0;
  /** Told whenever the relief starts or stops being drawn, and how far off the camera is. */
  onReliefShown: ((shown: boolean, distance: number) => void) | null = null;

  constructor(
    private readonly host: HTMLElement,
    options: StageOptions = {},
  ) {
    this.textures = options.textures ?? (() => Promise.resolve(null));
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.three.background = new THREE.Color(options.background ?? '#15181d');
    this.canvas = this.renderer.domElement;
    this.canvas.className = 'as-vk-stage-canvas';
    host.appendChild(this.canvas);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(4096, 4096);
    this.sun.shadow.bias = -0.0002;
    this.sun.shadow.normalBias = 0.004;
    this.three.add(this.sun, this.sun.target, this.sky);
    if (options.still) {
      this.controls = null;
      this.observer = null;
    } else {
      this.controls = new OrbitControls(this.camera, this.canvas);
      this.controls.minDistance = 0.3;
      this.controls.maxDistance = 40;
      this.controls.addEventListener('change', () => {
        this.invalidate();
        const state = this.getCamera();
        for (const listener of this.listeners) listener(state);
      });
      this.observer = new ResizeObserver(() => this.resize(host.clientWidth, host.clientHeight, Math.min(window.devicePixelRatio || 1, 2)));
      this.observer.observe(host);
    }
    this.camera.position.set(0, 0, 6);
    this.setLight(DEFAULT_LIGHT);
  }

  /** Sizes the canvas. The view is a window of the game's screen, so what is 2 pixels wide there is 2 pixels wide here. */
  resize(width: number, height: number, pixelRatio = 1): void {
    if (width < 2 || height < 2 || this.disposed) return;
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.fov =
      (Math.atan((height / GAME_SCREEN.height) * Math.tan((GAME_SCREEN.fovDeg * Math.PI) / 360)) * 360) / Math.PI;
    this.camera.updateProjectionMatrix();
    this.sized = true;
    if (this.fitWhenSized !== null) this.fit(this.fitWhenSized);
    this.invalidate();
  }

  /** Shows a scene; resolves once its textures are in. */
  async setScene(scene: VoxelScene, set: SurfaceSetSpec | null): Promise<void> {
    const turn = (this.turn += 1);
    const names = [...new Set(scene.surfaces.map((name) => set?.surfaces[name]?.texture).filter((id): id is string => Boolean(id)))];
    const loaded = new Map(await Promise.all(names.map(async (id) => [id, await this.picture(id)] as const)));
    if (this.disposed || turn !== this.turn) return;
    this.clearContent();
    this.scene = scene;
    const order = Object.keys(set?.surfaces ?? {});
    const materials = scene.surfaces.map((name) => this.material(name, set, order.indexOf(name), loaded, scene.cubeMetres));
    const origin = scene.focus.map((edge) => edge * 2) as [number, number, number];
    const build = (relief: boolean) => {
      const faces = meshFaces(sceneHalves(scene, set, relief), scene.cubeMetres / 2, 0.5, origin);
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(faces.positions, 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(faces.normals, 3));
      geometry.setAttribute('uv', new THREE.BufferAttribute(faces.tiles, 2));
      geometry.setAttribute('tile', new THREE.BufferAttribute(faces.tiles, 2));
      geometry.setAttribute('corner', new THREE.BufferAttribute(faces.light, 1));
      geometry.setIndex(new THREE.BufferAttribute(faces.indices, 1));
      for (const group of faces.groups) geometry.addGroup(group.start, group.count, group.slot - 1);
      const mesh = new THREE.Mesh(geometry, materials);
      mesh.castShadow = mesh.receiveShadow = true;
      this.three.add(mesh);
      return mesh;
    };
    this.content = { carved: build(true), whole: build(false) };
    for (const lamp of scene.lamps.slice(0, MAX_LAMPS)) {
      const light = new THREE.PointLight(lamp.color, lamp.intensity * 3, lamp.range, 1.4);
      light.position.set(...(lamp.at.map((edge, axis) => (edge - scene.focus[axis]) * scene.cubeMetres) as [number, number, number]));
      light.visible = this.lampsOn;
      this.lamps.push(light);
      this.three.add(light);
    }
    this.placeSun();
    this.invalidate();
  }

  setLight(light: Partial<RakingLight>): void {
    this.light = { ...this.light, ...light };
    this.sky.intensity = this.light.fill;
    this.sun.intensity = this.light.strength;
    this.placeSun();
    this.invalidate();
  }

  setLamps(on: boolean): void {
    this.lampsOn = on;
    for (const lamp of this.lamps) lamp.visible = on;
    this.invalidate();
  }

  /** `auto` draws the relief as far as the game does. */
  setRelief(mode: ReliefMode): void {
    this.reliefMode = mode;
    this.invalidate();
  }

  setCamera(state: Partial<CameraState>): void {
    const now = { ...this.getCamera(), ...state };
    const target = new THREE.Vector3(...now.target);
    const [azimuth, pitch] = [THREE.MathUtils.degToRad(now.azimuthDeg), THREE.MathUtils.degToRad(now.pitchDeg)];
    this.camera.position
      .set(Math.sin(azimuth) * Math.cos(pitch), Math.sin(pitch), Math.cos(azimuth) * Math.cos(pitch))
      .multiplyScalar(now.distance)
      .add(target);
    this.camera.lookAt(target);
    this.target.copy(target);
    this.controls?.update();
    this.invalidate();
  }

  getCamera(): CameraState {
    const away = this.camera.position.clone().sub(this.target);
    const distance = away.length() || 1;
    return {
      azimuthDeg: THREE.MathUtils.radToDeg(Math.atan2(away.x, away.z)),
      pitchDeg: THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(away.y / distance, -1, 1))),
      distance,
      target: [this.target.x, this.target.y, this.target.z],
      projection: 'perspective',
      fovDeg: this.camera.fov,
    };
  }

  onCameraChange(listener: (state: CameraState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Straight ahead, as near as the whole scene fits. */
  fit(margin = 1.08): void {
    const scene = this.scene;
    if (!scene) return;
    // A canvas that is not laid out yet has no shape to fit to.
    this.fitWhenSized = this.sized ? null : margin;
    if (!this.sized) return;
    const [width, height] = scene.grid.size.map((edge) => edge * scene.cubeMetres);
    const half = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const centre = scene.grid.size.map((edge, axis) => (edge / 2 - scene.focus[axis]) * scene.cubeMetres);
    this.setCamera({
      distance: Math.max(height / 2 / half, width / 2 / half / this.camera.aspect) * margin,
      target: [centre[0], centre[1], 0],
    });
  }

  render(): void {
    if (this.disposed) return;
    const distance = this.camera.position.distanceTo(this.target);
    const reach = this.scene ? reliefReach(this.scene.cubeMetres, GAME_SCREEN.height, GAME_SCREEN.fovDeg) : 0;
    const shown = this.reliefMode === 'on' || (this.reliefMode === 'auto' && distance <= reach);
    if (this.content) {
      this.content.carved.visible = shown;
      this.content.whole.visible = !shown;
    }
    this.renderer.render(this.three, this.camera);
    this.onReliefShown?.(shown, distance);
  }

  captureFrame(mime = 'image/png'): Promise<Blob | null> {
    this.render();
    return new Promise((resolve) => this.canvas.toBlob(resolve, mime));
  }

  getAnnotationContext(): AnnotationContext {
    return { assetKind: 'mesh', viewportSize: [this.canvas.width, this.canvas.height], camera: this.getCamera() };
  }

  dispose(): void {
    this.disposed = true;
    if (this.wantsFrame) cancelAnimationFrame(this.wantsFrame);
    this.observer?.disconnect();
    this.controls?.dispose();
    this.clearContent();
    for (const material of this.materials.values()) {
      material.map?.dispose();
      material.dispose();
    }
    for (const picture of this.pictures.values()) void picture.then((texture) => texture?.dispose());
    this.listeners.clear();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.canvas.remove();
  }

  private readonly stillTarget = new THREE.Vector3();

  private get target(): THREE.Vector3 {
    return this.controls?.target ?? this.stillTarget;
  }

  /** Kept from scene to scene, so that drawing a relief compiles no shader again. */
  private material(
    name: string,
    set: SurfaceSetSpec | null,
    index: number,
    pictures: Map<string, THREE.Texture | null>,
    cubeMetres: number,
  ): THREE.MeshStandardMaterial {
    const spec = set?.surfaces[name];
    const key = JSON.stringify([spec ? { ...spec, relief: undefined } : null, index, cubeMetres]);
    let material = this.materials.get(key);
    if (!material) {
      material = surfaceMaterial(spec, Math.max(0, index), pictures.get(spec?.texture ?? '') ?? null, cubeMetres);
      this.materials.set(key, material);
    }
    return material;
  }

  private picture(id: string): Promise<THREE.Texture | null> {
    let picture = this.pictures.get(id);
    if (!picture) this.pictures.set(id, (picture = this.textures(id).catch(() => null)));
    return picture;
  }

  /** The sun looks at the whole scene from its side, and its shadows cover no more than that. */
  private placeSun(): void {
    const size = this.scene?.grid.size.map((edge) => edge * this.scene!.cubeMetres) ?? [2, 3, 1];
    const radius = Math.hypot(size[0], size[1], size[2]) / 2 + 0.1;
    const [azimuth, elevation] = [this.light.azimuthDeg, this.light.elevationDeg].map(THREE.MathUtils.degToRad);
    const centre = this.scene
      ? new THREE.Vector3(...this.scene.grid.size.map((edge, axis) => (edge / 2 - this.scene!.focus[axis]) * this.scene!.cubeMetres))
      : new THREE.Vector3();
    this.sun.target.position.copy(centre);
    this.sun.position
      .set(Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), Math.cos(azimuth) * Math.cos(elevation))
      .multiplyScalar(radius * 2)
      .add(centre);
    const shadow = this.sun.shadow.camera;
    shadow.left = shadow.bottom = -radius;
    shadow.right = shadow.top = radius;
    shadow.near = radius * 0.5;
    shadow.far = radius * 3.5;
    shadow.updateProjectionMatrix();
  }

  private invalidate(): void {
    if (this.wantsFrame || this.disposed || !this.controls) return;
    this.wantsFrame = requestAnimationFrame(() => {
      this.wantsFrame = 0;
      this.render();
    });
  }

  private clearContent(): void {
    if (this.content) {
      for (const mesh of [this.content.carved, this.content.whole]) {
        mesh.geometry.dispose();
        this.three.remove(mesh);
      }
      this.content = null;
    }
    for (const lamp of this.lamps.splice(0)) {
      this.three.remove(lamp);
      lamp.dispose();
    }
  }
}

/** Loads pictures from URLs that `urlOf` gives for texture ids. */
export function texturesFromUrls(urlOf: (textureId: string) => { url: string; nearest: boolean } | null): TextureSource {
  const loader = new THREE.TextureLoader();
  return async (id) => {
    const from = urlOf(id);
    if (!from) return null;
    const texture = await loader.loadAsync(from.url);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.magFilter = from.nearest ? THREE.NearestFilter : THREE.LinearFilter;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.anisotropy = 4;
    return texture;
  };
}
