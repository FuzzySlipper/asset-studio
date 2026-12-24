import * as T from 'three';
import { EXPRESSION_NAMES, type ExpressionWeights } from '@asset-studio/parahuman';
import { unit, faceOrigin, faceSize, paintExpression, reliefMaps } from '@asset-studio/parahuman/relief';
import { lookupGLSL } from '../relief/maps';
import { shadowGLSL } from '../relief/stage';
import { lightGLSL } from '../light';
import type { Character } from './bake';
import { originalPaint } from './original';

const vertexShader = `
#include <morphtarget_pars_vertex>
uniform vec3 eyes;
uniform float lift;
attribute float part;
varying vec3 vRest,vWorld,vNormal,vBend;
varying float stepSize,margin;
const float unit=${unit};
void main(){
 vec3 transformed=position;
 #include <morphtarget_vertex>
 vec3 objectNormal=normal;
 #include <morphnormal_vertex>
 vNormal=normal;
 vBend=objectNormal-normal;
 float head=smoothstep(eyes.y-.21,eyes.y-.14,position.y);
 float hand=smoothstep(.13*eyes.y,.16*eyes.y,abs(position.x))*smoothstep(.4,.5,position.y/eyes.y);
 stepSize=mix(4.,2.,max(head,hand));
 if(part==1.||part>3.)stepSize=mix(stepSize,1.,head);
 float body=1.-smoothstep(.45,.6,position.y/eyes.y);
 float outer=max(max(body,hand),head);
 if(part==2.||part==3.)outer=1.;
 if(part>3.)outer=0.;
 margin=stepSize*lift*outer;
 vRest=position+normal*margin*unit;
 vWorld=transformed+normal*margin*unit;
 gl_Position=projectionMatrix*viewMatrix*vec4(vWorld,1.);
}`;

const fragmentShader = `
${lookupGLSL}
${lightGLSL}
${shadowGLSL}
const float unit=${unit};
varying vec3 vRest,vWorld,vNormal,vBend;
varying float stepSize,margin;
uniform sampler2D marks;
uniform mat4 toFace,projectionMatrix;
uniform vec3 toEye,skin;
uniform float strength;
uniform bool follow;
uniform vec2 lips;
void main(){
 vec3 source=normalize(vNormal);
 float facing=max(.18,dot(toEye,source));
 float ahead=max(0.,max(2.*stepSize,3.)-margin)/max(.5,facing);
 float distance;vec3 wall;
 vec3 p=vRest/unit;
 int id=trace(p+toEye*ahead,-toEye,ahead+(margin+1.8*stepSize)/facing,distance,wall);
 vec3 hit=vWorld;
 if(id<0){
   if(margin>.2 && dot(toEye,source)<.44)discard;
   id=closestSample(p-margin*source,source);
   if(id<0)discard;
 }else{
   hit+=toEye*(ahead-distance)*unit;
 }
 ivec2 uv=ivec2(2*(id&255),id>>8);
 vec4 rgb=texelFetch(palette,uv,0);
 vec4 info=texelFetch(palette,uv+ivec2(1,0),0);
 vec3 base=normalize(info.xyz*2.-1.);
 float part=floor(info.w*255.+.5);
 vec3 n=normalize(base+.55*vBend);
 if(dot(wall,wall)<.5)wall=n;

 // The volume follows the neutral surface. Read the little moving
 // features in the expressed head frame, before turning to the camera.
 vec3 f=(toFace*vec4(follow?hit:hit-(vWorld-vRest),1.)).xyz;
 if((part==1.||part==4.||part==5.) && f.z>-.8 && abs(f.x)<22.){
    if(part==4.){
      part=1.;
      rgb.rgb=skin*vec3(.91,.83,.82);
      n=normalize(mix(n,vec3(0.,0.,1.),.68));
      rgb.a=max(rgb.a,.83);
    }
    // A ray can reach the dark mouth backing several cells behind
    // the lip. Project the inner paint back to the curved lip plane.
    float dy=abs(f.y+lips.x-1.);
    if(follow && dy<8. && abs(f.x)<12.){
      vec3 view=normalize(mat3(toFace)*toEye);
      float depth=lips.y-.5-.034*f.x*f.x;
      float advance=clamp(depth-f.z,0.,5.)/max(view.z,.4);
      f.xy+=view.xy*advance*smoothstep(.24,.7,view.z)*(1.-smoothstep(5.,8.,dy));
    }
    ivec2 texel=ivec2(floor(vec2(f.x,-f.y)+.5))+ivec2(${faceOrigin.join(',')});
    if(all(greaterThanEqual(texel,ivec2(0)))&&all(lessThan(texel,ivec2(${faceSize})))){
      vec4 mark=texelFetch(marks,texel,0);
      if(mark.a==1.){
        part=4.;
        rgb.rgb=mark.rgb;
        rgb.a=max(rgb.a,.86);
        n=normalize(mix(n,vec3(0.,0.,1.),.78));
      }else{
        rgb.rgb=mix(rgb.rgb,mark.rgb,mark.a*strength);
      }
    }
 }
 gl_FragColor=litSurface(vec4(rgb.rgb,part),vec4(n,rgb.a),visibility(hit,.0042),wall,hit);
 vec4 clip=projectionMatrix*viewMatrix*vec4(margin<=.2?vWorld:hit,1.);
 gl_FragDepth=.5+.5*clip.z/clip.w+.00012*(1.-dot(source,base));
}`;

