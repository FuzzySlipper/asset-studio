/**
 * Control profile types for range-limited motion authoring (docs/motion/authoring-v1.md).
 *
 * A profile is plain data. Templates marked `sided: true` are written for the LEFT side
 * using `{S}` (L/R) and `{s}` (l/r) placeholders and expanded for both sides at load.
 */

export type Side = 'L' | 'R';
export type ControlUnit = 'deg' | 'm' | 'norm';
export type ControlGroup = 'body' | 'spine' | 'head' | 'arm' | 'hand' | 'leg';

/** Anatomical axis directions in the profile's body frame. */
export type AxisToken = 'up' | 'down' | 'forward' | 'back' | 'left' | 'right';

/**
 * A rotation axis. Body tokens are given for the left side and mirrored as axial vectors
 * for the right side (forward<->back, up<->down, left/right unchanged).
 */
export type AxisRef =
  | AxisToken
  /** Long axis a->b. With `twist: true` the sign follows the side so + = external rotation / supination. */
  | { limb: [string, string]; twist?: boolean }
  /** Hand frame axes: `flex` bends the fingers toward the palm, `radial` tilts toward the thumb. */
  | { hand: 'flex' | 'radial' };

export interface ControlTemplate {
  id: string;
  label: string;
  group: ControlGroup;
  sided?: boolean;
  unit: ControlUnit;
  min: number;
  max: number;
  /** Value used when a stance or spec doesn't set the control (default 0). */
  neutral?: number;
  /** What a positive value means, in plain words. */
  positive: string;
  description?: string;
}

export interface AxisDriveTemplate {
  control: string;
  axis: AxisRef;
  /** Share of the control applied on this bone (spine/neck chains). Default 1. */
  weight?: number;
  /**
   * Derived contribution from another control (e.g. scapulohumeral rhythm):
   * angle = max(min, value + offset) * scale. Derived drives are not editable on this joint.
   */
  derived?: { scale: number; offset?: number; min?: number };
}

export type JointTemplate =
  | {
      kind: 'axes';
      sided?: boolean;
      bone: string;
      rotate?: AxisDriveTemplate[];
      translate?: { control: string; axis: AxisToken }[];
    }
  | {
      /** One-axis hinge whose axis comes from the rest pose (cross of parent and child limb directions). */
      kind: 'hinge';
      sided?: boolean;
      bone: string;
      control: string;
      chain: [string, string, string];
      /** Axis used when the rest pose is too straight to derive one. */
      fallback: AxisToken;
      /** Rest bend (deg) below which `fallback` is used. Default 15. */
      minRestAngle?: number;
    }
  | {
      /**
       * Ball joint driven by two swing angles plus twist, measured in the carried frame of `frame`.
       * `elevation-plane`: raise from hanging + plane (0 = out to the side, 90 = forward).
       * `flex-abduct`: forward/back flexion + out/in abduction.
       */
      kind: 'swing';
      sided?: boolean;
      bone: string;
      child: string;
      frame: string;
      style: 'elevation-plane' | 'flex-abduct';
      raise: string;
      plane: string;
      twist: string;
    }
  | {
      /** Scalar mapped onto the normalised time of a named clip supplied by the rig adapter. */
      kind: 'clip';
      sided?: boolean;
      control: string;
      clip: string;
      /** When true, multiplies its rest-relative delta on top of any base clip on the same bones. */
      additive?: boolean;
    };

export interface CouplingTemplate {
  /** Range of `control` depends on the current value of `by` (piecewise-linear tables of [by, limit]). */
  kind: 'range-by';
  sided?: boolean;
  control: string;
  by: string;
  min?: Array<[number, number]>;
  max?: Array<[number, number]>;
  note?: string;
}

/** A primitive parameter. Numbers, a side (`L`/`R`/`both`) or a control id. */
export interface PrimitiveParamDef {
  type: 'number' | 'side' | 'control';
  default?: number | string;
  /** Optional parameters without a default may be left out. */
  optional?: boolean;
  description: string;
}

