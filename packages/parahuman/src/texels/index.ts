import * as THREE from 'three';
import { bakePaint, islandMask, paintedTexture, readPaint, type PaintSurface } from './bake';
import { DEFAULT_TEXEL_TARGET, fitTexels, REFERENCE_HEIGHT, texelGrid, type TexelPixels, type TexelReport } from './fit';
import { captureViews, probeMaterial, thirdPersonViews, type PaintMaterial } from './project';

export { DEFAULT_BODY_PIXELS, DEFAULT_TEXEL_TARGET, SECONDARY_LIMIT, type TexelReport } from './fit';

export interface TexelMapSettings {
  preserve?: boolean;
  /** Override exact repetition detection when the artist's original grid is known. */
  step?: number;
}

export interface TexelOptions {
  /** Desired apparent size of a painted texel in pixels at 720p. */
  target?: number;
  /** Projected standing height in the four primary cameras, in pixels at 720p. */
  bodyPixels?: number;
  secondaryViews?: THREE.PerspectiveCamera[];
  /** Keyed by the map names shown in the study, stable across body rebuilds. */
  maps?: Record<string, TexelMapSettings>;
}

export interface TexelStudy {
  maps: { source: THREE.Texture; name: string; step: number; report: TexelReport }[];
  unreadable: number;
  secondaryCoverage: boolean;
  colorMaps: ReadonlyMap<THREE.Texture, THREE.Texture>;
  /** Swap only for the synchronous draw. Neither preview mode mutates the source paint. */
  preview(fitted: boolean, heat: boolean, draw: () => void): void;
  dispose(): void;
}

interface Paint {
  source: THREE.Texture;
  name: string;
  pixels: TexelPixels;
  surfaces: PaintSurface[];
}

function artworks(root: THREE.Object3D) {
  const images = new Map<THREE.Texture, Paint>();
  const skipped = new Set<THREE.Texture>();
  const names = new Set<string>();
  const meshes: THREE.Mesh[] = [];
  root.traverseVisible((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    meshes.push(mesh);
    const geometry = mesh.geometry;
    const count = geometry.index?.count ?? geometry.attributes.position.count;
    const groups = Array.isArray(mesh.material) ? geometry.groups : [{ start: 0, count, materialIndex: 0 }];
    for (const group of groups) {
      const material: PaintMaterial = Array.isArray(mesh.material) ? mesh.material[group.materialIndex ?? 0] : mesh.material;
      const source = material?.map;
      if (!source || !material.visible || skipped.has(source)) continue;
      if (!geometry.getAttribute(source.channel ? 'uv' + source.channel : 'uv')) continue;
      let paint = images.get(source);
      if (!paint) {
        const pixels = readPaint(source);
        if (!pixels || images.size >= 255) {
          skipped.add(source);
          continue;
        }
        const label = source.name || mesh.name || material.name || 'Paint';
        let name = label;
        for (let suffix = 2; names.has(name); suffix++) name = label + ' ' + suffix;
        names.add(name);
        paint = { source, name, pixels, surfaces: [] };
        images.set(source, paint);
      }
      const start = Math.max(group.start, geometry.drawRange.start);
      const end = Math.min(count, group.start + group.count, geometry.drawRange.start + geometry.drawRange.count);
      paint.surfaces.push({ geometry, start, count: end - start });
    }
  });
  return { paints: [...images.values()], meshes, unreadable: skipped.size };
}

export function withPaint(material: PaintMaterial, replacements: ReadonlyMap<THREE.Texture, THREE.Texture>) {
  const map = material.map && replacements.get(material.map);
  if (!map) return material;
  const copy = material.clone() as PaintMaterial;
  // Three omits custom shader hooks (including eight-weight skinning) on clone.
  copy.onBeforeCompile = material.onBeforeCompile;
  copy.customProgramCacheKey = material.customProgramCacheKey;
  copy.map = map;
  return copy;
}

/** Measure the current skinned/morphed character. Fit once, then keep the same maps for all poses. */
export function studyTexels(renderer: THREE.WebGLRenderer, root: THREE.Object3D, height: number, options: TexelOptions = {}): TexelStudy {
  const { paints, meshes, unreadable } = artworks(root);
  const grids = paints.map(({ pixels, name }) => texelGrid(pixels, options.maps?.[name]?.step));
  const target = options.target ?? DEFAULT_TEXEL_TARGET;
  const probes = new Map<THREE.Material, ReturnType<typeof probeMaterial>>();
  const originals = meshes.map((mesh) => mesh.material);
  const materials = (fn: (material: THREE.Material) => THREE.Material) =>
    originals.map((m) => Array.isArray(m) ? m.map(fn) : fn(m));
  const heatmaps = materials((material: PaintMaterial) => {
    let probe = probes.get(material);
    if (!probe) {
      const id = paints.findIndex((p) => p.source === material.map);
      probe = probeMaterial(material, id, grids[id], target);
      probes.set(material, probe);
    }
    return probe.mat;
  });
  function drawWith<T>(overrides: typeof originals, draw: () => T): T {
    meshes.forEach((mesh, i) => { mesh.material = overrides[i]; });
    try { return draw(); }
    finally { meshes.forEach((mesh, i) => { mesh.material = originals[i]; }); }
  }
  const primary = thirdPersonViews(root, height, options.bodyPixels);
  const frames = drawWith(heatmaps, () => captureViews(renderer, root,
    [...primary, ...(options.secondaryViews ?? [])], [...probes.values()]));
  const preserve = new Set<number>();
  paints.forEach(({ name }, i) => { if (options.maps?.[name]?.preserve) preserve.add(i); });
  const { plans, reports, secondaryCoverage } = fitTexels(grids, frames.slice(0, primary.length), frames.slice(primary.length), target, preserve);
  const colorMaps = new Map<THREE.Texture, THREE.Texture>();
  const gains = paints.map(({ source, pixels, surfaces }, i) => {
    const plan = plans[i];
    if (reports[i].samples && !preserve.has(i)) {
      const data = bakePaint(pixels, plan, islandMask(source, surfaces));
      colorMaps.set(source, paintedTexture(source, pixels, data));
    }
    return new THREE.DataTexture(plan.gain, plan.grid.columns, plan.grid.rows, THREE.RedFormat);
  });
  for (const gain of gains) gain.needsUpdate = true;
  for (const probe of probes.values()) probe.gain.value = gains[probe.id] ?? null;
  const copies = new Set<THREE.Material>();
  const fitted = materials((m) => {
    const copy = withPaint(m, colorMaps);
    if (copy !== m) copies.add(copy);
    return copy;
  });
  const size = new THREE.Vector2();
  return {
    maps: paints.map(({ source, name }, i) => ({ source, name, step: grids[i].step, report: reports[i] })),
    unreadable, colorMaps, secondaryCoverage,
    preview(fit, heat, draw) {
      if (!heat) return fit ? drawWith(fitted, draw) : draw();
      const scale = REFERENCE_HEIGHT / renderer.getDrawingBufferSize(size).y;
      for (const { view } of probes.values()) {
        view.x = scale;
        view.z = fit ? 2 : 1;
      }
      drawWith(heatmaps, draw);
    },
    dispose() {
      for (const probe of probes.values()) probe.mat.dispose();
      for (const m of copies) m.dispose();
      for (const tex of colorMaps.values()) tex.dispose();
      for (const gain of gains) gain.dispose();
    },
  };
}
