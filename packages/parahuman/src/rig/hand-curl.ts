import { AnimationClip, type KeyframeTrack, Matrix4, NumberKeyframeTrack, Quaternion, QuaternionKeyframeTrack, Ray, SkinnedMesh, Vector3, type Bone, type Mesh } from 'three';
import type { FingerSpec, HandSpec } from '../anatomy';
import { digitAxes, dorsalOfDigit } from '../digits';
import type { ExtremityRecipe } from '../recipes/extremities';
import { FINGER_SEGMENTS, fingerBone, type BoneId, type FingerId, type Side } from './bones';
import { digitClearance, skinClearance, skinRay } from './skin-contact';
import { smoothstep } from '../mesh/geometry';
import { resetFistSurface, sculptClosedHand } from './fist-surface';

const DEG = Math.PI / 180;
const identity = new Quaternion();
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

function orientation(along: Vector3, across: Vector3): Quaternion {
  const x = across.clone().addScaledVector(along, -across.dot(along)).normalize();
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, along, x.clone().cross(along)));
}

function digitRotations(hand: HandSpec, finger: FingerSpec, goals: Vector3[]) {
  const thumb = finger.id === 'thumb', u = hand.widthAxis, n = hand.palmNormal;
  const restBack = dorsalOfDigit(n, u, thumb), parent = new Quaternion();
  const nail = u.clone().multiplyScalar(0.96).addScaledVector(n, 0.25).addScaledVector(hand.direction, 0.08).normalize();
  return goals.map((goal, i) => {
    const rest = (finger.bonePositions[i + 1] ?? finger.tip).clone().sub(finger.bonePositions[i]).normalize();
    const from = orientation(rest, thumb ? digitAxes(rest, restBack, hand.side).across : u);
    const back = restBack.clone().lerp(nail, [0.45, 0.82, 1][i]).normalize();
    const to = orientation(goal, thumb ? digitAxes(goal, back, hand.side).across : u);
    const parentInverse = parent.clone().invert();
    const local = parentInverse.clone().multiply(to).multiply(from.invert());
    if (thumb) {
      // Opposition rolls chiefly at the carpometacarpal joint. Transport
      // the frame down the thumb; its terminal hinge cannot turn the nail
      // through an arbitrary twist simply to face the camera.
      const swing = new Quaternion().setFromUnitVectors(rest, goal.clone().applyQuaternion(parentInverse));
      const twist = swing.clone().invert().multiply(local);
      let angle = 2 * Math.atan2(rest.x*twist.x + rest.y*twist.y + rest.z*twist.z, twist.w);
      angle = Math.atan2(Math.sin(angle), Math.cos(angle));
      const limit = [65, 27, 18][i] * DEG;
      local.copy(swing).multiply(new Quaternion().setFromAxisAngle(rest, clamp(angle, -limit, limit)));
    }
    parent.multiply(local);
    return local;
  });
}

/** Aim the last two phalanges at a skin contact while preserving their
 * lengths. The pole chooses the outward side of the knuckle's bend. */
function bendToContact(from: Vector3, target: Vector3, middle: number, distal: number, outward: Vector3): [Vector3, Vector3] {
  const aim = target.clone().sub(from);
  const reach = clamp(aim.length(), Math.abs(middle - distal) + 1e-6, middle + distal - 1e-6);
  aim.normalize();
  const along = (middle * middle - distal * distal + reach * reach) / (2 * reach);
  const pole = outward.clone().addScaledVector(aim, -outward.dot(aim)).normalize();
  const toJoint = aim.clone().multiplyScalar(along).addScaledVector(pole, Math.sqrt(Math.max(0, middle * middle - along * along)));
  const toTip = aim.multiplyScalar(reach).sub(toJoint);
  return [toJoint.normalize(), toTip.normalize()];
}