function geometry({ vertices, indices, morphs }: Character['mesh']) {
  const g = new T.BufferGeometry();
  const attr = (index: number, n: number) =>
    new T.Float32BufferAttribute(
      vertices.flatMap((v) => v.slice(index, index + n)),
      n,
    );
  g.setAttribute('position', attr(0, 3));
  g.setAttribute('normal', attr(3, 3));
  g.setAttribute('part', attr(6, 1));
  g.setIndex(indices);
  // Interpolate the change in the reduced mesh's normals over the
  // original high detail surface normals. Preserve zero delta at rest.
  g.morphTargetsRelative = true;
  g.morphAttributes.position = [];
  g.morphAttributes.normal = [];
  const test = new T.BufferGeometry();
  test.setIndex(g.index);
  const pos = g.attributes.position as T.BufferAttribute;
  test.setAttribute('position', pos);
  test.computeVertexNormals();
  const neutral = test.attributes.normal.clone();
  for (const key of EXPRESSION_NAMES) {
    const move = new T.BufferAttribute(new Float32Array(vertices.length * 3), 3);
    const target = pos.clone();
    const sparse = morphs[key] ?? [];
    for (let i = 0; i < sparse.length; i += 4) {
      const j = sparse[i];
      const x = sparse[i + 1],
        y = sparse[i + 2],
        z = sparse[i + 3];
      move.setXYZ(j, x, y, z);
      target.setXYZ(j, pos.getX(j) + x, pos.getY(j) + y, pos.getZ(j) + z);
    }
    move.name = key;
    g.morphAttributes.position.push(move);
    test.setAttribute('position', target);
    test.computeVertexNormals();
    const bend = test.attributes.normal.clone() as T.BufferAttribute;
    for (let i = 0; i < bend.array.length; i++) bend.array[i] -= neutral.array[i];
    g.morphAttributes.normal.push(bend);
  }
  test.dispose();
  g.computeBoundingBox();
  return g;
}

