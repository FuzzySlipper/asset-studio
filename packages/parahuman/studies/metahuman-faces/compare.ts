import { gunzipSync } from 'fflate';
import {
  AnimationMixer,
  DirectionalLight,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  SkinnedMesh,
  Texture,
  Vector3,
  WebGLRenderer,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

const get = (id: string) => document.getElementById(id)!;
const {
  roster,
  variants,
  detail,
  outfits,
}: { roster: { id: string; face: string }[]; variants: string[]; detail: number[]; outfits: boolean } = JSON.parse(
  get('roster').textContent!,
);
const packing = detail[0] !== 0;
if (packing) {
  get('levels').hidden = false;
  get('study-title').textContent = 'Compression';
  document.title = 'Compression · Asset Studio';
  get('budget-label').textContent = 'Preset';
  get('budgets').setAttribute('aria-label', 'Compression preset');
}
const canvas = document.querySelector('canvas')!;
if (outfits) {
  get('study-title').textContent = 'Wardrobe';
  document.title = 'Wardrobe · Asset Studio';
  get('budget-label').textContent = 'Same actor and motion · Two outfits';
  get('budgets').remove();
  canvas.setAttribute('aria-label', 'Linked cameras comparing the training kit and fitted wardrobe');
}
const stage = get('stage'),
  message = get('message');
const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true });
renderer.setPixelRatio(Math.min(2, devicePixelRatio));
renderer.autoClear = false;
const camera = new PerspectiveCamera(32, 1, 0.005, 40);
camera.position.set(0, 0, 1);
const controls = new OrbitControls(camera, canvas);
// Draw just the visible side of the wire grid, including on dark materials.
const depth = new MeshBasicMaterial({
  colorWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: 1,
  polygonOffsetUnits: 2,
});
const grid = new MeshBasicMaterial({ wireframe: true, color: 0x9ce4dc });
controls.minDistance = 0.08;
controls.maxDistance = 16;
controls.enablePan = false;
const motion = get('motion') as HTMLSelectElement,
  seek = get('seek') as HTMLInputElement;
let actor = roster[0].id,
  level = detail[0],
  target = outfits ? 'training' : packing ? 'balanced' : '15k',
  view = 'Portrait',
  wire = false,
  playing = false;
let pair: Model[] = [];
let epoch = 0,
  dirty = true,
  fit = true,
  last = performance.now();
let time = 0;
const count = (n: number) => n.toLocaleString('en-US');

async function bytes(file: string) {
  const embedded = document.getElementById(file);
  if (!embedded) {
    // The hosted page sits beside a directory per cast member.
    const response = await fetch(actor + '/' + file);
    // Parsing an error page as geometry would hide which file was missing.
    if (!response.ok) throw Error('Could not load ' + file + '. Keep the character folders beside the hosted page.');
    return response.arrayBuffer();
  }
  const raw = atob(embedded.textContent!);
  const data = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
  return gunzipSync(data).buffer as ArrayBuffer;
}

async function model(file: string) {
  const data = await bytes(file);
  const gltf = await new GLTFLoader().parseAsync(data, '');
  const skin = gltf.scene.getObjectByName('Character') as SkinnedMesh;
  const mixer = new AnimationMixer(gltf.scene);
  const scene = new Scene();
  const key = new DirectionalLight(0xfff1de, 2.25);
  key.position.set(2, 3, 4);
  const rim = new DirectionalLight(0xd9e8ff, 2);
  rim.position.set(-3, 2, -3);
  scene.add(gltf.scene, key, rim, new HemisphereLight(0xf0f6ff, 0xd3c3b4, 1.62));
  let triangles = 0,
    vertices = 0;
  const meshes: Mesh[] = [];
  gltf.scene.traverse((o) => {
    if (o instanceof Mesh) {
      meshes.push(o);
      triangles += o.geometry.index!.count / 3;
      vertices += o.geometry.attributes.position.count;
      o.frustumCulled = false;
    }
  });
  let current = '';
  function pose() {
    if (current !== motion.value) {
      mixer.stopAllAction();
      current = motion.value;
      const clip = gltf.animations.find((c) => c.name === current)!;
      mixer.clipAction(clip).reset().play();
      seek.max = String(clip.duration);
    }
    mixer.setTime(Math.min(time, Number(seek.max) - 0.00001));
    scene.updateMatrixWorld(true);
  }
  function joint(name: string) {
    return skin.skeleton.bones.find((b) => (b.userData.name || b.name) === name)!.getWorldPosition(new Vector3());
  }
  const height = (joint('eye.L').y + joint('eye.R').y) / 2;
  function dispose() {
    mixer.stopAllAction();
    mixer.uncacheRoot(gltf.scene);
    skin.skeleton.dispose();
    for (const mesh of meshes) {
      mesh.geometry.dispose();
      const m = mesh.material as MeshStandardMaterial;
      for (const t of Object.values(m))
        if (t instanceof Texture) {
          t.dispose();
          t.image?.close?.();
        }
      m.dispose();
    }
  }
  return {
    file,
    scene,
    pose,
    joint,
    height,
    dispose,
    triangles,
    vertices,
    size: data.byteLength,
    data,
  };
}
type Model = Awaited<ReturnType<typeof model>>;

function select(id: string, value: string) {
  for (const b of get(id).querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.value === value));
}
function choice(id: string, value: string, label: string, choose: () => void) {
  const b = document.createElement('button');
  b.value = value;
  b.textContent = label;
  b.onclick = choose;
  get(id).append(b);
}