function palmContactDepth(hand: HandSpec, atlas: ExtremityRecipe, radial: number, distal: number) {
  const t = distal / hand.palmLength, x = -radial / hand.scale.across;
  let i = 1;
  while (i < atlas.palm.length - 1 && atlas.palm[i].at < t) i++;
  const depth = (row: typeof atlas.palm[number]) => {
    const q = clamp((x - row.min) / (row.max - row.min), 0, 1) * (row.pad.length - 1);
    const j = Math.min(row.pad.length - 2, Math.floor(q));
    return -(row.pad[j] + (row.pad[j + 1] - row.pad[j]) * (q - j)) * hand.scale.depth;
  };
  const a = atlas.palm[i - 1], b = atlas.palm[i], f = clamp((t - a.at) / (b.at - a.at), 0, 1);
  return depth(a) * (1 - f) + depth(b) * f;
}

interface Track { bone: Bone; closed: Quaternion; timing: number; expected: Quaternion }
function rotationAt(track: Track, amount: number, result: Quaternion) {
  return result.slerpQuaternions(identity, track.closed, amount + track.timing * Math.sin(Math.PI * amount));
}
interface FlexJoint { track: Track; authored: Quaternion; axis: Vector3 }
interface FingerContact { name: FingerId; mid: FlexJoint; end: FlexJoint; radius: number }

/** A tip can leave and re-enter a padded surface as it curls. Prefer the
 * first contact nearest the authored bend on either side; choosing a root
 * by the last few microns of rounding can flip a joint as body width changes. */
function fitAngle(error: (degrees: number) => number, tolerance: number) {
  const start = error(0);
  let best = 0, bestError = Math.abs(start), nearestRoot: number | undefined;
  if (bestError <= tolerance) return 0;
  for (const direction of [-1, 1]) {
    let lo = 0, prior = start;
    for (const distance of [8, 16, 24, 32, 40, 48]) {
      let hi = direction * distance;
      const e = error(hi);
      if (Math.abs(e) < bestError) { best = hi; bestError = Math.abs(e); }
      if ((e < 0) !== (prior < 0)) {
        for (let step = 0; step < 10; step++) {
          const mid = (lo + hi) / 2, g = error(mid);
          if (Math.abs(g) < bestError) { best = mid; bestError = Math.abs(g); }
          if ((g < 0) === (prior < 0)) lo = mid;
          else hi = mid;
        }
        const root = (lo + hi) / 2;
        if (Math.abs(error(root)) <= tolerance && (nearestRoot === undefined || Math.abs(root) < Math.abs(nearestRoot))) nearestRoot = root;
        break;
      }
      lo = hi; prior = e;
    }
  }
  return nearestRoot ?? best;
}

/** A hand-local synergy on the normal deform bones. Bind orientations are
 * identity; each target below is expressed relative to its posed parent.
 * It therefore works on either side, with any wrist or arm transform. */
export class HandCurlControl {
  private readonly tracks: Track[] = [];
  private readonly knuckleTracks: Track[] = [];
  private readonly tips: FingerContact[] = [];
  private readonly thumbTracks: Track[] = [];
  private readonly thumbNeutralTargets: Quaternion[] = [];
  private readonly side: Side;
  private amount = 0;

