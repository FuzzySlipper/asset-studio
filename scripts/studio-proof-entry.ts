import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import {
  createHuman,
  initMpfbPacksFromUrl,
  PARAMS,
  presetParams,
  type HumanModel,
  type HumanParams,
  type HumanQuality,
} from '@asset-studio/parahuman';
import {
  applyFaceLayersLive,
  createFaceCompositorState,
  DEFAULT_FACE_SELECTION,
  disposeFaceCompositorState,
  loadFacesIndex,
  type FaceLayerSelection,
} from '../packages/editors/src/parahuman-faces.js';
import {
  fetchWardrobeIndex,
  loadWardrobePiece,
  mountWardrobeOnHuman,
  unmountWardrobe,
  type LoadedWardrobePiece,
  type WardrobeIndex,
  type WardrobeSlot,
} from '../packages/editors/src/parahuman-wardrobe.js';
import {
  loadGlbAsset,
  retargetClipBetweenSkeletons,
  RetargetUtils,
  type LoadedGlbAsset,
} from '@asset-studio/motion';

interface GarmentTextureEntry {
  id: string;
  garment: string;
  slot: string;
  file: string;
  pixelated?: boolean;
}
interface GarmentsIndex {
  textures: GarmentTextureEntry[];
}

interface RenderRequest {
  id: string;
  lod: 'low' | 'medium';
  walkTime: number;
  tile: number;
  overlay?: boolean;
  recipe: {
    preset?: string;
    gender?: 'male' | 'female';
    quality?: HumanQuality;
    clothQuality?: HumanQuality;
    params?: Partial<HumanParams>;
    wardrobe?: Record<string, string>;
    garmentTextures?: Record<string, string>;
    faceLayers?: Partial<FaceLayerSelection>;
  };
}

let initialized = false;
let wardrobeIndex: WardrobeIndex | null = null;
let garmentsIndex: GarmentsIndex | null = null;
let walkGlb: LoadedGlbAsset | null = null;
let walkSkeleton: THREE.Skeleton | null = null;
let walkRestTransforms: ReturnType<typeof RetargetUtils.capture_bone_rest_transforms> = [];
let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
const pieceCache = new Map<string, LoadedWardrobePiece>();
const texLoader = new THREE.TextureLoader();

function findFirstSkeleton(root: THREE.Object3D): THREE.Skeleton | null {
  let found: THREE.Skeleton | null = null;
  root.traverse((obj) => {
    if (found) return;
    const sk = obj as THREE.SkinnedMesh;
    if (sk.isSkinnedMesh && sk.skeleton) found = sk.skeleton;
  });
  return found;
}

function makeCanaryHatPiece(): LoadedWardrobePiece {
  const geo = new THREE.BufferGeometry();
  const pos: number[] = [];
  const nrm: number[] = [];
  const idx: number[] = [];
  const segs = 24;
  const pushRing = (r: number, y: number, ny: number): number => {
    const base = pos.length / 3;
    for (let i = 0; i < segs; i++) {
      const a = (i * Math.PI * 2) / segs;
      const s = Math.sin(a), c = Math.cos(a);
      pos.push(c * r, y, s * r);
      const nl = Math.hypot(c, ny, s);
      nrm.push(c / nl, ny / nl, s / nl);
    }
    return base;
  };
  const connect = (r0: number, r1: number) => {
    for (let i = 0; i < segs; i++) {
      const n = (i + 1) % segs;
      idx.push(r0 + i, r1 + i, r0 + n, r0 + n, r1 + i, r1 + n);
    }
  };
  const brimOut = pushRing(0.165, 0.0, 0.4);
  const brimIn = pushRing(0.118, 0.012, 0.8);
  const crownMid = pushRing(0.114, 0.115, 0.1);
  const crownTop = pushRing(0.104, 0.13, 0.9);
  connect(brimOut, brimIn);
  connect(brimIn, crownMid);
  connect(crownMid, crownTop);
  const brimOutB = pushRing(0.165, -0.005, -0.9);
  const brimInB = pushRing(0.118, 0.008, -0.9);
  connect(brimInB, brimOutB);
  const cap = pos.length / 3;
  pos.push(0, 0.145, 0);
  nrm.push(0, 1, 0);
  for (let i = 0; i < segs; i++) {
    const n = (i + 1) % segs;
    idx.push(crownTop + i, cap, crownTop + n);
  }
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  geo.setIndex(idx);
  const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.16, 0.12, 0.09), roughness: 0.85, metalness: 0 });
  return {
    slot: 'hat',
    id: 'canary-brim-hat',
    meta: {
      id: 'canary-brim-hat',
      slot: 'hat',
      attach: { hairPolicy: 'tuck-crown', tuckCrownYM: 0.088, tuckCrownScale: 0.72 },
    },
    parts: [{ geometry: geo, material: mat }],
  };
}

