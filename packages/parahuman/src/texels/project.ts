import * as THREE from 'three';
import { DEFAULT_BODY_PIXELS, LOG_SCALE, LOG_ZERO, REFERENCE_HEIGHT, type TexelGrid } from './fit';

export function thirdPersonViews(root: THREE.Object3D, height: number, bodyPixels = DEFAULT_BODY_PIXELS) {
  const center = root.localToWorld(new THREE.Vector3(0, height / 2, 0));
  const radius = height * REFERENCE_HEIGHT / (2 * Math.tan(THREE.MathUtils.degToRad(17)) * bodyPixels);
  return [0, 1, 2, 3].map((i) => {
    const angle = i * Math.PI / 2;
    const camera = new THREE.PerspectiveCamera(34, 16 / 9, 0.02, 100);
    camera.position.set(radius * Math.sin(angle), height * 0.08, radius * Math.cos(angle)).add(center);
    camera.lookAt(center);
    return camera;
  });
}

export type PaintMaterial = THREE.Material & { map?: THREE.Texture | null; alphaMap?: THREE.Texture | null };

const declarations = /* glsl */ `
  uniform vec4 paintGrid; // tile counts and logical texture dimensions
  uniform vec3 paintWrap;
  uniform vec4 paintView; // 720p normalization, target, mode and map ID
  uniform sampler2D paintGain;
  float paintCoord(float a, float mode) {
    if (mode == 1.) return fract(a);
    if (mode == 2.) return 1. - abs(mod(a, 2.) - 1.);
    return clamp(a, 0., 1.);
  }
`;

// Use Three's native vertex, visibility, transformed UV and alpha-test paths.
// The determinant gives projected area. Singular value ratios above 4:1 indicate
// edge-on or stretched regions where a single square pitch would be misleading.
const fragment = /* glsl */ `
  bool probe = paintView.z == 0.;
  if (diffuseColor.a < 0.01) discard;
  gl_FragColor = probe ? vec4(0.) : vec4(0.065, 0.078, 0.11, 1.);
  #ifdef USE_MAP
    if (paintView.w > 0.) {
      vec2 p = vMapUv * paintGrid.zw;
      vec2 dx = dFdx(p), dy = dFdy(p);
      float area = abs(dx.x * dy.y - dx.y * dy.x);
      vec2 uv = vec2(paintCoord(vMapUv.x, paintWrap.x), paintCoord(vMapUv.y, paintWrap.y));
      if (paintWrap.z > 0.) uv.y = 1. - uv.y;
      vec2 tile = floor(floor(min(uv, vec2(0.999999)) * paintGrid.zw) * paintGrid.xy / paintGrid.zw);
      if (area > 1e-10 && dot(dx, dx) + dot(dy, dy) <= 4.25 * area) {
        float pitch = paintView.x * inversesqrt(area);
        if (probe) {
          float code = clamp(floor(log2(pitch) * ${LOG_SCALE}. + ${LOG_ZERO}.5), 1., 255.);
          gl_FragColor = vec4(tile, code, paintView.w) / 255.;
        } else {
          if (paintView.z == 2.) {
            float code = texture2D(paintGain, (tile + 0.5) / paintGrid.xy).r * 255.;
            pitch *= exp2((code - ${LOG_ZERO}.) / ${LOG_SCALE}.);
          }
          float ratio = pitch / paintView.y;
          vec3 colour = ratio < 0.75 ? vec3(0.055, 0.29, 0.95)
                      : ratio > 1.50 ? vec3(1., 0.23, 0.045) : vec3(0.055, 0.74, 0.43);
          gl_FragColor = vec4(colour, 1.);
        }
      } else if (!probe) gl_FragColor = vec4(0.32, 0.15, 0.52, 1.);
    }
  #endif
`;

export function probeMaterial(source: PaintMaterial, id: number, grid: TexelGrid | undefined, target: number) {
  const map = source.map;
  const mat = new THREE.MeshBasicMaterial({
    map: map ?? null, side: source.side, alphaTest: source.alphaTest, alphaMap: source.alphaMap ?? null,
    opacity: source.opacity, visible: source.visible, blending: THREE.NoBlending, toneMapped: false, fog: false,
  });
  const wrap = (mode?: THREE.Wrapping) => mode === THREE.RepeatWrapping ? 1 : mode === THREE.MirroredRepeatWrapping ? 2 : 0;
  const view = new THREE.Vector4(1, target, 0, id + 1);
  const gain = { value: null as THREE.Texture | null };
  // Preserve Parahuman's extra JOINTS_1/WEIGHTS_1 vertex transform. Three's
  // default four-weight path otherwise projects a different silhouette.
  mat.customProgramCacheKey = () => 'texel-probe/' + source.customProgramCacheKey();
  mat.onBeforeCompile = (shader, renderer) => {
    source.onBeforeCompile(shader, renderer);
    shader.uniforms.paintGrid = { value: grid ? new THREE.Vector4(grid.columns, grid.rows, grid.width, grid.height) : new THREE.Vector4() };
    shader.uniforms.paintWrap = { value: new THREE.Vector3(wrap(map?.wrapS), wrap(map?.wrapT), map?.flipY ? 1 : 0) };
    shader.uniforms.paintView = { value: view };
    shader.uniforms.paintGain = gain;
    shader.fragmentShader = declarations + shader.fragmentShader.replace('#include <opaque_fragment>', fragment);
  };
  return { mat, view, gain, id };
}

export function captureViews(renderer: THREE.WebGLRenderer, root: THREE.Object3D, cameras: THREE.PerspectiveCamera[],
  probes: ReturnType<typeof probeMaterial>[]) {
  const old = renderer.getRenderTarget();
  const clear = renderer.getClearColor(new THREE.Color());
  const alpha = renderer.getClearAlpha();
  const height = REFERENCE_HEIGHT / 2;
  const target = new THREE.WebGLRenderTarget(640, height);
  try {
    renderer.setClearColor(0, 0);
    for (const { view } of probes) view.x = REFERENCE_HEIGHT / height;
    return cameras.map((camera) => {
      const width = Math.round(height * camera.aspect);
      target.setSize(width, height);
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(root, camera);
      const frame = new Uint8Array(width * height * 4);
      renderer.readRenderTargetPixels(target, 0, 0, width, height, frame);
      return frame;
    });
  } finally {
    renderer.setRenderTarget(old);
    renderer.setClearColor(clear, alpha);
    target.dispose();
  }
}
