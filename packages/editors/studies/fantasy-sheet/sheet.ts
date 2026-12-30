/** Draws fantasy parts (tusks, horns, wings, tails, morphs) across body kernels from four angles. */
import {
  ACESFilmicToneMapping,
  Bone,
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  Float32BufferAttribute,
  Mesh,
  MeshStandardMaterial,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  SphereGeometry,
  Uint16BufferAttribute,
  Vector3,
  WebGLRenderer,
  type Texture,
} from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import {
  createHuman,
  initGnmPackFromUrl,
  initMetaHumanPackFromUrl,
  initMpfbPacksFromUrl,
  presetParams,
  type ExpressionWeights,
  type HumanModel,
  type HumanParams,
  type HumanQuality,
} from '@asset-studio/parahuman';
import { defaultPaint } from '@asset-studio/parahuman/paint';
import { DEFAULT_FACE_SELECTION } from '../../src/parahuman-faces';
import { createFigurePainter } from '../../src/parahuman-paint';
import {
  mountWardrobeOnHuman,
  unmountWardrobe,
  updateWardrobeSecondaryMotion,
  type LoadedWardrobePiece,
  type MountedWardrobeState,
} from '../../src/parahuman-wardrobe';

export interface FantasyRow {
  label: string;
  params: Partial<HumanParams>;
  quality: HumanQuality;
  paint: boolean;
  camera: 'head' | 'full' | 'lower';
  expressions?: ExpressionWeights;
  /** Optional expression applied only on the last view column (e.g. jaw-open tusks check). */
  openMouthOnLast?: boolean;
  /** Optional locomotion snapshot applied on the last view column (e.g. mid-slither or mid-scuttle). */
  motionOnLast?: { timeSec: number; speed: number };
  /** Optional procedural custom non-human replacement head fixture mounted into wardrobe `slot: 'head'`. */
  customHead?: 'dragon' | 'mantis';
}

/** Turn in degrees (0 = front, 90 = left, 180 = back), distance in m, pitch down factor, vertical lift over focus. */
export type View = [turn: number, distance: number, down: number, lift: number];

const SIZE = 420;
let renderer: WebGLRenderer | null = null;
let room: Texture;

export async function load(basis: string): Promise<void> {
  await initMpfbPacksFromUrl('/packs');
  const own = basis === 'gnm' ? initGnmPackFromUrl : basis === 'metahuman' ? initMetaHumanPackFromUrl : null;
  if (own && !(await own('/packs'))) {
    throw new Error(`No ${basis} pack. Set PARAHUMAN_PACK_DIR to where the packs are.`);
  }
}

function stripNonPosNorm(src: BufferGeometry): BufferGeometry {
  const g = src.clone();
  for (const key of Object.keys(g.attributes)) {
    if (key !== 'position' && key !== 'normal') g.deleteAttribute(key);
  }
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  return g;
}

