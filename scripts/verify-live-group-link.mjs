/**
 * 真机验收：节点组连线（v1.124）。
 *
 * 用户原话（2026-12-11）：「打完组后的节点组可以在右侧有一个端口可以拉出接到节点上。
 * 还可以通过特定的符号+组名字快速链接节点组」。
 *
 * jsdom 守得住「桥 / 整组节点 / 落线」，守不住**真实布局下端口点不点得到、拖出来的线跟不跟手、
 * `#` 浮层会不会被指针事件挡住**。所以这里用 headless Chrome + CDP 打开正在跑的 DSH：
 *
 *   先建一个**临时项目**（两条组内链 + 组外目标，用完 DELETE 删掉，不碰用户的项目）
 *   → 项目库「打开画布」→ 跳过启动动画 → 显示所有节点
 *   → 组框右侧真的有端口
 *   → 选中一个组外节点 → 按 # → 输入组名 → 回车：目标节点多出整组节点那四条线
 *   → 再从端口上**真鼠标拖**到另一个节点松手：又多了那几条线
 *   → 只选中一个未打组节点：出现「打组」按钮，点一下真的生成单节点组
 *   → 截图 `group-link.png`，删掉临时项目，还原现场（模式回全部显示、清 localStorage 键）。
 *
 * 用法：node scripts/verify-live-group-link.mjs [baseUrl]
 *   缺省 baseUrl = `$DSH_WEB_URL` 或 `http://127.0.0.1:2074`。
 * 退出码：0 = 通过；1 = 有断言失败或拿不到本机授权。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { installAuthCookie, localAuthCookie } from './lib/dsh-live-auth.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE =
  process.argv.find((arg) => arg.startsWith('http')) ??
  process.env.DSH_WEB_URL ??
  'http://127.0.0.1:2074';
const CDP_PORT = Number(process.env.LIVE_CDP_PORT ?? 9345);
const SHOTS = join(ROOT, '.dsh-tmp', 'shots');
const TEMP_TITLE = `组连线验收-${Date.now().toString(36)}`;
const TEMP_ID = `verify-group-link-${Date.now().toString(36)}`;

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const auth = localAuthCookie({ url: BASE });
if (!auth) {
  console.error('拿不到本机授权 cookie（$DSH_HOME/.credentials.yaml），跳过真机验收。');
  process.exit(0);
}

// ---------------------------------------------------------------- 临时项目（用完删）

const PROJECT = 'group-verify';
const node = (id, x, y, parentIds, extra = {}) => ({
  id,
  type: 'Image',
  x,
  y,
  title: id,
  prompt: id,
  status: 'idle',
  imageModel: '豆包图片5.0-pro(方舟直连)',
  imageMode: parentIds.length ? 'image-to-image' : 'text-to-image',
  aspectRatio: '16:9',
  resolution: '1K',
  parentIds,
  projectId: TEMP_ID,
  width: 224,
  height: 209,
  generateCount: 1,
  watermark: false,
  ...extra,
});
const MEMBERS = ['gv-a', 'gv-b', 'gv-c', 'gv-leaf'];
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
        node('gv-a', 0, 0, [], { groupId: PROJECT }),
        node('gv-b', 700, 0, ['gv-a'], { groupId: PROJECT }),
        node('gv-c', 1400, 0, ['gv-b'], { groupId: PROJECT }),
        node('gv-leaf', 0, 700, [], { groupId: PROJECT }),
        node('gv-target', 2200, 0, []),
        node('gv-target2', 2200, 700, []),
        // 提示词里打 # 的验收用：空提示词，输出一个干净的光标起点。
        node('gv-target4', 600, 1200, [], { prompt: '' }),
      ],
      groups: [{ id: PROJECT, label: '流水线组', nodeIds: MEMBERS }],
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
check('临时项目建好（用完会删）', created === 200, String(created));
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
const profile = mkdtempSync(join(tmpdir(), 'dsh-live-group-link-'));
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
    '--window-size=1680,1050',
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
  // 等 CDP 起来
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
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  };
  const drag = async (from, to) => {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0 });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
    for (let step = 1; step <= 8; step += 1) {
      const x = from.x + ((to.x - from.x) * step) / 8;
      const y = from.y + ((to.y - from.y) * step) / 8;
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y), button: 'left', buttons: 1 });
      await sleep(40);
    }
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
  };
  const shot = async (name) => {
    const result = await page.send('Page.captureScreenshot', { format: 'png' });
    const path = join(SHOTS, `${name}.png`);
    writeFileSync(path, Buffer.from(result.data, 'base64'));
    lines.push(`  截图：${path}`);
    return path;
  };
  /** 元素在视口里的中心点（不可见返回 null）。 */
  const centerOf = async (selector) =>
    evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((node) => {
        const r = node.getBoundingClientRect();
        return r.width > 2 && r.height > 2 && r.left + r.width / 2 > 0 && r.left + r.width / 2 < innerWidth && r.top + r.height / 2 > 0 && r.top + r.height / 2 < innerHeight;
      });
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);

  await page.send('Page.navigate', { url: BASE });
  const booted = await waitFor(
    'document.querySelector("[data-dsh-panel-entry]") || document.querySelector("[data-slot=\\"root\\"]")',
    45000,
  );
  check('DSH 页面在外部浏览器里能打开', Boolean(booted));

  // 首访模态框
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const closed = await evaluate(`(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')]
        .find((node) => node.getBoundingClientRect().width > 0);
      if (!dialog) return false;
      const buttons = [...dialog.querySelectorAll('button')];
      const primary = buttons.find((button) => String(button.className).includes('_primary_')) ?? buttons[buttons.length - 1];
      primary?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    if (!closed) break;
    await sleep(500);
  }

  // DSH 自己的启动幕布（`#dsh-startup-root`）在无头 Chrome 里不会自己退场（它等桌面壳的握手），
  // 整块 `pointer-events:auto` 会把所有真实鼠标命中吃掉 —— 不摘掉的话 elementFromPoint 永远
  // 命中 `.dsu-plate`，节点点不中、端口也点不中。这层与画布插件无关，这里只把它摘掉再接着验。
  const veil = await evaluate(`(() => {
    const root = document.getElementById('dsh-startup-root');
    if (!root) return 'none';
    root.remove();
    document.documentElement.classList.remove('dsu-lock');
    return 'removed';
  })()`);
  lines.push(`  DSH 启动幕布：${veil}`);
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

  // 项目库 → 打开临时项目
  const opened = await waitFor(
    `(() => {
      const buttons = [...document.querySelectorAll('[data-fisherai-project-open]')]
        .filter((node) => node.getBoundingClientRect().width > 0);
      const wanted = ${JSON.stringify(TEMP_TITLE)};
      const named = buttons.find((node) => {
        const scope = node.closest('[data-fisherai-project-card]') ?? node.parentElement;
        return String(scope?.innerText || '').includes(wanted);
      });
      if (!named) return false;
      named.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`,
    30000,
  );
  check('项目库里有临时项目并点了「打开画布」', Boolean(opened));

  const canvasView = await waitFor('Boolean(document.getElementById("canvas-background"))', 60000);
  check('已经进入画布视图', Boolean(canvasView));
  await sleep(1200);

  // 启动动画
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

  // 新开的匿名浏览器里，任务队列和右侧会话栏都按默认展开，会盖住画布右半边的目标节点。
  // 验收前先用它们自己的收起按钮让出画布（不改用户正在用的窗口，这是独立 profile）。
  for (const label of ['收起任务队列', '收起会话栏']) {
    await evaluate(`(() => {
      const button = document.querySelector('[aria-label=${JSON.stringify(label)}]');
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return Boolean(button);
    })()`);
    await sleep(250);
  }
  await sleep(400);

  // ---------------------------------------------------------------- 1) 组框端口
  const port = await centerOf('[data-fisherai-group-output]');
  check('组框右侧渲染出端口（真布局里点得到）', Boolean(port), JSON.stringify(port));
  check(
    '端口带着组名',
    (await evaluate(
      `document.querySelector('[data-fisherai-group-output]')?.getAttribute('data-fisherai-group-output-label')`,
    )) === '流水线组',
  );

  // ---------------------------------------------------------------- 2) # 快速链接
  const targetFrame = await centerOf('[data-node-id="gv-target"]');
  check('找得到组外目标节点', Boolean(targetFrame), JSON.stringify(targetFrame));
  if (targetFrame) {
    await clickAt(targetFrame.x, targetFrame.y);
    const selected = await waitFor('document.querySelectorAll("[data-node-selected=\\"true\\"]").length === 1', 5000);
    check('点一下目标节点就选中了它', Boolean(selected));

    await evaluate(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '#', bubbles: true, cancelable: true }));
      return true;
    })()`);
    const popover = await waitFor('document.querySelector("[data-fisherai-group-link-popover]")', 4000);
    check('按 # 弹出组名搜索', Boolean(popover));

    const typed = await evaluate(`(() => {
      const input = document.querySelector('[data-fisherai-group-link-input]');
      if (!input) return false;
      input.value = '流水线';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    check('输入「流水线」', typed === true);
    await sleep(300);
    const itemText = await evaluate(
      `document.querySelector('[data-fisherai-group-link-item]')?.textContent || ''`,
    );
    check('列表里是那个组，并标出 4 个节点', /流水线组/.test(itemText) && /4 个节点/.test(itemText), String(itemText));

    await evaluate(`(() => {
      const input = document.querySelector('[data-fisherai-group-link-input]');
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`);
    const closed = await waitFor('!document.querySelector("[data-fisherai-group-link-popover]")', 4000);
    check('回车后浮层关掉', Boolean(closed));

    const linked = await waitFor(
      `['gv-a','gv-b','gv-c','gv-leaf'].every((id) =>
        document.querySelector('.fisherai-canvas-edge[data-fisherai-edge-parent-id="' + id + '"][data-fisherai-edge-child-id="gv-target"]'))`,
      6000,
    );
    check('# 链接后目标节点多出整组 4 个节点的线', Boolean(linked));
    await shot('group-link-focus');
  }

  // ---------------------------------------------------------------- 3) 端口拖线
  const portAgain = await centerOf('[data-fisherai-group-output]');
  const target2 = await centerOf('[data-node-id="gv-target2"]');
  check('端口与第二个目标都在视口里', Boolean(portAgain) && Boolean(target2), JSON.stringify({ portAgain, target2 }));
  // 端口现在是「靠近才出现」（和节点端口一致）：先把指针挪过去，再验它真的浮出来且点得到。
  if (portAgain) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: portAgain.x, y: portAgain.y, button: 'none', buttons: 0 });
    await sleep(200);
  }
  const portShown = portAgain
    ? await evaluate(`(() => {
        const button = document.querySelector('[data-fisherai-group-output]');
        return button ? getComputedStyle(button).opacity : 'none';
      })()`)
    : 'none';
  check('指针靠近后端口自动浮出来', Number(portShown) > 0.9, String(portShown));
  const portHit = portAgain
    ? await evaluate(`(() => {
        const el = document.elementFromPoint(${portAgain.x}, ${portAgain.y});
        return el?.closest('[data-fisherai-group-output]') ? 'port' : (el ? el.tagName + '.' + String(el.className).slice(0, 40) : 'none');
      })()`)
    : 'none';
  check('端口没被别的东西盖住（指针真能按到它）', portHit === 'port', String(portHit));
  if (portAgain && target2 && portHit === 'port') {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: portAgain.x, y: portAgain.y, button: 'none', buttons: 0 });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: portAgain.x, y: portAgain.y, button: 'left', buttons: 1, clickCount: 1 });
    for (let step = 1; step <= 6; step += 1) {
      await page.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(portAgain.x + ((target2.x - portAgain.x) * step) / 6),
        y: Math.round(portAgain.y + ((target2.y - portAgain.y) * step) / 6),
        button: 'left',
        buttons: 1,
      });
      await sleep(40);
    }
    const line = await evaluate(`Boolean(document.querySelector('[data-fisherai-group-link-line]'))`);
    check('拖线过程中画布上有预览线（跟手）', line === true);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target2.x, y: target2.y, button: 'left', buttons: 0, clickCount: 1 });
    const dragged = await waitFor(
      `['gv-a','gv-b','gv-c','gv-leaf'].every((id) =>
        document.querySelector('.fisherai-canvas-edge[data-fisherai-edge-parent-id="' + id + '"][data-fisherai-edge-child-id="gv-target2"]'))`,
      6000,
    );
    check('从端口真鼠标拖到节点上：整组 4 个节点接过去了', Boolean(dragged));
  }

  // ---------------------------------------------------------------- 4) 空画布松手 → 弹「新建节点」菜单
  const emptyPoint = await evaluate(`(() => {
    const mount = document.querySelector('.af-canvas-mount');
    const r = mount.getBoundingClientRect();
    for (let y = r.top + 140; y < r.bottom - 170; y += 36) {
      for (let x = r.left + 60; x < r.right - 60; x += 36) {
        const el = document.elementFromPoint(x, y);
        if (!el || el.closest('[data-node-id]')) continue;
        if (!el.closest('#canvas-background') && !el.closest('#canvas-viewport-content')) continue;
        if (el.closest('[data-fisherai-group-output]')) continue;
        return { x: Math.round(x), y: Math.round(y) };
      }
    }
    return null;
  })()`);
  check('找得到一块空白画布（拖出去松手用）', Boolean(emptyPoint), JSON.stringify(emptyPoint));
  const portForMenu = emptyPoint ? await centerOf('[data-fisherai-group-output]') : null;
  if (emptyPoint && portForMenu) {
    await drag(portForMenu, emptyPoint);
    const menu = await waitFor(`document.querySelector('[role="menu"]')`, 5000);
    check('空画布上松手弹出「新建节点」菜单（和节点端口一致）', Boolean(menu));
    const items = await evaluate(
      `[...document.querySelectorAll('[role="menu"] button[role="menuitem"]')].map((button) => button.textContent || '')`,
    );
    check('菜单里有节点类型', Array.isArray(items) && items.length >= 4, String(items?.length ?? 0));
    const clicked = await evaluate(`(() => {
      const item = [...document.querySelectorAll('[role="menu"] button[role="menuitem"]')]
        .find((button) => /图像生成/.test(button.textContent || ''));
      if (!item) return false;
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    })()`);
    check('菜单里点「图像生成」', clicked === true);
    // waitFor 会把表达式包成 Boolean，这里要的是节点 id 本身 → 自己轮询。
    let createdId = '';
    for (let attempt = 0; attempt < 24 && !createdId; attempt += 1) {
      createdId = await evaluate(`(() => {
        const selected = [...document.querySelectorAll('#canvas-viewport-content [data-node-id][data-node-selected="true"]')];
        return selected.length === 1 ? selected[0].getAttribute('data-node-id') || '' : '';
      })()`);
      if (!createdId) await sleep(300);
    }
    check('真的新建了一个节点并选中', Boolean(createdId), String(createdId));
    const wired = createdId
      ? await waitFor(
          `['gv-a','gv-b','gv-c','gv-leaf'].every((id) =>
            document.querySelector('.fisherai-canvas-edge[data-fisherai-edge-parent-id="' + id + '"][data-fisherai-edge-child-id=${JSON.stringify(createdId)}]'))`,
          6000,
        )
      : false;
    check('新节点被组里整组 4 个节点连上了', Boolean(wired));
    await shot('group-link-new-node');
    // 点空白处把新建节点的选中态收掉（菜单已经关掉）。
    await evaluate(`(() => {
      document.getElementById('canvas-background')?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 320, clientY: 120 }));
      return true;
    })()`);
    await sleep(300);
  }

  // ---------------------------------------------------------------- 5) 提示词里打 # → 下拉 → 回车（自动清掉 #）
  const target4Point = await centerOf('[data-node-id="gv-target4"]');
  check('找得到提示词验收用的节点', Boolean(target4Point), JSON.stringify(target4Point));
  if (target4Point) {
    await clickAt(target4Point.x, target4Point.y);
    await waitFor(
      `document.querySelectorAll('#canvas-viewport-content [data-node-id][data-node-selected="true"]').length === 1`,
      4000,
    );
    // 提示词容器平时 contenteditable=false，点一下才由 React 翻成可编辑。
    const containerPoint = await evaluate(`(() => {
      const node = document.querySelector('#canvas-viewport-content [data-node-id="gv-target4"]');
      if (!node) return null;
      const container = node.querySelector('.prompt-editor-container') ?? node;
      const r = container.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(r.height / 2, 26)) };
    })()`);
    check('选中节点后 Composer 里有提示词输入区', Boolean(containerPoint), JSON.stringify(containerPoint));
    if (containerPoint) {
      await clickAt(containerPoint.x, containerPoint.y);
      await sleep(250);
      const focused = await evaluate(`(() => {
        const editor = document.querySelector('#canvas-viewport-content [data-node-id="gv-target4"] [contenteditable="true"]');
        if (!editor) return null;
        editor.focus();
        const selection = getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        return { before: editor.innerText, tag: editor.tagName };
      })()`);
      check('提示词编辑器可以聚焦（光标在文末）', Boolean(focused), JSON.stringify(focused));
      if (focused) {
        await page.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: '#',
          code: 'Digit3',
          text: '#',
          unmodifiedText: '#',
          windowsVirtualKeyCode: 51,
          nativeVirtualKeyCode: 51,
          modifiers: 8,
        });
        await page.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: '#',
          code: 'Digit3',
          windowsVirtualKeyCode: 51,
          nativeVirtualKeyCode: 51,
          modifiers: 8,
        });
        const inline = await waitFor(`document.querySelector('[data-fisherai-group-link-popover]')`, 3000);
        check('提示词里打 # 弹出组名下拉', Boolean(inline));
        const textAfterHash = await evaluate(
          `document.querySelector('#canvas-viewport-content [data-node-id="gv-target4"] [contenteditable="true"]')?.innerText ?? ''`,
        );
        check('# 照常落在提示词里（没有被吞掉）', String(textAfterHash).includes('#'), JSON.stringify(textAfterHash));
        await page.send('Input.insertText', { text: '流水' });
        const filtered = await waitFor(
          `(() => {
            const item = document.querySelector('[data-fisherai-group-link-item]');
            return Boolean(item && /流水线组/.test(item.textContent || ''));
          })()`,
          3000,
        );
        check('输入组名后列表过滤到那个组', Boolean(filtered));
        await shot('group-link-prompt-open');
        await page.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
        await page.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
        const gone = await waitFor(`!document.querySelector('[data-fisherai-group-link-popover]')`, 3000);
        check('回车后下拉收起', Boolean(gone));
        const wired = await waitFor(
          `['gv-a','gv-b','gv-c','gv-leaf'].every((id) =>
            document.querySelector('.fisherai-canvas-edge[data-fisherai-edge-parent-id="' + id + '"][data-fisherai-edge-child-id="gv-target4"]'))`,
          6000,
        );
        check('回车后整组 4 个节点接到这个节点', Boolean(wired));
        const textAfterPick = await evaluate(
          `document.querySelector('#canvas-viewport-content [data-node-id="gv-target4"] [contenteditable="true"]')?.innerText ?? ''`,
        );
        check(
          '回车后提示词里的 # 内容被自动删掉',
          !String(textAfterPick).includes('#') && !String(textAfterPick).includes('流水'),
          JSON.stringify(textAfterPick),
        );
        await shot('group-link-prompt');
      }
    }
  }

  // ---------------------------------------------------------------- 6) 单节点打组
  const singleUi = await evaluate(`(() => {
    const box = document.querySelector('[data-selection-bounding-box="true"]:not([data-fisherai-group-id])');
    if (!box) return null;
    return {
      buttons: [...box.querySelectorAll('button')].map((button) => String(button.textContent || '').trim()),
      handles: box.querySelectorAll('[data-fisherai-selection-resize-handle]').length,
    };
  })()`);
  check(
    '只选一个未打组节点：工具条只露出「打组」',
    Array.isArray(singleUi?.buttons) &&
      singleUi.buttons.length === 1 &&
      singleUi.buttons[0] === '打组' &&
      singleUi.handles === 0,
    JSON.stringify(singleUi),
  );
  const singleClick = await evaluate(`(() => {
    const box = document.querySelector('[data-selection-bounding-box="true"]:not([data-fisherai-group-id])');
    const button = [...(box?.querySelectorAll('button') ?? [])]
      .find((item) => String(item.textContent || '').trim() === '打组');
    if (!button) return false;
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return true;
  })()`);
  check('点一下单选的「打组」', singleClick === true);
  const singleGrouped = await waitFor(
    `Boolean(window.__FISHERAI_CANVAS_GROUP_LINK__?.snapshot().groups.some((group) =>
      group.nodeIds.length === 1 && group.nodeIds[0] === 'gv-target4'))`,
    4000,
  );
  check('单节点组真的建出来了', Boolean(singleGrouped));
  await sleep(500);
  check(
    '单节点组框 / 解组入口出现',
    await evaluate(`(() => {
      const box = document.querySelector('[data-selection-bounding-box="true"] [data-fisherai-group-title]');
      return Boolean(box && /解组/.test(box.parentElement?.textContent || ''));
    })()`),
  );

  // ---------------------------------------------------------------- 7) 还原
  const report = await evaluate(`(() => {
    const mode = document.querySelector('[data-fisherai-edges-toggle]')?.getAttribute('data-fisherai-edges-toggle');
    return { mode: mode ?? null, toast: document.querySelector('[data-fisherai-group-link-toast]')?.textContent ?? '' };
  })()`);
  lines.push(`  当前连线显示模式：${report?.mode}；提示条：${report?.toast || '(无)'}`);

  // 收尾：把连线显示方式还原成「全部显示」（开菜单 → 等菜单项真的挂上 → 再点）。
  await evaluate(`(() => {
    const trigger = document.querySelector('[data-fisherai-edges-toggle]');
    if (!trigger) return false;
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
    trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
    return true;
  })()`);
  const menuReady = await waitFor(`document.querySelector('[data-fisherai-edges-mode="all"]')`, 5000);
  check('顶栏菜单点得开（收尾还原用）', Boolean(menuReady));
  if (menuReady) {
    await evaluate(`(() => {
      const item = document.querySelector('[data-fisherai-edges-mode="all"]');
      item?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    })()`);
  }
  const restored = await waitFor(
    `document.querySelector('.af-canvas-mount')?.getAttribute('data-canvas-edges') === 'shown'`,
    6000,
  );
  check('收尾：连线显示方式回到「全部显示」', Boolean(restored));
  await sleep(400);
  await evaluate(`(() => {
    localStorage.removeItem('aifisher.edgesMode');
    localStorage.removeItem('aifisher.hideEdges');
    return true;
  })()`);
} catch (error) {
  check('真机验收跑完（无异常）', false, error instanceof Error ? error.message : String(error));
} finally {
  try {
    page?.close();
  } catch {
    /* 已经关了 */
  }
  try {
    chrome.kill();
  } catch {
    /* 已经退了 */
  }
  await sleep(300);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* 临时目录删不掉无所谓 */
  }
  await deleteProject();
  lines.push('  临时项目已删除');
}

console.log(lines.join('\n'));
const failed = lines.filter((line) => line.startsWith('FAIL'));
if (failed.length) console.log(failed.join('\n'));
console.log(`SUMMARY pass=${lines.length - failures} fail=${failures}`);
process.exit(failures ? 1 : 0);
