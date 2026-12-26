// The installed StreamingADA v4 network consumes a sliding second of
// mono samples and feeds its five outputs back into the next 20 ms step.
// Run this in a dedicated worker so playback and editing stay responsive.
import { env, InferenceSession, Tensor } from 'onnxruntime-web/wasm';

export const sampleRate = 16000;
const stride = 320;
const lookahead = 4;
export type Prediction = { curves: Float32Array; level: number };

export async function speechSolver(model: Uint8Array, wasm?: ArrayBuffer) {
  env.wasm.numThreads = 1;
  // A module worker embedded in an offline page has a blob: origin.
  // Give ORT an absolute URL for its binary instead of resolving against it.
  if (wasm) env.wasm.wasmPaths = { wasm: URL.createObjectURL(new Blob([wasm], { type: 'application/wasm' })) };
  const session = await InferenceSession.create(model, { executionProviders: ['wasm'] });
  const floats = (...dims: number[]) =>
    new Tensor('float32', new Float32Array(dims.reduce((a, b) => a * b, 1)), dims);
  const ints = (...v: number[]) => new Tensor('int64', BigInt64Array.from(v, BigInt), [v.length]);
  async function predict(audio: Float32Array, progress?: (part: number) => void) {
    const X = floats(1, sampleRate),
      emo = floats(1, 21);
    emo.data[0] = 1; // neutral delivery
    const state: Record<string, Tensor> = {
      X,
      emo,
      prev_Y: floats(1, 81),
      emo_state: floats(1, 50, 21),
      blink_bound: ints(0, 0, 200),
      blink_sel: ints(0, 0),
      lookahead: ints(lookahead),
      step: ints(0),
    };
    const count = Math.ceil(audio.length / stride);
    const frames: Prediction[] = [];
    // Feed ahead by the model's 80 ms context, including zeros after
    // the last partial block. Return times in the recording's clock.
    for (let i = 0; i < count + lookahead; i++) {
      X.data.copyWithin(0, stride);
      X.data.fill(0, sampleRate - stride);
      X.data.set(audio.subarray(i * stride, (i + 1) * stride), sampleRate - stride);
      const r = await session.run(state);
      state.prev_Y = r.Y;
      state.emo_state = r.next_emo_state;
      state.blink_bound = r.next_blink_bound;
      state.blink_sel = r.next_blink_sel;
      state.step = r.next_step;
      if (i < lookahead) continue;
      const start = (i - lookahead) * stride;
      let energy = 0;
      for (let j = start; j < Math.min(start + stride, audio.length); j++) energy += audio[j] * audio[j];
      frames.push({ curves: r.Y.data as Float32Array, level: Math.sqrt(energy / stride) });
      if (frames.length % 10 === 0) progress?.(frames.length / count);
    }
    return frames;
  }
  return { predict, dispose: () => session.release() };
}
