// Body DNA 2.5 has one quaternion driver per interpolative RBF and one
// pose control per non-neutral target. Join the control tables at pack time
// so the browser only needs target transforms and joint names.
export function readBodyBehavior({ section, raw, joints, lodMap, f32, u16, u32, str, vec, u16vec, fvec, rotScale }) {
  if (!section('rbfb')) return;
  const ids = () => Array.from(u16vec());
  const driver = (inputs) => raw[inputs[0]].split('.')[0];
  lodMap();
  const solvers = vec(() => {
    u32(); // byte length
    const name = str();
    const inputs = ids(),
      poses = ids(),
      targets = Array.from(fvec());
    const radius = f32() * rotScale,
      threshold = f32();
    const type = u16(),
      automatic = u16(),
      distance = u16(),
      normalize = u16(),
      kernel = u16(),
      axis = u16();
    return {
      name,
      inputs,
      poses,
      targets,
      radius: automatic === 0 ? 0 : radius,
      threshold,
      type,
      distance,
      normalize,
      kernel,
      axis,
    };
  });
  const scales = vec(() => {
    str();
    return f32();
  });
  if (!section('rbfe')) return;
  vec(str); // pose control names
  const routes = vec(() => ({ from: ids(), to: ids(), weights: fvec() }));

  if (!section('bhvr')) return;
  u16(); // PSD count
  u16vec();
  u16vec();
  fvec();
  fvec();
  fvec();
  fvec(); // GUI controls
  u16vec();
  u16vec();
  fvec(); // PSD matrix
  u16();
  u16(); // joint matrix dimensions
  const groups = vec(() => {
    u16vec(); // number of active rows at each LOD
    return { inputs: ids(), outputs: ids(), values: Array.from(fvec()), indices: ids() };
  });

  const rbf = [];
  for (const s of solvers) {
    const { name, inputs, poses, targets, radius, threshold, type, distance, normalize, kernel, axis } = s;
    const controls = poses.slice(1).map((p) => routes[p].to[0]);
    const group = groups.find(
      (g) => g.inputs.length === controls.length && g.inputs.every((c, i) => c === controls[i]),
    );
    const direct = poses.every(
      (p) => scales[p] === 1 && !routes[p].from.length && routes[p].to.length === 1 && routes[p].weights[0] === 1,
    );
    // The fixed compatibility and combined archetypes store nine rows per
    // joint (translation, Euler rotation and scale), all in the same order.
    if (
      !direct ||
      !group ||
      group.outputs.length !== group.indices.length * 9 ||
      !group.outputs.every((o, i) => o === group.indices[Math.floor(i / 9)] * 9 + (i % 9)) ||
      inputs.length !== 4 ||
      type !== 1 ||
      ![1, 2, 3].includes(distance) ||
      ![0, 2].includes(kernel)
    ) {
      console.warn('[metahuman] unsupported driver layout, leaving its helpers at rest:', name);
      continue;
    }
    rbf.push({
      driver: driver(inputs),
      targets,
      radius,
      threshold,
      distance,
      normalize: Boolean(normalize),
      linear: kernel === 2,
      axis,
      outputs: group.indices.map((i) => joints[i]),
      values: group.values,
    });
  }

  const chain = () => {
    const weights = Array.from(fvec()),
      outputs = ids().map((i) => joints[i]);
    return { weights, outputs, driver: driver(ids()), axis: u16() };
  };
  const [twists, swings] = section('twsw') ? [vec(chain), vec(chain)] : [[], []];
  return { rbf, twists, swings, rotScale };
}
