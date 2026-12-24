import { MathUtils, type BufferAttribute } from 'three';

// A short, shaped bodice for this GNM outfit. The tunic and skirt share a
// length slider. Alter just the dress copies after posing to keep the leg
// coverage, the fitted body, sleeve pattern and UVs unchanged.
export function hemHeight(x: number, z: number) {
  return 0.975 - 0.043 * (1 - MathUtils.smoothstep(Math.abs(x), 0, 0.14)) * MathUtils.smoothstep(z, 0.04, 0.15);
}

export function fitWaist(points: BufferAttribute, skirt: boolean) {
  for (let i = 0; i < points.count; i++) {
    const x = points.getX(i),
      y = points.getY(i),
      z = points.getZ(i);
    if (skirt) {
      // Fold the hidden waistband underneath the bodice so that the two
      // layers don't compete for the same cells on the small of the back.
      const edge = hemHeight(x, z);
      const scale = 1 - 0.17 * MathUtils.smoothstep(y, edge - 0.018, edge + 0.015);
      points.setXYZ(i, x * scale, y, 0.05 + (z - 0.05) * scale);
    } else {
      const waist = MathUtils.smoothstep(y, 0.88, 0.99) * (1 - MathUtils.smoothstep(y, 1.025, 1.135));
      points.setXYZ(i, x * (1 - 0.095 * waist), y, z + (0.019 - 0.17 * (z - 0.035)) * waist);
    }
  }
}
