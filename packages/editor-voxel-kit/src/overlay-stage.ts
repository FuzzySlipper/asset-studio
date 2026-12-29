/** Draws the prefabs and effects that are seen on a model: pictures that turn to the camera, and meshes with their own materials. */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clipAt, frameRegion, type OverlayLayer, type OverlayMaterial, type OverlayMesh, type OverlaySprite } from './overlays.js';

/** Where a picture or a mesh is that an overlay names by its path, or null where there is none. */
export type FileSource = (path: string) => string | null;

/** How long a file that was not there is taken to be missing. */
const ASK_AGAIN_MS = 5000;

interface Standing {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  spec: OverlaySprite;
  size: readonly [number, number];
  frame: number;
}

const srgb = (hex: string): THREE.Color => new THREE.Color(hex.length === 9 ? hex.slice(0, 7) : hex);
const clear = (hex: string): number => (hex.length === 9 ? parseInt(hex.slice(7), 16) / 255 : 1);

/** 4×4 Bayer ordered dither matrix (0..15), matching worlds-chaos foliage grazing dissolve. */
export const BAYER_4X4: readonly number[] = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
];

/** Ordered dither threshold in (0, 1) for pixel coordinates (x, y). */
export function bayer4x4Threshold(x: number, y: number): number {
  const gx = ((Math.floor(x) % 4) + 4) % 4;
  const gy = ((Math.floor(y) % 4) + 4) % 4;
  return (BAYER_4X4[gy * 4 + gx] + 0.5) / 16;
}

/** Grazing-angle visibility factor in [0, 1] from |N·V|: dissolves edge-on leaf cards smoothly. */
export function foliageGrazingFactor(ndotv: number): number {
  const a = Math.abs(ndotv);
  const t = Math.max(0, Math.min(1, (a - 0.08) / (0.35 - 0.08)));
  return t * t * (3 - 2 * t);
}

/** Fragment shader snippet matching worlds-chaos grazing-angle 4×4 Bayer dissolve using dFdx/dFdy. */
export const FOLIAGE_GRAZING_GLSL = /* glsl */ `
uniform float uFoliageDissolve;
float asVkBayer4x4(vec2 fragCoord) {
  vec2 p = mod(floor(fragCoord), 4.0);
  int idx = int(p.y) * 4 + int(p.x);
  if (idx == 0) return 0.0;
  if (idx == 1) return 8.0;
  if (idx == 2) return 2.0;
  if (idx == 3) return 10.0;
  if (idx == 4) return 12.0;
  if (idx == 5) return 4.0;
  if (idx == 6) return 14.0;
  if (idx == 7) return 6.0;
  if (idx == 8) return 3.0;
  if (idx == 9) return 11.0;
  if (idx == 10) return 1.0;
  if (idx == 11) return 9.0;
  if (idx == 12) return 15.0;
  if (idx == 13) return 7.0;
  if (idx == 14) return 13.0;
  return 5.0;
}
`;

export const FOLIAGE_GRAZING_FRAGMENT_CHECK = /* glsl */ `
if (uFoliageDissolve > 0.5) {
  vec3 asVkCross = cross(dFdx(vViewPosition), dFdy(vViewPosition));
  float asVkCrossLen = length(asVkCross);
  if (asVkCrossLen > 1e-8) {
    vec3 asVkFaceN = asVkCross / asVkCrossLen;
    float asVkNdotV = abs(dot(asVkFaceN, normalize(vViewPosition)));
    float asVkGrazing = smoothstep(0.08, 0.35, asVkNdotV);
    float asVkThresh = (asVkBayer4x4(gl_FragCoord.xy) + 0.5) / 16.0;
    if (asVkGrazing < asVkThresh) discard;
  }
}
`;

/** Applies optional grazing-angle 4×4 Bayer dissolve via onBeforeCompile to a foliage overlay material. */
export function applyFoliageGrazingDissolve(material: THREE.MeshStandardMaterial, dissolveUniform: { value: number }): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uFoliageDissolve = dissolveUniform;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FOLIAGE_GRAZING_GLSL}`)
      .replace('#include <alphatest_fragment>', `${FOLIAGE_GRAZING_FRAGMENT_CHECK}\n#include <alphatest_fragment>`);
  };
  material.customProgramCacheKey = () => 'overlay-foliage-bayer';
}

export class OverlayGroup {
  readonly group = new THREE.Group();
  /** All that is in it, in metres from the origin of the model; empty where there is nothing. */
  readonly bounds = new THREE.Box3();
  private readonly files = new Map<string, Promise<unknown>>();
  private readonly dissolveUniform = { value: 1 };
  private sprites: Standing[] = [];
  private made: { dispose: () => void }[] = [];
  private key = '[]';
  private asked = '[]';
  private missing = false;

