/**
 * 画布独立窗口（v1.161）。
 *
 * 用户有第二块屏，但画布只能嵌在 DSH 主窗口里：把项目库/画布「分离」成
 * 真正的桌面窗口后，就可以拖到另一块屏、Win+方向键贴靠，也可以点一次再开一个。
 *
 * 实现沿用下面这套已经跑通的桌面浮窗办法（`dsh-whiteboard-windows` 也是）：
 *   - 用 Edge / Chrome 的 `--app=<url>` 应用模式开窗：有系统标题栏、任务栏、贴靠，
 *     但没有地址栏；每个窗口共用独立的浏览器资料目录（不碰用户日常浏览器）。
 *   - 页面由 DSH 自己的 Host 提供（`/aifisher-canvas-window`），继续使用现有画布
 *     应用构建产物与 `/api/aifisher/canvas/*` 接口，不另起一个服务器。
 *
 * 关键点是「边缘窗口怎样通过 DSH 自己的鉴权」：
 *   - DSH 主窗口的 `dsh-desktop-session` Cookie 由 Electron 主进程私密持有，
 *     独立浏览器窗口拿不到，也不能把该 secret 拷给它；
 *   - 所以本模块注册一个**独立**的 Connection 认证提供者：只认本插件发放的
 *     `dsh-aifisher-canvas-window` Cookie，并返回一个 peer。打开窗口时把一次性
 *     ticket 放进应用窗口的 URL；页面路由验证 ticket → 种 Cookie → 303 到不带
 *     ticket 的地址。ticket 只能用一次，Cookie 是 HttpOnly + SameSite=Strict。
 *   - secret 存在 `$DSH_HOME/aifisher-canvas-windows/auth.secret`，因此 DSH 重启后
 *     已经开着的浮窗还能继续用。该目录下的 browser-profile 是浏览器资料目录。
 *
 * 多窗口注意：画布页的 clientId 是每个页面随机生成的（vendor 的
 * canvasExternalClient），所以每个窗口都会有自己的长轮询；多窗口 bridge 的并发
 * 路由在 agentBridge.ts 里单独处理，本文件不碰那里。
 */
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { dshHome } from './dataDir';
import { readJsonBody, sendJson } from '../http/httpUtil';
import type { CanvasStore } from './store';

/** 独立页地址（无 `/api` 前缀：页面本身允许匿名访问，用 ticket 换 Cookie）。 */
export const CANVAS_WINDOW_PAGE_PATH = '/aifisher-canvas-window';
/** 浮窗自己的 API 前缀（默认 required；主窗口带着 DSH 登录 Cookie 才能调）。 */
export const CANVAS_WINDOW_API_PREFIX = '/api/aifisher/canvas-window';
/** 只给本插件浮窗用的 Cookie 名；和其他 DSH 登录 Cookie 互不干扰。 */
export const CANVAS_WINDOW_COOKIE = 'dsh-aifisher-canvas-window';
export const CANVAS_WINDOW_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
const TICKET_TTL_MS = 10 * 60 * 1000;
const CLIENT_SECRET_FILE = 'auth.secret';
const BROWSER_PROFILE_DIR = 'browser-profile';
const INSTALL_TRACE_FILE = 'install-trace.log';

/**
 * 路由挂载诊断（v1.161 真机 404 排查）：Host 的 logger 输出在桌面版看不到，
 * 所以把 install 的每一步和异常落在一个小文件里。写失败绝不影响开窗。
 */
function writeWindowInstallTrace(message: string): void {
  try {
    const dir = join(dshHome(), 'aifisher-canvas-windows');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, INSTALL_TRACE_FILE), `${new Date().toISOString()} ${message}\n`, 'utf8');
  } catch {
    /* 诊断落盘失败 = 放弃诊断，主流程照走。 */
  }
}