function makeCanaryHolsterPiece(): LoadedWardrobePiece {
  const geo = new THREE.BoxGeometry(0.08, 0.18, 0.10);
  const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.24, 0.14, 0.08), roughness: 0.85, metalness: 0 });
  return {
    slot: 'holster',
    id: 'canary-holster',
    meta: {
      id: 'canary-holster',
      slot: 'holster',
      attach: {
        mode: 'bone-box',
        bone: 'hips',
        boxMinM: [-0.24, -0.18, -0.06],
        boxMaxM: [-0.14, 0.02, 0.06],
      },
    },
    parts: [{ geometry: geo, material: mat }],
  };
}

function loadTextureAsync(url: string, pixelated: boolean): Promise<THREE.Texture> {
  return new Promise((resolve, reject) => {
    texLoader.load(
      url,
      (tex) => {
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.flipY = false;
        if (pixelated) {
          tex.minFilter = THREE.NearestFilter;
          tex.magFilter = THREE.NearestFilter;
          tex.generateMipmaps = false;
        } else {
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.generateMipmaps = true;
        }
        tex.needsUpdate = true;
        resolve(tex);
      },
      undefined,
      reject,
    );
  });
}

async function applyGarmentTextures(
  human: HumanModel,
  garmentTextures: Record<string, string> | undefined,
): Promise<void> {
  if (!garmentTextures || !garmentsIndex) return;
  const slotMap: Array<{ slot: string; styleKey: keyof HumanParams; meshOverride?: string }> = [
    { slot: 'top', styleKey: 'outfit.top' },
    { slot: 'bottom', styleKey: 'outfit.bottom' },
    { slot: 'armor', styleKey: 'outfit.armor', meshOverride: 'garment.cuirass' },
    { slot: 'cloak', styleKey: 'outfit.cloak' },
  ];
  for (const { slot, styleKey, meshOverride } of slotMap) {
    const texId = garmentTextures[slot];
    if (!texId) continue;
    const entry = garmentsIndex.textures.find((t) => t.id === texId);
    if (!entry) continue;
    const gStyle = String(human.params[styleKey] ?? 'none');
    if (gStyle === 'none') continue;
    const candidates = meshOverride
      ? [meshOverride, 'armor.cuirass', `garment.${gStyle}`, ...Object.keys(human.meshes).filter((k) => k.includes('cuirass'))]
      : slot === 'cloak'
        ? [`garment.${gStyle}`, 'garment.cloak']
        : [`garment.${gStyle}`];
    let mesh: THREE.Mesh | undefined;
    for (const name of candidates) {
      if (human.meshes[name]) {
        mesh = human.meshes[name];
        break;
      }
    }
    if (!mesh) continue;
    const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial | undefined;
    if (!mat) continue;
    const tex = await loadTextureAsync(`/data/garments/${entry.file}`, Boolean(entry.pixelated));
    mat.map = tex;
    mat.color.setHex(0xffffff);
    if (slot === 'armor') {
      mat.metalness = Math.min(mat.metalness, 0.55);
      mat.roughness = Math.max(mat.roughness, 0.35);
    }
    mat.needsUpdate = true;
  }
}