  constructor(private readonly urlOf: FileSource) {}

  get empty(): boolean {
    return this.group.children.length === 0;
  }

  /** Enables or disables grazing-angle 4×4 Bayer dissolve on foliage_lighting overlay meshes. */
  setFoliageDissolve(on: boolean): void {
    this.dissolveUniform.value = on ? 1 : 0;
  }

  /** Puts layers in the place of those before them, unless they are the same. */
  async show(layers: readonly OverlayLayer[]): Promise<void> {
    const key = JSON.stringify(layers);
    this.asked = key;
    if (key === this.key && !this.missing) return;
    const all = await Promise.all(layers.map((layer) => (layer.kind === 'sprite' ? this.sprite(layer) : this.mesh(layer))));
    if (key !== this.asked) return;
    this.clear();
    this.key = key;
    this.missing = all.includes(null);
    for (const make of all) make?.();
  }

  /** Turns the pictures to a camera, each at the frame of its time; gives how long until one of them has another. */
  face(camera: THREE.Camera, passed: number): number {
    let next = Infinity;
    for (const one of this.sprites) {
      const { mesh, spec } = one;
      if (spec.billboard === 'spherical') mesh.quaternion.copy(camera.quaternion);
      else mesh.rotation.set(0, Math.atan2(camera.position.x - mesh.position.x, camera.position.z - mesh.position.z), 0);
      if (!spec.clip) continue;
      const now = clipAt(spec.clip, passed);
      next = Math.min(next, now.next);
      if (now.frame !== one.frame) this.setFrame(one, now.frame);
    }
    return next;
  }

  dispose(): void {
    this.asked = '';
    this.clear();
    for (const [key, file] of this.files) {
      void file.then((loaded) => {
        if (key.startsWith('mesh ') && loaded) (loaded as THREE.Group).traverse((one) => disposed(one as THREE.Mesh));
        else (loaded as THREE.Texture | null)?.dispose();
      });
    }
    this.files.clear();
  }

  private clear(): void {
    this.group.clear();
    this.bounds.makeEmpty();
    this.sprites = [];
    for (const one of this.made.splice(0)) one.dispose();
  }

  private setFrame(one: Standing, frame: number): void {
    one.frame = frame;
    const [left, top, right, bottom] = frameRegion(frame, one.spec.frame, one.size, one.spec.nearest);
    const uv = one.mesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
    // As a plane has its corners: upper left, upper right, lower left, lower right.
    [[left, top], [right, top], [left, bottom], [right, bottom]].forEach(([u, v], at) => uv.setXY(at, u, 1 - v));
    uv.needsUpdate = true;
  }

  private async sprite(spec: OverlaySprite): Promise<(() => void) | null> {
    const map = await this.texture(spec.image, spec.nearest);
    if (!map) return null;
    const { width, height } = map.image as { width: number; height: number };
    const [wide, high] = spec.frame ?? [width, height];
    const across = (spec.height * wide) / high;
    // The place of the anchor in a frame, from its lower left.
    const [x, y] = spec.anchor ? [(spec.anchor[0] + 0.5) / wide, 1 - (spec.anchor[1] + 1) / high] : [0.5, 0];
    return () => {
      const geometry = new THREE.PlaneGeometry(across, spec.height).translate((0.5 - x) * across, (0.5 - y) * spec.height, 0);
      const seen = spec.blend === 'alpha' || spec.blend === 'additive';
      const material = new THREE.MeshBasicMaterial({
        map, color: srgb(spec.tint), opacity: clear(spec.tint), transparent: seen, depthWrite: !seen, side: THREE.DoubleSide,
        alphaTest: spec.blend === 'mask' ? spec.cutoff : 0, blending: spec.blend === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending,
      });
      if (spec.glow) glow(material, srgb(spec.glow.color).multiplyScalar(spec.glow.strength));
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set(...spec.at);
      this.made.push(geometry, material);
      const one: Standing = { mesh, spec, size: [width, height], frame: -1 };
      this.setFrame(one, spec.clip?.frames[0] ?? 0);
      this.sprites.push(one);
      this.group.add(mesh);
      // Whichever way it turns.
      const reach = Math.max(x, 1 - x) * across;
      const at = new THREE.Vector3(...spec.at);
      this.bounds.expandByPoint(at.clone().add(new THREE.Vector3(-reach, -y * spec.height, -reach)));
      this.bounds.expandByPoint(at.clone().add(new THREE.Vector3(reach, (1 - y) * spec.height, reach)));
    };
  }