/**
 * Value references inside primitives: a number, `$param` (a parameter), `-$param` (negated),
 * or `@stance` (the control's value in that stance, e.g. `@relaxed`).
 */
export type PrimitiveValue = number | string;

export type PrimitiveTemplate =
  | {
      /** Ease each target control from whatever is underneath to a value over [start, end], then hold. */
      kind: 'ramp';
      description: string;
      sided?: boolean;
      params?: Record<string, PrimitiveParamDef>;
      targets: Array<{ control: string; value: PrimitiveValue }>;
    }
  | {
      /** Cycle controls between `from` and `to` (starting at `from`), faded in and out at the edges. */
      kind: 'oscillate';
      description: string;
      sided?: boolean;
      params?: Record<string, PrimitiveParamDef>;
      channels: Array<{ control: string; from: PrimitiveValue; to: PrimitiveValue }>;
      /** Cycles per second, or `cycles` over the primitive's span. */
      hz?: PrimitiveValue;
      cycles?: PrimitiveValue;
      fade?: PrimitiveValue;
    }
  | {
      /** Lower the pelvis by `drop` metres and solve hip/knee/ankle so the feet stay roughly planted. */
      kind: 'crouch';
      description: string;
      params?: Record<string, PrimitiveParamDef>;
      legs: { thigh: string; calf: string; foot: string };
      controls: { height: string; legRaise: string; knee: string; ankle: string; lean?: string };
    };

/** Collision volumes for the body-overlap check (radii in metres for the reference body). */
export interface CollisionTemplate {
  /** Radii scale with |a - b| / length (e.g. shoulder width). */
  scaleRef?: { a: string; b: string; length: number };
  /**
   * Capsules from `from` to `to` (or to `from` itself when `to` is omitted). `fromOffset`/`toOffset`
   * shift an end in the rest model frame (carried by that bone), e.g. torso volumes sit in front of the spine.
   */
  volumes: Array<{
    id: string;
    sided?: boolean;
    from: string;
    to?: string;
    fromOffset?: [number, number, number];
    toOffset?: [number, number, number];
    radius: number;
    /** Fraction of the segment near `from` to skip (the joint it shares with the body). */
    ignoreStart?: number;
  }>;
  /** Volume pairs to test. `{S}` = this side, `{O}` = the other side. */
  pairs: Array<{ a: string; b: string; sided?: boolean }>;
  /** Penetration (m) below which contact is ignored. */
  tolerance?: number;
}

export interface ControlProfileDef {
  id: string;
  label: string;
  /** Rig profile id this control profile targets (e.g. `parahuman-mpfb-123-v1`). */
  rig: string;
  /** Body frame in the rig's model space. */
  bodyFrame: { up: [number, number, number]; forward: [number, number, number]; left: [number, number, number] };
  /** Bones that define each hand frame (templated with `{s}`). */
  handFrame?: { wrist: string; middle: string; index: string; pinky: string };
  controls: ControlTemplate[];
  joints: JointTemplate[];
  couplings: CouplingTemplate[];
  /** Named stances: control values (templated keys allowed, `{S}` expands to both sides). */
  stances: Record<string, Record<string, number>>;
  primitives?: Record<string, PrimitiveTemplate>;
  collision?: CollisionTemplate;
}

/** Expanded (concrete) control. */
export interface ControlDef extends Omit<ControlTemplate, 'sided'> {
  side?: Side;
  neutral: number;
}

export type JointDef = JointTemplate & { side?: Side };
export type CouplingDef = CouplingTemplate & { side?: Side };

export interface ControlProfile {
  id: string;
  label: string;
  rig: string;
  bodyFrame: ControlProfileDef['bodyFrame'];
  handFrames: Partial<Record<Side, { wrist: string; middle: string; index: string; pinky: string }>>;
  controls: ControlDef[];
  controlById: ReadonlyMap<string, ControlDef>;
  joints: JointDef[];
  couplings: CouplingDef[];
  stances: Record<string, Record<string, number>>;
  primitives: Record<string, PrimitiveTemplate>;
  collision?: CollisionTemplate;
}

export type ControlValues = Record<string, number>;