export interface CanvasWindowConfig {
  /** Edge/Chrome 可执行文件；不填自动查找。 */
  browserPath?: string;
  windowWidth?: number;
  windowHeight?: number;
  /** 初始位置 `x,y`；不填默认 `120,80`。 */
  windowPosition?: string;
  /** 连续开窗时的层叠偏移，默认 36；0 = 不偏移，交给系统排。 */
  cascadeStep?: number;
}

export interface CanvasWindowBrowser {
  name: string;
  path: string;
}

export interface CanvasWindowPeer {
  /** PeerScope 的存活信号；提供时认证层会再确认它未中止。 */
  signal?: { aborted?: boolean };
  dispose?(): Promise<void> | void;
}

export interface CanvasWindowConnection {
  createPeer(options: {
    principal: { kind: 'owner' };
  }): CanvasWindowPeer;
  /**
   * @deprecated 0.3.x 的 Connection 服务是带 tracker 的 Cordis Service 代理：
   * 直接读 `connection.authentication` 会被「without inject」拦下（它注册成独立服务
   * `connection.authentication`）。Host 应用 `ctx.get('connection.authentication')`
   * 走无注入要求的读取，并把结果作为 install 的第三个参数传进来。
   * 这里保留可选字段只为兼容旧测试/旧调用。
   */
  authentication?: CanvasWindowAuthentication;
}

export interface CanvasWindowAuthentication {
  register(provider: {
    authenticate(request: { headers: unknown }): CanvasWindowPeer | undefined;
  }): unknown;
}

export interface CanvasWindowWebServer {
  register(route: {
    kind: 'exact' | 'prefix';
    path: string;
    auth?: 'anonymous' | 'required' | 'deny';
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>;
  }): () => void;
  getOrigin?(): string;
  protocol?: string;
}

export class CanvasWindowError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'CanvasWindowError';
    this.code = code;
    this.status = status;
  }
}

export interface CanvasWindowOpenResult {
  ok: true;
  projectId: string;
  title: string;
  browser: string;
}

export interface CanvasWindowPosition {
  x: number;
  y: number;
}

export interface CanvasWindowManagerOptions {
  store: Pick<CanvasStore, 'getDocument' | 'listDocuments'>;
  config?: CanvasWindowConfig;
  /** 由 Host 传入 webServer.getOrigin 的延迟读取；apply 时监听器可能还没 listen。 */
  getOrigin?: () => string | undefined;
  /** 测试注入：替代真实 Edge/Chrome 启动，不改变其它逻辑。 */
  launch?: (
    url: string,
    browser: CanvasWindowBrowser,
    config: CanvasWindowConfig,
  ) => Promise<void>;
  /** 测试注入：不读桌面环境里的真实浏览器。 */
  resolveBrowser?: (config: CanvasWindowConfig) => CanvasWindowBrowser | null;
  now?: () => number;
}

export interface CanvasWindowManager {
  /** 注册匿名页面路由 + 受鉴权的浮窗 API 路由，并（有 connection 时）装好 Cookie 认证提供者。 */
  install(
    webServer: CanvasWindowWebServer,
    connection?: CanvasWindowConnection,
    authentication?: CanvasWindowAuthentication,
  ): void;
  /** 打开一个浮窗；每个调用都会新开一个窗口（不是复用/聚焦）。 */
  open(projectId: string, position?: CanvasWindowPosition): Promise<CanvasWindowOpenResult>;
  status(): Record<string, unknown>;
}

interface TicketRecord {
  projectId: string;
  expiresAt: number;
}

interface WindowEntry {
  url: string;
  browser: string;
  projectId: string;
  openedAt: number;
}