  constructor(private readonly hand: HandSpec, bones: ReadonlyMap<BoneId, Bone>, atlas: ExtremityRecipe) {
    this.side = hand.side;
    const { widthAxis: u, direction: d, palmNormal: n } = hand;
    const direction = (x: number, y: number, z: number) =>
      u.clone().multiplyScalar(x).addScaledVector(d, y).addScaledVector(n, z).normalize();
    const add = (f: FingerSpec, goals: Vector3[], thumb = false) => {
      const restBack = dorsalOfDigit(n, u, thumb);
      const joints: FlexJoint[] = [];
      const targets = digitRotations(hand, f, goals);
      FINGER_SEGMENTS.forEach((segment, i) => {
        const start = f.bonePositions[i], end = f.bonePositions[i + 1] ?? f.tip;
        const rest = end.clone().sub(start).normalize();
        const closed = targets[i];
        const track = { bone: bones.get(fingerBone(f.id, segment, hand.side))!, closed,
          timing: (thumb ? [-0.20, -0.12, -0.08] : [0.035, 0.09, -0.045])[i], expected: new Quaternion() };
        this.tracks.push(track);
        if (!thumb && i === 0) this.knuckleTracks.push(track);
        if (thumb) { this.thumbTracks.push(track); this.thumbNeutralTargets.push(closed.clone()); }
        if (i > 0) joints.push({ track, authored: closed.clone(), axis: rest.clone().cross(restBack.clone().negate()).normalize() });
      });
      if (!thumb) this.tips.push({ name: f.id, mid: joints[0], end: joints[1], radius: f.radius });
    };
    const knuckles: Vector3[] = [];
    const radii = hand.fingers.map(f => f.radius);
    const span = radii.reduce((a, r) => a + r * 2, 0);
    const center = hand.fingers.reduce((sum, f) => sum + f.base.clone().sub(hand.wrist).dot(u), 0) / 4;
    let edge = center + span / 2;
    hand.fingers.forEach((f, i) => {
      const base = f.base.clone().sub(hand.wrist);
      const [a, b, c] = f.segmentLengths;
      const packed = edge - radii[i]; edge -= 2 * radii[i];
      const lateral = clamp((packed - base.dot(u)) / a, -0.32, 0.32);
      const sagittal = Math.sqrt(1 - lateral * lateral);
      const mcp = [78, 83, 87, 90][i] * DEG;
      const firstDir = direction(lateral, sagittal * Math.cos(mcp), sagittal * Math.sin(mcp));
      const middleJoint = base.clone().addScaledVector(firstDir, a);
      knuckles.push(middleJoint);
      // Tuck into the distal palm under the knuckles. Contacts halfway down
      // the palm leave the distal joints almost straight and the fist hollow.
      const across = middleJoint.dot(u) + 0.16 * (center - packed);
      const down = base.dot(d) - b * 0.87;
      const depth = palmContactDepth(hand, atlas, across, down) + f.radius * 0.25;
      const contact = u.clone().multiplyScalar(across).addScaledVector(d, down).addScaledVector(n, depth);
      add(f, [firstDir, ...bendToContact(middleJoint, contact, b, c, n)]);
    });

    // Oppose the thumb over the folded index/middle fingers. A two-link
    // construction preserves the actual thumb lengths on each hand shape.
    const thumb = hand.thumb, [a, b, c] = thumb.segmentLengths;
    const thumbBase = thumb.base.clone().sub(hand.wrist);
    const first = direction(0.04, 0.91, 0.48);
    const mcp = thumbBase.clone().addScaledVector(first, a);
    const index = knuckles[0], middle = knuckles[1];
    const tip = u.clone().multiplyScalar(middle.dot(u) + radii[1] * 0.14)
      .addScaledVector(d, index.dot(d) + hand.palmLength * 0.045)
      .addScaledVector(n, Math.max(index.dot(n), middle.dot(n)) + radii[0] * 1.05 + thumb.radius * 0.64);
    add(thumb, [first, ...bendToContact(mcp, tip, b, c, direction(0.92, 0.08, 0.22))], true);
  }

  /** Fit the final finger angles to this build's skin once. Runtime posing
   * then needs only quaternion interpolation, even on a fully animated arm. */
  fitContacts(mesh: Mesh, wrist: Bone) {
    const amount = this.value, current = this.tracks.map(t => t.bone.quaternion.clone());
    const expected = this.tracks.map(t => t.expected.clone()), lastAmount = this.amount;
    if (mesh instanceof SkinnedMesh) resetFistSurface(mesh);
    const wristPose = wrist.quaternion.clone();
    wrist.quaternion.identity();
    for (const tip of this.tips) for (const joint of [tip.mid, tip.end]) joint.track.closed.copy(joint.authored);
    this.thumbTracks.forEach((track, i) => track.closed.copy(this.thumbNeutralTargets[i]));
    this.set(1);
    if (mesh.morphTargetInfluences) mesh.morphTargetInfluences[0] = this.fistWeight;
    wrist.updateWorldMatrix(true, true);
    const samples = mesh.geometry.userData.surfaceSamples as Record<string, number>;
    const palm = skinClearance(mesh, ['pad']), offset = new Quaternion(), point = new Vector3();
    for (const { name, mid, end, radius } of this.tips) {
      const tip = samples[name + '.tip'], pad = samples[name + '.pad'];
      const pose = (degrees: number) => {
        // Correct flexion across the two distal joints. Rotating only the
        // last joint can leave its pad touching while its tip cuts the palm.
        const rotate = (j: FlexJoint, share: number) => j.track.bone.quaternion.copy(j.authored)
          .multiply(offset.setFromAxisAngle(j.axis, degrees * share * DEG));
        rotate(mid, 1); rotate(end, 0.45);
        mid.track.bone.updateWorldMatrix(false, true);
      };
      const error = (degrees: number) => {
        pose(degrees);
        return Math.min(palm(mesh.getVertexPosition(tip, point)), palm(mesh.getVertexPosition(pad, point))) - radius * 0.09;
      };
      pose(fitAngle(error, radius * 0.005));
      mid.track.closed.copy(mid.track.bone.quaternion);
      end.track.closed.copy(end.track.bone.quaternion);
    }
    this.fitOpposition(mesh, wrist, samples);
    if (mesh instanceof SkinnedMesh) sculptClosedHand(mesh, this.hand);
    wrist.quaternion.copy(wristPose);
    if (amount !== null) this.set(amount);
    else {
      this.amount = lastAmount;
      this.tracks.forEach((track, i) => { track.bone.quaternion.copy(current[i]); track.expected.copy(expected[i]); });
    }
    if (mesh.morphTargetInfluences) mesh.morphTargetInfluences[0] = this.fistWeight;
    wrist.updateWorldMatrix(true, true);
  }

