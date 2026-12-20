#!/usr/bin/env node
/**
 * Extract canonical 2D body + facial landmarks from front/side/back reference PNGs
 * using MediaPipe PoseLandmarker + FaceLandmarker (WASM via headless Chromium),
 * emitting the exact JSON schema consumed by `studio parahuman fit-ref -landmarks <json>`.
 *
 * Usage:
 *   node packages/parahuman/scripts/extract-mediapipe-landmarks.mjs \
 *     --front body_front.png [--side body_side.png] [--back body_back.png] \
 *     --out landmarks.json
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--') && i + 1 < argv.length) {
      out[k.slice(2)] = argv[++i];
    }
  }
  return out;
}

const args = parseArgs(process.argv);
if (!args.out || (!args.front && !args.side && !args.back)) {
  console.error('Usage: --front <png> [--side <png>] [--back <png>] --out <landmarks.json>');
  process.exit(2);
}

const modelsDir = args['models-dir'] || process.env.MEDIAPIPE_MODELS_DIR || '/home/agent/Humanoit/PrivateAssets/Companion/Packages';
const poseModel = path.join(modelsDir, 'pose.task');
const faceModel = path.join(modelsDir, 'face.task');
const mpPkgDir = args['mediapipe-dir'] || '/home/agent/dev/experiments/humanoit/node_modules/@mediapipe/tasks-vision';
const wasmDir = path.join(mpPkgDir, 'wasm');
const visionBundle = path.join(mpPkgDir, 'vision_bundle.mjs');

for (const reqPath of [poseModel, faceModel, visionBundle, wasmDir]) {
  if (!fs.existsSync(reqPath)) {
    console.error(`Missing required MediaPipe asset: ${reqPath}`);
    process.exit(1);
  }
}

// Resolve playwright-core from asset-studio or humanoit node_modules
let chromium;
for (const cand of [
  '/home/agent/dev/asset-studio/node_modules/playwright-core/index.mjs',
  '/home/agent/dev/experiments/humanoit/node_modules/playwright-core/index.mjs',
]) {
  if (fs.existsSync(cand)) {
    ({ chromium } = await import(cand));
    break;
  }
}
if (!chromium) {
  const req = createRequire(import.meta.url);
  ({ chromium } = req('playwright-core'));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.png': 'image/png',
};

// Local ephemeral static server serving MediaPipe bundle, WASM, models, and input images
const inputs = {};
for (const k of ['front', 'side', 'back']) {
  if (args[k]) inputs[k] = path.resolve(args[k]);
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  let filePath = null;
  if (urlPath === '/' || urlPath === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><html><body>OK</body></html>');
    return;
  } else if (urlPath === '/vision_bundle.mjs') {
    filePath = visionBundle;
  } else if (urlPath.startsWith('/wasm/')) {
    filePath = path.join(wasmDir, path.basename(urlPath));
  } else if (urlPath === '/models/pose.task') {
    filePath = poseModel;
  } else if (urlPath === '/models/face.task') {
    filePath = faceModel;
  } else if (urlPath.startsWith('/img/')) {
    const key = path.basename(urlPath, '.png');
    filePath = inputs[key] || null;
  }
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const browser = await chromium.launch({
  executablePath: fs.existsSync('/home/agent/.local/bin/chromium') ? '/home/agent/.local/bin/chromium' : undefined,
  headless: true,
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

try {
  const page = await browser.newPage();
  await page.goto(`${baseUrl}/index.html`);

  const result = await page.evaluate(async ({ baseUrl, viewKeys }) => {
    const { FilesetResolver, PoseLandmarker, FaceLandmarker } = await import(`${baseUrl}/vision_bundle.mjs`);
    const vision = await FilesetResolver.forVisionTasks(`${baseUrl}/wasm`);
    const pose = await PoseLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: `${baseUrl}/models/pose.task`, delegate: 'CPU' },
      runningMode: 'IMAGE',
      numPoses: 1,
    });
    const face = await FaceLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: `${baseUrl}/models/face.task`, delegate: 'CPU' },
      runningMode: 'IMAGE',
      numFaces: 1,
    });

    const loadImg = (url) =>
      new Promise((res, rej) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => res(img);
        img.onerror = rej;
        img.src = url;
      });

    // MediaPipe Pose 33-landmark indices:
    // 0: nose, 2: left_eye, 5: right_eye, 11: left_shoulder, 12: right_shoulder,
    // 13: left_elbow, 14: right_elbow, 15: left_wrist, 16: right_wrist,
    // 23: left_hip, 24: right_hip, 25: left_knee, 26: right_knee, 27: left_ankle, 28: right_ankle
    const POSE_MAP = [
      [11, 'shoulderL', 1.4],
      [12, 'shoulderR', 1.4],
      [13, 'elbowL', 0.9],
      [14, 'elbowR', 0.9],
      [15, 'wristL', 0.8],
      [16, 'wristR', 0.8],
      [23, 'hipL', 1.3],
      [24, 'hipR', 1.3],
      [25, 'kneeL', 1.1],
      [26, 'kneeR', 1.1],
      [27, 'ankleL', 1.0],
      [28, 'ankleR', 1.0],
    ];

    const out = {};
    for (const kind of viewKeys) {
      const img = await loadImg(`${baseUrl}/img/${kind}.png`);
      const lms = {};

      const pRes = pose.detect(img);
      const plm = pRes?.landmarks?.[0];
      if (plm && plm.length >= 29) {
        if (kind === 'front' || kind === 'back') {
          for (const [idx, name, w] of POSE_MAP) {
            const p = plm[idx];
            if (!p || (p.visibility !== undefined && p.visibility < 0.35)) continue;
            // MediaPipe labels anatomical left/right; on front views subject's left is image-right (+X)
            lms[name] = { u: Number(p.x.toFixed(5)), v: Number(p.y.toFixed(5)), weight: w };
          }
          // Neck midpoint
          const sL = plm[11], sR = plm[12];
          if (sL && sR) {
            lms.neck = {
              u: Number(((sL.x + sR.x) * 0.5).toFixed(5)),
              v: Number(((sL.y + sR.y) * 0.5 - 0.015).toFixed(5)),
              weight: 1.0,
            };
          }
          // Pelvis midpoint
          const hL = plm[23], hR = plm[24];
          if (hL && hR) {
            lms.pelvis = {
              u: Number(((hL.x + hR.x) * 0.5).toFixed(5)),
              v: Number(((hL.y + hR.y) * 0.5).toFixed(5)),
              weight: 1.0,
            };
          }
        } else if (kind === 'side') {
          // On side profile, only keep high-visibility near-side anatomical landmarks (avoid far-side noise)
          const leftVis = (plm[11]?.visibility ?? 0) + (plm[23]?.visibility ?? 0) + (plm[25]?.visibility ?? 0);
          const rightVis = (plm[12]?.visibility ?? 0) + (plm[24]?.visibility ?? 0) + (plm[26]?.visibility ?? 0);
          const useLeft = leftVis >= rightVis;
          const pick = (iL, iR, name, w) => {
            const p = plm[useLeft ? iL : iR];
            if (p && (p.visibility === undefined || p.visibility >= 0.35)) {
              lms[name] = { u: Number(p.x.toFixed(5)), v: Number(p.y.toFixed(5)), weight: w };
            }
          };
          pick(11, 12, useLeft ? 'shoulderL' : 'shoulderR', 1.0);
          pick(23, 24, useLeft ? 'hipL' : 'hipR', 1.0);
          pick(25, 26, useLeft ? 'kneeL' : 'kneeR', 1.0);
          pick(27, 28, useLeft ? 'ankleL' : 'ankleR', 0.9);
        }

        // Run FaceLandmarker on a tight head crop for crisp eye/nose/jaw landmarks!
        if (kind === 'front' || kind === 'side') {
          const nose = plm[0];
          const sL = plm[11], sR = plm[12];
          if (nose && sL && sR) {
            const shY = (sL.y + sR.y) * 0.5;
            const headSpan = Math.max(0.14, (shY - nose.y) * 2.8);
            const cx = nose.x * img.width;
            const cy = nose.y * img.height;
            const sidePx = Math.round(headSpan * img.height);
            const x0 = Math.max(0, Math.round(cx - sidePx * 0.55));
            const y0 = Math.max(0, Math.round(cy - sidePx * 0.55));
            const cw = Math.min(img.width - x0, Math.round(sidePx * 1.1));
            const ch = Math.min(img.height - y0, Math.round(sidePx * 1.1));
            if (cw > 32 && ch > 32) {
              const canvas = document.createElement('canvas');
              canvas.width = cw;
              canvas.height = ch;
              const ctx = canvas.getContext('2d');
              ctx.drawImage(img, x0, y0, cw, ch, 0, 0, cw, ch);
              const fRes = face.detect(canvas);
              const flm = fRes?.faceLandmarks?.[0];
              if (flm && flm.length >= 468) {
                const toNorm = (pt) => ({
                  u: Number(((x0 + pt.x * cw) / img.width).toFixed(5)),
                  v: Number(((y0 + pt.y * ch) / img.height).toFixed(5)),
                });
                // 468-pt MediaPipe Face Mesh: 1=noseTip, 152=chin/jaw, 10=forehead top,
                // 33/133=right eye corners (viewer left -> anatomical right), 263/362=left eye corners (viewer right -> anatomical left)
                lms.noseTip = { ...toNorm(flm[1]), weight: 1.8 };
                lms.jaw = { ...toNorm(flm[152]), weight: 1.6 };
                if (kind === 'front') {
                  const eL = { x: (flm[263].x + flm[362].x) * 0.5, y: (flm[263].y + flm[362].y) * 0.5 };
                  const eR = { x: (flm[33].x + flm[133].x) * 0.5, y: (flm[33].y + flm[133].y) * 0.5 };
                  lms.eyeL = { ...toNorm(eL), weight: 1.8 };
                  lms.eyeR = { ...toNorm(eR), weight: 1.8 };
                }
              }
            }
          }
        }
      }
      out[kind] = lms;
    }
    return out;
  }, { baseUrl, viewKeys: Object.keys(inputs) });

  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(result, null, 2) + '\n');
  const counts = Object.fromEntries(Object.entries(result).map(([k, v]) => [k, Object.keys(v).length]));
  console.log('EXTRACTED_LANDMARKS', JSON.stringify({ out: args.out, counts }));
} finally {
  await browser.close();
  server.close();
}
