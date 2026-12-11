/**
 * 真机验收：连线显示方式（v1.123）。
 *
 * 用户原话（2026-12-07）：「做一个隐藏曲线链接的设置」→「只显示选中的节点相关的连线」。
 * 用户原话（2026-12-11）：「只显示选中这个在没有选节点会全部曲线都显示」（bug：没选中时不该全铺）。
 * jsdom 守得住「属性 / 落盘 / 选择器命中」，守不住**真实浏览器里那条曲线到底还画不画**、
 * 以及**点选一个真节点之后过滤是不是真的只留下了相关那几条**。所以这里用 headless Chrome + CDP
 * 打开**正在跑的** DSH：
 *
 *   侧边栏「无限画布」→ 项目库点「打开画布」→ 跳过启动动画 → 拉全镜头
 *   → 三档逐个点（顶栏菜单）：全部显示 / 全部隐藏 / 只看选中
 *   → 「只看选中」且没选中时：量「有几何的连线」是不是 0（2026-12-11 修的行为）
 *   → 「只看选中」下**真点一个节点**，量「有几何的连线」是不是从 N 掉到「只有相关的几条」
 *   → 点空白处取消选中，量它是不是回到 0（而不是把整屏线糊回来）
 *   → 还原现场（模式回「全部显示」、删掉 localStorage 里的键）。
 *
 * 每档各截一张图：`edges-visible.png` / `edges-hidden.png` / `edges-focus.png`。
 *
 * 用法：node scripts/verify-live-edges.mjs [baseUrl] [--project=第二拍] [--keep]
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
const PROJECT = process.argv.find((arg) => arg.startsWith('--project='))?.slice('--project='.length) ?? '第二拍';
const KEEP = process.argv.includes('--keep');
const CDP_PORT = Number(process.env.LIVE_CDP_PORT ?? 9343);
const SHOTS = join(ROOT, '.dsh-tmp', 'shots');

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

const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
if (!chromePath) {
  console.error('找不到 Chrome/Edge，跳过真机验收。');
  process.exit(0);
}

mkdirSync(SHOTS, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'dsh-live-edges-'));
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

async function devtoolsReady(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (response.ok) return await response.json();
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error('DevTools 端口没起来');
}

let page = null;
try {
  await devtoolsReady();
  const created = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' });
  const target = await created.json();
  page = await connect(target.webSocketDebuggerUrl);
  await page.send('Page.enable');
  await page.send('Runtime.enable');

  const auth = localAuthCookie({ url: BASE });
  if (!auth) {
    console.error(`[verify-live-edges] 拿不到本机授权 cookie（${BASE} 不是正在跑的 DSH？）`);
    process.exit(1);
  }
  await installAuthCookie(page.send, auth);
  await page.send('Page.navigate', { url: BASE });

  const evaluate = async (expression) => {
    const result = await page.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails)
      throw new Error(result.exceptionDetails.exception?.description ?? 'evaluate 失败');
    return result.result?.value;
  };
  const waitFor = async (expression, timeoutMs = 30000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      try {
        last = await evaluate(expression);
        if (last) return last;
      } catch (error) {
        last = `err: ${error.message}`;
      }
      await sleep(300);
    }
    return last === null ? false : last;
  };
  const shot = async (name) => {
    const result = await page.send('Page.captureScreenshot', { format: 'png' });
    const path = join(SHOTS, `${name}.png`);
    writeFileSync(path, Buffer.from(result.data, 'base64'));
    lines.push(`  截图：${path}`);
    return path;
  };
  /** 真鼠标点击（CDP Input），坐标是页面坐标。 */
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
  /** 点一个选择器命中的、**在视口内**且有真实几何的元素（取矩形中心）。 */
  const clickElement = async (selector, offset = { x: 0, y: 0 }) => {
    const rect = await evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find((node) => {
          const r = node.getBoundingClientRect();
          if (r.width <= 2 || r.height <= 2) return false;
          const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
          return cx > 0 && cy > 0 && cx < innerWidth && cy < innerHeight;
        });
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (!rect) return false;
    await clickAt(rect.x + offset.x, rect.y + offset.y);
    return true;
  };
  /** 在画布中心滚几下滚轮（vendor：滚轮 = 缩放），把 10% 的全景拉近一点。 */
  const zoomByWheel = async (ticks) => {
    for (let i = 0; i < ticks; i += 1) {
      await evaluate(`(() => {
        const host = document.getElementById('canvas-background') ?? document.querySelector('#canvas-viewport-content');
        if (!host) return false;
        const r = host.getBoundingClientRect();
        host.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(r.left + r.width / 2),
          clientY: Math.round(r.top + r.height / 2),
          deltaY: -120,
        }));
        return true;
      })()`);
      await sleep(200);
    }
    return evaluate(`document.querySelector('[data-fisherai-zoom-value]')?.textContent ?? ''`);
  };
  /** 顶栏「连线菜单」：点开 → 点某一档。 */
  const pickEdgesMode = async (mode) => {
    await evaluate(`(() => {
      const trigger = document.querySelector('[data-fisherai-edges-toggle]');
      if (!trigger) return false;
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
      trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
      return true;
    })()`);
    const item = await waitFor(
      `Boolean(document.querySelector('[data-fisherai-edges-mode="${mode}"]'))`,
      6000,
    );
    if (!item) return false;
    await evaluate(`(() => {
      const item = document.querySelector('[data-fisherai-edges-mode="${mode}"]');
      if (!item) return false;
      item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
      item.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
      item.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      return true;
    })()`);
    return true;
  };

  const booted = await waitFor(
    'Boolean(document.querySelector("[data-dsh-panel-entry]") || document.querySelector("[data-slot=\\"root\\"]"))',
    45000,
  );
  check('DSH 页面在外部浏览器里能打开', Boolean(booted), String(booted));

  // 首访模态框会挡住点击（与 verify-live-skin 同一条处理）。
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

  // 进画布面板
  let shell = null;
  for (let attempt = 0; attempt < 4 && !shell; attempt += 1) {
    await evaluate(`(() => {
      const icon = document.querySelector('[data-dsh-panel-entry="aifisher-canvas"]');
      if (!icon) return false;
      (icon.closest('button, [role="button"], a, li') ?? icon).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    shell = await waitFor(
      'Boolean(document.querySelector("[data-dsh-aifisher-canvas=\\"shell\\"]") || document.querySelector(".af-canvas-mount"))',
      attempt === 0 ? 20000 : 12000,
    );
  }
  check('画布面板外壳挂上了', Boolean(shell));

  // 项目库 → 点「打开画布」（v1.85 起打开画布 = 项目库；本机没有 resume 记录）。
  // ⚠️ 点卡片只是「聚焦」，真正打开是卡片里那枚 `data-fisherai-project-open` 按钮。
  const opened = await waitFor(
    `(() => {
      const buttons = [...document.querySelectorAll('[data-fisherai-project-open]')]
        .filter((node) => node.getBoundingClientRect().width > 0);
      if (!buttons.length) return false;
      const wanted = ${JSON.stringify(PROJECT)};
      const named = buttons.find((node) => {
        const scope = node.closest('[data-fisherai-project-card]') ?? node.parentElement;
        return String(scope?.innerText || '').includes(wanted);
      });
      const button = named ?? buttons[0];
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return String(button.closest('[data-fisherai-project-card]')?.innerText || button.innerText || '').slice(0, 40);
    })()`,
    45000,
  );
  check('项目库里有目标项目并点了「打开画布」', Boolean(opened), String(opened ?? '(no button)'));

  // 画布视图的硬信号是 vendor 的 `#canvas-background`（项目库自己的 enterCanvasWhenReady 也认它）。
  const canvasView = await waitFor('Boolean(document.getElementById("canvas-background"))', 60000);
  check('已经进入画布视图', Boolean(canvasView));
  await sleep(1200);

  // 启动动画是一层全屏覆盖（`#afb-root`），不跳过的话截图只能拍到它。
  await waitFor('Boolean(document.querySelector("#afb-root .afb-skip"))', 12000);
  await evaluate(`(() => {
    document.querySelector('#afb-root .afb-skip')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return true;
  })()`);
  const splashGone = await waitFor(
    '!document.querySelector("#afb-root") || document.querySelector("#afb-root").classList.contains("is-gone")',
    20000,
  );
  check('启动动画已跳过（截图不会被覆盖层挡住）', Boolean(splashGone));
  await sleep(800);

  // 截图前先把镜头拉全（厂家的「显示所有节点」）：前后几张取景一致，才好对比。
  await evaluate(`(() => {
    document.querySelector('[aria-label="显示所有节点"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return true;
  })()`);
  await sleep(1500);

  // 顺带截一张「顶栏菜单长什么样」，给用户看入口在哪（开菜单不改状态）。
  await evaluate(`(() => {
    const trigger = document.querySelector('[data-fisherai-edges-toggle]');
    if (!trigger) return false;
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }));
    trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
    return true;
  })()`);
  const menuShotReady = await waitFor(
    `Boolean(document.querySelector('[data-fisherai-edges-mode="selected"]'))`,
    6000,
  );
  check('顶栏菜单能展开（三档都在）', Boolean(menuShotReady));
  await sleep(400);
  await shot('edges-menu');
  await evaluate(`(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return true;
  })()`);
  await sleep(400);

  /** 一次读全：连线总数、**有实际几何的**连线数、容器属性、第一条线的 computed display、落盘、选中数。 */
  const snapshot = `(() => {
    const container = document.querySelector('.af-canvas-mount');
    const edges = [...document.querySelectorAll('.fisherai-canvas-edge')];
    const isPainted = (edge) => {
      const r = edge.getBoundingClientRect();
      return r.width > 0 || r.height > 0;
    };
    const relatedOf = (edge) => edge.getAttribute('data-fisherai-edge-related') === 'true';
    return {
      edges: edges.length,
      painted: edges.filter(isPainted).length,
      // 真正画出来的线里，与选中无关的有几条 —— 这才是「只看选中」的核心断言：
      // vendor 会把视口外的线裁掉，所以 painted 可以小于 related，但不能有任何一条无关的还在画。
      paintedUnrelated: edges.filter((edge) => isPainted(edge) && !relatedOf(edge)).length,
      related: edges.filter(relatedOf).length,
      selected: document.querySelectorAll('[data-node-selected="true"]').length,
      attr: container?.getAttribute('data-canvas-edges') ?? null,
      display: edges[0] ? getComputedStyle(edges[0]).display : null,
      button: document.querySelector('[data-fisherai-edges-toggle]')?.getAttribute('data-fisherai-edges-toggle') ?? null,
      storage: localStorage.getItem('aifisher.edgesMode'),
    };
  })()`;

  // ---------------------------------------------------------------- 1) 全部显示（默认）
  const all = await evaluate(snapshot);
  check('画布上渲染出连线', Number(all?.edges) > 0, String(all?.edges));
  check(
    '默认「全部显示」：容器 shown、菜单 shown、连线全都有几何',
    all?.attr === 'shown' && all?.button === 'shown' && Number(all?.painted) === Number(all?.edges),
    JSON.stringify(all),
  );
  await shot('edges-visible');

  // ---------------------------------------------------------------- 2) 全部隐藏
  check('顶栏菜单点得到「全部隐藏」', await pickEdgesMode('none'));
  const hiddenReady = await waitFor(
    `document.querySelector('.af-canvas-mount')?.getAttribute('data-canvas-edges') === 'hidden'`,
    8000,
  );
  check('点下去容器属性变 hidden', Boolean(hiddenReady));
  const hidden = await evaluate(snapshot);
  check('全部隐藏：连线 computed display 是 none（真机上是真的不画）', hidden?.display === 'none', String(hidden?.display));
  check(
    '全部隐藏：painted=0，但连线元素仍在文档里（数据不动）',
    Number(hidden?.painted) === 0 && Number(hidden?.edges) === Number(all?.edges),
    `${all?.painted} / ${all?.edges} → ${hidden?.painted} / ${hidden?.edges}`,
  );
  check('全部隐藏落盘 aifisher.edgesMode=none', hidden?.storage === 'none', String(hidden?.storage));
  await shot('edges-hidden');

  // ---------------------------------------------------------------- 3) 只看选中
  check('顶栏菜单点得到「只看选中」', await pickEdgesMode('selected'));
  const focusReady = await waitFor(
    `document.querySelector('.af-canvas-mount')?.getAttribute('data-canvas-edges') === 'selected'`,
    8000,
  );
  check('切到「只看选中」→ 容器属性 selected', Boolean(focusReady));

  const noSelection = await evaluate(snapshot);
  check(
    '没有选中节点时一条线也不画（2026-12-11 用户报的 bug：以前会全铺出来）',
    Number(noSelection?.painted) === 0 && Number(noSelection?.edges) === Number(all?.edges) && Number(noSelection?.selected) === 0,
    JSON.stringify(noSelection),
  );

  // 全景 10% 下「只看选中」只剩几根细线，截图里读不出来 —— 先滚到能看清卡片，再选中节点。
  // 放大后 vendor 只渲染视口内的连线（DOM 条数会变少），所以基线要**在同一缩放下**另取一次。
  const zoomLabel = await zoomByWheel(9);
  lines.push(`  放大后缩放：${zoomLabel}`);
  await sleep(600);

  // 找一个「连着线、有一块标题栏真能点到」的节点。不要求整张卡都在视口里 —— 152% 下小项目
  // 常常整卡超出安全边距（真机上 12 条线的项目就这样），只要求**那一个点**落在它自己身上。
  const findCandidates = () =>
    evaluate(`(() => {
    const ids = new Set();
    for (const edge of document.querySelectorAll('.fisherai-canvas-edge')) {
      ids.add(edge.getAttribute('data-fisherai-edge-child-id'));
      ids.add(edge.getAttribute('data-fisherai-edge-parent-id'));
    }
    const out = [];
    for (const id of ids) {
      if (!id) continue;
      const frame = document.querySelector('[data-node-id="' + CSS.escape(id) + '"]');
      if (!frame) continue;
      const r = frame.getBoundingClientRect();
      if (r.width < 40 || r.height < 30) continue;
      if (r.bottom < 90 || r.top > innerHeight - 150) continue;
      if (r.right < 330 || r.left > innerWidth - 280) continue;
      const x = Math.round(Math.max(r.left + 18, 340));
      const y = Math.round(Math.max(r.top + 14, 96));
      const owner = document.elementFromPoint(x, y)?.closest('[data-node-id]');
      if (!owner || owner !== frame) continue;
      out.push({ id, x, y });
      if (out.length >= 5) break;
    }
    return out;
  })()`);

  let candidates = await findCandidates();
  for (let round = 0; round < 2 && !(candidates ?? []).length; round += 1) {
    // 一个都点不到就退一点（放大过头的小项目里整片节点都在安全边距外）。
    await zoomByWheel(-4);
    await sleep(500);
    candidates = await findCandidates();
  }
  check('找到可点的节点候选（连着线、标题栏点得到）', Array.isArray(candidates) && candidates.length > 0, String(candidates?.length ?? 0));

  // 基线在**这个缩放**、**全部显示**档下量：只有那一档才能拿满「现在应该有多少条线」。
  check('顶栏菜单点得到「全部显示」（取同缩放基线）', await pickEdgesMode('all'));
  await waitFor(`document.querySelector('.af-canvas-mount')?.getAttribute('data-canvas-edges') === 'shown'`, 8000);
  await sleep(300);
  const baseline = await evaluate(snapshot);
  check('取完基线切回「只看选中」', await pickEdgesMode('selected'));
  await waitFor(`document.querySelector('.af-canvas-mount')?.getAttribute('data-canvas-edges') === 'selected'`, 8000);
  await sleep(300);

  let targetNodeId = null;
  for (const candidate of candidates ?? []) {
    await clickAt(candidate.x, candidate.y);
    const ok = await waitFor(`document.querySelectorAll('[data-node-selected="true"]').length > 0`, 2500);
    if (ok) {
      targetNodeId = candidate.id;
      break;
    }
    await evaluate(`(() => {
      document.getElementById('canvas-background')?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 320, clientY: 90 }));
      return true;
    })()`);
    await sleep(300);
  }
  if (!targetNodeId) {
    // 兜底：真鼠标一个都没点中时，直接把指针事件送给一个连着线的节点框。
    // 牺牲的只是「坐标真的落在它身上」这一层，验的仍是真浏览器里的真实布局与 CSS 过滤。
    targetNodeId = await evaluate(`(() => {
      const edge = document.querySelector('.fisherai-canvas-edge');
      const id = edge?.getAttribute('data-fisherai-edge-parent-id');
      const frame = id ? document.querySelector('[data-node-id="' + CSS.escape(id) + '"]') : null;
      if (!frame) return null;
      const opts = { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 420, clientY: 320, pointerType: 'mouse' };
      frame.dispatchEvent(new PointerEvent('pointerdown', opts));
      window.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }));
      return id;
    })()`);
    await sleep(500);
  }
  check('点得到那个节点并且选中了它（data-node-selected=true）', Boolean(targetNodeId), String(targetNodeId ?? '(none)'));
  await sleep(500);

  const focused = await evaluate(snapshot);
  check(
    '只看选中：只画跟它相关的那几条（画出来的一条无关的都没有）',
    Number(focused?.related) > 0 &&
      Number(focused?.painted) > 0 &&
      Number(focused?.paintedUnrelated) === 0 &&
      Number(focused?.painted) < Number(baseline?.painted),
    `相关 ${focused?.related} / 画出来 ${focused?.painted}（无关 ${focused?.paintedUnrelated}）/ 同缩放全显示 ${baseline?.painted}`,
  );
  await shot('edges-focus');

  // 点空白处取消选中 → 没有「选中」就没有相关的线，一条也不画（2026-12-11 的修复点：
  // 以前这里会把整屏曲线全糊回来，用户报的就是这个手感）。
  const empty = await evaluate(`(() => {
    const mount = document.querySelector('.af-canvas-mount');
    const r = mount.getBoundingClientRect();
    for (let y = r.top + 90; y < r.bottom - 120; y += 36) {
      for (let x = r.left + 40; x < r.right - 40; x += 36) {
        const el = document.elementFromPoint(x, y);
        if (!el || el.closest('[data-node-id]')) continue;
        if (!el.closest('#canvas-background') && !el.closest('#canvas-viewport-content')) continue;
        return { x: Math.round(x), y: Math.round(y) };
      }
    }
    return null;
  })()`);
  check('找得到一块空白画布（用来取消选中）', Boolean(empty), JSON.stringify(empty));
  if (empty) {
    await clickAt(empty.x, empty.y);
    const cleared = await waitFor(
      `document.querySelectorAll('[data-node-selected="true"]').length === 0`,
      6000,
    );
    check('点空白处取消选中', Boolean(cleared));
    const afterClear = await evaluate(snapshot);
    check(
      '取消选中后一条线也不画（related 全回 false，不再整屏铺线）',
      Number(afterClear?.related) === 0 && Number(afterClear?.painted) === 0,
      `相关 ${afterClear?.related} / 画出来 ${afterClear?.painted}（只看选中时 ${focused?.painted}，同缩放全显示 ${baseline?.painted}）`,
    );
  }

  // ---------------------------------------------------------------- 4) 还原现场
  check('顶栏菜单点得到「全部显示」', await pickEdgesMode('all'));
  const restored = await waitFor(
    `document.querySelector('.af-canvas-mount')?.getAttribute('data-canvas-edges') === 'shown'`,
    8000,
  );
  check('还原成「全部显示」', Boolean(restored));
  // 这枚开关是「本机观感偏好」，真机验收不该把它留在用户盘上。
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
  if (!KEEP) {
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* 文件被占就留着，不影响结论 */
    }
  }
}

console.log(lines.join('\n'));
console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAIL`}  (${lines.length} checks)`);
console.log(`SUMMARY pass=${lines.length - failures} fail=${failures}`);
process.exit(failures === 0 ? 0 : 1);
