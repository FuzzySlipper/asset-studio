import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { speechSolver, sampleRate } from './speech-solver';
import { mouthKeys, performanceFromAudio, sampleTake, playback, type Take } from './lip-sync';
import type { Animator } from './motion';
import type { Mesh } from './model';
import { marginHeight } from './eyes';

export function checkOnFaces(animate: Animator, head: Mesh, take: Take) {
  const { seal, corners } = head.anatomy!;
  const upper = seal.slice(0, seal.length / 2),
    lower = seal.slice(seal.length / 2);
  const gap = (p: Float32Array) => marginHeight(p, upper, 0) - marginHeight(p, lower, 0);
  const width = (p: Float32Array) => p[corners[0] * 3] - p[corners[1] * 3];
  const strongest = (key: 'MBP' | 'EE' | 'OO' | 'AH') =>
    take.frames.reduce((a, b) => (a.mouth[key] > b.mouth[key] ? a : b));
  const render = playback(animate),
    sealFrame = strongest('MBP'),
    wide = strongest('EE'),
    round = strongest('OO'),
    open = strongest('AH');
  return (id: string, p: Float32Array) => {
    assert.ok(Math.abs(gap(render(p, sealFrame))) < 0.1, id + ' auto seal');
    assert.ok(width(render(p, wide)) > width(render(p, round)) + 5, id + ' auto spread');
    assert.ok(gap(render(p, open)) > gap(p) + 7, id + ' auto opening');
  };
}

function decode(bytes: Uint8Array) {
  const raw = execFileSync(
    'ffmpeg',
    ['-loglevel', 'error', '-i', 'pipe:0', '-f', 'f32le', '-ar', String(sampleRate), '-ac', '1', 'pipe:1'],
    { input: bytes },
  );
  return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
}
function validate(take: Take) {
  assert.equal(take.frames.at(-1)!.time, take.duration);
  for (const { mouth } of take.frames) {
    const values = Object.values(mouth);
    assert.ok(values.every((w) => w >= 0 && w <= 1));
    assert.ok(values.reduce((a, b) => a + b, 0) < 1.0001);
  }
  assert.ok(mouthKeys.filter((k) => take.frames.some((f) => f.mouth[k] > 0.45)).length >= 4, 'little speech variety');
}
export async function checkSync(model: Uint8Array, first: Uint8Array, second: Uint8Array) {
  const solver = await speechSolver(model);
  const analyze = async (audio: Float32Array) =>
    performanceFromAudio(await solver.predict(audio), audio.length / sampleRate);
  try {
    const a = await analyze(decode(first)),
      river = decode(second),
      b = await analyze(river);
    for (const take of [a, b]) validate(take);
    assert.ok(
      a.frames.some((f) => f.time > 0.62 && f.time < 0.75 && f.mouth.MBP > 0.99),
      'missed blue closure',
    );
    assert.ok(
      a.frames.some((f) => f.time > 1.44 && f.time < 1.68 && f.mouth.EE > 0.7),
      'missed please vowel',
    );
    assert.ok(
      b.frames.some((f) => f.time > 1.89 && f.time < 2.06 && f.mouth.FV > 0.48),
      'missed follow',
    );
    const delayed = new Float32Array(river.length + sampleRate * 0.4);
    delayed.set(river, sampleRate * 0.4);
    const c = await analyze(delayed);
    assert.ok(c.frames.filter((f) => f.time < 0.4).every((f) => Object.values(f.mouth).every((w) => w === 0)));
    const error = (offset: number) =>
      b.frames.reduce((s, f) => {
        const shifted = sampleTake(c, f.time + offset);
        return s + mouthKeys.reduce((n, k) => n + Math.abs(f.mouth[k] - shifted.mouth[k]), 0);
      }, 0) / b.frames.length;
    const shiftedError = error(0.4);
    assert.ok(shiftedError < 0.18 && shiftedError < 0.25 * error(0), 'mouth timing did not follow audio shift');
    console.log(
      'Automatic speech',
      a.duration,
      b.duration,
      'seconds, mean weight error after 400ms shift',
      shiftedError.toFixed(4),
    );
    return [a, b];
  } finally {
    await solver.dispose();
  }
}
