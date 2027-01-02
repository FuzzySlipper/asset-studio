/**
 * `motion.*` RPC methods: range-limited motion authoring on a Parahuman (docs/motion/authoring-v1.md).
 */
import fs from 'node:fs';
import path from 'node:path';
import { bakeHandOverlay } from './motion-hands.js';
import { bakeMotionSequence } from './motion-sequence.js';
import { runMotionFinishRpc, runMotionMergeRpc } from './motion-finish.js';
import { applyTwistAndHelperSolve, exportGLB, type HumanModel } from '@asset-studio/parahuman';
import { createParahumanControlRig, fitParahumanRestToSkeleton, loadClipForParahuman } from '@asset-studio/motion/parahuman';
import {
  aimFrameFromHandle,
  applyAdditiveMotionSpec,
  applySeatHeightFit,
  applyWeaponRigFingerGrip,
  auditGlbAnimation,
  bakeFirstPersonClip,
  buildCanonicalUe5Skeleton,
  buildExtendedMotionMarksEntry,
  buildFpsWeaponProxy,
  buildGripAnimationClip,
  buildMotionMarksDocument,
  buildWeaponPartsFromHandle,
  buildWeaponRigFromGrip,
  BUILTIN_STATION_SPECS,
  compareMotionToClip,
  computeStageDriftReport,
  convertCharacterSceneToUe5Core82,
  convertGlbToUe5Core82,
  CREATURE_CLIP_SPEC_SCHEMA,
  buildFpsStarterPack,
  defaultFpsPropConfig,
  defaultGripRecipeForProp,
  defaultWeaponAimFrame,
  describeCreatureClipGenerators,
  detectCandidateMovingParts,
  detectWeaponHandle,
  exportAuthoredCreatureClipsGlb,
  exportCreatureClipsGlb,
  exportSkeletonOnlyClipsGlb,
  extractMotionSpecFromClip,
  extractSkeletonFromGlbScene,
  extractWeaponIkRigBridge,
  flipWeaponCuttingEdge,
  FPS_STARTER_ANCHORS,
  FPS_STARTER_TEMPLATES,
  exportCompactSomaMotionDoc,
  generateCreatureClips,
  getCreatureClipGenerator,
  GRIP_RECIPES,
  createHandContactProbe,
  type HandContact,
  HAND_GRIP_PRESETS,
  inferWeaponAimFromObject,
  inlineAnchorPoseIntoSpec,
  isCreatureRigProfile,
  ArmsClip,
  defaultFpsCameraConfig,
  firstPersonViewMatrix,
  gripForHandAxes,
  hasUe5HandAxes,
  isCanonicalUe5Profile,
  isUe5DistalFirstTwistLayout,
  FIRST_PERSON_RIG_CONTRACT,
  resolveFpsEyePositionFromBase,
  weaponMountTransform,
  createSpecRig,
  loadControlProfile,
  loadGlbAsset,
  maskClipToUpperBody,
  MOTION_SPEC_SCHEMA,
  mountPropWithGrip,
  normalizeBakeRigProfile,
  parseAspectRatio,
  parseAxisShorthand,
  parseBvhToClip,
  parseSocketDocument,
  parseWeaponPartsDocument,
  patchGlbExtras,
  offHandLockWarnings,
  postSolveTargetGlbOffHandLock,
  rekeyArmsClip,
  checkWrists,
  resolveGripRecipeId,
  retargetCanonicalHumanoid,
  retargetClipBetweenSkeletons,
  retargetFirstPersonArms,
  supportPalmFromClip,
  runMotion,
  sampleClipStageTrack,
  somaMotionToSkeletonClip,
  solveContactDrivenGrip,
  stageMotionSpecForFps,
  validateCreatureClipSpec,
  validateFpsMotion,
  validateSomaMotionDocument,
  validateStationSpec,
  socketScale,
  validateGlbFpsMotion,
  WEAPON_RIG_SCHEMA,
  type AuditPoseKind,
  type CanonicalUe5Profile,
  type FirstPersonClipOptions,
  type ControlRig,
  type CreatureClipEntrySpec,
  type CreatureClipSpec,
  type CreatureFamilyId,
  type CreatureRigTarget,
  type FootContactInterval,
  type FootStyleId,
  type FpsAlignmentThresholds,
  type FpsCameraConfig,
  type FpsPropPresetId,
  type FpsStarterArchetype,
  type FirstPersonRetargetOptions,
  type WeaponRigSpec,
  type GripRecipeId,
  type GripStopRule,
  type MountedPropAuditSpec,
  type MotionBakeRigProfile,
  type MotionClipMarks,
  type MotionMarksClipEntry,
  type MotionPoseSpec,
  type MotionSpec,
  type QuatTuple,
  type Side,
  type SocketLocalTransform,
  type SolveWeaponCameraSpaceOptions,
  type StationSpec,
  type WeaponAimFrame,
  type WeaponIkRigBridge,
  type WeaponMetadataSpec,
  type SpecRig,
  type WristRange,
} from '@asset-studio/motion';
import { AnimationClip, AnimationMixer, Box3, Matrix4, type Object3D, Quaternion, type Skeleton, type Interpolant, Vector3 } from 'three';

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

function readVec3(v: unknown): [number, number, number] | undefined {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n))
    ? [v[0], v[1], v[2]]
    : undefined;
}

/** `asset.extras` of a first-person GLB: its eye point, and how to hang the weapon on its joint. */
function firstPersonRigExtras(eyeAnchorM: readonly number[], weapon?: FirstPersonClipOptions['weapon']): Record<string, unknown> {
  const scale = weapon ? socketScale(weapon.socket) : 1;
  return {
    contractVersion: FIRST_PERSON_RIG_CONTRACT.contractVersion,
    firstPerson: {
      eyeAnchorM,
      ...(weapon
        ? { weapon: { joint: weapon.side === 'L' ? 'weapon_l' : 'weapon_r', mount: weaponMountTransform(weapon.aim, weapon.parts, scale) } }
        : {}),
    },
  };
}

