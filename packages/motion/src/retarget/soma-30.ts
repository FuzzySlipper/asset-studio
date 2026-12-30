/**
 * Lightweight zero-dependency SOMA-30 skeleton contract matching NVIDIA MotionBricks
 * (`motionbricks/assets/onnx/soma/soma_n1.json` and `soma_base_skel_minimal_no_root.usd`).
 *
 * Safe to import from plain Node TS scripts with zero Three.js or bundler dependencies.
 */

export type Soma30QuatTuple = readonly [number, number, number, number];

export const SOMA_30_JOINT_NAMES = [
  'Hips', 'Spine1', 'Spine2', 'Chest', 'Neck1', 'Neck2', 'Head', 'Jaw', 'LeftEye', 'RightEye',
  'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand', 'LeftHandThumbEnd', 'LeftHandMiddleEnd',
  'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand', 'RightHandThumbEnd', 'RightHandMiddleEnd',
  'LeftLeg', 'LeftShin', 'LeftFoot', 'LeftToeBase',
  'RightLeg', 'RightShin', 'RightFoot', 'RightToeBase',
] as const;

export type Soma30JointName = (typeof SOMA_30_JOINT_NAMES)[number];

export const SOMA_30_DEFAULT_PARENTS: readonly number[] = [
  -1, 0, 1, 2, 3, 4, 5, 6, 6, 6,
  3, 10, 11, 12, 13, 13,
  3, 16, 17, 18, 19, 19,
  0, 22, 23, 24,
  0, 26, 27, 28,
];

/**
 * Bind-pose global orientations (`xyzw`) measured from `soma_base_skel_minimal_no_root.usd`
 * (`UsdSkel.Skeleton` bind transforms) in `soma_n1.json` joint order.
 */
export const SOMA_30_USD_REST_GLOBAL_QUATS: Readonly<Record<Soma30JointName, Soma30QuatTuple>> = {
  Hips: [0.4965731, 0.5034036, 0.4965731, 0.5034036],
  Spine1: [0.4944992, 0.5054409, 0.4944992, 0.5054409],
  Spine2: [0.4793583, 0.5198227, 0.4793583, 0.5198227],
  Chest: [0.4991149, 0.5008835, 0.4991149, 0.5008835],
  Neck1: [0.5688204, 0.4200516, 0.5688204, 0.4200516],
  Neck2: [0.5688204, 0.4200516, 0.5688204, 0.4200516],
  Head: [0.4670831, 0.5308798, 0.4670831, 0.5308798],
  Jaw: [0.4697157, 0.5285519, 0.4697157, 0.528552],
  LeftEye: [0.5333502, 0.4986291, 0.499144, 0.4666497],
  RightEye: [0.4991439, 0.4666497, 0.5333502, 0.4986291],
  LeftShoulder: [0.7042777, 0.0632044, -0.1880016, 0.681655],
  LeftArm: [0.4757481, -0.2480322, -0.3546064, 0.7657663],
  LeftForeArm: [0.4094148, -0.3467504, -0.1771874, 0.8250747],
  LeftHand: [0.5529177, -0.4542324, -0.0937355, 0.69222],
  LeftHandThumbEnd: [0.6663543, -0.578321, 0.3084913, 0.3554573],
  LeftHandMiddleEnd: [0.4239006, -0.565958, -0.3359882, 0.622183],
  RightShoulder: [-0.6816554, -0.1880051, -0.0631943, 0.7042773],
  RightArm: [0.7657666, 0.3545951, -0.2480312, -0.4757567],
  RightForeArm: [0.8250717, 0.1771802, -0.3467493, -0.409425],
  RightHand: [0.6922169, 0.0937432, -0.4542321, -0.5529206],
  RightHandThumbEnd: [-0.3554512, 0.3084943, 0.5783245, 0.6663531],
  RightHandMiddleEnd: [0.6221888, 0.3359778, -0.565957, -0.4239017],
  LeftLeg: [0.5355426, -0.4724713, 0.4917965, -0.4980975],
  LeftShin: [-0.4619863, 0.5446133, -0.4150082, 0.5636783],
  LeftFoot: [0.7598317, -0.1403147, 0.6242427, -0.1152761],
  LeftToeBase: [0.7645104, -0.1087785, 0.6290314, -0.0895018],
  RightLeg: [0.4980982, 0.4917969, 0.472471, 0.535542],
  RightShin: [0.5636789, 0.4150085, 0.5446128, 0.4619858],
  RightFoot: [0.1152763, 0.6242427, 0.140315, 0.7598317],
  RightToeBase: [0.0895031, 0.6290315, 0.10878, 0.76451],
};
