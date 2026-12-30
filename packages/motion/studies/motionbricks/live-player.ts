import * as T from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { marketLane } from './market-lane.ts';
import { type ExchangeTake, ramp } from './exchange.ts';
import { liveSession, hz, limits, type LiveSetup } from './live-session.ts';
import { presets } from './live-presets.ts';
import { recording } from './live-record.ts';
import { obstacle } from './live-props.ts';
import {
  groundDistance,
  segmentDistance,
  type GroundPoint,
  type GroundPose,
} from '../../src/authoring/rendezvous.ts';
declare const sourceRig: { glb: string; take: ExchangeTake };
const $ = <E extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as E;
const host = $('stage'),
  layout = $<HTMLSelectElement>('layout'),
  views = $<HTMLSelectElement>('camera'),
  save = $<HTMLButtonElement>('save');
const play = $<HTMLButtonElement>('play'),
  speed = $<HTMLSelectElement>('speed');
const colours = [0xf3ac43, 0x24b9b3];
const scene = new T.Scene(),
  camera = new T.PerspectiveCamera(39, 1, 0.035, 80);
const renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = T.PCFShadowMap;
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
host.prepend(renderer.domElement);
const lane = marketLane();
lane.position.z = -1.22;
scene.add(lane);
scene.background = new T.Color(0xbcd4d6);
scene.fog = new T.FogExp2(0xd6c7ac, 0.041);
const sun = new T.DirectionalLight(0xffe0ba, 2.55);
sun.position.set(3.5, 7.1, 3.35);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.normalBias = 0.003;
sun.shadow.bias = -0.00036;
Object.assign(sun.shadow.camera, { left: -5.8, right: 5.8, top: 5.8, bottom: -5.8, near: 0.1, far: 18 });
sun.shadow.camera.updateProjectionMatrix();
const fill = new T.DirectionalLight(0xb5d6ff, 1.7);
fill.position.set(-2, 2, -4);
scene.add(sun, fill, new T.HemisphereLight(0xfff6dc, 0xd5d9eb, 1.92));
const overlay = new T.Group(),
  barrels = new T.Group();