/** Build a sculpted long-snouted Dragonborn replacement head fixture (`slot: 'head'`) to verify isotropic neck-anchored fitting + jaw hinge. */
function makeDragonHeadFixture(): LoadedWardrobePiece {
  const scaleGeoms: BufferGeometry[] = [];
  const hornGeoms: BufferGeometry[] = [];
  const eyeGeoms: BufferGeometry[] = [];
  const toothGeoms: BufferGeometry[] = [];

  // Neck collar cylinder at bottom (y = 0..0.085) flaring smoothly down over the human neck
  const collar = new CylinderGeometry(0.068, 0.076, 0.085, 20);
  collar.translate(0, 0.042, -0.005);
  scaleGeoms.push(stripNonPosNorm(collar));

  // Cranium dome
  const skull = new SphereGeometry(0.095, 16, 12);
  skull.scale(0.95, 0.92, 1.15);
  skull.translate(0, 0.135, 0.005);
  scaleGeoms.push(stripNonPosNorm(skull));

  // Long tapered upper snout protruding +22 cm forward (tests zero skull-box squashing!)
  const snout = new CylinderGeometry(0.038, 0.072, 0.19, 14);
  snout.rotateX(Math.PI * 0.5);
  snout.scale(1.0, 0.72, 1.0);
  snout.translate(0, 0.132, 0.145);
  scaleGeoms.push(stripNonPosNorm(snout));

  // Nostril tip dome
  const nose = new SphereGeometry(0.038, 12, 10);
  nose.scale(1.05, 0.75, 1.0);
  nose.translate(0, 0.134, 0.235);
  scaleGeoms.push(stripNonPosNorm(nose));

  // Pronounced reptilian brow ridges
  for (const s of [-1, 1]) {
    const brow = new CylinderGeometry(0.016, 0.024, 0.11, 10);
    brow.rotateX(Math.PI * 0.44);
    brow.rotateZ(s * 0.18);
    brow.translate(s * 0.056, 0.182, 0.078);
    scaleGeoms.push(stripNonPosNorm(brow));
  }

  // Articulated lower jaw (sits below jawPivotFrac ~0.38 so synthesized jaw hinge opens cleanly!)
  const jaw = new CylinderGeometry(0.030, 0.062, 0.175, 14);
  jaw.rotateX(Math.PI * 0.5);
  jaw.scale(0.92, 0.58, 1.0);
  jaw.translate(0, 0.078, 0.125);
  scaleGeoms.push(stripNonPosNorm(jaw));

  const chin = new SphereGeometry(0.030, 10, 8);
  chin.scale(1.0, 0.65, 1.1);
  chin.translate(0, 0.076, 0.210);
  scaleGeoms.push(stripNonPosNorm(chin));

  // Swept occipital horns & jawline cheek spikes
  for (const s of [-1, 1]) {
    const mainHorn = new ConeGeometry(0.024, 0.19, 10);
    mainHorn.rotateX(-Math.PI * 0.34);
    mainHorn.rotateZ(-s * 0.30);
    mainHorn.translate(s * 0.088, 0.232, -0.078);
    hornGeoms.push(stripNonPosNorm(mainHorn));

    const cheekHorn = new ConeGeometry(0.015, 0.095, 8);
    cheekHorn.rotateX(-Math.PI * 0.45);
    cheekHorn.rotateZ(-s * 0.48);
    cheekHorn.translate(s * 0.095, 0.105, -0.035);
    hornGeoms.push(stripNonPosNorm(cheekHorn));

    // Glowing reptilian eyes (marked noTint so skinTone tint doesn't overwrite eye glow!)
    const eye = new SphereGeometry(0.019, 12, 10);
    eye.translate(s * 0.056, 0.160, 0.092);
    eyeGeoms.push(stripNonPosNorm(eye));

    // Upper & lower fangs
    const uFang = new ConeGeometry(0.006, 0.026, 6);
    uFang.rotateX(Math.PI);
    uFang.translate(s * 0.030, 0.098, 0.195);
    toothGeoms.push(stripNonPosNorm(uFang));

    const lFang = new ConeGeometry(0.005, 0.020, 6);
    lFang.translate(s * 0.026, 0.096, 0.172);
    toothGeoms.push(stripNonPosNorm(lFang));
  }

  const skinMat = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.48, metalness: 0.08 });
  const hornMat = new MeshStandardMaterial({ color: 0x2d2622, roughness: 0.42 });
  hornMat.userData.noTint = true;
  const eyeMat = new MeshStandardMaterial({ color: 0xf59e0b, emissive: 0xd97706, emissiveIntensity: 0.9, roughness: 0.2 });
  eyeMat.userData.noTint = true;
  const toothMat = new MeshStandardMaterial({ color: 0xf0ead6, roughness: 0.3 });
  toothMat.userData.noTint = true;

  return {
    slot: 'head',
    id: 'dragon-head',
    meta: {
      id: 'dragon-head',
      slot: 'head',
      tintable: true,
      tintFrom: 'skinTone',
      tintParity: 'skin',
      fit: { targetHeightM: 0.265 },
      attach: { mode: 'head-replace', neckBandFrac: 0.20, jawPivotFrac: 0.38 },
    },
    parts: [
      { geometry: mergeGeometries(scaleGeoms)!, material: skinMat },
      { geometry: mergeGeometries(hornGeoms)!, material: hornMat },
      { geometry: mergeGeometries(eyeGeoms)!, material: eyeMat },
      { geometry: mergeGeometries(toothGeoms)!, material: toothMat },
    ],
  };
}

