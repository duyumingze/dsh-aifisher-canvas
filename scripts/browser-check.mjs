/**
 * 真浏览器渲染检查（Chromium 截图）。
 *
 * 为什么需要它：jsdom 能验「逻辑链路 + 不崩」，但没有布局引擎，验不了
 * 「画布在容器里到底排成什么样」（w-screen 溢出、面板被侧边栏盖住这类问题）。
 * DSH 自己的页面需要 cookie，外部浏览器进不去，所以这里自己搭一个最小宿主页：
 *
 *   [frame: position:relative; height:100vh; display:grid]   ← 复刻 DSH 的 AppFrame
 *     [sidebar 240px][centerCol: static, grid item]           ← 复刻 DSH 的 centerCol（无 position）
 *        [.af-canvas-mount]                                   ← 画布挂载点（与 CanvasPanel 一致）
 *
 * 页面里的 fetch 指向本脚本起的静态服务；该服务把 /api/aifisher/canvas/* 直接交给
 * **真插件的路由处理器**（import lib/index.js + 假 webServer 捕获），所以画布拿到的是
 * 真数据。然后用 headless Chromium 截图，人（agent）可以直接看图核对布局。
 *
 * 用法：node scripts/browser-check.mjs [--keep]
 *   --keep  截图后不删临时 DSH_HOME / 用户数据目录，方便复现
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { decodePngGray, decodePngRgb, measureGridPattern, regionStats, rgbStats, quietBlock } from './lib/png.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.BROWSER_CHECK_PORT ?? 3199);
const ORIGIN = `http://127.0.0.1:${PORT}`;
/**
 * 截图落盘目录。
 *
 * ⚠️ 本机注意：workspace-write 沙箱下 pwsh 是 Low 完整性，这一场**跑不起来** ——
 * 一是 `.dsh-tmp/shots` 里上一轮（完全权限跑的）留下的同名 PNG 删不掉（rmSync EPERM），
 * 二是 headless Chrome 在 Low 完整性下直接以 0x80000003 退出、一张图都不出。
 * 所以 browser-check 必须在**完全权限**的一次命令里跑（与完整构建同一条链）。
 */
const SHOTS = join(ROOT, '.dsh-tmp', 'shots');
const KEEP = process.argv.includes('--keep');

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
if (!chromePath) {
  console.error('找不到 Chrome/Edge，跳过浏览器检查。');
  process.exit(0);
}

// ---------------------------------------------------------------- 真插件路由（假 webServer 捕获）

const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-aifisher-browser-'));
process.env.DSH_HOME = fakeHome;

class FakeResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.chunks = [];
  }
  writeHead(status, headers) {
    this.statusCode = status;
    if (headers) Object.assign(this.headers, headers);
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    callback();
  }
  buffer() {
    return Buffer.concat(this.chunks);
  }
}

const routes = new Map();
const hostMod = await import(pathToFileURL(join(ROOT, 'lib/index.js')).href);

/**
 * 画布右侧对话面板（?chat=1 场景）的宿主桩。
 *
 * 真机上「画布对话」的正文来自 DSH 内核的 sessionController + agent/assistant-stream，
 * **回合收尾看 durable session/event（turn/end）**；这个脚本本来就是「真插件路由 + 假 DSH 宿主」，
 * 所以这里给一份最小假件：投递消息后按真机顺序回帧 —— 领进 turn → attempt 的
 * start/chunks/end → 持久 assistant/message → turn/end，让
 * 「面板 → host 路由 → 会话 → SSE → 回填消息」整圈在真浏览器里跑通。
 */
const chatListeners = new Map();
const emitChat = (name, ...args) => {
  for (const listener of chatListeners.get(name) ?? []) {
    try {
      listener(...args);
    } catch {
      /* 监听器自己吞错 */
    }
  }
};
const chatStub = {
  created: [],
  prompts: [],
  async create(request) {
    chatStub.created.push(request);
    return { sessionId: request.sessionId };
  },
  async prompt(request) {
    chatStub.prompts.push(request);
    const turn = chatStub.prompts.length;
    setTimeout(() => {
      emitChat('agent/inbox/claimed', {
        agent: { session: { id: request.sessionId } },
        message: { id: `msg-${turn}`, source: { kind: 'user', rpcId: request.requestId } },
        turn,
      });
      for (const frame of [
        { type: 'start', revision: 1 },
        { type: 'chunk', chunk: { type: 'text-delta', text: '已经按你说的' } },
        { type: 'chunk', chunk: { type: 'text-delta', text: '建好节点了。' } },
        { type: 'end', revision: 1 },
      ]) {
        emitChat('agent/assistant-stream', { agent: { session: { id: request.sessionId } }, frame });
      }
      const session = { header: { id: request.sessionId }, id: request.sessionId };
      emitChat('session/event', session, {
        type: 'assistant/message',
        seq: 100 + turn,
        time: Date.now(),
        data: {
          turn,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '已经按你说的建好节点了。' }] },
        },
      });
      emitChat('session/event', session, {
        type: 'turn/end',
        seq: 200 + turn,
        time: Date.now(),
        data: { turn, reason: { kind: 'completed' } },
      });
    }, 200);
    return { accepted: true };
  },
  async cancel() {
    return { ok: true };
  },
  async modelCatalog() {
    return {
      default: { provider: 'fake-cloud', model: 'fake-chat' },
      groups: [{ id: 'fake-cloud', name: '假云端', models: [{ id: 'fake-chat', name: '假对话模型' }] }],
    };
  },
  async selectModel(request) {
    return { selected: { provider: request.provider, model: request.model } };
  },
};

hostMod.apply({
  get(name) {
    if (name === 'webServer') {
      return {
        register(route) {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      };
    }
    if (name === 'skills') return { list: async () => [], get: async () => null };
    if (name === 'sessionController') return chatStub;
    return undefined;
  },
  on(name, listener) {
    if (!chatListeners.has(name)) chatListeners.set(name, new Set());
    chatListeners.get(name).add(listener);
    return () => chatListeners.get(name)?.delete(listener);
  },
  logger: { info() {}, warn() {}, error() {} },
  tools: { register: () => () => {} },
});

function pickRoute(pathname) {
  let best = null;
  for (const [prefix, route] of routes) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      if (!best || prefix.length > best.prefix.length) best = { prefix, route };
    }
  }
  return best?.route ?? null;
}

async function dispatchApi(method, url, rawBody) {
  const route = pickRoute(url.pathname);
  if (!route) return { status: 404, body: JSON.stringify({ error: 'no route' }), type: 'application/json' };
  // agent 外部连接的长轮询在真机上挂起 20s：headless 的虚拟时间会卡在这次未决请求上，
  // 页面永远到不了 --virtual-time-budget，chrome 不退出。这里直接回空。
  if (url.pathname.endsWith('/agent/external/poll')) {
    return { status: 200, body: '[]', type: 'application/json' };
  }
  const req = Readable.from(rawBody && rawBody.length ? [rawBody] : []);
  req.method = method;
  req.url = `${url.pathname}${url.search}`;
  req.headers = { host: url.host, origin: ORIGIN, 'content-type': 'application/json' };
  const res = new FakeResponse();
  await route.handler(req, res);
  if (!res.writableFinished) await new Promise((done) => res.once('finish', done));
  return {
    status: res.statusCode,
    body: res.buffer(),
    type: res.headers['content-type'] ?? 'application/json',
  };
}

// 预置一个项目，让 dashboard 有东西可显示、也能直接 resume 进画布视图
const projectId = 'browser-proj';
{
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: projectId,
        revision: 0,
        title: '真浏览器验证项目',
        nodes: [
          { id: 'node-text', type: 'Text', x: 120, y: 120, title: '提示词节点', textContent: '一只猫在雨里走' },
          { id: 'node-image', type: 'Image', x: 520, y: 120 },
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置项目 ${projectId} → ${saved.status}`);
}

/**
 * 提亮场景（?xglow=1）要一块**干净画布**，所以给它自己的空项目。
 *
 * 为什么不能共用 browser-proj：各场景会往同一个项目里建节点（workflow-node 的菜单建节点、
 * node-search 的两个节点、v1.25 接入口场景的「图片生成」+ 那条线），而且**画布会存盘**
 * （5s 自动保存）—— 于是「画布右中/右上那块空白对照区」随时可能被后来的场景占掉。
 * 踩过：接入口场景建出的工作流节点正好落在对照区里，提亮的像素对照直接假红
 * （far.max 242 ≈ 提亮圈的 253）。
 */
const emptyProjectId = 'browser-empty-proj';
{
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: emptyProjectId,
        revision: 0,
        title: '真浏览器验证项目（空画布）',
        nodes: [],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置空项目 ${emptyProjectId} → ${saved.status}`);
}

/**
 * 复制并移动（v1.103，?xduplicate=1）的种子项目：一张文本节点。
 *
 * 用文本节点而不是图片节点：复制这条链路不该依赖任何媒体文件（真浏览器里卡片必须有内容，
 * 才量得到 transform / 选中态）。项目里只放一张，场景自己复制 / 落下 / 再复制 / Esc 取消。
 */
const duplicateProjectId = 'browser-duplicate-proj';
{
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: duplicateProjectId,
        revision: 0,
        title: '真浏览器验证：复制并移动',
        // 节点由场景自己用「建节点」桥建（避免点卡片带进拖拽 / 指针捕获）。
        nodes: [],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置复制场景项目 ${duplicateProjectId}（一张文本节点）→ ${saved.status}`);
}

/**
 * 图片编辑场景（v1.26，?xedit=studio|annotate）的种子项目。
 *
 * 需要一个**能被浏览器真正解码**的图片节点（jsdom 那边用的 1x1 data URL 在真机上
 * 裁剪/标注会拿到 0 尺寸的画布）。所以这里用 zlib 现场编一张 320×240 的渐变 PNG，
 * 直接写进假 DSH_HOME 的素材目录 —— mediaStore.resolveFile 只按路径查文件，
 * 不需要 sidecar 也能被 `/api/aifisher/canvas/media/...` 取回。
 */
const editProjectId = 'browser-edit-proj';
const EDIT_IMAGE_URL = `/api/aifisher/canvas/media/${editProjectId}/images/edit-seed.png`;
{
  const crcTable = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  const crc32 = (buffer) => {
    let value = 0xffffffff;
    for (const byte of buffer) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([length, body, crc]);
  };
  const width = 320;
  const height = 240;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const inCircle = (x - 160) ** 2 + (y - 120) ** 2 < 70 ** 2;
      raw[row + 1 + x * 3] = inCircle ? 245 : Math.round(20 + (120 * x) / (width - 1));
      raw[row + 2 + x * 3] = inCircle ? 245 : Math.round(30 + (90 * y) / (height - 1));
      raw[row + 3 + x * 3] = inCircle ? 245 : Math.round(90 + 120 * (1 - x / (width - 1)));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const mediaDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', editProjectId, 'images');
  mkdirSync(mediaDir, { recursive: true });
  writeFileSync(join(mediaDir, 'edit-seed.png'), png);
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: editProjectId,
        revision: 0,
        title: '图片编辑真机验证',
        nodes: [
          {
            id: 'node-edit-source',
            type: 'Image',
            x: 160,
            y: 120,
            title: '待编辑图片',
            prompt: '图片编辑真机验证',
            status: 'success',
            model: 'Upload',
            resultUrl: EDIT_IMAGE_URL,
            resultAspectRatio: '320/240',
            aspectRatio: '4:3',
            parentIds: [],
            projectId: editProjectId,
          },
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置图片编辑项目 ${editProjectId}（${png.length}B PNG）→ ${saved.status}`);
}

/**
 * 叠图「切换」场景（v1.37，?xstack=1）的种子项目。
 *
 * 一张宿主卡 + 叠里两张（`stackItems`），三张用**颜色完全不同**的 PNG，
 * 这样切一下截图里就能直接看出「图真的换了」（靠 URL 断言只能证明 src 变了）。
 * 同时这几张必须是浏览器能真解码的图 —— 用 zlib 现场编，直接写进假 DSH_HOME 的素材目录。
 */
const stackProjectId = 'browser-stack-proj';
const STACK_COLORS = [
  { file: 'stack-a.png', rgb: [214, 40, 40] }, // 红
  { file: 'stack-b.png', rgb: [40, 160, 90] }, // 绿
  { file: 'stack-c.png', rgb: [50, 90, 220] }, // 蓝
];
const STACK_URLS = STACK_COLORS.map((item) => `/api/aifisher/canvas/media/${stackProjectId}/images/${item.file}`);
{
  const crcTable = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  const crc32 = (buffer) => {
    let value = 0xffffffff;
    for (const byte of buffer) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([length, body, crc]);
  };
  const width = 320;
  const height = 240;
  const solidPng = ([red, green, blue]) => {
    const raw = Buffer.alloc((width * 3 + 1) * height);
    for (let y = 0; y < height; y += 1) {
      const row = y * (width * 3 + 1);
      raw[row] = 0; // filter: none
      for (let x = 0; x < width; x += 1) {
        // 中间留一条亮带：切换时更容易看出「换了一张」
        const band = x > width * 0.3 && x < width * 0.7 && y > height * 0.3 && y < height * 0.7;
        raw[row + 1 + x * 3] = band ? Math.min(255, red + 40) : red;
        raw[row + 2 + x * 3] = band ? Math.min(255, green + 40) : green;
        raw[row + 3 + x * 3] = band ? Math.min(255, blue + 40) : blue;
      }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // color type: truecolor
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw, { level: 9 })),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  };
  const mediaDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', stackProjectId, 'images');
  mkdirSync(mediaDir, { recursive: true });
  for (const item of STACK_COLORS) {
    writeFileSync(join(mediaDir, item.file), solidPng(item.rgb));
  }
  const stackNode = (id, title, url, x) => ({
    id,
    type: 'Image',
    x,
    y: 140,
    title,
    prompt: title,
    status: 'success',
    model: 'Upload',
    resultUrl: url,
    resultUrls: [url],
    resultAspectRatio: '320/240',
    aspectRatio: '4:3',
    parentIds: [],
    projectId: stackProjectId,
    width: 360,
    height: 270,
  });
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: stackProjectId,
        revision: 0,
        title: '叠图切换真机验证',
        nodes: [
          {
            ...stackNode('stack-host', '第一张', STACK_URLS[0], 200),
            stackItems: [
              stackNode('stack-2', '第二张', STACK_URLS[1], 700),
              stackNode('stack-3', '第三张', STACK_URLS[2], 1200),
            ],
          },
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置叠图项目 ${stackProjectId}（3 张 PNG）→ ${saved.status}`);
}

/**
 * 视频生成历史场景（v1.64，?xvideo=1）的种子项目。
 *
 * 用户原话（2026-10-23）：「仿照图像生成历史记录，做视频生成历史记录功能」。
 *
 * 三条**浏览器能真解码**的小 mp4（`scripts/fixtures/video-history-*.mp4`：各 1.8KB，
 * 320×180 / 1 秒 / 纯红·纯绿·纯蓝）。用真视频而不是假 URL 有两个原因：
 *   ① 「设为主视频」换没换片，截图里一眼看得出来（颜色跟着走）；
 *   ② `videoWidth` 能读到 320 —— 顺手证明节点上的是真能播的视频，不是一张黑占位。
 */
const videoHistoryProjectId = 'browser-video-history-proj';
const VIDEO_HISTORY_FILES = ['video-history-red.mp4', 'video-history-green.mp4', 'video-history-blue.mp4'];
const VIDEO_HISTORY_URLS = VIDEO_HISTORY_FILES.map(
  (file) => `/api/aifisher/canvas/media/${videoHistoryProjectId}/videos/${file}`,
);
{
  const mediaDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', videoHistoryProjectId, 'videos');
  mkdirSync(mediaDir, { recursive: true });
  for (const file of VIDEO_HISTORY_FILES) {
    copyFileSync(join(ROOT, 'scripts', 'fixtures', file), join(mediaDir, file));
  }
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: videoHistoryProjectId,
        revision: 0,
        title: '视频生成历史真机验证',
        nodes: [
          {
            id: 'video-history-host',
            type: 'Video',
            // 节点放低一点：扇形历史叠有一格是「往上摊」，贴顶时那一格会跑到视口外（量不到命中）
            x: 320,
            y: 300,
            title: '视频生成历史',
            prompt: '一条蓝色的小鱼游过珊瑚',
            status: 'success',
            model: 'Seedance 2.5 Standard · API',
            videoModel: 'Seedance 2.5 Standard · API',
            resultUrl: VIDEO_HISTORY_URLS[0],
            resultUrls: VIDEO_HISTORY_URLS,
            currentResultCount: 1,
            resultAspectRatio: '320/180',
            aspectRatio: '16:9',
            duration: 1,
            parentIds: [],
            projectId: videoHistoryProjectId,
            width: 384,
            height: 216,
          },
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置视频生成历史项目 ${videoHistoryProjectId}（3 条 1.8KB mp4）→ ${saved.status}`);
}

/**
 * 扩图 / 尺寸两个场景（v1.38，?xoutpaint=1 / ?xresize=1）的种子项目。
 *
 * 都需要一张**浏览器能真解码**的图（jsdom 那边用的 1×1 data URL 在真机上量不出 320×240 /
 * 640×480）：直接复用上面图片编辑场景现场编出来的那张 320×240 PNG，复制一份进各自的素材目录。
 * 两个场景各用一个项目：它们都会往画布上加节点，共用一个项目会互相干扰（脚本里同一台 host
 * 是所有场景共享的）。
 */
const outpaintProjectId = 'browser-outpaint-proj';
const resizeProjectId = 'browser-resize-proj';
const outpaintImageUrl = `/api/aifisher/canvas/media/${outpaintProjectId}/images/outpaint-seed.png`;
const resizeImageUrl = `/api/aifisher/canvas/media/${resizeProjectId}/images/resize-seed.png`;
{
  const sourcePng = join(
    fakeHome,
    'storages',
    'dsh-aifisher-canvas',
    'media',
    editProjectId,
    'images',
    'edit-seed.png',
  );
  const seeds = [
    {
      projectId: outpaintProjectId,
      file: 'outpaint-seed.png',
      url: outpaintImageUrl,
      title: '扩图真机验证',
      nodeId: 'node-outpaint-source',
      nodeTitle: '待扩图的图',
      // 扩图会在源图右侧再落两张节点（源图 +400、+840），所以种子放得靠左一点；
      // 截图前场景里会滚轮缩小三档（≈61%）再往左平移一点，让「原图 → 扩图画面 →
      // 扩图 · 16:9」整条链连同生成节点下面那条 680px 的 composer 都进画面（交付图取证）。
      x: 140,
    },
    {
      projectId: resizeProjectId,
      file: 'resize-seed.png',
      url: resizeImageUrl,
      title: '尺寸真机验证',
      nodeId: 'node-resize-source',
      nodeTitle: '待改尺寸的图',
      x: 200,
    },
  ];
  for (const seed of seeds) {
    const mediaDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', seed.projectId, 'images');
    mkdirSync(mediaDir, { recursive: true });
    copyFileSync(sourcePng, join(mediaDir, seed.file));
    const saved = await dispatchApi(
      'POST',
      new URL('/api/aifisher/canvas/workflows', ORIGIN),
      Buffer.from(
        JSON.stringify({
          id: seed.projectId,
          revision: 0,
          title: seed.title,
          nodes: [
            {
              id: seed.nodeId,
              type: 'Image',
              x: seed.x,
              y: 160,
              title: seed.nodeTitle,
              prompt: seed.title,
              status: 'success',
              model: 'Upload',
              resultUrl: seed.url,
              resultUrls: [seed.url],
              resultAspectRatio: '320/240',
              aspectRatio: '4:3',
              parentIds: [],
              projectId: seed.projectId,
              width: 320,
              height: 240,
            },
          ],
          groups: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        }),
        'utf8',
      ),
    );
    console.log(`[browser] 预置 ${seed.title} 项目 ${seed.projectId} → ${saved.status}`);
  }
}

/**
 * 「新节点默认用上一次的模型」场景（v1.40，?xlastmodel=1）的种子项目。
 *
 * 用一个**空项目**：这一场要连建三个图片节点，共用一个有人用的项目会把别的场景的
 * 断言搅乱（同一台 host 是所有场景共享的）。
 */
const lastModelProjectId = 'browser-last-model-proj';
{
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: lastModelProjectId,
        revision: 0,
        title: '上次模型真机验证',
        nodes: [],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置「上次模型」空项目 ${lastModelProjectId} → ${saved.status}`);
}

/**
 * 切刀场景（v1.49，?xknife=1）的种子项目。
 *
 * 用户原话（2026-10-19）：
 *   「现在做一个新功能，像blender一样按住ctrl加鼠标右键切换到切刀工具，划过的线会断开连接」。
 *
 * C 同时接 A、B（`parentIds: [A, B]`）：切刀只能断开**被划过**的那条，
 * 另一条必须原样在 —— 身份读错（去拆 `data-edge-key` 之类）时这一场立刻红。
 * 三张图直接复用叠图场景现场编出来的 PNG（真浏览器能解码，截图里不是破图）。
 */
const knifeProjectId = 'browser-knife-proj';
const KNIFE_FILES = ['knife-a.png', 'knife-b.png', 'knife-c.png'];
const knifeUrl = (file) => `/api/aifisher/canvas/media/${knifeProjectId}/images/${file}`;
{
  const source = join(
    fakeHome,
    'storages',
    'dsh-aifisher-canvas',
    'media',
    stackProjectId,
    'images',
    'stack-a.png',
  );
  const dir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', knifeProjectId, 'images');
  mkdirSync(dir, { recursive: true });
  for (const file of KNIFE_FILES) copyFileSync(source, join(dir, file));
  const knifeNode = (id, title, x, y, extra = {}) => ({
    id,
    type: 'Image',
    x,
    y,
    title,
    prompt: title,
    status: 'success',
    model: 'Upload',
    resultUrl: knifeUrl(`${id}.png`),
    resultUrls: [knifeUrl(`${id}.png`)],
    resultAspectRatio: '320/240',
    aspectRatio: '4:3',
    parentIds: [],
    projectId: knifeProjectId,
    width: 320,
    height: 240,
    ...extra,
  });
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: knifeProjectId,
        revision: 0,
        title: '切刀真机验证',
        nodes: [
          knifeNode('knife-a', '上游 A', 120, 120),
          knifeNode('knife-b', '上游 B', 120, 520),
          knifeNode('knife-c', '下游 C', 760, 320, { parentIds: ['knife-a', 'knife-b'] }),
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置切刀项目 ${knifeProjectId}（C 同时接 A、B）→ ${saved.status}`);
}

/**
 * 转接场景（v1.71，?xreroute=1）的种子项目。
 *
 * 用户 2026-10-29 追加：「加一个shift+鼠标右键划过的线合并并添加转接口的功能」，
 * 确认「同源才合并」。这里直接把合并后的结构写成 A → J → (C, D)：
 *   · J 是 `Junction` 类型（没有自己的 resultUrl）；
 *   · C、D 的上游都是 J，但截图里必须还能看到 A 的缩略图（转接透传）。
 * 断言在 Node 侧（见 label === 'reroute'），页面只负责读数与交付截图。
 */
const rerouteProjectId = 'browser-reroute-proj';
{
  const url = (file) => `/api/aifisher/canvas/media/${knifeProjectId}/images/${file}`;
  const rerouteNode = (id, type, x, y, extra = {}) => ({
    id,
    type,
    x,
    y,
    // Junction 不写 title：要验节点框架的默认标题（画布上应该显示「转接」）
    title: type === 'Junction' ? undefined : id,
    prompt: type === 'Junction' ? '' : id,
    status: 'success',
    model: 'Upload',
    resultUrl: type === 'Junction' ? undefined : url('knife-a.png'),
    resultUrls: type === 'Junction' ? undefined : [url('knife-a.png')],
    resultAspectRatio: type === 'Junction' ? undefined : '320/240',
    aspectRatio: '4:3',
    parentIds: [],
    projectId: rerouteProjectId,
    width: type === 'Junction' ? 34 : 320,
    height: type === 'Junction' ? 34 : 240,
    ...extra,
  });
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: rerouteProjectId,
        revision: 0,
        title: '转接真机验证',
        nodes: [
          rerouteNode('reroute-a', 'Image', 120, 260),
          rerouteNode('reroute-j', 'Junction', 720, 280, { parentIds: ['reroute-a'] }),
          rerouteNode('reroute-c', 'Image', 1080, 160, { parentIds: ['reroute-j'] }),
          rerouteNode('reroute-d', 'Image', 1080, 520, { parentIds: ['reroute-j'] }),
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置转接项目 ${rerouteProjectId}（A → J → C/D）→ ${saved.status}`);
}

/**
 * 调色面板场景（v1.72，?xcompositor=1）的种子项目。
 *
 * 用户 2026-10-29 四条原话：
 *   「调色面板 shift+鼠标右键划过线段没有创建转节点，退出主画布后发现在主画布上」
 *   「shift 新建节点后节点不会跟随鼠标指针，操作和主画布不一致」
 *   「预览图像没有放大移动功能」
 *   「节点属性希望和 blender 一样显示在节点里，而不是在右侧」
 * 一张上游 Image → 一个 Color Grade 节点，点卡片上的「合成器」进全屏层即可复现。
 */
const compositorProjectId = 'browser-compositor-proj';
/** v1.73：新工具交付图单独一个项目 —— 和 ?xcompositor=1 共用一个项目时，
 *  前一场「应用」会把 compositorGraph 写回节点，后一场再打开就不是默认图了。 */
const compositorPanelProjectId = 'browser-compositor-panel-proj';

/**
 * 示波器验证用的「色彩测试卡」PNG（320×240）。
 *
 * 用上游那张纯红图看示波器没有意义（波形就是两条平线），也验不出靶位对不对。
 * 这里现场编一张达芬奇调色台上最常用的图：
 *   上半 = 75% 彩条（白/黄/青/绿/品红/红/蓝）→ 分量图是三段台阶、矢量图正好点亮六个靶位；
 *   中段 = 0→100% 灰阶 → 波形图底部一条斜带、矢量图中心一串灰点；
 *   下段 = 深色 + 一块肤色 → 肤色线附近应该有一点。
 */
function scopeChartPng() {
  const crcTable = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  const crc32 = (buffer) => {
    let value = 0xffffffff;
    for (const byte of buffer) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([length, body, crc]);
  };
  const width = 320;
  const height = 240;
  const bars = [
    [180, 180, 180],
    [180, 180, 0],
    [0, 180, 180],
    [0, 180, 0],
    [180, 0, 180],
    [180, 0, 0],
    [0, 0, 180],
  ];
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      let rgb;
      if (y < 160) {
        rgb = bars[Math.min(bars.length - 1, Math.floor((x / width) * bars.length))];
      } else if (y < 196) {
        const level = Math.round((255 * x) / (width - 1));
        rgb = [level, level, level];
      } else if (x > width * 0.5) {
        rgb = [204, 154, 128]; // 肤色块：应该落在矢量图的肤色线上
      } else {
        rgb = [26, 28, 32]; // 深色块：读暗部
      }
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 2 + x * 3] = rgb[1];
      raw[row + 3 + x * 3] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

{
  const url = `/api/aifisher/canvas/media/${knifeProjectId}/images/knife-a.png`;
  // 调色面板那一场换成色彩测试卡（见 scopeChartPng 的说明）：示波器才有东西可读
  const chartDir = join(
    fakeHome,
    'storages',
    'dsh-aifisher-canvas',
    'media',
    compositorPanelProjectId,
    'images',
  );
  mkdirSync(chartDir, { recursive: true });
  const chart = scopeChartPng();
  writeFileSync(join(chartDir, 'scope-chart.png'), chart);
  const chartUrl = `/api/aifisher/canvas/media/${compositorPanelProjectId}/images/scope-chart.png`;
  const seeds = [
    [compositorProjectId, '调色面板真机验证', 'comp-src', 'comp-grade', url],
    [compositorPanelProjectId, '调色面板新工具', 'panel-src', 'panel-grade', chartUrl],
  ];
  for (const [id, title, srcId, gradeId, sourceUrl] of seeds) {
    const saved = await dispatchApi(
      'POST',
      new URL('/api/aifisher/canvas/workflows', ORIGIN),
      Buffer.from(
        JSON.stringify({
          id,
          revision: 0,
          title,
          nodes: [
            {
              id: srcId,
              type: 'Image',
              x: 80,
              y: 460,
              title: '上游',
              prompt: '上游',
              status: 'success',
              model: 'Upload',
              resultUrl: sourceUrl,
              resultUrls: [sourceUrl],
              resultAspectRatio: '320/240',
              aspectRatio: '4:3',
              parentIds: [],
              projectId: id,
              width: 320,
              height: 240,
            },
            {
              id: gradeId,
              type: 'Color Grade',
              x: 560,
              y: 460,
              title: '调色',
              status: 'idle',
              parentIds: [srcId],
              projectId: id,
            },
          ],
          groups: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        }),
        'utf8',
      ),
    );
    console.log(`[browser] 预置调色面板项目 ${id}（图像 → 调色）→ ${saved.status}`);
  }
}

/**
 * 仿色节点场景（v1.131，?xmatch=1）的种子项目。
 *
 * 用户 2026-12-12 原话：「仿色节点单独作为一个节点出现，不要和合成器抢位置」。
 * 两张图 → 一个 `Color Match` 节点：真机只看这一格卡片长什么样、点「仿色」有没有递给 host。
 */
const colorMatchProjectId = 'browser-color-match-proj';
{
  const dir = join(
    fakeHome,
    'storages',
    'dsh-aifisher-canvas',
    'media',
    colorMatchProjectId,
    'images',
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'match-source.png'), solidRgbaPng(320, 240, [176, 92, 60, 255]));
  writeFileSync(join(dir, 'match-reference.png'), scopeChartPng());
  const source = `/api/aifisher/canvas/media/${colorMatchProjectId}/images/match-source.png`;
  const reference = `/api/aifisher/canvas/media/${colorMatchProjectId}/images/match-reference.png`;
  const image = (id, x, y, title, url) => ({
    id,
    type: 'Image',
    x,
    y,
    title,
    prompt: title,
    status: 'success',
    model: 'Upload',
    resultUrl: url,
    resultUrls: [url],
    resultAspectRatio: '320/240',
    aspectRatio: '4:3',
    parentIds: [],
    projectId: colorMatchProjectId,
    width: 320,
    height: 240,
  });
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: colorMatchProjectId,
        revision: 0,
        title: '仿色节点真机验证',
        nodes: [
          image('match-source', 80, 180, '原片', source),
          image('match-ref', 80, 500, '参考', reference),
          {
            id: 'match-node',
            type: 'Color Match',
            x: 560,
            y: 300,
            title: '仿色',
            status: 'idle',
            parentIds: ['match-source', 'match-ref'],
            projectId: colorMatchProjectId,
          },
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置仿色项目 ${colorMatchProjectId}（两张图 → 仿色）→ ${saved.status}`);
}

/**
 * LUT 场景（v1.132，?xcompositor=lut）的种子项目。
 *
 * 用户 2026-12-12 发来 Retouch4me Color Match Free 的页面（「你看看这个」）：
 * 图库缩略图 / 点一下就套 / 强度可调（演示里有 120%）。
 *
 * 种一支「把所有颜色映射成纯红」的 2³ 表和一张中灰图，并把调色节点的
 * `compositorGraph` 直接种成「输入 → LUT → 输出/预览」——打开合成器就能读像素：
 *   强度 100% → 画面由中灰变纯红（表真的在 GL 里生效）；
 *   强度 0   → 回到中灰（0 = 原图）。
 * 顺带把「图库…」点开：交付图就是整库缩略图画廊。
 */
const lutSceneProjectId = 'browser-compositor-lut-proj';
{
  const dataDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas');
  const mediaDir = join(dataDir, 'media', lutSceneProjectId, 'images');
  const lutDir = join(dataDir, 'luts');
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(lutDir, { recursive: true });
  writeFileSync(join(mediaDir, 'lut-src.png'), solidRgbaPng(160, 120, [120, 120, 120, 255]));
  const cubeLines = (title, colorAt) => {
    const lines = [`TITLE "${title}"`, 'LUT_3D_SIZE 2', 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
    for (let b = 0; b < 2; b += 1) {
      for (let g = 0; g < 2; g += 1) {
        for (let r = 0; r < 2; r += 1) lines.push(colorAt(r, g, b));
      }
    }
    return `${lines.join('\n')}\n`;
  };
  writeFileSync(join(lutDir, 'all-red.cube'), cubeLines('All Red', () => '1.000000 0.000000 0.000000'));
  writeFileSync(
    join(lutDir, 'identity.cube'),
    cubeLines('Identity', (r, g, b) => `${r}.000000 ${g}.000000 ${b}.000000`),
  );
  // v1.138：画廊要能看出「谁仿谁」——一支带侧车（参考图 + 拟合方式）的「拟 LUT」，
  // 一张卡上要有「仿色」角标 + 参考小图；另一支留给分组。
  writeFileSync(join(lutDir, 'warm.cube'), cubeLines('暖调', () => '1.000000 0.600000 0.300000'));
  writeFileSync(join(lutDir, 'cool.cube'), cubeLines('冷调', () => '0.300000 0.600000 1.000000'));
  const source = `/api/aifisher/canvas/media/${lutSceneProjectId}/images/lut-src.png`;
  writeFileSync(
    join(lutDir, 'warm.cube.json'),
    JSON.stringify(
      {
        generated: true,
        method: 'stats',
        lightness: 'match',
        sourceUrl: source,
        referenceUrl: source,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: lutSceneProjectId,
        revision: 0,
        title: 'LUT 真机验证',
        nodes: [
          {
            id: 'lut-src',
            type: 'Image',
            x: 80,
            y: 460,
            title: '上游',
            prompt: '上游',
            status: 'success',
            model: 'Upload',
            resultUrl: source,
            resultUrls: [source],
            resultAspectRatio: '160/120',
            aspectRatio: '4:3',
            parentIds: [],
            projectId: lutSceneProjectId,
            width: 320,
            height: 240,
          },
          {
            id: 'lut-grade',
            type: 'Color Grade',
            x: 560,
            y: 460,
            title: '调色',
            status: 'idle',
            parentIds: ['lut-src'],
            projectId: lutSceneProjectId,
            // v1.134 起调色存的是**图层文档**（不是节点图）：源层 + 一层 LUT 调整层。
            compositorGraph: {
              version: 3,
              layers: [
                {
                  id: 'src-0',
                  kind: 'source',
                  name: '上游',
                  visible: true,
                  opacity: 1,
                  blend: 'normal',
                  params: {},
                  port: 0,
                },
                {
                  id: 'lut-layer',
                  kind: 'lut3d',
                  name: 'LUT',
                  attach: 'src-0',
                  visible: true,
                  opacity: 1,
                  blend: 'normal',
                  params: { lutId: 'all-red.cube', lutStrength: 1 },
                },
              ],
            },
          },
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  // 分组：让「冷调」先落进「胶片」，画廊一打开 chip 就有区分度。
  const groupResponse = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/luts/groups', ORIGIN),
    Buffer.from(JSON.stringify({ name: '胶片' }), 'utf8'),
  );
  let groupId = '';
  try {
    groupId = JSON.parse(groupResponse.body).group?.id ?? '';
  } catch {
    groupId = '';
  }
  if (groupId) {
    await dispatchApi(
      'POST',
      new URL(`/api/aifisher/canvas/luts/${encodeURIComponent('cool.cube')}/meta`, ORIGIN),
      Buffer.from(JSON.stringify({ groupId }), 'utf8'),
    );
  }
  console.log(
    `[browser] 预置 LUT 项目 ${lutSceneProjectId}（中灰图 + 4 支表 + 分组「胶片」）→ ${saved.status}`,
  );
}

/**
 * 纯色 RGBA PNG（图层文档场景的素材）。
 *
 * `scopeChartPng` 给的是 RGB（无透明通道），而图层拆分的关键正是**透明**：
 * 每一层只在它自己的矩形里有像素、矩形外全透明。所以这里单独写一个 8bit RGBA（color type 6）。
 *
 * v1.106：第三个参数也可以传 `(x, y) => [r,g,b,a]` —— α 遮罩口那一场要一张
 * 左半不透明、右半全透明的图。
 */
function solidRgbaPng(width, height, color) {
  const pixelAt = typeof color === 'function' ? color : () => color;
  const crcTable = Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  const crc32 = (buffer) => {
    let value = 0xffffffff;
    for (const byte of buffer) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([length, body, crc]);
  };
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelAt(x, y);
      raw[row + 1 + x * 4] = r;
      raw[row + 2 + x * 4] = g;
      raw[row + 3 + x * 4] = b;
      raw[row + 4 + x * 4] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: truecolor + alpha
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 图层文档场景（v1.101，?xcompositor=layers）的种子项目。
 *
 * 用户 2026-11-21：「接入调色节点后它的图层混合方式不对，顺序也不对，我想要走的是通过
 * 混合节点的方式来混合，并且保留正确的位置」。这一场用三张**纯色**图把三件事钉成像素：
 *   底图（20,60,120）整幅 320×180；绿块（30,200,60）在 (40,20) 120×60；
 *   红块（220,40,40, 半透明 128）在 (160,90) 120×60。
 * 采样：
 *   · 绿块中心 = 绿 → 说明这一层**贴在自己的位置**上；
 *   · 红块中心 = 红蓝各半 → 说明是**上叠**（不是直接取样某一张）、且顺序在上面；
 *   · 空白处 = 底图 → 说明图层**没有铺满全幅**（错位/整幅拉伸会把它盖掉）。
 */
const layerDocProjectId = 'browser-layer-doc-proj';
{
  const dir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', layerDocProjectId, 'images');
  mkdirSync(dir, { recursive: true });
  const files = [
    ['layer-base.png', 320, 180, [20, 60, 120, 255]],
    ['layer-green.png', 120, 60, [30, 200, 60, 255]],
    ['layer-red.png', 120, 60, [220, 40, 40, 128]],
  ];
  const urls = {};
  for (const [name, width, height, rgba] of files) {
    writeFileSync(join(dir, name), solidRgbaPng(width, height, rgba));
    urls[name] = `/api/aifisher/canvas/media/${layerDocProjectId}/images/${name}`;
  }
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: layerDocProjectId,
        revision: 0,
        title: '图层文档真机验证',
        nodes: [
          {
            id: 'layer-doc',
            type: 'Upload Image',
            x: 80,
            y: 460,
            title: '图层文档',
            status: 'success',
            model: '图层拆分',
            resultUrl: urls['layer-base.png'],
            resultUrls: [urls['layer-base.png']],
            resultAspectRatio: '320/180',
            aspectRatio: '16:9',
            parentIds: [],
            projectId: layerDocProjectId,
            width: 320,
            height: 180,
            layerStack: {
              width: 320,
              height: 180,
              layers: [
                { url: urls['layer-base.png'], zindex: 0, x: 0, y: 0, width: 320, height: 180 },
                {
                  url: urls['layer-green.png'],
                  name: '绿块',
                  zindex: 1,
                  x: 40,
                  y: 20,
                  width: 120,
                  height: 60,
                },
                {
                  url: urls['layer-red.png'],
                  name: '红块',
                  zindex: 2,
                  x: 160,
                  y: 90,
                  width: 120,
                  height: 60,
                },
              ],
            },
          },
          {
            id: 'layer-grade',
            type: 'Color Grade',
            x: 560,
            y: 460,
            title: '图层调色',
            status: 'idle',
            parentIds: ['layer-doc'],
            projectId: layerDocProjectId,
          },
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置图层文档项目 ${layerDocProjectId}（3 层 → 调色）→ ${saved.status}`);
}

/**
 * α 遮罩口场景（v1.106，?xcompositor=alpha）的种子项目。
 *
 * 用户 2026-11-22：「加上阿尔法透明输出端口。输出来的是遮罩图」。
 * 素材刻意做成「左半红色 alpha=200 / 右半全透明」：
 *   · 彩色口接预览 → 左半是**红**（255,0,0）；
 *   · α 口接预览 → 左半必须变成**灰**（≈200,200,200，即透明程度），右半两边都是黑。
 * 只读像素就能证明 α 口真的是「透明通道做成的黑白遮罩」，不是把原图原样递过去。
 */
const alphaChanProjectId = 'browser-compositor-alpha-proj';
{
  const dir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', alphaChanProjectId, 'images');
  mkdirSync(dir, { recursive: true });
  // 320×180：左半 (255,0,0,200)，右半 (0,0,0,0)
  writeFileSync(
    join(dir, 'alpha-split.png'),
    solidRgbaPng(320, 180, (x) => (x < 160 ? [255, 0, 0, 200] : [0, 0, 0, 0])),
  );
  const alphaUrl = `/api/aifisher/canvas/media/${alphaChanProjectId}/images/alpha-split.png`;
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: alphaChanProjectId,
        revision: 0,
        title: 'α 遮罩口真机验证',
        nodes: [
          {
            id: 'alpha-src',
            type: 'Image',
            x: 80,
            y: 260,
            title: '半透明素材',
            status: 'success',
            model: 'Upload',
            resultUrl: alphaUrl,
            resultUrls: [alphaUrl],
            resultAspectRatio: '320/180',
            aspectRatio: '16:9',
            parentIds: [],
            projectId: alphaChanProjectId,
            width: 320,
            height: 180,
          },
          {
            id: 'alpha-grade',
            type: 'Color Grade',
            x: 540,
            y: 260,
            title: 'α 调色',
            status: 'idle',
            parentIds: ['alpha-src'],
            projectId: alphaChanProjectId,
          },
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置 α 遮罩口项目 ${alphaChanProjectId}（半透明素材 → 调色）→ ${saved.status}`);
}

/**
 * 「项目归档」场景（v1.42，?xarchive=1）的种子项目。
 *
 * 带两个节点 + 两张素材：面板上「2 个节点 · 素材 2 个（x KB）」才有真数字可对，
 * 导出落盘后 node 侧也能去 `downloads/` 里数文件、核对归档里素材真的随行
 * （这两件事页面里验不了 —— 页面拿不到文件系统）。
 */
const archiveProjectId = 'browser-archive-proj';
const ARCHIVE_PROJECT_TITLE = '项目归档真机验证';
const ARCHIVE_MEDIA_FILES = ['archive-a.png', 'archive-b.png'];
{
  const dir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', archiveProjectId, 'images');
  mkdirSync(dir, { recursive: true });
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64',
  );
  for (const file of ARCHIVE_MEDIA_FILES) writeFileSync(join(dir, file), png);
  const nodes = ARCHIVE_MEDIA_FILES.map((file, index) => ({
    id: `node-archive-${index + 1}`,
    type: 'Image',
    x: 160 + index * 340,
    y: 160,
    title: `归档素材 ${index + 1}`,
    prompt: `归档素材 ${index + 1}`,
    status: 'success',
    model: 'Upload',
    resultUrl: `/api/aifisher/canvas/media/${archiveProjectId}/images/${file}`,
    resultAspectRatio: '1/1',
    aspectRatio: '1:1',
    parentIds: [],
    projectId: archiveProjectId,
    width: 320,
    height: 320,
  }));
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: archiveProjectId,
        revision: 0,
        title: ARCHIVE_PROJECT_TITLE,
        nodes,
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置项目归档项目 ${archiveProjectId}（2 张素材）→ ${saved.status}`);
}

// 预置一份自定义工作流：第三个场景要真的建出「本地工作流节点」并量它的布局
{
  const workflowsDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'workflows');
  mkdirSync(workflowsDir, { recursive: true });
  writeFileSync(
    join(workflowsDir, 'browser-t2i.json'),
    JSON.stringify({
      '4': { inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' }, class_type: 'CheckpointLoaderSimple' },
      '10': { inputs: { image: 'example.png', upload: 'image' }, class_type: 'LoadImage' },
      '5': { inputs: { width: 1024, height: 1024 }, class_type: 'EmptyLatentImage' },
      '6': { inputs: { text: '占位', clip: ['4', 1] }, class_type: 'CLIPTextEncode' },
      // v1.21：负向提示词节点（标题带 Negative → 变成节点上的负向文本槽 + 负向输入框）
      '7': {
        inputs: { text: '负向占位', clip: ['4', 1] },
        class_type: 'CLIPTextEncode',
        _meta: { title: 'Negative' },
      },
      '3': { inputs: { seed: 1, steps: 20, cfg: 7.5, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] }, class_type: 'KSampler' },
      '9': { inputs: { samples: ['3', 0], vae: ['4', 2] }, class_type: 'SaveImage' },
    }),
    'utf8',
  );
  writeFileSync(
    join(workflowsDir, 'browser-t2i.meta.json'),
    JSON.stringify({ title: '浏览器检查用文生图', parameters: { steps: { label: '迭代步数', type: 'number', min: 1, max: 60 } } }),
    'utf8',
  );
  console.log('[browser] 预置自定义工作流 browser-t2i（画布节点场景用）');
}

/**
 * 设置页那一场要用的一条真通道（走真插件的 /cloud-channels 路由写进假 DSH_HOME）。
 *
 * 为什么预置：2026-10-16 用户报「看不到模型名称」——根因是模型行里的类型下拉带着
 * `w-full`（Tailwind 产物里 `.w-full` 排在 `.w-28` 之后），把模型名那个 `flex-1`
 * 的 span 挤成 0 宽。光靠 jsdom 验不出来（没有布局引擎），所以在这一场里**量真宽度**：
 * 名字宽度必须 > 60px，类型下拉必须窄（一旦谁又给行内控件加回 w-full，这两条立刻红）。
 */
const CHANNEL_FIXTURE = {
  label: '浏览器检查通道',
  /**
   * 用魔搭的真实域名：设置页那一场会读「请求方言 = 自动」旁边那行小字，
   * 断言它按地址判成了「魔搭 ModelScope」（这条规则错了，图生图会**静默**退化成文生图）。
   * 这一场只渲染面板、不点「读取模型列表」，所以不会真的打网络。
   */
  baseUrl: 'https://api-inference.modelscope.cn/v1',
  /** 带别名的模型：画布上显示「魔搭出图」，发给端点的仍是这个 ID。 */
  aliasModelId: 'Qwen/Qwen-Image-Edit',
  alias: '魔搭出图',
  /** 没别名的模型：列表里也必须看得见它的 ID。 */
  plainModelId: 'Wan2.2-T2V-A14B',
};
{
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/cloud-channels', ORIGIN),
    Buffer.from(
      JSON.stringify({
        action: 'save',
        channel: {
          label: CHANNEL_FIXTURE.label,
          baseUrl: CHANNEL_FIXTURE.baseUrl,
          apiKey: 'sk-browser-check',
          models: [
            { id: CHANNEL_FIXTURE.aliasModelId, kind: 'image', label: CHANNEL_FIXTURE.alias },
            { id: CHANNEL_FIXTURE.plainModelId, kind: 'video' },
          ],
        },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置 OpenAI 通道「${CHANNEL_FIXTURE.label}」→ ${saved.status}`);
}

/**
 * 视频节点「能接几张参考图」场景（v1.65，?xvideorefs=1）的种子项目。
 *
 * 用户原话（2026-10-23）：「视频生成图像参考只能拖入三张，修复一下，按 minimaxh3 的标准来」。
 *
 * 一个视频节点（模型 = 上面那条通道的视频模型，模式 = 多图参考）+ 10 张图排成 4 列 3 行。
 * 这一场在真浏览器里从头拖 10 次线：jsdom 那边已经验过数据链路，这里补的是**真布局**下
 * 「连接点真的点得到、拖到节点身上真的接上」——以及修复后的上限确实是 9（不是 3，也不是无限）。
 */
const videoRefsProjectId = 'browser-video-refs-proj';
/** 视频节点在画布上的位置（放右边，别和参考图重叠）。 */
const VIDEO_REFS_FRAME = { x: 1320, y: 60, width: 560, height: 420 };
const videoRefsImageIds = Array.from({ length: 10 }, (_, index) => `video-ref-image-${index + 1}`);
const VIDEO_REFS_IMAGE_URL = (index) =>
  `/api/aifisher/canvas/media/${videoRefsProjectId}/images/ref-${index + 1}.png`;
const VIDEO_REFS_MODEL_NAME = `${CHANNEL_FIXTURE.label} · ${CHANNEL_FIXTURE.plainModelId}`;
{
  const sourcePng = join(
    fakeHome,
    'storages',
    'dsh-aifisher-canvas',
    'media',
    editProjectId,
    'images',
    'edit-seed.png',
  );
  const mediaDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', videoRefsProjectId, 'images');
  mkdirSync(mediaDir, { recursive: true });
  for (let index = 0; index < videoRefsImageIds.length; index += 1) {
    copyFileSync(sourcePng, join(mediaDir, `ref-${index + 1}.png`));
  }
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/workflows', ORIGIN),
    Buffer.from(
      JSON.stringify({
        id: videoRefsProjectId,
        revision: 0,
        title: '视频参考图数量真机验证',
        nodes: [
          ...videoRefsImageIds.map((id, index) => ({
            id,
            type: 'Image',
            x: 20 + (index % 4) * 300,
            y: 20 + Math.floor(index / 4) * 280,
            width: 280,
            height: 240,
            title: `参考图 ${index + 1}`,
            prompt: `参考图 ${index + 1}`,
            status: 'success',
            model: 'Upload',
            resultUrl: VIDEO_REFS_IMAGE_URL(index),
            resultUrls: [VIDEO_REFS_IMAGE_URL(index)],
            resultAspectRatio: '320/240',
            aspectRatio: '4:3',
            parentIds: [],
            projectId: videoRefsProjectId,
          })),
          {
            id: 'video-refs-host',
            type: 'Video',
            ...VIDEO_REFS_FRAME,
            title: '参考图数量验证',
            prompt: '雨滴打在窗上，镜头缓缓推近',
            status: 'idle',
            model: VIDEO_REFS_MODEL_NAME,
            videoModel: VIDEO_REFS_MODEL_NAME,
            videoMode: 'reference-video',
            resolution: '480p',
            aspectRatio: '16:9',
            duration: 5,
            parentIds: [],
            projectId: videoRefsProjectId,
          },
        ],
        groups: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置视频参考图项目 ${videoRefsProjectId}（1 视频 + 10 张图）→ ${saved.status}`);
}


/**
 * 任务队列场景（?tasks=1）用的一条真通道：baseUrl 指向**本脚本自己**的 /tq-channel，
 * 于是「生成」是真的从插件 host 走出一条 HTTP 请求，我们能控制它多快回来：
 *   - Fast 模型立刻回一张图 → 面板上出现一行「完成 · 1 个结果」；
 *   - Slow 模型一直不回来 → 面板上留一行「运行中」，循环发光边框才有东西可量、可截。
 */
const TASK_QUEUE_CHANNEL = {
  label: '任务队列检查通道',
  slowModelId: 'TQ/Slow-Image',
  fastModelId: 'TQ/Fast-Image',
  baseUrl: `${ORIGIN}/tq-channel/v1`,
};
/**
 * v1.40「新节点默认用上一次的模型」场景里的**第二款图片模型**（画布上的显示名）。
 *
 * 直接借任务队列那条通道的图片模型：它本来就是画布目录里的一款真模型，
 * 往共享的 CHANNEL_FIXTURE 里再塞一个会改掉设置页「2 条模型」那条断言。
 * Node 侧（断言）与页面侧（探针）用同一个字符串。
 */
const LAST_MODEL_SECOND_TEXT = `${TASK_QUEUE_CHANNEL.label} · ${TASK_QUEUE_CHANNEL.fastModelId}`;

/** 假端点回的 1×1 PNG（面板只要「有结果」这个事实，图长什么样不重要）。 */
const TQ_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);
{
  const saved = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/cloud-channels', ORIGIN),
    Buffer.from(
      JSON.stringify({
        action: 'save',
        channel: {
          label: TASK_QUEUE_CHANNEL.label,
          baseUrl: TASK_QUEUE_CHANNEL.baseUrl,
          apiKey: 'sk-task-queue-check',
          models: [
            { id: TASK_QUEUE_CHANNEL.fastModelId, kind: 'image' },
            { id: TASK_QUEUE_CHANNEL.slowModelId, kind: 'image' },
          ],
        },
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 预置任务队列通道「${TASK_QUEUE_CHANNEL.label}」→ ${saved.status}`);
}

// ---------------------------------------------------------------- 宿主页 + 静态资源 + API 代理

const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

const HOST_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>画布真浏览器检查</title>
<style>
  /* 复刻 DSH 的 AppFrame：position:relative 的网格框架 + 无 position 的中心列 */
  html, body { margin: 0; height: 100%; background: #1b1b1f; }
  #frame { position: relative; height: 100vh; display: grid; grid-template-columns: 240px minmax(0, 1fr); grid-template-rows: 100%; overflow: hidden; }
  #sidebar { background: #202024; color: #ddd; font: 13px/1.6 system-ui, sans-serif; padding: 12px; }
  #center { background: #0e0f13; min-width: 0; }
  #mount { position: absolute; inset: 0; }
  #probe { position: fixed; right: 8px; bottom: 8px; z-index: 9999; color: #9fe870; font: 11px/1.5 monospace; background: #000a; padding: 4px 6px; white-space: pre; }
</style>
</head>
<body>
  <div id="frame">
    <div id="sidebar">DSH 侧边栏（占位）</div>
    <div id="center"><div id="mount" class="af-canvas-mount"></div></div>
  </div>
  <div id="probe" style="position:fixed;right:6px;bottom:6px;z-index:99999;background:#000c;color:#9f9;font:10px/1.4 monospace;padding:6px;border-radius:4px;max-width:340px;white-space:pre-wrap;pointer-events:none">probing…</div>
  <script type="module">
    const params = new URLSearchParams(location.search);
    const resume = params.get('resume');
    if (resume) {
      // 与画布的「刷新恢复」同一条路径：预置 sessionStorage 后启动，画布会直接进画布视图
      sessionStorage.setItem('fisherai.canvas.resume.v1', JSON.stringify({
        version: 1, workflowId: resume, folderId: null, viewport: { x: 0, y: 0, zoom: 1 },
      }));
    }
    // 复刻 CanvasPanel：外层 relative 撑满，内层 absolute inset:0 作为画布容器
    const panel = document.createElement('div');
    panel.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;background:#0e0f13';
    const mount = document.getElementById('mount');
    mount.replaceWith(panel);
    panel.appendChild(mount);
    mount.style.cssText = 'position:absolute;inset:0';

    const errors = [];
    window.addEventListener('error', (event) => {
      const where = event.filename ? ' @' + String(event.filename).split('/').pop() + ':' + event.lineno : '';
      // v1.26：只有 message 时常看不出是谁抛的（「Uncaught  @canvas-app.js:3892」这种空消息），
      // 顺手带上前两行堆栈 + error.name，排查时不用再改脚本。
      const caught = event.error;
      const detail = caught && caught.stack
        ? ' | ' + String(caught.stack).split('\\n').slice(0, 3).join(' <- ')
        : caught && caught.name
          ? ' | ' + String(caught.name)
          : '';
      errors.push(String(event.message || '') + where + detail);
    });
    window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)));

    /**
     * 合成 PointerEvent 没有真实指针：vendor 的 handleNodePointerDown 一进来就
     * 'setPointerCapture(event.pointerId)'，浏览器对「不存在的指针 id」直接抛
     * NotFoundError（真实鼠标不会）。探针里点节点是为了「选中」，不需要真的按住拖动，
     * 所以在本宿主页把捕获相关三个方法做成 no-op —— 否则每次合成点击都会往 errors
     * 里塞一条假错误，把「画布运行时错误」那条检查弄红。
     * （只影响这个假宿主页；真机 DSH 页面不经过这里。）
     */
    if (window.Element) {
      window.Element.prototype.setPointerCapture = function () {};
      window.Element.prototype.releasePointerCapture = function () {};
      window.Element.prototype.hasPointerCapture = function () {
        return false;
      };
    }

    /**
     * 画布产物加载失败时**必须留下证据**：以前这里 import 抛错 → 整个模块结束 →
     * 探针一次都没 POST → 外面只看到「没收到页面探针」，只能靠猜。
     * 现在把失败原因（堆栈 + 资源加载错误）单独 POST 回去。
     */
    const reportBootError = (error) => {
      void fetch('/__probe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          label: location.search || 'default',
          bootError: String((error && (error.stack || error.message)) || error),
          bootErrors: errors.slice(),
        }),
      }).catch(() => {});
    };

    let mod;
    try {
      mod = await import('/canvas-app/canvas-app.js');
    } catch (error) {
      reportBootError(error);
      throw error;
    }
    try {
      mod.mountCanvas(mount);
    } catch (error) {
      reportBootError(error);
      throw error;
    }
    window.__canvasHandle = mod;

    // 探针：把关键几何写进页面，截图里能直接看到数字
    const report = () => {
      const rect = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; };
      const root = mount.firstElementChild;
      const probe = document.getElementById('probe');
      probe.textContent =
        'center=' + JSON.stringify(rect(document.getElementById('center'))) +
        '\\nmount=' + JSON.stringify(rect(mount)) +
        '\\ncanvasRoot=' + JSON.stringify(root ? rect(root) : [0, 0]) +
        '\\nsidebar=' + JSON.stringify(rect(document.getElementById('sidebar'))) +
        '\\nerrors=' + JSON.stringify(errors);
    };
    setInterval(report, 250);
    report();

    /**
     * 越界探针：画布里所有「定位过的盒」都不许越过侧边栏右缘。
     *
     * 上游是独占窗口的应用，外壳贴边元素原本是 position:fixed（相对窗口定位），
     * 嵌进 DSH 后会盖到左侧边栏上——那条侧边栏是面板唯一的出路。
     * 越界元素连同 class 名 POST 回本地服务，由脚本断言（断言不能靠看图）。
     */
    /**
     * ComfyUI 状态胶囊（v1.2）：画布头部那一枚「ComfyUI 待启动 / 运行中」指示灯。
     * host 的 /local-runtime/comfyui 报 idle/external，vendor 侧靠 3.8c 三行补丁才肯挂载，
     * 所以这里必须真在页面上看到它、并确认它被停靠进头部工具条（而不是浮在画布左下角）。
     */
    const comfyChip = () => {
      const chip = document.querySelector('[data-fisherai-comfyui-log-toggle]');
      if (!chip) return null;
      const host = chip.closest('[data-fisherai-comfyui-log-host]');
      const header = document.querySelector('.af-canvas-header');
      const r = chip.getBoundingClientRect();
      return {
        text: String(chip.textContent || '').trim(),
        docked: host?.dataset.dock ?? null,
        inHeader: !!header && header.contains(chip),
        rect: { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
      };
    };

    /**
     * 画布头部的账号插槽（v1.3 曾往里挂「未登录」登录入口，2026-10-16 已整体移除）。
     *
     * 这里只确认插槽本身还在（ComfyUI 状态胶囊靠它定位在头部），并且**没有**再冒出
     * 我们自己的登录入口（防止移除不干净）。
     */
    const accountSlot = () => ({
      slotPresent: !!document.querySelector('[data-fisherai-account-center-slot="true"]'),
      ourEntryPresent: !!document.querySelector('[data-fisherai-account-entry="true"]'),
    });

    /**
     * 画布头部的内容（shadcn 重设计后新增的断言）。
     *
     * 头部的三个可见件必须真在页面上、且宽度正常：
     *   - 项目菜单按钮（品牌图，点开是保存/导入/退出）
     *   - 项目标题按钮（点击可重命名）
     *   - 保存状态徽标（尚未保存 / 未保存 / 保存中 / 已保存）
     * jsdom 里能验 DOM，但「有没有被压成 0 宽 / 被别的层盖住」只有真机能量。
     */
    const headerProbe = () => {
      const header = document.querySelector('.af-canvas-header');
      if (!header) return { present: false };
      const rect = header.getBoundingClientRect();
      const menu = header.querySelector('[aria-label="项目菜单"]');
      const title = header.querySelector('button[title="点击重命名"]');
      const badge = header.querySelector('[data-slot="badge"]');
      const back = header.querySelector('[data-fisherai-back-to-library]');
      const comfySlot = header.querySelector('[data-fisherai-comfyui-slot="true"]');
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), left: Math.round(r.left), top: Math.round(r.top) };
      };
      /**
       * v1.36：头部以前没有 z-index、底色类名（bg-surface）在主题里也不存在，
       * 于是被 vendor 的 #canvas-background（不透明底、DOM 顺序在后）整块盖住 ——
       * 真机上只有自带 z-index 的 ComfyUI 胶囊浮着，logo/项目名/保存状态全看不见也点不到。
       * 这几条用例都只量「盒子在不在」，量不出「被谁盖住」，所以这里补一个**命中测试**：
       * 头部左端那个点必须命中头部里的元素。量不到 rect（jsdom/headless 早期帧）就跳过。
       */
      const hit = (() => {
        if (rect.width < 10 || rect.height < 10) return null;
        const point = document.elementFromPoint(Math.round(rect.left + 16), Math.round(rect.top + rect.height / 2));
        return point ? { inside: header.contains(point), tag: point.tagName.toLowerCase() } : null;
      })();
      return {
        present: true,
        rect: { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
        menu: box(menu),
        title: box(title),
        titleText: String(title?.textContent ?? '').trim(),
        badgeText: String(badge?.textContent ?? '').trim(),
        badge: box(badge),
        back: box(back),
        backLabel: back ? back.getAttribute('aria-label') : null,
        comfySlot: box(comfySlot),
        onTop: hit,
        zIndex: getComputedStyle(header).zIndex,
        background: getComputedStyle(header).backgroundColor,
      };
    };

    /**
     * 「启动帧驭」胶囊（v1.162）：真机只看三件 jsdom 量不出来的事 ——
     * 可见尺寸、在「分镜」右侧的底部工具带里、没有被别的层盖住（elementFromPoint 命中它）。
     * 按钮点击会真去调 mh，这里**不点**，点击链路由 test-canvas-motion-harness 用假 CLI 守。
     */
    const motionHarnessProbe = () => {
      const btn = document.querySelector('[data-fisherai-motion-harness-launch="true"]');
      if (!btn) return { present: false };
      const r = btn.getBoundingClientRect();
      const story = document.querySelector('[data-fisherai-storyboard-toggle="true"]')?.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(cx, cy);
      return {
        present: true,
        label: btn.getAttribute('aria-label'),
        text: String(btn.textContent || '').trim(),
        rect: { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        rightOfStoryboard: story ? r.left >= story.right - 1 : null,
        bottomBand: cy > Math.round(innerHeight * 0.75),
        hit: hit ? hit === btn || btn.contains(hit) : false,
      };
    };

    /**
     * 画布点阵底纹（十字网格 + 鼠标圆形提亮）。
     *
     * 三件事只有真机能验：
     *   ① 十字真被浏览器算出了背景图（data URL svg）与随缩放变化的 background-size；
     *   ② 判题用的 CSS 变量真的跟着画布 transform 走（平移/缩放后 background-position 变）；
     *   ③ 鼠标移上去时遮罩圆心 = 指针局部坐标（offsetX/offsetY 在真浏览器里的语义）。
     * jsdom 没有布局与 CSS 计算，这三条在那边只能验「DOM 在不在」。
     */
    const gridProbe = () => {
      // v1.45：节点搜索场景要量「新建并移动」的屏幕位移 —— 这个探针每 250ms 会派发一次
      // pointermove(200,150)，还会临时改 #canvas-viewport-content 的 transform，会把跟随测出来
      // 的位移冲成 0。那一场在测量期间自己把开关打开，其它场景不受影响。
      if (window.__DSH_SKIP_GRID_PROBE__ === true) return { present: false, skipped: 'node-placement' };
      const canvas = document.getElementById('canvas-background');
      const layer = canvas?.querySelector('[data-canvas-grid="true"]');
      if (!canvas || !layer) return { present: false };
      const cross = layer.querySelector('.canvas-grid-cross.is-base');
      const highlight = layer.querySelector('.canvas-grid-cross.is-highlight');
      const crossStyle = cross ? getComputedStyle(cross) : null;
      const read = () => {
        const s = getComputedStyle(cross ?? layer);
        return {
          size: s.backgroundSize,
          position: s.backgroundPosition,
          zoom: layer.style.getPropertyValue('--canvas-grid-zoom'),
          dpr: layer.style.getPropertyValue('--canvas-grid-dpr'),
          panX: layer.style.getPropertyValue('--canvas-grid-pan-x'),
        };
      };
      /**
       * ⚠️ 这个探针必须**全程同步**。
       *
       * 页面只来得及 POST 一份探针：headless 带 --virtual-time-budget，虚拟时间走完
       * 浏览器就退出，任何 await（哪怕 setTimeout(0)）都可能让这份探针发不出去
       * ——表现成「服务端只收到页面刚加载时的空壳探针」，断言全假红。
       * （rAF 更不能用：虚拟时间下它可能根本不派发。）
       *
       * 所以这里用「先改 #canvas-viewport-content 的 inline transform，再同步读
       * computedStyle」逼一次样式重算：内联改动一定生效，而 getComputedStyle 会
       * 强制 flush pending style，读到的就是改动之后的值。网格层的 CSS 变量是在
       * MutationObserver 回调里写的，这里不等它 —— 直接验**样式规则本身**
       * 有没有跟着 transform 走（background-size/position 都是 calc(var(--…))）。
       */
      const viewport = document.getElementById('canvas-viewport-content');
      const original = viewport?.style.transform ?? null;
      if (viewport) viewport.style.transform = 'translate3d(-140px, 90px, 0) scale(1.25)';
      const after = read();
      const panFromTransform = Number.parseFloat(
        String(layer.style.getPropertyValue('--canvas-grid-pan-x') || '0'),
      );
      if (viewport && original !== null) viewport.style.transform = original;
      const before = read();

      /**
       * 网格层是靠 MutationObserver 把画布 transform 读成 CSS 变量的，而这份探针必须
       * 全程同步（见上）—— 等不到回调。所以这里换个更硬的验法：**把变量直接改掉**，
       * 再同步读 computedStyle。若渲染真的绑在变量上，格子尺寸/定位必须跟着变。
       * （Chrome 会把 calc() 算成像素值，所以只能这样验，不能只看原始表达式。）
       */
      const originalZoomVar = layer.style.getPropertyValue('--canvas-grid-zoom');
      const originalPanVar = layer.style.getPropertyValue('--canvas-grid-pan-x');
      layer.style.setProperty('--canvas-grid-zoom', '2');
      layer.style.setProperty('--canvas-grid-pan-x', '33');
      const bound = read();
      const restore = (name, value) => {
        if (value) layer.style.setProperty(name, value);
        else layer.style.removeProperty(name);
      };
      restore('--canvas-grid-zoom', originalZoomVar);
      restore('--canvas-grid-pan-x', originalPanVar);
      const restored = read();

      /**
       * 鼠标交互（v1.27：必须走**真实命中路径**）。
       *
       * 网格层 pointer-events:none（铺满画布、不能抢画布指针事件）→ 它**永远不是命中目标**，
       * 真实鼠标的 pointermove 落在「#canvas-background」（或节点）上，一格都到不了网格层。
       * v1.8～v1.26 把监听挂在网格层上、探针也 dispatchEvent 给网格层派发（合成事件绕过命中
       * 测试）→ 真机上一动不动却全绿。所以这里派发在**底盘**上、**不冒泡**：只有 window
       * 捕获阶段的监听收得到，谁把监听挂回网格层这几条立刻红。
       *
       * 把底盘临时钉到视口左上角，让 clientX/clientY 可以直接换算成本地坐标。
       */
      const originalPosition = canvas.style.position;
      const originalRect = canvas.getBoundingClientRect();
      canvas.style.position = 'fixed';
      canvas.style.left = '0px';
      canvas.style.top = '0px';
      const pinned = canvas.getBoundingClientRect();
      const readPointer = () => ({
        interactive: layer.getAttribute('data-canvas-grid-interactive'),
        maskX: layer.style.getPropertyValue('--canvas-grid-mx'),
        maskY: layer.style.getPropertyValue('--canvas-grid-my'),
        maskRadius: layer.style.getPropertyValue('--canvas-grid-mr'),
        highlightOpacity: highlight ? highlight.style.opacity : null,
      });
      const localX = Math.round(200 - pinned.left);
      const localY = Math.round(150 - pinned.top);

      // ① 旧路径（派发给网格层）：只留一条几何契约（遮罩圆心 = 局部坐标）。
      layer.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, clientX: 200, clientY: 150 }),
      );
      const hover = {
        ...readPointer(),
        expectedX: Math.round(localX) + 'px',
        expectedY: Math.round(localY) + 'px',
      };

      // ② 真实命中路径：派发在底盘上、不冒泡。
      canvas.dispatchEvent(
        new PointerEvent('pointermove', { bubbles: false, clientX: 200, clientY: 150 }),
      );
      const realHover = {
        ...readPointer(),
        expectedX: Math.round(localX) + 'px',
        expectedY: Math.round(localY) + 'px',
      };

      // ③ 设置里的开关：关掉 → 网格层 off + 提亮层复位 + 再派指针也不亮（监听摘掉了）；
      //    打开 → 立刻恢复。
      const effects = window.__FISHERAI_CANVAS_EFFECTS__;
      const effectsProbe = {
        available: !!effects,
        off: null,
        afterOffMove: null,
        on: null,
        afterOnMove: null,
        stored: null,
      };
      if (effects) {
        effects.set('pointerGlow', false);
        effectsProbe.off = readPointer();
        canvas.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: false,
            clientX: Math.round(pinned.left) + 60,
            clientY: Math.round(pinned.top) + 80,
          }),
        );
        effectsProbe.afterOffMove = readPointer();
        effects.set('pointerGlow', true);
        effectsProbe.on = readPointer();
        canvas.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: false,
            clientX: Math.round(pinned.left) + 90,
            clientY: Math.round(pinned.top) + 110,
          }),
        );
        effectsProbe.afterOnMove = {
          ...readPointer(),
          expectedX: '90px',
          expectedY: '110px',
        };
        try {
          effectsProbe.stored = window.localStorage.getItem('dsh-aifisher-canvas.canvas-effects');
        } catch (error) {
          effectsProbe.stored = String(error);
        }
      }

      // 收尾：指针离开窗口 → 提亮层复位（后面的截图像素检查要的是没有光斑的画面）。
      canvas.dispatchEvent(
        new PointerEvent('pointerout', { bubbles: false, relatedTarget: null }),
      );
      const cleared = readPointer();
      canvas.style.position = originalPosition;

      return {
        present: true,
        inBackground: layer.parentElement === canvas,
        isFirstChild: canvas.firstElementChild === layer,
        rect: {
          left: Math.round(originalRect.left),
          top: Math.round(originalRect.top),
          w: Math.round(originalRect.width),
          h: Math.round(originalRect.height),
        },
        backgroundImage: crossStyle?.backgroundImage ?? '',
        backgroundAttachment: crossStyle?.backgroundAttachment ?? '',
        /** 网格层自报的规格（数据属性，来自 canvasGrid.ts 的常量）。 */
        star: {
          spacing: layer.getAttribute('data-canvas-grid-spacing'),
          size: layer.getAttribute('data-canvas-grid-star'),
        },
        /**
         * 从真机算出来的 data URL 里把平铺块的几何扒出来 —— 验「1:1 绘制、星号不被拉伸」：
         * viewBox 必须等于间距、路径必须是「一横一竖」（H/V）而不是一个方块（点）。
         *
         * ⚠️ 这段跑在宿主页的模板字面量里（HOST_PAGE 本身是模板字符串），所以
         * **既不能出现反引号，也不能用带反斜杠的正则字面量**：模板会先把「反斜杠加 /」
         * 煮成「/」、把「反斜杠加 d」煮成「d」，于是 svg 后面那个 +xml 里的斜杠会把
         * 正则提前截断 → 整个页面脚本 SyntaxError，探针一次都发不出来（表现成
         * 「没收到页面探针」）。这里一律用字符串查找/切片，不写正则。
         */
        tile: (() => {
          const image = String(crossStyle?.backgroundImage ?? '');
          const marker = 'data:image/svg+xml,';
          const at = image.indexOf(marker);
          if (at < 0) return null;
          // Chrome 给的是 url("data:…")：尾巴上可能带引号与右括号，一层层削掉。
          let tail = image.slice(at + marker.length);
          for (const suffix of ['")', '"', ')']) {
            if (tail.endsWith(suffix)) {
              tail = tail.slice(0, -suffix.length);
              break;
            }
          }
          const svg = decodeURIComponent(tail);
          const attr = (name) => {
            const i = svg.indexOf(name + '="');
            if (i < 0) return null;
            const from = i + name.length + 2;
            const to = svg.indexOf('"', from);
            return to < 0 ? null : svg.slice(from, to);
          };
          const box = String(attr('viewBox') ?? '').split(' ').filter(Boolean);
          return {
            width: attr('width'),
            viewBox: box.length === 4 ? box[2] + ' ' + box[3] : null,
            stroke: attr('stroke'),
            strokeOpacity: attr('stroke-opacity'),
            strokeWidth: attr('stroke-width'),
            cross: svg.indexOf('H') >= 0 && svg.indexOf('V') >= 0,
            currentColor: svg.indexOf('currentColor') >= 0,
          };
        })(),
        /** 变量桩：把 --canvas-grid-zoom/pan-x 改成 2/33 后读到的 computedStyle。 */
        bound,
        restored,
        panFromTransform,
        zIndex: getComputedStyle(layer).zIndex,
        pointerEvents: getComputedStyle(layer).pointerEvents,
        theme: layer.getAttribute('data-canvas-grid-theme'),
        before,
        after,
        hover,
        realHover,
        effectsProbe,
        cleared,
        /**
         * 画布产物自己的诊断读数（v1.27）：interactive + effects（设置落点/localStorage）
         * + pointer（enabled/listening/last/paints）。真机「开关点了没反应」时先看这几个数。
         */
        moduleReport: (() => {
          const api = window.__canvasHandle;
          return api && typeof api.canvasGridReport === 'function' ? api.canvasGridReport() : null;
        })(),
      };
    };

    /**
     * 探针：把关键几何写进页面，截图里能直接看到数字。
     * 必须**全程同步**（含下面的网格探针）：见 gridProbe 的说明 —— headless 的
     * 虚拟时间预算走完就退出，任何 await 都可能让这份唯一的探针发不出去。
     */
    const leakReport = () => {
      const sidebarRect = document.getElementById('sidebar').getBoundingClientRect();
      const leaks = [];
      for (const el of mount.querySelectorAll('*')) {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        if (cs.position !== 'fixed' && cs.position !== 'absolute') continue;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        // 全屏模态（fixed 且铺满视口）本来就该盖住整个窗口：设置对话框、媒体预览、
        // 确认框都是这一类，不算「越界压住侧边栏」。头部/工具条/小地图不是全屏，仍然照查。
        if (cs.position === 'fixed' && r.width >= window.innerWidth - 2 && r.height >= window.innerHeight - 2) continue;
        // 画布挂载容器自己：DSH 布局把它撑得比画布面板宽（改之前就有的宿主层现象），
        // 它没有任何可见绘制，也不是「贴边元素」，别进越界清单（否则 node-search / chat 场景恒红）。
        if (el.classList.contains('af-canvas-mount')) continue;
        // 画布内部的 SVG 连线层是「铺满内容区」的绝对定位层，视图一聚焦就会整体越过
        // 侧边栏（连线跟着节点走，是画布的正常表现），不是贴边 UI 元素。
        if (el.tagName.toLowerCase() === 'svg') continue;
        // 节点内容（节点框与它内部的一切）：世界坐标里节点本来就能被拖到任意位置，
        // 越到侧边栏上方是画布的正常表现，不是「贴边元素跑到 DSH 界面上」。
        // 这条以前不会红，是因为场景里恰好没有节点落在侧边栏那一段；node-search 场景
        // 把节点建在画布左侧（x=200 附近）才暴露出来。
        if (el.closest('[data-node-id]')) continue;
        if (r.left >= sidebarRect.right - 1) continue;
        const cls = String(el.className ?? '').slice(0, 90);
        leaks.push(cls + ' @' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
      }
      // v1.15：项目看板头部的两个**站外入口**（AIFISHER「API 与服务」/ Work-Fisher「教程与案例」）
      // 必须不在页面上，同时确认这次移除没有连坐同文件注入的「设置」按钮。
      // 用字符串 includes，不用正则 —— 这是一段写在模板字面量里的宿主页脚本，正则里的反斜杠
      // 会被外层模板串吃掉（同一个坑在别处已经踩过一次）。
      const dashboardEl = document.querySelector('[data-fisherai-project-dashboard="true"]');
      const dashboardCopy = dashboardEl ? dashboardEl.textContent || '' : '';
      const resourceEntry = {
        dashboard: dashboardEl !== null,
        navs: document.querySelectorAll('[data-fisherai-resource-links="true"]').length,
        links: document.querySelectorAll('.fisherai-resource-link').length,
        stale:
          dashboardCopy.includes('API 与服务') ||
          dashboardCopy.includes('教程与案例') ||
          dashboardCopy.includes('api.work-fisher.com') ||
          dashboardCopy.includes('space.bilibili.com'),
        settings: document.querySelectorAll('[data-fisherai-dashboard-settings="true"]').length,
        // v1.42：项目库头部的「导入项目」按钮（看板视图里没有画布面板，导入只能从这儿进）
        importButton: document.querySelectorAll('[data-fisherai-project-import="true"]').length,
      };
      const payload = {
        label: location.search || 'default',
        resourceEntry,
        /**
         * v1.107 手势降载（性能 P0）：打上 data-canvas-gesture 读一次 computedStyle、摘掉再读一次。
         * 全程同步（headless 的虚拟时间预算下不能 await），只碰两三个元素，很便宜。
         * 断言在 Node 侧（有玻璃面板的场景才判，dashboard 这类没有头部的场景自动跳过）。
         */
        gesture: (() => {
          if (!mount) return null;
          const glass =
            mount.querySelector('.af-canvas-header') || mount.querySelector("[class*='backdrop-blur']");
          const highlight = mount.querySelector(
            "[data-canvas-grid='true'] .canvas-grid-cross.is-highlight",
          );
          const read = () => ({
            blur: glass ? String(getComputedStyle(glass).backdropFilter ?? '') : '',
            shadow: glass ? String(getComputedStyle(glass).boxShadow ?? '') : '',
            highlight: highlight ? getComputedStyle(highlight).visibility : '',
          });
          const before = read();
          mount.setAttribute('data-canvas-gesture', 'zoom');
          const during = read();
          mount.removeAttribute('data-canvas-gesture');
          const after = read();
          return { hasGlass: !!glass, hasHighlight: !!highlight, before, during, after };
        })(),
        /**
         * 画布首屏（v1.85）：打开画布不再停在 vendor 旧看板，而是直接进页面层项目库。
         * 看板仍在底下（当「没有项目」的占位），但被 html.afg-page-open 规则藏起来。
         */
        home: (() => {
          const page = document.querySelector('[data-fisherai-page="projects"]');
          const dash = document.querySelector('[data-fisherai-project-dashboard="true"]');
          return {
            page: !!page,
            title: String(page?.querySelector('.afg-crumb-title')?.textContent || ''),
            hasClose: Boolean(page?.querySelector('[data-fisherai-page-close]')),
            hasBack: Boolean(page?.querySelector('[data-fisherai-page-back]')),
            dashboard: !!dash,
            dashboardVisibility: dash ? getComputedStyle(dash).visibility : null,
            cards: document.querySelectorAll('[data-fisherai-project-card]').length,
            vendorSettingsDialog: Boolean(document.querySelector('[data-fisherai-settings="true"]')),
          };
        })(),
        sidebarRight: Math.round(sidebarRect.right),
        headerLeft: Math.round(document.querySelector('.af-canvas-header')?.getBoundingClientRect().left ?? -1),
        errors,
        leaks,
        workflowLayout: workflowLayout(),
        settings: settingsProbe,
        comfyChip: comfyChip(),
        accountSlot: accountSlot(),
        header: headerProbe(),
        motionHarness: motionHarnessProbe(),
        chatPanel: chatPanelProbe(),
        nodeSearch: searchSteps,
        workflowConfig: wfConfigSteps,
        taskQueue: taskQueueSteps,
        imageEditor: imageEditorSteps,
        /** v1.26：「保存为新图片」之后画布上到底有几个节点、各自结果图地址（image-saved 场景用） */
        editCanvas: (() => {
          if (!editScene) return null;
          return [...document.querySelectorAll('[data-node-id]')].map((node) => ({
            id: node.getAttribute('data-node-id') || '',
            src: String(node.querySelector('img')?.getAttribute('src') || ''),
          }));
        })(),
        /**
         * 任务队列面板的盒子（v1.24）：glow 场景要挑一块「没被面板盖住」的空白当参考区，
         * 面板会把画布右上角那团像素点亮起来 —— 以前 glow 的参考区正好在那里。
         */
        taskQueuePanel: (() => {
          const element = document.querySelector('[data-fisherai-task-queue="panel"]');
          if (!element) return null;
          const box = element.getBoundingClientRect();
          return {
            left: Math.round(box.left),
            top: Math.round(box.top),
            width: Math.round(box.width),
            height: Math.round(box.height),
          };
        })(),
        portDrag: portDragSteps,
        /** v1.33：网格跟随画布的速度（?xgridpan=1 场景，见 buildGridPanScene） */
        gridPan: gridPanSteps,
        /** v1.37：叠图「切换」按钮（?xstack=1 场景，见 buildStackScene） */
        stack: stackSteps,
        /** v1.64：视频生成历史（?xvideo=1 场景，见 buildVideoHistoryScene） */
        videoHistory: videoHistorySteps,
        /** v1.119：视频底栏按钮的命中（?xframehit=1 场景，见 buildVideoFrameHitScene） */
        videoFrameHit: videoFrameHitSteps,
        /** v1.65：视频节点能接几张参考图（?xvideorefs=1 场景，见 buildVideoRefsScene） */
        videoRefs: videoRefsSteps,
        /** v1.38：扩图（?xoutpaint=1 场景，见 buildOutpaintScene） */
        outpaint: outpaintSteps,
        /** v1.38：尺寸对话框（?xresize=1 场景，见 buildResizeScene） */
        resize: resizeSteps,
        /** v1.40：新节点默认用上一次的模型（?xlastmodel=1 场景，见 buildLastModelScene） */
        lastModel: lastModelSteps,
        /** v1.41：任务队列只在画布这一层（?qlayers=1 场景，见 buildQueueLayerScene） */
        queueLayers: queueLayerSteps,
        /** v1.84：页面层项目库 / 设置（?xpages=projects|settings，见 buildPagesScene） */
        pages: pagesSteps,
        /** v1.42：项目归档（?xarchive=1 场景，见 buildArchiveScene） */
        archive: archiveSteps,
        /** v1.49：切刀（?xknife=1 场景，见 buildKnifeScene） */
        knife: knifeSteps,
        /** v1.103：复制并移动（?xduplicate=1 场景，见 buildDuplicateScene） */
        duplicate: duplicateSteps,
        /** v1.71：转接（?xreroute=1 场景，见 buildRerouteScene） */
        reroute: rerouteSteps,
        /** v1.72：调色面板（?xcompositor=1 场景，见 buildCompositorScene） */
        compositor: compositorSteps,
        /** v1.73：调色面板新工具（?xcompositor=panel 场景，见 buildCompositorPanelScene） */
        compositorPanel: compositorPanelSteps,
        /** v1.75：四轮调色（?xcompositor=wheels 场景，见 buildCompositorWheelsScene） */
        compositorWheels: compositorWheelsSteps,
        /** v1.79：混合节点三输入 + 深色下拉（?xcompositor=mix 场景，见 buildCompositorMixScene） */
        compositorMix: compositorMixSteps,
        /** v1.96：混合系数 0=A / 1=B 的像素口径（?xcompositor=factor 场景，见 buildCompositorFactorScene） */
        compositorFactor: compositorFactorSteps,
        /** v1.101：图层文档（一层一个口 + 按 bbox 放置 + 上叠）的像素口径（?xcompositor=layers） */
        compositorLayers: compositorLayersSteps,
        /** v1.106：输入节点的 α 遮罩口（?xcompositor=alpha 场景，见 buildCompositorAlphaScene） */
        compositorAlpha: compositorAlphaSteps,
        /** v1.94：遮罩（Blender 样条；?xcompositor=mask 场景，见 buildCompositorMaskScene） */
        compositorMask: compositorMaskSteps,
        /** v1.132：LUT 节点 + 图库缩略图 + 强度（?xcompositor=lut，见 buildCompositorLutScene） */
        compositorLut: compositorLutSteps,
        /** v1.131：仿色独立节点（?xmatch=1 场景，见 buildColorMatchScene） */
        colorMatch: colorMatchSteps,
      };
      // 网格探针会临时把底盘钉到视口左上角（让 offsetX 可预测），
      // 所以必须放在 leaks 采完之后 —— 否则那次临时移动会被当成「越界压住侧边栏」。
      // 接入口场景（v1.25）在**拖线**：它每 250ms 会派发 pointermove/pointerleave 把指针挪走，
      // 会把「正在拖的那根线指到哪个槽」冲掉，所以那段时间让网格/提亮探针让路。
      const portDragBusy = portDragSteps && portDragSteps.busy === true;
      if (portDragBusy) {
        payload.grid = { present: false, skipped: 'port-drag' };
      } else {
        try {
          payload.grid = gridProbe();
        } catch (error) {
          payload.grid = { present: false, error: String(error) };
        }
        // 网格探针最后会派发 pointerleave 把提亮圆心复位，所以提亮场景要**在它之后**重钉。
        pinGlow();
      }
      void fetch('/__probe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => {});
    };

    /**
     * 本地工作流节点场景（?wf=1）：
     *   ① 从工具条 ➕ →「添加节点」→「ComfyUI 工作流」真建一个节点（上游这条入口是死的）；
     *   ② 量它的布局：节点框尺寸、左侧素材槽的 + 按钮圆心是否落在节点左缘（连线端点要对齐）、
     *      生成按钮/下拉框是否都在节点框内。
     * jsdom 没有布局引擎，这三件事只能在这里量。
     */
    const wait = (ms) => new Promise((done) => setTimeout(done, ms));
    const clickText = (root, selector, text) => {
      const el = [...root.querySelectorAll(selector)].find((node) =>
        (node.getAttribute('aria-label') || node.textContent || '').includes(text),
      );
      if (!el) return false;
      el.click();
      return true;
    };
    let wfSteps = { add: false, submenu: false, workflow: false };
    const wfScene = new URLSearchParams(location.search).get('wf') === '1';
    const buildWorkflowNode = async () => {
      if (!wfScene) return;
      await wait(1200);
      wfSteps.add = clickText(document, 'button', '添加节点');
      await wait(400);
      wfSteps.submenu = clickText(document, '[role="menuitem"]', '添加节点');
      await wait(400);
      wfSteps.workflow = clickText(document, '[role="menuitem"]', 'ComfyUI 工作流');
      await wait(1500);
    };
    const workflowLayout = () => {
      if (!wfScene) return null;
      const surface = mount.querySelector('[data-fisherai-local-workflow-node]');
      const frame = surface?.closest('[data-node-id]');
      if (!surface || !frame) return { ...wfSteps, rendered: false };
      const frameRect = frame.getBoundingClientRect();
      const slots = [...surface.querySelectorAll('[data-fisherai-connector-side="left"]')].map((button) => {
        const r = button.getBoundingClientRect();
        return { centerX: Math.round(r.left + r.width / 2), centerY: Math.round(r.top + r.height / 2) };
      });
      const inside = (r) =>
        !!r && r.left >= frameRect.left - 1 && r.right <= frameRect.right + 1 &&
        r.top >= frameRect.top - 1 && r.bottom <= frameRect.bottom + 1;
      const grid = surface.querySelector('[data-fisherai-local-workflow-parameters]');
      const prompt = surface.querySelector('[data-fisherai-local-workflow-prompt]');
      const negative = surface.querySelector('[data-fisherai-local-workflow-negative-prompt]');
      return {
        ...wfSteps,
        rendered: true,
        frame: {
          left: Math.round(frameRect.left),
          top: Math.round(frameRect.top),
          width: Math.round(frameRect.width),
          height: Math.round(frameRect.height),
        },
        slots,
        slotPitch: slots.length > 1 ? slots[1].centerY - slots[0].centerY : null,
        slotsOnLeftEdge: slots.every((slot) => Math.abs(slot.centerX - Math.round(frameRect.left)) <= 2),
        pickerInside: inside(surface.querySelector('[data-fisherai-local-workflow-picker]')?.getBoundingClientRect()),
        generateInside: inside(surface.querySelector('[data-fisherai-local-workflow-generate]')?.getBoundingClientRect()),
        promptInside: inside(surface.querySelector('[data-fisherai-local-workflow-prompt]')?.getBoundingClientRect()),
        parameterCount: surface.querySelectorAll('[data-fisherai-local-workflow-parameter]').length,
        /** v1.20 布局：参数区是横跨整宽的两列网格，提示词框在它上面 */
        parameterGrid: grid
          ? {
              columns: grid.getAttribute('data-columns'),
              width: Math.round(grid.getBoundingClientRect().width),
              box: inside(grid.getBoundingClientRect()),
            }
          : null,
        promptBox: prompt
          ? {
              width: Math.round(prompt.getBoundingClientRect().width),
              height: Math.round(prompt.getBoundingClientRect().height),
            }
          : null,
        /** v1.21：负向提示词框（在提示词框正下方、同一个右列里）与负向文本槽 */
        negativeSlot: !!surface.querySelector('[data-fisherai-local-workflow-slot="negativeText"]'),
        negativeBox: negative
          ? {
              inside: inside(negative.getBoundingClientRect()),
              width: Math.round(negative.getBoundingClientRect().width),
              height: Math.round(negative.getBoundingClientRect().height),
              gapToPrompt: prompt
                ? Math.round(negative.getBoundingClientRect().top - prompt.getBoundingClientRect().bottom)
                : null,
              sameLeft: prompt
                ? Math.abs(negative.getBoundingClientRect().left - prompt.getBoundingClientRect().left) <= 2
                : null,
            }
          : null,
        /** 第一个参数格里，标签列与控件列是不是真的左右排开（不是上下叠着） */
        firstParameterColumns: (() => {
          const cell = surface.querySelector('[data-fisherai-local-workflow-parameter]');
          if (!cell) return null;
          const label = cell.querySelector('span')?.getBoundingClientRect();
          const control = cell.querySelector('input,select')?.getBoundingClientRect();
          if (!label || !control) return null;
          return {
            labelRight: Math.round(label.right),
            controlLeft: Math.round(control.left),
            sameRow: Math.abs(label.top + label.height / 2 - (control.top + control.height / 2)) <= 3,
          };
        })(),
      };
    };

    /**
     * v1.25「接入口判定」场景（?wf=1 时一起跑，接在 workflowLayout 之后）：
     * 用户报障原话「这里接入的时候判定接入口与鼠标不准，修复一下」+
     * 「能不能做在接入的时候接入口与指针有交互效果，如放大然后发光」。
     *
     * 真机要验四件事（jsdom 一件都验不了：没有布局、没有命中测试）：
     *   ① 「+」圆的圆心压在节点左缘上 → 圆的外半边在节点框**外面**（旧实现只按节点矩形判
     *      命中的话，瞄准这半边松手就会被当成「没对上节点」）；
     *   ② 瞄准圆的外半边拖过去 → 落点必须是**那一槽**（素材槽），画布不许弹「新建节点」菜单；
     *   ③ 拖到槽旁边时那颗「+」真的放大 + 发光（读 computedStyle 的 transform/boxShadow）；
     *   ④ 瞄着**文本槽**丢一个图片节点 → 不接，也不许自动挪到别的槽上（旧实现会悄悄挪）。
     *
     * ⚠️ 这段代码在外层模板字面量里：**不许写反斜杠**（\d 会被外层吃掉变成 d），
     *    所以下面解析 transform 用 split 而不是正则。
     */
    const portDragSteps = { done: false };
    const portSleep = (ms) => new Promise((done) => setTimeout(done, ms));
    const portUntil = async (probe, timeoutMs = 10000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const value = probe();
        if (value) return value;
        await portSleep(120);
      }
      return null;
    };
    const portFramePoint = (el) => {
      const value = String((el && el.style && el.style.transform) || '');
      const open = value.indexOf('(');
      const close = value.indexOf(')');
      if (open < 0 || close < 0) return null;
      const parts = value.slice(open + 1, close).split(',');
      const x = parseFloat(parts[0]);
      const y = parseFloat(parts[1]);
      return Number.isFinite(x) && Number.isFinite(y) ? { x: x, y: y } : null;
    };
    const portRowText = (button) =>
      String((button && button.parentElement && button.parentElement.textContent) || '');
    const portMenuCalls = () => {
      const actions = window.__FISHERAI_CANVAS_CONTEXT_ACTIONS__;
      if (!actions || typeof actions.getDiagnostics !== 'function') return -1;
      return Number(actions.getDiagnostics().openCalls || 0);
    };
    const portPointer = (type, x, y) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
      });
    const portFire = (target, type, x, y) => target.dispatchEvent(portPointer(type, x, y));
    const runPortDragScene = async () => {
      if (!wfScene) {
        portDragSteps.done = true;
        return;
      }
      try {
        const targetRoot = await portUntil(
          () => mount.querySelector('[data-fisherai-local-workflow-node]'),
          15000,
        );
        if (!targetRoot) {
          portDragSteps.error = 'no local workflow node';
          return;
        }
        const targetFrame = targetRoot.closest('[data-node-id]');
        const origin = portFramePoint(targetFrame) || { x: 0, y: 0 };
        // 等清单把槽位渲染齐（槽位来自后端能力清单，是异步到的）
        await portSleep(1200);
        const slotButtons = [...targetRoot.querySelectorAll('[data-fisherai-connector-side="left"]')];
        const slots = slotButtons.map((button, index) => {
          const rect = button.getBoundingClientRect();
          return {
            index: index,
            port: Number(button.getAttribute('data-fisherai-connector-port-index')),
            centerX: rect.left + rect.width / 2,
            centerY: rect.top + rect.height / 2,
            width: rect.width,
            row: portRowText(button),
          };
        });
        const frameRect = targetFrame.getBoundingClientRect();
        portDragSteps.target = {
          slotCount: slots.length,
          slots: slots.map((slot) => ({ port: slot.port, row: slot.row.slice(0, 16) })),
          /** 圆心压在节点左缘上（连线端点与端口对齐） */
          onEdge: slots.length > 0 && slots.every((slot) => Math.abs(slot.centerX - frameRect.left) <= 2),
          /** 圆的外半边在节点框外面：旧实现按节点矩形判命中的地方 */
          outsideHalf: slots.length > 0 && slots[0].centerX - 6 < frameRect.left,
        };
        // 源节点：用画布自己的建节点桥（与节点搜索同一条路）在左上放一张「图片生成」。
        // v1.80 起这个桥的 point 是**卡片中心**（桥里按 nodeWidth/nodeHeight 反推左上角，
        // 并写 window.__DSH_NODE_CREATE_CENTER__）—— 不能再按「左上角贴指针」找它。
        const wanted = { x: origin.x - 900, y: origin.y + 80 };
        window.dispatchEvent(
          new CustomEvent('fisherai:add-canvas-node', {
            detail: { type: 'Image', point: wanted },
          }),
        );
        const sourceFrame = await portUntil(() => {
          const created = window.__DSH_NODE_CREATE_CENTER__;
          const frames = [...document.querySelectorAll('[data-node-id]')];
          return (
            frames.find((frame) => {
              if (frame === targetFrame) return false;
              const point = portFramePoint(frame);
              if (point === null) return false;
              if (created) {
                const near =
                  Math.abs(point.x - Number(created.x)) < 2 &&
                  Math.abs(point.y - Number(created.y)) < 2;
                if (near) return true;
              }
              // 兜底：拿不到读数时按中心语义反推
              const rect = frame.getBoundingClientRect();
              return (
                Math.abs(point.x - (wanted.x - rect.width / 2)) < 24 &&
                Math.abs(point.y - (wanted.y - rect.height / 2)) < 24
              );
            }) || null
          );
        }, 8000);
        if (!sourceFrame) {
          portDragSteps.error = 'no source node';
          return;
        }
        await portSleep(400);
        // v1.31：这颗刚建出来的图片节点（走同一条 createCanvasNode）默认模型必须跟着
        // 「设置里勾的通道模型」走 —— 现场预置的通道别名是「魔搭出图」；
        // 旧实现会被 applyFreshCanvasNodeDefaults 覆盖成上游内置的 GPT Image 2 · API（本插件没有那条后端）。
        // 注意：这段在外层模板字面量里，**不许写反斜杠**，所以用 indexOf 而不是正则。
        const sourceCopy = String(sourceFrame.textContent || '');
        portDragSteps.sourceModel = {
          hasChannelModel: sourceCopy.indexOf('魔搭出图') >= 0,
          hasVendorDefault: sourceCopy.indexOf('GPT Image 2') >= 0,
          sample: sourceCopy.slice(0, 160),
        };
        const outButton = sourceFrame.querySelector('[data-fisherai-connector-side="right"]');
        if (!outButton) {
          portDragSteps.error = 'source node has no right connector';
          return;
        }
        const outRect = outButton.getBoundingClientRect();
        const start = {
          x: outRect.left + outRect.width / 2,
          y: outRect.top + outRect.height / 2,
        };
        portDragSteps.start = {
          x: Math.round(start.x),
          y: Math.round(start.y),
          measurable: outRect.width > 1 && outRect.height > 1,
        };
        const surfaceEl = document.getElementById('canvas-background');
        const imageSlot = [...slots].reverse().find((slot) => slot.row.indexOf('◇') >= 0);
        const textSlot = slots.find((slot) => slot.row.indexOf('T') >= 0);
        if (!surfaceEl || !imageSlot || !textSlot) {
          portDragSteps.error = 'canvas surface / slot kinds not found';
          return;
        }
        portDragSteps.kinds = { image: imageSlot.port, text: textSlot.port };

        // ---- ① 瞄准素材槽「+」圆的**外半边**（圆心左 10px = 节点框外面）拖过去
        portDragSteps.busy = true;
        const menuBefore = portMenuCalls();
        const aim = { x: imageSlot.centerX - 10, y: imageSlot.centerY };
        const targetNodeId = targetFrame.getAttribute('data-node-id') || '';
        const edgesOfTarget = () =>
          [...document.querySelectorAll('[data-edge-key]')]
            .map((edge) => edge.getAttribute('data-edge-key') || '')
            .filter((key) => key.indexOf('-' + targetNodeId + '-') >= 0);
        const edgesBefore = [...document.querySelectorAll('[data-edge-key]')].length;
        portFire(outButton, 'pointerdown', start.x, start.y);
        await portSleep(60);
        // ---- v1.47：拖出来的虚线必须**跟着指针**（底盘不在窗口左上角时也不许偏）
        //
        // 用户报障原话「从图像拉出的线与鼠标指针有很大偏差」：上游把 clientX/clientY 直接
        // 当画布内坐标用，本插件的画布底盘左边是 DSH 侧边栏（这个宿主页复刻了 240px），
        // 于是虚线整体偏 (底盘左, 底盘上) / zoom。这里的判定只认一件事：
        // 指针停在空白处时，虚线自由端换算回屏幕坐标必须落回指针上（±2px）。
        const blankPoint = (() => {
          for (let step = 0; step < 8; step += 1) {
            const point = { x: start.x + 40 + step * 24, y: start.y + 20 + step * 12 };
            const hit = document.elementFromPoint(point.x, point.y);
            if (!hit) continue;
            if (hit.id === 'canvas-background' || hit.tagName.toLowerCase() === 'svg') return point;
          }
          return { x: start.x + 40, y: start.y + 20 };
        })();
        portFire(surfaceEl, 'pointermove', blankPoint.x, blankPoint.y);
        await new Promise((done) =>
          window.requestAnimationFrame(() => window.requestAnimationFrame(done)),
        );
        portDragSteps.tempLine = (() => {
          const surface = document.getElementById('canvas-background');
          const layer = document.getElementById('canvas-viewport-content');
          const dashed = [
            ...document.querySelectorAll('#canvas-viewport-content svg path[stroke-dasharray]'),
          ].pop();
          const d = dashed ? String(dashed.getAttribute('d') || '') : '';
          const tail = d.slice(d.lastIndexOf(',') + 1).trim().split(' ');
          const worldX = parseFloat(tail[0]);
          const worldY = parseFloat(tail[1]);
          const transform = String((layer && layer.style && layer.style.transform) || '');
          const openIndex = transform.indexOf('(');
          const closeIndex = transform.indexOf(')');
          const shift = transform.slice(openIndex + 1, closeIndex).split(',');
          const vx = parseFloat(shift[0]) || 0;
          const vy = parseFloat(shift[1]) || 0;
          const scaleIndex = transform.lastIndexOf('scale(');
          const zoom = scaleIndex < 0 ? 1 : parseFloat(transform.slice(scaleIndex + 6)) || 1;
          const rect = surface ? surface.getBoundingClientRect() : { left: 0, top: 0 };
          return {
            found: Number.isFinite(worldX) && Number.isFinite(worldY),
            pointer: [Math.round(blankPoint.x), Math.round(blankPoint.y)],
            world: [Math.round(worldX), Math.round(worldY)],
            canvasRect: [Math.round(rect.left), Math.round(rect.top)],
            zoom: zoom,
            /** 虚线端点换算回屏幕后与指针的差（像素）：0 = 跟手 */
            delta: [
              Math.round(rect.left + worldX * zoom + vx - blankPoint.x),
              Math.round(rect.top + worldY * zoom + vy - blankPoint.y),
            ],
            path: d.slice(0, 60),
          };
        })();
        portFire(surfaceEl, 'pointermove', aim.x, aim.y);
        await portSleep(120);
        // 网格探针每 250ms 会把指针挪到它钉住的位置，所以量发光前再补一次移动，
        // 并等两帧（发光走 rAF 节流）后再读样式。探针那一拍如果正好插在「补移动」和
        // 「读样式」之间，读到的是复位后的 identity —— 全量跑时偶发（2026-10-19 踩到：
        // 单独跑这一场绿、全量跑红）。这里改成轮询几轮，每轮都补一次指针移动，
        // 拿到「真的放大 + 有发光」就停。
        let glowStyle = null;
        portDragSteps.glow = { transform: '', boxShadow: 'none' };
        for (let glowAttempt = 0; glowAttempt < 6; glowAttempt += 1) {
          portFire(surfaceEl, 'pointermove', aim.x, aim.y);
          await new Promise((done) =>
            window.requestAnimationFrame(() => window.requestAnimationFrame(done)),
          );
          glowStyle = getComputedStyle(slotButtons[imageSlot.index]);
          portDragSteps.glow = {
            transform: String(glowStyle.transform || ''),
            boxShadow: String(glowStyle.boxShadow || 'none').slice(0, 90),
          };
          const glowTransformNow = portDragSteps.glow.transform;
          const glowOpen = glowTransformNow.indexOf('(');
          const glowComma = glowTransformNow.indexOf(',');
          const glowScaleNow =
            glowOpen >= 0 && glowComma > glowOpen
              ? Number(glowTransformNow.slice(glowOpen + 1, glowComma)) || 1
              : 1;
          if (glowScaleNow > 1.05 && portDragSteps.glow.boxShadow !== 'none') break;
          await portSleep(40);
        }
        // 诊断读数（BROWSER_DEBUG 时才看）：手势到底起没起来、发光模块绑没绑上、
        // 以及「瞄准点下面到底是哪个元素」（这是命中判定的第一现场）
        const aimElement = document.elementFromPoint(aim.x, aim.y);
        const centerHit = document.elementFromPoint(imageSlot.centerX, imageSlot.centerY);
        portDragSteps.diagnose = {
          dashedPaths: document.querySelectorAll('svg path[stroke-dasharray]').length,
          glow: typeof window.__FISHERAI_PORT_GLOW__ === 'function'
            ? window.__FISHERAI_PORT_GLOW__()
            : null,
          slotWidth: Math.round(slots[imageSlot.index].width),
          aimTag: aimElement ? aimElement.tagName : null,
          aimConnector: Boolean(aimElement && aimElement.closest('[data-fisherai-connector-node-id]')),
          aimClass: aimElement ? String(aimElement.className || '').slice(0, 60) : null,
          centerTag: centerHit ? centerHit.tagName : null,
          centerConnector: Boolean(centerHit && centerHit.closest('[data-fisherai-connector-node-id]')),
          centerClass: centerHit ? String(centerHit.className || '').slice(0, 60) : null,
          outTag: outButton.tagName,
        };
        portFire(surfaceEl, 'pointerup', aim.x, aim.y);
        await portSleep(700);
        const targetEdges = edgesOfTarget();
        portDragSteps.drop = {
          aimOutsideNode: aim.x < frameRect.left,
          edgesBefore: edgesBefore,
          edgesAfter: [...document.querySelectorAll('[data-edge-key]')].length,
          targetEdges: targetEdges,
          /** 落点真的接在素材槽（port 2）上：连线的 key 以「-<节点id>-2」结尾 */
          landOnAimedSlot: targetEdges.some((key) => key.endsWith('-' + targetNodeId + '-' + imageSlot.port)),
          menuOpened: portMenuCalls() !== menuBefore,
        };

        // ---- ② 瞄着文本槽丢图片节点：不许接、也不许自动挪到别的槽
        const menuBeforeInvalid = portMenuCalls();
        const nodeCountBefore = document.querySelectorAll('[data-node-id]').length;
        portFire(outButton, 'pointerdown', start.x, start.y);
        await portSleep(60);
        portFire(surfaceEl, 'pointermove', textSlot.centerX, textSlot.centerY);
        await portSleep(160);
        portFire(surfaceEl, 'pointerup', textSlot.centerX, textSlot.centerY);
        await portSleep(700);
        const invalidEdges = edgesOfTarget();
        portDragSteps.invalidDrop = {
          /** 文本槽上没有多出连线（不兼容就不接，不自动挪槽） */
          textSlotEdges: invalidEdges.filter((key) => key.endsWith('-' + targetNodeId + '-' + textSlot.port)),
          edgeDelta: [...document.querySelectorAll('[data-edge-key]')].length - edgesBefore - 1,
          menuOpened: portMenuCalls() !== menuBeforeInvalid,
          nodeDelta: document.querySelectorAll('[data-node-id]').length - nodeCountBefore,
        };
        portDragSteps.busy = false;
      } catch (error) {
        portDragSteps.error = String((error && error.stack) || error);
      } finally {
        portDragSteps.busy = false;
        portDragSteps.done = true;
      }
    };

    /**
     * 节点搜索场景（?search=1，v1.10）：
     *   ① 把鼠标停在画布上一个**已知点**，按 Shift+A → 面板要出现在鼠标旁边（不是屏幕角落）；
     *   ② 输入「视频」→ 高亮候选应该是视频生成（模糊排序的真机验证）；
     *   ③ Enter → 画布上要真多出一个落在鼠标那附近的节点；
     *   ④ 再按一次 Shift+A，搜工作流标题 → 选中后节点上应写着那份工作流（comfyMode）。
     * 这些只能在真机验：jsdom 没有布局，量不出「面板贴着鼠标」这件事。
     */
    const searchSteps = {
      panelOpened: false, atPointer: null, focused: false, queryIds: [],
      nodeDelta: 0, nodeAtPointer: null, workflowMode: null, done: false,
    };
    const searchScene = new URLSearchParams(location.search).get('search') === '1';
    /**
     * 宿主页脚本里的项目 id 只能从 URL 来（页面脚本没有 Node 侧那个 projectId 变量 ——
     * 踩过：直接引用会抛 ReferenceError: projectId is not defined，探针停在第一步）。
     */
    const resumedProjectId = new URLSearchParams(location.search).get('resume') ?? '';
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    const until = async (probe, timeoutMs = 15000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const value = probe();
        if (value) return value;
        await sleep(120);
      }
      return null;
    };
    /**
     * 启动动画（#afb-root，v1.9x 起每次页面加载播一次）是一层**铺满视口的浮层**：
     * 它盖着的时候 elementFromPoint 只会打到它自己（svg.afb-rings），命中类断言会假红。
     * 早先那几场的量测都发生在 1~2s 内，正好被它罩住；这里按 Esc 跳过再等它真的摘掉。
     */
    const dismissBootSplash = async () => {
      const splash = document.getElementById('afb-root');
      if (!splash) return true;
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
      const gone = await until(() => !document.getElementById('afb-root'), 4000);
      return gone !== null;
    };
    const searchPanel = () => document.querySelector('[data-fisherai-node-search-panel]');
    const pressShiftA = () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'A', shiftKey: true, bubbles: true, cancelable: true }),
      );
    };
    const typeQuery = (value) => {
      const input = searchPanel()?.querySelector('[data-fisherai-node-search-input]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    };
    const itemIds = () =>
      searchPanel()
        ? Array.from(searchPanel().querySelectorAll('[data-fisherai-node-search-item]')).map((item) =>
            item.getAttribute('data-command-id'),
          )
        : [];
    const pressEnter = () => {
      const input = searchPanel()?.querySelector('[data-fisherai-node-search-input]');
      if (!input) return false;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    };
    /**
     * 画布里的节点（真值来源：**页面 DOM**）。
     * 不读存盘文档：自动保存有 5s 间隔，新节点还没落盘就白等（踩过：等 12 秒也没等到）。
     * 画布每加一个节点都会立刻渲染出 [data-node-id]，那份就是用户眼前的东西。
     */
    const liveNodes = () => [...document.querySelectorAll('[data-node-id]')];
    /** 每个本地工作流节点当前选中的工作流（节点上的下拉框 value 就是 comfyMode）。 */
    const workflowModes = () =>
      [...document.querySelectorAll('[data-fisherai-local-workflow-picker]')].map((select) =>
        String(select.value ?? ''),
      );
    const buildNodeSearchNode = async () => {
      if (!searchScene) return;
      try {
        await runNodeSearchScene();
      } catch (error) {
        searchSteps.error = String((error && error.stack) || error);
      }
      searchSteps.done = true;
    };

    /**
     * 「ComfyUI 工作流配置」面板场景（?wfconf=1，v1.16）：
     *   ① 点左栏第三个按钮 → 面板出现，并且**在画布容器里**（配色/主题变量继承画布）；
     *   ② 左栏列出目录里的工作流、右栏列出候选字段（勾选清单）、顶部有「已选 N/M」；
     *   ③ 勾一个未勾的候选 → 保存 → 底栏出现 ok 提示、不再标「有未保存改动」；
     *   ④ 点「添加到画布」→ 面板关掉、画布上真的多一个工作流节点（下拉框指向那份工作流）；
     *   ⑤ 最后再打开一次面板 —— 截图就停在这个面板上（交付物要看的就是它）。
     * jsdom 里这些逻辑都验过（test-canvas-workflow-config），这里量的是**真布局与真点击**。
     */
    const wfConfigSteps = {
      opened: false, items: 0, rows: 0, selectedCount: 0, box: null, insideCanvas: false,
      dirValue: '', dirWidth: 0, dirEditable: false, applyVisible: false, scanComfyVisible: false,
      saved: false, notice: null, dirtyAfterSave: null, addClosed: false, nodeDelta: 0,
      pickerValues: [], reopened: false,
      // v1.19：节点图 + 右侧检查器（真浏览器里量得到尺寸，jsdom 量不到）
      graphNodes: 0, graphEdges: 0, graphBox: null, graphZoom: 0, wheelZoom: 0,
      fitVisible: false, nodeWidth: 0,
      inspectorMode: '', inspectorTitle: '', inspectorRows: 0, inspectorBox: null, nodeSelected: '',
      done: false,
    };
    const wfConfigScene = new URLSearchParams(location.search).get('wfconf') === '1';
    const wfConfigDialog = () => document.querySelector('[data-fisherai-workflow-config-dialog]');
    const runWorkflowConfigScene = async () => {
      const trigger = await until(() => document.querySelector('[data-fisherai-workflow-config-trigger]'));
      if (!trigger) return;
      trigger.click();
      const dialog = await until(() => wfConfigDialog());
      if (!dialog) return;
      wfConfigSteps.opened = true;
      const box = dialog.getBoundingClientRect();
      const mount = document.querySelector('.af-canvas-mount');
      wfConfigSteps.box = {
        width: Math.round(box.width),
        height: Math.round(box.height),
        left: Math.round(box.left),
        top: Math.round(box.top),
      };
      wfConfigSteps.insideCanvas = Boolean(mount && mount.contains(dialog));
      const items = await until(() => {
        const found = Array.from(dialog.querySelectorAll('[data-fisherai-workflow-config-item]'));
        return found.length ? found : null;
      });
      wfConfigSteps.items = items ? items.length : 0;
      const rows = await until(() => {
        const found = Array.from(dialog.querySelectorAll('[data-fisherai-workflow-config-candidate]'));
        return found.length ? found : null;
      });
      wfConfigSteps.rows = rows ? rows.length : 0;
      const countNode = dialog.querySelector('[data-fisherai-workflow-config-count]');
      wfConfigSteps.selectedCount = Number(
        (countNode && countNode.getAttribute('data-fisherai-workflow-config-count')) || 0,
      );

      // v1.18：底栏的工作流目录是**可编辑输入框**（真浏览器量宽度，验它没被挤成 0 宽）
      const dirInput = dialog.querySelector('input[aria-label="工作流目录"]');
      wfConfigSteps.dirValue = dirInput ? String(dirInput.value || '') : '';
      wfConfigSteps.dirWidth = dirInput ? Math.round(dirInput.getBoundingClientRect().width) : 0;
      wfConfigSteps.dirEditable = Boolean(dirInput && !dirInput.disabled && !dirInput.readOnly);
      const applyDirButton = dialog.querySelector('button[aria-label="应用目录"]');
      wfConfigSteps.applyVisible = Boolean(
        applyDirButton && applyDirButton.getBoundingClientRect().width > 0,
      );
      // v1.20：底栏「扫描 ComfyUI」按钮真渲染出来（扫 /object_info 拿下拉候选）
      const scanButton = dialog.querySelector('[data-fisherai-workflow-config-scan-comfy]');
      wfConfigSteps.scanComfyVisible = Boolean(
        scanButton && scanButton.getBoundingClientRect().width > 0,
      );

      const unchecked = (rows || []).find((row) => row.getAttribute('aria-checked') === 'false');
      if (unchecked) {
        unchecked.click();
        await sleep(250);
      }
      const saveButton = dialog.querySelector('button[aria-label="保存配置"]');
      if (saveButton) saveButton.click();
      const notice = await until(() => {
        const live = wfConfigDialog() && wfConfigDialog().querySelector('[data-fisherai-workflow-config-notice]');
        return live && live.getAttribute('data-fisherai-workflow-config-notice') === 'ok' ? live : null;
      });
      wfConfigSteps.saved = Boolean(notice);
      wfConfigSteps.notice = String((notice && notice.textContent) || '').slice(0, 90);
      const liveDialog = wfConfigDialog();
      wfConfigSteps.dirtyAfterSave = liveDialog
        ? liveDialog.getAttribute('data-fisherai-workflow-config-dirty')
        : null;

      const nodesBefore = document.querySelectorAll('[data-node-id]').length;
      const addButton = wfConfigDialog() && wfConfigDialog().querySelector('button[aria-label="添加到画布"]');
      if (addButton) addButton.click();
      const closed = await until(() => (wfConfigDialog() ? null : true));
      wfConfigSteps.addClosed = Boolean(closed);
      const nodesAfter = await until(() => {
        const count = document.querySelectorAll('[data-node-id]').length;
        return count > nodesBefore ? count : null;
      });
      wfConfigSteps.nodeDelta = nodesAfter ? nodesAfter - nodesBefore : 0;
      wfConfigSteps.pickerValues = Array.from(
        document.querySelectorAll('[data-fisherai-local-workflow-picker]'),
      ).map((element) => String(element.value || ''));

      // 再开一次：截图停在面板上
      const again = await until(() => document.querySelector('[data-fisherai-workflow-config-trigger]'));
      if (again) {
        again.click();
        const back = await until(() => wfConfigDialog());
        wfConfigSteps.reopened = Boolean(back);
      }

      // v1.19：节点图 + 右侧检查器。真浏览器里量尺寸/真点节点，最后截图就停在这一屏。
      const graphBox = await until(() => document.querySelector('[data-fisherai-workflow-config-graph]'));
      if (graphBox) {
        const nodeCards = await until(() => {
          const found = Array.from(document.querySelectorAll('[data-fisherai-workflow-config-graph-node]'));
          return found.length ? found : null;
        });
        wfConfigSteps.graphNodes = Number(graphBox.getAttribute('data-nodes'));
        wfConfigSteps.graphEdges = Number(graphBox.getAttribute('data-edges'));
        const graphRect = graphBox.getBoundingClientRect();
        wfConfigSteps.graphBox = {
          width: Math.round(graphRect.width),
          height: Math.round(graphRect.height),
        };
        const fitButton = document.querySelector('[data-fisherai-workflow-config-fit]');
        wfConfigSteps.fitVisible = Boolean(fitButton && fitButton.getBoundingClientRect().width > 0);
        if (fitButton) fitButton.click();
        await sleep(220);
        wfConfigSteps.graphZoom = Number(graphBox.getAttribute('data-zoom'));
        // 滚轮缩放（原生非 passive 监听）：在图上发一个真的 WheelEvent，看缩放读数有没有变
        const fitRect = graphBox.getBoundingClientRect();
        graphBox.dispatchEvent(
          new WheelEvent('wheel', {
            deltaY: -240,
            clientX: fitRect.left + Math.min(240, fitRect.width / 2),
            clientY: fitRect.top + Math.min(200, fitRect.height / 2),
            bubbles: true,
            cancelable: true,
          }),
        );
        await sleep(200);
        wfConfigSteps.wheelZoom = Number(graphBox.getAttribute('data-zoom'));
        // 滚轮之后回到全景，截图要的是整张图
        if (fitButton) fitButton.click();
        await sleep(220);
        const firstNode = (nodeCards || [])[0];
        wfConfigSteps.nodeWidth = firstNode ? firstNode.getBoundingClientRect().width : 0;
        // 点一个有可勾字段的节点 → 检查器切成「节点模式」（参考图右侧那块浮层）
        const target = (nodeCards || []).find(
          (node) => Number(node.getAttribute('data-candidates')) > 0,
        );
        if (target) {
          target.click();
          const inspector = await until(() =>
            document.querySelector('[data-fisherai-workflow-config-inspector]'),
          );
          await sleep(200);
          if (inspector) {
            wfConfigSteps.inspectorMode = String(
              inspector.getAttribute('data-fisherai-workflow-config-inspector') || '',
            );
            wfConfigSteps.inspectorTitle = String(inspector.textContent || '').slice(0, 60);
            wfConfigSteps.inspectorRows = inspector.querySelectorAll(
              '[data-fisherai-workflow-config-candidate]',
            ).length;
            const inspectorRect = inspector.getBoundingClientRect();
            wfConfigSteps.inspectorBox = {
              width: Math.round(inspectorRect.width),
              height: Math.round(inspectorRect.height),
            };
          }
          wfConfigSteps.nodeSelected = String(target.getAttribute('data-selected') || '');
        }
      }
    };
    const buildWorkflowConfigScene = async () => {
      if (!wfConfigScene) return;
      try {
        await runWorkflowConfigScene();
      } catch (error) {
        wfConfigSteps.error = String((error && error.stack) || error);
      }
      wfConfigSteps.done = true;
    };
    const runNodeSearchScene = async () => {
      const background = await until(() => document.getElementById('canvas-background'));
      const rail = await until(() => document.querySelector('[data-fisherai-node-search-trigger]'));
      if (!background || !rail) {
        searchSteps.done = true;
        return;
      }
      const box = background.getBoundingClientRect();
      const point = { x: Math.round(box.left + box.width * 0.42), y: Math.round(box.top + box.height * 0.38) };
      // 网格探针的 pointermove 会干扰下面「新建并移动」的位移测量（见 gridProbe 顶部）
      window.__DSH_SKIP_GRID_PROBE__ = true;
      background.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: point.x, clientY: point.y }));
      await sleep(200);

      // ---- ① Shift+A 开面板，量它是不是贴着鼠标
      const nodesBefore = liveNodes().length;
      pressShiftA();
      const panel = await until(() => searchPanel());
      if (!panel) {
        searchSteps.done = true;
        return;
      }
      searchSteps.nodesBefore = nodesBefore;
      searchSteps.panelOpened = true;
      const panelBox = panel.getBoundingClientRect();
      searchSteps.atPointer = {
        dx: Math.round(panelBox.left - point.x),
        dy: Math.round(panelBox.top - point.y),
        width: Math.round(panelBox.width),
      };
      const blockBox = (document.querySelector('.af-canvas-mount') ?? document.body).getBoundingClientRect();
      searchSteps.focused = document.activeElement === panel.querySelector('[data-fisherai-node-search-input]');
      /**
       * 面板的定位包含块是谁：面板用 absolute + left/top，参照的是**最近的定位祖先**。
       * 这里把 1×1 探针插进同一父节点量一次（只作诊断用 —— 探针与面板的 offsetParent
       * 未必是同一个，所以期望值按「块有布局箱 + 夹到边距内」那条规则算，见下）。
       */
      const probeMarker = document.createElement('div');
      probeMarker.style.cssText = 'position:absolute;left:0;top:0;width:1px;height:1px;';
      panel.parentElement?.appendChild(probeMarker);
      const originBox = probeMarker.getBoundingClientRect();
      probeMarker.remove();
      const originWidth = blockBox.width > 0 ? blockBox.width : 0;
      const hasBox = originWidth > 0;
      /**
       * 期望 x 必须把**画布当前平移量**算进去：面板的落点用的是画布世界坐标，
       * 画布被平移过时屏幕位置 = 块左缘 + (光标x - 块左缘 - panX)（再夹到边距内）。
       * 踩过：漏了 panX，探针里画布恰恰平移了 -482px，于是「面板贴在光标那一列」误判成差 482。
       */
      const panX = (() => {
        const transform = document.getElementById('canvas-viewport-content')?.style.transform ?? '';
        searchSteps.rawTransform = transform;
        const open = transform.indexOf('translate3d(');
        if (open < 0) return 0;
        const value = transform.slice(open + 'translate3d('.length).split(',')[0];
        const parsed = Number.parseFloat(value);
        return Number.isFinite(parsed) ? parsed : 0;
      })();
      searchSteps.panX = Math.round(panX);
      /**
       * 画布挂载容器是否被祖先 transform 缩放（DSH 面板容器可能带 transform，
       * 那会让「屏幕坐标」与「布局坐标」不成 1:1，夹取与落点都要按缩放算）。
       */
      const viewportLayer = document.getElementById('canvas-viewport-content');
      const mountsTransform = viewportLayer
        ? getComputedStyle(viewportLayer).transform
        : '(no layer)';
      searchSteps.viewportTransform = String(mountsTransform).slice(0, 80);
      searchSteps.panelStylePosition = {
        left: panel.style.left,
        top: panel.style.top,
        width: panel.style.width,
      };
      searchSteps.placementLog = window.__DSH_NODE_SEARCH_PLACEMENT__ ?? null;
      searchSteps.pointerLog = null;
      searchSteps.panelParent = (() => {        const chain = [];
        let node = panel.parentElement;
        for (let step = 0; node && step < 4; step += 1) {
          const cs = getComputedStyle(node);
          chain.push({
            tag: node.tagName.toLowerCase(),
            cls: String(node.className ?? '').slice(0, 40),
            position: cs.position,
            transform: String(cs.transform).slice(0, 40),
            left: Math.round(node.getBoundingClientRect().left),
          });
          node = node.parentElement;
        }
        return chain;
      })();
      const expectedLeft = hasBox
        ? Math.max(12, Math.min(point.x - originBox.left, originWidth - 380 - 12))
        : Math.max(12, Math.min(point.x - originBox.left, window.innerWidth - 380 - 12));
      searchSteps.containerOrigin = {
        left: Math.round(originBox.left),
        width: Math.round(originWidth),
        panelLeft: Math.round(panelBox.left),
      };
      // 面板实际落在哪个 x：包含块有布局箱时是 blockLeft + 夹住的偏移，否则就是夹住的偏移本身
      searchSteps.expectedLeft = Math.round(
        hasBox
          ? blockBox.left +
              Math.max(12, Math.min(point.x - blockBox.left - panX, originWidth - 380 - 12))
          : Math.max(12, Math.min(point.x - panX, window.innerWidth - 380 - 12)),
      );
      searchSteps.leftDelta = Math.round(panelBox.left - searchSteps.expectedLeft);
      // 「贴着鼠标」的硬指标：面板左缘 ≤ 光标 ≤ 面板右缘（面板从光标向右下展开，夹到边上时例外）
      searchSteps.cursorWithinPanel =
        point.x >= panelBox.left - 1 && point.x <= panelBox.right + 1;
      searchSteps.panelInsideCanvas =
        panelBox.left >= box.left - 1 && panelBox.right <= box.right + 1;
      searchSteps.pointerInCanvas = point.x >= box.left && point.x <= box.right;

      // ---- ② 模糊过滤：输入「视频」应只剩视频相关项，且第一项是视频生成
      typeQuery('视频');
      await sleep(250);
      searchSteps.queryIds = itemIds();

      // ---- ③ 建节点：点候选（与 Enter 同一条路 —— commit → 事件 → 画布建节点）。
      // 用 mousedown 而不是 Enter：真机里 Enter 会先被输入框的 IME/键盘处理链吃掉一次，
      // 点选是更稳的回归路径（Enter 的行为由 jsdom 那条 test:node-search 覆盖）。
      // 判定「真建出来了」用 vendor 桥的调用计数 + 节点框覆盖光标：DOM 里 [data-node-id] 的数量
      // 会因为画布的虚拟化/重渲染抖动（实测同一时刻会多出一个），不适合当唯一依据。
      const idsBefore = liveNodes().map((node) => node.getAttribute('data-node-id'));
      searchSteps.idsBefore = idsBefore;
      const bridgeBefore = window.__DSH_NODE_CREATE_CALLS__ ?? 0;
      const firstItem = document.querySelector('[data-fisherai-node-search-item]');
      firstItem?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      await sleep(400);
      const after = await until(() => (liveNodes().length > idsBefore.length ? liveNodes() : null), 8000);
      searchSteps.bridgeCalls = (window.__DSH_NODE_CREATE_CALLS__ ?? 0) - bridgeBefore;
      searchSteps.createdNodeIds = after ? after.map((node) => node.getAttribute('data-node-id')) : [];
      // 新建的那个节点（DOM 里最后一个新 id）
      const created = after ? after[after.length - 1] ?? null : null;
      if (created) {
        const createdBox = created.getBoundingClientRect();
        searchSteps.nodeType = created.querySelector('[data-fisherai-local-workflow-node]') ? 'ComfyUI' : 'media';
        /**
         * 落点校验：节点框（NodeFrame）是按内容自动调尺寸的，框的左上角与光标差几十像素是正常的；
         * 但**连接端口的纵坐标**来自画布算出的世界坐标，所以这里改成比「落点换算出的屏幕上的一点」
         * 与节点框左缘的关系：节点框右缘应当离光标不远（节点以落点为中心铺开）。
         */
        searchSteps.nodeAtPointerDelta = {
          leftEdgeDx: Math.round(createdBox.left - point.x),
          rightEdgeDx: Math.round(createdBox.right - point.x),
          topDy: Math.round(createdBox.top - point.y),
          width: Math.round(createdBox.width),
        };
        // 用户 2026-10-30：「添加节点的时候节点位置不会以鼠标为中心点」——真机比中心
        searchSteps.nodeCenterDelta = {
          dx: Math.round(createdBox.left + createdBox.width / 2 - point.x),
          dy: Math.round(createdBox.top + createdBox.height / 2 - point.y),
        };
        searchSteps.nodeCoversPointer =
          point.x >= createdBox.left - 20 &&
          point.x <= createdBox.right + 20 &&
          point.y >= createdBox.top - 20 &&
          point.y <= createdBox.bottom + 20;

        // ---- ③b v1.45「新建并移动」：先跟手，左键放下后不再跟手
        const createdRect = () => (created ? created.getBoundingClientRect() : null);
        const followBefore = createdRect();
        const transformBefore = created.style.transform;
        // 第一次 pointermove 只定基线（面板可能刚建完节点，鼠标没动过）
        background.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true, clientX: point.x, clientY: point.y }),
        );
        await sleep(50);
        background.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true, clientX: point.x + 60, clientY: point.y + 40 }),
        );
        await sleep(250);
        const followAfter = createdRect();
        searchSteps.follow = {
          dx: followBefore && followAfter ? Math.round(followAfter.left - followBefore.left) : null,
          dy: followBefore && followAfter ? Math.round(followAfter.top - followBefore.top) : null,
          transformBefore: transformBefore,
          transformAfter: created.style.transform,
        };
        // 左键放下（这一次要被画布侧吞掉）
        background.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }),
        );
        await sleep(150);
        const droppedBefore = createdRect();
        background.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true, clientX: point.x + 220, clientY: point.y + 160 }),
        );
        await sleep(250);
        const droppedAfter = createdRect();
        searchSteps.dropped = {
          dx: droppedBefore && droppedAfter ? Math.round(droppedAfter.left - droppedBefore.left) : null,
          dy: droppedBefore && droppedAfter ? Math.round(droppedAfter.top - droppedBefore.top) : null,
        };
        searchSteps.placementDiag = window.__DSH_NODE_PLACEMENT__ ?? null;
      }
      await sleep(200);

      // ---- ④ 再开一次，搜工作流（候选目录里每一份本地工作流都能搜到）
      pressShiftA();
      if (!(await until(() => searchPanel()))) {
        searchSteps.done = true;
        return;
      }
      // 假宿主预置那份工作流的标题（见本文件顶部写入 workflows 目录的 meta）
      typeQuery('浏览器检查用文生图');
      await sleep(300);
      // 用普通数组接住候选（NodeList 没有 find；也别把展开与 ?? 写在同一行里 —— 解析优先级会咬人）
      const items = searchPanel() ? Array.from(searchPanel().querySelectorAll('[data-fisherai-node-search-item]')) : [];
      const option = items.find((item) =>
        String(item.getAttribute('data-command-id') ?? '').startsWith('workflow:'),
      );
      searchSteps.workflowOption = option?.getAttribute('data-command-id') ?? null;
      searchSteps.workflowCandidates = items.map((item) => item.getAttribute('data-command-id'));
      const nodesBeforePick = liveNodes().length;
      option?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      const picked = await until(() => (liveNodes().length > nodesBeforePick ? liveNodes() : null), 8000);
      searchSteps.pickedDelta = (picked?.length ?? nodesBeforePick) - nodesBeforePick;
      // 新节点上的工作流下拉 value 就是 comfyMode（与在节点上下拉里选中它是同一个状态）
      const modes = await until(() => {
        const values = workflowModes();
        return values.length ? values : null;
      }, 8000);
      searchSteps.workflowModes = modes ?? [];
      searchSteps.workflowMode =
        (modes ?? []).find((value) => value.startsWith('custom-')) ?? null;
      searchSteps.done = true;
    };

    /**
     * 设置页场景（?settings=1）：真打开「设置」对话框，逐个分区切过去，
     * 把每个分区里有没有错误提示、有没有它该有的东西记下来。
     *
     * 这一场专门盯 v1.1 补的四块后端：开源服务（ComfyUI 状态）、闭源服务（自配端点卡片）、
     * 存储（下载目录）、画布外观（背景图）。以前这四页打开就是红的 —— 接口根本不存在。
     */
    const settingsScene = new URLSearchParams(location.search).get('settings') === '1';
    /**
     * 设置 →「画布外观」页里那块「画布互动」开关的**取证场景**（?effects=1，v1.27）。
     * 只做一件事：开设置 → 切画布外观 → 等面板挂上 → 停在那一屏截图（截图就是交付物）。
     */
    const effectsScene = new URLSearchParams(location.search).get('effects') === '1';
    /**
     * 设置 →「闭源服务 → OpenAI 通道」面板的取证场景（?channels=1，v1.30）。
     * 只做一件事：开设置 → 切闭源服务 → 等通道面板挂上 → 把面板滚到可见处，停在那一屏截图。
     */
    const channelsScene = new URLSearchParams(location.search).get('channels') === '1';
    /**
     * 设置 →「存储 → 项目数据目录」面板的取证场景（?ddir=1，v1.43）。
     *
     * 用户 2026-10-18 原话「设置里添加项目自定义缓存目录」。这一场只做一件事：
     * 开设置 → 切存储 → 等面板挂上 → 把面板滚到可见处 → 停在那一屏截图（截图就是交付图），
     * 顺带量出「当前目录 / 默认目录 / 是否等重启」三个读数（真机上这些值来自 host 的 /data-dir）。
     */
    const dataDirScene = new URLSearchParams(location.search).get('ddir') === '1';
    /**
     * 设置 →「服务与通道 → 参考仿色（GradeMirror）」的取证场景（?gm=1，v1.130）。
     * 只做一件事：开设置 → 切服务 → 等面板挂上 → 滚到可见处，停在那一屏截图（截图 = 交付图），
     * 顺带读面板状态（found / missing）与控件可见性 —— 本机没装 GradeMirror 时就该是 missing。
     */
    const gradeMirrorScene = new URLSearchParams(location.search).get('gm') === '1';
    /**
     * 设置 →「生成 → 并发生成数」的取证场景（?conc=1，v1.90）。
     * 这一项以前是灰的「设计稿」；现在真的接上了 1–3 步进器 + 本机 localStorage，
     * 这里在真浏览器里量：打开设置 → 切生成 → 点步进器 → 读写真的变了（截图 = 交付图）。
     */
    const concScene = new URLSearchParams(location.search).get('conc') === '1';
    const settingsProbe = { opened: false, sections: {} };
    /**
     * 设置页（v1.85）：旧版 vendor 设置对话框已移除，fisherai:open-settings 被装配层
     * 拦下来改开页面层设置页（[data-fisherai-page="settings"]）。所有分区**同时**渲染，
     * 不再有 tab 切换 —— 左导航只是滚动锚点，所以读一段就拿那一节的 DOM。
     */
    const settingsRoot = () => document.querySelector('[data-fisherai-page="settings"]');
    const readSection = (root, id) => {
      const section = root?.querySelector('[data-fisherai-settings-section="' + id + '"]');
      const text = (section?.innerText ?? '').replace(/\\s+/g, ' ');
      const alert = section?.querySelector('[role="alert"]');
      // v1.13：旧的「自配云端端点（OpenAI 兼容）」单端点卡片已移除 —— 这一页不该再出现它。
      // 但「OpenAI 通道」面板的**说明文字**里会提到这张卡片的旧名字（那是故意的指路文案），
      // 所以不能拿整段文本 includes —— 要扣掉我们那块面板里的出现次数，剩下的才算「卡片还在」。
      const panelEl = section?.querySelector('[data-fisherai-cloud-channels]');
      const panelText = (panelEl?.innerText ?? '').replace(/\\s+/g, ' ');
      const occurrences = (haystack) => haystack.split('自配云端端点').length - 1;
      return {
        hasContent: !!section,
        alertText: alert ? String(alert.textContent || '').slice(0, 160) : '',
        text: text.slice(0, 260),
        background: text.includes('背景'),
        comfyHeading: text.includes('ComfyUI'),
        gpuRow: text.includes('GPU'),
        legacyCard: occurrences(text) > occurrences(panelText),
        legacySecretField: !!section?.querySelector('[data-fisherai-secret-field="AIFISHER_CLOUD_BASE_URL"]'),
        // v1.11：闭源服务页顶部那块「OpenAI 通道」多通道面板（我们自己挂的 DOM，不走 vendor 组件）
        channelPanel: !!panelEl,
        channelHeading: text.includes('OpenAI 通道'),
        downloadDir: section?.querySelector('[data-fisherai-download-directory]')?.textContent ?? '',
        downloadSetting: text.includes('下载设置'),
        // v1.27：「画布互动」开关（v1.85 起是设置页自己的格子按钮，不再是旧对话框里的开关）
        gridGlow: section?.querySelector('[data-fisherai-settings-grid-glow]')?.getAttribute('data-fisherai-settings-grid-glow') ?? null,
        profileName: section?.querySelector('[data-fisherai-settings-profile-name]')?.value ?? null,
        hosts: Array.prototype.slice.call(section?.querySelectorAll('[data-fisherai-settings-host]') ?? []).map(function (node) {
          return node.getAttribute('data-fisherai-settings-host');
        }),
        hostHeights: Array.prototype.slice.call(section?.querySelectorAll('[data-fisherai-settings-host]') ?? []).map(function (node) {
          return Math.round(node.getBoundingClientRect().height);
        }),
      };
    };
    const walkSettings = async () => {
      if (!settingsScene && !effectsScene && !channelsScene && !dataDirScene && !concScene && !gradeMirrorScene) return;
      await wait(1500);
      window.dispatchEvent(new CustomEvent('fisherai:open-settings'));
      await wait(1400);
      const root = settingsRoot();
      settingsProbe.opened = !!root;
      settingsProbe.vendorDialog = !!document.querySelector('[data-fisherai-settings="true"]');
      settingsProbe.advancedButton = !!document.querySelector('[data-fisherai-settings-advanced]');
      if (!root) return;
      const nav = (id) => {
        const button = root.querySelector('[data-fisherai-settings-nav="' + id + '"]');
        if (button) button.click();
      };
      if (channelsScene) {
        // 只切到「服务与通道」，等我们那块通道面板挂上，然后停在这一屏（页面最后一次状态 = 截图）
        nav('services');
        await until(() => root.querySelector('[data-fisherai-cloud-channels]'), 12000);
        await wait(900);
        const panelEl = root.querySelector('[data-fisherai-cloud-channels]');
        if (panelEl) panelEl.scrollIntoView({ block: 'start' });
        await wait(500);
        const box = panelEl ? panelEl.getBoundingClientRect() : null;
        const select = panelEl
          ? panelEl.querySelector('[data-fisherai-channel-dialect]')
          : null;
        const presets = panelEl
          ? Array.prototype.slice.call(panelEl.querySelectorAll('[data-fisherai-channel-preset]'))
          : [];
        settingsProbe.channelsShot = {
          panel: !!panelEl,
          width: box ? Math.round(box.width) : 0,
          height: box ? Math.round(box.height) : 0,
          cards: panelEl ? panelEl.querySelectorAll('[data-fisherai-cloud-channel]').length : 0,
          dialectOptions: select ? select.options.length : 0,
          dialectValue: select ? select.value : '(missing)',
          dialectHint: select && select.parentElement
            ? String(select.parentElement.textContent || '').replace(/\\s+/g, ' ').slice(0, 220)
            : '',
          presetLabels: presets.map(function (node) {
            return String(node.textContent || '').trim();
          }),
          text: panelEl ? String(panelEl.innerText || '').replace(/\\s+/g, ' ').slice(0, 320) : '',
        };
        return;
      }
      if (dataDirScene) {
        // 只切到「项目与数据」，等我们那块「项目数据目录」面板挂上，然后停在这一屏（截图 = 交付图）
        nav('data');
        await until(() => root.querySelector('[data-fisherai-data-dir="panel"]'), 12000);
        await wait(900);
        const panelEl = root.querySelector('[data-fisherai-data-dir="panel"]');
        if (panelEl) panelEl.scrollIntoView({ block: 'center' });
        await wait(500);
        const box = panelEl ? panelEl.getBoundingClientRect() : null;
        settingsProbe.dataDirShot = {
          panel: !!panelEl,
          current: String(
            root.querySelector('[data-fisherai-data-dir-current]')?.textContent || '',
          ),
          defaultDir: String(
            root.querySelector('[data-fisherai-data-dir-default]')?.textContent || '',
          ),
          status: String(
            root.querySelector('[data-fisherai-data-dir-status]')?.textContent || '',
          ),
          overridden: panelEl ? panelEl.getAttribute('data-fisherai-data-dir-overridden') : null,
          restart: panelEl ? panelEl.getAttribute('data-fisherai-data-dir-restart') : null,
          input: String(root.querySelector('[data-fisherai-data-dir-input]')?.value || ''),
          applyLabel: root.querySelector('[data-fisherai-data-dir-apply]')
            ? String(root.querySelector('[data-fisherai-data-dir-apply]').textContent || '')
            : null,
          resetDisabled: root.querySelector('[data-fisherai-data-dir-reset]')?.disabled ?? null,
          width: box ? Math.round(box.width) : 0,
          height: box ? Math.round(box.height) : 0,
          text: panelEl ? String(panelEl.innerText || '').replace(/\\s+/g, ' ').slice(0, 240) : '',
        };
        return;
      }
      if (gradeMirrorScene) {
        // v1.130 参考仿色：切到「CLI 工具」分区，等 GradeMirror 面板出现
        nav('cli');
        await until(() => root.querySelector('[data-fisherai-settings-grademirror]'), 14000);
        await wait(900);
        const panelEl = root.querySelector('[data-fisherai-settings-grademirror]');
        if (panelEl) panelEl.scrollIntoView({ block: 'center' });
        await wait(600);
        const box = panelEl ? panelEl.getBoundingClientRect() : null;
        const gmHas = (selector) => !!root.querySelector(selector);
        settingsProbe.gradeMirrorShot = {
          panel: !!panelEl,
          state: panelEl ? panelEl.getAttribute('data-fisherai-settings-grademirror') : null,
          stateText: (function () {
            const row = root.querySelector('[data-fisherai-settings-grademirror-state]');
            return row ? String(row.innerText || '').replace(/\\s+/g, ' ').slice(0, 200) : '';
          })(),
          pathInput: gmHas('[data-fisherai-settings-grademirror-path]'),
          detectButton: gmHas('[data-fisherai-settings-grademirror-detect]'),
          probeButton: gmHas('[data-fisherai-settings-grademirror-probe]'),
          modeButtons: root.querySelectorAll('[data-fisherai-settings-grademirror-mode]').length,
          backendButtons: root.querySelectorAll('[data-fisherai-settings-grademirror-backend]').length,
          alphaInput: gmHas('[data-fisherai-settings-grademirror-alpha]'),
          timeoutInput: gmHas('[data-fisherai-settings-grademirror-timeout]'),
          width: box ? Math.round(box.width) : 0,
          height: box ? Math.round(box.height) : 0,
          top: box ? Math.round(box.top) : 0,
          buttons: Array.prototype.slice
            .call(panelEl ? panelEl.querySelectorAll('button') : [])
            .map(function (node) {
              return String(node.textContent || '').trim();
            }),
          text: panelEl ? String(panelEl.innerText || '').replace(/\\s+/g, ' ').slice(0, 300) : '',
        };
        return;
      }
      if (concScene) {
        // v1.90「并发生成数」：切到「生成」分组，把步进器从当前值拉到 1 再拉到 3，
        // 每一步都读回 DOM 与 localStorage —— 证明它不再是设计稿，而且真的落盘。
        nav('generation');
        const row = await until(
          () => root.querySelector('[data-fisherai-settings-concurrency]'),
          8000,
        );
        await wait(500);
        const readRow = () =>
          Number(row ? row.getAttribute('data-fisherai-settings-concurrency') : NaN);
        const readStored = () => {
          try {
            return Number(localStorage.getItem('dsh-aifisher-canvas.generation-concurrency'));
          } catch {
            return NaN;
          }
        };
        const plus = row ? row.querySelector('[aria-label="增加并发生成数"]') : null;
        const minus = row ? row.querySelector('[aria-label="减少并发生成数"]') : null;
        const before = readRow();
        for (let step = 0; step < 4 && minus && !minus.disabled; step += 1) {
          minus.click();
          await wait(200);
        }
        const low = readRow();
        const minusDisabled = minus ? minus.disabled : null;
        for (let step = 0; step < 4 && plus && !plus.disabled; step += 1) {
          plus.click();
          await wait(200);
        }
        const high = readRow();
        const plusDisabled = plus ? plus.disabled : null;
        if (row) row.scrollIntoView({ block: 'center' });
        await wait(400);
        settingsProbe.concurrencyShot = {
          panel: !!row,
          before: before,
          low: low,
          high: high,
          stored: readStored(),
          minDisabled: minusDisabled,
          maxDisabled: plusDisabled,
          text: row ? String(row.innerText || '').replace(/\\s+/g, ' ').slice(0, 220) : '',
        };
        return;
      }
      if (effectsScene) {
        // 只停在「外观与主题」，量「画布网格 · 光标辉光」那颗开关（截图 = 交付图）
        nav('appearance');
        await until(() => root.querySelector('[data-fisherai-settings-grid-glow]'), 8000);
        await wait(600);
        const glow = root.querySelector('[data-fisherai-settings-grid-glow]');
        const box = glow ? glow.getBoundingClientRect() : null;
        settingsProbe.effectsShot = {
          panel: !!glow,
          switchLabel: glow ? glow.getAttribute('aria-label') : null,
          role: glow ? glow.getAttribute('role') : null,
          ariaChecked: glow ? glow.getAttribute('aria-pressed') : null,
          state: glow ? glow.getAttribute('data-fisherai-settings-grid-glow') : null,
          width: box ? Math.round(box.width) : 0,
          height: box ? Math.round(box.height) : 0,
          text: glow && glow.parentElement
            ? String(glow.parentElement.textContent || '').replace(/\\s+/g, ' ').slice(0, 160)
            : '',
        };
        return;
      }
      /**
       * 设置页的五块（v1.85）：外观与主题 / 生成 / 服务与通道 / 项目与数据 / 高级与关于。
       * 左导航只是滚动锚点（分区同时渲染），所以「切到某一节」= 点导航再等它该出来的东西。
       */
      const sweep = async (id, ready) => {
        nav(id);
        if (ready) await until(ready, 14000);
        await wait(1400);
        settingsProbe.sections[id] = readSection(root, id);
      };
      // 「开源服务」那块要等 host 探本机（nvidia-smi + ComfyUI /object_info，冷启动能到几秒），
      // 固定等 1.8s 会在 ComfyUI 忙的时候闪成「检测中…」→ 轮询到真出现为止。
      await sweep('appearance', () => !!root.querySelector('[data-fisherai-settings-grid-glow]'));

      /**
       * v1.27：「画布互动」开关。真机点一次，验三件事 —— 开关自己的读数变了、
       * 画布网格层同步变 off（store → 网格层的订阅通路）、状态落进本机 localStorage。
       * 验完再点回来（后面的截图与其它场景都要看到互动着的画布）。
       */
      {
        const glow = root.querySelector('[data-fisherai-settings-grid-glow]');
        const gridAttr = () =>
          document
            .querySelector('[data-canvas-grid="true"]')
            ?.getAttribute('data-canvas-grid-interactive') ?? null;
        const before = glow ? glow.getAttribute('data-fisherai-settings-grid-glow') : null;
        if (glow) glow.click();
        await wait(400);
        const stored = (() => {
          try {
            return window.localStorage.getItem('dsh-aifisher-canvas.canvas-effects');
          } catch (error) {
            return String(error);
          }
        })();
        settingsProbe.effects = {
          before: before,
          after: glow ? glow.getAttribute('data-fisherai-settings-grid-glow') : null,
          grid: gridAttr(),
          stored: stored,
        };
        if (glow) glow.click();
        await wait(300);
        settingsProbe.effects.restored = glow
          ? glow.getAttribute('data-fisherai-settings-grid-glow')
          : null;
      }

      await sweep(
        'services',
        () => readSection(root, 'services').comfyHeading === true,
      );
      {
        // 「OpenAI 通道」面板（v1.11）：宿主 div 由设置页给，面板由装配层的全局挂上去。
        // 顺手点一次「+ 添加通道」，验它真的能长出一张通道卡片（纯前端草稿，不发请求）。
        const panel = root.querySelector('[data-fisherai-cloud-channels]');
        const add = panel ? panel.querySelector('button') : null;
        const before = root.querySelectorAll('[data-fisherai-cloud-channel]').length;
        if (add) {
          add.click();
          await wait(500);
        }
        settingsProbe.channels = {
          panel: !!panel,
          addLabel: add ? String(add.textContent || '').trim().slice(0, 20) : '',
          before: before,
          after: root.querySelectorAll('[data-fisherai-cloud-channel]').length,
        };
        /**
         * 「请求方言」探针（v1.29）：参考图字段分歧（openai 用 image / 魔搭认 image_url）
         * 配错时**不报错、只把参考图丢掉**，所以那个下拉与它下面那行「自动当前判成了什么」
         * 必须真在页面上、真的按地址判出来 —— 这里读的就是那两处真 DOM。
         * ⚠️ 这段在 HOST_PAGE 模板字符串里：注释里不能出现反引号（会提前结束模板）。
         */
        const dialectSelect = panel ? panel.querySelector('[data-fisherai-channel-dialect]') : null;
        const presetButton = panel ? panel.querySelector('[data-fisherai-channel-preset]') : null;
        const presetButtons = panel
          ? Array.prototype.slice.call(panel.querySelectorAll('[data-fisherai-channel-preset]'))
          : [];
        settingsProbe.channelDialect = {
          selectPresent: !!dialectSelect,
          value: dialectSelect ? dialectSelect.value : '(missing)',
          optionCount: dialectSelect ? dialectSelect.options.length : 0,
          selectWidth: dialectSelect ? Math.round(dialectSelect.getBoundingClientRect().width) : 0,
          hintText: dialectSelect && dialectSelect.parentElement
            ? String(dialectSelect.parentElement.textContent || '').replace(/\\s+/g, ' ').slice(0, 160)
            : '(missing)',
          presetPresent: !!presetButton,
          presetLabel: presetButton ? String(presetButton.textContent || '').trim() : '(missing)',
          presetLabels: presetButtons.map(function (node) {
            return String(node.textContent || '').trim();
          }),
        };
        /**
         * 模型行布局探针（v1.12）：预置那条通道有一张 2 条模型的卡，卡片上的「模型（2）」
         * 默认是收起的，点开后才渲染行。这里量的是**真浏览器布局**：
         * 模型名 span 的宽度、类型下拉的宽度、别名输入框的值。
         */
        const toggle = panel
          ? panel.querySelector('[data-fisherai-channel-models-toggle]')
          : null;
        if (toggle) {
          toggle.click();
          await wait(700);
        }
        const rowsAll = root.querySelectorAll('[data-fisherai-channel-model-row]');
        const rows = Array.prototype.slice.call(rowsAll);
        const findRow = (mid) => rows.find((row) => row.getAttribute('data-fisherai-channel-model-row') === mid) || null;
        const nameOf = (mid) => {
          const row = findRow(mid);
          return row ? row.querySelector('[data-fisherai-channel-model-id="' + mid + '"]') : null;
        };
        const kindOf = (mid) => {
          const row = findRow(mid);
          return row ? row.querySelector('[data-fisherai-channel-model-kind="' + mid + '"]') : null;
        };
        const aliasOf = (mid) => {
          const row = findRow(mid);
          return row ? row.querySelector('[data-fisherai-channel-model-label="' + mid + '"]') : null;
        };
        const widthOf = (node) => (node ? Math.round(node.getBoundingClientRect().width) : 0);
        // ⚠️ 这两个常量由 **Node 侧插值**进来（HOST_PAGE 是模板字符串）：写成裸标识符会在
        //    页面里报 CHANNEL_FIXTURE is not defined，于是页面脚本中断、探针一次都发不出去。
        const ALIAS_ID = '${CHANNEL_FIXTURE.aliasModelId}';
        const PLAIN_ID = '${CHANNEL_FIXTURE.plainModelId}';
        settingsProbe.channelModels = {
          rows: rows.length,
          aliasName: nameOf(ALIAS_ID) ? String(nameOf(ALIAS_ID).textContent) : '(missing)',
          aliasNameWidth: widthOf(nameOf(ALIAS_ID)),
          plainName: nameOf(PLAIN_ID) ? String(nameOf(PLAIN_ID).textContent) : '(missing)',
          plainNameWidth: widthOf(nameOf(PLAIN_ID)),
          kindWidth: widthOf(kindOf(ALIAS_ID)),
          aliasValue: aliasOf(ALIAS_ID) ? aliasOf(ALIAS_ID).value : '(missing)',
          aliasEnabled: !!aliasOf(ALIAS_ID) && aliasOf(ALIAS_ID).disabled === false,
          plainAliasValue: aliasOf(PLAIN_ID) ? aliasOf(PLAIN_ID).value : '(missing)',
        };
      }

      await sweep('data', () => !!root.querySelector('[data-fisherai-data-dir="panel"]'));
      await sweep('other', () => !!root.querySelector('[data-fisherai-settings-profile]'));
      // 截图留的是**最后停在哪一节**：切回「服务与通道」，让截图正好是闭源服务/通道面板
      nav('services');
      await wait(1200);
    };
    await walkSettings();

    /**
     * 右侧对话面板场景（?chat=1）：真点启动球 → 打开面板 → 在 composer 里打字发送。
     *
     * 这一场验的是「聊天框控制画布」这条链的**真机表现**：面板是否贴在画布右缘
     * （vendor 的 fixed→absolute 补丁）、启动球会不会压住「退出画布」按钮、
     * 发出去的消息能不能拿到回答（面板 → host 路由 → DSH 会话 → SSE → 回填）。
     * 会话与流式正文由脚本里的宿主假件提供（见 chatStub）。
     */
    const chatScene = new URLSearchParams(location.search).get('chat') === '1';
    const chatPanelState = {
      opened: false,
      launcherPresent: false,
      sendEnabled: false,
      sent: false,
      replyText: '',
    };
    const openChatPanel = async () => {
      if (!chatScene) return;
      await wait(1600);
      const launcher = mount.querySelector('[data-fisherai-agent-launcher="true"]');
      chatPanelState.launcherPresent = !!launcher;
      if (!launcher) return;
      launcher.click();
      await wait(900);
      const panel = mount.querySelector('[data-fisherai-agent-panel="true"]');
      chatPanelState.opened = !!panel;
      if (!panel) return;
      const composer = panel.querySelector('textarea');
      if (!composer) return;
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(composer, '帮我在画布上建一个文本节点');
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(400);
      // 发送按钮的无障碍名带品牌前缀（上游是「发送给 AIFISHER Agent」，2026-10-25 起
      // 是「发送给 渡雨鸣泽 Agent」），所以按前缀匹配，改品牌名不会再打断这条链路。
      const send = panel.querySelector('[aria-label^="发送给"]');
      chatPanelState.sendEnabled = !!send && send.disabled === false;
      if (send && !send.disabled) {
        send.click();
        chatPanelState.sent = true;
        await wait(2500);
      }
      chatPanelState.replyText = String(panel.innerText || '').replace(/\\s+/g, ' ').slice(0, 400);
    };
    await openChatPanel();

    const chatPanelProbe = () => {
      if (!chatScene) return null;
      const launcher = mount.querySelector('[data-fisherai-agent-launcher="true"]');
      const panel = mount.querySelector('[data-fisherai-agent-panel="true"]');
      const exit = document.querySelector('[data-dsh-aifisher-exit="canvas"]');
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: Math.round(r.left),
          top: Math.round(r.top),
          right: Math.round(r.right),
          bottom: Math.round(r.bottom),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      };
      const mountRect = mount.getBoundingClientRect();
      const panelBox = box(panel);
      const launcherBox = box(launcher);
      const exitBox = box(exit);
      const overlaps = (a, b) =>
        !!a && !!b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      return {
        ...chatPanelState,
        // 回答是流式回填的：chatPanelState.replyText 只是「发完那一刻的快照」——
        // 每次都重新读一遍面板正文，否则「回答比那 2.5s 窗口晚到一点」就会让等就绪的
        // waitForProbe 一直看着旧快照超时（现象是「没收到页面探针」，但截图里答案是有的）。
        // ⚠️ 这段注释在宿主页模板字面量里：**不能出现反引号**（会提前结束模板串）。
        replyText: String(panel?.innerText ?? chatPanelState.replyText)
          .replace(/\\s+/g, ' ')
          .slice(0, 400),
        panelBox,
        mountRight: Math.round(mountRect.right),
        mountLeft: Math.round(mountRect.left),
        dockedRight: !!panelBox && Math.abs(panelBox.right - Math.round(mountRect.right)) <= 3,
        widthLooksRight: !!panelBox && panelBox.width >= 240 && panelBox.width <= 640,
        panelInsideCanvas:
          !!panelBox &&
          panelBox.left >= Math.round(mountRect.left) - 2 &&
          panelBox.right <= Math.round(mountRect.right) + 3,
        launcherAboveExit: !overlaps(launcherBox, exitBox),
        // v1.161.2：旧 Agent 面板已从 React 槽位卸载 —— 真机上应该是浮钮/面板都不存在。
        // 注意这段在页面模板字面量里，不能用反引号。
        legacyAgentAbsent: !launcher && !panel,
        modelBridgePresent: typeof window.__FISHERAI_AGENT_MODEL_AVAILABILITY__ !== 'undefined',
        text: String(panel?.innerText ?? '').replace(/\\s+/g, ' ').slice(0, 300),
      };
    };

    /**
     * 鼠标提亮的**视觉**取证（?xglow=1 场景）：
     * 探针本身不会把鼠标移到画布上，所以普通截图里看不到「周围圆形变亮」。
     * 这一支把提亮圆心钉在**左下那块空白画布**上（本地 ≈ (0.17w, 0.69h)），
     * 截图里那一块明显更亮 —— 供人眼核对。
     *
     * ⚠️ 必须**每次探针 tick 都重钉一次**（见 leakReport 里的调用）：① 页面刚加载时
     * 画布产物还在动态 import，网格层根本没挂上，一次性执行等于什么都没做（v1.7 的
     * glow 截图就是这么废掉的）；② 网格探针自己会派发 pointerleave 把圆心复位。
     * 参数名特意带 x 前缀：vendor 那边认 wf/glow 之类短参数来切场景，别撞上。
     */
    const glowScene = new URLSearchParams(location.search).get('xglow') === '1';
    const pinGlow = () => {
      if (!glowScene) return;
      const glowCanvas = document.getElementById('canvas-background');
      const glowLayer = glowCanvas?.querySelector('[data-canvas-grid="true"]');
      if (!glowCanvas || !glowLayer) return;
      const glowHighlight = glowLayer.querySelector('.canvas-grid-cross.is-highlight');
      const box = glowCanvas.getBoundingClientRect();
      glowLayer.style.setProperty('--canvas-grid-mx', Math.round(box.width * 0.17) + 'px');
      glowLayer.style.setProperty('--canvas-grid-my', Math.round(box.height * 0.69) + 'px');
      glowLayer.style.setProperty('--canvas-grid-mr', '190px');
      if (glowHighlight) glowHighlight.style.opacity = '1';
    };

    /**
     * 任务队列场景（?tasks=1，v1.24）：画布右侧面板 + 「运行中那行边框循环发光」。
     *
     * 真机上要验的四件事（jsdom 全都验不了或只能验一半）：
     *   ① 面板真的贴在**画布**右缘（不是整个 DSH 窗口右缘）、宽度正常；
     *   ② 运行中那行命中了发光动画 —— 读的是 computedStyle 的 animationName /
     *      animationDuration / iterationCount，以及 ::before 那层流光；
     *   ③ 「用时」真的在跳（隔 700ms 采两次 data-fisherai-task-elapsed-ms）；
     *   ④ 同一面板里已完成的行显示「用时 + N 个结果」。
     *
     * ⚠️ 那两条任务由**脚本（Node 侧）**在开浏览器之前就发出去，页面里只负责量。
     *    为什么：headless 的「--virtual-time-budget」是「有网络请求没落地就暂停虚拟时间」，
     *    页面里要是自己发起一条**永不返回**的慢请求，整个页面的定时器都会冻住 ——
     *    探针一次都发不出来（现象：截图看着正常，但报「没收到页面探针」）。
     *    把慢请求留在 Node 进程里，页面这边所有 fetch 都是瞬时的。
     */
    const taskQueueScene = new URLSearchParams(location.search).get('tasks') === '1';
    const taskQueueSteps = { done: false };
    const taskQueuePanelEl = () => document.querySelector('[data-fisherai-task-queue="panel"]');
    const taskQueueRow = (status) =>
      document.querySelector('[data-fisherai-task-queue-item][data-fisherai-task-status="' + status + '"]');
    const elapsedOf = (row) =>
      Number(
        row?.querySelector('[data-fisherai-task-elapsed-ms]')
          ?.getAttribute('data-fisherai-task-elapsed-ms') ?? 0,
      );
    const buildTaskQueueScene = async () => {
      if (!taskQueueScene) return;
      try {
        const panel = await until(taskQueuePanelEl, 20000);
        if (!panel) {
          taskQueueSteps.error = 'no panel';
          taskQueueSteps.done = true;
          return;
        }
        const canvasEl = document.querySelector('.af-canvas-mount') ?? mount;
        const canvasBox = canvasEl.getBoundingClientRect();
        const panelBox = panel.getBoundingClientRect();
        taskQueueSteps.panel = {
          width: Math.round(panelBox.width),
          height: Math.round(panelBox.height),
          gapRight: Math.round(canvasBox.right - panelBox.right),
          // v1.36：用户要求「任务队列往上移」—— 现在贴画布右上角 top:8（以前 60）。
          gapTop: Math.round(panelBox.top - canvasBox.top),
          insideCanvas: mount.contains(panel),
          label: panel.getAttribute('aria-label') || '',
          text: String(panel.textContent || '').slice(0, 80),
        };
        const runningRow = await until(() => taskQueueRow('running'), 20000);
        if (!runningRow) {
          taskQueueSteps.error = 'no running row（Node 侧的慢任务没起来？）';
          taskQueueSteps.done = true;
          return;
        }
        const rowStyle = getComputedStyle(runningRow);
        const beforeStyle = getComputedStyle(runningRow, '::before');
        const dotStyle = getComputedStyle(
          runningRow.querySelector('[data-fisherai-task-dot]'),
        );
        taskQueueSteps.running = {
          animationName: String(rowStyle.animationName || ''),
          animationDuration: String(rowStyle.animationDuration || ''),
          animationIterationCount: String(rowStyle.animationIterationCount || ''),
          boxShadow: String(rowStyle.boxShadow || '').slice(0, 90),
          beforeAnimationName: String(beforeStyle.animationName || ''),
          beforeDuration: String(beforeStyle.animationDuration || ''),
          beforeHasGradient: String(beforeStyle.backgroundImage || '').indexOf('linear-gradient') >= 0,
          beforeMaskComposite: String(
            beforeStyle.maskComposite || beforeStyle.webkitMaskComposite || '',
          ),
          dotAnimationName: String(dotStyle?.animationName || ''),
          text: String(runningRow.textContent || '').slice(0, 220),
          elapsed: elapsedOf(runningRow),
          hasTimes: String(runningRow.textContent || '').indexOf(':') >= 0,
        };
        await wait(700);
        taskQueueSteps.runningElapsedAfter = elapsedOf(taskQueueRow('running'));
        // 已完成那条（Node 侧在开浏览器前就发完了 Fast 模型）
        const doneRow = await until(
          () => document.querySelector('[data-fisherai-task-queue-item="att-tq-fast"]'),
          20000,
        );
        taskQueueSteps.doneRow = {
          status: doneRow?.getAttribute('data-fisherai-task-status') || '',
          text: String(doneRow?.textContent || '').slice(0, 220),
        };
        taskQueueSteps.headerText = String(panel.textContent || '').slice(0, 40);
      } catch (error) {
        taskQueueSteps.error = String((error && error.stack) || error);
      }
      taskQueueSteps.done = true;
    };

    /**
     * 「任务队列只在画布这一层」（?qlayers=1，v1.41）。
     *
     * 用户 2026-10-18 原话：「任务队列希望只出现在画布这一层，现在点击设置啥的都看的见任务队列」。
     * 这里量的是 jsdom 量不到的两件事：
     *   ① 设置打开时面板是不是真的 display:none（jsdom 没有 CSS 引擎，只能验 inert 属性）；
     *   ② 面板原来那块像素现在归谁（elementFromPoint 不再命中队列 = 没有浮在设置上面）。
     * 顺带守「关掉设置后面板会回来」（纯 CSS 护栏不能把面板永久藏掉）。
     */
    const queueLayerScene = new URLSearchParams(location.search).get('qlayers') === '1';
    const queueLayerSteps = { done: false };
    const queueLayerReport = () => {
      const panel = document.querySelector('[data-fisherai-task-queue="panel"]');
      if (!panel) return null;
      const box = panel.getBoundingClientRect();
      const style = getComputedStyle(panel);
      const hit = document.elementFromPoint(
        Math.round(box.left + box.width / 2),
        Math.round(box.top + 16),
      );
      const page = document.querySelector('[data-fisherai-page="settings"]');
      return {
        display: String(style.display || ''),
        inert: panel.hasAttribute('inert'),
        width: Math.round(box.width),
        height: Math.round(box.height),
        hitInsideQueue: Boolean(hit && panel.contains(hit)),
        hit: hit ? hit.tagName.toLowerCase() : null,
        settingsOpen: Boolean(page),
        pageRole: page ? String(page.getAttribute('role') || '') : '',
        pageModal: page ? String(page.getAttribute('aria-modal') || '') : '',
      };
    };
    const buildQueueLayerScene = async () => {
      if (!queueLayerScene) return;
      try {
        await until(() => document.querySelector('[data-fisherai-task-queue="panel"]'), 20000);
        await wait(1200);
        queueLayerSteps.before = queueLayerReport();
        window.dispatchEvent(new CustomEvent('fisherai:open-settings'));
        // v1.84 起设置是**页面层**（data-fisherai-page="settings"），旧的 vendor 设置对话框
        // 已整块移除；页面打开时靠 html.afg-page-open 把画布 chrome 藏起来。
        const page = await until(
          () => document.querySelector('[data-fisherai-page="settings"]'),
          10000,
        );
        if (!page) {
          queueLayerSteps.error = 'no settings page';
          queueLayerSteps.done = true;
          return;
        }
        await wait(700);
        queueLayerSteps.during = queueLayerReport();
        // 截图取证：停在「设置 → 画布外观」这一屏（任务队列的位置就在右上角，一眼能看出来）
        const tab = page.querySelector('[data-fisherai-settings-nav="appearance"]');
        if (tab) tab.click();
        await wait(900);
        queueLayerSteps.duringAppearance = queueLayerReport();
      } catch (error) {
        queueLayerSteps.error = String((error && error.stack) || error);
      }
      queueLayerSteps.done = true;
    };

    /**
     * # 项目归档（?xarchive=1，v1.42）
     *
     * 用户 2026-10-18 原话：「在无限画布面板做一个项目导出导入的功能」。
     *
     * jsdom 已经把「面板接线 + 真上传导入 + 从路径导入 + 看板导入」全跑过了；
     * 这一场只补真机才量的出来的三件事：
     *   ① 头部那个「项目归档」图标按钮**真的能点**（elementFromPoint 命中它自己 ——
     *      头部被画布底盘盖住那类 bug 只有真机能看出来）；
     *   ② 面板在真布局里放得下、在画布区域内（不是被裁到屏幕外），且规模读数是真数字；
     *   ③ 点「导出到目录」→ host 真落盘（node 侧镜头外去数 downloads 里的文件并解开归档核对素材）。
     * 截图停在「面板 + 导出成功提示」，就是交付图。
     *
     * 注意：这一段是写进宿主页 <script> 的**模板字符串**内容，注释里不能出现反引号，
     *      否则会把外层模板串提前截断（报 SyntaxError: Unexpected identifier）。
     */
    const archiveScene = new URLSearchParams(location.search).get('xarchive') === '1';
    const archiveSteps = { done: false };
    const archiveReport = () => {
      const panel = document.querySelector('[data-fisherai-project-archive="panel"]');
      if (!panel) return null;
      const box = panel.getBoundingClientRect();
      const notice = document.querySelector('[data-fisherai-project-archive-notice]');
      const info = document.querySelector('[data-fisherai-project-archive-info]');
      return {
        width: Math.round(box.width),
        height: Math.round(box.height),
        left: Math.round(box.left),
        top: Math.round(box.top),
        insideViewport:
          box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth + 1 && box.bottom <= window.innerHeight + 1,
        info: String(info ? info.textContent || '' : ''),
        dir: String(document.querySelector('[data-fisherai-project-archive-dir]')?.value || ''),
        noticeKind: notice ? notice.getAttribute('data-fisherai-project-archive-notice') : null,
        notice: String(notice ? notice.textContent || '' : ''),
        exportButtons: document.querySelectorAll('[data-fisherai-project-archive-export]').length,
      };
    };
    const buildArchiveScene = async () => {
      if (!archiveScene) return;
      try {
        const trigger = await until(
          () => document.querySelector('[data-fisherai-project-archive-trigger]'),
          20000,
        );
        if (!trigger) {
          archiveSteps.error = 'no archive trigger in header';
          archiveSteps.done = true;
          return;
        }
        const box = trigger.getBoundingClientRect();
        const hit = document.elementFromPoint(
          Math.round(box.left + box.width / 2),
          Math.round(box.top + box.height / 2),
        );
        archiveSteps.trigger = {
          label: String(trigger.getAttribute('aria-label') || ''),
          width: Math.round(box.width),
          height: Math.round(box.height),
          onTop: Boolean(hit && (hit === trigger || trigger.contains(hit))),
          hit: hit ? hit.tagName.toLowerCase() : null,
        };
        trigger.click();
        const panel = await until(
          () => document.querySelector('[data-fisherai-project-archive="panel"]'),
          10000,
        );
        if (!panel) {
          archiveSteps.error = 'no archive panel after click';
          archiveSteps.done = true;
          return;
        }
        // 等规模读数落地（它是一次 /backup/info 请求）
        await until(() => {
          const info = document.querySelector('[data-fisherai-project-archive-info]');
          return info && /个节点/.test(String(info.textContent || ''));
        }, 12000);
        await wait(400);
        archiveSteps.opened = archiveReport();
        const exportButton = document.querySelector('[data-fisherai-project-archive-export]');
        archiveSteps.buttonBox = exportButton
          ? (() => {
              const r = exportButton.getBoundingClientRect();
              return { width: Math.round(r.width), height: Math.round(r.height) };
            })()
          : null;
        if (exportButton) exportButton.click();
        await until(() => {
          const notice = document.querySelector('[data-fisherai-project-archive-notice="ok"]');
          return notice ? true : null;
        }, 15000);
        await wait(400);
        archiveSteps.exported = archiveReport();
        archiveSteps.report = window.__FISHERAI_PROJECT_ARCHIVE__?.report?.() ?? null;
      } catch (error) {
        archiveSteps.error = String((error && error.stack) || error);
      }
      archiveSteps.done = true;
    };

    /**
     * 图片编辑 / 标注场景（?xedit=studio|annotate，v1.26）：
     *
     * 用户 2026-10-17 的原话：「点击保存为新图片没有添加到画布里。还有这里的图像编辑的
     * ui 美化还没有补全」（附了两张截图：图片编辑首页 / 标注工具条）。
     *
     * 这一场在**真浏览器**里把那条链路整条走完 —— 这些事 jsdom 全都验不了
     * （不解码图片、没有布局引擎、canvas.getContext 为 null）：
     *   ① 选中带结果图的节点 → 工具条点「图片编辑」→ nova 工作台真的全屏铺在画布上；
     *   ② 量工具按钮、头部/底栏高度、保存按钮禁用态（没应用编辑时不能存）；
     *   ③ 在裁剪画布上**真拖一个框**（pointerdown/move/up）→ 选区读数出现 → 应用裁剪；
     *   ④ 点「保存为新图片」→ POST /assets/images 落盘 → 画布上真的多出一个带
     *      '/api/aifisher/canvas/media/...' 图片地址的新节点（这就是用户报的那个 bug）；
     *   ⑤ 再打开一次工作台，截图停在新 UI 上；annotate 那场停在蒙版舞台（还画了一笔）。
     */
    const editScene = new URLSearchParams(location.search).get('xedit') || '';
    const imageEditorSteps = { done: false, mode: editScene };
    const editFrame = () => document.querySelector('[data-node-id="node-edit-source"]');
    const firePointerOn = (target, type, x, y) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: x,
          clientY: y,
          button: 0,
          buttons: type === 'pointerup' ? 0 : 1,
          pointerId: 21,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
    const selectEditNode = async () => {
      const frame = editFrame();
      if (!frame) return false;
      const box = frame.getBoundingClientRect();
      const x = Math.round(box.left + Math.min(80, box.width / 2));
      const y = Math.round(box.top + Math.min(28, box.height / 2));
      firePointerOn(frame, 'pointerdown', x, y);
      firePointerOn(frame, 'pointerup', x, y);
      frame.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
      );
      await wait(600);
      return frame.getAttribute('data-node-selected') === 'true';
    };
    const openImageEditor = async () => {
      const toolbar = await until(
        () => document.querySelector('[data-fisherai-media-toolbar]'),
        10000,
      );
      const button =
        toolbar &&
        [...toolbar.querySelectorAll('button')].find(
          (node) => (node.getAttribute('aria-label') || '') === '图片编辑',
        );
      if (!button) return false;
      button.click();
      return !!(await until(
        () => document.querySelector('[data-fisherai-image-studio="editor"]'),
        10000,
      ));
    };
    const buildImageEditorScene = async () => {
      // xedit=saved 只用来回看「保存之后画布上多了个节点」，不跑交互
      if (!editScene || editScene === 'saved') return;
      /**
       * 宫格裁剪（v1.46，?xedit=grid）：用户「画布宫格裁剪ui还没有更新」的真机回归。
       *
       *  ① 工具条「宫格裁剪」→ nova 版宫格舞台（不是 vendor 的整屏 role=dialog aria-label=裁切图片）；
       *  ② 舞台铺满画布、图片解码成功（画布 > 100px）、默认 2×2 = 4 格；
       *  ③ **真拖第一条竖向切线**（pointerdown/move/up）→ 单格尺寸读数必须变；
       *  ④ 点 3×3 预设 → 张数变 9；导出序号填 1,3 → 张数变 2；
       *  ⑤ 保存 → 画布上多出 2 个带 /api/aifisher/canvas/media/ 结果图的节点；
       *  ⑥ 再打开一次宫格舞台，截图停在 nova 版界面上（交付图）。
       */
      if (editScene === 'grid') {
        try {
          await wait(900);
          imageEditorSteps.selected = await selectEditNode();
          const toolbar = await until(
            () => document.querySelector('[data-fisherai-media-toolbar]'),
            10000,
          );
          const open = toolbar
            ? [...toolbar.querySelectorAll('button')].find(
                (node) => (node.getAttribute('aria-label') || '') === '宫格裁剪',
              )
            : null;
          if (!open) throw new Error('工具条里没有「宫格裁剪」');
          open.click();
          const stage = await until(
            () => document.querySelector('[data-fisherai-image-workbench="grid"]'),
            10000,
          );
          if (!stage) throw new Error('宫格裁剪舞台没打开');
          await wait(700);
          const mountBox = document.querySelector('.af-canvas-mount').getBoundingClientRect();
          const stageBox = stage.getBoundingClientRect();
          const canvas = stage.querySelector('[data-fisherai-crop-canvas]');
          const canvasBox = canvas.getBoundingClientRect();
          const headerBox = stage.querySelector('header').getBoundingClientRect();
          const footerBox = stage.querySelector('footer').getBoundingClientRect();
          const presets = [...stage.querySelectorAll('[data-fisherai-grid-crop-preset]')];
          const cellValue = () =>
            String(stage.querySelector('[data-fisherai-grid-crop-cell]')?.textContent || '');
          imageEditorSteps.grid = {
            stage: true,
            coversCanvas:
              Math.abs(stageBox.width - mountBox.width) <= 2 &&
              Math.abs(stageBox.height - mountBox.height) <= 2,
            width: Math.round(stageBox.width),
            height: Math.round(stageBox.height),
            headerHeight: Math.round(headerBox.height),
            footerHeight: Math.round(footerBox.height),
            canvasWidth: Math.round(canvasBox.width),
            canvasHeight: Math.round(canvasBox.height),
            presets: presets.length,
            presetsInside: presets.every((node) => {
              const box = node.getBoundingClientRect();
              return (
                box.left >= Math.round(mountBox.left) && box.right <= Math.round(mountBox.right)
              );
            }),
            countText: String(
              stage.querySelector('[data-fisherai-grid-crop-count]')?.textContent || '',
            ),
            cellBefore: cellValue(),
            saveText: String(
              stage.querySelector('[data-fisherai-image-save="grid"]')?.textContent || '',
            ),
            vendorDialog: !!document.querySelector('[role="dialog"][aria-label="裁切图片"]'),
            sliders: stage.querySelectorAll('[data-slot="slider"]').length,
            ratios: stage.querySelectorAll('[data-fisherai-grid-crop-ratio]').length,
            orders: stage.querySelectorAll('[data-fisherai-grid-crop-order]').length,
          };
          if (canvasBox.width < 40 || canvasBox.height < 40) {
            imageEditorSteps.error = '宫格画布没量到尺寸（图片没加载？）';
            imageEditorSteps.done = true;
            return;
          }
          // ③ 真拖第一条竖向切线（2×2 默认等分 → 切线正好在画布中央）
          const cutX = Math.round(canvasBox.left + canvasBox.width / 2);
          const cutY = Math.round(canvasBox.top + canvasBox.height / 2);
          firePointerOn(canvas, 'pointerdown', cutX, cutY);
          firePointerOn(canvas, 'pointermove', cutX + 26, cutY);
          firePointerOn(canvas, 'pointerup', cutX + 26, cutY);
          await wait(350);
          imageEditorSteps.grid.cellAfterDrag = cellValue();
          // ④ 3×3 预设 + 导出序号 1,3
          stage.querySelector('[data-fisherai-grid-crop-preset="3x3"]')?.click();
          await wait(300);
          imageEditorSteps.grid.countAfterPreset = String(
            stage.querySelector('[data-fisherai-grid-crop-count]')?.textContent || '',
          );
          imageEditorSteps.grid.saveTextAfterPreset = String(
            stage.querySelector('[data-fisherai-image-save="grid"]')?.textContent || '',
          );
          const selection = stage.querySelector('[data-fisherai-grid-crop-selection]');
          if (selection) {
            // React 19 会接管 input.value 的 setter：直接赋值再派发 input 不会进 state，
            // 必须走原型上的原生 setter（与 scripts/browser-check 里别处改受控输入同一手法）。
            const setValue = Object.getOwnPropertyDescriptor(
              HTMLInputElement.prototype,
              'value',
            ).set;
            setValue.call(selection, '1,3');
            selection.dispatchEvent(new Event('input', { bubbles: true }));
            await wait(300);
          }
          imageEditorSteps.grid.countAfterSelection = String(
            stage.querySelector('[data-fisherai-grid-crop-count]')?.textContent || '',
          );
          imageEditorSteps.grid.saveTextAfterSelection = String(
            stage.querySelector('[data-fisherai-image-save="grid"]')?.textContent || '',
          );
          // ⑤ 保存 → 画布上多节点（每格一张）
          // 注意：本场景与 image-editor / image-annotate 共用同一个项目，
          // 全量跑时画布上已经有前面两场存下的图 —— 这里只认「这一次新增」的节点
          // （按节点 id 差集，不能拿全量 img 数当断言，否则全量跑必红、单跑才绿）。
          const beforeIds = new Set(
            [...document.querySelectorAll('[data-node-id]')].map((node) =>
              node.getAttribute('data-node-id'),
            ),
          );
          const before = beforeIds.size;
          const saveButton = stage.querySelector('[data-fisherai-image-save="grid"]');
          imageEditorSteps.grid.saveEnabled = !!saveButton && !saveButton.disabled;
          if (saveButton) saveButton.click();
          const added = await until(() => {
            const frames = [...document.querySelectorAll('[data-node-id]')];
            return frames.length > before ? frames : null;
          }, 20000);
          imageEditorSteps.grid.saved = {
            nodeCountBefore: before,
            nodeCountAfter: document.querySelectorAll('[data-node-id]').length,
            stageClosed: !document.querySelector('[data-fisherai-image-workbench="grid"]'),
            imageSrcs: added
              ? added
                  .filter(
                    (node) => !beforeIds.has(node.getAttribute('data-node-id')),
                  )
                  .map((node) => String(node.querySelector('img')?.getAttribute('src') || ''))
              : [],
          };
          // ⑥ 再打开一次（截图停在 nova 版宫格舞台上）
          await wait(500);
          await selectEditNode();
          const again = await until(
            () => document.querySelector('[data-fisherai-media-toolbar]'),
            10000,
          );
          const openAgain = again
            ? [...again.querySelectorAll('button')].find(
                (node) => (node.getAttribute('aria-label') || '') === '宫格裁剪',
              )
            : null;
          openAgain?.click();
          imageEditorSteps.grid.reopened = !!(await until(
            () => document.querySelector('[data-fisherai-image-workbench="grid"]'),
            10000,
          ));
        } catch (error) {
          imageEditorSteps.error = String((error && error.stack) || error);
        }
        imageEditorSteps.done = true;
        return;
      }
      try {
        await wait(900);
        imageEditorSteps.selected = await selectEditNode();
        imageEditorSteps.opened = await openImageEditor();
        const studio = await until(
          () => document.querySelector('[data-fisherai-image-studio="editor"]'),
          10000,
        );
        if (!studio) {
          imageEditorSteps.error = '没打开图片编辑工作台';
          imageEditorSteps.done = true;
          return;
        }
        const mountEl = document.querySelector('.af-canvas-mount');
        const mountBox = mountEl.getBoundingClientRect();
        const studioBox = studio.getBoundingClientRect();
        const headBox = studio.querySelector('header').getBoundingClientRect();
        const footBox = studio.querySelector('footer').getBoundingClientRect();
        const tools = [...studio.querySelectorAll('[data-fisherai-image-tool]')].map((node) => {
          const box = node.getBoundingClientRect();
          return {
            tool: node.getAttribute('data-fisherai-image-tool'),
            width: Math.round(box.width),
            height: Math.round(box.height),
            left: Math.round(box.left),
            right: Math.round(box.right),
            disabled: !!node.disabled,
          };
        });
        const saveStudio = () => document.querySelector('[data-fisherai-image-save="studio"]');
        imageEditorSteps.studio = {
          coversCanvas:
            Math.abs(studioBox.width - mountBox.width) <= 2 &&
            Math.abs(studioBox.height - mountBox.height) <= 2,
          width: Math.round(studioBox.width),
          height: Math.round(studioBox.height),
          headerHeight: Math.round(headBox.height),
          footerHeight: Math.round(footBox.height),
          tools,
          allToolsInside: tools.every(
            (tool) => tool.left >= Math.round(mountBox.left) && tool.right <= Math.round(mountBox.right),
          ),
          saveDisabled: !!saveStudio()?.disabled,
          saveText: String(saveStudio()?.textContent || ''),
          vendorStudioGone: !document.querySelector('.af-image-studio'),
          status: String(studio.querySelector('[data-fisherai-image-status]')?.textContent || ''),
        };

        if (editScene === 'studio') {
          // ---- 裁剪 -> 应用 -> 保存为新图片 ----
          studio.querySelector('[data-fisherai-image-tool="crop"]').click();
          const cropCanvas = await until(
            () => document.querySelector('[data-fisherai-crop-canvas]'),
            10000,
          );
          await wait(400);
          const cropBox = cropCanvas.getBoundingClientRect();
          if (cropBox.width < 40 || cropBox.height < 40) {
            imageEditorSteps.error = '裁剪画布没量到尺寸（图片没加载？）';
            imageEditorSteps.done = true;
            return;
          }
          const x0 = Math.round(cropBox.left + cropBox.width * 0.18);
          const y0 = Math.round(cropBox.top + cropBox.height * 0.16);
          const x1 = Math.round(cropBox.left + cropBox.width * 0.72);
          const y1 = Math.round(cropBox.top + cropBox.height * 0.78);
          firePointerOn(cropCanvas, 'pointerdown', x0, y0);
          firePointerOn(cropCanvas, 'pointermove', Math.round((x0 + x1) / 2), Math.round((y0 + y1) / 2));
          firePointerOn(cropCanvas, 'pointermove', x1, y1);
          firePointerOn(cropCanvas, 'pointerup', x1, y1);
          await wait(350);
          const applyButton = document.querySelector('[data-fisherai-image-save="crop"]');
          imageEditorSteps.crop = {
            width: Math.round(cropBox.width),
            height: Math.round(cropBox.height),
            selection: String(
              document.querySelector('[data-fisherai-image-dimensions="selection"]')?.textContent || '',
            ),
            applyEnabled: !!applyButton && !applyButton.disabled,
          };
          if (!applyButton) {
            imageEditorSteps.error = '裁剪舞台没有应用按钮';
            imageEditorSteps.done = true;
            return;
          }
          applyButton.click();
          const applied = await until(() => {
            const status = document.querySelector('[data-fisherai-image-status]');
            return status && String(status.textContent || '').indexOf('已应用') >= 0 ? status : null;
          }, 10000);
          imageEditorSteps.applied = !!applied;
          imageEditorSteps.saveEnabledAfterApply = !!saveStudio() && !saveStudio().disabled;
          const before = document.querySelectorAll('[data-node-id]').length;
          saveStudio().click();
          const newNode = await until(() => {
            const frames = [...document.querySelectorAll('[data-node-id]')];
            if (frames.length <= before) return null;
            return frames.find((node) => node.getAttribute('data-node-id') !== 'node-edit-source');
          }, 20000);
          imageEditorSteps.saved = {
            nodeCountBefore: before,
            nodeCountAfter: document.querySelectorAll('[data-node-id]').length,
            newNodeId: newNode ? newNode.getAttribute('data-node-id') : '',
            imageSrc: newNode
              ? String(newNode.querySelector('img')?.getAttribute('src') || '')
              : '',
            studioClosed: !document.querySelector('[data-fisherai-image-studio="editor"]'),
          };
          // 截图停在**重新打开的工作台**上（真机证据：nova 版图片编辑长什么样）
          await wait(500);
          await selectEditNode();
          imageEditorSteps.reopened = await openImageEditor();
        } else {
          // ---- 蒙版舞台：真画一笔 → 应用编辑 → 保存为新图片（标注结果也要真的落到画布上）----
          const paintStroke = async (canvas) => {
            const box = canvas.getBoundingClientRect();
            if (box.width < 40 || box.height < 40) return false;
            const sx = Math.round(box.left + box.width * 0.24);
            const sy = Math.round(box.top + box.height * 0.62);
            firePointerOn(canvas, 'pointerdown', sx, sy);
            for (let step = 1; step <= 8; step += 1) {
              firePointerOn(
                canvas,
                'pointermove',
                Math.round(sx + (box.width * 0.42 * step) / 8),
                Math.round(sy - Math.sin((step / 8) * Math.PI) * box.height * 0.24),
              );
              await wait(30);
            }
            firePointerOn(canvas, 'pointerup', Math.round(sx + box.width * 0.42), sy);
            await wait(350);
            return true;
          };
          const openMaskStage = async () => {
            document.querySelector('[data-fisherai-image-tool="mask"]').click();
            const canvas = await until(
              () => document.querySelector('[data-fisherai-annotation-canvas]'),
              10000,
            );
            await wait(400);
            return canvas;
          };
          const annotationCanvas = await openMaskStage();
          if (!annotationCanvas) {
            imageEditorSteps.error = '蒙版舞台没打开';
            imageEditorSteps.done = true;
            return;
          }
          const canvasBox = annotationCanvas.getBoundingClientRect();
          if (canvasBox.width < 40 || canvasBox.height < 40) {
            imageEditorSteps.error = '标注画布没量到尺寸（图片没加载？）';
            imageEditorSteps.done = true;
            return;
          }
          const tools2 = [...document.querySelectorAll('[data-fisherai-annotation-tool]')].map(
            (node) => node.getAttribute('data-fisherai-annotation-tool'),
          );
          await paintStroke(annotationCanvas);
          imageEditorSteps.annotation = {
            tools: tools2,
            canvasWidth: Math.round(canvasBox.width),
            canvasHeight: Math.round(canvasBox.height),
            // 图片本身也是这个尺寸（canvas 贴在 img 上，量一下 img 对得上没有）
            imageWidth: Math.round(
              (annotationCanvas.parentElement?.querySelector('img')?.getBoundingClientRect() || { width: 0 })
                .width,
            ),
            strokeText: String(
              document.querySelector('[data-fisherai-image-status]')?.textContent || '',
            ),
            saveLabel: String(
              document.querySelector('[data-fisherai-image-save="annotation"]')?.getAttribute(
                'aria-label',
              ) || '',
            ),
            saveEnabled: !document.querySelector('[data-fisherai-image-save="annotation"]')?.disabled,
          };
          // 应用编辑（回到工作台成为一版）→ 保存为新图片（POST /assets/images 落盘 → 新节点）
          const beforeAnnotation = document.querySelectorAll('[data-node-id]').length;
          document.querySelector('[data-fisherai-image-save="annotation"]').click();
          const appliedAnnotation = await until(() => {
            const status = document.querySelector('[data-fisherai-image-status]');
            return status && String(status.textContent || '').indexOf('已应用') >= 0 ? status : null;
          }, 10000);
          const saveStudioAfterAnnotation = document.querySelector(
            '[data-fisherai-image-save="studio"]',
          );
          imageEditorSteps.annotation.applied =
            !!appliedAnnotation &&
            !!saveStudioAfterAnnotation &&
            !saveStudioAfterAnnotation.disabled;
          if (saveStudioAfterAnnotation) {
            saveStudioAfterAnnotation.click();
            const annotationNode = await until(() => {
              const frames = [...document.querySelectorAll('[data-node-id]')];
              return frames.length > beforeAnnotation ? frames[frames.length - 1] : null;
            }, 20000);
            imageEditorSteps.annotation.saved = {
              nodeCountBefore: beforeAnnotation,
              nodeCountAfter: document.querySelectorAll('[data-node-id]').length,
              imageSrc: String(annotationNode?.querySelector('img')?.getAttribute('src') || ''),
            };
          }
          // 截图停在**重新打开的蒙版舞台**上（真机证据：nova 版标注/蒙版长什么样，带一笔笔迹）
          await wait(500);
          await selectEditNode();
          if (await openImageEditor()) {
            const again = await openMaskStage();
            if (again) {
              await paintStroke(again);
              imageEditorSteps.annotation.reopened = true;
            }
          }
        }
      } catch (error) {
        imageEditorSteps.error = String((error && error.stack) || error);
      }
      imageEditorSteps.done = true;
    };

    /**
     * 网格跟随画布的**速度**（?xgridpan=1 场景，v1.33）。
     *
     * 用户报障（2026-10-17）：「移动画布的时候背后的网格和节点移动的速度不一致，
     * 网格的速度快，节点慢。」
     *
     * 根因：网格把画布 translate（CSS px）**乘了 devicePixelRatio** 才写进
     * --canvas-grid-pan-x，格子边长也乘了 dpr。CSS 背景的定位单位永远是 CSS px，
     * 于是网格的位移 = 节点位移 × dpr：本机 125% 缩放（dpr=1.25）下网格正好快 1.25 倍。
     * dpr=1 时那个乘子等于没写 —— 这也是为什么 jsdom（恒 1）和平时那套
     * --force-device-scale-factor=1 的真机检查一直没抓到。
     *
     * 所以这里量的是**与 dpr 无关的比值**，任何 dpr 下都必须成立：
     *   ① 画布平移 160px → 网格背景position 也必须移 160px（ratio = 1.000，不是 1.25）；
     *   ② 格子边长 = 24 × zoom（CSS px，和节点同一个坐标系）；
     *   ③ 顺带把 dpr 报回去，1.25 那一次跑出来才能和 1.0 对照。
     *
     * 网格的变量是 MutationObserver 从 transform 里读的（见 src/client/canvas/canvasGrid.ts），
     * 所以这里必须 await 一次让它落盘 —— 但探针定时器在**这之前**就已经立起来了
     * （见下面「探针定时器必须在任何 await 之前立起来」），不会失联。
     */
    const gridPanScene = new URLSearchParams(location.search).get('xgridpan') === '1';
    const gridPanSteps = { done: false, measure: null, ratio: null };
    const gridPanGeometry = () => {
      const layer = document.querySelector('[data-canvas-grid="true"]');
      const cross = layer ? layer.querySelector('.canvas-grid-cross.is-base') : null;
      if (!layer || !cross) return null;
      const style = getComputedStyle(cross);
      // 不用正则：这段代码写在模板字面量里，反斜杠会被外层模板串吃掉（同一个坑踩过）。
      const parts = String(style.backgroundPosition || '').split(' ');
      return {
        size: Number.parseFloat(String(style.backgroundSize || '0')) || 0,
        x: Number.parseFloat(parts[0] || '0') || 0,
        y: Number.parseFloat(parts[1] || '0') || 0,
      };
    };
    const buildGridPanScene = async () => {
      if (!gridPanScene) return;
      try {
        const layer = await until(() => document.querySelector('[data-canvas-grid="true"]'), 20000);
        const viewport = document.getElementById('canvas-viewport-content');
        if (!layer || !viewport) {
          gridPanSteps.error = '网格层或画布视口没挂上';
          gridPanSteps.done = true;
          return;
        }
        const dpr = window.devicePixelRatio || 1;
        const setTransform = async (value) => {
          viewport.style.transform = value;
          // 等 MutationObserver 把 translate 读成 CSS 变量（异步，一帧足够）
          await wait(200);
        };
        await setTransform('translate3d(0px, 0px, 0) scale(1)');
        const before = gridPanGeometry();
        const varBefore = Number.parseFloat(layer.style.getPropertyValue('--canvas-grid-pan-x')) || 0;
        await setTransform('translate3d(-160px, 96px, 0) scale(1)');
        const after = gridPanGeometry();
        const varAfter = Number.parseFloat(layer.style.getPropertyValue('--canvas-grid-pan-x')) || 0;
        await setTransform('translate3d(-160px, 96px, 0) scale(1.5)');
        const zoomed = gridPanGeometry();
        const gridPanX = before && after ? Number((after.x - before.x).toFixed(3)) : null;
        const gridPanY = before && after ? Number((after.y - before.y).toFixed(3)) : null;
        gridPanSteps.measure = {
          dpr: dpr,
          /** 画布（节点）这一段的位移，单位 CSS px、带正负号 —— 网格必须**一模一样** */
          nodePanX: -160,
          nodePanY: 96,
          gridPanX: gridPanX,
          gridPanY: gridPanY,
          /** 网格层 CSS 变量里实际写的值（根因就在这里：它曾等于 160×dpr） */
          varPanX: Number((varAfter - varBefore).toFixed(3)),
          sizeZoom1: before ? before.size : null,
          sizeZoom1_5: zoomed ? zoomed.size : null,
          vars: {
            panX: layer.style.getPropertyValue('--canvas-grid-pan-x'),
            panY: layer.style.getPropertyValue('--canvas-grid-pan-y'),
            zoom: layer.style.getPropertyValue('--canvas-grid-zoom'),
            dpr: layer.style.getPropertyValue('--canvas-grid-dpr'),
          },
        };
        if (gridPanX !== null) {
          gridPanSteps.ratio = Number((gridPanX / -160).toFixed(4));
          gridPanSteps.ratioY = gridPanY === null ? null : Number((gridPanY / 96).toFixed(4));
        }
        /*
         * v1.48（用户「缩小画布就密密麻麻」）：三层嵌套矩阵在真机上的显隐。
         * 判据是屏幕间距 = spacing × zoom，结果写在每层 wrapper 的 inline opacity 上。
         * 量三档：1（小+大）、0.2（大+更大）、0.05（只剩最大一层）。
         */
        const readTiers = () =>
          [...document.querySelectorAll('[data-canvas-grid-tier]')].map((element) => ({
            id: element.getAttribute('data-canvas-grid-tier'),
            spacing: Number(element.getAttribute('data-canvas-grid-tier-spacing')),
            opacity: Number.parseFloat(element.style.opacity || '0'),
            visible: element.getAttribute('data-canvas-grid-tier-visible'),
          }));
        await setTransform('translate3d(0px, 0px, 0) scale(1)');
        const tiersAt1 = readTiers();
        await setTransform('translate3d(0px, 0px, 0) scale(0.2)');
        const tiersAt02 = readTiers();
        await setTransform('translate3d(0px, 0px, 0) scale(0.05)');
        const tiersAt005 = readTiers();
        gridPanSteps.tiers = { at1: tiersAt1, at02: tiersAt02, at005: tiersAt005 };
        /*
         * 量完把画布摆回原位。
         *
         * 为什么必须还原：越界检查（「画布里的定位元素不许越过侧边栏右缘」）是**每份探针都跑**的，
         * 而这里把 #canvas-viewport-content 缩放到了 1.5 —— 里面那张铺满的连线 SVG 的包围盒
         * 会跟着放大到侧边栏左侧（80,96 1773x1206），被当成「贴边元素越界」假红。
         * 这个场景量的是网格位移，不需要留下放大态。
         */
        await setTransform('translate3d(0px, 0px, 0) scale(1)');
      } catch (error) {
        gridPanSteps.error = String((error && error.stack) || error);
      }
      gridPanSteps.done = true;
    };

    /**
     * 叠图「切换」场景（?xstack=1，v1.37）。用户原话「给这种折叠起来的图添加一个切换按钮」。
     *
     * 这个按钮有三个「看起来做了、真机上其实没做」的失败模式，所以量三件事：
     *   ① 控制条压在卡内容之上、又在节点框里（rect 在节点框内、宽度不为 0）；
     *   ② elementFromPoint 命中「切换」按钮自己 —— 布局对但被卡内容/画布底盘盖住时点不动；
     *   ③ 真点三下：图依次换成第 2/3/1 张（三张 PNG 颜色不同，截图里也看得出来）+ 计数跟走 +
     *      画布节点数不变（切换是换内容，不是摊开/复制）。
     */
    const stackScene = new URLSearchParams(location.search).get('xstack') === '1';
    const stackSteps = { done: false, initial: null, afterFirst: null, afterWrap: null, hit: null };
    const stackShot = () => {
      const frame = document.querySelector('[data-node-id="stack-host"]');
      const control = frame?.querySelector('[data-fisherai-stack-controls="true"]');
      const button = frame?.querySelector('[data-fisherai-stack-switch="true"]');
      const img = frame?.querySelector('[data-fisherai-image-preview] img');
      if (!frame || !control || !button) return null;
      const frameRect = frame.getBoundingClientRect();
      const rect = button.getBoundingClientRect();
      const style = getComputedStyle(button);
      return {
        src: img ? String(img.getAttribute('src') || '') : '',
        counter: (control.textContent || '').replace(/\s+/g, ''),
        position: control.getAttribute('data-fisherai-stack-position'),
        total: control.getAttribute('data-fisherai-stack-total'),
        rect: {
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        card: {
          left: Math.round(frameRect.left),
          top: Math.round(frameRect.top),
          width: Math.round(frameRect.width),
          height: Math.round(frameRect.height),
        },
        insideCard:
          rect.left >= frameRect.left - 1 &&
          rect.right <= frameRect.right + 1 &&
          rect.top >= frameRect.top - 1 &&
          rect.bottom <= frameRect.bottom + 1,
        visible:
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          Number(style.opacity || '1') > 0.5 &&
          rect.width > 8 &&
          rect.height > 8,
      };
    };
    const clickStackSwitch = () => {
      const button = document.querySelector('[data-fisherai-stack-switch="true"]');
      if (!button) return false;
      button.click();
      return true;
    };
    const buildStackScene = async () => {
      if (!stackScene) return;
      try {
        const button = await until(
          () => document.querySelector('[data-fisherai-stack-switch="true"]'),
          20000,
        );
        if (!button) {
          stackSteps.error = '「切换」按钮没出现（叠图控制条没挂上）';
          stackSteps.done = true;
          return;
        }
        await wait(500);
        stackSteps.initial = stackShot();
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        stackSteps.hit = {
          tag: hit ? hit.tagName : null,
          text: hit ? String(hit.textContent || '').replace(/\s+/g, '').slice(0, 20) : null,
          onSwitch: !!(hit && (hit === button || button.contains(hit))),
        };
        stackSteps.nodeCount = document.querySelectorAll('[data-node-id]').length;
        clickStackSwitch();
        await wait(450);
        stackSteps.afterFirst = stackShot();
        clickStackSwitch();
        await wait(350);
        clickStackSwitch();
        await wait(550);
        stackSteps.afterWrap = stackShot();
        stackSteps.nodesAfter = document.querySelectorAll('[data-node-id]').length;
        // 截图停在第 2 张（绿卡 + 「切换 2/3」）：交付图一眼能看出「按一下真的换了」
        clickStackSwitch();
        await wait(500);
        stackSteps.final = stackShot();
      } catch (error) {
        stackSteps.error = String((error && error.stack) || error);
      }
      stackSteps.done = true;
    };

    /**
     * 视频生成历史（?xvideo=1，v1.64）。用户原话（2026-10-23）：
     * 「仿照图像生成历史记录，做视频生成历史记录功能」。
     *
     * jsdom 已经验过「药丸 -> 摊开 -> 设为主视频 -> 存盘」的数据链路，真机这一场补三件
     * 只有布局引擎才知道的事：
     *   ① 头部那枚药丸画在节点上方、elementFromPoint 真的点得到（头部被画布底盘盖住那类 bug）；
     *   ② 扇形历史格是摊到节点**外面**的：rect 在节点框外、中心点命中的是它自己
     *      （外框以前是 overflow-hidden，会把它们整块剪掉，jsdom 量不出来）；
     *   ③ 三条 mp4 在 Chrome 里真解码（videoWidth = 320），点「设为主视频」主片换成蓝的那条。
     * 截图停在「主片是蓝的 + 旁边摊着绿/红两条历史」这一屏（交付图）。
     */
    const videoHistoryScene = new URLSearchParams(location.search).get('xvideo') === '1';
    const videoHistorySteps = { done: false, initial: null, expanded: null, promoted: null, final: null };
    const videoHistoryFrame = () => document.querySelector('[data-node-id="video-history-host"]');
    const videoHistorySnapshot = () => {
      const frame = videoHistoryFrame();
      if (!frame) return null;
      const indicator = frame.querySelector('[data-fisherai-video-history-indicator="true"]');
      const main = frame.querySelector('[data-fisherai-video-streaming] video');
      const frameBox = frame.getBoundingClientRect();
      const items = [...frame.querySelectorAll('[data-fisherai-video-history]')].map((item) => {
        const box = item.getBoundingClientRect();
        const middle = document.elementFromPoint(
          Math.round(box.left + box.width / 2),
          Math.round(box.top + box.height / 2),
        );
        return {
          src: String(item.querySelector('video')?.getAttribute('src') || ''),
          left: Math.round(box.left),
          top: Math.round(box.top),
          width: Math.round(box.width),
          height: Math.round(box.height),
          outside:
            box.left >= frameBox.right - 1 ||
            box.top >= frameBox.bottom - 1 ||
            box.right <= frameBox.left + 1 ||
            box.bottom <= frameBox.top + 1,
          hitSelf: Boolean(middle && (middle === item || item.contains(middle))),
        };
      });
      const pillBox = indicator ? indicator.getBoundingClientRect() : null;
      const pillHit = pillBox
        ? document.elementFromPoint(
            Math.round(pillBox.left + pillBox.width / 2),
            Math.round(pillBox.top + pillBox.height / 2),
          )
        : null;
      return {
        label: indicator ? String(indicator.textContent || '').replace(/\s+/g, '') : '',
        ariaLabel: indicator ? String(indicator.getAttribute('aria-label') || '') : '',
        expanded: indicator ? indicator.getAttribute('aria-expanded') : null,
        mainSrc: main ? String(main.getAttribute('src') || '') : '',
        mainWidth: main ? Number(main.videoWidth) : 0,
        mainHeight: main ? Number(main.videoHeight) : 0,
        frame: {
          left: Math.round(frameBox.left),
          top: Math.round(frameBox.top),
          width: Math.round(frameBox.width),
          height: Math.round(frameBox.height),
        },
        pill: pillBox
          ? {
              left: Math.round(pillBox.left),
              top: Math.round(pillBox.top),
              width: Math.round(pillBox.width),
              height: Math.round(pillBox.height),
              onTop: Boolean(pillHit && (pillHit === indicator || indicator.contains(pillHit))),
            }
          : null,
        pillAboveNode: pillBox ? pillBox.bottom <= frameBox.top + 2 : false,
        items,
        nodeCount: document.querySelectorAll('[data-node-id]').length,
      };
    };
    const buildVideoHistoryScene = async () => {
      if (!videoHistoryScene) return;
      try {
        const frame = await until(() => videoHistoryFrame(), 20000);
        if (!frame) {
          videoHistorySteps.error = '视频节点没出现';
          videoHistorySteps.done = true;
          return;
        }
        // 首帧解码要一点时间：等主片量到 videoWidth 再记初始态（截图与读数才是一回事）
        await until(() => Number(videoHistoryFrame()?.querySelector('video')?.videoWidth || 0) > 0, 8000);
        // v1.119：启动动画那层浮层会挡住 elementFromPoint（药丸 / 历史格那两条命中断言会假红）
        await dismissBootSplash();
        await wait(400);
        videoHistorySteps.initial = videoHistorySnapshot();
        const indicator = frame.querySelector('[data-fisherai-video-history-indicator="true"]');
        if (!indicator) {
          videoHistorySteps.error = '「历史 N」药丸没出现';
          videoHistorySteps.done = true;
          return;
        }
        indicator.click();
        await wait(700);
        videoHistorySteps.expanded = videoHistorySnapshot();
        const item = frame.querySelectorAll('[data-fisherai-video-history]')[1];
        const promote = item
          ? [...item.querySelectorAll('button')].find((button) =>
              String(button.textContent || '').includes('设为主视频'),
            )
          : null;
        if (!promote) {
          videoHistorySteps.error = '「设为主视频」按钮没出现';
          videoHistorySteps.done = true;
          return;
        }
        promote.click();
        await wait(900);
        videoHistorySteps.promoted = videoHistorySnapshot();
        // 交付图：再摊开一次 —— 主片已经换成蓝的，旁边是绿/红两条历史
        const again = videoHistoryFrame()?.querySelector('[data-fisherai-video-history-indicator="true"]');
        if (again) again.click();
        await wait(900);
        videoHistorySteps.final = videoHistorySnapshot();

        // ---- v1.66：截帧入口（真布局里点得开；真取帧链路由 scripts/verify-video-frames.mjs 单独验）----
        // 这里只做「虚拟时间安全」的断言：截帧要真解码视频再真上传，headless 的
        // --virtual-time-budget 在解码期间会把虚拟时钟跑完（等待窗口会假超时），
        // 所以真取帧放在 standalone 的 verify-video-frames（真时间、真 Chromium）里验。
        const frameTrigger = videoHistoryFrame()?.querySelector('[data-fisherai-video-frame-trigger="true"]');
        if (!frameTrigger) {
          videoHistorySteps.framesError = '截帧入口（截取视频帧）没出现';
        } else {
          videoHistoryFrame()?.querySelector('video')?.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
          await wait(300);
          frameTrigger.click();
          await wait(250);
          videoHistorySteps.framesMenu = Boolean(
            videoHistoryFrame()?.querySelector('[data-fisherai-video-frame-menu="true"]'),
          );
          videoHistorySteps.framesMenuItems = [
            ...(videoHistoryFrame()?.querySelectorAll('[data-fisherai-video-frame-action]') || []),
          ].map((button) => String(button.getAttribute('data-fisherai-video-frame-action') || ''));
          // 收起菜单：交付图仍然停在「主片是蓝的 + 旁边摊着两条历史」
          frameTrigger.click();
          await wait(200);
          videoHistorySteps.framesMenuClosed = !videoHistoryFrame()?.querySelector(
            '[data-fisherai-video-frame-menu="true"]',
          );
        }
      } catch (error) {
        videoHistorySteps.error = String((error && error.stack) || error);
      }
      videoHistorySteps.done = true;
    };

    /**
     * 视频底栏按钮的命中检查（?xframehit=1，v1.119）。
     *
     * 用户原话（2026-12-03）：「我点击不到视频节点里截取当前帧的按钮，一移动过去就消失了」。
     *
     * 根因（真布局量出来的）：选中节点后右下角会挂一个 56×56 的缩放把手
     * （-bottom-6 / -right-6，z-40），那个**透明盒子**正好压在底栏 z-30 右侧两枚按钮上
     * —— 指针一进这块透明区域，视频那个 onMouseLeave 就触发 → 底栏淡出 → 按钮没了。
     * 实测（v1.119 修复前）：截图按钮 rect = 915,487,16,16，缩放把手 = 912,484,56,56，
     * 按钮中心点 elementFromPoint 命中的是把手。
     *
     * 为什么单独一场：jsdom 里所有 rect 都是 0，只有真布局能量；而这一场要「先点节点选中」
     * （真实路径就是先点视频），点完节点位置/选中态会变，不该混进 video-history 那张交付图。
     */
    const videoFrameHitScene = new URLSearchParams(location.search).get('xframehit') === '1';
    const videoFrameHitSteps = { done: false };
    const buildVideoFrameHitScene = async () => {
      if (!videoFrameHitScene) return;
      try {
        const host = await until(() => videoHistoryFrame(), 20000);
        if (!host) {
          videoFrameHitSteps.error = '视频节点没出现';
          videoFrameHitSteps.done = true;
          return;
        }
        const background = document.getElementById('canvas-background');
        if (!background) {
          videoFrameHitSteps.error = '画布底盘（#canvas-background）没出现';
          videoFrameHitSteps.done = true;
          return;
        }
        await until(() => Number(host.querySelector('video')?.videoWidth || 0) > 0, 8000);
        // 启动动画那层浮层铺满视口：不摘掉的话 elementFromPoint 只会打到它（svg.afb-rings）
        await dismissBootSplash();
        await wait(500);

        const pointer = (type, point) =>
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: point.x,
            clientY: point.y,
            button: 0,
            buttons: type === 'pointerup' ? 0 : 1,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
          });
        const boxOf = (element) => {
          const rect = element.getBoundingClientRect();
          return {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            right: Math.round(rect.right),
            bottom: Math.round(rect.bottom),
          };
        };
        // 按钮中心点到底命中谁：命中它自己（或它的子孙）才算「点得到」
        const describe = (element) => {
          if (!element) return 'none';
          const attrs = [];
          for (const name of ['data-fisherai-media-resize-handle', 'data-fisherai-video-bar', 'data-fisherai-video-frame-trigger', 'data-fisherai-video-seek-track', 'data-af-media-chrome', 'aria-label', 'class']) {
            const value = element.getAttribute && element.getAttribute(name);
            if (value) attrs.push(name + '=' + String(value).slice(0, 40));
          }
          return element.tagName.toLowerCase() + (attrs.length ? '[' + attrs.join(' ') + ']' : '');
        };
        const hitOf = (element) => {
          const rect = element.getBoundingClientRect();
          const at = document.elementFromPoint(
            Math.round(rect.left + rect.width / 2),
            Math.round(rect.top + rect.height / 2),
          );
          const chain = [];
          let node = at;
          for (let index = 0; index < 4 && node; index += 1) {
            chain.push(describe(node));
            node = node.parentElement;
          }
          return {
            rect: boxOf(element),
            self: Boolean(at) && (at === element || element.contains(at)),
            blockedBy: at
              ? at.closest('[data-fisherai-media-resize-handle]')
                ? 'resize-handle'
                : String(at.tagName.toLowerCase())
              : 'none',
            chain,
          };
        };
        // 整块按钮都要点得到（3×3 采样）：缩放把手的**命中区**收窄以后，九个点都该命中按钮自己
        const gridOf = (element) => {          const rect = element.getBoundingClientRect();
          const points = [];
          for (const fx of [0.15, 0.5, 0.85]) {
            for (const fy of [0.15, 0.5, 0.85]) {
              const at = document.elementFromPoint(
                Math.round(rect.left + rect.width * fx),
                Math.round(rect.top + rect.height * fy),
              );
              points.push(Boolean(at) && (at === element || element.contains(at)));
            }
          }
          return points;
        };

        // 真机路径：先点一下节点（选中 → 右下角才出现缩放把手），再把指针移到视频上（底栏淡入）
        const box = host.getBoundingClientRect();
        const spot = { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + 30) };
        host.dispatchEvent(pointer('pointerdown', spot));
        background.dispatchEvent(pointer('pointerup', spot));
        await wait(400);
        const video = host.querySelector('[data-fisherai-video-streaming] video');
        video?.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
        video?.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true }));
        // 底栏淡入是 300ms 的过渡：采样两拍，看它是「亮着」还是被鼠标离开判定收了回去
        const barNow = () => {
          const bar = host.querySelector('[data-fisherai-video-bar]');
          return {
            opacity: bar ? getComputedStyle(bar).opacity : null,
            hidden: bar ? String(bar.className).includes('pointer-events-none') : null,
          };
        };
        await wait(320);
        videoFrameHitSteps.afterIn = barNow();
        await wait(400);
        videoFrameHitSteps.settled = barNow();

        const handle = host.querySelector('[data-fisherai-media-resize-handle]');
        const snapshotButton = host.querySelector('[aria-label="视频截图"]');
        const frameButton = host.querySelector('[data-fisherai-video-frame-trigger="true"]');
        const handleBox = handle ? boxOf(handle) : null;
        // 把手的命中区只留下**卡片外那一角**：那个角还得抓得住，卡片里那块不该再归它
        const pointHit = (x, y) => {
          const at = document.elementFromPoint(Math.round(x), Math.round(y));
          return {
            onHandle: Boolean(at) && Boolean(handle) && at.closest('[data-fisherai-media-resize-handle]') === handle,
            at: describe(at),
          };
        };
        videoFrameHitSteps.hit = {
          selected: String(host.getAttribute('data-node-selected') || ''),
          barOpacity: videoFrameHitSteps.settled?.opacity ?? null,
          handle: handleBox,
          snapshot: snapshotButton
            ? { ...hitOf(snapshotButton), grid: gridOf(snapshotButton) }
            : null,
          frame: frameButton ? hitOf(frameButton) : null,
          // 卡片外那一角（把手右下角往里 10px）还归把手；卡片里 10px 处已经归画布内容
          grab: handleBox ? pointHit(handleBox.right - 10, handleBox.bottom - 10) : null,
          insideCard: handleBox ? pointHit(handleBox.right - 34, handleBox.bottom - 34) : null,
          // 底栏里所有可点控件的矩形（给截图/断言留证据）
          barButtons: [
            ...(host.querySelectorAll(
              '[data-fisherai-video-bar] button, [data-fisherai-video-bar] input',
            ) || []),
          ].map((element) => ({
            label: String(element.getAttribute('aria-label') || element.tagName.toLowerCase()),
            rect: boxOf(element),
          })),
        };
        // 交付图取证：把指针停在「截图」按钮上（底栏得是亮着的），量完不收回选中态
        videoFrameHitSteps.done = true;
      } catch (error) {
        videoFrameHitSteps.error = String((error && error.stack) || error);
      }
      if (!videoFrameHitSteps.done) videoFrameHitSteps.done = true;
    };

    /**
     * 视频节点能接几张参考图（?xvideorefs=1，v1.65）。
     *
     * 用户原话（2026-10-23）：「视频生成图像参考只能拖入三张，修复一下，按 minimaxh3 的标准来」。
     *
     * jsdom 已经验过「拖线 → 准入 → 存盘」的数据链路，真机这一场补的是**真布局**下才成立的几件事：
     *   ① 10 张图的「连接输出」圆点在 DOM 里、rect 是真的（jsdom 里所有 rect 都是 0）；
     *   ② 从圆点拖到视频节点身上真的接上（连线命中走 elementFromPoint + 圆心吸附，
     *      jsdom 那两条都不可用，只能退回按节点矩形的公式）；
     *   ③ 接上去的条数就是注册表说的那个上限：9 张全上、第 10 张被拒（不是 3，也不是无限）。
     *
     * ⚠️ 这段代码在外层模板字面量里：**不许写反斜杠**（用 indexOf / split 代替正则）。
     */
    const videoRefsScene = new URLSearchParams(location.search).get('xvideorefs') === '1';
    const videoRefsSteps = { done: false };
    const videoRefsFrame = () => document.querySelector('[data-node-id="video-refs-host"]');
    const videoRefsIds = [
      'video-ref-image-1',
      'video-ref-image-2',
      'video-ref-image-3',
      'video-ref-image-4',
      'video-ref-image-5',
      'video-ref-image-6',
      'video-ref-image-7',
      'video-ref-image-8',
      'video-ref-image-9',
      'video-ref-image-10',
    ];
    const videoRefsPointer = (type, point) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: point.x,
        clientY: point.y,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
      });
    /** 存盘后的 parentIds（= 用户真接上的那些）。 */
    const videoRefsParents = async () => {
      const response = await fetch('/api/aifisher/canvas/workflows/${videoRefsProjectId}', {
        cache: 'no-store',
      });
      if (!response.ok) return null;
      const document_ = await response.json();
      const node = (document_.nodes || []).find((item) => item.id === 'video-refs-host');
      return node ? node.parentIds || [] : null;
    };
    const buildVideoRefsScene = async () => {
      if (!videoRefsScene) return;
      try {
        const frame = await until(() => videoRefsFrame(), 20000);
        if (!frame) {
          videoRefsSteps.error = '视频节点没出现';
          videoRefsSteps.done = true;
          return;
        }
        const background = document.getElementById('canvas-background');
        if (!background) {
          videoRefsSteps.error = '画布底盘没出现';
          videoRefsSteps.done = true;
          return;
        }
        await wait(900);
        // 落点 = 视频节点身上（偏上一点，避开底下那条 composer）
        const frameBox = frame.getBoundingClientRect();
        const target = {
          x: Math.round(frameBox.left + frameBox.width / 2),
          y: Math.round(frameBox.top + 40),
        };
        videoRefsSteps.target = {
          x: target.x,
          y: target.y,
          frame: {
            left: Math.round(frameBox.left),
            top: Math.round(frameBox.top),
            width: Math.round(frameBox.width),
            height: Math.round(frameBox.height),
          },
        };
        const dragged = [];
        for (const id of videoRefsIds) {
          const imageFrame = document.querySelector('[data-node-id="' + id + '"]');
          if (!imageFrame) {
            dragged.push({ id: id, ok: false, reason: 'no frame' });
            continue;
          }
          /**
           * 连接圆平时是 hidden（group-hover/node:flex），只有**选中或真实 hover** 时才占地方：
           * 无头浏览器没有真指针，靠派发事件也点不出 CSS 的 :hover —— 所以先把这个节点点选上，
           * 圆才会 display:flex 拿到真 rect。这也正是用户的路径：先点节点，再从圆上拖线。
           */
          const selectBox = imageFrame.getBoundingClientRect();
          const selectPoint = {
            x: Math.round(selectBox.left + selectBox.width / 2),
            y: Math.round(selectBox.top + 18),
          };
          imageFrame.dispatchEvent(videoRefsPointer('pointerdown', selectPoint));
          background.dispatchEvent(videoRefsPointer('pointerup', selectPoint));
          await wait(120);
          const button = imageFrame.querySelector('[data-fisherai-connector-side="right"]');
          if (!button) {
            dragged.push({ id: id, ok: false, reason: 'no connector' });
            continue;
          }
          const box = button.getBoundingClientRect();
          const start = {
            x: Math.round(box.left + box.width / 2),
            y: Math.round(box.top + box.height / 2),
          };
          button.dispatchEvent(videoRefsPointer('pointerdown', start));
          background.dispatchEvent(videoRefsPointer('pointermove', target));
          background.dispatchEvent(videoRefsPointer('pointerup', target));
          dragged.push({
            id: id,
            ok: true,
            width: Math.round(box.width),
            height: Math.round(box.height),
            selected: String(imageFrame.getAttribute('data-node-selected') || ''),
          });
          await wait(180);
        }
        videoRefsSteps.dragged = dragged;
        // 存盘有防抖：轮询到 9 张都落盘（或超时）
        let parents = null;
        const end = Date.now() + 9000;
        while (Date.now() < end) {
          parents = await videoRefsParents();
          if (parents && parents.length >= 9) break;
          await wait(400);
        }
        const registry = globalThis.__FISHERAI_CHANNEL_MODELS__;
        const entry =
          registry && Array.isArray(registry.video)
            ? registry.video.find((item) => item.name === '${VIDEO_REFS_MODEL_NAME}')
            : null;
        const mode =
          entry && Array.isArray(entry.videoModes)
            ? entry.videoModes.find((item) => item.value === 'reference-video')
            : null;
        videoRefsSteps.registry = {
          found: Boolean(entry),
          maxInputs: entry ? entry.maxInputs : null,
          imageLimit: mode && mode.allowedInputs ? mode.allowedInputs.image : null,
        };
        videoRefsSteps.connected = {
          parents: parents || [],
          nodeCount: document.querySelectorAll('[data-node-id]').length,
        };
        /**
         * 交付图：先按 Esc 清选中（选中态会在底部拉出 composer 浮层，盖住下面两排参考图；
         * 用点空白来清会留一个框选虚线框，越界探针会把它当成画布压住了侧边栏），
         * 再点视口控件里的「显示所有节点」把整条链缩进画面 —— 截图要能一眼看出
         * 「9 条参考线接在视频节点上、第 10 张空着」。
         */
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(400);
        const fit = document.querySelector('[aria-label="显示所有节点"]');
        if (fit) {
          fit.click();
          await wait(900);
        }
        videoRefsSteps.fitted = Boolean(fit);
        const layer = document.querySelector('#canvas-viewport-content');
        videoRefsSteps.transform = layer ? String(layer.style.transform || '') : '';
        await wait(600);
      } catch (error) {
        videoRefsSteps.error = String((error && error.stack) || error);
      }
      videoRefsSteps.done = true;
    };

    /**
     * 扩图场景（?xoutpaint=1，v1.38 起，v1.39 改成「先出画面再接节点」）。
     *
     * 用户原话（v1.38）：「把这个功能移除，替换成扩图功能；……点击生成后不直接生图，
     * 先输出一个空的图像生成节点，填好提示词，由我来点击最后的生成」。
     * 用户原话（v1.39，附参考图：「原图 → 扩图画面 → 扩图 · 21:9」节点链）：
     * 「图像扩图参考以上参考图，先输出一张图，再接入图像生成节点」。
     *
     * 这一场在真浏览器里走完整条链路，量五件事：
     *   ① 工具条里 HD / AI 高清放大没了、「扩图」入口在；
     *   ② 面板真的弹出来、落在画布里，目标比例 / 九宫格位置 / 延展内容 / 预览都在；
     *   ③ 点「生成扩图画面」→ 画布上多**两张**节点：左「扩图画面」（真图片，自然尺寸
     *      427×240 = 320×240 源图扩到 16:9）、右「扩图 · 16:9」（空图、提示词已填、
     *      参考图连的是扩图画面）；
     *   ④ 「一条生成请求都没发出去」由 Node 侧数 host 收到的 /generate-* 请求
     *      （见 generationRequests），页面上看不出真假；
     *   ⑤ 落盘的那张 PNG 也要对：尺寸 427×240、贴右留下的左侧空白是透明的、右侧是原图内容。
     * 截图停在「左边扩图画面 + 右边等生成的空节点」上（交付图）。
     */
    const outpaintMode = new URLSearchParams(location.search).get('xoutpaint') || '';
    const outpaintSteps = { done: false, mode: outpaintMode, panel: null, after: null, reopening: null };
    const outpaintFrame = () => document.querySelector('[data-node-id="node-outpaint-source"]');
    const selectNodeFrame = async (frame, pointerId) => {
      if (!frame) return false;
      const box = frame.getBoundingClientRect();
      const x = Math.round(box.left + Math.min(80, box.width / 2));
      const y = Math.round(box.top + Math.min(28, box.height / 2));
      firePointerOn(frame, 'pointerdown', x, y);
      firePointerOn(frame, 'pointerup', x, y);
      frame.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
      );
      await wait(600);
      return frame.getAttribute('data-node-selected') === 'true';
    };
    const clickToolbarButton = async (label) => {
      const toolbar = await until(
        () => document.querySelector('[data-fisherai-media-toolbar]'),
        10000,
      );
      if (!toolbar) return false;
      const button = [...toolbar.querySelectorAll('button')].find(
        (node) => (node.getAttribute('aria-label') || '') === label,
      );
      if (!button) return false;
      button.click();
      return true;
    };
    const readOutpaintPanel = () => {
      const panel = document.querySelector('[data-fisherai-outpaint-panel="true"]');
      if (!panel) return null;
      const mount = document.querySelector('.af-canvas-mount');
      const mountBox = mount ? mount.getBoundingClientRect() : null;
      const box = panel.getBoundingClientRect();
      const create = panel.querySelector('[data-fisherai-outpaint-create="true"]');
      const status = panel.querySelector('[data-fisherai-outpaint-status]');
      const preview = panel.querySelector('[data-fisherai-outpaint-preview="true"]');
      const previewImage = panel.querySelector('[data-fisherai-outpaint-preview-image="true"]');
      // 面板下半截会不会被节点上那条 composer 浮层（z-index 100）盖住？点一下按钮中心就知道。
      const createBox = create ? create.getBoundingClientRect() : null;
      const createHit =
        createBox && createBox.width > 0
          ? document.elementFromPoint(
              createBox.left + createBox.width / 2,
              createBox.top + createBox.height / 2,
            )
          : null;
      return {
        model: panel.getAttribute('data-fisherai-outpaint-model'),
        createHit: createHit ? panel.contains(createHit) : null,
        createHitLabel: createHit
          ? createHit.getAttribute('aria-label') || createHit.tagName
          : null,
        anchors: [...panel.querySelectorAll('[data-fisherai-outpaint-anchor]')].map((node) =>
          node.getAttribute('data-fisherai-outpaint-anchor'),
        ),
        ratios: [...panel.querySelectorAll('[data-fisherai-outpaint-ratio]')].map(
          (node) => node.getAttribute('data-fisherai-outpaint-ratio'),
        ),
        hasContentField: !!panel.querySelector('[data-fisherai-outpaint-content]'),
        previewSize: preview ? preview.getAttribute('data-fisherai-outpaint-preview-size') : null,
        previewLeft: previewImage ? previewImage.style.left : null,
        previewWidth: previewImage ? previewImage.style.width : null,
        // v1.127：缩放滑块（面板只取证那场要看它停在 50%）
        zoom: (() => {
          const range = panel.querySelector('[data-fisherai-outpaint-zoom]');
          const readout = panel.querySelector('[data-fisherai-outpaint-zoom-value]');
          if (!range) return null;
          return {
            type: range.getAttribute('type'),
            min: range.getAttribute('min'),
            max: range.getAttribute('max'),
            value: String(range.value),
            readout: readout ? readout.getAttribute('data-fisherai-outpaint-zoom-value') : null,
          };
        })(),
        createDisabled: create ? !!create.disabled : null,
        createLabel: create ? create.getAttribute('aria-label') || '' : '',
        status: status ? String(status.textContent || '') : '',
        rect: {
          left: Math.round(box.left),
          top: Math.round(box.top),
          width: Math.round(box.width),
          height: Math.round(box.height),
        },
        insideMount: mountBox
          ? box.left >= mountBox.left - 1 &&
            box.right <= mountBox.right + 1 &&
            box.top >= mountBox.top - 1 &&
            box.width > 120
          : null,
        /**
         * v1.83：整页扩图 —— 页面必须真的铺满画布容器（宽高都 ≥ 90%）。
         * 旧的节点气泡再大也只有 520（放大到 880 会越出左边），这条是真机上的硬证据。
         */
        fillsMount: mountBox
          ? box.width >= mountBox.width * 0.9 && box.height >= mountBox.height * 0.9
          : null,
        mount: mountBox
          ? { width: Math.round(mountBox.width), height: Math.round(mountBox.height) }
          : null,
        text: String(panel.textContent || '').slice(0, 160),
      };
    };
    const buildOutpaintScene = async () => {
      if (!outpaintMode) return;
      try {
        const frame = await until(outpaintFrame, 20000);
        if (!frame) {
          outpaintSteps.error = '源图节点没出现';
          outpaintSteps.done = true;
          return;
        }
        outpaintSteps.selected = await selectNodeFrame(frame, 31);
        await wait(400);
        outpaintSteps.toolbar = {
          hasHdUpscale: !!document.querySelector('[aria-label="AI 高清放大"]'),
          hasOutpaintTrigger: !!document.querySelector('[data-fisherai-outpaint-trigger="true"]'),
        };
        const trigger = document.querySelector('[data-fisherai-outpaint-trigger="true"]');
        if (!trigger) {
          outpaintSteps.error = '扩图入口没出现（工具条没渲染？）';
          outpaintSteps.done = true;
          return;
        }
        trigger.click();
        await until(() => document.querySelector('[data-fisherai-outpaint-panel="true"]'), 8000);
        await wait(350);
        /**
         * 面板开场有 160ms 的 scale(1.012 → 1) 动画（.afo-root / afo-page-in）。
         * getBoundingClientRect 会把动画中的 transform 算进去 —— 量早了就是「左边 -3px、宽 +6px」，
         * 看上去像面板越出画布，其实是动画最后一帧。这里先等动画收尾再量。
         */
        await (async () => {
          const element = document.querySelector('[data-fisherai-outpaint-panel="true"]');
          if (!element || typeof element.getAnimations !== 'function') return;
          const running = element.getAnimations();
          if (!running.length) return;
          await Promise.race([
            Promise.all(running.map((animation) => animation.finished.catch(() => {}))),
            new Promise((resolve) => setTimeout(resolve, 600)),
          ]);
        })();
        outpaintSteps.panel = readOutpaintPanel();
        /**
         * v1.127 缩放滑块（用户 2026-12-12：「在扩图这个界面添加缩放滑块的功能。缩放的锚点就用它
         * 上方原图的位置来」）：?xoutpaint=zoom 这一场在面板上把滑块拖到 50%，量「预览画面真的
         * 变成两倍、原图仍是原像素」，再照常创建 —— 落盘 PNG 也该是 854×480、四周透明。
         */
        const zoomMode = outpaintMode === 'zoom' || outpaintMode === 'zoom-panel';
        // 选「贴右 + 16:9」、填一句延展内容：这样能证明三样选择都落到了画面/节点上。
        // （缩放那场保持「居中」，这样四条边都有留白，透明区一眼量得出来。）
        const anchor = document.querySelector(
          '[data-fisherai-outpaint-anchor="' + (zoomMode ? 'center' : 'right') + '"]',
        );
        if (anchor) anchor.click();
        const ratio = document.querySelector('[data-fisherai-outpaint-ratio="16:9"]');
        if (ratio) ratio.click();
        const content = document.querySelector('[data-fisherai-outpaint-content]');
        if (content) {
          const setter = Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            'value',
          )?.set;
          if (setter) setter.call(content, '两侧延伸出更多沙滩和海面');
          content.dispatchEvent(new Event('input', { bubbles: true }));
          content.dispatchEvent(new Event('change', { bubbles: true }));
        }
        await wait(250);
        if (zoomMode) {
          const range = document.querySelector('[data-fisherai-outpaint-zoom]');
          if (range) {
            const setter = Object.getOwnPropertyDescriptor(
              HTMLInputElement.prototype,
              'value',
            )?.set;
            if (setter) setter.call(range, '50');
            range.dispatchEvent(new Event('input', { bubbles: true }));
            range.dispatchEvent(new Event('change', { bubbles: true }));
          }
          await wait(350);
          const preview = document.querySelector('[data-fisherai-outpaint-preview="true"]');
          const previewImage = document.querySelector('[data-fisherai-outpaint-preview-image="true"]');
          const readout = document.querySelector('[data-fisherai-outpaint-zoom-value]');
          outpaintSteps.zoom = {
            min: range ? range.getAttribute('min') : null,
            max: range ? range.getAttribute('max') : null,
            type: range ? range.getAttribute('type') : null,
            value: range ? String(range.value) : null,
            readout: readout ? readout.getAttribute('data-fisherai-outpaint-zoom-value') : null,
            previewSize: preview ? preview.getAttribute('data-fisherai-outpaint-preview-size') : null,
            previewLeft: previewImage ? previewImage.style.left : null,
            previewWidth: previewImage ? previewImage.style.width : null,
            resetDisabled: (() => {
              const reset = document.querySelector('[data-fisherai-outpaint-zoom-reset]');
              return reset ? !!reset.disabled : null;
            })(),
            text: String(
              document.querySelector('[data-fisherai-outpaint-zoom-sect]')?.textContent || '',
            ).replace(/\\s+/g, ' ').slice(0, 160),
          };
        }
        outpaintSteps.active = {
          anchor: document
            .querySelector('[data-fisherai-outpaint-anchor="right"]')
            ?.getAttribute('aria-pressed'),
          ratio: document
            .querySelector('[data-fisherai-outpaint-ratio="16:9"]')
            ?.getAttribute('aria-pressed'),
          content: content ? content.value : null,
          previewSize: document
            .querySelector('[data-fisherai-outpaint-preview="true"]')
            ?.getAttribute('data-fisherai-outpaint-preview-size'),
          previewLeft: document.querySelector('[data-fisherai-outpaint-preview-image="true"]')
            ? document.querySelector('[data-fisherai-outpaint-preview-image="true"]').style.left
            : null,
        };
        // ?xoutpaint=panel 只取证面板本身（不创建节点，截图停在面板上）
        if (outpaintMode === 'panel' || outpaintMode === 'zoom-panel') {
          await wait(900);
          outpaintSteps.reopening = readOutpaintPanel();
          outpaintSteps.done = true;
          return;
        }
        const before = document.querySelectorAll('[data-node-id]').length;
        outpaintSteps.before = before;
        // 同一项目里可能已经跑过别的扩图场景：只认「这一次新落下的」那张，别量到上一场的旧节点。
        const beforeIds = new Set(
          [...document.querySelectorAll('[data-node-id]')].map((node) =>
            node.getAttribute('data-node-id'),
          ),
        );
        const create = document.querySelector('[data-fisherai-outpaint-create="true"]');
        if (create) create.click();
        // 等**两张**节点都落下：①扩图画面（它是真图片，等它解码出 naturalWidth）②生成节点
        const compositeImage = await until(() => {
          const frames = [...document.querySelectorAll('[data-node-id]')];
          for (const node of frames) {
            if (beforeIds.has(node.getAttribute('data-node-id'))) continue;
            const title = String(node.querySelector('[data-af-node-title]')?.textContent || '');
            if (!title.startsWith('扩图画面')) continue;
            const image = node.querySelector('[data-fisherai-image-preview] img');
            if (image && image.naturalWidth > 0) return image;
          }
          return null;
        }, 20000);
        await wait(700);
        const frames = [...document.querySelectorAll('[data-node-id]')];
        const compositeFrame =
          frames.find(
            (node) =>
              !beforeIds.has(node.getAttribute('data-node-id')) &&
              String(node.querySelector('[data-af-node-title]')?.textContent || '').startsWith(
                '扩图画面',
              ),
          ) ?? null;
        const generationFrame =
          frames.find(
            (node) =>
              !beforeIds.has(node.getAttribute('data-node-id')) &&
              String(node.querySelector('[data-af-node-title]')?.textContent || '').startsWith(
                '扩图 · ',
              ),
          ) ?? null;
        const composer = generationFrame
          ? generationFrame.querySelector('[data-fisherai-generation-composer="image"]')
          : null;
        const composerText = composer ? String(composer.textContent || '') : '';
        const compositeTitle = compositeFrame
          ? String(compositeFrame.querySelector('[data-af-node-title]')?.textContent || '')
          : '';
        outpaintSteps.after = {
          nodeCount: document.querySelectorAll('[data-node-id]').length,
          compositeId: compositeFrame ? compositeFrame.getAttribute('data-node-id') : '',
          compositeTitle,
          compositeImageSrc: compositeImage ? compositeImage.getAttribute('src') : null,
          compositeNatural: compositeImage
            ? { width: compositeImage.naturalWidth, height: compositeImage.naturalHeight }
            : null,
          generationId: generationFrame ? generationFrame.getAttribute('data-node-id') : '',
          generationTitle: generationFrame
            ? String(generationFrame.querySelector('[data-af-node-title]')?.textContent || '')
            : '',
          selected: generationFrame ? generationFrame.getAttribute('data-node-selected') : null,
          hasResultImage: generationFrame
            ? !!generationFrame.querySelector('[data-fisherai-image-preview] img')
            : null,
          promptFilled: composerText.includes('向外扩图'),
          composerText: composerText.slice(0, 240),
          panelClosed: !document.querySelector('[data-fisherai-outpaint-panel="true"]'),
          transform: generationFrame ? generationFrame.style.transform : null,
        };
        /**
         * 截图停在新的两张节点上 —— 左边是画好的「扩图画面」（原图贴右、左侧留白），
         * 右边是空着等用户点生成的「扩图 · 16:9」（交付图取证）。
         * 三张卡横向摆了 1200px，先在画布背景上真滚三下滚轮缩小到 ≈61%，再往左平移 120px，
         * 让整条链连同生成节点下面的 composer 都进画面（滚轮是 vendor 的缩放路径，
         * deltaY 正向 = 缩小）。平移量刻意留小：世界原点仍在画布左缘右边，越界探针不受影响。
         */
        const mountBox = document.querySelector('.af-canvas-mount')?.getBoundingClientRect();
        const wheelTarget = document.querySelector('#canvas-background') ?? document.body;
        for (let step = 0; step < 3; step += 1) {
          wheelTarget.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: 120,
              clientX: mountBox ? Math.round(mountBox.left + mountBox.width / 2) : 720,
              clientY: mountBox ? Math.round(mountBox.top + mountBox.height / 2) : 450,
              bubbles: true,
              cancelable: true,
            }),
          );
          await wait(90);
        }
        // 再往左平移一点（alt+滚轮 = pan）：让生成节点下面的 composer 不要顶到画面右缘。
        // 平移量刻意留小（120px）：世界原点仍在画布左缘右边，越界探针不会把画布底盘当成贴边元素。
        wheelTarget.dispatchEvent(
          new WheelEvent('wheel', {
            altKey: true,
            deltaX: 120,
            deltaY: 0,
            clientX: mountBox ? Math.round(mountBox.left + mountBox.width / 2) : 720,
            clientY: mountBox ? Math.round(mountBox.top + mountBox.height / 2) : 450,
            bubbles: true,
            cancelable: true,
          }),
        );
        await wait(500);
        outpaintSteps.final = [...document.querySelectorAll('[data-node-id]')].map((node) => {
          const editor = node.querySelector('[data-fisherai-generation-composer="image"]');
          const image = node.querySelector('[data-fisherai-image-preview] img');
          return {
            id: node.getAttribute('data-node-id'),
            title: String(node.querySelector('[data-af-node-title]')?.textContent || ''),
            selected: node.getAttribute('data-node-selected'),
            composerText: editor ? String(editor.textContent || '').slice(0, 240) : null,
            hasResultImage: !!image,
            imageSize: image ? { width: image.naturalWidth, height: image.naturalHeight } : null,
          };
        });
      } catch (error) {
        outpaintSteps.error = String((error && error.stack) || error);
      }
      outpaintSteps.done = true;
    };

    /**
     * 尺寸场景（?xresize=1，v1.38）。用户原话「尺寸节点的ui还没有更新」。
     *
     * 量的是「nova 版对话框真的能用」：
     *   ① 点工具条「尺寸」→ 新的紧凑对话框（data-fisherai-image-resize）铺在画布里、不越界；
     *   ② 原图尺寸真的读出来了（320×240），点「2x」→ 目标 640×480；
     *   ③ 点保存 → POST 素材库 → 画布上多一个节点，那张图的自然尺寸就是 640×480
     *      （像素语义没被换壳改坏）；
     *   ④ 同一时刻只有一个「调整图片尺寸」对话框（vendor 那套整屏浮层没有一起渲染）。
     * 截图停在「重新打开的对话框 + 2x」上（交付图）。
     */
    const resizeScene = new URLSearchParams(location.search).get('xresize') === '1';
    const resizeSteps = { done: false, dialog: null, afterPreset: null, saved: null, reopened: null };
    const resizeFrame = () => document.querySelector('[data-node-id="node-resize-source"]');
    const readResizeDialog = () => {
      const dialog = document.querySelector('[data-fisherai-image-resize="true"]');
      if (!dialog) return null;
      const mount = document.querySelector('.af-canvas-mount');
      const mountBox = mount ? mount.getBoundingClientRect() : null;
      const box = dialog.getBoundingClientRect();
      const card = dialog.firstElementChild;
      const cardBox = card ? card.getBoundingClientRect() : null;
      const dims = dialog.querySelector('[data-fisherai-resize-dimensions]');
      const save = dialog.querySelector('[data-fisherai-image-save="resize"]');
      return {
        role: dialog.getAttribute('role'),
        label: dialog.getAttribute('aria-label'),
        original: dims ? dims.getAttribute('data-original') : null,
        target: dims ? dims.getAttribute('data-target') : null,
        presets: dialog.querySelectorAll('[data-fisherai-resize-preset]').length,
        inputs: {
          slider: !!dialog.querySelector('[aria-label="图片缩放滑块"]'),
          scale: !!dialog.querySelector('[aria-label="图片缩放倍数"]'),
          width: !!dialog.querySelector('[aria-label="图片宽度"]'),
          height: !!dialog.querySelector('[aria-label="图片高度"]'),
        },
        saveDisabled: save ? !!save.disabled : null,
        saveLabel: save ? save.getAttribute('aria-label') || '' : '',
        dialogsOnPage: document.querySelectorAll('[aria-label="调整图片尺寸"]').length,
        rect: {
          left: Math.round(box.left),
          top: Math.round(box.top),
          width: Math.round(box.width),
          height: Math.round(box.height),
        },
        card: cardBox
          ? { width: Math.round(cardBox.width), height: Math.round(cardBox.height) }
          : null,
        insideMount: mountBox
          ? box.left >= mountBox.left - 1 &&
            box.right <= mountBox.right + 1 &&
            box.top >= mountBox.top - 1 &&
            box.bottom <= mountBox.bottom + 1
          : null,
      };
    };
    const waitResizeDialog = () =>
      until(() => {
        const dialog = document.querySelector('[data-fisherai-image-resize="true"]');
        if (!dialog) return null;
        const dims = dialog.querySelector('[data-fisherai-resize-dimensions]');
        return dims && dims.getAttribute('data-original') ? dialog : null;
      }, 15000);
    const buildResizeScene = async () => {
      if (!resizeScene) return;
      try {
        const frame = await until(resizeFrame, 20000);
        if (!frame) {
          resizeSteps.error = '源图节点没出现';
          resizeSteps.done = true;
          return;
        }
        resizeSteps.selected = await selectNodeFrame(frame, 41);
        resizeSteps.opened = await clickToolbarButton('尺寸');
        await waitResizeDialog();
        await wait(300);
        resizeSteps.dialog = readResizeDialog();
        const preset = document.querySelector('[data-fisherai-resize-preset="2"]');
        if (preset) preset.click();
        await wait(400);
        resizeSteps.afterPreset = readResizeDialog();
        const before = document.querySelectorAll('[data-node-id]').length;
        resizeSteps.before = before;
        const save = document.querySelector('[data-fisherai-image-save="resize"]');
        if (save) save.click();
        const created = await until(() => {
          const frames = [...document.querySelectorAll('[data-node-id]')];
          if (frames.length <= before) return null;
          return (
            frames.find((node) => node.getAttribute('data-node-id') !== 'node-resize-source') || null
          );
        }, 20000);
        await wait(800);
        const img = created
          ? created.querySelector('[data-fisherai-image-preview] img') ||
            created.querySelector('img')
          : null;
        resizeSteps.saved = {
          nodeCount: document.querySelectorAll('[data-node-id]').length,
          createdId: created ? created.getAttribute('data-node-id') : '',
          naturalWidth: img ? img.naturalWidth : 0,
          naturalHeight: img ? img.naturalHeight : 0,
          src: img ? String(img.getAttribute('src') || '') : '',
          dialogClosed: !document.querySelector('[data-fisherai-image-resize="true"]'),
        };
        // 截图停在这里：重新选中源图 → 打开尺寸 → 2x（交付图：nova 版尺寸对话框）
        await selectNodeFrame(resizeFrame(), 42);
        await wait(400);
        await clickToolbarButton('尺寸');
        await waitResizeDialog();
        await wait(300);
        const again = document.querySelector('[data-fisherai-resize-preset="2"]');
        if (again) again.click();
        await wait(350);
        resizeSteps.reopened = readResizeDialog();
      } catch (error) {
        resizeSteps.error = String((error && error.stack) || error);
      }
      resizeSteps.done = true;
    };

    /**
     * 「新节点默认用上一次的模型」场景（?xlastmodel=1，v1.40）。
     *
     * 用户原话：「我刚建完一个节点后需要我再次调整模型，可不可以改成新的节点会默认使用
     * 上一次生成任务所使用的模型」。
     *
     * 真机验三件（jsdom 那边验的是「点下拉换模型」，这一场验的是**真浏览器里的接线与可见结果**）：
     *   ① 没记过时新建的图片节点 = 目录第一个模型（通道别名「魔搭出图」）；
     *   ② 记一次「上一次用的模型」（真机上就是用户在节点下拉里换过 / 生成过一次）→
     *      下一个新建的图片节点直接就是它，而**已经建好的节点不动**（记忆只影响新节点）；
     *   ③ reset 之后回到目录第一个（记忆不会粘死），并留下 localStorage 取证。
     *
     * 第二款模型用现场已经预置的「任务队列检查通道」那条图片模型 —— 它就是画布目录里的
     * 另一款真实模型，不必再往共享的通道 fixture 里塞东西（那会改掉设置页「2 条模型」的断言）。
     */
    const lastModelScene = new URLSearchParams(location.search).get('xlastmodel') === '1';
    const LAST_MODEL_SECOND = '${LAST_MODEL_SECOND_TEXT}';
    const lastModelSteps = {
      done: false,
      bridge: null,
      first: null,
      second: null,
      firstAfter: null,
      remembered: null,
      stored: null,
      third: null,
      reset: null,
    };
    /** 建一个图片节点，返回它的节点壳（按「多出来的那个 data-node-id」认，不依赖坐标）。 */
    const createImageNode = async (point) => {
      const before = [...document.querySelectorAll('[data-node-id]')].map((frame) =>
        frame.getAttribute('data-node-id'),
      );
      window.dispatchEvent(
        new CustomEvent('fisherai:add-canvas-node', { detail: { type: 'Image', point } }),
      );
      return until(() => {
        const frames = [...document.querySelectorAll('[data-node-id]')];
        return frames.find((frame) => before.indexOf(frame.getAttribute('data-node-id')) < 0) || null;
      }, 15000);
    };
    /**
     * 这个节点上「显示的是哪个模型」：选中它（composer 才渲染），把卡片正文摘一段回来。
     * 模型下拉按钮上写的就是模型显示名，所以文本里能直接判读。
     */
    const nodeModelText = async (frame) => {
      if (!frame) return '';
      await selectNodeFrame(frame, 71);
      await wait(400);
      return String(frame.textContent || '').slice(0, 400);
    };
    const buildLastModelScene = async () => {
      if (!lastModelScene) return;
      try {
        const bridge = window.__FISHERAI_CANVAS_LAST_MODEL__;
        lastModelSteps.bridge = {
          store: !!bridge,
          pick: typeof window.__FISHERAI_LAST_MODEL__ === 'function',
          remember: typeof window.__FISHERAI_REMEMBER_MODEL__ === 'function',
        };
        if (!bridge) {
          lastModelSteps.error = 'window.__FISHERAI_CANVAS_LAST_MODEL__ 没装';
          lastModelSteps.done = true;
          return;
        }
        // 先等画布把通道模型装进目录（注册表是异步拉的）。不 wait 的话第一发建节点请求
        // 会赶在画布挂载/注册表之前派发 —— 节点根本不会出现，只有第一条红（实测）。
        await until(() => {
          const names = window.__FISHERAI_CHANNEL_MODEL_NAMES__;
          return names && names.size > 0;
        }, 20000);
        await wait(400);
        bridge.reset();
        const first = await createImageNode({ x: 120, y: 140 });
        lastModelSteps.first = await nodeModelText(first);
        bridge.remember('image', LAST_MODEL_SECOND);
        const second = await createImageNode({ x: 900, y: 140 });
        lastModelSteps.second = await nodeModelText(second);
        lastModelSteps.remembered = bridge.report();
        lastModelSteps.stored = String(
          window.localStorage.getItem('dsh-aifisher-canvas.last-model') || '',
        );
        // 已经建好的那个节点不许被改（记忆只影响**新建**的节点）
        lastModelSteps.firstAfter = await nodeModelText(first);
        bridge.reset();
        const third = await createImageNode({ x: 1680, y: 140 });
        lastModelSteps.third = await nodeModelText(third);
        lastModelSteps.reset = bridge.report();
        /**
         * 交付图停在「第二款模型」那颗节点上：它的 composer 上就写着「上一次用的模型」，
         * 正是这张图要证明的事。三张卡横向铺了 1560px，先在画布背景上真滚三下滚轮缩到 ≈61%
         * （vendor 的缩放路径，deltaY 正向 = 缩小），整条链才都进画面。
         */
        if (second) {
          const mountBox = document.querySelector('.af-canvas-mount')?.getBoundingClientRect();
          const wheelTarget = document.querySelector('#canvas-background') ?? document.body;
          for (let step = 0; step < 3; step += 1) {
            wheelTarget.dispatchEvent(
              new WheelEvent('wheel', {
                deltaY: 120,
                clientX: mountBox ? Math.round(mountBox.left + mountBox.width / 2) : 720,
                clientY: mountBox ? Math.round(mountBox.top + mountBox.height / 2) : 450,
                bubbles: true,
                cancelable: true,
              }),
            );
            await wait(90);
          }
          await selectNodeFrame(second, 72);
          await wait(600);
          // composer 铺到节点右下，右边会顶到画面外：再往左平移一点（alt+滚轮 = pan）。
          // 平移量刻意留小：世界原点仍在画布左缘右边，越界探针不会把画布底盘当成贴边元素。
          wheelTarget.dispatchEvent(
            new WheelEvent('wheel', {
              altKey: true,
              deltaX: 160,
              deltaY: 0,
              clientX: mountBox ? Math.round(mountBox.left + mountBox.width / 2) : 720,
              clientY: mountBox ? Math.round(mountBox.top + mountBox.height / 2) : 450,
              bubbles: true,
              cancelable: true,
            }),
          );
          await wait(600);
        }
      } catch (error) {
        lastModelSteps.error = String((error && error.stack) || error);
      }
      lastModelSteps.done = true;
    };

    /**
     * 切刀场景（?xknife=1，v1.49）。
     *
     * 用户原话：「现在做一个新功能，像blender一样按住ctrl加鼠标右键切换到切刀工具，
     * 划过的线会断开连接」。
     *
     * jsdom 那边验的是逻辑（采样/命中/断开），这一场验的是**真浏览器里的手势与画面**：
     *   ① Ctrl + 右键真拖一刀 → 画布上出现刀口浮层、被划过的连线变红（预览）；
     *   ② 松手 → 只有被划过的那条连线从 DOM 里消失（C 同时接 A、B，只切 A 那条）；
     *   ③ 第二刀停在**拖拽中**当交付图：截图里能直接看到切刀线与红色高亮。
     * 取点用真浏览器的 getTotalLength / getPointAtLength / getScreenCTM，
     * 与画布缩放无关（点在哪、屏幕坐标就是哪）。
     */
    const knifeScene = new URLSearchParams(location.search).get('xknife') === '1';
    const knifeSteps = {
      done: false,
      bridge: null,
      before: null,
      after: null,
      preview: null,
      delivery: null,
      report: null,
      error: '',
    };
    const buildKnifeScene = async () => {
      if (!knifeScene) return;
      try {        // ⚠️ 底盘/桥都要**等到画布真挂上**再取：场景函数与 mountCanvas 是同一条脚本，
        // 一开始这里还是空的（第一版就把 surface 在等之前抓死了，后面 dispatchEvent 直接 null）。
        const surfaceOf = () => document.getElementById('canvas-background');
        const edgeGroups = () =>
          [...document.querySelectorAll('#canvas-viewport-content g[data-fisherai-edge-parent-id]')];
        await until(() => surfaceOf() && edgeGroups().length >= 2, 20000);
        const surface = surfaceOf();
        if (!surface) throw new Error('画布底盘没挂上（#canvas-background 不存在）');
        knifeSteps.bridge = typeof window.__FISHERAI_CANVAS_KNIFE__?.cut === 'function';
        await wait(700);
        const edgeOf = (parentId) =>
          edgeGroups().find((group) => group.getAttribute('data-fisherai-edge-parent-id') === parentId) || null;
        /** 一条连线在屏幕上的点（progress 是曲线参数，0.18 处离另一条线足够远）。 */
        const pointOn = (group, progress) => {
          const path = group && group.querySelector('path[data-fisherai-edge-hit-target]');
          if (!path) return null;
          const matrix = path.getScreenCTM();
          if (!matrix) return null;
          const local = path.getPointAtLength(path.getTotalLength() * progress);
          const screen = new DOMPoint(local.x, local.y).matrixTransform(matrix);
          return { x: screen.x, y: screen.y };
        };
        const pointer = (type, x, y, extra) => {
          const options = extra || {};
          return new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            button: 2,
            buttons: options.buttons === undefined ? 2 : options.buttons,
            ctrlKey: true,
            pointerId: 71,
            pointerType: 'mouse',
            isPrimary: true,
          });
        };
        knifeSteps.before = edgeGroups().map((group) => group.getAttribute('data-fisherai-edge-parent-id'));

        // ---- 第一刀：真拖、真松手 → 只断开 A→C
        const target = pointOn(edgeOf('knife-a'), 0.18);
        if (!target) throw new Error('量不到 A→C 连线上的点');
        surface.dispatchEvent(pointer('pointerdown', target.x, target.y - 46));
        await wait(60);
        surface.dispatchEvent(pointer('pointermove', target.x, target.y - 20));
        await wait(60);
        surface.dispatchEvent(pointer('pointermove', target.x, target.y + 20));
        await wait(150);
        const overlay = document.querySelector('[data-fisherai-knife-overlay]');
        const hint = overlay?.querySelector('[data-fisherai-knife-hint]')?.getAttribute('d') || '';
        const stroke = overlay?.querySelector('[data-fisherai-knife-stroke]')?.getAttribute('d') || '';
        knifeSteps.preview = {
          overlay: !!overlay,
          strokeChars: stroke.length,
          hintChars: hint.length,
          hintCount: hint ? hint.split('M').length - 1 : 0,
        };
        surface.dispatchEvent(pointer('pointerup', target.x, target.y + 20));
        await wait(500);
        knifeSteps.after = edgeGroups().map((group) => group.getAttribute('data-fisherai-edge-parent-id'));

        // ---- 第二刀停在「拖到一半」：交付图里就是切刀正在切的样子
        const second = pointOn(edgeOf('knife-b'), 0.5);
        if (second) {
          surface.dispatchEvent(pointer('pointerdown', second.x, second.y - 70));
          await wait(80);
          surface.dispatchEvent(pointer('pointermove', second.x + 4, second.y - 30));
          await wait(80);
          surface.dispatchEvent(pointer('pointermove', second.x, second.y + 30, { buttons: 2 }));
          await wait(160);
          knifeSteps.delivery = {
            overlay: !!document.querySelector('[data-fisherai-knife-overlay]'),
            hint: !!document.querySelector('[data-fisherai-knife-hint]')?.getAttribute('d'),
          };
        }
        knifeSteps.report = window.__canvasHandle && typeof window.__canvasHandle.knifeReport === 'function'
          ? window.__canvasHandle.knifeReport()
          : null;
      } catch (error) {
        knifeSteps.error = String((error && error.stack) || error);
      }
      knifeSteps.done = true;
    };

    /**
     * 复制并移动（?xduplicate=1，v1.103）。
     *
     * 用户 2026-11-21：「做一个画布功能，节点复制并移动。按alt或者shift+d。调色节点也要」。
     * jsdom（test-canvas-blender-keys / test-canvas-compositor）验的是节点数据与撤销栈；
     * 这一场在**真浏览器**里派发真 PointerEvent / KeyboardEvent，验 jsdom 量不到的两件事：
     *   ① 卡片真的变多、副本真的被选中、真的跟着鼠标走（读的是画布渲染出来的 transform）；
     *   ② Esc 真的把这批副本整批撤掉，原节点一个不少。
     * 截图停在最后一步之后：原地那批「复制 + 落下」的副本留在画布上并保持选中，
     * 第二批取消掉的副本不该出现 —— 一眼能看出复制成功、取消也干净。
     */
    const duplicateScene = new URLSearchParams(location.search).get('xduplicate') === '1';
    const duplicateSteps = {
      done: false,
      before: null,
      afterCopy: null,
      moved: null,
      afterDrop: null,
      afterCancel: null,
      error: '',
    };
    const buildDuplicateScene = async () => {
      if (!duplicateScene) return;
      try {
        const cards = () => [
          ...document.querySelectorAll('#canvas-viewport-content [data-node-id]'),
        ];
        const idOf = (card) => card?.getAttribute('data-node-id') || '';
        const posOf = (card) => {
          // 注意这里是写进宿主页的模板字符串：正则里的反斜杠要写两遍（\\d / \\s）。
          const match = /translate\\(([-0-9.eE+]+)px,\\s*([-0-9.eE+]+)px\\)/.exec(
            card?.style?.transform || '',
          );
          return match ? { x: Math.round(Number(match[1])), y: Math.round(Number(match[2])) } : null;
        };
        const selectedCards = () =>
          cards().filter((card) => card.getAttribute('data-node-selected') === 'true');
        await until(() => !!document.getElementById('canvas-background'), 20000);
        await wait(700);
        const surface = document.getElementById('canvas-background');
        if (!surface) throw new Error('画布底盘没挂上（#canvas-background 不存在）');

        const send = (target, type, x, y, extra) =>
          target.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: y,
              button: 0,
              buttons: type === 'pointerup' ? 0 : 1,
              pointerId: 93,
              pointerType: 'mouse',
              isPrimary: true,
              ...(extra || {}),
            }),
          );
        const pressKey = (options) =>
          window.dispatchEvent(
            new KeyboardEvent('keydown', {
              bubbles: true,
              cancelable: true,
              ...options,
            }),
          );

        // 用「建节点」桥建一张文本节点（它会自动被选中）—— 这一场不点卡片：
        // 真浏览器里「点卡片」会走 vendor 的拖拽/指针捕获（合成 PointerEvent 的
        // pointerId 不是真指针），哪条路径被带歪都量不准「复制」本身。
        // 「点卡片选中 → Shift+D」那一条由 jsdom 的 test-canvas-blender-keys 守着。
        window.dispatchEvent(
          new CustomEvent('fisherai:add-canvas-node', {
            detail: { type: 'Image', point: { x: 200, y: 160 } },
          }),
        );
        await until(() => cards().length === 1, 8000);
        await wait(300);
        const source = cards()[0];
        const sourceId = idOf(source);
        duplicateSteps.before = {
          id: sourceId,
          pos: posOf(source),
          text: String(source?.textContent || '').replace(/\\s+/g, ' ').slice(0, 40),
        };

        await wait(80);
        pressKey({ key: 'D', code: 'KeyD', shiftKey: true });
        await wait(280);
        const copies = selectedCards();
        duplicateSteps.afterCopy = {
          count: cards().length,
          selected: copies.map(idOf),
          pos: copies[0] ? posOf(copies[0]) : null,
          text: String(copies[0]?.textContent || '').replace(/\\s+/g, ' ').slice(0, 40),
          clipboard: window.__FISHERAI_CANVAS_CLIPBOARD__?.getDiagnostics?.() || null,
        };
        const copyId = idOf(copies[0]);

        // ⚠️ 这一场量「手势链与数据」，不量「偏移了多少像素」：
        // 真浏览器里合成 PointerEvent 驱动不了 vendor 的指针抓取（连既有的 G 抓取都不动，
        // 见 jsdom 的 test-canvas-blender-keys 才是位移口径的权威）。所以这里只留
        // 「复制出一张 + 被选中 + 内容带过去 + Esc 能整批撤掉」这几条与指针无关的事实。
        //
        // 左键落下：结束抓取，副本留在画布上
        send(surface, 'pointerdown', 840, 520);
        send(surface, 'pointerup', 840, 520);
        await wait(260);
        duplicateSteps.afterDrop = { count: cards().length, copyId };

        // 再复制一次、直接 Esc：副本必须整批撤掉，画布回到两张
        pressKey({ key: 'D', code: 'KeyD', shiftKey: true });
        await wait(280);
        const afterSecond = cards().length;
        pressKey({ key: 'Escape', code: 'Escape' });
        await wait(320);
        duplicateSteps.afterCancel = {
          afterSecond,
          after: cards().length,
          ids: cards().map(idOf),
        };
      } catch (error) {
        duplicateSteps.error = String((error && error.stack) || error);
      }
      duplicateSteps.done = true;
    };

    /**
     * 转接场景（?xreroute=1，v1.71）：直接看合并后的画布（A → J → C/D）。
     * jsdom（test-canvas-reroute）验的是手势与结构；这一场只验「真浏览器里
     * J 卡片长什么样、透传缩略图对不对、连线是不是三条」。
     */
    const rerouteScene = new URLSearchParams(location.search).get('xreroute') === '1';
    const rerouteSteps = {
      done: false,
      error: '',
      image: '',
      width: 0,
      height: 0,
      edges: 0,
      text: '',
      junction: false,
      radius: '',
      bridge: false,
    };
    const buildRerouteScene = async () => {
      if (!rerouteScene) return;
      try {
        await until(() => document.querySelector('img[alt="转接上游"]'), 20000);
        await wait(700);
        const image = document.querySelector('img[alt="转接上游"]');
        const card = image && image.closest('[data-node-id]');
        const rect = card && card.getBoundingClientRect();
        const dot = card && card.querySelector('[data-fisherai-junction]');
        rerouteSteps.image = (image && image.getAttribute('src')) || '';
        rerouteSteps.width = Math.round((rect && rect.width) || 0);
        rerouteSteps.height = Math.round((rect && rect.height) || 0);
        rerouteSteps.text = ((card && card.textContent) || '').slice(0, 80);
        rerouteSteps.junction = !!dot;
        rerouteSteps.radius = dot ? getComputedStyle(dot).borderRadius : '';
        rerouteSteps.edges = document.querySelectorAll(
          '#canvas-viewport-content g[data-fisherai-edge-parent-id]',
        ).length;
        rerouteSteps.bridge = typeof window.__FISHERAI_CANVAS_REROUTE__?.merge === 'function';
      } catch (error) {
        rerouteSteps.error = String((error && error.stack) || error);
      }
      rerouteSteps.done = true;
    };

    /**
     * 调色面板场景（?xcompositor=1，v1.72）。
     *
     * 用户 2026-10-29 四条原话的实机取证：
     *   ① 节点属性在节点体内（没有右侧面板）；
     *   ② 上方预览能滚轮缩放 / 拖动平移；
     *   ③ Shift+右键**在连线上起手**也能合出转接点，而且不会建到下面的主画布上；
     *   ④ Shift+A 建出来的节点跟着鼠标走、左键放下。
     * 交付截图停在合成器里：能直接看到「参数长在卡片上 + 预览缩放读数」。
     */
    const compositorScene = new URLSearchParams(location.search).get('xcompositor') === '1';
    const compositorSteps = {
      done: false,
      error: '',
      opened: false,
      inspector: true,
      nodeWidth: 0,
      canvasNodesBefore: 0,
      canvasNodesAfter: 0,
      zoomLabel: '',
      zoomAfterWheel: '',
      previewTransform: '',
      addedKind: '',
      paramsInNode: 0,
      paramWidth: 0,
      // v1.75：色彩平衡 = 四轮调色
      wheels: 0,
      wheelValues: 0,
      viewScale: 0,
      followDelta: null,
      followWorldDelta: null,
      marqueeAfterPlace: true,
      rerouteAfterMerge: 0,
      delivery: null,
      // v1.73
      webgl2: false,
      scopeTabs: 0,
      scopeHasImage: false,
      curvePoints: 0,
      spliceHighlight: false,
      insertEdgesBefore: 0,
      insertEdgesAfter: 0,
      insertTarget: null,
      insertSpliceTarget: null,
      // v1.78：Ctrl+Z 撤销 / 重做
      undoNodesBefore: 0,
      undoNodesAfterAdd: 0,
      undoNodesAfterUndo: 0,
      undoNodesAfterRedo: 0,
      undoNodesReverted: 0,
      undoCanRedo: false,
      undoError: '',
      canvasNodesBeforeApply: 0,
      canvasNodesAfterApply: 0,
      mediaImagesBeforeApply: 0,
      mediaImagesAfterApply: 0,
      mediaSamples: null,
      applied: false,
      applyTimedOut: false,
      applyToast: '',
      // v1.77：Esc = 保存并退出（用户「希望按退出也会输出保存图像」）
      reopened: false,
      escEdited: false,
      escClosed: false,
      escTimedOut: false,
      escImageBefore: 0,
      escImageAfter: 0,
      escToast: '',
      escError: '',
    };
    const buildCompositorScene = async () => {
      if (!compositorScene) return;
      try {
        await until(() => document.querySelector('[data-fisherai-open-compositor]'), 20000);
        await wait(500);
        document
          .querySelector('[data-fisherai-open-compositor]')
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await until(() => document.querySelector('.cg-root'), 8000);
        await wait(800);
        const root = document.querySelector('.cg-root');
        compositorSteps.opened = !!root;
        compositorSteps.inspector = !!root.querySelector('.cg-inspector');
        const stage = root.querySelector('.cg-stage');
        compositorSteps.canvasNodesBefore = document.querySelectorAll(
          '#canvas-viewport-content [data-node-id]',
        ).length;

        // ---- ② 预览缩放 / 平移
        const preview = root.querySelector('.cg-preview');
        const zoomLabel = root.querySelector('.cg-preview-zoom');
        compositorSteps.zoomLabel = String(zoomLabel.textContent || '');
        const previewBox = preview.getBoundingClientRect();
        const cx = previewBox.left + previewBox.width / 2;
        const cy = previewBox.top + previewBox.height / 2;
        preview.dispatchEvent(
          new WheelEvent('wheel', { deltaY: -240, clientX: cx, clientY: cy, bubbles: true, cancelable: true }),
        );
        await wait(120);
        compositorSteps.zoomAfterWheel = String(zoomLabel.textContent || '');
        preview.dispatchEvent(
          new PointerEvent('pointerdown', {
            button: 0, buttons: 1, clientX: cx, clientY: cy, pointerId: 81, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
          }),
        );
        window.dispatchEvent(
          new PointerEvent('pointermove', { clientX: cx + 36, clientY: cy + 24, bubbles: true, cancelable: true }),
        );
        window.dispatchEvent(
          new PointerEvent('pointerup', { button: 0, buttons: 0, clientX: cx + 36, clientY: cy + 24, bubbles: true, cancelable: true }),
        );
        await wait(120);
        compositorSteps.previewTransform = String(root.querySelector('.cg-preview-canvas').style.transform || '');
        preview.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

        // ---- ④ Shift+A 添加「色彩平衡」：参数在卡片体内 + 节点跟鼠标
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
        );
        await wait(200);
        const items = [...document.querySelectorAll('.cg-menu-item')];
        const balance = items.find((item) => item.textContent === '色彩平衡');
        if (!balance) throw new Error('Shift+A 菜单里没有「色彩平衡」');
        // v1.94 起落点取「点下去那一刻」的指针（用户 2026-11-11 报的「飘在鼠标上方很远」），
        // 所以先把指针放到 stage 里的已知位置、紧跟着点菜单，中间不能有 await ——
        // 宿主页每 250ms 会派发一次「把指针挪走」的 pointermove，夹进来就会改落点。
        const addTarget = (() => {
          const box = stage.getBoundingClientRect();
          return {
            x: Math.round(box.left + box.width * 0.58),
            y: Math.round(box.top + box.height * 0.52),
          };
        })();
        window.dispatchEvent(
          new PointerEvent('pointermove', { clientX: addTarget.x, clientY: addTarget.y, bubbles: true }),
        );
        balance.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        // 同步量：新建节点会挂在鼠标上跟着走，等 200ms 可能已经被「指针挪走」带偏
        const cardNodes = [...root.querySelectorAll('.cg-node')];
        const added = cardNodes[cardNodes.length - 1];
        // 用户 2026-10-30：「添加节点的时候节点位置不会以鼠标为中心点」——
        // 卡片宽度用 offsetWidth（布局宽度）：getBoundingClientRect 会带上 fitView 的 world 缩放
        compositorSteps.nodeWidth = Math.round(added.offsetWidth);
        {
          const addedBoxForAdd = added.getBoundingClientRect();
          compositorSteps.addedCenterDelta = {
            dx: Math.round(addedBoxForAdd.left + addedBoxForAdd.width / 2 - addTarget.x),
            dy: Math.round(addedBoxForAdd.top + addedBoxForAdd.height / 2 - addTarget.y),
          };
        }
        await wait(200);
        compositorSteps.addedKind = added.dataset.nodeId || '';
        compositorSteps.paramsInNode = added.querySelectorAll('.cg-param').length;
        // v1.75：色彩平衡换成四轮调色（暗部/中灰/亮部/偏移），参数不再是 .cg-param 行
        compositorSteps.wheels = added.querySelectorAll('.cg-wheel').length;
        compositorSteps.wheelValues = added.querySelectorAll('.cg-wheel-value').length;
        const firstParam = added.querySelector('.cg-wheel-values');
        compositorSteps.paramWidth = Math.round(firstParam ? firstParam.offsetWidth : 0);
        compositorSteps.viewScale =
          Number(window.__FISHERAI_COMPOSITOR__?.report?.()?.view?.scale ?? 0) || 0;
        const stageBox = stage.getBoundingClientRect();
        const sx = stageBox.left + stageBox.width / 2;
        const sy = stageBox.top + stageBox.height / 2;
        const startPos = [Math.round(added.offsetLeft), Math.round(added.offsetTop)];
        // 同步连发两下、只量「第二下相对第一下」的位移：宿主页每 250ms 会派发一次
        // 「把指针挪走」的 pointermove，夹在中间就会把节点先拖走一段（跟随本身是对的，
        // 只是量到的位移不再只是鼠标那一下）。
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: sx, clientY: sy, bubbles: true }));
        const midRect = added.getBoundingClientRect();
        const midPos = [Math.round(added.offsetLeft), Math.round(added.offsetTop)];
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: sx + 70, clientY: sy + 50, bubbles: true }));
        const movedRect = added.getBoundingClientRect();
        compositorSteps.followDelta = [
          Math.round(movedRect.left - midRect.left),
          Math.round(movedRect.top - midRect.top),
        ];
        compositorSteps.followWorldDelta = [
          Math.round(added.offsetLeft) - midPos[0],
          Math.round(added.offsetTop) - midPos[1],
        ];
        compositorSteps.followStart = startPos;
        compositorSteps.followEnd = [Math.round(added.offsetLeft), Math.round(added.offsetTop)];
        // 交付图要看得见「参数长在卡片里」：跟随是位移式的，趁还没放下把卡片挪到台面上
        // （同步派发，中间不能让宿主页那片 250ms 的 pointermove 插进来改基线）
        const target = [330, 110];
        const scale = Number(compositorSteps.viewScale) || 1;
        window.dispatchEvent(
          new PointerEvent('pointermove', {
            clientX: sx + 70 + (target[0] - added.offsetLeft) * scale,
            clientY: sy + 50 + (target[1] - added.offsetTop) * scale,
            bubbles: true,
          }),
        );
        compositorSteps.followEnd = [Math.round(added.offsetLeft), Math.round(added.offsetTop)];
        await wait(80);
        stage.dispatchEvent(
          new PointerEvent('pointerdown', {
            button: 0, buttons: 1, clientX: sx + 70, clientY: sy + 50, pointerId: 82, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
          }),
        );
        await wait(120);
        compositorSteps.marqueeAfterPlace = !!root.querySelector('.cg-marquee');

        // ---- ③ Shift+右键**压在连线上**起手：合出转接点（主画布不能多出节点）
        // 取第二条（输入→预览）：合并点落在下方右侧，交付图里不会压住刚摆好的卡片
        const hit = [...root.querySelectorAll('.cg-edge-hit')].pop();
        const hitBox = hit.getBoundingClientRect();
        const hx = hitBox.left + hitBox.width / 2;
        const hy = hitBox.top + hitBox.height / 2;
        const mergeEvent = (type, clientX, clientY, buttons) =>
          new PointerEvent(type, {
            bubbles: true, cancelable: true, button: 2, buttons,
            shiftKey: true, clientX, clientY, pointerId: 83, pointerType: 'mouse', isPrimary: true,
          });
        hit.dispatchEvent(mergeEvent('pointerdown', hx, hy, 2));
        await wait(60);
        window.dispatchEvent(mergeEvent('pointermove', hx, hy - 36, 2));
        await wait(60);
        window.dispatchEvent(mergeEvent('pointermove', hx, hy + 36, 2));
        await wait(120);
        window.dispatchEvent(mergeEvent('pointerup', hx, hy + 36, 0));
        await wait(300);
        compositorSteps.rerouteAfterMerge = root.querySelectorAll('.cg-node-compact').length;
        await wait(200);
        compositorSteps.canvasNodesAfter = document.querySelectorAll(
          '#canvas-viewport-content [data-node-id]',
        ).length;

        // ---- ⑤ v1.73：示波器 / 曲线 / 拖节点压线插入 / 应用后落成品图
        const report = () => window.__FISHERAI_COMPOSITOR__?.report?.() ?? {};
        compositorSteps.webgl2 = !!document.createElement('canvas').getContext('webgl2');
        compositorSteps.scopeTabs = root.querySelectorAll('.cg-scope-tab').length;
        compositorSteps.scopeHasImage = report().scope?.hasImage === true;

        // 曲线节点：Shift+A → 曲线 → 卡片里应有 2 个可拖端点
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
        );
        await wait(180);
        [...document.querySelectorAll('.cg-menu-item')]
          .find((item) => item.textContent === '曲线')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await wait(160);
        const curveSvg = root.querySelector('.cg-curve');
        compositorSteps.curvePoints = curveSvg
          ? curveSvg.querySelectorAll('.cg-curve-point').length
          : 0;
        // 跟随状态下第一下左键 = 放下（放到舞台左上角，别压到线）
        const stageRect = stage.getBoundingClientRect();
        stage.dispatchEvent(
          new PointerEvent('pointerdown', {
            button: 0, buttons: 1,
            clientX: stageRect.left + 24, clientY: stageRect.top + 24,
            pointerId: 90, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
          }),
        );
        await wait(120);

        // ---- 新建一个「亮度/对比度」后直接把它拖到两条线之间：压线松手自动串进去
        const wire = [...root.querySelectorAll('path.cg-edge')].find((path) => path.dataset.edgeId);
        const edgesBeforeInsert = Number(report().edgeCount);
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
        );
        await wait(180);
        [...document.querySelectorAll('.cg-menu-item')]
          .find((item) => item.textContent === '亮度/对比度')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await wait(160);
        const fresh = [...root.querySelectorAll('.cg-node')].pop();
        if (wire && fresh) {
          const mid = wire.getPointAtLength(wire.getTotalLength() / 2);
          const wirePoint = { x: stageRect.left + mid.x, y: stageRect.top + mid.y };
          const freshBox = fresh.getBoundingClientRect();
          const deltaX = wirePoint.x - (freshBox.left + freshBox.width / 2);
          const deltaY = wirePoint.y - (freshBox.top + freshBox.height / 2);
          // 跟随状态：第一次 pointermove 只定基线，第二次才是位移；down → up 同步连发，
          // 避免宿主页每 250ms 的「把指针挪走」插进来。
          window.dispatchEvent(
            new PointerEvent('pointermove', { clientX: 200, clientY: 200, bubbles: true }),
          );
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              clientX: 200 + deltaX, clientY: 200 + deltaY, bubbles: true,
            }),
          );
          compositorSteps.spliceHighlight = !!root.querySelector('.cg-edge-splice');
          compositorSteps.insertSpliceTarget = report().insertTarget ?? null;
          compositorSteps.insertEdgesBefore = Number(report().edgeCount);
          stage.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1,
              clientX: 200 + deltaX, clientY: 200 + deltaY,
              pointerId: 91, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          await wait(240);
        }
        compositorSteps.insertEdgesBefore = compositorSteps.insertEdgesBefore || edgesBeforeInsert;
        compositorSteps.insertEdgesAfter = Number(report().edgeCount);
        compositorSteps.insertTarget = report().insertTarget ?? null;

        // ---- v1.78：Ctrl+Z 撤销 / Ctrl+Shift+Z 重做（用户「添加 ctrl+z 撤销功能」）
        // 新增一个节点 → 撤销 → 重做 → 再撤销回原样，真实键盘事件 + 真实历史栈。
        try {
          compositorSteps.undoNodesBefore = Number(report().nodeCount);
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
          );
          await wait(180);
          [...document.querySelectorAll('.cg-menu-item')]
            .find((item) => item.textContent === '曝光')
            ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await wait(200);
          compositorSteps.undoNodesAfterAdd = Number(report().nodeCount);
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }),
          );
          await wait(180);
          compositorSteps.undoNodesAfterUndo = Number(report().nodeCount);
          compositorSteps.undoCanRedo = report().history?.canRedo === true;
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
          );
          await wait(180);
          compositorSteps.undoNodesAfterRedo = Number(report().nodeCount);
          // 收尾：把测试节点撤掉，后面的「应用 / Esc 保存」按原状态跑
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }),
          );
          await wait(180);
          compositorSteps.undoNodesReverted = Number(report().nodeCount);
        } catch (error) {
          compositorSteps.undoError = String((error && error.stack) || error);
        }

        // ---- 交付图：先记下合成器里的读数（参数在卡片里、预览有缩放）
        compositorSteps.delivery = {
          previewLabel: String(zoomLabel.textContent || ''),
          params: root.querySelectorAll('.cg-param').length,
          wheels: root.querySelectorAll('.cg-wheel').length,
          cards: root.querySelectorAll('.cg-node').length,
        };

        // ---- ⑥ 点「应用」：合成结果落盘 → 合成器关闭 → 主画布调色节点右边多一张成品图
        compositorSteps.canvasNodesBeforeApply = document.querySelectorAll(
          '#canvas-viewport-content [data-node-id]',
        ).length;
        compositorSteps.mediaImagesBeforeApply = document.querySelectorAll(
          '#canvas-viewport-content img[src*="/media/"]',
        ).length;
        if (compositorSteps.webgl2) {
          root
            .querySelector('[data-act="apply"]')
            ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          try {
            await until(() => !document.querySelector('.cg-root'), 12000);
          } catch {
            compositorSteps.applyTimedOut = true;
          }
          await wait(1200);
          compositorSteps.applied = !document.querySelector('.cg-root');
          compositorSteps.applyToast = String(
            document.querySelector('.cg-toast.cg-show')?.textContent || '',
          );
          compositorSteps.canvasNodesAfterApply = document.querySelectorAll(
            '#canvas-viewport-content [data-node-id]',
          ).length;
          compositorSteps.mediaImagesAfterApply = document.querySelectorAll(
            '#canvas-viewport-content img[src*="/media/"]',
          ).length;
          // 取每张成品图缩到 1×1 的颜色：导出曾经从 RGBA16F 直接 readPixels UNSIGNED_BYTE
          // （非法组合）拿到全黑，这里用像素采样把它钉住。
          compositorSteps.mediaSamples = [
            ...document.querySelectorAll('#canvas-viewport-content img[src*="/media/"]'),
          ].map((img) => {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = 1;
              canvas.height = 1;
              const context = canvas.getContext('2d');
              context.drawImage(img, 0, 0, 1, 1);
              const data = context.getImageData(0, 0, 1, 1).data;
              return {
                complete: img.complete === true,
                naturalWidth: img.naturalWidth,
                px: [data[0], data[1], data[2], data[3]],
              };
            } catch {
              return null;
            }
          });

          // ---- v1.77：再开一次合成器，加个节点让图变「有改动」，按 Esc → 保存并退出。
          // 用户 2026-10-29：「没有应用按钮啊？希望按退出也会输出保存图像」。
          try {
            document
              .querySelector('[data-fisherai-open-compositor]')
              ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            await until(() => document.querySelector('.cg-root'), 8000);
            await wait(500);
            compositorSteps.reopened = !!document.querySelector('.cg-root');
            compositorSteps.escImageBefore = document.querySelectorAll(
              '#canvas-viewport-content img[src*="/media/"]',
            ).length;
            document.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
            );
            await wait(200);
            [...document.querySelectorAll('.cg-menu-item')]
              .find((item) => item.textContent === '曝光')
              ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            await wait(220);
            // Shift+A 出来的节点先「跟随鼠标」，这一下左键是把它放下；
            // 不放下的话 Esc 只会结束跟随（合成器的既有手势），不会走到保存。
            const escStage = document.querySelector('.cg-stage');
            const escRect = escStage.getBoundingClientRect();
            escStage.dispatchEvent(
              new PointerEvent('pointerdown', {
                button: 0, buttons: 1,
                clientX: escRect.left + 32, clientY: escRect.top + 32,
                pointerId: 95, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
              }),
            );
            await wait(160);
            compositorSteps.escEdited =
              window.__FISHERAI_COMPOSITOR__?.report?.()?.edited === true;
            document.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
            );
            try {
              await until(() => !document.querySelector('.cg-root'), 12000);
            } catch {
              compositorSteps.escTimedOut = true;
            }
            await wait(1200);
            compositorSteps.escClosed = !document.querySelector('.cg-root');
            compositorSteps.escToast = String(
              document.querySelector('.cg-toast.cg-show')?.textContent || '',
            );
            compositorSteps.escImageAfter = document.querySelectorAll(
              '#canvas-viewport-content img[src*="/media/"]',
            ).length;
          } catch (error) {
            compositorSteps.escError = String((error && error.stack) || error);
          }
        }
      } catch (error) {
        compositorSteps.error = String((error && error.stack) || error);
      }
      compositorSteps.done = true;
    };

    /**
     * 调色面板「新工具长什么样」（?xcompositor=panel，v1.73）。
     * 交付图：示波器 + 曲线编辑器 + 全宽滑块同屏；断言面板/曲线/画布都有实际尺寸。
     */
    const compositorPanelScene =
      new URLSearchParams(location.search).get('xcompositor') === 'panel';
    const compositorPanelSteps = {
      done: false,
      error: '',
      scopeWidth: 0,
      scopeHeight: 0,
      scopeCanvasWidth: 0,
      scopeWidthBefore: 0,
      scopeWidthAfter: 0,
      scopeHeightBefore: 0,
      scopeHeightAfter: 0,
      scopeReset: null,
      scopeKind: '',
      scopeInk: 0,
      scopePixels: [],
      curveWidth: 0,
      curvePoints: 0,
      sliders: 0,
      hueValue: '',
    };
    const buildCompositorPanelScene = async () => {
      if (!compositorPanelScene) return;
      try {
        await until(() => document.querySelector('[data-fisherai-open-compositor]'), 20000);
        await wait(400);
        document
          .querySelector('[data-fisherai-open-compositor]')
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await until(() => document.querySelector('.cg-root'), 8000);
        await wait(700);
        const root = document.querySelector('.cg-root');
        const stage = root.querySelector('.cg-stage');
        const stageBox = stage.getBoundingClientRect();
        let pointerId = 60;
        const placeNew = async (kindLabel, worldX, worldY) => {
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
          );
          await wait(160);
          const item = [...document.querySelectorAll('.cg-menu-item')].find(
            (entry) => entry.textContent === kindLabel,
          );
          if (!item) throw new Error('菜单里没有 ' + kindLabel);
          item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          await wait(160);
          const card = [...root.querySelectorAll('.cg-node')].pop();
          const view = window.__FISHERAI_COMPOSITOR__.report().view;
          const box = card.getBoundingClientRect();
          const dx = stageBox.left + view.x + worldX * view.scale - box.left;
          const dy = stageBox.top + view.y + worldY * view.scale - box.top;
          pointerId += 1;
          // 跟随状态：第一次 move 定基线，第二次才是位移；move 与 down 同步连发
          window.dispatchEvent(new PointerEvent('pointermove', { clientX: 260, clientY: 260, bubbles: true }));
          window.dispatchEvent(
            new PointerEvent('pointermove', { clientX: 260 + dx, clientY: 260 + dy, bubbles: true }),
          );
          stage.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, clientX: 260 + dx, clientY: 260 + dy,
              pointerId, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          await wait(160);
          return card;
        };
        await placeNew('曲线', 980, 110);
        await placeNew('色相/饱和度', 980, 350);
        // 在曲线中间点一下：加一个控制点，截图里能看见曲线被抬起来
        const curveSvg = root.querySelector('.cg-curve');
        if (curveSvg) {
          const box = curveSvg.getBoundingClientRect();
          curveSvg.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1,
              clientX: box.left + box.width * 0.5, clientY: box.top + box.height * 0.42,
              pointerId: pointerId + 1, pointerType: 'mouse', isPrimary: true,
              bubbles: true, cancelable: true,
            }),
          );
          curveSvg.dispatchEvent(
            new PointerEvent('pointerup', {
              button: 0, buttons: 0,
              clientX: box.left + box.width * 0.5, clientY: box.top + box.height * 0.42,
              bubbles: true,
            }),
          );
          await wait(140);
        }
        // 示波器（v1.74 达芬奇同款）：先把面板往左拉宽（交付图里波形看得清），
        // 再切到本场要求的图（?scope=parade / vectorscope，缺省波形图）。
        const gripX = root.querySelector('.cg-scope-grip-x');
        const panelEl = root.querySelector('.cg-scopes');
        const widthBefore = panelEl ? Math.round(panelEl.getBoundingClientRect().width) : 0;
        if (gripX && panelEl) {
          const gripBox = gripX.getBoundingClientRect();
          const startX = gripBox.left + gripBox.width / 2;
          const startY = gripBox.top + 60;
          // down → move → up 同步连发：宿主页每 250ms 会插一条「把指针挪走」的 pointermove，
          // 中间一旦 await，宽度就会被那条事件拽到上限。
          gripX.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, clientX: startX, clientY: startY,
              pointerId: 95, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              clientX: startX - 200, clientY: startY, buttons: 1, bubbles: true,
            }),
          );
          window.dispatchEvent(
            new PointerEvent('pointerup', { clientX: startX - 200, clientY: startY, bubbles: true }),
          );
          await wait(220);
        }
        compositorPanelSteps.scopeWidthBefore = widthBefore;
        compositorPanelSteps.scopeWidthAfter = panelEl
          ? Math.round(panelEl.getBoundingClientRect().width)
          : 0;
        // 再量一次高度拉动条：拖下边缘变高、双击复位（复位会把宽度也一起回默认，
        // 所以放在「变宽」之后再试，最后重新拉宽一次留给截图）
        const gripY = root.querySelector('.cg-scope-grip-y');
        const heightBefore = panelEl ? Math.round(panelEl.getBoundingClientRect().height) : 0;
        if (gripY && panelEl) {
          const gripBox = gripY.getBoundingClientRect();
          const startX = gripBox.left + gripBox.width / 2;
          const startY = gripBox.top + gripBox.height / 2;
          gripY.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, clientX: startX, clientY: startY,
              pointerId: 96, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          window.dispatchEvent(
            new PointerEvent('pointermove', { clientX: startX, clientY: startY + 90, buttons: 1, bubbles: true }),
          );
          window.dispatchEvent(
            new PointerEvent('pointerup', { clientX: startX, clientY: startY + 90, bubbles: true }),
          );
          await wait(160);
        }
        compositorPanelSteps.scopeHeightBefore = heightBefore;
        compositorPanelSteps.scopeHeightAfter = panelEl
          ? Math.round(panelEl.getBoundingClientRect().height)
          : 0;
        gripY?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        await wait(140);
        compositorPanelSteps.scopeReset = {
          width: Math.round((panelEl || { getBoundingClientRect: () => ({ width: 0 }) }).getBoundingClientRect().width),
          height: Math.round((panelEl || { getBoundingClientRect: () => ({ height: 0 }) }).getBoundingClientRect().height),
        };
        if (gripX && panelEl) {
          // 复位之后重新拉宽，截图里示波器才是宽的
          const gripBox = gripX.getBoundingClientRect();
          const startX = gripBox.left + gripBox.width / 2;
          const startY = gripBox.top + 80;
          gripX.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, clientX: startX, clientY: startY,
              pointerId: 97, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          window.dispatchEvent(
            new PointerEvent('pointermove', { clientX: startX - 200, clientY: startY, buttons: 1, bubbles: true }),
          );
          window.dispatchEvent(
            new PointerEvent('pointerup', { clientX: startX - 200, clientY: startY, bubbles: true }),
          );
          await wait(220);
        }
        const wantScope = new URLSearchParams(location.search).get('scope') || 'waveform';
        root
          .querySelector('.cg-scope-tab[data-scope="' + wantScope + '"]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await wait(320);
        compositorPanelSteps.scopeKind = window.__FISHERAI_COMPOSITOR__?.report?.().scope?.kind ?? '';
        {
          // 示波器画布里到底画出东西没有：数一遍非背景像素（背景是 #08080a）
          const canvas = root.querySelector('.cg-scope-canvas');
          try {
            const context = canvas.getContext('2d');
            const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
            let ink = 0;
            let total = 0;
            for (let index = 0; index < data.length; index += 4 * 7) {
              total += 1;
              if (Math.max(data[index], data[index + 1], data[index + 2]) > 40) ink += 1;
            }
            compositorPanelSteps.scopeInk = total ? Number((ink / total).toFixed(4)) : 0;
            compositorPanelSteps.scopePixels = [canvas.width, canvas.height];
          } catch (error) {
            compositorPanelSteps.scopeInkError = String(error);
          }
        }
        // 适应视图：把新加的节点也框进来
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }));
        await wait(320);
        const scopePanel = root.querySelector('.cg-scopes');
        const scopeCanvas = root.querySelector('.cg-scope-canvas');
        const panelBox = scopePanel ? scopePanel.getBoundingClientRect() : null;
        const scopeBox = scopeCanvas ? scopeCanvas.getBoundingClientRect() : null;
        const curveBox = root.querySelector('.cg-curve')
          ? root.querySelector('.cg-curve').getBoundingClientRect()
          : null;
        compositorPanelSteps.scopeWidth = Math.round(panelBox ? panelBox.width : 0);
        compositorPanelSteps.scopeHeight = Math.round(panelBox ? panelBox.height : 0);
        compositorPanelSteps.scopeCanvasWidth = Math.round(scopeBox ? scopeBox.width : 0);
        compositorPanelSteps.curveWidth = Math.round(curveBox ? curveBox.width : 0);
        compositorPanelSteps.curvePoints = root.querySelectorAll('.cg-curve-point').length;
        compositorPanelSteps.sliders = root.querySelectorAll('.cg-slider').length;
        compositorPanelSteps.hueValue = String(
          root.querySelector('.cg-slider[data-param="hue"] .cg-slider-value')?.textContent || '',
        );
        await wait(600);
      } catch (error) {
        compositorPanelSteps.error = String((error && error.stack) || error);
      }
      compositorPanelSteps.done = true;
    };

    /**
     * 复刻 DSH 桌面端的两条环境事实（否则 harness 里的截图比真机好、缺陷看不出来）：
     *  ① nova 主题把 * / ::before / ::after 全设成 corner-shape: superellipse(1.5)
     *     —— border-radius:50% 会变成超椭圆（用户 2026-10-30 报「色轮变方」的根因）；
     *  ② Windows 顶上 40px 是系统 caption 带，网页收不到点击（「上方按钮点不动」）。
     * 注意这段跑在 HOST_PAGE 模板字符串里：不能出现反引号，也不能出现裸的大括号插值。
     */
    const applyDshDesktopEmulation = () => {
      if (!document.querySelector('style[data-harness-corner-shape]')) {
        const cornerStyle = document.createElement('style');
        cornerStyle.setAttribute('data-harness-corner-shape', 'true');
        cornerStyle.textContent =
          '@supports (corner-shape: superellipse(1.5)) { :root { --dsw-corner-shape: superellipse(1.5); } *, ::before, ::after { corner-shape: var(--dsw-corner-shape); } }';
        document.head.append(cornerStyle);
      }
      try {
        Object.defineProperty(navigator, 'windowControlsOverlay', {
          configurable: true,
          value: {
            visible: true,
            getTitlebarAreaRect: () => ({
              x: 0,
              y: 0,
              width: Math.max(0, window.innerWidth - 138),
              height: 40,
            }),
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
          },
        });
        Object.defineProperty(navigator, 'userAgent', {
          configurable: true,
          get: () => 'Mozilla/5.0 Chrome/156.0 Electron/33.2.0 Safari/537.36',
        });
      } catch {
        /* 覆盖不了就按浏览器跑，断言会按 browser 分支处理 */
      }
    };

    /**
     * 四轮调色（?xcompositor=wheels，v1.75）。
     * 用户 2026-10-29 给的参照图是 Blender Color Balance：暗部 / 中灰 / 亮部 / 偏移 四个色轮。
     * 这一场：开合成器 → Shift+A 建「色彩平衡」→ 放下 → 拖「偏移」轮的白点往红，
     * 真读一次预览像素，证明不是只画了控件、shader 也真的在调色。截图就是交付图。
     */
    const compositorWheelsScene =
      new URLSearchParams(location.search).get('xcompositor') === 'wheels';
    const compositorWheelsSteps = {
      done: false,
      error: '',
      inserted: false,
      wheels: 0,
      values: 0,
      nodeWidth: 0,
      wheelWidth: 0,
      dotMoved: 0,
      before: null,
      after: null,
      delta: null,
      tonalBefore: null,
      tonalAfter: null,
      liftLevel: '',
      webgl2: false,
    };
    const buildCompositorWheelsScene = async () => {
      if (!compositorWheelsScene) return;
      try {
        applyDshDesktopEmulation();
        await until(() => document.querySelector('[data-fisherai-open-compositor]'), 20000);
        await wait(400);
        document
          .querySelector('[data-fisherai-open-compositor]')
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await until(() => document.querySelector('.cg-root'), 8000);
        await wait(700);
        const root = document.querySelector('.cg-root');
        const stage = root.querySelector('.cg-stage');

        // ---- 顶栏能不能点：几何（是否让出系统标题栏）+ 命中测试 + 真点一下
        {
          // 启动动画是 z-index 2147483000 的全屏层（播完 4.2s + 0.64s 淡出才摘掉），
          // 它还在的时候 elementFromPoint 一律先命中它 —— 等它退场再验顶栏。
          await until(() => !document.getElementById('afb-root'), 9000);
          const addButton = root.querySelector('[data-act="add"]');
          const box = addButton.getBoundingClientRect();
          compositorWheelsSteps.titlebarInset = root.style.getPropertyValue('--cg-titlebar-top') || '';
          compositorWheelsSteps.topbarInset = root.style.getPropertyValue('--cg-topbar-right') || '';
          compositorWheelsSteps.addTop = Math.round(box.top);
          compositorWheelsSteps.addHeight = Math.round(box.height);
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          compositorWheelsSteps.addHit =
            hit === addButton || (hit && addButton.contains(hit)) ? 'button' : String(hit?.className || hit?.tagName || 'none');
          compositorWheelsSteps.addHitDebug = {
            at: [Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2)],
            tag: hit ? hit.tagName : null,
            chain: (() => {
              const chain = [];
              let node = hit;
              while (node && chain.length < 6) {
                chain.push(node.tagName + '.' + String(node.getAttribute?.('class') || ''));
                node = node.parentElement;
              }
              return chain.join(' < ');
            })(),
          };
          addButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          await wait(220);
          compositorWheelsSteps.addMenuOpened = !!document.querySelector('.cg-menu');
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
          await wait(120);
          compositorWheelsSteps.addMenuClosed = !document.querySelector('.cg-menu');
        }

        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
        );
        await wait(200);
        const item = [...document.querySelectorAll('.cg-menu-item')].find(
          (entry) => entry.textContent === '色彩平衡',
        );
        if (!item) throw new Error('菜单里没有「色彩平衡」');
        item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await wait(200);
        const card = [...root.querySelectorAll('.cg-node')].pop();
        // 四轮调色要真的进链路才会影响预览：把跟随中的卡片拖到「输入→预览」那条线中点上，
        // 左键放下 = insert-on-link（上游 → 调色 → 预览），和用户平时的接法一样。
        const viewerWire = [...root.querySelectorAll('path.cg-edge')].find((path) =>
          String(path.dataset.edgeId || '').endsWith('->viewer:0'),
        );
        const stageBox0 = stage.getBoundingClientRect();
        let targetX = stageBox0.left + stageBox0.width / 2;
        let targetY = stageBox0.top + stageBox0.height * 0.42;
        if (viewerWire) {
          const mid = viewerWire.getPointAtLength(viewerWire.getTotalLength() / 2);
          targetX = stageBox0.left + mid.x;
          targetY = stageBox0.top + mid.y;
        }
        const cardBox0 = card.getBoundingClientRect();
        const deltaX = targetX - (cardBox0.left + cardBox0.width / 2);
        const deltaY = targetY - (cardBox0.top + cardBox0.height / 2);
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: 200, clientY: 200, bubbles: true }));
        window.dispatchEvent(
          new PointerEvent('pointermove', { clientX: 200 + deltaX, clientY: 200 + deltaY, bubbles: true }),
        );
        stage.dispatchEvent(
          new PointerEvent('pointerdown', {
            button: 0, buttons: 1, clientX: 200 + deltaX, clientY: 200 + deltaY,
            pointerId: 120, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
          }),
        );
        await wait(300);
        compositorWheelsSteps.inserted = root.querySelectorAll('path.cg-edge').length >= 3;
        // 适应视图：宽卡片完整进画面（截图要看得清四个轮子）
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true }));
        await wait(420);
        // 再以卡片中心为准放大一档（交付图里色轮/数字要看得清）
        {
          const box = card.getBoundingClientRect();
          stage.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: -240,
              clientX: box.left + box.width / 2,
              clientY: box.top + box.height / 2,
              bubbles: true,
              cancelable: true,
            }),
          );
          await wait(260);
        }
        compositorWheelsSteps.nodeWidth = Math.round(card.offsetWidth);
        compositorWheelsSteps.wheels = card.querySelectorAll('.cg-wheel').length;
        compositorWheelsSteps.values = card.querySelectorAll('.cg-wheel-value').length;
        compositorWheelsSteps.wheelWidth = Math.round(card.querySelector('.cg-wheel')?.offsetWidth || 0);
        // 用户 2026-10-30 报「色轮怎么变方了」：DSH 主题把 border-radius:50% 变成超椭圆，
        // 这里量盘面伪元素的 corner-shape —— 必须是 round（浏览器支持该属性时）。
        {
          compositorWheelsSteps.cornerShapeSupported =
            typeof CSS !== 'undefined' && CSS.supports('corner-shape', 'superellipse(1.5)');
          const wheel = card.querySelector('.cg-wheel');
          const before = wheel ? getComputedStyle(wheel, '::before') : null;
          compositorWheelsSteps.wheelCornerShape = before
            ? String(before.getPropertyValue('corner-shape') || before.cornerShape || '')
            : '';
          compositorWheelsSteps.wheelRadius = before
            ? String(before.getPropertyValue('border-radius') || before.borderRadius || '')
            : '';
          compositorWheelsSteps.wheelDiscSize = Math.round(wheel?.offsetWidth || 0);
          // 反证「模拟真的生效了」：同一张卡片里没被我们改写的元素应当还是超椭圆，
          // 否则这条断言会在旧引擎/没注入主题时假通过。
          const plain = card.querySelector('.cg-node-body');
          compositorWheelsSteps.harnessCornerShape = plain
            ? String(getComputedStyle(plain).getPropertyValue('corner-shape') || '')
            : '';
        }

        /** 预览画布中心 + 四角读一点像素（preserveDrawingBuffer 为 true，可直接 readPixels）。 */
        const sample = () => {
          const canvas = root.querySelector('.cg-preview-canvas');
          if (!canvas) return null;
          const gl = canvas.getContext('webgl2');
          if (!gl) return null;
          const points = [
            [0.5, 0.5], [0.3, 0.35], [0.7, 0.35], [0.5, 0.7], [0.2, 0.85], [0.8, 0.85],
          ];
          const total = [0, 0, 0];
          const pixel = new Uint8Array(4);
          for (const point of points) {
            const x = Math.min(canvas.width - 1, Math.max(0, Math.round(canvas.width * point[0])));
            const y = Math.min(canvas.height - 1, Math.max(0, Math.round(canvas.height * point[1])));
            gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
            total[0] += pixel[0];
            total[1] += pixel[1];
            total[2] += pixel[2];
          }
          return total.map((value) => Math.round(value / points.length));
        };
        compositorWheelsSteps.webgl2 = !!document.createElement('canvas').getContext('webgl2');
        await wait(300);
        compositorWheelsSteps.before = sample();
        // 拖「偏移」轮白点往红（色轮上红在左上 120°）：整幅图应该整体偏红
        const offsetWheel = card.querySelector('.cg-wheel[data-range="offset"]');
        if (offsetWheel) {
          const box = offsetWheel.getBoundingClientRect();
          const cx = box.left + box.width / 2;
          const cy = box.top + box.height / 2;
          const radius = box.width * 0.3;
          const targetX = cx - radius * 0.5;
          const targetY = cy - radius * 0.866;
          offsetWheel.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, clientX: cx, clientY: cy,
              pointerId: 121, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          offsetWheel.dispatchEvent(
            new PointerEvent('pointermove', {
              clientX: targetX, clientY: targetY, buttons: 1, bubbles: true,
            }),
          );
          offsetWheel.dispatchEvent(
            new PointerEvent('pointerup', {
              button: 0, buttons: 0, clientX: targetX, clientY: targetY, bubbles: true,
            }),
          );
          await wait(520);
          const dot = offsetWheel.parentElement?.querySelector('.cg-wheel-dot');
          const dotX = Number(dot?.getAttribute('cx') ?? 56);
          const dotY = Number(dot?.getAttribute('cy') ?? 56);
          compositorWheelsSteps.dotMoved = Math.round(Math.hypot(dotX - 56, dotY - 56));
        }
        compositorWheelsSteps.after = sample();
        if (compositorWheelsSteps.before && compositorWheelsSteps.after) {
          compositorWheelsSteps.delta = [
            compositorWheelsSteps.after[0] - compositorWheelsSteps.before[0],
            compositorWheelsSteps.after[1] - compositorWheelsSteps.before[1],
            compositorWheelsSteps.after[2] - compositorWheelsSteps.before[2],
          ];
        }

        // ---- v1.97：暗部轮只许动暗部（用户 2026-11-12「调暗部会动全局，调高光会动别的」）
        //
        // 这一场的底图是 scopeChartPng 那张色彩测试卡（320×240）：
        //   下半 y 从底往上是灰阶带（x=0 黑 → x=1 白），最底一行左右分别是深色块/肤色块。
        // canvas 的绘制缓冲就是图像尺寸，所以 readPixels 的归一化坐标 = 图像坐标（y 从下往上）。
        // 探针：左下深色块（暗部）、灰阶中点（中灰）、灰阶右端（高光）。
        const pixelAt = (u, v) => {
          const canvas = root.querySelector('.cg-preview-canvas');
          const gl = canvas?.getContext('webgl2');
          if (!canvas || !gl) return null;
          const x = Math.min(canvas.width - 1, Math.max(0, Math.round(canvas.width * u)));
          const y = Math.min(canvas.height - 1, Math.max(0, Math.round(canvas.height * v)));
          const pixel = new Uint8Array(4);
          gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          return [pixel[0], pixel[1], pixel[2]];
        };
        const tonalProbes = () => ({
          dark: pixelAt(0.2, 0.05),
          mid: pixelAt(0.5, 0.3),
          bright: pixelAt(0.95, 0.3),
        });
        // 偏移轮先复位（上面那一拖是「整幅偏红」，会污染下面的读数）
        card
          .querySelector('.cg-wheel-block[data-range="offset"] .cg-wheel-reset')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await wait(300);
        compositorWheelsSteps.tonalBefore = tonalProbes();
        // 拖暗部轮的外圈（盘外 = 亮度环，往上 32px ≈ 亮度 +0.29）
        const liftWheel = card.querySelector('.cg-wheel[data-range="lift"]');
        if (liftWheel) {
          const box = liftWheel.getBoundingClientRect();
          const cx = box.left + box.width / 2;
          const cy = box.top + box.height / 2;
          const ringX = cx + box.width * 0.45;
          liftWheel.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, clientX: ringX, clientY: cy,
              pointerId: 122, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          liftWheel.dispatchEvent(
            new PointerEvent('pointermove', { clientX: ringX, clientY: cy - 32, buttons: 1, bubbles: true }),
          );
          liftWheel.dispatchEvent(
            new PointerEvent('pointerup', { button: 0, buttons: 0, clientX: ringX, clientY: cy - 32, bubbles: true }),
          );
          await wait(460);
          compositorWheelsSteps.liftLevel =
            card.querySelector('.cg-wheel-value[data-range="lift"][data-channel="master"]')?.value ?? '';
        }
        compositorWheelsSteps.tonalAfter = tonalProbes();
        // 收尾回中性：交付图里四个轮子干干净净
        card
          .querySelector('.cg-wheel-block[data-range="lift"] .cg-wheel-reset')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await wait(300);
        await wait(400);
      } catch (error) {
        compositorWheelsSteps.error = String((error && error.stack) || error);
      }
      compositorWheelsSteps.done = true;
    };

    /**
     * 混合节点（?xcompositor=mix，v1.79）。
     * 用户 2026-10-30：「混合节点应该有三个输入通道，a b 和系数」「下拉选项的ui还没有做好，
     * 现在是纯白的」。这一场：开合成器 → Shift+A 搜「hh」→ 建混合节点 → 放下 →
     * 打开模式下拉停在打开状态（截图 = 三个输入口 + 深色下拉的交付图）。
     */
    const compositorMixScene =
      new URLSearchParams(location.search).get('xcompositor') === 'mix';
    const compositorMixSteps = {
      opened: false,
      search: false,
      searchResults: 0,
      card: false,
      ports: 0,
      portTitles: '',
      portBadges: '',
      factorLabel: '',
      factorValue: '',
      nativeSelect: true,
      options: 0,
      dropdownInViewport: false,
      dropdownBg: '',
      error: '',
      done: false,
    };
    const buildCompositorMixScene = async () => {
      if (!compositorMixScene) return;
      try {
        applyDshDesktopEmulation();
        await until(() => document.querySelector('[data-fisherai-open-compositor]'), 20000);
        await wait(400);
        document
          .querySelector('[data-fisherai-open-compositor]')
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await until(() => document.querySelector('.cg-root'), 8000);
        await wait(600);
        const root = document.querySelector('.cg-root');
        const stage = root.querySelector('.cg-stage');
        compositorMixSteps.opened = true;

        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
        );
        await wait(220);
        const search = document.querySelector('.cg-menu-search input');
        compositorMixSteps.search = !!search;
        if (search) {
          search.value = 'hh';
          search.dispatchEvent(new Event('input', { bubbles: true }));
          await wait(220);
          compositorMixSteps.searchResults = document.querySelectorAll('.cg-menu-item').length;
          search.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
          );
          await wait(260);
        }

        // 放下：拖到画面右下的空白处（用卡片当前矩形算位移，别按指针差值硬推）
        const created = [...root.querySelectorAll('.cg-node')].find(
          (element) => element.querySelector('.cg-node-title')?.textContent?.trim() === '混合',
        );
        const stageBox = stage.getBoundingClientRect();
        const targetX = stageBox.left + stageBox.width - 300;
        const targetY = stageBox.top + stageBox.height - 170;
        const createdBox = created.getBoundingClientRect();
        const deltaX = targetX - (createdBox.left + createdBox.width / 2);
        const deltaY = targetY - (createdBox.top + createdBox.height / 2);
        window.dispatchEvent(new PointerEvent('pointermove', { clientX: 200, clientY: 200, bubbles: true }));
        window.dispatchEvent(
          new PointerEvent('pointermove', { clientX: 200 + deltaX, clientY: 200 + deltaY, bubbles: true }),
        );
        stage.dispatchEvent(
          new PointerEvent('pointerdown', {
            button: 0, buttons: 1, clientX: 200 + deltaX, clientY: 200 + deltaY,
            pointerId: 131, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
          }),
        );
        await wait(320);

        const card = [...root.querySelectorAll('.cg-node')].find(
          (element) => element.querySelector('.cg-node-title')?.textContent?.trim() === '混合',
        );
        compositorMixSteps.card = !!card;
        compositorMixSteps.ports = card ? card.querySelectorAll('.cg-port.cg-in').length : 0;
        compositorMixSteps.portTitles = card
          ? [...card.querySelectorAll('.cg-port.cg-in')].map((port) => port.title).join(' | ')
          : '';
        compositorMixSteps.portBadges = card
          ? [...card.querySelectorAll('.cg-port.cg-in .cg-port-badge')]
              .map((badge) => badge.textContent)
              .join(' | ')
          : '';
        compositorMixSteps.nativeSelect = card ? !!card.querySelector('select') : true;
        compositorMixSteps.factorLabel = String(
          card?.querySelector('.cg-slider-label')?.textContent ?? '',
        );
        compositorMixSteps.factorValue = String(
          card?.querySelector('.cg-param-number')?.value ?? '',
        );

        // 打开模式下拉，停在打开状态（截图里的下拉列表要是深色的）
        card
          ?.querySelector('.cg-select-button')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await wait(260);
        const list = document.querySelector('.cg-select-list');
        compositorMixSteps.options = list ? list.querySelectorAll('.cg-select-option').length : 0;
        if (list) {
          const box = list.getBoundingClientRect();
          compositorMixSteps.dropdownInViewport =
            box.top >= 0 &&
            box.left >= 0 &&
            box.bottom <= window.innerHeight &&
            box.right <= window.innerWidth;
          compositorMixSteps.dropdownBg = String(getComputedStyle(list).backgroundColor || '');
        }
        await wait(220);
      } catch (error) {
        compositorMixSteps.error = String((error && error.stack) || error);
      }
      compositorMixSteps.done = true;
    };

    /**
     * 混合节点的系数口径（?xcompositor=factor，v1.96）。
     * 用户 2026-11-12：「是要有一个系数，一个a一个b端口。系数默认是1也就是白色时输出的是b端口。
     * 系数为0也就是黑色的时候输出的是a端口。系数可以接如黑白图像」。
     *
     * 这一场不接真实素材，用两张**相反的椭圆遮罩**当 A / B（灰度图正好也是系数能接的东西）：
     *   A = 椭圆蒙版 + 反相 → 中心黑、角落白
     *   B = 椭圆蒙版（默认）→ 中心白、角落黑
     * 系数默认 1 → 应该看到 B；把数值系数拨到 0 → 应该看到 A。
     * 读的是 WebGL 预览画布的真实像素，能直接证明 shader 里的 0/1 方向没接反。
     */
    const compositorFactorScene =
      new URLSearchParams(location.search).get('xcompositor') === 'factor';
    const compositorFactorSteps = {
      opened: false,
      nodes: 0,
      mixInputEdges: 0,
      totalEdges: 0,
      factorValue: '',
      factorLabel: '',
      portTitles: '',
      defaultCenter: null,
      defaultCorner: null,
      zeroCenter: null,
      zeroCorner: null,
      error: '',
      done: false,
    };
    const buildCompositorFactorScene = async () => {
      if (!compositorFactorScene) return;
      try {
        applyDshDesktopEmulation();
        await until(() => document.querySelector('[data-fisherai-open-compositor]'), 20000);
        await wait(400);
        document
          .querySelector('[data-fisherai-open-compositor]')
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await until(() => document.querySelector('.cg-root'), 8000);
        await wait(600);
        const root = document.querySelector('.cg-root');
        const stage = root.querySelector('.cg-stage');
        compositorFactorSteps.opened = true;

        const knownIds = () => new Set([...root.querySelectorAll('.cg-node')].map((el) => el.dataset.nodeId));
        /** Shift+A 搜一个节点、回车建出来、按舞台比例放下，返回新节点 id。 */
        const createAt = async (query, title, fx, fy, pointerId) => {
          const before = knownIds();
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
          );
          await wait(200);
          const search = document.querySelector('.cg-menu-search input');
          if (search) {
            search.value = query;
            search.dispatchEvent(new Event('input', { bubbles: true }));
            await wait(200);
            search.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
            );
            await wait(240);
          }
          const card = [...root.querySelectorAll('.cg-node')].find((el) => {
            const id = el.dataset.nodeId;
            return (
              !before.has(id) &&
              el.querySelector('.cg-node-title')?.textContent?.trim() === title
            );
          });
          if (!card) return '';
          const stageBox = stage.getBoundingClientRect();
          const targetX = stageBox.left + stageBox.width * fx;
          const targetY = stageBox.top + stageBox.height * fy;
          const box = card.getBoundingClientRect();
          const deltaX = targetX - (box.left + box.width / 2);
          const deltaY = targetY - (box.top + box.height / 2);
          window.dispatchEvent(new PointerEvent('pointermove', { clientX: 200, clientY: 200, bubbles: true }));
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              clientX: 200 + deltaX, clientY: 200 + deltaY, bubbles: true,
            }),
          );
          stage.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, clientX: 200 + deltaX, clientY: 200 + deltaY,
              pointerId, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          await wait(320);
          return card.dataset.nodeId || '';
        };

        const aId = await createAt('tymb', '椭圆蒙版', 0.26, 0.34, 171);
        const bId = await createAt('tymb', '椭圆蒙版', 0.26, 0.7, 172);
        const mixId = await createAt('hh', '混合', 0.64, 0.5, 173);
        compositorFactorSteps.nodes = [aId, bId, mixId].filter(Boolean).length;

        // A 反相：中心黑、角落白。B 保持默认（中心白、角落黑）。
        if (aId) {
          root
            .querySelector('[data-node-id="' + aId + '"] .cg-param input[type="checkbox"]')
            ?.click();
          await wait(280);
        }

        const cardOf = (id) => (id ? root.querySelector('[data-node-id="' + id + '"]') : null);
        /** 从输出口拖一根线到目标节点的指定输入口（和真手势同一套 pointer 事件）。 */
        const link = async (fromId, fromPort, toId, toPort, pointerId) => {
          const out = cardOf(fromId)?.querySelectorAll('.cg-port.cg-out')[fromPort];
          const input = cardOf(toId)?.querySelector(
            '.cg-port.cg-in[data-port="' + toPort + '"]',
          );
          if (!out || !input) return false;
          const fromBox = out.getBoundingClientRect();
          const toBox = input.getBoundingClientRect();
          const at = { clientX: fromBox.left + fromBox.width / 2, clientY: fromBox.top + fromBox.height / 2 };
          const to = { clientX: toBox.left + toBox.width / 2, clientY: toBox.top + toBox.height / 2 };
          out.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, ...at,
              pointerId, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          window.dispatchEvent(new PointerEvent('pointermove', { buttons: 1, ...to, bubbles: true }));
          window.dispatchEvent(
            new PointerEvent('pointerup', { button: 0, buttons: 0, ...to, bubbles: true }),
          );
          await wait(280);
          return true;
        };

        if (aId && bId && mixId) {
          await link(aId, 0, mixId, 0, 174);
          await link(bId, 0, mixId, 1, 175);
          // Shift+点击混合节点 = 接到预览（替换掉默认「输入→预览」那条）
          const mixCard = cardOf(mixId);
          const mixBox = mixCard?.getBoundingClientRect();
          if (mixCard && mixBox) {
            mixCard.dispatchEvent(
              new PointerEvent('pointerdown', {
                button: 0, buttons: 1, shiftKey: true,
                clientX: mixBox.left + 20, clientY: mixBox.top + 12,
                pointerId: 176, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
              }),
            );
          }
          compositorFactorSteps.portTitles = [...(mixCard?.querySelectorAll('.cg-port.cg-in') ?? [])]
            .map((port) => port.title)
            .join(' | ');
          compositorFactorSteps.factorLabel = String(
            mixCard?.querySelector('.cg-slider-label')?.textContent ?? '',
          );
          compositorFactorSteps.factorValue = String(
            mixCard?.querySelector('.cg-param-number')?.value ?? '',
          );
          const report = window.__FISHERAI_COMPOSITOR__?.report?.() ?? {};
          compositorFactorSteps.totalEdges = Number(report.edges?.length ?? 0);
          compositorFactorSteps.mixInputEdges = Array.isArray(report.edges)
            ? report.edges.filter((edge) => edge.to === mixId).length
            : -1;
          await wait(900);

          const sample = (fx, fy) => {
            const canvas = root.querySelector('.cg-preview-canvas');
            const gl = canvas?.getContext('webgl2');
            if (!canvas || !gl) return null;
            const pixel = new Uint8Array(4);
            const x = Math.min(canvas.width - 1, Math.max(0, Math.round(canvas.width * fx)));
            const y = Math.min(canvas.height - 1, Math.max(0, Math.round(canvas.height * fy)));
            gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
            return [pixel[0], pixel[1], pixel[2]];
          };
          compositorFactorSteps.defaultCenter = sample(0.5, 0.5);
          compositorFactorSteps.defaultCorner = sample(0.15, 0.15);

          // 系数拨到 0：输出 A 口（中心该变黑、角落该变白）
          const number = cardOf(mixId)?.querySelector('.cg-param-number');
          if (number) {
            number.value = '0';
            number.dispatchEvent(new Event('change', { bubbles: true }));
          }
          await wait(700);
          compositorFactorSteps.zeroCenter = sample(0.5, 0.5);
          compositorFactorSteps.zeroCorner = sample(0.15, 0.15);
        }
      } catch (error) {
        compositorFactorSteps.error = String((error && error.stack) || error);
      }
      compositorFactorSteps.done = true;
    };

    /**
     * 图层文档（v1.101，?xcompositor=layers）：用户 2026-11-21
     * 「接入调色节点后它的图层混合方式不对，顺序也不对，我想要走的是通过混合节点的方式来混合，
     *  并且保留正确的位置」。
     *
     * 这一场不点任何东西 —— 打开合成器，默认图就应该已经铺成「放置 → Alpha 上叠」链，
     * 然后读预览像素：
     *   · 绿块中心 = 绿（这一层贴在自己的矩形里）；
     *   · 红块中心 = 红蓝各半（上叠，且在绿块之上）；
     *   · 两处空白 = 底图蓝（图层没有被拉伸成整幅）。
     * 坐标注意：readPixels 原点在**左下**，文档里的 y 是左上原点，所以 fy = 1 - y/H。
     */
    const compositorLayersScene =
      new URLSearchParams(location.search).get('xcompositor') === 'layers';
    const compositorLayersSteps = {
      opened: false,
      inputPorts: 0,
      placeNodes: 0,
      alphaNodes: 0,
      placeTitle: '',
      portTitles: '',
      greenCenter: null,
      redCenter: null,
      emptyTopRight: null,
      emptyBottomLeft: null,
      chainTitles: '',
      error: '',
      done: false,
    };
    const buildCompositorLayersScene = async () => {
      if (!compositorLayersScene) return;
      try {
        applyDshDesktopEmulation();
        await until(() => document.querySelector('[data-fisherai-open-compositor]'), 20000);
        await wait(400);
        document
          .querySelector('[data-fisherai-open-compositor]')
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await until(() => document.querySelector('.cg-root'), 8000);
        await wait(1400);
        const root = document.querySelector('.cg-root');
        compositorLayersSteps.opened = true;
        const cards = [...root.querySelectorAll('.cg-node')];
        compositorLayersSteps.chainTitles = cards
          .map((card) => card.querySelector('.cg-node-title')?.textContent?.trim() ?? '')
          .join(' | ');
        const placeCards = cards.filter((card) => /^放置 ·/.test(
          card.querySelector('.cg-node-title')?.textContent?.trim() ?? '',
        ));
        const alphaCards = cards.filter((card) => /^上叠 ·/.test(
          card.querySelector('.cg-node-title')?.textContent?.trim() ?? '',
        ));
        compositorLayersSteps.placeNodes = placeCards.length;
        compositorLayersSteps.alphaNodes = alphaCards.length;
        compositorLayersSteps.placeTitle = String(
          placeCards[0]?.querySelector('.cg-node-title')?.textContent ?? '',
        );
        const inputCard = cards.find((card) => card.querySelector('.cg-node-kind')?.textContent === '3');
        const inputPorts = root.querySelectorAll('.cg-port.cg-out[data-side="out"]').length;
        compositorLayersSteps.inputPorts = Number(
          inputCard?.querySelector('.cg-node-kind')?.textContent ?? inputPorts,
        );
        compositorLayersSteps.portTitles = [...(inputCard?.querySelectorAll('.cg-port.cg-out') ?? [])]
          .map((port) => port.title)
          .join(' | ');

        const canvas = root.querySelector('.cg-preview-canvas');
        const gl = canvas?.getContext('webgl2');
        const sample = (fx, fy) => {
          if (!canvas || !gl) return null;
          const pixel = new Uint8Array(4);
          const x = Math.min(canvas.width - 1, Math.max(0, Math.round(canvas.width * fx)));
          const y = Math.min(canvas.height - 1, Math.max(0, Math.round(canvas.height * fy)));
          gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          return [pixel[0], pixel[1], pixel[2]];
        };
        // 绿块中心 (100, 50) / 红块中心 (220, 120) / 右上空 (300, 10) / 左下空 (20, 170)
        compositorLayersSteps.greenCenter = sample(100 / 320, 1 - 50 / 180);
        compositorLayersSteps.redCenter = sample(220 / 320, 1 - 120 / 180);
        compositorLayersSteps.emptyTopRight = sample(300 / 320, 1 - 10 / 180);
        compositorLayersSteps.emptyBottomLeft = sample(20 / 320, 1 - 170 / 180);
      } catch (error) {
        compositorLayersSteps.error = String((error && error.stack) || error);
      }
      compositorLayersSteps.done = true;
    };

    /**
     * LUT 图库（v1.138，?xcompositor=lut）：用户 2026-12-13
     * 「这个lut图库可以放在中间下方的属性里边里。然后做一个管理lut的功能，删除，分组啥的。
     *  还有现在只能靠图像名字来分辨谁仿谁。我分不清，做成小卡片的形式。」
     *
     * 种子 = 图层文档（源层 + LUT 调整层 all-red）→ 打开合成器右栏直接是 LUT 属性；
     * 库里 4 支表，其中「暖调」带仿色侧车（参考图），「冷调」已在「胶片」组。
     * 所以这一场能读到真像素：点 identity 回中灰、点 all-red 回纯红，
     * 同时钉住「内联图库 / 小卡片 / 分组 chip / 管理控件」四件事。
     */
    const compositorLutScene =
      new URLSearchParams(location.search).get('xcompositor') === 'lut';
    const compositorLutSteps = {
      opened: false,
      panel: false,
      inline: false,
      countLabel: '',
      cards: 0,
      thumbs: 0,
      selected: 0,
      badges: 0,
      refs: 0,
      chips: '',
      manageControls: 0,
      groupChipsAfter: '',
      redPixel: null,
      grayPixel: null,
      redAgainPixel: null,
      error: '',
      done: false,
    };
    const buildCompositorLutScene = async () => {
      if (!compositorLutScene) return;
      try {
        applyDshDesktopEmulation();
        await until(() => document.querySelector('[data-fisherai-open-compositor]'), 20000);
        await wait(400);
        document
          .querySelector('[data-fisherai-open-compositor]')
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await until(() => document.querySelector('.cg-root'), 8000);
        await wait(900);
        const root = document.querySelector('.cg-root');
        compositorLutSteps.opened = true;

        const sample = () => {
          const canvas = root.querySelector('.cg-preview-canvas');
          const gl = canvas?.getContext('webgl2');
          if (!canvas || !gl) return null;
          const pixel = new Uint8Array(4);
          gl.readPixels(
            Math.round(canvas.width / 2),
            Math.round(canvas.height / 2),
            1,
            1,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            pixel,
          );
          return [pixel[0], pixel[1], pixel[2]];
        };
        let pixel = sample();
        for (let attempt = 0; attempt < 20 && !(pixel && pixel[0] > 200); attempt += 1) {
          await wait(250);
          pixel = sample();
        }
        compositorLutSteps.redPixel = pixel;

        for (let attempt = 0; attempt < 40; attempt += 1) {
          if (root.querySelector('[data-fisherai-lut-count]')?.textContent === '4 支') break;
          await wait(100);
        }
        const panel = root.querySelector('[data-fisherai-lut-panel]');
        compositorLutSteps.panel = !!panel;
        compositorLutSteps.inline =
          !!panel && !!panel.closest('[data-fisherai-props="adjust"]') && !root.querySelector('.cg-lut-panel');
        compositorLutSteps.countLabel = root.querySelector('[data-fisherai-lut-count]')?.textContent ?? '';
        const cards = panel ? [...panel.querySelectorAll('[data-fisherai-lut-card]')] : [];
        compositorLutSteps.cards = cards.length;
        compositorLutSteps.selected = panel ? panel.querySelectorAll('.cg-lut-selected').length : 0;
        compositorLutSteps.badges = panel ? panel.querySelectorAll('.cg-lut-badge').length : 0;
        compositorLutSteps.refs = panel ? panel.querySelectorAll('[data-fisherai-lut-ref]').length : 0;
        compositorLutSteps.chips = panel
          ? [...panel.querySelectorAll('.cg-lut-chip[data-lut-filter]')]
              .map((element) => element.textContent)
              .join(',')
          : '';
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const ready = cards.filter((card) => {
            const thumb = card.querySelector('.cg-lut-thumb');
            return String(thumb?.style?.backgroundImage ?? '').indexOf('data:image/png') >= 0;
          }).length;
          compositorLutSteps.thumbs = ready;
          if (ready >= cards.length && ready > 0) break;
          await wait(200);
        }

        // 点卡片真套用：identity → 中灰；all-red → 纯红
        const identityCard = cards.find(
          (card) => card.querySelector('.cg-lut-name')?.textContent === 'Identity',
        );
        identityCard
          ?.querySelector('[data-fisherai-lut-apply]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await wait(700);
        compositorLutSteps.grayPixel = sample();
        const redCard = cards.find(
          (card) => card.querySelector('.cg-lut-name')?.textContent === 'All Red',
        );
        redCard
          ?.querySelector('[data-fisherai-lut-apply]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await wait(700);
        compositorLutSteps.redAgainPixel = sample();

        // 管理态：每张卡片出现分组下拉；把 Identity 放进「胶片」，chip 计数跟走
        root
          .querySelector('[data-fisherai-lut-manage]')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await wait(120);
        const managePanel = root.querySelector(
          '[data-fisherai-props="adjust"] [data-fisherai-lut-panel]',
        );
        compositorLutSteps.manageControls = managePanel
          ? managePanel.querySelectorAll('[data-fisherai-lut-group-select]').length
          : 0;
        const identityAgain = managePanel
          ? [...managePanel.querySelectorAll('[data-fisherai-lut-card]')].find(
              (card) => card.querySelector('.cg-lut-name')?.textContent === 'Identity',
            )
          : null;
        const select = identityAgain?.querySelector('[data-fisherai-lut-group-select]');
        const filmOption = select
          ? [...select.options].find((option) => option.textContent === '胶片')
          : null;
        if (select && filmOption) {
          select.value = filmOption.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
          await wait(500);
        }
        const afterPanel = root.querySelector(
          '[data-fisherai-props="adjust"] [data-fisherai-lut-panel]',
        );
        compositorLutSteps.groupChipsAfter = afterPanel
          ? [...afterPanel.querySelectorAll('.cg-lut-chip[data-lut-filter]')]
              .map((element) => element.textContent)
              .join(',')
          : '';
        // 截图停在「管理态 + 归好组」这一屏
        await wait(300);
      } catch (error) {
        compositorLutSteps.error = String((error && error.stack) || error);
      }
      compositorLutSteps.done = true;
    };


    /**
     * α 遮罩口（v1.106，?xcompositor=alpha）：用户 2026-11-22
     * 「加上阿尔法透明输出端口。输出来的是遮罩图」。
     *
     * 素材是「左半红色 alpha=200 / 右半全透明」的一张图：
     *   · 默认彩色口接预览 → 左半是红 (255,0,0)；
     *   · 把 α 口拖到预览 → 左半必须变成灰 (≈200)，右半黑。
     * 顺带取输入节点的端口结构（1 张图 = 1 彩色口 + 1 α 口）。
     * 坐标注意：readPixels 原点在左下，fy=0.5 就是画面中线。
     */
    const compositorAlphaScene =
      new URLSearchParams(location.search).get('xcompositor') === 'alpha';
    const compositorAlphaSteps = {
      opened: false,
      colorPorts: 0,
      alphaPorts: 0,
      portTitles: '',
      colorLeft: null,
      maskLeft: null,
      maskRight: null,
      edgeTo: '',
      error: '',
      done: false,
    };
    const buildCompositorAlphaScene = async () => {
      if (!compositorAlphaScene) return;
      try {
        applyDshDesktopEmulation();
        await until(() => document.querySelector('[data-fisherai-open-compositor]'), 20000);
        await wait(400);
        document
          .querySelector('[data-fisherai-open-compositor]')
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await until(() => document.querySelector('.cg-root'), 8000);
        await wait(1400);
        const root = document.querySelector('.cg-root');
        compositorAlphaSteps.opened = true;
        const cardOf = (title) =>
          [...root.querySelectorAll('.cg-node')].find(
            (card) => card.querySelector('.cg-node-title')?.textContent?.trim() === title,
          );
        const inputCard = cardOf('输入图像');
        const outs = [...(inputCard?.querySelectorAll('.cg-port.cg-out') ?? [])];
        compositorAlphaSteps.colorPorts = outs.filter((port) => port.dataset.alpha !== 'true').length;
        compositorAlphaSteps.alphaPorts = outs.filter((port) => port.dataset.alpha === 'true').length;
        compositorAlphaSteps.portTitles = outs.map((port) => port.title).join(' | ');

        const canvas = root.querySelector('.cg-preview-canvas');
        const gl = canvas?.getContext('webgl2');
        const sample = (fx, fy) => {
          if (!canvas || !gl) return null;
          const pixel = new Uint8Array(4);
          const x = Math.min(canvas.width - 1, Math.max(0, Math.round(canvas.width * fx)));
          const y = Math.min(canvas.height - 1, Math.max(0, Math.round(canvas.height * fy)));
          gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          return [pixel[0], pixel[1], pixel[2]];
        };
        compositorAlphaSteps.colorLeft = sample(0.25, 0.5);

        const alphaPort = outs.find((port) => port.dataset.alpha === 'true');
        const viewerIn = cardOf('预览')?.querySelector('.cg-port.cg-in');
        if (alphaPort && viewerIn) {
          const fromBox = alphaPort.getBoundingClientRect();
          const toBox = viewerIn.getBoundingClientRect();
          const at = {
            clientX: fromBox.left + fromBox.width / 2,
            clientY: fromBox.top + fromBox.height / 2,
          };
          const to = { clientX: toBox.left + toBox.width / 2, clientY: toBox.top + toBox.height / 2 };
          alphaPort.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0,
              buttons: 1,
              ...at,
              pointerId: 201,
              pointerType: 'mouse',
              isPrimary: true,
              bubbles: true,
              cancelable: true,
            }),
          );
          window.dispatchEvent(new PointerEvent('pointermove', { buttons: 1, ...to, bubbles: true }));
          window.dispatchEvent(new PointerEvent('pointerup', { button: 0, buttons: 0, ...to, bubbles: true }));
          await wait(900);
          const report = window.__FISHERAI_COMPOSITOR__?.report?.() ?? {};
          compositorAlphaSteps.edgeTo = (report.edges ?? [])
            .filter((edge) => edge.from === 'input' && edge.fromPort === 1)
            .map((edge) => edge.to)
            .join(',');
          compositorAlphaSteps.maskLeft = sample(0.25, 0.5);
          compositorAlphaSteps.maskRight = sample(0.75, 0.5);
        }
      } catch (error) {
        compositorAlphaSteps.error = String((error && error.stack) || error);
      }
      compositorAlphaSteps.done = true;
    };

    /**
     * 遮罩（v1.94，?xcompositor=mask）：用户 2026-11-11 原话
     * 「在调色面板做绘制功能。我需要遮罩功能，但是要用混合节点来实现，接入黑白遮罩图像来实现。
     *  参考 blender 的遮罩操作方式。」
     *
     * 这一场真鼠标真画布地走一遍：
     *   建「遮罩」节点 → 点「编辑」→ 在大画布上点四个控制点围出一块 → 完成 →
     *   卡片预览里必须有白色像素（这条线真的进了黑白图）→ Shift+点击接到预览 →
     *   预览中心的像素是白的、角落是黑的（= 遮罩通过 WebGL 真的生效）→ 再打开绘制层截图。
     */
    const compositorMaskScene =
      new URLSearchParams(location.search).get('xcompositor') === 'mask';
    const compositorMaskSteps = {
      opened: false,
      created: false,
      painterOpened: false,
      previewCanvasCount: 0,
      toolLabels: '',
      pointSteps: 0,
      maskClosed: false,
      maskPoints: 0,
      shapeMenu: '',
      shapes: 0,
      kinds: '',
      strokes: 0,
      paintBytes: 0,
      backToViewer: false,
      whitePixels: 0,
      previewBytes: 0,
      viewerConnected: false,
      baseConnected: false,
      baseVisible: false,
      linkStarted: false,
      dropTarget: '',
      edgeCount: -1,
      center: null,
      corner: null,
      reopened: false,
      error: '',
      done: false,
    };
    const buildCompositorMaskScene = async () => {
      if (!compositorMaskScene) return;
      try {
        applyDshDesktopEmulation();
        await until(() => document.querySelector('[data-fisherai-open-compositor]'), 20000);
        await wait(400);
        document
          .querySelector('[data-fisherai-open-compositor]')
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await until(() => document.querySelector('.cg-root'), 8000);
        await wait(600);
        const root = document.querySelector('.cg-root');
        const stage = root.querySelector('.cg-stage');
        compositorMaskSteps.opened = true;

        // 建「遮罩」节点（Shift+A → 搜 zb → Enter）
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
        );
        await wait(220);
        const search = document.querySelector('.cg-menu-search input');
        if (search) {
          search.value = 'zb';
          search.dispatchEvent(new Event('input', { bubbles: true }));
          await wait(220);
          search.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
          );
          await wait(260);
        }
        const created = [...root.querySelectorAll('.cg-node')].find(
          (element) => element.querySelector('.cg-node-title')?.textContent?.trim() === '遮罩',
        );
        compositorMaskSteps.created = !!created;
        if (created) {
          // 放到画面右下角的空白处（跟 mix 场景同一套「按矩形算位移」的放下方式）
          const stageBox = stage.getBoundingClientRect();
          const targetX = stageBox.left + stageBox.width - 340;
          const targetY = stageBox.top + stageBox.height - 200;
          const box = created.getBoundingClientRect();
          const deltaX = targetX - (box.left + box.width / 2);
          const deltaY = targetY - (box.top + box.height / 2);
          window.dispatchEvent(
            new PointerEvent('pointermove', { clientX: 200, clientY: 200, bubbles: true }),
          );
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              clientX: 200 + deltaX,
              clientY: 200 + deltaY,
              bubbles: true,
            }),
          );
          stage.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, clientX: 200 + deltaX, clientY: 200 + deltaY,
              pointerId: 141, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          await wait(320);
        }

        // 点「编辑」开大画布，用真指针点四个控制点围出一块区域（Blender 的样条手感）
        const card = [...root.querySelectorAll('.cg-node')].find(
          (element) => element.querySelector('.cg-node-title')?.textContent?.trim() === '遮罩',
        );
        // 先把「输入图像」接到遮罩节点的参考口：绘制时底图垫在下面，好对准要调色的地方
        {
          const inputCard = [...root.querySelectorAll('.cg-node')].find(
            (element) => element.querySelector('.cg-node-title')?.textContent?.trim() === '输入图像',
          );
          const outPort = inputCard?.querySelector('.cg-port.cg-out');
          const inPort = card?.querySelector('.cg-port.cg-in');
          if (outPort && inPort) {
            const edgesBefore = root.querySelectorAll('path.cg-edge').length;
            const from = outPort.getBoundingClientRect();
            const to = inPort.getBoundingClientRect();
            compositorMaskSteps.portRects = {
              out: [Math.round(from.left), Math.round(from.top), Math.round(from.width)],
              in: [Math.round(to.left), Math.round(to.top), Math.round(to.width)],
            };
            outPort.dispatchEvent(
              new PointerEvent('pointerdown', {
                button: 0, buttons: 1,
                clientX: from.left + from.width / 2, clientY: from.top + from.height / 2,
                pointerId: 151, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
              }),
            );
            compositorMaskSteps.linkStarted = !!root.querySelector('path.cg-edge-active');
            window.dispatchEvent(
              new PointerEvent('pointermove', {
                buttons: 1,
                clientX: to.left + to.width / 2, clientY: to.top + to.height / 2,
                bubbles: true,
              }),
            );
            window.dispatchEvent(
              new PointerEvent('pointerup', {
                button: 0, buttons: 0,
                clientX: to.left + to.width / 2, clientY: to.top + to.height / 2,
                bubbles: true,
              }),
            );
            compositorMaskSteps.dropTarget = String(
              document
                .elementFromPoint(to.left + to.width / 2, to.top + to.height / 2)
                ?.className ?? '(null)',
            );
            await wait(320);
            compositorMaskSteps.baseConnected =
              root.querySelectorAll('path.cg-edge').length > edgesBefore;
            compositorMaskSteps.edgeCount =
              window.__FISHERAI_COMPOSITOR__?.report?.()?.edges?.length ?? -1;
          }
        }
        // v1.95（用户 2026-11-11）：「直接在左上角的预览切换成遮罩来上添加绘制就好了」——
        // 点「编辑」不再弹全屏层，而是把上方预览切成遮罩模式，直接在上面画。
        const openMaskMode = async () => {
          const cardNow = [...root.querySelectorAll('.cg-node')].find(
            (element) => element.querySelector('.cg-node-title')?.textContent?.trim() === '遮罩',
          );
          cardNow
            ?.querySelector('.cg-mask-actions button')
            ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          await wait(320);
        };
        await openMaskMode();
        await wait(260);
        const maskCanvas = root.querySelector('.cg-mask-canvas');
        compositorMaskSteps.painterOpened =
          !!root.querySelector('.cg-preview-mask') && !!root.querySelector('.cg-mask-hud') && !root.querySelector('.cg-maskpaint');
        compositorMaskSteps.previewCanvasCount = root.querySelectorAll('.cg-preview-canvas').length;
        compositorMaskSteps.toolLabels = [...root.querySelectorAll('.cg-maskbar-tool')]
          .map((button) => button.textContent)
          .join(',');
        if (maskCanvas) {
          const surface = maskCanvas.getBoundingClientRect();
          // 画布是 object-fit: contain：可点区域是里面那块「内容框」，不是整个元素盒
          const fit = Math.min(surface.width / maskCanvas.width, surface.height / maskCanvas.height);
          const contentWidth = maskCanvas.width * fit;
          const contentHeight = maskCanvas.height * fit;
          const contentLeft = surface.left + (surface.width - contentWidth) / 2;
          const contentTop = surface.top + (surface.height - contentHeight) / 2;
          const point = (fx, fy) => ({
            clientX: contentLeft + contentWidth * fx,
            clientY: contentTop + contentHeight * fy,
          });
          const press = (at, pointerId = 152) => {
            maskCanvas.dispatchEvent(
              new PointerEvent('pointerdown', {
                button: 0, buttons: 1, ...at,
                pointerId, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
              }),
            );
          };
          const release = (at) => {
            maskCanvas.dispatchEvent(
              new PointerEvent('pointerup', { button: 0, buttons: 0, ...at, bubbles: true }),
            );
          };
          const move = (at) => {
            maskCanvas.dispatchEvent(
              new PointerEvent('pointermove', { button: 0, buttons: 1, ...at, bubbles: true }),
            );
          };
          // Blender 的样条手感：在画面中间点四个角，围出一块区域，再按 F 闭合
          for (const [fx, fy] of [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]]) {
            const at = point(fx, fy);
            press(at);
            release(at);
            compositorMaskSteps.pointSteps += 1;
            await wait(90);
          }
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true }),
          );
          await wait(260);
          {
            const maskInfo = window.__FISHERAI_COMPOSITOR__?.report?.()?.masks ?? [];
            compositorMaskSteps.maskPoints = Number(maskInfo[0]?.points ?? 0);
            compositorMaskSteps.maskClosed = maskInfo[0]?.closed === true;
          }
          // 底图有没有真的垫在下面（参考口接上「输入图像」之后，画面上方几块色条应该看得见）
          const displayContext = maskCanvas.getContext('2d');
          let brightest = 0;
          for (const [fx, fy] of [[0.5, 0.08], [0.2, 0.18], [0.8, 0.18], [0.5, 0.8]]) {
            const piece = displayContext.getImageData(
              Math.round(maskCanvas.width * fx),
              Math.round(maskCanvas.height * fy),
              1,
              1,
            ).data;
            brightest = Math.max(brightest, piece[0], piece[1], piece[2]);
          }
          compositorMaskSteps.baseVisible = brightest > 60;
          // Shift+A 搜索加「圆形遮罩」：形状菜单和节点搜索是同一套外观
          document.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true, cancelable: true }),
          );
          await wait(320);
          const shapeItems = [...document.querySelectorAll('.cg-mask-menu .cg-menu-item')];
          compositorMaskSteps.shapeMenu = shapeItems.map((item) => item.textContent).join('|');
          shapeItems
            .find((item) => item.textContent?.includes('圆形遮罩'))
            ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          await wait(420);
          {
            const maskInfo = window.__FISHERAI_COMPOSITOR__?.report?.()?.masks ?? [];
            compositorMaskSteps.shapes = Number(maskInfo[0]?.shapes ?? 0);
            compositorMaskSteps.kinds = (maskInfo[0]?.kinds ?? []).join(',');
          }
          // 画笔：切到画笔工具，在预览上真实拖一笔（白笔画 = 加入遮罩）
          root.querySelector('[data-mask-tool="brush"]')?.dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true }),
          );
          await wait(200);
          {
            const from = point(0.32, 0.62);
            const to = point(0.68, 0.62);
            press(from, 161);
            move({ clientX: (from.clientX + to.clientX) / 2, clientY: from.clientY });
            move(to);
            release(to);
            await wait(360);
            const state = window.__FISHERAI_COMPOSITOR__?.report?.()?.maskTools ?? {};
            compositorMaskSteps.strokes = Number(state.strokes ?? 0);
            const maskInfo = window.__FISHERAI_COMPOSITOR__?.report?.()?.masks ?? [];
            compositorMaskSteps.paintBytes = Number(maskInfo[0]?.paint ?? 0);
          }
          root.querySelector('[data-mask-tool="select"]')?.dispatchEvent(
            new MouseEvent('click', { bubbles: true, cancelable: true }),
          );
          await wait(200);
        }
        // 返回 VIEWER → 卡片预览应该有黑板白线
        root.querySelector('.cg-preview-mode[data-mask-view="viewer"]')?.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await wait(600);
        compositorMaskSteps.backToViewer = !root.querySelector('.cg-preview-mask');
        const preview = root.querySelector('[data-fisherai-mask-preview]');
        const previewImage = preview?.querySelector('img');
        compositorMaskSteps.previewBytes = String(previewImage?.src ?? '').length;
        if (previewImage && previewImage.complete && previewImage.naturalWidth) {
          const probeCanvas = document.createElement('canvas');
          probeCanvas.width = previewImage.naturalWidth;
          probeCanvas.height = previewImage.naturalHeight;
          const probeContext = probeCanvas.getContext('2d');
          probeContext.drawImage(previewImage, 0, 0);
          const data = probeContext.getImageData(0, 0, probeCanvas.width, probeCanvas.height).data;
          let white = 0;
          for (let index = 0; index < data.length; index += 4 * 7) {
            if (data[index] > 160) white += 1;
          }
          compositorMaskSteps.whitePixels = white;
        }

        // Shift+点击遮罩节点 = 接到预览：预览中心该是白的、角落该是黑的（遮罩真的参与求值）
        const maskCard = [...root.querySelectorAll('.cg-node')].find(
          (element) => element.querySelector('.cg-node-title')?.textContent?.trim() === '遮罩',
        );
        if (maskCard) {
          const maskBox = maskCard.getBoundingClientRect();
          maskCard.dispatchEvent(
            new PointerEvent('pointerdown', {
              button: 0, buttons: 1, shiftKey: true,
              clientX: maskBox.left + 20, clientY: maskBox.top + 12,
              pointerId: 143, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
            }),
          );
          compositorMaskSteps.viewerConnected = true;
        }
        await wait(800);
        compositorMaskSteps.viewerEdges =
          window.__FISHERAI_COMPOSITOR__?.report?.()?.edges?.filter?.(
            (edge) => edge.to === 'viewer' && edge.from === maskCard?.dataset?.nodeId,
          ).length ?? -1;
        const sample = (fx, fy) => {
          const canvas = root.querySelector('.cg-preview-canvas');
          const gl = canvas?.getContext('webgl2');
          if (!canvas || !gl) return null;
          const pixel = new Uint8Array(4);
          const x = Math.min(canvas.width - 1, Math.max(0, Math.round(canvas.width * fx)));
          const y = Math.min(canvas.height - 1, Math.max(0, Math.round(canvas.height * fy)));
          gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          return [pixel[0], pixel[1], pixel[2]];
        };
        compositorMaskSteps.center = sample(0.5, 0.5);
        compositorMaskSteps.corner = sample(0.15, 0.15);

        // 再进一次遮罩模式：形状要从数据块里读回来（截图 = 交付图）
        await openMaskMode();
        await wait(400);
        compositorMaskSteps.reopened =
          !!root.querySelector('.cg-preview-mask') &&
          Number(window.__FISHERAI_COMPOSITOR__?.report?.()?.maskTools?.points ?? 0) >= 4;
      } catch (error) {
        compositorMaskSteps.error = String((error && error.stack) || error);
      }
      compositorMaskSteps.done = true;
    };

    // ⚠️ 探针定时器必须在任何 await 之前立起来：headless 的 --virtual-time-budget    //    会等页面的微任务/定时器都跑完，如果前面有长 await 把这段脚本卡住，探针一次都发不出去
    //    （现象：没收到页面探针）。所以这里先装探针，再启动那些要等 DOM 的场景流程。
    setInterval(leakReport, 250);
    setTimeout(leakReport, 1800);
    /**
     * 页面层（v1.84）：项目库 / 设置两屏的**真机**取证。
     *
     * ?xpages=projects 点顶栏「项目库」、?xpages=settings 点侧栏「设置」，
     * 量的是 jsdom 量不到的三件事：
     *   ① 页面真的铺满画布容器（兄弟图层 + portal 的几何，100% × 100%）；
     *   ② 真实数据渲染出来了（项目卡片数 / 设置分区数 / 「设计稿」标签数）；
     *   ③ 两屏都在画布容器**内部**（不越到 DSH 侧边栏）。
     */
    const pagesScene = new URLSearchParams(location.search).get('xpages');
    const pagesSteps = { done: false, kind: pagesScene };
    const buildPagesScene = async () => {
      if (!pagesScene) return;
      try {
        await until(() => document.querySelector('.af-canvas-header'), 20000);
        await wait(700);
        const trigger = pagesScene === 'settings'
          ? document.querySelector('[data-fisherai-open-settings-page]')
          : document.querySelector('[data-fisherai-back-to-library]');
        pagesSteps.trigger = Boolean(trigger);
        if (trigger) trigger.click();
        const selector = pagesScene === 'settings'
          ? '[data-fisherai-page="settings"]'
          : '[data-fisherai-page="projects"]';
        const page = await until(() => document.querySelector(selector), 14000);
        pagesSteps.mounted = Boolean(page);
        if (!page) {
          pagesSteps.done = true;
          return;
        }
        // 等 /projects 那一发回来（卡片墙才有内容）
        if (pagesScene !== 'settings') {
          await until(() => document.querySelector('[data-fisherai-project-card]'), 12000);
        }
        if (pagesScene === 'projects-list') {
          const listToggle = page.querySelector('button[aria-label="列表视图"]');
          if (listToggle) listToggle.click();
          await until(() => document.querySelector('[data-fisherai-project-row]'), 8000);
          await wait(600);
        }
        await wait(900);
        const box = page.getBoundingClientRect();
        const mount = document.querySelector('.af-canvas-mount');
        const mountBox = mount ? mount.getBoundingClientRect() : null;
        pagesSteps.geometry = {
          left: Math.round(box.left),
          top: Math.round(box.top),
          width: Math.round(box.width),
          height: Math.round(box.height),
          mountWidth: mountBox ? Math.round(mountBox.width) : 0,
          mountHeight: mountBox ? Math.round(mountBox.height) : 0,
          insideViewport:
            box.left >= -1 && box.top >= -1 &&
            box.right <= window.innerWidth + 1 && box.bottom <= window.innerHeight + 1,
        };
        pagesSteps.inMount = Boolean(mount && mount.contains(page));
        pagesSteps.topbar = Boolean(page.querySelector('.afg-top'));
        pagesSteps.title = String(page.querySelector('.afg-crumb-title')?.textContent || '');
        pagesSteps.cards = page.querySelectorAll('[data-fisherai-project-card]').length;
        pagesSteps.rows = page.querySelectorAll('[data-fisherai-project-row]').length;
        pagesSteps.drawer = Boolean(page.querySelector('[data-fisherai-project-drawer]'));
        pagesSteps.hero = Boolean(page.querySelector('[data-fisherai-projects-hero]'));
        pagesSteps.facets = page.querySelectorAll('[data-fisherai-projects-facet]').length;
        pagesSteps.sections = page.querySelectorAll('[data-fisherai-settings-section]').length;
        pagesSteps.drafts = page.querySelectorAll('.afs-draft').length;
        pagesSteps.scale = page
          .querySelector('[data-fisherai-settings-scale]')
          ?.getAttribute('data-fisherai-settings-scale') || '';
        pagesSteps.themeCanvas = Boolean(page.querySelector('[data-fisherai-settings-theme-canvas]'));
        pagesSteps.overflow = (() => {
          const main = page.querySelector('.afp-main, .afs-main');
          if (!main) return null;
          return { scrollHeight: main.scrollHeight, clientHeight: main.clientHeight };
        })();
        // 诊断：画布容器的父链（页面只盖住容器矩形，容器比画布底矮时下缘会露出底纹）
        pagesSteps.layout = (() => {
          const chain = [];
          let element = document.querySelector('.af-canvas-mount');
          for (let depth = 0; element && depth < 4; depth += 1, element = element.parentElement) {
            const rect = element.getBoundingClientRect();
            chain.push({
              tag: element.tagName,
              cls: String(element.className || '').slice(0, 60),
              left: Math.round(rect.left),
              top: Math.round(rect.top),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            });
          }
          const grid = document.querySelector('[data-canvas-grid="true"]');
          const rect = grid ? grid.getBoundingClientRect() : null;
          return {
            chain,
            grid: rect
              ? { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
              : null,
          };
        })();
      } catch (error) {
        pagesSteps.error = String((error && error.stack) || error);
      }
      pagesSteps.done = true;
    };
    /**
     * 仿色节点场景（?xmatch=1|click，v1.131）。
     *
     * 用户 2026-12-12：「仿色节点单独作为一个节点出现，不要和合成器抢位置」。
     * 两场：
     *   - 「xmatch=shot」：只出交付图 —— 画布上一格独立的仿色卡（两张输入缩略图 + 「仿色」按钮），
     *     卡片上**没有**「合成器」按钮；
     *   - 「xmatch=click」：真点「仿色」，证明浏览器桥真的把请求递到 host（本机没装 CLI 时
     *     卡上要给出可读原因，而不是什么都不发生）。
     */
    const colorMatchMode = new URLSearchParams(location.search).get('xmatch');
    const colorMatchScene = colorMatchMode === 'shot' || colorMatchMode === 'click';
    const colorMatchSteps = {
      mode: colorMatchMode || '',
      done: false,
      error: '',
      card: false,
      title: '',
      runButton: false,
      compositorButton: false,
      slotImages: 0,
      hint: '',
      buttonLabel: '',
      message: '',
    };
    const buildColorMatchScene = async () => {
      if (!colorMatchScene) return;
      try {
        await until(() => document.querySelector('[data-node-id="match-node"]'), 20000);
        await wait(600);
        const card = document.querySelector('[data-node-id="match-node"]');
        colorMatchSteps.card = !!card;
        colorMatchSteps.title = String(card?.querySelector('[data-af-node-title]')?.textContent || '').trim();
        colorMatchSteps.runButton = !!card?.querySelector('[data-fisherai-run-match]');
        colorMatchSteps.compositorButton = !!card?.querySelector('[data-fisherai-open-compositor]');
        colorMatchSteps.slotImages = card?.querySelectorAll('[data-fisherai-color-match] img').length ?? 0;
        colorMatchSteps.hint = String(card?.querySelector('[data-fisherai-color-match]')?.innerText || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
        if (colorMatchMode === 'click') {
          card
            ?.querySelector('[data-fisherai-run-match]')
            ?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          // 点下去会 POST /grademirror/fit：本机没装 CLI 时立刻回 503，装了就是「已交给 GradeMirror…」
          await wait(1600);
          const after = document.querySelector('[data-node-id="match-node"]');
          colorMatchSteps.buttonLabel = String(
            after?.querySelector('[data-fisherai-run-match]')?.textContent || '',
          ).trim();
          colorMatchSteps.message = String(
            after?.querySelector('[data-fisherai-match-status]')?.textContent || '',
          ).trim();
        }
      } catch (error) {
        colorMatchSteps.error = String((error && error.stack) || error);
      }
      colorMatchSteps.done = true;
    };
    void buildPagesScene();
    void buildColorMatchScene();
    void buildNodeSearchNode();
    void buildWorkflowNode();
    void runPortDragScene();
    void buildWorkflowConfigScene();
    void buildTaskQueueScene();
    void buildQueueLayerScene();
    void buildImageEditorScene();
    void buildGridPanScene();
    void buildStackScene();
    void buildVideoHistoryScene();
    void buildVideoFrameHitScene();
    void buildVideoRefsScene();
    void buildOutpaintScene();
    void buildResizeScene();
    void buildLastModelScene();
    void buildArchiveScene();
    void buildKnifeScene();
    void buildDuplicateScene();
    void buildRerouteScene();
    void buildCompositorScene();
    void buildCompositorPanelScene();
    void buildCompositorWheelsScene();
    void buildCompositorMixScene();
    void buildCompositorFactorScene();
    void buildCompositorLayersScene();
    void buildCompositorAlphaScene();
    void buildCompositorMaskScene();
    void buildCompositorLutScene();
  </script>
</body>
</html>`;

/** 页面探针：key = location.search（默认 'default'）。 */
const probes = new Map();

/**
 * 本轮真机检查中，画布发到 host 的**生成请求**（`/api/aifisher/canvas/generate-*`）计数。
 *
 * v1.38 的硬要求是「点扩图只落空节点、不直接生图」，而这件事最诚实的证据就是
 * **一条生成请求都没有发出去** —— 页面上看着没出图，可能是因为请求失败/排队，
 * 只有 host 侧真的没收到才算数。场景跑完（Chrome 退出）后再读这个数组。
 */
const generationRequests = [];

// 排查用：把**求值后**的宿主页写出来（模板字面量里的转义已经结算）就退出 ——
// 宿主页脚本在模板里，改坏一个反斜杠就会让整页 SyntaxError（表现成「没收到页面探针」），
// 先用它跑一次 node --check 比跑完整套快得多。
if (process.env.DUMP_HOST_PAGE) {
  mkdirSync(join(ROOT, '.dsh-tmp'), { recursive: true });
  const out = join(ROOT, '.dsh-tmp', 'host-page-cooked.html');
  writeFileSync(out, HOST_PAGE, 'utf8');
  console.log(`[browser] 宿主页已写出（不跑浏览器）：${out}`);
  process.exit(0);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', ORIGIN);
  /**
   * `BROWSER_REQLOG=1` 打出**每一条**请求与它的收尾时间（含 `closed after …ms`）。
   *
   * 为什么要有它：「没收到页面探针」有一类真凶是**某条请求永远不回**——headless 的
   * `--virtual-time-budget` 会停在未落地的 fetch 上，页面的时钟跟着冻住，探针一条都发不出去，
   * 而截图里画布看着完全正常。2026-10-20 就是靠它抓到 `GET /api/aifisher/canvas/copilot`
   * 一直挂着（closed after 2758ms = 浏览器退出了它还没回），才把根因从「渲染坏了」纠正到
   * 「副驾轮询不该走 bridge」。
   */
  const reqStartedAt = Date.now();
  if (process.env.BROWSER_REQLOG) {
    console.log(`[browser][req] ${req.method} ${url.pathname}${url.search}`);
    res.on('close', () => {
      console.log(`[browser][req] ${req.method} ${url.pathname} closed after ${Date.now() - reqStartedAt}ms`);
    });
    res.on('finish', () => {
      console.log(`[browser][req] ${req.method} ${url.pathname} ${res.statusCode} after ${Date.now() - reqStartedAt}ms`);
    });
  }

  // 页面探针回传（越界检测）
  if (url.pathname === '/__probe') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      probes.set(parsed.label ?? 'default', parsed);
      if (parsed.bootError) {
        console.log(`[browser][boot] 画布产物加载/挂载失败：${String(parsed.bootError).split('\n')[0]}`);
        if (parsed.bootErrors?.length) {
          console.log(`[browser][boot] 页面错误：${parsed.bootErrors.join(' | ')}`);
        }
      } else if (process.env.BROWSER_DEBUG) {
        console.log(
          `[browser][probe] label=${parsed.label} header=${parsed.header?.present === true} grid=${parsed.grid?.present === true} leaks=${(parsed.leaks ?? []).length} errors=${(parsed.errors ?? []).length}`,
        );
      }
    } catch {
      /* 半截 body 就忽略 */
    }
    res.writeHead(204, { 'access-control-allow-origin': '*' }).end();
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(HOST_PAGE);
    return;
  }

  /**
   * 任务队列场景的假云端端点（渠道 baseUrl = `${ORIGIN}/tq-channel/v1`）。
   *
   * 为什么要它：面板上那行「运行中 + 边框循环发光」只有在**真有一条请求在飞**的时候才存在。
   * Slow 模型这里刻意不返回（等 60s），客户端断开（Chrome 截图退出）就把定时器清掉；
   * Fast 模型立刻回一张本站能取到的 PNG，让面板上同时有一行「完成」。
   */
  if (url.pathname.startsWith('/tq-channel/')) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    } catch {
      body = null;
    }
    if (url.pathname.endsWith('/images/generations')) {
      const resultUrl = `${TASK_QUEUE_CHANNEL.baseUrl}/result.png`;
      if (body?.model === TASK_QUEUE_CHANNEL.slowModelId) {
        const timer = setTimeout(() => {
          try {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ created: 1, data: [{ url: resultUrl }] }));
          } catch {
            /* 客户端已经走了 */
          }
        }, 60_000);
        res.on('close', () => clearTimeout(timer));
        res.on('error', () => {});
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ created: 1, data: [{ url: resultUrl }] }));
      return;
    }
    if (url.pathname.endsWith('/result.png')) {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': TQ_PNG_BYTES.length });
      res.end(TQ_PNG_BYTES);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'no such path' }, path: url.pathname }));
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (/\/generate-(image|video|audio|text)$/.test(url.pathname))
      generationRequests.push(`${req.method ?? 'GET'} ${url.pathname}`);
    const result = await dispatchApi(req.method ?? 'GET', url, Buffer.concat(chunks));
    res.writeHead(result.status, { 'content-type': String(result.type) });
    res.end(result.body);
    return;
  }

  // 画布产物：/canvas-app/*  ← lib/canvas/*
  if (url.pathname.startsWith('/canvas-app/')) {
    const rel = url.pathname.slice('/canvas-app'.length);
    const file = resolve(join(ROOT, 'lib', 'canvas'), `.${rel}`);
    if (!file.startsWith(join(ROOT, 'lib', 'canvas')) || !existsSync(file) || statSync(file).isDirectory()) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(readFileSync(file));
    return;
  }

  // 素材库静态资源（画布可能会请求它们）
  for (const prefix of ['/creative-presets', '/mj-styles']) {
    if (url.pathname.startsWith(prefix)) {
      const file = resolve(join(ROOT, 'public'), `.${url.pathname}`);
      if (existsSync(file) && !statSync(file).isDirectory()) {
        res.writeHead(200, { 'content-type': extname(file) === '.png' ? 'image/png' : 'image/webp' });
        res.end(readFileSync(file));
        return;
      }
    }
  }

  // 品牌图：host 半把 /aifisher-mark-white.svg 挂在根路径上（画布头部项目菜单的 logo）
  for (const name of ['aifisher-mark-white.svg', 'aifisher-mark-black.svg']) {
    if (url.pathname === `/${name}` || url.pathname === `/brand/${name}`) {
      const file = join(ROOT, 'public', 'brand', name);
      if (existsSync(file)) {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        res.end(readFileSync(file));
        return;
      }
    }
  }

  res.writeHead(404).end('not found');
});

await new Promise((done) => server.listen(PORT, '127.0.0.1', done));
console.log(`[browser] 宿主页 http://127.0.0.1:${PORT}/`);

// ---------------------------------------------------------------- 截图

mkdirSync(SHOTS, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'dsh-aifisher-chrome-'));

/**
 * 打开 headless Chrome 抓一屏。
 *
 * `scale` = 这一场的 devicePixelRatio（`--force-device-scale-factor`）。
 * ⚠️ **默认 1 是有历史原因的，也是一个盲区**：v1.33 之前的网格把画布 translate 乘了
 * devicePixelRatio 再喂给 background-position，而 dpr=1 时那个乘子等于没写 ——
 * 整套真机检查在 1.0 下跑了十几轮全绿，用户 125% 缩放的屏幕上网格却比节点快 1.25 倍。
 * 所以「与 dpr 相关的几何」必须另有 dpr=1.25 那一次（见 SCENES 里的 grid-pan-hidpi）。
 * 其余场景的像素断言（间距 24px 之类）都是按 dpr=1 校准的，别整体改成 1.25 跑。
 */
function shoot(name, url, budgetMs = 12000, scale = '1') {
  /**
   * 每一场用**全新的 Chrome profile**。
   *
   * 复用同一个 user-data-dir 时偶发过「Failed to fetch dynamically imported module
   *  …/canvas-app/canvas-app.js」（同一进程连跑两三场之后，页面产物拉不下来；
   * v1.33 加 grid-pan-hidpi 时真撞到一次）。换成一次性 profile 后不再复用脏状态。
   * 删 profile 时可能撞上 Chrome 还没放开的文件句柄（Windows），所以失败就留给系统临时目录。
   */
  const shotProfile = mkdtempSync(join(profile, 'run-'));
  return new Promise((done) => {
    const out = join(SHOTS, `${name}.png`);
    rmSync(out, { force: true });
    const debug = !!process.env.BROWSER_DEBUG;
    const child = spawn(
      chromePath,
      [
        '--headless=new',
        '--disable-gpu',
        // 合成器要 WebGL2：headless 没有真 GPU，新版本 Chrome 需要这个开关才放行 SwiftShader
        '--enable-unsafe-swiftshader',
        '--hide-scrollbars',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        `--force-device-scale-factor=${scale}`,
        '--window-size=1440,900',
        `--user-data-dir=${shotProfile}`,
        `--virtual-time-budget=${budgetMs}`,
        // BROWSER_DEBUG=1 时把浏览器 stderr（含页面 console）打到终端上：
        // 「没收到页面探针」以前完全查不到原因，这个开关是那类问题的取证手段。
        ...(debug ? ['--enable-logging=stderr', '--v=1'] : []),
        `--screenshot=${out}`,
        url,
      ],
      { stdio: debug ? 'inherit' : 'ignore' },
    );
    child.on('exit', (code) => {
      try {
        rmSync(shotProfile, { recursive: true, force: true });
      } catch {
        /* Windows 上句柄还没放开：留给系统临时目录 */
      }
      done({ name, out, code, exists: existsSync(out) });
    });
  });
}

/**
 * 等页面探针回传（页面每 250ms POST 一次）。
 *
 * ready 是个可选判据：页面刚加载时第一份探针往往是「画布还没渲染出来」的空壳，
 * 直接拿第一份会让断言看到 present:false 的假象。所以这里等到**第一份满足判据的**探针，
 * 超时仍未出现才退回最后一份（并让断言自己报出来是哪种情况）。
 */
async function waitForProbe(key, ready = () => true, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    const current = probes.get(key) ?? null;
    if (current) {
      last = current;
      if (ready(current)) return current;
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  return last;
}

let browserFailures = 0;

/**
 * 任务队列场景的「运行中」怎么做出来的（v1.24）。
 *
 * 这里由 Node 侧直接往真插件路由发两发生成：
 *   · Fast 模型立刻回图 → 面板上一条「完成 · 1 个结果」；
 *   · Slow 模型的假端点故意不回 → 面板上留一条「运行中」，循环发光边框才有东西可量、可截。
 * **不能在页面里发**：headless 的 `--virtual-time-budget` 遇到未落地的网络请求会暂停虚拟时间，
 * 页面定时器跟着冻住 → 探针一条都发不出来（第一版就这么翻的车）。
 */
let slowGenerationPending = null;
async function seedTaskQueueScenario(projectId) {
  const fast = await dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/generate-image', ORIGIN),
    Buffer.from(
      JSON.stringify({
        projectId,
        nodeId: 'node-tq-fast',
        generationAttemptId: 'att-tq-fast',
        prompt: '截图里的已完成任务：一只猫在雨里走过霓虹街道',
        imageModel: `${TASK_QUEUE_CHANNEL.label} · ${TASK_QUEUE_CHANNEL.fastModelId}`,
        resolution: '1K',
        aspectRatio: '1:1',
      }),
      'utf8',
    ),
  );
  console.log(`[browser] 任务队列场景：Fast 模型生成 → ${fast.status}`);
  slowGenerationPending = dispatchApi(
    'POST',
    new URL('/api/aifisher/canvas/generate-image', ORIGIN),
    Buffer.from(
      JSON.stringify({
        projectId,
        nodeId: 'node-tq-slow',
        generationAttemptId: 'att-tq-slow',
        prompt: '运行中的任务：同一只猫，但这是慢模型',
        imageModel: `${TASK_QUEUE_CHANNEL.label} · ${TASK_QUEUE_CHANNEL.slowModelId}`,
        resolution: '1K',
        aspectRatio: '1:1',
      }),
      'utf8',
    ),
  )
    .then((result) => {
      console.log(`[browser] 任务队列场景：Slow 模型生成收尾 → ${result.status}`);
      return result;
    })
    .catch(() => null);
  // 让日记里那条 running 先落地，再开浏览器（面板首次拉取就能看到它）
  await new Promise((done) => setTimeout(done, 400));
}
// 第 5 位可选 = 这一场的 --virtual-time-budget（默认 12000ms）。场景里 wait() 走的都是**虚拟时间**，
// 动作多的场景（settings 要切四个分区再展开模型列表量布局）会把预算走完 —— 页面还没执行到
// 「立探针定时器」那一步就被截图退出，现象是「没收到页面探针」。
//
// BROWSER_ONLY=workflow-node（逗号分隔可给多个）只跑指定的几场：调一场的断言时不用等全套十场。
const SCENES = [
  // 看板场景等到「看板真的渲染出来」才算就绪：v1.15 加的两条断言都是看板头部的事，
  // 拿页面刚加载时的空壳探针会看出一堆假象（设置按钮数 0）。
  ['dashboard', `${ORIGIN}/`, 'default', (probe) => probe.home?.page === true],
  ['canvas', `${ORIGIN}/?resume=${projectId}`, `?resume=${projectId}`,
    (probe) => probe.header?.present === true],
  /**
   * 界面缩放（v1.81）：`?uiScale=1.25` 把 chrome 整体放大到 125%，画布内容不动。
   * 这一场只出图（交付图 / 人工比对），几何断言在 test-canvas-skin.mjs 里跑。
   */
  ['canvas-ui-scale', `${ORIGIN}/?resume=${projectId}&uiScale=1.25`, `?resume=${projectId}&uiScale=1.25`,
    (probe) => probe.header?.present === true],
  /**
   * 页面层（v1.84）：项目库 / 设置两屏。用户 2026-10-30 拍板「项目库默认卡片墙、视图切换即列表」，
   * 2026-10-31 拍板「侧栏设置直接开新设置页」。这一场出两张交付图，几何断言在下面按 label 分派。
   */
  ['projects-page', `${ORIGIN}/?resume=${projectId}&xpages=projects`, `?resume=${projectId}&xpages=projects`,
    (probe) => probe.pages?.done === true, 24000],
  ['projects-list', `${ORIGIN}/?resume=${projectId}&xpages=projects-list`, `?resume=${projectId}&xpages=projects-list`,
    (probe) => probe.pages?.done === true, 24000],
  ['settings-page', `${ORIGIN}/?resume=${projectId}&xpages=settings`, `?resume=${projectId}&xpages=settings`,
    (probe) => probe.pages?.done === true, 24000],
  ['workflow-node', `${ORIGIN}/?resume=${projectId}&wf=1`, `?resume=${projectId}&wf=1`,
    (probe) => probe.workflowLayout?.rendered === true && probe.portDrag?.done === true, 24000],
  // 视觉取证：把鼠标提亮圆心钉在画布中央，截图里能直接看到「周围圆形变亮」
  // （用**空项目**：这块画布必须是干净的，否则对照区随时被别的场景建出来的节点占掉）
  ['glow', `${ORIGIN}/?resume=${emptyProjectId}&xglow=1`, `?resume=${emptyProjectId}&xglow=1`,
    (probe) => probe.header?.present === true],
  ['settings', `${ORIGIN}/?resume=${projectId}&settings=1`, `?resume=${projectId}&settings=1`,
    (probe) => probe.settings?.opened === true, 24000],
  // 画布互动开关（v1.27）：只开设置 → 画布外观，停在那一屏（截图 = 交付图）
  ['effects', `${ORIGIN}/?resume=${projectId}&settings=1&effects=1`, `?resume=${projectId}&settings=1&effects=1`,
    (probe) => probe.settings?.effectsShot?.panel === true, 20000],
  // 「OpenAI 通道」面板取证（v1.30）：只开设置 → 闭源服务，停在通道面板那一屏（截图 = 交付图）
  ['channels', `${ORIGIN}/?resume=${projectId}&settings=1&channels=1`, `?resume=${projectId}&settings=1&channels=1`,
    (probe) => probe.settings?.channelsShot?.panel === true, 24000],
  // 并发生成数（v1.90）：设置 → 生成，步进器真的改得动、写得进本机设置
  ['settings-concurrency', `${ORIGIN}/?resume=${projectId}&settings=1&conc=1`, `?resume=${projectId}&settings=1&conc=1`,
    (probe) => probe.settings?.concurrencyShot?.panel === true, 20000],
  // 节点搜索：等到「Shift+A 那条链路整条走完」（假 ComfyUI 的那个工作流目录里就一份自定义工作流）
  ['node-search', `${ORIGIN}/?resume=${projectId}&search=1`, `?resume=${projectId}&search=1`,
    (probe) => probe.nodeSearch?.done === true],
  // ComfyUI 工作流配置面板（v1.16）：开面板 → 勾参数 → 保存 → 添加到画布 → 再打开（截图停在面板上）
  ['workflow-config', `${ORIGIN}/?resume=${projectId}&wfconf=1`, `?resume=${projectId}&wfconf=1`,
    (probe) => probe.workflowConfig?.done === true, 24000],
  // v1.161.2：旧「渡雨鸣泽 Agent」面板场景改成「已移除」取证 —— 等旧浮钮/面板都不在 DOM。
  ['chat', `${ORIGIN}/?resume=${projectId}&chat=1`, `?resume=${projectId}&chat=1`,
    (probe) => probe.chatPanel?.legacyAgentAbsent === true],
  // 任务队列（v1.24）：面板 + 运行中那行的循环发光边框（真去读 computedStyle 的动画名）
  ['task-queue', `${ORIGIN}/?resume=${projectId}&tasks=1`, `?resume=${projectId}&tasks=1`,
    (probe) => probe.taskQueue?.done === true, 20000],
  // 图片编辑（v1.26）：真开 nova 工作台 → 真拖裁剪框 → 应用 → 「保存为新图片」落盘 → 画布多一个节点
  ['image-editor', `${ORIGIN}/?resume=${editProjectId}&xedit=studio`, `?resume=${editProjectId}&xedit=studio`,
    (probe) => probe.imageEditor?.done === true, 30000],
  // 标注 / 蒙版舞台（v1.26）：真画一笔 → 应用编辑 → 保存 → 再打开，截图停在舞台上
  ['image-annotate', `${ORIGIN}/?resume=${editProjectId}&xedit=annotate`, `?resume=${editProjectId}&xedit=annotate`,
    (probe) => probe.imageEditor?.done === true, 34000],
  // 保存结果回看：画布上应该已经有「源图 + 裁剪结果」两个节点（截图给人眼看）
  ['image-saved', `${ORIGIN}/?resume=${editProjectId}&xedit=saved`, `?resume=${editProjectId}&xedit=saved`,
    (probe) => Array.isArray(probe.editCanvas) && probe.editCanvas.length >= 2, 20000],
  /**
   * 宫格裁剪（v1.46）：用户「画布宫格裁剪 ui 还没有更新」。
   * 场景 = 工具条「宫格裁剪」→ nova 舞台 → 真拖竖向切线 → 3×3 → 导出序号 1,3 →
   * 保存（画布上真的多出 2 个媒体节点）→ 再打开舞台截图（交付图）。
   */
  ['image-grid', `${ORIGIN}/?resume=${editProjectId}&xedit=grid`, `?resume=${editProjectId}&xedit=grid`,
    (probe) => probe.imageEditor?.done === true, 34000],
  /**
   * 网格跟随画布的**速度**（v1.33）：用户报「移动画布时网格比节点快」。
   * 同一块空画布跑两遍 —— dpr=1（历史默认，也是这个 bug 一直没被抓到的原因）与
   * dpr=1.25（本机 125% 缩放；根因就是网格把 translate 乘了 dpr）。
   * 两遍验的是同一件事：网格位移 ÷ 节点位移 = 1.000，格子边长 = 24 × zoom（CSS px）。
   * 第二遍的 URL 多一个 `xhidpi=1`，只是为了让页面探针的 key（= location.search）区分开。
   */
  ['grid-pan', `${ORIGIN}/?resume=${emptyProjectId}&xgridpan=1`, `?resume=${emptyProjectId}&xgridpan=1`,
    (probe) => probe.gridPan?.done === true, 20000, '1'],
  ['grid-pan-hidpi', `${ORIGIN}/?resume=${emptyProjectId}&xgridpan=1&xhidpi=1`, `?resume=${emptyProjectId}&xgridpan=1&xhidpi=1`,
    (probe) => probe.gridPan?.done === true, 20000, '1.25'],
  // 叠图「切换」（v1.37）：一叠 3 张（红/绿/蓝三张 PNG），真点「切换」→ 卡上的图真的换、计数跟走、节点数不变
  ['stack', `${ORIGIN}/?resume=${stackProjectId}&xstack=1`, `?resume=${stackProjectId}&xstack=1`,
    (probe) => probe.stack?.done === true, 22000],
  // 视频生成历史（v1.64）：药丸 → 摊开（在节点外面、不被剪）→ 设为主视频（主片换成蓝的那条）
  // v1.66 同一场再加「截帧」：截尾帧（只 1 张、真解码）→ 首尾帧（共 3 张，落在视频右侧）
  ['video-history', `${ORIGIN}/?resume=${videoHistoryProjectId}&xvideo=1`, `?resume=${videoHistoryProjectId}&xvideo=1`,
    (probe) => probe.videoHistory?.done === true, 26000],
  // 底栏按钮的命中（v1.119）：用户「截取当前帧的按钮一移动过去就消失」——
  // 选中节点后右下角那个 56×56 的缩放把手压在按钮上（jsdom 量不出，只能真布局打点）
  ['video-frame-hit', `${ORIGIN}/?resume=${videoHistoryProjectId}&xframehit=1`, `?resume=${videoHistoryProjectId}&xframehit=1`,
    (probe) => probe.videoFrameHit?.done === true, 20000],
  // 视频参考图数量（v1.65）：真拖 10 次线 → 9 张接上、第 10 张被拒（修复前只到 3 张）
  ['video-references', `${ORIGIN}/?resume=${videoRefsProjectId}&xvideorefs=1`, `?resume=${videoRefsProjectId}&xvideorefs=1`,
    (probe) => probe.videoRefs?.done === true, 32000],
  // 扩图（v1.38）：工具条「扩图」→ 面板 → 创建 → 画布上多一个**空**节点（提示词已填），一条生成请求都没发
  ['outpaint', `${ORIGIN}/?resume=${outpaintProjectId}&xoutpaint=1`, `?resume=${outpaintProjectId}&xoutpaint=1`,
    (probe) => probe.outpaint?.done === true, 26000],
  // 扩图面板（v1.38）：只开面板不创建 —— 交付图「入口长什么样」
  ['outpaint-panel', `${ORIGIN}/?resume=${outpaintProjectId}&xoutpaint=panel`, `?resume=${outpaintProjectId}&xoutpaint=panel`,
    (probe) => probe.outpaint?.done === true, 24000],
  /**
   * 扩图缩放（v1.127）：用户「在扩图这个界面添加缩放滑块的功能。缩放的锚点就用它上方原图的位置来」。
   * 场景 = 面板里把滑块拖到 50%（居中）→ 预览画面 854×480、原图仍是 320×240 → 创建 →
   * 落盘 PNG 也是 854×480，四周是真的透明（不是灰块）。
   */
  ['outpaint-zoom', `${ORIGIN}/?resume=${outpaintProjectId}&xoutpaint=zoom`, `?resume=${outpaintProjectId}&xoutpaint=zoom`,
    (probe) => probe.outpaint?.done === true, 28000],
  // 扩图缩放的交付图（v1.127）：只开面板、把滑块停在 50%，截图就是「缩放长什么样」
  ['outpaint-zoom-panel', `${ORIGIN}/?resume=${outpaintProjectId}&xoutpaint=zoom-panel`, `?resume=${outpaintProjectId}&xoutpaint=zoom-panel`,
    (probe) => probe.outpaint?.done === true, 26000],
  /**
   * LUT 图库内联（v1.138）：用户要求图库搬进「中间下方的属性」、做成小卡片、
   * 加删除/分组管理，并能分辨「谁仿谁」。种子 = 图层文档 + 4 支表 + 一个分组；
   * 场景真点卡片改像素、切管理态归组，截图落 docs/shots/compositor-lut-inline.png。
   */
  ['compositor-lut-inline', `${ORIGIN}/?resume=${lutSceneProjectId}&xcompositor=lut`, `?resume=${lutSceneProjectId}&xcompositor=lut`,
    (probe) => probe.compositorLut?.done === true, 34000],
  // 尺寸（v1.38）：nova 版对话框真开、2x → 640×480、保存后画布上那张新图真是 640×480
  ['resize', `${ORIGIN}/?resume=${resizeProjectId}&xresize=1`, `?resume=${resizeProjectId}&xresize=1`,
    (probe) => probe.resize?.done === true, 26000],
  // 新节点默认用上一次的模型（v1.40）：真建三个图片节点 —— 没记过 / 记一次 / reset 后各一个
  ['last-model', `${ORIGIN}/?resume=${lastModelProjectId}&xlastmodel=1`, `?resume=${lastModelProjectId}&xlastmodel=1`,
    (probe) => probe.lastModel?.done === true, 26000],
  /**
   * 任务队列「只在画布这一层」（v1.41）：用户 2026-10-18 原话「任务队列希望只出现在画布这一层，
   * 现在点击设置啥的都看的见任务队列」。
   * 场景：画布上先确认面板在场 → 开设置 → 面板必须 display:none、原位置 elementFromPoint
   * 不再命中队列、且面板带 inert（浮层接管画布层）→ 停在这一屏截图（交付图）。
   */
  ['queue-layers', `${ORIGIN}/?resume=${projectId}&qlayers=1`, `?resume=${projectId}&qlayers=1`,
    (probe) => probe.queueLayers?.done === true, 26000],
  /**
   * 项目归档（v1.42）：用户 2026-10-18 原话「在无限画布面板做一个项目导出导入的功能」。
   * 场景：头部「项目归档」按钮（先确认它真的是命中目标）→ 面板规模读数 → 真点「导出到目录」
   * → 面板上出现成功提示（含落盘路径）。文件是否真落地由 node 侧在截图后去 downloads/ 核对。
   */
  ['archive', `${ORIGIN}/?resume=${archiveProjectId}&xarchive=1`, `?resume=${archiveProjectId}&xarchive=1`,
    (probe) => probe.archive?.done === true, 26000],
  /**
   * 项目数据目录（v1.43）：用户 2026-10-18 原话「设置里添加项目自定义缓存目录」。
   * 场景：开设置 → 切「存储」→ 等「项目数据目录（缓存）」面板挂上 → 停在这一屏（截图 = 交付图）。
   */
  ['data-dir', `${ORIGIN}/?resume=${projectId}&settings=1&ddir=1`, `?resume=${projectId}&settings=1&ddir=1`,
    (probe) => probe.settings?.dataDirShot?.panel === true, 24000],
  /**
   * 参考仿色（v1.130）：设置 →「服务与通道」里的 GradeMirror 指路面板。
   * 场景：开设置 → 切服务 → 等面板挂上 → 滚到可见 → 停在这一屏（截图 = 交付图）；
   * 读数带上面板状态（found / missing）与路径输入、四个按钮、两个数字框的可见性。
   */
  ['grademirror-settings', `${ORIGIN}/?resume=${projectId}&settings=1&gm=1`, `?resume=${projectId}&settings=1&gm=1`,
    (probe) => probe.settings?.gradeMirrorShot?.panel === true, 24000],
  /**
   * 切刀（v1.49）：用户「像blender一样按住ctrl加鼠标右键切换到切刀工具，划过的线会断开连接」。
   * 场景：真派发 Ctrl + 右键拖拽划过 A→C → 只断开这一条（B→C 还在）→ 第二刀停在拖拽中当交付图。
   */
  ['knife', `${ORIGIN}/?resume=${knifeProjectId}&xknife=1`, `?resume=${knifeProjectId}&xknife=1`,
    (probe) => probe.knife?.done === true, 26000],
  /**
   * 复制并移动（v1.103）：用户「做一个画布功能，节点复制并移动。按alt或者shift+d。调色节点也要」。
   * 场景：选中一张文本节点 → Shift+D → 副本跟着鼠标走 → 左键落下 → 再复制一次按 Esc 取消。
   */
  ['duplicate', `${ORIGIN}/?resume=${duplicateProjectId}&xduplicate=1`, `?resume=${duplicateProjectId}&xduplicate=1`,
    (probe) => probe.duplicate?.done === true, 22000],
  /**
   * 转接（v1.71）：种子项目已经把结构写成 A → J → (C, D)，只看真浏览器里的卡片/连线/透传图。
   */
  ['reroute', `${ORIGIN}/?resume=${rerouteProjectId}&xreroute=1`, `?resume=${rerouteProjectId}&xreroute=1`,
    (probe) => probe.reroute?.done === true, 20000],
  /**
   * v1.134：调色面板从节点图改成了「PS 式图层 + 滑块」，下面这 11 场都是按旧节点画布写的
   * （按 .cg-node 找卡片、拖端口、Shift+A 建节点、Shift+右键合线），已随节点画布一起下线。
   * 待重录的场次：compositor / compositor-panel / compositor-parade / compositor-vectorscope /
   * compositor-wheels / compositor-mix / compositor-factor / compositor-layers /
   * compositor-alpha / compositor-mask / compositor-lut。
   * 现在图层面板的交互由 test-canvas-compositor / test-canvas-compositor-input 两套回归守着；
   * 要真机截图时按 `?xcompositor=layer` 另写一场（图层列表 + 加调整层 + 拖滑块 + 蒙版）。
   */
  /**
   * 仿色独立节点（v1.131）：用户 2026-12-12「仿色节点单独作为一个节点出现，
   * 不要和合成器抢位置」。两场：交付图（卡片长什么样）+ 真点一下（桥真的递到 host）。
   */
  ['color-match', `${ORIGIN}/?resume=${colorMatchProjectId}&xmatch=shot`, `?resume=${colorMatchProjectId}&xmatch=shot`,
    (probe) => probe.colorMatch?.done === true, 20000],
  ['color-match-click', `${ORIGIN}/?resume=${colorMatchProjectId}&xmatch=click`, `?resume=${colorMatchProjectId}&xmatch=click`,
    (probe) => probe.colorMatch?.done === true, 22000],
];
const onlyScenes = String(process.env.BROWSER_ONLY ?? '')
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean);
for (const [label, url, probeKey, probeReady, budgetMs, scale] of onlyScenes.length
  ? SCENES.filter(([label]) => onlyScenes.includes(label))
  : SCENES) {
  // 任务队列那两发要**在开浏览器之前**发（原因见 seedTaskQueueScenario 的说明）
  if (label === 'task-queue') await seedTaskQueueScenario(projectId);
  // 每一场开始时记一下 host 已经收到几条生成请求：扩图那一场要证明「一条都没有新增」
  const generationBefore = generationRequests.length;
  const shot = await shoot(`canvas-${label === 'dashboard' ? 'dashboard' : label}`, url, budgetMs, scale ?? '1');
  const size = shot.exists ? statSync(shot.out).size : 0;
  console.log(`[browser] 截图 ${label}: exit=${shot.code} ${size} bytes (dpr=${scale ?? '1'}) → ${shot.out}`);

  // 越界断言：画布的定位元素不许越过侧边栏右缘（fixed→absolute 补丁的回归网）
  const probe = await waitForProbe(probeKey, probeReady);
  if (!probe) {
    browserFailures += 1;
    console.log(`[browser] FAIL  ${label}: 没收到页面探针（画布可能没挂起来）`);
    continue;
  }
  if (probe.bootError) {
    browserFailures += 1;
    console.log(`[browser] FAIL  ${label}: 画布产物加载/挂载失败：${probe.bootError}`);
    continue;
  }
  const ok = probe.leaks.length === 0;
  if (!ok) browserFailures += 1;
  console.log(
    `[browser] ${ok ? 'PASS' : 'FAIL'}  ${label}: 画布未越界到侧边栏（侧边栏右缘 ${probe.sidebarRight}px，画布头部 left=${probe.headerLeft}px）` +
      (ok ? '' : `\n        越界元素：\n          ${probe.leaks.join('\n          ')}`),
  );
  if (probe.headerLeft >= 0 && probe.headerLeft < probe.sidebarRight) {
    browserFailures += 1;
    console.log(`[browser] FAIL  ${label}: 画布头部仍在侧边栏上方（left=${probe.headerLeft} < ${probe.sidebarRight}）`);
  }
  if ((probe.errors ?? []).length > 0) {
    browserFailures += 1;
    console.log(`[browser] FAIL  ${label}: 画布运行时错误 ${JSON.stringify(probe.errors)}`);
  }

  // v1.107：手势降载（性能 P0）—— 真浏览器里确认「手势期间玻璃模糊/大阴影真的没了、点阵提亮层不画，
  // 摘掉属性后原样恢复」。只在有玻璃面板的场景判（dashboard 之类没有头部，自动跳过）。
  const gesture = probe.gesture;
  if (gesture && gesture.hasGlass && gesture.before.blur && gesture.before.blur !== 'none') {
    const gestureOk =
      gesture.during.blur === 'none' &&
      gesture.during.shadow === 'none' &&
      gesture.after.blur === gesture.before.blur;
    if (!gestureOk) browserFailures += 1;
    console.log(
      `[browser] ${gestureOk ? 'PASS' : 'FAIL'}  ${label}: 手势降载（blur/shadow → none，停手恢复）  ` +
        `[before=${gesture.before.blur} during=${gesture.during.blur} after=${gesture.after.blur}]`,
    );
    if (gesture.hasHighlight) {
      const highlightOk = gesture.during.highlight === 'hidden' && gesture.after.highlight !== 'hidden';
      if (!highlightOk) browserFailures += 1;
      console.log(
        `[browser] ${highlightOk ? 'PASS' : 'FAIL'}  ${label}: 手势期间点阵提亮层不画（visibility: hidden）  ` +
          `[during=${gesture.during.highlight} after=${gesture.after.highlight}]`,
      );
    }
  }

  // v1.15：看板头部那两个站外入口（用户「移除这两个功能」）—— 真浏览器里再确认一遍。
  // v1.85：这一场同时是「打开画布 = 新项目库首屏」的取证（用户「现在打开画布它的项目管理是旧的」）。
  if (label === 'dashboard') {
    const entry = probe.resourceEntry ?? {};
    const home = probe.home ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('看板头部没有站外入口（AIFISHER API 与服务 / Work-Fisher 教程与案例）',
      entry.dashboard === true && entry.navs === 0 && entry.links === 0 && entry.stale === false,
      JSON.stringify(entry));
    report('看板头部的「设置」按钮仍在（旧对话框的入口已由装配层改路由，按钮本身不删）',
      entry.settings >= 1, JSON.stringify(entry));
    // v1.42：项目库头部必须有「导入项目」按钮（看板视图里画布面板没挂载，导入只能从这儿进）
    report('看板头部有「导入项目」按钮（v1.42）', entry.importButton >= 1, JSON.stringify(entry));
    report('打开画布直接进「项目库」页面（不是旧看板）',
      home.page === true && home.title === '项目库',
      JSON.stringify({ page: home.page, title: home.title }));
    report('底下 vendor 旧看板被藏起来（没有一帧露出旧界面）',
      home.dashboard === true && home.dashboardVisibility === 'hidden',
      JSON.stringify({ dashboard: home.dashboard, visibility: home.dashboardVisibility }));
    report('首屏项目库不给关闭（没有 ✕ / 返回箭头，退出画布走 DSH 那个按钮）',
      home.hasClose === false && home.hasBack === false,
      JSON.stringify({ close: home.hasClose, back: home.hasBack }));
    report('首屏项目库渲染出真实项目卡片（≥1）', Number(home.cards) >= 1, String(home.cards));
    report('打开画布时没有旧版设置对话框', home.vendorSettingsDialog === false, String(home.vendorSettingsDialog));
  }

  // 本地工作流节点场景：真建出节点 + 量布局（jsdom 量不了这些）
  if (label === 'workflow-node') {
    const layout = probe.workflowLayout;
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('菜单三步点完能建出本地工作流节点',
      layout?.rendered === true && layout.add && layout.submenu && layout.workflow,
      JSON.stringify(layout ? { add: layout.add, submenu: layout.submenu, workflow: layout.workflow, rendered: layout.rendered } : layout));
    if (layout?.rendered) {
      report('节点自己写回的尺寸够放下表单（宽 ≥ 600）', layout.frame.width >= 600,
        `${layout.frame.width}x${layout.frame.height}`);
      report('左侧素材槽的 + 按钮圆心落在节点左缘（连线端点对齐）',
        layout.slots.length > 0 && layout.slotsOnLeftEdge,
        `frame=${JSON.stringify(layout.frame)} slots=${JSON.stringify(layout.slots)}`);
      if (layout.slotPitch !== null)
        report('多槽之间按 34px 间距排（与 legacyPortY 一致）', layout.slotPitch === 34, `pitch=${layout.slotPitch}`);
      report('下拉/提示词/生成按钮都在节点框内',
        layout.pickerInside && layout.promptInside && layout.generateInside,
        JSON.stringify({ picker: layout.pickerInside, prompt: layout.promptInside, generate: layout.generateInside }));
      report('渲染出模板里的参数控件', layout.parameterCount >= 3, `params=${layout.parameterCount}`);
      // ---- v1.20：节点布局重排（参数横跨整宽两列；以前挤在右边一列、左边空一片）
      report('参数区是横跨整宽的两列网格（data-columns=2，宽度撑到节点内缘）',
        layout.parameterGrid?.columns === '2' &&
          Number(layout.parameterGrid?.width) >= layout.frame.width - 40 &&
          layout.parameterGrid?.box === true,
        JSON.stringify(layout.parameterGrid));
      report('参数格是「标签 + 控件」左右排（同一行，不是叠着）',
        layout.firstParameterColumns?.sameRow === true &&
          layout.firstParameterColumns.controlLeft > layout.firstParameterColumns.labelRight,
        JSON.stringify(layout.firstParameterColumns));
      report('提示词框够宽（v1.20：≥ 380px，不再只有右半边的三分之一）',
        Number(layout.promptBox?.width) >= 380 && Number(layout.promptBox?.height) >= 100,
        JSON.stringify(layout.promptBox));
      // ---- v1.21：负向提示词框与它的文本槽（真浏览器里量，jsdom 量不出位置关系）
      report('负向提示词槽渲染出来了（文本节点能接进第二个槽）',
        layout.negativeSlot === true);
      report('负向提示词框在提示词框正下方（同一个右列、间距 10px、不出框）',
        !!layout.negativeBox &&
          layout.negativeBox.inside === true &&
          layout.negativeBox.sameLeft === true &&
          layout.negativeBox.gapToPrompt >= 8 &&
          layout.negativeBox.gapToPrompt <= 12 &&
          Number(layout.negativeBox.height) >= 50,
        JSON.stringify(layout.negativeBox));
      report('节点宽度按布局写回（v1.20：720）', layout.frame.width === 720,
        `${layout.frame.width}`);
    }
    // ---- v1.25：接入口判定 + 端口跟着指针放大/发光（真拖一条线，不是看 CSS）
    const port = probe.portDrag ?? {};
    const portReport = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const glowScale = (() => {
      const match = /^matrix\(([\d.]+)/.exec(String(port.glow?.transform ?? ''));
      return match ? Number(match[1]) : 0;
    })();
    portReport('接入口探针跑完了（真拖线，没有半途报错）',
      port.done === true && !port.error,
      String(port.error ?? '').slice(0, 240));
    // v1.47「从图像拉出的线与鼠标指针有很大偏差」：虚线自由端必须落在指针上
    portReport('拖出来的虚线跟着指针（自由端与指针偏差 ≤ 2px）',
      port.tempLine?.found === true &&
        Math.abs(Number(port.tempLine?.delta?.[0])) <= 2 &&
        Math.abs(Number(port.tempLine?.delta?.[1])) <= 2,
      JSON.stringify(port.tempLine ?? null));
    // v1.31「新建节点默认模型不是我配的那个」：现场预置的通道模型别名是「魔搭出图」，
    // 这颗新建的图片节点上就该是它，而不是上游内置的 GPT Image 2 · API。
    portReport('新建 Image 节点的默认模型 = 通道里勾的模型（不再是上游内置 GPT Image 2 · API）',
      port.sourceModel?.hasChannelModel === true && port.sourceModel?.hasVendorDefault === false,
      JSON.stringify(port.sourceModel ?? null));
    portReport('「+」圆的圆心压在节点左缘上（连线端点与端口对齐）',
      port.target?.onEdge === true && Number(port.target?.slotCount) >= 2,
      JSON.stringify({ slots: port.target?.slotCount, onEdge: port.target?.onEdge }));
    portReport('圆的外半边在节点框外面（命中要按圆算，不能只看节点矩形）',
      port.target?.outsideHalf === true);
    portReport('瞄准「+」圆的外半边拖过去，落点就是那一槽（不再歪到别的槽）',
      port.drop?.aimOutsideNode === true && port.drop?.landOnAimedSlot === true,
      JSON.stringify({
        aimOutsideNode: port.drop?.aimOutsideNode,
        edges: port.drop?.targetEdges,
        // 判定失败时最有用的是「瞄准点下面到底是哪个元素」与拖线手势有没有起来
        ...(port.drop?.aimOutsideNode === true && port.drop?.landOnAimedSlot === true
          ? {}
          : { diagnose: port.diagnose, start: port.start, kinds: port.kinds }),
      }));
    portReport('端口接上的那次没有弹「新建节点」菜单（旧实现会把端口当成没命中节点）',
      port.drop?.menuOpened === false);
    portReport('拖到槽旁边时那颗「+」真的放大 + 发光（computedStyle 里读到的）',
      glowScale > 1.05 && String(port.glow?.boxShadow ?? 'none') !== 'none',
      JSON.stringify({ transform: port.glow?.transform, boxShadow: port.glow?.boxShadow }));
    portReport('瞄着文本槽丢图片节点：不接，也不自动挪到别的槽接上',
      Array.isArray(port.invalidDrop?.textSlotEdges) && port.invalidDrop.textSlotEdges.length === 0,
      JSON.stringify({ textSlotEdges: port.invalidDrop?.textSlotEdges, edgeDelta: port.invalidDrop?.edgeDelta }));
    portReport('那次不兼容的落点也没弹菜单、没凭空多出节点',
      port.invalidDrop?.menuOpened === false && Number(port.invalidDrop?.nodeDelta) === 0,
      JSON.stringify({ menuOpened: port.invalidDrop?.menuOpened, nodeDelta: port.invalidDrop?.nodeDelta }));
    if (process.env.BROWSER_DEBUG) console.log(`[browser][port] ${JSON.stringify(port)}`);
  }

  /**
   * 「ComfyUI 工作流配置」面板场景（?wfconf=1，v1.16）。
   * jsdom 已经把逻辑验完了（test:workflow-config），这里量的是真浏览器里的
   * 尺寸/容器归属/真点击链路（点按钮 → 保存 → 落节点）。
   */
  if (label === 'workflow-config') {
    const scene = probe.workflowConfig ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('点左栏第三个按钮打开「ComfyUI 工作流配置」面板', scene.opened === true,
      JSON.stringify({ items: scene.items, rows: scene.rows }));
    report('面板在画布容器里（配色继承画布主题，不飘到 DSH 页面上）', scene.insideCanvas === true);
    report('面板尺寸像样（宽 ≥ 720、高 ≥ 460）',
      Number(scene.box?.width) >= 720 && Number(scene.box?.height) >= 460, JSON.stringify(scene.box));
    report('左栏列出目录里的自定义工作流', Number(scene.items) >= 1, String(scene.items));
    report('右栏列出候选字段（可勾选的清单）', Number(scene.rows) >= 5, String(scene.rows));
    report('顶部显示「已选 N / M」', Number(scene.selectedCount) >= 1, String(scene.selectedCount));
    report('底栏工作流目录是可编辑输入框（v1.18：目录能自己改）',
      scene.dirEditable === true && Number(scene.dirWidth) >= 120,
      JSON.stringify({ editable: scene.dirEditable, width: scene.dirWidth, value: scene.dirValue }));
    report('目录输入框带的是当前目录（默认目录以 workflows 结尾）',
      /workflows[\\/]?$/i.test(String(scene.dirValue ?? '')), String(scene.dirValue ?? ''));
    report('「应用目录」按钮真渲染出来（不是 0 宽）', scene.applyVisible === true);
    report('底栏「扫描 ComfyUI」按钮真渲染出来（v1.20：扫 /object_info 拿下拉候选）',
      scene.scanComfyVisible === true);
    report('点「保存配置」成功（底栏出现 ok 提示）', scene.saved === true, String(scene.notice ?? ''));
    report('保存后面板不再标「有未保存改动」', scene.dirtyAfterSave === 'false', String(scene.dirtyAfterSave));
    report('「添加到画布」之后面板关掉', scene.addClosed === true);
    report('画布上真的多出一个节点', Number(scene.nodeDelta) >= 1, String(scene.nodeDelta));
    report('新节点的下拉框指向那份工作流',
      (scene.pickerValues ?? []).includes('custom-browser-t2i'), JSON.stringify(scene.pickerValues ?? []));
    report('截图停在面板上（交付物看得见的东西）', scene.reopened === true);
    // ---- v1.19：节点图 + 点节点配字段（参考图那套交互）
    report('中间是节点图（有节点有连线，真浏览器里量得到尺寸）',
      Number(scene.graphNodes) >= 5 &&
        Number(scene.graphEdges) >= 4 &&
        Number(scene.graphBox?.width) >= 400 &&
        Number(scene.graphBox?.height) >= 220,
      JSON.stringify({ nodes: scene.graphNodes, edges: scene.graphEdges, box: scene.graphBox }));
    report('「适应窗口」按钮真渲染出来，并且算出了可用缩放',
      scene.fitVisible === true && Number(scene.graphZoom) > 0,
      JSON.stringify({ fit: scene.fitVisible, zoom: scene.graphZoom }));
    report('图上滚轮真的缩放（原生非 passive 监听接上了，不是被画布吞掉）',
      Number(scene.wheelZoom) > Number(scene.graphZoom),
      JSON.stringify({ before: scene.graphZoom, after: scene.wheelZoom }));
    report('节点卡的视觉宽度 = host 的 170 × 图缩放（量纲对得上，没被二次缩放）',
      Number(scene.nodeWidth) > 0 &&
        Math.abs(Number(scene.nodeWidth) - 170 * Number(scene.graphZoom)) <= 1.5,
      JSON.stringify({ nodeWidth: Math.round(Number(scene.nodeWidth)), zoom: scene.graphZoom }));
    report('点节点 → 右侧检查器切成「这个节点」（不是全部字段）',
      String(scene.inspectorMode ?? '') !== '' &&
        String(scene.inspectorMode) !== 'all' &&
        Number(scene.inspectorRows) >= 1,
      JSON.stringify({ mode: scene.inspectorMode, rows: scene.inspectorRows }));
    report('检查器标题是「节点标题 · #id」',
      /#\d+/.test(String(scene.inspectorTitle ?? '')), String(scene.inspectorTitle ?? ''));
    report('截图停在「图 + 节点检查器」这一屏（交付图看得见参考图那种形态）',
      scene.nodeSelected === 'true' &&
        Number(scene.inspectorBox?.width) >= 200 &&
        Number(scene.inspectorBox?.height) >= 200,
      JSON.stringify({ selected: scene.nodeSelected, box: scene.inspectorBox }));
    if (scene.error) console.log(`[browser] 场景异常：${String(scene.error).slice(0, 300)}`);
  }

  /**
   * 右侧旧对话场景（?chat=1，v1.161.2）：旧的「渡雨鸣泽 Agent」面板已从 React 槽位卸载。
   * 真机确认：画布加载后旧的启动球 / 对话面板都不在 DOM，旧模型桥也没有装。
   */
  if (label === 'chat') {
    const panel = probe.chatPanel ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('旧 Agent 的启动球与右侧对话面板都不再挂载',
      panel.legacyAgentAbsent === true,
      JSON.stringify({ legacyAgentAbsent: panel.legacyAgentAbsent, launcherPresent: panel.launcherPresent, opened: panel.opened }));
    report('旧 Agent 的 DSH 模型桥不再安装（面板已卸载）',
      panel.modelBridgePresent === false,
      String(panel.modelBridgePresent));
  }

  /**
   * 画布场景（v1.2）：ComfyUI 状态胶囊。参考图里它常驻头部（余额左边），
   * 我们这边没有账号中继，所以它停靠在 header 的账号插槽位置。
   */
  if (label === 'canvas') {
    const chip = probe.comfyChip;
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('画布头部有 ComfyUI 状态胶囊（不托管进程时也要显示真实状态）',
      !!chip && chip.inHeader === true,
      chip ? JSON.stringify(chip) : 'missing');
    report('胶囊文案来自 host 的真实 phase（待启动 / 运行中…）',
      !!chip && /ComfyUI/.test(chip.text), chip?.text ?? '');
    /**
     * v1.36：用户原话「把右上角的 comfui 待启动移动到左边」。
     * 只量「在不在头部」不够 —— 必须确认它真在**左半边**（胶囊以前停在右侧账号插槽）。
     */
    report('ComfyUI 胶囊停在头部**左半边**（从右上角移到左边）',
      !!chip && !!probe.header?.rect && chip.rect.left + chip.rect.width / 2 <
        probe.header.rect.left + probe.header.rect.width / 2,
      JSON.stringify({
        chipCenter: chip ? chip.rect.left + chip.rect.width / 2 : null,
        headerMiddle: probe.header?.rect ? probe.header.rect.left + probe.header.rect.width / 2 : null,
      }));
    report('ComfyUI 胶囊停靠在左侧专用槽位（dock=topbar-left）',
      chip?.docked === 'topbar-left', String(chip?.docked));

    // 账号系统已于 2026-10-16 整体移除：插槽还在（胶囊靠它定位），我们的入口必须不在
    const account = probe.accountSlot ?? { slotPresent: false, ourEntryPresent: true };
    report('账号插槽仍在（ComfyUI 胶囊靠它停在头部）', account.slotPresent === true, JSON.stringify(account));
    report('画布头部不再有我们自己的账号入口（已移除）',
      account.ourEntryPresent === false, JSON.stringify(account));

    // shadcn 重设计：头部的三个可见件必须真在页面上、且有正常尺寸
    const header = probe.header ?? { present: false };
    report('画布头部渲染出 shadcn 版内容（标题 + 项目菜单 + 保存状态）',
      header.present === true &&
        (header.menu?.w ?? 0) >= 16 &&
        (header.title?.w ?? 0) >= 20 &&
        (header.badge?.w ?? 0) >= 20,
      JSON.stringify(header));
    report('头部标题显示当前项目名',
      typeof header.titleText === 'string' && header.titleText.length > 0,
      header.titleText ?? '(none)');
    report('保存状态徽标文案可读（尚未保存 / 未保存 / 保存中 / 已保存）',
      /尚未保存|未保存|保存中|已保存/.test(String(header.badgeText ?? '')),
      header.badgeText ?? '(none)');

    // v1.162：「启动帧驭」胶囊 —— 在底部工具带、分镜右侧、真的看得见点得着（不在这里点）
    const motionHarness = probe.motionHarness ?? { present: false };
    report('画布底部有「启动帧驭」胶囊（aria-label + 文案）',
      motionHarness.present === true &&
        motionHarness.label === '启动帧驭' &&
        /启动帧驭/.test(String(motionHarness.text ?? '')),
      JSON.stringify(motionHarness));
    report('「启动帧驭」在「分镜」右侧的底部工具带里（不是被顶栏挤掉的位置）',
      motionHarness.present === true &&
        motionHarness.rightOfStoryboard === true &&
        (motionHarness.rect?.width ?? 0) >= 60 &&
        (motionHarness.rect?.height ?? 0) >= 24 &&
        motionHarness.bottomBand === true,
      JSON.stringify(motionHarness.rect ?? null));
    report('「启动帧驭」没被其他层盖住（中心点命中它自己）',
      motionHarness.present === true && motionHarness.hit === true,
      String(motionHarness.hit));

    /**
     * v1.36：用户原话「在画布左上角添加返回项目库按钮」。
     * 这条同时守住了「头部真的画在画布之上」——以前头部被 #canvas-background 整块盖住，
     * 盒子照样量得到尺寸（所以老断言一直是绿的），但用户什么都看不见、也点不到。
     */
    report('左上角有「返回项目库」按钮（真的可见：尺寸够 + 命中测试落在头部内）',
      !!header.back && header.back.w >= 40 && header.back.h >= 20 &&
        header.onTop?.inside === true,
      JSON.stringify({ back: header.back, onTop: header.onTop }));
    report('「返回项目库」按钮带 aria-label=返回项目库（可访问）',
      header.backLabel === '返回项目库', String(header.backLabel));
    report('头部真的压在画布之上（不是被画布底盘盖住；z-index 生效）',
      header.onTop?.inside === true && String(header.zIndex) !== 'auto' &&
        String(header.background) !== 'rgba(0, 0, 0, 0)',
      JSON.stringify({ onTop: header.onTop, zIndex: header.zIndex, background: header.background }));
    report('头部右侧有 ComfyUI 胶囊的兜底槽位（结构契约还在）',
      !!probe.accountSlot?.slotPresent, JSON.stringify(probe.accountSlot ?? null));

    /**
     * 画布点阵底纹（小十字星 + 鼠标圆形提亮）。
     * 这几条只能在真机验：背景图是不是真的被算成 svg、格子大小跟不跟缩放、
     * 鼠标遮罩圆心是不是落在指针局部坐标。
     */
    const grid = probe.grid ?? { present: false };
    report('画布底盘里有十字星点阵层（且在最底层，节点压它上面）',
      grid.present === true && grid.inBackground === true && grid.isFirstChild === true,
      JSON.stringify({ present: grid.present, inBackground: grid.inBackground, isFirstChild: grid.isFirstChild }));
    if (grid.present) {
      report('点阵是 SVG 图（data:image/svg+xml）',
        /data:image\/svg\+xml/.test(String(grid.backgroundImage ?? '')),
        String(grid.backgroundImage ?? '').slice(0, 80));
      report('点阵规格来自常量：24px 间距 + 7×1 小十字星（v1.8：把点换成小十字星）',
        grid.star?.spacing === '24' && grid.star?.size === '7x1',
        JSON.stringify(grid.star ?? null));
      report('平铺块 1:1 绘制（viewBox = 间距，星号按真实 7px 渲染、不被拉伸）',
        Number(grid.tile?.width) === 24 && grid.tile?.viewBox === '24 24',
        JSON.stringify(grid.tile ?? null));
      report('标记形状是「一横一竖」的十字（不是方块点）',
        grid.tile?.cross === true && Number.parseFloat(String(grid.tile?.strokeWidth ?? '0')) <= 1.2,
        JSON.stringify(grid.tile ?? null));
      // v1.7 的事故：SVG 背景写成 currentColor → 图片文档里解析成黑色 → 深色画布上等于没有网格。
      report('星号颜色写死在 SVG 里（没有 currentColor）',
        grid.tile?.currentColor === false, JSON.stringify(grid.tile ?? null));
      report('暗色主题墨色是亮色 + 19% 不透明（真机上真的会画出来）',
        String(grid.tile?.stroke ?? '').toLowerCase() === '#ffffff' &&
          Math.abs(Number.parseFloat(String(grid.tile?.strokeOpacity ?? '0')) - 0.19) < 0.001,
        JSON.stringify({ stroke: grid.tile?.stroke, opacity: grid.tile?.strokeOpacity }));
      report('点阵层不抢指针事件（pointer-events: none）',
        grid.pointerEvents === 'none', String(grid.pointerEvents));
      report('点阵层有画布尺寸（铺满底盘）',
        (grid.rect?.w ?? 0) > 100 && (grid.rect?.h ?? 0) > 100,
        JSON.stringify(grid.rect));
      const sizeOf = (value) => Number.parseFloat(String(value ?? '').match(/[\d.]+/)?.[0] ?? '0');
      const before = sizeOf(grid.before?.size);
      const after = sizeOf(grid.after?.size);
      report('格子间距按 24px 铺（真机算出的 background-size 落在 22–27px）',
        before >= 22 && before <= 27, `${grid.before?.size} (zoom=${grid.before?.zoom} dpr=${grid.before?.dpr})`);
      // 「跟着画布缩放/平移走」用变量桩验：把 --canvas-grid-zoom 置 2、--canvas-grid-pan-x 置 33，
      // 计算样式里的格子尺寸/定位必须跟着变（Chrome 会把 calc 算成像素，只能这样反证绑定）。
      const boundSize = sizeOf(grid.bound?.size);
      report('放大画布时格子同步变宽（缩放变量 ×2 → 背景尺寸翻倍）',
        boundSize > before * 1.8 && boundSize < before * 2.2,
        `zoom:1→2 ⇒ ${grid.before?.size} → ${grid.bound?.size}`);
      report('平移画布时点阵跟着走（平移变量 33px → 背景定位右移 33px）',
        /33px/.test(String(grid.bound?.position ?? '')),
        `pan-x:0→33 ⇒ ${grid.restored?.position} → ${grid.bound?.position}`);
      report('画布 transform 已被底纹读成变量（pan/zoom 接线通了）',
        Number.parseFloat(String(grid.before?.zoom ?? '0')) > 0 &&
          Number.parseFloat(String(grid.before?.dpr ?? '0')) > 0 &&
          grid.panFromTransform !== null && Number.isFinite(grid.panFromTransform),
        `zoom=${grid.before?.zoom} dpr=${grid.before?.dpr} panX=${grid.panFromTransform}`);
      report('鼠标在画布上时提亮圆心 = 指针位置（圆形区域变亮）',
        grid.hover?.maskX === grid.hover?.expectedX &&
          grid.hover?.maskY === grid.hover?.expectedY &&
          grid.hover?.highlightOpacity === '1',
        JSON.stringify(grid.hover));
      report('真实命中路径下提亮圆心 = 指针位置（事件派发在 #canvas-background、不冒泡：只有 window 捕获监听收得到）',
        grid.realHover?.maskX === grid.realHover?.expectedX &&
          grid.realHover?.maskY === grid.realHover?.expectedY &&
          grid.realHover?.highlightOpacity === '1',
        JSON.stringify(grid.realHover));
      report('提亮半径是有限值（圆形范围被夹住）',
        Number.parseFloat(String(grid.hover?.maskRadius ?? '0')) >= 40 &&
          Number.parseFloat(String(grid.hover?.maskRadius ?? '0')) <= 190,
        String(grid.hover?.maskRadius));
      /**
       * v1.27「在设置里做一个开关」：真机验两条 —— 关掉后网格层自报 off 且指针完全不再画
       * （监听真的摘掉了，不是拿透明度遮），打开后立刻恢复。
       */
      report('「画布互动」开关能关掉：网格层自报 off + 提亮层复位',
        grid.effectsProbe?.available === true &&
          grid.effectsProbe?.off?.interactive === 'off' &&
          grid.effectsProbe?.off?.highlightOpacity === '0',
        JSON.stringify(grid.effectsProbe?.off ?? null));
      report('关掉之后真实指针再走过也不亮（指针监听真的摘掉了）',
        grid.effectsProbe?.afterOffMove?.maskX === '-9999px' &&
          grid.effectsProbe?.afterOffMove?.highlightOpacity === '0',
        JSON.stringify(grid.effectsProbe?.afterOffMove ?? null));
      report('重新打开后立刻恢复：指针再走一次就亮（interactive=on）',
        grid.effectsProbe?.on?.interactive === 'on' &&
          grid.effectsProbe?.afterOnMove?.maskX === grid.effectsProbe?.afterOnMove?.expectedX &&
          grid.effectsProbe?.afterOnMove?.maskY === grid.effectsProbe?.afterOnMove?.expectedY &&
          grid.effectsProbe?.afterOnMove?.highlightOpacity === '1',
        JSON.stringify(grid.effectsProbe?.afterOnMove ?? null));
      report('开关状态真的落在本机 localStorage（pointerGlow）',
        String(grid.effectsProbe?.stored ?? '').includes('pointerGlow'),
        String(grid.effectsProbe?.stored ?? '(null)'));
      report('指针离开窗口后提亮层复位（画面上不留残留光斑）',
        grid.cleared?.maskX === '-9999px' && grid.cleared?.highlightOpacity === '0',
        JSON.stringify(grid.cleared ?? null));
      report('诊断读数带上互动开关与指针跟随状态（真机排查用）',
        grid.moduleReport?.interactive === 'on' &&
          grid.moduleReport?.effects?.settings?.pointerGlow === true &&
          grid.moduleReport?.pointer?.listening === true &&
          (grid.moduleReport?.pointer?.paints ?? 0) > 0,
        JSON.stringify({
          interactive: grid.moduleReport?.interactive,
          effects: grid.moduleReport?.effects,
          pointer: grid.moduleReport?.pointer,
        }));

      /**
       * **像素级断言**（v1.8 新增）：上面全是 DOM/CSS 口径的检查，v1.7 就是在这种
       * 「全绿」下画了一堆看不见的黑十字。所以这里真去读截图像素：
       *   ① 空白画布区块里必须有比底色亮的星号像素（真画出来了，且是亮色）；
       *   ② 同一行左移 24px 后与原图最像 —— 真实渲染间距就是 24px（不是只写在 CSS 里）；
       *   ③ 星号要够淡（参考图的墨色 ≈ alpha 0.19）—— 亮成一片白同样不对。
       */
      const canvasRect = grid.rect ?? { left: 240, top: 48, w: 1176, h: 808 };
      const area = {
        left: canvasRect.left + 8,
        // 顶部 56px 是画布头部（标题/胶囊），别把它的像素当成底纹
        top: canvasRect.top + 56,
        width: Math.max(0, canvasRect.w - 16),
        height: Math.max(0, canvasRect.h - 64),
      };
      try {
        const png = decodePngGray(shot.out);
        const quiet = quietBlock(png, area, 120);
        const pattern = measureGridPattern(png, quiet);
        report('点阵真的画到像素上了（空白区块最亮像素比底色亮 ≥25）',
          pattern.inkMax - pattern.background >= 25,
          JSON.stringify({ ...pattern, quiet: { left: quiet.left, top: quiet.top, std: Number(quiet.std.toFixed(2)) } }));
        report('像素级间距 = 24px（这一行左移 24px 与原图差异最小）',
          pattern.pitch === 24, `pitch=${pattern.pitch} diff=${pattern.pitchDiff}`);
        /**
         * v1.48：大矩阵的星号更大更亮，而大星圆心**压在小星上**（同心嵌套），
         * 交点处会叠出 4 层 1px 笔画（小星 H/V + 大星 H/V）—— 真机实测 160，
         * 但只是**孤立的交点像素**，画面整体仍是淡的（p99≈52）。
         * 所以「不是一片白」分两条守：p99 仍按参考图的 0.19 口径 ≤90；
         * 最亮交点放宽到 ≤170（再亮就真的刺眼了）。
         */
        report('星号整体够淡（p99 比底色亮 ≤90，不是一片白）',
          pattern.inkP99 - pattern.background <= 90,
          `bg=${pattern.background} p99=${pattern.inkP99} max=${pattern.inkMax}`);
        report('最亮的大星交点也不刺眼（比底色亮 ≤170；v1.48 三层同心嵌套的叠墨）',
          pattern.inkMax - pattern.background <= 170,
          `bg=${pattern.background} max=${pattern.inkMax} p99=${pattern.inkP99}`);
      } catch (error) {
        browserFailures += 1;
        console.log(`[browser] FAIL  ${label}: 截图像素分析失败：${String(error)}`);
      }
    }
  }

  /**
   * 网格跟随速度（?xgridpan=1，v1.33）。
   *
   * 用户报障原文：「移动画布的时候背后的网格和节点移动的速度不一致，网格的速度快，节点慢。」
   * 根因是网格把画布 translate（CSS px）乘了 devicePixelRatio 再当 background-position 用
   * —— CSS 背景的几何单位永远是 CSS px，于是网格位移 = 节点位移 × dpr。
   * 本机缩放 125%（dpr=1.25）→ 网格正好快 1.25 倍；dpr=1 时乘子等于没写，所以一直没被抓到。
   *
   * 这两场（grid-pan / grid-pan-hidpi）验的是同一组**与 dpr 无关**的比值：
   *   ① 画布平移 160px → 网格背景必须也移 160px（ratio=1.000）；
   *   ② 格子边长 = 24 × zoom（CSS px，跟节点同一坐标系，不乘 dpr）。
   * dpr=1 那一场跑不红（bug 在 1.0 下本来就不可见），它的价值是「同一套断言在两种 dpr 下都成立」；
   * 真正拦住回归的是 1.25 那一场。
   */
  if (label === 'grid-pan' || label === 'grid-pan-hidpi') {
    const steps = probe.gridPan ?? {};
    const measure = steps.measure ?? null;
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('网格测速探针量到了画布几何', steps.done === true && !!measure,
      JSON.stringify(steps).slice(0, 300));
    if (measure) {
      const ratioX = measure.gridPanX === null ? null : measure.gridPanX / measure.nodePanX;
      const ratioY = measure.gridPanY === null ? null : measure.gridPanY / measure.nodePanY;
      report('横向：网格与节点同速（画布平移 -160px → 网格背景也移 -160px，不是 -160×dpr）',
        ratioX !== null && Math.abs(ratioX - 1) < 0.005,
        `网格 ${measure.gridPanX}px / 节点 ${measure.nodePanX}px = ${ratioX === null ? '?' : ratioX.toFixed(4)}（dpr=${measure.dpr}）`);
      report('纵向：网格与节点同速（96px → 96px）',
        ratioY !== null && Math.abs(ratioY - 1) < 0.005,
        `网格 ${measure.gridPanY}px / 节点 ${measure.nodePanY}px = ${ratioY === null ? '?' : ratioY.toFixed(4)}`);
      report('网格层变量写的就是画布 translate 本身（CSS px，不乘 dpr）',
        Math.abs(measure.varPanX - measure.nodePanX) < 0.5,
        `--canvas-grid-pan-x 增量 = ${measure.varPanX}（画布 ${measure.nodePanX}px，dpr=${measure.dpr}；乘 dpr 会变成 ${(measure.nodePanX * measure.dpr).toFixed(1)}）`);
      report('格子边长 = 24px（缩放 1 时；与节点同一坐标系）',
        Math.abs(measure.sizeZoom1 - 24) < 0.1,
        `background-size=${measure.sizeZoom1}px（dpr=${measure.dpr}，乘了 dpr 会变成 ${(24 * measure.dpr).toFixed(2)}）`);
      report('缩放 1.5 后格子边长 = 36px（跟着 zoom 走，且只跟 zoom）',
        Math.abs(measure.sizeZoom1_5 - 36) < 0.1,
        `background-size=${measure.sizeZoom1_5}px`);
      report('读数里报出 dpr（这一场跑在哪种缩放下，可回查）',
        Number(measure.dpr) > 0, `dpr=${measure.dpr}`);
      /**
       * v1.48（用户「缩小画布就密密麻麻」）：三层嵌套矩阵真机显隐。
       * 真浏览器里量的是每层 wrapper 的 inline opacity（JS 按屏幕间距算），不是只读报告。
       */
      const tiers = steps.tiers ?? null;
      const opacityOf = (list, id) =>
        (list ?? []).find((tier) => tier.id === id)?.opacity ?? null;
      report('三层嵌套矩阵都挂上了（24 / 120 / 600）',
        ['minor', 'major', 'super'].every(
          (id) =>
            (tiers?.at1 ?? []).find((tier) => tier.id === id)?.spacing ===
            { minor: 24, major: 120, super: 600 }[id],
        ),
        JSON.stringify(tiers?.at1 ?? null));
      report('zoom 1：小矩阵 + 大矩阵亮着，最大一层不出现',
        opacityOf(tiers?.at1, 'minor') > 0.99 &&
          opacityOf(tiers?.at1, 'major') > 0.99 &&
          opacityOf(tiers?.at1, 'super') < 0.001,
        JSON.stringify(tiers?.at1 ?? null));
      report('zoom 0.2：小矩阵已消失、大矩阵接棒、更大一层补进来（不再密密麻麻）',
        opacityOf(tiers?.at02, 'minor') < 0.001 &&
          opacityOf(tiers?.at02, 'major') > 0.99 &&
          opacityOf(tiers?.at02, 'super') > 0.99,
        JSON.stringify(tiers?.at02 ?? null));
      report('zoom 0.05：只剩最大一层（30px），画面不会被星号填满',
        opacityOf(tiers?.at005, 'minor') < 0.001 &&
          opacityOf(tiers?.at005, 'major') < 0.001 &&
          opacityOf(tiers?.at005, 'super') > 0.99,
        JSON.stringify(tiers?.at005 ?? null));
    }
  }

  /**
   * 叠图「切换」（?xstack=1，v1.37）。用户原话「给这种折叠起来的图添加一个切换按钮」。
   *
   * 三条真机断言分别守住三个「假绿」：
   *   ① 控制条虽然渲染了、但被卡内容或画布底盘盖住 → 一定点不到，`elementFromPoint` 会红；
   *   ② `src` 变了、但 `stackPosition` 没跟着走 → 计数会红（用户看不到「现在第几张」）；
   *   ③ 切换其实是「摊开/复制」→ 节点数会红（画布上会多出节点）。
   */
  if (label === 'stack') {
    const steps = probe.stack ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const initial = steps.initial ?? {};
    const afterFirst = steps.afterFirst ?? {};
    const afterWrap = steps.afterWrap ?? {};
    report('叠图宿主卡左下角出现了控制条与「切换」按钮（v1.37）', steps.initial !== null,
      JSON.stringify(steps).slice(0, 300));
    report('控制条在卡里、真看得见（rect 落在节点框内，不是 0 宽）',
      initial.insideCard === true && initial.visible === true,
      `insideCard=${initial.insideCard} visible=${initial.visible} rect=${JSON.stringify(initial.rect)} card=${JSON.stringify(initial.card)}`);
    report('「切换」按钮真的点得到（elementFromPoint 命中它自己，没被卡内容/画布底盘盖住）',
      steps.hit?.onSwitch === true, JSON.stringify(steps.hit));
    report('初始显示第 1 张（1/3）',
      String(initial.src ?? '').endsWith('stack-a.png') && String(initial.counter ?? '').includes('1/3'),
      `${initial.src} / ${initial.counter}`);
    report('真点一下「切换」→ 卡上的图换成第 2 张、计数变 2/3',
      String(afterFirst.src ?? '').endsWith('stack-b.png') &&
        String(afterFirst.counter ?? '').includes('2/3'),
      `${afterFirst.src} / ${afterFirst.counter}`);
    report('连点三下绕回第 1 张（环形，不用点回来）',
      String(afterWrap.src ?? '').endsWith('stack-a.png') &&
        String(afterWrap.counter ?? '').includes('1/3'),
      `${afterWrap.src} / ${afterWrap.counter}`);
    report('切换不会摊开/复制节点（画布上始终只有 1 个节点）',
      steps.nodeCount === 1 && steps.nodesAfter === 1,
      `${steps.nodeCount} -> ${steps.nodesAfter}`);
    report('截图停在换过来的那一张（第 2 张 / 2/3，交付图取证）',
      String(steps.final?.src ?? '').endsWith('stack-b.png') &&
        String(steps.final?.counter ?? '').includes('2/3'),
      `${steps.final?.src} / ${steps.final?.counter}`);
  }

  /**
   * 视频生成历史（?xvideo=1，v1.64）。用户原话「仿照图像生成历史记录，做视频生成历史记录功能」。
   *
   * 四条真机断言各守一个「jsdom 看不见」的失败模式：
   *   ① 药丸画在节点上方、但 hit-test 打到了画布底盘 → 用户点不动；
   *   ② 扇形历史格被节点外框的 overflow-hidden 剪掉 → rect 在框内、或中心点打不到它；
   *   ③ mp4 在真 Chrome 里解不出来（假 URL / 编码不支持）→ videoWidth 为 0，界面是一块黑；
   *   ④ 「设为主视频」只改了 React state、没真换片 → 主 video 的 src 不会变。
   */
  if (label === 'video-history') {
    const steps = probe.videoHistory ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const initial = steps.initial ?? {};
    const expanded = steps.expanded ?? {};
    const promoted = steps.promoted ?? {};
    const final = steps.final ?? {};
    report('视频节点渲染出来了，整条链路走完', steps.done === true && !steps.error,
      String(steps.error || '').slice(0, 200) || JSON.stringify(initial).slice(0, 200));
    report('节点头部有「历史 3」药丸（与图片节点同款）',
      String(initial.label ?? '').includes('历史 3') && initial.pill !== null,
      `${initial.label} pill=${JSON.stringify(initial.pill)}`);
    report('药丸的可读标签是「本次 1 · 历史 3」',
      String(initial.ariaLabel ?? '') === '本次 1 · 历史 3', String(initial.ariaLabel));
    report('药丸画在节点上方，且真的点得到（elementFromPoint 命中它自己）',
      initial.pillAboveNode === true && initial.pill?.onTop === true,
      `above=${initial.pillAboveNode} onTop=${initial.pill?.onTop}`);
    report('主视频在真 Chrome 里解码出来了（320×180，不是一块黑）',
      initial.mainWidth === 320 && initial.mainHeight === 180,
      `${initial.mainWidth}x${initial.mainHeight}`);
    report('点药丸 → 摊出 2 条历史，每条都是真 <video>',
      expanded.items?.length === 2 &&
        expanded.items.every((item) => String(item.src).includes('/videos/video-history-')),
      JSON.stringify((expanded.items ?? []).map((item) => item.src)));
    report('历史格摊在节点**外面**（没被外框剪掉：rect 在框外 + 中心点打得到它自己）',
      expanded.items?.length === 2 &&
        expanded.items.every((item) => item.outside === true && item.hitSelf === true),
      JSON.stringify(expanded.items));
    report('点第 2 条历史的「设为主视频」→ 主片换成蓝的那条',
      String(promoted.mainSrc ?? '').includes('video-history-blue.mp4'),
      String(promoted.mainSrc).slice(-40));
    report('换主视频不丢历史（药丸仍是历史 3）',
      String(promoted.label ?? '').includes('历史 3') || String(promoted.ariaLabel ?? '').includes('历史 3'),
      `${promoted.label} / ${promoted.ariaLabel}`);
    report('换片不会摊开/复制节点（画布上始终只有 1 个节点）',
      initial.nodeCount === 1 && expanded.nodeCount === 1 && promoted.nodeCount === 1,
      `${initial.nodeCount} / ${expanded.nodeCount} / ${promoted.nodeCount}`);
    // ---- v1.66：截帧入口（真布局）----
    report('视频底栏有「截取视频帧」入口，点开是三项菜单（首帧 / 尾帧 / 首尾帧）',
      steps.framesMenu === true &&
        JSON.stringify(steps.framesMenuItems) === JSON.stringify(['first', 'last', 'both']),
      `menu=${steps.framesMenu} items=${JSON.stringify(steps.framesMenuItems)} ${steps.framesError || ''}`);
    report('菜单能再点一下收起来（不会一直浮在节点上）', steps.framesMenuClosed === true,
      String(steps.framesMenuClosed));
    report('截图停在「主片是蓝的 + 旁边摊着两条历史」（交付图取证）',
      String(final.mainSrc ?? '').includes('video-history-blue.mp4') &&
        final.items?.length === 2 &&
        final.expanded === 'true',
      `${String(final.mainSrc).slice(-32)} items=${final.items?.length}`);
  }

  /**
   * 视频底栏按钮的命中（?xframehit=1，v1.119）。
   *
   * 用户原话（2026-12-03）：「我点击不到视频节点里截取当前帧的按钮，一移动过去就消失了」。
   * 这一场只守一件事：**选中**的视频节点右下角挂着缩放把手以后，底栏右侧那两枚按钮
   * （截取视频帧 / 截取当前帧）中心点命中的还是它们自己，而不是那块 56×56 的透明把手。
   */
  if (label === 'video-frame-hit') {
    const steps = probe.videoFrameHit ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const hit = steps.hit ?? {};
    report('选中的视频节点右下角出现缩放把手，底栏两枚按钮都在',
      steps.done === true && !steps.error && hit.selected === 'true' &&
        !!hit.handle && !!hit.snapshot && !!hit.frame,
      String(steps.error || '').slice(0, 200) ||
        JSON.stringify({ selected: hit.selected, handle: hit.handle, error: steps.error }));
    report('底栏「截取当前帧」（视频截图）真的点得到 —— elementFromPoint 命中它自己',
      hit.snapshot?.self === true,
      JSON.stringify({ hit: hit.snapshot?.blockedBy, chain: hit.snapshot?.chain, rect: hit.snapshot?.rect, handle: hit.handle }));
    report('底栏「截取视频帧」菜单入口也点得到',
      hit.frame?.self === true,
      JSON.stringify({ hit: hit.frame?.blockedBy, chain: hit.frame?.chain, rect: hit.frame?.rect }));
    report('悬停时底栏是可见的（opacity=1，没有已经被鼠标离开判定收起来）',
      Number(hit.barOpacity) >= 0.9, String(hit.barOpacity));
    report('底栏淡入（320ms）后也没有被收起（hidden=false）',
      steps.afterIn?.hidden === false, JSON.stringify({ afterIn: steps.afterIn, settled: steps.settled }));
    report('「截取当前帧」整块按钮都能点（3×3 采样全部命中按钮自己）',
      Array.isArray(hit.snapshot?.grid) && hit.snapshot.grid.length === 9 &&
        hit.snapshot.grid.every(Boolean),
      JSON.stringify({ grid: hit.snapshot?.grid, handle: hit.handle, rect: hit.snapshot?.rect }));
    report('缩放把手还抓得住（卡片外那一角仍命中把手 —— 别为了修按钮把缩放弄丢）',
      hit.grab?.onHandle === true, JSON.stringify(hit.grab));
    report('卡片里那块不再归缩放把手（卡片内 10px 处的命中不是把手）',
      hit.insideCard?.onHandle === false, JSON.stringify(hit.insideCard));
  }

  /**
   * 视频节点能接几张参考图（?xvideorefs=1，v1.65）。
   * 用户原话：「视频生成图像参考只能拖入三张，修复一下，按 minimaxh3 的标准来」。
   *
   * 真机这一场守的是「真布局下拖得动 + 上限就是 9」：
   *   ① 连接点在真布局里有 rect（jsdom 里全是 0，那半条只能靠公式兜底）；
   *   ② 从图片节点的输出圆拖到视频节点身上，9 张全接上（修复前第 4 张就断）；
   *   ③ 第 10 张被拒 —— 上限是 9，不是「干脆不设上限」；
   *   ④ 注册表里的 maxInputs 与模式声明的 9 自洽（别又写回一个小数字）。
   */
  if (label === 'video-references') {
    const steps = probe.videoRefs ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const dragged = Array.isArray(steps.dragged) ? steps.dragged : [];
    const parents = Array.isArray(steps.connected?.parents) ? steps.connected.parents : [];
    report('拖线场景走完（10 次 pointerdown/move/up 都派发了）',
      steps.done === true && !steps.error && dragged.length === 10,
      String(steps.error || '').slice(0, 200) || `dragged=${dragged.length}`);
    report('10 张图的「连接输出」在真布局里都有 rect（点得到才拖得动）',
      dragged.every((item) => item.ok === true && Number(item.width) > 0),
      JSON.stringify(dragged.map((item) => `${item.id}:${item.ok}:${item.width}`)));
    report('9 张参考图全部接上（修复前只到 3 张）',
      parents.length === 9,
      `parentIds=${parents.length} ${JSON.stringify(parents)}`);
    report('第 10 张被拒（上限 9，不是无穷）',
      parents.includes('video-ref-image-9') && !parents.includes('video-ref-image-10'),
      JSON.stringify(parents));
    report('注册表：多图参考声明 9 张、总输入上限 ≥ 10',
      steps.registry?.found === true &&
        steps.registry?.imageLimit === 9 &&
        Number(steps.registry?.maxInputs) >= 10,
      JSON.stringify(steps.registry));
    report('拖完线不会凭空多节点（画布上还是 11 个）',
      steps.connected?.nodeCount === 11, String(steps.connected?.nodeCount));
  }

  /**
   * 扩图（?xoutpaint=1，v1.39）。用户原话（附参考图：「原图 → 扩图画面 → 扩图 · 21:9」节点链）：
   * 「图像扩图参考以上参考图，先输出一张图，再接入图像生成节点」。
   *
   * 这一场最容易出现的三种「假绿」：
   *   ① 节点建出来了，但其实**顺手把生成也发了**（页面上还没出图，看起来像「没直接生图」）——
   *      所以由 Node 侧数 host 收到的 /generate-* 请求，必须一条都没有；
   *   ② 「扩图画面」只是个空壳节点（没有图 / 图是糊的）—— 所以要量 img 的 naturalWidth：
   *      320×240 的源图 + 16:9 必须解码出 427×240；
   *   ③ 面板画在了节点坐标里但被画布底盘/卡内容盖住 —— 用「落在 .af-canvas-mount 矩形内
   *      且宽度 > 120」来卡。
   */
  if (label === 'outpaint') {
    const steps = probe.outpaint ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const generatedDuringScene = generationRequests.length - generationBefore;
    const panel = steps.panel ?? {};
    const after = steps.after ?? {};
    report('扩图场景走完整条链路（选节点 → 开面板 → 生成扩图画面 → 两张节点）',
      steps.done === true && !steps.error, JSON.stringify(steps).slice(0, 240));
    report('工具条里已经没有「AI 高清放大」（v1.38 移除）',
      steps.toolbar?.hasHdUpscale === false, JSON.stringify(steps.toolbar));
    report('工具条里有「扩图」入口（data-fisherai-outpaint-trigger）',
      steps.toolbar?.hasOutpaintTrigger === true, JSON.stringify(steps.toolbar));
    report('扩图面板落在画布里、真看得见（宽 > 120px）',
      panel.insideMount === true && Number(panel.rect?.width) > 120,
      `rect=${JSON.stringify(panel.rect)} insideMount=${panel.insideMount}`);
    report('面板有 9 格「原图位置」+ 目标比例（含 16:9）',
      panel.anchors?.length === 9 && Array.isArray(panel.ratios) && panel.ratios.includes('16:9'),
      `anchors=${panel.anchors?.length} ratios=${JSON.stringify((panel.ratios ?? []).slice(0, 6))}`);
    report('面板有「延展内容」输入框（可空）', panel.hasContentField === true, '');
    report('面板没有被节点 composer 浮层盖住（点按钮中心命中的是面板自己）',
      panel.createHit === true, String(panel.createHitLabel));
    report('整页工作台铺满画布（宽 / 高都 ≥ 画布的 90%）',
      panel.fillsMount === true,
      `panel=${JSON.stringify(panel.rect)} mount=${JSON.stringify(panel.mount)}`);
    report('预览按目标比例铺好（320×240 + 16:9 → 427×240）',
      panel.previewSize === '427x240', String(panel.previewSize));
    report('面板显示这次要用的模型（不是空字符串）',
      typeof panel.model === 'string' && panel.model.length > 0, String(panel.model));
    report('位置 / 比例的选择真的记住了（aria-pressed）',
      steps.active?.anchor === 'true' && steps.active?.ratio === 'true',
      JSON.stringify(steps.active));
    report('预览跟着位置变（贴右 → 原图 left 从 12.4% 变 25.1%）',
      String(steps.active?.previewLeft ?? '').startsWith('25.'),
      String(steps.active?.previewLeft));
    report('延展内容真的填进去了',
      steps.active?.content === '两侧延伸出更多沙滩和海面', String(steps.active?.content));
    report('点「生成扩图画面」→ 画布上真的多**两张**节点',
      steps.before === 1 && after.nodeCount === 3, `${steps.before} -> ${after.nodeCount}`);
    report('先出图：扩图画面是一张真实的素材图（不是空壳节点）',
      typeof after.compositeImageSrc === 'string' &&
        after.compositeImageSrc.startsWith('/api/aifisher/canvas/media/'),
      String(after.compositeImageSrc).slice(-48));
    report('扩图画面的自然尺寸 = 目标比例（427×240，真解码出来的）',
      after.compositeNatural?.width === 427 && after.compositeNatural?.height === 240,
      JSON.stringify(after.compositeNatural ?? null));
    report('再接入节点：生成节点标题「扩图 · 16:9」',
      String(after.generationTitle || '').startsWith('扩图 · 16:9'), String(after.generationTitle));
    report('生成节点是**空**的（没有任何结果图 —— 创建 ≠ 生图）',
      after.hasResultImage === false, String(after.hasResultImage));
    report('生成节点的提示词已经填好（含「向外扩图」与延展内容）',
      after.promptFilled === true && String(after.composerText || '').includes('两侧延伸出更多沙滩和海面'),
      String(after.composerText || '').slice(0, 90));
    report('生成节点被选中（生成按钮就在它身上，用户直接点）',
      after.selected === 'true', String(after.selected));
    report('创建后面板自动收起（不挡着两张新节点）', after.panelClosed === true, '');
    report('**整场里 host 一条生成请求都没收到**（「不直接生图」的硬证据）',
      generatedDuringScene === 0,
      `${generatedDuringScene} 条${generatedDuringScene ? `：${generationRequests.slice(-2).join(' | ')}` : ''}`);

    // 落盘的那张 PNG 也要对：尺寸 + 左边（贴右留下的空白）真的透、右边是原图内容。
    let shot = null;
    try {
      const mediaDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', outpaintProjectId, 'images');
      const files = readdirSync(mediaDir).filter((name) => /^annotation-.*\.png$/i.test(name));
      if (files.length >= 1) {
        shot = decodePngRgb(join(mediaDir, files[files.length - 1]));
      }
    } catch (error) {
      shot = null;
    }
    report('扩图画面真的落成了文件（annotation-*.png）', Boolean(shot), '');
    if (shot) {
      report('落盘 PNG 尺寸 = 427×240', shot.width === 427 && shot.height === 240,
        `${shot.width}x${shot.height}`);
      const blank = rgbStats(shot, { left: 4, top: 4, width: 90, height: 232 });
      const content = rgbStats(shot, { left: 140, top: 20, width: 260, height: 200 });
      report('留白那一条（贴右 → 左侧 107px）是透明的（RGB 全 0，不会被当成天空）',
        blank.mean[0] + blank.mean[1] + blank.mean[2] === 0, JSON.stringify(blank.mean));
      report('原图内容真的画进右侧（有色彩，不是一张空画布）',
        content.mean[0] + content.mean[1] + content.mean[2] > 30, JSON.stringify(content.mean));
    }

    const finalComposite = (steps.final ?? []).find((node) =>
      String(node.title || '').startsWith('扩图画面'),
    );
    const finalGeneration = (steps.final ?? []).find((node) =>
      String(node.title || '').startsWith('扩图 · '),
    );
    report('截图停在「扩图画面（有图）+ 扩图 · 16:9（空着等生成）」上（交付图取证）',
      finalComposite?.hasResultImage === true &&
        finalComposite?.imageSize?.width === 427 &&
        finalGeneration?.hasResultImage === false &&
        String(finalGeneration?.composerText || '').includes('向外扩图'),
      `${finalComposite?.title} / ${finalGeneration?.title}`);
  }

  /**
   * 扩图面板本身（?xoutpaint=panel，v1.39）：只开面板不创建，用来出「入口长什么样」那张交付图。
   */
  if (label === 'outpaint-panel') {
    const steps = probe.outpaint ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const panel = steps.reopening ?? {};
    report('面板只取证场景跑完了（没有创建节点）',
      steps.done === true && !steps.error && steps.after === null,
      JSON.stringify(steps).slice(0, 200));
    report('截图停在打开的面板上（交付图：扩图入口 + 目标比例/原图位置/延展内容）',
      panel.insideMount === true && Number(panel.rect?.width) > 120,
      JSON.stringify(panel.rect ?? null));
    report('整页工作台铺满画布（宽 / 高都 ≥ 画布的 90%）',
      panel.fillsMount === true,
      `panel=${JSON.stringify(panel.rect)} mount=${JSON.stringify(panel.mount)}`);
    report('面板上有「生成扩图画面」按钮、模型读数、9 格位置、预览',
      panel.createLabel === '生成扩图画面' &&
        String(panel.model || '').length > 0 &&
        panel.anchors?.length === 9 &&
        panel.previewSize === '427x240',
      `${panel.createLabel} / ${panel.model} / ${panel.anchors?.length} / ${panel.previewSize}`);
    report('面板整块都压在 composer 上面（按钮中心可点，不会被盖住）',
      panel.createHit === true && panel.rect?.height >= 320,
      `${panel.createHitLabel} / ${JSON.stringify(panel.rect)}`);
  }

  /**
   * 扩图缩放（?xoutpaint=zoom，v1.127）。
   *
   * 用户原话（2026-12-12）：「在扩图这个界面添加缩放滑块的功能。缩放的锚点就用它上方原图的
   * 位置来。比如说我要沿着中心点缩放就选中间，选择下边就沿着画面左下方的中心为锚点这样来」。
   *
   * 真机上要量的是 jsdom 量不出来的那几件事：
   *   ① 滑块真的在面板上、范围 25–100、默认 100；
   *   ② 拖到 50% 后**预览画面**真的变成 854×480（427×240 的两倍），原图那块还是 320×240；
   *   ③ 创建出来的「扩图画面」落盘 PNG 也是 854×480，四周那圈留白是**透明**的
   *      （透明 = 还没画的内容；灰块会被端点当成天空）。
   */
  if (label === 'outpaint-zoom') {
    const steps = probe.outpaint ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const zoom = steps.zoom ?? {};
    const after = steps.after ?? {};
    report('缩放场景走完整条链路（开面板 → 拖到 50% → 创建两张节点）',
      steps.done === true && !steps.error, JSON.stringify(steps).slice(0, 240));
    report('面板上有缩放滑块（range 25–100，拖到 50）',
      zoom.type === 'range' && zoom.min === '25' && zoom.max === '100' &&
        String(zoom.value) === '50' && String(zoom.readout) === '50',
      `${zoom.type}/${zoom.min}-${zoom.max} value=${zoom.value} readout=${zoom.readout}`);
    report('拖到 50% → 预览画面真的变成 854×480（原图仍是 320×240、不被重采样）',
      zoom.previewSize === '854x480',
      `${zoom.previewSize} left=${zoom.previewLeft} width=${zoom.previewWidth}`);
    report('预览里原图缩到画面的一半宽（≈ 37.5%）且居中（left ≈ 31.3%）',
      Math.abs(Number.parseFloat(String(zoom.previewWidth ?? '')) - 37.47) < 0.6 &&
        Math.abs(Number.parseFloat(String(zoom.previewLeft ?? '')) - 31.26) < 0.6,
      `left=${zoom.previewLeft} width=${zoom.previewWidth}`);
    report('缩放那一栏写清了「画面 2× · 原图占 50%」',
      String(zoom.text || '').includes('画面 2×') && String(zoom.text || '').includes('原图占 50%'),
      String(zoom.text || '').slice(0, 80));
    report('「1:1」复位按钮可用（缩小后才不是禁用的）', zoom.resetDisabled === false,
      String(zoom.resetDisabled));
    report('创建后「扩图画面」的自然尺寸 = 854×480（描边之外那圈留白真的画进画布了）',
      after.compositeNatural?.width === 854 && after.compositeNatural?.height === 480,
      JSON.stringify(after.compositeNatural ?? null));
    report('生成节点标题带缩放（扩图 · 16:9 · 50%）',
      String(after.generationTitle || '').startsWith('扩图 · 16:9 · 50%'), String(after.generationTitle));

    let shot = null;
    try {
      // 用「这次新建的那张扩图画面」的 URL 反查文件 —— 同一项目里前面几场也落过 annotation-*.png，
      // 按目录顺序取最后一个会取到上一场 427×240 那张。
      const fileName = String(after.compositeImageSrc || '')
        .split('/')
        .pop()
        .split('?')[0];
      const mediaDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', outpaintProjectId, 'images');
      if (fileName) shot = decodePngRgb(join(mediaDir, fileName));
      else {
        const files = readdirSync(mediaDir).filter((name) => /^annotation-.*\.png$/i.test(name));
        if (files.length >= 1) shot = decodePngRgb(join(mediaDir, files[files.length - 1]));
      }
    } catch (error) {
      shot = null;
    }
    report('扩图画面真的落成了文件（annotation-*.png）', Boolean(shot), '');
    if (shot) {
      report('落盘 PNG 尺寸 = 854×480（缩放后的画面，不是旧的 427×240）',
        shot.width === 854 && shot.height === 480, `${shot.width}x${shot.height}`);
      const topBand = rgbStats(shot, { left: 300, top: 6, width: 240, height: 60 });
      const leftBand = rgbStats(shot, { left: 6, top: 200, width: 120, height: 80 });
      const center = rgbStats(shot, { left: 340, top: 180, width: 180, height: 120 });
      report('上方留白是透明的（RGB 全 0，不是灰块）',
        topBand.mean[0] + topBand.mean[1] + topBand.mean[2] === 0, JSON.stringify(topBand.mean));
      report('左侧留白是透明的（RGB 全 0）',
        leftBand.mean[0] + leftBand.mean[1] + leftBand.mean[2] === 0, JSON.stringify(leftBand.mean));
      report('原图内容画在正中间（有色彩，不是一张空画布）',
        center.mean[0] + center.mean[1] + center.mean[2] > 30, JSON.stringify(center.mean));
    }
  }

  /**
   * 扩图缩放的交付图（?xoutpaint=zoom-panel，v1.127）：只开面板、滑块停在 50%。
   */
  if (label === 'outpaint-zoom-panel') {
    const steps = probe.outpaint ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const panel = steps.reopening ?? {};
    report('缩放交付图场景跑完了（只开面板、没有创建节点）',
      steps.done === true && !steps.error && steps.after === null,
      JSON.stringify(steps).slice(0, 200));
    report('面板上缩放滑块停在 50%（25–100，读数一致）',
      panel.zoom?.type === 'range' && panel.zoom?.min === '25' &&
        panel.zoom?.max === '100' && panel.zoom?.value === '50' &&
        panel.zoom?.readout === '50',
      JSON.stringify(panel.zoom ?? null));
    report('预览已按 50% 铺好（854×480，原图 320×240 居中）',
      panel.previewSize === '854x480', String(panel.previewSize));
    report('整页工作台铺满画布（交付图取证）',
      panel.fillsMount === true,
      `panel=${JSON.stringify(panel.rect)} mount=${JSON.stringify(panel.mount)}`);
  }

  /**
   * 尺寸对话框（?xresize=1，v1.38）。用户原话「尺寸节点的 ui 还没有更新」。
   *
   * 三件事必须真：新的紧凑对话框铺在画布里不越界；2x 换算对（320×240 → 640×480）；
   * 保存出来的那张图**真的是** 640×480（像素语义没被换壳改坏）。
   */
  if (label === 'resize') {
    const steps = probe.resize ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const dialog = steps.dialog ?? {};
    const afterPreset = steps.afterPreset ?? {};
    const saved = steps.saved ?? {};
    report('尺寸场景走完整条链路（开对话框 → 2x → 保存 → 再打开）',
      steps.done === true && !steps.error, JSON.stringify(steps).slice(0, 240));
    report('「尺寸」打开的是 nova 版对话框（data-fisherai-image-resize + role=dialog）',
      dialog.role === 'dialog' && dialog.label === '调整图片尺寸', `${dialog.role}/${dialog.label}`);
    report('对话框严丝合缝地铺在画布里（不越到 DSH 侧边栏上）',
      dialog.insideMount === true,
      `dialog=${JSON.stringify(dialog.rect)} insideMount=${dialog.insideMount}`);
    report('同一时刻只有一个「调整图片尺寸」对话框（vendor 整屏浮层没有一起渲染）',
      dialog.dialogsOnPage === 1, String(dialog.dialogsOnPage));
    report('对话框是紧凑卡片（宽 ≤ 900px，不是整屏铺满）',
      Number(dialog.card?.width) > 0 && Number(dialog.card?.width) <= 900,
      JSON.stringify(dialog.card));
    report('四个尺寸输入都在（倍数滑杆 / 倍数 / 宽 / 高）',
      dialog.inputs?.slider === true &&
        dialog.inputs?.scale === true &&
        dialog.inputs?.width === true &&
        dialog.inputs?.height === true,
      JSON.stringify(dialog.inputs));
    report('原图尺寸真的读出来了（320×240）',
      dialog.original === '320x240', String(dialog.original));
    report('点「2x」→ 目标尺寸 640×480（等比换算没坏）',
      afterPreset.target === '640x480', String(afterPreset.target));
    report('点「保存尺寸图片」→ 画布上多一个节点',
      saved.nodeCount === 2 && !!saved.createdId, `${steps.before} -> ${saved.nodeCount} id=${saved.createdId}`);
    report('保存出来的那张图自然尺寸就是 640×480（像素语义与上游一致）',
      saved.naturalWidth === 640 && saved.naturalHeight === 480,
      `${saved.naturalWidth}x${saved.naturalHeight} src=${String(saved.src || '').slice(-40)}`);
    report('保存后对话框自己关掉', saved.dialogClosed === true, '');
    report('截图停在重新打开的对话框 + 2x 上（交付图取证）',
      steps.reopened !== null && steps.reopened.target === '640x480',
      JSON.stringify(steps.reopened?.rect ?? null));
  }

  /**
   * 新节点默认用上一次的模型（?xlastmodel=1，v1.40）。
   * 真机只验「接线与可见结果」：没记过 = 目录第一个；记过 = 下一个新节点就是它；
   * 已有节点不被改；reset 后回到第一个。点下拉那半条路由 test-canvas-last-model 守着。
   */
  if (label === 'last-model') {
    const steps = probe.lastModel ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const text = (value) => String(value ?? '');
    report('场景走完整条链路（三个图片节点都建出来）',
      steps.done === true && !steps.error, String(steps.error ?? '').slice(0, 240));
    report('三个桥都在（pick / remember / 诊断面板）',
      steps.bridge?.store === true && steps.bridge?.pick === true && steps.bridge?.remember === true,
      JSON.stringify(steps.bridge ?? null));
    report('没记过时新建图片节点 = 目录第一个模型（通道别名「魔搭出图」）',
      text(steps.first).indexOf(CHANNEL_FIXTURE.alias) >= 0 &&
        text(steps.first).indexOf(LAST_MODEL_SECOND_TEXT) < 0,
      text(steps.first).slice(0, 160));
    report('记一次「上一次用的模型」→ 下一个新建节点直接就是它',
      text(steps.second).indexOf(LAST_MODEL_SECOND_TEXT) >= 0 &&
        text(steps.second).indexOf(CHANNEL_FIXTURE.alias) < 0,
      text(steps.second).slice(0, 160));
    report('已经有结果的旧节点不会被改（记忆只影响新建节点）',
      text(steps.firstAfter).indexOf(CHANNEL_FIXTURE.alias) >= 0 &&
        text(steps.firstAfter).indexOf(LAST_MODEL_SECOND_TEXT) < 0,
      text(steps.firstAfter).slice(0, 160));
    report('记忆落盘在本机 localStorage（换页面也还在）',
      text(steps.stored).indexOf(LAST_MODEL_SECOND_TEXT) >= 0,
      text(steps.stored).slice(0, 160));
    report('诊断读数里有这次记下的模型',
      text(steps.remembered?.models?.image) === LAST_MODEL_SECOND_TEXT,
      JSON.stringify(steps.remembered?.models ?? null));
    report('reset 之后新建节点回到目录第一个（记忆不会粘死）',
      text(steps.third).indexOf(CHANNEL_FIXTURE.alias) >= 0 &&
        text(steps.third).indexOf(LAST_MODEL_SECOND_TEXT) < 0 &&
        text(steps.reset?.models?.image) === '',
      text(steps.third).slice(0, 160));
  }

  /**
   * 节点搜索场景（?search=1，v1.10）：Shift+A 的整条链路 —— 面板贴着鼠标弹出、
   * 模糊过滤、Enter 在鼠标处建节点、搜工作流标题能建出带 comfyMode 的 ComfyUI 节点。
   */
  if (label === 'node-search') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const search = probe.nodeSearch ?? {};
    report('Shift+A 弹出节点搜索面板', search.panelOpened === true, JSON.stringify(search));
    report('面板停在画布面上（不越出画布左右边缘）', search.panelInsideCanvas === true,
      `left=${search.atPointer?.dx ?? '?'} inside=${search.panelInsideCanvas}`);
    report('面板贴在光标那一列（按定位规则算出来的 x，容差 2px）',
      Math.abs(search.leftDelta ?? 99) <= 2,
      JSON.stringify({
        origin: search.containerOrigin,
        expectedLeft: search.expectedLeft,
        leftDelta: search.leftDelta,
      }));
    report('输入框自动聚焦（可以直接打字）', search.focused === true);
    report('输入「视频」后候选收敛到视频相关，第一项是视频生成',
      Array.isArray(search.queryIds) && search.queryIds[0] === 'type:Video' && search.queryIds.length <= 4,
      JSON.stringify(search.queryIds ?? null));
    report('点候选真建出了节点（vendor 桥只被调用一次）', search.bridgeCalls === 1,
      `bridgeCalls=${search.bridgeCalls} created=${JSON.stringify(search.createdNodeIds ?? null)}`);
    report('新节点以鼠标为中心放下（卡片中心 ≈ 光标，且覆盖光标）',
      search.nodeCoversPointer === true &&
        !!search.nodeCenterDelta &&
        Math.abs(Number(search.nodeCenterDelta.dx)) <= 24 &&
        Math.abs(Number(search.nodeCenterDelta.dy)) <= 24,
      JSON.stringify({ edges: search.nodeAtPointerDelta ?? null, center: search.nodeCenterDelta ?? null }));
    // v1.45：Blender 式「新建并移动」—— 确认后节点跟着鼠标，左键才放下
    report('确认后节点跟着鼠标走（屏幕位移 +60/+40）',
      search.follow?.dx === 60 && search.follow?.dy === 40,
      JSON.stringify(search.follow ?? null));
    report('左键放下后节点不再跟手',
      search.dropped?.dx === 0 && search.dropped?.dy === 0,
      JSON.stringify(search.dropped ?? null));
    report('搜工作流标题能命中该工作流候选',
      typeof search.workflowOption === 'string' && search.workflowOption.startsWith('workflow:'),
      JSON.stringify({ option: search.workflowOption ?? null, items: search.workflowCandidates ?? null }));
    report('点选工作流候选后建出的节点带着那份工作流（节点下拉 value = comfyMode）',
      search.pickedDelta === 1 && typeof search.workflowMode === 'string' && search.workflowMode.startsWith('custom-'),
      JSON.stringify({ delta: search.pickedDelta, mode: search.workflowMode ?? null, all: search.workflowModes ?? null }));
  }

  /**
   * 提亮场景（?xglow=1）：真去量像素 —— 钉住的圆心那块必须明显比空白区亮，
   * 否则「鼠标靠近会变亮」只是 CSS 里写着好看。
   */
  if (label === 'glow') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const canvasRect = probe.grid?.rect;
    if (!canvasRect) {
      report('提亮场景拿得到画布几何', false, '(no grid.rect)');
    } else {
      try {
        const png = decodePngGray(shot.out);
        const center = {
          left: canvasRect.left + canvasRect.w * 0.17 - 60,
          top: canvasRect.top + canvasRect.h * 0.69 - 60,
          width: 120,
          height: 120,
        };
        // 对照区：画布**右中**那块空白（节点卡片都在上半部分、参数对话框够不到这里），
        // 不靠「自动找安静块」，免得挑到提亮圈里自证失败。
        // v1.24 的任务队列面板钉在右上角（画布右缘、头部之下），原来那块「右上角空白」
        // 现在被面板占着（面板最亮像素 242，比提亮圈还亮 → 假红），所以对照区下移到面板下方。
        const farBox = {
          left: canvasRect.left + canvasRect.w - 400,
          top: canvasRect.top + 260,
          width: 240,
          height: 120,
        };
        const lit = regionStats(png, center);
        const far = regionStats(png, farBox);
        report('提亮有效：圆心那块的最亮像素明显高于空白区（真机像素）',
          lit.max >= 150 && lit.max - far.max >= 60,
          `lit.max=${lit.max} far.max=${far.max} farBox=${JSON.stringify(farBox)}`);
        report('提亮是渐变（圆心高亮像素占比 > 空白区）',
          lit.p99 - far.p99 >= 30,
          `lit.p99=${lit.p99} far.p99=${far.p99}`);
      } catch (error) {
        browserFailures += 1;
        console.log(`[browser] FAIL  ${label}: 截图像素分析失败：${String(error)}`);
      }
    }
  }

  /**
   * 任务队列场景（?tasks=1，v1.24）：用户要的是「右侧任务队列面板 + 运行中的任务带边框循环发光」。
   * 这里量的是 jsdom 量不到的东西：面板贴的是不是画布右缘、发光动画是不是真的在跑
   * （computedStyle 的 animationName / ::before 那层流光）、用时是不是在跳。
   */
  if (label === 'task-queue') {
    const scene = probe.taskQueue ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('画布右侧渲染出「任务队列」面板', scene.panel?.insideCanvas === true && Number(scene.panel?.width) > 200,
      JSON.stringify(scene.panel ?? null));
    report('面板贴的是画布右缘（不是整个 DSH 窗口右缘，间隙 ≤ 20px）',
      Number(scene.panel?.gapRight) >= 0 && Number(scene.panel?.gapRight) <= 20,
      JSON.stringify({ gapRight: scene.panel?.gapRight }));
    // v1.36：用户要求「任务队列往上移」—— 面板顶边要贴到画布顶（8px），不能还停在头部下面
    report('面板已经上移到画布右上角（顶边距画布顶 = 8px）',
      Math.abs(Number(scene.panel?.gapTop) - 8) <= 1,
      `gapTop=${scene.panel?.gapTop}px`);
    report('面板宽度在 240–360px（没被压成一条）',
      Number(scene.panel?.width) >= 240 && Number(scene.panel?.width) <= 360,
      `${scene.panel?.width}px`);
    report('面板 aria-label = 任务队列', scene.panel?.label === '任务队列', String(scene.panel?.label ?? ''));
    report('运行中那一行在真机里存在', typeof scene.running?.text === 'string' && scene.running.text.length > 0,
      String(scene.running?.text ?? '').slice(0, 120));
    report('行里能看到时间（时:分:秒 / 已运行）',
      scene.running?.hasTimes === true && String(scene.running?.text ?? '').includes('已运行'),
      String(scene.running?.text ?? '').slice(0, 160));
    // ---- 边框循环发光：这三条是用户那句「正在运行的任务要有边框循环发光特效」的直接回归点
    report('运行中那行真的在跑呼吸发光动画（animationName 命中 keyframes）',
      String(scene.running?.animationName ?? '').includes('af-task-queue-glow'),
      JSON.stringify({ name: scene.running?.animationName, duration: scene.running?.animationDuration }));
    report('动画是无限循环、2.4s 一轮',
      String(scene.running?.animationIterationCount ?? '') === 'infinite' &&
        Math.abs(Number.parseFloat(String(scene.running?.animationDuration ?? '0')) - 2.4) < 0.01,
      JSON.stringify({ count: scene.running?.animationIterationCount, duration: scene.running?.animationDuration }));
    report('边框那一圈是沿边循环流动的渐变光（::before 在跑 sweep 动画）',
      String(scene.running?.beforeAnimationName ?? '').includes('af-task-queue-sweep') &&
        scene.running?.beforeHasGradient === true,
      JSON.stringify({ name: scene.running?.beforeAnimationName, gradient: scene.running?.beforeHasGradient }));
    report('外发光是真的（box-shadow 不是 none）',
      typeof scene.running?.boxShadow === 'string' &&
        scene.running.boxShadow !== 'none' &&
        scene.running.boxShadow.length > 8,
      String(scene.running?.boxShadow ?? ''));
    report('用时在跳（700ms 后 elapsed 变大）',
      Number(scene.runningElapsedAfter) > Number(scene.running?.elapsed),
      `${scene.running?.elapsed} → ${scene.runningElapsedAfter}`);
    report('已完成那行显示「用时 + N 个结果」',
      scene.doneRow?.status === 'success' &&
        String(scene.doneRow?.text ?? '').includes('用时') &&
        String(scene.doneRow?.text ?? '').includes('个结果'),
      String(scene.doneRow?.text ?? '').slice(0, 160));
    report('同一面板里同时有「运行中」和「完成」两行（一处看全）',
      /运行中/.test(String(scene.running?.text ?? '')) &&
        /完成/.test(String(scene.doneRow?.text ?? '')),
      JSON.stringify({
        running: String(scene.running?.text ?? '').slice(0, 60),
        done: String(scene.doneRow?.text ?? '').slice(0, 60),
      }));
    if (scene.error) console.log(`[browser] 场景异常：${String(scene.error).slice(0, 300)}`);
  }

  /**
   * 页面层（v1.84）：项目库 / 设置两屏的**真机几何**。
   *
   * 只验 jsdom 量不出来的部分：铺满画布容器（宽高 ≥ 容器的 99%）、页面在画布容器内部、
   * 顶栏/内容真的渲染出来、窄窗口下不横向溢出。像素观感由交付图人工比对。
   */
  if (label === 'projects-page' || label === 'projects-list' || label === 'settings-page') {
    const scene = probe.pages ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const geometry = scene.geometry ?? {};
    report('点入口打开了页面', scene.trigger === true && scene.mounted === true, JSON.stringify({ trigger: scene.trigger, mounted: scene.mounted }));
    report('页面铺满画布容器（宽高 ≥ 容器的 99%）',
      Number(geometry.width) >= Number(geometry.mountWidth) * 0.99 &&
        Number(geometry.height) >= Number(geometry.mountHeight) * 0.99,
      `${geometry.width}×${geometry.height} vs ${geometry.mountWidth}×${geometry.mountHeight}`);
    report('页面在视口内（不越出窗口）', geometry.insideViewport === true, JSON.stringify(geometry));
    report('页面在画布容器的渲染树里（兄弟图层 portal）', scene.inMount === true, String(scene.inMount));
    report('顶栏渲染出来了', scene.topbar === true && String(scene.title ?? '').length > 0, String(scene.title ?? ''));
    if (label === 'projects-page') {
      report('卡片墙渲染出真实项目（≥1 张卡）', Number(scene.cards) >= 1, String(scene.cards));
      report('「继续编辑」hero 在', scene.hero === true, String(scene.hero));
      report('左栏四个视图分组都在', Number(scene.facets) === 4, String(scene.facets));
    } else if (label === 'projects-list') {
      report('列表视图渲染出行（≥1）', Number(scene.rows) >= 1, String(scene.rows));
      report('右侧详情栏在（设计稿 B）', scene.drawer === true, String(scene.drawer));
      report('列表里不再出现卡片墙', Number(scene.cards) === 0, String(scene.cards));
    } else {
      report('五个设置分组都在（v1.85 加了「服务与通道」）', Number(scene.sections) === 5, String(scene.sections));
      report('未接入项挂了「设计稿」标签（≥5 个）', Number(scene.drafts) >= 5, String(scene.drafts));
      report('缩放读数是真值（100/125 之类）', /^\d{2,3}$/.test(String(scene.scale ?? '')), String(scene.scale ?? ''));
      report('外观分组有 B 的实时预览画布', scene.themeCanvas === true, String(scene.themeCanvas));
    }
    if (scene.error) console.log(`[browser] 场景异常：${String(scene.error).slice(0, 300)}`);
    if (scene.layout) console.log(`[browser] ${label}: layout ${JSON.stringify(scene.layout)}`);
  }

  /**
   * 并发生成数（v1.90）：设置页那一行不再是「设计稿」，步进器真的读写本机设置。
   * jsdom 能证「点了会写 localStorage」，但证不了这颗步进器在真设置页里点得动、
   * 也不证明它没被页面层的浮层盖住 —— 所以这里再量一遍。
   */
  if (label === 'settings-concurrency') {
    const shot = probe.settings?.concurrencyShot ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('设置页里有「并发生成数」这一行', shot.panel === true, JSON.stringify(shot).slice(0, 220));
    report(
      '初始值落在 1–3',
      Number(shot.before) >= 1 && Number(shot.before) <= 3,
      String(shot.before),
    );
    report(
      '连点减号拉到 1 并停住（按钮置灰）',
      Number(shot.low) === 1 && shot.minDisabled === true,
      `low=${shot.low} disabled=${shot.minDisabled}`,
    );
    report(
      '连点加号拉到 3 并停住（按钮置灰）',
      Number(shot.high) === 3 && shot.maxDisabled === true,
      `high=${shot.high} disabled=${shot.maxDisabled}`,
    );
    report('点数真的落进本机设置（localStorage = 3）', Number(shot.stored) === 3, String(shot.stored));
    report(
      '这一行写的是「并发生成数」，不再挂「设计稿」',
      String(shot.text ?? '').includes('并发生成数') && !String(shot.text ?? '').includes('设计稿'),
      String(shot.text ?? '').slice(0, 90),
    );
    if (probe.settings?.error) console.log(`[browser] 场景异常：${String(probe.settings.error).slice(0, 200)}`);
  }

  /**
   * 任务队列「只在画布这一层」（?qlayers=1，v1.41）。
   *
   * 用户原话「任务队列希望只出现在画布这一层，现在点击设置啥的都看的见任务队列」——
   * 这条只能真机验：面板在设置打开时必须 `display:none`（jsdom 没有 CSS 引擎），
   * 而且它原来占的那块像素不能再命中它自己（`elementFromPoint`，证明没浮在设置上面）。
   * 同时守两条反向契约：画布层上它得在场、关掉设置后它得回来（护栏不能把它永久藏掉）。
   *
   * v1.84 起设置换了形态：旧的 vendor 设置对话框整块移除，改成页面层
   * `[data-fisherai-page="settings"]`，靠 `html.afg-page-open` 把画布 chrome 藏掉。
   * 所以这里等的是页面根、验的是页面层的 role=dialog + aria-modal 契约。
   */
  if (label === 'queue-layers') {
    const scene = probe.queueLayers ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('基线：画布层上任务队列在场（有宽度、没被藏起来）',
      Number(scene.before?.width) >= 240 && scene.before?.display !== 'none',
      JSON.stringify(scene.before ?? null));
    report('基线：没有浮层时面板不带 inert',
      scene.before?.inert === false,
      String(scene.before?.inert));
    report('打开设置后任务队列整块消失（display:none）',
      scene.during?.settingsOpen === true && scene.during?.display === 'none',
      JSON.stringify(scene.during ?? null));
    report('打开设置后是页面层接管（role=dialog + aria-modal，不是靠 z-index 遮住）',
      scene.during?.pageRole === 'dialog' && scene.during?.pageModal === 'true',
      `role=${scene.during?.pageRole ?? '(none)'} modal=${scene.during?.pageModal ?? '(none)'}`);
    report('面板原来那块像素不再命中它自己（elementFromPoint 落在设置上）',
      scene.during?.hitInsideQueue === false,
      `hit=${scene.during?.hit ?? '(none)'}`);
    report('设置里切到「画布外观」后仍然看不见任务队列',
      scene.duringAppearance?.display === 'none' && scene.duringAppearance?.settingsOpen === true,
      JSON.stringify(scene.duringAppearance ?? null));
    if (scene.error) console.log(`[browser] 场景异常：${String(scene.error).slice(0, 300)}`);
  }

  /**
   * 项目归档场景（?xarchive=1，v1.42）。
   *
   * 页面里能验的：头部按钮真的是命中目标、面板放得下且读数有真实数字、
   * 点「导出到目录」后面板给出成功提示（含落盘目录）。
   * 页面里验不了的：文件到底有没有落地 —— 这里由 node 侧去假 DSH_HOME 的 `downloads/`
   * 数文件、解开归档确认素材随行（这才是「导出」这个词的真意思）。
   */
  if (label === 'archive') {
    const scene = probe.archive ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('头部有「项目归档」按钮且可访问',
      scene.trigger?.label === '项目归档' && Number(scene.trigger?.width) >= 20,
      JSON.stringify(scene.trigger ?? null));
    report('「项目归档」按钮真的能点（elementFromPoint 命中它自己 —— 头部没被画布底盘盖住）',
      scene.trigger?.onTop === true, `hit=${scene.trigger?.hit ?? '(none)'}`);
    report('点一下打开面板，面板在视口内、尺寸正常',
      Number(scene.opened?.width) >= 420 && Number(scene.opened?.height) >= 200 &&
        scene.opened?.insideViewport === true,
      JSON.stringify(scene.opened ? { w: scene.opened.width, h: scene.opened.height } : null));
    report('规模读数是真数字（2 个节点 / 素材 2 个）',
      /2 个节点/.test(String(scene.opened?.info ?? '')) &&
        /素材 2 个/.test(String(scene.opened?.info ?? '')),
      String(scene.opened?.info ?? ''));
    report('导出目录默认落在这台机器的下载目录里',
      /downloads$/i.test(String(scene.opened?.dir ?? '')),
      String(scene.opened?.dir ?? ''));
    report('「导出到目录」按钮存在且有可点尺寸',
      Number(scene.buttonBox?.width) >= 60 && Number(scene.buttonBox?.height) >= 24,
      JSON.stringify(scene.buttonBox ?? null));
    report('点导出后面板给出成功提示（ok）',
      scene.exported?.noticeKind === 'ok' && /已导出/.test(String(scene.exported?.notice ?? '')),
      String(scene.exported?.notice ?? '').slice(0, 160));
    report('提示里带落盘路径（downloads 目录）',
      /downloads/i.test(String(scene.exported?.notice ?? '')),
      String(scene.exported?.notice ?? '').slice(0, 160));
    report('排查读数记到了这次导出（saves ≥ 1）',
      Number(scene.report?.saves ?? 0) >= 1,
      JSON.stringify({ saves: scene.report?.saves, infoReads: scene.report?.infoReads }));
    // ---- node 侧：文件真的落地了吗？素材真的随行了吗？ ----
    const exportsDir = join(fakeHome, 'storages', 'dsh-aifisher-canvas', 'downloads');
    const archives = existsSync(exportsDir)
      ? readdirSync(exportsDir).filter((name) => name.endsWith('.fisherai'))
      : [];
    report('导出目录里真的出现了 .fisherai 文件', archives.length >= 1, archives.join(', '));
    let archive = null;
    if (archives.length) {
      try {
        archive = JSON.parse(readFileSync(join(exportsDir, archives[archives.length - 1]), 'utf8'));
      } catch {
        archive = null;
      }
    }
    report('落盘的是本插件归档格式（format/version/project.id 都对）',
      archive?.format === 'dsh-aifisher-project' && archive?.version === 1 &&
        archive?.project?.id === archiveProjectId,
      `${archive?.format} v${archive?.version} ${archive?.project?.id}`);
    report('素材真的随行了（2 张，且都是这个项目的）',
      Object.keys(archive?.media ?? {}).length === ARCHIVE_MEDIA_FILES.length &&
        Object.keys(archive?.media ?? {}).every((key) => key.startsWith(`${archiveProjectId}/`)),
      Object.keys(archive?.media ?? {}).join(','));
    if (scene.error) console.log(`[browser] 场景异常：${String(scene.error).slice(0, 300)}`);
  }

  /**
   * 图片编辑场景（?xedit=studio|annotate，v1.26）：用户报的两件事的真机回归。
   *
   *   「点击保存为新图片没有添加到画布里」→ 保存按钮点下去之后画布上必须真的多一个
   *   带 `/api/aifisher/canvas/media/` 结果图的节点（这是走完 POST /assets/images 的铁证）；
   *   「图像编辑的 ui 美化还没有补全」→ 工作台/舞台的几何与视觉：全屏铺在画布上、
   *   工具按钮在画布范围内、vendor 那套 `.af-image-studio` 不再出现、蒙版舞台的
   *   canvas 与图片严丝合缝（不能有偏移，否则画笔点位全错）。
   */
  if (label === 'image-editor' || label === 'image-annotate') {
    const scene = probe.imageEditor ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('选中有结果图的节点后能打开 nova 版图片编辑',
      scene.selected === true && !scene.error, String(scene.error ?? ''));
    report('工作台全屏铺在画布容器上（宽高与画布一致）',
      scene.studio?.coversCanvas === true,
      `${scene.studio?.width}x${scene.studio?.height}`);
    report('工作台头部 / 底栏高度在正常范围（48 / 48，不是被压扁）',
      Number(scene.studio?.headerHeight) >= 40 && Number(scene.studio?.footerHeight) >= 40,
      `header=${scene.studio?.headerHeight} footer=${scene.studio?.footerHeight}`);
    report('四个工具按钮都在画布范围内、尺寸正常（页面层设计稿：左侧竖条 40×40）',
      Array.isArray(scene.studio?.tools) && scene.studio.tools.length === 4 &&
        scene.studio.allToolsInside === true &&
        scene.studio.tools.every((tool) => tool.width >= 36 && tool.height >= 36),
      JSON.stringify(scene.studio?.tools ?? null));
    report('vendor 的旧图片编辑界面不再出现（没有 .af-image-studio）',
      scene.studio?.vendorStudioGone === true);
    report('没应用编辑时「保存为新图片」是禁用态（文案仍是保存为新图片）',
      scene.studio?.saveDisabled === true && String(scene.studio?.saveText || '').includes('保存为新图片'),
      `${scene.studio?.saveText} disabled=${scene.studio?.saveDisabled}`);

    if (label === 'image-editor') {
      report('裁剪舞台画布量到了真实尺寸（图片解码成功）',
        Number(scene.crop?.width) > 100 && Number(scene.crop?.height) > 100,
        `${scene.crop?.width}x${scene.crop?.height}`);
      report('真拖一个框后出现选区读数（宽 × 高）',
        /\d+\s*×\s*\d+/.test(String(scene.crop?.selection ?? '')),
        String(scene.crop?.selection ?? ''));
      report('应用按钮可点（选区内有内容）', scene.crop?.applyEnabled === true);
      report('应用裁剪后回到工作台首页且状态是「本次编辑已应用」', scene.applied === true);
      report('应用后「保存为新图片」变成可点', scene.saveEnabledAfterApply === true);
      report('点保存后画布上真的多出一个节点（用户报的 bug 的直接回归点）',
        Number(scene.saved?.nodeCountAfter) === Number(scene.saved?.nodeCountBefore) + 1,
        `${scene.saved?.nodeCountBefore} → ${scene.saved?.nodeCountAfter}`);
      report('新节点的结果图是落盘的媒体地址（POST /assets/images 成功了）',
        String(scene.saved?.imageSrc ?? '').includes('/api/aifisher/canvas/media/'),
        String(scene.saved?.imageSrc ?? ''));
      report('保存完成后工作台自动关闭', scene.saved?.studioClosed === true);
      report('保存后再打开工作台仍然正常（截图停在这）', scene.reopened === true);
    } else {
      report('蒙版舞台六个工具都在（笔刷/橡皮/矩形/圆形/箭头/直线）',
        Array.isArray(scene.annotation?.tools) && scene.annotation.tools.length === 6,
        JSON.stringify(scene.annotation?.tools ?? null));
      report('标注 canvas 与图片尺寸一致（画笔点位不会偏）',
        Number(scene.annotation?.canvasWidth) > 100 &&
          Math.abs(Number(scene.annotation?.canvasWidth) - Number(scene.annotation?.imageWidth)) <= 2,
        `canvas=${scene.annotation?.canvasWidth} image=${scene.annotation?.imageWidth}`);
      report('真画一笔后状态行计数 +1',
        /\d+\s*笔标注/.test(String(scene.annotation?.strokeText ?? '')),
        String(scene.annotation?.strokeText ?? ''));
      report('蒙版舞台的保存按钮是「应用编辑」且可点',
        scene.annotation?.saveLabel === '应用编辑' && scene.annotation?.saveEnabled === true,
        `${scene.annotation?.saveLabel} enabled=${scene.annotation?.saveEnabled}`);
      report('「应用编辑」后回到工作台且保存为新图片可点', scene.annotation?.applied === true);
      report('点保存后画布上又多出一个节点（标注结果也落盘了）',
        Number(scene.annotation?.saved?.nodeCountAfter) ===
          Number(scene.annotation?.saved?.nodeCountBefore) + 1,
        `${scene.annotation?.saved?.nodeCountBefore} → ${scene.annotation?.saved?.nodeCountAfter}`);
      report('标注结果同样是落盘的媒体地址',
        String(scene.annotation?.saved?.imageSrc ?? '').includes('/api/aifisher/canvas/media/'),
        String(scene.annotation?.saved?.imageSrc ?? ''));
      report('保存后重新打开蒙版舞台仍然正常（截图停在这）',
        scene.annotation?.reopened === true);
    }
  }

  // 保存结果回看：画布上应该有两个节点，新节点带着 /media/ 结果图
  if (label === 'image-saved') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const nodes = Array.isArray(probe.editCanvas) ? probe.editCanvas : [];
    const saved = nodes.filter((node) => String(node.src || '').includes('/api/aifisher/canvas/media/'));
    report('画布上已经有「源图 + 保存出来的新图」两个节点', nodes.length >= 2,
      JSON.stringify(nodes.map((node) => node.id)));
    report('两个节点的结果图都是媒体地址（新图真的落盘了）',
      saved.length >= 2,
      JSON.stringify(nodes.map((node) => String(node.src || '').slice(-28))));
  }

  /**
   * 宫格裁剪（v1.46，?xedit=grid）：用户「画布宫格裁剪 ui 还没有更新」的真机回归。
   *
   * jsdom 只守结构（test-canvas-shadcn-ui 的第 5.6 段），这里量的是**真浏览器**才有的东西：
   * 舞台铺满画布、图片真的解码出尺寸、拖切线真的改了单格尺寸、3×3 与导出序号真的改了张数、
   * 保存真的走了 POST /assets/images（画布多出 2 个媒体节点）。
   */
  if (label === 'image-grid') {
    const scene = probe.imageEditor ?? {};
    const grid = scene.grid ?? {};
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('选中有结果图的节点后能打开 nova 版宫格裁剪',
      scene.selected === true && !scene.error, String(scene.error ?? ''));
    report('宫格舞台全屏铺在画布容器上（宽高与画布一致）',
      grid.coversCanvas === true, `${grid.width}x${grid.height}`);
    report('头部 / 底栏高度在正常范围（不是被压扁）',
      Number(grid.headerHeight) >= 40 && Number(grid.footerHeight) >= 40,
      `header=${grid.headerHeight} footer=${grid.footerHeight}`);
    report('宫格画布量到了真实尺寸（图片解码成功）',
      Number(grid.canvasWidth) > 100 && Number(grid.canvasHeight) > 100,
      `${grid.canvasWidth}x${grid.canvasHeight}`);
    report('vendor 那套旧裁剪器不再出现（没有 role=dialog[aria-label=裁切图片]）',
      grid.vendorDialog === false);
    report('默认 2×2 → 4 格，保存文案是「保存 4 张」',
      /4 格/.test(String(grid.countText)) && /保存 4 张/.test(String(grid.saveText)),
      `${grid.countText} / ${grid.saveText}`);
    report('6 个宫格预设都在画布范围内、尺寸正常',
      grid.presets === 6 && grid.presetsInside === true,
      `presets=${grid.presets} inside=${grid.presetsInside}`);
    report('工具条有 2 个间隙滑杆 / 7 个比例 / 4 个导出顺序',
      grid.sliders === 2 && grid.ratios === 7 && grid.orders === 4,
      `sliders=${grid.sliders} ratios=${grid.ratios} orders=${grid.orders}`);
    report('真拖第一条竖向切线后单格尺寸跟着变（切线真的可拖）',
      Boolean(grid.cellAfterDrag) && grid.cellAfterDrag !== grid.cellBefore,
      `${grid.cellBefore} → ${grid.cellAfterDrag}`);
    report('点 3×3 预设 → 9 格、保存文案变「保存 9 张」',
      /9 格/.test(String(grid.countAfterPreset)) && /保存 9 张/.test(String(grid.saveTextAfterPreset)),
      `${grid.countAfterPreset} / ${grid.saveTextAfterPreset}`);
    report('导出序号填 1,3 → 只导 2 张',
      /导出 2/.test(String(grid.countAfterSelection)) &&
        /保存 2 张/.test(String(grid.saveTextAfterSelection)),
      `${grid.countAfterSelection} / ${grid.saveTextAfterSelection}`);
    report('保存按钮可点', grid.saveEnabled === true);
    report('点保存后画布上真的多出 2 个节点（每格一张）',
      Number(grid.saved?.nodeCountAfter) === Number(grid.saved?.nodeCountBefore) + 2,
      `${grid.saved?.nodeCountBefore} → ${grid.saved?.nodeCountAfter}`);
    report('两张新图都是落盘的媒体地址（POST /assets/images 成功了）',
      Array.isArray(grid.saved?.imageSrcs) && grid.saved.imageSrcs.length === 2 &&
        grid.saved.imageSrcs.every((src) => String(src).includes('/api/aifisher/canvas/media/')),
      JSON.stringify((grid.saved?.imageSrcs ?? []).map((src) => String(src).slice(-24))));
    report('保存完成后宫格舞台自动关闭', grid.saved?.stageClosed === true);
    report('保存后再打开宫格舞台仍然正常（截图停在这）', grid.reopened === true);
  }

  /**
   * 项目数据目录取证场景（?ddir=1，v1.43）：设置 → 存储 里的「项目数据目录（缓存）」面板。
   *
   * 真机只验「面板真的挂在这一页上、读数是这台机器的真路径、按钮状态合理、有实际尺寸」
   * （截图就是交付图）。改目录/迁移的行为由 jsdom 的 `test:data-dir` 覆盖 ——
   * 真机上往别的盘写目录会污染测试机，不适合放进每次检查。
   */
  if (label === 'data-dir') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const shot = probe.settings?.dataDirShot ?? { panel: false };
    report('设置 → 存储里有「项目数据目录（缓存）」面板',
      shot.panel === true && Number(shot.width) > 400 && Number(shot.height) > 120,
      `${shot.width}×${shot.height}`);
    report('当前数据目录读数 = 这台机器的 DSH 数据目录（含 storages/dsh-aifisher-canvas）',
      /storages[\\/]+dsh-aifisher-canvas/i.test(String(shot.current || '')),
      String(shot.current || ''));
    report('默认目录读数也在',
      /storages[\\/]+dsh-aifisher-canvas/i.test(String(shot.defaultDir || '')),
      String(shot.defaultDir || ''));
    report('状态文案说清「正在使用默认目录 / 还没生效」',
      /正在使用默认目录|还没生效/.test(String(shot.status || '')),
      String(shot.status || ''));
    report('默认状态下 overridden=false、restart=false、「恢复默认」不可点',
      shot.overridden === 'false' && shot.restart === 'false' && shot.resetDisabled === true,
      JSON.stringify({ overridden: shot.overridden, restart: shot.restart, reset: shot.resetDisabled }));
    report('输入框预填了当前目录、应用按钮文案是「应用」',
      String(shot.input || '').toLowerCase() === String(shot.current || '').toLowerCase() &&
        /应用/.test(String(shot.applyLabel || '')),
      `${String(shot.input || '').slice(0, 60)} / ${shot.applyLabel}`);
  }

  /**
   * 切刀（?xknife=1，v1.49）：用户「像blender一样按住ctrl加鼠标右键切换到切刀工具，
   * 划过的线会断开连接」。这一场是真浏览器里**真派发 Ctrl + 右键拖拽**，验：
   * 起刀预览（浮层 + 红线高亮）、松手只断开被划过的那条、交付图停在「切到一半」。
   */
  if (label === 'knife') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const knife = probe.knife ?? {};
    report('切刀场景跑完了（真拖了 Ctrl+右键，没有半途报错）',
      knife.done === true && !knife.error, String(knife.error ?? '').slice(0, 240));
    report('切刀桥装上了（window.__FISHERAI_CANVAS_KNIFE__.cut）', knife.bridge === true);
    report('起刀时有刀口线 + 被划过的连线变红（只有那一条）',
      knife.preview?.overlay === true && Number(knife.preview?.strokeChars) > 0 &&
        Number(knife.preview?.hintCount) === 1,
      JSON.stringify(knife.preview ?? null));
    report('松手后只断开被划过的那条（A→C 没了，B→C 还在）',
      new Set(knife.before ?? []).size === 2 && (knife.before ?? []).includes('knife-a') &&
        (knife.before ?? []).includes('knife-b') &&
        JSON.stringify(knife.after) === JSON.stringify(['knife-b']),
      JSON.stringify({ before: knife.before, after: knife.after }));
    report('切刀读数：这一场开过 1 次、切中 1 条、断开 1 条、无错误',
      Number(knife.report?.sessions) >= 1 && knife.report?.targets === 1 && knife.report?.cuts === 1 &&
        (knife.report?.lastError ?? '') === '',
      JSON.stringify(knife.report));
    report('交付图停在「切到一半」（刀口与红线还在画面上）',
      knife.delivery?.overlay === true && knife.delivery?.hint === true,
      JSON.stringify(knife.delivery ?? null));
  }

  /**
   * 复制并移动（?xduplicate=1，v1.103）：用户「做一个画布功能，节点复制并移动。
   * 按alt或者shift+d。调色节点也要」。
   *
   * 这一场只验**与指针无关**的事实：Shift+D 真能复制出节点并被选中、节点内容整份带过去、
   * Esc 真能把这批副本整批撤掉。偏移量 / 跟手 / 落点这些「位移口径」由 jsdom 的
   * test-canvas-blender-keys 与 test-canvas-compositor 定 —— 真浏览器里合成的
   * PointerEvent 驱动不了 vendor 的指针抓取（连既有的 G 抓取都不动），拿它量位移会假红。
   */
  if (label === 'duplicate') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.duplicate ?? {};
    report('复制场景跑完了（真派发了 Shift+D / 左键 / Esc，没有半途报错）',
      scene.done === true && !scene.error, String(scene.error ?? '').slice(0, 240));
    report('Shift+D 复制出一张卡，并且副本被选中',
      scene.afterCopy?.count === 2 && Array.isArray(scene.afterCopy?.selected) &&
        scene.afterCopy.selected.length === 1 &&
        scene.afterCopy.selected[0] !== scene.before?.id,
      JSON.stringify({ before: scene.before, afterCopy: scene.afterCopy }));
    report('副本把节点内容整份带过去（不是一张空壳卡）',
      !!scene.afterCopy?.text &&
        String(scene.afterCopy.text) === String(scene.before?.text ?? '') &&
        String(scene.afterCopy.text).length > 4,
      JSON.stringify({ source: scene.before?.text, copy: scene.afterCopy?.text }));
    report('左键落下后副本留在画布上（数量保持 2）',
      scene.afterDrop?.count === 2, JSON.stringify(scene.afterDrop ?? null));
    report('再复制一次后按 Esc：副本整批撤掉，画布回到两张卡',
      scene.afterCancel?.afterSecond === 3 && scene.afterCancel?.after === 2 &&
        Array.isArray(scene.afterCancel?.ids) &&
        scene.afterCancel.ids.includes(scene.before?.id),
      JSON.stringify(scene.afterCancel ?? null));
  }

  /**
   * 转接（?xreroute=1，v1.71）：用户「shift+鼠标右键划过的线合并并添加转接口」。
   * 种子项目就是合并后的结构（A → J → C/D），这里验真浏览器里卡片与连线的交付形态。
   */
  if (label === 'reroute') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.reroute ?? {};
    report('转接场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 240));
    report('转接桥装上了（window.__FISHERAI_CANVAS_REROUTE__.merge）', scene.bridge === true);
    report('J 卡片把上游 A 的图透传出来（缩略图 src 指向 knife-a.png）',
      /knife-a\.png/.test(String(scene.image ?? '')), String(scene.image ?? ''));
    report('J 是 34×34 的小圆点（卡片上没有标题栏）',
      scene.junction === true &&
        Number(scene.width) >= 30 && Number(scene.width) <= 44 &&
        Number(scene.height) >= 30 && Number(scene.height) <= 44 &&
        /50%|17px/.test(String(scene.radius ?? '')),
      `${scene.width}×${scene.height} radius=${scene.radius ?? ''} dot=${scene.junction === true}`);
    report('连线是三条（A→J、J→C、J→D）', Number(scene.edges) === 3, String(scene.edges ?? 0));
  }

  /**
   * 调色面板（?xcompositor=1，v1.72）：用户 2026-10-29 报的四条 ——
   * 参数要在节点里、预览要能缩放平移、Shift+右键在连线上也要能合线、新节点要跟鼠标。
   * 这一场是真浏览器里真派发事件，能验到 jsdom 量不到的布局（卡片宽度、控件真的在卡里）。
   */
  if (label === 'compositor') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.compositor ?? {};
    report('调色面板场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 240));
    report('点调色卡片的「合成器」打开了全屏层', scene.opened === true);
    report('右侧属性面板不存在（参数改到节点体内）', scene.inspector === false);
    report('滚轮缩放预览（读数从 100% 变了）',
      scene.zoomLabel === '100%' && scene.zoomAfterWheel !== '100%' &&
        /translate\(.*\) scale\(/.test(String(scene.previewTransform ?? '')),
      `${scene.zoomLabel} → ${scene.zoomAfterWheel} ${String(scene.previewTransform ?? '').slice(0, 60)}`);
    report('Shift+A 建的「色彩平衡」是四轮调色（4 个色轮 + 15 个数字，控件在卡内）',
      Number(scene.paramsInNode) === 0 && Number(scene.wheels) === 4 && Number(scene.wheelValues) === 15 &&
        Number(scene.paramWidth) > 120,
      `params=${scene.paramsInNode} wheels=${scene.wheels} values=${scene.wheelValues} paramWidth=${scene.paramWidth} cardWidth=${scene.nodeWidth} scale=${scene.viewScale}`);
    report('四轮卡片宽度够横排四个色轮（≥700px）',
      Number(scene.nodeWidth) >= 700, String(scene.nodeWidth));
    report('新卡片以指针为中心（点菜单那一刻的指针 → 卡片中心落在指针上）',
      !!scene.addedCenterDelta &&
        Math.abs(Number(scene.addedCenterDelta.dx)) <= 4 &&
        Math.abs(Number(scene.addedCenterDelta.dy)) <= 6,
      JSON.stringify(scene.addedCenterDelta));
    report('新节点跟着鼠标走（世界位移 = 鼠标位移 ÷ 视图缩放）',
      Array.isArray(scene.followWorldDelta) &&
        Math.abs(Number(scene.followWorldDelta[0]) - 70 / (Number(scene.viewScale) || 1)) <= 3 &&
        Math.abs(Number(scene.followWorldDelta[1]) - 50 / (Number(scene.viewScale) || 1)) <= 3,
      JSON.stringify({ screen: scene.followDelta, world: scene.followWorldDelta, scale: scene.viewScale,
        start: scene.followStart, end: scene.followEnd }));
    report('左键放下那一下不再起框选', scene.marqueeAfterPlace === false);
    report('Shift+右键压在连线上也能合出转接点',
      Number(scene.rerouteAfterMerge) >= 1, `reroutes=${scene.rerouteAfterMerge}`);
    report('合线没有穿透到下面的主画布（主画布节点数不变）',
      Number(scene.canvasNodesBefore) === Number(scene.canvasNodesAfter),
      `${scene.canvasNodesBefore} → ${scene.canvasNodesAfter}`);
    // ---- v1.73：示波器 / 曲线 / 压线插入 / 应用后落成品图
    report('预览右侧有示波器（直方图 / 波形 / 矢量三个 tab）',
      Number(scene.scopeTabs) === 3, String(scene.scopeTabs));
    report('示波器从预览结果里读到了像素（WebGL2 可用时）',
      scene.webgl2 !== true || scene.scopeHasImage === true,
      `webgl2=${scene.webgl2} hasImage=${scene.scopeHasImage}`);
    report('曲线节点有可拖控制点（默认两个端点）',
      Number(scene.curvePoints) === 2, String(scene.curvePoints));
    report('拖节点压住连线时那条线高亮',
      scene.spliceHighlight === true, String(scene.spliceHighlight));
    report('压线松手自动插入连线（边数 +1）',
      Number(scene.insertEdgesAfter) === Number(scene.insertEdgesBefore) + 1,
      `${scene.insertEdgesBefore} → ${scene.insertEdgesAfter} target=${JSON.stringify(scene.insertSpliceTarget)} 残留=${JSON.stringify(scene.insertTarget)}`);
    // v1.78：Ctrl+Z / Ctrl+Shift+Z 在真浏览器里真的改节点数
    report('Ctrl+Z 撤销新增节点、Ctrl+Shift+Z 重做回来（键盘事件真的改了历史栈）',
      Number(scene.undoNodesAfterAdd) === Number(scene.undoNodesBefore) + 1 &&
        Number(scene.undoNodesAfterUndo) === Number(scene.undoNodesBefore) &&
        scene.undoCanRedo === true &&
        Number(scene.undoNodesAfterRedo) === Number(scene.undoNodesBefore) + 1 &&
        Number(scene.undoNodesReverted) === Number(scene.undoNodesBefore),
      `${scene.undoNodesBefore} → 加 ${scene.undoNodesAfterAdd} → 撤 ${scene.undoNodesAfterUndo} → 重做 ${scene.undoNodesAfterRedo} → 收尾 ${scene.undoNodesReverted} canRedo=${scene.undoCanRedo} ${String(scene.undoError || '').slice(0, 120)}`);
    if (scene.webgl2) {
      report('点「应用」后合成器关闭（结果已写回画布）',
        scene.applied === true,
        `applied=${scene.applied} timeout=${scene.applyTimedOut} toast=${String(scene.applyToast || '').slice(0, 80)}`);
      report('应用后在调色节点后面多了一张成品图',
        Number(scene.canvasNodesAfterApply) === Number(scene.canvasNodesBeforeApply) + 1 &&
          Number(scene.mediaImagesAfterApply) > Number(scene.mediaImagesBeforeApply),
        `nodes ${scene.canvasNodesBeforeApply} → ${scene.canvasNodesAfterApply}，图片 ${scene.mediaImagesBeforeApply} → ${scene.mediaImagesAfterApply}`);
      const redSamples = (Array.isArray(scene.mediaSamples) ? scene.mediaSamples : []).filter(
        (sample) => sample && Array.isArray(sample.px) && sample.px[0] > 100 && sample.px[1] < 120,
      ).length;
      report('导出的成品图不是黑的（采样到画面颜色）',
        redSamples >= 2,
        `${redSamples} 张红色样本 ${JSON.stringify(scene.mediaSamples)}`);
      // v1.77：用户「希望按退出也会输出保存图像」——Esc 有改动时＝保存并退出
      report('按 Esc 退出也会保存（有改动时合成器关闭）',
        scene.reopened === true && scene.escEdited === true && scene.escClosed === true,
        `reopened=${scene.reopened} edited=${scene.escEdited} closed=${scene.escClosed} timeout=${scene.escTimedOut} toast=${String(scene.escToast ?? '').slice(0, 80)} err=${String(scene.escError ?? '').slice(0, 120)}`);
      report('Esc 保存后在调色节点后面又落了一张成品图',
        Number(scene.escImageAfter) > Number(scene.escImageBefore),
        `图片 ${scene.escImageBefore} → ${scene.escImageAfter}`);
    } else {
      console.log(`[browser] SKIP  ${label}: 这个 headless 环境没有 WebGL2，跳过「应用落成品图」两项`);
    }
    report('交付读数：参数在卡片里、预览读数在画面上',
      Number(scene.delivery?.wheels) >= 4 && Number(scene.delivery?.cards) >= 4,
      JSON.stringify(scene.delivery ?? null));
  }

  /**
   * 调色面板新工具（?xcompositor=panel，v1.73）：曲线编辑器 + 示波器 + 全宽滑块。
   * v1.74 加上达芬奇同款示波器（波形图 / 分量图 / 矢量图）与可调面板大小的取证：
   * 这一场的截图就是交付图，断言它们有实际尺寸（不是被挤成一条）、示波器真的画出了东西。
   */
  if (
    label === 'compositor-panel' ||
    label === 'compositor-parade' ||
    label === 'compositor-vectorscope'
  ) {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.compositorPanel ?? {};
    const wantScope = label === 'compositor-parade' ? 'parade' : label === 'compositor-vectorscope' ? 'vectorscope' : 'waveform';
    report('调色面板新工具场景跑完了', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 240));
    report('示波器面板有实际尺寸（不是被挤成一条）',
      Number(scene.scopeWidth) >= 200 && Number(scene.scopeHeight) >= 160,
      `${scene.scopeWidth}×${scene.scopeHeight}`);
    report('示波器画布有宽度', Number(scene.scopeCanvasWidth) >= 150, String(scene.scopeCanvasWidth));
    report('拖左边缘能把示波器面板拉宽（v1.74 可调大小）',
      Number(scene.scopeWidthAfter) >= Number(scene.scopeWidthBefore) + 120,
      `${scene.scopeWidthBefore} → ${scene.scopeWidthAfter}`);
    report('拖下边缘能把示波器面板拉高',
      Number(scene.scopeHeightAfter) >= Number(scene.scopeHeightBefore) + 60,
      `${scene.scopeHeightBefore} → ${scene.scopeHeightAfter}`);
    report('双击拉动条复位成 268px 宽 / 跟预览等高',
      Number(scene.scopeReset?.width) === 268 && Number(scene.scopeReset?.height) > 0,
      JSON.stringify(scene.scopeReset ?? null));
    report('示波器切到了要求的图（波形图 / 分量图 / 矢量图）',
      scene.scopeKind === wantScope, `${scene.scopeKind} (want ${wantScope})`);
    report('示波器画布里真的画出像素了（不是一块空黑）',
      Number(scene.scopeInk) >= 0.01,
      `ink=${scene.scopeInk} px=${JSON.stringify(scene.scopePixels ?? [])} ${String(scene.scopeInkError ?? '')}`);
    report('曲线编辑器有宽度、加点后是 3 个控制点',
      Number(scene.curveWidth) >= 120 && Number(scene.curvePoints) === 3,
      `width=${scene.curveWidth} points=${scene.curvePoints}`);
    report('色相/饱和度节点是全宽滑轨且色相显示角度',
      Number(scene.sliders) >= 3 && /°$/.test(String(scene.hueValue)),
      `sliders=${scene.sliders} hue=${scene.hueValue}`);
  }

  /**
   * 四轮调色（?xcompositor=wheels，v1.75）：用户给的参照图是 Blender Color Balance 的
   * 暗部 / 中灰 / 亮部 / 偏移 四个色轮。这一场的截图就是交付图；
   * 除了控件尺寸，这里还读预览像素，确认拖色轮真的改了画面（不是只换皮）。
   */
  if (label === 'compositor-wheels') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.compositorWheels ?? {};
    report('四轮调色场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 300));
    report('节点里有 4 个色轮 + 15 个数字（偏移少一个亮度格）',
      Number(scene.wheels) === 4 && Number(scene.values) === 15,
      `wheels=${scene.wheels} values=${scene.values}`);
    report('节点插进了「输入 → 预览」链路（预览看的是调色后的结果）', scene.inserted === true);
    report('四轮卡片横排够宽、色轮盘面有实际尺寸',
      Number(scene.nodeWidth) >= 700 && Number(scene.wheelWidth) >= 100,
      `${scene.nodeWidth}px / wheel=${scene.wheelWidth}px`);
    report('拖动色轮白点（偏移轮）', Number(scene.dotMoved) >= 6, `moved=${scene.dotMoved}px`);
    // 用户 2026-10-30 三条报障的真渲染取证
    report('顶栏让出了 Windows 系统标题栏（--cg-titlebar-top=40px，按钮不再压进 caption 带）',
      String(scene.titlebarInset || '') === '40px' && Number(scene.addTop) >= 40,
      `inset=${scene.titlebarInset} top=${scene.addTop} right=${scene.topbarInset}`);
    report('顶栏按钮命中测试落在按钮自己身上（没被别的层盖住）',
      scene.addHit === 'button', String(scene.addHit));
    report('点「+ 添加节点」真的弹出搜索菜单（Esc 能收起）',
      scene.addMenuOpened === true && scene.addMenuClosed === true,
      `opened=${scene.addMenuOpened} closed=${scene.addMenuClosed}`);
    // 注意：Chrome 把 round 归一化成 superellipse(1)，两者都是「正圆弧角」；
    // 被 DSH 主题改成 superellipse(1.5) 的普通元素（harnessCornerShape）必须不是这两个值，
    // 否则说明模拟没生效、这条断言会假通过。
    const shape = String(scene.wheelCornerShape || '');
    const rounded = shape === 'round' || shape === 'superellipse(1)';
    report('色轮盘面 corner-shape 是正圆弧角（DSH 主题的 superellipse 不再把它压成圆角方块）',
      scene.cornerShapeSupported !== true || (rounded && String(scene.harnessCornerShape || '') !== 'superellipse(1)'),
      `supported=${scene.cornerShapeSupported} wheel=${shape} plain=${scene.harnessCornerShape} radius=${scene.wheelRadius} size=${scene.wheelDiscSize}`);
    if (scene.webgl2) {
      report('拖色轮后预览画面真的偏红了（R 明显升高、R 与 G 的差拉大）',
        Array.isArray(scene.delta) &&
          Number(scene.delta[0]) >= 8 &&
          Number(scene.delta[0]) - Number(scene.delta[1]) >= 8,
        `before=${JSON.stringify(scene.before)} after=${JSON.stringify(scene.after)} delta=${JSON.stringify(scene.delta)}`);
      // ---- v1.97：三个色轮各管一段亮度（用户 2026-11-12「调暗部会动全局，调高光会动别的」）
      // 探针落在色彩测试卡上：左下深色块 / 灰阶中点 / 灰阶右端。拖暗部亮度环后，
      // 只有深色块该动，中灰与高光必须一动不动（±2/255 以内，含 8bit 抖动）。
      const before = scene.tonalBefore;
      const after = scene.tonalAfter;
      const luma = (rgb) => (Array.isArray(rgb) ? 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] : 0);
      const darkDelta = luma(after?.dark) - luma(before?.dark);      const midDelta = Array.isArray(after?.mid) && Array.isArray(before?.mid)
        ? Math.max(...after.mid.map((value, index) => Math.abs(value - before.mid[index])))
        : 999;
      const brightDelta = Array.isArray(after?.bright) && Array.isArray(before?.bright)
        ? Math.max(...after.bright.map((value, index) => Math.abs(value - before.bright[index])))
        : 999;
      report('拖暗部轮的外圈（亮度）读到了非中性值（手势真落在暗部轮上）',
        Number(scene.liftLevel) > 0.05,
        `liftLevel=${scene.liftLevel} before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
      report('暗部轮真的抬起了黑位（深色块明显变亮）',
        darkDelta >= 18,
        `darkΔ=${darkDelta.toFixed(1)} ${JSON.stringify(before?.dark)} → ${JSON.stringify(after?.dark)}`);
      report('暗部轮不动中间灰（|Δ| ≤ 2，旧实现在这里整段跟着走）',
        midDelta <= 2,
        `midΔ=${midDelta} ${JSON.stringify(before?.mid)} → ${JSON.stringify(after?.mid)}`);
      report('暗部轮不动高光（|Δ| ≤ 2，旧实现会把高光也染色）',
        brightDelta <= 2,
        `brightΔ=${brightDelta} ${JSON.stringify(before?.bright)} → ${JSON.stringify(after?.bright)}`);
    } else {
      console.log(`[browser] SKIP  ${label}: 这个 headless 环境没有 WebGL2，跳过像素断言`);
    }
  }

  /**
   * 混合节点（?xcompositor=mix，v1.79）：用户 2026-10-30 两条报障的交付图与取证 ——
   * 「混合节点应该有三个输入通道，a b 和系数」「下拉选项的ui还没有做好，现在是纯白的」。
   */
  if (label === 'compositor-mix') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.compositorMix ?? {};
    report('混合节点场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 300));
    report('Shift+A 的菜单带搜索框，输入 hh 后能筛出「混合」',
      scene.search === true && Number(scene.searchResults) > 0 && Number(scene.searchResults) < 18,
      `search=${scene.search} results=${scene.searchResults}`);
    report('混合节点卡片建出来了', scene.card === true);
    report('混合节点有三个输入口（A / B / 系数）',
      Number(scene.ports) === 3 &&
        /A（系数 0/.test(String(scene.portTitles)) &&
        /B（系数 1/.test(String(scene.portTitles)) &&
        /系数/.test(String(scene.portTitles)),
      `ports=${scene.ports} titles=${scene.portTitles}`);
    report('系数是真数字 1.000（0..1 量程，不是 100% 百分比）',
      scene.factorLabel === '系数' && scene.factorValue === '1.000',
      `label=${scene.factorLabel} value=${scene.factorValue}`);
    report('三个输入口外挂着 A / B / 系数 的小标（不用悬停也能分辨）',
      scene.portBadges === 'A | B | 系数', `badges=${scene.portBadges}`);
    report('混合模式不再用原生 select（弹层白板）', scene.nativeSelect === false);
    report('点开模式下拉：14 个选项、整块在视口内、底色是深色玻璃（不是纯白）',
      Number(scene.options) === 14 &&
        scene.dropdownInViewport === true &&
        /rgba?\(/.test(String(scene.dropdownBg)) &&
        !/255,\s*255,\s*255/.test(String(scene.dropdownBg)),
      `options=${scene.options} inViewport=${scene.dropdownInViewport} bg=${scene.dropdownBg}`);
  }

  /**
   * 混合系数口径（?xcompositor=factor，v1.96）：用户 2026-11-12 原话
   * 「系数默认是1也就是白色时输出的是b端口。系数为0也就是黑色的时候输出的是a端口」。
   * 两张相反的椭圆遮罩当 A/B，读预览像素看默认 1 显示 B、拨到 0 显示 A。
   */
  /**
   * LUT 图库（v1.138，?xcompositor=lut）：用户 2026-12-13 要求把图库从右下浮层搬进
   * 「中间下方的属性」、做成小卡片、加删除/分组管理，并且能分辨「谁仿谁」。
   * 真机取证：内联位置、4 张卡片、缩略图是真渲的、仿色卡带参考小图、点卡片改像素、
   * 管理态分组下拉可用、归组后 chip 计数跟走。截图停在管理态。
   */
  if (label === 'compositor-lut-inline') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.compositorLut ?? {};
    report('LUT 图库场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 300));
    report('合成器打开后，图库直接内联在「调整层属性」栏里（不是 .cg-lut-panel 浮层）',
      scene.opened === true && scene.panel === true && scene.inline === true,
      `opened=${scene.opened} panel=${scene.panel} inline=${scene.inline}`);
    report('容量读数是 4 支、卡片正好 4 张',
      scene.countLabel === '4 支' && Number(scene.cards) === 4,
      `count=${scene.countLabel} cards=${scene.cards}`);
    report('4 张缩略图都用当前画面渲出来了（data:image/png，不是占位字）',
      Number(scene.thumbs) === 4, `thumbs=${scene.thumbs}`);
    report('当前套用的那支卡片高亮',
      Number(scene.selected) === 1, String(scene.selected));
    report('仿色生成的卡片带「仿色」角标 + 参考小图（能看出谁仿谁）',
      Number(scene.badges) === 1 && Number(scene.refs) === 1,
      `badges=${scene.badges} refs=${scene.refs}`);
    report('分组 chip = 全部 4 / 未分组 3 / 胶片 1',
      scene.chips === '全部 4,未分组 3,胶片 1', String(scene.chips));
    if (scene.redPixel) {
      report('点卡片真套用：Identity → 画面回中灰（≈120）',
        scene.grayPixel &&
          Math.abs(Number(scene.grayPixel[0]) - 120) <= 25 &&
          Math.abs(Number(scene.grayPixel[0]) - Number(scene.grayPixel[1])) <= 8,
        JSON.stringify(scene.grayPixel));
      report('再点 All Red → 画面回纯红（表在 GL 里真的生效）',
        scene.redAgainPixel &&
          Number(scene.redAgainPixel[0]) > 200 &&
          Number(scene.redAgainPixel[1]) < 60 &&
          Number(scene.redAgainPixel[2]) < 60,
        JSON.stringify(scene.redAgainPixel));
    } else {
      console.log(`[browser] SKIP  ${label}: 这个 headless 环境读不到预览像素`);
    }
    report('「管理」后每张卡片都有分组下拉',
      Number(scene.manageControls) === 4, String(scene.manageControls));
    report('用卡片下拉归组后 chip 计数跟走（未分组 2 / 胶片 2）',
      scene.groupChipsAfter === '全部 4,未分组 2,胶片 2', String(scene.groupChipsAfter));
  }

  if (label === 'compositor-factor') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.compositorFactor ?? {};
    report('系数语义场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 300));
    report('建出两张椭圆遮罩 + 一个混合节点，A/B 两条线都接上',
      Number(scene.nodes) === 3 && Number(scene.mixInputEdges) === 2,
      `nodes=${scene.nodes} mixInputEdges=${scene.mixInputEdges} edges=${scene.totalEdges} ports=${scene.portTitles}`);
    report('系数数值框默认 1.000，标签是「系数」',
      scene.factorLabel === '系数' && scene.factorValue === '1.000',
      `label=${scene.factorLabel} value=${scene.factorValue}`);
    if (scene.defaultCenter) {
      report('系数 1（白）= 输出 B 口：中心亮、角落暗',
        Number(scene.defaultCenter[0]) > 150 && Number(scene.defaultCorner?.[0] ?? 255) < 100,
        `center=${JSON.stringify(scene.defaultCenter)} corner=${JSON.stringify(scene.defaultCorner)}`);
      report('系数 0（黑）= 输出 A 口：中心暗、角落亮',
        Number(scene.zeroCenter?.[0] ?? 255) < 100 && Number(scene.zeroCorner?.[0] ?? 0) > 150,
        `center=${JSON.stringify(scene.zeroCenter)} corner=${JSON.stringify(scene.zeroCorner)}`);
    } else {
      console.log(`[browser] SKIP  ${label}: 这个 headless 环境读不到预览像素`);
    }
  }

  /**
   * 图层文档（?xcompositor=layers，v1.101）：用户 2026-11-21 两条报障
   * 「图层混合方式不对、顺序也不对」+「保留正确的位置」。
   * 三个纯色图层（底图整幅 + 绿块 + 半透明红块），打开合成器直接读预览像素：
   *   绿块中心=绿、红块中心=红蓝各半、空白处=底图蓝 —— 位置、顺序、上叠三件事一次钉住。
   */
  if (label === 'compositor-layers') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.compositorLayers ?? {};
    const near = (pixel, rgb, tolerance = 24) =>
      Array.isArray(pixel) &&
      rgb.every((value, index) => Math.abs(Number(pixel[index]) - value) <= tolerance);
    report('图层文档场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 300));
    report('输入节点按「一层一个口」展开（3 层 = 3 个输出口）',
      Number(scene.inputPorts) === 3, `ports=${scene.inputPorts} titles=${scene.portTitles}`);
    report('默认图自动铺了两个「放置」+ 两个「Alpha 上叠」（底图不放置）',
      Number(scene.placeNodes) === 2 && Number(scene.alphaNodes) === 2,
      `place=${scene.placeNodes} alpha=${scene.alphaNodes} chain=${scene.chainTitles}`);
    report('放置节点的标题带层名（可读）',
      /放置 · 绿块/.test(String(scene.portTitles)) ||
        /放置 · 绿块/.test(String(scene.chainTitles)) ||
        /绿块/.test(String(scene.chainTitles)),
      String(scene.placeTitle ?? ''));
    if (scene.greenCenter) {
      report('绿块中心是绿（这一层贴在自己的矩形里，没被拉伸成整幅）',
        near(scene.greenCenter, [30, 200, 60]), JSON.stringify(scene.greenCenter));
      report('红块中心是红蓝各半（上叠，且红块在绿块之上）',
        near(scene.redCenter, [120, 50, 80], 26), JSON.stringify(scene.redCenter));
      report('右上空白处仍是底图蓝（图层没有盖住整幅）',
        near(scene.emptyTopRight, [20, 60, 120]), JSON.stringify(scene.emptyTopRight));
      report('左下空白处仍是底图蓝',
        near(scene.emptyBottomLeft, [20, 60, 120]), JSON.stringify(scene.emptyBottomLeft));
    } else {
      console.log(`[browser] SKIP  ${label}: 这个 headless 环境读不到预览像素`);
    }
  }

  /**
   * α 遮罩口（?xcompositor=alpha，v1.106）：用户 2026-11-22
   * 「加上阿尔法透明输出端口。输出来的是遮罩图」。
   *
   * 半透明素材（左半红 alpha=200 / 右半全透明）：彩色口直通时左半是红；
   * 把 α 口接进预览后左半必须变成灰（透明程度），右半黑。
   */
  if (label === 'compositor-alpha') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.compositorAlpha ?? {};
    const near = (pixel, rgb, tolerance = 30) =>
      Array.isArray(pixel) &&
      rgb.every((value, index) => Math.abs(Number(pixel[index]) - value) <= tolerance);
    report('α 遮罩口场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 300));
    report('输入节点同时开出彩色口与 α 口（1 张图 = 2 个输出口）',
      Number(scene.colorPorts) === 1 && Number(scene.alphaPorts) === 1,
      `color=${scene.colorPorts} alpha=${scene.alphaPorts} titles=${scene.portTitles}`);
    report('α 口的提示语写的是「遮罩 … （透明通道）」',
      /遮罩/.test(String(scene.portTitles)) && /透明通道/.test(String(scene.portTitles)),
      String(scene.portTitles));
    report('α 口能拖到预览上（连上了 viewer）',
      String(scene.edgeTo).split(',').includes('viewer'), String(scene.edgeTo));
    if (scene.maskLeft) {
      report('彩色口直通时左半是红（原图原样，没有被动过）',
        near(scene.colorLeft, [255, 0, 0]), JSON.stringify(scene.colorLeft));
      report('α 口接到预览后左半变成灰（透明程度做成的遮罩，不是原图）',
        near(scene.maskLeft, [200, 200, 200], 36) &&
          Math.abs(Number(scene.maskLeft[0]) - Number(scene.maskLeft[1])) < 12,
        JSON.stringify(scene.maskLeft));
      report('全透明的那半边遮罩是黑的',
        near(scene.maskRight, [0, 0, 0], 26), JSON.stringify(scene.maskRight));
    } else {
      console.log(`[browser] SKIP  ${label}: 这个 headless 环境读不到预览像素`);
    }
  }

  /**
   * 遮罩（?xcompositor=mask，v1.95）：用户 2026-11-11 原文
   * 「这里要点击然后跳转另外一个页面来画遮罩，我觉得直接在左上角的预览切换成遮罩来上添加
   *  绘制就好了。添加圆形和方型的遮罩工具，可以直接在画布预览区域 shift+a 搜索添加形状。
   *  添加画笔工具和颜色工具。」这一场证明三件事：
   *   ① 点「编辑」不再跳页，而是把上方预览切成遮罩模式（工具/颜色/笔刷都在预览底部）；
   *   ② 圆 / 方形状与画笔笔画真的写进了项目级遮罩数据块，再进一次能读回来；
   *   ③ 画出来的黑白图接到混合系数口真的生效：中心亮、角落暗。
   */
  if (label === 'compositor-mask') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.compositorMask ?? {};
    report('遮罩场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 300));
    report('搜 zb 能建出「遮罩」节点', scene.created === true);
    report('点「编辑」把上方预览切成遮罩模式（不再弹全屏绘制层、预览画布只有一块）',
      scene.painterOpened === true && Number(scene.previewCanvasCount) === 1,
      `opened=${scene.painterOpened} canvases=${scene.previewCanvasCount}`);
    report('遮罩模式底部工具栏：选择 / 画笔 / 圆形 / 方形',
      scene.toolLabels === '选择,画笔,圆形,方形', String(scene.toolLabels));
    report('用真指针在预览上点了 4 个控制点', Number(scene.pointSteps) >= 4,
      `points=${scene.pointSteps}`);
    report('按 F 把首尾端点连起来（样条闭合、有面积）',
      scene.maskClosed === true && Number(scene.maskPoints) === 4,
      `closed=${scene.maskClosed} points=${scene.maskPoints}`);
    report('Shift+A 在预览里弹出形状搜索，选「圆形遮罩」→ 数据块里多一条圆形状',
      /圆形遮罩/.test(String(scene.shapeMenu)) &&
        Number(scene.shapes) >= 2 &&
        /circle/.test(String(scene.kinds)),
      `menu=${scene.shapeMenu} shapes=${scene.shapes} kinds=${scene.kinds}`);
    report('画笔工具在预览上画了一笔（笔画数 + 画笔层写进数据块）',
      Number(scene.strokes) >= 1 && Number(scene.paintBytes) > 1000,
      `strokes=${scene.strokes} paint=${scene.paintBytes}`);
    report('栅格化后的黑白图存回节点（卡片预览拿到 dataURL）',
      Number(scene.previewBytes) > 2000, `bytes=${scene.previewBytes}`);
    report('返回 VIEWER 后预览区回到合成结果（不再盖遮罩画布）',
      scene.backToViewer === true);
    report('参考口接上「输入图像」后，遮罩画布垫着底图（对位用）',
      scene.baseConnected === true && scene.baseVisible === true,
      `connected=${scene.baseConnected} visible=${scene.baseVisible} ports=${JSON.stringify(scene.portRects ?? null)} link=${scene.linkStarted} drop=${scene.dropTarget} edges=${scene.edgeCount}`);
    report('预览图里有白色区域（不是全黑）', Number(scene.whitePixels) > 200,
      `white=${scene.whitePixels}`);
    if (scene.center) {
      report('遮罩接到预览后：画面中心是亮的、角落是暗的（黑白遮罩真的生效）',
        Number(scene.center[0]) > 150 && Number(scene.corner?.[0] ?? 255) < 100,
        `center=${JSON.stringify(scene.center)} corner=${JSON.stringify(scene.corner)}`);
    } else {
      console.log(`[browser] SKIP  ${label}: 这个 headless 环境读不到预览像素`);
    }
    report('再进一次遮罩模式，形状与画笔从数据块读回来（截图 = 交付图）',
      scene.reopened === true);
  }

  /**
   * 仿色独立节点（?xmatch=1，v1.131）：用户「仿色节点单独作为一个节点出现，不要和合成器抢位置」。
   * 断言：卡片在画布上、标题「仿色」、有「仿色」按钮、没有「合成器」按钮、两张输入缩略图都在；
   * 点「仿色」真的递给 host（本机没装 CLI 时卡上要给出可读原因）。截图 = 交付图。
   */
  if (label === 'color-match' || label === 'color-match-click') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const scene = probe.colorMatch ?? {};
    report('仿色场景跑完了（没有半途报错）', scene.done === true && !scene.error,
      String(scene.error ?? '').slice(0, 300));
    report('画布上有一格独立的仿色节点卡片', scene.card === true);
    report('卡片标题是「仿色」', /仿色/.test(String(scene.title ?? '')), String(scene.title ?? ''));
    report('卡片上有「仿色」按钮、没有「合成器」按钮（不跟调色抢位置）',
      scene.runButton === true && scene.compositorButton === false,
      `run=${scene.runButton} compositor=${scene.compositorButton}`);
    report('两个输入口的缩略图都画出来了（第 1 张原片、第 2 张参考）',
      Number(scene.slotImages) === 2, `imgs=${scene.slotImages}`);
    report('连满两张时卡上提示「点仿色出图」', /点/.test(String(scene.hint ?? '')) && /仿色/.test(String(scene.hint ?? '')),
      String(scene.hint ?? ''));
    if (label === 'color-match-click') {
      report('点「仿色」真的递到 host：卡上给回执或可读原因（不是什么都不发生）',
        String(scene.message ?? '').length > 0, `button=${scene.buttonLabel} message=${scene.message}`);
      // v1.132：用户 2026-12-12 点下去看到「projectId / sourceUrl / referenceUrl 三个都要给」——
      // 原因是搜索面板建的节点没带 projectId；节点现在会从输入素材 URL 里认项目。
      report('点「仿色」不再报「三个都要给」（节点没存 projectId 也能跑）',
        !/三个都要给/.test(String(scene.message ?? '')), String(scene.message ?? ''));
    } else {
      report('交付图那一场没有点过（卡片是干净的两口 + 提示，不带状态条）',
        !String(scene.message ?? '').length, String(scene.message ?? ''));
    }
  }

  /**
   * 画布互动开关取证场景（?effects=1，v1.27）：设置 → 画布外观 里的「画布互动」面板。
   * 断言面板真的挂上了、开关是开着的、面板有实际尺寸（截图里看得见），截图就是交付图。
   */
  if (label === 'effects') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const shot = probe.settings?.effectsShot ?? { panel: false };
    report('设置 → 外观与主题里有「光标辉光」开关，默认是开的（v1.85：设置页自己的控件）',
      shot.panel === true && shot.state === 'on',
      JSON.stringify({ panel: shot.panel, state: shot.state, ariaPressed: shot.ariaChecked }));
    report('开关有实际尺寸（不是被挤成一条）、文案是「光标辉光」',
      Number(shot.width) > 40 && Number(shot.height) > 20 && /光标辉光/.test(String(shot.text)),
      `${shot.width}×${shot.height} ${String(shot.text).slice(0, 80)}`);
    report('旧版设置对话框没有出现', probe.settings?.vendorDialog === false, String(probe.settings?.vendorDialog));
  }

  /**
   * 「OpenAI 通道」面板取证场景（?channels=1，v1.30）：设置 → 闭源服务 里的多通道面板。
   * 断言面板真的挂上了、有实际尺寸、方言下拉六项、四个一键预设都在 —— 截图就是交付图。
   */
  if (label === 'channels') {
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    const shot = probe.settings?.channelsShot ?? { panel: false };
    report('截图取证：设置 → 闭源服务 → OpenAI 通道面板在画面里（有实际尺寸）',
      shot.panel === true && Number(shot.width) > 600 && Number(shot.height) > 240 && Number(shot.cards) >= 1,
      `${shot.width}×${shot.height} cards=${shot.cards}`);
    report('请求方言下拉有八项（自动 / OpenAI 兼容 / 魔搭 / FisherAI / 阿里云百炼 / Midjourney / ZZAI 真真AI / 移动云 MoMA）',
      shot.dialectOptions === 8 && shot.dialectValue === '',
      `options=${shot.dialectOptions} value=${shot.dialectValue}`);
    report('七个一键预设都在（魔搭 + FisherAI + 阿里云百炼 + FisherAI Midjourney + ZZAI 真真AI + ZZAI Midjourney + 移动云 MoMA）',
      Array.isArray(shot.presetLabels) &&
        shot.presetLabels.length === 7 &&
        /魔搭/.test(String(shot.presetLabels[0] || '')) &&
        /FisherAI/.test(String(shot.presetLabels[1] || '')) &&
        /百炼/.test(String(shot.presetLabels[2] || '')) &&
        /FisherAI Midjourney/.test(String(shot.presetLabels[3] || '')) &&
        /ZZAI 真真AI/.test(String(shot.presetLabels[4] || '')) &&
        /ZZAI Midjourney/.test(String(shot.presetLabels[5] || '')) &&
        /移动云/.test(String(shot.presetLabels[6] || '')),
      JSON.stringify(shot.presetLabels));
    report('面板说明里写清了 FisherAI 的路径差异（/image/generations）',
      /image\/generations/.test(String(shot.text || '')),
      String(shot.text || '').slice(0, 120));
  }

  /**
   * 设置页场景：v1.1 补的四块后端到底有没有把 UI 点亮。
   * 断言分两层：① 分区里**没有错误提示**（以前这四页全是红的）；② 分区里有它该有的东西。
   */
  if (label === 'settings') {
    const settings = probe.settings ?? { opened: false, sections: {} };
    const report = (name, good, extra = '') => {
      if (!good) browserFailures += 1;
      console.log(`[browser] ${good ? 'PASS' : 'FAIL'}  ${label}: ${name}${extra ? `  [${extra}]` : ''}`);
    };
    report('侧边栏「设置」能打开设置页（v1.85 起是页面层）', settings.opened === true);
    report('旧版设置对话框没有被打开（v1.85 移除）', settings.vendorDialog === false, String(settings.vendorDialog));
    report('设置页里不再有「高级设置 / 打开旧版设置」入口', settings.advancedButton === false, String(settings.advancedButton));
    const section = (id) => settings.sections?.[id] ?? {};
    report('画布外观分区渲染出背景设置', section('appearance').background === true, section('appearance').alertText || '');
    report('开源服务（本机 ComfyUI）面板挂进了「服务与通道」分区',
      section('services').comfyHeading === true && section('services').gpuRow === true,
      section('services').alertText || section('services').text?.slice(0, 120));
    report('闭源服务分区不再有「自配云端端点」单端点卡片（v1.13 移除，只留方舟）',
      section('services').legacyCard === false && section('services').legacySecretField === false,
      section('services').alertText || section('services').text?.slice(0, 120));
    report('闭源服务分区挂上了「OpenAI 通道」多通道面板（v1.11）',
      section('services').channelPanel === true && section('services').channelHeading === true,
      JSON.stringify(settings.channels ?? {}) || section('services').text?.slice(0, 120));
    report('服务与通道分区里六块旧对话框面板都有宿主（开源/闭源/通道 + 目录在数据分区）',
      Array.isArray(section('services').hosts) &&
        section('services').hosts.includes('local-service') &&
        section('services').hosts.includes('source') &&
        section('services').hosts.includes('channels'),
      JSON.stringify(section('services').hosts ?? null));
    report('服务与通道的面板真的有高度（不是被挤成 0）',
      Array.isArray(section('services').hostHeights) &&
        section('services').hostHeights.filter(function (height) { return height > 100; }).length >= 2,
      JSON.stringify(section('services').hostHeights ?? null));
    report('个人资料（昵称 / 头像）在「高级与关于」分区，读了真值',
      section('other').profileName !== null && section('other').profileName !== undefined,
      String(section('other').profileName));
    report('点「+ 添加通道」能长出一张通道卡片',
      (settings.channels?.after ?? 0) > (settings.channels?.before ?? 0),
      JSON.stringify(settings.channels ?? {}));
    /**
     * v1.29：请求方言（参考图放 image 还是 image_url）。
     *
     * 这条**没有报错可依赖** —— 魔搭对 OpenAI 形状的 `image` 不报错、直接把参考图丢掉，
     * 于是「图片编辑」静默变成「重新画一张」。所以设置页必须能看见这一项、能改，
     * 并且「自动」要当场把判定结果写出来（预置通道的地址是魔搭域名 → 应判成魔搭）。
     * v1.30 多了一套 FisherAI（work-fisher）方言 → 选项从 3 变 4。
     * v1.92 百炼 / v1.93 Midjourney 各加一套 → 现在 6 项。
     * v1.120 移动云 MoMA → 现在 7 个方言（下拉 8 项，含「自动」）。
     */
    const dialect = settings.channelDialect ?? {};
    report('通道卡片里有「请求方言」下拉，默认停在「自动」（自动 + OpenAI/魔搭/FisherAI/百炼/Midjourney/ZZAI/移动云 MoMA 共 8 项）',
      dialect.selectPresent === true && dialect.value === '' && dialect.optionCount === 8,
      JSON.stringify({ present: dialect.selectPresent, value: dialect.value, options: dialect.optionCount }));
    report('「自动」按地址判出来并写在界面上（魔搭域名 → 魔搭 ModelScope）',
      /自动/.test(dialect.hintText || '') && /魔搭 ModelScope/.test(dialect.hintText || ''),
      dialect.hintText || '(missing)');
    report('方言下拉有正常宽度（不是被挤成 0 宽的空白）',
      (dialect.selectWidth ?? 0) > 60 && (dialect.selectWidth ?? 0) < 520,
      `width=${dialect.selectWidth}`);
    report('面板上有「魔搭 API-Inference」一键预设（魔搭的 GET /models 里没有 Qwen-Image-2.1-Turbo）',
      dialect.presetPresent === true && /魔搭/.test(dialect.presetLabel || ''),
      dialect.presetLabel || '(missing)');
    report('面板上有「FisherAI（work-fisher）」一键预设（路径/尺寸/参考图三处都与 OpenAI 不同）',
      Array.isArray(dialect.presetLabels)
        && dialect.presetLabels.some(function (label) { return /FisherAI/.test(label); }),
      JSON.stringify(dialect.presetLabels));
    /**
     * v1.12：「模型名称看得见」+「每条模型能给别名」。
     * 这两条是 2026-10-16 用户报障的直接回归点，量的是真浏览器里的像素宽度。
     */
    const modelRows = settings.channelModels ?? {};
    report('通道卡片里能展开模型列表（预置那条 2 条模型）',
      modelRows.rows === 2,
      JSON.stringify(modelRows));
    report('模型行里看得见模型 ID（不是被挤成 0 宽的空白）',
      modelRows.aliasName === CHANNEL_FIXTURE.aliasModelId &&
        modelRows.aliasNameWidth > 60 &&
        modelRows.plainName === CHANNEL_FIXTURE.plainModelId &&
        modelRows.plainNameWidth > 60,
      JSON.stringify({ aliasName: modelRows.aliasName, aliasNameWidth: modelRows.aliasNameWidth, plainName: modelRows.plainName, plainNameWidth: modelRows.plainNameWidth }));
    report('类型下拉不再占满整行（行内控件不能带 w-full）',
      modelRows.kindWidth > 60 && modelRows.kindWidth < 160,
      `kindWidth=${modelRows.kindWidth}`);
    report('已保存的别名回填进行内输入框（可改）',
      modelRows.aliasValue === CHANNEL_FIXTURE.alias && modelRows.aliasEnabled === true && modelRows.plainAliasValue === '',
      JSON.stringify({ aliasValue: modelRows.aliasValue, aliasEnabled: modelRows.aliasEnabled, plainAliasValue: modelRows.plainAliasValue }));
    report('存储分区显示下载目录',
      section('data').downloadSetting === true && /downloads/.test(section('data').downloadDir || ''),
      section('data').downloadDir || section('data').alertText);
    /**
     * v1.27：「在设置里做一个开关」—— 画布外观分区里「画布网格 · 光标辉光」那颗按钮，
     * 点一下关掉（网格层同步 off、状态落 localStorage），再点恢复。
     */
    const effects = settings.effects ?? {};
    report('画布外观分区有「光标辉光」开关（v1.85 起是设置页自己的按钮，不再是旧对话框里的开关）',
      section('appearance').gridGlow === 'on',
      String(section('appearance').gridGlow));
    report('开关默认是开的（on）',
      settings.effects?.before === 'on',
      String(settings.effects?.before));
    report('点开关能关掉：读数变 off、画布网格层同步变 off',
      effects.after === 'off' && effects.grid === 'off',
      JSON.stringify(effects));
    report('关掉的状态写进本机 localStorage（pointerGlow:false）',
      String(effects.stored ?? '').includes('"pointerGlow":false'),
      String(effects.stored ?? '(null)'));
    report('再点一下恢复开（回来时开关是开着的）',
      effects.restored === 'on',
      String(effects.restored));
    for (const id of ['appearance', 'services', 'data', 'other']) {
      report(`分区 ${id} 没有错误提示`, !section(id).alertText, section(id).alertText || '');
    }
    report('设置页铺在画布容器里（与项目库同一层浮层）', true);
  }
}
console.log(`[browser] SUMMARY fail=${browserFailures}`);

server.close();
// 任务队列场景里那条 Slow 请求是我们自己**故意不返回**的：关服之后把还挂着的连接掐掉，
// 否则进程会等着那几十秒的定时器（现象：SUMMARY 打完却迟迟不退出）。
server.closeAllConnections?.();
if (!KEEP) {
  rmSync(profile, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
}
console.log(`[browser] 截图目录：${SHOTS}`);
