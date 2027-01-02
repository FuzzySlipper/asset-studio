/** One canvas that shows a voxel scene in raking light, at the size on the screen the game would draw it. */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { AnnotationContext, CameraState, ViewportHandle } from '@asset-studio/viewer-core';
import { surfaceMaterial } from './materials.js';
import { meshFaces, meshRooms } from './mesher.js';
import type { SurfaceSetSpec } from './model.js';
import type { Size3 } from './grid.js';
import { OverlayGroup, type FileSource } from './overlay-stage.js';
import { reliefDistances, reliefReach } from './relief.js';
import { sceneHalvesWithShapes, type ScenePicture, type VoxelScene } from './scenes.js';
import { FACES } from './voxel-model.js';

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

/** Gives the picture of a texture asset by its id, or an image that a model names by its path, or null where there is none. */
export type TextureSource = (name: string, of?: 'texture' | 'image') => Promise<THREE.Texture | null>;
type Located = { url: string; nearest: boolean } | null;

export interface StageOptions {
  textures?: TextureSource;
  /** Where the pictures and meshes of overlays are. */
  files?: FileSource;
  background?: string;
  /** Enable transparent WebGL clear buffer for alpha/silhouette proofing. */
  alpha?: boolean;
  /** Target display height in pixels for SmallestCube=2px relief LOD and camera FOV scaling (default 1080). */
  displayHeight?: number;
  /** No controls and no loop of its own: `render` draws it, as the proofs do. */
  still?: boolean;
}

const MAX_LAMPS = 6;
/** How much is in sight, from top to bottom: of a thing that is looked at, and where one stands in rooms. */
const [FOV, EYE_FOV] = [35, 68];
/** What is carried through rooms, as a torch is. */
const CARRIED = { color: '#ffd9a8', intensity: 5, range: 9 };
/** How long an image that was not there is taken to be missing. */
const ASK_AGAIN_MS = 5000;
/** What a picture's place is where there is no image to show. */
const NO_IMAGE = '#8d97a5';

/** From where a free-standing thing is seen first. */
export const FREE_VIEW = { azimuthDeg: 32, pitchDeg: 22 };

/** A box drawn as its edges, in metres from the scene's focus. */
export interface Outline {
  from: Size3;
  to: Size3;
  color: string;
}

export interface Ray {
  /** In metres from the scene's focus. */
  origin: Size3;
  direction: Size3;
}

/** The cubes of one scene. Each mesh is built when it is first drawn. */
interface Part {
  group: THREE.Group;
  scene: VoxelScene;
  carved: THREE.Mesh | null;
  whole: THREE.Mesh | null;
  build: (relief: boolean) => THREE.Mesh;
  /** What lies over the cubes, as {@link VoxelScene.pictures} says. */
  panels: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>[];
}

