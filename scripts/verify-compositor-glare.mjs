/**
 * 真机 GPU 验收：合成器的「模糊」与「眩光」（v1.142）。
 *
 * 为什么不能在 jsdom 里验：jsdom 没有 WebGL2，连 shader 编不编得过都不知道。这个脚本
 * 起一个静态服务（只发 lib/），在空白页里 import 构建产物里的 `CompositorEngine`，
 * 直接建引擎 → 跑多 pass → 用 `readScope()` 读回像素，所有断言都落在真像素上：
 *
 *   ① 模糊 radius 0 与 12：亮点的扩散面积必须显著变大、中心亮度必须降下来
 *      （v1.142 之前「模糊」节点根本没有 shader body，等于直通 —— 这两条会双红）；
 *   ② 眩光 bloom：混合 −100% 时环上没有任何额外亮度，+100% 时环上被提亮；
 *   ③ 眩光 streaks：4 条 0° 光带 → 水平方向的亮度明显高于垂直方向；
 *   ④ 眩光阈值：中灰（sRGB 128）在阈值 75% 下不起光晕（亮度不变）。
 *
 * 最后再渲一张「夜景 + 三点灯」的对比图（原图 / 眩光）落 docs/shots/compositor-glare.png。
 *
 * 用法：node scripts/verify-compositor-glare.mjs
 *   依赖：先 pnpm build（脚本读 lib/canvas/canvas-app.js）。
 *   退出码：0 = 全过；1 = 有断言失败或页面没跑起来。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIB = join(ROOT, 'lib');
const SHOTS = join(ROOT, 'docs', 'shots');
const CDP_PORT = Number(process.env.GLARE_CDP_PORT ?? 9366);

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
};

const lines = [];
let failures = 0;
const check = (name, good, extra = '') => {
  if (!good) failures += 1;
  lines.push(`${good ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
if (!chromePath) {
  console.error('找不到 Chrome/Edge，跳过真机 GPU 验收。');
  process.exit(0);
}
if (!existsSync(join(LIB, 'canvas', 'canvas-app.js'))) {
  console.error('lib/canvas/canvas-app.js 不存在：先 pnpm build。');
  process.exit(1);
}

/* ------------------------------------------------------------------ */
/* 页面：真引擎 + 真像素                                                */
/* ------------------------------------------------------------------ */

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>glare gpu check</title>
<style>
  body { margin: 0; background: #0b0d12; color: #cfd6e4; font: 13px/1.5 system-ui; }
  #demo { display: flex; gap: 8px; padding: 0; }
  .panel { display: flex; flex-direction: column; }
  .panel canvas { display: block; }
  .cap { padding: 4px 6px 6px; font-size: 12px; color: #9fb0c8; }
  #log { display: none; }
</style></head>
<body>
<div id="demo">
  <div class="panel"><canvas id="demoA" width="512" height="288"></canvas><div class="cap">原图 · 混合 −100%</div></div>
  <div class="panel"><canvas id="demoB" width="512" height="288"></canvas><div class="cap">眩光 · Bloom · 混合 +100%</div></div>
</div>
<pre id="log"></pre>
<script type="module">
import { CompositorEngine } from '/canvas/canvas-app.js';

const W = 200;
const H = 140;

const lum = (pixels, index) => 0.2126 * pixels[index] + 0.7152 * pixels[index + 1] + 0.0722 * pixels[index + 2];

/** 索引：scope 的 pixels 是逐行自上而下。 */
const at = (scope, x, y) => (y * scope.width + x) * 4;

const makeGraph = (kind, params) => ({
  nodes: [
    { id: 'input', kind: 'input', x: 0, y: 0, params: {} },
    { id: 'fx', kind, x: 200, y: 0, params },
    { id: 'output', kind: 'output', x: 420, y: 0, params: {} },
    { id: 'viewer', kind: 'viewer', x: 420, y: 220, params: {} },
  ],
  edges: [
    { id: 'e1', fromNode: 'input', fromPort: 0, toNode: 'fx', toPort: 0 },
    { id: 'e2', fromNode: 'fx', fromPort: 0, toNode: 'output', toPort: 0 },
  ],
});

/** 黑底 + 中心 6×6 白点。 */
const dotImage = () => {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const context = canvas.getContext('2d');
  context.fillStyle = '#000';
  context.fillRect(0, 0, W, H);
  context.fillStyle = '#fff';
  context.fillRect(W / 2 - 3, H / 2 - 3, 6, 6);
  return canvas.toDataURL('image/png');
};

/** 整张中灰（sRGB 128）。 */
const grayImage = () => {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const context = canvas.getContext('2d');
  context.fillStyle = 'rgb(128,128,128)';
  context.fillRect(0, 0, W, H);
  return canvas.toDataURL('image/png');
};

/** 左黑右白（验收「局部模糊只糊亮部」用的台阶图）。 */
const splitImage = () => {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const context = canvas.getContext('2d');
  context.fillStyle = '#000';
  context.fillRect(0, 0, W, H);
  context.fillStyle = '#fff';
  context.fillRect(W / 2, 0, W / 2, H);
  return canvas.toDataURL('image/png');
};

async function render(kind, params, imageUrl, width = W, height = H) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const engine = new CompositorEngine(canvas, makeGraph(kind, params));
  engine.setSize(width, height);
  engine.setImages([{ nodeId: 'n1', url: imageUrl }]);
  await engine.primeInputs();
  engine.evaluate('output');
  const scope = engine.readScope('output', width, height);
  engine.destroy();
  if (!scope) throw new Error('readScope 拿不到像素（' + (engine.lastError || '无输出') + '）');
  return scope;
}

const spreadOf = (scope, threshold) => {
  let count = 0;
  for (let i = 0; i < scope.pixels.length; i += 4) {
    if (lum(scope.pixels, i) > threshold) count += 1;
  }
  return count;
};

/** 3×3 平均亮度（坐标夹在图内）。 */
const patch = (scope, cx, cy) => {
  let sum = 0;
  let n = 0;
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const x = Math.min(scope.width - 1, Math.max(0, cx + dx));
      const y = Math.min(scope.height - 1, Math.max(0, cy + dy));
      sum += lum(scope.pixels, at(scope, x, y));
      n += 1;
    }
  }
  return sum / n;
};

