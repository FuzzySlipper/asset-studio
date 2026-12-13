/**
 * Canonical authored built-in motion specs for Parahuman (parahuman-mpfb-123-v1).
 * Kept in sync with docs/motion/specs/{standing-idle,walk,wave,jump}.motion.json
 * (enforced by packages/motion/test/authoring-spec.test.ts).
 */
import type { MotionSpec } from './spec.js';

export const BUILTIN_PARAHUMAN_SPECS: readonly MotionSpec[] = [
  {
    "schema": "motion-spec/1",
    "rig": "parahuman-mpfb-123-v1",
    "id": "standing-idle",
    "name": "Standing-Idle",
    "description": "Clean natural standing idle: straight legs slightly apart with planted feet, loose gravity-hanging arms at sides, relaxed fingers (neither splayed nor fisted), steady forward gaze with calm breathing and subtle upper-body weight shift.",
    "fps": 30,
    "duration": 8,
    "loop": true,
    "stance": {
      "from": "relaxed",
      "values": {
        "L.arm.raise": 8.5,
        "R.arm.raise": 8.5,
        "L.arm.direction": 12,
        "R.arm.direction": 12,
        "L.arm.twist": -6,
        "R.arm.twist": -6,
        "L.elbow.bend": 11,
        "R.elbow.bend": 11,
        "L.forearm.turn": -5,
        "R.forearm.turn": -5,
        "L.wrist.bend": -3,
        "R.wrist.bend": -3,
        "L.hand.curl": 0.24,
        "R.hand.curl": 0.24,
        "L.hand.spread": -0.72,
        "R.hand.spread": -0.72,
        "L.leg.out": 5.5,
        "R.leg.out": 5.5,
        "L.leg.twist": 7,
        "R.leg.twist": 7,
        "L.knee.bend": 2,
        "R.knee.bend": 2,
        "L.ankle.tilt": 5.5,
        "R.ankle.tilt": 5.5
      }
    },
    "layers": [
      {
        "primitive": "spine.breathe",
        "start": 0,
        "end": 8,
        "params": {
          "depth": 1.5,
          "hz": 0.25
        }
      },
      {
        "primitive": "oscillate",
        "start": 0,
        "end": 8,
        "mode": "add",
        "params": {
          "control": "L.arm.raise",
          "from": 0,
          "to": 1.2,
          "hz": 0.25,
          "fade": 0
        }
      },
      {
        "primitive": "oscillate",
        "start": 0,
        "end": 8,
        "mode": "add",
        "params": {
          "control": "R.arm.raise",
          "from": 0,
          "to": 1.2,
          "hz": 0.25,
          "fade": 0
        }
      },
      {
        "track": "pelvis.roll",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, -0.9],
          [4, 0],
          [6, 0.9],
          [8, 0]
        ]
      },
      {
        "track": "L.leg.out",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 5.5],
          [2, 6.4],
          [4, 5.5],
          [6, 4.6],
          [8, 5.5]
        ]
      },
      {
        "track": "R.leg.out",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 5.5],
          [2, 4.6],
          [4, 5.5],
          [6, 6.4],
          [8, 5.5]
        ]
      },
      {
        "track": "spine.lean",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, 1.6],
          [4, 0],
          [6, -1.6],
          [8, 0]
        ]
      },
      {
        "track": "spine.twist",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, -1.8],
          [4, 0],
          [6, 1.8],
          [8, 0]
        ]
      },
      {
        "track": "L.arm.raise",
        "mode": "add",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, -1.1],
          [4, 0],
          [6, 1.1],
          [8, 0]
        ]
      },
      {
        "track": "R.arm.raise",
        "mode": "add",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, 1.1],
          [4, 0],
          [6, -1.1],
          [8, 0]
        ]
      },
      {
        "track": "head.tilt",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, -1.1],
          [4, 0],
          [6, 1.1],
          [8, 0]
        ]
      },
      {
        "track": "head.turn",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2.2, 2.4],
          [4.2, 0],
          [6.2, -2.2],
          [8, 0]
        ]
      },
      {
        "track": "head.nod",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, 1.2],
          [4, -0.5],
          [6, 1],
          [8, 0]
        ]
      },
      {
        "track": "L.elbow.bend",
        "mode": "add",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, 1.5],
          [4, 0],
          [6, -1],
          [8, 0]
        ]
      },
      {
        "track": "R.elbow.bend",
        "mode": "add",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, -1],
          [4, 0],
          [6, 1.5],
          [8, 0]
        ]
      },
      {
        "track": "L.hand.curl",
        "mode": "add",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, 0.025],
          [4, 0],
          [6, -0.02],
          [8, 0]
        ]
      },
      {
        "track": "R.hand.curl",
        "mode": "add",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [2, -0.02],
          [4, 0],
          [6, 0.025],
          [8, 0]
        ]
      }
    ]
  },
  {
    "schema": "motion-spec/1",
    "rig": "parahuman-mpfb-123-v1",
    "id": "walk",
    "name": "Walk",
    "description": "Seamless 1.07s in-place walk cycle converted from Mixamo walking.glb into range-limited controls.",
    "fps": 30,
    "duration": 1.067,
    "loop": true,
    "stance": "relaxed",
    "layers": [
      {
        "track": "pelvis.height",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -0.022],
          [0.1, -0.017],
          [0.367, -0.073],
          [0.433, -0.062],
          [0.533, -0.02],
          [0.633, -0.016],
          [0.8, -0.072],
          [0.867, -0.079],
          [1.067, -0.022]
        ]
      },
      {
        "track": "pelvis.shift",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 0],
          [0.233, -0.001],
          [0.467, 0.026],
          [0.7, 0.033],
          [1.067, 0]
        ]
      },
      {
        "track": "pelvis.tilt",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 0.912],
          [0.9, 3.137],
          [1.067, 0.912]
        ]
      },
      {
        "track": "pelvis.roll",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -2.267],
          [0.767, 1.193],
          [1.067, -2.267]
        ]
      },
      {
        "track": "spine.bend",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -0.411],
          [0.267, 0.736],
          [0.4, -2.837],
          [0.767, 0.975],
          [0.9, -3.092],
          [1.067, -0.411]
        ]
      },
      {
        "track": "spine.lean",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -2.032],
          [0.4, 4.314],
          [0.933, -4.214],
          [1.067, -2.032]
        ]
      },
      {
        "track": "spine.twist",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 1.652],
          [0.333, 11.674],
          [0.633, -3.57],
          [0.833, -8.81],
          [1.067, 1.652]
        ]
      },
      {
        "track": "head.nod",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 4.528],
          [1.067, 4.528]
        ]
      },
      {
        "track": "head.tilt",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -0.245],
          [0.7, -2.861],
          [1.067, -0.245]
        ]
      },
      {
        "track": "head.turn",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 1.162],
          [1.067, 1.162]
        ]
      },
      {
        "track": "R.shrug",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 0],
          [0.867, -2.269],
          [1.067, 0]
        ]
      },
      {
        "track": "L.arm.raise",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 25.194],
          [0.067, 24.467],
          [0.333, 36.635],
          [0.433, 32.976],
          [0.533, 23.099],
          [0.867, 32.483],
          [1.067, 25.194]
        ]
      },
      {
        "track": "R.arm.raise",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 22.794],
          [0.167, 20.217],
          [0.3, 23.846],
          [0.433, 17.721],
          [0.533, 17.692],
          [0.667, 25.217],
          [0.8, 38.028],
          [0.867, 39.074],
          [0.933, 36.55],
          [1.067, 22.794]
        ]
      },
      {
        "track": "L.arm.direction",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -11.247],
          [0.033, -11.247],
          [0.1, -38.073],
          [0.2, -60],
          [0.467, -60],
          [0.5, -55.32],
          [0.6, -30.162],
          [0.733, -2.628],
          [0.8, 4.736],
          [1, 8.114],
          [1.033, 2.625],
          [1.067, -11.247]
        ]
      },
      {
        "track": "R.arm.direction",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -46.339],
          [0.033, -46.339],
          [0.067, -41.279],
          [0.233, 33.309],
          [0.267, 37.77],
          [0.333, 29.799],
          [0.367, 18.258],
          [0.5, -41.218],
          [0.533, -49.784],
          [0.6, -60],
          [1.033, -59.231],
          [1.067, -46.339]
        ]
      },
      {
        "track": "L.arm.twist",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 2.491],
          [0.267, 17.235],
          [0.367, 18.779],
          [0.633, -4.452],
          [0.733, -8.831],
          [0.967, -8.313],
          [1.067, 2.491]
        ]
      },
      {
        "track": "R.arm.twist",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 8.015],
          [0.1, 9.189],
          [0.233, -6.613],
          [0.3, -11.193],
          [0.467, -6.657],
          [0.633, 4.909],
          [0.933, 9.154],
          [1.033, 4.612],
          [1.067, 8.015]
        ]
      },
      {
        "track": "L.elbow.bend",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 30.78],
          [0.1, 30.032],
          [0.233, 24.123],
          [0.333, 34.341],
          [0.433, 36.838],
          [0.5, 27.417],
          [0.533, 27.011],
          [0.7, 54.099],
          [0.833, 58.288],
          [0.9, 51.582],
          [1, 32.858],
          [1.033, 29.322],
          [1.067, 30.78]
        ]
      },
      {
        "track": "R.elbow.bend",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 21.539],
          [0.033, 21.539],
          [0.067, 31.173],
          [0.1, 35.728],
          [0.267, 37.714],
          [0.4, 54.547],
          [0.467, 48.896],
          [0.533, 35.208],
          [0.667, 15.019],
          [0.733, 14.788],
          [0.8, 20.875],
          [0.933, 24.404],
          [1.033, 24.295],
          [1.067, 21.539]
        ]
      },
      {
        "track": "L.forearm.turn",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -19.982],
          [0.267, -26.177],
          [0.433, -20.624],
          [0.5, -22.051],
          [0.667, -11.799],
          [0.733, -10.568],
          [0.967, -11.805],
          [1.067, -19.982]
        ]
      },
      {
        "track": "R.forearm.turn",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -23.056],
          [0.067, -25.255],
          [0.433, -18.622],
          [0.733, -7.581],
          [0.9, -9.292],
          [0.967, -16.286],
          [1.033, -17.553],
          [1.067, -23.056]
        ]
      },
      {
        "track": "L.wrist.bend",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -11.307],
          [0.233, -7.519],
          [0.3, 0.27],
          [0.433, 6.904],
          [0.667, 1.366],
          [0.867, -15.875],
          [0.967, -16.274],
          [1.067, -11.307]
        ]
      },
      {
        "track": "R.wrist.bend",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -4.007],
          [0.1, -1.992],
          [0.3, -19.097],
          [0.367, -21.066],
          [0.667, -9.891],
          [0.867, 2.375],
          [0.933, 2.675],
          [1.067, -4.007]
        ]
      },
      {
        "track": "L.wrist.tilt",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 7.344],
          [0.233, 9.671],
          [0.367, -10.914],
          [0.433, -14.777],
          [0.533, -4.998],
          [0.7, -2.421],
          [0.867, 7.309],
          [1.067, 7.344]
        ]
      },
      {
        "track": "R.wrist.tilt",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 1.868],
          [0.033, 1.868],
          [0.1, -8.892],
          [0.233, -5.423],
          [0.3, 1.117],
          [0.4, 4.435],
          [0.533, 14.403],
          [0.667, 15.213],
          [0.9, -8.174],
          [1.033, 2.043],
          [1.067, 1.868]
        ]
      },
      {
        "track": "L.hand.curl",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 0.517],
          [0.3, 0.396],
          [0.8, 0.442],
          [1.067, 0.517]
        ]
      },
      {
        "track": "R.hand.curl",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 0.412],
          [0.467, 0.472],
          [0.8, 0.374],
          [1.067, 0.412]
        ]
      },
      {
        "track": "L.leg.raise",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 28.396],
          [0.267, 44.098],
          [0.4, 40.319],
          [0.633, 1.849],
          [0.833, -12.46],
          [1.067, 28.396]
        ]
      },
      {
        "track": "R.leg.raise",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 15.811],
          [0.033, 15.811],
          [0.233, -6.88],
          [0.333, -12.951],
          [0.4, -9.122],
          [0.533, 18.086],
          [0.633, 32.111],
          [0.833, 44.686],
          [0.933, 38.7],
          [1.067, 15.811]
        ]
      },
      {
        "track": "L.leg.out",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 11.083],
          [0.633, 3.842],
          [0.8, 6.669],
          [0.933, 12.644],
          [1.067, 11.083]
        ]
      },
      {
        "track": "R.leg.out",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 0.714],
          [0.433, 7.857],
          [0.767, 8.672],
          [1.067, 0.714]
        ]
      },
      {
        "track": "L.leg.twist",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 5.196],
          [0.233, 2.88],
          [0.467, 5.492],
          [0.7, 12.821],
          [0.833, 12.133],
          [1.067, 5.196]
        ]
      },
      {
        "track": "R.leg.twist",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 9.163],
          [0.367, 13.146],
          [0.7, 3.601],
          [1.067, 9.163]
        ]
      },
      {
        "track": "L.knee.bend",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 72.158],
          [0.033, 72.158],
          [0.233, 25.72],
          [0.3, 30.435],
          [0.4, 44.402],
          [0.433, 45.413],
          [0.633, 19.695],
          [0.667, 19.124],
          [0.767, 31.942],
          [0.833, 32.233],
          [0.867, 48.492],
          [0.933, 67.718],
          [0.967, 74.051],
          [1, 76.268],
          [1.067, 72.158]
        ]
      },
      {
        "track": "R.knee.bend",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 30.034],
          [0.1, 26.627],
          [0.267, 30.669],
          [0.367, 42.02],
          [0.433, 55.82],
          [0.5, 65.004],
          [0.533, 64.496],
          [0.633, 42.897],
          [0.7, 23.152],
          [0.733, 18.106],
          [0.767, 20.37],
          [0.833, 32.762],
          [0.933, 39.377],
          [1, 36.798],
          [1.067, 30.034]
        ]
      },
      {
        "track": "L.ankle.bend",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 0.926],
          [0.1, 4.945],
          [0.233, 2.696],
          [0.3, 7.245],
          [0.333, 2.932],
          [0.367, -5.692],
          [0.467, 7.473],
          [0.7, 15.742],
          [0.833, 5.892],
          [0.933, -16.886],
          [0.967, -16.382],
          [1.067, 0.926]
        ]
      },
      {
        "track": "R.ankle.bend",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 9.662],
          [0.233, 9.642],
          [0.267, 7.069],
          [0.3, 2.727],
          [0.4, -29.49],
          [0.433, -30.115],
          [0.467, -25.205],
          [0.533, -7.977],
          [0.633, 4.725],
          [0.733, 12.943],
          [0.8, 13.726],
          [0.867, -2.045],
          [0.9, -6.01],
          [1.067, 9.662]
        ]
      },
      {
        "track": "L.ankle.tilt",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, 1.246],
          [0.267, 0.936],
          [0.733, -7.27],
          [0.9, -4.676],
          [0.967, -11.713],
          [1, -11.062],
          [1.067, 1.246]
        ]
      },
      {
        "track": "R.ankle.tilt",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -4.293],
          [0.233, -6.188],
          [0.4, -1.924],
          [0.533, -10.994],
          [0.667, -7.367],
          [0.767, 1.959],
          [1.067, -4.293]
        ]
      },
      {
        "track": "L.hand.spread",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -0.68],
          [1.067, -0.68]
        ]
      },
      {
        "track": "R.hand.spread",
        "mode": "set",
        "ease": "linear",
        "keys": [
          [0, -0.68],
          [1.067, -0.68]
        ]
      }
    ]
  },
  {
    "schema": "motion-spec/1",
    "rig": "parahuman-mpfb-123-v1",
    "id": "wave",
    "name": "Wave",
    "description": "Friendly right-hand wave: arm lifts and rotates outward so the forearm points up, waves side to side, then lowers cleanly.",
    "fps": 30,
    "duration": 3,
    "loop": false,
    "stance": {
      "from": "relaxed",
      "values": {
        "L.arm.raise": 8.5,
        "R.arm.raise": 8.5,
        "L.arm.direction": 12,
        "R.arm.direction": 12,
        "L.arm.twist": -6,
        "R.arm.twist": -6,
        "L.elbow.bend": 11,
        "R.elbow.bend": 11,
        "L.forearm.turn": -5,
        "R.forearm.turn": -5,
        "L.hand.curl": 0.24,
        "R.hand.curl": 0.24,
        "L.hand.spread": -0.72,
        "R.hand.spread": -0.72,
        "L.leg.out": 5.5,
        "R.leg.out": 5.5,
        "L.leg.twist": 7,
        "R.leg.twist": 7,
        "L.knee.bend": 2,
        "R.knee.bend": 2,
        "L.ankle.tilt": 5.5,
        "R.ankle.tilt": 5.5
      }
    },
    "layers": [
      {
        "primitive": "arm.raise",
        "side": "R",
        "start": 0,
        "end": 0.55,
        "params": {
          "raise": 110,
          "direction": 20
        }
      },
      {
        "track": "R.arm.twist",
        "keys": [
          [0, -6],
          [0.55, 85],
          [2.35, 85],
          [3, -6]
        ]
      },
      {
        "primitive": "elbow.bend",
        "side": "R",
        "start": 0,
        "end": 0.55,
        "params": {
          "bend": 85
        }
      },
      {
        "primitive": "hand.open",
        "side": "R",
        "start": 0.2,
        "end": 0.55
      },
      {
        "track": "R.hand.spread",
        "keys": [
          [0, -0.72],
          [0.55, 0.2],
          [2.35, 0.2],
          [3, -0.72]
        ]
      },
      {
        "track": "R.forearm.turn",
        "keys": [
          [0, -5],
          [0.55, 35],
          [2.35, 35],
          [3, -5]
        ]
      },
      {
        "track": "spine.lean",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.55, -3.5],
          [2.35, -3.5],
          [3, 0]
        ]
      },
      {
        "track": "spine.twist",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.55, 5],
          [2.35, 5],
          [3, 0]
        ]
      },
      {
        "track": "head.tilt",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.55, 4.5],
          [2.35, 4.5],
          [3, 0]
        ]
      },
      {
        "primitive": "oscillate",
        "start": 0.55,
        "end": 2.35,
        "params": {
          "control": "R.elbow.bend",
          "from": 70,
          "to": 108,
          "hz": 1.8,
          "fade": 0.15
        }
      },
      {
        "primitive": "oscillate",
        "start": 0.55,
        "end": 2.35,
        "params": {
          "control": "R.wrist.tilt",
          "from": -15,
          "to": 15,
          "hz": 1.8,
          "fade": 0.15
        }
      },
      {
        "primitive": "arm.lower",
        "side": "R",
        "start": 2.35,
        "end": 3
      },
      {
        "primitive": "elbow.bend",
        "side": "R",
        "start": 2.35,
        "end": 3,
        "params": {
          "bend": 11
        }
      },
      {
        "track": "R.hand.curl",
        "keys": [
          [2.35, 0],
          [3, 0.24]
        ]
      }
    ]
  },
  {
    "schema": "motion-spec/1",
    "rig": "parahuman-mpfb-123-v1",
    "id": "jump",
    "name": "Jump",
    "description": "Standing vertical jump: anticipation crouch with arms back, upward leap with midair tuck, soft cushioned landing, and clean recovery to standing.",
    "fps": 30,
    "duration": 1.4,
    "loop": false,
    "stance": {
      "from": "relaxed",
      "values": {
        "L.leg.out": 5.5,
        "R.leg.out": 5.5,
        "L.leg.twist": 7,
        "R.leg.twist": 7,
        "L.knee.bend": 2,
        "R.knee.bend": 2,
        "L.ankle.tilt": 5.5,
        "R.ankle.tilt": 5.5,
        "L.arm.raise": 8.5,
        "R.arm.raise": 8.5,
        "L.arm.direction": 12,
        "R.arm.direction": 12,
        "L.elbow.bend": 11,
        "R.elbow.bend": 11,
        "L.hand.curl": 0.24,
        "R.hand.curl": 0.24,
        "L.hand.spread": -0.68,
        "R.hand.spread": -0.68
      }
    },
    "layers": [
      {
        "track": "pelvis.height",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.28, -0.15],
          [0.42, 0.08],
          [0.68, 0.36],
          [0.95, 0.02],
          [1.1, -0.13],
          [1.4, 0]
        ]
      },
      {
        "track": "L.leg.raise",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.28, 38],
          [0.44, -8],
          [0.68, 28],
          [0.95, 6],
          [1.1, 34],
          [1.4, 0]
        ]
      },
      {
        "track": "R.leg.raise",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.28, 38],
          [0.44, -8],
          [0.68, 22],
          [0.95, 6],
          [1.1, 34],
          [1.4, 0]
        ]
      },
      {
        "track": "L.knee.bend",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 2],
          [0.28, 68],
          [0.44, 8],
          [0.68, 56],
          [0.95, 16],
          [1.1, 62],
          [1.4, 2]
        ]
      },
      {
        "track": "R.knee.bend",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 2],
          [0.28, 68],
          [0.44, 8],
          [0.68, 48],
          [0.95, 16],
          [1.1, 62],
          [1.4, 2]
        ]
      },
      {
        "track": "L.ankle.bend",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.28, 30],
          [0.44, -26],
          [0.68, -22],
          [0.95, -14],
          [1.1, 26],
          [1.4, 0]
        ]
      },
      {
        "track": "R.ankle.bend",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.28, 30],
          [0.44, -26],
          [0.68, -22],
          [0.95, -14],
          [1.1, 26],
          [1.4, 0]
        ]
      },
      {
        "track": "spine.bend",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.28, 16],
          [0.44, -3],
          [0.68, 5],
          [0.95, 4],
          [1.1, 14],
          [1.4, 0]
        ]
      },
      {
        "track": "head.nod",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 0],
          [0.28, -8],
          [0.44, -4],
          [0.68, 2],
          [1.1, -6],
          [1.4, 0]
        ]
      },
      {
        "track": "L.arm.raise",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 8.5],
          [0.28, 36],
          [0.46, 62],
          [0.68, 68],
          [0.95, 38],
          [1.1, 26],
          [1.4, 8.5]
        ]
      },
      {
        "track": "R.arm.raise",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 8.5],
          [0.28, 36],
          [0.46, 62],
          [0.68, 68],
          [0.95, 38],
          [1.1, 26],
          [1.4, 8.5]
        ]
      },
      {
        "track": "L.arm.direction",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 12],
          [0.28, -42],
          [0.46, 64],
          [0.68, 48],
          [0.95, 24],
          [1.1, 32],
          [1.4, 12]
        ]
      },
      {
        "track": "R.arm.direction",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 12],
          [0.28, -42],
          [0.46, 64],
          [0.68, 48],
          [0.95, 24],
          [1.1, 32],
          [1.4, 12]
        ]
      },
      {
        "track": "L.elbow.bend",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 11],
          [0.28, 42],
          [0.46, 48],
          [0.68, 64],
          [0.95, 34],
          [1.1, 38],
          [1.4, 11]
        ]
      },
      {
        "track": "R.elbow.bend",
        "mode": "set",
        "ease": "inOut",
        "keys": [
          [0, 11],
          [0.28, 42],
          [0.46, 48],
          [0.68, 64],
          [0.95, 34],
          [1.1, 38],
          [1.4, 11]
        ]
      }
    ]
  }
];
