import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { commonRoom, timber } from './common-room.ts';
import { service } from './table.ts';
import { woodenChair } from './wooden-chair.ts';
import { liquidTrack } from './drink-export.ts';
import { layout, placements, sides, trials, type ExchangeTake } from './exchange.ts';

type Entry = { spec: ExchangeTake; clips: { name: string; data: string }[][] };
declare const exchangeBank: { bodies: Record<string, string>; takes: Record<string, Entry> };
async function unpack(data: string) {
  const bytes = Uint8Array.from(atob(data), (v) => v.charCodeAt(0));
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}
// Assemble a fresh scene both for playback and export. No live pose is
// baked into the bind, and no track can bind to the other actor's wrist.
async function assemble({ spec, clips }: Entry) {
  const set = new T.Scene(),
    loader = new GLTFLoader(),
    grain = timber(1, 1);
  const times = spec.frames.map((_, i) => i / spec.fps);
  const tracks: T.KeyframeTrack[] = [];
  for (const [k, { id }] of spec.actors.entries()) {
    const role = sides[k],
      prefix = role + '_';
    const { scene: body } = await loader.parseAsync(await unpack(exchangeBank.bodies[id]), '');
    const seat = placements[k],
      group = new T.Group();
    group.name = role;
    group.position.set(seat.x, 0, seat.z);
    group.rotation.y = seat.yaw;
    const chair = woodenChair(0.45, layout);
    chair.traverse((o) => {
      if (o instanceof T.Mesh) o.material.map = grain;
    });
    body.traverse((o) => {
      if (o.name) o.name = prefix + o.name;
      if (o instanceof T.Mesh) o.castShadow = o.receiveShadow = true;
    });
    group.add(body, chair);
    set.add(group);
    const motion = await Promise.all(
      clips[k].map(async ({ name, data }) => {
        const Track = name.endsWith('.quaternion')
          ? T.QuaternionKeyframeTrack
          : name.endsWith('.position')
            ? T.VectorKeyframeTrack
            : T.NumberKeyframeTrack;
        return new Track(prefix + name, times, new Float32Array(await unpack(data)));
      }),
    );
    tracks.push(...motion);
    for (const eye of ['eyeL', 'eyeR']) {
      const base = motion.find((m) => m.name === prefix + eye + '.quaternion');
      if (base && body.getObjectByName(prefix + eye + '_1')) {
        const other = base.clone();
        other.name = prefix + eye + '_1.quaternion';
        tracks.push(other);
      }
    }
  }
  const { prop, liquid, bowl } = service(set, layout);
  bowl.position.set(0.015, 0.002, 0.18);
  bowl.scale.setScalar(0.78);
  const up = new T.Vector3(),
    inverse = new T.Quaternion();
  const levels = spec.frames.flatMap((f) => {
    up.set(0, 1, 0).applyQuaternion(inverse.fromArray(f.q).invert());
    return [(f.fill - 0.5) * layout.cupHeight, -up.x / up.y, -up.z / up.y];
  });
  tracks.push(
    new T.VectorKeyframeTrack(
      prop.name + '.position',
      times,
      spec.frames.flatMap((f) => f.p),
    ),
    new T.QuaternionKeyframeTrack(
      prop.name + '.quaternion',
      times,
      spec.frames.flatMap((f) => f.q),
    ),
    liquidTrack(liquid, times, levels),
  );
  set.updateMatrixWorld(true);
  return { set, clip: new T.AnimationClip(spec.name, -1, tracks) };
}
const $ = <A extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as A;
const host = $('stage'),
  takes = $<HTMLSelectElement>('takes'),
  timeline = $<HTMLInputElement>('time'),
  rate = $<HTMLSelectElement>('rate'),
  views = $<HTMLSelectElement>('camera'),
  save = $<HTMLButtonElement>('save');
const scene = new T.Scene(),
  camera = new T.PerspectiveCamera(31, 1, 0.025, 50);
const renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = T.PCFShadowMap;
host.appendChild(renderer.domElement);
const controls = new OrbitControls(camera, renderer.domElement);
const key = new T.DirectionalLight(0xffe0ba, 2.23);
key.castShadow = true;
key.position.set(-2.4, 5.5, 3.75);
Object.assign(key.shadow.camera, { left: -1.68, right: 1.68, top: 1.7, bottom: -1.7, near: 0.1, far: 15 });
key.shadow.mapSize.set(1536, 1536);
key.shadow.bias = -0.00025;
key.shadow.normalBias = 0.0025;
key.shadow.radius = 3;
const fill = new T.DirectionalLight(0xbcdcff, 1.5);
fill.position.set(2.4, 1.9, -3);
const daylight = new T.DirectionalLight(0xffebbc, 1.14);
daylight.position.set(-2, 1.65, -2.4);
scene.background = new T.Color(0x36464a);
scene.fog = new T.FogExp2(0x4d4540, 0.083);
scene.add(commonRoom(), key, fill, daylight, new T.HemisphereLight(0xfff5e7, 0xb5ced1, 1.78));
// The far fingertips disappear behind the beaker in the front shot.
// These two cameras sample the same posed scene on a single clock.
const reverse = camera.clone();
reverse.position.set(0.25, 1.38, -0.99);
reverse.lookAt(0.04, 1, 0.02);
function render() {
  if (views.value !== 'split') {
    renderer.render(scene, camera);
    return;
  }
  const { clientWidth: w, clientHeight: h } = host;
  const stack = w < h;
  const width = stack ? w : Math.floor((w - 2) / 2);
  const height = stack ? Math.floor((h - 2) / 2) : h;
  renderer.clear();
  renderer.setScissorTest(true);
  for (const cam of [camera, reverse]) {
    cam.aspect = width / height;
    cam.fov = (2 * Math.atan(Math.tan(0.259) * Math.max(1, 0.95 / cam.aspect)) * 180) / Math.PI;
    cam.updateProjectionMatrix();
    const x = cam === camera || stack ? 0 : w - width;
    const y = cam === camera && stack ? h - height : 0;
    renderer.setScissor(x, y, width, height);
    renderer.setViewport(x, y, width, height);
    renderer.render(scene, cam);
  }
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, w, h);
}
controls.addEventListener('change', render);
function resize() {
  const { clientWidth: w, clientHeight: h } = host;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.fov = (2 * Math.atan(Math.tan(0.259) * Math.max(1, 1.68 / camera.aspect)) * 180) / Math.PI;
  camera.updateProjectionMatrix();
  render();
}
function view(name: string) {
  views.value = name;
  controls.target.set(0, 0.98, 0.02);
  camera.position.set(-0.11, 1.34, 2.5);
  if (name === 'detail' || name === 'split') {
    controls.target.set(0.02, 1.005, 0.022);
    camera.position.set(0.465, 1.072, 0.68);
  }
  if (name === 'over') {
    controls.target.set(0, 0.98, 0.05);
    camera.position.set(0, 2.2, 0.24);
  }
  if (name === 'reverse') {
    controls.target.set(0.04, 1, 0.02);
    camera.position.set(0.25, 1.38, -0.99);
  }
  if (name === 'room') {
    controls.target.set(0, 0.72, 0.02);
    camera.position.set(-1.28, 1.76, 3.76);
  }
  controls.enabled = name !== 'split';
  controls.update();
  resize();
}
let mixer: T.AnimationMixer, action: T.AnimationAction, spec: ExchangeTake, current: T.Scene;
let paused = false,
  time = 0,
  stamp = performance.now(),
  generation = 0;
