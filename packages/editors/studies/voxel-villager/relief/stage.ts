import * as T from 'three';
import type { Subject } from './bake';
import { shell } from '../shell';
import { unit, Part } from '../voxelize';
import { lightGLSL } from '../light';
import { jointTable, rigGLSL, surface } from './mesh';
import { makeMaps, lookupGLSL } from './maps';

const blockVertex = `
uniform sampler2D original, animated;
varying vec3 vWorld;
varying vec3 vRest;
varying vec3 vNormal;
varying vec3 vSource;
flat varying int cell;
void main() {
  vWorld=position;
  cell=gl_VertexID/8;
  ivec2 p=ivec2(3*(cell&255),cell>>8);
  vec4 base=texelFetch(original,p,0);
  vec3 corner=vec3(gl_VertexID & 1,(gl_VertexID>>1)&1,(gl_VertexID>>2)&1)-.5;
  vRest=base.xyz+corner*base.w;
  vSource=texelFetch(original,p+ivec2(2,0),0).xyz;
  vNormal=texelFetch(animated,p+ivec2(2,0),0).xyz;
  gl_Position=projectionMatrix*viewMatrix*vec4(position,1.);
}`;

export const shadowGLSL = `
uniform sampler2D shadeDepth;
uniform mat4 sunProject;
float visibility(vec3 world,float bias) {
  vec3 s=(sunProject*vec4(world,1.)).xyz*.5+.5;
  if(any(greaterThan(abs(s-.5),vec3(.495))))return 1.;
  float visible=0.;
  for(int i=-1;i<=1;i++)for(int j=-1;j<=1;j++){
    float z=texture2D(shadeDepth,s.xy+vec2(i,j)*.003).r;
    visible+=smoothstep(-.0015,.0015,z-s.z+bias);
  }
  return visible/9.;
}`;

const fragment = `
${lookupGLSL}
${lightGLSL}
${shadowGLSL}
const float unit=${unit};
varying vec3 vWorld,vRest,vNormal;
#ifdef BLOCK
  varying vec3 vSource;
  flat varying int cell;
#else
  varying mat3 vRotation;
  varying float stepSize, margin;
#endif
uniform mat4 projectionMatrix;
uniform vec3 toEye;
uniform float relief;
uniform float form;
uniform float lift;
void main(){
  vec3 hit=vWorld;
  vec3 n=normalize(vNormal);
  vec3 wall=normalize(cross(dFdx(hit),dFdy(hit)));
  int id;
  #ifdef BLOCK
    #ifdef COARSE
      // The coarse shell keeps its stepped outline. Recover the view
      // direction in portrait space from its two local surface tangents.
      vec3 x=normalize(dFdx(hit));
      vec3 a=normalize(dFdx(vRest));
      vec3 b=normalize(cross(a,dFdy(vRest)));
      mat3 inverseFrame=mat3(a,cross(b,a),b)*transpose(mat3(x,cross(wall,x),wall));
      vec3 dir=normalize(inverseFrame*toEye);
      float t;vec3 side;
      id=trace(vRest/unit+dir*5.,-dir,18.,t,side);
      if(id<0)id=closestSample(vRest/unit,normalize(vSource));
    #else
      id=cell;
    #endif
  #else
    vec3 source=n;
    n=normalize(vRotation*source);
    wall=n;
    vec3 p=vRest/unit;
    if(relief==0.) {
      // Project along the dominant axis of the model's surface, independent
      // of the camera. This pass never moves the position or changes depth.
      // Keep the tiny facial strokes in one projection as the nose turns.
      if(p.y>363.&&p.y<424.&&p.z>21.&&abs(p.x)<21.) source=vec3(0.,0.,1.);
      vec3 absN=abs(source);
      int k=absN.x>absN.y?(absN.x>absN.z?0:2):(absN.y>absN.z?1:2);
      vec3 axis=vec3(0.);
      axis[k]=sign(source[k]);
      id=-1;
      for(int j=3;j>=-1;j--){
        id=sampleAt(ivec3(floor(p+axis*(float(j)*max(1.,stepSize*.57)))));
        if(id>=0)break;
      }
      if(id<0)id=closestSample(p,source);
    } else {
      vec3 view=normalize(transpose(vRotation)*toEye);
      float facing=max(.18,dot(view,source));
      float ahead=max(0.,max(2.*stepSize,3.)-margin)/max(.5,facing);
      float distance;
      vec3 face;
      id=trace(p+view*ahead,-view,ahead+(margin+1.8*stepSize)/facing,distance,face);
      if(id<0) {
        if(margin>.2 && dot(view,source)<.44)discard;
        id=closestSample(p-margin*source,source);
      } else {
        hit+=toEye*(ahead-distance)*unit;
        if(dot(face,face)>.5)wall=normalize(vRotation*face);
      }
    }
  #endif
  if(id<0)discard;
  ivec2 uv=ivec2(2*(id&255),id>>8);
  vec4 rgb=texelFetch(palette,uv,0);
  vec4 info=texelFetch(palette,uv+ivec2(1,0),0);
  info=vec4(normalize(info.xyz*2.-1.),floor(info.w*255.+.5));
  #ifdef COARSE
    n=normalize(transpose(inverseFrame)*info.xyz);
  #endif
  #ifndef BLOCK
    n=normalize(mix(n,normalize(vRotation*info.xyz),form));
    if(relief==0.)wall=n;
  #endif
  vec4 pigment=vec4(rgb.rgb,info.w);
  vec4 field=vec4(n,rgb.w);
  float sunlight=visibility(hit,.0042);
  gl_FragColor=litSurface(pigment,field,sunlight,wall,hit);
  #ifndef BLOCK
    vec4 clipPos=projectionMatrix*viewMatrix*vec4(margin<=.2?vWorld:hit,1.);
    gl_FragDepth=.5+.5*clipPos.z/clipPos.w+(lift>0.?0.00012*(1.-dot(source,info.xyz)):0.);
  #endif
}`;

