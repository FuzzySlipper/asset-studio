import * as T from 'three';
import type { HumanModel } from '@asset-studio/parahuman';
import { reliefFace, unit } from '@asset-studio/parahuman/relief';

// Temporary period accessories. Fit in the portrait pose and attach to the
// same bones as the stock wardrobe before the field or carrier is sampled.
export function uniform(human: HumanModel, role: number, direction: number) {
  const f = reliefFace(human);
  const scale = [1, 1.12, 1.04, 1.016][direction];
  const head = human.skeleton.bones.get('head')!;
  const chest = human.skeleton.bones.get('chest')!;
  const eyes = new T.Vector3().fromArray(f.eyes);
  const center = human.getLandmarkWorld('head.center');
  const radius = human.getLandmarkWorld('head.L').distanceTo(human.getLandmarkWorld('head.R')) * 0.5;
  const h = human.getLandmarkWorld('crown').y - eyes.y;
  const brim = h * 0.57;
  const hat = new T.Group();
  hat.position.set(0, eyes.y + brim, center.z);
  hat.rotation.z = [-0.052, 0.07, 0, -0.115, 0.132][role] * scale;
  const wide = Math.max(0.093, radius + 0.013);
  hat.scale.set(wide / 0.1, scale, Math.max(0.108, eyes.z - center.z + 0.033) / 0.112);
  const face = new T.Group();
  face.position.copy(eyes);
  const torso = new T.Group();
  torso.position.set(0, eyes.y - f.seam * unit - 0.102, 0.013);
  function piece(
    group: T.Group,
    geo: T.BufferGeometry,
    tint: string,
    x: number,
    y: number,
    z: number,
    tilt = 0,
  ) {
    const mesh = new T.Mesh(geo, new T.MeshStandardMaterial({ color: tint }));
    mesh.name = group === face ? 'wardrobe.beard.whiskers' : 'wardrobe.period';
    mesh.position.set(x, y, z);
    mesh.rotation.z = tilt;
    group.add(mesh);
    return mesh;
  }
  function round(
    group: T.Group,
    tint: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    tilt = 0,
  ) {
    const mesh = piece(group, new T.SphereGeometry(1, 14, 10), tint, x, y, z, tilt);
    mesh.scale.set(w, h, d);
    return mesh;
  }
  function band(tint: string, y: number, r: number, depth: number, height: number, flare = 1) {
    const m = piece(hat, new T.CylinderGeometry(r * flare, r, height, 26), tint, 0, y, 0);
    m.scale.z = depth / r;
  }
  const gold = '#df9d46',
    lit = '#ffe6a5',
    blue = '#263a56',
    coal = '#302c36',
    red = '#a52f32';
  function peak() {
    round(hat, coal, 0, -0.004, 0.101, 0.102, 0.011, 0.068).rotation.x = 0.09;
    band(gold, 0.012, 0.105, 0.12, 0.012);
    round(hat, gold, 0, 0.043, 0.125, 0.024, 0.028, 0.009);
    round(hat, red, 0, 0.043, 0.132, 0.012, 0.016, 0.005);
    round(hat, lit, 0, 0.043, 0.139, 0.005, 0.006, 0.003);
  }
  if (role === 0) {
    band(blue, 0.049, 0.103, 0.118, 0.102, 1.045);
    band(red, 0.108, 0.11, 0.126, 0.021);
    band(coal, 0.002, 0.106, 0.121, 0.016);
    peak();
  } else if (role === 1) {
    band(coal, 0, 0.159, 0.174, 0.014);
    band('#38333f', 0.085, 0.108, 0.121, 0.172, 1.085);
    band('#883542', 0.028, 0.111, 0.124, 0.043);
    band('#494552', 0.179, 0.12, 0.134, 0.02);
    piece(hat, new T.BoxGeometry(0.037, 0.031, 0.014), gold, 0.047, 0.025, 0.112).rotation.y = 0.4;
  } else if (role === 3) {
    band('#194243', 0.07, 0.105, 0.121, 0.15, 1.19);
    band(gold, 0.155, 0.126, 0.145, 0.026);
    band(coal, 0.003, 0.11, 0.125, 0.018);
    peak();
    for (const side of [-1, 1]) {
      round(hat, gold, side * 0.057, 0.078, 0.13, 0.074, 0.006, 0.007, side * 0.35);
      round(hat, gold, side * 0.059, 0.095, 0.13, 0.074, 0.005, 0.007, side * 0.35);
    }
    round(hat, gold, -0.07, 0.145, 0.113, 0.02, 0.038, 0.02);
    round(hat, red, -0.102, 0.235, 0.107, 0.044, 0.104, 0.044, 0.34);
    round(hat, '#e34d39', -0.099, 0.247, 0.123, 0.038, 0.094, 0.036, 0.46);
    round(hat, '#f79359', -0.118, 0.29, 0.139, 0.017, 0.047, 0.013, 0.58);
  } else if (role === 4) {
    band('#62372d', 0.017, 0.108, 0.123, 0.036);
    round(hat, '#753e2b', 0, 0.059, 0.023, 0.136, 0.061, 0.146, 0.083);
    round(hat, '#4b3031', 0, 0.001, 0.106, 0.097, 0.01, 0.063).rotation.x = 0.24;
  }
  // Facial hair uses the measured lip height and depth, leaving the mouth free to move.
  if (role === 0 || role === 1) {
    const lip = -unit * f.seam,
      tip = unit * f.lipDepth,
      hair = role === 0 ? '#51372e' : '#653222';
    for (const side of [-1, 1]) {
      if (role === 0) {
        round(face, hair, 0.019 * side, lip + 0.009, tip + 0.006, 0.026 * scale, 0.011, 0.011, -side * 0.29);
        round(
          face,
          '#674434',
          0.038 * side,
          lip + 0.001,
          tip - 0.001,
          0.014,
          0.019 * scale,
          0.01,
          side * 0.36,
        );
        round(face, '#b99a7f', 0.041 * side, lip + 0.004, tip + 0.006, 0.004, 0.013, 0.004, side * 0.45);
      } else {
        round(face, hair, 0.017 * side, lip + 0.011, tip + 0.007, 0.02, 0.007, 0.007, -side * 0.15);
        round(face, hair, 0.036 * side, lip + 0.013, tip + 0.004, 0.016, 0.005, 0.006, side * 0.56);
        round(face, hair, 0.07 * side, -0.026, -0.038, 0.02, 0.053, 0.03, side * -0.17);
      }
    }
  }
  if (role === 4 || role === 2) {
    const kerchief = role === 2 ? '#356778' : '#af3427';
    round(torso, kerchief, 0, -0.024, 0.012, 0.128, 0.051, 0.126);
    round(torso, kerchief, -0.034, -0.046, 0.144, 0.043, 0.035, 0.037, -0.3);
    round(torso, kerchief, -0.068, -0.106, 0.159, 0.03, 0.081, 0.022, -0.39).rotation.x = -0.48;
  } else {
    const stock = role === 1 ? '#f1c78d' : red;
    const collar = piece(torso, new T.CylinderGeometry(0.093, 0.115, 0.074, 24), stock, 0, -0.014, 0.008);
    collar.scale.z = 1.11;
    // The standing collar runs out into the shoulder seam.
    round(
      torso,
      role === 1 ? '#60293b' : role === 3 ? '#194d46' : '#31476e',
      0,
      -0.062,
      0,
      0.177,
      0.04,
      0.127,
    );
    if (role === 1) {
      for (const side of [-1, 1])
        round(torso, coal, side * 0.035, -0.04, 0.135, 0.041, 0.025, 0.021, side * 0.23);
      round(torso, '#733338', 0, -0.04, 0.15, 0.018, 0.02, 0.019);
    } else {
      round(torso, gold, 0, -0.012, 0.127, 0.014, 0.013, 0.008);
    }
  }
  if (role === 2) {
    // A bundle of folded broadsheets under the arm.
    const stack = new T.Group();
    const hip = human.getLandmarkWorld('waist.L');
    stack.position.set(hip.x * 0.82, hip.y - 0.117, hip.z + 0.129);
    stack.scale.set(0.9, 0.9, 0.9);
    stack.rotation.set(-0.24, -0.32, -0.15);
    for (let i = 0; i < 4; i++) {
      piece(
        stack,
        new T.BoxGeometry(0.197, 0.266, 0.022),
        ['#956b50', '#c79b67', '#e1b77a', '#fae1a0'][i],
        0,
        0.013 * i,
        0.021 * i,
        i * 0.04,
      );
    }
    const front = new T.Group();
    front.position.set(0, 0.039, 0.078);
    front.rotation.z = 0.12;
    const line = (x: number, y: number, w: number, h: number) =>
      piece(front, new T.BoxGeometry(w, h, 0.009), coal, x, y, 0);
    line(0, 0.092, 0.157, 0.023);
    line(0, 0.063, 0.175, 0.008);
    for (let i = 0; i < 6; i++) for (const side of [-1, 1]) line(0.045 * side, 0.04 - i * 0.025, 0.07, 0.009);
    piece(front, new T.BoxGeometry(0.017, 0.28, 0.015), '#914731', 0, 0, 0.007);
    stack.add(front);
    piece(stack, new T.BoxGeometry(0.245, 0.168, 0.14), '#814529', 0, -0.082, 0.037);
    piece(stack, new T.BoxGeometry(0.245, 0.046, 0.152), '#542f24', 0, -0.016, 0.037);
    piece(stack, new T.BoxGeometry(0.044, 0.057, 0.015), gold, 0, -0.033, 0.119);
    human.skeleton.bones.get('spine')!.attach(stack);
  }
  head.attach(hat);
  head.attach(face);
  chest.attach(torso);
  // Pull bangs away from the eyes and tuck the crown under the local brim.
  const local = hat.matrixWorld.clone().invert(),
    v = new T.Vector3();
  return (mesh: T.Mesh, g: T.BufferGeometry) => {
    if (role === 2 || !mesh.name.includes('hair')) return;
    const p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      if (v.z > eyes.z - 0.015 && Math.abs(v.x) < 0.072)
        v.y = Math.max(v.y, eyes.y + 0.023 + 0.24 * (0.072 - Math.abs(v.x)));
      v.applyMatrix4(local);
      const r = Math.hypot(v.x / 0.09, v.z / 0.102);
      const t = T.MathUtils.smoothstep(v.y, -0.032, 0.008);
      if (r > 1) {
        const k = 1 - t + t / r;
        v.x *= k;
        v.z *= k;
      }
      v.y = Math.min(v.y, 0.036);
      v.applyMatrix4(hat.matrixWorld);
      p.setXYZ(i, v.x, v.y, v.z);
    }
    g.computeVertexNormals();
  };
}
