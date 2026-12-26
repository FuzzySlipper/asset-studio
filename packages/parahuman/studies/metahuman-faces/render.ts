import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Mesh as Surface,
  MeshStandardMaterial,
  OrthographicCamera,
  Scene,
  ShaderMaterial,
  Vector3,
  WebGLRenderer,
} from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type { Mesh, Frame, Recipe } from './model';

// Shared studio lighting in view space keeps the catchlights and side
// shadows in the same place when orbiting different identities together.
const vertexShader = `
varying vec3 n,local;
varying vec2 info;
attribute vec2 measurements;
void main(){
  n=normalMatrix*normal;
  local=position;
  info=measurements;
  gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
}`;
const fragmentShader = `
varying vec3 n,local;
varying vec2 info;
uniform vec3 eye;
uniform float irisScale;
uniform int part;
uniform bool showChange;
void main(){
  vec3 N=normalize(n);
  float key=max(0.,dot(N,normalize(vec3(-.56,.78,.72))));
  float bounce=max(0.,dot(N,normalize(vec3(.7,.3,.3))));
  float edge=pow(1.-clamp(N.z,0.,1.),3.);
  float shine=pow(max(0.,dot(N,normalize(vec3(-.26,.37,1.)))),24.);
  vec3 skin=vec3(.67,.482,.34);
  float ao=info.x;
  if(part==1){skin=vec3(.15,.106,.081);ao=.65;}
  if(part>1){
    float r=length(local.xy-eye.xy)/irisScale;
    vec3 iris=mix(vec3(.028,.038,.039),vec3(.119,.156,.15),smoothstep(2.,4.6,r));
    iris*=1.-.75*smoothstep(4.65,5.9,r);
    iris=mix(vec3(.007),iris,smoothstep(1.8,2.3,r));
    skin=mix(iris,vec3(.51,.474,.413),smoothstep(5.8,6.3,r));
    ao=.73-.29*smoothstep(1.6,5.5,local.y-eye.y);
    shine=13.*pow(shine,12.);
  }
  if(showChange){
    float t=clamp(info.y/8.,0.,1.);
    skin=mix(vec3(.158,.211,.255),vec3(.057,.679,.625),smoothstep(0.,.31,t));
    skin=mix(skin,vec3(1.,.689,.236),smoothstep(.31,.62,t));
    skin=mix(skin,vec3(1.,.165,.061),smoothstep(.62,1.,t));
  }
  vec3 light=vec3(.193,.22,.254)+key*vec3(.9,.847,.782)+bounce*vec3(.136,.169,.216);
  light*=.86+.14*N.y;
  vec3 color=(skin*light+.047*shine)*ao+vec3(.09,.147,.213)*edge*(.55+.45*N.x);
  gl_FragColor=vec4(color,1.);
  #include <colorspace_fragment>
}`;