/** Build a sleek narrow pre-skinned Mantis / Insectoid replacement head (`mandible_l/r` + `antenna_l/r` bones). */
function makeMantisHeadFixture(): LoadedWardrobePiece {
  const bRoot = new Bone(); bRoot.name = 'head_root';
  const bMandL = new Bone(); bMandL.name = 'mandible_l';
  const bMandR = new Bone(); bMandR.name = 'mandible_r';
  const bAntL = new Bone(); bAntL.name = 'antenna_l';
  const bAntR = new Bone(); bAntR.name = 'antenna_r';
  const bones = [bRoot, bMandL, bMandR, bAntL, bAntR];
  const parents = [-1, 0, 0, 0, 0];
  const boneWorldPos: [number, number, number][] = [
    [0, 0.04, 0],
    [0.028, 0.055, 0.068],
    [-0.028, 0.055, 0.068],
    [0.028, 0.195, 0.032],
    [-0.028, 0.195, 0.032],
  ];

  const tagSkin = (raw: BufferGeometry, boneIdx: number): BufferGeometry => {
    const g = stripNonPosNorm(raw);
    const nv = g.getAttribute('position').count;
    const si = new Uint16Array(nv * 4);
    const sw = new Float32Array(nv * 4);
    for (let i = 0; i < nv; i++) {
      si[i * 4] = boneIdx;
      sw[i * 4] = 1;
    }
    g.setAttribute('skinIndex', new Uint16BufferAttribute(si, 4));
    g.setAttribute('skinWeight', new Float32BufferAttribute(sw, 4));
    return g;
  };

  const chitinGeoms: BufferGeometry[] = [];
  const eyeGeoms: BufferGeometry[] = [];

  // Narrow armored neck collar + sleek triangular mantis head (narrower than a human head -> proves region 1 is cleanly gone!)
  const collar = new CylinderGeometry(0.056, 0.066, 0.082, 18);
  collar.translate(0, 0.040, 0);
  chitinGeoms.push(tagSkin(collar, 0));

  const head = new ConeGeometry(0.088, 0.185, 12);
  head.rotateX(Math.PI);
  head.scale(1.05, 1.0, 0.88);
  head.translate(0, 0.135, 0.015);
  chitinGeoms.push(tagSkin(head, 0));

  const crest = new ConeGeometry(0.045, 0.09, 8);
  crest.rotateX(-0.35);
  crest.translate(0, 0.22, -0.02);
  chitinGeoms.push(tagSkin(crest, 0));

  // Large bulbous faceted compound eyes protruding laterally
  for (const s of [-1, 1]) {
    const eye = new SphereGeometry(0.046, 16, 12);
    eye.scale(0.88, 1.15, 0.92);
    eye.translate(s * 0.072, 0.168, 0.038);
    eyeGeoms.push(tagSkin(eye, 0));

    // Articulated serrated mandibles (bound to mandible_l / mandible_r -> flare on mouth_open!)
    const mandIdx = s > 0 ? 1 : 2;
    const mBase = new ConeGeometry(0.016, 0.095, 8);
    mBase.rotateX(Math.PI * 0.72);
    mBase.rotateZ(s * 0.34);
    mBase.translate(s * 0.036, 0.040, 0.096);
    chitinGeoms.push(tagSkin(mBase, mandIdx));

    // Swept sensory antennae (bound to antenna_l / antenna_r -> sway via secondary motion!)
    const antIdx = s > 0 ? 3 : 4;
    const a1 = new CylinderGeometry(0.004, 0.008, 0.15, 8);
    a1.rotateX(0.35);
    a1.rotateZ(-s * 0.38);
    a1.translate(s * 0.056, 0.258, 0.055);
    chitinGeoms.push(tagSkin(a1, antIdx));
    const a2 = new CylinderGeometry(0.0015, 0.004, 0.14, 8);
    a2.rotateX(0.95);
    a2.rotateZ(-s * 0.52);
    a2.translate(s * 0.112, 0.325, 0.118);
    chitinGeoms.push(tagSkin(a2, antIdx));
  }

  const chitinMat = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.36, metalness: 0.18 });
  const eyeMat = new MeshStandardMaterial({ color: 0x161922, emissive: 0x0f766e, emissiveIntensity: 0.45, roughness: 0.14, metalness: 0.35 });
  eyeMat.userData.noTint = true;

  return {
    slot: 'head',
    id: 'mantis-head',
    meta: {
      id: 'mantis-head',
      slot: 'head',
      tintable: true,
      tintFrom: 'skinTone',
      tintParity: 'skin',
      fit: { targetHeightM: 0.33 },
      attach: { mode: 'head-replace', neckBandFrac: 0.16 },
    },
    parts: [
      { geometry: mergeGeometries(chitinGeoms)!, material: chitinMat, sourceBones: bones, sourceBoneParents: parents, sourceBoneWorldPos: boneWorldPos },
      { geometry: mergeGeometries(eyeGeoms)!, material: eyeMat, sourceBones: bones, sourceBoneParents: parents, sourceBoneWorldPos: boneWorldPos },
    ],
  };
}

