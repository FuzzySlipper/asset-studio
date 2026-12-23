import { expect, it } from 'vitest';
import { appendFoldedCollarAndLapels } from '../src/kernel/pattern-garments';
import type { BodyField } from '../src/kernel/drape';

it('follows the high nape, opens at the placket and keeps two distinct tips in front of the shirt', () => {
  // An open shirt and hem, viewed from above. The chest landmark is ahead
  // of the neckline and the back of the neck is above the old height band.
  const rim = [
    [0, 1.46, .08], [.05, 1.49, .06], [.09, 1.53, 0], [0, 1.55, -.07],
    [-.09, 1.53, 0], [-.05, 1.49, .06],
  ];
  const n = rim.length;
  const positions = [...rim, ...rim.map(([x, , z]) => [x * 2, 1, z * 2])];
  const P = new Float32Array(positions.flat());
  const T = new Uint32Array(rim.flatMap((_, i) => {
    const j = (i + 1) % n;
    return [i, i + n, j, j, i + n, j + n];
  }));
  const panelSide = Int8Array.from(positions, ([, , z]) => z < 0 ? -1 : 1);
  const U = new Float32Array(positions.flatMap(([x, y, z]) => [(z < 0 ? .75 : .25) + x, y - 1]));
  const shirtPattern = {
    uv: new Float64Array(positions.flatMap(([x, y]) => [x, y])),
    side: panelSide, open: new Uint8Array(n * 2).fill(1),
    kind: positions.map((_, i) => i < n ? 'neck' : 'hem'),
    T, n: 2 * n, nb: 2 * n, h: .03, nF: 6,
  };
  const field = { pushOut() {}, exactOut() {} } as unknown as BodyField;
  const cut = appendFoldedCollarAndLapels(
    { P, T, U, panelSide, scale: .75 }, field, [0, 1.46, .10], 1.75,
    { neckMinY: 1.40, neckMaxY: 1.50, shirtPattern, collarStand: .021, collarWidth: .042, foldDownRatio: .8 },
  );
  const points = [];
  for (let i = P.length; i < cut.P.length; i += 3) {
    if (cut.P[i + 1] < 1.435 && cut.P[i + 2] > .08) points.push(cut.P[i]);
  }
  expect(points).toHaveLength(2);
  expect(Math.min(...points)).toBeLessThan(-.03);
  expect(Math.max(...points)).toBeGreaterThan(.03);
  const added = cut.T.slice(T.length);
  expect(added).toContain(3); // nape
  expect(added.some(i => i >= n && i < 2 * n)).toBe(false); // no hem flange
  for (let i = 0; i < added.length; i += 3) {
    const xs = Array.from(added.slice(i, i + 3), v => cut.P[3 * v]);
    expect(Math.min(...xs) < 0 && Math.max(...xs) > 0).toBe(false);
  }
});

it('follows the coat cut past the front islands and turns each lapel edge under on both UV sets', () => {
  // The lapel lies outside the old height window. The back neck is in a
  // separate panel, beyond the two front outlines counted by nb.
  const P = new Float32Array([
    .03, 1.15, .09, .05, 1.3, .1, .19, 1.2, .05,
    -.03, 1.15, .09, -.05, 1.3, .1, -.19, 1.2, .05,
    -.06, 1.52, -.05, 0, 1.56, -.06, .06, 1.52, -.05,
  ]);
  const T = new Uint32Array([0, 2, 1, 3, 4, 5, 6, 7, 8]);
  const panelSide = new Int8Array([1, 1, 1, 1, 1, 1, -1, -1, -1]);
  const U = Float32Array.from(panelSide, s => s > 0 ? .25 : .75);
  const uv = Float64Array.from(Array.from(U).flatMap((u, i) => [u, P[3 * i + 1]]));
  const coatPattern = {
    uv, side: panelSide, open: new Uint8Array(9).fill(1),
    kind: ['lapel', 'front', 'side', 'lapel', 'front', 'side', 'shoulder', 'neck', 'shoulder'],
    T, n: 9, nb: 6, h: .03, nF: 6,
  };
  const atlas = Float32Array.from(Array.from(U).flatMap(u => [u, .5]));
  const field = { pushOut() {}, exactOut() {} } as unknown as BodyField;
  const cut = appendFoldedCollarAndLapels(
    { P, T, U: atlas, Uv1: atlas.slice(), panelSide, scale: .75 }, field, [0, 1.46, 0], 1.75,
    { neckMinY: 1.4, neckMaxY: 1.5, addLapels: true, coatPattern },
  );
  const added = cut.T.slice(T.length);
  expect(added).toContain(7);
  expect(added).not.toContain(2);
  expect(added).not.toContain(5);
  // Two collar quads per nape edge and three quads per lapel edge.
  expect(added.length).toBe((2 * 2 + 2 * 3) * 6);
  for (const coords of [cut.U, cut.Uv1]) {
    expect(coords.length).toBe(cut.P.length / 3 * 2);
    expect(coords.every(x => x >= 0 && x <= 1)).toBe(true);
  }
  for (let i = cut.P.length - 12 * 3; i < cut.P.length; i += 9) {
    const tip = i + 3, turn = i + 6;
    expect(cut.P[turn + 2]).toBeLessThan(cut.P[tip + 2]);
    expect(Math.abs(cut.P[turn])).toBeLessThan(Math.abs(cut.P[tip]));
  }
});
