/**
 * A plain top and shorts on bare skin, for previews and screenshots only. The skin shader draws them from the
 * joints of the figure, so there is no mesh, texture or attribute that could end up in an export.
 */
import { Color, Vector2, Vector3, type Mesh, type MeshStandardMaterial } from 'three';

type Landmarks = Record<string, readonly [number, number, number]>;
const COLOR = new Color('#3d4a52');
/** Which of the two a skin shows: the top, then the shorts. */
const shown = new WeakMap<Mesh, Vector2>();

const DECLARE = `
uniform vec2 previewWear;
uniform vec3 previewWearJoints[ 5 ];
uniform vec3 previewWearColor;
varying vec3 vRest;
// Metres inside the cloth in the pose the figure is built in, so hems stay smooth at any mesh detail.
float previewWearInside() {
  vec3 shoulder = previewWearJoints[ 0 ], elbow = previewWearJoints[ 1 ], wrist = previewWearJoints[ 2 ], hip = previewWearJoints[ 3 ], knee = previewWearJoints[ 4 ];
  vec3 p = vec3( abs( vRest.x ), vRest.yz );
  float rise = shoulder.y - hip.y, upper = distance( elbow, shoulder );
  // An arm that hangs beside the hips is not part of the trunk.
  bool lower = dot( p.xy - elbow.xy, wrist.xy - elbow.xy ) > 0.0;
  vec2 along = normalize( lower ? wrist.xy - elbow.xy : elbow.xy - shoulder.xy );
  float within = dot( p.xy - ( lower ? elbow.xy : shoulder.xy ), vec2( along.y, - along.x ) );
  float trunk = max( shoulder.x + 0.08 * upper - p.x, within - ( lower ? 0.38 : 0.27 ) * upper );
  float sleeve = 0.46 * upper - dot( p - shoulder, normalize( elbow - shoulder ) );
  float collar = hip.y + 0.95 * rise - p.y + min( 0.34 * rise, 4.0 * p.x * p.x / rise ) - 0.36 * ( p.z - shoulder.z );
  float top = min( p.y - hip.y, collar );
  float shorts = min( p.y - hip.y + 0.55 * ( hip.y - knee.y ), hip.y + 0.25 * rise - p.y );
  float worn = max( previewWear.x > 0.5 ? top : - 1.0, previewWear.y > 0.5 ? shorts : - 1.0 );
  return min( worn, max( trunk, sleeve ) );
}
void main() {`;

/** Lets a skin material draw them. They stay off until `showPreviewWear`. */
export function addPreviewWear(skin: Mesh, material: MeshStandardMaterial, landmarks: Landmarks): void {
  const on = new Vector2(), joints = ['shoulder', 'elbow', 'wrist', 'hip', 'knee'].map((name) => {
    const l = landmarks[`${name}L`], r = landmarks[`${name}R`];
    return new Vector3((Math.abs(l[0]) + Math.abs(r[0])) / 2, (l[1] + r[1]) / 2, (l[2] + r[2]) / 2);
  });
  const before = material.onBeforeCompile, key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => `${key}/preview-wear`;
  material.onBeforeCompile = (shader, renderer) => {
    before.call(material, shader, renderer);
    Object.assign(shader.uniforms, { previewWear: { value: on }, previewWearJoints: { value: joints }, previewWearColor: { value: COLOR } });
    shader.vertexShader = shader.vertexShader.replace('void main() {', 'varying vec3 vRest;\nvoid main() {\n  vRest = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', DECLARE)
      .replace('#include <color_fragment>', '#include <color_fragment>\n  float previewCloth = smoothstep( - 0.001, 0.001, previewWearInside() );\n  diffuseColor.rgb = mix( diffuseColor.rgb, previewWearColor, previewCloth );')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n  roughnessFactor = mix( roughnessFactor, 0.92, previewCloth );');
  };
  shown.set(skin, on);
}

const TOP = /^garment\.(tunic|robe|shirt|longsleeve|tee|tank|jerkin|captured)$/, BOTTOM = /^garment\.(trousers|breeches|jeans|shorts|skirt|kilt|robe|captured)$/;

/** Covers what the figure's own clothes leave bare. Whoever already wears a top or something on the legs keeps it as it is. */
export function showPreviewWear(meshes: Readonly<Record<string, Mesh>>, enabled: boolean): void {
  const on = meshes['body.skin'] && shown.get(meshes['body.skin']), wears = (kind: RegExp): boolean => Object.keys(meshes).some((name) => kind.test(name));
  on?.set(Number(enabled && !wears(TOP)), Number(enabled && !wears(BOTTOM)));
}

/** What is shown now. */
export const previewWearShown = (meshes: Readonly<Record<string, Mesh>>): { top: boolean; shorts: boolean } => {
  const on = shown.get(meshes['body.skin']);
  return { top: Boolean(on?.x), shorts: Boolean(on?.y) };
};
