import * as T from 'three';
import type { HumanModel } from '../human';
import { bakeRelief, reliefMaps, type ReliefOptions } from './bake';
import { paintExpression, faceSize } from './face';
import { partOf, unit } from './surface';
import { presets, regions, type Lighting } from './lighting';
import {
  envelopeGLSL,
  lookupGLSL,
  traceSurfaceGLSL,
  portraitGLSL,
  crunchNormalGLSL,
  lightGLSL,
  depthGLSL,
} from './shader';

export interface CrunchSettings extends Lighting {
  lift: number;
}

export function crunchSettings(name = 'Balanced'): CrunchSettings {
  return { ...structuredClone(presets[name]), lift: 0.82 };
}

const varyings = `
varying vec3 vRest,vWorld,vNormal;

varying float stepSize,margin;
const float unit=${unit};
`;

const vertexShader = `
${varyings}
flat varying int owner;
uniform float lift;
uniform vec3 eyes;
attribute float surfaceID;
void main(){
 float part=surfaceID;
 owner=int(part);
 vNormal=normal;
 ${envelopeGLSL}
 vWorld=vRest;
 gl_Position=projectionMatrix*viewMatrix*vec4(vWorld,1.);
}`;

const fragmentShader = `
#define SEPARATE_SURFACES
${lookupGLSL}
${lightGLSL}
${varyings}
uniform mat4 toFace,projectionMatrix;
uniform sampler2D marks,rawColor;
uniform vec3 skin,toEye;
uniform vec2 lips;
uniform vec3 faceLight,skinLight,clothLight,hairLight,leatherLight;
uniform float protection,tint,skinSteps;
const vec3 vExpression=vec3(0.),vBend=vec3(0.);
const mat3 vRotation=mat3(1.);
const float strength=.84;
const bool follow=true;
void main(){
 ${traceSurfaceGLSL}
 ${portraitGLSL}
 ${crunchNormalGLSL}
 gl_FragColor=lightResponse(vec4(rgb.rgb,part),vec4(n,rgb.a),1.,wall,hit,response.xy,bands,true);
 ${depthGLSL}
}`;

/** UV seams must lift together to keep the outer envelope closed. */
export function envelopeNormals(g: T.BufferGeometry) {
  const { position: p, normal: n } = g.attributes;
  const sums = new Map<string, T.Vector3>();
  const normals: T.Vector3[] = [];
  const v = new T.Vector3();
  for (let i = 0; i < p.count; i++) {
    const key = [p.getX(i), p.getY(i), p.getZ(i)].map((x) => Math.round(x * 1e6)).join();
    let value = sums.get(key);
    if (!value) {
      value = new T.Vector3();
      sums.set(key, value);
    }
    normals.push(value.add(v.fromBufferAttribute(n, i)));
  }
  for (const v of sums.values()) v.normalize();
  return normals;
}

/** Snapshot a fitted pose into a disposable preview. The source rig, materials
 * and standard exports stay independent of the preview and its settings. */
export function createCrunchPreview(human: HumanModel, options: ReliefOptions = {}) {
  const positions: number[] = [],
    normals: number[] = [],
    parts: number[] = [],
    indices: number[] = [];
  const field = bakeRelief(human, {
    ...options,
    prepare(mesh, g) {
      options.prepare?.(mesh, g);
      const { position } = g.attributes;
      const lift = envelopeNormals(g);
      const part = partOf(mesh.name);
      const offset = parts.length;
      for (let i = 0; i < position.count; i++) {
        positions.push(position.getX(i), position.getY(i), position.getZ(i));
        normals.push(lift[i].x, lift[i].y, lift[i].z);
        parts.push(part);
      }
      for (let j = 0; j < (g.index?.count ?? position.count); j++)
        indices.push(offset + (g.index?.getX(j) ?? j));
    },
  });
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new T.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('surfaceID', new T.Float32BufferAttribute(parts, 1));
  geometry.setIndex(indices);
  const { face, rows } = field;
  const { pages, samples, palette, offset } = reliefMaps(field);
  const raw = new Uint8Array(palette.image.height * 1024);
  rows.forEach((r, i) => raw.set(r.slice(5, 8), 4 * i));
  const rawColor = new T.DataTexture(raw, 256, palette.image.height);
  const marks = new T.DataTexture(paintExpression(face), faceSize, faceSize);
  marks.needsUpdate = rawColor.needsUpdate = true;
  const uniforms: Record<string, T.IUniform> = {
    pages: { value: pages },
    samples: { value: samples },
    palette: { value: palette },
    gridOffset: { value: offset },
    rawColor: { value: rawColor },
    marks: { value: marks },
    eyes: { value: new T.Vector3().fromArray(face.eyes) },
    skin: { value: new T.Color(face.skin).convertLinearToSRGB() },
    lips: { value: new T.Vector2(face.seam, face.lipDepth) },
    toFace: { value: new T.Matrix4().fromArray(face.toFace) },
    toEye: { value: new T.Vector3() },
    sun: { value: new T.Vector3(0.54, 0.535, 0.88).normalize() },
  };
  const material = new T.ShaderMaterial({ uniforms, vertexShader, fragmentShader, side: T.DoubleSide });
  const scene = new T.Scene();
  const mesh = new T.Mesh(geometry, material);
  mesh.frustumCulled = false;
  scene.add(mesh);
  function apply(settings: CrunchSettings) {
    for (const region of regions) {
      const { facets, banding, planes } = settings[region];
      uniforms[region + 'Light'] = { value: new T.Vector3(facets, banding, planes).multiplyScalar(0.01) };
    }
    uniforms.steps = { value: settings.outfitSteps };
    uniforms.skinSteps = { value: settings.skinSteps };
    uniforms.protection = { value: settings.protection * 0.01 };
    uniforms.tint = { value: settings.tint * 0.01 };
    uniforms.lift = { value: settings.lift };
    material.uniformsNeedUpdate = true;
  }
  apply(crunchSettings());
  return {
    field,
    scene,
    apply,
    render(renderer: T.WebGLRenderer, camera: T.Camera) {
      camera.getWorldDirection(uniforms.toEye.value).negate();
      renderer.render(scene, camera);
    },
    dispose() {
      geometry.dispose();
      material.dispose();
      for (const tex of [pages, samples, palette, marks, rawColor]) tex.dispose();
    },
  };
}