export const names = [
  'Full voxels',
  '15 mm voxels',
  'Fixed paint',
  'Surface trace',
  'Outer envelope',
  '7.5 mm minimum',
];

// Boot soles are rigid below the ankle. The smooth carrier and the
// painted volume have different bottoms, especially during toe-off.
function footPoses(model: Subject) {
  const voxels = model.variants[0]
    .filter((row) => row[4] === Part.Leather && row[1] < 22)
    .map((r) => [r[0] * unit, r[1] * unit, r[2] * unit, r[12], r[3] * unit]);
  const shoes = model.lods.map((lod) =>
    lod.vertices.filter((v) => v[6] === Part.Leather && v[1] < 0.085).map((v) => [v[0], v[1], v[2], v[7], 0]),
  );
  return [null, ...model.walk.frames].map((frame) => {
    const feet = [new T.Vector3(), new T.Vector3()];
    const weights = [0, 0];
    const bottoms = [voxels, ...shoes].map((sole, k) => {
      let min = Infinity;
      for (const [x, y, z, bone, size] of sole) {
        const i = 12 * bone;
        const low = frame
          ? frame[i + 10] +
            x * frame[i + 1] +
            y * frame[i + 4] +
            z * frame[i + 7] -
            size * 0.5 * (Math.abs(frame[i + 1]) + Math.abs(frame[i + 4]) + Math.abs(frame[i + 7]))
          : y - size * 0.5;
        min = Math.min(min, low);
        if (k === 0) {
          const f = x > 0 ? 1 : 0;
          const px = frame ? frame[i + 9] + x * frame[i] + y * frame[i + 3] + z * frame[i + 6] : x;
          const pz = frame ? frame[i + 11] + x * frame[i + 2] + y * frame[i + 5] + z * frame[i + 8] : z;
          const weight = Math.exp(-low * 24);
          feet[f].addScaledVector(new T.Vector3(px, low, pz), weight);
          weights[f] += weight;
        }
      }
      return min;
    });
    feet.forEach((p, i) => {
      p.divideScalar(weights[i]);
      p.y -= bottoms[0];
    });
    return { feet, bottoms };
  });
}

