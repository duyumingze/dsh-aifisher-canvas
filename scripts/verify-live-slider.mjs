/**
 * 真机验收：节点滑杆的「进度条」（v1.128）。
 *
 * 用户原话（2026-12-12）：**「现在看不见滑块的进度条，还有设置mj默认保留4张图」**。
 *
 * 为什么不能只靠 jsdom：jsdom 没有布局，`getBoundingClientRect()` 全是 0 —— 恰恰「轨道画了
 * 多宽、进度条铺到哪里、拇指跟不跟得上」才是这次要验的东西。所以用 headless Chrome + CDP
 * 打开正在跑的 DSH，在**真实布局**下量像素：
 *
 *   先建一个**临时项目**（两个 MJ · Imagine 文生图 的 Image 节点，用完 DELETE 删掉，不碰用户项目）
 *   → 项目库「打开画布」→ 跳过启动动画 → 点开节点 → 高级设置
 *   → 量：轨道（底色）、进度条（青色，宽度 = (值-min)/(max-min)）、拇指（中心贴着进度条右端）
 *   → 在轨道 90% 处真点一下 → 值变 4、进度条铺满、节点数据里写回 4
 *   → 另一个**没存过 generateCount** 的 MJ 节点：界面显示默认值 4（「默认保留 4 张」）
 *   → 截图 `docs/shots/mj-slider-track.png` / `mj-slider-default.png`，删掉临时项目
 *
 * 用法：node scripts/verify-live-slider.mjs [baseUrl]
 *   缺省 baseUrl = `$DSH_WEB_URL` 或 `http://127.0.0.1:2074`。
 * 退出码：0 = 通过；1 = 有断言失败或建不出临时项目。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { installAuthCookie, localAuthCookie } from './lib/dsh-live-auth.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE =
  process.argv.find((arg) => arg.startsWith('http')) ??
  process.env.DSH_WEB_URL ??
  'http://127.0.0.1:2074';
const CDP_PORT = Number(process.env.LIVE_CDP_PORT ?? 9352);
const SHOTS = join(ROOT, 'docs', 'shots');
const TEMP_TITLE = `滑杆进度条验收-${Date.now().toString(36)}`;
const TEMP_ID = `verify-slider-${Date.now().toString(36)}`;
/** 与本机 zzai-mj 通道里的显示名一致；不在目录里时下面的断言会明确报出来。 */
const MJ_MODEL = 'MJ · Imagine 文生图';
const CANVAS_JSON =
  process.env.AIFISHER_CANVAS_JSON ??
  join(
    process.env.DSH_HOME ?? join(homedir(), '.dsh'),
    'storages',
    'dsh-aifisher-canvas',
    'canvas.json',
  );

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const auth = localAuthCookie({ url: BASE });
if (!auth) {
  console.error('拿不到本机授权 cookie（$DSH_HOME/.credentials.yaml），跳过真机验收。');
  process.exit(0);
}

// ---------------------------------------------------------------- 临时项目（用完删）

const node = (id, x, y, extra = {}) => ({
  id,
  type: 'Image',
  x,
  y,
  title: id,
  prompt: '',
  status: 'idle',
  imageModel: MJ_MODEL,
  imageMode: 'text-to-image',
  aspectRatio: '16:9',
  resolution: '1K',
  parentIds: [],
  projectId: TEMP_ID,
  width: 380,
  height: 210,
  ...extra,
});
const headers = {
  'content-type': 'application/json',
  cookie: `${auth.name}=${auth.value}`,
};
const api = (path, init = {}) =>
  fetch(new URL(`/api/aifisher/canvas${path}`, BASE), {
    ...init,
    headers: { ...headers, ...(init.headers ?? {}) },
  });

async function createProject() {
  const response = await api('/workflows', {
    method: 'POST',
    body: JSON.stringify({
      id: TEMP_ID,
      revision: 0,
      title: TEMP_TITLE,
      nodes: [
        // ① 存过 generateCount=2：进度条应该停在 1/3 处（量它有没有真的画出来）
        node('vs-count2', 0, 0, { generateCount: 2 }),
        // ② 没有 generateCount：界面上必须显示模型给的默认值 4（用户 2026-12-12 的第二个要求）。
        // 放在**正下方**而不是右边：打开画布时画布会自动 fit-view，两个节点竖直排开时
        // 第一个节点正好落在视口中间，生成参数面板（约 600px 高）不会被窗口边缘切掉。
        node('vs-default', 0, 900),
      ],
      groups: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    }),
  });
  return response.status;
}

