import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

import { service } from './table.ts';
import { commonRoom, timber } from './common-room.ts';
import { exportDrink } from './drink-export.ts';
import type { DrinkTrack } from './cup-track.ts';

import { drinkStation } from './drink-station.ts';
import type { StationSpec } from '../../src/authoring/foundry-schemas.ts';
type Entry = {
  sceneClip?: boolean;
  station?: StationSpec;
  drink?: DrinkTrack[];
  earlierDrink?: DrinkTrack[];
  body: string;
  pack: string;
  earlier?: string;
  clips: {
    name: string;
    duration: number;
    events: { name: string; time: number }[];
    stationAnchors: { seatHeightM: number };
  }[];
};
declare const actors: Record<string, Entry>;
const $ = <A extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as A;
const people = $<HTMLSelectElement>('people'),
  takes = $<HTMLSelectElement>('takes'),
  timeline = $<HTMLInputElement>('time');
const host = $('stage');
const version = $<HTMLSelectElement>('version');
version.hidden = !Object.values(actors).every((actor) => actor.earlier);
function currentDrink(entry: Entry, name: string) {
  const variants = version.value === 'earlier' ? entry.earlierDrink : entry.drink;
  return variants?.find((t) => t.name === name);
}
const scene = new T.Scene(),
  camera = new T.PerspectiveCamera(31, 1, 0.05, 70);
const renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = T.PCFShadowMap;
host.appendChild(renderer.domElement);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.94, 0.8);
camera.position.set(4.25, 2.23, 3.37);
controls.update();
scene.background = new T.Color(0x23343c);
scene.fog = new T.FogExp2(0x23343c, 0.125);
function resize() {
  const { clientWidth: w, clientHeight: h } = host;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.fov = 31 * Math.max(1, 1.23 / camera.aspect);
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(host);
resize();
scene.add(new T.HemisphereLight(0xfff5e7, 0xb5ced1, 1.78));
const key = new T.DirectionalLight(0xffe0ba, 2.52);
key.position.set(3, 6, 4);
key.castShadow = true;
Object.assign(key.shadow.camera, { left: -4, right: 4, bottom: -4, top: 4, near: 0.1, far: 17 });
key.shadow.mapSize.set(1536, 1536);
key.shadow.bias = -0.00035;
key.shadow.normalBias = 0.005;
key.shadow.radius = 3;
const fill = new T.DirectionalLight(0xbcdcff, 2.6);
fill.position.set(-1, 2, -4);
scene.add(key, fill);
const floor = new T.Mesh(
  new T.PlaneGeometry(54, 54),
  new T.MeshStandardMaterial({ color: 0x516065, roughness: 1 }),
);
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);
const grid = new T.GridHelper(24, 48, 0xa3acaa, 0xa3acaa);
grid.material.transparent = true;
grid.material.opacity = 0.17;
grid.position.y = 0.0007;
scene.add(grid);
// Square five-centimetre cells, with a heavier line every fifth cell.
const tile = document.createElement('canvas');
tile.width = tile.height = 256;
const tileCtx = tile.getContext('2d')!;
tileCtx.fillStyle = '#516065';
tileCtx.fillRect(0, 0, 256, 256);
tileCtx.fillStyle = '#acc9cb';
for (let i = 0; i < 5; i++) {
  tileCtx.fillRect(Math.round((i * 256) / 5), 0, i ? 2 : 4, 256);
  tileCtx.fillRect(0, Math.round((i * 256) / 5), 256, i ? 2 : 4);
}
const texture = new T.CanvasTexture(tile);
texture.wrapS = texture.wrapT = T.RepeatWrapping;
// Put the scale on the floor itself so it survives depth precision
// differences and shadow rendering on the hardware preview.
texture.colorSpace = T.SRGBColorSpace;
texture.repeat.set(54 / 0.25, 54 / 0.25);
const plain = floor.material;
const ruled = new T.MeshStandardMaterial({ map: texture, roughness: 1 });
let closeView = false;
const chair = new T.Group();
scene.add(chair);
const seat = Object.values(actors)[0].clips[0].stationAnchors.seatHeightM;
function box(w: number, h: number, d: number, x: number, y: number, z: number, color: number) {
  const m = new T.Mesh(
    new RoundedBoxGeometry(w, h, d, 2, 0.006),
    new T.MeshStandardMaterial({ color, roughness: 0.84 }),
  );
  m.position.set(x, y, z);
  m.castShadow = m.receiveShadow = true;
  chair.add(m);
  return m;
}
const layout = drinkStation(Object.values(actors)[0].station);
if (layout.seat && !layout.backrest) {
  chair.position.set(layout.seat.center[0], 0, layout.seat.center[2]);
  const [w, h, d] = layout.seat.size,
    color = new T.Color(layout.seat.color ?? '#945e3e').getHex();
  for (const sign of [-1, 1]) {
    box(w, h, d * 0.49, 0, seat - h * 0.5, sign * d * 0.25, color);
    box(0.055, seat - h, 0.81 * d, sign * w * 0.38, (seat - h) / 2, 0, 0x65402a);
    box(w * 0.91, 0.062, 0.036, 0, seat - h - 0.035, sign * d * 0.32, 0x784427);
  }
  box(w * 0.86, 0.044, 0.056, 0, 0.145, 0, 0x754427);
} else {
  for (let i = -1; i <= 1; i++) box(0.151, 0.04, 0.44, i * 0.153, seat - 0.02, 0, i === 0 ? 0xb87642 : 0xad6a39);
  for (const sign of [-1, 1]) {
    for (const back of [false, true]) {
      const h = seat + (back ? 0.49 : -0.04);
      box(0.044, h, 0.044, sign * 0.189, h / 2, back ? -0.234 : 0.174, 0x724128);
    }
    box(0.335, 0.036, 0.03, 0, 0.17, sign < 0 ? -0.234 : 0.174, 0x784627);
    box(0.027, 0.075, 0.41, sign * 0.19, seat - 0.076, -0.03, 0x835033);
  }
  box(0.35, 0.086, 0.034, 0, seat + 0.429, -0.231, 0xaa693b);
  box(0.35, 0.055, 0.03, 0, seat + 0.23, -0.231, 0x935332);
  box(0.356, 0.064, 0.026, 0, seat - 0.07, 0.18, 0x875332);
}
const serving = Object.values(actors)[0].drink ? service(scene, layout) : undefined;
const combined = Object.values(actors)[0].sceneClip;
const room = serving || combined ? commonRoom() : undefined;
let roomEnabled = true;
function setRoom() {
  if (!room) return;
  room.visible = roomEnabled && !closeView;
  floor.visible = !room.visible;
}
if (room) {
  scene.add(room);
  floor.visible = false;
  scene.fog = new T.FogExp2(0x4d4540, 0.083);
  const grain = timber(1, 1);
  chair.traverse((o) => {
    if (o instanceof T.Mesh) o.material.map = grain;
  });
  key.position.set(-2.4, 5.5, 3.75);
  key.intensity = 2.23;
  fill.position.set(2.4, 1.9, -3.0);
  fill.intensity = 1.5;
  const daylight = new T.DirectionalLight(0xffebbc, 1.14);
  daylight.position.set(-2, 1.65, -2.4);
  scene.add(daylight);
  const toggle = document.createElement('button');
  toggle.textContent = 'Studio view';
  toggle.onclick = () => {
    roomEnabled = !roomEnabled;
    setRoom();
    toggle.textContent = roomEnabled ? 'Studio view' : 'Room view';
    renderer.render(scene, camera);
  };
  const save = document.createElement('button');
  save.textContent = 'Save GLB';
  save.onclick = async () => {
    if (!clip) return;
    const id = people.value,
      animation = clip,
      entry = actors[id];
    const track = currentDrink(entry, animation.name);
    if (!track && !combined) return;
    pause(true);
    save.disabled = true;
    save.textContent = 'Exporting…';
    try {
      const data = combined
        ? await unpack(version.value === 'earlier' ? entry.earlier! : entry.body)
        : await exportDrink((await decode(entry.body)).scene, chair, animation, track!, layout);
      const link = document.createElement('a');
      link.download = id + '.' + animation.name + '.glb';
      link.href = URL.createObjectURL(new Blob([data], { type: 'model/gltf-binary' }));
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } finally {
      save.disabled = false;
      save.textContent = 'Save GLB';
    }
  };
  document.querySelector('header')!.append(toggle, save);
  document.title = 'Parahuman · A drink at the table';
  document.querySelector('header strong')!.lastChild!.textContent = 'A drink at the table';
  if (combined) {
    chair.visible = false;
    takes.hidden = people.hidden = true;
    document.title = 'Parahuman · Interrupted drink';
    document.querySelector('header strong')!.lastChild!.textContent = 'Interrupted drink';
    version.options[0].textContent = 'Persistent intent';
    version.options[1].textContent = 'Body blend only';
  }
  const select = $<HTMLSelectElement>('camera');
  for (const [value, label] of [
    ['follow', 'Follow action'],
    ['meal', 'At the table'],
    ['cup', 'Cup'],
    ['sip', 'Sip'],
    ['grip', 'Grip'],
    ['upper', 'Seated'],
    ['right', 'Right side'],
  ])
    select.add(new Option(label, value));
  select.value = 'follow';
  $('stay').hidden = true;
  grid.visible = false;
}
const loader = new GLTFLoader();
async function unpack(data: string) {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}
async function decode(data: string) {
  return loader.parseAsync(await unpack(data), '');
}
let arrival = 0;
let focus: T.Vector3[] = [],
  forward: T.Vector3[] = [];
