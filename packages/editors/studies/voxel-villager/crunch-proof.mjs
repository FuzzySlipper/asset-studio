// Render the actual rusty-parahuman export with its WGSL module. No engine,
// HTTP server or hardcoded checkout needed. This is a static material proof.
import { createRequire } from 'node:module';
import { readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const [mesh, sidecar, png] = process.argv.slice(2);
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({
  args: [
    '--enable-unsafe-webgpu',
    '--use-gl=angle',
    '--use-angle=vulkan',
    '--enable-features=Vulkan',
    '--disable-vulkan-surface',
  ],
});
try {
  const page = await browser.newPage();
  page.on('console', (m) => console.log(m.text()));
  await page.route('http://localhost/**', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><canvas width="1120" height="920"></canvas>',
    }),
  );
  await page.goto('http://localhost/');
  const { outputFiles } = await build({
    stdin: {
      contents:
        "export {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';export {envelopeNormals} from '@asset-studio/parahuman/relief'",
      resolveDir: import.meta.dirname,
    },
    format: 'iife',
    globalName: 'loader',
    bundle: true,
    write: false,
  });
  await page.addScriptTag({ content: outputFiles[0].text });
  const result = await page.evaluate(
    async ([glb, source]) => {
      const { atlas, uniforms, wgsl, regions } = JSON.parse(source);
      const device = await (await navigator.gpu.requestAdapter()).requestDevice();
      device.pushErrorScope('validation');
      const canvas = document.querySelector('canvas');
      const context = canvas.getContext('webgpu');
      const format = navigator.gpu.getPreferredCanvasFormat();
      context.configure({ device, format });
      const model = await new loader.GLTFLoader().parseAsync(
        Uint8Array.from(atob(glb), (c) => c.charCodeAt(0)).buffer,
        '',
      );
      const vertices = [],
        indices = [];
      let top = -Infinity,
        bottom = Infinity,
        width = 0;
      model.scene.traverse((obj) => {
        if (!obj.isMesh) return;
        const g = obj.geometry;
        const part = regions[model.parser.associations.get(obj.material).materials];
        const offset = vertices.length / 7;
        const p = g.attributes.position;
        const lift = loader.envelopeNormals(g);
        for (let i = 0; i < p.count; i++) {
          vertices.push(p.getX(i), p.getY(i), p.getZ(i), ...lift[i].toArray(), part);
          width = Math.max(width, Math.abs(p.getX(i)));
          top = Math.max(top, p.getY(i));
          bottom = Math.min(bottom, p.getY(i));
        }
        for (const i of g.index.array) indices.push(i + offset);
      });
      const span = Math.max(top - bottom, (2 * width * 920) / 1120) * 1.06;
      const module = device.createShaderModule({
        code:
          wgsl +
          `
 struct Vertex {
   @builtin(position) clip:vec4f, @location(0) p:vec3f, @location(1) n:vec3f,
   @location(2) env:vec2f, @location(3) @interpolate(flat) owner:u32,
 }
 fn project(p:vec3f)->vec4f {
   return vec4f(p.x*${(2 * 920) / 1120 / span}, (p.y-${(top + bottom) / 2})*${2 / span},.5-.25*p.z,1.);
 }
 @vertex fn vs(@location(0) p:vec3f,@location(1) n:vec3f,@location(2) part:f32)->Vertex{
   let env=crunch_envelope(p,u32(part));
   let lifted=p+n*env.y*crunch.grid.w;
   return Vertex(project(lifted),lifted,n,env,u32(part));
 }
 struct Pixel { @location(0) color:vec4f,@builtin(frag_depth) depth:f32 }
 @fragment fn fs(v:Vertex)->Pixel{
   // Separate moving eye and mouth surfaces use flat proof colours.
   if v.owner>=4u {return Pixel(select(vec4f(.11,.05,.05,1.),vec4f(.83,.77,.68,1.),v.owner==4u),v.clip.z);}
   let view=vec3f(0.,0.,1.);
   let sun=normalize(vec3f(.54,.535,.88));
   let n=normalize(v.n);
   let hit=crunch_trace(v.p,n,view,v.env,v.owner);
   if hit.id==0u { discard; }
   let rotation=mat3x3f(vec3f(1.,0.,0.),vec3f(0.,1.,0.),view);
   let light=crunch_light(hit,rotation,vec3f(0.),0.,sun);
   let clip=project(select(v.p,hit.local,v.env.y>.2));
   return Pixel(vec4f(crunch_shade(hit,light,view,sun,1.),1.),crunch_depth(clip,n,hit));
 }`,
      });
      const pipeline = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: {
          module,
          entryPoint: 'vs',
          buffers: [
            {
              arrayStride: 28,
              attributes: [
                { shaderLocation: 0, format: 'float32x3', offset: 0 },
                { shaderLocation: 1, format: 'float32x3', offset: 12 },
                { shaderLocation: 2, format: 'float32', offset: 24 },
              ],
            },
          ],
        },
        fragment: { module, entryPoint: 'fs', targets: [{ format }] },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' },
      });
      function buffer(data, usage) {
        const buf = device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(buf, 0, data);
        return buf;
      }
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(2),
        entries: [
          new Float32Array(uniforms.flat()),
          new Uint32Array(atlas.pages.flat()),
          new Uint32Array(atlas.samples),
          new Uint32Array(atlas.palette),
        ].map((data, binding) => ({
          binding,
          resource: { buffer: buffer(data, binding ? GPUBufferUsage.STORAGE : GPUBufferUsage.UNIFORM) },
        })),
      });
      const depth = device.createTexture({
        size: [canvas.width, canvas.height],
        format: 'depth32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: context.getCurrentTexture().createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0.08, 0.11, 0.15, 1],
          },
        ],
        depthStencilAttachment: {
          view: depth.createView(),
          depthLoadOp: 'clear',
          depthClearValue: 1,
          depthStoreOp: 'store',
        },
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(2, group);
      pass.setVertexBuffer(0, buffer(new Float32Array(vertices), GPUBufferUsage.VERTEX));
      pass.setIndexBuffer(buffer(new Uint32Array(indices), GPUBufferUsage.INDEX), 'uint32');
      pass.drawIndexed(indices.length);
      pass.end();
      device.queue.submit([encoder.finish()]);
      const image = canvas.toDataURL();
      return { image, error: (await device.popErrorScope())?.message };
    },
    [await readFile(mesh, 'base64'), await readFile(sidecar, 'utf8')],
  );
  if (result.error) {
    console.error(result.error);
    process.exitCode = 1;
  } else await writeFile(png, Buffer.from(result.image.split(',')[1], 'base64'));
} finally {
  await browser.close();
}