function actor(model: Character) {
  const { face } = model.field;
  const maps = reliefMaps(model.field);
  const g = geometry(model.mesh);
  const marks = new T.DataTexture(paintExpression(face), faceSize, faceSize);
  marks.needsUpdate = true;
  const shadow = new T.WebGLRenderTarget(512, 512, { depthTexture: new T.DepthTexture(512, 512) });
  const eyes = new T.Vector3().fromArray(face.eyes);
  const uniforms = {
    eyes: { value: eyes },
    skin: { value: new T.Color(face.skin).convertLinearToSRGB() },
    toFace: { value: new T.Matrix4().fromArray(face.toFace) },
    marks: { value: marks },
    gridOffset: { value: maps.offset },
    pages: { value: maps.pages },
    samples: { value: maps.samples },
    palette: { value: maps.palette },
    lips: { value: new T.Vector2(face.seam, face.lipDepth) },
    follow: { value: true },
    strength: { value: 0.8 },
    lift: { value: 0.82 },
    mode: { value: 1 },
    clothEdge: { value: 0.12 },
    hairEdge: { value: 0.27 },
    leatherEdge: { value: 0.35 },
    steps: { value: 5 },
    sun: { value: new T.Vector3() },
    toEye: { value: new T.Vector3() },
    sunProject: { value: new T.Matrix4() },
    shadeDepth: { value: shadow.depthTexture },
  };
  const color = new T.ShaderMaterial({ uniforms, vertexShader, fragmentShader, side: T.DoubleSide });
  const depth = new T.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader: 'void main(){gl_FragColor=vec4(1.);}',
    side: T.DoubleSide,
  });
  const mesh = new T.Mesh(g, color);
  const scene = new T.Scene();
  scene.add(mesh);
  const box = g.boundingBox!;
  const full = box.getCenter(new T.Vector3());
  full.x = 0;
  const height = box.max.y - box.min.y;
  let old = '';
  function expression(values: ExpressionWeights, paint: number) {
    const weights = EXPRESSION_NAMES.map((k) => values[k] ?? 0);
    mesh.morphTargetInfluences!.splice(0, weights.length, ...weights);
    uniforms.follow.value = paint === 2;
    const current = paint === 2 ? weights.join(',') : String(paint);
    if (old !== current) {
      const dst = marks.image.data as Uint8Array<ArrayBuffer>;
      if (paint === 0) originalPaint(face, dst);
      else paintExpression(face, paint === 1 ? {} : values, dst);
      marks.needsUpdate = true;
      old = current;
    }
  }
  return { model, scene, mesh, uniforms, eyes, full, height, depth, color, shadow, expression };
}
export function stage(root: HTMLElement, models: Character[]) {
  const renderer = new T.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.autoClear = false;
  renderer.setClearColor(0, 0);
  root.append(renderer.domElement);
  const actors = models.map(actor);
  const state = {
    ids: models.map((_, i) => i),
    angle: -18,
    light: 42,
    elevation: 27,
    frame: 0,
    strength: 0.84,
    weights: {} as ExpressionWeights,
    paint: 2,
    compare: false,
  };
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.02, 10),
    sunCamera = new T.OrthographicCamera(-1.08, 1.08, 1.08, -1.08, 0.1, 5);
  const target = new T.Vector3();
  function draw() {
    const w = root.clientWidth,
      h = root.clientHeight;
    if (!w || !h) return;
    if (renderer.domElement.width !== w || renderer.domElement.height !== h) renderer.setSize(w, h, false);
    const width = w / state.ids.length;
    const angle = (state.angle * Math.PI) / 180,
      az = (state.light * Math.PI) / 180,
      el = (state.elevation * Math.PI) / 180;
    renderer.clear();
    state.ids.forEach((id, i) => {
      const a = actors[id];
      const u = a.uniforms;
      a.expression(state.weights, state.compare ? i : state.paint);
      u.strength.value = state.strength;
      u.sun.value.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
      sunCamera.position.copy(a.full).addScaledVector(u.sun.value, 2.5);
      sunCamera.lookAt(a.full);
      sunCamera.updateMatrixWorld();
      u.sunProject.value.multiplyMatrices(sunCamera.projectionMatrix, sunCamera.matrixWorldInverse);
      a.mesh.material = a.depth;
      u.lift.value = 0;
      renderer.setRenderTarget(a.shadow);
      renderer.clear();
      renderer.render(a.scene, sunCamera);
      renderer.setRenderTarget(null);
      a.mesh.material = a.color;
      u.lift.value = 0.82;
      target.copy(a.eyes);
      target.z -= 0.054;
      let span = 0.398,
        spanX = 0.328;
      if (state.frame === 1) {
        span = 0.297;
        spanX = 0.242;
        target.y -= 0.021;
      } else if (state.frame === 2) {
        span = 0.91;
        spanX = 0.82;
        target.y -= 0.24;
      } else if (state.frame === 3) {
        span = a.height * 1.09;
        spanX = 0.92;
        target.copy(a.full);
      } else target.y -= 0.03;
      const vertical = Math.max(span, (spanX * h) / width);
      camera.top = vertical / 2;
      camera.bottom = -camera.top;
      camera.right = (vertical * width) / (2 * h);
      camera.left = -camera.right;
      camera.position.set(4 * Math.sin(angle), 0.22, 4 * Math.cos(angle)).add(target);
      camera.lookAt(target);
      camera.updateProjectionMatrix();
      camera.getWorldDirection(u.toEye.value).negate();
      renderer.setViewport(width * i, 0, width, h);
      renderer.render(a.scene, camera);
    });
  }
  return { state, draw };
}
