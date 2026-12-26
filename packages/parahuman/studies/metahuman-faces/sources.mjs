// Read UE's stored, evaluated face state. A preset need not have an animation
// rig or a separately exported DNA. The editor itself can stay closed.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { discoverUeRoot, parseDnaBinary } from '../../scripts/metahuman-dna.mjs';

const engine = resolve(process.env.UE_ROOT || discoverUeRoot(), 'Engine');
const plugin = join(engine, 'Plugins/MetaHuman');
const content = join(plugin, 'MetaHumanCharacter/Content');
const template = join(content, 'Face/IdentityTemplate');
const presets = join(content, 'Optional/Presets');
const json = (file) => JSON.parse(readFileSync(join(template, file + '.json'), 'utf8'));

// The StreamingADA plugin stores the original ONNX bytes in NNEModelData.
// Keep this large authoring dependency in the local study pack only.
export function speechModel() {
  const file = join(
    engine,
    'Plugins/Animation/AudioDrivenAnimation/StreamingADA/Content/xsada_face_base_fp32_v2_0_0.uasset',
  );
  if (!existsSync(file)) return;
  const bytes = readFileSync(file),
    marker = bytes.indexOf(Buffer.from('onnx\0'));
  if (marker < 0) return;
  const start = marker + 13;
  return bytes.subarray(start, start + Number(bytes.readBigUInt64LE(marker + 5)));
}

function oodle() {
  if (process.env.UE_OODLE_LIBRARY) return process.env.UE_OODLE_LIBRARY;
  const sdks = join(engine, 'Source/Runtime/OodleDataCompression/Sdks');
  return readdirSync(sdks)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map((v) => join(sdks, v, 'lib/Linux/liboo2corelinux64.so.9'))
    .find(existsSync);
}

function* payloads(bytes, pngOnly = false) {
  const magic = Buffer.from('b7756362', 'hex');
  for (let off = bytes.indexOf(magic); off >= 0; off = bytes.indexOf(magic, off + 4)) {
    const rawSize = Number(bytes.readBigUInt64BE(off + 16));
    const size = Number(bytes.readBigUInt64BE(off + 24));
    if (rawSize < 30705 * 12 || off + size > bytes.length) continue;
    if (bytes[off + 8] === 0) {
      yield bytes.subarray(off + 64, off + size);
      continue;
    }
    if (pngOnly) continue;
    const data = execFileSync(
      'python3',
      [resolve(import.meta.dirname, '../../../../workers/py/metahuman/oodle.py')],
      {
        env: { ...process.env, UE_OODLE_LIBRARY: oodle() },
        input: bytes.subarray(off, off + size),
        maxBuffer: rawSize + 1024,
      },
    );
    yield data;
  }
}

export function maps(name) {
  const frames = [...payloads(readFileSync(join(presets, name + '.uasset')), true)].filter(
    (b) => b.readUInt32BE(0) === 0x89504e47,
  );
  // UE 5.8 stores the synthesized base colour and normal first, followed
  // by a packed cavity map. The latter is not an RGB skin texture.
  return { color: frames[0], normal: frames[1] };
}

function unpackTile(file) {
  const bytes = readFileSync(join(content, file + '.uasset'));
  const [data] = payloads(bytes);
  // This layout is UE 5.8 BGRA8 with a reset every 32 rows. Applying it
  // to a different source would put stripes across the skin.
  if (data?.length !== 2048 * 2048 * 4 || !bytes.includes('TSCF_UEDELTA') || !bytes.includes('TSF_BGRA8'))
    throw Error('Unsupported MetaHuman texture layout in ' + file);
  for (let y = 1; y < 2048; y++)
    if (y % 32) for (let j = y * 8192; j < (y + 1) * 8192; j++) data[j] += data[j - 8192];
  return data;
}
export function bodyMaps() {
  return {
    color: unpackTile('Optional/BodyTextures/T_Skin_V1_Body_BC'),
    normal: unpackTile('Optional/BodyTextures/SurfaceDetail/T_Chr0011_Body_N'),
  };
}
export function dentalMap() {
  return unpackTile('Lookdev_UHM/Teeth/Textures/T_Teeth_BaseColor');
}

