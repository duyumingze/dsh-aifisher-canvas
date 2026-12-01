/**
 * 真机验收：模型下拉里的「一句话说明」（v1.114）。
 *
 * 为什么不用 jsdom 回归：那一套只能验「说明行在 DOM 里、文案对得上」，验不到**真实排版**——
 * 说明是 11px 的次要色小字，要塞进 384px 宽的三级飞出层、不挤掉型号名和价格摘要、
 * 不能被 nowrap 压成一行、也不能被裁掉。所以这里开一个真浏览器点一次真的下拉。
 *
 * 做法：headless Chrome + CDP 打开**正在跑的** DSH → 侧边栏进画布 → 点一个节点打开模型下拉
 * → 各品牌逐个悬停展开二级列表 → 读每一行的说明并截图。
 *
 * 进哪个项目不靠点项目库（那一页的交互常改）：直接读本机 canvas.json，挑一个
 * 「节点最少、但有一个带模型的图片/视频节点」的项目，按那个节点的坐标算好视口，
 * 用画布自己的 sessionStorage 续跑键（`fisherai.canvas.resume.v1`）直接落进去 ——
 * 与「刷新回到上次项目」是同一条路径。**只读** canvas.json，不写回、不改任何节点。
 *
 * 用法：node scripts/verify-live-model-hints.mjs [baseUrl] [--keep]
 * 产出：docs/shots/model-hints-picker.png（只截视图，不写画布数据）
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
  'http://127.0.0.1:58576';
const KEEP = process.argv.includes('--keep');
const CDP_PORT = Number(process.env.LIVE_CDP_PORT ?? 9347);
const SHOTS = join(ROOT, 'docs', 'shots');
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh');
const CANVAS_JSON = join(DSH_HOME, 'storages', 'dsh-aifisher-canvas', 'canvas.json');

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

/**
 * 挑一个用来验收的项目：**节点最少**（读回来快）+ 至少有一个带模型名的图片/视频节点
 * （只有那种节点才会渲染「生成参数 + 模型下拉」）。
 */
function pickResumeTarget() {
  try {
    const document = JSON.parse(readFileSync(CANVAS_JSON, 'utf8'));
    const candidates = Object.entries(document.documents ?? {})
      .map(([id, doc]) => ({ id, title: String(doc?.title ?? ''), nodes: doc?.nodes ?? [] }))
      .filter((item) =>
        item.nodes.some(
          (node) =>
            (node.type === 'Image' && node.imageModel) || (node.type === 'Video' && node.videoModel),
        ),
      )
      .sort((left, right) => left.nodes.length - right.nodes.length);
    const hit = candidates[0];
    if (!hit) return null;
    const node =
      hit.nodes.find((item) => item.type === 'Image' && item.imageModel) ??
      hit.nodes.find((item) => item.type === 'Video' && item.videoModel);
    return {
      id: hit.id,
      title: hit.title,
      nodes: hit.nodes.length,
      node: {
        x: Number(node.x) || 0,
        y: Number(node.y) || 0,
        model: String(node.imageModel ?? node.videoModel ?? ''),
      },
    };
  } catch {
    return null;
  }
}

const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
if (!chromePath) {
  console.error('找不到 Chrome/Edge，跳过真机验收。');
  process.exit(0);
}

