import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { raymarchHeightfield, sampleHeightTriangle, selectReliefLodSegments } from './decode.js';
import { RELIEF_FRAGMENT_SHADER, RELIEF_VERTEX_SHADER } from './shaders.js';
import type {
  ReliefDrape,
  ReliefGround,
  ReliefPickResult,
  ReliefTileData,
  ReliefViewerHandle,
  ReliefViewerOptions,
  ReliefViewState,
} from './types.js';

function makeFloatTexture(data: Float32Array, width: number, height: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RedFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function makeDummyTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat);
  tex.needsUpdate = true;
  return tex;
}

/**
 * Mounts an on-demand Three.js displaced-grid heightfield relief viewer with:
 * - Swappable RGBA drape texture / procedural contour bands / 2D CanvasTexture overlays
 * - Instant float-texture A/B heightfield swap (`T` hotkey + `setBlendAB`)
 * - Distance-based LOD walked tile streaming with coarse-surface cutaway mask
 * - Exact triangle-matched CPU ray-march picking & camera settle notification
 */
export function mountReliefViewer(container: HTMLElement, options: ReliefViewerOptions = {}): ReliefViewerHandle {
  const w = Math.max(1, container.clientWidth || 640);
  const h = Math.max(1, container.clientHeight || 420);

  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(w, h, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.style.cssText = 'width:100%;height:100%;display:block;';
  container.innerHTML = '';
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(options.background || '#0d131a');

  const camera = new THREE.PerspectiveCamera(45, w / h, 0.1, 8000);
  camera.position.set(0, 320, 420);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.49;

  const dummyTex = makeDummyTexture();
  const sharedUniforms = {
    drapeTex: { value: dummyTex as THREE.Texture },
    overlayTex: { value: dummyTex as THREE.Texture },
    hasDrape: { value: 0 },
    hasOverlay: { value: 0 },
    exag: { value: options.exaggeration ?? 6 },
    water: { value: 0 },
    unitScale: { value: 0.001 },
    gridShown: { value: options.showGrid ? 1 : 0 },
    gridSpacingUnits: { value: 16.384 },
    sunDir: { value: new THREE.Vector3(-0.6, 0.85, -0.5).normalize() },
    maskTex: { value: dummyTex as THREE.Texture },
    hasMask: { value: 0 },
    maskLowX: { value: 0 },
    maskLowZ: { value: 0 },
    maskCount: { value: 0 },
    tileSpacingUnits: { value: 0 },
  };

  let groundA: ReliefGround | null = null;
  let groundB: ReliefGround | null = null;
  let texA: THREE.DataTexture | null = null;
  let texB: THREE.DataTexture | null = null;
  let ownedDrapeTex: THREE.Texture | null = null;
  let ownedOverlayTex: THREE.Texture | null = null;
  let showingB = false;
  let blendAB = 0;

  let continentMesh: THREE.Mesh | null = null;
  let continentMat: THREE.ShaderMaterial | null = null;
  let continentPixels = { w: 0, h: 0 };

  const tileGroup = new THREE.Group();
  scene.add(tileGroup);
  const tileMeshes = new Map<string, { mesh: THREE.Mesh; tex: THREE.DataTexture; data: ReliefTileData; segs: number }>();
  const tileInflight = new Set<string>();
  const geomPool = new Map<string, THREE.PlaneGeometry>();

  let dirty = true;
  let disposed = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerDownXY: [number, number] | null = null;

  const getView = (): ReliefViewState => {
    const unitScale = groundA?.unitScale ?? 0.001;
    return {
      xM: controls.target.x / unitScale,
      zM: controls.target.z / unitScale,
      distanceUnits: camera.position.distanceTo(controls.target),
    };
  };

  const seatTarget = () => {
    const g = showingB && groundB ? groundB : groundA;
    if (!g) return;
    const unitScale = g.unitScale ?? 0.001;
    const halfU = g.worldSizeM * 0.5 * unitScale;
    const u = (controls.target.x + halfU) / (2 * halfU);
    const v = (controls.target.z + halfU) / (2 * halfU);
    if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
      const hM = sampleHeightTriangle(g.data, g.width, g.height, u, v);
      if (Number.isFinite(hM)) {
        controls.target.y = Math.max(hM, g.waterLevelM ?? 0) * unitScale * sharedUniforms.exag.value;
      }
    }
  };

  const updateTiles = () => {
    const src = options.tileSource;
    if (!src || !groundA) return;
    const dist = camera.position.distanceTo(controls.target);
    const maxDist = src.maxDistanceUnits ?? 140;
    if (dist > maxDist || showingB) {
      tileGroup.visible = false;
      sharedUniforms.hasMask.value = 0;
      dirty = true;
      return;
    }
    tileGroup.visible = true;
    const unitScale = groundA.unitScale ?? 0.001;
    const tileU = src.tileSizeM * unitScale;
    const centerTx = Math.floor(controls.target.x / tileU + 0.5);
    const centerTz = Math.floor(controls.target.z / tileU + 0.5);
    const radiusTiles = Math.max(1, Math.min(4, Math.ceil((dist * 1.4) / Math.max(1e-3, tileU))));
    const segs = selectReliefLodSegments(dist);

    for (let dz = -radiusTiles; dz <= radiusTiles; dz++) {
      for (let dx = -radiusTiles; dx <= radiusTiles; dx++) {
        const tx = centerTx + dx;
        const tz = centerTz + dz;
        if (src.hasTile && !src.hasTile(tx, tz)) continue;
        const key = `${tx},${tz}`;
        if (tileMeshes.has(key) || tileInflight.has(key)) continue;
        if (tileInflight.size >= (src.maxConcurrent ?? 6)) continue;
        tileInflight.add(key);
        void src
          .loadTile(tx, tz)
          .then((tile) => {
            if (disposed || !tile) return;
            const tTex = makeFloatTexture(tile.data, tile.side, tile.side);
            const gKey = `${tile.tileSizeM}:${segs}`;
            let geo = geomPool.get(gKey);
            if (!geo) {
              geo = new THREE.PlaneGeometry(tile.tileSizeM * unitScale, tile.tileSizeM * unitScale, segs, segs);
              geo.rotateX(-Math.PI / 2);
              geomPool.set(gKey, geo);
            }
            const mat = new THREE.ShaderMaterial({
              vertexShader: RELIEF_VERTEX_SHADER,
              fragmentShader: RELIEF_FRAGMENT_SHADER,
              uniforms: {
                ...sharedUniforms,
                hasMask: { value: 0 },
                heightTexA: { value: tTex },
                heightTexB: { value: tTex },
                blendAB: { value: 0 },
                hasB: { value: 0 },
                texWidth: { value: tile.side },
                texHeight: { value: tile.side },
                spacingUnits: { value: (tile.tileSizeM * unitScale) / Math.max(1, tile.side - 1) },
                normalStep: { value: (tile.side - 1) / segs },
              },
            });
            const mesh = new THREE.Mesh(geo, mat);
            mesh.frustumCulled = false;
            mesh.position.set(
              (tile.worldMinXM + tile.tileSizeM * 0.5) * unitScale,
              0,
              (tile.worldMinZM + tile.tileSizeM * 0.5) * unitScale,
            );
            tileGroup.add(mesh);
            tileMeshes.set(key, { mesh, tex: tTex, data: tile, segs });
            dirty = true;
          })
          .finally(() => {
            tileInflight.delete(key);
          });
      }
    }
  };

  controls.addEventListener('change', () => {
    dirty = true;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      if (!disposed) {
        updateTiles();
        options.onSettled?.(getView());
      }
    }, 150);
  });

  const resize = () => {
    if (disposed) return;
    const nw = Math.max(1, container.clientWidth || 640);
    const nh = Math.max(1, container.clientHeight || 420);
    camera.aspect = nw / nh;
    camera.updateProjectionMatrix();
    renderer.setSize(nw, nh, false);
    dirty = true;
  };
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
  ro?.observe(container);

  const pickAt = (clientX: number, clientY: number): ReliefPickResult | null => {
    const g = showingB && groundB ? groundB : groundA;
    if (!g) return null;
    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    const rc = new THREE.Raycaster();
    rc.setFromCamera(ndc, camera);
    return raymarchHeightfield(
      [rc.ray.origin.x, rc.ray.origin.y, rc.ray.origin.z],
      [rc.ray.direction.x, rc.ray.direction.y, rc.ray.direction.z],
      g.data,
      g.width,
      g.height,
      g.worldSizeM,
      g.unitScale ?? 0.001,
      sharedUniforms.exag.value,
      g.waterLevelM ?? 0,
    );
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button === 0) pointerDownXY = [e.clientX, e.clientY];
  };
  const onPointerUp = (e: PointerEvent) => {
    if (e.button !== 0 || !pointerDownXY) return;
    const dist = Math.hypot(e.clientX - pointerDownXY[0], e.clientY - pointerDownXY[1]);
    pointerDownXY = null;
    if (dist <= 4 && options.onPick) {
      options.onPick(pickAt(e.clientX, e.clientY));
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if ((e.key === 't' || e.key === 'T') && groundB) {
      e.preventDefault();
      handle.toggleAB();
    }
  };

  renderer.domElement.addEventListener('pointerdown', onPointerDown);
  renderer.domElement.addEventListener('pointerup', onPointerUp);
  window.addEventListener('keydown', onKeyDown);

  renderer.setAnimationLoop(() => {
    if (disposed) return;
    if (controls.update()) dirty = true;
    if (dirty) {
      dirty = false;
      renderer.render(scene, camera);
    }
  });

  const handle: ReliefViewerHandle = {
    renderer,
    scene,
    camera,
    setGroundA: (ground, opts) => {
      groundA = ground;
      texA?.dispose();
      texA = makeFloatTexture(ground.data, ground.width, ground.height);
      const unitScale = ground.unitScale ?? 0.001;
      const sideUnits = ground.worldSizeM * unitScale;
      sharedUniforms.unitScale.value = unitScale;
      sharedUniforms.water.value = ground.waterLevelM ?? 0;

      if (!continentMesh || continentPixels.w !== ground.width || continentPixels.h !== ground.height) {
        if (continentMesh) {
          scene.remove(continentMesh);
          continentMesh.geometry.dispose();
        }
        const segX = Math.min(512, Math.max(2, ground.width - 1));
        const segZ = Math.min(512, Math.max(2, ground.height - 1));
        const geo = new THREE.PlaneGeometry(sideUnits, sideUnits, segX, segZ);
        geo.rotateX(-Math.PI / 2);
        continentMat?.dispose();
        continentMat = new THREE.ShaderMaterial({
          vertexShader: RELIEF_VERTEX_SHADER,
          fragmentShader: RELIEF_FRAGMENT_SHADER,
          uniforms: {
            ...sharedUniforms,
            heightTexA: { value: texA },
            heightTexB: { value: texB ?? texA },
            blendAB: { value: blendAB },
            hasB: { value: texB ? 1 : 0 },
            texWidth: { value: ground.width },
            texHeight: { value: ground.height },
            spacingUnits: { value: sideUnits / Math.max(1, ground.width - 1) },
            normalStep: { value: 1 },
          },
        });
        continentMesh = new THREE.Mesh(geo, continentMat);
        continentMesh.frustumCulled = false;
        scene.add(continentMesh);
        continentPixels = { w: ground.width, h: ground.height };
      } else if (continentMat) {
        continentMat.uniforms.heightTexA.value = texA;
        continentMat.uniforms.spacingUnits.value = sideUnits / Math.max(1, ground.width - 1);
      }

      if (!opts?.preserveCamera) {
        controls.target.set(0, 0, 0);
        camera.position.set(0, sideUnits * 0.52, sideUnits * 0.68);
        seatTarget();
        controls.update();
      } else {
        seatTarget();
      }
      dirty = true;
    },
    setGroundB: (ground) => {
      groundB = ground;
      texB?.dispose();
      texB = ground ? makeFloatTexture(ground.data, ground.width, ground.height) : null;
      if (continentMat) {
        continentMat.uniforms.heightTexB.value = texB ?? texA ?? dummyTex;
        continentMat.uniforms.hasB.value = texB ? 1 : 0;
        if (!texB) {
          showingB = false;
          blendAB = 0;
          continentMat.uniforms.blendAB.value = 0;
        }
      }
      dirty = true;
    },
    setBlendAB: (blend) => {
      blendAB = Math.max(0, Math.min(1, blend));
      showingB = blendAB >= 0.5;
      if (continentMat) continentMat.uniforms.blendAB.value = blendAB;
      seatTarget();
      dirty = true;
    },
    toggleAB: () => {
      if (!groundB) return false;
      showingB = !showingB;
      blendAB = showingB ? 1 : 0;
      if (continentMat) continentMat.uniforms.blendAB.value = blendAB;
      seatTarget();
      dirty = true;
      options.onToggleAB?.(showingB);
      return showingB;
    },
    setDrape: (drape) => {
      ownedDrapeTex?.dispose();
      ownedDrapeTex = null;
      if (!drape) {
        sharedUniforms.drapeTex.value = dummyTex;
        sharedUniforms.hasDrape.value = 0;
      } else if ('isTexture' in drape && drape.isTexture) {
        sharedUniforms.drapeTex.value = drape;
        sharedUniforms.hasDrape.value = 1;
      } else {
        const d = drape as ReliefDrape;
        const tex = new THREE.DataTexture(d.data, d.width, d.height, THREE.RGBAFormat);
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.needsUpdate = true;
        ownedDrapeTex = tex;
        sharedUniforms.drapeTex.value = tex;
        sharedUniforms.hasDrape.value = 1;
      }
      dirty = true;
    },
    setOverlay: (overlay) => {
      ownedOverlayTex?.dispose();
      ownedOverlayTex = null;
      if (!overlay) {
        sharedUniforms.overlayTex.value = dummyTex;
        sharedUniforms.hasOverlay.value = 0;
      } else if ('isTexture' in overlay && overlay.isTexture) {
        sharedUniforms.overlayTex.value = overlay;
        sharedUniforms.hasOverlay.value = 1;
      } else {
        const tex = new THREE.CanvasTexture(overlay);
        tex.flipY = false;
        tex.needsUpdate = true;
        ownedOverlayTex = tex;
        sharedUniforms.overlayTex.value = tex;
        sharedUniforms.hasOverlay.value = 1;
      }
      dirty = true;
    },
    setExaggeration: (exag) => {
      sharedUniforms.exag.value = Math.max(0.5, Math.min(40, exag));
      seatTarget();
      dirty = true;
    },
    setShowGrid: (show) => {
      sharedUniforms.gridShown.value = show ? 1 : 0;
      dirty = true;
    },
    flyTo: (xM, zM, distanceUnits) => {
      const unitScale = groundA?.unitScale ?? 0.001;
      const nx = xM * unitScale;
      const nz = zM * unitScale;
      const offset = camera.position.clone().sub(controls.target);
      if (distanceUnits && distanceUnits > 0) {
        offset.setLength(distanceUnits);
      }
      controls.target.set(nx, controls.target.y, nz);
      seatTarget();
      camera.position.copy(controls.target).add(offset);
      controls.update();
      dirty = true;
    },
    getView,
    pickAt,
    dispose: () => {
      disposed = true;
      renderer.setAnimationLoop(null);
      if (settleTimer) clearTimeout(settleTimer);
      ro?.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      texA?.dispose();
      texB?.dispose();
      ownedDrapeTex?.dispose();
      ownedOverlayTex?.dispose();
      dummyTex.dispose();
      if (continentMesh) continentMesh.geometry.dispose();
      continentMat?.dispose();
      for (const entry of tileMeshes.values()) {
        entry.tex.dispose();
        (entry.mesh.material as THREE.Material).dispose();
      }
      for (const geo of geomPool.values()) geo.dispose();
      controls.dispose();
      renderer.dispose();
      container.innerHTML = '';
    },
  };

  return handle;
}
