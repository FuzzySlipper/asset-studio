import { ground } from './ground';
import { Visibility } from './visibility';
import * as T from 'three';
import { Part, unit } from './voxelize';

// Resolve the visible cells once per camera angle. Sweeping the sun and
// comparing three treatments then share the very same coverage samples.
const idMaterial = new T.ShaderMaterial({
  vertexShader: `
    attribute vec4 cell;
    varying vec4 label;
    void main() {
      int id = gl_InstanceID;
      float face = 4. + dot(normal,vec3(1.,2.,3.));
      label = vec4(float(id & 255),float((id >> 8) & 255),float(id >> 16),face)/255.;
      gl_Position = projectionMatrix*viewMatrix*vec4(cell.xyz + position*cell.w,1.);
    }`,
  fragmentShader: `
    varying vec4 label;
    void main(){ gl_FragColor = label; }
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
uniform sampler2D coverage, attributes, exposure;
uniform vec3 sun;
uniform float mode, crunch, steps;

vec4 shade(ivec4 label) {
  if(label.w==0 || label.w>7) return vec4(0.);
  int face = label.w-4;
  vec3 F = vec3(abs(face)==1,abs(face)==2,abs(face)==3)*sign(float(face));
  ivec2 p = ivec2(label.x,label.y+256*label.z);
  float daylight = texelFetch(exposure,p,0).x;
  p.x *= 3;
  vec3 pos = texelFetch(attributes,p,0).xyz;
  vec4 pigment = texelFetch(attributes,p+ivec2(1,0),0);
  vec4 field = texelFetch(attributes,p+ivec2(2,0),0);
  vec3 N = field.xyz;
  float occ = field.w;
  float k = pigment.w;
  bool skin = k == ${Part.Skin}.;
  bool hair = k == ${Part.Hair}.;
  bool leather = k == ${Part.Leather}.;
  bool eye = k == ${Part.Eye}.;
  vec3 shape = normalize(N);
  float local = (skin || eye) ? .1 : hair ? .78 : leather ? 1. : .63;
  float block = mode < .5 ? 1. : mode < 1.5 ? 0. : local * crunch;
  vec3 n = normalize(mix(shape, F, block));
  float lit = max((dot(n, sun)+.10)/1.1, 0.);
  if (mode > 1.5 && steps > 0.) {
    float bands = (skin || eye) ? steps*2. : steps;
    lit = mix(lit, floor(lit*bands+.5)/bands, .93);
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
ivec4 sampleID(ivec2 p) {return ivec4(texelFetch(coverage,p,0)*255.+.5);}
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

function surface(rows: number[][]) {
  const geometry = new T.InstancedBufferGeometry();
  const box = new T.BoxGeometry();
  geometry.index = box.index;
  geometry.setAttribute('position', box.attributes.position);
  geometry.setAttribute('normal', box.attributes.normal);
  geometry.instanceCount = rows.length;
  // One lookup row contains 256 cells. Each has a position, sRGB paint
  // with material ID, and a normal with ambient visibility.
  const height = Math.ceil(rows.length / 256);
  const positions = new Float32Array(rows.length * 4);
  const data = new Float32Array(256 * height * 12);
  rows.forEach(([x, y, z, size, k, r, g, b, nx, ny, nz, ao], i) => {
    const p = [x * unit, y * unit, z * unit, size * unit];
    positions.set(p, 4 * i);
    data.set([...p, r, g, b, k, nx, ny, nz, ao], 12 * i);
  });
  geometry.setAttribute('cell', new T.InstancedBufferAttribute(positions, 4));
  const attributes = new T.DataTexture(data, 256 * 3, height, T.RGBAFormat, T.FloatType);
  attributes.needsUpdate = true;
  const visibility = new Visibility(rows.map(([x, y, z, size]) => ({ center: new T.Vector3(x, y, z), size })));
  const direct = new Float32Array(256 * height);
  const exposure = new T.DataTexture(direct, 256, height, T.RedFormat, T.FloatType);
  const last = new T.Vector3();
  function light(dir: T.Vector3) {
    if (last.equals(dir)) return;
    last.copy(dir);
    visibility.project(dir);
    visibility.direct(direct);
    exposure.needsUpdate = true;
  }
  return { geometry, visibility, attributes, exposure, light };
}

export function stage(root: HTMLElement, models: number[][][]) {
  const gl = new T.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
  gl.autoClear = false;
  gl.setClearColor(0x000000, 0);
  const canvas = gl.domElement;
  root.append(canvas);
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 15);
  const scene = new T.Scene();
  const shapeScene = new T.Scene();
  const shapes = models.map(surface);
  const coverage = new T.WebGLRenderTarget(1, 1);
  let cached = '';
  const uniforms = {
    coverage: { value: coverage.texture },
    attributes: { value: shapes[0].attributes },
    exposure: { value: shapes[0].exposure },
    mode: { value: 0 },
    crunch: { value: 0.38 },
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
  const mesh = new T.Mesh(shapes[0].geometry, idMaterial);
  mesh.frustumCulled = false;
  shapeScene.add(mesh);
  const screen = new T.Mesh(new T.PlaneGeometry(2, 2), mat);
  screen.frustumCulled = false;
  screen.renderOrder = 1;
  scene.add(screen);
  const floor = ground();
  scene.add(floor.plane);
  const state = { angle: -27, light: 41, elevation: 27, mode: -1, detail: 0, view: 0, crunch: 0.58, steps: 3 };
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
    const active = shapes[state.detail];
    mesh.geometry = active.geometry;
    uniforms.attributes.value = active.attributes;
    uniforms.exposure.value = active.exposure;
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
    floor.update(active.visibility, uniforms.sun.value);
    uniforms.crunch.value = state.crunch;
    uniforms.steps.value = state.steps;
    const [y, z, span, spanX] = [
      [1.462, -0.07, 0.48, 0.39],
      [0.83, -0.07, 1.82, 1.04],
      [1.235, -0.07, 0.97, 0.91],
      [1.46, -0.07, 4.18, 1.06],
    ][state.view];
    const vertical = Math.max(span, (spanX * h) / width);
    camera.top = vertical / 2;
    camera.right = (vertical * width) / h / 2;
    camera.bottom = -camera.top;
    camera.left = -camera.right;
    camera.position.set(4 * Math.sin(angle), y + (state.view === 3 ? 0.92 : 0.32), z + 4 * Math.cos(angle));
    camera.lookAt(0, y, z);
    camera.updateProjectionMatrix();
    const key = [canvas.width, canvas.height, cols, state.view, state.detail, state.angle].join();
    if (key !== cached) {
      cached = key;
      coverage.setSize(2 * Math.round(width * gl.getPixelRatio()), 2 * canvas.height);
      gl.setRenderTarget(coverage);
      gl.clear();
      gl.render(shapeScene, camera);
      gl.setRenderTarget(null);
    }
    for (let c = 0; c < cols; c++) {
      uniforms.mode.value = cols === 1 ? state.mode : c;
      gl.setViewport(width * c, 0, width, h);
      gl.render(scene, camera);
    }
  }
  return { draw, state };
}