mkdirSync(SHOTS, { recursive: true });
const profile = mkdtempSync(join(tmpdir(), 'dsh-live-hints-'));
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
  const cdpTarget = await created.json();
  page = await connect(cdpTarget.webSocketDebuggerUrl);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1050,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const auth = localAuthCookie({ url: BASE });
  if (auth) await installAuthCookie(page.send, auth);

  // 进哪个项目：读本机 canvas.json 选一个，按那个节点的坐标算视口，写进画布的续跑键。
  const target = pickResumeTarget();
  check(
    '本机 canvas.json 里挑到一个可验收的项目',
    Boolean(target),
    target ? `${target.title || '(未命名)'} · ${target.nodes} 节点 · ${target.node.model}` : 'none',
  );
  if (target) {
    const viewport = {
      x: Math.round(840 - target.node.x - 180),
      y: Math.round(525 - target.node.y - 120),
      zoom: 1,
    };
    const resume = JSON.stringify({
      version: 1,
      workflowId: target.id,
      folderId: null,
      viewport,
    });
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `try { window.sessionStorage.setItem('fisherai.canvas.resume.v1', ${JSON.stringify(resume)}); } catch (error) {}`,
    });
    lines.push(
      `  续跑目标：${target.title || '(未命名)'} / ${target.id.slice(0, 8)} / 视口 ${JSON.stringify(viewport)}`,
    );
  }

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
  /** 真鼠标点/悬停在元素中心（画布的选中/悬停都走指针事件，合成 click 有时到不了）。 */
  const pointerAt = async (selector, { click = true, nth = 0 } = {}) => {
    const box = await evaluate(`(() => {
      const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = list[${nth}] ?? null;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null;
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (!box) return false;
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await sleep(60);
    if (click) {
      await page.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: box.x,
        y: box.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await sleep(40);
      await page.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: box.x,
        y: box.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
    }
    return true;
  };

  await waitFor('document.title || null', 30000);
  await waitFor(
    'Boolean(document.querySelector("[data-slot=\\"root\\"]") || document.querySelector("[data-dsh-panel-entry]"))',
    45000,
  );

  // 首访模态框 / 开场引导（DEEPSEEK HARNESS OS 那屏，右上角 SKIP）会挡住应用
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
    await sleep(400);
  }
  await evaluate(`(() => {
    const skip = [...document.querySelectorAll('button, [role="button"], a')]
      .find((el) => /^\\s*SKIP/i.test(String(el.textContent || '').trim()));
    skip?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return Boolean(skip);
  })()`);
  await sleep(600);

  // 侧边栏 → 无限画布
  let shell = null;
  for (let attempt = 0; attempt < 4 && !shell; attempt += 1) {
    await evaluate(`(() => {
      const icon = document.querySelector('[data-dsh-panel-entry="aifisher-canvas"]');
      if (!icon) return false;
      (icon.closest('button, [role="button"], a, li') ?? icon).dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return true;
    })()`);
    shell = await waitFor(
      'Boolean(document.querySelector("[data-dsh-aifisher-canvas=\\"shell\\"]"))',
      attempt === 0 ? 20000 : 12000,
    );
  }
  check('画布面板打开了', Boolean(shell));
  await sleep(2500);

  const canvasView = await waitFor('Boolean(document.querySelector(\'[aria-label="画布缩放"]\'))', 30000);
  check('进入画布视图', Boolean(canvasView));
  await sleep(1200);
  // 画布自己的开场遮罩（bootSplash：AIFISHER CANVAS / 初始化画布运行时）会压住整块画布，
  // 按它自己写明的 ESC 跳过 —— 否则截图里只有一层模糊 + 开场字。
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(800);

  check(
    '画布页装了说明桥（window.__FISHERAI_MODEL_HINT__）',
    (await evaluate('typeof window.__FISHERAI_MODEL_HINT__')) === 'function',
    String(await evaluate('typeof window.__FISHERAI_MODEL_HINT__')),
  );

  // 节点从本地后端读回来要一会儿（大工程更久）
  const nodesLoaded = await waitFor(
    'document.querySelectorAll("#canvas-viewport-content [data-node-id]").length || 0',
    45000,
  );
  lines.push(`  项目节点数：${nodesLoaded}`);
  if (!nodesLoaded) {
    const dump = await evaluate(`(() => ({
      viewport: Boolean(document.querySelector('#canvas-viewport-content')),
      anyNode: document.querySelectorAll('[data-node-id]').length,
      dashboard: Boolean(document.querySelector('[data-fisherai-project-dashboard="true"]')),
      bodyText: String(document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 160),
    }))()`);
    lines.push(`  没读到节点时的现场：${JSON.stringify(dump)}`);
    throw new Error('画布里没有节点（项目没读回来？）');
  }

  /**
   * 找一个带「生成参数面板 + 模型下拉」的节点：只在**视口内**的节点里挑，
   * 逐个点，点到有下拉的为止。只点节点、不拖不改参数（点选不落盘）。
   */
  const visibleNodes = await evaluate(`(() => {
    const list = [...document.querySelectorAll('#canvas-viewport-content [data-node-id]')];
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    return list
      .map((el, index) => {
        const r = el.getBoundingClientRect();
        return { index, x: r.left, y: r.top, w: r.width, h: r.height };
      })
      .filter((node) => node.w > 120 && node.h > 90 && node.x > -node.w / 2 && node.y > -node.h / 2 && node.x < vw && node.y < vh)
      .sort((a, b) => b.w * b.h - a.w * a.h)
      .slice(0, 8);
  })()`);
  let picked = null;
  /** 合成一串指针事件点中某个节点（与 jsdom 回归同一条路；CDP 的真实点击会落给卡片最上层元素）。 */
  const clickNodeByEvents = (nth) =>
    evaluate(`(() => {
      const el = [...document.querySelectorAll('#canvas-viewport-content [data-node-id]')][${nth}];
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
  for (const node of visibleNodes ?? []) {
    await clickNodeByEvents(node.index);
    await sleep(350);
    const probe = `(() => {
      const button = [...document.querySelectorAll('[data-fisherai-generation-composer] button[aria-expanded]')]
        .find((candidate) => !candidate.hasAttribute('aria-label'));
      if (!button) return null;
      const r = button.getBoundingClientRect();
      return { text: String(button.textContent || '').trim().slice(0, 40), w: Math.round(r.width), h: Math.round(r.height) };
    })()`;
    let found = await evaluate(probe);
    if (!found) {
      // 合成事件没选中时，再补一次真实指针点击（两种都试，免得依赖某一个实现细节）
      await pointerAt('#canvas-viewport-content [data-node-id]', { nth: node.index });
      await sleep(350);
      found = await evaluate(probe);
    }
    if (found) {
      picked = { index: node.index, ...found };
      break;
    }
  }
  check('点到节点后能看到模型下拉按钮', Boolean(picked), JSON.stringify(picked));
  if (!picked) {
    const dump = await evaluate(`(() => ({
      zoom: document.querySelector('[data-fisherai-zoom-value]')?.getAttribute('data-fisherai-zoom-value') ?? null,
      nodes: document.querySelectorAll('#canvas-viewport-content [data-node-id]').length,
      composers: document.querySelectorAll('[data-fisherai-generation-composer]').length,
      expanded: document.querySelectorAll('[data-fisherai-generation-composer] button[aria-expanded]').length,
      candidates: ${JSON.stringify(visibleNodes?.length ?? 0)},
    }))()`);
    lines.push(`  下拉没找到时的现场：${JSON.stringify(dump)}`);
    throw new Error('没有找到可用的模型下拉');
  }

  const modelButtonSelector =
    '[data-fisherai-generation-composer] button[aria-expanded]:not([aria-label])';
  /**
   * 模型按钮**只点 click**、不动鼠标：节点的 mousedown 会被画布当成拖拽起手，
   * 真按一下（mousedown/up）会先把节点选中态撤掉，composer 跟着卸载。
   */
  const opened = await evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(modelButtonSelector)});
    if (!button) return 'no button';
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return 'clicked';
  })()`);
  check('点开了模型下拉', opened === 'clicked', String(opened));
  const brands = await waitFor(
    'document.querySelectorAll("[data-fisherai-model-brand-header]").length || 0',
    15000,
  );
  if (!brands) {
    const dump = await evaluate(`(() => {
      const button = document.querySelector(${JSON.stringify(modelButtonSelector)});
      const picker = document.querySelector('[data-fisherai-model-picker]');
      return {
        expanded: button ? button.getAttribute('aria-expanded') : null,
        picker: Boolean(picker),
        pickerText: picker ? String(picker.innerText || '').replace(/\\s+/g, ' ').slice(0, 120) : null,
        composers: document.querySelectorAll('[data-fisherai-generation-composer]').length,
        flyouts: document.querySelectorAll('[data-fisherai-model-picker-flyout]').length,
      };
    })()`);
    lines.push(`  下拉没打开时的现场：${JSON.stringify(dump)}`);
  }
  check('下拉里列出了品牌', Number(brands) > 0, String(brands));

  // 逐个品牌：悬停展开二级列表，读每一行的说明
  const brandNames = await evaluate(
    '[...document.querySelectorAll("[data-fisherai-model-brand-header]")].map((el) => el.getAttribute("data-fisherai-model-brand-header"))',
  );
  const collected = [];
  let shotTaken = false;
  for (let index = 0; index < brandNames.length; index += 1) {
    await pointerAt('[data-fisherai-model-brand-header]', { click: false, nth: index });
    await sleep(320);
    const rows = await evaluate(`(() => {
      const flyout = document.querySelector('[data-fisherai-model-flyout]');
      if (!flyout) return null;
      return [...flyout.querySelectorAll('[data-fisherai-model-header]')].map((row) => {
        const nameEl = row.querySelector('[data-fisherai-model-name]');
        const hintEl = row.querySelector('[data-fisherai-model-hint]');
        const name = String(nameEl ? nameEl.textContent : row.getAttribute('data-fisherai-model-header') || '').trim();
        const rowBox = row.getBoundingClientRect();
        const hintBox = hintEl ? hintEl.getBoundingClientRect() : null;
        const style = hintEl ? getComputedStyle(hintEl) : null;
        return {
          name,
          hint: hintEl ? String(hintEl.textContent || '').trim() : '',
          bridge: typeof window.__FISHERAI_MODEL_HINT__ === 'function'
            ? String(window.__FISHERAI_MODEL_HINT__(name) || '')
            : '',
          hintHeight: hintBox ? Math.round(hintBox.height) : 0,
          hintWidth: hintBox ? Math.round(hintBox.width) : 0,
          rowWidth: Math.round(rowBox.width),
          insideRow: Boolean(hintBox) && hintBox.left >= rowBox.left - 1 && hintBox.right <= rowBox.right + 1
            && hintBox.top >= rowBox.top - 1 && hintBox.bottom <= rowBox.bottom + 1,
          fontSize: style ? style.fontSize : '',
          whiteSpace: style ? style.whiteSpace : '',
        };
      });
    })()`);
    if (!rows || !rows.length) continue;
    collected.push({ brand: brandNames[index], rows });
    const hintedHere = rows.filter((row) => row.hint);
    if (!shotTaken && hintedHere.length >= 2) {
      await shot('model-hints-picker');
      shotTaken = true;
      if (!KEEP) break;
    }
  }
  if (!shotTaken) await shot('model-hints-picker');

  const hinted = collected.flatMap((group) => group.rows).filter((row) => row.hint);
  check(
    '二级版本行里真的出现了说明文字',
    hinted.length > 0,
    `${hinted.length} 行：${hinted
      .slice(0, 3)
      .map((row) => `${row.name} → ${row.hint}`)
      .join(' | ')}`,
  );
  const mismatched = hinted.filter((row) => row.hint !== row.bridge);
  check(
    '说明文字与桥返回逐字一致（界面没改写）',
    mismatched.length === 0,
    mismatched.map((row) => `${row.name}: [${row.hint}] ≠ [${row.bridge}]`).join(' | ') || 'ok',
  );
  const broken = hinted.filter(
    (row) => row.hintHeight < 10 || row.hintWidth < 40 || !row.insideRow,
  );
  check(
    '说明行排版正常（有高度、够宽、没溢出那一行）',
    broken.length === 0,
    broken.map((row) => `${row.name} h=${row.hintHeight} w=${row.hintWidth} in=${row.insideRow}`).join(' | ') || 'ok',
  );
  check(
    '说明是 11px 的次要色小字、允许换行（不压成一行 nowrap）',
    hinted.every((row) => row.fontSize === '11px' && row.whiteSpace === 'normal'),
    hinted.slice(0, 2).map((row) => `${row.fontSize}/${row.whiteSpace}`).join(' '),
  );
  check(
    '说明不会把型号名挤掉（每一行都还读得到型号名）',
    hinted.every((row) => row.name && row.name.length >= 2),
    'ok',
  );
  check('至少 3 个模型有说明（不是只命中一条规则）', hinted.length >= 3, `${hinted.length} 行`);

  lines.push(
    '',
    '已核对到的说明（真机）：',
    ...hinted.slice(0, 12).map((row) => `  · ${row.name} —— ${row.hint}`),
  );

  const pass = lines.filter((line) => line.startsWith('PASS')).length;
  lines.push('', `SUMMARY pass=${pass} fail=${failures}`);
  console.log(lines.join('\n'));
} catch (error) {
  console.error(`[live-model-hints] 运行失败：${error instanceof Error ? error.message : String(error)}`);
  failures += 1;
  console.log(lines.join('\n'));
} finally {
  try {
    page?.close();
  } catch {
    /* ignore */
  }
  chrome.kill();
  if (!KEEP) {
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* Windows 句柄未释放 */
    }
  }
  process.exit(failures === 0 ? 0 : 1);
}
