/** Paint on a live figure. It goes on over the figure's own materials, which are never changed, and comes off again. */
import {
  DataTexture, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RedFormat, RepeatWrapping, RGBAFormat, SRGBColorSpace, UnsignedByteType,
  type Material, type Mesh, type MeshPhysicalMaterial, type MeshStandardMaterial, type Object3D,
} from 'three';
import { copyMaterial } from '../copy-material';
import type { HumanModel } from '../human';
import { hexToSrgb } from './color';
import { paintIris, paintSclera } from './eyes';
import { forgetOwnMaterial, hashOf, keepOwnMaterial, ownMaterial, paintableMeshes } from './figure';
import { paintLocks } from './locks';
import { paintStyle, type PaintSettings } from './style';
import type { PaintedSurface, PaintImage, PaintScene } from './types';

function texture(width: number, height: number, data: Uint8Array, color: boolean): DataTexture {
  const t = new DataTexture(data as Uint8Array<ArrayBuffer>, width, height, color ? RGBAFormat : RedFormat, UnsignedByteType);
  t.colorSpace = color ? SRGBColorSpace : NoColorSpace;
  t.magFilter = LinearFilter;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.unpackAlignment = 1;
  // Read by the GLB export. Brushwork is opaque and noisy, so PNG would be several times larger.
  if (color) t.userData.mimeType = 'image/jpeg';
  t.needsUpdate = true;
  return t;
}

interface Layer {
  map: DataTexture;
  bump: DataTexture;
  /** The texture layout the paint was made for. A part that no longer has it goes bare until it is repainted. */
  uv: number;
}

/** How much lighter painted hair is than its picked colour. */
const HAIR_LIFT = 1.45;

export class PaintCoat {
  private readonly layers = new Map<string, Layer>();
  private readonly worn: { mesh: Mesh; paint: Material }[] = [];
  private eyes: { key: string; maps: Record<string, DataTexture> } = { key: '', maps: {} };
  private locks: { key: string; maps: DataTexture[] } = { key: '', maps: [] };
  private hidden: Object3D[] = [];

  /** Take in freshly painted surfaces. The others keep the paint they have. */
  put(surfaces: readonly PaintedSurface[], scene: PaintScene): void {
    for (const s of surfaces) {
      const old = this.layers.get(s.id);
      old?.map.dispose();
      old?.bump.dispose();
      const uv = scene.surfaces.find((q) => q.id === s.id)!.uv;
      this.layers.set(s.id, { map: texture(s.size, s.size, s.rgba, true), bump: texture(s.size, s.size, s.height, false), uv: hashOf(uv) });
    }
  }

  /** Put the paint on. `dials` are the resolved ones. */
  wear(human: HumanModel, settings: PaintSettings, dials: { ridge: number; brows: number; hair: number; size: number }): void {
    this.lift();
    for (const { mesh, kind } of paintableMeshes(human)) {
      const layer = this.layers.get(mesh.name);
      if (!layer || layer.uv !== hashOf(mesh.geometry.getAttribute('uv').array as Float32Array)) continue;
      // The inside of thick cloth is laid out like its outside and wears the same paint.
      for (const part of [mesh, human.meshes[`${mesh.name}.lining`]]) if (part) this.dress(part, layer.map, (m) => {
        m.bumpMap = dials.ridge > 0 ? layer.bump : null;
        m.bumpScale = (kind === 'skin' ? 0.55 : 1.4) * dials.ridge;
        m.normalMap = null;
        if (kind === 'skin') m.roughness = 0.62;
      });
    }
    if (!this.layers.size) return;
    const eye = String(human.params['style.eyeColor'] ?? '#4d78b0'), white = String(human.params['style.scleraColor'] || '#f0eae1');
    const key = `${eye}|${white}|${settings.seed}`;
    if (this.eyes.key !== key) {
      for (const t of Object.values(this.eyes.maps)) t.dispose();
      const make = (img: PaintImage): DataTexture => texture(img.width, img.height, img.data as Uint8Array, true);
      this.eyes = {
        key,
        maps: {
          sclera: make(paintSclera(hexToSrgb(white), settings.seed)),
          iris: make(paintIris(hexToSrgb(eye), settings.seed, 1)),
          pupil: make(paintIris(hexToSrgb(eye), settings.seed, 0.479)),
        },
      };
    }
    // An iris picked from the catalogue stays.
    const chosen = new Set<string>();
    human.root.traverse((o) => {
      if (/^iris\.[LR]$/.test(o.name) && ownMaterial(o as Mesh).map) chosen.add(o.name.slice(-1));
    });
    human.root.traverse((o) => {
      const [, part, side] = /^(iris|pupil|sclera)\.([LR])$/.exec(o.name) ?? [];
      if (part && (o as Mesh).isMesh && !(part !== 'sclera' && chosen.has(side))) this.dress(o as Mesh, this.eyes.maps[part]);
    });
    if (dials.hair > 0) this.wearHair(human, settings, dials);
    const brows = human.meshes['hair.eyebrows'];
    if (dials.brows > 0 && brows?.visible && this.layers.has('body.skin')) {
      brows.visible = false;
      this.hidden.push(brows);
    }
  }

