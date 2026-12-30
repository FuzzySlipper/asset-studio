import * as T from 'three';
import { timber } from './common-room.ts';
import type { DrinkStation } from './drink-station.ts';
import { setExpression, type DrinkTrack } from './cup-track.ts';

function shape(parent: T.Object3D, geo: T.BufferGeometry, color: number, roughness = 0.65) {
  const m = new T.Mesh(geo, new T.MeshStandardMaterial({ color, roughness }));
  m.castShadow = m.receiveShadow = true;
  parent.add(m);
  return m;
}
function turned(parent: T.Object3D, profile: number[][], color: number, roughness = 0.65) {
  return shape(
    parent,
    new T.LatheGeometry(
      profile.map(([x, y]) => new T.Vector2(x, y)),
      64,
    ),
    color,
    roughness,
  );
}

export function drinkingCup(scene: T.Scene, layout: DrinkStation) {
  const { cupHeight, cupRadius, lipRadius, interior } = layout;
  const prop = new T.Group();
  prop.name = 'DrinkingCup';
  scene.add(prop);
  function pot(profile: number[][], color: number, roughness = 0.24) {
    const obj = turned(prop, profile, color, roughness);
    obj.position.y = -cupHeight / 2;
    return obj;
  }
  const r = cupRadius,
    h = cupHeight;
  pot(
    [
      [0, 0],
      [r - 0.0085, 0],
      [r - 0.0065, 0.001],
      [r - 0.0065, 0.005],
      [r - 0.0025, 0.009],
      [r, 0.019],
      [r, h - 0.01],
      [lipRadius, h - 0.004],
      [lipRadius, h - 0.001],
      [r + 0.0005, h],
      [r - 0.0025, h],
      [interior + 0.001, h - 0.001],
      [interior, h - 0.01],
      [interior, 0.018],
      [interior - 0.005, 0.012],
      [0, 0.012],
    ],
    new T.Color(layout.color).getHex(),
  );
  for (const y of [0.012, h - 0.022, h - 0.016, h - 0.0025]) {
    const rad = y > h - 0.006 ? lipRadius : y < 0.015 ? r - 0.0015 : r;
    const width = y > h - 0.006 ? 0.0021 : 0.00082;
    const band = shape(prop, new T.TorusGeometry(rad - 0.0002, width, 10, 64), 0xffd99a, 0.4);
    band.rotation.x = Math.PI / 2;
    band.position.y = y - h / 2;
  }
  const surface = new T.CircleGeometry(interior + 0.00015, 64).rotateX(-Math.PI / 2);
  const liquid = shape(prop, surface, 0x652008, 0.12);
  liquid.name = 'Liquid';

  return { prop, liquid, surface };
}
export function service(scene: T.Scene, layout: DrinkStation) {
  const { table, cupHeight: h } = layout;
  const { prop, liquid, surface } = drinkingCup(scene, layout);
  const station = new T.Group();
  station.position.set(table.x, table.top, table.z);
  station.name = 'Table';
  scene.add(station);
  const wood = new T.Color(table.color).getHex(),
    dark = 0x633d25;
  const R = table.radius;
  const round = table.shape === 'cylinder';
  const top = shape(
    station,
    round
      ? new T.CylinderGeometry(R, R, table.thickness, 96)
      : new T.BoxGeometry(table.width, table.thickness, table.depth),
    wood,
  );
  top.position.y = -table.thickness / 2;
  top.material.map = timber(7, 1.3);
  if (round) {
    for (const y of [-0.005, 0.006 - table.thickness, -0.019 - table.thickness]) {
      const band = shape(station, new T.TorusGeometry(y < -0.05 ? R - 0.027 : R - 0.003, 0.004, 6, 92), dark);
      band.position.y = y;
      band.rotation.x = Math.PI / 2;
    }
    shape(station, new T.CylinderGeometry(R - 0.02, R - 0.031, 0.041, 80), 0x844926).position.y = -0.066;
  } else {
    const height = table.top - table.thickness;
    for (const side of [-1, 1]) {
      const x = side * table.width * 0.34;
      shape(station, new T.BoxGeometry(0.075, height, 0.2), dark).position.set(x, -table.top + height * 0.5, 0);
      shape(station, new T.BoxGeometry(0.1, 0.074, 0.8 * table.depth), dark).position.set(x, 0.037 - table.top, 0);
      shape(station, new T.BoxGeometry(0.095, 0.08, table.depth * 0.92), dark).position.set(
        x,
        -table.thickness - 0.04,
        0,
      );
    }
    shape(station, new T.BoxGeometry(table.width * 0.79, 0.084, 0.062), dark).position.y = 0.22 - table.top;
  }
  // Breakfast sits across the table from the hand path.
  const bowl = new T.Group();
  station.add(bowl);
  bowl.position.set(-0.154, 0.002, 0.073);
  turned(
    bowl,
    [
      [0, 0],
      [0.065, 0],
      [0.065, 0.008],
      [0.112, 0.039],
      [0.121, 0.057],
      [0.12, 0.062],
      [0.114, 0.062],
      [0.098, 0.039],
      [0.063, 0.017],
      [0, 0.017],
    ],
    0xb75e33,
  );
  for (const [x, y, z, color] of [
    [0.023, 0.06, 0.039, 0x9aa13c],
    [-0.047, 0.061, 0.011, 0x952e21],
    [0.019, 0.058, -0.043, 0xc44728],
    [-0.006, 0.126, 0.001, 0xb64221],
  ]) {
    const apple = shape(bowl, new T.SphereGeometry(0.041, 18, 13), color, 0.54);
    apple.scale.y = 0.93;
    apple.position.set(x, y, z);
    const stem = shape(bowl, new T.CylinderGeometry(0.002, 0.0025, 0.017, 6), dark);
    stem.position.set(x, y + 0.041, z);
    stem.rotation.z = 0.19;
  }
  if (round) {
    turned(
      station,
      [
        [0.15, -0.71],
        [0.15, -0.68],
        [0.068, -0.54],
        [0.055, -0.52],
        [0.055, -0.28],
        [0.079, -0.245],
        [0.079, -0.219],
        [0.064, -0.202],
        [0.064, -0.15],
        [0.11, -0.105],
        [0.26, -0.087],
        [0.26, -0.045],
      ],
      dark,
    );
    for (let i = 0; i < 4; i++) {
      const leg = new T.Group();
      leg.rotation.y = (i * Math.PI) / 2 + 0.35;
      station.add(leg);
      const foot = shape(leg, new T.BoxGeometry(0.07, 0.055, 0.32), dark);
      foot.position.set(0, -table.top + 0.0275, 0.154);
    }
  }
  const up = new T.Vector3(),
    axis = new T.Vector3(0, 1, 0);
  const endP = new T.Vector3(),
    endQ = new T.Quaternion();
  const eyeBind = new WeakMap<T.Object3D, T.Quaternion>();
  function play(track: DrinkTrack, body: T.Object3D, t: number) {
    const i = Math.min(track.frames.length - 1, t * track.fps),
      u = i % 1;
    const a = track.frames[Math.floor(i)],
      b = track.frames[Math.ceil(i)];
    prop.position.fromArray(a.p).lerp(endP.fromArray(b.p), u);
    prop.quaternion.fromArray(a.q).slerp(endQ.fromArray(b.q), u);
    const face = body.getObjectByName('face') as T.SkinnedMesh;
    setExpression(
      face,
      a.face.map((v, k) => v + (b.face[k] - v) * u),
    );
    const [yaw, pitch] = a.gaze.map((v, k) => v + (b.gaze[k] - v) * u);
    for (const name of ['eyeL', 'eyeR', 'eyeL_1', 'eyeR_1']) {
      const eye = body.getObjectByName(name);
      if (!eye) continue;
      if (!eyeBind.has(eye)) eyeBind.set(eye, eye.quaternion.clone());
      eye.quaternion.setFromEuler(new T.Euler(pitch, yaw, 0, 'YXZ')).multiply(eyeBind.get(eye)!);
    }
    up.copy(axis).applyQuaternion(endQ.copy(prop.quaternion).invert());
    const pos = surface.attributes.position;
    const level = (a.fill + (b.fill - a.fill) * u - 0.5) * h;
    for (let j = 0; j < pos.count; j++) {
      pos.setY(j, level - (up.x * pos.getX(j) + up.z * pos.getZ(j)) / up.y);
    }
    pos.needsUpdate = true;
    surface.computeVertexNormals();
  }
  return { prop, play, liquid, bowl };
}
