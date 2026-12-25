import * as T from 'three';
import type { Subject, MeshData } from './bake';
import { unit } from '../voxelize';

// Four columns per bone. The first texture row is the static portrait.
// Subsequent rows are poses of the same walk on all levels of detail.
export function jointTable(model: Pick<Subject, 'walk'>) {
  const { frames } = model.walk;
  const count = frames[0].length / 12;
  const data = new Float32Array(count * 16 * (1 + frames.length));
  const identity = new T.Matrix4();
  for (let j = 0; j < count; j++) identity.toArray(data, j * 16);
  frames.forEach((pose, i) => {
    const base = (i + 1) * count * 16;
    for (let j = 0; j < count; j++) {
      for (let col = 0; col < 4; col++)
        for (let row = 0; row < 3; row++) data[base + j * 16 + 4 * col + row] = pose[12 * j + 3 * col + row];
      data[base + j * 16 + 15] = 1;
    }
  });
  const texture = new T.DataTexture(data, count * 4, 1 + frames.length, T.RGBAFormat, T.FloatType);
  texture.needsUpdate = true;
  return texture;
}

export function surface(mesh: MeshData) {
  const geometry = new T.BufferGeometry();
  const pos: number[] = [],
    norm: number[] = [],
    bones: number[] = [],
    weights: number[] = [],
    extra: number[] = [];
  for (const [x, y, z, nx, ny, nz, k, ...bw] of mesh.vertices) {
    pos.push(x, y, z);
    norm.push(nx, ny, nz);
    for (let i = 0; i < 4; i++) {
      bones.push(bw[2 * i] ?? 0);
      weights.push(bw[2 * i + 1] ?? 0);
    }
    extra.push(k, bw[8] ?? 0, bw[9] ?? 0);
  }
  geometry.setIndex(mesh.indices);
  geometry.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
  geometry.setAttribute('normal', new T.Float32BufferAttribute(norm, 3));
  geometry.setAttribute('joints', new T.Uint8BufferAttribute(bones, 4));
  geometry.setAttribute('weights', new T.Float32BufferAttribute(weights, 4));
  geometry.setAttribute('extra', new T.Float32BufferAttribute(extra, 3));
  return geometry;
}

export const skinGLSL = `
uniform highp sampler2D poses;
#ifdef LIVE_LOOK
uniform vec3 stride;
uniform vec2 pivotIds;
uniform mat4 neckPose, headPose;
#else
uniform int frame;
#endif
uniform float lift;
uniform float groundY;
attribute vec4 weights;
attribute vec4 joints;
attribute vec3 extra;
varying vec3 vWorld;
varying vec3 vRest;
varying vec3 vNormal;
varying mat3 vRotation;
varying float stepSize, margin;
const float unit=${unit};

mat4 readPose(float index, int row){
  ivec2 p=ivec2(int(index)*4,row);
  return mat4(texelFetch(poses,p,0),texelFetch(poses,p+ivec2(1,0),0),
    texelFetch(poses,p+ivec2(2,0),0),texelFetch(poses,p+ivec2(3,0),0));
}
mat4 bone(float index){
 #ifdef LIVE_LOOK
  if(index==pivotIds.x)return neckPose;
  if(index==pivotIds.y)return headPose;
  mat4 a=readPose(index,int(stride.x));
  mat4 b=readPose(index,int(stride.y));
  return a+(b-a)*stride.z;
 #else
  return readPose(index,frame);
 #endif
}
mat4 skinPose(){
  mat4 joint=bone(joints.x)*weights.x;
  if(weights.y>0.)joint+=bone(joints.y)*weights.y;
  if(weights.z>0.)joint+=bone(joints.z)*weights.z;
  if(weights.w>0.)joint+=bone(joints.w)*weights.w;
  if(extra.z>0.)joint+=bone(extra.y)*extra.z;
  return joint/joint[3][3];
}`;

export const rigGLSL = `
${skinGLSL}
void main(){
  mat4 joint=skinPose();
  vRotation=mat3(joint);
  vNormal=normal;
  float head=smoothstep(1.32,1.38,position.y);
  float hand=smoothstep(.21,.255,abs(position.x))*smoothstep(.65,.72,position.y);
  stepSize=mix(4.,2.,max(head,hand));
  if(extra.x==1. || extra.x>3.)stepSize=mix(stepSize,1.,head);
  // Keep borders of the open shirt, eye sockets and inside mouth close
  // to the source. Let the hair, sleeves, skirt hem and boots project.
  float apron=1.-smoothstep(.7,.92,position.y);
  float outer=mix(max(apron,hand),1.,head);
  if(extra.x==2. || extra.x==3.)outer=1.;
  if(extra.x>3.)outer=0.;
  margin=lift*stepSize*outer;
  vRest=position+normal*margin*unit;
  vWorld=(joint*vec4(vRest,1.)).xyz;
  vWorld.y-=groundY;
  gl_Position=projectionMatrix*viewMatrix*vec4(vWorld,1.);
}
`;
