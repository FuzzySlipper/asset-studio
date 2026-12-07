import type { TorsoRing } from './anatomy';
import { smoothstep } from './mesh/geometry';

interface RibcageFrame {
  height: number;
  hipY: number;
  trunkLength: number;
  halfWidth: number;
  centerZ: number;
  lowerWallZ: number;
  upperWallZ: number;
}

/** A pair of oval attachments in physical ribcage coordinates. Sampling the
 * joined skin lets the breast root follow the fitted anterior axillary fold. */
export class BustPlan {
  constructor(readonly gain: number, private readonly ribs: RibcageFrame) {}

  point(x: number, y: number, z: number) {
    const { height, hipY, trunkLength, halfWidth, centerZ, lowerWallZ, upperWallZ } = this.ribs;
    const p = { x, y, z }, t = (y - hipY) / trunkLength;
    const depth = (z - centerZ) / height;
    if (!this.gain || depth <= -0.046 || t < 0.40 || t > 1.03) return p;
    // A rounded medial coordinate makes the two inner slopes meet
    // horizontally at the sternum. The volume peaks once on each side.
    const across = x / halfWidth, lateral = Math.hypot(across, 0.115);
    // The inferior outer arc wraps around the ribs below the arm socket.
    const flank = ((lateral - 0.95) / 0.45) ** 2 + ((t - 0.655) / 0.16) ** 2;
    p.x += across / lateral * height * 0.016 * this.gain * Math.max(0, 1 - flank) ** 2
      * smoothstep(-0.046, 0.014, depth);
    const front = smoothstep(0.006, 0.054, depth) * (1 - smoothstep(0.97, 1.03, t));
    if (!front) return p;
    const upper = smoothstep(0.68, 0.99, t);
    const u = (lateral - 0.55 - 0.12 * upper) / (0.56 + 0.045 * this.gain - 0.035 * upper);
    const level = t - (0.725 + 0.038 * (lateral - 0.55));
    const v = level / (0.245 + 0.040 * smoothstep(-0.08, 0.12, level));
    const radius2 = u * u + v * v;
    if (radius2 >= 1.4) return p;
    // Smooth the rib bed under the tissue. The side wall, socket and sternum
    // remain the anchors as the lower pole grows down and outward.
    const wallT = (t - 0.49) / (0.98 - 0.49);
    const middleZ = lowerWallZ + wallT * (upperWallZ - lowerWallZ);
    const wallZ = centerZ + (middleZ - centerZ) * Math.sqrt(Math.max(0, 1 - 0.78 * across * across));
    const dome = Math.max(0, 1 - radius2) ** 2 * (1 + 1.52 * radius2);
    const attachment = this.gain * front * dome;
    const tissue = height * attachment;
    p.x += across / lateral * tissue * (0.010 + 0.026 * u);
    p.y += tissue * (-0.009 + 0.022 * v);
    const bed = this.gain * front * (1 - smoothstep(0.35, 1.4, radius2));
    p.z += tissue * 0.086 + (wallZ - z) * 0.72 * bed;
    return p;
  }

  section(ring: TorsoRing): TorsoRing {
    if (!this.gain) return ring;
    const outline = (angle: number) => {
      const p = ring.outline!(angle), q = this.point(p.x, ring.y + (p.y ?? 0), ring.centerZ + p.z);
      return { x: q.x, y: q.y - ring.y, z: q.z - ring.centerZ };
    };
    return { ...ring, halfWidth: outline(Math.PI / 2).x, frontDepth: outline(0).z, outline };
  }
}