export function stage(root: HTMLElement, model: Subject) {
  const gl = new T.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
  gl.autoClear = false;
  gl.setClearColor(0, 0);
  root.append(gl.domElement);
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.02, 12);
  const shadowCamera = new T.OrthographicCamera(-0.98, 0.98, 0.98, -0.98, 0.1, 4.1);
  const target = new T.WebGLRenderTarget(512, 512, { depthTexture: new T.DepthTexture(512, 512) });
  const scene = new T.Scene();
  const shapes = model.lods.map(surface);
  const blocks: ReturnType<typeof shell>[] = [];
  const maps = makeMaps(model);
  const poses = jointTable(model);
  const support = footPoses(model);
  const uniforms = {
    gridOffset: { value: maps.offset },
    pages: { value: maps.pages },
    samples: { value: maps.samples },
    palette: { value: maps.palette },
    feet: { value: support[0].feet },
    poses: { value: poses },
    frame: { value: 0 },
    groundY: { value: 0 },
    lift: { value: 0 },
    form: { value: 0 },
    relief: { value: 0 },
    mode: { value: 1 },
    clothEdge: { value: 0.12 },
    hairEdge: { value: 0.27 },
    leatherEdge: { value: 0.35 },
    steps: { value: 5 },
    sun: { value: new T.Vector3() },
    toEye: { value: new T.Vector3() },
    shadeDepth: { value: target.depthTexture },
    sunProject: { value: new T.Matrix4() },
  };
  const base = new T.ShaderMaterial({
    vertexShader: rigGLSL,
    fragmentShader: fragment,
    uniforms,
    side: T.DoubleSide,
  });
  const shadow = new T.ShaderMaterial({
    vertexShader: rigGLSL,
    fragmentShader: 'void main(){gl_FragColor=vec4(1.);}',
    uniforms,
    side: T.DoubleSide,
  });
  const mesh = new T.Mesh(shapes[1], base);
  mesh.frustumCulled = false;
  const floor = new T.Mesh(
    new T.PlaneGeometry(7, 7),
    new T.ShaderMaterial({
      uniforms,
      transparent: true,
      depthWrite: false,
      vertexShader: `varying vec3 point;void main(){point=(modelMatrix*vec4(position,1.)).xyz;gl_Position=projectionMatrix*viewMatrix*vec4(point,1.);}`,
      fragmentShader: `varying vec3 point;${shadowGLSL}
      uniform vec3 feet[2];
      void main(){
        float darkness=1.-visibility(point,.001);
        float contact=0.;
        for(int i=0;i<2;i++){
          vec2 d=(point.xz-feet[i].xz)*vec2(11.,6.);
          contact+=exp(-dot(d,d)-feet[i].y*16.);
        }
        gl_FragColor=vec4(.036,.046,.065,.51*darkness+.45*contact);
      }`,
    }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -0.004;
  scene.add(mesh, floor);

  const originals: T.ShaderMaterial[] = [];
  function block(i: number) {
    if (!blocks[i]) {
      const item = (blocks[i] = shell(model.variants[i], model));
      item.pose(-1);
      const rest = item.attributes.image.data!.slice();
      model.variants[i].forEach((row, j) => {
        rest[j * 12 + 1] = row[1] * unit;
      });
      const original = new T.DataTexture(
        rest,
        item.attributes.image.width,
        item.attributes.image.height,
        T.RGBAFormat,
        T.FloatType,
      );
      original.needsUpdate = true;
      originals[i] = new T.ShaderMaterial({
        vertexShader: blockVertex,
        fragmentShader: fragment,
        uniforms: { ...uniforms, animated: { value: item.attributes }, original: { value: original } },
        defines: i === 0 ? { BLOCK: 1 } : { BLOCK: 1, COARSE: 1 },
      });
    }
    const b = blocks[i];
    b.pose(state.frame);
    mesh.geometry = b.geometry;
    mesh.material = originals[i];
  }
  const state = {
    frame: -1,
    view: 0,
    angle: -27,
    light: 41,
    elevation: 27,
    lift: 0.82,
    form: 1,
    methods: [0, 1, 4],
    lods: [1, 1, 1],
  };
  const focus = new T.Vector3(0, 0.83, 0.02);
  let shadowKey = '';
  function draw() {
    const w = root.clientWidth,
      h = root.clientHeight;
    const width = w / state.methods.length;
    if (gl.domElement.width !== w || gl.domElement.height !== h) gl.setSize(w, h, false);
    const angle = (state.angle * Math.PI) / 180;
    const az = (state.light * Math.PI) / 180,
      el = (state.elevation * Math.PI) / 180;
    uniforms.sun.value.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
    uniforms.frame.value = state.frame + 1;
    const { feet, bottoms } = support[state.frame + 1];
    uniforms.feet.value = feet;
    uniforms.groundY.value = bottoms[2];
    const key = [state.frame, state.light, state.elevation].join();
    if (key !== shadowKey) {
      shadowKey = key;
      shadowCamera.position.copy(focus).addScaledVector(uniforms.sun.value, 2.1);
      shadowCamera.lookAt(focus);
      shadowCamera.updateMatrixWorld();
      uniforms.sunProject.value.multiplyMatrices(shadowCamera.projectionMatrix, shadowCamera.matrixWorldInverse);
      mesh.geometry = shapes[1];
      mesh.material = shadow;
      uniforms.lift.value = 0;
      floor.visible = false;
      gl.setRenderTarget(target);
      gl.clear();
      gl.render(scene, shadowCamera);
      gl.setRenderTarget(null);
    }
    floor.visible = state.view === 1 || state.view === 3;
    const [y, span, spanX] = [
      [1.462, 0.5, 0.41],
      [0.83, 1.86, 1.04],
      [1.235, 0.97, 0.91],
      [1.46, 4.18, 1.06],
      [0.96, 1.05, 0.66],
    ][state.view];
    const vertical = Math.max(span, (spanX * h) / width);
    camera.top = vertical / 2;
    camera.bottom = -camera.top;
    camera.right = (vertical * width) / h / 2;
    camera.left = -camera.right;
    const aim = y + (state.frame >= 0 ? 0.026 : 0);
    camera.position.set(4 * Math.sin(angle), aim + (state.view === 3 ? 0.92 : 0.32), 0.02 + 4 * Math.cos(angle));
    camera.lookAt(0, aim, 0.02);
    camera.updateProjectionMatrix();
    camera.getWorldDirection(uniforms.toEye.value).negate();
    gl.clear();
    state.methods.forEach((method, j) => {
      if (method === 5) block(2);
      else if (method < 2) block(method);
      else {
        mesh.material = base;
        mesh.geometry = shapes[state.lods[j]];
        const lift = method === 4 ? state.lift : 0;
        uniforms.groundY.value = T.MathUtils.lerp(bottoms[1 + state.lods[j]], bottoms[0], Math.min(1, lift));
        uniforms.lift.value = lift;
        uniforms.relief.value = method >= 3 ? 1 : 0;
        uniforms.form.value = state.form;
      }
      gl.setViewport(width * j, 0, width, h);
      gl.render(scene, camera);
    });
  }
  function counts(method: number, lod: number) {
    const geo =
      method === 0
        ? blocks[0].geometry
        : method === 1
          ? blocks[1].geometry
          : method === 5
            ? blocks[2].geometry
            : shapes[lod];
    return { triangles: geo.index!.count / 3, vertices: geo.attributes.position.count };
  }
  return { draw, state, gl, maps, counts };
}