function pause(stop: boolean) {
  paused = stop;
  $('toggle').textContent = paused ? (time >= spec.duration ? 'Replay' : 'Play') : 'Pause';
  stamp = performance.now();
}
function seek(t: number) {
  time = Math.max(0, Math.min(t, spec.duration));
  if (paused) $('toggle').textContent = time >= spec.duration ? 'Replay' : 'Play';
  action.time = Math.min(time, action.getClip().duration);
  mixer.update(0);
  timeline.value = String(time);
  $('read').textContent = time.toFixed(2) + ' / ' + spec.duration.toFixed(2) + ' s';
  const f = spec.frames[Math.floor(time * spec.fps + 1e-6)];
  $('driver').textContent =
    f.phase === 'shared'
      ? 'Both hands · giver leads'
      : f.owner === 'table'
        ? 'On the table'
        : f.owner === 'receiver'
          ? 'Receiver holds the cup'
          : f.phase === 'withdrawn'
            ? 'Giver takes it back'
            : 'Giver holds the cup';
  const beat = spec.events.filter((e) => time + 0.00001 >= e.time).length - 1;
  Array.from($('events').children).forEach((e, i) => e.classList.toggle('on', i === beat));
  render();
}
function dispose(root: T.Scene) {
  root.traverse((o) => {
    if (o instanceof T.Mesh) {
      o.geometry.dispose();
      for (const m of [o.material].flat()) {
        m.map?.dispose();
        m.dispose();
      }
    }
    if (o instanceof T.SkinnedMesh) o.skeleton.dispose();
  });
}
async function choose(id: string) {
  if (spec?.name === id && !save.disabled) {
    seek(0);
    return;
  }
  const entry = exchangeBank.takes[id],
    pending = ++generation;
  takes.value = id;
  save.disabled = true;
  const { set, clip } = await assemble(entry);
  if (pending !== generation) {
    dispose(set);
    return;
  }
  if (current) {
    scene.remove(current);
    dispose(current);
  }
  spec = entry.spec;
  current = set;
  scene.add(current);
  mixer = new T.AnimationMixer(current);
  action = mixer.clipAction(clip);
  action.setLoop(T.LoopOnce, 1);
  action.clampWhenFinished = true;
  action.play();
  action.paused = true;
  timeline.max = String(spec.duration);
  const inspect = $<HTMLButtonElement>('inspect');
  inspect.disabled = false;
  inspect.onclick = () => {
    pause(true);
    const t = spec.events.find((e) => e.name === 'contact' || e.name === 'withdrawn')!;
    view('split');
    seek(t.time);
  };
  $('cast').textContent = spec.actors.map((a) => a.id).join('  →  ');
  $('events').replaceChildren(
    ...spec.events.map(({ name, time: t }) => {
      const b = document.createElement('button');
      b.textContent = name;
      b.onclick = () => {
        pause(true);
        seek(t);
      };
      return b;
    }),
  );
  save.disabled = false;
  seek(0);
  stamp = performance.now();
}
function step(n: number) {
  pause(true);
  seek((Math.round(time * spec.fps) + n) / spec.fps);
}
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('toggle').onclick = () => {
  if (time >= spec.duration) seek(0);
  pause(!paused);
};
timeline.oninput = () => {
  pause(true);
  seek(+timeline.value);
};
views.onchange = () => view(views.value);
takes.onchange = async () => {
  const replay = time >= spec.duration;
  await choose(takes.value);
  if (replay) pause(false);
};
save.onclick = async () => {
  const id = spec.name;
  pause(true);
  takes.disabled = true;
  save.disabled = true;
  save.textContent = 'Exporting…';
  const { set, clip } = await assemble(exchangeBank.takes[id]);
  try {
    const glb = (await new GLTFExporter().parseAsync(set, {
      binary: true,
      animations: [clip],
      trs: true,
    })) as ArrayBuffer;
    const link = document.createElement('a');
    link.download = id + '.glb';
    link.href = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  } finally {
    dispose(set);
    save.disabled = takes.disabled = false;
    save.textContent = 'Save GLB';
  }
};
function tick(now: number) {
  // The cup comes to rest on the opposite side of the table. Let it
  // stay there until Replay.
  if (!paused) {
    seek(time + Math.max(0, Math.min(0.1, (now - stamp) / 1000)) * Number(rate.value));
    if (time >= spec.duration) pause(true);
  }
  stamp = now;
  requestAnimationFrame(tick);
}
for (const trial of trials) {
  const id = [trial.a, trial.b, trial.timing].join('_');
  if (exchangeBank.takes[id]) takes.add(new Option(trial.label, id));
}
const controlsDuringLoad = document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
  'footer button,footer input',
);
controlsDuringLoad.forEach((control) => (control.disabled = true));
takes.disabled = true;
view('wide');
new ResizeObserver(resize).observe(host);
resize();
choose(takes.value).then(() => {
  takes.disabled = false;
  controlsDuringLoad.forEach((control) => (control.disabled = false));
  Object.assign(window, { study: { pause, seek, choose, view } });
  requestAnimationFrame(tick);
});
