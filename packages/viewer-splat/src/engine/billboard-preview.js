import {
  AmbientLight,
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
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  NormalBlending,
  PerspectiveCamera,
  Scene,
  ShaderMaterial,
  SRGBColorSpace,
  TextureLoader,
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

    const { count, xyz } = bbData;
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

  function draw() {
    if (!ready || disposed) return;
    sortCardsIfNeeded(false);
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

  function fit(yawDeg = 0, pitchDeg = 6, zoomFactor = 1.38) {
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
        box.expandByObject(coreGroup);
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
      } else {
        variantLabel = `BBSplat (${bbData.count.toLocaleString()} × ${bbData.tilePx}px)`;
      }

      status.textContent = '';
      status.style.display = 'none';
      ready = true;
      resize();
      fit(0, 6);
      onChange?.();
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
    }
  }

  async function restoreTicketView(ticket) {
    if (!ready || !ticket) return;
    if (ticket.camera?.position?.length === 3 && ticket.camera?.target?.length === 3) {
      camera.position.set(...ticket.camera.position);
      controls.target.set(...ticket.camera.target);
      controls.update();
      sortCardsIfNeeded(true);
      redraw();
    }
  }

  return {
    view,
    handle,
    getAnnotationContext: () => null,
    restoreTicketView,
    setShowBones() {},
    getShowBones: () => false,
    setHighlightedJoint() {},
    playback: () =>
      ready
        ? {
            splat: true,
            bbsplat: true,
            joints: jointCount,
            clips: [],
            clip: 'rest',
            playing: false,
            loop: true,
            speed: 1,
            sample: 0,
            status: variantLabel,
          }
        : null,
    dispose() {
      disposed = true;
      abort.abort();
      ready = false;
      scheduler.dispose();
      resizeObserver.disconnect();
      orbit.dispose();
      document.removeEventListener('visibilitychange', visibilityChanged);
      bbGeometry?.dispose();
      bbMaterial?.dispose();
      bbAtlasTex?.dispose();
      for (const m of coreBasicMats) m.dispose();
      for (const m of coreLitMats) m.dispose();
      renderer.dispose();
      stage.remove();
    },
  };
}
