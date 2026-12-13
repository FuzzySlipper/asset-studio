/**
 * `motion.*` RPC methods: range-limited motion authoring on a Parahuman (docs/motion/authoring-v1.md).
 */
import fs from 'node:fs';
import path from 'node:path';
import { exportGLB, type HumanModel } from '@asset-studio/parahuman';
import { createParahumanControlRig } from '@asset-studio/motion/parahuman';
import { runMotion, type ControlRig, type MotionSpec } from '@asset-studio/motion';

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

export const MOTION_METHODS = new Set(['motion.describe', 'motion.validate', 'motion.bake']);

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
