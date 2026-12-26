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

function oodle() {
  if (process.env.UE_OODLE_LIBRARY) return process.env.UE_OODLE_LIBRARY;
  const sdks = join(engine, 'Source/Runtime/OodleDataCompression/Sdks');
  return readdirSync(sdks)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map((v) => join(sdks, v, 'lib/Linux/liboo2corelinux64.so.9'))
    .find(existsSync);
}

function state(name, identifier) {
  const bytes = readFileSync(join(presets, name + '.uasset'));
  const magic = Buffer.from('b7756362', 'hex');
  for (let off = bytes.indexOf(magic); off >= 0; off = bytes.indexOf(magic, off + 4)) {
    const rawSize = Number(bytes.readBigUInt64BE(off + 16));
    const size = Number(bytes.readBigUInt64BE(off + 24));
    if (rawSize < 30705 * 12 || off + size > bytes.length) continue;
    const data = execFileSync(
      'python3',
      [resolve(import.meta.dirname, '../../../../workers/py/metahuman/oodle.py')],
      {
        env: { ...process.env, UE_OODLE_LIBRARY: oodle() },
        input: bytes.subarray(off, off + size),
        maxBuffer: rawSize + 1024,
      },
    );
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

export function sources() {
  const config = json('uemhc_rig_calibration_data');
  const dna = parseDnaBinary(readFileSync(join(plugin, 'MetaHumanCoreTechLib/Content/ArchetypeDNA/SKM_Face.dna')), {
    meshIndices: config.mesh_ids,
    bodyBehavior: false,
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
  const fade = (t) => {
    t = Math.min(1, Math.max(0, t));
    return t * t * (3 - 2 * t);
  };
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
    Object.entries(json('landmarks_config'))
      .filter(([k]) => k.startsWith('gizmo_'))
      .map(([k, v]) => [k.slice(6), v.vID + meshes[0].offset]),
  );
  // Eye, lip, ear and neck constraints are registered on the shared skin.
  const fixed = [...json('masks_face').neck_seam.map(([id]) => id)];
  for (const [key, value] of Object.entries(json('face_landmarks'))) {
    if (value.mesh === 'head_lod0_mesh' && /^crv_(lip|eyelid|ear)/.test(key)) fixed.push(...value.vIDs);
  }
  return {
    names,
    meshes,
    markers,
    fixed,
    read: (name) => state(name, config.version_identifier),
    model: readFileSync(join(template, config.expression_models[config.identity_model_name])),
  };
}
