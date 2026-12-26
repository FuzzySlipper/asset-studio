import { speechSolver, sampleRate } from './speech-solver';
import { performanceFromAudio } from './lip-sync';

type Job = { audio: Float32Array; model: Uint8Array; wasm: ArrayBuffer };
self.onmessage = async ({ data: { audio, model, wasm } }: MessageEvent<Job>) => {
  try {
    const solver = await speechSolver(model, wasm);
    const curves = await solver.predict(audio, (part) => self.postMessage({ part }));
    self.postMessage({ take: performanceFromAudio(curves, audio.length / sampleRate) });
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
};
