import { Vector3 } from 'three';
import { joint, smooth, smoothDelta, type Body } from './geometry';
import { keys, proportions, type Recipe } from './recipes';

// The tissue solve remains in its original material coordinates. Register
// the larger edits on those landmarks so both travel together, even if an
// artist has already changed the fat and muscle cover on the same frame.
export function landmarks(body: Body, scale: number) {
  const shoulder = joint(body, 'upperarm_r');
  const hip = joint(body, 'thigh_r');
  const elbow = joint(body, 'lowerarm_r');
  const wrist = joint(body, 'hand_r');
  const knee = joint(body, 'calf_r');
  const rise = shoulder.y - hip.y;
  const mask = new Float32Array(body.basePositions.length);
  for (let i = 0; i < body.regions.length; i++) {
    const region = body.regions[i];
    if (region >= 3 && region <= 6) mask[3 * i] = 1;
  }
  // Soften the torso/arm boundary along the mesh, not through the armpit.
  smoothDelta(mask, body.skinTri, 16);
  const segment = (a: Vector3, b: Vector3) => {
    const axis = b.clone().sub(a);
    return { a, axis, projection: axis.clone().divideScalar(axis.lengthSq()) };
  };
  const shoulderTravel = 0.088 * scale,
    hipTravel = 0.021 * scale;
  return {
    shoulder,
    hip,
    knee,
    rise,
    scale,
    mask,
    shoulderTravel,
    hipTravel,
    upper: segment(shoulder, elbow),
    fore: segment(elbow, wrist),
    centerZ: joint(body, 'spine_03').z,
  };
}
type Landmarks = ReturnType<typeof landmarks>;

function armVolume(p: Vector3, segment: Landmarks['upper'], lower: boolean, delta: Vector3) {
  const t = delta.subVectors(p, segment.a).dot(segment.projection);
  delta.addScaledVector(segment.axis, -Math.max(0, Math.min(1, t)));
  // Muscle bellies fill transversely and taper into the elbow and wrist.
  // The deltoid wraps over the top of the upper-arm socket.
  const weight = lower
    ? (0.28 - 0.08 * smooth(0.3, 0.8, t)) * smooth(1, 0.52, t)
    : 0.26 + 0.09 * smooth(0.93, 0.62, t) + 0.12 * smooth(0.52, 0.14, t);
  delta.multiplyScalar(weight);
  return t;
}