const result = { cases: {} };
try {
  const dot = dotImage();
  const gray = grayImage();
  const cx = Math.round(W / 2);
  const cy = Math.round(H / 2);

  const blurOff = await render('blur', { radius: 0 }, dot);
  const blurOn = await render('blur', { radius: 12 }, dot);
  result.cases.blurOffSpread = spreadOf(blurOff, 32);
  result.cases.blurOnSpread = spreadOf(blurOn, 32);
  result.cases.blurOffCenter = patch(blurOff, cx, cy);
  result.cases.blurOnCenter = patch(blurOn, cx, cy);
  result.cases.blurOnRing = patch(blurOn, cx + 18, cy);

  const glareParams = {
    glareType: 'bloom',
    glareQuality: 'high',
    glareThreshold: 0.5,
    glareSmoothness: 0.1,
    glareSize: 28,
    glareMix: 1,
  };
  const glareOff = await render('glare', { ...glareParams, glareMix: -1 }, dot);
  const glareOn = await render('glare', glareParams, dot);
  result.cases.glareOffRing = patch(glareOff, cx + 20, cy);
  result.cases.glareOnRing = patch(glareOn, cx + 20, cy);
  result.cases.glareCenter = patch(glareOn, cx, cy);

  const streakParams = {
    ...glareParams,
    glareType: 'streaks',
    // 1 条 0° 光带：只应该往水平方向拉，垂直方向不该有
    glareStreaks: 1,
    glareAngle: 0,
    glareFade: 0.9,
    glareSize: 40,
  };
  const streaks = await render('glare', streakParams, dot);
  result.cases.streakRight = patch(streaks, cx + 30, cy);
  result.cases.streakUp = patch(streaks, cx, cy + 30);

  // 方向模糊（v1.143）：0° 双向 30px → 只往水平方向拖
  const dirBlur = await render(
    'directionalBlur',
    { angle: 0, blurLength: 30, bidirectional: true, blurFilter: 0 },
    dot,
  );
  result.cases.dirRight = patch(dirBlur, cx + 8, cy);
  result.cases.dirUp = patch(dirBlur, cx, cy + 8);

  // 镜头畸变（v1.143）：桶形把边角采样推到画面外 → 角落 alpha 掉到 0
  const lensOff = await render(
    'lensDistortion',
    { barrelAmount: 0, barrelCenterX: 0, barrelCenterY: 0, barrelScale: 1 },
    dot,
  );
  const lensOn = await render(
    'lensDistortion',
    { barrelAmount: 60, barrelCenterX: 0, barrelCenterY: 0, barrelScale: 1 },
    dot,
  );
  result.cases.cornerOff = lensOff.pixels[at(lensOff, 2, 2) + 3];
  result.cases.cornerOn = lensOn.pixels[at(lensOn, 2, 2) + 3];

  // 散景（v1.143）：强度 200% 时白点周围出现光圈光斑
  const bokehOff = await render(
    'bokeh',
    { bokehRadius: 30, bokehThreshold: 0.4, bokehGain: 0, bokehShape: 0, bokehRotation: 0 },
    dot,
  );
  const bokehOn = await render(
    'bokeh',
    { bokehRadius: 30, bokehThreshold: 0.4, bokehGain: 2, bokehShape: 0, bokehRotation: 0 },
    dot,
  );
  result.cases.bokehOffRing = patch(bokehOff, cx + 24, cy);
  result.cases.bokehOnRing = patch(bokehOn, cx + 24, cy);

  // 局部模糊（v1.144）：左黑右白的台阶，只糊亮的那一半
  const split = splitImage();
  const localBlur = await render(
    'localBlur',
    {
      localBlurRadius: 24,
      localBlurThreshold: 0.5,
      localBlurSoftness: 0.1,
      localBlurStrength: 1,
      localBlurInvert: false,
    },
    split,
  );
  result.cases.lbDark = patch(localBlur, cx - 6, cy);
  result.cases.lbBright = patch(localBlur, cx + 6, cy);
  const localBlurInvert = await render(
    'localBlur',
    {
      localBlurRadius: 24,
      localBlurThreshold: 0.5,
      localBlurSoftness: 0.1,
      localBlurStrength: 1,
      localBlurInvert: true,
    },
    split,
  );
  result.cases.lbInvertDark = patch(localBlurInvert, cx - 6, cy);

  // 光斑（v1.145）：中灰底上打一团光 → 中心变亮
  const spot = await render(
    'lightSpot',
    { spotX: 0, spotY: 0, spotRadius: 0.5, spotIntensity: 1, spotSoftness: 0.5 },
    gray,
  );
  result.cases.spotCenter = patch(spot, cx, cy);
  result.cases.spotCorner = patch(spot, 4, 4);

  // 流动模糊（v1.145）：0° 拖影 → 水平散开、垂直不动
  const flow = await render(
    'flowBlur',
    { angle: 0, blurLength: 36, flowJitter: 0.5, flowSeed: 3 },
    dot,
  );
  result.cases.flowRight = patch(flow, cx + 8, cy);
  result.cases.flowUp = patch(flow, cx, cy + 8);

  const grayGlare = await render('glare', { ...glareParams, glareThreshold: 0.75 }, gray);
  const grayPlain = await render('glare', { ...glareParams, glareMix: -1, glareThreshold: 0.75 }, gray);
  result.cases.grayPlain = patch(grayPlain, cx, cy);
  result.cases.grayGlare = patch(grayGlare, cx, cy);

  /* 交付图：夜景 + 三盏灯 + 几扇亮窗，左原图 / 右眩光（512×288，正好是 readScope 上限） */
  const DW = 512;
  const DH = 288;
  const sceneCanvas = document.createElement('canvas');
  sceneCanvas.width = DW;
  sceneCanvas.height = DH;
  const scene = sceneCanvas.getContext('2d');
  const sky = scene.createLinearGradient(0, 0, 0, DH);
  sky.addColorStop(0, '#0a1222');
  sky.addColorStop(0.55, '#16233a');
  sky.addColorStop(1, '#05070c');
  scene.fillStyle = sky;
  scene.fillRect(0, 0, DW, DH);
  // 地平线下的街面
  scene.fillStyle = '#0d1119';
  scene.fillRect(0, 200, DW, DH - 200);
  // 三盏灯：只画灯芯本身，光晕交给眩光节点
  const lamps = [
    [120, 96, 4, 'rgba(255,246,226,1)'],
    [264, 140, 3, 'rgba(255,222,180,1)'],
    [400, 76, 5, 'rgba(228,242,255,1)'],
  ];
  for (const [x, y, r, color] of lamps) {
    scene.fillStyle = color;
    scene.beginPath();
    scene.arc(x, y, r, 0, Math.PI * 2);
    scene.fill();
  }
  // 远处几扇亮窗，给眩光几个小光源
  for (const [x, y] of [
    [56, 120],
    [77, 120],
    [56, 136],
    [200, 168],
    [218, 168],
    [448, 160],
    [467, 160],
  ]) {
    scene.fillStyle = 'rgba(255,236,196,0.85)';
    scene.fillRect(x, y, 8, 6);
  }
  // 几根竖杆，给眩光一点可读的轮廓
  scene.strokeStyle = 'rgba(10,14,22,0.9)';
  scene.lineWidth = 3;
  for (const x of [120, 264, 400]) {
    scene.beginPath();
    scene.moveTo(x, 200);
    scene.lineTo(x, 96);
    scene.stroke();
  }
  const sceneUrl = sceneCanvas.toDataURL('image/png');

  const plain = await render(
    'glare',
    { ...glareParams, glareType: 'bloom', glareMix: -1, glareSize: 44, glareThreshold: 0.35 },
    sceneUrl,
    DW,
    DH,
  );
  const blown = await render(
    'glare',
    { ...glareParams, glareType: 'bloom', glareMix: 1, glareSize: 44, glareThreshold: 0.35 },
    sceneUrl,
    DW,
    DH,
  );
  const paint = (scope, id) => {
    const context = document.getElementById(id).getContext('2d');
    const image = context.createImageData(scope.width, scope.height);
    image.data.set(scope.pixels);
    context.putImageData(image, 0, 0);
  };
  paint(plain, 'demoA');
  paint(blown, 'demoB');
  result.demo = true;
} catch (error) {
  result.error = String(error && error.message ? error.message : error);
  result.stack = String(error && error.stack ? error.stack : '');
}
window.__GLARE_RESULT__ = result;
document.getElementById('log').textContent = JSON.stringify(result);
</script>
</body></html>`;

/* ------------------------------------------------------------------ */
/* 静态服务 + CDP                                                       */
/* ------------------------------------------------------------------ */

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/glare.html') {
    response.writeHead(200, { 'content-type': MIME['.html'] });
    response.end(PAGE);
    return;
  }
  const target = normalize(join(LIB, decodeURIComponent(url.pathname.replace(/^\/+/, ''))));
  if (!target.startsWith(LIB) || !existsSync(target)) {
    response.writeHead(404);
    response.end('not found');
    return;
  }
  response.writeHead(200, { 'content-type': MIME[extname(target)] ?? 'application/octet-stream' });
  response.end(readFileSync(target));
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

const profile = mkdtempSync(join(tmpdir(), 'dsh-glare-gpu-'));
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--disable-gpu',
    // 合成器要 WebGL2：headless 没有真 GPU，新 Chrome 需要这个开关才放行 SwiftShader
    '--enable-unsafe-swiftshader',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    '--window-size=680,560',
    'about:blank',
  ],
  { stdio: 'ignore', windowsHide: true },
);

function connect(wsUrl) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const settle = pending.get(message.id);
        pending.delete(message.id);
        settle(message);
      }
    });
    ws.addEventListener('error', (error) => rej(error));
    ws.addEventListener('open', () =>
      res({
        send(method, params = {}) {
          return new Promise((resolveCall, rejectCall) => {
            const callId = ++id;
            pending.set(callId, (message) =>
              message.error
                ? rejectCall(new Error(`${method}: ${JSON.stringify(message.error)}`))
                : resolveCall(message.result),
            );
            ws.send(JSON.stringify({ id: callId, method, params }));
          });
        },
        close() {
          try {
            ws.close();
          } catch {
            /* 已经关了 */
          }
        },
      }),
    );
  });
}

const stop = () => {
  try {
    chrome.kill();
  } catch {
    /* 已经退出 */
  }
  server.close();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* Windows 上句柄没放开就留给临时目录 */
  }
};

let page = null;
try {
  let target = null;
  for (let attempt = 0; attempt < 60 && !target; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const list = await response.json();
      target = list.find((entry) => entry.type === 'page') ?? null;
    } catch {
      await sleep(250);
    }
  }
  if (!target) throw new Error('CDP 端口没起来');
  page = await connect(target.webSocketDebuggerUrl);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1060,
    height: 340,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page.send('Page.navigate', { url: `${origin}/glare.html` });

  let result = null;
  for (let attempt = 0; attempt < 120 && !result; attempt += 1) {
    await sleep(250);
    const evaluated = await page.send('Runtime.evaluate', {
      expression: 'window.__GLARE_RESULT__ ?? null',
      returnByValue: true,
    });
    const value = evaluated.result?.value;
    if (value) result = value;
  }
  if (!result) throw new Error('页面 30s 内没有回传结果（可能 WebGL2/shader 编译失败）');
  if (result.error) throw new Error(result.error + (result.stack ? `\n${result.stack}` : ''));

  const c = result.cases ?? {};
  check(
    '模糊 radius 0：只有白点本身，没有扩散（基线）',
    c.blurOffSpread < 80 && c.blurOffCenter > 180,
    `spread=${c.blurOffSpread} center=${Number(c.blurOffCenter).toFixed(1)}`,
  );
  check(
    '模糊 radius 12：扩散面积显著变大（v1.142 之前这里是直通，会红）',
    c.blurOnSpread > c.blurOffSpread * 3 && c.blurOnRing > 2,
    `spread ${c.blurOffSpread} → ${c.blurOnSpread}，环上 ${Number(c.blurOnRing).toFixed(1)}`,
  );
  check(
    '模糊 radius 12：中心亮度被摊薄（不是原样复制）',
    c.blurOnCenter < c.blurOffCenter * 0.85,
    `${Number(c.blurOffCenter).toFixed(1)} → ${Number(c.blurOnCenter).toFixed(1)}`,
  );
  check(
    '眩光 bloom：混合 −100% 时环上没有额外亮度',
    c.glareOffRing < 1.5,
    `ring=${Number(c.glareOffRing).toFixed(2)}`,
  );
  check(
    '眩光 bloom：混合 +100% 时白点周围被真的提亮（多 pass 生效）',
    c.glareOnRing > 4 && c.glareOnRing > c.glareOffRing * 3,
    `ring ${Number(c.glareOffRing).toFixed(2)} → ${Number(c.glareOnRing).toFixed(2)}`,
  );
  check(
    '眩光 streaks：1 条 0° 光带 → 水平方向亮、垂直方向没有（方向对了）',
    c.streakRight > c.streakUp * 1.5 && c.streakRight > 3,
    `右 ${Number(c.streakRight).toFixed(2)} / 上 ${Number(c.streakUp).toFixed(2)}`,
  );
  check(
    '眩光阈值：中灰（128）在阈值 75% 下不起光晕（亮度不变）',
    Math.abs(c.grayGlare - c.grayPlain) < 2.5,
    `${Number(c.grayPlain).toFixed(1)} → ${Number(c.grayGlare).toFixed(1)}`,
  );
  check(
    '方向模糊：0° / 双向 / 30px → 水平拖开、垂直方向不动',
    c.dirRight > c.dirUp * 3 && c.dirRight > 5,
    `右 ${Number(c.dirRight).toFixed(2)} / 上 ${Number(c.dirUp).toFixed(2)}`,
  );
  check(
    '镜头畸变：桶形 60% 把画面角推到画外（角落 alpha 255 → 0）',
    c.cornerOff > 200 && c.cornerOn < 40,
    `alpha ${c.cornerOff} → ${c.cornerOn}`,
  );
  check(
    '散景：光斑强度 200% 时白点周围被光斑提亮（强度 0 时只有背景模糊）',
    c.bokehOnRing > 5 && c.bokehOnRing > c.bokehOffRing * 1.4,
    `环上 ${Number(c.bokehOffRing).toFixed(2)} → ${Number(c.bokehOnRing).toFixed(2)}`,
  );
  check(
    '局部模糊：亮的一侧变软、暗的一侧保持锐利（亮度当参照图）',
    c.lbBright < 225 && c.lbBright > 60 && c.lbDark < 3,
    `亮 ${Number(c.lbBright).toFixed(1)} / 暗 ${Number(c.lbDark).toFixed(1)}`,
  );
  check(
    '局部模糊：开反相后反过来（暗的一侧被糊）',
    c.lbInvertDark > 20,
    `暗侧 ${Number(c.lbInvertDark).toFixed(1)}`,
  );
  check(
    '光斑：中灰底中心被提亮、画面角不受影响',
    c.spotCenter > 190 && c.spotCorner < 150,
    `中心 ${Number(c.spotCenter).toFixed(1)} / 角 ${Number(c.spotCorner).toFixed(1)}`,
  );
  check(
    '流动模糊：0° / 36px → 水平散开、垂直方向不动',
    c.flowRight > c.flowUp * 3 && c.flowRight > 5,
    `右 ${Number(c.flowRight).toFixed(2)} / 上 ${Number(c.flowUp).toFixed(2)}`,
  );

  if (result.demo) {
    mkdirSync(SHOTS, { recursive: true });
    const shot = await page.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: 0, y: 0, width: 1032, height: 318, scale: 1 },
    });
    const file = join(SHOTS, 'compositor-glare.png');
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
    lines.push(`SHOT  ${file}`);
  }
} catch (error) {
  failures += 1;
  lines.push(`FAIL  真机 GPU 验收没跑完：${error instanceof Error ? error.message : String(error)}`);
} finally {
  page?.close();
  stop();
}

console.log(lines.join('\n'));
console.log(`\nSUMMARY pass=${lines.filter((line) => line.startsWith('PASS')).length} fail=${failures}`);
process.exit(failures ? 1 : 0);