const up = new T.Vector3(0, 1, 0);
let orbitYaw = 0;
const fixedTarget = new T.Vector3(0, 0.92, 0.28);
controls.enablePan = false;
function followTarget(t: number) {
  if (!focus.length) return;
  const index = Math.min(focus.length - 1, t * 30);
  const viewName = $<HTMLSelectElement>('camera').value;
  const fixed = viewName === 'fixed';
  const hand = viewName === 'l' || viewName === 'r';
  const actor = focus[Math.floor(index)].clone().lerp(focus[Math.ceil(index)], index % 1);
  // Frame the actor and chair together, even when a diagonal approach
  // starts three metres from the seat. Leave manual orbit and zoom alone.
  const target = fixed ? new T.Vector3(0, 0.9, 0.92) : actor.clone().lerp(fixedTarget, 0.48);
  // At the chair, keep the floor stationary so camera motion can't hide skating.
  if (closeView) {
    const follow = T.MathUtils.smoothstep(actor.distanceTo(fixedTarget), 0.45, 1.1);
    target.set(0, 0.2, 0.65).lerp(actor.setY(0.2), follow);
  }
  // A world-fixed close-up looks through the torso during the approach.
  // Rotate the observer with the smoothed pelvis heading, retaining the
  // viewer's manual orbit and zoom relative to the moving body.
  if (hand || viewName === 'lap') {
    const facing = forward[Math.floor(index)].clone().lerp(forward[Math.ceil(index)], index % 1);
    const yaw = Math.atan2(facing.x, facing.z);
    camera.position
      .sub(controls.target)
      .applyAxisAngle(up, yaw - orbitYaw)
      .add(controls.target);
    orbitYaw = yaw;
  }
  if (hand) {
    const wrist = character.getObjectByName('hand_' + viewName)!;
    const middle = character.getObjectByName('middle_01_' + viewName)!;
    target.copy(wrist.getWorldPosition(new T.Vector3())).lerp(middle.getWorldPosition(new T.Vector3()), 0.74);
  } else if (viewName === 'lap') {
    const left = character.getObjectByName('middle_01_l')!.getWorldPosition(new T.Vector3());
    const right = character.getObjectByName('middle_01_r')!.getWorldPosition(new T.Vector3());
    target.lerpVectors(left, right, 0.5);
  }
  const detail = ['cup', 'meal', 'sip', 'grip', 'upper', 'right'].includes(viewName);
  const pushIn =
    viewName === 'follow'
      ? T.MathUtils.smoothstep(t, arrival - 1.47, arrival + 1.39) *
        (1 - T.MathUtils.smoothstep(t, release - 0.98, release + 1.3))
      : 0;
  if (room && (detail || viewName === 'follow')) {
    if (viewName === 'meal' || viewName === 'follow') {
      target.copy(actor).lerp(new T.Vector3(-0.14, 0.86, 0.53), 0.6);
      target.y = 0.91;
      target.lerp(new T.Vector3(-0.12, 1.04, 0.265), pushIn);
    } else if (viewName === 'upper' || viewName === 'right') {
      target.set(-0.116, 1.03, 0.26);
    } else if (viewName === 'sip') {
      target.copy(character.getObjectByName('head')!.getWorldPosition(new T.Vector3()));
      target.z += 0.115;
    } else target.copy((serving?.prop ?? character.getObjectByName('DrinkingCup')!).position);
  }
  const distance = Math.max(0, actor.distanceTo(fixedTarget) - 0.4);
  camera.zoom =
    viewName === 'meal' || viewName === 'follow'
      ? (1 + 0.91 * pushIn) / (1 + 0.25 * distance)
      : detail
        ? 1
        : closeView || hand || viewName === 'lap'
          ? 1
          : fixed
            ? 0.77
            : 1 / (1 + distance * 0.22);
  camera.updateProjectionMatrix();
  camera.position.add(target.clone().sub(controls.target));
  controls.target.copy(target);
  controls.update();
}
let mixer: T.AnimationMixer,
  character: T.Group,
  clips: T.AnimationClip[],
  clip: T.AnimationClip,
  clock = 0,
  playing = true,
  speed = 1;
