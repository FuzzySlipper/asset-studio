import * as T from 'three';
import { EXPRESSION_NAMES, type ExpressionWeights } from '@asset-studio/parahuman';
import { unit, faceOrigin, faceSize, paintExpression, reliefMaps } from '@asset-studio/parahuman/relief';
import { lookupGLSL } from '../relief/maps';
import { shadowGLSL } from '../relief/stage';
import { lightGLSL } from '../light';
import type { Character } from './bake';
import { jointTable, skinGLSL, surface } from '../relief/mesh';
import { actionAt, forward, type Look } from './glance';
import { strideRig } from './stride';
import { walkway } from './walkway';
import { originalPaint } from './original';
import { presets, regions, type Lighting } from './lighting';
import { bakePigment, cellPoints, paintGLSL, type StyleView, type PaintSet } from '../styles/paint';

const vertexShader = `
#include <morphtarget_pars_vertex>
uniform vec3 eyes;
uniform vec2 soleLift;
#ifdef FULL
 attribute vec3 texels;
 uniform vec2 gaze;
 uniform float halfEyes;
 varying vec3 vMap;
#endif
#define LIVE_LOOK
${skinGLSL}
varying vec3 vBend,vExpression;
flat varying int owner;
void main(){
 mat4 joint=skinPose();
 vRotation=mat3(joint);
 float part=extra.x;
 owner=int(part);
 vec3 transformed=position;
 #include <morphtarget_vertex>
 vec3 objectNormal=normal;
 #include <morphnormal_vertex>
 #ifdef FULL
 vMap=texels;
 if(texels.z==5. || texels.z==7.) {
   vec3 pivot=eyes+vec3(sign(position.x)*halfEyes*unit,0.,0.);
   vec3 d=position-pivot;
   vec2 c=cos(gaze),s=sin(gaze);
   d.yz=mat2(c.y,-s.y,s.y,c.y)*d.yz;
   d.xz=mat2(c.x,-s.x,s.x,c.x)*d.xz;
   transformed=pivot+d;
 }
 #endif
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
 vExpression=transformed-position;
 vWorld=(joint*vec4(vRest+vExpression,1.)).xyz;
 float liftFoot=position.x>0.?soleLift.x:soleLift.y;
 vWorld.y+=liftFoot*(1.-smoothstep(.14,.44,position.y))-groundY;
 gl_Position=projectionMatrix*viewMatrix*vec4(vWorld,1.);
}`;

