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
import type { Body } from './character';
import type { Maps } from './assets';
import { vertexNormals } from '../../src/cloth/geometry';
import { marginHeight } from './eyes';

// Shared studio lighting in view space keeps the catchlights and side
// shadows in the same place when orbiting different identities together.
const vertexShader = `
varying vec3 n;
varying vec3 info;
varying vec2 coords;
varying vec3 view;
attribute float clothing;
varying float cover;
attribute vec3 measurements;
void main(){
  n=normalMatrix*normal;
  coords=uv;
  cover=clothing;
  view=(modelViewMatrix*vec4(position,1.)).xyz;
  info=measurements;
  gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
}`;
const fragmentShader = `
varying vec3 n;
varying vec3 info;
uniform int part;
uniform bool showChange;
varying vec2 coords;
varying vec3 view;
varying float cover;
uniform bool textured;
uniform sampler2D albedo;
uniform sampler2D bumps;
vec3 detail(vec3 normal) {
  vec2 a=dFdx(coords), b=dFdy(coords);
  vec3 dx=dFdx(view), dy=dFdy(view);
  vec3 t=cross(dy,normal), u=cross(normal,dx);
  vec3 tangent=t*a.x+u*b.x, bitangent=t*a.y+u*b.y;
  float inv=inversesqrt(max(1e-16,max(dot(tangent,tangent),dot(bitangent,bitangent))));
  vec3 m=texture2D(bumps,coords).xyz*2.-1.;
  return normalize(normal*m.z+.62*inv*(tangent*m.x+bitangent*m.y));
}
void main(){
  vec3 N=normalize(n);
  if(textured&&part==0&&!showChange) N=detail(N);
  float key=max(0.,dot(N,normalize(vec3(-.56,.78,.72))));
  float bounce=max(0.,dot(N,normalize(vec3(.7,.3,.3))));
  float edge=pow(1.-clamp(N.z,0.,1.),3.);
  float shine=pow(max(0.,dot(N,normalize(vec3(-.26,.37,1.)))),24.);
  vec3 skin=vec3(.67,.482,.34);
  if(textured&&part==0)skin=texture2D(albedo,coords).rgb;
  float ao=info.x;
  if(part==1){
    skin=textured?texture2D(albedo,coords).rgb:vec3(.65,.49,.39);
    shine*=.65;
  }
  if(part>1){
    float r=info.z;
    vec3 iris=mix(vec3(.028,.038,.039),vec3(.119,.156,.15),smoothstep(2.,4.6,r));
    iris*=1.-.75*smoothstep(4.65,5.9,r);
    iris=mix(vec3(.007),iris,smoothstep(1.8,2.3,r));
    skin=mix(iris,vec3(.51,.474,.413),smoothstep(5.8,6.3,r));
    ao=info.x;
    shine=19.*pow(shine,13.);
  }
  if(showChange){
    float t=clamp(info.y/8.,0.,1.);
    skin=mix(vec3(.158,.211,.255),vec3(.057,.679,.625),smoothstep(0.,.31,t));
    skin=mix(skin,vec3(1.,.689,.236),smoothstep(.31,.62,t));
    skin=mix(skin,vec3(1.,.165,.061),smoothstep(.62,1.,t));
  }
  // The athletic preview is a view-only layer, just like the Body Library.
  float band=part==0?smoothstep(-.001,.001,cover):0.;
  skin=mix(skin,vec3(.047,.117,.157),band);
  vec3 light=vec3(.193,.22,.254)+key*vec3(.9,.847,.782)+bounce*vec3(.136,.169,.216);
  light*=.86+.14*N.y;
  if(textured&&part==0&&!showChange) light*=1.37;
  vec3 color=(skin*light+.047*shine*(1.-.88*band))*ao+vec3(.09,.147,.213)*edge*(.55+.45*N.x)*(part==1?0.:(textured?.26:1.));
  gl_FragColor=vec4(color,1.);
  #include <colorspace_fragment>
}`;

