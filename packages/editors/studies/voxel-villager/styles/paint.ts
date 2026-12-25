import * as T from 'three';
import type { Subject } from './bake';
import { unit } from '@asset-studio/parahuman/relief';

export const styles = ['Original', 'Cel', 'Oil', 'Pen & ink', 'Expressionist', 'Watercolor'] as const;
export type StyleView = { style: number; raw: boolean; mix: number };
export interface PaintSet {
  atlas: T.Texture;
  plates: T.Texture[];
  coords: number[];
}

async function texture(url: string) {
  const map = await new T.TextureLoader().loadAsync(url);
  map.flipY = false;
  return map;
}
export async function loadSurfaces(models: Subject[], images: string[]): Promise<PaintSet[]> {
  const plates = await Promise.all(images.map(texture));
  return Promise.all(models.map(async (m) => ({ atlas: await texture(m.atlas), plates, coords: m.texels })));
}

// Use the center of the rest cell for relief materials. A sliver of a
// side and its front must receive the same pigment as the character moves.
export function cellPoints(rows: number[][]) {
  const height = Math.ceil(rows.length / 256);
  const points = new Float32Array(256 * height * 4);
  rows.forEach(([x, y, z, size], i) => points.set([x * unit, y * unit, z * unit, size * unit], 4 * i));
  const result = new T.DataTexture(points, 256, height, T.RGBAFormat, T.FloatType);
  result.needsUpdate = true;
  return result;
}