function state(name, identifier) {
  for (const data of payloads(readFileSync(join(presets, name + '.uasset')))) {
    // The same package can also contain body and texture payloads.
    if (data.readUInt32LE(0) !== 0x8c3b5f6e) continue;
    const version = data.readUInt32LE(4);
    const end = 12 + data.readUInt32LE(8);
    if (data.toString('utf8', 12, end) !== identifier) continue;
    const regions = data.readUInt32LE(end);
    let offset = end + 4;
    function matrix() {
      const rows = data.readUInt32LE(offset),
        cols = data.readUInt32LE(offset + 4);
      const start = offset + 8;
      offset = start + 4 * rows * cols;
      return new Float32Array(data.buffer, data.byteOffset + start, rows * cols);
    }
    // Reject incompatible layouts rather than mixing another topology's
    // coordinates with the sculpt markers and rig of this model.
    if (version !== 2 && version !== 3) throw Error(name + ' uses face state version ' + version);
    const rotations = [];
    for (let i = 0; i < regions; i++) {
      offset += 4; // scale
      matrix(); // translation
      rotations.push(matrix());
      matrix(); // PCA coefficients
      matrix(); // additional sculpt deltas
    }
    const positions = matrix();
    if (positions.length === 30705 * 3 && regions === 22) return { name, positions, rotations };
  }
  throw Error(name + ': missing compatible evaluated face geometry (' + identifier + ')');
}

function topology(mesh, offset) {
  const triangles = [];
  for (const p of mesh.faces) for (let i = 2; i < p.length; i++) triangles.push(p[0], p[i - 1], p[i]);
  const uv = [];
  for (const i of mesh.lt) uv.push(mesh.tu[i], 1 - mesh.tv[i]);
  return {
    name: mesh.name,
    offset,
    count: mesh.px.length,
    map: Uint16Array.from(mesh.lp),
    uv: Float32Array.from(uv),
    triangles: Uint32Array.from(triangles),
  };
}

// Slice the LOD 0 behavior by input, keeping the products of simultaneous
// controls (e.g. look down + blink). Only the pupil dilation helpers use
// scale channels. Eye meshes here turn rigidly around the two eye joints.
function motion(dna) {
  const { raw, jrx, jry, jrz, psd, groups, rotScale } = dna.face;
  // An authored bilateral performance, in native raw-control units.
  // Positive X is screen right (the character's left) in frontal view.
  const controls = {
    eyeBlink: ['blink', 1],
    eyeLookLeft: ['x', 0.58],
    eyeLookRight: ['x', -0.58],
    eyeLookUp: ['y', 0.56],
    eyeLookDown: ['y', -0.5],
    mouthCornerPull: ['smile', 0.82],
    mouthDimple: ['smile', 0.2],
    eyeCheekRaise: ['smile', 0.52],
    browRaiseOuter: ['smile', 0.16],
    browDown: ['scowl', 0.91],
    eyeSquintInner: ['scowl', 0.55],
    eyeLidPress: ['scowl', 0.24],
    noseWrinkle: ['scowl', 0.19],
    mouthCornerDepress: ['scowl', 0.68],
    mouthPressU: ['scowl', 0.22],
    mouthPressD: ['scowl', 0.22],
    jawOpen: ['jaw', 1],
    jawLeft: ['slide', 0.6],
    jawRight: ['slide', -0.6],
    jawFwd: ['advance', 0.7],
    jawBack: ['advance', -0.7],
    mouthFunnelU: ['round', 1],
    mouthFunnelD: ['round', 1],
    mouthLipsPurseU: ['purse', 1],
    mouthLipsPurseD: ['purse', 1],
    mouthCornerNarrow: ['narrow', 1],
    mouthLipsTowardsU: ['toward', 1],
    mouthLipsTowardsD: ['toward', 1],
    mouthStretch: ['wide', 1],
    mouthUpperLipRaise: ['raise', 1],
    mouthLowerLipDepress: ['drop', 1],
    mouthLowerLipBite: ['bite', 1],
    tongueTipUp: ['tip', 1],
    tongueOut: ['tongue', 1],
    mouthLipsTogetherU: ['seal', 1],
    mouthLipsTogetherD: ['seal', 1],
  };
  const input = raw.map((s) => controls[s.split('.').pop().replace(/[LR]$/, '')]);
  const products = new Map(raw.map((_, i) => [i, [[i, 1]]]));
  psd.rows.forEach((id, i) => {
    if (!products.has(id)) products.set(id, []);
    products.get(id).push([psd.columns[i], psd.weights[i]]);
  });
  const channels = new Map();
  const active = new Set();
  for (const { inputs, outputs, values, lods } of groups) {
    inputs.forEach((id, col) => {
      const product = products.get(id);
      if (!product?.every(([i]) => input[i])) return;
      if (!channels.has(id))
        channels.set(id, { product: product.map(([i, scale]) => [input[i][0], input[i][1] * scale]), rows: [] });
      const { rows } = channels.get(id);
      for (let row = 0; row < lods[0]; row++) {
        const o = outputs[row],
          k = o % 9,
          value = values[row * inputs.length + col];
        if (k >= 6 || !value) continue;
        const joint = Math.floor(o / 9);
        active.add(joint);
        rows.push(6 * joint + k, value * (k < 3 ? dna.unitScale * 1000 : rotScale));
      }
    });
  }
  const joints = Array.from(dna.jointHierarchy, (parent, i) => {
    if (active.has(parent)) active.add(i);
    return [parent, jrx[i] * rotScale, jry[i] * rotScale, jrz[i] * rotScale];
  });
  // Store all original influences of moving joints. The runtime adds
  // weighted displacements, so stationary influences contribute zero.
  const weights = [];
  let offset = joints.length;
  for (const id of [0, 1]) {
    const { skinWeights } = dna.meshes.get(id);
    skinWeights.forEach(({ weights: w, jointIndices }, v) => {
      jointIndices.forEach((i, k) => {
        if (active.has(i) && w[k]) weights.push(v + offset, i, w[k]);
      });
    });
    offset += skinWeights.length;
  }
  return { joints, channels: Array.from(channels.values()), weights };
}