async function ensureInit(tile: number): Promise<void> {
  if (initialized) return;
  await initMpfbPacksFromUrl('/data/packs');
  wardrobeIndex = await fetchWardrobeIndex('/data/wardrobe');
  const gRes = await fetch('/data/garments/index.json');
  garmentsIndex = (await gRes.json()) as GarmentsIndex;
  await loadFacesIndex('/data/faces');

  const clipRes = await fetch('/clips/mixamo_walking.glb');
  const clipBuf = await clipRes.arrayBuffer();
  walkGlb = await loadGlbAsset(clipBuf, 'mixamo_walking.glb');
  walkSkeleton = findFirstSkeleton(walkGlb.scene);
  if (walkSkeleton) {
    walkGlb.scene.updateMatrixWorld(true);
    walkRestTransforms = RetargetUtils.capture_bone_rest_transforms(walkSkeleton);
  }

  renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setSize(tile, tile, false);
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  document.body.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  scene.background = new THREE.Color('#131b24');
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.7;
  pmrem.dispose();

  const key = new THREE.DirectionalLight(0xfff7eb, 2.4);
  key.position.set(2.5, 5.5, 3.6);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  scene.add(key);

  const rim = new THREE.DirectionalLight(0xd9e6ff, 1.0);
  rim.position.set(-2.6, 3.0, -5.0);
  scene.add(rim);

  const hemi = new THREE.HemisphereLight(0x9eadcf, 0x57524d, 0.85);
  scene.add(hemi);

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(24, 24),
    new THREE.MeshStandardMaterial({ color: '#5c616b', roughness: 0.9, metalness: 0 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  initialized = true;
}

function boneWorldPos(human: HumanModel, names: string[], fallback: THREE.Vector3): THREE.Vector3 {
  human.root.updateMatrixWorld(true);
  const out = new THREE.Vector3();
  for (const name of names) {
    let hit: THREE.Object3D | null = null;
    human.root.traverse((o) => {
      if (!hit && o.name === name) hit = o;
    });
    if (hit) {
      (hit as THREE.Object3D).getWorldPosition(out);
      return out;
    }
  }
  return fallback.clone();
}

function renderView(
  camera: THREE.PerspectiveCamera,
  target: THREE.Vector3,
  aroundDeg: number,
  pitchDeg: number,
  dist: number,
  aimY: number,
): HTMLCanvasElement {
  const aim = new THREE.Vector3(target.x, target.y + aimY, target.z);
  const around = THREE.MathUtils.degToRad(aroundDeg);
  const pitch = THREE.MathUtils.degToRad(pitchDeg);
  camera.position.set(
    aim.x + dist * Math.cos(pitch) * Math.sin(around),
    aim.y + dist * Math.sin(pitch),
    aim.z + dist * Math.cos(pitch) * Math.cos(around),
  );
  camera.lookAt(aim);
  camera.updateMatrixWorld(true);
  renderer!.render(scene!, camera);

  const snap = document.createElement('canvas');
  snap.width = renderer!.domElement.width;
  snap.height = renderer!.domElement.height;
  snap.getContext('2d')!.drawImage(renderer!.domElement, 0, 0);
  return snap;
}

(window as unknown as Record<string, unknown>).__renderCharacter = async (req: RenderRequest): Promise<string> => {
  await ensureInit(req.tile);
  const r = req.recipe;
  const baseParams = r.preset ? presetParams(r.preset) : {};
  const genderPatch =
    r.gender === 'female'
      ? { 'body.gender': 0 }
      : r.gender === 'male'
        ? { 'body.gender': 1 }
        : {};
  const mergedParams: Record<string, unknown> = {
    ...baseParams,
    ...genderPatch,
    ...(r.params ?? {}),
  };
  for (const def of PARAMS as ReadonlyArray<{ id: string; min?: number; max?: number }>) {
    if (typeof def.min === 'number' && typeof def.max === 'number' && typeof mergedParams[def.id] === 'number') {
      const v = mergedParams[def.id] as number;
      mergedParams[def.id] = Math.max(def.min, Math.min(def.max, v));
    }
  }

  const quality: HumanQuality = req.lod === 'low' ? 'low' : 'medium';
  const human = createHuman({
    params: mergedParams as Partial<HumanParams>,
    quality,
    clothQuality: quality,
    surfaceMode: 'styled',
    textures: true,
    seed: 1,
  });
  scene!.add(human.root);

  await applyGarmentTextures(human, r.garmentTextures);

  const faceState = createFaceCompositorState();
  if (r.faceLayers) {
    const sel: FaceLayerSelection = { ...DEFAULT_FACE_SELECTION, ...r.faceLayers };
    await applyFaceLayersLive(human, human.params, sel, '/data/faces', faceState);
  }

  // Load & mount wardrobe pieces
  const activePieces: Partial<Record<WardrobeSlot, LoadedWardrobePiece>> = {};
  if (r.wardrobe && wardrobeIndex) {
    for (const [slot, pieceId] of Object.entries(r.wardrobe)) {
      if (!pieceId) continue;
      if (req.overlay && slot === 'hat' && pieceId === 'canary-brim-hat') {
        activePieces[slot] = makeCanaryHatPiece();
        continue;
      }
      if (req.overlay && slot === 'holster' && pieceId === 'canary-holster') {
        activePieces[slot] = makeCanaryHolsterPiece();
        continue;
      }
      const key = `${slot}:${pieceId}`;
      let loaded = pieceCache.get(key);
      if (!loaded) {
        const entry = wardrobeIndex.pieces.find((p) => p.slot === slot && p.id === pieceId);
        if (!entry) continue;
        loaded = await loadWardrobePiece('/data/wardrobe', slot, pieceId, entry);
        pieceCache.set(key, loaded);
      }
      activePieces[slot] = loaded;
    }
  }
  const mounted = mountWardrobeOnHuman(human, activePieces, {}, false, true, {
    beardColor: r.faceLayers?.facialHairColor || r.faceLayers?.browColor || String(human.params['style.hairColor'] ?? '#5a4030'),
    hairColor: String(human.params['style.hairColor'] ?? '#5a4030'),
  });

  // Capture rest transforms in A-pose BEFORE posing to T-pose for clean Mixamo retargeting
  human.root.updateMatrixWorld(true);
  const targetSkel = human.skeleton.skeleton;
  const targetRestTransforms = RetargetUtils.capture_bone_rest_transforms(targetSkel);

  const camera = new THREE.PerspectiveCamera(38, 1, 0.02, 100);

  // 1 & 2: Rest T-pose front + Head & Shoulders close-up
  human.setPose('t-pose');
  const restPelvis = boneWorldPos(human, ['pelvis', 'hips', 'mixamorig:Hips'], new THREE.Vector3(0, 0.94, 0));
  const restHead = boneWorldPos(human, ['head', 'mixamorig:Head'], new THREE.Vector3(0, 1.54, 0));
  const tileFront = renderView(camera, restPelvis, 0, 5, 2.75, 0.0);
  const tileCloseup = renderView(camera, restHead, 16, 5, 0.96, -0.02);

  // 3 & 4: Mixamo Walking clip retargeted onto human's MPFB2 skeleton at walkTime
  human.setPose('a-pose');
  human.root.updateMatrixWorld(true);
  if (walkGlb && walkSkeleton && walkGlb.animations.length > 0) {
    const rawClip = walkGlb.animations[0];
    const ret = retargetClipBetweenSkeletons(
      rawClip,
      walkGlb.scene,
      walkSkeleton,
      human.root,
      targetSkel,
      {
        fps: 30,
        clipName: 'walk',
        sourceRestTransforms: walkRestTransforms,
        targetRestTransforms,
      },
    );
    const mixer = new THREE.AnimationMixer(human.root);
    const action = mixer.clipAction(ret.clip);
    action.play();
    mixer.setTime(req.walkTime);
    human.root.updateMatrixWorld(true);
  }
  const walkPelvis = boneWorldPos(human, ['pelvis', 'hips', 'mixamorig:Hips'], new THREE.Vector3(0, 0.94, 0));
  const tileWalkFront = renderView(camera, walkPelvis, 32, 10, 2.75, 0.0);
  const tileWalkBack = renderView(camera, walkPelvis, 152, 10, 2.75, 0.0);

  // Composite 2x2 sheet (matching parahuman_proof.rs 1924x1924 layout)
  const gap = 4;
  const sheet = document.createElement('canvas');
  sheet.width = req.tile * 2 + gap;
  sheet.height = req.tile * 2 + gap;
  const ctx = sheet.getContext('2d')!;
  ctx.fillStyle = '#1c2026';
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.drawImage(tileFront, 0, 0);
  ctx.drawImage(tileCloseup, req.tile + gap, 0);
  ctx.drawImage(tileWalkFront, 0, req.tile + gap);
  ctx.drawImage(tileWalkBack, req.tile + gap, req.tile + gap);

  const dataUrl = sheet.toDataURL('image/png');

  unmountWardrobe(mounted);
  disposeFaceCompositorState(faceState);
  scene!.remove(human.root);
  human.dispose();

  return dataUrl;
};
