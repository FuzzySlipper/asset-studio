import { ground } from './ground';
import { shell } from './shell';
import type { StudyModel } from './bake';
import * as T from 'three';
import { Part } from './voxelize';

// Resolve the visible cells once per camera angle. Sweeping the sun and
// comparing three treatments then share the very same coverage samples.
const idMaterial = new T.ShaderMaterial({
  vertexShader: `
    flat varying vec4 label;
    varying vec3 world;
    void main(){
      int id = gl_VertexID / 8;
      label=vec4(float(id&255),float((id>>8)&255),float(id>>16),255.)/255.;
      world=position;
      gl_Position=projectionMatrix*viewMatrix*vec4(position,1.);
    }`,
  fragmentShader: `
    flat varying vec4 label;
    varying vec3 world;
    layout(location=1) out vec4 surfaceNormal;
    void main() {
      gl_FragColor=label;
      vec3 n=normalize(cross(dFdx(world),dFdy(world)));
      surfaceNormal=vec4(.5+.5*n,1.);
    }
  `,
});
const vertexShader = `
varying vec2 sampleUV;
void main() {
  sampleUV = uv;
  gl_Position = vec4(position.xy,0.,1.);
}`;
const fragmentShader = `
varying vec2 sampleUV;
uniform sampler2D artwork;
uniform float layer, paintStrength;
uniform sampler2D coverage, faceNormals, attributes, exposure;
uniform vec3 sun;
uniform float mode, clothEdge, hairEdge, leatherEdge, steps;

vec4 shade(ivec4 label) {
  if(label.w==0) return vec4(0.);
  vec3 F = normalize(vec3(label.w & 255, (label.w>>8) & 255, (label.w>>16) & 255)/127.5-1.);
  ivec2 p = ivec2(label.x,label.y+256*label.z);
  float daylight = texelFetch(exposure,p,0).x;
  ivec2 paintUV=ivec2(p.x*2+int(layer>1.5),p.y);
  p.x *= 3;
  vec3 pos = texelFetch(attributes,p,0).xyz;
  vec4 pigment = texelFetch(attributes,p+ivec2(1,0),0);
  if(layer>.5) pigment.rgb=mix(pigment.rgb,texelFetch(artwork,paintUV,0).rgb,paintStrength);
  vec4 field = texelFetch(attributes,p+ivec2(2,0),0);
  vec3 N = field.xyz;
  float occ = field.w;
  float k = pigment.w;
  bool skin = k == ${Part.Skin}.;
  bool hair = k == ${Part.Hair}.;
  bool leather = k == ${Part.Leather}.;
  bool eye = k == ${Part.Eye}.;
  vec3 shape = normalize(N);
  // Every column uses B on skin. For clothing, vary the influence of
  // the geometric face independently from the diffuse light ramp.
  bool custom = mode > .5 && mode < 1.5;
  bool smoothOnly = skin || eye || k == ${Part.Mouth}. || mode < .5;
  float edge = custom ? (leather ? leatherEdge : hair ? hairEdge : clothEdge)
                     : .58 * (leather ? 1. : hair ? .78 : .63);
  vec3 n = smoothOnly ? shape : normalize(mix(shape,F,edge));
  float lit = max((dot(n, sun)+.10)/1.1, 0.);
  float bands = custom ? steps : 3.;
  if(!smoothOnly && bands > 0.) {
    float x = lit*bands;
    // Roll into the next value over a small part of the band to reduce
    // popping when the sleeve or head turns through a threshold.
    float stepValue = custom ? floor(x)+smoothstep(.28,.72,fract(x)) : floor(x+.5);
    lit = mix(lit,stepValue/bands,custom ? .78 : .93);
  }
  vec3 sky = vec3(.30,.40,.66);
  vec3 ground = vec3(.31,.162,.156);
  vec3 fill = mix(ground,sky, .5+.5*n.y);
  vec3 view = normalize(cameraPosition - pos);
  float rim = max(0.,dot(n,normalize(vec3(.8,.5,-.52))));
  float gloss = pow(max(dot(n, normalize(sun+view)),0.), leather ? 28. : 16.);
  vec3 col = pow(pigment.rgb,vec3(2.2));
  vec3 direct = vec3(1.34,1.08,.80) * lit * mix(.075,1.,daylight);
  vec3 light = (fill + direct + vec3(.95,.83,.73)*rim*rim)*occ;
  col = col * light + (hair ? .069 : leather ? .058 : skin ? .017 : .006)*gloss * lit * occ * daylight;
  if (eye) col = mix(col, pow(pigment.rgb,vec3(2.2)),pigment.r > .95 ? .9 : .37);
  col = pow(max(col,vec3(0.)),vec3(1./2.2));

  return vec4(col,1.);
}
ivec4 sampleID(ivec2 p) {
  ivec4 id=ivec4(texelFetch(coverage,p,0)*255.+.5);
  if(id.w==0) return id;
  ivec3 n=ivec3(texelFetch(faceNormals,p,0).rgb*255.+.5);
  return ivec4(id.xyz,n.x+(n.y<<8)+(n.z<<16));
}
void main() {
  ivec2 p = 2*ivec2(sampleUV*vec2(textureSize(coverage,0))*.5);
  ivec4 label = sampleID(p);
  vec4 first = shade(label);
  vec4 color = first;
  for(int i=1;i<4;i++) {
    ivec4 other = sampleID(p + ivec2(i&1, i>>1));
    color += all(equal(other,label)) ? first : shade(other);
  }
  if(color.a==0.) discard;
  gl_FragColor = vec4(color.rgb/color.a,color.a*.25);
}`;

