import { mouthKeys, type Take } from './lip-sync';
import { poses } from './sequences';

// Draw once per recording. Only the cursor moves at playback speed.
export function waveform(seek: (fraction: number) => void) {
  const plot = document.getElementById('wave')!;
  const canvas = document.getElementById('levels') as HTMLCanvasElement;
  const head = plot.querySelector('span')!;
  function point(e: PointerEvent) {
    const { left, width } = plot.getBoundingClientRect();
    seek(Math.max(0, Math.min(1, (e.clientX - left) / width)));
  }
  plot.onpointerdown = (e) => {
    plot.setPointerCapture(e.pointerId);
    point(e);
  };
  plot.onpointermove = (e) => {
    if (plot.hasPointerCapture(e.pointerId)) point(e);
  };
  return {
    cursor(fraction: number) {
      head.style.left = 'calc(' + 100 * fraction + '% - 1px)';
    },
    draw(take?: Take) {
      plot.hidden = !take;
      if (!take) return;
      const w = (canvas.width = 900),
        h = (canvas.height = 126);
      const g = canvas.getContext('2d')!;
      g.fillStyle = '#347977';
      g.strokeStyle = '#ffc18d';
      g.lineWidth = 4;
      g.beginPath();
      for (const { time, level, mouth } of take.frames) {
        const x = (w * time) / take.duration;
        const height = Math.sqrt(level) * h * 0.94;
        g.fillRect(x, (h - height) / 2, Math.ceil((0.02 * w) / take.duration), height);
        const jaw = mouthKeys.reduce((s, k) => s + poses[k].jaw * mouth[k], 0);
        g.lineTo(x, h * (0.94 - 1.88 * jaw));
      }
      g.stroke();
    },
  };
}