  /** Grown hair keeps its colour and how it thins out. The strokes take the place of its single strands, and most of the shine. */
  private wearHair(human: HumanModel, settings: PaintSettings, dials: { ridge: number; hair: number; size: number }): void {
    const grown = [...new Set(Object.values(human.meshes))].filter((m) => m.name.startsWith('hair.') && m.visible && ((ownMaterial(m) as MeshPhysicalMaterial).anisotropy > 0 || m.name === 'hair.scalp'));
    if (!grown.some((m) => m.name !== 'hair.scalp')) return;
    const key = `${settings.style}|${settings.seed}|${dials.hair}|${dials.size}`;
    if (this.locks.key !== key) {
      for (const t of this.locks.maps) t.dispose();
      const { size, color, normal } = paintLocks(settings.seed, { size: dials.size, bold: dials.hair, dry: paintStyle(settings.style).dry });
      const solid = color.map((v, i) => (i % 4 === 3 ? 255 : v));
      this.locks = { key, maps: [texture(size, size, color, true), texture(size, size, solid, true), texture(size, size, normal, true)] };
      for (const t of this.locks.maps) {
        t.wrapS = t.wrapT = RepeatWrapping;
        delete t.userData.mimeType;
      }
      this.locks.maps[2].colorSpace = NoColorSpace;
    }
    const [map, solid, normal] = this.locks.maps;
    for (const mesh of grown) {
      const m = copyMaterial(ownMaterial(mesh)) as MeshPhysicalMaterial;
      // Matte hair loses the light its shine gave it, so the colour itself is lifted. Black hair needs it most.
      m.color.multiplyScalar(Math.min(HAIR_LIFT, 1 / Math.max(m.color.r, m.color.g, m.color.b, 1e-3))).addScalar(0.012);
      if (mesh.name === 'hair.scalp') Object.assign(m, { map: solid, roughness: 0.95 });
      else {
        Object.assign(m, { map, normalMap: normal, roughness: 0.68, anisotropy: 0, specularIntensity: 0.5 });
        m.normalScale.set(0.3 * dials.ridge, 0.3 * dials.ridge);
      }
      this.swap(mesh, m);
    }
  }

  private dress(mesh: Mesh, map: DataTexture, more?: (m: MeshStandardMaterial) => void): void {
    const own = ownMaterial(mesh);
    const m = copyMaterial(own);
    m.map = map;
    m.color.set(0xffffff);
    m.vertexColors = false;
    more?.(m);
    this.swap(mesh, m);
  }

  private swap(mesh: Mesh, paint: Material): void {
    keepOwnMaterial(mesh);
    mesh.material = paint;
    this.worn.push({ mesh, paint });
  }

  /** Take the paint off without losing it, for example before the figure's own materials are changed. */
  lift(): void {
    for (const { mesh, paint } of this.worn.splice(0)) {
      if (mesh.material === paint) mesh.material = ownMaterial(mesh);
      forgetOwnMaterial(mesh);
      paint.dispose();
    }
    for (const o of this.hidden.splice(0)) o.visible = true;
  }

  /** Take the paint off and free it. */
  release(): void {
    this.lift();
    for (const t of this.layers.values()) {
      t.map.dispose();
      t.bump.dispose();
    }
    this.layers.clear();
    for (const t of Object.values(this.eyes.maps)) t.dispose();
    this.eyes = { key: '', maps: {} };
    for (const t of this.locks.maps) t.dispose();
    this.locks = { key: '', maps: [] };
  }
}
