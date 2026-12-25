import * as T from 'three';

// A small, repeatable first-person set. Dimensions are in metres. Its stepped
// cornices, flags, paving and planting are instanced boxes, not a scene image.
export function street(sun: T.Vector3) {
  const scene = new T.Scene();
  scene.background = new T.Color(0x9cc4da);
  scene.fog = new T.FogExp2(0xe3e2dc, 0.018);
  let seed = 559;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const poses: T.Matrix4[] = [],
    colors: T.Color[] = [];
  const dummy = new T.Object3D();
  function block(
    tint: number,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    jitter = 0.08,
    tilt = 0,
  ) {
    dummy.position.set(x, y, z);
    dummy.scale.set(w, h, d);
    dummy.rotation.x = tilt;
    dummy.updateMatrix();
    poses.push(dummy.matrix.clone());
    colors.push(new T.Color(tint).multiplyScalar(1 + (random() - 0.5) * jitter * 2));
  }
  const timber = 0x654135,
    iron = 0x3b3333,
    gold = 0xebae58,
    stone = 0xb69e85,
    cream = 0xffdfaa,
    brick = 0xad5841;
  function label(text: string, x: number, y: number, z: number, w: number, h: number, color: string) {
    const surface = document.createElement('canvas');
    const ctx = surface.getContext('2d')!;
    surface.width = Math.round(w * 104);
    surface.height = Math.round(h * 104);
    ctx.fillStyle = color;
    ctx.font = 'bold ' + Math.floor(surface.height * 0.77) + 'px Georgia, serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, surface.width / 2, surface.height * 0.54, surface.width * 0.93);
    const tex = new T.CanvasTexture(surface);
    tex.colorSpace = T.SRGBColorSpace;
    tex.magFilter = T.NearestFilter;
    const sign = new T.Mesh(
      new T.PlaneGeometry(w, h),
      new T.MeshLambertMaterial({ map: tex, alphaTest: 0.35 }),
    );
    sign.position.set(x, y, z);
    sign.receiveShadow = true;
    scene.add(sign);
  }
  function planter(x: number, y: number, z: number, w: number) {
    block(timber, x, y, z, w, 0.15, 0.23);
    block(0xa85b39, x, y + 0.05, z + 0.01, w + 0.04, 0.04, 0.26);
    for (let n = 0; n < w * 41; n++) {
      const a = x + w * (random() - 0.5),
        b = y + 0.1 + 0.12 * random(),
        c = z + 0.14 * (random() - 0.5);
      block(random() < 0.64 ? 0x566633 : 0x82933d, a, b, c, 0.069, 0.14 * random() + 0.07, 0.071, 0.36);
      if (random() < 0.36) {
        const petal = random() < 0.6 ? 0xdb5026 : 0xffb645;
        block(petal, a, b + 0.11, c, 0.063, 0.034, 0.052);
        block(petal, a, b + 0.11, c, 0.034, 0.062, 0.035);
      }
    }
  }
  function windowBay(x: number, y: number, z: number, paint: number) {
    block(timber, x, y, z, 0.99, 1.54, 0.13);
    block(0x233343, x, y, z + 0.075, 0.84, 1.38, 0.04);
    for (const s of [-1, 1]) {
      block(0x436070, x + s * 0.22, y + 0.389, z + 0.1, 0.377, 0.535, 0.015);
      block(0x34444b, x + s * 0.22, y - 0.22, z + 0.105, 0.36, 0.56, 0.018);
      block(paint, x + s * 0.729, y, z + 0.019, 0.38, 1.48, 0.072);
      for (let j = 0; j < 13; j++)
        block(paint, x + s * 0.729, y - 0.644 + 0.106 * j, z + 0.062, 0.316, 0.081, 0.047, 0.18, 0.12);
    }
    for (let k = -1; k <= 1; k++) block(timber, x, y + k * 0.34, z + 0.121, 0.89, 0.041, 0.06);
    block(timber, x, y, z + 0.134, 0.048, 1.38, 0.064);
    block(cream, x, y - 0.806, z, 0.182 + 1, 0.115, 0.39);
    block(stone, x, y + 0.8, z, 1.22, 0.173, 0.33);
    if (random() < 0.73) planter(x, y - 0.706, z + 0.16, 1);
  }
  function shop(x: number, z: number, title: string, paint: number, walls: number, awning: number) {
    block(walls, x, 3.93, z - 2, 6, 7.86, 4);
    for (let k = 0; k < 4; k++) {
      const y = 0.105 + k * 0.204;
      for (let n = 0; n < 10; n++) block(stone, x - 2.7 + 0.6 * n, y, z + 0.048, 0.593, 0.194, 0.133, 0.21);
    }
    for (const y of [3.33, 5.73, 7.75]) {
      block(0xe1c598, x, y, z, 6.04, 0.18, 0.32);
      block(timber, x, y - 0.12, z, 6.02, 0.08, 0.235);
    }
    for (let n = -1; n <= 1; n++) {
      windowBay(x + n * 1.92, 4.54, z, paint);
      windowBay(x + n * 1.92, 6.79, z, paint);
    }
    for (let n = 0; n < 14; n++) block(brick, x, 7.9 + n * 0.143, z - 0.182 * n, 6.27, 0.17, 0.74, 0.22);
    block(0x7d463b, x + 1.43, 8.69, z - 1, 0.41, 2.22, 0.57);
    for (let j = 0; j < 3; j++) block(timber, x + 1.43, 9.76 + j * 0.079, z - 1, 0.53, 0.068, 0.69);
    block(paint, x, 1.69, z + 0.09, 5.66, 3.16, 0.23);
    const door = x - 1.61;
    block(iron, door, 1.28, z + 0.21, 1.13, 2.55, 0.053);
    block(0x324448, door, 1.78, z + 0.25, 0.887, 1.24, 0.051);
    for (let j = 0; j < 3; j++) block(timber, door, 1.21 + j * 0.43, z + 0.305, 0.94, 0.044, 0.09);
    block(timber, door, 1.78, z + 0.294, 0.047, 1.22, 0.09);
    block(gold, door + 0.38, 0.98, z + 0.29, 0.055, 0.127, 0.092);
    for (let j = 0; j < 2; j++)
      block(stone, door, 0.055 + j * 0.109, z + 0.32, 1.56 - j * 0.19, 0.103, 0.7 - 0.23 * j);
    block(0x292834, x + 0.96, 1.49, z + 0.223, 3.31, 1.974, 0.075);
    for (let col = 0; col < 7; col++) {
      const left = x - 0.432 + col * 0.468;
      block(0x385260, left, 2.087, z + 0.273, 0.414, 0.676, 0.029, 0.3);
      block(timber, left - 0.23, 1.497, z + 0.302, 0.058, 2, 0.096);
      // A dark shop interior, broken runs of books and parcels behind glass.
      for (let r = 0; r < 2; r++)
        for (let b = 0; b < 6; b++) {
          const v = 0.084 + 0.166 * random();
          block(
            [0x955036, 0xc5924d, 0x4b6363, 0x712e35, 0x4d3934][Math.floor(random() * 5)],
            left - 0.18 + b * 0.072,
            0.73 + r * 0.338 + v / 2,
            z + 0.29,
            0.055,
            v,
            0.055,
            0.24,
          );
        }
    }
    for (let i = 0; i < 4; i++) block(timber, x + 0.96, 0.686 + 0.34 * i, z + 0.323, 3.38, 0.048, 0.14);
    block(timber, x + 0.96, 0.616, z + 0.39, 3.54, 0.161, 0.36);
    for (const dx of [-2.66, -0.802, 2.682]) {
      block(paint, x + dx, 1.3, z + 0.248, 0.198, 2.61, 0.277);
      for (const y of [0.175, 2.49]) block(iron, x + dx, y, z + 0.257, 0.285, 0.22, 0.323);
    }
    block(iron, x, 2.904, z + 0.23, 5.78, 0.591, 0.3);
    for (const y of [2.67, 3.14]) block(gold, x, y, z + 0.398, 5.65, 0.022, 0.032);
    label(title, x, 2.904, z + 0.392, 5.27, 0.45, '#ffda8d');
    if (x >= 0)
      for (let i = 0; i < 15; i++) {
        const c = i % 2 ? cream : awning;
        const u = x - 0.705 + i * 0.238;
        for (let j = 0; j < 10; j++)
          block(c, u, 2.585 - j * 0.034, z + 0.36 + j * 0.106, 0.239, 0.057, 0.115, 0.035);
        block(c, u, 2.209, z + 1.31, 0.239, 0.14, 0.066);
        block(c, u, 2.12, z + 1.31, 0.172, 0.051, 0.066);
      }
    if (x > 0) planter(x + 0.89, 0.735, z + 0.5, 2.8);
    if (x === 0) {
      for (const s of [-1, 1]) {
        const u = x + 0.076 + s * 0.64;
        block(0xe5c591, u, 1.36, z + 0.4, 0.51, 0.758, 0.022);
        label(s < 0 ? 'NEWS' : 'EXTRA', u, 1.635, z + 0.418, 0.46, 0.142, '#6e271c');
        for (let l = 0; l < 6; l++) {
          const w = 0.19 + 0.215 * random();
          block(0x634c41, u + w * 0.5 - 0.204, 1.5 - l * 0.078, z + 0.418, w, 0.014, 0.012);
        }
      }
    }
  }
  shop(0, -2.1, 'T H E   R E D G A T E   P O S T', 0x365353, 0xf1ce9f, 0xa7392f);
  for (const sign of [-1, 1])
    for (let d = 1; d <= 4; d++)
      shop(
        sign * d * 6,
        -2.1 - random() * 0.51,
        sign < 0 ? 'R I V E R   T A V E R N' : 'H A L E   &   S O N',
        sign < 0 ? 0x7d392b : 0x344762,
        sign < 0 ? 0xd98761 : 0xd9bd90,
        sign < 0 ? 0x56715c : 0x3f5769,
      );
  // Level, tightly fitted flags on the footway. The gutter starts well
  // clear of the actors to make their feet a common scale reference.
  block(0x7c6d64, 0, -0.061, 9, 52, 0.084, 30);
  for (let j = 0; j < 77; j++) {
    const z = -2 + j * 0.248;
    for (let n = -Math.ceil(16 - j * 0.115); n <= Math.ceil(16 - j * 0.115); n++) {
      for (const s of [-1, 1]) {
        const x = (n * 2 + (s + 1) / 2 + (j % 2) * 0.5) * 0.431;
        block(j < 13 ? 0xc8b39a : j === 13 ? 0x908078 : 0xab9279, x, -0.049, z, 0.422, 0.097, 0.242, 0.178);
      }
    }
  }
  for (const sign of [-1, 1]) {
    for (let n = 0; n < 4; n++) {
      const x = sign * (2.94 + n * 5.99),
        z = -0.85;
      block(iron, x, 1.49, z, 0.086, 2.98, 0.086);
      for (const y of [0.165, 2.66, 3.12]) block(iron, x, y, z, 0.217, 0.117, 0.217);
      block(0xffda83, x, 2.88, z, 0.196, 0.365, 0.193);
      for (let k = 0; k < 5; k++)
        block(iron, x, 3.128 + k * 0.045, z, 0.34 - k * 0.059, 0.048, 0.34 - k * 0.059);
      for (let tier = 0; tier < 2; tier++) {
        for (let k = 0; k < 6; k++)
          block(0x855438, x, 0.084 + 0.09 * k + tier * 0.55, z, 0.629, 0.081, 0.523, 0.27);
        for (const s of [-1, 1])
          block(timber, x + s * 0.272, 0.294 + tier * 0.55, z + 0.27, 0.068, 0.555, 0.044);
      }
      planter(x, 1.162, z, 0.62);
    }
  }
  // A pair of pollarded street trees brackets the crossing. Keep the
  // sight line open from the opposite curb to all five silhouettes.
  for (const side of [-1, 1]) {
    const x = side < 0 ? -4.88 : 5.6,
      z = side < 0 ? 1.92 : 0.8;
    const limb = (dx: number, dy: number, dz: number, r: number) =>
      block(0x644538, x + dx, dy, z + dz, r, 0.231, r, 0.28);
    for (let j = 0; j < 17; j++) limb(0.087 * Math.sin(0.38 * j), 0.097 + 0.19 * j, 0, 0.299 - 0.005 * j);
    for (let b = 0; b < 6; b++) {
      const u = b * 2.4 + side,
        dx = Math.sin(u) * 1.22,
        dz = Math.cos(u) * 1.18,
        dy = 3.05 + 0.88 * random();
      for (let j = 0; j < 11; j++)
        limb(dx * j * 0.086, 2.18 + (dy - 2.18) * j * 0.096, dz * j * 0.086, 0.198 - j * 0.009);
      for (let i = -6; i <= 6; i++)
        for (let j = -6; j <= 6; j++) {
          const q = 1 - (i * i + j * j) / 41;
          if (q <= 0 || random() < 0.045) continue;
          const h = (0.57 + 0.21 * random()) * Math.sqrt(q);
          const sx = x + dx + i * 0.191,
            sz = z + dz + j * 0.19;
          block(0x3e613d, sx, dy, sz, 0.207, 2 * h, 0.212, 0.42);
          block(0x809644, sx, dy + h, sz, 0.214, 0.145, 0.215, 0.42);
          if (random() > 0.37) block(0x4e713d, sx, dy - h, sz, 0.148, 0.21, 0.173, 0.34);
        }
    }
    for (let i = 0; i < 6; i++) {
      block(0x77523b, x, 0.066 + 0.079 * i, z, 0.896, 0.07, 0.846, 0.26);
    }
    planter(x, 0.523, z, 0.9);
  }
  const material = new T.MeshLambertMaterial();
  material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      'varying vec3 surfacePoint;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nsurfacePoint=(instanceMatrix*vec4(position,1.)).xyz;',
      );
    shader.fragmentShader =
      'varying vec3 surfacePoint;\n' +
      shader.fragmentShader.replace(
        '#include <color_fragment>',
        `
      #include <color_fragment>
      vec3 grid=floor(surfacePoint*37.);
      float fleck=fract(sin(dot(grid,vec3(41.53,31.93,14.1)))*3528.);
      diffuseColor.rgb*=.94+.12*fleck-(fleck<.047?.21:0.);
    `,
      );
  };
  const village = new T.InstancedMesh(new T.BoxGeometry(), material, poses.length);
  for (let i = 0; i < poses.length; i++) {
    village.setMatrixAt(i, poses[i]);
    village.setColorAt(i, colors[i]);
  }
  village.castShadow = village.receiveShadow = true;
  const key = new T.DirectionalLight(0xffe4bc, 3.45);
  key.position.copy(sun).multiplyScalar(18);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -13, right: 13, top: 11, bottom: -11, near: 0.1, far: 46 });
  key.shadow.normalBias = 0.019;
  key.shadow.camera.updateProjectionMatrix();
  scene.add(village, key, new T.HemisphereLight(0xd9e3ff, 0xf2caba, 1.54));
  return scene;
}
