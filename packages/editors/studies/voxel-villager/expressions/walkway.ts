import * as T from 'three';
import { shadowGLSL } from '../relief/stage';

// A moving floor makes incidental sliding easy to see in the profile
// shot. Three rows per stride, so the joints match on the loop.
export function walkway(uniforms: Record<string, T.IUniform>) {
  const floor = new T.Mesh(
    new T.PlaneGeometry(14, 14),
    new T.ShaderMaterial({
      uniforms,
      transparent: true,
      depthWrite: false,
      vertexShader: `varying vec3 point;
   void main(){
    point=(modelMatrix*vec4(position,1.)).xyz;
    gl_Position=projectionMatrix*viewMatrix*vec4(point,1.);
   }`,
      fragmentShader: `
   ${shadowGLSL}
   uniform vec3 feet[2];
   uniform float tile,road;
   varying vec3 point;
   void main(){
    vec2 p=point.xz;
    vec2 uv=(p+vec2(.31,road))/vec2(.64,tile);
    vec2 q=abs(fract(uv)-.5);
    float seam=max(smoothstep(.48,.50,q.x),smoothstep(.46,.50,q.y));
    vec3 slate=mix(vec3(.33,.37,.38),vec3(.26,.30,.32),seam);
    float contact=0.;
    for(int i=0;i<2;i++){
     vec2 d=(p-feet[i].xz)*vec2(10.,5.);
     contact+=exp(-dot(d,d)-max(0.,feet[i].y)*20.);
    }
    float light=visibility(point,.0013);
    #ifdef STREET
    gl_FragColor=vec4(.12,.075,.14,max(.42*(1.-light),.65*min(contact,1.)));
    #else
    slate*=.54+.46*light;
    slate*=1.-.66*contact;
    gl_FragColor=vec4(slate,1.-smoothstep(.84,2.9,length(point.xz)));
    #endif
   }`,
    }),
  );
  floor.rotation.x = -Math.PI / 2;
  return floor;
}
