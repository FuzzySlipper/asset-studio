import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { raymarchHeightfield, sampleHeightTriangle, selectReliefLodSegments } from './decode.js';
import { RELIEF_FRAGMENT_SHADER, RELIEF_VERTEX_SHADER } from './shaders.js';
import type {
  ReliefDrape,
  ReliefGround,
  ReliefPickResult,
  ReliefTileData,
  ReliefTileStatus,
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
 * Builds a `segs × segs` PlaneGeometry rotated onto XZ with a `aSkirt` vertex attribute (`0` = surface)
 * plus optional 4-edge seam-wall skirts (`1` = top rim, `2` = dropped bottom edge) that seal walked
 * tiles cleanly against both adjacent tiles and the coarse continent raster.
 */
export function buildSkirtedTileGeometry(sizeUnits: number, segs: number, withSkirts = true): THREE.BufferGeometry {
  const base = new THREE.PlaneGeometry(sizeUnits, sizeUnits, segs, segs);
  base.rotateX(-Math.PI / 2);
  const posAttr = base.getAttribute('position') as THREE.BufferAttribute;
  const uvAttr = base.getAttribute('uv') as THREE.BufferAttribute;
  const idxAttr = base.getIndex()!;
  const cols = segs + 1;

  if (!withSkirts) {
    base.setAttribute('aSkirt', new THREE.Float32BufferAttribute(new Float32Array(posAttr.count), 1));
    return base;
  }

  const edgeVertsPerSide = cols;
  const extraVerts = edgeVertsPerSide * 4 * 2;
  const totalVerts = posAttr.count + extraVerts;
  const positions = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const skirts = new Float32Array(totalVerts);

  positions.set(posAttr.array as Float32Array, 0);
  uvs.set(uvAttr.array as Float32Array, 0);

  const origIdx = idxAttr.array;
  const skirtQuadCount = segs * 4;
  const indices = new Uint32Array(origIdx.length + skirtQuadCount * 6);
  indices.set(origIdx, 0);

  let vCursor = posAttr.count;
  let iCursor = origIdx.length;

  const appendEdge = (edgeIndices: number[]) => {
    const startV = vCursor;
    for (const srcI of edgeIndices) {
      const px = posAttr.getX(srcI);
      const py = posAttr.getY(srcI);
      const pz = posAttr.getZ(srcI);
      const ux = uvAttr.getX(srcI);
      const uy = uvAttr.getY(srcI);
      // Top skirt vertex (aSkirt = 1)
      positions[vCursor * 3] = px;
      positions[vCursor * 3 + 1] = py;
      positions[vCursor * 3 + 2] = pz;
      uvs[vCursor * 2] = ux;
      uvs[vCursor * 2 + 1] = uy;
      skirts[vCursor] = 1;
      vCursor += 1;
      // Bottom skirt vertex (aSkirt = 2)
      positions[vCursor * 3] = px;
      positions[vCursor * 3 + 1] = py;
      positions[vCursor * 3 + 2] = pz;
      uvs[vCursor * 2] = ux;
      uvs[vCursor * 2 + 1] = uy;
      skirts[vCursor] = 2;
      vCursor += 1;
    }
    for (let s = 0; s < edgeIndices.length - 1; s++) {
      const t0 = startV + s * 2;
      const b0 = t0 + 1;
      const t1 = t0 + 2;
      const b1 = t0 + 3;
      indices[iCursor++] = t0;
      indices[iCursor++] = b0;
      indices[iCursor++] = t1;
      indices[iCursor++] = t1;
      indices[iCursor++] = b0;
      indices[iCursor++] = b1;
    }
  };

  // North (row 0), South (row segs), West (col 0), East (col segs)
  const north: number[] = [];
  const south: number[] = [];
  const west: number[] = [];
  const east: number[] = [];
  for (let i = 0; i < cols; i++) {
    north.push(i);
    south.push(segs * cols + (cols - 1 - i));
    west.push((cols - 1 - i) * cols);
    east.push(i * cols + segs);
  }
  appendEdge(north);
  appendEdge(south);
  appendEdge(west);
  appendEdge(east);

  base.dispose();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setAttribute('aSkirt', new THREE.BufferAttribute(skirts, 1));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  return geo;
}

interface TileCacheEntry {
  key: string;
  tx: number;
  tz: number;
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  tex: THREE.DataTexture;
  data: ReliefTileData;
  segs: number;
  lastUsed: number;
}

/**
 * Mounts an on-demand Three.js displaced-grid heightfield relief viewer with:
 * - Swappable RGBA drape texture, contour ticks, and 2D CanvasTexture line overlays
 * - Instant float-texture A/B heightfield swap (`T` hotkey + `setBlendAB`)
 * - Distance-based LOD walked tile streaming with live LOD re-meshing, `maxCached` LRU/distance eviction,
 *   live `maskTex` coarse cutaway mask, skirt seam walls (`setSeamMarked`), and `onTileStatus` reporting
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
  let ownedMaskTex: THREE.DataTexture | null = null;

  const sharedUniforms = {
    drapeTex: { value: dummyTex as THREE.Texture },
    overlayTex: { value: dummyTex as THREE.Texture },
    coarseTex: { value: dummyTex as THREE.Texture },
    hasCoarse: { value: 0 },
    coarseHalfUnits: { value: 0 },
    worldHalfUnits: { value: 0 },
    hasDrape: { value: 0 },
    hasOverlay: { value: 0 },
    linesVisible: { value: 1 },
    contoursVisible: { value: options.showContours === false ? 0 : 1 },
    seamMarked: { value: options.seamMarked ? 1 : 0 },
    exag: { value: options.exaggeration ?? 6 },
    water: { value: 0 },
    unitScale: { value: 0.001 },
    skirtDropM: { value: 8 },
    gridShown: { value: options.showGrid ? 1 : 0 },
    gridSpacingUnits: { value: 16.384 },
    sunDir: { value: new THREE.Vector3(-0.6, 0.85, -0.5).normalize() },
    maskTex: { value: dummyTex as THREE.Texture },
    hasMask: { value: 0 },
    maskLowX: { value: 0 },
    maskLowZ: { value: 0 },
    maskCountX: { value: 0 },
    maskCountZ: { value: 0 },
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
  const tileMeshes = new Map<string, TileCacheEntry>();
  const tileInflight = new Set<string>();
  const geomPool = new Map<string, THREE.BufferGeometry>();
  let tileClock = 0;
  let tileStatus: ReliefTileStatus = { active: false, drawn: 0, cached: 0, loading: 0, lodSegments: 64 };

  let dirty = true;
  let disposed = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerDownXY: [number, number] | null = null;

  const emitTileStatus = (next: ReliefTileStatus) => {
    tileStatus = next;
    options.onTileStatus?.(next);
  };

  const getTileGeometry = (tileSizeUnits: number, segs: number): THREE.BufferGeometry => {
    const gKey = `${tileSizeUnits}:${segs}`;
    let geo = geomPool.get(gKey);
    if (!geo) {
      geo = buildSkirtedTileGeometry(tileSizeUnits, segs, true);
      geomPool.set(gKey, geo);
    }
    return geo;
  };

  const rebuildCutawayMask = (drawnTiles: TileCacheEntry[], tileSizeUnits: number) => {
    ownedMaskTex?.dispose();
    ownedMaskTex = null;
    if (drawnTiles.length === 0 || tileSizeUnits <= 0) {
      sharedUniforms.maskTex.value = dummyTex;
      sharedUniforms.hasMask.value = 0;
      return;
    }
    let minTx = Infinity;
    let maxTx = -Infinity;
    let minTz = Infinity;
    let maxTz = -Infinity;
    for (const e of drawnTiles) {
      if (e.tx < minTx) minTx = e.tx;
      if (e.tx > maxTx) maxTx = e.tx;
      if (e.tz < minTz) minTz = e.tz;
      if (e.tz > maxTz) maxTz = e.tz;
    }
    const countX = maxTx - minTx + 1;
    const countZ = maxTz - minTz + 1;
    const maskData = new Uint8Array(countX * countZ);
    for (const e of drawnTiles) {
      const ix = e.tx - minTx;
      const iz = e.tz - minTz;
      maskData[iz * countX + ix] = 255;
    }
    const tex = new THREE.DataTexture(maskData, countX, countZ, THREE.RedFormat, THREE.UnsignedByteType);
    tex.unpackAlignment = 1;
    tex.minFilter = THREE.NearestFilter;
    tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    ownedMaskTex = tex;

    const unitScale = groundA?.unitScale ?? 0.001;
    const sample = drawnTiles[0];
    const originX = sample.data.worldMinXM * unitScale - (sample.tx - minTx) * tileSizeUnits;
    const originZ = sample.data.worldMinZM * unitScale - (sample.tz - minTz) * tileSizeUnits;
    sharedUniforms.maskTex.value = tex;
    sharedUniforms.maskLowX.value = originX;
    sharedUniforms.maskLowZ.value = originZ;
    sharedUniforms.maskCountX.value = countX;
    sharedUniforms.maskCountZ.value = countZ;
    sharedUniforms.tileSpacingUnits.value = tileSizeUnits;
    sharedUniforms.hasMask.value = 1;
  };

  const evictExcessTiles = (maxCached: number) => {
    while (tileMeshes.size > maxCached) {
      let victim: TileCacheEntry | null = null;
      let worstScore = -1;
      for (const e of tileMeshes.values()) {
        if (e.mesh.visible) continue;
        const dx = e.mesh.position.x - controls.target.x;
        const dz = e.mesh.position.z - controls.target.z;
        const dist2 = dx * dx + dz * dz;
        const age = Math.max(1, tileClock - e.lastUsed);
        const score = dist2 * 0.7 + age * 0.3;
        if (score > worstScore) {
          worstScore = score;
          victim = e;
        }
      }
      if (!victim) break;
      tileGroup.remove(victim.mesh);
      victim.tex.dispose();
      victim.mat.dispose();
      tileMeshes.delete(victim.key);
    }
  };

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
    const targetSegs = selectReliefLodSegments(dist);
    if (dist > maxDist || showingB) {
      tileGroup.visible = false;
      for (const e of tileMeshes.values()) e.mesh.visible = false;
      rebuildCutawayMask([], 0);
      emitTileStatus({ active: false, drawn: 0, cached: tileMeshes.size, loading: tileInflight.size, lodSegments: targetSegs });
      dirty = true;
      return;
    }

    tileGroup.visible = true;
    const unitScale = groundA.unitScale ?? 0.001;
    const tileU = src.tileSizeM * unitScale;
    const centerTx = Math.floor(controls.target.x / tileU + 0.5);
    const centerTz = Math.floor(controls.target.z / tileU + 0.5);
    const radiusTiles = Math.max(1, Math.min(4, Math.ceil((dist * 1.6) / Math.max(1e-3, tileU))));
    const maxDrawn = src.maxDrawn ?? 48;
    const maxCached = Math.max(maxDrawn, src.maxCached ?? 80);

    // Collect candidate coords sorted nearest-first
    const candidates: Array<{ tx: number; tz: number; key: string; dist2: number }> = [];
    for (let dz = -radiusTiles; dz <= radiusTiles; dz++) {
      for (let dx = -radiusTiles; dx <= radiusTiles; dx++) {
        const tx = centerTx + dx;
        const tz = centerTz + dz;
        if (src.hasTile && !src.hasTile(tx, tz)) continue;
        candidates.push({ tx, tz, key: `${tx},${tz}`, dist2: dx * dx + dz * dz });
      }
    }
    candidates.sort((a, b) => a.dist2 - b.dist2);
    const wantedKeys = new Set(candidates.slice(0, maxDrawn).map((c) => c.key));

    // Toggle visibility + live LOD re-mesh of already-loaded tiles
    const drawn: TileCacheEntry[] = [];
    for (const entry of tileMeshes.values()) {
      const show = wantedKeys.has(entry.key);
      entry.mesh.visible = show;
      if (show) {
        entry.lastUsed = ++tileClock;
        const tileDist = Math.hypot(
          entry.mesh.position.x - camera.position.x,
          entry.mesh.position.z - camera.position.z,
        );
        const desiredSegs = selectReliefLodSegments(tileDist);
        if (entry.segs !== desiredSegs) {
          entry.mesh.geometry = getTileGeometry(entry.data.tileSizeM * unitScale, desiredSegs);
          entry.mat.uniforms.normalStep.value = (entry.data.side - 1) / desiredSegs;
          entry.segs = desiredSegs;
        }
        drawn.push(entry);
      }
    }

    evictExcessTiles(maxCached);
    rebuildCutawayMask(drawn, tileU);

    // Stream missing wanted tiles up to maxConcurrent
    for (const cand of candidates.slice(0, maxDrawn)) {
      if (tileMeshes.has(cand.key) || tileInflight.has(cand.key)) continue;
      if (tileInflight.size >= (src.maxConcurrent ?? 6)) break;
      tileInflight.add(cand.key);
      void src
        .loadTile(cand.tx, cand.tz)
        .then((tile) => {
          if (disposed || !tile) return;
          const tTex = makeFloatTexture(tile.data, tile.side, tile.side);
          const geo = getTileGeometry(tile.tileSizeM * unitScale, targetSegs);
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
              normalStep: { value: (tile.side - 1) / targetSegs },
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
          tileMeshes.set(cand.key, {
            key: cand.key,
            tx: cand.tx,
            tz: cand.tz,
            mesh,
            mat,
            tex: tTex,
            data: tile,
            segs: targetSegs,
            lastUsed: ++tileClock,
          });
          updateTiles();
        })
        .finally(() => {
          tileInflight.delete(cand.key);
          if (!disposed) {
            emitTileStatus({
              active: true,
              drawn: Array.from(tileMeshes.values()).filter((e) => e.mesh.visible).length,
              cached: tileMeshes.size,
              loading: tileInflight.size,
              lodSegments: targetSegs,
            });
          }
        });
    }

    emitTileStatus({
      active: true,
      drawn: drawn.length,
      cached: tileMeshes.size,
      loading: tileInflight.size,
      lodSegments: targetSegs,
    });
    dirty = true;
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
      sharedUniforms.coarseTex.value = texA;
      sharedUniforms.hasCoarse.value = 1;
      sharedUniforms.coarseHalfUnits.value = sideUnits * 0.5;
      sharedUniforms.worldHalfUnits.value = sideUnits * 0.5;

      if (!continentMesh || continentPixels.w !== ground.width || continentPixels.h !== ground.height) {
        if (continentMesh) {
          scene.remove(continentMesh);
          continentMesh.geometry.dispose();
        }
        const segX = Math.min(512, Math.max(2, ground.width - 1));
        const segZ = Math.min(512, Math.max(2, ground.height - 1));
        const geo = buildSkirtedTileGeometry(sideUnits, Math.min(segX, segZ), false);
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
      updateTiles();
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
      updateTiles();
      dirty = true;
    },
    toggleAB: () => {
      if (!groundB) return false;
      showingB = !showingB;
      blendAB = showingB ? 1 : 0;
      if (continentMat) continentMat.uniforms.blendAB.value = blendAB;
      seatTarget();
      updateTiles();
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
    setLinesVisible: (show) => {
      sharedUniforms.linesVisible.value = show ? 1 : 0;
      dirty = true;
    },
    setContoursVisible: (show) => {
      sharedUniforms.contoursVisible.value = show ? 1 : 0;
      dirty = true;
    },
    setSeamMarked: (marked) => {
      sharedUniforms.seamMarked.value = marked ? 1 : 0;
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
      updateTiles();
      dirty = true;
    },
    getView,
    getTileStatus: () => ({ ...tileStatus }),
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
      ownedMaskTex?.dispose();
      dummyTex.dispose();
      if (continentMesh) continentMesh.geometry.dispose();
      continentMat?.dispose();
      for (const entry of tileMeshes.values()) {
        entry.tex.dispose();
        entry.mat.dispose();
      }
      for (const geo of geomPool.values()) geo.dispose();
      controls.dispose();
      renderer.dispose();
      container.innerHTML = '';
    },
  };

  return handle;
}