export const paintGLSL = `
uniform sampler2D atlas,plate,cellPoints;
uniform float art,paintMix;
uniform vec3 eyes;
uniform float halfEyes;
#ifdef FULL
varying vec3 vMap;

// The original cloth treatment was applied after sampling in the first
// study. Apply it here to the actual garment UVs for the same waistcoat.
vec3 originalColor(vec3 p){
 vec3 c=texture2D(atlas,vMap.xy/2048.).rgb;
 if(abs(vMap.z-3.)<.1){
   if(abs(p.x)>.1275&&abs(p.x)<.206&&p.y>1.02375&&p.y<1.18125&&c.r>c.g&&c.g>c.b*.93)
     c=c.r*vec3(.2,.54,.61);
   else if(c.r>c.g*1.45&&c.b>c.g*.79)
     c=vec3(c.g*.7+c.b*.23,c.r*.83+c.g*.23,c.r*.91+c.b*.25);
 }
 return c;
}

#endif
float gray(vec3 c){return dot(c,vec3(.30,.57,.13));}
vec3 washSample(vec2 uv,float lod){
 vec2 at=uv/vec2(1536.,1024.);
 vec3 c=textureLod(plate,at,lod).rgb;
 if(lod>.0){
   // Recover strokes that span only one or two of the larger cells.
   vec3 wide=textureLod(plate,at,lod+1.45).rgb;
   c=clamp(c+(c-wide)*(art==3.?.9:.52),0.,1.);
 }
 return c;
}
float chroma(vec3 c){return max(max(c.r,c.g),c.b)-min(min(c.r,c.g),c.b);}

// A clean flat-color control. Group colors by the original material
// and retain the seam, lacing, hair locks and the skin's fine markings.
vec3 cel(vec3 color,float k,vec3 p){
 float v=gray(color);
 vec3 c=color;
 if(k==1.)c=mix(vec3(.95,.646,.425),color,.45);
 if(k==2.)c=v<.23?vec3(.24,.066,.09):v<.43?vec3(.62,.154,.083):vec3(.96,.41,.135);
 if(k==3.)c=v<.22?vec3(.19,.092,.11):v<.48?vec3(.42,.19,.117):vec3(.92,.65,.35);
 if(k==0.){
   if(color.b>color.r)c=v<.18?vec3(.03,.165,.235):v<.39?vec3(.04,.355,.40):vec3(.21,.65,.61);
   else if(p.y>.965)c=v<.37?vec3(.29,.125,.09):v<.70?vec3(.94,.60,.22):vec3(1.,.925,.76);
   else c=v<.28?vec3(.6,.224,.08):v<.53?vec3(.901,.474,.09):vec3(.99,.70,.21);
 }
 return c;
}

// Front and nearly lateral portrait cameras plus the full length paint.
// All locations refer to the original standing pose, never to screen UVs.
vec3 surfacePaint(vec3 p,vec3 normal,vec3 original,float k,float pitch){
 if(art<.5 || k>=4.)return original;
 if(art<1.5)return mix(original,cel(original,k,p),paintMix);
 const float scale=1024./.588;
 vec2 front=vec2(272.,512.)+vec2(p.x,1.395-p.y)*scale;
 vec2 side=vec2(792.,front.y)+vec2(.156434*abs(p.x)-.987688*(p.z-.024),0.)*scale;
 vec2 body=vec2(1288.,512.)+vec2(p.x,.83-p.y)*(1024./1.775);
 float lod=log2(max(1.,pitch*scale*(art==3.?.32:.46)));
 float bodyLod=log2(max(1.,pitch*577.*.42));
 vec3 c=original;
 float amount=.92;
 if(k==2.){
   float back=1.-smoothstep(.012,.084,p.z);
   vec2 aUV=vec2(272.,288.)+(front-vec2(272.,288.))*vec2(.975,.97);
   vec2 bUV=vec2(814.,294.)+(side-vec2(814.,294.))*vec2(.955,.98);
   float fringe=smoothstep(182.,222.,aUV.y)*(1.-smoothstep(305.,384.,aUV.y));
   aUV.x+=sign(p.x)*fringe*13.*(1.-smoothstep(96.,168.,abs(aUV.x-272.)));
   aUV.y+=fringe*14.*(.12-p.z)*9.;
   // Keep the paint that wraps the bun away from the gray margins.
   bUV.x=mix(bUV.x,956.+p.x*440.,1.-smoothstep(-.115,-.064,p.z));
   vec3 a=washSample(aUV,lod),b=washSample(bUV,lod);
   float t=max(back,smoothstep(.063,.117,abs(p.x))*.95);
   c=mix(a,b,t);
   // Where a thin loose curl is foreshortened sample a lock beside
   // the braid. The front sheet would expose the neck underneath it.
   float curl=smoothstep(346.,449.,front.y)*smoothstep(.035,.087,p.z);
   c=mix(c,washSample(vec2(808.+(abs(p.x)-.076)*490.,213.+(front.y-366.)*.53),lod),curl);
   // The curls and the underside of the bun can cover skin or gray
   // background in both paintings. Preserve the sculpted hair there.
   float valid=smoothstep(.06,.21,chroma(c))*(1.-smoothstep(.61,.89,c.g));
   amount=mix(.12,.95,valid);
 }else if(k==1. && p.y>1.075 && abs(p.x)<.166){
   vec3 f=(toFace*vec4(p,1.)).xyz;
   vec2 face=vec2(272.+58.5*f.x/halfEyes,294.-f.y*117./lips.x);
   // Compress the shoulder paint into the exposed area inside the
   // neckline. The profile's hanging curl belongs only on the hair mesh.
   float head=smoothstep(1.334,1.433,p.y);
   float neck=smoothstep(1.23,1.354,p.y);
   vec2 chest=vec2(272.+p.x*mix(824.,1220.,neck),655.+(front.y-670.)*.63);
   vec2 flank=vec2(641.+(side.x-665.)*.44,360.+(side.y-363.)*.65);
   face.x-=sign(p.x)*max(0.,abs(face.x-272.)-68.)*.28;
   float lateral=max(smoothstep(.046,.085,abs(p.x)),1.-smoothstep(.035,.102,p.z));
   vec3 a=washSample(face,lod),b=washSample(flank,lod);
   c=mix(washSample(chest,lod),mix(a,b,lateral),head);
   // Do not stamp an iris onto a closing lid. Keep the animated eye,
   // lash line and mouth opening independent of the painted cheeks.
   float lid=length(vec2((abs(f.x)-halfEyes)/5.4,f.y/2.25));
   float lip=length(vec2(f.x/8.8,(f.y+lips.x)/2.7));
   float center=smoothstep(-2.,2.,f.z);
   float valid=mix(1.,smoothstep(.78,1.16,lid),center);
   valid*=mix(1.,.52+.48*smoothstep(.0,1.12,lip),center);
   valid*=mix(1.,smoothstep(-.04,.032,p.z),head);
   valid*=1.-smoothstep(.134,.166,abs(p.x));
   valid*=smoothstep(.02,.1,abs(c.r-c.g)+abs(c.r-c.b));
   valid*=smoothstep(.014,.12,chroma(c));
   if(art!=4.)valid*=mix(1.,smoothstep(.12,.31,c.g+.25*c.b)*smoothstep(.04,.22,c.r-c.b),smoothstep(.056,.112,abs(p.x)));
   amount=.98*valid;
   if(art==3. && pitch>0.){
     float shade=smoothstep(7.,18.,abs(f.x))*(1.-smoothstep(16.,30.,abs(f.x))) * head;
     float hatch=1.-smoothstep(.08,.26,abs(fract((f.y-.73*f.x+.4*sin(f.x*.66))*.32)-.5));
     c=mix(c,vec3(.215,.069,.038),.43*shade*hatch);
   }
 }else{
   // Wrap the skirt folds around the back. Mirror a band of cloth on
   // the rear of the bodice to keep the laces confined to its front.
   if(k==0.&&p.y>.93&&p.z<.05&&abs(p.x)<.14){
     body.x=1288.+sign(p.x)*(.046+.68*abs(p.x))*577.;
     body.y=368.+(body.y-339.)*.47;
   }
   if(k==1.){
     float upper=smoothstep(1.02,1.18,p.y);
     body.y+=upper*26.;
     body.x=mix(body.x,1288.+sign(p.x)*(122.+(abs(p.x)-.206)*350.),upper);
   }
   c=washSample(body,bodyLod);
   float valid=smoothstep(.028,.135,chroma(c));
   if(k==0. && p.y>.96){
     float linen=smoothstep(.5,.83,gray(original));
     float teal=smoothstep(.0,.14,original.b-original.r);
     valid*=mix(1.,smoothstep(-.06,.1,c.b-c.r),teal);
     valid*=mix(1.,smoothstep(.36,.76,gray(c)),linen);
   }
   if(k==1. && art!=4.)valid*=smoothstep(.24,.52,c.g);
   if(k==0. && p.y>1.12 && gray(original)>.56){
    // Wrapped sleeve folds from the near side.
    vec2 sleeve=vec2(884.+(side.x-834.)*.4,758.+(side.y-750.)*.57);
    vec3 linen=washSample(sleeve,lod);
    if(gray(linen)>.45)c=mix(c,linen,smoothstep(.03,.16,abs(normal.x))*.7);
   }
   amount=.92*valid;
 }
 return mix(original,c,paintMix*amount);
}
`;

