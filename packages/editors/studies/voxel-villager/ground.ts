import * as T from 'three';
import { unit } from './voxelize';
import type { Visibility } from './visibility';

// Only the shadow is drawn. The optional backdrop stays fixed as the
// orthographic camera turns around the upright figure.
export function ground() {
  const depth = new T.DataTexture(null, 512, 512, T.RedFormat, T.FloatType);
  const uniforms = {
    heights: { value: depth },
    right: { value: new T.Vector3() },
    up: { value: new T.Vector3() },
    feet: { value: [new T.Vector3(), new T.Vector3()] },
    direction: { value: new T.Vector3() },
    origin: { value: new T.Vector3() },
  };
  const material = new T.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    vertexShader: `
      varying vec3 p;
      void main() {
        p = (modelMatrix*vec4(position,1.)).xyz;
        gl_Position = projectionMatrix*viewMatrix*vec4(p,1.);
      }`,
    fragmentShader: `
      varying vec3 p;
      uniform sampler2D heights;
      uniform vec3 right, up, direction, origin;
      uniform vec3 feet[2];
      void main() {
        vec3 q = p / ${unit} - origin;
        vec2 uv = (vec2(dot(right,q),dot(up,q)) + 256.5) / 512.;
        float shadow = 0.;
        if(all(lessThan(abs(uv-.5),vec2(.49)))) {
          float reference = dot(q,direction);
          for (int y=-1;y<=1;y++) for (int x=-1;x<=1;x++) {
            float d = texture2D(heights,uv+vec2(float(x),float(y))*(2./512.)).r;
            shadow += smoothstep(-1.,3.,d-reference);
          }
        }
        float contact=0.;
        for(int i=0;i<2;i++){
          vec2 f=(p.xz-feet[i].xz)*vec2(10.,6.);
          contact+=exp(-dot(f,f)-feet[i].y*14.);
        }
        gl_FragColor = vec4(.036,.046,.065,.49*shadow/9.+.47*contact);
      }`,
  });
  const plane = new T.Mesh(new T.PlaneGeometry(8, 8), material);
  plane.rotation.x = -Math.PI / 2;
  plane.position.y = -0.004;
  function update(vis: Visibility, sun: T.Vector3, feet: T.Vector3[]) {
    uniforms.feet.value = feet;
    depth.image.data = vis.depth;
    depth.needsUpdate = true;
    uniforms.right.value.copy(vis.u);
    uniforms.up.value.copy(vis.v);
    uniforms.direction.value.copy(sun);
    uniforms.origin.value.copy(vis.center);
  }
  return { plane, update };
}