export function stage(root: HTMLElement, models: StudyModel[]) {
  const gl = new T.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
  gl.autoClear = false;
  gl.setClearColor(0x000000, 0);
  const canvas = gl.domElement;
  root.append(canvas);
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 15);
  const scene = new T.Scene();
  const shapeScene = new T.Scene();
  const shapes = new Map<string, ReturnType<typeof shell>>();
  const coverage = new T.WebGLRenderTarget(1, 1, { count: 2 });
  let cached = '';
  const uniforms = {
    coverage: { value: coverage.textures[0] },
    faceNormals: { value: coverage.textures[1] },
    attributes: { value: null as T.DataTexture | null },
    exposure: { value: null as T.DataTexture | null },
    artwork: { value: null as T.DataTexture | null },
    layer: { value: 0 },
    paintStrength: { value: 1 },
    mode: { value: 0 },
    clothEdge: { value: 0 },
    hairEdge: { value: 0 },
    leatherEdge: { value: 0 },
    steps: { value: 6 },
    sun: { value: new T.Vector3() },
  };
  const mat = new T.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const mesh = new T.Mesh(new T.BufferGeometry(), idMaterial);
  mesh.frustumCulled = false;
  shapeScene.add(mesh);
  const screen = new T.Mesh(new T.PlaneGeometry(2, 2), mat);
  screen.frustumCulled = false;
  screen.renderOrder = 1;
  scene.add(screen);
  const floor = ground();
  scene.add(floor.plane);
  const modelIndex = (name: string) => models.findIndex((m) => m.name === name);
  const groups = {
    paint: ['Original', 'Shadow lines', 'VGA accents'],
    outfit: ['Belted', 'No belt', 'Waist-length'],
    lighting: ['B · Smoothed normals', 'Mix · By material', 'C · Crisp edges'],
    body: ['MPFB2', 'GNM same sliders', 'Belted'],
  };
  const state = {
    group: 'paint' as keyof typeof groups,
    model: Math.max(0, modelIndex('Waist-length')),
    paintStrength: 1,
    frame: -1,
    angle: -27,
    light: 41,
    elevation: 27,
    mode: -1,
    detail: 0,
    view: 0,
    clothEdge: 0.12,
    hairEdge: 0.27,
    leatherEdge: 0.35,
    steps: 5,
  };
  function draw() {
    const w = root.clientWidth,
      h = root.clientHeight;
    const cols = state.mode < 0 ? 3 : 1;
    const width = w / cols;
    if (
      canvas.width !== Math.floor(w * gl.getPixelRatio()) ||
      canvas.height !== Math.floor(h * gl.getPixelRatio())
    ) {
      gl.setPixelRatio(Math.min(2, window.devicePixelRatio));
      gl.setSize(w, h, false);
    }

    gl.clear();
    for (let column = 0; column < cols; column++) {
      const panel = cols === 1 ? state.mode : column;
      const differentModels = state.group === 'outfit' || state.group === 'body';
      const index = differentModels ? modelIndex(groups[state.group][panel]) : state.model;
      const model = models[index];
      const id = index + '/' + state.detail;
      if (!shapes.has(id)) shapes.set(id, shell(model.variants[state.detail], model));
      const active = shapes.get(id)!;
      active.pose(state.frame);
      mesh.geometry = active.geometry;
      uniforms.attributes.value = active.attributes;
      uniforms.exposure.value = active.exposure;
      uniforms.artwork.value = active.paint;
      uniforms.layer.value = state.group === 'paint' ? panel : 2;
      uniforms.paintStrength.value = state.paintStrength;
      const angle = T.MathUtils.degToRad(state.angle);
      const sunAngle = T.MathUtils.degToRad(state.light);
      const rise = T.MathUtils.degToRad(state.elevation);
      uniforms.sun.value.set(
        Math.sin(sunAngle) * Math.cos(rise),
        Math.sin(rise),
        Math.cos(sunAngle) * Math.cos(rise),
      );
      active.light(uniforms.sun.value);
      floor.plane.visible = state.view === 1 || state.view === 3;
      if (floor.plane.visible && (!column || differentModels))
        floor.update(active.visibility, uniforms.sun.value, active.feet);
      uniforms.clothEdge.value = state.clothEdge;
      uniforms.hairEdge.value = state.hairEdge;
      uniforms.leatherEdge.value = state.leatherEdge;
      uniforms.steps.value = state.steps;
      const [y, span, spanX] = [
        [1.462, 0.5, 0.41],
        [0.83, 1.86, 1.04],
        [1.235, 0.97, 0.91],
        [1.46, 4.18, 1.06],
        [0.96, 1.05, 0.66],
      ][state.view];
      const z = model.name === 'MPFB2' ? -0.07 : 0.02;
      const vertical = Math.max(span, (spanX * h) / width);
      camera.top = vertical / 2;
      camera.right = (vertical * width) / h / 2;
      camera.bottom = -camera.top;
      camera.left = -camera.right;
      const aim = y + (state.frame >= 0 ? 0.026 : 0);
      camera.position.set(4 * Math.sin(angle), aim + (state.view === 3 ? 0.92 : 0.32), z + 4 * Math.cos(angle));
      camera.lookAt(0, aim, z);
      camera.updateProjectionMatrix();
      const key = [canvas.width, canvas.height, cols, state.view, id, state.frame, state.angle].join();
      if (key !== cached) {
        cached = key;
        coverage.setSize(2 * Math.round(width * gl.getPixelRatio()), 2 * canvas.height);
        gl.setRenderTarget(coverage);
        gl.clear();
        gl.render(shapeScene, camera);
        gl.setRenderTarget(null);
      }
      uniforms.mode.value = state.group === 'lighting' ? panel : 1;
      gl.setViewport(width * column, 0, width, h);
      gl.render(scene, camera);
    }
  }
  return { draw, state, groups };
}
