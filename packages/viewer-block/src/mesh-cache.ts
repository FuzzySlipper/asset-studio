import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { CustomMeshLoader } from '@asset-studio/viewer-mesh';

/**
 * Monotonic generation guard so async mesh loads from an older block/variant
 * are dropped cleanly when the scene switches before they settle.
 */
export class GenerationGuard {
  private gen = 0;

  next(): number {
    this.gen += 1;
    return this.gen;
  }

  current(): number {
    return this.gen;
  }

  isCurrent(token: number): boolean {
    return token === this.gen;
  }
}

/**
 * Marks transient overlay meshes (`userData.asOwned = true`) so scene clears
 * dispose overlays without ever touching shared cached GPU mesh geometry/materials.
 */
export function markOwnedObject(obj: THREE.Object3D): THREE.Object3D {
  obj.traverse((child) => {
    child.userData.asOwned = true;
  });
  return obj;
}

export function disposeOwnedSubtree(root: THREE.Object3D): void {
  root.traverse((child) => {
    if (!child.userData?.asOwned) return;
    const mesh = child as THREE.Mesh;
    if (mesh.geometry && typeof mesh.geometry.dispose === 'function') {
      mesh.geometry.dispose();
    }
    const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const mat of mats) {
      if (mat && typeof mat.dispose === 'function') mat.dispose();
    }
  });
}

/**
 * Shared GPU clone cache supporting `.glb`/`.gltf` via Three.js `GLTFLoader` plus
 * pluggable custom loaders (e.g. Dagger `.rstatmsh` or `.prop-mesh.json`).
 */
export class BlockMeshCache {
  private readonly gltf = new GLTFLoader();
  private readonly cache = new Map<string, Promise<THREE.Object3D>>();
  private readonly customLoaders = new Map<string, CustomMeshLoader>();
  private textureBase?: string;

  constructor(customLoaders?: Record<string, CustomMeshLoader>, textureBase?: string) {
    this.textureBase = textureBase;
    if (customLoaders) {
      for (const [ext, loader] of Object.entries(customLoaders)) {
        this.customLoaders.set(ext.toLowerCase(), loader);
      }
    }
  }

  registerLoader(ext: string, loader: CustomMeshLoader): void {
    this.customLoaders.set(ext.toLowerCase(), loader);
  }

  setTextureBase(base?: string): void {
    this.textureBase = base;
  }

  private findCustomLoader(url: string): CustomMeshLoader | null {
    const clean = url.split('?')[0].split('#')[0].toLowerCase();
    for (const [ext, loader] of this.customLoaders.entries()) {
      if (clean.endsWith(ext)) return loader;
    }
    return null;
  }

  loadPrototype(url: string): Promise<THREE.Object3D> {
    const existing = this.cache.get(url);
    if (existing) return existing;
    const loader = this.findCustomLoader(url);
    const pending = (async () => {
      if (loader) {
        const res = await loader(url, { three: THREE, textureBase: this.textureBase });
        return res.object;
      }
      const gltf = await this.gltf.loadAsync(url);
      return gltf.scene;
    })().catch((err) => {
      this.cache.delete(url);
      throw err;
    });
    this.cache.set(url, pending);
    return pending;
  }

  async cloneMesh(url: string): Promise<THREE.Object3D> {
    const proto = await this.loadPrototype(url);
    return proto.clone(true);
  }

  clearCache(): void {
    this.cache.clear();
  }
}
