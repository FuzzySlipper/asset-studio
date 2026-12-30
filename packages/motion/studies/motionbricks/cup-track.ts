import type { SkinnedMesh } from 'three';
export type CupFrame = { p: number[]; q: number[]; face: number[]; gaze: number[]; fill: number };
export type DrinkTrack = { name: string; fps: number; lipVertex: number; frames: CupFrame[] };

export const expressions = ['blink_L', 'blink_R', 'mouth_open', 'mouth_oh', 'mouth_smile', 'brow_up'];
export function setExpression(face: SkinnedMesh, values: number[]) {
  expressions.forEach((name, i) => (face.morphTargetInfluences![face.morphTargetDictionary![name]] = values[i]));
}
