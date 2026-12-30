import * as T from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

// A repeatable market backdrop. Batch the little architectural and
// produce details so they don't each cost a draw call during playback.
export function marketLane() {
  const room = new T.Group();
  let seed = 171;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  function batch(geo: T.BufferGeometry, faceted = false) {
    const shapes: { mat: T.Matrix4; color: T.Color }[] = [];
    const add = (
      x: number,
      y: number,
      z: number,
      w: number,
      h: number,
      d: number,
      rgb: number,
      rx = 0,
      ry = 0,
      rz = 0,
    ) => {
      const mat = new T.Matrix4().compose(
        new T.Vector3(x, y, z),
        new T.Quaternion().setFromEuler(new T.Euler(rx, ry, rz)),
        new T.Vector3(w, h, d),
      );
      shapes.push({ mat, color: new T.Color(rgb) });
    };
    function finish() {
      const mesh = new T.InstancedMesh(
        geo,
        new T.MeshStandardMaterial({ roughness: 0.94, flatShading: faceted }),
        shapes.length,
      );
      shapes.forEach(({ mat, color }, i) => {
        mesh.setMatrixAt(i, mat);
        mesh.setColorAt(i, color);
      });
      mesh.castShadow = mesh.receiveShadow = true;
      room.add(mesh);
    }
    return { add, finish };
  }
  const beam = batch(new RoundedBoxGeometry(1, 1, 1, 1, 0.035)),
    wood = beam.add;
  const round = batch(new T.CylinderGeometry(0.5, 0.5, 1, 14), true),
    cylinder = round.add;
  const fruit = batch(new T.DodecahedronGeometry(0.5, 0), true),
    ball = fruit.add;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1024;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#a08b76';
  ctx.fillRect(0, 0, 1024, 1024);
  for (let j = 0; j < 16; j++) {
    for (let i = -1; i < 10; i++) {
      const x = (i + 0.5 * (j % 2)) * 102.4,
        y = j * 64;
      const shade = Math.floor(20 * random());
      ctx.beginPath();
      ctx.roundRect(x + 2, y + 2, 99, 60, 5 + 6 * random());
      ctx.fillStyle = 'rgb(' + (181 + shade) + ',' + (163 + shade) + ',' + (143 + shade) + ')';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#cdbba1';
      ctx.stroke();
    }
  }
  const pixels = ctx.getImageData(0, 0, 1024, 1024);
  for (let i = 0; i < pixels.data.length; i += 4) {
    const shade = 19 * (random() - 0.5);
    for (let j = 0; j < 3; j++) pixels.data[i + j] += shade;
  }
  ctx.putImageData(pixels, 0, 0);
  const map = new T.CanvasTexture(canvas);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.repeat.set(12, 12);
  map.colorSpace = T.SRGBColorSpace;
  const ground = new T.Mesh(new T.PlaneGeometry(48, 48), new T.MeshStandardMaterial({ map, roughness: 1 }));
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  room.add(ground);
  const oak = 0x623f2c,
    light = 0x9e6641,
    trim = 0xe3bf81,
    deep = 0x42342b;
  function cottage(x: number, z: number, stucco: number, shutter: number) {
    wood(x, 2.43, z - 1.75, 5.24, 4.88, 3.5, stucco);
    for (const y of [0.22, 2.57, 4.68]) wood(x, y, z, 5.32, 0.17, 0.22, oak);
    for (const p of [-2.52, -0.86, 0.86, 2.52]) {
      wood(x + p, 2.4, z, 0.16, 4.8, 0.15, oak);
      wood(x + p - 0.35, 2.13, z, 0.11, 1, 0.12, oak, 0, 0, -0.75);
    }
    for (let i = -5; i <= 5; i++) wood(x + i * 0.477, 0.13, z + 0.027, 0.466, 0.26, 0.24, 0x96816b);
    wood(x, 1.02, z + 0.025, 1.24, 2.04, 0.08, deep);
    for (let i = -2; i <= 2; i++) wood(x + i * 0.214, 0.98, z + 0.083, 0.202, 1.88, 0.05, shutter);
    for (const y of [0.39, 1.54]) wood(x, y, z + 0.129, 1.05, 0.075, 0.05, oak);
    for (const p of [-0.582, 0.582]) wood(x + p, 1.03, z + 0.11, 0.085, 2.06, 0.15, oak);
    wood(x, 2.02, z + 0.12, 1.41, 0.16, 0.19, oak);
    ball(x - 0.354, 1, z + 0.18, 0.082, 0.082, 0.082, trim);
    wood(x, 0.052, z + 0.26, 1.52, 0.105, 0.58, 0x998470);
    for (const side of [-1, 1]) {
      const a = x + side * 1.7;
      for (const y of [1.37, 3.64]) {
        wood(a, y, z + 0.035, 0.91, 1.08, 0.07, deep);
        wood(a, y, z + 0.072, 0.75, 0.96, 0.06, 0x5b6864);
        for (const dir of [-1, 1]) {
          wood(a + 0.568 * dir, y, z + 0.09, 0.285, 1.07, 0.055, shutter);
          for (const dy of [-0.36, 0.36]) wood(a + 0.568 * dir, y + dy, z + 0.124, 0.27, 0.068, 0.034, oak);
          wood(a + 0.42 * dir, y, z + 0.092, 0.068, 1.06, 0.085, oak);
        }
        wood(a, y, z + 0.12, 0.043, 1, 0.048, light);
        wood(a, y, z + 0.12, 0.84, 0.047, 0.048, light);
        wood(a, y - 0.555, z + 0.155, 1.08, 0.09, 0.34, light);
      }
      wood(a, 0.87, z + 0.26, 0.79, 0.18, 0.23, oak);
      for (let i = -3; i <= 3; i++) {
        ball(
          a + 0.108 * i,
          0.99 + random() * 0.05,
          z + 0.28,
          0.18,
          0.15,
          0.18,
          random() > 0.5 ? 0x688344 : 0x4b6a36,
        );
        ball(
          a + 0.11 * i,
          1.09 + random() * 0.075,
          z + 0.319,
          0.083,
          0.08,
          0.089,
          random() < 0.6 ? 0xe79646 : 0xc25339,
        );
      }
    }
    wood(x, 5.04, z - 0.74, 5.55, 0.22, 2.65, 0x865140, -0.49);
  }
  for (const i of [-2, -1, 0, 1, 2]) {
    cottage(
      i * 5.25 + 1.78,
      -4.25,
      [0xc7aa88, 0xd8bd93, 0xdeb17a, 0xc5b59a, 0xcf9c76][i + 2],
      i % 2 ? 0x735043 : 0x45716b,
    );
  }
  function barrel(x: number, z: number, h: number) {
    cylinder(x, h / 2, z, h * 0.77, h, h * 0.77, 0x9b6035);
    for (const y of [0.08, 0.34, 0.75, 0.96]) cylinder(x, h * y, z, h * 0.795, 0.036, h * 0.795, deep);
    cylinder(x, h, z, h * 0.69, 0.018, h * 0.69, 0x684329);
  }
  function stall(x: number, z: number) {
    wood(x, 0.73, z, 2.62, 0.12, 0.93, light);
    for (let i = -6; i <= 6; i++)
      wood(x + i * 0.197, 0.338, z + 0.344, 0.186, 0.66, 0.093, i % 2 ? light : 0xa77143);
    for (const s of [-1, 1]) {
      wood(x + s * 1.22, 1.14, z + 0.17, 0.091, 2.28, 0.093, oak);
      wood(x + s * 1.22, 1.28, z - 0.44, 0.084, 2.56, 0.09, oak);
    }
    wood(x, 2.115, z + 0.43, 2.82, 0.074, 0.092, oak);
    for (let i = -4; i <= 4; i++) {
      const color = i % 2 ? 0xf0d69d : 0x9b4835;
      wood(x + i * 0.33, 2.29, z - 0.13, 0.34, 0.052, 1.84, color, 0.33);
      wood(x + i * 0.33, 1.93, z + 0.72, 0.334, 0.18, 0.051, color);
    }
    for (const i of [-1, 0, 1]) {
      const a = x + i * 0.73;
      for (const side of [-1, 1]) {
        wood(a + 0.35 * side, 0.86, z, 0.046, 0.19, 0.71, light);
        wood(a, 0.857, z + 0.33 * side, 0.69, 0.15, 0.044, 0xb77a45);
      }
      for (let j = 0; j < 28; j++) {
        const r = 0.14 + 0.024 * random();
        ball(
          a + 0.12 * ((j % 5) - 2),
          j < 20 ? 0.963 : 0.1 + 0.96,
          z + ((Math.floor(j / 5) % 4) - 1.52) * 0.126,
          r,
          0.95 * r,
          r,
          [0xa54029, 0xb4a436, 0xd57728][1 + i],
        );
      }
    }
  }
  stall(-2.28, -2.78);
  stall(5.14, -2.84);
  for (const x of [-4.1, -0.61, 3.37, 6.88]) {
    barrel(x, -2.95, 0.72);
    barrel(x + 0.48, -2.65, 0.46);
  }
  for (const x of [-5.56, 0.38, 7.9]) {
    cylinder(x, 1.42, -3.51, 0.215, 2.84, 0.215, oak);
    for (let j = 0; j < 22; j++) {
      const hue = [0x56733c, 0x88923c, 0x778f47, 0x537344][j % 4];
      ball(x + 1.9 * (random() - 0.5), 2.42 + 1.57 * random(), -3.43 + random(), 1.08, 1.05, 1.22, hue);
    }
  }
  beam.finish();
  round.finish();
  fruit.finish();
  // Continue the street behind the main camera for reverse shots.
  const otherSide = new T.Group();
  for (const mesh of room.children) if (mesh instanceof T.InstancedMesh) otherSide.add(mesh.clone());
  otherSide.rotation.y = Math.PI;
  otherSide.position.z = 6.4;
  room.add(otherSide);
  return room;
}
