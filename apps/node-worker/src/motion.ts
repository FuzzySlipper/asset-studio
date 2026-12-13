/**
 * `motion.*` RPC methods: range-limited motion authoring on a Parahuman (docs/motion/authoring-v1.md).
 */
import fs from 'node:fs';
import path from 'node:path';
import { applyTwistAndHelperSolve, exportGLB, type HumanModel } from '@asset-studio/parahuman';
import { createParahumanControlRig, loadClipForParahuman } from '@asset-studio/motion/parahuman';
import {
  compareMotionToClip,
  extractMotionSpecFromClip,
  runMotion,
  type ControlRig,
  type MotionSpec,
} from '@asset-studio/motion';

async function withSilentStdout<T>(fn: () => Promise<T>): Promise<T> {
  const origLog = console.log;
  const origWarn = console.warn;
  const debug = process.env.STUDIO_DEBUG === '1';
  console.log = debug ? (...args: unknown[]) => console.error(...args) : () => {};
  console.warn = debug ? (...args: unknown[]) => console.error(...args) : () => {};
  try {
    return await fn();
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
}

function readFileArrayBuffer(filePath: string): { abs: string; buffer: ArrayBuffer } {
  const abs = path.resolve(filePath);
  const buf = fs.readFileSync(abs);
  return { abs, buffer: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
}

const rigs = new WeakMap<HumanModel, ControlRig>();

function rigFor(human: HumanModel): ControlRig {
  let rig = rigs.get(human);
  if (!rig) {
    rig = createParahumanControlRig(human);
    rigs.set(human, rig);
  }
  return rig;
}

function readSpec(params: Record<string, unknown>): { spec: MotionSpec; specPath?: string } {
  if (params.spec && typeof params.spec === 'object') return { spec: params.spec as MotionSpec };
  const file = typeof params.specPath === 'string' ? params.specPath : '';
  if (!file) throw new Error('motion: pass params.spec (object) or params.specPath');
  const abs = path.resolve(file);
  try {
    return { spec: JSON.parse(fs.readFileSync(abs, 'utf8')) as MotionSpec, specPath: abs };
  } catch (err) {
    throw new Error(`motion: could not read spec ${abs}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export const MOTION_METHODS = new Set([
  'motion.describe',
  'motion.validate',
  'motion.bake',
  'motion.extract',
  'motion.compare',
]);

export async function handleMotion(
  method: string,
  params: Record<string, unknown>,
  getHuman: (req: Record<string, unknown>) => Promise<HumanModel>,
): Promise<unknown> {
  // Motion work defaults to a light stick figure unless a surface is asked for.
  const humanReq = { ...params, surface: params.surface ?? 'stick', quality: params.quality ?? 'low' };

  if (method === 'motion.describe') {
    const human = await getHuman(humanReq);
    const rig = rigFor(human);
    const d = rig.describe();
    return {
      ...d,
      primitives: Object.entries(rig.profile.primitives).map(([id, p]) => ({
        id,
        kind: p.kind,
        description: p.description,
        sided: p.kind === 'crouch' ? false : Boolean(p.sided),
        params: p.params ?? {},
      })),
    };
  }

  if (method === 'motion.extract') {
    const glbPath = typeof params.glbPath === 'string' ? params.glbPath : '';
    if (!glbPath) throw new Error('motion.extract requires params.glbPath');
    const human = await getHuman(humanReq);
    const rig = rigFor(human);
    const { abs, buffer } = readFileArrayBuffer(glbPath);
    const fps = typeof params.fps === 'number' && params.fps > 0 ? params.fps : 30;
    const loaded = await withSilentStdout(() =>
      loadClipForParahuman(buffer, human, {
        clipName: typeof params.clip === 'string' && params.clip ? params.clip : undefined,
        fps,
      }),
    );
    const postSolve = human.skeleton.mpfbRig ? () => applyTwistAndHelperSolve(human.skeleton.mpfbRig!) : undefined;
    const extracted = extractMotionSpecFromClip(loaded.clip, rig, human.root, {
      name: typeof params.name === 'string' && params.name ? params.name : loaded.sourceClipName,
      id: typeof params.id === 'string' && params.id ? params.id : undefined,
      fps,
      stance: typeof params.stance === 'string' && params.stance ? params.stance : 'relaxed',
      toleranceDeg: typeof params.tolerance === 'number' && params.tolerance >= 0 ? params.tolerance : 2.0,
      postSolve,
    });
    let outAbs: string | undefined;
    if (typeof params.out === 'string' && params.out) {
      outAbs = path.resolve(params.out);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, JSON.stringify(extracted.spec, null, 2) + '\n', 'utf8');
    }
    return {
      ok: extracted.comparison.report.ok,
      glbPath: abs,
      out: outAbs,
      sourceClip: loaded.sourceClipName,
      availableClips: loaded.availableClips,
      retargeted: loaded.retargeted,
      mappingSummary: loaded.mappingSummary,
      stats: extracted.stats,
      comparison: extracted.comparison,
      spec: extracted.spec,
    };
  }

  if (method === 'motion.compare') {
    const { spec, specPath } = readSpec(params);
    const refPath = typeof params.refPath === 'string' ? params.refPath : '';
    if (!refPath) throw new Error('motion.compare requires params.refPath');
    const human = await getHuman(humanReq);
    const rig = rigFor(human);
    const { abs, buffer } = readFileArrayBuffer(refPath);
    const fps = typeof params.fps === 'number' && params.fps > 0 ? params.fps : (spec.fps ?? 30);
    const loaded = await withSilentStdout(() =>
      loadClipForParahuman(buffer, human, {
        clipName: typeof params.clip === 'string' && params.clip ? params.clip : undefined,
        fps,
      }),
    );
    const postSolve = human.skeleton.mpfbRig ? () => applyTwistAndHelperSolve(human.skeleton.mpfbRig!) : undefined;
    const comparison = compareMotionToClip(spec, loaded.clip, rig, human.root, { fps, postSolve });
    return {
      ok: comparison.report.ok,
      specPath,
      refPath: abs,
      sourceClip: loaded.sourceClipName,
      availableClips: loaded.availableClips,
      retargeted: loaded.retargeted,
      mappingSummary: loaded.mappingSummary,
      comparison,
    };
  }

  const { spec, specPath } = readSpec(params);
  const strict = params.strict === true;
  const diagnostics = params.diagnostics !== false;

  if (method === 'motion.validate') {
    const human = await getHuman(humanReq);
    const { report } = runMotion(spec, rigFor(human), { strict, diagnostics });
    return { report, specPath };
  }

  // motion.bake
  const projectDir = typeof params.projectDir === 'string' ? params.projectDir : '';
  let out = typeof params.out === 'string' ? params.out : '';
  if (!out && !projectDir) throw new Error('motion.bake requires params.out (GLB path) or params.projectDir');
  const human = await getHuman({ ...params, surface: params.surface ?? 'mannequin', quality: params.quality ?? 'medium' });
  const rig = rigFor(human);
  const { report, clip } = runMotion(spec, rig, { strict, diagnostics, bake: true });
  if (!report.ok || !clip) return { report, specPath };
  // Project layout: <project>/motions/<id>.glb next to its source <id>.motion.json.
  if (!out) out = path.join(projectDir, 'motions', `${report.id}.glb`);
  if (projectDir && !params.specOut) params = { ...params, specOut: path.join(projectDir, 'motions', `${report.id}.motion.json`) };

  rig.reset();
  human.root.updateMatrixWorld(true);
  const glb = await exportGLB(human.root, { animations: [clip] });
  const outAbs = path.resolve(out);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, Buffer.from(glb));

  let specOut: string | undefined;
  if (typeof params.specOut === 'string' && params.specOut) {
    specOut = path.resolve(params.specOut);
    if (specOut !== specPath) {
      fs.mkdirSync(path.dirname(specOut), { recursive: true });
      fs.writeFileSync(specOut, JSON.stringify(spec, null, 2) + '\n', 'utf8');
    }
  }
  return {
    report,
    specPath,
    out: outAbs,
    specOut,
    bytes: glb.byteLength,
    clip: { name: clip.name, duration: clip.duration, tracks: clip.tracks.length },
  };
}