/** Where a first-person GLB's root sits on the character it was made from. */
function readFirstPersonEye(extras: unknown): Vector3 {
  const eye = readVec3((extras as { firstPerson?: { eyeAnchorM?: unknown } } | undefined)?.firstPerson?.eyeAnchorM);
  if (!eye) throw new Error('motion.bake: this first-person rig does not record its eye point; re-export it with --rig fp-view-68');
  return new Vector3(...eye);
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
  const specPath = typeof params.specPath === 'string' && params.specPath.trim() ? path.resolve(params.specPath) : undefined;
  if (params.spec && typeof params.spec === 'object') return { spec: params.spec as MotionSpec, specPath };
  if (!specPath) throw new Error('motion: pass params.spec (object) or params.specPath');
  try {
    return { spec: JSON.parse(fs.readFileSync(specPath, 'utf8')) as MotionSpec, specPath };
  } catch (err) {
    throw new Error(`motion: could not read spec ${specPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function resolveSpecAnchorFromDisk(spec: MotionSpec, specPath: string | undefined, rig: ControlRig): MotionSpec {
  if (!spec.anchor) return spec;
  let fileRef = '';
  let at: number | undefined;
  let atMark: keyof MotionClipMarks | undefined;
  if (typeof spec.anchor === 'string') {
    fileRef = spec.anchor.trim();
  } else if (typeof spec.anchor === 'object') {
    fileRef = typeof spec.anchor.file === 'string' ? spec.anchor.file.trim() : '';
    at = typeof spec.anchor.at === 'number' ? spec.anchor.at : undefined;
    atMark = spec.anchor.atMark;
  }
  if (!fileRef) return spec;
  const hashIdx = fileRef.indexOf('#');
  if (hashIdx >= 0) {
    if (!atMark) atMark = fileRef.slice(hashIdx + 1).trim() as keyof MotionClipMarks;
    fileRef = fileRef.slice(0, hashIdx).trim();
  }
  const baseDir = specPath ? path.dirname(specPath) : process.cwd();
  const abs = path.isAbsolute(fileRef) ? fileRef : path.resolve(baseDir, fileRef);
  let anchorDoc: MotionPoseSpec | MotionSpec;
  try {
    anchorDoc = JSON.parse(fs.readFileSync(abs, 'utf8')) as MotionPoseSpec | MotionSpec;
  } catch (err) {
    throw new Error(`motion: could not read anchor ${abs}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return inlineAnchorPoseIntoSpec(spec, anchorDoc, rig, { at, atMark });
}

/**
 * Measures how the hands hold the weapon in a saved grip, or in every sampled frame of finished clips: how far
 * any skin is inside the weapon, and which fingertips are on it.
 */
async function checkGrip(params: Record<string, unknown>): Promise<unknown> {
  const load = (key: string, flag: string) => {
    if (typeof params[key] !== 'string') throw new Error(`motion.gripCheck needs ${flag}`);
    const { buffer } = readFileArrayBuffer(params[key] as string);
    return withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
  };
  const arms = await load('rigGlb', '--rig-glb: the arms or character, with their skin');
  const weapon = (await load('weaponGlb', '--weapon-glb')).scene;
  const ext = extractSkeletonFromGlbScene(arms.scene, arms.skeletons, arms.animations);
  if (!ext) throw new Error('motion.gripCheck: --rig-glb has no skeleton');
  const saved = JSON.parse(fs.readFileSync(String(params.weaponRigPath), 'utf8')) as WeaponRigSpec;
  if (!saved.socket) throw new Error('motion.gripCheck: the weapon rig has no socket; solve it with motion grip first');
  const rig = gripForHandAxes(saved, ext.skeleton);
  const pack = typeof params.clipsGlb === 'string' ? await load('clipsGlb', '--clips-glb') : arms;
  const names = Array.isArray(params.clips) ? (params.clips as string[]) : pack === arms ? [] : pack.animations.map((c) => c.name);
  const bones = new Map(ext.skeleton.bones.map((b) => [b.name, b]));
  const rest = ext.skeleton.bones.map((b) => ({ b, p: b.position.clone(), q: b.quaternion.clone() }));
  const held = (pack.asset?.extras as { firstPerson?: { weapon?: { joint: string; mount: SocketLocalTransform } } } | undefined)?.firstPerson?.weapon;
  const joint = names.length && held ? bones.get(held.joint) : undefined;
  const place = joint ? held!.mount : rig.socket;
  const parent = joint ?? bones.get(rig.side === 'L' ? 'hand_l' : 'hand_r')!;
  const local = new Matrix4().compose(new Vector3(...place.position), new Quaternion(...place.quaternion), new Vector3().setScalar(socketScale(place) ?? 1));
  const probes = (['R', 'L'] as const).flatMap((side) => {
    const probe = createHandContactProbe(arms.scene, ext.skeleton, side, weapon);
    return probe ? [{ side, probe }] : [];
  });
  if (!probes.some((p) => p.side === rig.side)) throw new Error('motion.gripCheck: --rig-glb has no skinned hand on that side, or the weapon has no mesh');
  const limitMm = typeof params.limitMm === 'number' ? params.limitMm : 3;
  // The trigger finger of a firearm is off the grip on purpose.
  const tipsNeeded = GRIP_RECIPES[rig.recipe]?.triggerMode === 'wrap' ? 3 : 2;
  const fingerTrack = new RegExp(`^(thumb|index|middle|ring|pinky)_0\\d_${rig.side === 'L' ? 'l' : 'r'}\\.quaternion$`);
  const clips = (names.length ? names : [undefined]).map((name) => {
    const source = name === undefined ? undefined : pack.animations.find((c) => c.name === name);
    if (name !== undefined && !source) throw new Error('motion.gripCheck: no clip named ' + name);
    const unknown = source?.tracks.filter((t) => !bones.has(t.name.slice(0, t.name.lastIndexOf('.')))) ?? [];
    if (source && unknown.length > source.tracks.length / 2) throw new Error(`motion.gripCheck: ${name} is for another skeleton than --rig-glb`);
    const clip = source && new AnimationClip(source.name, source.duration, source.tracks.filter((t) => !unknown.includes(t) && !(params.lockedGrip === true && fingerTrack.test(t.name))));
    const ownFingers = clip?.tracks.some((t) => fingerTrack.test(t.name)) ?? false;
    const mixer = new AnimationMixer(arms.scene);
    const action = clip && mixer.clipAction(clip).play();
    const fps = typeof params.fps === 'number' && params.fps > 0 ? params.fps : 10;
    const frames = clip ? Math.max(1, Math.round(clip.duration * fps)) : 0;
    const rows = probes.map(({ side }) => ({ side, samples: [] as Array<HandContact & { time: number }> }));
    // Once per clip: a mixer does not rewrite a track whose value has not changed since the last frame.
    for (const r of rest) r.b.position.copy(r.p), r.b.quaternion.copy(r.q);
    for (let i = 0; i <= frames; i++) {
      const time = clip ? (clip.duration * i) / frames : 0;
      if (action) action.time = time, mixer.update(0);
      if (!ownFingers) for (const [bone, q] of Object.entries(rig.fingerQuaternions ?? {})) bones.get(bone)?.quaternion.set(...q);
      arms.scene.updateMatrixWorld(true);
      const world = parent.matrixWorld.clone().multiply(local);
      probes.forEach(({ probe }, k) => rows[k].samples.push({ time: Math.round(time * 1e3) / 1e3, ...probe.measure(world) }));
    }
    mixer.stopAllAction();
    const hands = rows.flatMap(({ side, samples }) => {
      const main = side === rig.side;
      const on = (c: HandContact) => c.palmMm <= 15 && c.tipsOn.length >= 2;
      const holding = samples.filter(on);
      // A free hand that only passes by is not holding, but it must not go through the weapon either.
      if (!main && !holding.length && samples.every((c) => c.deepestMm <= limitMm)) return [];
      const worst = samples.reduce((a, c) => (c.deepestMm > a.deepestMm ? c : a));
      const loosest = (main ? samples : holding.length ? holding : samples).reduce((a, c) => (c.tipsOn.length < a.tipsOn.length ? c : a));
      const problems = [
        ...(worst.deepestMm > limitMm ? [`${worst.deepestPart} ${worst.deepestMm} mm inside the weapon at ${worst.time} s`] : []),
        ...(main && loosest.tipsOn.length < tipsNeeded ? [`only ${loosest.tipsOn.length} fingertips on the weapon at ${loosest.time} s`] : []),
      ];
      return [{ side, role: main ? 'main' : 'other', heldShare: Math.round((holding.length / samples.length) * 100) / 100, worst, loosest, problems }];
    });
    return { clip: name ?? '(saved grip)', frames: frames + 1, ownFingers, ok: hands.every((h) => !h.problems.length), hands };
  });
  return { ok: clips.every((c) => c.ok), weaponOn: parent.name, limitMm, clips };
}

/**
 * Bakes edited weapon keys for a project's own arms: each job takes one source clip, the spec it was made with, the spec
 * to bake now and the weapon that clip holds.
 */
async function rekeyClips(params: Record<string, unknown>): Promise<unknown> {
  interface Job {
    clip: string;
    sourceSpec: string | MotionSpec;
    spec: string | MotionSpec;
    weaponRig: string | WeaponRigSpec;
    /** Another weapon to hold in the clip, and what to call the clip then. */
    refit?: string | WeaponRigSpec;
    as?: string;
    camera?: Partial<FpsCameraConfig>;
    wrist?: Partial<WristRange>;
    /** Turns the forearms of `spec` first, until no wrist stays strained. The report has the spec that came out. */
    ease?: boolean | { sides?: Side[]; keep?: number[] };
  }
  const jobs = params.jobs as Job[] | undefined;
  if (typeof params.clipsGlb !== 'string' || typeof params.out !== 'string' || !Array.isArray(jobs) || !jobs.length) {
    throw new Error('motion.rekey needs the source clips, an output path and at least one job');
  }
  const { abs, buffer } = readFileArrayBuffer(params.clipsGlb);
  const pack = await withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
  const ext = extractSkeletonFromGlbScene(pack.scene, pack.skeletons, pack.animations);
  if (!ext) throw new Error(`motion.rekey: ${abs} has no skeleton`);
  const files = new Map<string, unknown>();
  const read = <T,>(from: string | T): T => {
    if (typeof from !== 'string') return from;
    if (!files.has(from)) files.set(from, JSON.parse(fs.readFileSync(from, 'utf8')));
    return files.get(from) as T;
  };
  const rigs = new Map<string, SpecRig>();
  const done = jobs.map((job) => {
    const clip = pack.animations.find((c) => c.name === job.clip);
    if (!clip) throw new Error(`motion.rekey: ${path.basename(abs)} has no clip named ${job.clip}`);
    try {
      const sourceSpec = read<MotionSpec>(job.sourceSpec);
      const profile = sourceSpec.rig ?? 'parahuman-mpfb-123-v1';
      if (!rigs.has(profile)) rigs.set(profile, createSpecRig(loadControlProfile(profile)));
      const options = { root: pack.scene, skeleton: ext.skeleton, clip, spec: sourceSpec, rig: rigs.get(profile)!, weaponRig: read<WeaponRigSpec>(job.weaponRig), refit: job.refit ? read<WeaponRigSpec>(job.refit) : undefined, camera: job.camera, wrist: job.wrist };
      const asked = read<MotionSpec>(job.spec);
      const spec = job.ease ? new ArmsClip(options).easeWrists(asked, job.ease === true ? {} : job.ease) : asked;
      const made = rekeyArmsClip(options, spec);
      made.clip.name = made.report.clip = job.as ?? job.clip;
      const { fovDeg, aspect } = defaultFpsCameraConfig(job.camera);
      const wrists = made.report.changed ? checkWrists(pack.scene, ext.skeleton, made.clip, { camera: { fovDeg, aspect } }) : [];
      return { clip: made.clip, report: { ...made.report, wrists, ...(job.ease ? { easedSpec: spec } : {}) } };
    } catch (err) {
      throw new Error(`motion.rekey: ${job.clip}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  const out = path.resolve(params.out);
  const glb = await withSilentStdout(() => exportSkeletonOnlyClipsGlb(ext.skeleton, done.map(({ clip }) => ({ clip })), {
    rig: 'fp-view-68',
    referenceSkeleton: ext.skeleton,
    assetExtras: { ...(pack.asset?.extras as Record<string, unknown> | undefined) },
  }));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, Buffer.from(glb));
  return { ok: true, out, bytes: glb.byteLength, clips: done.map(({ report }) => report) };
}

/** Reports the wrists that stay bent further than a person would keep them, in finished clips. */
async function checkClipWrists(params: Record<string, unknown>): Promise<unknown> {
  if (typeof params.clipsGlb !== 'string') throw new Error('motion.wristCheck needs a GLB with clips');
  const { abs, buffer } = readFileArrayBuffer(params.clipsGlb);
  const pack = await withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
  const ext = extractSkeletonFromGlbScene(pack.scene, pack.skeletons, pack.animations);
  if (!ext) throw new Error(`motion.wristCheck: ${abs} has no skeleton`);
  const names = Array.isArray(params.clips) && params.clips.length ? (params.clips as string[]) : pack.animations.map((c) => c.name);
  if (!names.length) throw new Error(`motion.wristCheck: ${path.basename(abs)} has no clips`);
  // Only a rig that hangs from the eye says what the player sees.
  const fromEye = ext.skeleton.bones.some((b) => b.name === 'weapon_r');
  const camera = fromEye ? { fovDeg: typeof params.fovDeg === 'number' ? params.fovDeg : 75, aspect: typeof params.aspect === 'number' ? params.aspect : 16 / 9 } : undefined;
  const wrists = names.flatMap((name) => {
    const clip = pack.animations.find((c) => c.name === name);
    if (!clip) throw new Error(`motion.wristCheck: ${path.basename(abs)} has no clip named ${name}`);
    return checkWrists(pack.scene, ext.skeleton, clip, { camera });
  });
  if (!wrists.length) throw new Error(`motion.wristCheck: ${path.basename(abs)} has no UE5 hand joints (hand_r, middle_01_r, ...)`);
  return { ok: wrists.every((w) => w.verdict === 'easy' || w.verdict === 'passing'), clips: names.length, fovDeg: camera?.fovDeg, wrists };
}

export const MOTION_METHODS = new Set([
  'motion.describe',
  'motion.initFps',
  'motion.weaponInit',
  'motion.exportProp',
  'motion.convertRig',
  'motion.validate',
  'motion.bake',
  'motion.extract',
  'motion.compare',
  'motion.grip',
  'motion.gripCheck',
  'motion.rekey',
  'motion.wristCheck',
  'motion.hands',
  'motion.sequence',
  'motion.finish',
  'motion.merge',
  'motion.auditGlb',
  'motion.retarget',
  'motion.creatureDescribe',
  'motion.creatureValidate',
  'motion.creatureBake',
]);

export async function handleMotion(
  method: string,
  params: Record<string, unknown>,
  getHuman: (req: Record<string, unknown>) => Promise<HumanModel>,
): Promise<unknown> {
  // Motion work defaults to a light stick figure unless a surface is asked for.
  const humanReq = { ...params, surface: params.surface ?? 'stick', quality: params.quality ?? 'low' };

  if (method === 'motion.exportProp') {
    const VALID_PRESETS = ['sword', 'pistol', 'rifle', 'axe', 'dagger', 'hammer', 'tongs'] as const;
    const rawPreset = typeof params.preset === 'string' ? params.preset.trim().toLowerCase() : '';
    const outPath = typeof params.out === 'string' ? params.out.trim() : '';
    if (!rawPreset || !(VALID_PRESETS as readonly string[]).includes(rawPreset)) {
      throw new Error(
        `motion.exportProp: preset must be one of ${VALID_PRESETS.join(', ')} (got ${JSON.stringify(rawPreset)})`,
      );
    }
    if (!outPath) throw new Error('motion.exportProp requires params.out (.glb path)');
    const cfg = defaultFpsPropConfig(rawPreset as FpsPropPresetId);
    if (typeof params.lengthM === 'number' && Number.isFinite(params.lengthM) && params.lengthM > 0) {
      cfg.lengthM = params.lengthM;
    }
    const proxy = buildFpsWeaponProxy(cfg);
    proxy.updateMatrixWorld(true);
    const box = new Box3().setFromObject(proxy);
    const size = box.getSize(new Vector3());
    const r4 = (n: number) => Math.round(n * 10000) / 10000;
    const glb = await withSilentStdout(() => exportGLB(proxy));
    const outAbs = path.resolve(outPath);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, Buffer.from(glb));
    return {
      ok: true,
      preset: rawPreset,
      out: outAbs,
      bytes: glb.byteLength,
      lengthM: cfg.lengthM,
      sizeM: [r4(size.x), r4(size.y), r4(size.z)],
      minM: [r4(box.min.x), r4(box.min.y), r4(box.min.z)],
      maxM: [r4(box.max.x), r4(box.max.y), r4(box.max.z)],
    };
  }

  if (method === 'motion.convertRig') {
    const inGlb = typeof params.inGlb === 'string' ? params.inGlb.trim() : '';
    const outPath = typeof params.out === 'string' ? params.out.trim() : '';
    if (!inGlb) throw new Error('motion.convertRig requires params.inGlb');
    if (!outPath) throw new Error('motion.convertRig requires params.out');
    const rawRig = typeof params.rig === 'string' && params.rig.trim() ? params.rig.trim() : 'ue5-core-82';
    const normRig = normalizeBakeRigProfile(rawRig);
    if (!isCanonicalUe5Profile(normRig)) {
      throw new Error(`motion.convertRig: target --rig must be ue5-core-82, fp-view-68 or ue5-fps-72 (got "${rawRig}")`);
    }
    const { abs: inAbs, buffer } = readFileArrayBuffer(inGlb);
    const converted = convertGlbToUe5Core82(buffer, { profile: normRig, eyeAnchorM: readVec3(params.eyeAnchorM) });
    const outAbs = path.resolve(outPath);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, Buffer.from(converted.glb));
    return {
      ok: true,
      inGlb: inAbs,
      out: outAbs,
      bytes: converted.glb.byteLength,
      ...converted.report,
    };
  }

  if (method === 'motion.creatureDescribe') {
    const allBackends = describeCreatureClipGenerators();
    const filterBackend = typeof params.backend === 'string' ? params.backend.trim().toLowerCase() : '';
    const filterFamily = typeof params.family === 'string' ? params.family.trim().toLowerCase() : '';
    const backends = allBackends
      .filter((b) => (!filterBackend || b.id.toLowerCase() === filterBackend))
      .filter((b) => (!filterFamily || b.supportedFamilies.some((f) => f.toLowerCase() === filterFamily)))
      .map((b) => ({
        ...b,
        speciesPresets: filterFamily
          ? b.speciesPresets.filter((sp) => sp.family.toLowerCase() === filterFamily)
          : b.speciesPresets,
      }));
    return {
      schema: CREATURE_CLIP_SPEC_SCHEMA,
      backends,
    };
  }

  if (method === 'motion.creatureValidate' || method === 'motion.creatureBake') {
    // Build CreatureClipSpec from spec/specPath OR CLI shorthand flags
    let spec: CreatureClipSpec;
    let specPath: string | undefined;
    if (params.spec && typeof params.spec === 'object') {
      spec = params.spec as CreatureClipSpec;
      if (typeof params.specPath === 'string' && params.specPath) specPath = path.resolve(params.specPath);
    } else if (typeof params.specPath === 'string' && params.specPath.trim()) {
      specPath = path.resolve(params.specPath.trim());
      spec = JSON.parse(fs.readFileSync(specPath, 'utf8')) as CreatureClipSpec;
    } else {
      const species = typeof params.species === 'string' ? params.species.trim() : '';
      if (!species) {
        throw new Error(`${method}: pass a creature-clip-spec/1 file or --species`);
      }
      const allDesc = describeCreatureClipGenerators();
      let backend = typeof params.backend === 'string' ? params.backend.trim() : '';
      let family = typeof params.family === 'string' ? params.family.trim() : '';

      // Auto-infer backend & family from species preset if omitted
      if (!backend || !family) {
        for (const bd of allDesc) {
          if (backend && bd.id !== backend) continue;
          const hit = bd.speciesPresets.find((sp) => sp.id.toLowerCase() === species.toLowerCase());
          if (hit) {
            if (!backend) backend = bd.id;
            if (!family) family = hit.family;
            break;
          }
        }
      }
      if (!backend) backend = 'declarative-gait';
      if (!family) family = 'quad-v1';

      const rawClips = Array.isArray(params.clips) && params.clips.length > 0 ? params.clips : ['idle', 'walk'];
      const clips: CreatureClipEntrySpec[] = rawClips.map((c) => {
        if (typeof c === 'string') return { id: c.trim() };
        return c as CreatureClipEntrySpec;
      });
      const footStyleRaw = typeof params.footStyle === 'string' ? params.footStyle.trim().toLowerCase() : '';
      const footStyle: FootStyleId | undefined =
        footStyleRaw === 'digitigrade' ||
        footStyleRaw === 'unguligrade' ||
        footStyleRaw === 'plantigrade' ||
        footStyleRaw === 'graviportal'
          ? footStyleRaw
          : undefined;

      spec = {
        schema: CREATURE_CLIP_SPEC_SCHEMA,
        backend,
        family: family as CreatureFamilyId,
        species,
        footStyle,
        sizeScale: typeof params.sizeScale === 'number' && params.sizeScale > 0 ? params.sizeScale : undefined,
        fps: typeof params.fps === 'number' && params.fps > 0 ? params.fps : 30,
        seed: typeof params.seed === 'number' ? params.seed : 1,
        stripBreathingScale: typeof params.stripBreathingScale === 'boolean' ? params.stripBreathingScale : true,
        clips,
      };
    }

    // Apply explicit seed override only when provided (preserving spec.seed otherwise)
    if (typeof params.seed === 'number' && Number.isFinite(params.seed)) {
      spec = { ...spec, seed: params.seed };
    }

    // Optional external conformant reference rig GLB
    let target: CreatureRigTarget | undefined;
    let referenceRigAbs: string | undefined;
    let referenceGlbBuffer: ArrayBuffer | undefined;
    if (typeof params.referenceRig === 'string' && params.referenceRig.trim()) {
      const ref = readFileArrayBuffer(params.referenceRig.trim());
      referenceRigAbs = ref.abs;
      referenceGlbBuffer = ref.buffer;
      const refLoaded = await withSilentStdout(() => loadGlbAsset(ref.buffer, { skipTextures: true }));
      const refExt = extractSkeletonFromGlbScene(refLoaded.scene, refLoaded.skeletons, refLoaded.animations);
      if (!refExt) {
        throw new Error(`${method}: --reference-rig ${ref.abs} contains no skeleton`);
      }
      refLoaded.scene.updateMatrixWorld(true);
      target = { root: refLoaded.scene, skeleton: refExt.skeleton, footStyle: spec.footStyle };
    }

    const validation = validateCreatureClipSpec(spec, target);
    if (method === 'motion.creatureValidate') {
      return {
        ...validation,
        specPath,
        referenceRig: referenceRigAbs,
        spec,
      };
    }

    if (!validation.ok) {
      return {
        ok: false,
        errors: validation.errors,
        warnings: validation.warnings,
        specPath,
      };
    }

    const outPath = typeof params.out === 'string' ? params.out.trim() : '';
    if (!outPath) throw new Error('motion.creatureBake requires params.out (.glb path)');

    const outAbs = path.resolve(outPath);
    const defaultManifestPath = /\.glb$/i.test(outAbs)
      ? outAbs.replace(/\.glb$/i, '.manifest.json')
      : `${outAbs}.manifest.json`;
    const manifestOutRaw =
      typeof params.manifestOut === 'string' && params.manifestOut.trim()
        ? params.manifestOut.trim()
        : defaultManifestPath;
    const manifestAbs = path.resolve(manifestOutRaw);
    if (manifestAbs === outAbs) {
      throw new Error(
        `motion.creatureBake: manifest output path (${manifestAbs}) must differ from GLB output path (${outAbs})`,
      );
    }

    const fps = typeof params.fps === 'number' && params.fps > 0 ? params.fps : (spec.fps ?? 30);
    const stripBreathingScale =
      typeof params.stripBreathingScale === 'boolean'
        ? params.stripBreathingScale
        : (spec.stripBreathingScale ?? true);

    const baked = await withSilentStdout(async () =>
      generateCreatureClips(spec, target, { fps, stripBreathingScale }),
    );
    const glb = await withSilentStdout(() =>
      exportAuthoredCreatureClipsGlb(baked.targetRoot, baked.targetSkeleton, baked.clips, {
        family: baked.family,
        species: baked.species,
        backend: baked.backend,
        manifest: baked.manifest,
      }),
    );

    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, Buffer.from(glb));

    fs.mkdirSync(path.dirname(manifestAbs), { recursive: true });
    fs.writeFileSync(manifestAbs, JSON.stringify(baked.manifest, null, 2) + '\n', 'utf8');

    // Optional inline B1 audit per baked clip (passing each clip's exact loops/plantsFeet/speed)
    let clipAudits: Array<{
      clip: string;
      ok: boolean;
      errorCount: number;
      warnCount: number;
      slideMaxPctS?: number;
      penetrationMm?: number;
      stanceSweep?: string;
      ikBend?: string;
      issues: unknown[];
    }> | undefined;
    let allAuditOk = true;
    if (params.audit === true) {
      clipAudits = [];
      for (const c of baked.clips) {
        const rep = await withSilentStdout(() =>
          auditGlbAnimation(glb, {
            targetRig: baked.family,
            clipName: c.id,
            footStyle: baked.footStyle,
            loop: c.loops,
            plantsFeet: c.plantsFeet,
            clipSpeedMps: c.speed,
            fps,
            referenceGlbBuffer,
          }),
        );
        const cm = rep.clips[0]?.creature;
        if (!rep.ok) allAuditOk = false;
        clipAudits.push({
          clip: c.id,
          ok: rep.ok,
          errorCount: rep.issues.filter((i) => i.severity === 'error').length,
          warnCount: rep.issues.filter((i) => i.severity === 'warn').length,
          slideMaxPctS: cm?.footSlide?.evaluated ? cm.footSlide.slideMaxPctS : undefined,
          penetrationMm: cm?.penetration?.jointsMaxMm,
          stanceSweep: cm?.stanceSweep?.status,
          ikBend: cm?.ikBend?.status,
          issues: rep.issues,
        });
      }
    }

    const gen = getCreatureClipGenerator(baked.backend);
    return {
      ok: allAuditOk,
      backend: baked.backend,
      backendLabel: gen?.label,
      family: baked.family,
      species: baked.species,
      footStyle: baked.footStyle,
      out: outAbs,
      manifestOut: manifestAbs,
      referenceRig: referenceRigAbs,
      bytes: glb.byteLength,
      boneCount: baked.targetSkeleton.bones.length,
      support: {
        supportHeightMetres: baked.support.supportHeightMetres,
        meanLegLengthMetres: baked.support.meanLegLengthMetres,
        foreMetres: baked.support.foreMetres,
        hindMetres: baked.support.hindMetres,
        originZMidMetres: baked.support.originZMidMetres,
      },
      clips: baked.clips.map((c) => ({
        id: c.id,
        kind: c.kind,
        seconds: Math.round(c.seconds * 1000) / 1000,
        fps: c.fps,
        frameCount: c.frameCount,
        loops: c.loops,
        plantsFeet: c.plantsFeet,
        speed: c.speed,
        tracks: c.clip.tracks.length,
        breathingScaleStripped: c.breathingScaleStripped,
      })),
      manifest: baked.manifest,
      warnings: [...validation.warnings, ...baked.warnings],
      audits: clipAudits,
    };
  }

  if (method === 'motion.weaponInit') {
    const weaponGlbPath = typeof params.weaponGlb === 'string' ? params.weaponGlb.trim() : '';
    const propPresetRaw = typeof params.prop === 'string' ? params.prop.trim().toLowerCase() : '';
    if (!weaponGlbPath && (!propPresetRaw || propPresetRaw === 'none')) {
      throw new Error('motion.weaponInit requires weaponGlb or prop preset');
    }
    let propObj: Object3D;
    let weaponAbs: string | undefined;
    if (weaponGlbPath) {
      const { abs, buffer } = readFileArrayBuffer(weaponGlbPath);
      weaponAbs = abs;
      const loaded = await withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
      propObj = loaded.scene;
    } else {
      const cfg = defaultFpsPropConfig(propPresetRaw as FpsPropPresetId);
      propObj = buildFpsWeaponProxy(cfg);
    }

    const recipeRaw = typeof params.recipe === 'string' && params.recipe.trim() ? params.recipe.trim() : '';
    const recipeId: GripRecipeId = recipeRaw
      ? resolveGripRecipeId(recipeRaw, propPresetRaw || 'sword')
      : defaultGripRecipeForProp(propPresetRaw || (weaponAbs ? path.basename(weaponAbs) : 'sword'));
    const side: Side = typeof params.hand === 'string' && params.hand.trim().toUpperCase().startsWith('L') ? 'L' : 'R';
    const muzzleAxisLocal =
      params.muzzleAxis !== undefined
        ? (parseAxisShorthand(params.muzzleAxis as string | [number, number, number]) ?? undefined)
        : undefined;
    const handleAxisLocal =
      params.handleAxis !== undefined
        ? (parseAxisShorthand(params.handleAxis as string | [number, number, number]) ?? undefined)
        : undefined;

    const handle = detectWeaponHandle(propObj, {
      recipe: recipeId,
      muzzleAxisLocal,
      handleAxisLocal,
    });
    const aim = aimFrameFromHandle(handle, recipeId);
    const parts = buildWeaponPartsFromHandle(handle, recipeId);
    const movingParts = detectCandidateMovingParts(propObj, aim);
    const childNodes: string[] = [];
    propObj.traverse((o) => {
      if (o !== propObj && o.name) childNodes.push(o.name);
    });

    let metaDoc: WeaponMetadataSpec = {
      schema: WEAPON_RIG_SCHEMA,
      id: weaponAbs ? path.basename(weaponAbs, path.extname(weaponAbs)) : propPresetRaw || recipeId,
      weapon: weaponAbs ? path.basename(weaponAbs) : undefined,
      recipe: recipeId,
      side,
      aim,
      offHandSocket: handle.offHandLocal ? [...handle.offHandLocal] : undefined,
      offHandGrip: handle.offHandGrip,
      parts,
      ...(Object.keys(movingParts).length > 0 ? { movingParts } : {}),
      handle,
    };
    if (params.flipEdge === true) {
      metaDoc = flipWeaponCuttingEdge(metaDoc);
    }

    let outPath: string | undefined;
    if (typeof params.out === 'string' && params.out.trim()) {
      outPath = path.resolve(params.out.trim());
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(metaDoc, null, 2) + '\n', 'utf8');
    }

    return {
      ok: true,
      weaponGlb: weaponAbs,
      recipe: recipeId,
      out: outPath,
      detectedParts: Object.keys(metaDoc.parts ?? {}),
      detectedMovingParts: Object.keys(metaDoc.movingParts ?? {}),
      childNodes,
      weaponRig: metaDoc,
    };
  }

  if (method === 'motion.initFps') {
    const rawArch = typeof params.archetype === 'string' ? params.archetype.trim().toLowerCase() : 'all';
    const validArch: Array<FpsStarterArchetype | 'all'> = ['all', 'rifle', 'shotgun', 'pistol', 'melee'];
    const archetype = (validArch.includes(rawArch as FpsStarterArchetype | 'all') ? rawArch : 'all') as
      | FpsStarterArchetype
      | 'all';
    const sideRaw = typeof params.hand === 'string' ? params.hand.trim().toUpperCase() : 'R';
    const side: Side = sideRaw === 'L' || sideRaw === 'LEFT' ? 'L' : 'R';
    const fps = typeof params.fps === 'number' && params.fps > 0 ? params.fps : 30;
    const inlineAnchor = params.inlineAnchor === true;
    const overwrite = params.overwrite === true;
    const outDirRaw = typeof params.outDir === 'string' ? params.outDir.trim() : '';

    const pack = buildFpsStarterPack(archetype, { inlineAnchor, side, fps });
    if (!outDirRaw) {
      return {
        ok: true,
        archetype,
        anchors: Object.entries(FPS_STARTER_ANCHORS).map(([k, v]) => ({
          archetype: k,
          id: v.id,
          filename: `${v.id}.pose.json`,
        })),
        templates: FPS_STARTER_TEMPLATES,
      };
    }

    const outDirAbs = path.resolve(outDirRaw);
    fs.mkdirSync(outDirAbs, { recursive: true });
    const written: string[] = [];
    const skipped: string[] = [];

    if (!inlineAnchor) {
      for (const a of pack.anchors) {
        const dest = path.join(outDirAbs, a.filename);
        if (!overwrite && fs.existsSync(dest)) {
          skipped.push(a.filename);
          continue;
        }
        fs.writeFileSync(dest, JSON.stringify(a.pose, null, 2) + '\n', 'utf8');
        written.push(a.filename);
      }
    }
    for (const s of pack.specs) {
      const dest = path.join(outDirAbs, s.filename);
      if (!overwrite && fs.existsSync(dest)) {
        skipped.push(s.filename);
        continue;
      }
      fs.writeFileSync(dest, JSON.stringify(s.spec, null, 2) + '\n', 'utf8');
      written.push(s.filename);
    }

    return {
      ok: true,
      archetype,
      outDir: outDirAbs,
      written,
      skipped,
      templates: pack.specs.map((s) => s.id),
    };
  }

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
      gripPresets: Object.values(HAND_GRIP_PRESETS),
      gripRecipes: Object.values(GRIP_RECIPES).map((r) => ({
        id: r.id,
        label: r.label,
        kind: r.kind,
        stopRule: r.stopRule,
        description: r.description,
      })),
    };
  }

  if (method === 'motion.grip') {
    const sideRaw = typeof params.hand === 'string' ? params.hand.trim().toUpperCase() : 'R';
    const side: Side = sideRaw === 'L' || sideRaw === 'LEFT' ? 'L' : 'R';
    const targetHandPattern =
      side === 'L' ? /^(hand_l|mixamorig:?LeftHand|left_hand|LeftHand)$/i : /^(hand_r|mixamorig:?RightHand|right_hand|RightHand)$/i;

    // Support solving directly against an exported Parahuman/custom rigged GLB (`--rig-glb`),
    // OR against a custom `parahuman.json` character recipe (`--recipe-json`), OR default preset.
    let targetRoot: Object3D;
    let targetSkeleton: import('three').Skeleton;
    let rig: ControlRig | null = null;
    let human: HumanModel | null = null;
    let rigGlbAbs: string | undefined;
    let recipeJsonAbs: string | undefined;

    const rigGlbPath = typeof params.rigGlb === 'string' ? params.rigGlb.trim() : '';
    if (rigGlbPath) {
      const { abs, buffer } = readFileArrayBuffer(rigGlbPath);
      rigGlbAbs = abs;
      const loadedRig = await withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
      const matchingSkel =
        loadedRig.skeletons.find((sk) => sk.bones.some((b) => targetHandPattern.test(b.name))) ??
        loadedRig.skeletons[0];
      if (!matchingSkel) {
        throw new Error(`motion.grip: --rig-glb ${abs} contains no humanoid hand skeleton`);
      }
      loadedRig.scene.updateMatrixWorld(true);
      targetRoot = loadedRig.scene;
      targetSkeleton = matchingSkel;
    } else {
      let humanBuildReq: Record<string, unknown> = {
        ...params,
        surface: params.surface ?? 'styled',
        quality: params.quality ?? 'medium',
      };
      // Parse optional `--recipe-json <parahuman.json>` (preserving body/head/gender/preset while stripping
      // heavy clothing drape so grip solving stays fast and matches the character's exact hand anatomy).
      let charRecipe: Record<string, unknown> | null = null;
      if (typeof params.recipeJson === 'string' && params.recipeJson.trim()) {
        recipeJsonAbs = path.resolve(params.recipeJson.trim());
        charRecipe = JSON.parse(fs.readFileSync(recipeJsonAbs, 'utf8')) as Record<string, unknown>;
      } else if (params.characterRecipe && typeof params.characterRecipe === 'object') {
        charRecipe = params.characterRecipe as Record<string, unknown>;
      }
      if (charRecipe) {
        const extractedParams: Record<string, unknown> = {};
        if (charRecipe.params && typeof charRecipe.params === 'object') {
          Object.assign(extractedParams, charRecipe.params as Record<string, unknown>);
        }
        // Also accept flat `body.*` / `head.*` keys at root of recipe JSON
        for (const [k, v] of Object.entries(charRecipe)) {
          if (k.startsWith('body.') || k.startsWith('head.')) extractedParams[k] = v;
        }
        // Strip heavy draped clothing unless explicitly requested so grip solves run fast on bare hand skin
        if (params.keepOutfit !== true) {
          extractedParams['outfit.top'] = 'none';
          extractedParams['outfit.bottom'] = 'none';
          extractedParams['outfit.cloak'] = 'none';
          extractedParams['outfit.waistcoat'] = 'none';
          extractedParams['outfit.armor'] = 'none';
          extractedParams['outfit.shoes'] = 'none';
          extractedParams['outfit.belt'] = 'none';
          extractedParams['outfit.hat'] = 'none';
          extractedParams['outfit.neck'] = 'none';
          extractedParams['outfit.pack'] = 'none';
        }
        const mergedParams =
          params.params && typeof params.params === 'object'
            ? { ...extractedParams, ...(params.params as Record<string, unknown>) }
            : extractedParams;
        humanBuildReq = {
          ...humanBuildReq,
          preset:
            (typeof params.preset === 'string' && params.preset.trim() ? params.preset : undefined) ??
            (typeof charRecipe.preset === 'string' && charRecipe.preset.trim() ? charRecipe.preset : undefined),
          gender:
            (typeof params.gender === 'string' && params.gender.trim() ? params.gender : undefined) ??
            (typeof charRecipe.gender === 'string' && charRecipe.gender.trim() ? charRecipe.gender : undefined),
          params: mergedParams,
        };
      }
      humanBuildReq.newCharacter = !charRecipe;
      if (charRecipe?.gnmFit) humanBuildReq.gnmFit = charRecipe.gnmFit;
      if (recipeJsonAbs) humanBuildReq.assetDir = path.dirname(recipeJsonAbs);
      human = await getHuman(humanBuildReq);
      rig = rigFor(human);
      rig.reset();
      human.root.updateMatrixWorld(true);
      const reqGripRig = normalizeBakeRigProfile(typeof params.rig === 'string' ? params.rig : undefined);
      if (isCanonicalUe5Profile(reqGripRig)) {
        // Hand-local results are the same on every UE5 profile, and the grip solver expects a standing body.
        const converted = convertCharacterSceneToUe5Core82(human.root, { profile: reqGripRig === 'fp-view-68' ? 'ue5-core-82' : reqGripRig });
        targetRoot = converted.root;
        targetSkeleton = converted.skeleton;
      } else {
        targetRoot = human.root;
        targetSkeleton = human.skeleton.skeleton;
      }
    }

    const propPresetRaw = typeof params.prop === 'string' ? params.prop.trim().toLowerCase() : '';
    const weaponGlbPath = typeof params.weaponGlb === 'string' ? params.weaponGlb.trim() : '';

    let propObj: Object3D | null = null;
    let weaponAbs: string | undefined;
    if (weaponGlbPath) {
      const { abs, buffer } = readFileArrayBuffer(weaponGlbPath);
      weaponAbs = abs;
      const loaded = await withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
      propObj = loaded.scene;
    } else if (propPresetRaw && propPresetRaw !== 'none') {
      const cfg = defaultFpsPropConfig(propPresetRaw as FpsPropPresetId);
      cfg.hand = side;
      if (typeof params.lengthM === 'number' && params.lengthM > 0.1) cfg.lengthM = params.lengthM;
      propObj = buildFpsWeaponProxy(cfg);
    }

    const authoredMeta = params.weaponRig ? parseWeaponPartsDocument(params.weaponRig, side) : null;
    const recipeRaw = typeof params.recipe === 'string' && params.recipe.trim() ? params.recipe.trim() : '';
    const recipeId: GripRecipeId = recipeRaw
      ? resolveGripRecipeId(recipeRaw, propObj ? propPresetRaw || 'sword' : undefined)
      : authoredMeta?.recipe
        ? authoredMeta.recipe
        : propObj
          ? defaultGripRecipeForProp(propPresetRaw || 'sword')
          : 'fist';

    let pickPointLocal: [number, number, number] | undefined;
    if (Array.isArray(params.pick) && params.pick.length === 3 && params.pick.every((v) => typeof v === 'number')) {
      pickPointLocal = [params.pick[0], params.pick[1], params.pick[2]];
    }

    let handleAxisLocal: [number, number, number] | undefined;
    if (params.handleAxis !== undefined) {
      const parsedAxis = parseAxisShorthand(params.handleAxis as string | [number, number, number]);
      if (parsedAxis) handleAxisLocal = parsedAxis;
    }

    let muzzleAxisLocal: [number, number, number] | undefined;
    if (params.muzzleAxis !== undefined) {
      const parsedMuzzle = parseAxisShorthand(params.muzzleAxis as string | [number, number, number]);
      if (parsedMuzzle) muzzleAxisLocal = parsedMuzzle;
    }

    const stopRaw = typeof params.stop === 'string' ? params.stop.trim().toLowerCase() : '';
    const stopRule: GripStopRule | undefined =
      stopRaw === 'guard' || stopRaw === 'butt' || stopRaw === 'mid' || stopRaw === 'trigger'
        ? stopRaw
        : undefined;

    const wr = params.weaponRig as WeaponRigSpec | undefined;
    // Hints say where to start, and the surface fit takes it from there. A nudge says where the wrist must be.
    const nudged = Boolean(params.rollDeg || params.pitchDeg || params.slideM || params.depthM);
    const manualSeat = nudged || pickPointLocal || handleAxisLocal || muzzleAxisLocal || params.flip || params.flipEdge || stopRule;
    const useSeed = !manualSeat && wr?.side === side && wr.recipe === recipeId && params.surfaceFit !== false;
    const baseRollDeg = typeof params.rollDeg === 'number' ? params.rollDeg : 0;
    const handAxes = hasUe5HandAxes(targetSkeleton, side) ? 'ue5' : undefined;
    const solved = solveContactDrivenGrip(targetRoot, targetSkeleton, side, propObj, {
      recipe: recipeId,
      autoSeat: params.autoSeat !== false,
      seedMount: useSeed ? wr?.palmFrame : undefined,
      handle: useSeed && !wr?.parts?.primaryGrip ? wr?.handle : undefined,
      refineSurface: params.surfaceFit !== false,
      lockWrist: Boolean(params.depthM || params.pitchDeg),
      pickPointLocal,
      handleAxisLocal,
      muzzleAxisLocal,
      weaponParts: authoredMeta?.parts,
      triggerPart: authoredMeta?.movingParts?.trigger,
      weaponScale:
        typeof params.weaponScale === 'number'
          ? params.weaponScale
          : socketScale((params.weaponRig as WeaponMetadataSpec | undefined)?.socket),
      seat: {
        flip: params.flip === true,
        rollDeg: baseRollDeg + (params.flipEdge === true ? 180 : 0),
        pitchDeg: typeof params.pitchDeg === 'number' ? params.pitchDeg : 0,
        slideM: typeof params.slideM === 'number' ? params.slideM : 0,
        depthBiasM: typeof params.depthM === 'number' ? params.depthM : 0,
        stopRule,
      },
      applyToSkeleton: true,
    });
    if (handAxes) solved.gripJson.handAxes = handAxes;

    const autoMoving = propObj
      ? detectCandidateMovingParts(
          propObj,
          solved.handle ? aimFrameFromHandle(solved.handle, recipeId) : undefined,
        )
      : {};
    const mergedMoving = { ...autoMoving, ...(authoredMeta?.movingParts ?? {}) };
    let weaponRig = buildWeaponRigFromGrip(solved.gripJson, {
      id: weaponAbs ? path.basename(weaponAbs, path.extname(weaponAbs)) : propPresetRaw || recipeId,
      weapon: weaponAbs ? path.basename(weaponAbs) : undefined,
      muzzleAxisOverride: muzzleAxisLocal,
      parts: authoredMeta?.parts,
      movingParts: Object.keys(mergedMoving).length > 0 ? mergedMoving : undefined,
      sightLine: authoredMeta?.sightLine,
    });
    // For procedural hammer proxy, stamp exact striking-face center & normal (+Z) unless explicitly authored
    if (propPresetRaw === 'hammer' && !authoredMeta?.parts?.cuttingEdge && weaponRig.parts) {
      const s = typeof params.length === 'number' && params.length > 0 ? params.length / 0.38 : 1.0;
      weaponRig.parts.cuttingEdge = {
        point: [0, Math.round(0.30 * s * 10000) / 10000, Math.round(0.070 * s * 10000) / 10000],
        start: [0, Math.round(0.276 * s * 10000) / 10000, Math.round(0.070 * s * 10000) / 10000],
        end: [0, Math.round(0.324 * s * 10000) / 10000, Math.round(0.070 * s * 10000) / 10000],
        dir: [0, 0, 1],
        planeNormal: [1, 0, 0],
        kind: 'blunt',
      };
    }

    let gripOut: string | undefined;
    if (typeof params.outGrip === 'string' && params.outGrip.trim()) {
      gripOut = path.resolve(params.outGrip.trim());
      fs.mkdirSync(path.dirname(gripOut), { recursive: true });
      fs.writeFileSync(gripOut, JSON.stringify(solved.gripJson, null, 2) + '\n', 'utf8');
    }

    let weaponRigOut: string | undefined;
    if (typeof params.outWeaponRig === 'string' && params.outWeaponRig.trim()) {
      weaponRigOut = path.resolve(params.outWeaponRig.trim());
      fs.mkdirSync(path.dirname(weaponRigOut), { recursive: true });
      fs.writeFileSync(weaponRigOut, JSON.stringify(weaponRig, null, 2) + '\n', 'utf8');
    }

    let specOut: string | undefined;
    let outSpec: MotionSpec | undefined;
    if (typeof params.outSpec === 'string' && params.outSpec.trim()) {
      let baseSpec: MotionSpec;
      if (params.spec || params.specPath) {
        baseSpec = structuredClone(readSpec(params).spec);
      } else {
        baseSpec = {
          schema: MOTION_SPEC_SCHEMA,
          rig: rig ? rig.profile.id : 'parahuman-mpfb-123-v1',
          id: `grip-${recipeId}-${side.toLowerCase()}`,
          name: `Grip ${GRIP_RECIPES[recipeId].label} (${side})`,
          fps: 30,
          duration: 0.2,
          stance: 'relaxed',
          layers: [],
        };
      }
      baseSpec.handGrips = { ...(baseSpec.handGrips ?? {}), [side]: solved.handPose };
      outSpec = baseSpec;
      specOut = path.resolve(params.outSpec.trim());
      fs.mkdirSync(path.dirname(specOut), { recursive: true });
      fs.writeFileSync(specOut, JSON.stringify(baseSpec, null, 2) + '\n', 'utf8');
    }

    let glbOut: string | undefined;
    if (typeof params.outGlb === 'string' && params.outGlb.trim()) {
      const rigProfile: MotionBakeRigProfile = normalizeBakeRigProfile(
        typeof params.rig === 'string' ? params.rig : 'mpfb-57-fps',
      );
      const gripClip = buildGripAnimationClip(solved.handPose, 'grip');
      if (rig && human) {
        rig.reset();
        human.root.updateMatrixWorld(true);
      }
      const glb = await exportSkeletonOnlyClipsGlb(
        targetSkeleton,
        [{ clip: gripClip, extras: { grip: solved.gripJson } }],
        { rig: rigProfile, assetExtras: { grip: solved.gripJson } },
      );
      glbOut = path.resolve(params.outGlb.trim());
      fs.mkdirSync(path.dirname(glbOut), { recursive: true });
      fs.writeFileSync(glbOut, Buffer.from(glb));
    }

    rig?.reset();
    return {
      ok: solved.missedFingers.length === 0,
      side,
      recipe: recipeId,
      weaponGlb: weaponAbs,
      rigGlb: rigGlbAbs,
      recipeJson: recipeJsonAbs,
      prop: propPresetRaw || undefined,
      score: solved.score,
      touchingCount: solved.touchingCount,
      maxPenetrationMm: solved.maxPenetrationMm,
      palmGapMm: solved.gripJson.fit.palmGapMm,
      handMetrics: solved.gripJson.handMetrics,
      missedFingers: solved.missedFingers,
      warnings: solved.gripJson.fit.warnings ?? [],
      repairsTried: solved.repairsTried,
      fingers: solved.fingers,
      handle: solved.handle,
      gripJson: solved.gripJson,
      weaponRig,
      outGrip: gripOut,
      outWeaponRig: weaponRigOut,
      outSpec: specOut,
      outGlb: glbOut,
      spec: outSpec,
    };
  }

  if (method === 'motion.gripCheck') return checkGrip(params);
  if (method === 'motion.rekey') return rekeyClips(params);
  if (method === 'motion.wristCheck') return checkClipWrists(params);

  if (method === 'motion.auditGlb') {
    const glbPath = typeof params.glbPath === 'string' ? params.glbPath.trim() : '';
    if (!glbPath) throw new Error('motion.auditGlb requires params.glbPath');
    const { abs, buffer } = readFileArrayBuffer(glbPath);
    let referenceGlbBuffer: ArrayBuffer | undefined;
    let referenceRigAbs: string | undefined;
    if (typeof params.referenceRig === 'string' && params.referenceRig.trim()) {
      const ref = readFileArrayBuffer(params.referenceRig.trim());
      referenceRigAbs = ref.abs;
      referenceGlbBuffer = ref.buffer;
    }
    const footStyleRaw = typeof params.footStyle === 'string' ? params.footStyle.trim().toLowerCase() : '';
    const footStyle: FootStyleId | undefined =
      footStyleRaw === 'digitigrade' ||
      footStyleRaw === 'unguligrade' ||
      footStyleRaw === 'plantigrade' ||
      footStyleRaw === 'graviportal'
        ? footStyleRaw
        : undefined;
    const plantsFeet = typeof params.plantsFeet === 'boolean' ? params.plantsFeet : undefined;
    const clipSpeedMps =
      typeof params.clipSpeedMps === 'number' && Number.isFinite(params.clipSpeedMps) && params.clipSpeedMps > 0
        ? params.clipSpeedMps
        : undefined;
    const impactTimesSec = Array.isArray(params.impactTimesSec)
      ? params.impactTimesSec.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
      : undefined;
    const strictHumanoid = params.strictHumanoid === true;
    const poseKindRaw = typeof params.poseKind === 'string' ? params.poseKind.trim().toLowerCase() : '';
    const poseKind: AuditPoseKind | undefined =
      poseKindRaw === 'standing' || poseKindRaw === 'kneel' || poseKindRaw === 'prone'
        ? poseKindRaw
        : undefined;
    const floorClipExempt = params.floorClipExempt === true;
    let stationSpec: StationSpec | null = null;
    if (typeof params.stationPath === 'string' && params.stationPath.trim()) {
      const stRaw = params.stationPath.trim();
      const builtin = BUILTIN_STATION_SPECS[stRaw.toLowerCase()];
      if (builtin) {
        stationSpec = builtin;
      } else {
        const stAbs = path.resolve(stRaw);
        stationSpec = JSON.parse(fs.readFileSync(stAbs, 'utf8')) as StationSpec;
      }
    }
    const propTarget =
      Array.isArray(params.propTarget) &&
      params.propTarget.length === 3 &&
      params.propTarget.every((v) => typeof v === 'number' && Number.isFinite(v))
        ? ([params.propTarget[0], params.propTarget[1], params.propTarget[2]] as [number, number, number])
        : undefined;
    const mountedProps: MountedPropAuditSpec[] = [];
    const loadPropRig = (rawPath: unknown, forcedSide?: 'L' | 'R') => {
      if (typeof rawPath !== 'string' || !rawPath.trim()) return;
      for (const piece of rawPath.split(',').map((s) => s.trim()).filter(Boolean)) {
        const absRig = path.resolve(piece);
        const doc = JSON.parse(fs.readFileSync(absRig, 'utf8')) as WeaponRigSpec | WeaponMetadataSpec;
        mountedProps.push({
          weaponRig: doc,
          ...(forcedSide ? { side: forcedSide } : {}),
          ...(propTarget ? { targetPoint: propTarget } : {}),
        });
      }
    };
    loadPropRig(params.weaponRigPath);
    loadPropRig(params.weaponRigLPath, 'L');
    const report = await withSilentStdout(() =>
      auditGlbAnimation(buffer, {
        targetRig: typeof params.targetRig === 'string' && params.targetRig.trim() ? params.targetRig.trim() : 'mixamo-22',
        clipName: typeof params.clip === 'string' && params.clip.trim() ? params.clip.trim() : undefined,
        loop: params.loop === true,
        fps: typeof params.fps === 'number' && params.fps > 0 ? params.fps : 30,
        referenceGlbBuffer,
        footStyle,
        plantsFeet,
        clipSpeedMps,
        impactTimesSec,
        strictHumanoid,
        poseKind,
        floorClipExempt,
        ...(mountedProps.length > 0 ? { props: mountedProps } : {}),
        ...(stationSpec ? { station: stationSpec } : {}),
      }),
    );
    return {
      ...report,
      glbPath: abs,
      referenceRig: referenceRigAbs,
    };
  }

  if (method === 'motion.sequence') {
    return withSilentStdout(() => bakeMotionSequence(params));
  }
  if (method === 'motion.hands') {
    return withSilentStdout(() => bakeHandOverlay(params));
  }

  if (method === 'motion.finish') {
    return withSilentStdout(() => runMotionFinishRpc(params));
  }

  if (method === 'motion.merge') {
    return withSilentStdout(() => runMotionMergeRpc(params));
  }

  if (method === 'motion.retarget') {
    const inGlb = typeof params.inGlb === 'string' ? params.inGlb.trim() : '';
    const outPath = typeof params.out === 'string' ? params.out.trim() : '';
    if (!inGlb) throw new Error('motion.retarget requires params.inGlb');
    if (!outPath) throw new Error('motion.retarget requires params.out');

    const inAbs = path.resolve(inGlb);
    const inLower = inAbs.toLowerCase();
    let loadedScene: Object3D;
    let extractedSkeleton: Skeleton;
    let loadedAnimations: AnimationClip[];
    let streamFootContacts: { left: FootContactInterval[]; right: FootContactInterval[] } | undefined;
    let sourceFormat: 'glb' | 'bvh' | 'soma-motion/1' = 'glb';

    if (inLower.endsWith('.bvh')) {
      sourceFormat = 'bvh';
      const bvhText = fs.readFileSync(inAbs, 'utf8');
      const parsed = parseBvhToClip(bvhText, {
        clipName:
          typeof params.clip === 'string' && params.clip.trim()
            ? params.clip.trim()
            : path.basename(inAbs, path.extname(inAbs)),
      });
      loadedScene = parsed.root;
      extractedSkeleton = parsed.skeleton;
      loadedAnimations = [parsed.clip];
    } else if (inLower.endsWith('.json')) {
      sourceFormat = 'soma-motion/1';
      const rawJson = JSON.parse(fs.readFileSync(inAbs, 'utf8'));
      const val = validateSomaMotionDocument(rawJson);
      if (!val.ok || !val.doc) {
        throw new Error(`motion.retarget: invalid soma-motion/1 JSON ${inAbs}: ${val.errors.join('; ')}`);
      }
      const conv = somaMotionToSkeletonClip(val.doc);
      loadedScene = conv.root;
      extractedSkeleton = conv.skeleton;
      loadedAnimations = [conv.clip];
      streamFootContacts = conv.footContacts;
    } else {
      const { buffer } = readFileArrayBuffer(inAbs);
      const loaded = await withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
      const extracted = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
      if (!extracted) {
        throw new Error(`motion.retarget: ${inAbs} contains no skeleton or animated bone hierarchy`);
      }
      if (loaded.animations.length === 0) {
        throw new Error(`motion.retarget: ${inAbs} contains no animation clips`);
      }
      loadedScene = loaded.scene;
      extractedSkeleton = extracted.skeleton;
      loadedAnimations = loaded.animations;
    }
    const loaded = { scene: loadedScene, animations: loadedAnimations };
    const extracted = { skeleton: extractedSkeleton };

    const rawRigParam =
      (typeof params.targetRig === 'string' && params.targetRig.trim() ? params.targetRig.trim() : '') ||
      (typeof params.rig === 'string' && params.rig.trim() ? params.rig.trim() : '') ||
      'mixamo-22';
    const fps = typeof params.fps === 'number' && params.fps > 0 ? params.fps : 30;

    // Select clips: explicit --clips list, single --clip name, --all-clips, or first clip
    let chosen = loaded.animations;
    if (Array.isArray(params.clips) && params.clips.length > 0) {
      const want = new Set(params.clips.map((c) => String(c).trim().toLowerCase()).filter(Boolean));
      chosen = loaded.animations.filter((c) => want.has(c.name.toLowerCase()));
      if (chosen.length === 0) {
        throw new Error(
          `motion.retarget: none of --clips matched in ${inAbs} (available: ${loaded.animations.map((c) => c.name).join(', ')})`,
        );
      }
    } else if (typeof params.clip === 'string' && params.clip.trim()) {
      const targetName = params.clip.trim().toLowerCase();
      chosen = loaded.animations.filter((c) => c.name.toLowerCase() === targetName);
      if (chosen.length === 0) {
        throw new Error(
          `motion.retarget: clip "${params.clip}" not found in ${inAbs} (available: ${loaded.animations.map((c) => c.name).join(', ')})`,
        );
      }
    } else if (params.allClips !== true && loaded.animations.length > 1) {
      chosen = [loaded.animations[0]];
    }

    let referenceRoot: Object3D | undefined;
    let referenceSkeleton: import('three').Skeleton | undefined;
    let referenceGlbBuffer: ArrayBuffer | undefined;
    let referenceExtras: unknown;
    if (typeof params.referenceRig === 'string' && params.referenceRig.trim()) {
      const ref = readFileArrayBuffer(params.referenceRig.trim());
      referenceGlbBuffer = ref.buffer;
      const refLoaded = await withSilentStdout(() => loadGlbAsset(ref.buffer, { skipTextures: true }));
      const refExt = extractSkeletonFromGlbScene(refLoaded.scene, refLoaded.skeletons, refLoaded.animations);
      if (refExt) {
        referenceSkeleton = refExt.skeleton;
        referenceRoot = refLoaded.scene;
        referenceExtras = refLoaded.asset?.extras;
      }
    }

    if (isCreatureRigProfile(rawRigParam)) {
      const footStyleRaw = typeof params.footStyle === 'string' ? params.footStyle.trim().toLowerCase() : '';
      const footStyle: FootStyleId | undefined =
        footStyleRaw === 'digitigrade' ||
        footStyleRaw === 'unguligrade' ||
        footStyleRaw === 'plantigrade' ||
        footStyleRaw === 'graviportal'
          ? footStyleRaw
          : undefined;
      const sourceConvention =
        typeof params.sourceConvention === 'string' && params.sourceConvention.trim()
          ? params.sourceConvention.trim()
          : undefined;
      const replantFeet = params.replantFeet === false ? false : true;
      const plantsFeet = typeof params.plantsFeet === 'boolean' ? params.plantsFeet : undefined;
      const loopOpt = typeof params.loop === 'boolean' ? params.loop : undefined;
      const clipSpeedMps =
        typeof params.clipSpeedMps === 'number' && Number.isFinite(params.clipSpeedMps) && params.clipSpeedMps > 0
          ? params.clipSpeedMps
          : undefined;

      const exported = await withSilentStdout(() =>
        exportCreatureClipsGlb(
          extracted.skeleton,
          chosen.map((clip) => ({ clip })),
          {
            rig: rawRigParam,
            fps,
            referenceSkeleton,
            sourceConvention,
            footStyle,
            replantFeet,
            plantsFeet,
            loop: loopOpt,
            clipSpeedMps,
            assetExtras: { sourceGlb: path.basename(inAbs) },
          },
        ),
      );

      const outAbs = path.resolve(outPath);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, Buffer.from(exported.glb));

      const audit = await withSilentStdout(() =>
        auditGlbAnimation(exported.glb, {
          targetRig: exported.rigProfile,
          fps,
          referenceGlbBuffer,
          footStyle: exported.footStyle,
          plantsFeet,
          loop: loopOpt === true,
          clipSpeedMps,
        }),
      );

      return {
        ok: audit.ok,
        inGlb: inAbs,
        out: outAbs,
        rig: exported.rigProfile,
        bytes: exported.glb.byteLength,
        clips: chosen.map((c) => ({ name: c.name, duration: Math.round(c.duration * 1000) / 1000 })),
        availableClips: loaded.animations.map((c) => c.name),
        retarget: {
          sourceConvention: exported.sourceConvention,
          footStyle: exported.footStyle,
          boneCount: exported.boneCount,
          clips: exported.clips.map((rc) => ({
            name: rc.clip.name,
            mappedBoneCount: rc.mappedBoneCount,
            unmappedSourceBones: rc.unmappedSourceBones,
            chainResamplings: rc.chainResamplings,
            footSlideBefore: rc.footSlideBefore,
            footSlideAfter: rc.footSlideAfter,
            replanted: rc.replanted,
          })),
        },
        audit,
      };
    }

    const rigProfile: MotionBakeRigProfile = normalizeBakeRigProfile(rawRigParam);
    if (params.firstPerson === true) {
      if (!referenceSkeleton) throw new Error('motion.retarget --first-person needs --reference-rig: the arms that will play the clips');
      const point = (value: unknown, label: string): [number, number, number] | undefined => {
        if (value === undefined) return undefined;
        if (!Array.isArray(value) || value.length !== 3 || !value.every((v) => typeof v === 'number' && Number.isFinite(v))) {
          throw new Error(`motion.retarget: ${label} must be x,y,z`);
        }
        return value as [number, number, number];
      };
      const onFirstPersonRig = referenceSkeleton.bones.some((b) => b.name === 'weapon_r');
      if (onFirstPersonRig && rigProfile !== 'fp-view-68') throw new Error('motion.retarget: these arms are on the first-person rig; add --rig fp-view-68');
      // The first-person rig is already measured from the camera.
      const targetEye = onFirstPersonRig ? ([0, 0, 0] as [number, number, number]) : point(params.targetEye, '--target-eye');
      if (!targetEye) throw new Error("motion.retarget --first-person needs --target-eye: the camera in the arms' rest pose");
      let weapon: FirstPersonRetargetOptions['weapon'];
      let fittedRig: WeaponRigSpec | undefined;
      let fittedPath: string | undefined;
      if (referenceRoot && typeof params.weaponGlb === 'string') {
        const rigPath = String(params.weaponRigPath);
        const rig = JSON.parse(fs.readFileSync(rigPath, 'utf8')) as WeaponRigSpec;
        // Without a source socket there is no camera-space path to preserve.
        if (!rig.socket) throw new Error('The source weapon rig needs a socket. Run motion grip on the source arms first.');
        const {buffer} = readFileArrayBuffer(params.weaponGlb);
        const prop = await withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
        const refName = String(params.gripReference ?? '');
        const referenceClip = refName ? loaded.animations.find(c => c.name === refName) : undefined;
        if (refName && !referenceClip) throw new Error('Cannot measure grip motion from missing clip ' + refName);
        if (rig.parts?.offHand && !rig.parts.offHand.normal && referenceClip) {
          // The clip already shows which side of the handle the other palm is on, and which way up that hand is.
          const palm = supportPalmFromClip(loaded.scene, extracted.skeleton, referenceClip, rig.socket, rig.side);
          const axis = new Vector3(...(rig.parts.offHand.axis ?? rig.aim?.axis ?? [0, 0, -1]));
          if (axis.dot(new Vector3(...palm.up)) < 0) axis.negate();
          rig.parts.offHand = { ...rig.parts.offHand, normal: palm.normal, axis: axis.toArray() };
        }
        const solved = solveContactDrivenGrip(referenceRoot, referenceSkeleton, rig.side, prop.scene, {
          recipe: rig.recipe, weaponScale: socketScale(rig.socket), weaponParts: rig.parts,
          triggerPart: rig.movingParts?.trigger,
          seedMount: rig.palmFrame, handle: rig.parts?.primaryGrip ? undefined : rig.handle,
          refineSurface: true, applyToSkeleton: false,
        });
        const grip = solved.gripJson;
        weapon = { sourceSocket: rig.socket, grip, referenceClip };
        if (params.supportRelease) {
          const release = params.supportRelease as { clip: string; start: number; end: number };
          const clip = chosen.find(c => c.name === release.clip);
          const forend = parseSocketDocument(rig)?.offHandGrip;
          // Avoid delivering a locked reload or cutting the return to contact off mid-motion.
          if (!grip.support || !forend) throw new Error('Support release needs a fitted hand and an authored parts.offHand.');
          if (!clip || release.end > clip.duration + 1e-5) {
            throw new Error('Support release must fit inside a selected clip. Check the name and end time.');
          }
          weapon.supportRelease = { ...release, forend };
        }
        const trigger = rig.movingParts?.trigger;
        const fire = prop.animations.find(c => /^fire$/i.test(c.name));
        const track = fire?.tracks.find(t => t.name === trigger?.node + '.quaternion');
        const rest = trigger && prop.scene.getObjectByName(trigger.node)?.quaternion.clone();
        if (track && trigger && rest && grip.squeeze) {
          const interpolant = (track as typeof track & { createInterpolant(): Interpolant }).createInterpolant();
          const span = Math.abs((trigger.range?.[1] ?? 45) - (trigger.range?.[0] ?? 0)) * Math.PI / 180;
          weapon.triggerPhase = (name, time) => {
            if (!span || !/(?:^|[_ .-])(?:fire|shoot)(?:$|[@_ .-])/i.test(name)) return;
            const turn = new Quaternion().fromArray(interpolant.evaluate(time)).normalize();
            return Math.min(1, turn.angleTo(rest) / span);
          };
        }
        fittedRig = { ...rig, handAxes: hasUe5HandAxes(referenceSkeleton, rig.side) ? 'ue5' : undefined, handBone: grip.handBone, socket: grip.handLocal, palmFrame: grip.palmFrame,
          fingerQuaternions: grip.fingerQuaternions, support: grip.support, squeeze: grip.squeeze, fit: grip.fit };
        fittedPath = path.resolve(String(params.outWeaponRig || outPath.replace(/\.glb$/i, '') + '.fitted.weapon-rig.json'));
      }
      const arms = retargetFirstPersonArms(loaded.scene, extracted.skeleton, chosen, referenceSkeleton, {
        targetEye,
        weapon,
        sourceForward: params.sourceForward === '+Z' ? '+Z' : '-Z',
        sourceEye: point(params.sourceEye, '--source-eye'),
        fps,
        tolerance: typeof params.tolerance === 'number' ? params.tolerance : undefined,
      });
      let armsSkeleton = referenceSkeleton;
      let armsClips = arms.clips;
      let firstPersonExtras: Record<string, unknown> | undefined;
      if (rigProfile === 'fp-view-68') {
        const eye = onFirstPersonRig ? readFirstPersonEye(referenceExtras).toArray() : targetEye;
        const fp = convertCharacterSceneToUe5Core82(referenceRoot!, { profile: 'fp-view-68', eyeAnchorM: targetEye });
        const view = firstPersonViewMatrix(new Vector3(...targetEye), defaultFpsCameraConfig());
        const weaponJoint = fittedRig && { side: fittedRig.side, socket: fittedRig.socket, aim: fittedRig.aim, parts: fittedRig.parts };
        armsClips = arms.clips.map((clip) =>
          bakeFirstPersonClip(referenceRoot!, referenceSkeleton!, clip, fp.root, fp.skeleton, { fps: fps > 0 ? fps : 60, view, weapon: weaponJoint }),
        );
        armsSkeleton = fp.skeleton;
        firstPersonExtras = firstPersonRigExtras(eye, weaponJoint);
      }
      const armsGlb = await withSilentStdout(() =>
        exportSkeletonOnlyClipsGlb(armsSkeleton!, armsClips.map((clip) => ({ clip })), {
          rig: rigProfile,
          fps,
          assetExtras: { sourceGlb: path.basename(inAbs), firstPersonArms: true, ...firstPersonExtras },
        }),
      );
      const armsOut = path.resolve(outPath);
      fs.mkdirSync(path.dirname(armsOut), { recursive: true });
      fs.writeFileSync(armsOut, Buffer.from(armsGlb));
      if (fittedPath && fittedRig) {
        fs.mkdirSync(path.dirname(fittedPath), { recursive: true });
        fs.writeFileSync(fittedPath, JSON.stringify(fittedRig, null, 2) + '\n');
      }
      return {
        ok: arms.reports.every((r) => r.knuckleErrorMm < 0.5),
        inGlb: inAbs,
        out: armsOut,
        rig: rigProfile,
        bytes: armsGlb.byteLength,
        clips: arms.reports,
        hands: arms.hands,
        ...(fittedRig ? { weaponRigOut: fittedPath, fit: fittedRig.fit, supportPenetrationMm: fittedRig.support?.maxPenetrationMm } : {}),
      };
    }
    // Canonical humanoid bridge for SOMA-30 / SOMA-77 / SMPL-X / Mixamo -> fitted ue5-core-82 /
    // ue5-fps-72 / mpfb-123 / mpfb-57-fps, preserving original performance & root path, optional
    // additive motion-spec/1 polish, finger locks, upper-body masking, dual mixamo-22 export, and
    // extended motion-marks/1 emission.
    const srcBoneSet = new Set(extracted.skeleton.bones.map((b) => b.name));
    if (rigProfile === 'fp-view-68') {
      throw new Error('motion.retarget --rig fp-view-68 needs --first-person, which keeps the hands and weapon where the camera saw them');
    }
    const isUe5Target = isCanonicalUe5Profile(rigProfile);
    const isSourceAlreadyMpfb = srcBoneSet.has('pelvis') && srcBoneSet.has('spine_04') && srcBoneSet.has('upperarm_l');
    const isSourceAlreadyUe5 =
      srcBoneSet.has('pelvis') &&
      srcBoneSet.has('spine_05') &&
      srcBoneSet.has('neck_02') &&
      srcBoneSet.has('index_metacarpal_l');
    const wantsCanonicalMpfb =
      (isUe5Target || rigProfile === 'mpfb-123' || rigProfile === 'mpfb-57-fps') &&
      (sourceFormat !== 'glb' ||
        (isUe5Target ? !isSourceAlreadyUe5 : !isSourceAlreadyMpfb) ||
        params.canonical === true ||
        Boolean(params.additiveSpecPath) ||
        params.upperBody === true);

    if (wantsCanonicalMpfb) {
      let targetRoot = referenceRoot;
      let targetSkeleton = referenceSkeleton;
      if (isUe5Target) {
        const ue5Profile = rigProfile as CanonicalUe5Profile;
        if (targetRoot && targetSkeleton) {
          const refBoneMap = new Map(targetSkeleton.bones.map((b) => [b.name, b]));
          const refIsAlreadyUe5 =
            refBoneMap.has('spine_05') &&
            refBoneMap.has('neck_02') &&
            isUe5DistalFirstTwistLayout(refBoneMap);
          if (!refIsAlreadyUe5) {
            const conv = convertCharacterSceneToUe5Core82(targetRoot, { profile: ue5Profile });
            targetRoot = conv.root;
            targetSkeleton = conv.skeleton;
            referenceGlbBuffer = undefined;
          }
        } else {
          const builtUe5 = buildCanonicalUe5Skeleton(ue5Profile);
          targetRoot = builtUe5.root;
          targetSkeleton = builtUe5.skeleton;
        }
      } else if (!targetRoot || !targetSkeleton) {
        const human = await getHuman(humanReq);
        human.root.updateMatrixWorld(true);
        targetRoot = human.root;
        targetSkeleton = human.skeleton.skeleton;
      }

      let additiveSpec: MotionSpec | undefined;
      if (typeof params.additiveSpecPath === 'string' && params.additiveSpecPath.trim()) {
        additiveSpec = JSON.parse(fs.readFileSync(path.resolve(params.additiveSpecPath.trim()), 'utf8')) as MotionSpec;
      }
      let stationSpec: StationSpec | undefined;
      if (typeof params.stationPath === 'string' && params.stationPath.trim()) {
        const rawSt = params.stationPath.trim();
        if (BUILTIN_STATION_SPECS[rawSt]) {
          stationSpec = BUILTIN_STATION_SPECS[rawSt];
        } else {
          const parsedSt = validateStationSpec(JSON.parse(fs.readFileSync(path.resolve(rawSt), 'utf8')));
          if (!parsedSt.ok || !parsedSt.spec) {
            throw new Error(`motion.retarget: invalid station spec ${rawSt}: ${parsedSt.errors.join('; ')}`);
          }
          stationSpec = parsedSt.spec;
        }
      }
      let fingerQuaternions: Record<string, QuatTuple> | undefined;
      if (typeof params.fingerRigPath === 'string' && params.fingerRigPath.trim()) {
        const parsedWr = parseSocketDocument(JSON.parse(fs.readFileSync(path.resolve(params.fingerRigPath.trim()), 'utf8')));
        if (parsedWr?.fingerQuaternions) {
          fingerQuaternions = parsedWr.fingerQuaternions as Record<string, QuatTuple>;
        }
      }

      const bakedEntries: Array<{
        clip: AnimationClip;
        mappedBoneCount: number;
        hipsScale: number;
        preservedFingers: boolean;
        driftReport?: ReturnType<typeof retargetCanonicalHumanoid>['driftReport'];
        stageTracks?: ReturnType<typeof retargetCanonicalHumanoid>['stageTracks'];
      }> = [];

      for (const srcClip of chosen) {
        const res = retargetCanonicalHumanoid(
          loaded.scene,
          extracted.skeleton,
          srcClip,
          targetRoot,
          targetSkeleton,
          {
            fps,
            clipName: srcClip.name,
            keepDigitsNeutral: params.keepDigitsNeutral === true,
            handMode:
              params.handMode === 'relaxed' || params.handMode === 'source' || params.handMode === 'neutral' || params.handMode === 'auto'
                ? params.handMode
                : 'auto',
            fingerQuaternions,
            applySoleClearance: params.applySoleClearance !== false,
            applyGarmentClearance: params.applyGarmentClearance !== false,
            trackDrift: true,
          },
        );
        let finalClip = res.clip;
        if (additiveSpec) {
          finalClip = applyAdditiveMotionSpec(finalClip, targetSkeleton, additiveSpec, {
            fps,
            upperBodyOnly: params.upperBody === true,
            clipName: finalClip.name,
          });
        }
        if (params.upperBody === true) {
          finalClip = maskClipToUpperBody(finalClip, { name: finalClip.name });
        }
        bakedEntries.push({
          clip: finalClip,
          mappedBoneCount: Object.keys(res.mappedBones).length,
          hipsScale: res.hipsScale,
          preservedFingers: res.preservedFingers,
          driftReport: res.driftReport,
          stageTracks: res.stageTracks,
        });
      }

      const outGlb = await withSilentStdout(() =>
        exportSkeletonOnlyClipsGlb(
          targetSkeleton!,
          bakedEntries.map((e) => ({ clip: e.clip })),
          {
            rig: rigProfile,
            fps,
            keepDigitsNeutral: params.keepDigitsNeutral === true,
            referenceSkeleton: targetSkeleton,
            assetExtras: {
              sourceFile: path.basename(inAbs),
              sourceFormat,
              canonicalRetarget: true,
              ...(params.upperBody === true ? { mask: 'upper_body' } : {}),
            },
          },
        ),
      );

      const outAbs = path.resolve(outPath);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, Buffer.from(outGlb));

      const audit = await withSilentStdout(() =>
        auditGlbAnimation(outGlb, {
          targetRig: rigProfile,
          fps,
          loop: params.loop === true,
          referenceGlbBuffer,
          clipSpeedMps:
            typeof params.clipSpeedMps === 'number' && params.clipSpeedMps > 0 ? params.clipSpeedMps : undefined,
        }),
      );

      // Optional dual Mixamo-22 runtime export + runtime drift checkpoint
      let dualMixamoOut: string | undefined;
      let dualMixamoAudit: Awaited<ReturnType<typeof auditGlbAnimation>> | undefined;
      if (typeof params.dualMixamoOut === 'string' && params.dualMixamoOut.trim()) {
        const mixGlb = await withSilentStdout(() =>
          exportSkeletonOnlyClipsGlb(
            targetSkeleton!,
            bakedEntries.map((e) => ({ clip: e.clip })),
            {
              rig: 'mixamo-22',
              fps,
              assetExtras: { sourceFile: path.basename(inAbs), sourceFormat, dualFrom: rigProfile },
            },
          ),
        );
        dualMixamoOut = path.resolve(params.dualMixamoOut.trim());
        fs.mkdirSync(path.dirname(dualMixamoOut), { recursive: true });
        fs.writeFileSync(dualMixamoOut, Buffer.from(mixGlb));
        dualMixamoAudit = await withSilentStdout(() =>
          auditGlbAnimation(mixGlb, { targetRig: 'mixamo-22', fps, loop: params.loop === true }),
        );
        // Append runtime drift checkpoint if mixamo loaded cleanly
        const mixLoaded = await withSilentStdout(() => loadGlbAsset(mixGlb, { skipTextures: true }));
        for (let ci = 0; ci < bakedEntries.length; ci++) {
          const mc = mixLoaded.animations[ci];
          const tracks = bakedEntries[ci].stageTracks;
          if (mc && tracks) {
            const rt = sampleClipStageTrack('runtime', mixLoaded.scene, mc, fps);
            bakedEntries[ci].driftReport = computeStageDriftReport([...tracks, rt]);
          }
        }
      }

      // Emit extended motion-marks/1 sidecar on the same [0, duration] clock when requested (or always for SOMA/BVH)
      let marksOut: string | undefined;
      if (params.writeMarks === true || sourceFormat !== 'glb' || stationSpec) {
        marksOut = outAbs.replace(/\.glb$/i, '.marks.json');
        const markEntries: MotionMarksClipEntry[] = bakedEntries.map((e, idx) =>
          buildExtendedMotionMarksEntry({
            id: e.clip.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `clip_${idx}`,
            name: e.clip.name,
            duration: e.clip.duration,
            station: stationSpec,
            humanoidAudit: audit.clips[idx]?.humanoid,
            streamFootContacts: idx === 0 ? streamFootContacts : undefined,
            driftAttribution: e.driftReport,
            mask: params.upperBody === true ? 'upper_body' : 'full',
          }),
        );
        fs.writeFileSync(marksOut, JSON.stringify(buildMotionMarksDocument(rigProfile, markEntries), null, 2) + '\n', 'utf8');
      }

      // Optional compact soma-motion/1 seed export (~40-90 KB portable Golden Seed JSON)
      let somaSeedOut: string | undefined;
      if (typeof params.emitSomaSeed === 'string' && params.emitSomaSeed.trim() && chosen.length > 0) {
        const seedAbs = path.resolve(params.emitSomaSeed.trim());
        const centerMode =
          params.seedCenterXZ === 'mean' || params.seedCenterXZ === 'initial' || params.seedCenterXZ === 'none'
            ? params.seedCenterXZ
            : 'none';
        const seedDoc = exportCompactSomaMotionDoc(loaded.scene, extracted.skeleton, chosen[0], {
          name: chosen[0].name,
          fps,
          startSec: typeof params.seedStartSec === 'number' ? params.seedStartSec : undefined,
          endSec: typeof params.seedEndSec === 'number' ? params.seedEndSec : undefined,
          keepFingers: params.seedKeepFingers === true,
          alignFacing: params.seedAlignFacing === true,
          centerXZ: centerMode,
          inPlace: params.seedInPlace === true,
        });
        fs.mkdirSync(path.dirname(seedAbs), { recursive: true });
        fs.writeFileSync(seedAbs, JSON.stringify(seedDoc), 'utf8');
        somaSeedOut = seedAbs;
      }

      return {
        ok: audit.ok,
        inGlb: inAbs,
        sourceFormat,
        out: outAbs,
        marksOut,
        dualMixamoOut,
        somaSeedOut,
        rig: rigProfile,
        bytes: outGlb.byteLength,
        clips: bakedEntries.map((e) => ({
          name: e.clip.name,
          duration: Math.round(e.clip.duration * 1000) / 1000,
          mappedBoneCount: e.mappedBoneCount,
          hipsScale: e.hipsScale,
          preservedFingers: e.preservedFingers,
          driftReport: e.driftReport,
        })),
        availableClips: loaded.animations.map((c) => c.name),
        audit,
        ...(dualMixamoAudit ? { dualMixamoAudit } : {}),
      };
    }

    const outGlb = await withSilentStdout(() =>
      exportSkeletonOnlyClipsGlb(
        extracted.skeleton,
        chosen.map((clip) => ({ clip })),
        {
          rig: rigProfile,
          fps,
          keepDigitsNeutral: params.keepDigitsNeutral === true,
          referenceSkeleton,
          assetExtras: { sourceGlb: path.basename(inAbs) },
        },
      ),
    );

    const outAbs = path.resolve(outPath);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, Buffer.from(outGlb));

    const audit = await withSilentStdout(() =>
      auditGlbAnimation(outGlb, {
        targetRig: rigProfile,
        fps,
        referenceGlbBuffer,
      }),
    );

    return {
      ok: audit.ok,
      inGlb: inAbs,
      out: outAbs,
      rig: rigProfile,
      bytes: outGlb.byteLength,
      clips: chosen.map((c) => ({ name: c.name, duration: Math.round(c.duration * 1000) / 1000 })),
      availableClips: loaded.animations.map((c) => c.name),
      audit,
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
    let finalSpec = extracted.spec;
    let fpsStageStats: ReturnType<typeof stageMotionSpecForFps>['stats'] | undefined;
    if (params.fpsStage === true) {
      const reachM = typeof params.fpsReach === 'number' && params.fpsReach > 0 ? params.fpsReach : 0.36;
      const gain = typeof params.fpsGain === 'number' && params.fpsGain > 0 ? params.fpsGain : 0.65;
      const minClear = typeof params.fpsClearance === 'number' && params.fpsClearance > 0 ? params.fpsClearance : 0.28;
      const staged = stageMotionSpecForFps(finalSpec, rig, {
        eyeAnchorRest: human.getEyeAnchorRest(),
        gain,
        rightAnchor: [16, -13, reachM],
        leftAnchor: [-18, -14, reachM],
        minElbowClearanceM: minClear,
        preserveLowerBody: params.preserveLowerBody === true,
        toleranceDeg: typeof params.tolerance === 'number' && params.tolerance >= 0 ? params.tolerance : 1.5,
      });
      finalSpec = staged.spec;
      fpsStageStats = staged.stats;
    }
    let outAbs: string | undefined;
    if (typeof params.out === 'string' && params.out) {
      outAbs = path.resolve(params.out);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, JSON.stringify(finalSpec, null, 2) + '\n', 'utf8');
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
      fpsStageStats,
      comparison: extracted.comparison,
      spec: finalSpec,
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

  const strict = params.strict === true;
  const diagnostics = params.diagnostics !== false;

  if (method === 'motion.validate') {
    const fpsCameraOverrides: Partial<FpsCameraConfig> = {};
    if (typeof params.fpsFov === 'number' && params.fpsFov > 0) fpsCameraOverrides.fovDeg = params.fpsFov;
    if (typeof params.fpsNear === 'number' && params.fpsNear > 0) fpsCameraOverrides.nearM = params.fpsNear;
    const parsedAspect = parseAspectRatio(params.fpsAspect as string | number | undefined);
    if (parsedAspect) fpsCameraOverrides.aspect = parsedAspect;
    if (typeof params.eyeHeightM === 'number' && Number.isFinite(params.eyeHeightM)) {
      fpsCameraOverrides.eyeHeightM = params.eyeHeightM;
    }
    if (Array.isArray(params.eyeAnchorM) && params.eyeAnchorM.length === 3) {
      fpsCameraOverrides.eyeAnchorM = [Number(params.eyeAnchorM[0]), Number(params.eyeAnchorM[1]), Number(params.eyeAnchorM[2])];
    }
    if (Array.isArray(params.eyeOffset) && params.eyeOffset.length === 3) {
      fpsCameraOverrides.eyeOffset = [Number(params.eyeOffset[0]), Number(params.eyeOffset[1]), Number(params.eyeOffset[2])];
    }
    if (Array.isArray(params.fpsOffset) && params.fpsOffset.length === 3) {
      fpsCameraOverrides.fpsOffset = [Number(params.fpsOffset[0]), Number(params.fpsOffset[1]), Number(params.fpsOffset[2])];
    }
    if (typeof params.pitchDeg === 'number' && Number.isFinite(params.pitchDeg)) fpsCameraOverrides.pitchDeg = params.pitchDeg;

    const alignment =
      params.alignment && typeof params.alignment === 'object'
        ? (params.alignment as FpsAlignmentThresholds)
        : undefined;
    const muzzleAxisOverride = parseAxisShorthand(params.muzzleAxis as string | [number, number, number] | undefined);

    const rawParsedWeaponRig = params.weaponRig ? parseSocketDocument(params.weaponRig) : null;
    const rawParsedGrip = params.grip ? parseSocketDocument(params.grip) : null;
    const baseSide: Side = rawParsedWeaponRig?.side ?? rawParsedGrip?.side ?? 'R';
    const parsedSocket = params.socket ? parseSocketDocument(params.socket, baseSide) : null;
    const weaponSide: Side = parsedSocket?.side ?? baseSide;

    const gripForSkeleton = (
      doc: ReturnType<typeof parseSocketDocument>,
      skeleton?: import('three').Skeleton,
    ) => (doc && skeleton ? gripForHandAxes(doc, skeleton) : doc);

    const mountWeaponOnRoot = async (
      rootObj: Object3D,
      fallbackSocket?: SocketLocalTransform,
      targetSkeleton?: import('three').Skeleton,
    ): Promise<{
      mounted?: Object3D;
      aimFrame?: WeaponAimFrame;
      socket?: SocketLocalTransform;
      cleanup: () => void;
    }> => {
      const mountWR = gripForSkeleton(rawParsedWeaponRig, targetSkeleton);
      const mountGrip = gripForSkeleton(rawParsedGrip, targetSkeleton);
      const propGlbPath = typeof params.propGlb === 'string' ? params.propGlb.trim() : '';
      const propPreset = typeof params.prop === 'string' ? params.prop.trim().toLowerCase() : '';
      if (!propGlbPath && (!propPreset || propPreset === 'none')) {
        return { cleanup: () => {} };
      }

      const handPattern =
        weaponSide === 'L'
          ? /^(mixamorig:?LeftHand|hand_l|left_hand)$/i
          : /^(mixamorig:?RightHand|hand_r|right_hand)$/i;
      let handBone: import('three').Bone | null = null;
      let fallbackNode: import('three').Bone | null = null;
      rootObj.traverse((o) => {
        if (!handPattern.test(o.name)) return;
        if ((o as { isBone?: boolean }).isBone) {
          if (!handBone) handBone = o as import('three').Bone;
        } else if (!fallbackNode) {
          fallbackNode = o as import('three').Bone;
        }
      });
      handBone = handBone ?? fallbackNode;
      if (!handBone) return { cleanup: () => {} };

      let propMesh: Object3D | null = null;
      if (propGlbPath) {
        const loadedProp = await withSilentStdout(() =>
          loadGlbAsset(readFileArrayBuffer(propGlbPath).buffer, { skipTextures: true }),
        );
        propMesh = loadedProp.scene;
      } else if (propPreset && propPreset !== 'none') {
        propMesh = buildFpsWeaponProxy(defaultFpsPropConfig(propPreset as FpsPropPresetId));
      }
      if (!propMesh) return { cleanup: () => {} };

      const sock: SocketLocalTransform =
        parsedSocket?.socket ??
        mountWR?.socket ??
        mountGrip?.socket ??
        fallbackSocket ?? {
          position: [0, 0.06, 0.03],
          quaternion: [0, 0, 0, 1],
        };
      const mounted = mountPropWithGrip(handBone, propMesh, sock);
      rootObj.updateMatrixWorld(true);

      let aimFrame: WeaponAimFrame | undefined =
        mountWR?.aim ?? mountGrip?.aim ?? parsedSocket?.aim;
      if (!aimFrame) {
        aimFrame = propGlbPath
          ? inferWeaponAimFromObject(propMesh, muzzleAxisOverride)
          : defaultWeaponAimFrame(propPreset || 'rifle');
      } else if (muzzleAxisOverride) {
        aimFrame = { ...aimFrame, axis: [...muzzleAxisOverride] };
      }

      return {
        mounted,
        aimFrame,
        socket: sock,
        cleanup: () => {
          mounted.removeFromParent();
          rootObj.updateMatrixWorld(true);
        },
      };
    };

    // Direct animated GLB FPS validation mode (`studio motion validate --fps bot.glb --clip FPS_Idle`)
    const directGlbPath = typeof params.glbPath === 'string' ? params.glbPath.trim() : '';
    if (directGlbPath) {
      const { abs, buffer } = readFileArrayBuffer(directGlbPath);
      const loaded = await withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
      const clipName = typeof params.clip === 'string' ? params.clip.trim() : '';
      const chosenClip = clipName
        ? loaded.animations.find((c) => c.name.toLowerCase() === clipName.toLowerCase()) ??
          loaded.animations.find((c) => c.name.toLowerCase().includes(clipName.toLowerCase()))
        : loaded.animations[0];
      if (clipName && !chosenClip) {
        throw new Error(
          `motion.validate: clip "${clipName}" not found in ${abs} (available: ${loaded.animations.map((c) => c.name).join(', ')})`,
        );
      }
      const extras = (loaded.asset?.extras as Record<string, unknown> | undefined) ?? undefined;
      const parabotExtra = (extras?.parabot as Record<string, unknown> | undefined) ?? undefined;
      const rawEye = (parabotExtra?.eyeMidpoint ?? extras?.eyeMidpoint) as unknown;
      const loadedExt = extractSkeletonFromGlbScene(loaded.scene, loaded.skeletons, loaded.animations);
      const isFpDirect = Boolean(loadedExt?.skeleton.bones.some((b) => b.name === 'weapon_r') && !loadedExt?.skeleton.bones.some((b) => b.name === 'head'));
      const eyeAnchorRest: [number, number, number] | undefined = isFpDirect
        ? [0, 0, 0]
        : Array.isArray(rawEye) && rawEye.length === 3 && rawEye.every((v) => typeof v === 'number' && Number.isFinite(v))
          ? [rawEye[0], rawEye[1], rawEye[2]]
          : undefined;
      const mounted = await mountWeaponOnRoot(loaded.scene, undefined, loadedExt?.skeleton);
      const directCam = isFpDirect
        ? { ...fpsCameraOverrides, eyeHeightM: undefined, eyeAnchorM: [0, 0, 0] as [number, number, number] }
        : fpsCameraOverrides;
      const fpsReport = validateGlbFpsMotion(loaded.scene, chosenClip, {
        camera: directCam,
        eyeAnchorRest,
        mountedPropObject: mounted.mounted,
        weaponAimFrame: mounted.aimFrame,
        weaponRig: params.weaponRig as WeaponMetadataSpec | undefined,
        alignment,
        clipName: chosenClip?.name ?? path.basename(abs),
      });
      mounted.cleanup();
      const errors = fpsReport.issues.filter((i) => i.severity === 'error').map((i) => `fps: ${i.message}`);
      const warnings = fpsReport.issues.filter((i) => i.severity === 'warning').map((i) => `fps: ${i.message}`);
      const report = {
        ok: strict ? fpsReport.ok : errors.length === 0,
        id: chosenClip?.name ?? path.basename(abs, path.extname(abs)),
        name: chosenClip?.name ?? path.basename(abs),
        rig: 'glb',
        fps: 30,
        duration: chosenClip?.duration ?? 0,
        frames: fpsReport.frames,
        errors,
        warnings,
        clamps: [],
        collisions: [],
      };
      return { report, fpsReport, glbPath: abs };
    }

    const { spec: rawSpec, specPath } = readSpec(params);
    const human = await getHuman(humanReq);
    let rig = rigFor(human);
    const parsedWeaponRig = gripForSkeleton(rawParsedWeaponRig, human.skeleton.skeleton);
    const parsedGrip = gripForSkeleton(rawParsedGrip, human.skeleton.skeleton);
    const spec = applyWeaponRigFingerGrip(
      resolveSpecAnchorFromDisk(rawSpec, specPath, rig),
      parsedWeaponRig ?? parsedGrip,
      false,
    );
    const characterGlbPath = typeof params.characterGlb === 'string' ? params.characterGlb.trim() : '';

    // WYSIWYG spec validation retargeted onto an actual target character GLB (e.g. Parabot, UE5, or fp-view-68)
    if (params.fps === true && characterGlbPath) {
      const { abs, buffer } = readFileArrayBuffer(characterGlbPath);
      const loadedChar = await withSilentStdout(() => loadGlbAsset(buffer, { skipTextures: true }));
      const charExt = extractSkeletonFromGlbScene(loadedChar.scene, loadedChar.skeletons, loadedChar.animations);
      if (!charExt) {
        throw new Error(`motion.validate: --character-glb ${abs} contains no skeleton`);
      }
      loadedChar.scene.updateMatrixWorld(true);
      const charBones = new Set(charExt.skeleton.bones.map((b) => b.name));
      const charIsFirstPerson = charBones.has('weapon_r') && !charBones.has('head');
      const charIsUe5 = charIsFirstPerson || (charBones.has('spine_05') && charBones.has('neck_02'));
      const charRefEye = charIsFirstPerson ? readFirstPersonEye(loadedChar.asset?.extras) : undefined;
      if (charRefEye) {
        loadedChar.scene.position.add(charRefEye);
        loadedChar.scene.updateMatrixWorld(true);
      }
      const bridge = extractWeaponIkRigBridge(loadedChar.scene, loadedChar.asset?.extras);
      if (charRefEye) bridge.eyeAnchorRest = charRefEye;
      const fittedRest = fitParahumanRestToSkeleton(human, charExt.skeleton, { positionsOnly: charIsUe5 });
      if (charRefEye) {
        loadedChar.scene.position.sub(charRefEye);
        loadedChar.scene.updateMatrixWorld(true);
      }
      if (fittedRest) rig = createParahumanControlRig(human, { restTransforms: fittedRest });
      const rigBridge = fittedRest ? undefined : bridge;
      const mounted = await mountWeaponOnRoot(loadedChar.scene, undefined, charExt.skeleton);
      const solveWeaponRig = fittedRest ? parsedWeaponRig : gripForSkeleton(rawParsedWeaponRig, charExt.skeleton);
      const solveGrip = fittedRest ? parsedGrip : gripForSkeleton(rawParsedGrip, charExt.skeleton);
      const resolvedSocket = parsedSocket?.socket ?? solveWeaponRig?.socket ?? solveGrip?.socket;
      const offHandSocket = solveWeaponRig?.offHandSocket ?? solveGrip?.offHandSocket;
      const offHandGrip = solveWeaponRig?.offHandGrip ?? solveGrip?.offHandGrip;
      // In fp-view-68, an eyeAnchorM of [0,0,0] in a shared fps-context.json refers to the eye-rooted
      // GLB root, not the floor of the standing donor rig.
      const solveCam = { ...fpsCameraOverrides };
      if (
        charIsFirstPerson &&
        solveCam.eyeAnchorM &&
        Math.hypot(solveCam.eyeAnchorM[0], solveCam.eyeAnchorM[1], solveCam.eyeAnchorM[2]) < 1e-4
      ) {
        delete solveCam.eyeAnchorM;
      }

      const { report, clip: donorClip } = runMotion(spec, rig, {
        strict,
        diagnostics,
        bake: true,
        weaponIk: {
          camera: solveCam,
          socket: resolvedSocket,
          aimFrame: mounted.aimFrame,
          offHandSocket,
          offHandGrip,
          rigBridge,
          eyeAnchorRest: fittedRest ? bridge.eyeAnchorRest : undefined,
        },
      });
      let fpsReport: ReturnType<typeof validateFpsMotion> | undefined;
      if (donorClip) {
        rig.reset();
        human.root.updateMatrixWorld(true);
        let validatedClip: import('three').AnimationClip;
        if (charIsFirstPerson) {
          const camera = { ...defaultFpsCameraConfig(), ...solveCam };
          const eye = resolveFpsEyePositionFromBase(bridge.eyeAnchorRest ?? human.getEyeAnchorRest(), camera);
          const view = firstPersonViewMatrix(eye, camera);
          const weapon =
            resolvedSocket && mounted.aimFrame
              ? {
                  side: weaponSide,
                  socket: resolvedSocket,
                  aim: mounted.aimFrame,
                  parts: (params.weaponRig as WeaponMetadataSpec | undefined)?.parts,
                }
              : undefined;
          validatedClip = bakeFirstPersonClip(human.root, human.skeleton.skeleton, donorClip, loadedChar.scene, charExt.skeleton, {
            fps: spec.fps ?? 30,
            view,
            weapon,
          });
        } else if (charIsUe5) {
          validatedClip = retargetCanonicalHumanoid(
            human.root,
            human.skeleton.skeleton,
            donorClip,
            loadedChar.scene,
            charExt.skeleton,
            {
              fps: spec.fps ?? 30,
              clipName: donorClip.name,
              handMode: 'source',
              applySoleClearance: false,
              applyGarmentClearance: false,
              trackDrift: false,
            },
          ).clip;
        } else {
          const retargeted = await withSilentStdout(async () =>
            retargetClipBetweenSkeletons(
              donorClip,
              human.root,
              human.skeleton.skeleton,
              loadedChar.scene,
              charExt.skeleton,
              { fps: spec.fps ?? 30 },
            ),
          );
          validatedClip = retargeted.clip;
        }
        if (!charIsFirstPerson && resolvedSocket && (offHandGrip || offHandSocket)) {
          const locked = postSolveTargetGlbOffHandLock(validatedClip, loadedChar.scene, {
            spec,
            socket: resolvedSocket,
            side: weaponSide,
            offHandSocket,
            offHandGrip,
            weaponRig: params.weaponRig as WeaponMetadataSpec | undefined,
            aimFrame: mounted.aimFrame,
          });
          report.warnings.push(...offHandLockWarnings(locked));
        }
        const extras = (loadedChar.asset?.extras as Record<string, unknown> | undefined) ?? undefined;
        const parabotExtra = (extras?.parabot as Record<string, unknown> | undefined) ?? undefined;
        const rawEye = (parabotExtra?.eyeMidpoint ?? extras?.eyeMidpoint) as unknown;
        const eyeAnchorRest: [number, number, number] | undefined = charIsFirstPerson
          ? [0, 0, 0]
          : Array.isArray(rawEye) && rawEye.length === 3 && rawEye.every((v) => typeof v === 'number' && Number.isFinite(v))
            ? [rawEye[0], rawEye[1], rawEye[2]]
            : undefined;
        const validateCam = charIsFirstPerson
          ? { ...fpsCameraOverrides, eyeHeightM: undefined, eyeAnchorM: [0, 0, 0] as [number, number, number] }
          : fpsCameraOverrides;
        fpsReport = validateGlbFpsMotion(loadedChar.scene, validatedClip, {
          camera: validateCam,
          eyeAnchorRest,
          mountedPropObject: mounted.mounted,
          weaponAimFrame: mounted.aimFrame,
          weaponRig: params.weaponRig as WeaponMetadataSpec | undefined,
          strikeTime: spec.marks?.strike,
          alignment,
          fps: spec.fps ?? 30,
          clipName: spec.name,
          loop: spec.loop,
        });
        if (strict && fpsReport && !fpsReport.ok) {
          for (const iss of fpsReport.issues) {
            if (iss.severity === 'error') report.errors.push(`fps: ${iss.message}`);
          }
          report.ok = report.errors.length === 0;
        }
      }
      mounted.cleanup();
      return { report, fpsReport, specPath, characterGlb: path.resolve(characterGlbPath) };
    }

    const propId = (typeof params.prop === 'string' ? params.prop : 'none') as FpsPropPresetId;
    const wantsMounted =
      Boolean(params.propGlb) || Boolean(parsedSocket) || Boolean(parsedWeaponRig) || Boolean(parsedGrip);
    let mounted: { mounted?: Object3D; aimFrame?: WeaponAimFrame; cleanup: () => void } = { cleanup: () => {} };
    const anchors = human.getFirstPersonAnchors();
    const palm = weaponSide === 'L' ? anchors.palmL : anchors.palmR;
    const defaultPalmSocket: SocketLocalTransform = {
      position: [palm.localPosition.x, palm.localPosition.y, palm.localPosition.z],
      quaternion: [palm.localQuaternion.x, palm.localQuaternion.y, palm.localQuaternion.z, palm.localQuaternion.w],
    };
    if (params.fps === true && wantsMounted) {
      mounted = await mountWeaponOnRoot(human.root, defaultPalmSocket, human.skeleton.skeleton);
    }
    const resolvedSocket = parsedSocket?.socket ?? parsedWeaponRig?.socket ?? parsedGrip?.socket ?? defaultPalmSocket;
    const offHandSocket = parsedWeaponRig?.offHandSocket ?? parsedGrip?.offHandSocket;
    const offHandGrip = parsedWeaponRig?.offHandGrip ?? parsedGrip?.offHandGrip;
    const weaponIkOpts: Omit<SolveWeaponCameraSpaceOptions, 'warmStart'> = {
      camera: {
        fovDeg: fpsCameraOverrides.fovDeg ?? 75,
        nearM: fpsCameraOverrides.nearM ?? 0.05,
        ...fpsCameraOverrides,
      },
      eyeAnchorRest: human.getEyeAnchorRest(),
      socket: resolvedSocket,
      aimFrame: mounted.aimFrame ?? (propId !== 'none' ? defaultWeaponAimFrame(propId) : undefined),
      offHandSocket,
      offHandGrip,
      weaponRig: params.weaponRig as WeaponMetadataSpec | undefined,
    };

    const { report } = runMotion(spec, rig, { strict, diagnostics, weaponIk: weaponIkOpts });
    let fpsReport: ReturnType<typeof validateFpsMotion> | undefined;
    if (params.fps === true) {
      fpsReport = validateFpsMotion(spec, rig, {
        eyeAnchorRest: human.getEyeAnchorRest(),
        camera: {
          fovDeg: fpsCameraOverrides.fovDeg ?? 75,
          nearM: fpsCameraOverrides.nearM ?? 0.05,
          ...fpsCameraOverrides,
        },
        prop: !mounted.mounted && propId !== 'none' ? defaultFpsPropConfig(propId) : undefined,
        mountedPropObject: mounted.mounted,
        weaponSocket: resolvedSocket,
        offHandSocket,
        offHandGrip,
        weaponAimFrame: mounted.aimFrame,
        weaponRig: params.weaponRig as WeaponMetadataSpec | undefined,
        sceneRoot: mounted.mounted || alignment ? human.root : undefined,
        alignment,
      });
      mounted.cleanup();
      if (strict && !fpsReport.ok) {
        for (const iss of fpsReport.issues) {
          if (iss.severity === 'error') report.errors.push(`fps: ${iss.message}`);
        }
        report.ok = report.errors.length === 0;
      }
    }
    return { report, fpsReport, specPath };
  }

  // motion.bake (single spec or multi-clip pack)
  const projectDir = typeof params.projectDir === 'string' ? params.projectDir : '';
  let out = typeof params.out === 'string' ? params.out : '';
  if (!out && !projectDir) throw new Error('motion.bake requires params.out (GLB path) or params.projectDir');

  const rigProfile: MotionBakeRigProfile = normalizeBakeRigProfile(typeof params.rig === 'string' ? params.rig : undefined);
  const skeletonOnly = params.skeletonOnly === true || rigProfile === 'mixamo-22';
  const keepDigitsNeutral = params.keepDigitsNeutral === true;

  // Support multi-clip batch (`params.clips` = array of `{ spec, specPath }` or paths) or single spec
  const clipSpecs: Array<{ spec: MotionSpec; specPath?: string }> = [];
  if (Array.isArray(params.clips) && params.clips.length > 0) {
    for (const item of params.clips) {
      if (typeof item === 'string') {
        const abs = path.resolve(item);
        clipSpecs.push({ spec: JSON.parse(fs.readFileSync(abs, 'utf8')) as MotionSpec, specPath: abs });
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (obj.spec && typeof obj.spec === 'object') {
          clipSpecs.push({
            spec: obj.spec as MotionSpec,
            specPath: typeof obj.specPath === 'string' ? obj.specPath : undefined,
          });
        } else {
          clipSpecs.push({ spec: obj as unknown as MotionSpec });
        }
      }
    }
  } else {
    clipSpecs.push(readSpec(params));
  }

  const human = await getHuman({
    ...params,
    surface: skeletonOnly ? 'stick' : (params.surface ?? 'mannequin'),
    quality: skeletonOnly ? 'low' : (params.quality ?? 'medium'),
  });
  let rig = rigFor(human);

  // Build optional weaponIk solver context (camera, socket, aimFrame, target GLB rigBridge) for bake
  let bakeRigBridge: WeaponIkRigBridge | undefined;
  let fittedEyeAnchor: import('three').Vector3 | undefined;
  let solvedOnReference = false;
  let referenceRootForBake: Object3D | undefined;
  let referenceSkeleton: import('three').Skeleton | undefined;
  const isFirstPersonBake = rigProfile === 'fp-view-68';
  const isUe5Bake = isCanonicalUe5Profile(rigProfile);
  const bridgeGlbPath =
    (typeof params.characterGlb === 'string' && params.characterGlb.trim()) ||
    (typeof params.referenceRig === 'string' && params.referenceRig.trim()) ||
    '';
  if (bridgeGlbPath) {
    const ref = readFileArrayBuffer(bridgeGlbPath);
    const refLoaded = await withSilentStdout(() => loadGlbAsset(ref.buffer, { skipTextures: true }));
    const refExt = extractSkeletonFromGlbScene(refLoaded.scene, refLoaded.skeletons, refLoaded.animations);
    if (refExt && (isFirstPersonBake || (typeof params.referenceRig === 'string' && params.referenceRig.trim()))) {
      referenceRootForBake = refLoaded.scene;
      referenceSkeleton = refExt.skeleton;
    }
    // First-person arms are stored from the eye: stand them back on the floor to solve on them.
    const refBones = new Set(refExt?.skeleton.bones.map((b) => b.name));
    const refIsFirstPerson = refBones.has('weapon_r') && !refBones.has('head');
    const refIsUe5 = refIsFirstPerson || (refBones.has('spine_05') && refBones.has('neck_02'));
    const refEye = refIsFirstPerson ? readFirstPersonEye(refLoaded.asset?.extras) : undefined;
    if (refIsFirstPerson && !isFirstPersonBake) {
      throw new Error(`motion.bake: the reference rig is first-person; bake with --rig fp-view-68 (got ${rigProfile})`);
    }
    if (refEye) refLoaded.scene.position.add(refEye);
    bakeRigBridge = extractWeaponIkRigBridge(refLoaded.scene, refLoaded.asset?.extras);
    if (refEye) bakeRigBridge.eyeAnchorRest = refEye;
    // Match the target character's real joint positions (leg lengths, pelvis height, rest-leg slope,
    // arm span). Canonical UE5 rigs (`ue5-core-82`, `fp-view-68`, `ue5-fps-72`) transfer by
    // rest-relative rotation, so joint positions alone define the exact proportions.
    const fittedRest =
      refExt && rigProfile !== 'mixamo-22'
        ? fitParahumanRestToSkeleton(human, refExt.skeleton, { positionsOnly: isUe5Bake || refIsUe5 })
        : null;
    if (isFirstPersonBake && !fittedRest) throw new Error('motion.bake: the reference rig has no arms and pelvis to solve first-person clips on');
    if (refEye) refLoaded.scene.position.sub(refEye);
    refLoaded.scene.updateMatrixWorld(true);
    if (fittedRest) {
      rig = createParahumanControlRig(human, { restTransforms: fittedRest });
      fittedEyeAnchor = bakeRigBridge.eyeAnchorRest;
      bakeRigBridge = undefined;
      solvedOnReference = true;
    }
  }
  // With a rig bridge the solver reads sockets in the reference hand itself; otherwise they must be in this body's.
  const gripForSolve = (doc: unknown) => {
    const parsed = doc ? parseSocketDocument(doc) : null;
    return parsed && !bakeRigBridge ? gripForHandAxes(parsed, human.skeleton.skeleton) : parsed;
  };
  const bakeParsedWR = gripForSolve(params.weaponRig);
  const bakeParsedGrip = gripForSolve(params.grip);
  const bakeBaseSide: Side = bakeParsedWR?.side ?? bakeParsedGrip?.side ?? 'R';
  const bakeParsedSock = params.socket ? parseSocketDocument(params.socket, bakeBaseSide) : null;
  const bakeMuzzle = parseAxisShorthand(params.muzzleAxis as string | [number, number, number] | undefined);
  let bakeAimFrame: WeaponAimFrame | undefined = bakeParsedWR?.aim ?? bakeParsedGrip?.aim ?? bakeParsedSock?.aim;
  if (!bakeAimFrame && typeof params.propGlb === 'string' && params.propGlb.trim()) {
    const loadedProp = await withSilentStdout(() =>
      loadGlbAsset(readFileArrayBuffer(params.propGlb as string).buffer, { skipTextures: true }),
    );
    bakeAimFrame = inferWeaponAimFromObject(loadedProp.scene, bakeMuzzle);
  } else if (!bakeAimFrame && typeof params.prop === 'string' && params.prop.trim() && params.prop !== 'none') {
    bakeAimFrame = defaultWeaponAimFrame(params.prop.trim().toLowerCase());
  } else if (bakeAimFrame && bakeMuzzle) {
    bakeAimFrame = { ...bakeAimFrame, axis: [...bakeMuzzle] };
  }
  const bakeCam: Partial<FpsCameraConfig> = {};
  if (typeof params.fpsFov === 'number' && params.fpsFov > 0) bakeCam.fovDeg = params.fpsFov;
  if (typeof params.fpsNear === 'number' && params.fpsNear > 0) bakeCam.nearM = params.fpsNear;
  const bakeAsp = parseAspectRatio(params.fpsAspect as string | number | undefined);
  if (bakeAsp) bakeCam.aspect = bakeAsp;
  if (typeof params.eyeHeightM === 'number' && Number.isFinite(params.eyeHeightM)) bakeCam.eyeHeightM = params.eyeHeightM;
  if (Array.isArray(params.eyeAnchorM) && params.eyeAnchorM.length === 3) {
    const ax = Number(params.eyeAnchorM[0]);
    const ay = Number(params.eyeAnchorM[1]);
    const az = Number(params.eyeAnchorM[2]);
    // On fp-view-68 bakes, a context with eyeAnchorM: [0,0,0] means "the arms' eye root", not
    // the standing floor origin — let it inherit fittedEyeAnchor / human.getEyeAnchorRest().
    if (!isFirstPersonBake || Math.hypot(ax, ay, az) >= 1e-4) {
      bakeCam.eyeAnchorM = [ax, ay, az];
    }
  }
  if (Array.isArray(params.eyeOffset) && params.eyeOffset.length === 3) {
    bakeCam.eyeOffset = [Number(params.eyeOffset[0]), Number(params.eyeOffset[1]), Number(params.eyeOffset[2])];
  }
  if (Array.isArray(params.fpsOffset) && params.fpsOffset.length === 3) {
    bakeCam.fpsOffset = [Number(params.fpsOffset[0]), Number(params.fpsOffset[1]), Number(params.fpsOffset[2])];
  }
  const bakeWeaponIk: Omit<SolveWeaponCameraSpaceOptions, 'warmStart'> = {
    camera: bakeCam,
    eyeAnchorRest: fittedEyeAnchor ?? human.getEyeAnchorRest(),
    socket: bakeParsedSock?.socket ?? bakeParsedWR?.socket ?? bakeParsedGrip?.socket,
    aimFrame: bakeAimFrame,
    offHandSocket: bakeParsedWR?.offHandSocket ?? bakeParsedGrip?.offHandSocket,
    offHandGrip: bakeParsedWR?.offHandGrip ?? bakeParsedGrip?.offHandGrip,
    weaponRig: params.weaponRig as WeaponMetadataSpec | undefined,
    rigBridge: bakeRigBridge,
  };

  const bakedClips: Array<{
    spec: MotionSpec;
    specPath?: string;
    report: ReturnType<typeof runMotion>['report'];
    clip: NonNullable<ReturnType<typeof runMotion>['clip']>;
    extras?: Record<string, unknown>;
  }> = [];

  const seatHeightM =
    typeof params.seatHeightM === 'number' && Number.isFinite(params.seatHeightM) && params.seatHeightM > 0
      ? params.seatHeightM
      : undefined;
  if (seatHeightM !== undefined) {
    rig.reset();
    human.root.updateMatrixWorld(true);
  }

  for (const entry of clipSpecs) {
    const resolvedAnchor = resolveSpecAnchorFromDisk(entry.spec, entry.specPath, rig);
    const seatFittedSpec =
      seatHeightM !== undefined ? applySeatHeightFit(resolvedAnchor, human.skeleton.skeleton, seatHeightM).spec : resolvedAnchor;
    const resolvedSpec = applyWeaponRigFingerGrip(
      seatFittedSpec,
      bakeParsedWR ?? bakeParsedGrip,
      keepDigitsNeutral,
    );
    const { report, clip } = runMotion(resolvedSpec, rig, {
      strict,
      diagnostics,
      bake: true,
      keepDigitsNeutral: keepDigitsNeutral || resolvedSpec.keepDigitsNeutral === true,
      weaponIk: bakeWeaponIk,
    });
    if (!report.ok || !clip) {
      return { report, specPath: entry.specPath };
    }
    const extras: Record<string, unknown> = { id: report.id };
    if (resolvedSpec.marks && Object.keys(resolvedSpec.marks).length > 0) extras.marks = resolvedSpec.marks;
    if (Array.isArray(resolvedSpec.events) && resolvedSpec.events.length > 0) extras.events = resolvedSpec.events;
    bakedClips.push({ spec: resolvedSpec, specPath: entry.specPath, report, clip, extras });
  }

  const primary = bakedClips[0];
  if (!out) out = path.join(projectDir, 'motions', `${primary.report.id}.glb`);
  if (projectDir && !params.specOut && bakedClips.length === 1) {
    params = { ...params, specOut: path.join(projectDir, 'motions', `${primary.report.id}.motion.json`) };
  }

  rig.reset();
  human.root.updateMatrixWorld(true);

  const ue5BakeProfile: CanonicalUe5Profile = isUe5Bake ? rigProfile : 'ue5-core-82';
  let glb: ArrayBuffer;
  if (isFirstPersonBake) {
    // The camera point the solver used becomes the rig's root.
    const camera = { ...defaultFpsCameraConfig(), ...bakeCam };
    const eye = resolveFpsEyePositionFromBase(bakeWeaponIk.eyeAnchorRest!, camera);
    const view = firstPersonViewMatrix(eye, camera);
    const weaponDoc = bakeParsedWR ?? bakeParsedGrip;
    const side = bakeParsedSock?.side ?? weaponDoc?.side ?? 'R';
    const parts = (params.weaponRig as WeaponMetadataSpec | undefined)?.parts;
    const weapon =
      bakeWeaponIk.socket && bakeAimFrame ? { side, socket: bakeWeaponIk.socket, aim: bakeAimFrame, parts } : undefined;
    let fpRoot: Object3D;
    let fpSkeleton: Skeleton;
    if (referenceRootForBake && !skeletonOnly) {
      throw new Error('motion.bake: first-person clips solved on a reference rig are written without a body; add --skeleton-only');
    }
    if (referenceRootForBake && referenceSkeleton && referenceSkeleton.bones.some((b) => b.name === 'weapon_r')) {
      fpRoot = referenceRootForBake;
      fpSkeleton = referenceSkeleton;
    } else {
      const fp = convertCharacterSceneToUe5Core82(referenceRootForBake ?? human.root, { profile: 'fp-view-68', eyeAnchorM: eye.toArray() });
      fpRoot = fp.root;
      fpSkeleton = fp.skeleton;
    }
    const clips = bakedClips.map((b) => ({
      clip: bakeFirstPersonClip(human.root, human.skeleton.skeleton, b.clip, fpRoot, fpSkeleton, {
        fps: b.spec.fps ?? primary.spec.fps ?? 30,
        view,
        weapon,
      }),
      extras: b.extras,
    }));
    const assetExtras = { rigProfile, boneCount: fpSkeleton.bones.length, ...firstPersonRigExtras(eye.toArray(), weapon) };
    if (skeletonOnly) {
      glb = await withSilentStdout(() =>
        exportSkeletonOnlyClipsGlb(fpSkeleton, clips, { rig: rigProfile, fps: primary.spec.fps ?? 30, referenceSkeleton: fpSkeleton, assetExtras }),
      );
    } else {
      const rawGlb = await exportGLB(fpRoot, {
        animations: clips.map((c) => c.clip),
        onlyVisible: Boolean(params.onlyVisible || params.headless),
        maxWeights: 4,
      });
      glb = patchGlbExtras(rawGlb, { assetExtras, animationExtras: clips.map((c) => c.extras) });
    }
  } else if (skeletonOnly) {
    let exportSourceSkeleton = human.skeleton.skeleton;
    let exportRefSkeleton = referenceSkeleton;
    let exportClipList = bakedClips.map((b) => ({ clip: b.clip, extras: b.extras }));

    if (isUe5Bake) {
      let ue5Root: Object3D;
      let ue5Skel: Skeleton;
      if (referenceRootForBake && referenceSkeleton) {
        const refMap = new Map(referenceSkeleton.bones.map((b) => [b.name, b]));
        if (refMap.has('spine_05') && refMap.has('neck_02') && isUe5DistalFirstTwistLayout(refMap)) {
          ue5Root = referenceRootForBake;
          ue5Skel = referenceSkeleton;
        } else {
          const conv = convertCharacterSceneToUe5Core82(referenceRootForBake, { profile: ue5BakeProfile });
          ue5Root = conv.root;
          ue5Skel = conv.skeleton;
        }
      } else {
        const built = buildCanonicalUe5Skeleton(ue5BakeProfile);
        ue5Root = built.root;
        ue5Skel = built.skeleton;
      }
      exportClipList = bakedClips.map((b) => {
        const ret = retargetCanonicalHumanoid(
          human.root,
          human.skeleton.skeleton,
          b.clip,
          ue5Root,
          ue5Skel,
          {
            fps: b.spec.fps ?? primary.spec.fps ?? 30,
            clipName: b.clip.name,
            keepDigitsNeutral: keepDigitsNeutral || b.spec.keepDigitsNeutral === true,
            handMode: keepDigitsNeutral ? 'neutral' : 'source',
            applySoleClearance: false,
            applyGarmentClearance: false,
            trackDrift: false,
          },
        );
        return { clip: ret.clip, extras: b.extras };
      });
      exportSourceSkeleton = ue5Skel;
      exportRefSkeleton = ue5Skel;
    }

    glb = await withSilentStdout(() =>
      exportSkeletonOnlyClipsGlb(
        exportSourceSkeleton,
        exportClipList,
        {
          rig: rigProfile,
          keepDigitsNeutral,
          fps: primary.spec.fps ?? 30,
          referenceSkeleton: exportRefSkeleton,
          postRetargetClip:
            bakeWeaponIk.socket && (bakeWeaponIk.offHandGrip || bakeWeaponIk.offHandSocket)
              ? (retClip, skelRoot, clipIdx) => {
                  const b = bakedClips[clipIdx];
                  if (!b) return;
                  const locked = postSolveTargetGlbOffHandLock(retClip, skelRoot, {
                    spec: b.spec,
                    socket: bakeWeaponIk.socket!,
                    side: bakeParsedSock?.side ?? bakeParsedWR?.side ?? bakeParsedGrip?.side ?? 'R',
                    offHandSocket: bakeWeaponIk.offHandSocket,
                    offHandGrip: bakeWeaponIk.offHandGrip,
                    weaponRig: bakeWeaponIk.weaponRig,
                    aimFrame: bakeWeaponIk.aimFrame,
                  });
                  b.report.warnings.push(...offHandLockWarnings(locked));
                }
              : undefined,
        },
      ),
    );
  } else {
    let exportRoot: Object3D = human.root;
    let exportAnims = bakedClips.map((b) => b.clip);
    if (isUe5Bake) {
      const converted = convertCharacterSceneToUe5Core82(human.root, { profile: ue5BakeProfile });
      exportRoot = converted.root;
      exportAnims = bakedClips.map((b) =>
        retargetCanonicalHumanoid(
          human.root,
          human.skeleton.skeleton,
          b.clip,
          converted.root,
          converted.skeleton,
          {
            fps: b.spec.fps ?? primary.spec.fps ?? 30,
            clipName: b.clip.name,
            keepDigitsNeutral: keepDigitsNeutral || b.spec.keepDigitsNeutral === true,
            handMode: keepDigitsNeutral ? 'neutral' : 'source',
            applySoleClearance: false,
            applyGarmentClearance: false,
            trackDrift: false,
          },
        ).clip,
      );
    }
    const rawGlb = await exportGLB(exportRoot, {
      animations: exportAnims,
      onlyVisible: Boolean(params.onlyVisible || params.headless),
      maxWeights: isUe5Bake ? 4 : typeof params.maxWeights === 'number' && params.maxWeights > 0 ? Math.round(params.maxWeights) : undefined,
    });
    glb = patchGlbExtras(rawGlb, {
      ...(isUe5Bake ? { assetExtras: { rigProfile, contractVersion: 'humanoid-v2', boneCount: rigProfile === 'ue5-fps-72' ? 72 : 82 } } : {}),
      animationExtras: bakedClips.map((b) => b.extras),
    });
  }

  const outAbs = path.resolve(out);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, Buffer.from(glb));

  // Write marks/events/cameraImpulses sidecar if any clip carries them
  let marksOut: string | undefined;
  const hasMarksOrEvents = bakedClips.some(
    (b) =>
      (b.spec.marks && Object.keys(b.spec.marks).length > 0) ||
      (b.spec.events && b.spec.events.length > 0) ||
      (b.spec.cameraImpulses && b.spec.cameraImpulses.length > 0),
  );
  if (hasMarksOrEvents) {
    marksOut = outAbs.replace(/\.glb$/i, '.marks.json');
    const sidecarDoc = {
      schema: 'motion-marks/1',
      rig: skeletonOnly ? rigProfile : primary.report.rig,
      clips: bakedClips.map((b) => ({
        id: b.report.id,
        name: b.clip.name,
        duration: b.clip.duration,
        marks: b.spec.marks ?? {},
        events: b.spec.events ?? [],
        ...(b.spec.cameraImpulses && b.spec.cameraImpulses.length > 0
          ? { cameraImpulses: b.spec.cameraImpulses }
          : {}),
      })),
    };
    fs.writeFileSync(marksOut, JSON.stringify(sidecarDoc, null, 2) + '\n', 'utf8');
  }

  let specOut: string | undefined;
  if (typeof params.specOut === 'string' && params.specOut && bakedClips.length === 1) {
    specOut = path.resolve(params.specOut);
    if (specOut !== primary.specPath) {
      fs.mkdirSync(path.dirname(specOut), { recursive: true });
      fs.writeFileSync(specOut, JSON.stringify(primary.spec, null, 2) + '\n', 'utf8');
    }
  }
  return {
    report: primary.report,
    specPath: primary.specPath,
    out: outAbs,
    specOut,
    marksOut,
    skeletonOnly,
    solvedOnReference,
    rig: skeletonOnly ? rigProfile : primary.report.rig,
    bytes: glb.byteLength,
    clip: { name: primary.clip.name, duration: primary.clip.duration, tracks: primary.clip.tracks.length },
    clips: bakedClips.map((b) => ({
      id: b.report.id,
      name: b.clip.name,
      duration: b.clip.duration,
      tracks: b.clip.tracks.length,
    })),
  };
}
