import * as T from 'three';
import { timber } from './common-room.ts';
import type { RoundObstacle } from '../../src/authoring/rendezvous.ts';
export function obstacle(o: RoundObstacle, i: number) {
  const b = new T.Group();
  b.name = 'Barrel_' + i;
  const wood = new T.MeshStandardMaterial({ color: 0xb2743e, map: timber(14, 0.88) });
  const hoop = new T.MeshStandardMaterial({ color: 0x443c34, metalness: 0.26, roughness: 0.68 });
  const r = o.radius,
    h = r * 2.4;
  function add(g: T.BufferGeometry, m: T.Material, y: number) {
    const s = new T.Mesh(g, m);
    s.castShadow = s.receiveShadow = true;
    s.position.y = y;
    b.add(s);
  }
  add(
    new T.LatheGeometry(
      [
        [0, 0],
        [0.84, 0],
        [0.97, 0.24],
        [1, 0.5],
        [0.97, 0.76],
        [0.84, 1],
        [0, 1],
      ].map(([x, y]) => new T.Vector2(x * r, y * h)),
      20,
    ),
    wood,
    0,
  );
  for (const [v, w] of [
    [0.066, 0.9],
    [0.29, 1],
    [0.71, 1],
    [0.94, 0.9],
  ])
    add(new T.CylinderGeometry(w * r, w * r, 0.046, 20), hoop, v * h);
  add(new T.CylinderGeometry(0.84 * r, 0.84 * r, 0.02, 20), wood, h);
  for (let k = -2; k <= 2; k++) {
    const t = new T.Mesh(
      new T.BoxGeometry(0.006, 0.003, Math.sqrt((r * 0.79) ** 2 - (k * r * 0.27) ** 2) * 2),
      hoop,
    );
    t.position.set(k * r * 0.27, h + 0.011, 0);
    b.add(t);
  }
  b.position.set(o.x, 0, o.z);
  return b;
}