  private async mesh(spec: OverlayMesh): Promise<(() => void) | null> {
    const root = await this.load(`mesh ${spec.file}`, spec.file, async (url) => (await new GLTFLoader().loadAsync(url)).scene);
    if (!root) return null;
    const maps = new Map<string, [THREE.Texture | null, THREE.Texture | null]>();
    await Promise.all(
      Object.entries(spec.materials).map(async ([name, { texture, normal }]) => {
        maps.set(name, await Promise.all([texture && this.texture(texture.image, texture.nearest, 'mesh'), normal && this.texture(normal.image, normal.nearest, 'normal')]));
      }),
    );
    return () => {
      const placed = root.clone(true);
      placed.traverse((one) => {
        const mesh = one as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.castShadow = mesh.receiveShadow = true;
        const materials = [mesh.material].flat().map((material) => {
          const name = spec.materials[material.name] ? material.name : spec.materials['*'] ? '*' : null;
          const made = name ? overridden(spec.materials[name], spec.tint, ...maps.get(name)!, this.dissolveUniform) : (material.clone() as THREE.MeshStandardMaterial);
          if (name) {
            made.vertexColors = mesh.geometry.hasAttribute('color');
            made.flatShading = !mesh.geometry.hasAttribute('normal');
          } else made.color?.multiply(srgb(spec.tint));
          this.made.push(made);
          return made;
        });
        mesh.material = Array.isArray(mesh.material) ? materials : materials[0];
      });
      const holder = new THREE.Group();
      holder.add(placed);
      holder.position.set(...spec.at);
      holder.scale.setScalar(spec.scale);
      holder.rotation.y = THREE.MathUtils.degToRad(spec.turnDeg);
      this.group.add(holder);
      this.bounds.expandByObject(holder);
    };
  }

  /** Pictures of meshes count from their upper left and repeat; those that stand do neither. */
  private texture(path: string, nearest: boolean, of: 'sprite' | 'mesh' | 'normal' = 'sprite'): Promise<THREE.Texture | null> {
    return this.load(`${of} ${nearest} ${path}`, path, async (url) => {
      const texture = await new THREE.TextureLoader().loadAsync(url);
      texture.colorSpace = of === 'normal' ? THREE.NoColorSpace : THREE.SRGBColorSpace;
      texture.magFilter = nearest ? THREE.NearestFilter : THREE.LinearFilter;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.anisotropy = 4;
      if (of !== 'sprite') {
        texture.flipY = false;
        texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      }
      return texture;
    });
  }

  private load<T>(key: string, path: string, read: (url: string) => Promise<T>): Promise<T | null> {
    let file = this.files.get(key) as Promise<T | null> | undefined;
    if (!file) {
      const url = this.urlOf(path);
      this.files.set(key, (file = url === null ? Promise.resolve(null) : read(url).catch(() => null)));
      // One that is not there may be put there while this is open.
      void file.then((loaded) => loaded || setTimeout(() => this.files.delete(key), ASK_AGAIN_MS));
    }
    return file;
  }
}

function disposed({ geometry, material }: THREE.Mesh): void {
  geometry?.dispose();
  for (const one of material ? [material].flat() : []) {
    for (const value of Object.values(one)) if (value instanceof THREE.Texture) value.dispose();
    one.dispose();
  }
}

/** The material a prefab has in place of one of its mesh. */
function overridden(spec: OverlayMaterial, tint: string, map: THREE.Texture | null, normalMap: THREE.Texture | null, dissolveUniform: { value: number }): THREE.MeshStandardMaterial {
  const color = srgb(spec.color).multiply(srgb(tint));
  const seen = spec.alpha === 'blend';
  const material = new THREE.MeshStandardMaterial({
    map, normalMap, color, roughness: spec.roughness, metalness: spec.metalness, side: spec.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    transparent: seen, depthWrite: !seen, opacity: seen ? clear(tint) : 1, alphaTest: spec.alpha === 'mask' ? spec.cutoff : 0,
  });
  material.normalScale.setScalar(spec.normalScale);
  if (spec.glow) material.emissive = srgb(spec.glow).add(color.clone().multiplyScalar(spec.lift));
  else if (spec.lift) {
    // So that leaves away from the light keep their drawing instead of going black.
    material.emissive = color.clone();
    material.emissiveIntensity = spec.lift;
    material.emissiveMap = map;
  }
  if (spec.foliageLighting) applyFoliageGrazingDissolve(material, dissolveUniform);
  return material;
}

/** Adds light to a picture that no other falls on. */
function glow(material: THREE.MeshBasicMaterial, light: THREE.Color): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.glow = { value: light };
    shader.fragmentShader = `uniform vec3 glow;\n${shader.fragmentShader.replace('#include <opaque_fragment>', 'outgoingLight += glow;\n#include <opaque_fragment>')}`;
  };
  material.customProgramCacheKey = () => 'overlay-glow';
}