async function deleteProject() {
  try {
    await api(`/projects/${encodeURIComponent(TEMP_ID)}`, { method: 'DELETE' });
  } catch {
    /* 删不掉也只是一条临时项目 */
  }
}

const created = await createProject();
check('临时项目建好（两个 MJ 节点，用完会删）', created === 200, String(created));
if (created !== 200) {
  console.log(lines.join('\n'));
  process.exit(1);
}

const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
if (!chromePath) {
  await deleteProject();
  console.error('找不到 Chrome/Edge，跳过真机验收（临时项目已删除）。');
  process.exit(0);
}

mkdirSync(SHOTS, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'dsh-live-slider-'));
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profile}`,
    '--window-size=1680,1500',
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

let page;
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
  // 窗口加高：生成参数面板挂在节点下方，1050 高的窗口会把滑杆那一段切在屏幕外，
  // 截图与 getBoundingClientRect 都拿不全（量得到、看不见）。
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1500,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await installAuthCookie(page.send, auth);

  const evaluate = async (expression) => {
    const result = await page.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'evaluate 失败');
    return result.result?.value;
  };
  const waitFor = async (expression, timeoutMs = 12000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await evaluate(`Boolean(${expression})`)) return true;
      await sleep(300);
    }
    return false;
  };
  const clickAt = async (x, y) => {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await page.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  };
  const shot = async (name) => {
    const result = await page.send('Page.captureScreenshot', { format: 'png' });
    const path = join(SHOTS, `${name}.png`);
    writeFileSync(path, Buffer.from(result.data, 'base64'));
    lines.push(`  截图：${path}`);
    return path;
  };
  /**
   * 只截「滑杆那一块」的近景（2× 缩放）。
   *
   * 不按 `[data-fisherai-advanced-grid]` 裁：那个网格比视口还宽（滑杆只占半列，
   * 右侧还有几列别的参数），裁出来左边缘会被侧栏切掉。这里按**滑杆自己的列**
   * （wrapper 的父元素 = 标签 + 数值 + 滑杆）取并集，左右都贴着实测像素。
   */
  const shotSliders = async (name) => {
    const box = await evaluate(`(() => {
      const rects = [...document.querySelectorAll('[data-fisherai-slider]')]
        .map((el) => (el.parentElement ?? el).getBoundingClientRect())
        .filter((r) => r.width > 20 && r.height > 8 && r.right > 0 && r.bottom > 0);
      if (!rects.length) return null;
      const left = Math.min(...rects.map((r) => r.left));
      const top = Math.min(...rects.map((r) => r.top));
      const right = Math.max(...rects.map((r) => r.right));
      const bottom = Math.max(...rects.map((r) => r.bottom));
      return {
        x: left, y: top, width: right - left, height: bottom - top,
        parts: rects.map((r) => [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]),
        viewport: [innerWidth, innerHeight],
      };
    })()`);
    if (!box) return shot(name);
    lines.push(`  截图框：${JSON.stringify(box)}`);
    const pad = 10;
    const result = await page.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: {
        x: Math.max(0, box.x - pad),
        y: Math.max(0, box.y - pad),
        width: box.width + pad * 2,
        height: box.height + pad * 2,
        scale: 2,
      },
    });
    const path = join(SHOTS, `${name}.png`);
    writeFileSync(path, Buffer.from(result.data, 'base64'));
    lines.push(`  截图：${path}`);
    return path;
  };
  const centerOf = async (selector) =>
    evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => {
        const r = item.getBoundingClientRect();
        return r.width > 2 && r.height > 2 && r.left + r.width / 2 > 0 && r.left + r.width / 2 < innerWidth
          && r.top + r.height / 2 > 0 && r.top + r.height / 2 < innerHeight;
      });
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);

  /** 量第一个滑杆：轨道 / 进度条 / 拇指 / 数值徽章，全部用真实布局像素。 */
  const measureSlider = async () =>
    evaluate(`(() => {
      const wrapper = [...document.querySelectorAll('[data-fisherai-slider]')]
        .find((item) => item.getBoundingClientRect().width > 20);
      if (!wrapper) return { count: 0 };
      const row = wrapper.getBoundingClientRect();
      const track = wrapper.children[0];
      const fill = wrapper.querySelector('[data-fisherai-slider-fill]');
      const thumb = wrapper.querySelector('[data-fisherai-slider-thumb]');
      const input = wrapper.querySelector('input[type="range"]');
      const trackRect = track.getBoundingClientRect();
      const fillRect = fill.getBoundingClientRect();
      const thumbRect = thumb.getBoundingClientRect();
      return {
        count: document.querySelectorAll('[data-fisherai-slider]').length,
        badge: wrapper.parentElement.querySelector('span')?.textContent?.trim() ?? '',
        rowWidth: row.width,
        trackHeight: trackRect.height,
        trackBg: getComputedStyle(track).backgroundColor,
        fillWidth: fillRect.width,
        fillBg: getComputedStyle(fill).backgroundColor,
        thumbLeft: thumbRect.left - row.left,
        thumbWidth: thumbRect.width,
        inputValue: input?.value ?? '',
        inputOpacity: input ? getComputedStyle(input).opacity : '',
        rect: { left: row.left, top: row.top, width: row.width, height: row.height },
      };
    })()`);

  await page.send('Page.navigate', { url: BASE });
  const booted = await waitFor(
    'document.querySelector("[data-dsh-panel-entry]") || document.querySelector("[data-slot=\\"root\\"]")',
    45000,
  );
  check('DSH 页面在外部浏览器里能打开', Boolean(booted));

  // 首访模态框（与其它真机脚本同一套）
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const closed = await evaluate(`(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')]
        .find((item) => item.getBoundingClientRect().width > 0);
      if (!dialog) return false;
      const buttons = [...dialog.querySelectorAll('button')];
      const primary = buttons.find((button) => String(button.className).includes('_primary_')) ?? buttons[buttons.length - 1];
      primary?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    if (!closed) break;
    await sleep(500);
  }

  // DSH 启动幕布在无头 Chrome 里不会自己退场，会吃掉所有指针事件
  await evaluate(`(() => {
    const root = document.getElementById('dsh-startup-root');
    if (root) {
      root.remove();
      document.documentElement.classList.remove('dsu-lock');
    }
    return true;
  })()`);
  await sleep(300);

  // 进画布面板
  let shell = false;
  for (let attempt = 0; attempt < 4 && !shell; attempt += 1) {
    await evaluate(`(() => {
      const icon = document.querySelector('[data-dsh-panel-entry="aifisher-canvas"]');
      if (!icon) return false;
      (icon.closest('button, [role="button"], a, li') ?? icon).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    shell = await waitFor(
      'document.querySelector("[data-dsh-aifisher-canvas=\\"shell\\"]") || document.querySelector(".af-canvas-mount")',
      attempt === 0 ? 20000 : 12000,
    );
  }
  check('画布面板外壳挂上了', Boolean(shell));

  const opened = await waitFor(
    `(() => {
      const buttons = [...document.querySelectorAll('[data-fisherai-project-open]')]
        .filter((item) => item.getBoundingClientRect().width > 0);
      const wanted = ${JSON.stringify(TEMP_TITLE)};
      const named = buttons.find((item) => {
        const scope = item.closest('[data-fisherai-project-card]') ?? item.parentElement;
        return String(scope?.innerText || '').includes(wanted);
      });
      if (!named) return false;
      named.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`,
    30000,
  );
  check('项目库里有临时项目并点了「打开画布」', Boolean(opened));

  check('已经进入画布视图', Boolean(await waitFor('Boolean(document.getElementById("canvas-background"))', 60000)));
  await sleep(1200);

  await waitFor('Boolean(document.querySelector("#afb-root .afb-skip"))', 12000);
  await evaluate(`(() => {
    document.querySelector('#afb-root .afb-skip')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return true;
  })()`);
  await waitFor(
    '!document.querySelector("#afb-root") || document.querySelector("#afb-root").classList.contains("is-gone")',
    20000,
  );
  await sleep(600);
  await evaluate(`(() => {
    document.querySelector('[aria-label="显示所有节点"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return true;
  })()`);
  await sleep(1200);

  // ---------------------------------------------------------------- 1) 点开 count2 节点
  /**
   * 选中节点：合成一串指针事件直接打在 `[data-node-id]` 上。
   * CDP 的真实点击会落给卡片最上层元素（图片占位 / 上传区），有时选不中 ——
   * 与 verify-live-model-hints 同一条路：先合成，不成再补一次真鼠标。
   */
  const clickNode = (id) =>
    evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify('[data-node-id="')} + ${JSON.stringify(id)} + ${JSON.stringify('"]')});
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const init = {
        bubbles: true, cancelable: true,
        clientX: Math.round(rect.left + rect.width / 2),
        clientY: Math.round(rect.top + rect.height / 2),
        button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true,
      };
      for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
        el.dispatchEvent(new MouseEvent(type, init));
      }
      return true;
    })()`);
  /**
   * 打开当前选中节点的「高级设置」面板（滑杆在里面）。
   * vendor 的 Tooltip 会给无文字的图标按钮补 `aria-label`，所以**只点这个 aria-label** ——
   * 绝不能按位置猜，旁边就是花钱的「生成」。
   */
  const openAdvanced = () =>
    evaluate(`(() => {
      const composer = document.querySelector('[data-fisherai-generation-composer="image"]');
      const button = composer?.querySelector('button[aria-label="高级设置"]');
      if (!button) return 'no-button';
      if (document.querySelector('[data-fisherai-advanced-grid]')) return 'already-open';
      button.click();
      return 'clicked';
    })()`);

  const first = await centerOf('[data-node-id="vs-count2"]');
  check('画布里能看到临时节点', Boolean(first), JSON.stringify(first));
  if (!first) throw new Error('临时节点没渲染出来');
  await clickNode('vs-count2');
  let composerOpen = await waitFor(
    'Boolean(document.querySelector("[data-fisherai-generation-composer=\\"image\\"]"))',
    6000,
  );
  if (!composerOpen) {
    await clickAt(first.x, first.y);
    composerOpen = await waitFor(
      'Boolean(document.querySelector("[data-fisherai-generation-composer=\\"image\\"]"))',
      6000,
    );
  }
  check('点开节点后生成参数面板出现', Boolean(composerOpen));
  if (!composerOpen) {
    const dump = await evaluate(`(() => ({
      nodes: document.querySelectorAll('#canvas-viewport-content [data-node-id]').length,
      selected: document.querySelectorAll('[data-node-selected="true"]').length,
      text: String(document.querySelector('[data-node-id="vs-count2"]')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 120),
    }))()`);
    lines.push(`  没打开时的现场：${JSON.stringify(dump)}`);
    throw new Error('生成参数面板没出现');
  }
  await sleep(400);

  const advancedOpened = await openAdvanced();
  check('点开「高级设置」', advancedOpened !== 'no-button', String(advancedOpened));
  const gridOpen = await waitFor('Boolean(document.querySelector("[data-fisherai-advanced-grid]"))', 6000);
  check('高级参数网格出现（滑杆就在里面）', Boolean(gridOpen));
  await sleep(300);

  // 云通道的 MJ 条目没有 canonicalModel=Midjourney Imagine，所以「更多参数」这个折叠按钮
  // 不一定存在（参数默认就全展开）；有就点开，没有就照现在的样子量。
  const expanded = await evaluate(`(() => {
    const button = [...document.querySelectorAll('button')]
      .find((item) => /展开更多参数/.test(item.textContent || '') && item.getBoundingClientRect().width > 0);
    if (!button) return 'already-expanded';
    button.click();
    return 'clicked';
  })()`);
  lines.push(`  更多参数：${expanded}`);
  await sleep(700);

  const before = await measureSlider();
  check(
    '滑杆自绘出来了（轨道 / 进度条 / 拇指三层，不是只剩一个圆点）',
    before.count >= 2 && before.trackHeight >= 3 && before.thumbWidth >= 10,
    JSON.stringify({ count: before.count, trackH: before.trackHeight, thumbW: before.thumbWidth }),
  );
  if (!before.count) throw new Error('滑杆没渲染出来');
  check(
    '轨道有可见底色（不是与卡片同色的透明条）',
    /rgba?\([^)]*\)/.test(String(before.trackBg)) && !/rgba\(0, 0, 0, 0\)/.test(String(before.trackBg)),
    String(before.trackBg),
  );
  check(
    'generateCount=2 → 进度条停在 1/3 处（不是 0 也不是满）',
    Math.abs(before.fillWidth / before.rect.width - 1 / 3) < 0.06,
    `fill=${before.fillWidth.toFixed(1)} row=${before.rect.width.toFixed(1)} ratio=${(before.fillWidth / before.rect.width).toFixed(3)}`,
  );
  check(
    '进度条是青色强调色（--af-focus），不是底轨色',
    before.fillBg !== before.trackBg && /94,\s*234,\s*212/.test(String(before.fillBg)),
    `${before.fillBg} vs ${before.trackBg}`,
  );
  check(
    '拇指中心贴着进度条右端（跟着值走）',
    Math.abs(before.thumbLeft + before.thumbWidth / 2 - before.fillWidth) < 2,
    `thumbCenter=${(before.thumbLeft + before.thumbWidth / 2).toFixed(1)} fill=${before.fillWidth.toFixed(1)}`,
  );
  check('原生 input 是透明的交互层（不是又画了一遍）', before.inputOpacity === '0', String(before.inputOpacity));

  // ---------------------------------------------------------------- 2) 在 90% 处真点一下 → 4
  const clickPoint = {
    x: Math.round(before.rect.left + before.rect.width * 0.9),
    y: Math.round(before.rect.top + before.rect.height / 2),
  };
  await clickAt(clickPoint.x, clickPoint.y);
  await sleep(800);
  const after = await measureSlider();
  check('在轨道 90% 处点一下 → 值变成 4（max）', after.badge === '4' && after.inputValue === '4',
    `badge=${after.badge} input=${after.inputValue}`);
  check('进度条跟着铺满（100%）', after.fillWidth / after.rect.width > 0.97,
    `ratio=${(after.fillWidth / after.rect.width).toFixed(3)}`);
  await shotSliders('mj-slider-track');
  await shot('mj-slider-page');

  // ---------------------------------------------------------------- 3) 节点数据真的写回 4
  await sleep(1500);
  let stored = null;
  try {
    const document = JSON.parse(readFileSync(CANVAS_JSON, 'utf8'));
    stored = (document.documents?.[TEMP_ID]?.nodes ?? []).find((item) => item.id === 'vs-count2')?.generateCount ?? null;
  } catch {
    stored = 'unreadable';
  }
  check('节点数据里写回了 generateCount=4（不是只在界面上好看）', stored === 4, String(stored));

  // ---------------------------------------------------------------- 4) 没存过 generateCount 的节点显示默认 4
  const second = await centerOf('[data-node-id="vs-default"]');
  check('第二个节点（没存 generateCount）也在画布上', Boolean(second), JSON.stringify(second));
  if (second) {
    await clickNode('vs-default');
    if (
      !(await waitFor(
        'Boolean(document.querySelector("[data-fisherai-generation-composer=\\"image\\"]"))',
        3000,
      ))
    ) {
      await clickAt(second.x, second.y);
    }
    await sleep(900);
    await openAdvanced();
    await waitFor('Boolean(document.querySelector("[data-fisherai-advanced-grid]"))', 6000);
    const fallback = await measureSlider();
    check('没存过值时按模型默认显示 4（用户要的「mj 默认保留 4 张」）', fallback.badge === '4',
      `badge=${fallback.badge}`);
    check('默认值下进度条也是满的（一眼能看出是 4 不是 0）',
      fallback.fillWidth / Math.max(1, fallback.rect.width) > 0.97,
      `ratio=${(fallback.fillWidth / Math.max(1, fallback.rect.width)).toFixed(3)}`);
  }
} finally {
  try {
    page?.close();
  } catch {
    /* 关不掉也无所谓 */
  }
  try {
    chrome.kill();
  } catch {
    /* 已经退出 */
  }
  await deleteProject();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* profile 被 Chrome 占着时删不掉，留在 tmp 里 */
  }
  console.log(lines.join('\n'));
  console.log(failures === 0 ? '\nSUMMARY PASS' : `\nSUMMARY FAIL ${failures}`);
}

process.exit(failures === 0 ? 0 : 1);
