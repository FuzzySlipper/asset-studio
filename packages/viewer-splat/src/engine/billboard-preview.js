import {
  AmbientLight,
  AnimationMixer,
  Box3,
  BufferAttribute,
  BufferGeometry,
  ClampToEdgeWrapping,
  Color,
  DirectionalLight,
  DoubleSide,
  GridHelper,
  Group,
  HemisphereLight,
  LinearFilter,
  LoopRepeat,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  NormalBlending,
  PerspectiveCamera,
  Raycaster,
  Scene,
  ShaderMaterial,
  SkeletonHelper,
  SRGBColorSpace,
  TextureLoader,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { node } from './dom.js';
import { createFrameScheduler } from './frame-scheduler.js';
import { bindOrbitInput } from './orbit-input.js';
import {
  createSortScratch,
  loadBillboardSource,
  parseBillboardBinary,
  sortDepthIndices,
} from './billboard-source.js';

const FOV = 42;
let nextBillboardCanvas = 0;

const CARD_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const CARD_FRAG = /* glsl */ `
  uniform sampler2D uAtlas;
  varying vec2 vUv;
  void main() {
    vec4 tex = texture2D(uAtlas, vUv);
    if (tex.a < 0.004) discard;
    gl_FragColor = vec4(tex.rgb, tex.a);
  }
`;

function loadTextureAsync(url) {
  return new Promise((resolve, reject) => {
    const loader = new TextureLoader();
    loader.setCrossOrigin('anonymous');
    loader.load(url, resolve, undefined, () => reject(new Error(`Failed to load billboard atlas: ${url}`)));
  });
}

function loadGlbAsync(url) {
  return new Promise((resolve, reject) => {
    const loader = new GLTFLoader();
    loader.setCrossOrigin('anonymous');
    loader.load(url, resolve, undefined, () => reject(new Error(`Failed to load core mesh: ${url}`)));
  });
}

/**
 * Mount an interactive Three.js/WebGL2 viewport for `.bbbin` billboard splats and
 * Selective Hybrid (`core` 2K PBR `.glb` + `.bbbin` depth-sorted accent cards).
 *
 * Exposes the exact same handle contract as `mountSplatPreview`.
 */
export function mountBillboardPreview(host, panel, { asset, member, url, link, onLink, onChange }) {
  const stage = node('div', null, 'wb-splat-stage');
  stage.style.position = 'relative';
  stage.style.width = '100%';
  stage.style.height = '100%';

  const canvas = node('canvas', null, 'wb-splat-canvas');
  canvas.id = `wb-bbsplat-canvas-${++nextBillboardCanvas}`;
  canvas.tabIndex = 0;
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  canvas.style.display = 'block';
  canvas.setAttribute('aria-label', 'Billboard splat character viewport');

  const status = node('output', 'Loading billboard splat…', 'wb-stage-error');

  // Compact HUD overlay for quick camera & layer toggles (orbit, zoom, face close-up, core/cards)
  const hud = node('div', null, 'wb-bbsplat-hud');
  hud.style.cssText =
    'position:absolute;bottom:12px;left:12px;display:flex;gap:6px;flex-wrap:wrap;z-index:5;' +
    'background:rgba(15,18,24,0.72);backdrop-filter:blur(6px);padding:6px 8px;border-radius:8px;' +
    'border:1px solid rgba(255,255,255,0.10);font:500 11px/1 system-ui,sans-serif;color:#e2e8f0;';

  const makeBtn = (label, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText =
      'background:rgba(255,255,255,0.08);color:#e2e8f0;border:1px solid rgba(255,255,255,0.14);' +
      'border-radius:5px;padding:4px 8px;cursor:pointer;font:inherit;';
    b.addEventListener('click', onClick);
    hud.appendChild(b);
    return b;
  };

  stage.append(canvas, status, hud);
  host.append(stage);

  const abort = new AbortController();
  const camera = new PerspectiveCamera(FOV, 1, 0.01, 200);
  camera.position.set(0, 1.0, 2.8);

  const renderer = new WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = SRGBColorSpace;

  const scene = new Scene();
  scene.background = new Color(0x30343b);

  const grid = new GridHelper(4, 16, 0x525866, 0x3b404c);
  scene.add(grid);

  // Neutral studio rig used when `litMode` is toggled on for Selective Hybrid core meshes
  const hemi = new HemisphereLight(0xffffff, 0x4b515e, 1.15);
  const key = new DirectionalLight(0xfff6e8, 1.25);
  key.position.set(2.2, 3.2, 2.8);
  const rim = new DirectionalLight(0xd8e4ff, 0.55);
  rim.position.set(-2.4, 2.0, -2.5);
  const amb = new AmbientLight(0xffffff, 0.25);
  scene.add(hemi, key, rim, amb);

  const rootGroup = new Group();
  scene.add(rootGroup);

  const orbit = bindOrbitInput(camera, canvas);
  const { controls } = orbit;
  controls.target.set(0, 0.9, 0);
  controls.minDistance = 0.08;
  controls.maxDistance = 40;
  controls.update();

  let ready = false;
  let disposed = false;
  let loadedSource = null;
  let bbData = null;
  let bbMesh = null;
  let bbGeometry = null;
  let bbMaterial = null;
  let bbAtlasTex = null;
  let coreGroup = null;
  let coreBasicMats = [];
  let coreLitMats = [];
  let coreMeshes = [];
  let litMode = false;
  let showCore = true;
  let showCards = true;
  let showGrid = true;
  let sortDepths = null;
  let sortOrder = null;
  let sortScratch = null;
  let indexArray = null;
  let lastCamDir = new Vector3(NaN, NaN, NaN);
  let lastCamPos = new Vector3(NaN, NaN, NaN);
  let bounds = new Box3(new Vector3(-0.5, 0, -0.5), new Vector3(0.5, 1.8, 0.5));
  let variantLabel = 'BBSplat';
  let jointCount = 0;

  // Animation & live LBS billboard skinning state (active when core GLB has SkinnedMesh + clips)
  let skinnedMesh = null;
  let restBoneTransforms = null;
  let mixer = null;
  let clipsList = [];
  let actionsById = new Map();
  let activeClipId = 'rest';
  let activeAction = null;
  let playing = false;
  let playbackSpeed = 1;
  let bbJointToSkelBone = null;
  let posedXyz = null;
  let skeletonHelper = null;
  let showBones = false;
  let clipSelectEl = null;
  let playBtn = null;
  let bonesBtn = null;

  const tmpForward = new Vector3();
  const tmpSize = new Vector3();
  const tmpCenter = new Vector3();

  const scheduler = createFrameScheduler(draw, {
    request: requestAnimationFrame,
    cancel: cancelAnimationFrame,
    visible: () => ready && !disposed && !document.hidden && stage.isConnected && !!stage.clientWidth && !!stage.clientHeight,
  });

  const redraw = () => scheduler.invalidate();
  const visibilityChanged = () => scheduler.visibilityChanged();
  document.addEventListener('visibilitychange', visibilityChanged);

  function resize() {
    const w = Math.max(1, Math.round(stage.clientWidth));
    const h = Math.max(1, Math.round(stage.clientHeight));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    redraw();
  }
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(stage);

  function sortCardsIfNeeded(force = false) {
    if (!bbData || !bbGeometry || !indexArray || !showCards) return;
    camera.getWorldDirection(tmpForward);
    if (
      !force &&
      tmpForward.distanceToSquared(lastCamDir) < 1e-7 &&
      camera.position.distanceToSquared(lastCamPos) < 1e-7
    ) {
      return;
    }
    lastCamDir.copy(tmpForward);
    lastCamPos.copy(camera.position);

    const { count } = bbData;
    const xyz = posedXyz || bbData.xyz;
    const fx = tmpForward.x;
    const fy = tmpForward.y;
    const fz = tmpForward.z;
    const cx = camera.position.x;
    const cy = camera.position.y;
    const cz = camera.position.z;

    // Sort ascending by -depth along camera forward so farthest cards draw FIRST (back-to-front).
    for (let i = 0; i < count; i++) {
      const o = i * 3;
      const d = (xyz[o] - cx) * fx + (xyz[o + 1] - cy) * fy + (xyz[o + 2] - cz) * fz;
      sortDepths[i] = -d;
    }
    sortDepthIndices(sortDepths, sortOrder, sortScratch);

    for (let i = 0; i < count; i++) {
      const q = sortOrder[i];
      const v0 = q * 4;
      const t0 = i * 6;
      indexArray[t0] = v0;
      indexArray[t0 + 1] = v0 + 1;
      indexArray[t0 + 2] = v0 + 2;
      indexArray[t0 + 3] = v0;
      indexArray[t0 + 4] = v0 + 2;
      indexArray[t0 + 5] = v0 + 3;
    }
    bbGeometry.index.needsUpdate = true;
  }

  function writeRestBillboardPositions() {
    if (!bbData || !bbGeometry) return;
    const { count, xyz, tu, tv } = bbData;
    const pos = bbGeometry.attributes.position.array;
    if (posedXyz) posedXyz.set(xyz);
    for (let i = 0; i < count; i++) {
      const o3 = i * 3;
      const cx = xyz[o3], cy = xyz[o3 + 1], cz = xyz[o3 + 2];
      const ux = tu[o3], uy = tu[o3 + 1], uz = tu[o3 + 2];
      const vx = tv[o3], vy = tv[o3 + 1], vz = tv[o3 + 2];
      const vBase = i * 12;
      pos[vBase]     = cx - ux - vx; pos[vBase + 1]  = cy - uy - vy; pos[vBase + 2]  = cz - uz - vz;
      pos[vBase + 3] = cx + ux - vx; pos[vBase + 4]  = cy + uy - vy; pos[vBase + 5]  = cz + uz - vz;
      pos[vBase + 6] = cx + ux + vx; pos[vBase + 7]  = cy + uy + vy; pos[vBase + 8]  = cz + uz + vz;
      pos[vBase + 9] = cx - ux + vx; pos[vBase + 10] = cy - uy + vy; pos[vBase + 11] = cz - uz + vz;
    }
    bbGeometry.attributes.position.needsUpdate = true;
  }

  function updateSkinnedBillboards() {
    if (!skinnedMesh || !bbData || !bbGeometry || !bbData.hasSkinning || !bbJointToSkelBone) return;
    coreGroup.updateMatrixWorld(true);
    skinnedMesh.skeleton.update();
    const bm = skinnedMesh.skeleton.boneMatrices;
    if (!bm) return;

    const { count, xyz, tu, tv, bones, weights } = bbData;
    const pos = bbGeometry.attributes.position.array;
    const nSkel = skinnedMesh.skeleton.bones.length;

    for (let i = 0; i < count; i++) {
      const o4 = i * 4;
      let m0 = 0, m1 = 0, m2 = 0;
      let m4 = 0, m5 = 0, m6 = 0;
      let m8 = 0, m9 = 0, m10 = 0;
      let m12 = 0, m13 = 0, m14 = 0;
      let wSum = 0;

      for (let k = 0; k < 4; k++) {
        const w = weights[o4 + k];
        if (w <= 0) continue;
        const bIdx = bbJointToSkelBone[bones[o4 + k]];
        if (bIdx < 0 || bIdx >= nSkel) continue;
        const bo = bIdx * 16;
        m0 += w * bm[bo];      m1 += w * bm[bo + 1];  m2 += w * bm[bo + 2];
        m4 += w * bm[bo + 4];  m5 += w * bm[bo + 5];  m6 += w * bm[bo + 6];
        m8 += w * bm[bo + 8];  m9 += w * bm[bo + 9];  m10 += w * bm[bo + 10];
        m12 += w * bm[bo + 12]; m13 += w * bm[bo + 13]; m14 += w * bm[bo + 14];
        wSum += w;
      }

      const o3 = i * 3;
      const rx = xyz[o3], ry = xyz[o3 + 1], rz = xyz[o3 + 2];
      const rux = tu[o3], ruy = tu[o3 + 1], ruz = tu[o3 + 2];
      const rvx = tv[o3], rvy = tv[o3 + 1], rvz = tv[o3 + 2];

      let cx, cy, cz, ux, uy, uz, vx, vy, vz;
      if (wSum > 1e-5) {
        cx = m0 * rx + m4 * ry + m8 * rz + m12;
        cy = m1 * rx + m5 * ry + m9 * rz + m13;
        cz = m2 * rx + m6 * ry + m10 * rz + m14;
        ux = m0 * rux + m4 * ruy + m8 * ruz;
        uy = m1 * rux + m5 * ruy + m9 * ruz;
        uz = m2 * rux + m6 * ruy + m10 * ruz;
        vx = m0 * rvx + m4 * rvy + m8 * rvz;
        vy = m1 * rvx + m5 * rvy + m9 * rvz;
        vz = m2 * rvx + m6 * rvy + m10 * rvz;
      } else {
        cx = rx; cy = ry; cz = rz;
        ux = rux; uy = ruy; uz = ruz;
        vx = rvx; vy = rvy; vz = rvz;
      }

      if (posedXyz) {
        posedXyz[o3] = cx;
        posedXyz[o3 + 1] = cy;
        posedXyz[o3 + 2] = cz;
      }
      const vBase = i * 12;
      pos[vBase]     = cx - ux - vx; pos[vBase + 1]  = cy - uy - vy; pos[vBase + 2]  = cz - uz - vz;
      pos[vBase + 3] = cx + ux - vx; pos[vBase + 4]  = cy + uy - vy; pos[vBase + 5]  = cz + uz - vz;
      pos[vBase + 6] = cx + ux + vx; pos[vBase + 7]  = cy + uy + vy; pos[vBase + 8]  = cz + uz + vz;
      pos[vBase + 9] = cx - ux + vx; pos[vBase + 10] = cy - uy + vy; pos[vBase + 11] = cz - uz + vz;
    }
    bbGeometry.attributes.position.needsUpdate = true;
  }

  function restoreRestPose() {
    if (!skinnedMesh || !restBoneTransforms) return;
    const skelBones = skinnedMesh.skeleton.bones;
    for (let i = 0; i < skelBones.length && i < restBoneTransforms.length; i++) {
      const b = skelBones[i];
      const r = restBoneTransforms[i];
      b.position.copy(r.pos);
      b.quaternion.copy(r.quat);
      b.scale.copy(r.scale);
    }
    coreGroup.updateMatrixWorld(true);
    skinnedMesh.skeleton.update();
  }

  function setClip(clipId) {
    if (!mixer || !skinnedMesh) return;
    const nextId = clipId && (clipId === 'rest' || actionsById.has(clipId)) ? clipId : 'rest';
    activeClipId = nextId;
    if (activeAction) {
      activeAction.stop();
      activeAction = null;
    }
    mixer.stopAllAction();
    restoreRestPose();
    if (nextId === 'rest') {
      writeRestBillboardPositions();
      playing = false;
      scheduler.play(false, true);
    } else {
      const act = actionsById.get(nextId);
      if (act) {
        act.reset();
        act.setLoop(LoopRepeat, Infinity);
        act.play();
        activeAction = act;
        mixer.update(0);
        updateSkinnedBillboards();
        playing = true;
        scheduler.play(true, true);
      }
    }
    if (clipSelectEl && clipSelectEl.value !== activeClipId) clipSelectEl.value = activeClipId;
    if (playBtn) playBtn.textContent = playing ? 'Pause' : 'Play';
    sortCardsIfNeeded(true);
    redraw();
    onChange?.();
  }

  function setPlaying(nextPlay) {
    if (!mixer || !skinnedMesh) return;
    if (nextPlay && activeClipId === 'rest' && clipsList.length > 1) {
      const firstAnim = clipsList.find((c) => c.id !== 'rest');
      if (firstAnim) {
        setClip(firstAnim.id);
        return;
      }
    }
    playing = Boolean(nextPlay) && activeClipId !== 'rest';
    scheduler.play(playing, true);
    if (playBtn) playBtn.textContent = playing ? 'Pause' : 'Play';
    onChange?.();
  }

  function setShowBones(next) {
    showBones = Boolean(next);
    if (skeletonHelper) skeletonHelper.visible = showBones;
    if (bonesBtn) bonesBtn.style.opacity = showBones ? '1' : '0.45';
    redraw();
  }

  function draw(delta = 0) {
    if (!ready || disposed) return;
    let deformed = false;
    if (mixer && playing && activeClipId !== 'rest' && delta > 0) {
      mixer.update(delta * playbackSpeed);
      updateSkinnedBillboards();
      deformed = true;
    }
    sortCardsIfNeeded(deformed);
    renderer.render(scene, camera);
  }

  function view() {
    return {
      cameraX: camera.position.x,
      cameraY: camera.position.y,
      cameraZ: camera.position.z,
      targetX: controls.target.x,
      targetY: controls.target.y,
      targetZ: controls.target.z,
    };
  }

  function fit(yawDeg = 0, pitchDeg = 6, zoomFactor = 1.48) {
    bounds.getCenter(tmpCenter);
    bounds.getSize(tmpSize);
    const radius = Math.max(0.25, tmpSize.length() * 0.5);
    const dist = (radius / Math.sin(((FOV * 0.5) * Math.PI) / 180)) * zoomFactor * 0.65;
    const yaw = (yawDeg * Math.PI) / 180;
    const pitch = (pitchDeg * Math.PI) / 180;
    const cp = Math.cos(pitch);
    controls.target.copy(tmpCenter);
    camera.position.set(
      tmpCenter.x + dist * cp * Math.sin(yaw),
      tmpCenter.y + dist * Math.sin(pitch),
      tmpCenter.z + dist * cp * Math.cos(yaw),
    );
    controls.update();
    sortCardsIfNeeded(true);
    redraw();
    onLink?.();
  }

  function fitFace() {
    bounds.getCenter(tmpCenter);
    bounds.getSize(tmpSize);
    const headY = bounds.min.y + tmpSize.y * 0.84;
    const dist = Math.max(0.42, tmpSize.y * 0.34);
    controls.target.set(tmpCenter.x, headY, tmpCenter.z);
    camera.position.set(tmpCenter.x + dist * 0.12, headY + dist * 0.04, tmpCenter.z + dist);
    controls.update();
    sortCardsIfNeeded(true);
    redraw();
    onLink?.();
  }

  function applyCoreShading() {
    for (let i = 0; i < coreMeshes.length; i++) {
      coreMeshes[i].material = litMode ? coreLitMats[i] : coreBasicMats[i];
    }
    redraw();
  }

  makeBtn('Fit', () => fit(0, 6));
  makeBtn('Front', () => fit(0, 4));
  makeBtn('3/4', () => fit(38, 6));
  makeBtn('Back', () => fit(180, 4));
  makeBtn('Face', () => fitFace());
  const gridBtn = makeBtn('Grid', () => {
    showGrid = !showGrid;
    grid.visible = showGrid;
    gridBtn.style.opacity = showGrid ? '1' : '0.45';
    redraw();
  });
  let litBtn = null;
  let coreBtn = null;
  let cardsBtn = null;

  controls.addEventListener('change', () => {
    redraw();
    onLink?.();
  });

  function buildBillboardMesh(parsed, atlasTex) {
    const { count, tilePx, atlasW, atlasH, xyz, tu, tv, tileOrigins } = parsed;
    const pos = new Float32Array(count * 4 * 3);
    const uv = new Float32Array(count * 4 * 2);

    for (let i = 0; i < count; i++) {
      const o3 = i * 3;
      const cx = xyz[o3], cy = xyz[o3 + 1], cz = xyz[o3 + 2];
      const ux = tu[o3], uy = tu[o3 + 1], uz = tu[o3 + 2];
      const vx = tv[o3], vy = tv[o3 + 1], vz = tv[o3 + 2];

      const vBase = i * 12;
      // (-1, -1)
      pos[vBase]     = cx - ux - vx; pos[vBase + 1]  = cy - uy - vy; pos[vBase + 2]  = cz - uz - vz;
      // (+1, -1)
      pos[vBase + 3] = cx + ux - vx; pos[vBase + 4]  = cy + uy - vy; pos[vBase + 5]  = cz + uz - vz;
      // (+1, +1)
      pos[vBase + 6] = cx + ux + vx; pos[vBase + 7]  = cy + uy + vy; pos[vBase + 8]  = cz + uz + vz;
      // (-1, +1)
      pos[vBase + 9] = cx - ux + vx; pos[vBase + 10] = cy - uy + vy; pos[vBase + 11] = cz - uz + vz;

      const tx = tileOrigins[i * 2];
      const ty = tileOrigins[i * 2 + 1];
      const u0 = (tx * tilePx + 0.5) / atlasW;
      const u1 = (tx * tilePx + (tilePx - 0.5)) / atlasW;
      const v0 = (ty * tilePx + 0.5) / atlasH;
      const v1 = (ty * tilePx + (tilePx - 0.5)) / atlasH;

      const uBase = i * 8;
      uv[uBase]     = u0; uv[uBase + 1] = v0;
      uv[uBase + 2] = u1; uv[uBase + 3] = v0;
      uv[uBase + 4] = u1; uv[uBase + 5] = v1;
      uv[uBase + 6] = u0; uv[uBase + 7] = v1;
    }

    sortDepths = new Float32Array(count);
    sortOrder = new Uint32Array(count);
    sortScratch = createSortScratch(count);
    posedXyz = new Float32Array(xyz);
    indexArray = new Uint32Array(count * 6);
    for (let i = 0; i < count; i++) {
      const v0 = i * 4;
      const t0 = i * 6;
      indexArray[t0] = v0; indexArray[t0 + 1] = v0 + 1; indexArray[t0 + 2] = v0 + 2;
      indexArray[t0 + 3] = v0; indexArray[t0 + 4] = v0 + 2; indexArray[t0 + 5] = v0 + 3;
    }

    bbGeometry = new BufferGeometry();
    bbGeometry.setAttribute('position', new BufferAttribute(pos, 3));
    bbGeometry.setAttribute('uv', new BufferAttribute(uv, 2));
    bbGeometry.setIndex(new BufferAttribute(indexArray, 1));
    bbGeometry.computeBoundingBox();
    bbGeometry.computeBoundingSphere();

    // Keep raw sRGB values in shader so Porter-Duff alpha compositing matches rasterize.py
    atlasTex.colorSpace = NoColorSpace;
    atlasTex.flipY = false;
    atlasTex.wrapS = ClampToEdgeWrapping;
    atlasTex.wrapT = ClampToEdgeWrapping;
    atlasTex.minFilter = LinearFilter;
    atlasTex.magFilter = LinearFilter;
    atlasTex.generateMipmaps = false;
    atlasTex.needsUpdate = true;

    bbMaterial = new ShaderMaterial({
      uniforms: { uAtlas: { value: atlasTex } },
      vertexShader: CARD_VERT,
      fragmentShader: CARD_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: DoubleSide,
      blending: NormalBlending,
    });

    bbMesh = new Mesh(bbGeometry, bbMaterial);
    bbMesh.frustumCulled = false;
    bbMesh.renderOrder = 1;
    return bbMesh;
  }

  async function boot() {
    try {
      const source = await loadBillboardSource(asset, member, url, abort.signal);
      if (disposed || abort.signal.aborted) return;
      loadedSource = source;

      const [binResp, atlasTex, coreGltf] = await Promise.all([
        fetch(source.body, { signal: abort.signal }).then((r) => {
          if (!r.ok) throw new Error(`Billboard binary returned ${r.status}`);
          return r.arrayBuffer();
        }),
        loadTextureAsync(source.atlas),
        source.core ? loadGlbAsync(source.core) : Promise.resolve(null),
      ]);
      if (disposed || abort.signal.aborted) return;

      bbData = parseBillboardBinary(binResp);
      bbAtlasTex = atlasTex;
      jointCount = bbData.jointNames?.length ?? 0;

      const box = new Box3();
      if (coreGltf?.scene) {
        coreGroup = coreGltf.scene;
        coreGroup.traverse((obj) => {
          if (obj.isMesh) {
            obj.renderOrder = 0;
            if (obj.isSkinnedMesh) {
              obj.frustumCulled = false;
              if (!skinnedMesh) skinnedMesh = obj;
            }
            const orig = obj.material;
            const map = orig?.map ?? null;
            if (map) {
              map.colorSpace = SRGBColorSpace;
              map.needsUpdate = true;
            }
            // Default unlit painterly albedo matches Selective Hybrid training/eval renders 1:1
            const basicMat = new MeshBasicMaterial({
              map,
              color: map ? 0xffffff : (orig?.color ?? 0xcccccc),
              side: orig?.side ?? 0,
            });
            const litMat = new MeshStandardMaterial({
              map,
              color: map ? 0xffffff : (orig?.color ?? 0xcccccc),
              roughness: 0.88,
              metalness: 0.0,
              side: orig?.side ?? 0,
            });
            coreMeshes.push(obj);
            coreBasicMats.push(basicMat);
            coreLitMats.push(litMat);
            obj.material = basicMat;
          }
        });
        rootGroup.add(coreGroup);
        coreGroup.updateMatrixWorld(true);
        if (skinnedMesh) {
          skinnedMesh.skeleton.update();
          restBoneTransforms = skinnedMesh.skeleton.bones.map((b) => ({
            pos: b.position.clone(),
            quat: b.quaternion.clone(),
            scale: b.scale.clone(),
          }));
          jointCount = Math.max(jointCount, skinnedMesh.skeleton.bones.length);
          skinnedMesh.geometry.computeBoundingBox();
          if (skinnedMesh.geometry.boundingBox) {
            box.union(skinnedMesh.geometry.boundingBox);
          }
          // Map .bbbin joint indices to SkinnedMesh skeleton bone indices by name
          const skelBones = skinnedMesh.skeleton.bones;
          const skelNameMap = new Map(skelBones.map((b, idx) => [b.name, idx]));
          const nBbJoints = Math.max(bbData.jointNames?.length ?? 0, skelBones.length);
          bbJointToSkelBone = new Int32Array(nBbJoints);
          for (let j = 0; j < nBbJoints; j++) {
            const jn = bbData.jointNames?.[j];
            if (jn && skelNameMap.has(jn)) {
              bbJointToSkelBone[j] = skelNameMap.get(jn);
            } else {
              bbJointToSkelBone[j] = j < skelBones.length ? j : -1;
            }
          }
          skeletonHelper = new SkeletonHelper(coreGroup);
          skeletonHelper.visible = showBones;
          rootGroup.add(skeletonHelper);
        } else {
          box.expandByObject(coreGroup);
        }

        // Wire embedded glTF animations (e.g. Idle, Walk, Run)
        const gltfAnims = Array.isArray(coreGltf.animations) ? coreGltf.animations : [];
        if (skinnedMesh && gltfAnims.length > 0) {
          mixer = new AnimationMixer(coreGroup);
          clipsList = [{ id: 'rest', label: 'Rest' }];
          for (let i = 0; i < gltfAnims.length; i++) {
            const clip = gltfAnims[i];
            const id = clip.name || `clip_${i}`;
            clipsList.push({ id, label: id });
            actionsById.set(id, mixer.clipAction(clip));
          }
        }
      }

      const mesh = buildBillboardMesh(bbData, atlasTex);
      rootGroup.add(mesh);
      if (bbData.bounds?.min && bbData.bounds?.max) {
        box.expandByPoint(new Vector3(...bbData.bounds.min));
        box.expandByPoint(new Vector3(...bbData.bounds.max));
      }
      if (!box.isEmpty()) bounds.copy(box);

      // Seat grid right under the character's feet
      grid.position.y = bounds.min.y;

      if (coreGroup) {
        variantLabel = `Hybrid (2K body + ${bbData.count.toLocaleString()} cards)`;
        litBtn = makeBtn('Unlit', () => {
          litMode = !litMode;
          litBtn.textContent = litMode ? 'Studio Lit' : 'Unlit';
          applyCoreShading();
        });
        coreBtn = makeBtn('Body', () => {
          showCore = !showCore;
          coreGroup.visible = showCore;
          coreBtn.style.opacity = showCore ? '1' : '0.45';
          redraw();
        });
        cardsBtn = makeBtn('Cards', () => {
          showCards = !showCards;
          bbMesh.visible = showCards;
          cardsBtn.style.opacity = showCards ? '1' : '0.45';
          redraw();
        });
        if (mixer && clipsList.length > 1) {
          clipSelectEl = document.createElement('select');
          clipSelectEl.setAttribute('aria-label', 'Animation clip');
          clipSelectEl.style.cssText =
            'background:rgba(255,255,255,0.10);color:#e2e8f0;border:1px solid rgba(255,255,255,0.18);' +
            'border-radius:5px;padding:3px 6px;cursor:pointer;font:inherit;';
          for (const c of clipsList) {
            const opt = document.createElement('option');
            opt.value = c.id;
            opt.textContent = c.label;
            opt.style.background = '#1a1e26';
            clipSelectEl.appendChild(opt);
          }
          clipSelectEl.addEventListener('change', () => setClip(clipSelectEl.value));
          hud.appendChild(clipSelectEl);

          playBtn = makeBtn('Play', () => setPlaying(!playing));
          bonesBtn = makeBtn('Bones', () => setShowBones(!showBones));
          bonesBtn.style.opacity = showBones ? '1' : '0.45';
        }
      } else {
        variantLabel = `BBSplat (${bbData.count.toLocaleString()} × ${bbData.tilePx}px)`;
      }

      status.textContent = '';
      status.style.display = 'none';
      ready = true;
      resize();
      fit(0, 6);
      if (mixer && clipsList.length > 1) {
        const requested = link?.clip && (link.clip === 'rest' || actionsById.has(link.clip)) ? link.clip : null;
        const preferred = requested || (actionsById.has('Walk') ? 'Walk' : clipsList[1].id);
        setClip(preferred);
      } else {
        onChange?.();
      }
    } catch (err) {
      if (disposed || abort.signal.aborted) return;
      status.style.display = '';
      status.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  void boot();

  function handle(cmd) {
    if (!cmd) return;
    if (cmd.action === 'fit-view') {
      fit(0, 6);
    } else if (cmd.action === 'model-playback') {
      if (cmd.command === 'select' && typeof cmd.clip === 'string') setClip(cmd.clip);
      else if (cmd.command === 'play') setPlaying(true);
      else if (cmd.command === 'pause') setPlaying(false);
      else if (cmd.command === 'toggle') setPlaying(!playing);
    } else if (cmd.action === 'clip' && typeof cmd.clip === 'string') {
      setClip(cmd.clip);
    } else if (cmd.action === 'play') {
      setPlaying(true);
    } else if (cmd.action === 'pause') {
      setPlaying(false);
    } else if (cmd.action === 'toggle-play') {
      setPlaying(!playing);
    }
  }

  const raycaster = new Raycaster();
  const rayNdc = new Vector2();
  const tmpPtA = new Vector3();
  const tmpPtB = new Vector3();
  const tmpPtC = new Vector3();
  const tmpRest = new Vector3();
  const tmpNorm = new Vector3();
  const tmpBonePos = new Vector3();

  function capturePng() {
    if (!ready || disposed) return null;
    sortCardsIfNeeded(false);
    renderer.render(scene, camera);
    try {
      return canvas.toDataURL('image/png');
    } catch {
      return null;
    }
  }

  function resolveMeshHitJoint(meshObj, vertIdx) {
    if (!meshObj?.isSkinnedMesh || !meshObj.skeleton?.bones?.length) {
      return { jointIndex: -1, jointName: 'root' };
    }
    const skinIndex = meshObj.geometry?.attributes?.skinIndex;
    const skinWeight = meshObj.geometry?.attributes?.skinWeight;
    if (skinIndex && skinWeight && vertIdx >= 0 && vertIdx < skinIndex.count) {
      let bestBone = -1;
      let bestWeight = -1;
      const comps = [
        [skinIndex.getX(vertIdx), skinWeight.getX(vertIdx)],
        [skinIndex.getY(vertIdx), skinWeight.getY(vertIdx)],
        [skinIndex.getZ(vertIdx), skinWeight.getZ(vertIdx)],
        [skinIndex.getW(vertIdx), skinWeight.getW(vertIdx)],
      ];
      for (const [bIdx, w] of comps) {
        if (w > bestWeight) {
          bestWeight = w;
          bestBone = Math.round(bIdx);
        }
      }
      if (bestBone >= 0 && bestBone < meshObj.skeleton.bones.length) {
        const b = meshObj.skeleton.bones[bestBone];
        return { jointIndex: bestBone, jointName: b?.name || `joint-${bestBone}` };
      }
    }
    return { jointIndex: 0, jointName: meshObj.skeleton.bones[0]?.name || 'joint-0' };
  }

  function pickJointAtClient(clientX, clientY) {
    if (!ready || disposed) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    rayNdc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    camera.updateMatrixWorld(true);
    rootGroup.updateMatrixWorld(true);
    if (skinnedMesh) skinnedMesh.skeleton.update();
    raycaster.setFromCamera(rayNdc, camera);

    // 1. Exact raycast against visible core 3D mesh (supports SkinnedMesh posed hit + UV + rest coords)
    if (showCore && coreMeshes.length > 0) {
      const hits = raycaster.intersectObjects(coreMeshes, false);
      if (hits.length > 0) {
        const hit = hits[0];
        const obj = hit.object;
        const geom = obj.geometry;
        const posAttr = geom?.attributes?.position;
        let restWorld = null;
        if (posAttr && hit.face) {
          tmpPtA.fromBufferAttribute(posAttr, hit.face.a);
          tmpPtB.fromBufferAttribute(posAttr, hit.face.b);
          tmpPtC.fromBufferAttribute(posAttr, hit.face.c);
          if (hit.barycoord) {
            tmpRest
              .set(0, 0, 0)
              .addScaledVector(tmpPtA, hit.barycoord.x)
              .addScaledVector(tmpPtB, hit.barycoord.y)
              .addScaledVector(tmpPtC, hit.barycoord.z);
          } else {
            tmpRest.copy(tmpPtA);
          }
          tmpRest.applyMatrix4(obj.matrixWorld);
          restWorld = [
            Number(tmpRest.x.toFixed(5)),
            Number(tmpRest.y.toFixed(5)),
            Number(tmpRest.z.toFixed(5)),
          ];
        }
        let normal = null;
        if (hit.face?.normal) {
          tmpNorm.copy(hit.face.normal).transformDirection(obj.matrixWorld).normalize();
          normal = [
            Number(tmpNorm.x.toFixed(5)),
            Number(tmpNorm.y.toFixed(5)),
            Number(tmpNorm.z.toFixed(5)),
          ];
        }
        const uv = hit.uv
          ? [Number(hit.uv.x.toFixed(6)), Number(hit.uv.y.toFixed(6))]
          : null;
        const joint = resolveMeshHitJoint(obj, hit.face?.a ?? -1);
        return {
          surface: 'core',
          world: [
            Number(hit.point.x.toFixed(5)),
            Number(hit.point.y.toFixed(5)),
            Number(hit.point.z.toFixed(5)),
          ],
          restWorld: restWorld || [
            Number(hit.point.x.toFixed(5)),
            Number(hit.point.y.toFixed(5)),
            Number(hit.point.z.toFixed(5)),
          ],
          normal,
          uv,
          faceIndex: typeof hit.faceIndex === 'number' ? hit.faceIndex : null,
          jointIndex: joint.jointIndex,
          jointName: joint.jointName,
          dist: Number(hit.distance.toFixed(5)),
        };
      }
    }

    // 2. Fallback: raycast against visible billboard accent cards
    if (showCards && bbMesh && bbGeometry && bbData) {
      bbGeometry.computeBoundingSphere();
      const bbHits = raycaster.intersectObject(bbMesh, false);
      if (bbHits.length > 0) {
        const hit = bbHits[0];
        const sortedQuad = typeof hit.faceIndex === 'number' ? Math.floor(hit.faceIndex / 2) : -1;
        const cardIndex =
          sortedQuad >= 0 && sortOrder && sortedQuad < sortOrder.length ? sortOrder[sortedQuad] : -1;
        let jointIndex = -1;
        let jointName = 'cards';
        if (cardIndex >= 0 && bbData.hasSkinning && bbData.bones && bbData.weights) {
          const o4 = cardIndex * 4;
          let bestW = -1;
          let bestBbJoint = -1;
          for (let k = 0; k < 4; k++) {
            const w = bbData.weights[o4 + k];
            if (w > bestW) {
              bestW = w;
              bestBbJoint = bbData.bones[o4 + k];
            }
          }
          if (bestBbJoint >= 0) {
            const skelIdx = bbJointToSkelBone ? bbJointToSkelBone[bestBbJoint] : bestBbJoint;
            jointIndex = skelIdx >= 0 ? skelIdx : bestBbJoint;
            jointName =
              skinnedMesh?.skeleton?.bones?.[skelIdx]?.name ||
              bbData.jointNames?.[bestBbJoint] ||
              `joint-${jointIndex}`;
          }
        }
        return {
          surface: 'billboard',
          cardIndex,
          world: [
            Number(hit.point.x.toFixed(5)),
            Number(hit.point.y.toFixed(5)),
            Number(hit.point.z.toFixed(5)),
          ],
          jointIndex,
          jointName,
          dist: Number(hit.distance.toFixed(5)),
        };
      }
    }

    // 3. Last resort: nearest skeleton bone along the ray (matches splat-preview.js behavior)
    if (skinnedMesh?.skeleton?.bones?.length) {
      let best = null;
      const skelBones = skinnedMesh.skeleton.bones;
      for (let i = 0; i < skelBones.length; i++) {
        skelBones[i].getWorldPosition(tmpBonePos);
        const dist = raycaster.ray.distanceToPoint(tmpBonePos);
        if (!best || dist < best.dist) {
          best = {
            surface: 'bone',
            jointIndex: i,
            jointName: skelBones[i].name || `joint-${i}`,
            world: [
              Number(tmpBonePos.x.toFixed(5)),
              Number(tmpBonePos.y.toFixed(5)),
              Number(tmpBonePos.z.toFixed(5)),
            ],
            dist: Number(dist.toFixed(5)),
          };
        }
      }
      if (best && best.dist <= 0.45) return best;
    }

    return null;
  }

  function getAnnotationContext() {
    if (!ready || disposed) return null;
    const descriptor = asset?.artifacts?.find?.(
      (m) =>
        m.mediaType === 'application/vnd.viggle.splat-character+json' ||
        String(m.uri || '').toLowerCase().endsWith('.bbsplat.json'),
    );
    const clipDuration = activeAction?.getClip?.()?.duration || 0;
    const clipTime = activeAction ? Number(activeAction.time.toFixed(5)) : 0;
    const clipFrac =
      activeClipId !== 'rest' && clipDuration > 0
        ? Number((((clipTime % clipDuration) + clipDuration) % clipDuration / clipDuration).toFixed(6))
        : 0;
    return {
      stage,
      canvas,
      bodyUri: loadedSource?.body ?? null,
      coreUri: loadedSource?.core ?? null,
      manifestUri: descriptor ? url(descriptor.uri) : (loadedSource?.body ?? null),
      pose: {
        clip: activeClipId,
        playing,
        time: clipTime,
        pose: clipFrac,
        boneNames: skinnedMesh?.skeleton?.bones?.map((b) => b.name) ?? bbData?.jointNames ?? null,
      },
      camera: {
        position: [
          Number(camera.position.x.toFixed(5)),
          Number(camera.position.y.toFixed(5)),
          Number(camera.position.z.toFixed(5)),
        ],
        target: [
          Number(controls.target.x.toFixed(5)),
          Number(controls.target.y.toFixed(5)),
          Number(controls.target.z.toFixed(5)),
        ],
        fov: FOV,
        viewportWidth: Math.max(1, Math.round(stage.clientWidth)),
        viewportHeight: Math.max(1, Math.round(stage.clientHeight)),
      },
      pause() {
        setPlaying(false);
        redraw();
        onChange?.();
      },
      pickJointAtClient,
      setHighlightedJoint() {},
      capturePng,
    };
  }

  async function restoreTicketView(ticket) {
    if (!ready || !ticket) return;
    if (ticket.pose?.clip && mixer && skinnedMesh) {
      const targetClip = String(ticket.pose.clip);
      if (targetClip === 'rest' || actionsById.has(targetClip)) {
        setClip(targetClip);
        if (targetClip !== 'rest' && activeAction) {
          const dur = activeAction.getClip?.()?.duration || 0;
          const t =
            typeof ticket.pose.time === 'number'
              ? ticket.pose.time
              : typeof ticket.pose.pose === 'number' && dur > 0
                ? ticket.pose.pose * dur
                : 0;
          activeAction.time = dur > 0 ? Math.max(0, Math.min(dur - 0.001, t)) : Math.max(0, t);
          mixer.update(0);
          updateSkinnedBillboards();
        }
        setPlaying(false);
      }
    }
    if (ticket.camera?.position?.length === 3 && ticket.camera?.target?.length === 3) {
      camera.position.set(...ticket.camera.position);
      controls.target.set(...ticket.camera.target);
      controls.update();
      sortCardsIfNeeded(true);
      redraw();
      onLink?.();
    }
  }

  return {
    view,
    handle,
    getAnnotationContext,
    restoreTicketView,
    setShowBones,
    getShowBones: () => showBones,
    setClip,
    setHighlightedJoint() {},
    playback: () =>
      ready
        ? {
            splat: true,
            bbsplat: true,
            joints: jointCount,
            clips: clipsList,
            clip: activeClipId,
            playing,
            loop: true,
            speed: playbackSpeed,
            sample: 0,
            status: variantLabel,
          }
        : null,
    dispose() {
      disposed = true;
      abort.abort();
      ready = false;
      scheduler.dispose();
      mixer?.stopAllAction();
      resizeObserver.disconnect();
      orbit.dispose();
      document.removeEventListener('visibilitychange', visibilityChanged);
      bbGeometry?.dispose();
      bbMaterial?.dispose();
      bbAtlasTex?.dispose();
      skeletonHelper?.dispose();
      for (const m of coreBasicMats) m.dispose();
      for (const m of coreLitMats) m.dispose();
      renderer.dispose();
      stage.remove();
    },
  };
}
