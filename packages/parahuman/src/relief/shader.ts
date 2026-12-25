import { faceOrigin, faceSize } from './face';
import { Part } from './surface';

export const lightGLSL = `
uniform vec3 sun;
uniform float mode, clothEdge, hairEdge, leatherEdge, steps;
vec4 lightResponse(vec4 pigment,vec4 field,float daylight,vec3 F,vec3 pos,vec2 response,float bands,bool softSteps){
  vec3 N = field.xyz;
  float occ = field.w;
  float k = pigment.w;
  bool skin = k == ${Part.Skin}.;
  bool hair = k == ${Part.Hair}.;
  bool leather = k == ${Part.Leather}.;
  bool eye = k == ${Part.Eye}.;
  vec3 shape = normalize(N);
  vec3 n = response.x<=0. ? shape : normalize(mix(shape,F,response.x));
  float lit = max((dot(n, sun)+.10)/1.1, 0.);
  if(response.y > 0. && bands > 0.) {
    float x = lit*bands;
    // Roll into the next value over a small part of the band to reduce
    // popping when the sleeve or head turns through a threshold.
    float stepValue = softSteps ? floor(x)+smoothstep(.28,.72,fract(x)) : floor(x+.5);
    lit = mix(lit,stepValue/bands,response.y);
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

// Original voxel and relief comparisons retain their fixed skin treatment.
vec4 litSurface(vec4 pigment,vec4 field,float daylight,vec3 F,vec3 pos){
  float k=pigment.w;
  bool custom=mode>.5 && mode<1.5;
  bool smoothOnly=k==${Part.Skin}. || k==${Part.Eye}. || k==${Part.Mouth}. || mode<.5;
  bool leather=k==${Part.Leather}.;
  bool hair=k==${Part.Hair}.;
  float edge=custom ? (leather ? leatherEdge : hair ? hairEdge : clothEdge)
                    : .58*(leather ? 1. : hair ? .78 : .63);
  vec2 response=smoothOnly ? vec2(0.) : vec2(edge,custom ? .78 : .93);
  return lightResponse(pigment,field,daylight,F,pos,response,custom ? steps : 3.,custom);
}
`;

export const lookupGLSL = `
uniform highp usampler3D pages;
uniform vec3 gridOffset;
uniform highp usampler2D samples;
uniform highp sampler2D palette;

// At a seam in the standing pose a ray can hit a different piece
// first. Keep searching when the two parts can move independently.
#ifdef SEPARATE_SURFACES
flat varying int owner;
int matchOwner(int id){
  if(id<0)return -1;
  int part=int(texelFetch(palette,ivec2(2*(id&255)+1,id>>8),0).a*255.+.5);
  // Hair moves with the head. Keep skin and fabric together to cover
  // the shared edge of a sleeve or collar and the gaps around cuffs.
  return (part==2)==(owner==2)?id:-1;
}
#else
int matchOwner(int id){return id;}
#endif

uvec2 pageAt(ivec3 c) {
  ivec3 p=(c>>2)+ivec3(gridOffset);
  if(any(lessThan(p,ivec3(0)))||any(greaterThanEqual(p,textureSize(pages,0))))return uvec2(0u);
  return texelFetch(pages,p,0).rg;
}
int sampleAt(ivec3 c) {
  int page=int(pageAt(c).r)-1;
  if(page<0) return -1;
  int address=page*64 + (c.x&3)+4*(c.y&3)+16*(c.z&3);
  return matchOwner(int(texelFetch(samples,ivec2(address&1023,address>>10),0).r)-1);
}
int closestSample(vec3 p,vec3 n){
  int id=sampleAt(ivec3(floor(p)));
  if(id>=0) return id;
  for(int i=1;i<=4;i++){
    float d=float(i);
    id=sampleAt(ivec3(floor(p-n*d)));
    if(id>=0) return id;
    id=sampleAt(ivec3(floor(p+n*d)));
    if(id>=0) return id;
  }
  return matchOwner(int(pageAt(ivec3(floor(p))).g)-1);
}

// Walk the grid in the portrait pose, where every painted mark is fixed.
// The camera ray in this local frame moves as the skeleton turns.
int trace(vec3 start,vec3 ray,float limit,out float travel,out vec3 wall){
  ivec3 cell=ivec3(floor(start));
  ivec3 stride=ivec3(sign(ray));
  vec3 delta=1./max(abs(ray),vec3(.00001));
  vec3 next=mix(fract(start),1.-fract(start),step(vec3(0.),ray))*delta;
  travel=0.;
  wall=vec3(0.);
  for(int i=0;i<24;i++){
    int id=sampleAt(cell);
    if(id>=0) return id;
    int k=next.x<next.y ? (next.x<next.z?0:2) : (next.y<next.z?1:2);
    travel=next[k];
    if(travel>limit) break;
    next[k]+=delta[k];
    cell[k]+=stride[k];
    wall=vec3(0.);
    wall[k]=-float(stride[k]);
  }
  return -1;
}
`;

export const envelopeGLSL = `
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
`;

export const traceSurfaceGLSL = `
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
`;

export const portraitGLSL = `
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
`;

export const crunchNormalGLSL = `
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
`;

export const depthGLSL = `
 vec4 clip=projectionMatrix*viewMatrix*vec4(margin<=.2?vWorld:hit,1.);
 gl_FragDepth=.5+.5*clip.z/clip.w+.00012*(1.-dot(normalize(vNormal),base));
`;