export class VoxelStage implements ViewportHandle {
  readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly three = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.02, 200);
  private readonly sun = new THREE.DirectionalLight(0xfff4e6, 1);
  private readonly sky = new THREE.HemisphereLight(0xeef1f5, 0x8a8178, 1);
  private readonly lamps: THREE.PointLight[] = [];
  private readonly controls: OrbitControls | null;
  private readonly listeners = new Set<(state: CameraState) => void>();
  private readonly observer: ResizeObserver | null;
  private readonly textures: TextureSource;
  private readonly pictures = new Map<string, Promise<THREE.Texture | null>>();
  private readonly images = new Map<string, Promise<THREE.Texture | null>>();
  private readonly materials = new Map<string, THREE.MeshStandardMaterial>();
  /** The scene and the things in it. */
  private parts: Part[] = [];
  private carving: ReturnType<typeof setTimeout> | undefined;
  private carried: THREE.PointLight | null = null;
  private readonly ground = new THREE.Group();
  private readonly outlines = new THREE.Group();
  private readonly overlays: OverlayGroup;
  private overlaysOn = true;
  private nextOverlay: ReturnType<typeof setTimeout> | undefined;
  private groundOn = true;
  private groundOf = '';
  private model: { root: THREE.Object3D; mixer: THREE.AnimationMixer; clips: THREE.AnimationClip[] } | null = null;
  private modelTurn = 0;
  private playing: THREE.AnimationAction | null = null;
  private turning = false;
  private lastFrame = 0;
  private scene: VoxelScene | null = null;
  private light = DEFAULT_LIGHT;
  private reliefMode: ReliefMode = 'auto';
  private lampsOn = true;
  private pointLightShadows = false;
  private displayHeight: number;
  private canvasHeight = 0;
  private wantsFrame = 0;
  private disposed = false;
  private sized = false;
  private fitWhenSized: number | null = null;
  private turn = 0;
  /** Told whenever the relief starts or stops being drawn, and how far off the camera is. */
  onReliefShown: ((shown: boolean, distance: number, reach: number) => void) | null = null;

  constructor(
    private readonly host: HTMLElement,
    options: StageOptions = {},
  ) {
    this.displayHeight = Math.max(240, Math.round(options.displayHeight ?? GAME_SCREEN.height));
    this.textures = options.textures ?? (() => Promise.resolve(null));
    this.overlays = new OverlayGroup(options.files ?? (() => null));
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: options.alpha ?? false, preserveDrawingBuffer: true });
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
    this.three.add(this.sun, this.sun.target, this.sky, this.ground, this.outlines, this.overlays.group);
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
    this.canvasHeight = height;
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.fov =
      (Math.atan((height / this.displayHeight) * Math.tan((GAME_SCREEN.fovDeg * Math.PI) / 360)) * 360) / Math.PI;
    this.camera.updateProjectionMatrix();
    this.sized = true;
    if (this.fitWhenSized !== null) this.fit(this.fitWhenSized);
    // A new size empties the canvas, so it is drawn at once rather than a frame later.
    if (this.controls && this.scene) this.render();
    this.invalidate();
  }

  /** Sets the target display height (e.g. 1080, 1440, 1600, 2160) for FOV scaling and SmallestCube=2px relief LOD. */
  setDisplayHeight(height: number): void {
    const next = Math.max(240, Math.round(height));
    if (next === this.displayHeight) return;
    this.displayHeight = next;
    this.syncDistanceBounds();
    if (this.canvasHeight >= 2 && !this.carried) {
      this.camera.fov =
        (Math.atan((this.canvasHeight / this.displayHeight) * Math.tan((GAME_SCREEN.fovDeg * Math.PI) / 360)) * 360) / Math.PI;
      this.camera.updateProjectionMatrix();
    }
    this.invalidate();
  }

  /** Keeps OrbitControls distance limits and camera far plane wide enough for every computed LOD cutoff stop. */
  private syncDistanceBounds(extraDistance = 0): void {
    const cube = this.scene?.cubeMetres ?? 0.0625;
    const stopMax = reliefDistances(cube, this.displayHeight, GAME_SCREEN.fovDeg).justPast;
    const maxDist = Math.max(40, Math.ceil(Math.max(stopMax, extraDistance) * 1.5));
    const minDist = Math.min(0.3, Math.max(0.05, cube * 2));
    if (this.controls) {
      this.controls.minDistance = minDist;
      this.controls.maxDistance = maxDist;
    }
    const neededFar = Math.max(200, maxDist * 4);
    if (this.camera.far !== neededFar) {
      this.camera.far = neededFar;
      this.camera.updateProjectionMatrix();
    }
  }

  /** Configures a point light's shadow cubemap frustum for close voxel bevels and relief grazing. */
  private configurePointLightShadow(light: THREE.PointLight): void {
    const on = this.pointLightShadows;
    light.castShadow = on;
    if (!on) return;
    const cube = this.scene?.cubeMetres ?? 0.0625;
    if (light.shadow.map && (light.shadow.map.width !== 1024 || light.shadow.map.height !== 1024)) {
      light.shadow.map.dispose();
      light.shadow.map = null;
    }
    light.shadow.mapSize.set(1024, 1024);
    // Three.js defaults PointLightShadow.camera.near to 0.5 m, which skips shadows across the central
    // wall patch for close wall lanterns (~0.11–0.25 m off the face). Keep near below half a cube.
    light.shadow.camera.near = Math.min(0.04, Math.max(0.005, cube * 0.5));
    light.shadow.camera.far = Math.max(light.shadow.camera.near + 1, light.distance > 0 ? light.distance : 8);
    light.shadow.camera.updateProjectionMatrix();
    light.shadow.bias = -0.0005;
    light.shadow.normalBias = Math.min(0.004, Math.max(0.0008, cube * 0.06));
  }

  /** Enables or disables shadow maps on scene point lights (used for close night/grazing checks). */
  setPointLightShadows(on: boolean): void {
    this.pointLightShadows = on;
    for (const lamp of this.lamps) this.configurePointLightShadow(lamp);
    this.invalidate();
  }

  /** Shows a scene; resolves once its textures are in. */
  async setScene(scene: VoxelScene, set: SurfaceSetSpec | null): Promise<void> {
    const turn = (this.turn += 1);
    const all = [{ scene, set }, ...(scene.things ?? []).map((thing) => ({ scene: thing.scene, set: thing.set === undefined ? set : thing.set }))];
    const names = [...new Set(all.flatMap((one) => one.scene.surfaces.map((name) => one.set?.surfaces[name]?.texture)).filter((id): id is string => Boolean(id)))];
    const loaded = new Map(await Promise.all(names.map(async (id) => [id, await this.picture(id)] as const)));
    const [images] = await Promise.all([Promise.all(all.map((one) => Promise.all((one.scene.pictures ?? []).map(({ image }) => (image ? this.image(image) : null))))), this.overlays.show(scene.overlays ?? [])]);
    if (this.disposed || turn !== this.turn) return;
    this.clearContent();
    this.scene = scene;
    this.syncDistanceBounds();
    this.parts = all.map((one, at) => {
      const part = this.partOf(one.scene, one.set, loaded, images[at]);
      const thing = scene.things?.[at - 1];
      if (thing) {
        part.group.position.set(...this.inMetres(thing.at));
        part.group.rotation.y = -THREE.MathUtils.degToRad(thing.turnDeg ?? 0);
      }
      this.three.add(part.group);
      return part;
    });
    this.layGround();
    for (let at = 0; at < Math.min(MAX_LAMPS, scene.lamps.length); at += 1) {
      const light = new THREE.PointLight();
      light.visible = this.lampsOn;
      this.lamps.push(light);
      this.three.add(light);
    }
    this.placeLamps();
    this.placeSun();
    this.invalidate();
  }

  private inMetres(cube: Size3): Size3 {
    return cube.map((edge, axis) => (edge - this.scene!.focus[axis]) * this.scene!.cubeMetres) as Size3;
  }

  private partOf(scene: VoxelScene, set: SurfaceSetSpec | null, pictures: Map<string, THREE.Texture | null>, images: (THREE.Texture | null)[]): Part {
    const order = Object.keys(set?.surfaces ?? {});
    const materials = scene.surfaces.map((name) => this.material(name, set, order.indexOf(name), pictures, scene.cubeMetres));
    const origin = scene.focus.map((edge) => edge * 2) as Size3;
    const group = new THREE.Group();
    const build = (relief: boolean) => {
      const tilesFrom = scene.tilesFrom
        ? (scene.tilesFrom.map((edge) => edge * 2) as Size3)
        : scene.free
          ? origin
          : undefined;
      let faces;
      if (!scene.large) {
        if (scene.shapes && !relief) {
          faces = meshFaces(
            scene.grid,
            scene.cubeMetres,
            1,
            scene.focus,
            scene.tilesFrom ?? (scene.free ? scene.focus : [0, 0, 0]),
            scene.shapes,
          );
        } else {
          const halved = sceneHalvesWithShapes(scene, set, relief);
          faces = meshFaces(halved.grid, scene.cubeMetres / 2, 0.5, origin, tilesFrom, halved.shapes);
        }
      } else {
        faces = relief
          ? meshRooms(sceneHalvesWithShapes(scene, set, true).grid, scene.cubeMetres / 2, 0.5, origin)
          : meshRooms(scene.grid, scene.cubeMetres, 1, scene.focus);
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(faces.positions, 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(faces.normals, 3));
      geometry.setAttribute('uv', new THREE.BufferAttribute(faces.tiles, 2));
      geometry.setAttribute('tile', new THREE.BufferAttribute(faces.tiles, 2));
      geometry.setAttribute('corner', new THREE.BufferAttribute(faces.light, 1));
      geometry.setIndex(new THREE.BufferAttribute(faces.indices, 1));
      for (const part of faces.groups) geometry.addGroup(part.start, part.count, part.slot - 1);
      const mesh = new THREE.Mesh(geometry, materials);
      mesh.castShadow = mesh.receiveShadow = true;
      group.add(mesh);
      return mesh;
    };
    const panels = (scene.pictures ?? []).map((picture, at) => {
      const panel = new THREE.Mesh(
        pictureGeometry(picture, scene, images[at]?.image as { width: number; height: number } | undefined),
        // Over the cubes, whichever of the two is a hair nearer.
        new THREE.MeshStandardMaterial({ map: images[at], color: images[at] ? '#ffffff' : NO_IMAGE, roughness: 0.75, alphaTest: 0.5, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }),
      );
      panel.receiveShadow = true;
      group.add(panel);
      return panel;
    });
    return { group, scene, carved: null, whole: null, build, panels };
  }

  /** The lamps nearest to where one is, as only so many can shine. */
  private placeLamps(): void {
    const { scene } = this;
    if (!scene) return;
    const at = this.carried?.position ?? new THREE.Vector3();
    const near = scene.lamps.map((lamp) => ({ lamp, place: new THREE.Vector3(...this.inMetres(lamp.at)) })).sort((a, b) => a.place.distanceToSquared(at) - b.place.distanceToSquared(at));
    this.lamps.forEach((light, index) => {
      const { lamp, place } = near[index];
      light.color.set(lamp.color);
      light.intensity = lamp.intensity * 3;
      light.distance = lamp.range;
      light.decay = 1.4;
      light.position.copy(place);
      this.configurePointLightShadow(light);
    });
  }

  /** Whether the overlays of what it shows are seen. */
  setOverlays(on: boolean): void {
    this.overlaysOn = on;
    this.placeSun();
    this.invalidate();
  }

  /** Whether foliage_lighting mesh overlays apply grazing-angle 4×4 Bayer dissolve. */
  setFoliageDissolve(on: boolean): void {
    this.overlays.setFoliageDissolve(on);
    this.invalidate();
  }

  private setFov(degrees: number): void {
    this.camera.fov = degrees;
    this.camera.updateProjectionMatrix();
  }

  /** Stands in the scene, in cubes from its corner, and looks along a compass direction with a light at hand; null leaves it. */
  setEye(eye: { at: Size3; headingDeg: number } | null): void {
    if (!eye || !this.scene) {
      if (this.carried) {
        this.three.remove(this.carried);
        this.carried.dispose();
        this.carried = null;
        this.setFov(FOV);
        this.placeLamps();
        this.invalidate();
      }
      return;
    }
    if (!this.carried) {
      this.carried = new THREE.PointLight(CARRIED.color, CARRIED.intensity, CARRIED.range, 1.4);
      this.three.add(this.carried);
      this.setFov(EYE_FOV);
    }
    const heading = THREE.MathUtils.degToRad(eye.headingDeg);
    const [ahead, place] = [new THREE.Vector3(Math.sin(heading), 0, -Math.cos(heading)), new THREE.Vector3(...this.inMetres(eye.at))];
    this.carried.position.copy(place).addScaledVector(ahead, -0.15).add(new THREE.Vector3(0, 0.2, 0));
    this.placeLamps();
    // It turns about a point right before the eye.
    this.setCamera({ azimuthDeg: -eye.headingDeg, pitchDeg: 0, distance: this.controls?.minDistance ?? 0.3, target: place.addScaledVector(ahead, this.controls?.minDistance ?? 0.3).toArray() });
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
    this.syncDistanceBounds(now.distance);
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

  /** Whether what it shows stands by itself. */
  get free(): boolean {
    return this.scene?.free === true;
  }

  /** From where what it shows is looked at first. */
  get firstView(): { azimuthDeg: number; pitchDeg: number } {
    return this.scene?.view ?? (this.free ? FREE_VIEW : { azimuthDeg: 0, pitchDeg: 0 });
  }

  /** Straight ahead, as near as the whole scene fits. */
  fit(margin = 1.08): void {
    const scene = this.scene;
    if (!scene) return;
    // A canvas that is not laid out yet has no shape to fit to.
    this.fitWhenSized = this.sized ? null : margin;
    if (!this.sized) return;
    if (scene.free || scene.view) return this.fitFree(scene, margin);
    const [width, height] = scene.grid.size.map((edge) => edge * scene.cubeMetres);
    const half = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const centre = scene.grid.size.map((edge, axis) => (edge / 2 - scene.focus[axis]) * scene.cubeMetres);
    this.setCamera({
      distance: Math.max(height / 2 / half, width / 2 / half / this.camera.aspect) * margin,
      target: [centre[0], centre[1], 0],
    });
  }

  /** From where the camera is turned to, as near as every corner is in sight. */
  private fitFree(scene: VoxelScene, margin: number): void {
    const { azimuthDeg, pitchDeg } = this.getCamera();
    const [azimuth, pitch] = [azimuthDeg, pitchDeg].map(THREE.MathUtils.degToRad);
    const out = new THREE.Vector3(Math.sin(azimuth) * Math.cos(pitch), Math.sin(pitch), Math.cos(azimuth) * Math.cos(pitch));
    const right = new THREE.Vector3(Math.cos(azimuth), 0, -Math.sin(azimuth));
    const up = new THREE.Vector3().crossVectors(out, right);
    const { size, centre } = this.extent(scene);
    const half = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    let distance = 0;
    for (let at = 0; at < 8; at += 1) {
      const corner = new THREE.Vector3(...([1, 2, 4].map((bit, axis) => (at & bit ? 0.5 : -0.5) * size[axis]) as Size3));
      const away = Math.max(Math.abs(corner.dot(up)) / half, Math.abs(corner.dot(right)) / half / this.camera.aspect);
      distance = Math.max(distance, away + corner.dot(out));
    }
    this.setCamera({ distance: distance * margin * 1.12, target: centre });
  }

  /** How large all that is seen of a scene is, and where its middle lies from its focus, in metres. */
  private extent({ grid, focus, cubeMetres }: VoxelScene): { size: Size3; centre: Size3 } {
    const box = new THREE.Box3(new THREE.Vector3(...focus).multiplyScalar(-cubeMetres), new THREE.Vector3(...(grid.size.map((edge, axis) => (edge - focus[axis]) * cubeMetres) as Size3)));
    if (this.overlaysOn && !this.overlays.empty) box.union(this.overlays.bounds);
    return { size: box.getSize(new THREE.Vector3()).toArray(), centre: box.getCenter(new THREE.Vector3()).toArray() };
  }

  /** Sets the canvas background colour, or null for transparent alpha clear (used in alpha/silhouette proofing). */
  setBackground(color: string | null): void {
    if (color === null) {
      this.three.background = null;
      this.renderer.setClearColor(0x000000, 0);
    } else {
      this.three.background = new THREE.Color(color);
      this.renderer.setClearColor(color, 1);
    }
    this.invalidate();
  }

  /** Frames the currently loaded GLB cleanly, optionally zooming into its upper canopy/silhouette region. */
  fitGlb(margin = 1.08, view?: { azimuthDeg: number; pitchDeg: number }, focusUpper = false): boolean {
    if (!this.model) return false;
    this.model.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.model.root);
    if (box.isEmpty()) return false;
    if (view) this.setCamera({ azimuthDeg: view.azimuthDeg, pitchDeg: view.pitchDeg });
    const sizeVec = box.getSize(new THREE.Vector3());
    const centreVec = box.getCenter(new THREE.Vector3());
    if (focusUpper) {
      centreVec.y = box.min.y + sizeVec.y * 0.64;
      sizeVec.multiplyScalar(0.58);
    }
    const { azimuthDeg, pitchDeg } = this.getCamera();
    const [azimuth, pitch] = [azimuthDeg, pitchDeg].map(THREE.MathUtils.degToRad);
    const out = new THREE.Vector3(Math.sin(azimuth) * Math.cos(pitch), Math.sin(pitch), Math.cos(azimuth) * Math.cos(pitch));
    const right = new THREE.Vector3(Math.cos(azimuth), 0, -Math.sin(azimuth));
    const up = new THREE.Vector3().crossVectors(out, right);
    const half = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    let distance = 0;
    for (let at = 0; at < 8; at += 1) {
      const corner = new THREE.Vector3(
        (at & 1 ? 0.5 : -0.5) * sizeVec.x,
        (at & 2 ? 0.5 : -0.5) * sizeVec.y,
        (at & 4 ? 0.5 : -0.5) * sizeVec.z,
      );
      const away = Math.max(Math.abs(corner.dot(up)) / half, Math.abs(corner.dot(right)) / half / this.camera.aspect);
      distance = Math.max(distance, away + corner.dot(out));
    }
    this.setCamera({ distance: Math.max(0.2, distance * margin * 1.12), target: centreVec.toArray() });
    return true;
  }

  /** The floor, its metre cells, and a ruler, for what stands free. */
  setGround(on: boolean): void {
    this.groundOn = on;
    this.ground.visible = on;
    this.invalidate();
  }

  setTurning(on: boolean): void {
    this.turning = on;
    this.invalidate();
  }

  setOutlines(boxes: readonly Outline[]): void {
    for (const one of this.outlines.children.splice(0) as THREE.LineSegments[]) {
      one.geometry.dispose();
      (one.material as THREE.Material).dispose();
    }
    for (const { from, to, color } of boxes) {
      const size = to.map((edge, axis) => edge - from[axis] + 0.002) as Size3;
      const box = new THREE.BoxGeometry(...size);
      const lines = new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, toneMapped: false }));
      box.dispose();
      lines.position.set(...(from.map((edge, axis) => (edge + to[axis]) / 2) as Size3));
      lines.renderOrder = 2;
      this.outlines.add(lines);
    }
    this.invalidate();
  }

  /** The line of sight through a place on the page. */
  rayAt(clientX: number, clientY: number): Ray {
    const box = this.canvas.getBoundingClientRect();
    const caster = new THREE.Raycaster();
    caster.setFromCamera(new THREE.Vector2(((clientX - box.left) / box.width) * 2 - 1, 1 - ((clientY - box.top) / box.height) * 2), this.camera);
    return { origin: caster.ray.origin.toArray(), direction: caster.ray.direction.toArray() };
  }

  /** The right button turns and the middle one moves, so that the left is free to draw with. */
  setDrawing(on: boolean): void {
    if (!this.controls) return;
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: on ? THREE.MOUSE.PAN : THREE.MOUSE.DOLLY, RIGHT: on ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN };
  }

  /** Shows a GLB in the scene's place, read as any program would; null shows the scene again. */
  async setGlb(bytes: Uint8Array<ArrayBuffer> | null): Promise<string[]> {
    const turn = (this.modelTurn += 1);
    const loaded = bytes && (await new GLTFLoader().parseAsync(bytes.slice().buffer, ''));
    if (this.disposed || turn !== this.modelTurn) {
      if (loaded) freed(loaded.scene);
      return [];
    }
    this.dropGlb();
    if (loaded) {
      loaded.scene.traverse((one) => {
        one.castShadow = one.receiveShadow = true;
        one.frustumCulled = false; // its clips throw pieces past the bounds it has at rest
      });
      this.model = { root: loaded.scene, mixer: new THREE.AnimationMixer(loaded.scene), clips: loaded.animations };
      this.three.add(loaded.scene);
      this.placeSun();
    }
    this.invalidate();
    return loaded?.animations.map((clip) => clip.name) ?? [];
  }

  /** Plays a clip of the GLB from its start, `idle` over and over; null lets it stand. */
  play(name: string | null): void {
    this.playing?.stop();
    this.playing = null;
    const clip = this.model?.clips.find((one) => one.name === name);
    if (this.model && clip) {
      this.playing = this.model.mixer.clipAction(clip).reset();
      this.playing.setLoop(name === 'idle' ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
      this.playing.clampWhenFinished = true;
      this.playing.play();
    }
    this.invalidate();
  }

  /** The GLB as it is so far into a clip, from 0 to 1. */
  pose(name: string, share: number): void {
    this.play(name);
    if (this.playing) this.model!.mixer.setTime(this.playing.getClip().duration * Math.min(share, 0.9999));
  }

  render(): void {
    if (this.disposed) return;
    const distance = this.camera.position.distanceTo(this.target);
    let shown = false;
    let firstReach = reliefReach(this.scene?.cubeMetres ?? 0.0625, this.displayHeight, GAME_SCREEN.fovDeg);
    for (const part of this.parts) {
      const reach = reliefReach(part.scene.cubeMetres, this.displayHeight, GAME_SCREEN.fovDeg);
      const carves = !this.model && (this.reliefMode === 'on' || (this.reliefMode === 'auto' && !part.scene.uncut && distance <= reach));
      if (part === this.parts[0]) {
        shown = carves;
        firstReach = reach;
      }
      const waits = carves && !part.carved && part.scene.large === true && this.controls !== null;
      if (waits) this.carveSoon(part);
      else if (carves) part.carved ??= part.build(true);
      if (!this.model && (!carves || waits)) part.whole ??= part.build(false);
      if (part.carved) part.carved.visible = carves;
      if (part.whole) part.whole.visible = !this.model && (!carves || waits);
      // An exported model has none.
      for (const panel of part.panels) panel.visible = !this.model;
    }
    // An exported model is seen as it is alone.
    this.overlays.group.visible = this.overlaysOn && !this.model;
    if (this.overlays.group.visible) {
      const next = this.overlays.face(this.camera, this.controls ? performance.now() : 0);
      clearTimeout(this.nextOverlay);
      if (this.controls && next < Infinity) this.nextOverlay = setTimeout(() => this.invalidate(), next);
    }
    this.renderer.render(this.three, this.camera);
    this.onReliefShown?.(shown, distance, firstReach);
  }

  /** Cuts the relief of a large part once what is there without it is on the screen. */
  private carveSoon(part: Part): void {
    this.carving ??= setTimeout(() => {
      this.carving = undefined;
      if (this.disposed || !this.parts.includes(part)) return this.invalidate();
      part.carved = part.build(true);
      this.invalidate();
    }, 60);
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
    clearTimeout(this.carving);
    clearTimeout(this.nextOverlay);
    this.overlays.dispose();
    this.observer?.disconnect();
    this.controls?.dispose();
    this.clearContent();
    this.dropGlb();
    this.setOutlines([]);
    freed(this.ground);
    for (const material of this.materials.values()) {
      material.map?.dispose();
      material.dispose();
    }
    for (const picture of [...this.pictures.values(), ...this.images.values()]) void picture.then((texture) => texture?.dispose());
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

  private image(path: string): Promise<THREE.Texture | null> {
    let image = this.images.get(path);
    if (!image) {
      this.images.set(path, (image = this.textures(path, 'image').catch(() => null)));
      // One that is not there may be put there while this is open; a redraw waits for it once in a while.
      void image.then((texture) => texture || setTimeout(() => this.images.delete(path), ASK_AGAIN_MS));
    }
    return image;
  }

  /** The sun looks at the whole scene from its side, and its shadows cover no more than that. */
  private placeSun(): void {
    let size: Size3 = [2, 3, 1];
    let middle: Size3 = [0, 0, 0];
    if (this.scene) {
      const ext = this.extent(this.scene);
      size = ext.size;
      middle = ext.centre;
    } else if (this.model) {
      const box = new THREE.Box3().setFromObject(this.model.root);
      if (!box.isEmpty()) {
        size = box.getSize(new THREE.Vector3()).toArray() as Size3;
        middle = box.getCenter(new THREE.Vector3()).toArray() as Size3;
      }
    }
    // What stands free throws its shadow on the ground beside it.
    const radius = (Math.hypot(size[0], size[1], size[2]) / 2) * (this.scene?.free || this.model ? 1.7 : 1) + 0.1;
    const [azimuth, elevation] = [this.light.azimuthDeg, this.light.elevationDeg].map(THREE.MathUtils.degToRad);
    const centre = new THREE.Vector3(...middle);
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
    this.wantsFrame = requestAnimationFrame((now) => {
      this.wantsFrame = 0;
      const passed = this.lastFrame ? Math.min(0.1, (now - this.lastFrame) / 1000) : 0;
      if (this.playing) this.model!.mixer.update(passed);
      if (this.turning) this.setCamera({ azimuthDeg: this.getCamera().azimuthDeg + 30 * passed });
      this.render();
      const goesOn = this.turning || (this.playing !== null && !this.playing.paused);
      this.lastFrame = goesOn ? now : 0;
      if (goesOn) this.invalidate();
    });
  }

  private dropGlb(): void {
    if (!this.model) return;
    this.play(null);
    this.model.mixer.stopAllAction();
    this.three.remove(this.model.root);
    freed(this.model.root);
    this.model = null;
  }

  private layGround(): void {
    const { scene } = this;
    const [upright, turn] = scene?.stands === 'wall' ? [2, Math.PI / 2] : [1, scene?.stands === 'ceiling' ? Math.PI : 0];
    const reach = scene?.free ? Math.max(1, Math.ceil(Math.max(...scene.grid.size.map((edge, axis) => (axis === upright ? 0 : edge * scene.cubeMetres))) - 0.001)) : 0;
    const out = scene?.stands === 'ceiling' ? scene.focus[1] : scene ? scene.grid.size[upright] - scene.focus[upright] : 0;
    const high = scene?.free ? Math.max(1, Math.ceil(out * scene.cubeMetres - 0.001)) : 0;
    const cubesPerMetre = Math.max(1, Math.round(1 / (scene?.cubeMetres ?? 0.0625)));
    const quarterStep = Math.max(1, Math.round(cubesPerMetre / 4));
    // A wall to the north, or a ceiling, is the same ground turned.
    this.ground.rotation.x = turn;
    const key = `${reach}/${high}/${cubesPerMetre}`;
    if (key === this.groundOf) return;
    this.groundOf = key;
    freed(this.ground);
    this.ground.clear();
    this.ground.visible = this.groundOn;
    if (!reach) return;
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.MeshStandardMaterial({ color: '#4a5058', roughness: 1, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.ground.add(floor);
    const lines = (points: number[], color: string, opacity: number) => {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
      this.ground.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color, transparent: true, opacity, toneMapped: false })));
    };
    // The cell of a metre it stands in, and those about it; voxel ticks matching the active cube size.
    const edge = Math.floor(reach / 2) + 0.5;
    const [fine, quarter, cells]: number[][] = [[], [], []];
    const y = 0.0005;
    for (let at = 0; at <= edge * 2 * cubesPerMetre; at += 1) {
      const place = at / cubesPerMetre - edge;
      const into = at % cubesPerMetre === 0 ? cells : at % quarterStep === 0 ? quarter : fine;
      const long = at % cubesPerMetre === 0 ? edge + 1 : edge;
      into.push(place, y, -long, place, y, long, -long, y, place, long, y, place);
    }
    lines(fine, '#ffffff', 0.07);
    lines(quarter, '#ffffff', 0.16);
    lines(cells, '#e3ad55', 0.7);
    // A ruler at the back corner of the cell.
    const ruler = [-edge, 0, -edge, -edge, high, -edge];
    for (let at = 1; at <= high * cubesPerMetre; at += 1) {
      const long = at % cubesPerMetre === 0 ? 0.12 : at % quarterStep === 0 ? 0.06 : 0.03;
      ruler.push(-edge, at / cubesPerMetre, -edge, -edge + long, at / cubesPerMetre, -edge);
    }
    lines(ruler, '#e3ad55', 0.9);
  }

  private clearContent(): void {
    for (const { group, carved, whole, panels } of this.parts.splice(0)) {
      this.three.remove(group);
      carved?.geometry.dispose();
      whole?.geometry.dispose();
      for (const panel of panels) {
        panel.geometry.dispose();
        panel.material.dispose();
      }
    }
    for (const lamp of this.lamps.splice(0)) {
      this.three.remove(lamp);
      lamp.dispose();
    }
  }
}

