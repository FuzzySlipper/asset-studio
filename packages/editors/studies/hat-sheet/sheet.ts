/** Draws made hats on dressed figures from four sides. Runs in the page that `sheet.mjs` opens. */
import {
  ACESFilmicToneMapping, Color, DirectionalLight, Mesh, PCFSoftShadowMap, PerspectiveCamera, PMREMGenerator, Scene, Vector3, WebGLRenderer, type Texture,
} from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import {
  createHuman, initGnmPackFromUrl, initMetaHumanPackFromUrl, initMpfbPacksFromUrl, presetParams, type HumanModel, type HumanParams, type HumanQuality,
} from '@asset-studio/parahuman';
import { defaultPaint } from '@asset-studio/parahuman/paint';
import { DEFAULT_FACE_SELECTION } from '../../src/parahuman-faces';
import { HAT_COLORS } from '../../src/parahuman-hats';
import { createFigurePainter } from '../../src/parahuman-paint';

export interface Row { label: string; params: Partial<HumanParams>; quality: HumanQuality; paint: boolean }
export { HATS } from '@asset-studio/parahuman';
/** Turn in degrees (0 is the front, 90 the left side), distance in metres, how far the camera looks down, and what it looks at over the eyes. */
export type View = [turn: number, distance: number, down: number, lift: number];

const SIZE = 420;
let renderer: WebGLRenderer | null = null, room: Texture;

export async function load(basis: string): Promise<void> {
  await initMpfbPacksFromUrl('/packs');
  const own = basis === 'gnm' ? initGnmPackFromUrl : basis === 'metahuman' ? initMetaHumanPackFromUrl : null;
  if (own && !(await own('/packs'))) throw new Error(`No ${basis} pack. Set PARAHUMAN_PACK_DIR to where the packs are.`);
}

async function dress({ params, quality, paint }: Row): Promise<HumanModel> {
  const hat = params['outfit.hat'] ?? 'none';
  const human = createHuman({
    params: {
      ...presetParams('mpfb-soldier'), 'outfit.top': 'shirt', 'outfit.neckline': 'turndown', 'outfit.topColor': '#d9d0bd', 'outfit.bottom': 'trousers', 'outfit.armor': 'none',
      'outfit.belt': 'none', 'outfit.cloak': 'none', ...(HAT_COLORS[hat] ? { 'outfit.hatColor': HAT_COLORS[hat] } : {}), ...params,
    },
    quality, textures: true, previewWear: true,
  });
  if (paint) {
    const painter = createFigurePainter({ figure: () => human, face: () => DEFAULT_FACE_SELECTION });
    painter.set(defaultPaint());
    await painter.ready();
  }
  return human;
}

/** One row of pictures as a PNG, and the triangles of the felt, the ribbon and the lining. */
export async function draw(row: Row, views: View[]): Promise<{ png: string; tris: number[] }> {
  const human = await dress(row), eye = human.kernel.evaluateMorph(human.params).eyeL.center;
  if (!renderer) {
    renderer = new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFSoftShadowMap;
    renderer.setSize(2 * SIZE, 2 * SIZE);
    room = new PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
  }
  const scene = new Scene(), key = new DirectionalLight(0xfff3e2, 2.2), rim = new DirectionalLight(0xbcd4ff, 0.9);
  scene.background = new Color('#5d6866');
  scene.environment = room;
  scene.environmentIntensity = 0.55;
  key.position.set(-1.4, eye[1] + 1.4, 2.4);
  key.target.position.set(0, eye[1], 0);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -0.5, right: 0.5, top: 0.5, bottom: -0.5 });
  key.shadow.bias = -0.0003;
  key.shadow.normalBias = 0.003;
  rim.position.set(2, 2.4, -2.5);
  scene.add(key, key.target, rim, human.root);
  human.root.traverse((o) => { if (o instanceof Mesh) { o.castShadow = o.receiveShadow = true; o.frustumCulled = false; } });
  human.root.updateMatrixWorld(true);
  const sheet = document.createElement('canvas'), pen = sheet.getContext('2d')!;
  sheet.width = SIZE * views.length;
  sheet.height = SIZE;
  for (const [i, [turn, distance, down, lift]] of views.entries()) {
    const camera = new PerspectiveCamera(18, 1, 0.02, 20), a = (turn * Math.PI) / 180, at = new Vector3(0, eye[1] + lift, eye[2] - 0.075);
    camera.position.set(at.x + Math.sin(a) * distance, at.y + down * distance, at.z + Math.cos(a) * distance);
    camera.lookAt(at);
    renderer.render(scene, camera);
    pen.drawImage(renderer.domElement, i * SIZE, 0, SIZE, SIZE);
  }
  pen.font = '20px sans-serif';
  pen.lineWidth = 4;
  pen.strokeText(row.label, 10, 26);
  pen.fillStyle = '#fff';
  pen.fillText(row.label, 10, 26);
  const tris = ['garment.hat', 'garment.hat.band', 'garment.hat.lining'].map((n) => ((human.meshes[n] as Mesh | undefined)?.geometry.index?.count ?? 0) / 3);
  human.dispose();
  return { png: sheet.toDataURL('image/png').split(',')[1], tris };
}

/** Rows of pictures under each other. */
export async function stack(rows: string[]): Promise<string> {
  const images = await Promise.all(rows.map((png) => createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))])))), all = document.createElement('canvas');
  all.width = images[0].width;
  all.height = images.reduce((sum, i) => sum + i.height, 0);
  images.reduce((y, i) => { all.getContext('2d')!.drawImage(i, 0, y); return y + i.height; }, 0);
  return all.toDataURL('image/png').split(',')[1];
}
