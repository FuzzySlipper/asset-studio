import { Vector3 } from 'three';
import { joint, smooth, smoothDelta, type Body } from './geometry';
import { keys, proportions, type Recipe } from './recipes';

// The tissue solve remains in its original material coordinates. Register
// the larger edits on those landmarks so both travel together, even if an
// artist has already changed the fat and muscle cover on the same frame.
export function landmarks(body: Body, scale: number, normals: Float32Array) {
  const shoulder = joint(body, 'upperarm_r');
  const hip = joint(body, 'thigh_r');
  const elbow = joint(body, 'lowerarm_r');
  const wrist = joint(body, 'hand_r');
  const knee = joint(body, 'calf_r');
  const rise = shoulder.y - hip.y;
  const mask = new Float32Array(body.basePositions.length);
  const lowSeam = body.regions.some(
    (region, i) => region === 1 && body.basePositions[i * 3 + 1] < shoulder.y + 0.067 * rise,
  );
  for (let i = 0; i < body.regions.length; i++) {
    const region = body.regions[i];
    if (region >= 3 && region <= 6) mask[3 * i] = 1;
    // The GNM head seam dips into the shoulder band. Transport its
    // attachment along the skin so the neck approaches that seam at rest.
    if (lowSeam && region === 1) mask[3 * i + 1] = 1;
  }
  // Soften the torso/arm boundary along the mesh, not through the armpit.
  smoothDelta(mask, body.skinTri, 16);
  let layer: Float32Array | undefined;
  const shoulderTravel = 0.088 * scale,
    hipTravel = 0.021 * scale;
  return {
    rest: body.basePositions,
    shoulder,
    hip,
    knee,
    rise,
    scale,
    mask,
    lowSeam,
    shoulderTravel,
    hipTravel,
    upperLayer: () => (layer ??= upperLayer(body, normals, mask, shoulder, elbow, wrist, scale)),
    centerZ: joint(body, 'spine_03').z,
  };
}
type Landmarks = ReturnType<typeof landmarks>;

// A continuous layer in metres follows the arm from the clavicle to
// the wrist. Average the direction across neighbouring muscle heads and
// keep substantial thickness at the elbow, even where the shaft narrows.
function upperLayer(
  body: Body,
  normals: Float32Array,
  mask: Float32Array,
  shoulder: Vector3,
  elbow: Vector3,
  wrist: Vector3,
  k: number,
) {
  const shift = new Float32Array(normals.length);
  const direction = normals.slice();
  const weights = mask.slice();
  smoothDelta(direction, body.skinTri, 36);
  smoothDelta(weights, body.skinTri, 30);
  const projection = (a: Vector3, b: Vector3) => {
    const v = b.clone().sub(a);
    return v.divideScalar(v.lengthSq());
  };
  const upper = projection(shoulder, elbow),
    fore = projection(elbow, wrist);
  const pt = new Vector3(),
    n = new Vector3(),
    d = new Vector3();
  const radius = Math.abs(shoulder.x);
  for (let i = 0; i < shift.length; i += 3) {
    const region = body.regions[i / 3];
    if (region === 1 || region >= 5) continue;
    const x = Math.abs(body.basePositions[i]),
      y = body.basePositions[i + 1],
      z = body.basePositions[i + 2];
    if (y < wrist.y - 0.055 * k) continue;
    pt.set(-x, y, z);
    const u = d.subVectors(pt, shoulder).dot(upper);
    const f = d.subVectors(pt, elbow).dot(fore);
    const t = blend(u, 1 + f, smooth(0.76, 1.2, (u + f + 1) * 0.5));
    const axilla = smooth(radius - 0.09 * k, radius + 0.005 * k, x + 0.72 * Math.max(0, y - shoulder.y));
    const arm = weights[i] * axilla;
    // Uniform cross-section growth blends into the wrist over the distal
    // forearm. Avoid scaling each already-bulging muscle about the bone.
    const taper = smooth(1.975, 1.36, t);
    const thickness = (0.019 + 0.005 * smooth(1.35, 0.32, t) + 0.006 * smooth(0.56, 0.07, t)) * taper;
    const trunk =
      smooth(shoulder.y - 0.36 * k, shoulder.y - 0.115 * k, y) *
      smooth(shoulder.y + 0.12 * k, shoulder.y + 0.04 * k, y);
    const neck = smooth(shoulder.y - 0.03 * k, shoulder.y + 0.035 * k, y);
    const layer = arm * thickness + (1 - weights[i]) * trunk * (0.019 - 0.004 * neck);
    n.fromArray(direction, i).normalize();
    n.multiplyScalar(k * layer).toArray(shift, i);
  }
  smoothDelta(shift, body.skinTri, 12);
  return shift;
}

function blend(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

export function sculpt(body: Body, anchor: Landmarks, points: Float32Array, r: Recipe) {
  if (!keys(proportions).some((key) => r[key])) return;
  const { shoulder, hip, knee, rise, scale: k, mask, centerZ } = anchor;
  const spread = anchor.shoulderTravel * r.shoulderSpan;
  const size = r.upperMass;
  const mantle = size ? anchor.upperLayer() : null;
  const offsets = new Float32Array(points.length);
  const waistY = hip.y + 0.46 * rise;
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
    const chest = smooth(-0.755, 0.065, dy) * smooth(0.27, 0.064, dy);
    // Extend the clavicle through the scapula and upper ribs, then carry
    // the entire arm (including the fingers) with the new socket.
    const clavicle = Math.sin(Math.PI * 0.5 * Math.min(1, x / (axisX + 0.045 * k))) * chest;
    let dx = spread * (a + torso * clavicle),
      dyOut = 0,
      dz = 0;
    if (mantle) {
      dx += side * size * mantle[i];
      dyOut += size * mantle[i + 1];
      dz += size * mantle[i + 2];
    }
    if (r.waistCinch) {
      // Shape the already dressed envelope. The waist pulls in on all sides
      // between the bony flares of the pelvis and the lower rib cage.
      const t = (y - waistY) / rise;
      const band = smooth(-0.42, 0, t) * smooth(0.295, 0, t) * r.waistCinch * torso;
      dx -= band * Math.abs(points[i]) * 0.34;
      dz -= band * (points[i + 2] - centerZ) * 0.23;
    }
    // The skull seam sits lower on short frames. Fade back into the
    // unmodified throat before the first head-bound vertices.
    const collar = anchor.lowSeam ? 1 - smooth(-0.16, 0.1, dy) * smooth(0.175 * k, 0.075 * k, x) : 1;
    const fade = smooth(0.197, 0.067, dy) * smooth(0.36, 0, mask[i + 1]) * collar;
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
// the same anatomical landmarks on both sides of the comparison.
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
    // Track the anatomical section through the slide. An overhanging
    // lower pole can otherwise read as a wider waist or vanish from depth.
    const restHeight = (anchor.rest[i + 1] - hip.y) / rise;
    if (restHeight > 0.65 && restHeight < 0.9) {
      front = Math.max(front, z);
      back = Math.min(back, z);
    }
    if (Math.abs(restHeight - 0.46) < 0.024) {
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
