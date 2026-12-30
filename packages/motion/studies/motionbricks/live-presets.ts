import type { LiveSetup } from './live-session.ts';
const deal = (x: number, z: number, yaw: number, speed: number) => ({ x, z, yaw: (yaw * Math.PI) / 180, speed });
const barrel = (x: number, z: number, radius = 0.375) => ({ x, z, radius });
export const presets: Record<string, LiveSetup> = {
  'Crossing paths': {
    walkers: [deal(-3.65, 1.4, 88, 1.18), deal(3.12, -1.85, -45, 0.96)],
    obstacles: [barrel(-1.4, 0.46), barrel(1.83, 1.63), barrel(0.18, -1.97)],
  },
  'Around the barrels': {
    walkers: [deal(-3.7, -1.36, 45, 1.1), deal(3.48, 0.68, -110, 1.23)],
    obstacles: [barrel(-1.44, -0.78), barrel(-0.59, -0.49), barrel(0.21, -0.18), barrel(1.89, 1.08)],
  },
  'Same side': {
    walkers: [deal(-3.81, 1.83, -75, 1.24), deal(-1.8, -2.1, -125, 0.81)],
    obstacles: [barrel(-2.49, -0.65), barrel(2.22, 0.56)],
  },
  'Right angle': {
    walkers: [deal(-3.43, -1.79, 90, 1.16), deal(0.62, 2.19, 180, 0.91)],
    obstacles: [barrel(-2.03, 0.87), barrel(1.27, -1.73), barrel(3.15, 0.46)],
  },
  'Open lane': { walkers: [deal(-4.24, -0.4, 85, 1.24), deal(3.87, 0.41, -80, 1.13)], obstacles: [] },
  'Road closed': {
    walkers: [deal(-3.39, 1.11, 100, 1.1), deal(2.66, -1.28, -58, 1)],
    obstacles: Array.from({ length: 7 }, (_, i) => barrel(0.1, (i - 3) * 0.88, 0.41)),
  },
};
