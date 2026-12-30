// Reload the body, baked animation and prop separately. All tests use the
// displayed skin and clock. No IK targets or predicted grip gaps are used.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AnimationMixer, LoopOnce, Quaternion as Q, Vector3 as V, type SkinnedMesh } from 'three';
import { loadGlbAsset } from '../../src/pack-loader.ts';
import { cupHeight, cupRadius, home, lipRadius, table } from './cup-grip.ts';
import { setExpression, type DrinkTrack } from './cup-track.ts';
import { lapSurface } from './lap-surface.ts';

const load = (file: string) => loadGlbAsset(new Uint8Array(readFileSync(file)).buffer);
const [bodies, bank, ids = 'man,keeper,woman,maid', rate = '60'] = process.argv.slice(2);
const hz = Number(rate);
const rounded = (n: number) => Math.round(n * 1e4) / 1e4;
const mm = (m: number) => rounded(m * 1000);
const deg = (r: number) => rounded((r * 180) / Math.PI);
const report = [];
for (const id of ids.split(',')) {
  const {
    scene,
    skinnedMeshes: [mesh],
  } = await load(resolve(bodies, id + '.glb'));
  const { animations } = await load(resolve(bank, id + '.motions.glb'));
  const marks = JSON.parse(readFileSync(resolve(bank, id + '.motions.marks.json'), 'utf8')).clips;
  const tracks: DrinkTrack[] = JSON.parse(readFileSync(resolve(bank, id + '.drink.json'), 'utf8')).clips;
  const face = scene.getObjectByName('face') as SkinnedMesh;
  const sk = mesh.skeleton;
  const bones = ['upperarm_r', 'lowerarm_r', 'hand_r', 'index_01_r', 'thumb_01_r', 'head'].map(
    (name) => sk.getBoneByName(name)!,
  );
  const wrist = bones[2],
    elbow = bones[1],
    middle = sk.getBoneByName('middle_01_r')!;
  const used = [...new Set(mesh.geometry.index!.array)].map((i) => {
    const name = sk.bones[mesh.geometry.attributes.skinIndex.getX(i)].name;
    const isHand = /^(hand|index|middle|pinky|ring|thumb)(_\d+)?_r$/.test(name);
    return { i, name, isHand, zone: isHand ? name.split('_')[0] : '' };
  });
  const tablec = new V(table.x, table.top - table.thickness / 2, table.z);
  const lap = lapSurface(mesh);
  for (const clip of animations) {
    const track = tracks.find((v) => v.name === clip.name)!;
    const events = marks.find((v: { name: string }) => v.name === clip.name).events;
    const at = (name: string) => events.find((e: { name: string }) => e.name === name).time;
    const mix = new AnimationMixer(scene);
    const action = mix.clipAction(clip).setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    const cup = new V(),
      q = new Q(),
      inverse = new Q(),
      p = new V(),
      tmp = new V();
    const metrics: Record<string, { value: number; time: number; part?: string }> = {};
    const zones: Record<string, number> = {};
    let anchor: V | undefined, prev: V | undefined;
    const prevQ = bones.map(() => new Q());
    let time = 0;
    function peak(key: string, value: number, part?: string, sign = 1) {
      if (!metrics[key] || sign * value > sign * metrics[key].value)
        metrics[key] = { value, time: rounded(time), part };
    }
    const minimum = (key: string, value: number, part?: string) => peak(key, value, part, -1);
    const n = Math.round(clip.duration * hz);
    for (let i = 0; i <= n; i++) {
      time = i / hz;
      mix.setTime(time);
      scene.updateMatrixWorld(true);
      const f = Math.min(track.frames.length - 1, time * track.fps),
        u = f % 1;
      const a = track.frames[Math.floor(f)],
        b = track.frames[Math.ceil(f)];
      cup.fromArray(a.p).lerp(tmp.fromArray(b.p), u);
      q.fromArray(a.q).slerp(inverse.fromArray(b.q), u);
      inverse.copy(q).invert();
      setExpression(
        face,
        a.face.map((v, j) => v + (b.face[j] - v) * u),
      );
      const loaded = time >= at('lift') && time <= at('place');
      const sip = time >= at('drink') && time <= at('lowerCup');
      const active = time >= at('seated') && time <= at('lean');
      for (const [j, bone] of bones.entries()) {
        const current = bone.quaternion.clone().normalize();
        if (i > 0 && active) peak('stepDeg', deg(current.angleTo(prevQ[j])), bone.name);
        prevQ[j].copy(current);
      }
      const w = wrist.getWorldPosition(new V());
      const angle = deg(w.clone().sub(elbow.getWorldPosition(tmp)).angleTo(middle.getWorldPosition(p).sub(w)));
      if (active) peak('wristBendDeg', angle);
      if (sip) peak('sipBendDeg', angle);
      if (loaded) {
        const local = w.clone().sub(cup).applyQuaternion(inverse);
        anchor ??= local;
        peak('gripDriftMm', mm(local.distanceTo(anchor)));
      } else peak('onTableDriftMm', mm(cup.distanceTo(tmp.copy(home).setY(table.top + cupHeight / 2))));
      if (prev) peak('cupSpeedMps', rounded(cup.distanceTo(prev) * hz));
      prev = cup.clone();
      if (sip) {
        face.getVertexPosition(track.lipVertex, p).sub(cup).applyQuaternion(inverse);
        peak('lipGapMm', mm(Math.hypot(Math.hypot(p.x, p.z) - lipRadius, p.y - cupHeight / 2)));
      }
      if (time > at('seated') - 0.35 && time < at('lean') + 0.32 && w.y < 0.8 && w.z < 0.43) {
        lap.refresh();
        const gap = lap.minimumGap(1);
        if (isFinite(gap)) minimum('lapMm', mm(gap));
      }
      const current: Record<string, number> = {};
      for (const { i: vi, isHand, name, zone } of used) {
        mesh.getVertexPosition(vi, p);
        if (Math.abs(p.y - tablec.y) < 0.18 && p.x < -0.04 && p.z > table.z - table.radius - 0.18) {
          const horizontal = Math.hypot(p.x - table.x, p.z - table.z) - table.radius;
          const vertical = Math.abs(p.y - tablec.y) - table.thickness / 2;
          const gap = Math.max(horizontal, vertical);
          minimum('tableMm', mm(gap), name);
        }
        if (!isHand) continue;
        p.sub(cup).applyQuaternion(inverse);
        const gap = Math.max(Math.hypot(p.x, p.z) - cupRadius, Math.abs(p.y) - cupHeight / 2);
        minimum('handCupMm', mm(gap), name);
        if (loaded) current[zone] = Math.min(current[zone] ?? 1, gap);
      }
      if (loaded)
        for (const [zone, gap] of Object.entries(current))
          zones[zone] = Math.max(zones[zone] ?? -Infinity, mm(gap));
      if (cup.y > 1.0) {
        for (let j = 0; j < face.geometry.attributes.position.count; j++) {
          face.getVertexPosition(j, p).sub(cup).applyQuaternion(inverse);
          const d = Math.hypot(p.x, p.z);
          const gap = Math.max(d - lipRadius, 0.033 - d, Math.abs(p.y) - cupHeight / 2);
          minimum('faceWallMm', mm(gap), String(j));
        }
      }
    }
    mix.stopAllAction();
    report.push({ id, name: clip.name, hz, metrics, zones });
  }
}
console.log(JSON.stringify(report, null, 2));
