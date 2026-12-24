import { Part } from './voxelize';

export const lightGLSL = `
uniform vec3 sun;
uniform float mode, clothEdge, hairEdge, leatherEdge, steps;
vec4 litSurface(vec4 pigment,vec4 field,float daylight,vec3 F,vec3 pos){
  vec3 N = field.xyz;
  float occ = field.w;
  float k = pigment.w;
  bool skin = k == ${Part.Skin}.;
  bool hair = k == ${Part.Hair}.;
  bool leather = k == ${Part.Leather}.;
  bool eye = k == ${Part.Eye}.;
  vec3 shape = normalize(N);
  // Every column uses B on skin. For clothing, vary the influence of
  // the geometric face independently from the diffuse light ramp.
  bool custom = mode > .5 && mode < 1.5;
  bool smoothOnly = skin || eye || k == ${Part.Mouth}. || mode < .5;
  float edge = custom ? (leather ? leatherEdge : hair ? hairEdge : clothEdge)
                     : .58 * (leather ? 1. : hair ? .78 : .63);
  vec3 n = smoothOnly ? shape : normalize(mix(shape,F,edge));
  float lit = max((dot(n, sun)+.10)/1.1, 0.);
  float bands = custom ? steps : 3.;
  if(!smoothOnly && bands > 0.) {
    float x = lit*bands;
    // Roll into the next value over a small part of the band to reduce
    // popping when the sleeve or head turns through a threshold.
    float stepValue = custom ? floor(x)+smoothstep(.28,.72,fract(x)) : floor(x+.5);
    lit = mix(lit,stepValue/bands,custom ? .78 : .93);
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
`;
