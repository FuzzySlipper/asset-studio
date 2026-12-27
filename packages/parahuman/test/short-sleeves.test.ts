import { beforeAll, describe, expect, it } from 'vitest';
import { createHuman, presetParams, type HumanParams } from '../src/index.js';
import { initGnmPackFromDir, initMpfbPacksFromDir } from '../src/node.js';

/** Worn cloth area of the sleeves (the atlas above v = 0.57) for each unit of it on the paint sheet, against the torso's. */
function sleevePaintScale(params: Partial<HumanParams>): number {
  const human = createHuman({
    params: { ...presetParams('mpfb-wayfarer'), 'outfit.neckline': 'crew', 'outfit.cloak': 'none', 'outfit.belt': 'none', ...params },
    quality: 'low', textures: false, seed: 1,
  });
  try {
    const geometry = human.meshes[`garment.${params['outfit.top']}`]!.geometry;
    const p = geometry.getAttribute('position'), uv = geometry.getAttribute('uv'), index = geometry.getIndex()!;
    const sheet = [0, 0], worn = [0, 0];
    for (let t = 0; t < index.count; t += 3) {
      const [a, b, c] = [index.getX(t), index.getX(t + 1), index.getX(t + 2)];
      const part = (uv.getY(a) + uv.getY(b) + uv.getY(c)) / 3 > 0.57 ? 1 : 0;
      const u = [p.getX(b) - p.getX(a), p.getY(b) - p.getY(a), p.getZ(b) - p.getZ(a)] as const;
      const v = [p.getX(c) - p.getX(a), p.getY(c) - p.getY(a), p.getZ(c) - p.getZ(a)] as const;
      worn[part]! += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
      sheet[part]! += Math.abs(
        (uv.getX(b) - uv.getX(a)) * (uv.getY(c) - uv.getY(a)) - (uv.getY(b) - uv.getY(a)) * (uv.getX(c) - uv.getX(a)),
      );
    }
    return Math.sqrt(sheet[1]! / worn[1]! / (sheet[0]! / worn[0]!));
  } finally {
    human.dispose();
  }
}

describe('short sleeves', () => {
  let gnm = false;
  beforeAll(async () => {
    await initMpfbPacksFromDir();
    gnm = Boolean(await initGnmPackFromDir());
  });

  // A sleeve that settles crumpled keeps its place on the paint sheet but loses its cloth, so the ratio climbs (it was 1.6 to 2.5).
  for (const basis of ['mpfb', 'gnm'] as const) {
    it(`keep the cloth they were cut with on the ${basis} body`, async () => {
      if (basis === 'gnm' && !gnm) return;
      for (const top of ['tunic', 'tee'] as const) {
        for (const length of [0.7, 1]) {
          // Building figures blocks the worker; let it report before the next one.
          await new Promise((done) => setTimeout(done, 5));
          const scale = sleevePaintScale({ 'frame.basis': basis, 'outfit.top': top, 'outfit.sleeveLength': length });
          expect(scale, `${top} ${length}`).toBeGreaterThan(0.9);
          expect(scale, `${top} ${length}`).toBeLessThan(1.4);
        }
      }
    }, 180_000);
  }
});
