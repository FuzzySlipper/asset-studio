// Independent review of the reloaded body + pack. No contact targets,
// solver heights or predicted fingertip offsets enter the measurements.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AnimationMixer, LoopOnce, Vector3 as V } from 'three';
import { handSurface } from './hand-surface.ts';
import { loadGlbAsset } from '../../src/pack-loader.ts';

const load = (path: string) => loadGlbAsset(new Uint8Array(readFileSync(path)).buffer);
const fps = 30;
const round = (n: number) => Math.round(n * 100) / 100;
const [people, bank, ids = 'man,keeper,maid,woman', rate = '120', mode] = process.argv.slice(2);
const transitions = mode === 'transitions';
const entryFrames = transitions ? 60 : 24,
  exitFrames = transitions ? 66 : 19;
const report = [];
for (const id of ids.split(',')) {
  const {
    scene,
    skinnedMeshes: [mesh],
  } = await load(resolve(people, id + '.glb'));
  const { animations } = await load(resolve(bank, id + '.motions.glb'));
  const rows = JSON.parse(readFileSync(resolve(bank, id + '.motions.marks.json'), 'utf8')).clips;
  const skin = handSurface(mesh);
  for (const clip of animations) {
    const events = rows.find((r: { name: string }) => r.name === clip.name).events;
    const at = (name: string) => Math.round(events.find((e: { name: string }) => e.name === name).time * fps);
    const start = at('seated'),
      end = at('lean');
    const mixer = new AnimationMixer(scene);
    const action = mixer.clipAction(clip).setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    const sides = ['l', 'r'].map((side) => {
      const wrist = mesh.skeleton.getBoneByName('hand_' + side)!;
      const joints = mesh.skeleton.bones.filter(
        (b) => /^(index|middle|ring|pinky|thumb)_/.test(b.name) && b.name.endsWith(side),
      );
      const rotations = [wrist, ...joints].map((b) => b.quaternion.clone());
      const path: V[] = [];
      const result = {
        id,
        clip: clip.name,
        side,
        samples: [] as { frame: number; palmHit: boolean; digitHit: boolean; palmMm: number; tipMm: number }[],
        checked: 0,
        palmFrames: [] as number[],
        digitFrames: [] as number[],
        otherHandFrames: [] as number[],
        driftMm: 0,
        wristStepDeg: 0,
        fingerStepDeg: 0,
        wristAccel: 0,
        peakFrame: 0,
      };
      function track(i: number) {
        [wrist, ...joints].forEach((b, j) => {
          const q = b.quaternion.clone().normalize();
          const key = j === 0 ? 'wristStepDeg' : 'fingerStepDeg';
          if (i > 0) result[key] = Math.max(result[key], round((rotations[j].angleTo(q) * 180) / Math.PI));
          rotations[j].copy(q);
        });
        path.push(wrist.getWorldPosition(new V()));
        if (i >= start - entryFrames && i <= end + exitFrames && i >= 2) {
          const a =
            path[i]
              .clone()
              .addScaledVector(path[i - 1], -2)
              .add(path[i - 2])
              .length() *
            fps *
            fps;
          if (round(a) > result.wristAccel) {
            result.wristAccel = round(a);
            result.peakFrame = i - 1;
          }
        }
      }
      return { result, track, drift: (): number => 0 };
    });
    const sampleFrames = transitions ? [] : Array.from({ length: 5 }, (_, j) => start + ((end - start) * j) / 4);
    const frames = new Set(Array.from({ length: Math.round(clip.duration * fps) + 1 }, (_, i) => i));
    // Keep velocity and acceleration on the original 30 Hz clock. Also
    // probe sub-frame skin between exported keys throughout the rest.
    const substeps = Math.max(1, Math.round(Number(rate) / fps));
    for (let i = (start - entryFrames) * substeps; i <= (end + Math.max(exitFrames, 36)) * substeps; i++)
      frames.add(i / substeps);
    for (const i of sampleFrames) frames.add(i);
    for (const i of [...frames].sort((a, b) => a - b)) {
      mixer.setTime(i / fps);
      scene.updateMatrixWorld(true);
      if (Number.isInteger(i)) for (const s of sides) s.track(i);
      if (i < start - entryFrames || i > end + Math.max(exitFrames, 36)) continue;
      // Held-object actions intentionally leave the lap. In transition
      // mode only inspect approach-to-seat and release-to-stand contacts.
      if (transitions && i > start && i < end) continue;
      if (i > end + exitFrames) {
        if (skin.otherHand(true)) for (const s of sides) s.result.otherHandFrames.push(i);
        continue;
      }
      skin.refresh();
      for (const [k, s] of sides.entries()) {
        const hit = skin.crossing(k);
        const r = s.result;
        r.checked++;
        if (hit.palmHit) r.palmFrames.push(i);
        if (hit.digitHit) r.digitFrames.push(i);
        if (sampleFrames.includes(i)) {
          const { palmMm, tipMm, drift } = skin.distances(k);
          r.samples.push({ frame: i, ...hit, palmMm, tipMm });
          if (i === start) s.drift = drift;
        }
        if (!transitions && i >= start && i <= end) r.driftMm = Math.max(r.driftMm, s.drift());
      }
      if (i >= end && skin.otherHand(false)) for (const s of sides) s.result.otherHandFrames.push(i);
    }
    report.push(...sides.map((s) => s.result));
    mixer.stopAllAction();
  }
  console.error(id, animations.length, 'clips');
}
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