  private fitOpposition(mesh: Mesh, wrist: Bone, samples: Record<string, number>) {
    const hand = this.hand, thumb = hand.thumb, u = hand.widthAxis, d = hand.direction, n = hand.palmNormal;
    const [a,b,c] = thumb.segmentLengths, length = hand.palmLength, base = thumb.base.clone().sub(hand.wrist);
    const toMesh = mesh.matrixWorld.clone().invert().multiply(wrist.matrixWorld), toWrist = toMesh.clone().invert();
    const cast = skinRay(mesh, ['index','middle']), clearance = digitClearance(mesh, ['index','middle']);
    const witnesses = Object.entries(samples).filter(([id]) => id.startsWith('thumb.contact.'));
    const skin = witnesses.map(([,i]) => i);
    const distalPads = witnesses.filter(([id]) => {
      const [, ,station,lane] = id.split('.'); return Number(station) >= 82 && Number(lane) >= 5;
    }).map(([,i]) => i);
    const point = new Vector3(), ray = new Ray(new Vector3(), n.clone().negate().transformDirection(toMesh));
    const indexJoint = this.knuckleTracks[0].bone.children[0].getWorldPosition(new Vector3()).applyMatrix4(wrist.matrixWorld.clone().invert());
    const middle = hand.fingers[1].base.clone().sub(hand.wrist).dot(u);
    const apply = (quats: Quaternion[]) => {
      this.thumbTracks.forEach((track, i) => track.bone.quaternion.copy(quats[i]));
      this.thumbTracks[0].bone.updateWorldMatrix(false, true);
    };
    let best = Infinity, bestPose = this.thumbNeutralTargets;
    // Fix the tip's position on the palmar envelope, then solve backwards
    // from the IP joint. Adjusting only flex angles can move a touching
    // thumb down the fist or between the index and middle fingers.
    for (const height of [0.045, 0.020, 0.065]) {
      const reach = indexJoint.dot(d) + height * length;
      const contact = u.clone().multiplyScalar(middle + (indexJoint.dot(u) - middle) * 0.32).addScaledVector(d, reach);
      ray.origin.copy(contact).addScaledVector(n, length * 1.5).applyMatrix4(toMesh);
      const hit = cast(ray);
      if (!hit) continue;
      const front = hit.applyMatrix4(toWrist).dot(n);
      for (const [cross, along, pitch] of [[-0.50,0.84,-0.20], [-0.62,0.77,-0.14], [-0.70,0.66,-0.28], [-0.48,0.86,0.10]]) {
        const distal = u.clone().multiplyScalar(cross).addScaledVector(d, along).addScaledVector(n, pitch).normalize();
        let lift = thumb.radius * 0.20;
        for (let i = 0; i < 4; i++) {
          const tip = contact.clone().addScaledVector(n, front + lift);
          const ip = tip.clone().addScaledVector(distal, -c);
          const pole = u.clone().addScaledVector(n, 0.15).normalize();
          const [metacarpal, proximal] = bendToContact(base, ip, a, b, pole);
          const actualIP = base.clone().addScaledVector(metacarpal, a).addScaledVector(proximal, b);
          const pose = digitRotations(hand, thumb, [metacarpal, proximal, tip.clone().sub(actualIP).normalize()]);
          apply(pose);
          const pad = Math.min(clearance(mesh.getVertexPosition(samples['thumb.tip'], point)), clearance(mesh.getVertexPosition(samples['thumb.pad'], point)));
          const nearest = Math.min(pad, ...skin.map(j => clearance(mesh.getVertexPosition(j, point))));
          const padEdge = Math.min(pad, ...distalPads.map(j => clearance(mesh.getVertexPosition(j, point))));
          const actual = mesh.getVertexPosition(samples['thumb.tip'], point).applyMatrix4(toWrist).sub(contact);
          const placement = Math.hypot(actual.dot(u), actual.dot(d));
          const score = Math.max(0, -nearest - thumb.radius * 0.22) * 2 + Math.abs(padEdge - thumb.radius * 0.05)
            + Math.abs(pad - thumb.radius * 0.08) * 0.35 + placement * 0.80 + thumb.radius * Math.abs(height - 0.045);
          if (score < best) { best = score; bestPose = pose; }
          const correction = thumb.radius * 0.04 - Math.min(padEdge, nearest + thumb.radius * 0.22);
          if (Math.abs(correction) < thumb.radius * 0.025) break;
          lift = clamp(lift + correction * 1.2, -thumb.radius * 0.6, thumb.radius * 1.0);
        }
      }
    }
    apply(bestPose); this.thumbTracks.forEach((track, i) => track.closed.copy(bestPose[i]));
  }

