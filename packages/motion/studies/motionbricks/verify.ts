// Sample the final GLB (including the frames BETWEEN baked keys) on its intended mesh.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AnimationMixer, LoopOnce, Quaternion, Vector3, type SkinnedMesh } from 'three';
import { surfaceTrace } from './surface.ts';
import { loadGlbAsset } from '../../src/pack-loader.ts';

const load = (dir: string, name: string) => loadGlbAsset(new Uint8Array(readFileSync(resolve(dir, name))).buffer);
const mm = (x: number) => Math.round(x * 10000) / 10;
type Span = { startSec: number; endSec: number };
type Metadata = {
  name: string;
  events: { name: string; time: number }[];
  stationAnchors: { seatHeightM: number };
  footContacts: { left: Span[]; right: Span[] };
};
function regions(body: SkinnedMesh) {
  const { position, skinIndex } = body.geometry.attributes;
  const feet: [number[], number[]] = [[], []],
    pelvis: number[] = [],
    clothes: number[] = [];
  for (const v of new Set(body.geometry.index!.array)) {
    const b = body.skeleton.bones[skinIndex.getX(v)].name;
    if (/^(foot|ball)_/.test(b)) feet[b.endsWith('_l') ? 0 : 1].push(v);
    if (b === 'pelvis' && Math.abs(position.getX(v)) < 0.17) pelvis.push(v);
    if (position.getY(v) < 1.45) clothes.push(v);
  }
  return { feet, pelvis, clothes };
}
function skinSampler(body: SkinnedMesh) {
  // Packed Chaos near bodies use four weights and identity mesh binds.
  const { position: p, skinIndex: b, skinWeight: w } = body.geometry.attributes;
  const m = body.skeleton.boneMatrices!;
  const out = new Vector3();
  return (i: number) => {
    const x = p.getX(i),
      y = p.getY(i),
      z = p.getZ(i);
    out.setScalar(0);
    for (let j = 0; j < 4; j++) {
      const a = w.getComponent(i, j);
      if (!a) continue;
      const k = b.getComponent(i, j) * 16;
      out.x += a * (m[k] * x + m[k + 4] * y + m[k + 8] * z + m[k + 12]);
      out.y += a * (m[k + 1] * x + m[k + 5] * y + m[k + 9] * z + m[k + 13]);
      out.z += a * (m[k + 2] * x + m[k + 6] * y + m[k + 10] * z + m[k + 14]);
    }
    return out;
  };
}
async function verify(bodies: string, dir: string, id: string) {
  const {
    scene,
    skinnedMeshes: [body],
  } = await load(bodies, id + '.glb');
  const { animations } = await load(dir, id + '.motions.glb');
  const meta: Metadata[] = JSON.parse(readFileSync(resolve(dir, id + '.motions.marks.json'), 'utf8')).clips;
  const { feet, pelvis, clothes } = regions(body);
  const sample = skinSampler(body);
  const main = body.skeleton.bones.filter((b) => b.userData.kind === 'main');
  const ankles = ['foot_l', 'foot_r'].map((n) => body.skeleton.getBoneByName(n)!);
  // Optional: pair the study's direct measurement with the shared audit,
  // run on this same rig and sample clock.
  const studio = auditDir ? JSON.parse(readFileSync(resolve(auditDir, id + '.json'), 'utf8')).clips : [];
  return animations.map((clip) => {
    const surface = surfaceTrace(body.geometry.attributes.position.count);
    const inferred = studio.find((c: { name: string }) => c.name === clip.name)?.humanoid?.foot;
    const info = meta.find((row) => row.name === clip.name)!;
    const event = (n: string) => info.events.find((e) => e.name === n)!.time;
    const h = info.stationAnchors.seatHeightM;
    const supports = [info.footContacts.left, info.footContacts.right];
    const last = main.map(() => new Quaternion());
    const origins = new Map<Span, Vector3>();
    const mixer = new AnimationMixer(scene),
      action = mixer.clipAction(clip);
    action.setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    // Follow the same mesh point across a low contact interval. A stationary
    // ankle can still hide a sliding toe as the foot rotates under it.
    const active = new Map<number, Vector3>();
    let patch = 0;
    let worst = 0,
      bone = '',
      when = 0,
      low = Infinity,
      drift = 0,
      hover = 0,
      pan = 0,
      back = 0;
    const gaps: number[] = [];
    const intervals = Math.round(clip.duration * rate);
    for (let i = 0; i <= intervals; i++) {
      const t = (clip.duration * i) / intervals;
      mixer.setTime(t);
      scene.updateMatrixWorld(true);
      body.skeleton.update();
      main.forEach((b, k) => {
        const degrees = (last[k].angleTo(b.quaternion) * 180) / Math.PI;
        if (i && degrees > worst) {
          worst = degrees;
          bone = b.name;
          when = t;
        }
        last[k].copy(b.quaternion);
      });
      for (let k = 0; k < 2; k++) {
        let y = Infinity;
        const span = supports[k].find((s) => s.startSec <= t + 0.0001 && t <= s.endSec + 0.0001);
        for (const v of feet[k]) {
          const p = sample(v);
          surface.sample(v, p, t, k ? 'R' : 'L');
          y = Math.min(y, p.y);
          if (span && p.y < 0.006) {
            if (!active.has(v)) active.set(v, p.clone());
            const start = active.get(v)!;
            patch = Math.max(patch, Math.hypot(p.x - start.x, p.z - start.z));
          } else active.delete(v);
        }
        surface.endFoot(t, k ? 'R' : 'L');
        low = Math.min(low, y);
        if (span) {
          hover = Math.max(hover, y);
          const at = ankles[k].getWorldPosition(new Vector3()).setY(0);
          if (!origins.has(span)) origins.set(span, at);
          drift = Math.max(drift, at.distanceTo(origins.get(span)!));
        }
      }
      if (t >= event('seated') - 0.0001 && t <= event('lean') + 0.0001) {
        let bottom = Infinity;
        for (const v of pelvis) {
          const p = sample(v);
          if (Math.abs(p.x) < 0.2 && Math.abs(p.z) < 0.2) bottom = Math.min(bottom, p.y);
        }
        gaps.push(bottom - h);
      }
      // Coarse station overlap probe. This includes garments and the empty
      // area between back slats, so review a flag in the actual player.
      if (i % 3 === 0)
        for (const v of clothes) {
          const { x, y, z } = sample(v);
          if (Math.abs(x) > 0.23) continue;
          if (Math.abs(z) < 0.22 && Math.abs(y - h + 0.02) < 0.02) pan++;
          if (Math.abs(z + 0.23) < 0.022 && y > h && y < h + 0.48) back++;
        }
    }
    mixer.stopAllAction();
    return {
      body: id,
      sampleRate: rate,
      surface: surface.result(),
      inferred: inferred && {
        maxDriftMm: inferred.maxStanceDriftMm,
        peakMmPerSec: inferred.maxFootSlideMmPerSec,
        p95MmPerSec: inferred.p95FootSlideMmPerSec,
        atPeak: surface.at(inferred.worstSlideTimeSec, inferred.worstSlideSide),
      },
      clip: clip.name,
      seconds: +clip.duration.toFixed(3),
      minFootMm: mm(low),
      maxSupportGapMm: mm(hover),
      maxLockedAnkleXZMm: mm(drift),
      maxLowPointXZMm: mm(patch),
      pelvisGapMm: [mm(Math.min(...gaps)), mm(Math.max(...gaps))],
      maxStepDeg: +worst.toFixed(2),
      bone,
      at: +when.toFixed(3),
      panVertexSamples: pan,
      backVertexSamples: back,
    };
  });
}
const [bodies, dir, ids = 'man,keeper,maid,woman', hz = '60', auditDir] = process.argv.slice(2);
const rate = Number(hz);
const rows = [];
for (const id of ids.split(',')) {
  const group = await verify(bodies, dir, id);
  console.table(
    group.map(({ clip, surface, minFootMm, maxLowPointXZMm, maxStepDeg }) => ({
      clip,
      minFootMm,
      maxLowPointXZMm,
      wholeClip3mm: surface.drift[1].peak?.mm,
      maxStepDeg,
    })),
  );
  rows.push(...group);
}
writeFileSync(resolve(dir, 'report.json'), JSON.stringify(rows, null, 2));
