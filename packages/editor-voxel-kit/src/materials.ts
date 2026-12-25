/** Surfaces as the game draws them: their picture, and a tone of its own for every cube (`voxel_tones.wgsl`). */
import * as THREE from 'three';
import type { SurfaceSpec } from './model.js';

const TONES = /* glsl */ `
uniform vec4 uTones;
uniform vec3 uDark;
uniform vec3 uLight;
uniform vec4 uGrime;
uniform vec4 uOdd;
uniform vec4 uSizes;
uniform float uGrain;
varying vec2 vTile;
varying float vCorner;
float rvkRough = 0.0;

float rvkChance(vec2 cell, float seed) {
  uint h = uint(int(cell.x)) * 0x9E3779B1u ^ uint(int(cell.y)) * 0x85EBCA77u ^ uint(seed) * 0xC2B2AE3Du;
  h = (h ^ (h >> 15u)) * 0x2C1B3C6Du;
  h = (h ^ (h >> 12u)) * 0x297A2D39u;
  return float((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
float rvkSmooth(vec2 at, float seed) {
  vec2 cell = floor(at);
  vec2 f = fract(at);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float low = mix(rvkChance(cell, seed), rvkChance(cell + vec2(1.0, 0.0), seed), u.x);
  float high = mix(rvkChance(cell + vec2(0.0, 1.0), seed), rvkChance(cell + vec2(1.0, 1.0), seed), u.x);
  return mix(low, high, u.y);
}
float rvkPatch(vec2 cell, vec2 size, float seed) {
  float row = floor(cell.y / size.y);
  float slide = floor(rvkChance(vec2(row, 7.0), seed) * size.x * 2.0);
  float along = (cell.x + slide) / size.x;
  float run = floor(along);
  float borrow = rvkChance(vec2(run, row), seed + 3.0) * 0.6;
  return rvkChance(vec2(run - (fract(along) < borrow ? 1.0 : 0.0), row), seed + 5.0);
}
vec3 rvkTone(vec3 base) {
  // A face lies on the edge of its cubes, so a tile coordinate there must not fall to either side by chance.
  vec2 cell = floor(vTile + 1e-4);
  float across = max(max(fwidth(vTile.x), fwidth(vTile.y)), 1e-4);
  float cubes = 1.0 - smoothstep(0.35, 1.1, across);
  float patches = 1.0 - smoothstep(0.35, 1.1, across / min(uSizes.x, uSizes.y));
  float byCube = (rvkChance(cell, uTones.w) - 0.5) * cubes;
  float byPatch = (rvkPatch(cell, uSizes.xy, uTones.w + 11.0) - 0.5) * patches;
  float byStretch = rvkSmooth(vTile / uSizes.z, uTones.w + 23.0) - 0.5
    + 0.5 * (rvkSmooth(vTile / (uSizes.z * 0.31), uTones.w + 29.0) - 0.5);
  float tone = byCube * uTones.x + byPatch * uTones.y + byStretch * uTones.z;
  float grain = (rvkChance(floor(vTile * 4.0 + 1e-4), uTones.w + 61.0) - 0.5) * (1.0 - smoothstep(0.08, 0.3, across)) * uGrain;
  vec3 color = base * (1.0 + grain);
  color *= mix(vec3(1.0), tone > 0.0 ? uLight : uDark, min(abs(tone) * 2.0, 1.0)) * max(1.0 + tone, 0.05);
  float clump = mix(1.0, 2.2 * rvkSmooth(vTile / 9.0, uTones.w + 41.0) - 0.35, uSizes.w);
  float odd = (rvkChance(cell, uTones.w + 37.0) < uOdd.w * clump ? 1.0 : 0.0) * cubes;
  color = mix(color, uOdd.rgb * (1.0 + byCube), odd);
  color = mix(color, uGrime.rgb, clamp((1.0 - vCorner) * uGrime.w, 0.0, 1.0));
  rvkRough = (tone + odd) * -0.6;
  return color;
}
`;

export function isHexColor(color: string): boolean {
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color);
}

function color(value: string | undefined, fallback: string): THREE.Color {
  return new THREE.Color(value && isHexColor(value) ? value : fallback);
}

/** The material of a surface. `index` tells it from the others of its set, so that no two share a pattern of tones. */
export function surfaceMaterial(
  surface: SurfaceSpec | undefined,
  index: number,
  picture: THREE.Texture | null,
  cubeMetres: number,
): THREE.MeshStandardMaterial {
  const spec = surface ?? {};
  let map: THREE.Texture | null = null;
  if (picture) {
    // Copies share the image, and each is as large as its surface says.
    map = picture.clone();
    map.wrapS = map.wrapT = THREE.RepeatWrapping;
    map.repeat.set(cubeMetres / (spec.size?.[0] || 1), cubeMetres / (spec.size?.[1] || 1));
    map.needsUpdate = true;
  }
  const glows = spec.glow !== undefined || spec.glow_picture === true;
  const material = new THREE.MeshStandardMaterial({
    color: color(spec.color, surface ? '#ffffff' : '#ff00ff'),
    map,
    roughness: spec.roughness ?? 0.9,
    metalness: spec.metalness ?? 0,
    emissive: glows ? color(spec.glow, '#ffffff') : new THREE.Color(0),
    emissiveMap: spec.glow_picture ? map : null,
    emissiveIntensity: glows ? (spec.glow_strength ?? 1) : 0,
  });
  const tones = spec.tones ?? { cube: 0, patch: 0, stretch: 0, grain: 0 };
  const [patchWide, patchHigh] = tones.patch_size ?? [3, 1];
  const four = (value: THREE.Color, w: number) => new THREE.Vector4(value.r, value.g, value.b, w);
  const uniforms = {
    uTones: { value: new THREE.Vector4(tones.cube ?? 0.12, tones.patch ?? 0.1, tones.stretch ?? 0.2, (index + 1) * 97) },
    uDark: { value: color(tones.dark, '#e6e8f4') },
    uLight: { value: color(tones.light, '#fff6e4') },
    uGrime: { value: four(color(tones.grime, '#1c1712'), tones.grime_amount ?? 0.55) },
    uOdd: { value: four(color(tones.odd, '#000000'), tones.odd_share ?? 0) },
    uSizes: { value: new THREE.Vector4(patchWide, patchHigh, tones.stretch_size ?? 40, tones.odd_clump ?? 1) },
    uGrain: { value: tones.grain ?? 0.1 },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float corner;\nvarying vec2 vTile;\nvarying float vCorner;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvTile = tile;\nvCorner = corner;')
      .replace('#include <common>', '#include <common>\nattribute vec2 tile;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${TONES}`)
      .replace('#include <map_fragment>', '#include <map_fragment>\ndiffuseColor.rgb = rvkTone(diffuseColor.rgb);')
      .replace(
        '#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor * (1.0 + rvkRough), 0.04, 1.0);',
      )
      // What neighbours close off keeps its share of the light from all about, not of the raking light.
      .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\nreflectedLight.indirectDiffuse *= vCorner;');
  };
  material.customProgramCacheKey = () => 'voxel-kit-tones';
  return material;
}
