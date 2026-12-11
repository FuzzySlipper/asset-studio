export const RELIEF_VERTEX_SHADER = /* glsl */ `
  attribute float aSkirt;

  uniform sampler2D heightTexA;
  uniform sampler2D heightTexB;
  uniform sampler2D coarseTex;
  uniform float hasCoarse;
  uniform float coarseHalfUnits;
  uniform float blendAB;
  uniform float hasB;
  uniform float exag;
  uniform float water;
  uniform float unitScale;
  uniform float texWidth;
  uniform float texHeight;
  uniform float spacingUnits;
  uniform float normalStep;
  uniform float skirtDropM;

  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying float vHeightM;
  varying vec3 vNormal;
  varying float vIsSkirt;

  float sampleH(vec2 uv) {
    float a = texture2D(heightTexA, clamp(uv, 0.0, 1.0)).r;
    if (hasB > 0.5 && blendAB > 0.0) {
      float b = texture2D(heightTexB, clamp(uv, 0.0, 1.0)).r;
      return mix(a, b, blendAB);
    }
    return a;
  }

  void main() {
    vUv = vec2(uv.x, 1.0 - uv.y);
    vIsSkirt = aSkirt > 0.5 ? 1.0 : 0.0;

    float h = sampleH(vUv);
    vHeightM = h;
    float dispY = max(h, water) * unitScale * exag;

    vec2 du = vec2(normalStep / max(1.0, texWidth - 1.0), 0.0);
    vec2 dv = vec2(0.0, normalStep / max(1.0, texHeight - 1.0));
    float hL = max(sampleH(vUv - du), water) * unitScale * exag;
    float hR = max(sampleH(vUv + du), water) * unitScale * exag;
    float hU = max(sampleH(vUv - dv), water) * unitScale * exag;
    float hD = max(sampleH(vUv + dv), water) * unitScale * exag;
    float stepU = max(1e-4, spacingUnits * normalStep);
    vNormal = normalize(vec3(hL - hR, 2.0 * stepU, hU - hD));

    vec3 pos = position;
    vec4 wpBase = modelMatrix * vec4(pos, 1.0);

    // Skirt bottom vertices drop below both the tile edge and the coarse raster surface to seal seams
    if (aSkirt > 1.5) {
      float targetH = h - skirtDropM;
      if (hasCoarse > 0.5 && coarseHalfUnits > 0.0) {
        vec2 cUv = vec2(
          (wpBase.x + coarseHalfUnits) / (2.0 * coarseHalfUnits),
          (wpBase.z + coarseHalfUnits) / (2.0 * coarseHalfUnits)
        );
        float cH = texture2D(coarseTex, clamp(cUv, 0.0, 1.0)).r;
        targetH = min(h, cH) - skirtDropM;
      }
      dispY = max(targetH, water - skirtDropM) * unitScale * exag;
    }

    pos.y += dispY;
    vec4 wp = modelMatrix * vec4(pos, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

export const RELIEF_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D drapeTex;
  uniform sampler2D overlayTex;
  uniform float hasDrape;
  uniform float hasOverlay;
  uniform float linesVisible;
  uniform float contoursVisible;
  uniform float seamMarked;
  uniform float water;
  uniform float gridShown;
  uniform float gridSpacingUnits;
  uniform vec3 sunDir;
  uniform sampler2D maskTex;
  uniform float hasMask;
  uniform float maskLowX;
  uniform float maskLowZ;
  uniform float maskCountX;
  uniform float maskCountZ;
  uniform float tileSpacingUnits;
  uniform float worldHalfUnits;

  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying float vHeightM;
  varying vec3 vNormal;
  varying float vIsSkirt;

  vec3 elevationBandColor(float hM) {
    if (hM <= water) return vec3(0.11, 0.24, 0.38);
    float t = clamp((hM - water) / 3600.0, 0.0, 1.0);
    vec3 low = vec3(0.24, 0.44, 0.28);
    vec3 mid = vec3(0.62, 0.56, 0.38);
    vec3 hi = vec3(0.76, 0.72, 0.68);
    vec3 snow = vec3(0.95, 0.96, 0.98);
    return t < 0.35 ? mix(low, mid, t / 0.35)
         : t < 0.75 ? mix(mid, hi, (t - 0.35) / 0.40)
         : mix(hi, snow, (t - 0.75) / 0.25);
  }

  void main() {
    if (hasMask > 0.5 && tileSpacingUnits > 0.0 && maskCountX > 0.0 && maskCountZ > 0.0) {
      vec2 mUv = vec2(
        (vWorldPos.x - maskLowX) / (maskCountX * tileSpacingUnits),
        (vWorldPos.z - maskLowZ) / (maskCountZ * tileSpacingUnits)
      );
      if (mUv.x >= 0.0 && mUv.x <= 1.0 && mUv.y >= 0.0 && mUv.y <= 1.0) {
        if (texture2D(maskTex, mUv).r > 0.5) discard;
      }
    }

    vec2 worldUv = worldHalfUnits > 0.0
      ? clamp(vec2(
          (vWorldPos.x + worldHalfUnits) / (2.0 * worldHalfUnits),
          (vWorldPos.z + worldHalfUnits) / (2.0 * worldHalfUnits)
        ), 0.0, 1.0)
      : vUv;

    vec3 base = hasDrape > 0.5 ? texture2D(drapeTex, worldUv).rgb : elevationBandColor(vHeightM);
    if (hasOverlay > 0.5 && linesVisible > 0.5) {
      vec4 ov = texture2D(overlayTex, worldUv);
      base = mix(base, ov.rgb, ov.a);
    }

    if (contoursVisible > 0.5 && vHeightM > water) {
      float cLine = abs(fract(vHeightM / 100.0) - 0.5);
      float contour = smoothstep(0.47, 0.5, cLine);
      base = mix(base, base * 0.74, contour * 0.38);
    }

    float ndl = max(0.0, dot(normalize(vNormal), normalize(sunDir)));
    float shade = 0.38 + 0.68 * ndl;
    vec3 col = base * shade;

    if (seamMarked > 0.5 && vIsSkirt > 0.5) {
      col = vec3(0.78, 0.44, 0.79);
    }

    if (gridShown > 0.5 && gridSpacingUnits > 0.0) {
      vec2 coord = vWorldPos.xz / gridSpacingUnits;
      vec2 grid = abs(fract(coord - 0.5) - 0.5) / max(vec2(1e-4), fwidth(coord));
      float line = 1.0 - min(min(grid.x, grid.y), 1.0);
      col = mix(col, vec3(0.92, 0.84, 0.62), line * 0.35);
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;