export function sculpt(body: Body, anchor: Landmarks, points: Float32Array, r: Recipe) {
  if (!keys(proportions).some((key) => r[key])) return;
  const { shoulder, hip, knee, rise, scale: k, mask, upper, fore, centerZ } = anchor;
  const spread = anchor.shoulderTravel * r.shoulderSpan;
  const size = r.upperMass;
  const offsets = new Float32Array(points.length);
  const p = new Vector3(),
    arm = new Vector3(),
    forearm = new Vector3();
  const waistY = hip.y + 0.46 * rise;
  const cupX = Math.abs(shoulder.x) * 0.49;
  const cupY = shoulder.y - 0.229 * rise;
  const axisX = -shoulder.x;
  for (let i = 0; i < points.length; i += 3) {
    const region = body.regions[i / 3];
    if (region === 1) continue;
    const side = Math.sign(body.basePositions[i]);
    const x = Math.abs(body.basePositions[i]),
      y = body.basePositions[i + 1],
      z = body.basePositions[i + 2];
    const a = region === 5 || region === 6 ? 1 : mask[i];
    const torso = 1 - a;
    const dy = (y - shoulder.y) / rise;
    const chest = smooth(-0.61, 0.055, dy) ** 1.32 * smooth(0.26, 0.085, dy);
    // Extend the clavicle through the scapula and upper ribs, then carry
    // the entire arm (including the fingers) with the new socket.
    const clavicle = smooth(0.006 * k, axisX + 0.022 * k, x) * chest;
    let dx = spread * (a + torso * clavicle),
      dyOut = 0,
      dz = 0;
    if (size && region !== 5 && region !== 6) {
      if (a) {
        p.set(-x, y, z);
        const tu = armVolume(p, upper, false, arm);
        const tf = armVolume(p, fore, true, forearm);
        const cap = smooth(-0.08 * k, 0.005 * k, x - axisX + 0.48 * Math.max(0, y - shoulder.y));
        arm.lerp(forearm, smooth(0.8, 1.2, (tu + tf + 1) * 0.5)).multiplyScalar(size * a * cap);
        const deltoid = size * a * smooth(0.44, 0.06, tu);
        const lateral = smooth(axisX + 0.003 * k, axisX + 0.06 * k, x);
        arm.y += deltoid * (0.012 - 0.034 * lateral) * k * smooth(-0.18, 0.065, dy);
        arm.x -= deltoid * lateral * (0.009 - 0.012 * smooth(-0.135, 0.062, dy)) * k;
        dx -= arm.x;
        dyOut += arm.y;
        dz += arm.z;
      }
      const mass = size * torso;
      const ribs = mass * smooth(-0.54, -0.22, dy) * smooth(0.18, 0.02, dy);
      const front = smooth(0, 0.08 * k, z);
      const sternum = smooth(0, 0.065 * k, x);
      dx += ribs * 0.012 * k * smooth(0.025 * k, 0.15 * k, x);
      dz += ribs * (points[i + 2] - 0.01 * k) * 0.17;
      dz += mass * 0.012 * k * front * sternum * smooth(-0.44, -0.28, dy) * smooth(0.035, -0.12, dy);
      dyOut += mass * k * 0.016 * smooth(0.0, 0.125, dy) * smooth(0.31, 0.16, dy) * smooth(0.19 * k, 0.075 * k, x);
      const neck = mass * smooth(0.015, 0.14, dy) * smooth(0.35, 0.14, dy);
      dx += neck * x * 0.12;
      dz += neck * (z - shoulder.z) * 0.13;
    }
    if (r.waistCinch) {
      // Shape the already dressed envelope. The waist pulls in on all sides
      // between the bony flares of the pelvis and the lower rib cage.
      const t = (y - waistY) / rise;
      const band = smooth(-0.42, 0, t) * smooth(0.295, 0, t) * r.waistCinch * torso;
      dx -= band * Math.abs(points[i]) * 0.34;
      dz -= band * (points[i + 2] - centerZ) * 0.23;
    }
    if ((r.bust || r.bustLift) && z > 0 && torso) {
      // Paired soft volumes on the front ribs. Keep the sternum and armhole
      // attached, with a longer upper slope and a tighter underbust curve.
      const u = (Math.hypot(x, 0.016 * k) - cupX) / (0.1 * k);
      const v = (y - cupY) / (y > cupY ? 0.295 * rise : 0.159 * rise);
      const layer = torso * smooth(0.005 * k, 0.09 * k, z) * smooth(0.19 * k, 0.134 * k, x);
      const radius = u * u + v * v;
      const dome = layer * Math.pow(Math.max(0, 1 - 0.78 * radius), 0.85) * smooth(1.28, 0.66, radius);
      const root = layer * smooth(1.86, 0.12, radius);
      const midline = smooth(0, 0.036 * k, x);
      // Take up width at the outside rib and depth across the whole cup.
      // A pure forward offset leaves a sharp cone on a lean source frame.
      const outside =
        torso *
        smooth(0.061 * k, 0.14 * k, x) *
        smooth(0.21 * k, 0.156 * k, x) *
        smooth(0, 0.078 * k, z) *
        smooth(1.05, 0.22, Math.abs(v));
      dx += k * (0.047 * outside * r.bust - midline * root * (0.006 * r.bustLift + 0.004 * r.bust));
      dyOut += k * root * (0.029 * r.bustLift + r.bust * (0.027 * v - 0.009));
      dz += k * (dome * 0.081 * r.bust + root * 0.015 * r.bustLift) * (0.63 + 0.37 * midline);
    }
    // The skull seam sits lower on short frames. Fade back into the
    // unmodified throat before the first head-bound vertices.
    const fade = smooth(0.197, 0.067, dy);
    offsets[i] = side * dx * fade;
    offsets[i + 1] = dyOut * fade;
    offsets[i + 2] = dz * fade;
  }
  // Blend the change across the skin at folds and attachment lines. Keeping
  // the source surface out of this pass preserves its small-scale detail.
  smoothDelta(offsets, body.skinTri, 6);
  for (let i = 0; i < points.length; i += 3) {
    const region = body.regions[i / 3];
    if (region === 1) continue;
    if (region === 5 || region === 6 || region === 9 || region === 10) {
      points[i] += Math.sign(points[i]) * (region < 7 ? spread : anchor.hipTravel * r.hipSpan);
      continue;
    }
    // Add the pelvic flare after diffusion so the waist stays fixed. A
    // wider iliac crest and outer thigh blend into rigid leg translation.
    const y = body.basePositions[i + 1];
    if (r.hipSpan && y < waistY) {
      const x = Math.abs(body.basePositions[i]);
      const crest = smooth(knee.y + 0.15 * (hip.y - knee.y), hip.y - 0.085 * k, y);
      const top = smooth(waistY - 0.026 * rise, hip.y - 0.03 * k, y);
      offsets[i] +=
        Math.sign(body.basePositions[i]) *
        r.hipSpan *
        (1 - mask[i]) *
        top *
        (crest * 0.059 * k * smooth(0.008 * k, 0.195 * k, x) +
          (1 - crest) * anchor.hipTravel * smooth(0, 0.045 * k, x));
    }
    points[i] += offsets[i];
    points[i + 1] += offsets[i + 1];
    points[i + 2] += offsets[i + 2];
  }
}

