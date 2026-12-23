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