  /** Signed rotation about each proximal flexion axis also follows manual
   * edits and arbitrary mixers. Straight fingers with sideways splay do not
   * inflate the palm. Exported clip keys sample this same response. */
  get fistWeight() {
    let sum = 0;
    for (const { closed, bone } of this.knuckleTracks) {
      const q = bone.quaternion, sine = Math.hypot(closed.x, closed.y, closed.z);
      const projection = (q.x * closed.x + q.y * closed.y + q.z * closed.z) * Math.sign(closed.w * q.w) / sine;
      sum += clamp(Math.atan2(projection, Math.abs(q.w)) / Math.atan2(sine, Math.abs(closed.w)), 0, 1);
    }
    return smoothstep(0.15, 0.98, sum / this.knuckleTracks.length);
  }

  set(value: number, _spread?: number) {
    // A non-finite angle would write NaNs into all fifteen bone matrices.
    if (!Number.isFinite(value)) throw new Error('Hand curl must be a finite number between 0 and 1');
    this.amount = clamp(value, 0, 1);
    for (const track of this.tracks) {
      rotationAt(track, this.amount, track.expected);
      track.bone.quaternion.copy(track.expected);
    }
  }

  /** Normalised clip time is the handle. Exporters and mixers can sample
   * either hand without taking ownership of the wrist or the opposite hand. */
  toClip(): AnimationClip {
    const times = Array.from({ length: 17 }, (_, i) => i / 16), q = new Quaternion();
    const tracks: KeyframeTrack[] = this.tracks.map(track => new QuaternionKeyframeTrack(track.bone.name + '.quaternion', times,
      times.flatMap(t => rotationAt(track, t, q).toArray())));
    const timing = this.knuckleTracks[0].timing;
    tracks.push(new NumberKeyframeTrack(`body.hand.${this.side}.morphTargetInfluences`, times,
      times.map(t => smoothstep(0.15, 0.98, t + timing * Math.sin(Math.PI * t)))));
    return new AnimationClip('hand.close.' + this.side, 1, tracks);
  }

  /** Null means an advanced joint edit or mixer currently owns these bones. */
  get value(): number | null {
    const same = (a: Quaternion, b: Quaternion) => 1 - Math.abs(a.dot(b)) < 1e-9;
    if (this.tracks.every(t => same(t.bone.quaternion, t.expected))) return this.amount;
    return this.tracks.every(t => same(t.bone.quaternion, identity)) ? 0 : null;
  }
}