const fragmentShader = `
#define SEPARATE_SURFACES
${lookupGLSL}
${lightGLSL}
${shadowGLSL}
const float unit=${unit};
varying vec3 vRest,vWorld,vNormal,vBend,vExpression;
varying mat3 vRotation;
varying float stepSize,margin;
uniform sampler2D marks;
uniform mat4 toFace,projectionMatrix;
uniform vec3 toEye,skin;
uniform float strength;
uniform bool follow;
uniform vec2 lips;
uniform vec3 faceLight,skinLight,clothLight,hairLight,leatherLight;
uniform float protection,tint,skinSteps;
uniform sampler2D rawColor;
uniform sampler2D styledCells;
#ifdef PAINT_STUDY
 ${paintGLSL}
#endif
void main(){
 #ifdef FULL
 vec3 hit=vWorld;
 vec3 base=normalize(vNormal);
 vec3 n=normalize(base+vBend);
 vec3 wall=n;
 float part=float(owner),ink=0.;
 vec3 pigment=surfacePaint(vRest,base,originalColor(vRest),part,0.);
 if(art>.5){
   vec2 e=(toFace*vec4(vRest,1.)).xy;
   e.x=abs(e.x)-halfEyes;
   float lid=1.72-.10*e.x*e.x;
   if(part==4.){
    pigment*=1.-paintMix*.42*smoothstep(-.36,1.4,e.y);
    if(vMap.z==5.||vMap.z==7.){
      float d=length(e-vec2(sign(vRest.x)*.62,.64));
      pigment=mix(pigment,vec3(1.,.98,.91),paintMix*(1.-smoothstep(.21,.45,d)));
    }
   }
   if(part==1. && vRest.z>eyes.z+.004 && abs(e.x)<4.5){
    pigment=mix(pigment,vec3(.15,.051,.033),paintMix*.80*(1.-smoothstep(.1,.56,abs(e.y-lid)))*(1.-smoothstep(3.,4.5,abs(e.x))));
   }
 }
 vec4 rgb=vec4(pigment,1.);
 #else
 vec3 source=normalize(vNormal);
 // Return the camera ray to the original lattice. Only the final
 // hit and the lighting normals move into world space.
 vec3 viewRay=isOrthographic?toEye:normalize(cameraPosition-vWorld);
 vec3 ray=normalize(transpose(vRotation)*viewRay);
 float facing=max(.18,dot(ray,source));
 float ahead=max(0.,max(2.*stepSize,3.)-margin)/max(.5,facing);
 float distance;vec3 wall;
 vec3 p=vRest/unit;
 int id=trace(p+ray*ahead,-ray,ahead+(margin+1.8*stepSize)/facing,distance,wall);
 vec3 hit=vWorld,local=vRest;
 if(id<0){
   if(margin>.2 && dot(ray,source)<.44)discard;
   id=closestSample(p-margin*source,source);
   if(id<0)discard;
 }else{
   local+=ray*(ahead-distance)*unit;
   hit+=viewRay*(ahead-distance)*unit;
 }
 ivec2 uv=ivec2(2*(id&255),id>>8);
 vec4 rgb=texelFetch(palette,uv,0);
 vec4 info=texelFetch(palette,uv+ivec2(1,0),0);
 vec3 base=normalize(info.xyz*2.-1.);
 float part=floor(info.w*255.+.5);
 vec3 n=normalize(base+.55*vBend);
 #ifdef PAINT_STUDY
   ivec2 index=ivec2(id&255,id>>8);
   vec3 raw=texelFetch(rawColor,index,0).rgb;
   vec3 pigment=texelFetch(styledCells,index,0).rgb;
   rgb.rgb=clamp(mix(raw,pigment,paintMix)+(rgb.rgb-raw)*tint,0.,1.);
 #endif
 if(dot(wall,wall)<.5)wall=n;

 // The volume follows the neutral surface. Read the little moving
 // features in the expressed head frame, before turning to the camera.
 vec3 f=(toFace*vec4(follow?local+vExpression:local,1.)).xyz;
 float ink=0.;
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
      vec3 view=normalize(mat3(toFace)*ray);
      float depth=lips.y-.5-.034*f.x*f.x;
      float advance=clamp(depth-f.z,0.,5.)/max(view.z,.4);
      f.xy+=view.xy*advance*smoothstep(.24,.7,view.z)*(1.-smoothstep(5.,8.,dy));
    }
    ivec2 texel=ivec2(floor(vec2(f.x,-f.y)+.5))+ivec2(${faceOrigin.join(',')});
    if(all(greaterThanEqual(texel,ivec2(0)))&&all(lessThan(texel,ivec2(${faceSize})))){
      vec4 mark=texelFetch(marks,texel,0);
      ink=mark.a*smoothstep(0.,.3,strength);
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

 #endif
 wall=normalize(vRotation*wall);
 // Ease the jaw into the neck. The iris, eye glint and mouth interior
 // keep their original lighting even when the skin is heavily faceted.
 vec3 response=vec3(0.);
 float bands=steps;
 #ifndef FULL
 if(part==1.){
   bands=skinSteps;
   float faceMix=smoothstep(-lips.x-15.,-lips.x-6.,f.y);
   response=mix(skinLight,faceLight,faceMix);
   response*=1.-protection*ink;
 }else if(part==0.||part==2.||part==3.){
   response=part==0.?clothLight:(part==2.?hairLight:leatherLight);
   #ifndef PAINT_STUDY
   if(tint<1.)rgb.rgb=mix(texelFetch(rawColor,ivec2(id&255,id>>8),0).rgb,rgb.rgb,tint);
   #endif
 }
 // Snap the source direction before morphs and skinning. Neighboring
 // cells can share a plane without bands crawling as the head moves.
 if(response.z>0.){
   vec3 plane=normalize(floor(base*2.+.5));
   n=normalize(n+(plane-base)*response.z);
 }
 #endif
 n=normalize(vRotation*n);
 #ifdef PAINT_STUDY
 #ifdef FULL
 if(art==1.&&part<4.){bands=3.;response.y=.96*paintMix;}
 #endif
 #endif
 gl_FragColor=lightResponse(vec4(rgb.rgb,part),vec4(n,rgb.a),visibility(hit,.0042),wall,hit,response.xy,bands,true);
 #ifdef COLORED_INK
 if(part<4.) {
   float contour=1.-smoothstep(.055,.29,abs(dot(n,viewRay)));
   gl_FragColor.rgb=mix(gl_FragColor.rgb,rgb.rgb,.27);
   gl_FragColor.rgb=mix(gl_FragColor.rgb,vec3(.136,.072,.12),.91*contour);
 }
 #endif
 #ifdef PAINT_STUDY
 if(art>0. && part<4.){
   float paper=art==3.? .34 : art==5.? .46 : art==4.? .28 : art==2.? .20 : .12;
   gl_FragColor.rgb=mix(gl_FragColor.rgb,rgb.rgb,paper*paintMix);
   if(art==1.||art==3.){
     float edge=1.-smoothstep(.04,.28,abs(dot(n,toEye)));
     gl_FragColor.rgb=mix(gl_FragColor.rgb,vec3(.12,.062,.077),edge*.85*paintMix);
   }
 }
 #endif
 vec4 clip=projectionMatrix*viewMatrix*vec4(margin<=.2?vWorld:hit,1.);
 gl_FragDepth=.5+.5*clip.z/clip.w+.00012*(1.-dot(normalize(vNormal),base));
}`;

