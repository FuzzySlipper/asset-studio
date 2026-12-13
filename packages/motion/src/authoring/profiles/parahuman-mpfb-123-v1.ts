import type { ControlProfileDef } from '../types.js';

/**
 * Range-limited controls for the default Parahuman (MPFB2 123-bone) rig.
 * Model space: +Y up, +Z forward (the character faces +Z), +X is the character's left.
 * Sided entries are written for the left side; the right side is mirrored.
 * Ranges start from standard human range-of-motion tables (see docs/motion/authoring-v1.md).
 */
export const PARAHUMAN_MPFB_123_V1: ControlProfileDef = {
  id: 'parahuman-mpfb-123-v1',
  label: 'Parahuman (MPFB2 123-bone)',
  rig: 'parahuman-mpfb-123-v1',
  bodyFrame: { up: [0, 1, 0], forward: [0, 0, 1], left: [1, 0, 0] },
  handFrame: { wrist: 'hand_{s}', middle: 'middle_01_{s}', index: 'index_01_{s}', pinky: 'pinky_01_{s}' },

  controls: [
    // Body & pelvis
    { id: 'body.turn', label: 'Body turn', group: 'body', unit: 'deg', min: -180, max: 180, positive: 'turn to the left' },
    { id: 'pelvis.height', label: 'Pelvis height', group: 'body', unit: 'm', min: -0.5, max: 0.6, positive: 'rise (+ = jump, negative = drop/crouch)' },
    { id: 'pelvis.shift', label: 'Pelvis shift', group: 'body', unit: 'm', min: -0.1, max: 0.1, positive: 'shift to the left' },
    { id: 'pelvis.tilt', label: 'Pelvis tilt', group: 'body', unit: 'deg', min: -15, max: 25, positive: 'tip forward' },
    { id: 'pelvis.roll', label: 'Pelvis roll', group: 'body', unit: 'deg', min: -15, max: 15, positive: 'left hip up' },
    // Spine & head
    { id: 'spine.bend', label: 'Spine bend', group: 'spine', unit: 'deg', min: -25, max: 80, positive: 'bend forward' },
    { id: 'spine.lean', label: 'Spine lean', group: 'spine', unit: 'deg', min: -35, max: 35, positive: 'lean to the left' },
    { id: 'spine.twist', label: 'Spine twist', group: 'spine', unit: 'deg', min: -45, max: 45, positive: 'turn chest to the left' },
    { id: 'head.nod', label: 'Head nod', group: 'head', unit: 'deg', min: -60, max: 50, positive: 'chin down' },
    { id: 'head.tilt', label: 'Head tilt', group: 'head', unit: 'deg', min: -45, max: 45, positive: 'ear to left shoulder' },
    { id: 'head.turn', label: 'Head turn', group: 'head', unit: 'deg', min: -80, max: 80, positive: 'look left' },
    // Arms
    { id: '{S}.shrug', label: 'shrug', group: 'arm', sided: true, unit: 'deg', min: -10, max: 40, positive: 'shoulder up' },
    { id: '{S}.shoulder.reach', label: 'shoulder reach', group: 'arm', sided: true, unit: 'deg', min: -20, max: 25, positive: 'shoulder forward' },
    {
      id: '{S}.arm.raise', label: 'arm raise', group: 'arm', sided: true, unit: 'deg', min: 0, max: 180,
      positive: 'raise the arm (0 = hanging, 90 = horizontal, 180 = overhead)',
    },
    {
      id: '{S}.arm.direction', label: 'arm direction', group: 'arm', sided: true, unit: 'deg', min: -60, max: 135,
      positive: 'direction of the raise: -60 behind, 0 out to the side, 90 forward, 135 across the body',
    },
    { id: '{S}.arm.twist', label: 'arm twist', group: 'arm', sided: true, unit: 'deg', min: -70, max: 90, positive: 'rotate the upper arm outward (external)' },
    { id: '{S}.elbow.bend', label: 'elbow bend', group: 'arm', sided: true, unit: 'deg', min: 0, max: 150, positive: 'bend the elbow (0 = straight)' },
    { id: '{S}.forearm.turn', label: 'forearm turn', group: 'hand', sided: true, unit: 'deg', min: -80, max: 80, positive: 'turn the palm up (supination)' },
    { id: '{S}.wrist.bend', label: 'wrist bend', group: 'hand', sided: true, unit: 'deg', min: -70, max: 80, positive: 'bend the palm toward the forearm' },
    { id: '{S}.wrist.tilt', label: 'wrist tilt', group: 'hand', sided: true, unit: 'deg', min: -30, max: 20, positive: 'tilt toward the thumb' },
    { id: '{S}.hand.curl', label: 'hand curl', group: 'hand', sided: true, unit: 'norm', min: 0, max: 1, positive: 'close the hand (0 = open, 1 = fist)' },
    { id: '{S}.hand.spread', label: 'hand spread', group: 'hand', sided: true, unit: 'norm', min: -1, max: 1, neutral: 0, positive: 'splay fingers wide (-1 = fingers together, relaxed at side; 0 = rest; +1 = splayed)' },
    { id: '{S}.hand.trigger', label: 'trigger finger', group: 'hand', sided: true, unit: 'norm', min: -1, max: 1, neutral: 0, positive: 'independent index finger (-1 = straight along guard, 0 = follows hand curl, +1 = squeezed on trigger)' },
    { id: '{S}.hand.thumb', label: 'thumb oppose', group: 'hand', sided: true, unit: 'norm', min: -1, max: 1, neutral: 0, positive: 'thumb opposition (-1 = abducted open, 0 = follows hand curl, +1 = opposed/pinched across palm)' },
    // Legs
    { id: '{S}.leg.raise', label: 'leg raise', group: 'leg', sided: true, unit: 'deg', min: -30, max: 120, positive: 'thigh forward (negative = back)' },
    { id: '{S}.leg.out', label: 'leg out', group: 'leg', sided: true, unit: 'deg', min: -30, max: 45, positive: 'thigh out to the side' },
    { id: '{S}.leg.twist', label: 'leg twist', group: 'leg', sided: true, unit: 'deg', min: -40, max: 45, positive: 'turn the toes out' },
    { id: '{S}.knee.bend', label: 'knee bend', group: 'leg', sided: true, unit: 'deg', min: 0, max: 135, positive: 'bend the knee (0 = straight)' },
    { id: '{S}.ankle.bend', label: 'ankle bend', group: 'leg', sided: true, unit: 'deg', min: -50, max: 40, positive: 'toes up (negative = point); up to 40 under body weight (crouching)' },
    { id: '{S}.ankle.tilt', label: 'ankle tilt', group: 'leg', sided: true, unit: 'deg', min: -15, max: 35, positive: 'sole turns inward' },
    { id: '{S}.toes.bend', label: 'toes bend', group: 'leg', sided: true, unit: 'deg', min: -30, max: 60, positive: 'toes up' },
  ],

  joints: [
    { kind: 'axes', bone: 'Root', rotate: [{ control: 'body.turn', axis: 'up' }] },
    {
      kind: 'axes',
      bone: 'pelvis',
      rotate: [
        { control: 'pelvis.tilt', axis: 'left' },
        { control: 'pelvis.roll', axis: 'forward' },
      ],
      translate: [
        { control: 'pelvis.height', axis: 'up' },
        { control: 'pelvis.shift', axis: 'left' },
      ],
    },
    ...(
      [
        ['spine_01', 0.2],
        ['spine_02', 0.25],
        ['spine_03', 0.3],
        ['spine_04', 0.25],
      ] as const
    ).map(([bone, weight]) => ({
      kind: 'axes' as const,
      bone,
      rotate: [
        { control: 'spine.bend', axis: 'left' as const, weight },
        { control: 'spine.lean', axis: 'back' as const, weight },
        { control: 'spine.twist', axis: 'up' as const, weight },
      ],
    })),
    ...(
      [
        ['neck_01', 0.6],
        ['head', 0.4],
      ] as const
    ).map(([bone, weight]) => ({
      kind: 'axes' as const,
      bone,
      rotate: [
        { control: 'head.nod', axis: 'left' as const, weight },
        { control: 'head.tilt', axis: 'back' as const, weight },
        { control: 'head.turn', axis: 'up' as const, weight },
      ],
    })),
    {
      kind: 'axes',
      sided: true,
      bone: 'clavicle_{s}',
      rotate: [
        { control: '{S}.shrug', axis: 'forward' },
        // Scapulohumeral rhythm: part of a high arm raise comes from the shoulder girdle.
        { control: '{S}.arm.raise', axis: 'forward', derived: { scale: 0.25, offset: -30, min: 0 } },
        { control: '{S}.shoulder.reach', axis: 'down' },
      ],
    },
    {
      kind: 'swing',
      sided: true,
      bone: 'upperarm_{s}',
      child: 'lowerarm_{s}',
      frame: 'spine_04',
      style: 'elevation-plane',
      raise: '{S}.arm.raise',
      plane: '{S}.arm.direction',
      twist: '{S}.arm.twist',
    },
    {
      kind: 'hinge',
      sided: true,
      bone: 'lowerarm_{s}',
      control: '{S}.elbow.bend',
      chain: ['upperarm_{s}', 'lowerarm_{s}', 'hand_{s}'],
      fallback: 'right',
    },
    {
      // MPFB lowerarm twist bones follow the hand, so pronation/supination is driven on the hand bone.
      kind: 'axes',
      sided: true,
      bone: 'hand_{s}',
      rotate: [
        { control: '{S}.forearm.turn', axis: { limb: ['hand_{s}', 'middle_01_{s}'], twist: true } },
        { control: '{S}.wrist.bend', axis: { hand: 'flex' } },
        { control: '{S}.wrist.tilt', axis: { hand: 'radial' } },
      ],
    },
    { kind: 'clip', sided: true, control: '{S}.hand.curl', clip: 'hand.close.{S}' },
    { kind: 'clip', sided: true, control: '{S}.hand.spread', clip: 'hand.spread.{S}', additive: true },
    { kind: 'clip', sided: true, control: '{S}.hand.trigger', clip: 'hand.trigger.{S}', additive: true },
    { kind: 'clip', sided: true, control: '{S}.hand.thumb', clip: 'hand.thumb.{S}', additive: true },
    {
      kind: 'swing',
      sided: true,
      bone: 'thigh_{s}',
      child: 'calf_{s}',
      frame: 'pelvis',
      style: 'flex-abduct',
      raise: '{S}.leg.raise',
      plane: '{S}.leg.out',
      twist: '{S}.leg.twist',
    },
    {
      kind: 'hinge',
      sided: true,
      bone: 'calf_{s}',
      control: '{S}.knee.bend',
      chain: ['thigh_{s}', 'calf_{s}', 'foot_{s}'],
      fallback: 'left',
    },
    {
      kind: 'axes',
      sided: true,
      bone: 'foot_{s}',
      rotate: [
        { control: '{S}.ankle.bend', axis: 'right' },
        { control: '{S}.ankle.tilt', axis: 'back' },
      ],
    },
    { kind: 'axes', sided: true, bone: 'ball_{s}', rotate: [{ control: '{S}.toes.bend', axis: 'right' }] },
  ],

  couplings: [
    {
      kind: 'range-by',
      sided: true,
      control: '{S}.arm.raise',
      by: '{S}.arm.direction',
      max: [[-60, 60], [-30, 120], [0, 180], [100, 180], [135, 130]],
      min: [[-60, 0], [90, 0], [110, 25], [135, 40]],
      note: 'Shoulder cone: limited raise behind the body; across the body the arm must lift to clear the chest.',
    },
    {
      kind: 'range-by',
      sided: true,
      control: '{S}.arm.twist',
      by: '{S}.arm.raise',
      min: [[0, -70], [90, -45], [180, -30]],
      note: 'Internal rotation narrows as the arm goes up.',
    },
    {
      kind: 'range-by',
      sided: true,
      control: '{S}.leg.raise',
      by: '{S}.knee.bend',
      max: [[0, 90], [60, 120]],
      note: 'Hamstrings: a straight-knee leg raise stops around 90 degrees.',
    },
    {
      kind: 'range-by',
      sided: true,
      control: '{S}.hand.spread',
      by: '{S}.hand.curl',
      min: [[0, -1], [0.75, -0.8], [1, 0]],
      max: [[0, 1], [0.5, 0.8], [0.85, 0.2], [1, 0]],
      note: 'Fingers pack into a closed fist; spread narrows as hand curl approaches 1.',
    },
  ],

  stances: {
    relaxed: {
      '{S}.arm.raise': 8,
      '{S}.arm.direction': 20,
      '{S}.elbow.bend': 12,
      '{S}.hand.curl': 0.2,
      '{S}.hand.spread': -0.7,
    },
  },

  primitives: {
    'arm.raise': {
      kind: 'ramp',
      sided: true,
      description: 'Raise the arm to a height (0 hanging, 90 horizontal, 180 overhead) in a direction (0 side, 90 forward).',
      params: {
        raise: { type: 'number', default: 90, description: 'arm.raise target (deg)' },
        direction: { type: 'number', default: 20, description: 'arm.direction target (deg)' },
      },
      targets: [
        { control: '{S}.arm.raise', value: '$raise' },
        { control: '{S}.arm.direction', value: '$direction' },
      ],
    },
    'arm.lower': {
      kind: 'ramp',
      sided: true,
      description: 'Return the arm to the relaxed stance.',
      targets: [
        { control: '{S}.arm.raise', value: '@relaxed' },
        { control: '{S}.arm.direction', value: '@relaxed' },
        { control: '{S}.arm.twist', value: '@relaxed' },
        { control: '{S}.elbow.bend', value: '@relaxed' },
      ],
    },
    'elbow.bend': {
      kind: 'ramp',
      sided: true,
      description: 'Bend the elbow to an angle.',
      params: { bend: { type: 'number', default: 90, description: 'elbow.bend target (deg)' } },
      targets: [{ control: '{S}.elbow.bend', value: '$bend' }],
    },
    'hand.open': {
      kind: 'ramp',
      sided: true,
      description: 'Open the hand.',
      targets: [{ control: '{S}.hand.curl', value: 0 }],
    },
    'hand.close': {
      kind: 'ramp',
      sided: true,
      description: 'Close the hand (1 = fist).',
      params: { amount: { type: 'number', default: 1, description: 'hand.curl target (0-1)' } },
      targets: [{ control: '{S}.hand.curl', value: '$amount' }],
    },
    'head.nod': {
      kind: 'oscillate',
      description: 'Nod: chin down and back up.',
      params: {
        depth: { type: 'number', default: 15, description: 'how far the chin drops (deg)' },
        hz: { type: 'number', default: 2, description: 'nods per second' },
      },
      channels: [{ control: 'head.nod', from: 0, to: '$depth' }],
      hz: '$hz',
    },
    'head.shake': {
      kind: 'oscillate',
      description: 'Shake the head side to side.',
      params: {
        amount: { type: 'number', default: 25, description: 'turn to each side (deg)' },
        hz: { type: 'number', default: 2, description: 'shakes per second' },
      },
      channels: [{ control: 'head.turn', from: '-$amount', to: '$amount' }],
      hz: '$hz',
    },
    'spine.breathe': {
      kind: 'oscillate',
      description: 'Subtle breathing: chest lifts, shoulders rise slightly.',
      params: {
        depth: { type: 'number', default: 2, description: 'size of the breath (deg)' },
        hz: { type: 'number', default: 0.25, description: 'breaths per second' },
      },
      channels: [
        { control: 'spine.bend', from: 0, to: '-$depth' },
        { control: 'L.shrug', from: 0, to: '$depth' },
        { control: 'R.shrug', from: 0, to: '$depth' },
      ],
      hz: '$hz',
    },
    shrug: {
      kind: 'oscillate',
      description: 'Shrug: both shoulders up and back down once over the span.',
      params: { height: { type: 'number', default: 25, description: 'shrug height (deg)' } },
      channels: [
        { control: 'L.shrug', from: 0, to: '$height' },
        { control: 'R.shrug', from: 0, to: '$height' },
      ],
      cycles: 1,
      fade: 0,
    },
    oscillate: {
      kind: 'oscillate',
      description: 'Cycle any control between two values (waving, bouncing, typing).',
      params: {
        control: { type: 'control', description: 'control id' },
        from: { type: 'number', description: 'start value' },
        to: { type: 'number', description: 'other end of the cycle' },
        hz: { type: 'number', default: 2, description: 'cycles per second' },
        fade: { type: 'number', default: 0.15, description: 'fade in/out time (s)' },
      },
      channels: [{ control: '$control', from: '$from', to: '$to' }],
      hz: '$hz',
      fade: '$fade',
    },
    crouch: {
      kind: 'crouch',
      description:
        'Drop the pelvis and bend hips, knees and ankles together so the feet stay roughly planted. ' +
        'Drops beyond ~0.15 m (default body) need more than 40 deg of ankle bend; the ankle clamp is reported.',
      params: {
        drop: { type: 'number', default: 0.15, description: 'pelvis drop (m)' },
        lean: { type: 'number', optional: true, description: 'spine bend (deg); default 40% of the hip bend' },
      },
      legs: { thigh: 'thigh_{s}', calf: 'calf_{s}', foot: 'foot_{s}' },
      controls: { height: 'pelvis.height', legRaise: '{S}.leg.raise', knee: '{S}.knee.bend', ankle: '{S}.ankle.bend', lean: 'spine.bend' },
    },
  },

  collision: {
    // Inner "core" volumes: they under-estimate flesh so resting contact (hand against thigh, hand on chest)
    // isn't flagged, only limbs passing into the body. The spine runs near the back of the torso, so the
    // torso volumes sit ~4.5 cm in front of it (measured from the default body mesh).
    scaleRef: { a: 'upperarm_l', b: 'upperarm_r', length: 0.365 },
    tolerance: 0.01,
    volumes: [
      { id: 'head', from: 'head', toOffset: [0, 0.17, 0.02], radius: 0.085 },
      { id: 'chest', from: 'spine_03', to: 'neck_01', fromOffset: [0, 0, 0.045], toOffset: [0, 0, 0.03], radius: 0.085 },
      { id: 'abdomen', from: 'spine_01', to: 'spine_03', fromOffset: [0, 0, 0.045], toOffset: [0, 0, 0.045], radius: 0.085 },
      { id: 'pelvis', from: 'thigh_l', to: 'thigh_r', radius: 0.07 },
      { id: '{S}.upperarm', sided: true, from: 'upperarm_{s}', to: 'lowerarm_{s}', radius: 0.035, ignoreStart: 0.3 },
      { id: '{S}.forearm', sided: true, from: 'lowerarm_{s}', to: 'hand_{s}', radius: 0.03 },
      { id: '{S}.hand', sided: true, from: 'hand_{s}', to: 'middle_01_{s}', radius: 0.025 },
      { id: '{S}.thigh', sided: true, from: 'thigh_{s}', to: 'calf_{s}', radius: 0.055, ignoreStart: 0.2 },
      { id: '{S}.shin', sided: true, from: 'calf_{s}', to: 'foot_{s}', radius: 0.045 },
    ],
    pairs: [
      ...['head', 'chest', 'abdomen', 'pelvis', '{S}.thigh', '{O}.thigh'].flatMap((b) => [
        { a: '{S}.upperarm', b, sided: true },
        { a: '{S}.forearm', b, sided: true },
        { a: '{S}.hand', b, sided: true },
      ]),
      { a: 'L.thigh', b: 'R.thigh' },
      { a: 'L.shin', b: 'R.shin' },
      { a: '{S}.shin', b: '{O}.thigh', sided: true },
    ],
  },
};