function nowMs(options: CanvasWindowManagerOptions): number {
  return (options.now ?? Date.now)();
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** 和 dsh-whiteboard-windows 同一套「找 Edge，其次 Chrome」规则。 */
export function resolveCanvasWindowBrowser(config: CanvasWindowConfig = {}): CanvasWindowBrowser | null {
  const candidates: string[] = [];
  if (typeof config.browserPath === 'string' && config.browserPath) {
    candidates.push(config.browserPath);
  }
  if (process.env.DSH_CANVAS_WINDOW_BROWSER) {
    candidates.push(process.env.DSH_CANVAS_WINDOW_BROWSER);
  }
  if (process.platform === 'win32') {
    const roots = [
      process.env.LOCALAPPDATA,
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.PROGRAMW6432,
    ].filter((value): value is string => Boolean(value));
    for (const root of roots) {
      candidates.push(
        join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
    );
    for (const entry of (process.env.PATH ?? '').split(delimiter)) {
      if (!entry) continue;
      candidates.push(
        join(entry, 'google-chrome'),
        join(entry, 'chromium'),
        join(entry, 'chromium-browser'),
        join(entry, 'microsoft-edge'),
      );
    }
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!isAbsolute(candidate) || !isFile(candidate)) continue;
    const lower = candidate.toLowerCase();
    const name = lower.includes('msedge')
      ? 'Microsoft Edge'
      : lower.includes('chrome')
        ? 'Google Chrome'
        : lower.includes('chromium')
          ? 'Chromium'
          : basename(candidate);
    return { path: candidate, name };
  }
  return null;
}

function parsePosition(value: unknown): { x: number; y: number } | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const match = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/.exec(value);
  if (!match) return null;
  return { x: Number(match[1]), y: Number(match[2]) };
}

function normalizeConfig(config: CanvasWindowConfig = {}): Required<Omit<CanvasWindowConfig, 'browserPath'>> & {
  browserPath?: string;
} {
  const width = Number(config.windowWidth);
  const height = Number(config.windowHeight);
  const step = Number(config.cascadeStep);
  return {
    windowWidth: Number.isFinite(width) ? Math.max(480, Math.trunc(width)) : 1480,
    windowHeight: Number.isFinite(height) ? Math.max(360, Math.trunc(height)) : 920,
    windowPosition: typeof config.windowPosition === 'string' ? config.windowPosition : '120,80',
    cascadeStep: Number.isFinite(step) ? Math.max(0, Math.trunc(step)) : 36,
    ...(typeof config.browserPath === 'string' && config.browserPath ? { browserPath: config.browserPath } : {}),
  };
}

let windowSequence = 0;

/** 构造 `--app` 启动参数（导出给回归验证）。 */
export function buildCanvasWindowArgs(
  url: string,
  config: CanvasWindowConfig,
  userDataDir: string,
): string[] {
  const normalized = normalizeConfig(config);
  const base = parsePosition(normalized.windowPosition) ?? { x: 120, y: 80 };
  const slot = normalized.cascadeStep === 0 ? 0 : windowSequence++ % 7;
  return [
    `--app=${url}`,
    `--user-data-dir=${userDataDir}`,
    `--window-size=${normalized.windowWidth},${normalized.windowHeight}`,
    '--new-window',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeFirstRunExperience,msEdgeOnRamp,msEdgeIdentityFRE',
    `--window-position=${base.x + slot * normalized.cascadeStep},${base.y + slot * normalized.cascadeStep}`,
  ];
}

