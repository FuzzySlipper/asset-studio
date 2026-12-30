// Optional furnished view of the station. Keep it separate from contact
// geometry so the motion and measurement tools also run headlessly.
import * as T from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

// Wavy grain follows the planks. A fixed seed keeps every take identical.
export function timber(boards: number, contrast: number) {
  const n = 512,
    pixels = new Uint8Array(n * n * 4);
  let seed = 325;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const u = x / n,
        v = (y * boards) / n;
      const index = Math.floor(v),
        local = v - index;
      const wave = v + 0.037 * Math.sin(6.28 * u + v * 2) + 0.016 * Math.sin(12.56 * u - v * 4);
      const grain =
        9 * Math.sin(37 * wave) + 6 * Math.cos(68 * wave + 3 * Math.sin(4 * wave + u * 6.28)) + 8 * random();
      const seam = boards > 1 && local < 0.016 ? -0.6 : boards > 1 && local < 0.038 ? 0.14 : 0;
      const a = 214 + contrast * (grain + 12 * Math.sin(index * 14) + seam * 140);
      const k = 4 * (y * n + x);
      pixels[k] = pixels[k + 1] = pixels[k + 2] = Math.min(255, a);
      pixels[k + 3] = 255;
    }
  const map = new T.DataTexture(pixels, n, n);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.colorSpace = T.SRGBColorSpace;
  map.generateMipmaps = true;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.magFilter = T.LinearFilter;
  map.needsUpdate = true;
  return map;
}

export function commonRoom() {
  const room = new T.Group();
  const oak = timber(1, 0.92);
  const board = (w: number, h: number, d: number, x: number, y: number, z: number, color: number, wood = true) => {
    const geometry = new RoundedBoxGeometry(w, h, d, 1, Math.min(0.015, w / 6, h / 6, d / 6));
    const material = new T.MeshStandardMaterial({ color, roughness: 0.91, map: wood ? oak : null });
    const mesh = new T.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.castShadow = wood;
    mesh.receiveShadow = true;
    room.add(mesh);
    return mesh;
  };
  const ground = timber(9, 1);
  ground.repeat.set(17, 25);
  const floor = new T.Mesh(
    new T.PlaneGeometry(54, 54),
    new T.MeshStandardMaterial({ color: 0x886d53, map: ground, roughness: 0.84 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  room.add(floor);
  const plaster = 0xb89975,
    dark = 0x563821,
    light = 0x875032,
    panels = 0x76523b;
  const z = -2.08;
  board(16, 4, 0.16, 0, 2, z - 0.1, plaster, false);
  board(16, 0.63, 0.08, 0, 0.32, z, panels);
  for (const y of [0.1, 0.61, 0.69, 2.63]) board(16, 0.065, 0.11, 0, y, z + 0.048, dark);
  for (let i = -8; i <= 8; i++) board(0.044, 0.46, 0.06, 0.42 * i, 0.35, z + 0.055, dark);
  for (const x of [-5, -2.55, -0.5, 1.62, 3.77, 5.9]) {
    board(0.145, 3, 0.14, x, 1.5, z + 0.075, dark);
    const strut = board(0.106, 0.93, 0.11, x + 0.31, 2.29, z + 0.058, dark);
    strut.rotation.z = -0.76;
  }
  // The window is an emitter behind a dark timber lattice.
  for (const x of [-1.53, 2.68]) {
    const pane = new T.Mesh(new T.PlaneGeometry(1.09, 1.2), new T.MeshBasicMaterial({ color: 0xffeeb1 }));
    pane.position.set(x, 1.58, z + 0.088);
    room.add(pane);
    for (const side of [-1, 1]) {
      board(0.094, 1.34, 0.145, x + side * 0.56, 1.6, z + 0.12, dark);
      board(1.31, 0.095, 0.19, x, 1.58 + side * 0.62, z + 0.12, light);
      board(0.024, 1.18, 0.034, x + side * 0.28, 1.58, z + 0.133, panels);
      board(1.08, 0.026, 0.04, x, 1.58 + side * 0.27, z + 0.13, panels);
    }
    board(0.061, 1.2, 0.065, x, 1.58, z + 0.13, dark);
    board(1.14, 0.051, 0.065, x, 1.58, z + 0.13, dark);
  }
  for (const x of [-1.61, 1.4]) {
    board(1.89, 0.095, 0.37, x, 0.45, z + 0.48, light);
    for (const sign of [-1, 1]) board(0.115, 0.46, 0.3, x + 0.76 * sign, 0.218, z + 0.49, dark);
  }
  for (const [x, y] of [
    [0.56, 1.22],
    [0.56, 1.86],
    [-3.6, 1.46],
  ]) {
    board(1.52, 0.075, 0.32, x, y, z + 0.19, dark);
    for (const [j, c] of [0xaf532e, 0x384d49, 0xd3a05d, 0x915031].entries()) {
      const scale = [0.85, 1.1, 0.74, 1.23][j];
      const shape = [
        [0, 0],
        [0.098, 0],
        [0.12, 0.14],
        [0.108, 0.21],
        [0.059, 0.27],
        [0.063, 0.31],
        [0.077, 0.32],
        [0.077, 0.34],
        [0.05, 0.34],
        [0.05, 0.29],
      ];
      const pot = new T.Mesh(
        new T.LatheGeometry(
          shape.map(([r, h]) => new T.Vector2(r * scale, h * scale)),
          18,
        ),
        new T.MeshStandardMaterial({ color: c, roughness: 0.57 }),
      );
      pot.position.set(x - 0.52 + 0.34 * j, y + 0.038, z + 0.2);
      pot.castShadow = true;
      room.add(pot);
    }
  }
  // Short return keeps the wall out of the path of the incoming actor.
  board(0.12, 3.8, 9, -3.72, 1.9, 2.4, plaster, false);
  board(0.15, 0.67, 9, -3.66, 0.335, 2.4, panels);
  for (let j = 0; j < 5; j++) board(0.18, 3.6, 0.16, -3.62, 1.8, 1.84 * j - 1.35, dark);
  return room;
}