// Translate complete limb chains in world rest space. Joint rotations,
// bone lengths within the limb and DNA driver axes all stay unchanged.
export function bindBones(body: Body, anchor: Landmarks, r: Recipe) {
  if (!r.shoulderSpan && !r.hipSpan) return body.bones;
  const offset = new Float64Array(body.bones.length);
  return body.bones.map((b, i) => {
    const side = b.name.endsWith('_r') ? -1 : 1;
    let d = offset[b.parent] ?? 0;
    if (/^upperarm_[lr]$/.test(b.name)) d = side * anchor.shoulderTravel * r.shoulderSpan;
    if (/^thigh_[lr]$/.test(b.name)) d = side * anchor.hipTravel * r.hipSpan;
    if (/^clavicle_(out|scap|pec)_|^spine_04_latissimus_/.test(b.name)) {
      d =
        side *
        anchor.shoulderTravel *
        r.shoulderSpan *
        smooth(0.006 * anchor.scale, -anchor.shoulder.x + 0.022 * anchor.scale, Math.abs(b.world[12]));
    }
    offset[i] = d;
    if (!d) return b;
    const world = b.world.slice();
    world[12] += d;
    return { ...b, world };
  });
}

// Orthographic extents of narrow rest-pose sections, in metres. Use
// the same anatomical heights on both sides of the comparison. Chest
// depth spans a taller band to follow the apex as support changes.
export function dimensionsOf(anchor: Landmarks, points: Float32Array) {
  const { rise, hip, mask } = anchor;
  let left = Infinity,
    right = -Infinity,
    front = -Infinity,
    back = Infinity;
  let waistL = Infinity,
    waistR = -Infinity,
    hipL = Infinity,
    hipR = -Infinity;
  for (let i = 0; i < points.length; i += 3) {
    const x = points[i],
      y = (points[i + 1] - hip.y) / rise,
      z = points[i + 2];
    if (Math.abs(y - 1) < 0.03) {
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
    if (mask[i] > 0.5) continue;
    if (y > 0.65 && y < 0.9) {
      front = Math.max(front, z);
      back = Math.min(back, z);
    }
    if (Math.abs(y - 0.46) < 0.024) {
      waistL = Math.min(waistL, x);
      waistR = Math.max(waistR, x);
    }
    if (y > -0.21 && y < 0.06) {
      hipL = Math.min(hipL, x);
      hipR = Math.max(hipR, x);
    }
  }
  return { shoulders: right - left, chest: front - back, waist: waistR - waistL, hips: hipR - hipL };
}
