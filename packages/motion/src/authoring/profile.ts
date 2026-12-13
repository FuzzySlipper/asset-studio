import type {
  AxisRef,
  AxisToken,
  ControlDef,
  ControlProfile,
  ControlProfileDef,
  CouplingDef,
  JointDef,
  JointTemplate,
  Side,
} from './types.js';

const SIDES: Side[] = ['L', 'R'];

function sub(text: string, side: Side): string {
  return text.replace(/\{S\}/g, side).replace(/\{s\}/g, side.toLowerCase());
}

/** Mirror a left-side rotation axis to the right side (axial vector reflection across the sagittal plane). */
export function mirrorAxisToken(token: AxisToken): AxisToken {
  switch (token) {
    case 'forward': return 'back';
    case 'back': return 'forward';
    case 'up': return 'down';
    case 'down': return 'up';
    default: return token;
  }
}

function sideAxis(axis: AxisRef, side: Side): AxisRef {
  if (typeof axis === 'string') return side === 'L' ? axis : mirrorAxisToken(axis);
  if ('limb' in axis) return { ...axis, limb: [sub(axis.limb[0], side), sub(axis.limb[1], side)] };
  return axis;
}

function expandJoint(j: JointTemplate, side: Side): JointDef {
  switch (j.kind) {
    case 'axes':
      return {
        ...j,
        side,
        bone: sub(j.bone, side),
        rotate: j.rotate?.map((d) => ({ ...d, control: sub(d.control, side), axis: sideAxis(d.axis, side) })),
        translate: j.translate?.map((t) => ({
          control: sub(t.control, side),
          axis: side === 'L' ? t.axis : mirrorAxisToken(t.axis),
        })),
      };
    case 'hinge':
      return {
        ...j,
        side,
        bone: sub(j.bone, side),
        control: sub(j.control, side),
        chain: [sub(j.chain[0], side), sub(j.chain[1], side), sub(j.chain[2], side)],
        fallback: side === 'L' ? j.fallback : mirrorAxisToken(j.fallback),
      };
    case 'swing':
      return {
        ...j,
        side,
        bone: sub(j.bone, side),
        child: sub(j.child, side),
        frame: sub(j.frame, side),
        raise: sub(j.raise, side),
        plane: sub(j.plane, side),
        twist: sub(j.twist, side),
      };
    case 'clip':
      return { ...j, side, control: sub(j.control, side), clip: sub(j.clip, side) };
  }
}

/** Expand `{S}`/`{s}` templates into concrete per-side controls, joints, couplings and stances. */
export function expandProfile(def: ControlProfileDef): ControlProfile {
  const controls: ControlDef[] = [];
  for (const c of def.controls) {
    const { sided, ...rest } = c;
    if (sided) {
      for (const side of SIDES) {
        controls.push({ ...rest, id: sub(c.id, side), label: `${side === 'L' ? 'Left' : 'Right'} ${c.label}`, side, neutral: c.neutral ?? 0 });
      }
    } else {
      controls.push({ ...rest, neutral: c.neutral ?? 0 });
    }
  }
  const controlById = new Map(controls.map((c) => [c.id, c]));
  if (controlById.size !== controls.length) throw new Error(`profile ${def.id}: duplicate control ids`);

  const joints: JointDef[] = [];
  for (const j of def.joints) {
    if (j.sided) for (const side of SIDES) joints.push(expandJoint(j, side));
    else joints.push({ ...j } as JointDef);
  }

  const couplings: CouplingDef[] = [];
  for (const c of def.couplings) {
    if (c.sided) {
      for (const side of SIDES) couplings.push({ ...c, side, control: sub(c.control, side), by: sub(c.by, side) });
    } else {
      couplings.push({ ...c });
    }
  }

  const stances: Record<string, Record<string, number>> = {};
  for (const [name, values] of Object.entries(def.stances)) {
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(values)) {
      if (k.includes('{S}')) for (const side of SIDES) out[sub(k, side)] = v;
      else out[k] = v;
    }
    stances[name] = out;
  }

  // Validate references so typos in profile data fail loudly.
  const check = (id: string, where: string) => {
    if (!controlById.has(id)) throw new Error(`profile ${def.id}: ${where} references unknown control ${id}`);
  };
  for (const j of joints) {
    if (j.kind === 'axes') {
      j.rotate?.forEach((d) => check(d.control, `joint ${j.bone}`));
      j.translate?.forEach((t) => check(t.control, `joint ${j.bone}`));
    } else if (j.kind === 'hinge') check(j.control, `joint ${j.bone}`);
    else if (j.kind === 'swing') [j.raise, j.plane, j.twist].forEach((id) => check(id, `joint ${j.bone}`));
    else check(j.control, `clip joint ${j.clip}`);
  }
  for (const c of couplings) {
    check(c.control, 'coupling');
    check(c.by, 'coupling');
  }
  for (const [name, values] of Object.entries(stances)) for (const id of Object.keys(values)) check(id, `stance ${name}`);

  const handFrames: ControlProfile['handFrames'] = {};
  if (def.handFrame) {
    for (const side of SIDES) {
      handFrames[side] = {
        wrist: sub(def.handFrame.wrist, side),
        middle: sub(def.handFrame.middle, side),
        index: sub(def.handFrame.index, side),
        pinky: sub(def.handFrame.pinky, side),
      };
    }
  }

  return {
    id: def.id,
    label: def.label,
    rig: def.rig,
    bodyFrame: def.bodyFrame,
    handFrames,
    controls,
    controlById,
    joints,
    couplings,
    stances,
    primitives: def.primitives ?? {},
    collision: def.collision,
  };
}

/** Piecewise-linear lookup in a sorted [x, y] table, clamped at the ends. */
export function lookupTable(table: Array<[number, number]>, x: number): number {
  if (table.length === 0) return NaN;
  if (x <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++) {
    const [x1, y1] = table[i];
    if (x <= x1) {
      const [x0, y0] = table[i - 1];
      const t = x1 === x0 ? 1 : (x - x0) / (x1 - x0);
      return y0 + (y1 - y0) * t;
    }
  }
  return table[table.length - 1][1];
}
