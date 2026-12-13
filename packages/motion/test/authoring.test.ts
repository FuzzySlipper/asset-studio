import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Quaternion, Vector3 } from 'three';
import { createHuman, presetParams, type HumanModel } from '@asset-studio/parahuman';
import { initMpfbPacksFromDir } from '../../parahuman/src/node.js';
import { createParahumanControlRig, parahumanRestTransforms } from '../src/parahuman.js';
import { segmentDistance, type ControlRig, type ControlValues } from '../src/authoring/index.js';

const PACKS = path.resolve(process.cwd(), 'packages/parahuman-data/packs');
const hasPacks = fs.existsSync(path.join(PACKS, 'mesh.aspack'));

describe.skipIf(!hasPacks)('motion authoring: Parahuman control rig', () => {
  let human: HumanModel;
  let rig: ControlRig;
  const bone = (n: string) => human.skeleton.skeleton.bones.find((b) => b.name === n)!;
  const wp = (n: string) => bone(n).getWorldPosition(new Vector3());
  const dir = (a: string, b: string) => wp(b).sub(wp(a)).normalize();
  const pose = (values: Partial<ControlValues>) => rig.apply(values, rig.stance('rest'));
  const palmNormal = (side: 'l' | 'r') => {
    const d = wp(`middle_01_${side}`).sub(wp(`hand_${side}`)).normalize();
    const k = wp(`pinky_01_${side}`).sub(wp(`index_01_${side}`));
    k.addScaledVector(d, -k.dot(d)).normalize();
    return (side === 'l' ? new Vector3().crossVectors(k, d) : new Vector3().crossVectors(d, k)).normalize();
  };

  beforeAll(async () => {
    await initMpfbPacksFromDir(PACKS);
    human = createHuman({ params: presetParams('mpfb-wayfarer'), surfaceMode: 'stick', quality: 'low' });
    rig = createParahumanControlRig(human);
  }, 60_000);

  it('describes 47 controls with rest and relaxed stances', () => {
    const d = rig.describe();
    expect(d.controls.length).toBe(47);
    expect(Object.keys(d.stances)).toEqual(['rest', 'relaxed']);
    expect(d.controls.find((c) => c.id === 'R.arm.raise')?.max).toBe(180);
  });

  it('measures the bind pose in anatomical terms and reproduces it exactly', () => {
    const r = rig.restValues;
    expect(r['L.arm.raise']).toBeGreaterThan(35);
    expect(r['L.arm.raise']).toBeLessThan(50);
    expect(r['L.elbow.bend']).toBeGreaterThan(25);
    expect(r['L.knee.bend']).toBeLessThan(15);
    expect(r['L.hand.curl']).toBeLessThan(0.02);
    expect(r['L.arm.raise']).toBeCloseTo(r['R.arm.raise'], 0);

    const rest = parahumanRestTransforms(human);
    rig.apply({}, rig.stance('rest'));
    const kinds = new Map(human.skeleton.mpfbRig!.fitted.bones.map((b) => [b.name, b.kind]));
    human.skeleton.skeleton.bones.forEach((b, i) => {
      if (kinds.get(b.name) !== 'main') return;
      expect(1 - Math.abs(b.quaternion.dot(rest[i].quaternion))).toBeLessThan(1e-6);
    });
  });

  it('round-trips random in-range values through apply and measure', () => {
    let seed = 12345;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let n = 0; n < 25; n++) {
      const req: ControlValues = {};
      for (const c of rig.controls) req[c.id] = c.min + (c.max - c.min) * rand();
      const { values } = rig.apply(req, rig.stance('rest'));
      const got = rig.measure();
      for (const c of rig.controls) {
        if (c.id.endsWith('arm.direction') && values[c.id.replace('direction', 'raise')] < 5) continue;
        const tol = c.unit === 'deg' ? 0.5 : c.unit === 'm' ? 0.002 : 0.02;
        if (Math.abs(got[c.id] - values[c.id]) > tol) {
          throw new Error(`sample ${n}: ${c.id} set ${values[c.id].toFixed(3)} measured ${got[c.id].toFixed(3)}`);
        }
      }
    }
  });

  it('points the arm where arm.raise and arm.direction say', () => {
    pose({ 'L.arm.raise': 90, 'L.arm.direction': 0, 'R.arm.raise': 90, 'R.arm.direction': 0 });
    expect(dir('upperarm_l', 'lowerarm_l').dot(new Vector3(1, 0, 0))).toBeGreaterThan(0.98);
    expect(dir('upperarm_r', 'lowerarm_r').dot(new Vector3(-1, 0, 0))).toBeGreaterThan(0.98);
    pose({ 'L.arm.raise': 90, 'L.arm.direction': 90 });
    expect(dir('upperarm_l', 'lowerarm_l').dot(new Vector3(0, 0, 1))).toBeGreaterThan(0.98);
    pose({ 'L.arm.raise': 180, 'L.arm.direction': 30 });
    expect(dir('upperarm_l', 'lowerarm_l').dot(new Vector3(0, 1, 0))).toBeGreaterThan(0.98);
    pose({ 'L.arm.raise': 0 });
    expect(dir('upperarm_l', 'lowerarm_l').dot(new Vector3(0, -1, 0))).toBeGreaterThan(0.98);
  });

  it('bends elbows and knees the right way', () => {
    pose({ 'L.arm.raise': 0, 'L.elbow.bend': 90 });
    expect(Math.abs(dir('upperarm_l', 'lowerarm_l').dot(dir('lowerarm_l', 'hand_l')))).toBeLessThan(0.03);
    expect(dir('lowerarm_l', 'hand_l').z).toBeGreaterThan(0.7);
    pose({ 'L.leg.raise': 0, 'L.leg.out': 0, 'L.knee.bend': 90 });
    expect(dir('calf_l', 'foot_l').z).toBeLessThan(-0.9);
    pose({ 'L.leg.raise': 90, 'L.leg.out': 0, 'L.knee.bend': 90 });
    expect(dir('thigh_l', 'calf_l').z).toBeGreaterThan(0.95);
  });

  it('applies body, spine and head controls in the documented directions', () => {
    pose({});
    const neck0 = wp('neck_01');
    const pelvis0 = wp('pelvis');
    const eyes = () => wp('eye.L').add(wp('eye.R')).multiplyScalar(0.5);
    const eyeOffset0 = eyes().sub(wp('head'));

    pose({ 'spine.bend': 30 });
    expect(wp('neck_01').z - neck0.z).toBeGreaterThan(0.05);
    pose({ 'spine.lean': 20 });
    expect(wp('neck_01').x - neck0.x).toBeGreaterThan(0.03);
    pose({ 'head.turn': 45 });
    expect(eyes().sub(wp('head')).x - eyeOffset0.x).toBeGreaterThan(0.02);
    pose({ 'head.nod': 30 });
    expect(eyes().y).toBeLessThan(eyeOffset0.y + wp('head').y - 0.01);
    pose({ 'pelvis.height': -0.2 });
    expect(wp('pelvis').y).toBeCloseTo(pelvis0.y - 0.2, 3);
    pose({ 'body.turn': 90 });
    expect(wp('hand_l').z).toBeLessThan(-0.25);
  });

  it('twists, turns and bends the arm and hand in the documented directions', () => {
    for (const s of ['l', 'r'] as const) {
      const S = s.toUpperCase();
      const out = s === 'l' ? 1 : -1;
      pose({ [`${S}.arm.raise`]: 0, [`${S}.elbow.bend`]: 90, [`${S}.arm.twist`]: 0 });
      const hand0 = wp(`hand_${s}`).x * out;
      pose({ [`${S}.arm.raise`]: 0, [`${S}.elbow.bend`]: 90, [`${S}.arm.twist`]: 45 });
      expect(wp(`hand_${s}`).x * out - hand0).toBeGreaterThan(0.08); // external rotation swings the forearm outward

      pose({ [`${S}.arm.raise`]: 0, [`${S}.elbow.bend`]: 90, [`${S}.forearm.turn`]: -40 });
      const pronated = palmNormal(s).y;
      pose({ [`${S}.arm.raise`]: 0, [`${S}.elbow.bend`]: 90, [`${S}.forearm.turn`]: 40 });
      expect(palmNormal(s).y - pronated).toBeGreaterThan(0.5); // supination turns the palm up

      pose({});
      const n0 = palmNormal(s);
      const tip0 = wp(`middle_02_${s}`).sub(wp(`hand_${s}`)).dot(n0);
      pose({ [`${S}.wrist.bend`]: 40 });
      expect(wp(`middle_02_${s}`).sub(wp(`hand_${s}`)).dot(n0) - tip0).toBeGreaterThan(0.03);

      pose({ [`${S}.hand.curl`]: 0 });
      const open = wp(`index_03_${s}`).distanceTo(wp(`hand_${s}`));
      pose({ [`${S}.hand.curl`]: 1 });
      expect(wp(`index_03_${s}`).distanceTo(wp(`hand_${s}`))).toBeLessThan(open - 0.02);

      pose({});
      const shoulder0 = wp(`upperarm_${s}`).y;
      pose({ [`${S}.shrug`]: 30 });
      expect(wp(`upperarm_${s}`).y - shoulder0).toBeGreaterThan(0.02);

      pose({});
      const ball0 = wp(`ball_${s}`).y;
      pose({ [`${S}.ankle.bend`]: 15 });
      expect(wp(`ball_${s}`).y - ball0).toBeGreaterThan(0.01);
    }
  });

  it('mirrors left and right', () => {
    const v: ControlValues = {};
    const sided = rig.controls.filter((c) => c.side === 'L');
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (const c of sided) {
      const val = c.min + (c.max - c.min) * rand();
      v[c.id] = val;
      v[c.id.replace(/^L\./, 'R.')] = val;
    }
    pose(v);
    for (const n of ['hand', 'lowerarm', 'foot', 'ball', 'index_03', 'thumb_03']) {
      const l = wp(`${n}_l`);
      const r = wp(`${n}_r`);
      expect(l.x).toBeCloseTo(-r.x, 2);
      expect(l.y).toBeCloseTo(r.y, 2);
      expect(l.z).toBeCloseTo(r.z, 2);
    }
  });

  it('enforces ranges and couplings and reports clamps', () => {
    const behind = rig.resolve({ 'L.arm.direction': -60, 'L.arm.raise': 170 });
    expect(behind.values['L.arm.raise']).toBeCloseTo(60, 6);
    expect(behind.clamps).toContainEqual(expect.objectContaining({ control: 'L.arm.raise', reason: 'coupling', by: 'L.arm.direction' }));

    expect(rig.resolve({ 'L.knee.bend': 0, 'L.leg.raise': 115 }).values['L.leg.raise']).toBeCloseTo(90, 6);
    expect(rig.resolve({ 'L.knee.bend': 60, 'L.leg.raise': 115 }).values['L.leg.raise']).toBeCloseTo(115, 6);

    const range = rig.resolve({ 'R.elbow.bend': 200 });
    expect(range.values['R.elbow.bend']).toBe(150);
    expect(range.clamps).toEqual([{ control: 'R.elbow.bend', requested: 200, applied: 150, reason: 'range' }]);

    expect(rig.effectiveRange('L.arm.raise', { ...rig.stance('relaxed'), 'L.arm.direction': 135 })).toEqual([40, 130]);
    expect(() => rig.resolve({ 'L.arm.lift': 10 })).toThrow(/unknown control/);
  });

  it('full fist keeps curled fingers flush with the palm and the thumb strictly outside without bone-segment overlap', () => {
    const mpfb = human.skeleton.mpfbRig!;
    const rpos = (n: string) => {
      const c = mpfb.restWorldCol.get(n)!;
      return new Vector3(c[12], c[13], c[14]);
    };
    pose({ 'L.hand.curl': 1, 'R.hand.curl': 1, 'L.hand.spread': 0, 'R.hand.spread': 0 });
    for (const [S, s] of [['L', 'l'], ['R', 'r']] as const) {
      const H = wp(`hand_${s}`);
      const I = wp(`index_01_${s}`);
      const M = wp(`middle_01_${s}`);
      const K = wp(`pinky_01_${s}`);
      const palm = palmNormal(s);
      const across = K.clone().sub(I);
      across.addScaledVector(palm, -across.dot(palm)).normalize();
      const along = new Vector3().crossVectors(palm, across).normalize();
      if (along.dot(M.clone().sub(H)) < 0) along.negate();

      const palmMm = (p: Vector3) => p.clone().sub(H).dot(palm) * 1000;
      const alongMm = (p: Vector3) => p.clone().sub(H).dot(along) * 1000;
      const tipOf = (f: string) => {
        const p3 = wp(`${f}_03_${s}`);
        const len = rpos(`${f}_03_${s}`).distanceTo(rpos(`${f}_02_${s}`)) * (f === 'thumb' ? 0.85 : 0.75);
        const rdir = rpos(`${f}_03_${s}`).sub(rpos(`${f}_02_${s}`)).normalize();
        const wRest = mpfb.restWorldQuat.get(`${f}_03_${s}`)!;
        const wCur = bone(`${f}_03_${s}`).getWorldQuaternion(new Quaternion());
        return p3.clone().addScaledVector(rdir.clone().applyQuaternion(wRest.clone().invert()).applyQuaternion(wCur).normalize(), len);
      };

      const indexMidPalm = 0.5 * (palmMm(wp(`index_02_${s}`)) + palmMm(wp(`index_03_${s}`)));
      const middleMidPalm = 0.5 * (palmMm(wp(`middle_02_${s}`)) + palmMm(wp(`middle_03_${s}`)));
      const thumb03 = wp(`thumb_03_${s}`);
      const thumbTip = tipOf('thumb');

      // 1. Thumb IP and tip sit strictly OUTSIDE (+palmNormal) of the curled index & middle fingers.
      expect(palmMm(thumb03), `${S} thumb_03 must sit outside index`).toBeGreaterThan(indexMidPalm + 10);
      expect(palmMm(thumbTip), `${S} thumb tip must sit outside middle`).toBeGreaterThan(middleMidPalm + 10);
      // 2. Thumb tip stays aligned with the curled middle phalanges (not dropping below the fingers).
      expect(alongMm(thumbTip), `${S} thumb tip must not drop below fingers`).toBeGreaterThan(alongMm(wp(`index_03_${s}`)));

      // 3. Finger tips sit flush against the palm (hypothenar edge under pinky is slightly thicker).
      for (const f of ['index', 'middle', 'ring', 'pinky']) {
        const tp = palmMm(tipOf(f));
        expect(tp, `${S} ${f} tip palm clearance`).toBeGreaterThan(4);
        expect(tp, `${S} ${f} tip palm clearance`).toBeLessThan(f === 'pinky' ? 27 : 22);
      }

      // 4. Zero bone-segment overlap between thumb and any finger segment (>= 10mm centerline clearance).
      const tSegs: [Vector3, Vector3][] = [
        [wp(`thumb_01_${s}`), wp(`thumb_02_${s}`)],
        [wp(`thumb_02_${s}`), thumb03],
        [thumb03, thumbTip],
      ];
      for (const f of ['index', 'middle', 'ring', 'pinky']) {
        const fSegs: [Vector3, Vector3][] = [
          [wp(`${f}_01_${s}`), wp(`${f}_02_${s}`)],
          [wp(`${f}_02_${s}`), wp(`${f}_03_${s}`)],
          [wp(`${f}_03_${s}`), tipOf(f)],
        ];
        for (const [a0, a1] of tSegs) {
          for (const [b0, b1] of fSegs) {
            expect(segmentDistance(a0, a1, b0, b1) * 1000, `${S} thumb vs ${f} clearance`).toBeGreaterThan(10);
          }
        }
      }
    }
  });
});