function geometry(data: Character['mesh']) {
  const { vertices, morphs } = data;
  const g = surface(data);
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

export function actor(renderer: T.WebGLRenderer, model: Character, paint?: PaintSet) {
  const { face } = model.field;
  const maps = reliefMaps(model.field);
  const g = geometry(model.mesh);
  // Keep the unaccented pigment for a continuous comparison with the
  // highlights and shadows in the baked palette.
  const raw = new Uint8ClampedArray(maps.palette.image.height * 256 * 4);
  model.field.rows.forEach((row, i) => raw.set(row.slice(5, 8), i * 4));
  const rawColor = new T.DataTexture(new Uint8Array(raw.buffer), 256, maps.palette.image.height);
  rawColor.needsUpdate = true;
  const marks = new T.DataTexture(paintExpression(face), faceSize, faceSize);
  marks.needsUpdate = true;
  const shadow = new T.WebGLRenderTarget(512, 512, { depthTexture: new T.DepthTexture(512, 512) });
  const eyes = new T.Vector3().fromArray(face.eyes);
  const sample = strideRig(model);
  const rest = sample(null, forward);
  const uniforms = {
    poses: { value: jointTable(model) },
    stride: { value: rest.frames },
    pivotIds: { value: new T.Vector2(model.neck.id, model.head.id) },
    headPose: { value: rest.head },
    neckPose: { value: rest.neck },
    soleLift: { value: rest.lift },
    groundY: { value: 0 },
    feet: { value: rest.feet },
    road: { value: 0 },
    tile: { value: rest.travel / 3 },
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
    rawColor: { value: rawColor },
    faceLight: { value: new T.Vector3() },
    skinLight: { value: new T.Vector3() },
    clothLight: { value: new T.Vector3() },
    hairLight: { value: new T.Vector3() },
    leatherLight: { value: new T.Vector3() },
    skinSteps: { value: 5 },
    protection: { value: 0 },
    tint: { value: 1 },
    steps: { value: 5 },
    sun: { value: new T.Vector3() },
    toEye: { value: new T.Vector3() },
    sunProject: { value: new T.Matrix4() },
    shadeDepth: { value: shadow.depthTexture },
  };
  const artUniforms =
    paint && model.raw
      ? {
          cellPoints: { value: cellPoints(model.field.rows) },
          styledCells: { value: rawColor as T.Texture },
          atlas: { value: paint.atlas },
          plate: { value: paint.plates[0] },
          art: { value: 0 },
          paintMix: { value: 1 },
          halfEyes: { value: face.eyeX },
          gaze: { value: new T.Vector2() },
        }
      : undefined;
  const material = new T.ShaderMaterial({
    uniforms: { ...uniforms, ...artUniforms },
    defines: paint ? { PAINT_STUDY: 1 } : {},
    vertexShader,
    fragmentShader,
    side: T.DoubleSide,
  });
  const ordinary = paint && model.raw ? geometry(model.raw) : undefined;
  if (ordinary && paint) ordinary.setAttribute('texels', new T.Float32BufferAttribute(paint.coords, 3));
  const source = ordinary
    ? new T.ShaderMaterial({
        uniforms: material.uniforms,
        defines: { PAINT_STUDY: 1, FULL: 1 },
        vertexShader,
        fragmentShader,
        side: T.DoubleSide,
      })
    : undefined;
  const depth = new T.ShaderMaterial({
    uniforms,
    vertexShader,
    fragmentShader: 'void main(){gl_FragColor=vec4(1.);}',
    side: T.DoubleSide,
  });
  const mesh = new T.Mesh(g, material);
  const stored = new Map<number, T.WebGLRenderTarget>();
  function pigment(style: number) {
    if (!paint || !artUniforms || style === 0) return;
    let baked = stored.get(style);
    if (!baked) {
      baked = bakePigment(
        renderer,
        {
          ...material.uniforms,
          plate: { value: paint.plates[Math.max(0, style - 2)] },
          art: { value: style },
          paintMix: { value: 1 },
        },
        maps.palette.image.height,
      );
      stored.set(style, baked);
    }
    return baked;
  }
  function bake(style: number, mix: number) {
    const t = pigment(style);
    if (!t) return model.field;
    const rgba = new Uint8Array(t.width * t.height * 4);
    renderer.readRenderTargetPixels(t, 0, 0, t.width, t.height, rgba);
    const rows = model.field.rows.map((row, i) => {
      const copy = row.slice();
      for (let j = 0; j < 3; j++)
        copy[5 + j] = Math.round(T.MathUtils.lerp(row[5 + j], rgba[4 * i + j], mix));
      return copy;
    });
    return { face: model.field.face, rows };
  }
  function surfaceView(view: StyleView | undefined, look: Look) {
    if (paint && artUniforms && view) {
      artUniforms.styledCells.value = view.raw ? rawColor : (pigment(view.style)?.texture ?? rawColor);
      artUniforms.plate.value = paint.plates[Math.max(0, view.style - 2)];
      artUniforms.art.value = view.style;
      artUniforms.paintMix.value = view.mix;
      artUniforms.gaze.value.set(look.yawDeg, look.pitchDeg).multiplyScalar(Math.PI / 180);
    }
    mesh.geometry = view?.raw && ordinary ? ordinary : g;
    mesh.material = view?.raw && source ? source : material;
    mesh.material.uniformsNeedUpdate = true;
  }
  const scene = new T.Scene();
  const floor = walkway(uniforms);
  scene.add(mesh, floor);
  const box = g.boundingBox!;
  const full = box.getCenter(new T.Vector3());
  full.x = 0;
  const height = box.max.y - box.min.y;
  function lighting(look: Lighting) {
    for (const region of regions) {
      const { facets, banding, planes } = look[region];
      uniforms[`${region}Light`].value.set(facets / 100, banding / 100, planes / 100);
    }
    uniforms.skinSteps.value = look.skinSteps;
    uniforms.steps.value = look.outfitSteps;
    uniforms.protection.value = look.protection / 100;
    uniforms.tint.value = look.tint / 100;
  }
  let old = '';
  function expression(
    values: ExpressionWeights,
    paint: number,
    look: Look,
    cheeks: 'blush' | 'contour' = 'blush',
  ) {
    const weights = EXPRESSION_NAMES.map((k) => values[k] ?? 0);
    mesh.morphTargetInfluences!.splice(0, weights.length, ...weights);
    uniforms.follow.value = paint === 2;
    const current = paint === 2 ? [...weights, look.yawDeg, look.pitchDeg, cheeks].join(',') : String(paint);
    if (old !== current) {
      const dst = marks.image.data as Uint8Array<ArrayBuffer>;
      if (paint === 0) originalPaint(face, dst);
      else paintExpression(face, paint === 1 ? {} : values, dst, paint === 2 ? look : undefined, cheeks);
      marks.needsUpdate = true;
      old = current;
    }
  }
  return {
    lighting,
    sample,
    floor,
    model,
    scene,
    mesh,
    uniforms,
    eyes,
    full,
    height,
    depth,
    surfaceView,
    bake,
    shadow,
    expression,
  };
}
export function stage(root: HTMLElement, models: Character[], paints?: PaintSet[]) {
  const renderer = new T.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.autoClear = false;
  renderer.setClearColor(0, 0);
  root.append(renderer.domElement);
  const actors = models.map((m, i) => actor(renderer, m, paints?.[i]));
  const state = {
    lighting: [presets.Original],
    views: [] as StyleView[],
    ids: models.map((_, i) => i),
    angle: -12,
    light: 42,
    elevation: 27,
    frame: 3,
    pair: false,
    strength: 0.84,
    weights: {} as ExpressionWeights,
    paint: 2,
    compare: false,
    time: 0,
    walking: true,
    glancing: true,
    acting: true,
    unison: false,
    look: { ...forward },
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
      a.lighting(state.lighting[i] ?? state.lighting[0]);
      const u = a.uniforms;
      const cameraView = state.pair ? (i === 0 ? 3 : 0) : state.frame;
      const action = actionAt(state.time, state.unison ? 0 : id);
      const look = state.glancing ? action.look : state.look;
      const pose = a.sample(state.walking ? action.stride : null, look);
      a.expression(state.acting ? action.expression : state.weights, state.compare ? i : state.paint, look);
      u.groundY.value = pose.floor;
      u.road.value = state.walking ? pose.travel * action.stride : 0;
      u.strength.value = state.strength;
      u.sun.value.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
      sunCamera.position.copy(a.full).addScaledVector(u.sun.value, 2.5);
      sunCamera.lookAt(a.full);
      sunCamera.updateMatrixWorld();
      u.sunProject.value.multiplyMatrices(sunCamera.projectionMatrix, sunCamera.matrixWorldInverse);
      // The paired cameras and paint transfer panels share the pose
      // and shadow for this frame.
      const view = state.views[i];
      if (!i || id !== state.ids[i - 1] || view?.raw !== state.views[i - 1]?.raw) {
        a.surfaceView(view, look);
        a.floor.visible = false;
        a.mesh.material = a.depth;
        u.lift.value = 0;
        renderer.setRenderTarget(a.shadow);
        renderer.clear();
        renderer.render(a.scene, sunCamera);
        renderer.setRenderTarget(null);
      }
      a.floor.visible = cameraView === 3;
      a.surfaceView(view, look);
      u.lift.value = view?.raw ? 0 : 0.82;
      target.copy(a.eyes);
      target.z -= 0.054;
      // Follow most of the stride in the portrait crops, leaving a
      // little of the vertical rhythm and lateral weight transfer.
      if (cameraView !== 3) {
        const tracked = target.clone().applyMatrix4(pose.head);
        tracked.y -= pose.floor;
        target.lerp(tracked, cameraView === 2 ? 0.32 : cameraView === 1 ? 0.94 : 0.78);
      }
      let span = 0.398,
        spanX = 0.328;
      if (cameraView === 1) {
        span = 0.297;
        spanX = 0.242;
        target.y -= 0.021;
      } else if (cameraView === 2) {
        span = 1.02;
        spanX = 0.82;
        target.y -= 0.29;
      } else if (cameraView === 3) {
        span = a.height * 1.16;
        spanX = 0.92;
        target.copy(a.full);
        target.y -= 0.04;
      } else target.y -= 0.03;
      const vertical = Math.max(span, (spanX * h) / width);
      camera.top = vertical / 2;
      camera.bottom = -camera.top;
      camera.right = (vertical * width) / (2 * h);
      camera.left = -camera.right;
      camera.position
        .set(4 * Math.sin(angle), cameraView === 3 ? 0.68 : 0.22, 4 * Math.cos(angle))
        .add(target);
      camera.lookAt(target);
      camera.updateProjectionMatrix();
      camera.getWorldDirection(u.toEye.value).negate();
      renderer.setViewport(width * i, 0, width, h);
      renderer.render(a.scene, camera);
    });
  }
  function bake(id: number, view?: StyleView) {
    return actors[id].bake(view?.style ?? 0, view?.mix ?? 1);
  }
  return { state, draw, bake };
}
