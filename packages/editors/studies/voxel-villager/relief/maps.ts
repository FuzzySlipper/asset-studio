import * as T from 'three';
import { paintedColors } from '../paint';
import type { Subject } from './bake';

// A coarse texel points at a 4³ brick of fine samples. A zero sample is
// empty. One color entry is shared by all samples of a larger paint cell.
export function makeMaps(model: Subject) {
  const rows = model.variants[0];
  // Leave two coarse samples around the tight bounds for ray entry.
  const box = new T.Box3();
  for (const [x, y, z] of rows) box.expandByPoint(new T.Vector3(x, y, z).multiplyScalar(0.25).floor());
  const offset = box.min.clone().addScalar(-2).negate();
  const [w, h, d] = box.getSize(new T.Vector3()).addScalar(5).toArray();
  const cells = new Uint16Array(w * h * d);
  const bricks: number[] = [];
  const near = new Uint16Array(cells.length);
  const cost = new Float32Array(cells.length).fill(Infinity);
  const tableHeight = Math.ceil(rows.length / 256);
  const colors = new Uint8ClampedArray(256 * tableHeight * 8);
  const art = paintedColors(rows, model.landmarks, true);
  const paint = art.image.data as Uint8Array;
  rows.forEach(([x, y, z, size, part, r, g, b, , , , ao], i) => {
    const bx = Math.floor(x / 4) + offset.x,
      by = Math.floor(y / 4) + offset.y,
      bz = Math.floor(z / 4) + offset.z;
    const address = bx + w * (by + h * bz);
    if (!cells[address]) {
      cells[address] = bricks.length / 64 + 1;
      for (let j = 0; j < 64; j++) bricks.push(0);
    }
    const start = (cells[address] - 1) * 64;
    for (let a = -size / 2; a < size / 2; a++)
      for (let b = -size / 2; b < size / 2; b++)
        for (let c = -size / 2; c < size / 2; c++)
          bricks[start + ((x + a) & 3) + 4 * ((y + b) & 3) + 16 * ((z + c) & 3)] = i + 1;
    // Fill a narrow apron for the cheap lookup when a simplified surface
    // strays from its source. Ray hits always use the unpadded occupancy.
    for (let a = -1; a <= 1; a++)
      for (let b = -1; b <= 1; b++)
        for (let c = -1; c <= 1; c++) {
          const q = address + a + w * (b + h * c);
          const d =
            (x - ((bx + a - offset.x) * 4 + 2)) ** 2 +
            (y - ((by + b - offset.y) * 4 + 2)) ** 2 +
            (z - ((bz + c - offset.z) * 4 + 2)) ** 2;
          if (d < cost[q]) {
            near[q] = i + 1;
            cost[q] = d;
          }
        }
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
  const index = new Uint16Array(cells.length * 2);
  for (let j = 0; j < cells.length; j++) {
    index[j * 2] = cells[j];
    index[j * 2 + 1] = near[j];
  }
  const pages = new T.Data3DTexture(index, w, h, d);
  pages.type = T.UnsignedShortType;
  pages.format = T.RGIntegerFormat;
  const ids = new Uint16Array(Math.ceil(bricks.length / 1024) * 1024);
  ids.set(bricks);
  const samples = new T.DataTexture(ids, 1024, ids.length / 1024, T.RedIntegerFormat, T.UnsignedShortType);
  const palette = new T.DataTexture(
    new Uint8Array(colors.buffer),
    512,
    tableHeight,
    T.RGBAFormat,
    T.UnsignedByteType,
  );
  pages.needsUpdate = samples.needsUpdate = palette.needsUpdate = true;
  return { pages, samples, palette, offset };
}

export const lookupGLSL = `
uniform highp usampler3D pages;
uniform vec3 gridOffset;
uniform highp usampler2D samples;
uniform highp sampler2D palette;

uvec2 pageAt(ivec3 c) {
  ivec3 p=(c>>2)+ivec3(gridOffset);
  if(any(lessThan(p,ivec3(0)))||any(greaterThanEqual(p,textureSize(pages,0))))return uvec2(0u);
  return texelFetch(pages,p,0).rg;
}
int sampleAt(ivec3 c) {
  int page=int(pageAt(c).r)-1;
  if(page<0) return -1;
  int address=page*64 + (c.x&3)+4*(c.y&3)+16*(c.z&3);
  return int(texelFetch(samples,ivec2(address&1023,address>>10),0).r)-1;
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
  return int(pageAt(ivec3(floor(p))).g)-1;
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
