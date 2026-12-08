// Adapted from Mesh2Motion Generators.ts (MIT License, Copyright (c) 2025 Scott Petrovic)

import { BufferAttribute, type BufferGeometry, Mesh, MeshBasicMaterial, Vector3 } from 'three';

export function generateDeterministicBoneColors(count: number): Vector3[] {
  let r = 0.2;
  let g = 0.5;
  let b = 0.8;
  const darken = 0.8;

  const colors: Vector3[] = [];
  const step = [-0.1, 0.1, 0.3];
  for (let i = 0; i < count; i++) {
    r = (r + step[0] + 1) % 1;
    g = (g + step[1] + 1) % 1;
    b = (b + step[2] + 1) % 1;
    colors.push(new Vector3(r * darken, g * darken, b * darken));
  }
  return colors;
}

export function createWeightPaintedPreviewMesh(
  geometry: BufferGeometry,
  skinIndices: ArrayLike<number>,
  skinWeights: ArrayLike<number>,
  selectedBoneIndex = -1,
): Mesh {
  const cloned = geometry.clone();
  const posAttr = cloned.getAttribute('position');
  const vertexCount = posAttr ? posAttr.count : 0;
  const boneColors = generateDeterministicBoneColors(Math.max(120, 128));
  const colors = new Float32Array(vertexCount * 3);

  for (let i = 0; i < vertexCount; i++) {
    if (selectedBoneIndex >= 0) {
      // Heatmap for a single selected bone: dark slate -> blue -> cyan -> yellow -> red
      let w = 0;
      for (let k = 0; k < 4; k++) {
        if (skinIndices[i * 4 + k] === selectedBoneIndex) {
          w += skinWeights[i * 4 + k];
        }
      }
      w = Math.max(0, Math.min(1, w));
      if (w < 0.001) {
        colors[i * 3] = 0.12;
        colors[i * 3 + 1] = 0.14;
        colors[i * 3 + 2] = 0.19;
      } else if (w < 0.33) {
        const t = w / 0.33;
        colors[i * 3] = 0.05;
        colors[i * 3 + 1] = 0.25 + 0.55 * t;
        colors[i * 3 + 2] = 0.85;
      } else if (w < 0.66) {
        const t = (w - 0.33) / 0.33;
        colors[i * 3] = 0.1 + 0.85 * t;
        colors[i * 3 + 1] = 0.85;
        colors[i * 3 + 2] = 0.85 * (1 - t);
      } else {
        const t = (w - 0.66) / 0.34;
        colors[i * 3] = 0.95;
        colors[i * 3 + 1] = 0.85 * (1 - t);
        colors[i * 3 + 2] = 0.08;
      }
    } else {
      // Primary bone categorical color
      const boneIdx = skinIndices[i * 4] ?? 0;
      const c = boneColors[boneIdx % boneColors.length] ?? new Vector3(0.8, 0.8, 0.8);
      colors[i * 3] = c.x;
      colors[i * 3 + 1] = c.y;
      colors[i * 3 + 2] = c.z;
    }
  }

  cloned.setAttribute('color', new BufferAttribute(colors, 3));
  const mat = new MeshBasicMaterial({ vertexColors: true });
  return new Mesh(cloned, mat);
}

export const Generators = {
  generate_deterministic_bone_colors: generateDeterministicBoneColors,
  create_weight_painted_mesh: (skinIndices: number[], geometry: BufferGeometry) =>
    createWeightPaintedPreviewMesh(geometry, skinIndices, new Float32Array(skinIndices.length), -1),
};
