/** Draws fantasy parts (tusks, horns, wings, tails, morphs) across body kernels from four angles. */
import {
  ACESFilmicToneMapping,
  Color,
  DirectionalLight,
  Mesh,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  Vector3,
  WebGLRenderer,
  type Texture,
} from 'three';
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

async function buildFigure({ params, quality, paint, expressions }: FantasyRow): Promise<HumanModel> {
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
  if (expressions) {
    human.setExpressions(expressions);
  }
  if (paint) {
    const painter = createFigurePainter({ figure: () => human, face: () => DEFAULT_FACE_SELECTION });
    painter.set(defaultPaint());
    await painter.ready();
  }
  return human;
}

export async function draw(
  row: FantasyRow,
  views: View[],
): Promise<{ png: string; bones: number; partTris: Record<string, number> }> {
  const human = await buildFigure(row);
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