/** Gives back what the graphics card holds of an object. */
function freed(root: THREE.Object3D): void {
  root.traverse((one) => {
    const { geometry, material } = one as THREE.Mesh;
    geometry?.dispose();
    for (const each of material ? [material].flat() : []) {
      for (const field of ['map', 'emissiveMap'] as const) (each as THREE.MeshStandardMaterial)[field]?.dispose();
      each.dispose();
    }
  });
}

/** A square on the side of every cube that shows a picture, each with its part of it. */
function pictureGeometry({ cubes, from, to, right, down, side, region, flip }: ScenePicture, { focus, cubeMetres }: VoxelScene, image?: { width: number; height: number }): THREE.BufferGeometry {
  const { axis, high } = FACES[side];
  const [x, y, wide, tall] = region && image ? [region[0] / image.width, region[1] / image.height, region[2] / image.width, region[3] / image.height] : [0, 0, 1, 1];
  const share = (corner: Size3, way: Size3) =>
    way.reduce((sum, one, at) => sum + (one ? (one > 0 ? corner[at] - from[at] : to[at] - corner[at]) / (to[at] - from[at]) : 0), 0);
  const [positions, normals, uvs, indices]: number[][] = [[], [], [], []];
  const normal = [0, 1, 2].map((at) => (at === axis ? (high ? 1 : -1) : 0));
  for (const cube of cubes) {
    const start = positions.length / 3;
    // Its corners as the picture has them: upper left, lower left, lower right, upper right.
    for (const [across, low] of [[0, 0], [0, 1], [1, 1], [1, 0]]) {
      const corner = cube.map((edge, at) => {
        if (at === axis) return edge + (high ? 1 : 0);
        const way = right[at] ? [right[at], across] : [down[at], low];
        return edge + (way[0] > 0 ? way[1] : 1 - way[1]);
      }) as Size3;
      positions.push(...corner.map((edge, at) => (edge - focus[at]) * cubeMetres));
      normals.push(...normal);
      const along = share(corner, right);
      uvs.push(x + wide * (flip ? 1 - along : along), 1 - y - tall * share(corner, down));
    }
    indices.push(start, start + 1, start + 2, start, start + 2, start + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

/** Loads pictures from URLs that `urlOf` gives for texture ids, and `imageAt` for the paths of images. */
export function texturesFromUrls(urlOf: (textureId: string) => Located, imageAt: (path: string) => Located = () => null): TextureSource {
  const loader = new THREE.TextureLoader();
  return async (name, of) => {
    const from = of === 'image' ? imageAt(name) : urlOf(name);
    if (!from) return null;
    const texture = await loader.loadAsync(from.url);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.magFilter = from.nearest ? THREE.NearestFilter : THREE.LinearFilter;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.anisotropy = 4;
    return texture;
  };
}
