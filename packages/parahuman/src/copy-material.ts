import type { Material } from 'three';

/** `Material.clone` with the shader hooks three leaves out, which the figure's eight-weight skinning lives in. */
export function copyMaterial<M extends Material>(material: M): M {
  const copy = material.clone() as M;
  copy.onBeforeCompile = material.onBeforeCompile;
  copy.customProgramCacheKey = material.customProgramCacheKey;
  return copy;
}
