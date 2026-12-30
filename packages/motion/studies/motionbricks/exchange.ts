import { Quaternion as Q, Vector3 as V } from 'three';
import { drinkStation } from './drink-station.ts';
import type { StationSpec } from '../../src/authoring/foundry-schemas.ts';
import type { HandoffPhase } from '../../src/authoring/prop-handoff.ts';

export const exchangeStation: StationSpec = {
  schema: 'station-spec/1',
  id: 'shared_table',
  standOrigin: [0, 0, 0],
  proxies: [
    {
      id: 'tabletop',
      shape: 'cylinder',
      center: [0, 0.732, 0.085],
      size: [0.664, 0.048, 0.664],
      color: '#bb824a',
    },
    {
      id: 'cup',
      shape: 'cylinder',
      center: [-0.185, 0.842, 0.185],
      size: [0.086, 0.172, 0.086],
      color: '#1d7876',
    },
  ],
};
export const layout = drinkStation(exchangeStation);
export const Y = new V(0, 1, 0);
export const yaw = (a: number) => new Q().setFromAxisAngle(Y, a);
export const placements = [
  { x: -0.653, z: -0.09, yaw: 1.29 },
  { x: 0.653, z: -0.09, yaw: -1.29 },
];
export const sides = ['giver', 'receiver'] as const;
export type Role = (typeof sides)[number];
export type Timing = 'accept' | 'late' | 'decline';
export const trials = [
  { a: 'man', b: 'woman', timing: 'accept', label: 'Pass the cup' },
  { a: 'man', b: 'woman', timing: 'late', label: 'Wait for the grip' },
  { a: 'man', b: 'woman', timing: 'decline', label: 'Declined offer' },
  { a: 'keeper', b: 'maid', timing: 'accept', label: 'Keeper and maid' },
  { a: 'woman', b: 'man', timing: 'accept', label: 'Reverse roles' },
] as const;
export const frameRate = 60;
export const clock = {
  pick: 1.55,
  lift: 1.72,
  offer: 2.96,
  close: 3.37,
  wait: 0.22,
  deadline: 4.96,
  decline: 3.35,
  put: 4.34,
  return: 2.39,
};
export const angleBetween = placements[0].yaw + 0.31 - (placements[1].yaw - 0.015);
export const exchangePoint = new V(0.02, 1.005, 0.022);
export const home = layout.home.clone().addScaledVector(Y, layout.cupHeight / 2);
export const finish = new V(0.193, home.y, -0.034);

export type ExchangeFrame = {
  p: number[];
  q: number[];
  fill: number;
  owner: Role | 'table';
  phase: HandoffPhase;
};
export type Placement = (typeof placements)[number];
export type PassingData = {
  stops: Placement[];
  meeting: number[];
  deadline: number;
  walkers: { arrive: number; leave: number; locks: { side: string; start: number; end: number }[] }[];
};
export type ExchangeTake = {
  passing?: PassingData;
  name: string;
  label: string;
  timing: Timing | 'miss';
  fps: number;
  duration: number;
  events: { name: string; time: number }[];
  actors: { id: string; band: number; lip: number }[];
  frames: ExchangeFrame[];
};
export function ramp(t: number, a: number, b: number) {
  const s = Math.max(0, Math.min(1, (t - a) / (b - a)));
  return s * s * s * (10 + s * (6 * s - 15));
}
export const pulse = (t: number, a: number, b: number) =>
  Math.sin(Math.PI * Math.max(0, Math.min(1, (t - a) / (b - a)))) ** 2;
export function worldPoint(p: V, k: number, s = placements[k]) {
  return p
    .clone()
    .applyQuaternion(yaw(s.yaw))
    .add(new V(s.x, 0, s.z));
}
export function localPoint(p: V, k: number, s = placements[k]) {
  return p
    .clone()
    .sub(new V(s.x, 0, s.z))
    .applyQuaternion(yaw(-s.yaw));
}