function spawnCanvasWindow(
  url: string,
  browser: CanvasWindowBrowser,
  config: CanvasWindowConfig,
  userDataDir: string,
): Promise<void> {
  mkdirSync(userDataDir, { recursive: true });
  const args = buildCanvasWindowArgs(url, config, userDataDir);
  return new Promise<void>((resolve, reject) => {
    let child;
    try {
      child = spawn(browser.path, args, {
        detached: true,
        stdio: 'ignore',
        // 不要 windowsHide：Windows 的 STARTUPINFO 会隐藏 Edge 的第一次 app 窗口。
        windowsHide: false,
      });
    } catch (error) {
      reject(error);
      return;
    }
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function readCookieHeader(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const source = headers as {
    get?: (name: string) => unknown;
    cookie?: unknown;
  };
  if (typeof source.get === 'function') {
    const value = source.get('cookie');
    return typeof value === 'string' ? value : undefined;
  }
  if (Array.isArray(source.cookie)) {
    return source.cookie.every((part) => typeof part === 'string')
      ? source.cookie.join('; ')
      : undefined;
  }
  return typeof source.cookie === 'string' ? source.cookie : undefined;
}

function cookieValue(headers: unknown, name: string): string | undefined {
  const raw = readCookieHeader(headers);
  if (!raw) return undefined;
  let value: string | undefined;
  for (const part of raw.split(';')) {
    const equals = part.indexOf('=');
    if (equals < 0 || part.slice(0, equals).trim() !== name) continue;
    if (value !== undefined) return undefined;
    value = part.slice(equals + 1).trim();
  }
  return value;
}

function sameSecret(expected: string, actual: string | undefined): boolean {
  if (actual === undefined) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function secretFile(): string {
  return join(dshHome(), 'aifisher-canvas-windows', CLIENT_SECRET_FILE);
}

function browserProfileDir(): string {
  return join(dshHome(), 'aifisher-canvas-windows', BROWSER_PROFILE_DIR);
}

/** 读/建本机浮窗 Cookie 用的 secret；单个 DSH_HOME 共用，DSH 重启后窗口仍能继续用。 */
export function loadOrCreateCanvasWindowSecret(): string {
  const file = secretFile();
  try {
    const existing = readFileSync(file, 'utf8').trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(existing)) return existing;
  } catch {
    /* 第一次打开 / 文件被删：下面生成一个新的。 */
  }
  const secret = randomBytes(32).toString('base64url');
  mkdirSync(join(dshHome(), 'aifisher-canvas-windows'), { recursive: true });
  writeFileSync(file, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
  return secret;
}

function pageHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>无限画布 · 独立窗口</title>
<style>
  html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#0e0f13;color:#d7deea}
  #aifisher-window-root{position:fixed;inset:0;background:#0e0f13}
  #aifisher-window-boot{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:28px;background:#0e0f13;text-align:center;font:14px/1.8 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
  .af-win-boot-box{max-width:520px}
  .af-win-spinner{width:26px;height:26px;margin:0 auto 14px;border-radius:50%;border:2px solid rgba(125,230,213,.22);border-top-color:#6be6d1;animation:af-win-spin .8s linear infinite}
  .af-win-title{margin:0 0 4px;font-size:15px;font-weight:600;color:#e8eef8}
  .af-win-hint{margin:0;color:#8996aa;font-size:12px}
  .af-win-error-title{margin:0 0 8px;font-size:17px;font-weight:600;color:#ffd4cb}
  .af-win-error-body{margin:0 auto 16px;max-width:460px;color:#a8b4c6;font-size:13px;overflow-wrap:anywhere;white-space:pre-wrap}
  .af-win-btn{height:34px;margin:0 4px;padding:0 15px;border:1px solid rgba(255,255,255,.15);border-radius:8px;background:#222b39;color:#e8eef8;font:500 13px/1 inherit;cursor:pointer}
  .af-win-btn:hover{background:#2b3748}
  @keyframes af-win-spin{to{transform:rotate(360deg)}}
  @media (prefers-reduced-motion:reduce){.af-win-spinner{animation:none}}
</style>
</head>
<body>
<div id="aifisher-window-root" class="af-canvas-mount" data-dsh-aifisher-canvas="window-mount"></div>
<div id="aifisher-window-boot" role="status" aria-live="polite">
  <div class="af-win-boot-box">
    <div class="af-win-spinner" aria-hidden="true"></div>
    <p class="af-win-title">正在打开画布…</p>
    <p class="af-win-hint">正在载入项目与节点</p>
  </div>
</div>
<script type="module">
window.__DSH_AIFISHER_CANVAS_STANDALONE__ = true;
const root = document.getElementById('aifisher-window-root');
const boot = document.getElementById('aifisher-window-boot');
const startedAt = Date.now();
let finished = false;

function fail(title, message) {
  finished = true;
  if (!boot) return;
  boot.style.display = 'grid';
  boot.textContent = '';
  const box = document.createElement('div');
  box.className = 'af-win-boot-box';
  const h = document.createElement('h1');
  h.className = 'af-win-error-title';
  h.textContent = title;
  const p = document.createElement('p');
  p.className = 'af-win-error-body';
  p.textContent = message;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'af-win-btn';
  retry.textContent = '重试';
  retry.addEventListener('click', () => location.reload());
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'af-win-btn';
  close.textContent = '关闭窗口';
  close.addEventListener('click', () => window.close());
  box.append(h, p, retry, close);
  boot.append(box);
}

function friendly(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  return typeof error.message === 'string' ? error.message : String(error);
}

async function start() {
  const here = new URL(location.href);
  const projectId = here.searchParams.get('project') || '';
  if (!projectId) {
    fail('没有指定项目', '请回到 DeepSeek Harness，在项目库里点「新窗口」，或重新打开这个浮窗。');
    return;
  }
  let detailResponse;
  try {
    detailResponse = await fetch('/api/aifisher/canvas/projects/' + encodeURIComponent(projectId), { cache: 'no-store' });
  } catch (error) {
    fail('暂时读不到项目', friendly(error));
    return;
  }
  if (!detailResponse.ok) {
    if (detailResponse.status === 401 || detailResponse.status === 403) {
      fail('浮窗授权已失效', '请回到 DeepSeek Harness 的重画布窗口，重新点「新窗口」打开浮窗。');
    } else if (detailResponse.status === 404) {
      fail('项目不存在', '这个项目可能已被删除，或者备份被移走了。请回到 DeepSeek Harness 的项目库重新选择项目。');
    } else {
      fail('读取项目失败', 'HTTP ' + detailResponse.status + '。请稍后点「重试」。');
    }
    return;
  }
  let detail = null;
  try { detail = await detailResponse.json(); } catch (error) {
    fail('项目数据无法读取', friendly(error));
    return;
  }
  const title = detail && detail.project && typeof detail.project.title === 'string' && detail.project.title.trim()
    ? detail.project.title.trim()
    : '未命名项目';
  document.title = title + ' · 无限画布';

  // 画布本来的「刷新恢复」就是读 sessionStorage 的这条记录（window.__FISHERAI_CANVAS_SESSION__）。
  // 新窗口天然是新的 sessionStorage，预置后 vendor 会直接 loadProject 并切进画布视图。
  try {
    sessionStorage.setItem('fisherai.canvas.resume.v1', JSON.stringify({
      version: 1,
      workflowId: projectId,
      folderId: null,
      viewport: { x: 0, y: 0, zoom: 1 },
    }));
  } catch (error) {
    fail('浏览器禁用了本地存储', '独立窗口需要 sessionStorage 才能记住当前项目。请确认 Edge/Chrome 没有禁用存储。' + '\\n' + friendly(error));
    return;
  }

  let mod;
  try {
    mod = await import('/api/aifisher/canvas-app/canvas-app.js');
  } catch (error) {
    fail('画布应用加载失败', friendly(error));
    return;
  }

  let handle = null;
  try {
    handle = mod.mountCanvas(root);
  } catch (error) {
    fail('画布启动失败', friendly(error));
    return;
  }
  window.__aifisherCanvasWindow = { handle, projectId };
  finished = true;
  requestAnimationFrame(() => {
    setTimeout(() => {
      if (boot && boot.isConnected) boot.remove();
    }, 60);
  });
  // 若画布应用自己没能恢复项目（例如项目刚被删除），mountCanvas 仍会渲染项目库；
  // 这里只在 8 秒内没有挂载出任何东西时提示，不抢它的现场。
  setTimeout(() => {
    if (!finished) return;
    if (root.childElementCount === 0 && Date.now() - startedAt > 8000) {
      fail('画布没有显示出来', '请在 DeepSeek Harness 里重新构建插件，或回到项目库重新打开这个项目。');
    }
  }, 8000);
}

start().catch((error) => fail('无法打开画布', friendly(error)));
</script>
</body>
</html>`;
}

function pageExpiredHtml(): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>浮窗链接已失效</title><style>html,body{margin:0;height:100%;background:#0e0f13;color:#d7deea;display:grid;place-items:center;font:14px/1.8 system-ui,"Microsoft YaHei",sans-serif}div{max-width:420px;padding:24px;text-align:center}h1{font-size:17px;margin:0 0 8px}p{color:#8d9bb0;margin:0}</style></head><body><div><h1>这个浮窗链接已失效</h1><p>请回到 DeepSeek Harness 的画布项目库，重新点「新窗口」打开浮窗。</p></div></body></html>`;
}

export function createCanvasWindowManager(options: CanvasWindowManagerOptions): CanvasWindowManager {
  const config = normalizeConfig(options.config ?? {});
  const tickets = new Map<string, TicketRecord>();
  const entries: WindowEntry[] = [];
  let secret = '';
  try {
    secret = loadOrCreateCanvasWindowSecret();
  } catch {
    // DSH_HOME 不可写时仍然让插件正常启动；只是 DSH 重启后旧浮窗要重新从主窗口打开。
    secret = randomBytes(32).toString('base64url');
  }
  const baseNow = options.now ?? Date.now;

  let webServer: CanvasWindowWebServer | null = null;
  let installed = false;
  let peer: CanvasWindowPeer | null = null;
  let authRegistered = false;
  let openedCount = 0;

  const currentOrigin = (): string => {
    try {
      const fromOption = options.getOrigin?.();
      if (typeof fromOption === 'string' && fromOption.trim()) return fromOption.trim().replace(/\/+$/, '');
    } catch {
      /* apply 时还没 listen：忽略，下面继续找其它来源。 */
    }
    try {
      const fromServer = webServer?.getOrigin?.();
      if (typeof fromServer === 'string' && fromServer.trim()) return fromServer.trim().replace(/\/+$/, '');
    } catch {
      /* 同上。 */
    }
    const fromEnv = process.env.DSH_WEB_URL?.trim();
    return fromEnv ? fromEnv.replace(/\/+$/, '') : '';
  };

  const currentSecure = (): boolean => {
    if (webServer?.protocol === 'https:') return true;
    try {
      return new URL(currentOrigin()).protocol === 'https:';
    } catch {
      return false;
    }
  };

  function pruneTickets(now: number): void {
    for (const [ticket, record] of tickets) {
      if (record.expiresAt <= now) tickets.delete(ticket);
    }
  }

  function mintTicket(projectId: string): string {
    const at = baseNow();
    pruneTickets(at);
    const ticket = randomBytes(32).toString('base64url');
    tickets.set(ticket, { projectId, expiresAt: at + TICKET_TTL_MS });
    return ticket;
  }

  function consumeTicket(ticket: string): string | null {
    if (!ticket) return null;
    const at = baseNow();
    const record = tickets.get(ticket);
    if (!record) return null;
    tickets.delete(ticket);
    if (record.expiresAt <= at) return null;
    return record.projectId;
  }

  function cookieHeader(): string {
    const expires = new Date(baseNow() + CANVAS_WINDOW_COOKIE_MAX_AGE * 1000).toUTCString();
    return `${CANVAS_WINDOW_COOKIE}=${secret}; Max-Age=${CANVAS_WINDOW_COOKIE_MAX_AGE}; Path=/; Expires=${expires}; HttpOnly; SameSite=Strict${currentSecure() ? '; Secure' : ''}`;
  }

  function failJson(res: ServerResponse, error: unknown): void {
    if (error instanceof CanvasWindowError) {
      sendJson(res, error.status, { ok: false, code: error.code, error: error.message });
      return;
    }
    sendJson(res, 500, {
      ok: false,
      code: 'WINDOW_OPEN_FAILED',
      error: error instanceof Error ? error.message : String(error),
    });
  }

  async function handlePage(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      res.writeHead(405, { allow: 'GET', 'content-type': 'text/plain; charset=utf-8' });
      res.end('method not allowed');
      return;
    }
    if (url.pathname !== CANVAS_WINDOW_PAGE_PATH) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }

    const ticket = url.searchParams.get('ticket') ?? '';
    if (ticket) {
      const projectId = consumeTicket(ticket);
      if (!projectId) {
        res.writeHead(401, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        });
        res.end(pageExpiredHtml());
        return;
      }
      res.writeHead(303, {
        location: `${CANVAS_WINDOW_PAGE_PATH}?project=${encodeURIComponent(projectId)}`,
        'set-cookie': cookieHeader(),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end();
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    res.end(pageHtml());
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const rest = url.pathname.slice(CANVAS_WINDOW_API_PREFIX.length);

    if ((rest === '/status' || rest === '') && method === 'GET') {
      sendJson(res, 200, api.status());
      return;
    }

    if (rest === '/open') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '用 POST 打开画布浮窗。' });
        return;
      }
      const body = (await readJsonBody(req, 16 * 1024)) as {
        projectId?: unknown;
        x?: unknown;
        y?: unknown;
      } | null;
      const projectId = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
      if (!projectId) {
        sendJson(res, 422, { ok: false, code: 'PROJECT_ID_REQUIRED', error: '缺少 projectId。' });
        return;
      }
      const x = typeof body?.x === 'number' && Number.isFinite(body.x) ? Math.round(body.x) : NaN;
      const y = typeof body?.y === 'number' && Number.isFinite(body.y) ? Math.round(body.y) : NaN;
      try {
        sendJson(res, 200, await api.open(projectId, Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined));
      } catch (error) {
        failJson(res, error);
      }
      return;
    }

    sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '未知的浮窗接口。' });
  }

  const api: CanvasWindowManager = {
    install(server, connection, authentication) {
      if (installed) return;
      webServer = server;
      installed = true;
      writeWindowInstallTrace('install: start');

      // ⚠️ 不能直接读 connection.authentication（0.3.x）：Connection 是 Cordis Service
      // 的 tracker 代理，authentication 又被注册成独立服务 connection.authentication。
      // 没在 inject 里声明就点它，Cordis 会抛「cannot get property
      // "connection.authentication" without inject」。这一句过去在 try 之外：
      // 异常打断 install → 页面/API 路由都没挂上 → 前端只看到 HTTP 404。
      // Host 用无注入要求的 ctx.get('connection.authentication') 取好服务再传进来；
      // 读 connection.authentication 只留作旧调用 / 旧测试的兼容回退。
      let auth = authentication;
      if (!auth) {
        try {
          auth = connection?.authentication;
        } catch (error) {
          writeWindowInstallTrace(
            `install: connection.authentication access failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (connection && typeof connection.createPeer === 'function' && auth && typeof auth.register === 'function') {
        try {
          peer = connection.createPeer({ principal: { kind: 'owner' } });
          const registeredPeer = peer;
          auth.register({
            authenticate(request) {
              if (registeredPeer.signal?.aborted) return undefined;
              const presented = cookieValue(request.headers, CANVAS_WINDOW_COOKIE);
              return sameSecret(secret, presented) ? registeredPeer : undefined;
            },
          });
          authRegistered = true;
        } catch (error) {
          writeWindowInstallTrace(
            `install: auth setup failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
          );
          peer = null;
          authRegistered = false;
        }
      }
      writeWindowInstallTrace(`install: auth registered=${String(authRegistered)} peer=${String(Boolean(peer))}`);

      try {
        server.register({
          kind: 'exact',
          path: CANVAS_WINDOW_PAGE_PATH,
          // 页面本身可以匿名到达：首次是 ticket 换 Cookie，之后带 Cookie 时页面里的
          // 所有 /api 请求仍走默认 required。不能用默认 required，否则第一次到页面
          // （还没有 Cookie）就会 401，永远没机会交换 ticket。
          auth: 'anonymous',
          handler: (req, res) => handlePage(req, res, new URL(req.url ?? '/', 'http://x')),
        });
        writeWindowInstallTrace('install: page route registered');
        server.register({
          kind: 'prefix',
          path: CANVAS_WINDOW_API_PREFIX,
          // 默认 required：主窗口的 DSH 登录 Cookie、或浮窗自己的 Cookie 都能到。
          handler: (req, res) => handleApi(req, res, new URL(req.url ?? '/', 'http://x')),
        });
        writeWindowInstallTrace('install: api route registered');
      } catch (error) {
        writeWindowInstallTrace(
          `install: register failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        );
        throw error;
      }
    },

    async open(projectId, position) {
      const id = typeof projectId === 'string' ? projectId.trim() : '';
      const doc = id ? options.store.getDocument(id) : null;
      if (!doc) {
        throw new CanvasWindowError('PROJECT_NOT_FOUND', 404, '这个项目不存在，或者已经被删除了。');
      }
      const origin = currentOrigin();
      if (!origin) {
        throw new CanvasWindowError(
          'WINDOW_ORIGIN_UNAVAILABLE',
          503,
          '还读不到 DSH 的访问地址。请等 DeepSeek Harness 完全启动后再试。',
        );
      }
      if (!peer) {
        throw new CanvasWindowError(
          'WINDOW_AUTH_UNAVAILABLE',
          503,
          '独立窗口的本地授权还没就绪。请确认运行的是带 Connection 服务的 DSH 0.3.x，并在重启后再试。',
        );
      }
      const browser = (options.resolveBrowser ?? resolveCanvasWindowBrowser)(config);
      if (!browser) {
        throw new CanvasWindowError(
          'BROWSER_MISSING',
          503,
          '没有找到 Edge 或 Chrome。请安装其中一个，或在本插件配置里把 browserPath 指到浏览器可执行文件。',
        );
      }

      const ticket = mintTicket(id);
      const url = `${origin}${CANVAS_WINDOW_PAGE_PATH}?project=${encodeURIComponent(id)}&ticket=${encodeURIComponent(ticket)}`;
      const launchConfig =
        position && Number.isFinite(position.x) && Number.isFinite(position.y)
          ? { ...config, windowPosition: `${Math.round(position.x)},${Math.round(position.y)}`, cascadeStep: 0 }
          : config;
      try {
        if (options.launch) await options.launch(url, browser, launchConfig);
        else await spawnCanvasWindow(url, browser, launchConfig, browserProfileDir());
      } catch (error) {
        tickets.delete(ticket);
        throw new CanvasWindowError(
          'WINDOW_LAUNCH_FAILED',
          500,
          `无法启动独立窗口：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const title = typeof (doc as { title?: unknown }).title === 'string'
        ? ((doc as { title: string }).title.trim() || '未命名项目')
        : '未命名项目';
      openedCount += 1;
      entries.unshift({ url: `${origin}${CANVAS_WINDOW_PAGE_PATH}?project=${encodeURIComponent(id)}`, browser: browser.name, projectId: id, openedAt: baseNow() });
      entries.splice(12);
      return { ok: true, projectId: id, title, browser: browser.name };
    },

    status() {
      let browser: CanvasWindowBrowser | null = null;
      try { browser = (options.resolveBrowser ?? resolveCanvasWindowBrowser)(config); } catch { browser = null; }
      return {
        ok: true,
        installed,
        auth: authRegistered,
        browser: browser ? { name: browser.name, path: browser.path } : null,
        profileDir: browserProfileDir(),
        pendingTickets: tickets.size,
        opened: openedCount,
        recent: entries.map((entry) => ({ ...entry })),
        platform: process.platform,
      };
    },
  };

  return api;
}