export function studio(canvas: HTMLCanvasElement, meshes: Mesh[]) {
  // Gallery tiles can be drawn on separate frames into this canvas.
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setClearColor(0, 0);
  renderer.autoClear = false;
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 1, 6000);
  const surfaces = meshes.map((mesh, part) => {
    const geo = new BufferGeometry();
    geo.setIndex(
      new BufferAttribute(
        Uint32Array.from(mesh.triangles, (i) => mesh.map[i]),
        1,
      ),
    );
    const size = part === 1 ? mesh.map.length : mesh.count;
    if (part === 1) {
      geo.setIndex(new BufferAttribute(mesh.triangles, 1));
      geo.setAttribute('uv', new BufferAttribute(mesh.uv, 2));
    }
    geo.setAttribute('position', new BufferAttribute(new Float32Array(size * 3), 3));
    geo.setAttribute('measurements', new BufferAttribute(new Float32Array(size * 3), 3));
    geo.setAttribute('clothing', new BufferAttribute(new Float32Array(size).fill(-1), 1));
    const mat = new ShaderMaterial({
      vertexShader,
      fragmentShader,
      uniforms: {
        part: { value: part },
        showChange: { value: false },
        textured: { value: false },
        albedo: { value: null },
        bumps: { value: null },
      },
    });
    const obj = new Surface(geo, mat);
    obj.frustumCulled = false;
    scene.add(obj);
    return { mesh, geo, mat, obj };
  });
  // Normals are computed on the welded skin and copied to the UV splits.
  // The head and torso use separate halves of the same texture atlas.
  const geometries = new WeakMap<object, BufferGeometry>();
  const head = meshes[0];
  const headTri = Uint32Array.from(head.triangles, (i) => head.map[i]);
  const teeth = meshes[1],
    dentalTri = Uint32Array.from(teeth.triangles, (i) => teeth.map[i]);
  const seam = new Set(head.anatomy!.seam);
  const torsos = new WeakMap<Body, Float32Array>();
  const occlusion = new WeakMap<Uint8Array, Float32Array>();
  const iris = new WeakMap<Frame, Float32Array>();
  function irisRadii(frame: Frame) {
    let radii = iris.get(frame);
    if (!radii) {
      // Eye colour belongs to the neutral mesh. Its vertices now carry the
      // iris around with the globe, while lid shadows stay in posed space.
      radii = new Float32Array(frame.base.length / 3);
      for (const { offset, count } of meshes.slice(2)) {
        let x = 0,
          y = 0;
        for (let i = offset; i < offset + count; i++) {
          x += frame.base[3 * i] / count;
          y += frame.base[3 * i + 1] / count;
        }
        for (let i = offset; i < offset + count; i++)
          radii[i] = Math.hypot(frame.base[3 * i] - x, frame.base[3 * i + 1] - y);
      }
      iris.set(frame, radii);
    }
    return radii;
  }
  function prepareSkin(frame: Frame, points: Float32Array, reference?: Float32Array, body?: Body, maps?: Maps) {
    const { mat, obj } = surfaces[0];
    const pack = body?.frame.pack,
      layout = pack ?? head;
    const map = pack?.uvMap ?? head.map;
    let geo = geometries.get(layout);
    if (!geo) {
      geo = new BufferGeometry();
      const uv = pack ? pack.uv.map((v, i) => (i % 2 ? 1 - v : v)) : head.uv.map((v, i) => (i % 2 ? v : v * 0.5));
      geo.setIndex(new BufferAttribute(pack?.tri ?? head.triangles, 1));
      geo.setAttribute('uv', new BufferAttribute(uv, 2));
      for (const [name, n] of [
        ['position', 3],
        ['normal', 3],
        ['measurements', 3],
        ['clothing', 1],
      ] as const)
        geo.setAttribute(name, new BufferAttribute(new Float32Array(map.length * n), n));
      geometries.set(layout, geo);
    }
    obj.geometry = geo;
    const pos = geo.getAttribute('position'),
      normal = geo.getAttribute('normal');
    const info = geo.getAttribute('measurements'),
      clothing = geo.getAttribute('clothing');
    const start = 3 * head.offset;
    const src = points.subarray(start, start + head.count * 3);
    // Animation never moves the neck boundary. Keep its welded normals
    // and the torso outside the per-frame face normal pass.
    let torso = body && torsos.get(body);
    if (body && !torso) {
      torso = vertexNormals(body.local, Uint32Array.from(body.frame.pack.skinTri));
      torsos.set(body, torso);
    }
    const normals = vertexNormals(src, headTri);
    let light = occlusion.get(frame.light);
    if (!light) {
      light = Float32Array.from(frame.light, (l) => 0.12 + 0.88 * (l / 255) ** 1.35);
      occlusion.set(frame.light, light);
    }
    for (let i = 0; i < map.length; i++) {
      const id = map[i],
        k = 3 * id,
        j = start + k;
      const full = id < head.count ? src : body!.local;
      const n = torso && (id >= head.count || seam.has(id)) ? torso : normals;
      pos.setXYZ(i, full[k], full[k + 1], full[k + 2]);
      normal.setXYZ(i, n[k], n[k + 1], n[k + 2]);
      const ao = light[id] ?? 1;
      info.setXY(
        i,
        ao,
        reference && id < head.count
          ? Math.hypot(points[j] - reference[j], points[j + 1] - reference[j + 1], points[j + 2] - reference[j + 2])
          : 0,
      );
      clothing.setX(i, body?.coverage[id] ?? -1);
    }
    pos.needsUpdate = normal.needsUpdate = info.needsUpdate = clothing.needsUpdate = true;
    mat.uniforms.textured.value = !!maps;
    mat.uniforms.albedo.value = maps?.color ?? null;
    mat.uniforms.bumps.value = maps?.normal ?? null;
    mat.uniforms.showChange.value = !!reference;
  }
  function prepare(frame: Frame, points: Float32Array, reference?: Float32Array, body?: Body, maps?: Maps) {
    prepareSkin(frame, points, reference, body, maps);
    for (const { mesh, geo, mat } of surfaces) {
      if (mesh === head) continue;
      const start = 3 * mesh.offset;
      const pos = geo.getAttribute('position') as BufferAttribute;
      const info = geo.getAttribute('measurements') as BufferAttribute;
      mat.uniforms.showChange.value = !!reference;
      if (mesh === teeth) {
        const normals = vertexNormals(points.subarray(start, start + 3 * mesh.count), dentalTri);
        if (!geo.hasAttribute('normal'))
          geo.setAttribute('normal', new BufferAttribute(new Float32Array(pos.array.length), 3));
        const normal = geo.getAttribute('normal');
        const a = head.anatomy!;
        const front = 0.5 * (points[a.upperLip * 3 + 2] + points[a.lowerLip * 3 + 2]);
        const width = points[3 * a.corners[0]] - points[3 * a.corners[1]];
        const restWidth = frame.base[3 * a.corners[0]] - frame.base[3 * a.corners[1]];
        const shade = Math.min(1, Math.max(0.26, 1 + 3 * (width / restWidth - 0.91)));
        for (let i = 0; i < mesh.map.length; i++) {
          const k = mesh.map[i] * 3,
            j = k + start;
          pos.setXYZ(i, points[j], points[j + 1], points[j + 2]);
          normal.setXYZ(i, normals[k], normals[k + 1], normals[k + 2]);
          // The lips shade the enamel. Fall off rapidly toward the back
          // of the cavity so the throat never lights like the front teeth.
          const ao = shade * Math.min(1.1, Math.max(0.055, 1.37 - (front - points[j + 2]) * 0.063));
          info.setXY(
            i,
            ao,
            reference
              ? Math.hypot(
                  points[j] - reference[j],
                  points[j + 1] - reference[j + 1],
                  points[j + 2] - reference[j + 2],
                )
              : 0,
          );
        }
        pos.needsUpdate = normal.needsUpdate = info.needsUpdate = true;
        mat.uniforms.textured.value = !!maps;
        mat.uniforms.albedo.value = maps?.dental ?? null;
        continue;
      }
      pos.array.set(points.subarray(start, start + pos.array.length));
      pos.needsUpdate = true;
      geo.computeVertexNormals();
      const id = mat.uniforms.part.value;
      const radii = irisRadii(frame);
      for (let i = 0; i < mesh.count; i++) {
        const j = start + 3 * i;
        let ao = 1;
        if (id > 1) {
          // The lids shade the sclera. Track their actual contours after
          // socket edits, rather than painting a fixed shadow on the eye.
          const eye = meshes[0].anatomy!.eyes[id - 2];
          const upper = marginHeight(points, eye.upper, points[j]) - points[j + 1];
          const lower = points[j + 1] - marginHeight(points, eye.lower, points[j]);
          ao = 0.18 + 0.51 * Math.min(1, Math.max(0, Math.min(upper * 0.28, lower * 0.46)));
        }
        info.setXYZ(
          i,
          ao,
          reference
            ? Math.hypot(points[j] - reference[j], points[j + 1] - reference[j + 1], points[j + 2] - reference[j + 2])
            : 0,
          radii[mesh.offset + i],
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
    focus: string,
    reference?: Float32Array,
    body?: Body,
    maps?: Maps,
  ) {
    prepare(frame, points, reference, body, maps);
    const { x, y, width: w, height: h } = rect;
    const close = focus === 'eyes';
    let half = (close ? Math.max(38, (69 * h) / w) : Math.max(150, (118 * h) / w)) / zoom;
    const center = new Vector3(0, -6, 23);
    if (focus === 'mouth') {
      const { upperLip, lowerLip } = head.anatomy!;
      center.lerpVectors(
        new Vector3().fromArray(frame.base, upperLip * 3),
        new Vector3().fromArray(frame.base, lowerLip * 3),
        0.5,
      );
      center.y -= 8;
      center.z -= 8;
      half = Math.max(44, (58 * h) / w) / zoom;
    }
    if (body && focus === 'portrait') {
      half = Math.max(188, (172 * h) / w) / zoom;
      center.set(0, -40, 12);
    }
    if (body && focus === 'body') {
      half = Math.max(0.55 * (body.top - body.foot), (635 * h) / w) / zoom;
      center.set(0, (body.top + body.foot) / 2, 0);
    }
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
      .multiplyScalar(2700)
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
