import * as T from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { DrinkStation } from './drink-station.ts';
export function woodenChair(seat: number, layout: DrinkStation) {
  const chair = new T.Group();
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

  return chair;
}