async function load() {
  const ticket = ++epoch;
  select('people', actor);
  if (!outfits) select('budgets', target);
  select('levels', String(level));
  message.hidden = false;
  message.textContent = 'Loading meshes…';
  try {
    const base = actor + (level ? '_' + level + 'k' : '');
    const files = [base + '.glb', base + '_' + target + '.glb'];
    if (outfits) files.reverse();
    const next = await Promise.all(files.map((file) => pair.find((m) => m.file === file) ?? model(file)));
    if (ticket !== epoch) {
      for (const m of next) if (!pair.includes(m)) m.dispose();
      return;
    }
    for (const m of pair) if (!next.includes(m)) m.dispose();
    pair = next;
    for (const [i, m] of pair.entries()) {
      const ratio = packing ? m.size / pair[0].size : m.triangles / pair[0].triangles;
      const name = outfits
        ? i
          ? 'Fitted wardrobe'
          : 'Training kit'
        : i
          ? Math.round(100 * (1 - ratio)) + (packing ? '% smaller' : '% fewer')
          : 'Original';
      const tris = count(m.triangles) + ' triangles',
        size = (m.size / 1e6).toFixed(2) + ' MB';
      get(i ? 'right' : 'left').textContent = (packing ? size : tris) + ' · ' + name;
      get(i ? 'rs' : 'ls').textContent = count(m.vertices) + ' vertices · ' + (packing ? tris : size);
      get(i ? 'saveB' : 'saveA').onclick = () => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([m.data], { type: 'model/gltf-binary' }));
        a.download = m.file;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      };
    }
    message.hidden = true;
    dirty = true;
  } catch (e) {
    if (ticket === epoch) message.textContent = String(e);
  }
}
function playback(run: boolean) {
  playing = run;
  get('play').textContent = playing ? 'Pause' : 'Play';
  dirty = true;
}
function shot(name: string, clip: string, t: number) {
  view = name;
  motion.value = clip;
  time = t;
  select('views', name);
  fit = true;
  dirty = true;
}
for (const { id, face } of roster)
  choice('people', id, face, () => {
    if (actor !== id) {
      actor = id;
      fit = true;
      load();
    }
  });
if (packing)
  for (const k of detail)
    choice('levels', String(k), k + 'k', () => {
      if (level !== k) {
        level = k;
        load();
      }
    });
if (!outfits)
  for (const k of variants)
    choice('budgets', k, k[0].toUpperCase() + k.slice(1), () => {
      if (target !== k) {
        target = k;
        load();
      }
    });
for (const [name, clip, t] of [
  ['Portrait', 'LookAndTalk', 0],
  ['Profile', 'LookAndTalk', 0],
  ['Body', 'Walk', 0.105],
  ['Hand', 'Wave', 0.385],
] as const)
  choice('views', name, name, () => shot(name, clip, t));
get('wire').onclick = () => {
  wire = !wire;
  get('wire').setAttribute('aria-pressed', String(wire));
  dirty = true;
};
get('play').onclick = () => playback(!playing);
get('blink').onclick = () => {
  playback(false);
  shot('Portrait', 'LookAndTalk', 0.58);
};
get('talk').onclick = () => {
  playback(false);
  shot('Portrait', 'LookAndTalk', 1.53);
};
get('fit').onclick = () => {
  fit = true;
  dirty = true;
};
motion.onchange = () => shot(motion.value === 'LookAndTalk' ? 'Portrait' : 'Body', motion.value, 0);
seek.oninput = () => {
  time = Number(seek.value);
  playback(false);
};
controls.addEventListener('change', () => {
  dirty = true;
});
new ResizeObserver(() => {
  const w = stage.clientWidth,
    h = stage.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = (w * 0.5) / h;
  camera.updateProjectionMatrix();
  fit = true;
  dirty = true;
}).observe(stage);

function draw(now: number) {
  requestAnimationFrame(draw);
  const elapsed = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (!pair.length || (!playing && !dirty)) return;
  if (playing && message.hidden) time = (time + elapsed) % Number(seek.max);
  for (const m of pair) m.pose();
  seek.value = String(time);
  get('stamp').textContent = time.toFixed(2) + ' / ' + Number(seek.max).toFixed(2) + ' s';
  const ref = pair[0],
    body = view === 'Body',
    hand = view === 'Hand';
  const centre = body
    ? new Vector3(0, ref.height * 0.55, 0)
    : hand
      ? ref.joint('middle_01_r')
      : ref
          .joint('eye.L')
          .lerp(ref.joint('eye.R'), 0.5)
          .add(new Vector3(0, -0.015, -0.03));
  if (fit) {
    const yaw = ((view === 'Profile' ? 76 : hand ? 32 : body ? 17 : 14) * Math.PI) / 180;
    const distance = body ? ref.height * 2.25 : hand ? 0.56 : 0.68;
    const scale = Math.max(1, (body ? 0.62 : 0.92) / camera.aspect);
    camera.position
      .set(Math.sin(yaw), body ? 0.09 : 0.028, Math.cos(yaw))
      .multiplyScalar(distance * scale)
      .add(centre);
    fit = false;
  } else camera.position.add(centre.clone().sub(controls.target));
  controls.target.copy(centre);
  controls.update();
  renderer.clear();
  const w = stage.clientWidth / 2,
    h = stage.clientHeight;
  for (const [i, m] of pair.entries()) {
    renderer.setViewport(i * w, 0, w, h);
    if (wire) {
      m.scene.overrideMaterial = depth;
      renderer.render(m.scene, camera);
    }
    m.scene.overrideMaterial = wire ? grid : null;
    renderer.render(m.scene, camera);
    m.scene.overrideMaterial = null;
  }
  dirty = false;
}
if (outfits) shot('Body', 'Walk', 0.105);
else shot('Portrait', 'LookAndTalk', 0);
requestAnimationFrame(draw);
load();