export function sources() {
  const config = json('uemhc_rig_calibration_data');
  const dna = parseDnaBinary(readFileSync(join(plugin, 'MetaHumanCoreTechLib/Content/ArchetypeDNA/SKM_Face.dna')), {
    meshIndices: config.mesh_ids,
    bodyBehavior: false,
    faceBehavior: true,
  });
  let offset = dna.jointNames.length;
  const meshes = config.mesh_ids.map((id) => {
    const mesh = topology(dna.meshes.get(id), offset);
    offset += mesh.count;
    return mesh;
  });
  // Register a falloff on the template once. Mouth and orbital contact
  // extend behind the visible lip and eyelid curves. Moving those hidden
  // folds separately from their opposite surfaces can open a seam.
  const head = dna.meshes.get(0);
  // Semantic attachment indices in the same space as the identity model.
  const landmarks = json('face_landmarks');
  const gizmos = json('landmarks_config');
  const point = (name) => landmarks[name].vID + meshes[0].offset;
  const curve = (name) => landmarks[name].vIDs.map((id) => id + meshes[0].offset);
  // Locate the cutting edge on the template. Each preset has its own
  // tooth positions in the same topology, including mouth projection edits.
  const arch = dna.meshes.get(1);
  const upper = dna.jointNames.indexOf('FACIAL_C_TeethUpper');
  const mandible = dna.jointNames.indexOf('FACIAL_C_TeethLower');
  const dentalIds = arch.skinWeights.map((_, i) => i);
  const incisors = dentalIds.filter(
    (i) =>
      arch.skinWeights[i].jointIndices[0] === upper &&
      Math.abs(arch.px[i] * dna.unitScale) < 0.007 &&
      arch.pz[i] * dna.unitScale > 0.09,
  );
  const edge = Math.min(...incisors.map((i) => arch.py[i]));
  meshes[0].anatomy = {
    incisors: incisors.filter((i) => (arch.py[i] - edge) * dna.unitScale < 0.00025).map((i) => i + meshes[1].offset),
    lowerTeeth: dentalIds
      .filter(
        (i) =>
          arch.skinWeights[i].jointIndices[0] === mandible &&
          arch.skinWeights[i].weights[0] > 0.99999 &&
          arch.pz[i] * dna.unitScale > 0.09,
      )
      .map((i) => i + meshes[1].offset),
    tongue: dentalIds
      .filter((i) => arch.skinWeights[i].jointIndices.some((j) => dna.jointNames[j].includes('Tongue')))
      .map((i) => i + meshes[1].offset),
    eyes: ['L', 'R'].map((side, i) => {
      const key = side.toLowerCase();
      return {
        joint: dna.jointNames.indexOf('FACIAL_' + side + '_Eye'),
        upper: curve('crv_eyelid_upper_' + key),
        lower: curve('crv_eyelid_lower_' + key),
        inner: point('pt_eye_corner_inner_' + key),
        outer: point('pt_eye_corner_outer_' + key),
        mesh: i + 2,
      };
    }),
    upperLip: point('pt_lip_upper_outer_m'),
    brows: ['l', 'r'].map((side) => landmarks['brow_middle_line_' + side].vIDs),
    lowerLip: point('pt_lip_lower_outer_m'),
    seal: [...landmarks.inner_lips.upperlip_zipper, ...landmarks.inner_lips.lowerlip_zipper].map(
      (id) => id + meshes[0].offset,
    ),
    corners: [point('pt_mouth_corner_l'), point('pt_mouth_corner_r')],
    nose: dna.jointNames.indexOf('FACIAL_C_NoseTip'),
    bridge: gizmos.gizmo_nose.vID + meshes[0].offset,
    nostrils: [...curve('crv_nostril_l'), ...curve('crv_nostril_r')],
    earTips: ['L', 'R'].map((side) => gizmos['gizmo_ear_' + side].vID + meshes[0].offset),
    earRoots: [point('pt_ear_heel_l'), point('pt_ear_heel_r')],
    // Ear influences distinguish the pinna from the nearby scalp.
    earWeights: head.skinWeights.map(({ jointIndices, weights }) =>
      Math.round(
        255 * jointIndices.reduce((sum, id, k) => sum + (/_Ear\d*$/.test(dna.jointNames[id]) ? weights[k] : 0), 0),
      ),
    ),
    seam: json('masks_face').neck_seam.map(([i]) => i),
  };
  const fade = (t) => {
    t = Math.min(1, Math.max(0, t));
    return t * t * (3 - 2 * t);
  };
  // The broad cheek controls stop below the orbital rim. For a small
  // under-eye pad follow the actual lower lid instead, tapering through
  // the tissue between the lash line and the upper cheek.
  const lower = meshes[0].anatomy.eyes.flatMap((e) => e.lower.map((v) => v - meshes[0].offset));
  meshes[0].infraorbital = Uint8Array.from(head.px, (value, i) => {
    const y = head.py[i] * 10 - 1470;
    if (y > 18 || y < -30 || head.pz[i] < 4) return 0;
    let d2 = Infinity;
    for (const id of lower)
      d2 = Math.min(
        d2,
        (value - head.px[id]) ** 2 + (head.py[i] - head.py[id]) ** 2 + (head.pz[i] - head.pz[id]) ** 2,
      );
    return Math.round(255 * fade((Math.sqrt(d2) * 10 - 1.75) / 10) * fade((18 - y) / 10));
  });
  meshes[0].mobility = Uint8Array.from(head.px, (value, i) => {
    const x = Math.abs(value * 10),
      y = head.py[i] * 10 - 1470,
      z = head.pz[i] * 10;
    // Continue the fold past the mouth corners with a long shallow
    // transition. A circular mask here leaves a visible ring around the lips.
    const side = fade((x - 26) / 22),
      vertical = fade((Math.abs(y + 46) - 6) / 27);
    const mouth = 1 - (1 - side) * (1 - vertical) * (1 - fade((82 - z) / 30));
    const orbit = Math.hypot((x - 32) / 22, (y - 23) / 12, (z - 90) / 25);
    return Math.round(255 * mouth * fade((orbit - 1) / 0.86));
  });
  const names = readdirSync(presets)
    .filter((f) => f.endsWith('.uasset'))
    .map((f) => f.slice(0, -7))
    .sort();
  const markers = Object.fromEntries(
    Object.entries(gizmos)
      .filter(([k]) => k.startsWith('gizmo_'))
      .map(([k, v]) => [k.slice(6), v.vID + meshes[0].offset]),
  );
  // Eye, lip, ear and neck constraints are registered on the shared skin.
  const fixed = [...meshes[0].anatomy.seam];
  for (const [key, value] of Object.entries(landmarks)) {
    if (value.mesh === 'head_lod0_mesh' && /^crv_(lip|eyelid|ear)/.test(key)) fixed.push(...value.vIDs);
  }
  return {
    names,
    motion: motion(dna),
    meshes,
    markers,
    fixed,
    masks: json('masks_face'),
    read: (name) => state(name, config.version_identifier),
    model: readFileSync(join(template, config.expression_models[config.identity_model_name])),
  };
}
