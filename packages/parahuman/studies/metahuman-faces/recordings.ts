import { asset, unpack } from './assets';
import type { Take } from './lip-sync';

export interface Recording {
  take: Take;
  file?: File;
}

// Decode for the solver only. The player and download keep the original
// file and its time base. No transcript or server upload is needed.
async function mono(bytes: ArrayBuffer) {
  const context = new OfflineAudioContext(1, 1, 16000);
  const buffer = await context.decodeAudioData(bytes);
  const mono = new Float32Array(buffer.length);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const channel = buffer.getChannelData(c);
    for (let j = 0; j < mono.length; j++) mono[j] += channel[j] / buffer.numberOfChannels;
  }
  return mono;
}

export function recordings(source: string, onChange: (clip?: Recording) => void, busy: (active: boolean) => void) {
  const get = (id: string) => document.getElementById(id)!;
  const workerBytes = get('speech-worker').textContent!.trim();
  const file = get('audio-input') as HTMLInputElement;
  const status = get('analysis');
  const progress = get('analysis-progress') as HTMLProgressElement;
  const auto = get('auto') as HTMLButtonElement;
  const timed = get('timed') as HTMLButtonElement;
  const load = get('audio-load') as HTMLButtonElement;
  let current: Recording | undefined;
  let demo: Recording | undefined;
  let other: Recording | undefined;
  const river = get('river') as HTMLButtonElement;
  const example = () =>
    new File([unpack(get('river-data').textContent!).buffer], 'River.flac', { type: 'audio/flac' });
  let worker: Worker | undefined;
  let serial = 0;
  get('lip-sync').hidden = !workerBytes;
  function stop() {
    serial++;
    worker?.terminate();
    worker = undefined;
    auto.disabled = load.disabled = river.disabled = false;
    busy(false);
    get('cancel-analysis').hidden = progress.hidden = true;
    status.textContent = '';
  }
  function select(clip?: Recording) {
    stop();
    current = clip;
    auto.setAttribute('aria-pressed', String(!!clip));
    timed.setAttribute('aria-pressed', String(!clip));
    load.setAttribute('aria-pressed', String(!!clip?.file && clip !== other));
    get('transcript').hidden = !!clip?.file;
    get('clip-name').textContent = clip?.file?.name ?? 'Move the blue vase';
    river.textContent = other && clip === other ? 'Back to first voice' : 'Try second voice';
    onChange(clip);
  }
  async function analyze(input?: File, isExample = false) {
    stop();
    const id = serial;
    progress.hidden = get('cancel-analysis').hidden = false;
    progress.removeAttribute('value');
    status.textContent = 'Decoding audio…';
    load.disabled = auto.disabled = river.disabled = true;
    busy(true);
    function fail(message: string) {
      if (id !== serial) return;
      stop();
      status.textContent = message;
    }
    try {
      const bytes = input ? await input.arrayBuffer() : await (await fetch(source)).arrayBuffer();
      const audio = await mono(bytes);
      if (id !== serial) return;
      status.textContent = 'Loading speech solver…';
      const [model, wasm] = await Promise.all([asset('speech-v4.onnx'), asset('speech-ort.wasm')]);
      if (id !== serial) return;
      const url = URL.createObjectURL(new Blob([unpack(workerBytes).buffer], { type: 'text/javascript' }));
      worker = new Worker(url, { type: 'module' });
      URL.revokeObjectURL(url);
      worker.onerror = (e) => fail(e.message || 'Could not start the speech solver.');
      worker.onmessage = ({ data }) => {
        if (id !== serial) return;
        if (data.error) return fail(data.error);
        if (data.take) {
          const result: Recording = { take: data.take, file: input };
          if (!input) demo = result;
          if (isExample) other = result;
          select(result);
        } else {
          progress.value = data.part;
          status.textContent = 'Analyzing · ' + Math.round(data.part * 100) + '%';
        }
      };
      worker.postMessage({ audio, model, wasm: wasm.buffer }, [audio.buffer, model.buffer, wasm.buffer]);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  }
  timed.onclick = () => select();
  auto.onclick = () => (demo ? select(demo) : void analyze());
  river.onclick = () => {
    if (other && current === other) auto.click();
    else if (other) select(other);
    else void analyze(example(), true);
  };
  load.onclick = () => file.click();
  file.onchange = () => {
    const chosen = file.files?.[0];
    if (chosen) void analyze(chosen);
    file.value = '';
  };
  get('cancel-analysis').onclick = stop;
  const panel = get('lip-sync');
  panel.ondragover = (e) => e.preventDefault();
  panel.ondrop = (e) => {
    e.preventDefault();
    const selected = e.dataTransfer?.files[0];
    if (selected) void analyze(selected);
  };
  return () => current;
}
