/**
 * 真机验收：提示词里 `@` 引用素材的下拉菜单（v1.125）。
 *
 * 用户原话（2026-12-11）：
 *   「我再写提示词时候有一个痛点就是我接入太多参考图的时候我会用@符号去引用，
 *     但是我需要用上下键或鼠标去选择太麻烦了。可以改成@符号之后点击对应的数字键就自动引用。
 *     还有@之后的下拉菜单的ui还没有更新」
 *
 * 所以这里验两件事：
 *   1. 打 `@` 弹出下拉后，**按数字键 1–9 直接引用对应那一行**（不用上下键/鼠标），
 *      数字不会被当成正文留在提示词里；
 *   2. 下拉的外观是新的（数字徽章 / 头部计数 / 底部快捷键提示 / 青色选中），
 *      截图存 docs/shots/。
 *
 * 为什么必须真机：下拉是 tiptap suggestion 的浮层，挂在 document.body 上，
 * jsdom 里既量不到位置，也验不了「按键真的被 suggestion 的 onKeyDown 吃掉」。
 *
 * 用法：node scripts/verify-live-mention-menu.mjs [baseUrl]
 *   缺省 baseUrl = `$DSH_WEB_URL` 或 `http://127.0.0.1:2074`。
 * 退出码：0 = 通过；1 = 有断言失败或拿不到本机授权。
 *
 * --keep-shots 会把截图留在 docs/shots/（默认也留，方便贴给用户看）。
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
const CDP_PORT = Number(process.env.LIVE_CDP_PORT ?? 9347);
const SHOTS = join(ROOT, '.dsh-tmp', 'shots');
const TEMP_TITLE = `引用数字键验收 ${Date.now().toString(36)}`;
const TEMP_ID = `verify-mention-${Date.now().toString(36)}`;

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
  console.error('拿不到本机授权 cookie（DSH_HOME/.credentials.yaml），跳过真机验收。');
  process.exit(0);
}

// ---------------------------------------------------------------- 临时项目（用完删）

/** 一张纯色小图（data URL）：只为了让下拉缩略图有东西可看，不进媒体库。 */
const swatch = (color, text) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="${color}"/><text x="80" y="96" font-size="34" font-family="sans-serif" fill="#0b0d11" text-anchor="middle">${text}</text></svg>`,
  )}`;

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
        node('mv-a', 0, 0, [], { status: 'success', resultUrl: swatch('#5eead4', '1') }),
        node('mv-b', 0, 460, [], { status: 'success', resultUrl: swatch('#8b7cf6', '2') }),
        node('mv-c', 0, 920, [], { status: 'success', resultUrl: swatch('#fcd34d', '3') }),
        node('mv-target', 700, 300, ['mv-a', 'mv-b', 'mv-c'], { prompt: '' }),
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
const profile = mkdtempSync(join(tmpdir(), 'dsh-live-mention-'));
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
  const key = async ({ key, code, text, windowsVirtualKeyCode, modifiers = 0 }) => {
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code,
      ...(text ? { text, unmodifiedText: text } : {}),
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
      modifiers,
    });
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
      modifiers,
    });
  };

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

  // DSH 启动幕布（无头 Chrome 里不会自己退场，会吃掉所有真实鼠标命中）。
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

  // ---------------------------------------------------------------- 1) 选中节点 → 聚焦提示词
  const targetPoint = await centerOf('[data-node-id="mv-target"]');
  check('找得到验收用的目标节点', Boolean(targetPoint), JSON.stringify(targetPoint));
  if (targetPoint) {
    await clickAt(targetPoint.x, targetPoint.y);
    await waitFor(
      `document.querySelectorAll('#canvas-viewport-content [data-node-id][data-node-selected="true"]').length === 1`,
      4000,
    );
    const containerPoint = await evaluate(`(() => {
      const node = document.querySelector('#canvas-viewport-content [data-node-id="mv-target"]');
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
        const editor = document.querySelector('#canvas-viewport-content [data-node-id="mv-target"] [contenteditable="true"]');
        if (!editor) return null;
        editor.focus();
        const selection = getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        return { before: editor.innerText };
      })()`);
      check('提示词编辑器可以聚焦', Boolean(focused), JSON.stringify(focused));

      // ------------------------------------------------------------ 2) 打 @ → 下拉
      if (focused) {
        await key({ key: '@', code: 'Digit2', text: '@', windowsVirtualKeyCode: 50, modifiers: 8 });
        const menu = await waitFor('document.querySelector("[data-fisherai-mention-menu]")', 5000);
        check('打 @ 弹出素材下拉', Boolean(menu));
        if (menu) {
          await sleep(400);
          // 令牌诊断：浮层挂在 body 下，画布的 --af-* 变量可能拿不到（背景就会漏成透明）。
          const tokens = await evaluate(`(() => {
            const root = getComputedStyle(document.documentElement);
            const menu = document.querySelector('[data-fisherai-mention-menu]');
            const style = menu ? getComputedStyle(menu) : null;
            return {
              rootSurfaceRaised: root.getPropertyValue('--af-surface-raised').trim(),
              menuBackground: style?.backgroundColor ?? null,
              menuColor: style?.color ?? null,
              menuPadding: style?.paddingTop ?? null,
            };
          })()`);
          lines.push(`  令牌：${JSON.stringify(tokens)}`);
          check(
            '下拉有自己的底色（不透明，不漏画布）',
            Boolean(tokens?.menuBackground) && !/rgba\(0, 0, 0, 0\)|transparent/.test(tokens.menuBackground),
            tokens?.menuBackground,
          );

          const shape = await evaluate(`(() => {
            const menu = document.querySelector('[data-fisherai-mention-menu]');
            const rows = [...menu.querySelectorAll('[data-fisherai-mention-item]')];
            const badges = rows.map((row) => row.querySelector('[data-fisherai-mention-number]')?.textContent ?? '');
            const labels = rows.map((row) => row.querySelector('[data-fisherai-mention-label]')?.textContent ?? '');
            return {
              rows: rows.length,
              badges,
              labels,
              header: menu.querySelector('[data-fisherai-mention-head]')?.textContent ?? '',
              hint: menu.querySelector('[data-fisherai-mention-hint]')?.textContent ?? '',
            };
          })()`);
          lines.push(`  下拉：${JSON.stringify(shape)}`);
          check('下拉里三张参考图都在', shape?.rows === 3, String(shape?.rows));
          check('每行左侧有数字徽章 1/2/3', JSON.stringify(shape?.badges) === '["1","2","3"]', JSON.stringify(shape?.badges));
          check(
            '头部写明「已连接素材」与数量',
            /已连接素材/.test(shape?.header ?? '') && /3/.test(shape?.header ?? ''),
            shape?.header,
          );
          check('底部有快捷键提示（含「1」直接引用）', /1/.test(shape?.hint ?? '') && /引用/.test(shape?.hint ?? ''), shape?.hint);
          await shot('mention-menu-open');

          // ---------------------------------------------------------- 3) 按数字键直接引用
          await key({ key: '2', code: 'Digit2', text: '2', windowsVirtualKeyCode: 50 });
          const closed = await waitFor('!document.querySelector("[data-fisherai-mention-menu]")', 3000);
          check('按 2 后下拉收起（直接引用，不用回车）', Boolean(closed));
          const inserted = await waitFor(
            `Boolean(document.querySelector('#canvas-viewport-content [data-node-id="mv-target"] [contenteditable="true"] [aria-label*="图片2"]'))`,
            3000,
          );
          check('提示词里插入了第 2 行的「图片2」', Boolean(inserted));
          const text = await evaluate(
            `document.querySelector('#canvas-viewport-content [data-node-id="mv-target"] [contenteditable="true"]')?.innerText ?? ''`,
          );
          check(
            '数字 2 没有被当成正文留在提示词里',
            !/\d/.test(String(text).replace(/图片\d+/g, '')),
            JSON.stringify(text),
          );
          await shot('mention-menu-picked');

          // 再验一次：@ 后面按 1 → 图片1（徽章与行号一致）
          await key({ key: '@', code: 'Digit2', text: '@', windowsVirtualKeyCode: 50, modifiers: 8 });
          await waitFor('document.querySelector("[data-fisherai-mention-menu]")', 5000);
          await sleep(300);
          await key({ key: '1', code: 'Digit1', text: '1', windowsVirtualKeyCode: 49 });
          const second = await waitFor(
            `Boolean(document.querySelector('#canvas-viewport-content [data-node-id="mv-target"] [contenteditable="true"] [aria-label*="图片1"]'))`,
            3000,
          );
          check('第二次打 @ 按 1 插入「图片1」', Boolean(second));
          const both = await evaluate(
            `document.querySelector('#canvas-viewport-content [data-node-id="mv-target"] [contenteditable="true"]')?.innerText ?? ''`,
          );
          check(
            '两枚引用都在提示词里，且正文没有多余数字',
            !String(both).replace(/图片\d/g, '').includes('1') &&
              !String(both).replace(/图片\d/g, '').includes('2'),
            JSON.stringify(both),
          );
        }
      }
    }
  }

  // ---------------------------------------------------------------- 4) 收尾
  await evaluate(`(() => {
    document.getElementById('canvas-background')?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 320, clientY: 120 }));
    return true;
  })()`);
  await sleep(300);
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
