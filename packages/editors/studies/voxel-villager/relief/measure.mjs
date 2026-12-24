// Replay the model embedded by build.mjs using the current study renderer.
// Measure one method at a time, excluding the UI and screenshot readback.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const html = await readFile(process.argv[2], 'utf8');
const { outputFiles } = await build({
  entryPoints: [path.join(import.meta.dirname, 'stage.ts')],
  bundle: true,
  format: 'iife',
  globalName: 'lab',
  write: false,
  minify: true,
});
const args = process.argv.includes('--vulkan')
  ? ['--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', '--disable-vulkan-surface']
  : [];
const browser = await chromium.launch({ args });
try {
  const page = await browser.newPage({ viewport: { width: 600, height: 800 } });
  await page.setContent('<style>body{margin:0}</style><div style="width:600px;height:800px"></div>');
  await page.addScriptTag({ content: outputFiles[0].text });
  const report = await page.evaluate(async (data) => {
    const packed = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const model = await new Response(
      new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).json();
    const { state, gl: renderer, maps, draw, counts } = lab.stage(document.querySelector('div'), model);
    const gl = renderer.getContext();
    const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const device = gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    const textures = [maps.pages, maps.samples, maps.palette].map((tex) => tex.image.data.byteLength);
    const rows = [];
    const methods = [
      [0, 1],
      [5, 1],
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 0],
      [4, 1],
      [4, 2],
    ];
    const summary = (values) => {
      values.sort((a, b) => a - b);
      return [0.1, 0.5, 0.9].map((q) =>
        values.length ? +values[Math.floor(values.length * q)].toFixed(3) : null,
      );
    };
    for (const view of [1, 0])
      for (const [method, lod] of methods) {
        Object.assign(state, { view, methods: [method], lods: [lod] });
        for (let i = 0; i < 8; i++) {
          state.frame = i;
          draw();
        }
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
        const gpu = [],
          cpu = [];
        for (let i = 0; i < model.walk.frames.length; i++) {
          state.frame = i;
          const query = ext && gl.createQuery();
          if (query) gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
          const t = performance.now();
          draw();
          cpu.push(performance.now() - t);
          if (!query) continue;
          gl.endQuery(ext.TIME_ELAPSED_EXT);
          gl.flush();
          while (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE) && !gl.isContextLost()) {
            await new Promise((resolve) => setTimeout(resolve, 3));
          }
          if (!gl.isContextLost() && !gl.getParameter(ext.GPU_DISJOINT_EXT))
            gpu.push(gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
          gl.deleteQuery(query);
        }
        rows.push({
          view: view ? 'Full body' : 'Portrait',
          method: lab.names[method],
          ...counts(method, lod),
          frames: cpu.length,
          gpuSamples: gpu.length,
          cpuMs: summary(cpu),
          gpuMs: summary(gpu),
        });
      }
    return {
      device,
      textures,
      viewport: [gl.drawingBufferWidth, gl.drawingBufferHeight],
      percentiles: [10, 50, 90],
      rows,
    };
  }, html.split('study.show("').at(-1).split('"')[0]);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
}