// One small unlit bake per material and body. The art is sampled at the
// actual pitch of each cell. Animation and all three lighting controls
// can then reuse the resulting pigments without reprojecting the sheets.
export function bakePigment(renderer: T.WebGLRenderer, uniforms: Record<string, T.IUniform>, height: number) {
  const target = new T.WebGLRenderTarget(256, height, {
    depthBuffer: false,
    magFilter: T.NearestFilter,
    minFilter: T.NearestFilter,
  });
  const quad = new T.Mesh(
    new T.PlaneGeometry(2, 2),
    new T.ShaderMaterial({
      uniforms,
      vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}',
      fragmentShader: `
     uniform sampler2D rawColor,palette;
     uniform mat4 toFace;
     uniform vec2 lips;
     ${paintGLSL}
     void main(){
       ivec2 a=ivec2(gl_FragCoord.xy);
       vec4 point=texelFetch(cellPoints,a,0);
       vec3 raw=texelFetch(rawColor,a,0).rgb;
       vec4 info=texelFetch(palette,ivec2(2*a.x+1,a.y),0);
       vec3 pigment=surfacePaint(point.xyz,info.xyz*2.-1.,raw,floor(info.w*255.+.5),point.w);
       gl_FragColor=vec4(pigment,1.);
     }`,
    }),
  );
  const before = renderer.getRenderTarget();
  renderer.setRenderTarget(target);
  renderer.render(quad, new T.Camera());
  renderer.setRenderTarget(before);
  quad.geometry.dispose();
  quad.material.dispose();
  return target;
}