export function studio(canvas: HTMLCanvasElement, meshes: Mesh[]) {
  // Gallery tiles can be drawn on separate frames into this canvas.
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setClearColor(0, 0);
  renderer.autoClear = false;
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 1, 2000);
  const surfaces = meshes.map((mesh, part) => {
    const geo = new BufferGeometry();
    geo.setIndex(
      new BufferAttribute(
        Uint32Array.from(mesh.triangles, (i) => mesh.map[i]),
        1,
      ),
    );
    geo.setAttribute('position', new BufferAttribute(new Float32Array(mesh.count * 3), 3));
    geo.setAttribute('measurements', new BufferAttribute(new Float32Array(mesh.count * 2), 2));
    const mat = new ShaderMaterial({
      vertexShader,
      fragmentShader,
      uniforms: {
        part: { value: part },
        eye: { value: new Vector3() },
        irisScale: { value: 1 },
        showChange: { value: false },
      },
    });
    const obj = new Surface(geo, mat);
    obj.frustumCulled = false;
    scene.add(obj);
    return { mesh, geo, mat };
  });
  function prepare(frame: Frame, points: Float32Array, reference?: Float32Array) {
    for (const { mesh, geo, mat } of surfaces) {
      const start = 3 * mesh.offset;
      const pos = geo.getAttribute('position') as BufferAttribute;
      const info = geo.getAttribute('measurements') as BufferAttribute;
      pos.array.set(points.subarray(start, start + pos.array.length));
      pos.needsUpdate = true;
      geo.computeVertexNormals();
      mat.uniforms.showChange.value = !!reference;
      const id = mat.uniforms.part.value;
      if (id > 1) {
        const center = mat.uniforms.eye.value.set(0, 0, 0);
        for (let i = 0; i < mesh.count; i++) {
          center.x += pos.getX(i);
          center.y += pos.getY(i);
          center.z += pos.getZ(i);
        }
        center.divideScalar(mesh.count);
        const pivot = 3 * meshes[0].anatomy!.eyes[id - 2].joint;
        const radius = (p: Float32Array) =>
          Math.hypot(p[start] - p[pivot], p[start + 1] - p[pivot + 1], p[start + 2] - p[pivot + 2]);
        mat.uniforms.irisScale.value = radius(points) / radius(frame.base);
      }
      if (id !== 0 && !reference) continue;
      for (let i = 0; i < mesh.count; i++) {
        const j = start + 3 * i;
        const ao = id === 0 ? 0.12 + 0.88 * (frame.light[i] / 255) ** 1.35 : 1;
        info.setXY(
          i,
          ao,
          reference
            ? Math.hypot(points[j] - reference[j], points[j + 1] - reference[j + 1], points[j + 2] - reference[j + 2])
            : 0,
        );
      }
      info.needsUpdate = true;
    }
  }
  let width = 0,
    height = 0;
  function begin() {
    if (width !== canvas.clientWidth || height !== canvas.clientHeight) {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      renderer.setPixelRatio(Math.min(2, devicePixelRatio));
      renderer.setSize(width, height, false);
    }
    renderer.setScissorTest(false);
    renderer.clear();
    renderer.setScissorTest(true);
  }
  function draw(
    frame: Frame,
    points: Float32Array,
    rect: DOMRect,
    angle: number,
    pitch: number,
    zoom: number,
    close: boolean,
    reference?: Float32Array,
  ) {
    prepare(frame, points, reference);
    const { x, y, width: w, height: h } = rect;
    const half = (close ? Math.max(38, (69 * h) / w) : Math.max(150, (118 * h) / w)) / zoom;
    const center = new Vector3(0, -6, 23);
    if (close) {
      const [l, r] = meshes[0].anatomy!.eyes.map((e) => new Vector3().fromArray(frame.base, 3 * e.joint));
      center.lerpVectors(l, r, 0.5 + 0.5 * Math.sin(angle));
      center.z += 6;
    }
    camera.left = (-half * w) / h;
    camera.right = -camera.left;
    camera.top = half;
    camera.bottom = -half;
    camera.position
      .set(-Math.sin(angle) * Math.cos(pitch), Math.sin(pitch), Math.cos(angle) * Math.cos(pitch))
      .multiplyScalar(800)
      .add(center);
    camera.lookAt(center);
    camera.updateProjectionMatrix();
    renderer.setViewport(x, height - y - h, w, h);
    renderer.setScissor(x, height - y - h, w, h);
    renderer.render(scene, camera);
  }
  return { begin, draw };
}

// Static UV-mapped comparison mesh. Keep the overlay, iris shading and
// study lighting out of exports. Positions in the GLB are metres.
export async function exportFace(meshes: Mesh[], points: Float32Array, name: string, recipe: Recipe) {
  const group = new Group();
  group.name = name;
  group.userData = { preset: name, recipe };
  const material = new MeshStandardMaterial({ color: 0xcab399 });
  const surfaces = meshes.map((m) => {
    const geo = new BufferGeometry();
    const pos = new Float32Array(m.map.length * 3);
    const normal = new Float32Array(pos.length);
    const raw = new BufferGeometry();
    raw.setAttribute('position', new BufferAttribute(points.subarray(3 * m.offset, 3 * (m.offset + m.count)), 3));
    raw.setIndex(
      new BufferAttribute(
        Uint32Array.from(m.triangles, (i) => m.map[i]),
        1,
      ),
    );
    raw.computeVertexNormals();
    const n = raw.getAttribute('normal').array;
    for (let i = 0; i < m.map.length; i++)
      for (let d = 0; d < 3; d++) {
        pos[i * 3 + d] = points[3 * (m.offset + m.map[i]) + d] * 0.001;
        normal[i * 3 + d] = n[3 * m.map[i] + d];
      }
    raw.dispose();
    geo.setAttribute('position', new BufferAttribute(pos, 3));
    geo.setAttribute('normal', new BufferAttribute(normal, 3));
    geo.setAttribute('uv', new BufferAttribute(m.uv, 2));
    geo.setIndex(new BufferAttribute(m.triangles, 1));
    const obj = new Surface(geo, material);
    obj.name = m.name;
    group.add(obj);
    return geo;
  });
  try {
    return (await new GLTFExporter().parseAsync(group, { binary: true })) as ArrayBuffer;
  } finally {
    for (const g of surfaces) g.dispose();
    material.dispose();
  }
}
