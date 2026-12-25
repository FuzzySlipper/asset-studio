import * as T from 'three';
import { reliefPalette } from '@asset-studio/parahuman/relief';
import { illustrate } from './pigment';
import { actor } from '../expressions/stage';
import { presets } from '../expressions/lighting';
import { actionAt, forward } from '../expressions/glance';
import { poses } from '../expressions/performance';
import type { Character } from '../expressions/bake';
import { indexOf, roles, directions, revised } from './cast';
import { street } from './street';

type Actor = ReturnType<typeof actor>;
export const state = {
  direction: revised,
  role: 2,
  frame: 'Faces',
  compare: false,
  vary: 0,
  angle: 12,
  distance: 8,
  time: 0,
  motion: 'Still',
  expression: 'Auto',
};
const positions = [
  [-2.18, 0.05, 14],
  [-1.08, -0.29, -10],
  [0, 0.16, 13],
  [1.12, -0.24, -15],
  [2.22, 0.07, -21],
];
const up = new T.Vector3(0, 1, 0),
  sun = new T.Vector3(0.54, 0.535, 0.88).normalize();
export const isStreet = () => state.frame === 'Street';
export function visible() {
  if (state.compare && !isStreet())
    return directions.map((_, d) => indexOf(state.vary === 2 ? state.direction : d, state.role));
  return roles.map((_, r) => indexOf(state.direction, r));
}

// Keep a single mesh, rig and occupancy map for each build. Repainting only
// changes the two pigment tables. Lighting and expressions remain live.
function finishes(a: Actor, role: number) {
  const { field } = a.model;
  const { rawColor, palette } = a.uniforms;
  const cache = new Map<number, { base: Uint8Array; accent: Uint8Array }>();
  let current = -1;
  return (direction: number) => {
    if (current === direction) return;
    let pair = cache.get(direction);
    if (!pair) {
      const copy = { face: field.face, rows: field.rows.map((row) => row.slice()) };
      illustrate(copy, role, direction);
      const base = new Uint8Array(rawColor.value.image.width * rawColor.value.image.height * 4);
      copy.rows.forEach((r, i) => base.set(r.slice(5, 8), 4 * i));
      pair = { base, accent: reliefPalette(copy) };
      cache.set(direction, pair);
    }
    rawColor.value.image.data = pair.base;
    rawColor.value.needsUpdate = true;
    palette.value.image.data = pair.accent;
    palette.value.needsUpdate = true;
    if ((direction === 2) !== (current === 2)) {
      const material = a.mesh.material;
      if (direction === 2) material.defines.COLORED_INK = 1;
      else delete material.defines.COLORED_INK;
      material.needsUpdate = true;
    }
    current = direction;
  };
}