scene.add(overlay, barrels);
function clear(group: T.Group) {
  group.traverse((o) => {
    if (o instanceof T.Mesh || o instanceof T.Line) {
      o.geometry.dispose();
      o.material.map?.dispose();
      o.material.dispose();
    }
  });
  group.clear();
}
const marker = (geo: T.BufferGeometry, colour: number, p: GroundPoint, y: number) => {
  const m = new T.Mesh(geo, new T.MeshBasicMaterial({ color: colour, side: T.DoubleSide }));
  m.rotation.x = -Math.PI / 2;
  m.position.set(p.x, y, p.z);
  overlay.add(m);
  return m;
};
function circle(p: GroundPoint, r: number, c: number, thickness = 0.029) {
  marker(new T.RingGeometry(r - thickness, r, 56), c, p, 0.012);
}
function arrow(p: GroundPose, c: number) {
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.Float32BufferAttribute([-0.1, -0.37, 0, 0, -0.54, 0, 0.1, -0.37, 0], 3));
  const a = marker(geo, c, p, 0.017);
  a.rotation.order = 'YXZ';
  a.rotation.y = p.yaw;
}
async function main() {
  const data = Uint8Array.from(atob(sourceRig.glb), (c) => c.charCodeAt(0));
  const bytes = await new Response(
    new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip')),
  ).arrayBuffer();
  const load = () => new GLTFLoader().parseAsync(bytes.slice(0), '');
  const {
    scene: actors,
    animations: [reference],
  } = await load();
  actors.traverse((o) => {
    if (o instanceof T.Mesh) {
      o.frustumCulled = false;
      o.castShadow = o.receiveShadow = true;
    }
  });
  scene.add(actors);
  const live = liveSession(actors, reference, sourceRig.take);
  let rec = recording(live);
  let replay: { time: number; setup: LiveSetup }[] = [];
  let setup: LiveSetup = structuredClone(Object.values(presets)[0]);
  let playing = false,
    dirty = true,
    last = performance.now(),
    debt = 0;
  type Tool = 'add' | 'remove' | undefined;
  let tool: Tool;
  const rings: T.Group[] = [];
  const instructions = 'Drag villagers to set their starts. Move barrels during the approach to reroute them.';
  for (const id of Object.keys(presets)) layout.add(new Option(id, id));
  for (const [k, id] of ['left', 'right'].entries()) {
    $(id).innerHTML =
      '<div class="row"><b>' +
      (k === 0 ? 'Giver' : 'Receiver') +
      '</b><output id="read' +
      k +
      '"></output></div><div class="row"><label>Heading<input type="range" min="-180" max="180" step="1" id="angle' +
      k +
      '"></label><label>Pace<input type="range" min=".7" max="1.4" step=".05" id="pace' +
      k +
      '"></label></div>';
    $('angle' + k).oninput = () => {
      setup.walkers[k].yaw = (+$<HTMLInputElement>('angle' + k).value * Math.PI) / 180;
      restart();
    };
    $('pace' + k).oninput = () => {
      const next = structuredClone(setup);
      next.walkers[k].speed = +$<HTMLInputElement>('pace' + k).value;
      if (!edit(next)) labels();
    };
  }
  function labels() {
    setup.walkers.forEach((w, k) => {
      $<HTMLInputElement>('angle' + k).value = String(Math.round((w.yaw * 180) / Math.PI));
      $<HTMLInputElement>('pace' + k).value = String(w.speed);
      $('read' + k).textContent = Math.round((w.yaw * 180) / Math.PI) + '°   ·   ' + w.speed.toFixed(2) + ' m/s';
    });
  }
  function drawRoutes() {
    clear(overlay);
    rings.length = 0;
    const { plan, routes, stage } = live.info();
    for (let k = 0; k < 2; k++) {
      const path = routes[k],
        c = colours[k];
      const g = new T.Group();
      overlay.add(g);
      rings.push(g);
      const n = overlay.children.length;
      circle({ x: 0, z: 0 }, 0.32, c, 0.043);
      arrow({ x: 0, z: 0, yaw: 0 }, c);
      for (const obj of overlay.children.slice(n)) g.add(obj);
      if (!plan || stage === 'exchange') continue;
      const end = path.at(-1)!;
      circle(end, 0.27, c, 0.035);
      for (let j = 1; j < path.length; j++) {
        const a = path[j - 1],
          b = path[j],
          len = groundDistance(a, b);
        for (let u = 0.1; u < len; u += 0.16)
          marker(
            new T.CircleGeometry(0.037, 14),
            c,
            { x: a.x + ((b.x - a.x) * u) / len, z: a.z + ((b.z - a.z) * u) / len },
            0.009,
          );
      }
    }
    if (plan && stage !== 'departure' && stage !== 'complete') {
      circle(plan.centre, 0.169, 0xfffcce, 0.033);
      circle(plan.centre, 0.074, 0xfffbd5, 0.069);
    }
    dirty = true;
  }
  function updateBarrels() {
    if (barrels.children.length !== setup.obstacles.length) {
      clear(barrels);
      setup.obstacles.forEach((o, i) => barrels.add(obstacle(o, i)));
    } else setup.obstacles.forEach((o, k) => barrels.children[k].position.set(o.x, 0, o.z));
    dirty = true;
  }
  function status() {
    const { time, owner, plan, stage, pending, current, shared, revision, stationary } = live.info();
    const done = stage === 'complete' || stage === 'held';
    play.textContent = done ? 'Replay' : playing ? 'Pause' : time ? 'Resume' : 'Start';
    play.disabled = stage === 'blocked' && !pending && stationary;
    save.disabled = time === 0;
    $<HTMLButtonElement>('log').disabled = time === 0;
    $('activity').textContent = pending
      ? 'Changing route'
      : stage === 'blocked'
        ? 'No reachable meeting'
        : stage === 'approach'
          ? time === 0
            ? 'Meeting planned'
            : current.some((s) => s.swing < 0)
              ? 'Waiting for partner'
              : 'Approaching'
          : stage === 'exchange'
            ? shared
              ? 'Shared grip'
              : owner === 'giver'
                ? 'Offering'
                : 'Taking the cup'
            : stage === 'departure'
              ? 'Walking on'
              : stage === 'complete'
                ? 'Delivered'
                : 'Contact missed';
    $('driver').textContent = (owner === 'receiver' ? 'Receiver' : 'Giver') + ' holds the cup';
    $('summary').textContent = plan
      ? 'Meeting   ' + plan.centre.x.toFixed(2) + ', ' + plan.centre.z.toFixed(2) + ' m  ·  Plan ' + revision
      : 'Move a barrel to open a path';
    $('clock').textContent = time.toFixed(1) + ' s';
    for (const [k, s] of current.entries()) {
      rings[k].position.set(s.root.x, 0, s.root.z);
      rings[k].rotation.y = s.root.yaw;
      $<HTMLInputElement>('angle' + k).disabled = time > 0;
      $<HTMLInputElement>('pace' + k).disabled = stage !== 'approach' && stage !== 'blocked';
    }
    for (const id of ['add', 'remove', 'reroute'])
      $<HTMLButtonElement>(id).disabled = stage !== 'approach' && stage !== 'blocked';
  }
  function draw() {
    const { plan, current, stage, events, time } = live.info();
    const focus = new T.Vector3();
    camera.fov = 39;
    if (views.value === 'follow') {
      const a = current[0].root,
        b = current[1].root;
      const mid = new T.Vector3((a.x + b.x) / 2, 0, (a.z + b.z) / 2);
      const d = groundDistance(a, b),
        dist = Math.max(3.2, 1.75 + d * 1.14) * Math.max(1, 1.67 / camera.aspect);
      const close = ramp(d, 3.3, 1.1);
      // Look from the recipient's side during the actual release.
      const hold = events.find((e) => e.name === 'shared');
      const reverse = hold && time < hold.time + 1.9;
      const turn = plan ? plan.centre.yaw - 0.68 + (reverse ? Math.PI : 0) : 0;
      focus.copy(mid);
      focus.y = 0.82 + 0.36 * close;
      // Raise the orbit where it would pass through the stalls on
      // either side. Keep its distance to the group while looking down.
      const dz = Math.cos(turn);
      const reach = dz < 0 ? (focus.z + 3.04) / -dz : (6.35 - focus.z) / dz;
      const high = Math.max(0.24 + 0.41 * (1 - close), Math.acos(Math.min(1, Math.max(0.06, reach / dist))));
      camera.position
        .copy(focus)
        .add(
          new T.Vector3(
            Math.sin(turn) * Math.cos(high),
            Math.sin(high),
            Math.cos(turn) * Math.cos(high),
          ).multiplyScalar(dist),
        );
    } else if (views.value === 'grip') {
      focus.copy(live.cup.position);
      const yaw = (plan?.centre.yaw ?? 0) + (live.info().owner === 'receiver' ? 2.75 : -0.66);
      camera.position.copy(focus).add(new T.Vector3(Math.sin(yaw) * 0.91, 0.34, Math.cos(yaw) * 0.91));
    } else if (views.value === 'sky') {
      camera.position.set(0, Math.max(9.8, 15.2 / camera.aspect), 0.001);
    } else {
      const f = Math.max(1, 1.75 / camera.aspect);
      camera.position.set(0, 7.54 * f, 8.02 * f);
      focus.z = 0.2;
    }
    camera.lookAt(focus);
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);
    dirty = false;
  }
  function resize() {
    const { clientWidth: w, clientHeight: h } = host;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    dirty = true;
  }
  function pause(stop: boolean) {
    playing = !stop;
    last = performance.now();
    debt = 0;
    status();
  }
  function restart() {
    replay = [];
    selectTool(undefined);
    live.reset(setup);
    rec = recording(live);
    rec.capture();
    drawRoutes();
    updateBarrels();
    labels();
    pause(true);
    $('help').textContent = live.info().plan
      ? instructions
      : 'No safe approach. Move or remove barrels to reopen the lane.';
  }
  function choose(id: string) {
    layout.value = id;
    setup = structuredClone(presets[id]);
    restart();
  }
  function edit(next: LiveSetup) {
    if (live.info().time === 0) {
      setup = next;
      restart();
      return true;
    }
    if (!live.change(next)) {
      $('help').textContent = 'Leave room for the step in progress.';
      return false;
    }
    replay = [];
    setup = next;
    updateBarrels();
    labels();
    status();
    $('help').textContent = 'Finishing the current step, then choosing a new route.';
    if (live.info().stage === 'blocked' && !drag) pause(false);
    return true;
  }
  function advance() {
    const before = live.info();
    // Apply logged edits on their original simulation ticks. A new
    // manual edit during replay takes over from this point onward.
    const change = replay[0];
    if (change && change.time <= before.time + 1 / hz + 1e-7) {
      replay.shift();
      if (live.change(change.setup)) {
        setup = structuredClone(change.setup);
        labels();
        updateBarrels();
      }
    }
    live.advance();
    const after = live.info();
    if (before.time !== after.time) rec.capture();
    if (before.stage !== after.stage || before.revision !== after.revision) {
      drawRoutes();
      selectTool(undefined);
      const message =
        after.stage === 'blocked'
          ? 'No safe approach. Remove a barrel or move it to reopen the lane.'
          : after.stage === 'exchange'
            ? 'Both in position. Waiting for the receiver’s grip.'
            : after.stage === 'departure'
              ? 'Handed over. Both walkers are leaving.'
              : after.stage === 'complete'
                ? 'Replay the run, including route changes, or reset to edit the current layout.'
                : instructions;
      $('help').textContent = message;
    }
    if (after.stage === 'complete' || after.stage === 'held' || (after.stage === 'blocked' && after.stationary))
      playing = false;
    status();
    dirty = true;
  }
  function runTo(t: number) {
    for (let i = 0; i < 4000 && live.info().time < t - 1e-7; i++) {
      const prev = live.info().time;
      advance();
      if (live.info().time === prev) break;
    }
    draw();
  }
  function view(mode: string) {
    views.value = mode;
    overlay.visible = mode === 'plan' || mode === 'sky';
    $('routes').setAttribute('aria-pressed', String(overlay.visible));
    dirty = true;
  }
  layout.onchange = () => choose(layout.value);
  views.onchange = () => view(views.value);
  $('routes').onclick = () => {
    overlay.visible = !overlay.visible;
    $('routes').setAttribute('aria-pressed', String(overlay.visible));
    dirty = true;
  };
  play.onclick = () => {
    if (['complete', 'held'].includes(live.info().stage)) {
      const changes = rec.log().changes;
      setup = structuredClone(changes[0].setup);
      restart();
      replay = changes.slice(1);
    }
    pause(playing);
  };
  $('reset').onclick = () => {
    restart();
    view('plan');
  };
  function selectTool(mode: Tool) {
    tool = mode;
    for (const id of ['add', 'remove']) $(id).setAttribute('aria-pressed', String(id === mode));
    $('help').textContent =
      mode === 'add'
        ? 'Click open ground to place a barrel.'
        : mode === 'remove'
          ? 'Click a barrel to remove it.'
          : instructions;
  }
  for (const id of ['add', 'remove'] as const)
    $(id).onclick = () => {
      view('plan');
      selectTool(id === tool ? undefined : id);
    };
  // Place a new obstacle ahead of a walker on its actual current route.
  function block() {
    const { routes, current } = live.info();
    for (let k = 0; k < 2; k++) {
      const route = routes[k],
        start = current[k].root;
      let seg = 1,
        best = Infinity;
      for (let j = 1; j < route.length; j++) {
        const d = segmentDistance(start, route[j - 1], route[j]);
        if (d < best) {
          best = d;
          seg = j;
        }
      }
      for (let j = seg; j < route.length; j++)
        for (const u of [0.6, 0.82, 1]) {
          const a = j === seg ? start : route[j - 1],
            b = route[j];
          const x = a.x + (b.x - a.x) * u,
            z = a.z + (b.z - a.z) * u;
          if (setup.obstacles.some((o) => Math.hypot(x - o.x, z - o.z) < o.radius + 0.37)) continue;
          if (current.some((s) => Math.hypot(x - s.root.x, z - s.root.z) < 1.15)) continue;
          const next = structuredClone(setup);
          next.obstacles.push({ x, z, radius: 0.36 });
          if (edit(next)) return true;
        }
    }
    $('help').textContent = 'No room ahead. Reset or move a barrel.';
    return false;
  }
  $('reroute').onclick = () => {
    block();
  };
  const canvas = renderer.domElement,
    ray = new T.Raycaster(),
    plane = new T.Plane(new T.Vector3(0, 1, 0), 0);
  function point(e: PointerEvent) {
    const rect = canvas.getBoundingClientRect();
    ray.setFromCamera(
      new T.Vector2(
        (2 * (e.clientX - rect.left)) / rect.width - 1,
        1 - (2 * (e.clientY - rect.top)) / rect.height,
      ),
      camera,
    );
    return ray.ray.intersectPlane(plane, new T.Vector3());
  }
  function pick() {
    for (const p of live.people) p.mesh.computeBoundingSphere();
    const obj = ray.intersectObjects([...barrels.children, ...live.people.map((p) => p.group)], true)[0]?.object;
    if (!obj) return;
    let node = obj;
    while (node.parent && node.parent !== barrels && node.parent !== actors) node = node.parent;
    if (node.parent === barrels) return { barrel: true, id: barrels.children.indexOf(node) };
    const id = live.people.findIndex((p) => p.group === node);
    if (id >= 0) return { barrel: false, id };
  }
  let drag: { barrel: boolean; id: number; dx: number; dz: number; resume: boolean } | undefined;
  canvas.onpointerdown = (e) => {
    if (!['approach', 'blocked'].includes(live.info().stage)) return;
    const p = point(e);
    if (!p) return;
    let target = pick();
    if (!target) {
      const id = live.info().current.findIndex((s) => groundDistance(p, s.root) < 0.4);
      if (id !== -1) target = { id, barrel: false };
    }
    if (tool) {
      const next = structuredClone(setup);
      if (tool === 'remove' && target?.barrel) next.obstacles.splice(target.id, 1);
      else if (tool === 'add' && valid(p, 0.36)) next.obstacles.push({ x: p.x, z: p.z, radius: 0.36 });
      else return;
      edit(next);
      selectTool(undefined);
      return;
    }
    if (!target) return;
    if (!target.barrel && live.info().time > 0) {
      $('help').textContent = 'Reset to reposition walkers. Barrels can move during the approach.';
      return;
    }
    const obj = target.barrel ? setup.obstacles[target.id] : setup.walkers[target.id];
    drag = { ...target, dx: obj.x - p.x, dz: obj.z - p.z, resume: playing };
    pause(true);
    canvas.setPointerCapture(e.pointerId);
  };
  function valid(p: GroundPoint, r: number, skip = -1, who = -1) {
    return (
      p.x >= limits.min.x + r &&
      p.x <= limits.max.x - r &&
      p.z >= limits.min.z + r &&
      p.z <= limits.max.z - r &&
      setup.obstacles.every((o, i) => i === skip || groundDistance(p, o) > r + o.radius + 0.02) &&
      live.info().current.every((w, k) => k === who || groundDistance(p, w.root) > r + 0.46)
    );
  }
  canvas.onpointermove = (e) => {
    if (!drag) return;
    const hit = point(e);
    if (!hit) return;
    const p = { x: hit.x + drag.dx, z: hit.z + drag.dz };
    const next = structuredClone(setup);
    if (drag.barrel) {
      if (!valid(p, next.obstacles[drag.id].radius, drag.id)) return;
      Object.assign(next.obstacles[drag.id], p);
    } else {
      if (!valid(p, 0.45, -1, drag.id)) return;
      Object.assign(next.walkers[drag.id], p);
    }
    edit(next);
  };
  canvas.onpointerup = canvas.onpointercancel = () => {
    if (drag?.resume || (live.info().stage === 'blocked' && live.info().pending)) pause(false);
    drag = undefined;
  };
  function download(name: string, bytes: Blob) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(bytes);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 4000);
  }
  $('log').onclick = () => {
    pause(true);
    download('market-lane.live.json', new Blob([JSON.stringify(rec.log())], { type: 'application/json' }));
  };
  save.onclick = async () => {
    pause(true);
    save.disabled = true;
    save.textContent = 'Saving…';
    try {
      const glb = await rec.exportScene((await load()).scene);
      download('market-lane.glb', new Blob([glb], { type: 'model/gltf-binary' }));
    } finally {
      save.disabled = false;
      save.textContent = 'Save GLB';
    }
  };
  function tick(now: number) {
    if (playing) {
      debt += Math.max(0, Math.min(0.12, (now - last) / 1000)) * Number(speed.value);
      while (debt >= 1 / hz && playing) {
        advance();
        debt -= 1 / hz;
      }
    }
    last = now;
    if (dirty) draw();
    requestAnimationFrame(tick);
  }
  choose(layout.value);
  new ResizeObserver(resize).observe(host);
  resize();
  draw();
  requestAnimationFrame(tick);
  Object.assign(window, { study: { pause, choose, view, seek: runTo, block, info: live.info, edit } });
}
main().catch((e) => {
  $('driver').textContent = String(e);
  console.error(e);
});
