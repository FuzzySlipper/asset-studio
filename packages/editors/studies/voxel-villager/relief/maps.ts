import { packRelief } from '@asset-studio/parahuman/relief';
import { paintedColors } from '../paint';
import type { Subject } from './bake';

export function makeMaps(model: Subject) {
  const rows = model.variants[0];
  const tableHeight = Math.ceil(rows.length / 256);
  const colors = new Uint8ClampedArray(256 * tableHeight * 8);
  const art = paintedColors(rows, model.landmarks, true);
  const paint = art.image.data as Uint8Array;
  rows.forEach(([, , , , part, r, g, b, , , , ao], i) => {
    const j = i * 8;
    const at = i * 3;
    colors.set(
      [
        0.28 * r * 255 + 0.72 * paint[j + 4],
        0.28 * g * 255 + 0.72 * paint[j + 5],
        0.28 * b * 255 + 0.72 * paint[j + 6],
        ao * 255,
        (model.normals[at] + 1) * 127.5,
        (model.normals[at + 1] + 1) * 127.5,
        (model.normals[at + 2] + 1) * 127.5,
        part,
      ],
      j,
    );
  });
  art.dispose();
  return packRelief(rows, new Uint8Array(colors.buffer));
}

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