let staying = false,
  looping = false,
  stopAtEnd = false,
  release = 0;
let idle: T.AnimationAction | undefined;
const loopLength = 0.63,
  blendTime = 0.25;
function seek(t: number, mix = 0) {
  clock = t;
  const action = mixer.clipAction(clip);
  action.time = t;
  action.paused = true;
  action.weight = 1 - mix;
  if (idle) {
    idle.time = Math.max(0, t - loopLength);
    idle.weight = mix;
  }
  mixer.update(0);
  const drink = currentDrink(actors[people.value], clip.name);
  if (serving && drink) serving.play(drink, character, t);
  followTarget(t);
  timeline.value = String(t);
  $('read').textContent = t.toFixed(2) + ' / ' + clip.duration.toFixed(2) + ' s';
  const events = actors[people.value].clips[takes.selectedIndex].events.filter((e) => !e.name.startsWith('hand'));
  const phase = events.filter((e) => e.time <= t + 0.0001).at(-1)!.name;
  $('phase').textContent = phase === 'end' ? 'Standing' : phase === 'lowerCup' ? 'Lower cup' : phase;
  $('toggle').textContent = playing ? 'Pause' : t >= clip.duration ? 'Replay' : 'Play';
  renderer.render(scene, camera);
}
function playClip(initialTime = 0) {
  mixer.stopAllAction();
  if (idle) mixer.uncacheClip(idle.getClip());
  looping = false;
  stopAtEnd = false;
  clip = clips[takes.selectedIndex];
  timeline.max = String(clip.duration);
  const action = mixer.clipAction(clip);
  action.reset().setEffectiveWeight(1).play().setLoop(T.LoopOnce, 1);
  action.clampWhenFinished = true;
  // Follow a smoothed horizontal track to keep the initial approach in
  // frame. Never copy the vertical gait or instantaneous joint rotation.
  const pelvis = character.getObjectByName('pelvis')!;
  const hips = ['thigh_l', 'thigh_r'].map((name) => character.getObjectByName(name)!);
  const heading: T.Vector3[] = [];
  const track = Array.from({ length: Math.round(clip.duration * 30) + 1 }, (_, i) => {
    mixer.setTime(i / 30);
    const across = hips[0].getWorldPosition(new T.Vector3()).sub(hips[1].getWorldPosition(new T.Vector3()));
    heading.push(across.cross(up).normalize());
    return pelvis.getWorldPosition(new T.Vector3()).setY(0.9);
  });
  forward = heading.map((_, i) => {
    const v = new T.Vector3();
    for (let j = Math.max(0, i - 5); j <= Math.min(heading.length - 1, i + 5); j++)
      v.addScaledVector(heading[j], 6 - Math.abs(i - j));
    return v.normalize();
  });
  focus = track.map((_, i) => {
    const p = new T.Vector3();
    let total = 0;
    for (let j = Math.max(0, i - 14); j <= Math.min(track.length - 1, i + 14); j++) {
      const w = 15 - Math.abs(i - j);
      p.addScaledVector(track[j], w);
      total += w;
    }
    return p.divideScalar(total);
  });
  const events = actors[people.value].clips[takes.selectedIndex].events.filter((e) => !e.name.startsWith('hand'));
  arrival = events.find((e) => e.name === 'seated')!.time;
  release = events.find((e) => e.name === 'lean')!.time;
  action.reset().setEffectiveWeight(1).play().paused = true;
  if (!room) {
    idle = mixer.clipAction(new T.AnimationClip('seated hold', clip.duration, clip.tracks));
    idle.play().paused = true;
  }
  $('events').replaceChildren();
  for (const e of events.slice(0, -1)) {
    const b = document.createElement('button');
    b.textContent = e.name === 'lowerCup' ? 'Lower cup' : e.name;
    b.onclick = () => {
      pause(true);
      looping = false;
      seek(e.time);
    };
    $('events').appendChild(b);
  }
  seek(Math.min(initialTime, clip.duration));
}
const cache = new Map<string, [T.Group, T.AnimationClip[], T.AnimationClip[]?]>();
function selectVersion(id: string) {
  const [, current, previous] = cache.get(id)!;
  clips = current.map((c) =>
    version.value === 'earlier' ? ((combined ? previous?.[0] : previous?.find((p) => p.name === c.name)) ?? c) : c,
  );
}
async function choose(id: string) {
  const prior = takes.value;
  const entry = actors[id];
  people.value = id;
  if (!cache.has(id)) {
    const [body, pack, previous] = await Promise.all([
      decode(entry.body),
      entry.pack ? decode(entry.pack) : undefined,
      entry.earlier && decode(entry.earlier),
    ]);
    body.scene.traverse((o) => {
      if (o instanceof T.Mesh) {
        o.castShadow = true;
        o.receiveShadow = true;
        o.frustumCulled = false;
      }
    });
    cache.set(id, [body.scene, pack?.animations ?? body.animations, previous ? previous.animations : undefined]);
  }
  if (people.value !== id) return;
  if (character) {
    mixer.stopAllAction();
    scene.remove(character);
    idle = undefined;
  }
  [character] = cache.get(id)!;
  selectVersion(id);
  scene.add(character);
  mixer = new T.AnimationMixer(character);
  takes.replaceChildren();
  clips.forEach((c) => {
    const [, deg, pace, foot] = c.name.split('_');
    takes.add(new Option(deg + '°  ·  ' + pace + '  ·  ' + foot + ' lead', c.name));
  });
  takes.value =
    clips.find((c) => c.name === prior)?.name ??
    clips.find((c) => c.name === (serving ? 'Drink_55_slow_L' : 'Chair_0_slow_L'))?.name ??
    clips[0].name;
  playClip();
}
function pause(stopped: boolean) {
  playing = !stopped;
  $('toggle').textContent = playing ? 'Pause' : clock >= clip.duration ? 'Replay' : 'Play';
}
for (const id in actors) people.add(new Option(id[0].toUpperCase() + id.slice(1), id));
people.onchange = () => choose(people.value);
takes.onchange = () => playClip();
version.onchange = () => {
  if (!cache.has(people.value)) return;
  const time = clock,
    finish = stopAtEnd;
  selectVersion(people.value);
  playClip(time);
  stopAtEnd = finish;
};
timeline.onkeydown = (e) => {
  if (!clip || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  e.preventDefault();
  pause(true);
  looping = false;
  const frame = Math.round(60 * clock) + (e.key === 'ArrowRight' ? 1 : -1);
  seek(T.MathUtils.clamp(frame / 60, 0, clip.duration));
};
timeline.oninput = () => {
  pause(true);
  looping = false;
  seek(timeline.valueAsNumber);
};
$('stay').onclick = () => {
  if (!clip) return;
  staying = !staying;
  stopAtEnd = !staying;
  $('stay').textContent = staying ? 'Stand up' : 'Stay seated';
  $('stay').setAttribute('aria-pressed', String(staying));
  if (staying && clock >= release) playClip();
  pause(false);
};
$('toggle').onclick = () => {
  if (!clip) return;
  if (clock >= clip.duration) playClip();
  pause(playing);
};
$<HTMLSelectElement>('speed').onchange = (e) => (speed = Number((e.target as HTMLSelectElement).value));
function view(side: string) {
  orbitYaw = 0;
  controls.target.copy(fixedTarget);
  closeView = side === 'feet';
  grid.visible = !closeView && !serving;
  setRoom();
  floor.material = closeView ? ruled : plain;
  if (closeView) camera.position.copy(fixedTarget).add(new T.Vector3(-0.52, 0.84, 1.56));
  else if (serving && side === 'r') camera.position.copy(fixedTarget).add(new T.Vector3(-0.52, 0.31, 0.115));
  else if (side === 'l' || side === 'r')
    camera.position.copy(fixedTarget).add(new T.Vector3(side === 'r' ? -0.5 : 0.5, 0.12, 0.36));
  else if (side === 'lap') camera.position.copy(fixedTarget).add(new T.Vector3(0.48, 0.48, 1.35));
  else if (side === 'meal' || side === 'follow')
    camera.position.copy(fixedTarget).add(new T.Vector3(2.6, 1.2, 3.4));
  else if (side === 'upper') camera.position.copy(fixedTarget).add(new T.Vector3(1.23, 0.57, 1.87));
  else if (side === 'right') camera.position.copy(fixedTarget).add(new T.Vector3(-1.8, 0.59, 1.5));
  else if (side === 'cup') camera.position.copy(fixedTarget).add(new T.Vector3(-0.75, 0.26, 0.53));
  else if (side === 'grip') camera.position.copy(fixedTarget).add(new T.Vector3(0.5, 0.31, 0.41));
  else if (side === 'sip') camera.position.copy(fixedTarget).add(new T.Vector3(0.71, 0.03, 0.38));
  else if (side === 'side') camera.position.set(4.15, 1.38, 0.4);
  else if (side === 'front') camera.position.set(0, 1.55, 4.6);
  else if (side === 'fixed') camera.position.set(5.45, 2.8, 4.2);
  else camera.position.set(3.32, 2.0, 2.93);
  followTarget(clock);
  controls.update();
}
$<HTMLSelectElement>('camera').onchange = (e) => view((e.target as HTMLSelectElement).value);
controls.addEventListener('change', () => {
  if (!playing) renderer.render(scene, camera);
});
let last = 0;
function tick(now: number) {
  if (playing && clip) {
    let t = clock + Math.min(0.1, (now - last) / 1000) * speed;
    // Cross-fade the quiet part of the seated take. Once a blend starts,
    // finish it even if stand-up was requested in the middle of it.
    if (staying && clock < release && t > release - blendTime) looping = true;
    if (looping && t >= release) {
      t -= loopLength;
      looping = false;
    }
    const w = looping ? (t - release + blendTime) / blendTime : 0;
    if (t >= clip.duration && (stopAtEnd || room)) {
      pause(true);
      seek(clip.duration);
    } else if (t >= clip.duration) playClip();
    else seek(t, w * w * (3 - 2 * w));
  }
  last = now;
  requestAnimationFrame(tick);
}
choose(people.value).then(() => {
  view(room ? 'follow' : 'oblique');
  Object.assign(window, { study: { seek, view, choose, playClip, pause } });
  requestAnimationFrame(tick);
});