export function theatre(root: HTMLElement, packed: string[]) {
  const renderer = new T.WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true });
  renderer.autoClear = false;
  renderer.setClearColor(0, 0);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.type = T.PCFShadowMap;
  root.append(renderer.domElement);
  const people = new Map<number, Actor & { paint: (direction: number) => void }>();
  const loading = new Map<number, Promise<void>>();
  async function load(id: number) {
    const bytes = Uint8Array.from(atob(packed[id]), (ch) => ch.charCodeAt(0));
    const model: Character = await new Response(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).json();
    const a = actor(renderer, model);
    a.lighting(presets.Balanced);
    a.floor.material.defines.STREET = 1;
    a.floor.position.y = 0.004;
    a.mesh.frustumCulled = false;
    people.set(id, Object.assign(a, { paint: finishes(a, id % roles.length) }));
  }
  async function ready() {
    for (const id of visible()) {
      if (!loading.has(id)) loading.set(id, load(id));
      await loading.get(id);
    }
  }
  const studio = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 12);
  const key = new T.OrthographicCamera(-1.22, 1.22, 1.22, -1.22, 0.1, 6);
  // The street uses one physical camera, expressed in each actor's local
  // coordinates. Keep the depth buffer intact across the five draws.
  const camera = new T.PerspectiveCamera(52, 1, 0.035, 74);
  const local = camera.clone();
  const target = new T.Vector3();
  let set: T.Scene | undefined;
  function pose(a: Actor, role: number, yaw: number, finish: number) {
    const { uniforms: u } = a;
    const action = actionAt(state.time, role);
    const live = state.motion !== 'Still';
    const look = live ? action.look : { ...forward };
    if (!live && isStreet() && role === state.role) {
      const t = 1 - T.MathUtils.smoothstep(state.distance, 1.25, 3.6);
      look.yaw = -0.73 * positions[role][2] * t;
      look.yawDeg = -0.27 * positions[role][2] * t;
      look.pitch = Math.atan2(1.59 - a.eyes.y, state.distance) * T.MathUtils.RAD2DEG * t * 0.62;
      look.pitchDeg = look.pitch * 0.61;
    }
    const stride = live && state.motion === 'Walk' && !isStreet() ? action.stride : null;
    const pose = a.sample(stride, look);
    const face = state.expression === 'Auto' ? (live ? action.expression : {}) : poses[state.expression];
    a.expression(face, 2, look, finish === revised ? 'contour' : 'blush');
    u.groundY.value = pose.floor;
    u.strength.value = 0.84;
    u.sun.value.copy(sun).applyAxisAngle(up, -yaw);
    key.position.copy(a.full).addScaledVector(u.sun.value, 2.9);
    key.lookAt(a.full);
    key.updateMatrixWorld();
    u.sunProject.value.multiplyMatrices(key.projectionMatrix, key.matrixWorldInverse);
    a.floor.visible = false;
    a.mesh.material = a.depth;
    u.lift.value = 0;
    renderer.setRenderTarget(a.shadow);
    renderer.clear();
    renderer.render(a.scene, key);
    renderer.setRenderTarget(null);
    a.surfaceView(undefined, look);
    a.floor.visible = isStreet();
    u.lift.value = 0.82;
    return pose;
  }
  function frameStreet(w: number, h: number) {
    if (!set) {
      set = street(sun);
      renderer.shadowMap.needsUpdate = true;
    }
    const [x, z] = positions[state.role];
    const follow = 1 - T.MathUtils.smoothstep(state.distance, 2, 7);
    const focus = people.get(indexOf(state.direction, state.role))!;
    camera.aspect = w / h;
    camera.position.set(x * follow, 1.59, state.distance + z * follow);
    const center = T.MathUtils.lerp(
      1.04,
      focus.eyes.y - 0.101,
      1 - T.MathUtils.smoothstep(state.distance, 1, 3.45),
    );
    camera.lookAt(x * follow, center, z * follow);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    renderer.render(set, camera);
  }
  function draw() {
    const ids = visible(),
      w = root.clientWidth,
      h = root.clientHeight;
    if (!w || !h || !ids.every((id) => people.has(id))) return;
    if (renderer.domElement.width !== w || renderer.domElement.height !== h) renderer.setSize(w, h, false);
    renderer.setViewport(0, 0, w, h);
    renderer.setScissorTest(false);
    renderer.setClearColor(0, 0);
    renderer.clear();
    if (isStreet()) frameStreet(w, h);
    ids.forEach((id, i) => {
      const a = people.get(id)!;
      const finish = state.compare && state.vary !== 1 ? i : state.direction;
      a.paint(finish);
      const role = id % roles.length;
      const [x, z, heading] = positions[role];
      const yaw = isStreet() ? heading * T.MathUtils.DEG2RAD : 0;
      const result = pose(a, role, yaw, finish);
      if (isStreet()) {
        local.copy(camera);
        local.position.sub(new T.Vector3(x, 0, z)).applyAxisAngle(up, -yaw);
        local.quaternion.premultiply(new T.Quaternion().setFromAxisAngle(up, -yaw));
        local.updateMatrixWorld();
        local.getWorldDirection(a.uniforms.toEye.value).negate();
        renderer.render(a.scene, local);
      } else {
        const left = Math.round((i * w) / ids.length),
          width = Math.round(((i + 1) * w) / ids.length) - left;
        const shoes = state.frame === 'Footwear',
          body = state.frame === 'Figures',
          bust = state.frame === 'Waist';
        const angle = state.angle * T.MathUtils.DEG2RAD;
        if (shoes) target.set(0, 0.18, 0.047);
        else if (body) target.set(0, 1.066, 0);
        else {
          target.copy(a.eyes);
          target.z -= 0.055;
          target.applyMatrix4(result.head);
          target.y -= result.floor + (bust ? 0.251 : 0.036);
        }
        const walkingFeet = shoes && state.motion === 'Walk';
        const shoeWidth = walkingFeet ? 1.11 : 0.61;
        const spanX = body ? 0.99 : bust ? 0.815 : shoes ? shoeWidth : 0.351;
        const span = Math.max(body ? 2.28 : bust ? 1.19 : walkingFeet ? 0.88 : 0.531, spanX * h / width);
        studio.top = span / 2;
        studio.bottom = -studio.top;
        studio.right = (span * width) / (2 * h);
        studio.left = -studio.right;
        studio.position
          .set(4 * Math.sin(angle), shoes ? 1.58 : body ? 0.27 : 0.08, 4 * Math.cos(angle))
          .add(target);
        studio.lookAt(target);
        studio.updateProjectionMatrix();
        studio.getWorldDirection(a.uniforms.toEye.value).negate();
        renderer.setViewport(left, 0, width, h);
        renderer.setScissor(left, 0, width, h);
        renderer.setScissorTest(true);
        renderer.render(a.scene, studio);
        renderer.setScissorTest(false);
      }
    });
  }
  return { ready, draw };
}