async function buildFigure({ params, quality, paint, expressions, customHead }: FantasyRow): Promise<{ human: HumanModel; mounted: MountedWardrobeState | null }> {
  const human = createHuman({
    params: {
      ...presetParams('mpfb-wayfarer'),
      'outfit.top': 'none',
      'outfit.bottom': 'loincloth',
      'outfit.armor': 'none',
      'outfit.belt': 'none',
      'outfit.cloak': 'none',
      'outfit.shoes': 'barefoot',
      'outfit.hat': 'none',
      ...params,
    },
    quality,
    textures: true,
    previewWear: false,
  });
  let mounted: MountedWardrobeState | null = null;
  if (customHead) {
    const piece = customHead === 'dragon' ? makeDragonHeadFixture() : makeMantisHeadFixture();
    mounted = mountWardrobeOnHuman(human, { head: piece });
  }
  if (expressions) {
    human.setExpressions(expressions);
  }
  if (paint) {
    const painter = createFigurePainter({ figure: () => human, face: () => DEFAULT_FACE_SELECTION });
    painter.set(defaultPaint());
    await painter.ready();
  }
  return { human, mounted };
}

export async function draw(
  row: FantasyRow,
  views: View[],
): Promise<{ png: string; bones: number; partTris: Record<string, number> }> {
  const { human, mounted } = await buildFigure(row);
  const morph = human.kernel.evaluateMorph(human.params);
  const eye = morph.eyeL.center;
  const h = morph.heightM || 1.78;
  if (!renderer) {
    renderer = new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFSoftShadowMap;
    renderer.setSize(2 * SIZE, 2 * SIZE);
    room = new PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
  }

  const scene = new Scene();
  const key = new DirectionalLight(0xfff3e2, 2.25);
  const rim = new DirectionalLight(0xbcd4ff, 1.05);
  const backFill = new DirectionalLight(0xe4e8f0, 0.7);
  scene.background = new Color('#475257');
  scene.environment = room;
  scene.environmentIntensity = 0.55;

  const focusY = row.camera === 'head' ? eye[1] : row.camera === 'lower' ? h * 0.48 : h * 0.54;
  const focusZ = row.camera === 'head' ? eye[2] - 0.065 : row.camera === 'lower' ? -0.35 : -0.04;
  const shadowSpan = row.camera === 'head' ? 0.6 : row.camera === 'lower' ? 2.4 : 1.8;
  key.position.set(-1.8, focusY + 1.8, 2.8);
  key.target.position.set(0, focusY, 0);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, {
    left: -shadowSpan,
    right: shadowSpan,
    top: shadowSpan,
    bottom: -shadowSpan,
  });
  key.shadow.bias = -0.0003;
  key.shadow.normalBias = 0.003;
  rim.position.set(2.4, focusY + 1.2, -2.6);
  backFill.position.set(-1.6, focusY + 0.6, -2.2);
  scene.add(key, key.target, rim, backFill, human.root);

  human.root.traverse((o) => {
    if (o instanceof Mesh) {
      o.castShadow = o.receiveShadow = true;
      o.frustumCulled = false;
    }
  });
  human.root.updateMatrixWorld(true);

  const sheet = document.createElement('canvas');
  const pen = sheet.getContext('2d')!;
  sheet.width = SIZE * views.length;
  sheet.height = SIZE;

  const fov = row.camera === 'head' ? 19 : row.camera === 'lower' ? 32 : 28;
  for (const [i, [turn, distance, down, lift]] of views.entries()) {
    if (row.openMouthOnLast) {
      human.setExpressions(i === views.length - 1 ? { ...(row.expressions ?? {}), mouth_open: 0.9 } : (row.expressions ?? {}));
      if (mounted) updateWardrobeSecondaryMotion(mounted, i === views.length - 1 ? 0.35 : 0, i === views.length - 1 ? 0.75 : 0);
      human.root.updateMatrixWorld(true);
    }
    if (row.motionOnLast) {
      if (i === views.length - 1) {
        human.updateFantasyMotion(row.motionOnLast.timeSec, { speed: row.motionOnLast.speed });
      } else {
        human.resetFantasyMotion();
      }
      human.root.updateMatrixWorld(true);
    }
    const camera = new PerspectiveCamera(fov, 1, 0.02, 30);
    const a = (turn * Math.PI) / 180;
    const at = new Vector3(0, focusY + lift, focusZ);
    camera.position.set(at.x + Math.sin(a) * distance, at.y + down * distance, at.z + Math.cos(a) * distance);
    camera.lookAt(at);
    renderer.render(scene, camera);
    pen.drawImage(renderer.domElement, i * SIZE, 0, SIZE, SIZE);
    if (row.openMouthOnLast && i === views.length - 1) {
      pen.font = '15px sans-serif';
      pen.lineWidth = 3;
      pen.strokeStyle = '#000';
      pen.strokeText('mouth_open=0.9', i * SIZE + 10, SIZE - 14);
      pen.fillStyle = '#fde68a';
      pen.fillText('mouth_open=0.9', i * SIZE + 10, SIZE - 14);
    }
    if (row.motionOnLast && i === views.length - 1) {
      pen.font = '15px sans-serif';
      pen.lineWidth = 3;
      pen.strokeStyle = '#000';
      pen.strokeText(`locomotion speed=${row.motionOnLast.speed}`, i * SIZE + 10, SIZE - 14);
      pen.fillStyle = '#fde68a';
      pen.fillText(`locomotion speed=${row.motionOnLast.speed}`, i * SIZE + 10, SIZE - 14);
    }
  }

  pen.font = 'bold 18px sans-serif';
  pen.lineWidth = 4;
  pen.strokeStyle = '#000';
  pen.strokeText(row.label, 10, 26);
  pen.fillStyle = '#fff';
  pen.fillText(row.label, 10, 26);

  const partTris: Record<string, number> = {};
  for (const name of [
    'head.tusks',
    'fantasy.horns',
    'fantasy.wings',
    'fantasy.wings.claws',
    'fantasy.wings.membrane',
    'fantasy.wings.feathers',
    'fantasy.tail',
    'fantasy.tail.accent',
    'fantasy.lower',
    'fantasy.lower.accent',
  ]) {
    const m = human.meshes[name] as Mesh | undefined;
    if (m?.geometry.index) partTris[name] = Math.round(m.geometry.index.count / 3);
  }
  const bones = human.skeleton.skeleton.bones.length;
  unmountWardrobe(mounted);
  human.dispose();
  return { png: sheet.toDataURL('image/png').split(',')[1], bones, partTris };
}

export async function stack(rows: string[]): Promise<string> {
  const images = await Promise.all(
    rows.map((png) => createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]))),
  );
  const all = document.createElement('canvas');
  all.width = images[0]!.width;
  all.height = images.reduce((sum, img) => sum + img.height, 0);
  const ctx = all.getContext('2d')!;
  let y = 0;
  for (const img of images) {
    ctx.drawImage(img, 0, y);
    y += img.height;
  }
  return all.toDataURL('image/png').split(',')[1];
}
