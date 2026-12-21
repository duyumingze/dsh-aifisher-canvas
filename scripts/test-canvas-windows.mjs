/**
 * 画布独立窗口回归（v1.161）：
 *   A. 浮窗管理器：查 Edge/Chrome、--app 启动参数、一次性 ticket → Cookie 换权、
 *      多开（同项目也能再开）、错误码、状态不能泄漏 secret；
 *   B. 真插件路由：/api/aifisher/canvas-window/* 与匿名页面路由都挂上了；
 *   C. 多窗口 bridge：两个窗口同时长轮询互不打断、按会话绑定项目路由、
 *      同项目多开时控制窗口稳定、release 立刻叫醒挂起的 poll / 取消未完成指令。
 *
 * 用 node scripts/test-canvas-windows.mjs 跑（先 build）。
 * 本套件不真的启动 Edge / Chrome：浏览器启动由测试注入的 launch 函数接管；
 * 集成测试里只用 node.exe 当「可执行文件」走真实 spawn 路径（它拿到 --app 后会立刻退出）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lib = await import(pathToFileURL(join(ROOT, 'lib/index.js')).href);
const { startHost } = await import('./lib/canvas-harness.mjs');

const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const withTimeout = (promise, ms, fallback) =>
  Promise.race([promise, sleep(ms).then(() => fallback)]);

const ORIGIN = 'http://127.0.0.1:47861';
class FakeResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.chunks = [];
    this.on('error', () => {});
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
  text() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function makeRequest(method, url, body) {
  const target = new URL(url, ORIGIN);
  const raw =
    body === undefined
      ? []
      : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
  const req = Readable.from(raw);
  req.method = method;
  req.url = `${target.pathname}${target.search}`;
  req.headers = { host: target.host, origin: ORIGIN, 'content-type': 'application/json' };
  return req;
}

async function invoke(route, method, url, body) {
  const target = new URL(url, ORIGIN);
  const req = makeRequest(method, url, body);
  const res = new FakeResponse();
  await route.handler(req, res);
  if (!res.writableFinished) await new Promise((done) => res.once('finish', done));
  return { status: res.statusCode, headers: res.headers, text: res.text() };
}

function pickRoute(routes, method, url) {
  const pathname = new URL(url, ORIGIN).pathname;
  for (const [prefix, route] of routes) {
    if (route.kind === 'exact') {
      if (pathname === prefix) return route;
    } else if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return route;
    }
  }
  return null;
}

function makeHostServer() {
  const routes = new Map();
  return {
    routes,
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
    getOrigin() {
      return ORIGIN;
    },
    protocol: 'http:',
  };
}

function makeConnection() {
  const providers = [];
  let peer = null;
  return {
    providers,
    get peer() {
      return peer;
    },
    connection: {
      createPeer(options) {
        peer = {
          id: 'window-peer',
          principal: options.principal,
          signal: { aborted: false },
          async dispose() {},
        };
        return peer;
      },
      authentication: {
        register(provider) {
          providers.push(provider);
          return () => {};
        },
      },
    },
  };
}

function makeStore(docs) {
  const map = new Map(docs.map((doc) => [doc.id, doc]));
  return {
    getDocument(id) {
      return map.get(id) ?? null;
    },
    listDocuments() {
      return [...map.values()].map((doc) => ({ id: doc.id, title: doc.title }));
    },
  };
}

const home = mkdtempSync(join(tmpdir(), 'dsh-canvas-window-test-'));
process.env.DSH_HOME = home;
process.env.DSH_CANVAS_WINDOW_BROWSER = process.execPath;

function cookiePairFrom(res) {
  const raw = Array.isArray(res.headers['set-cookie'])
    ? res.headers['set-cookie'][0]
    : res.headers['set-cookie'];
  return typeof raw === 'string' ? raw.split(';')[0] : '';
}

// ---------------------------------------------------------------- A. 管理器

{
  const browser = lib.resolveCanvasWindowBrowser({ browserPath: process.execPath });
  check('browserPath 显式指定时能找到可执行文件', browser?.path === process.execPath, JSON.stringify(browser));

  const args = lib.buildCanvasWindowArgs(
    'http://127.0.0.1:47861/aifisher-canvas-window?project=p1&ticket=t1',
    { windowWidth: 1200, windowHeight: 800, windowPosition: '10,20', cascadeStep: 0, browserPath: process.execPath },
    'C:\\tmp\\profile',
  );
  check('--app 模式带独立资料目录', args.includes('--app=http://127.0.0.1:47861/aifisher-canvas-window?project=p1&ticket=t1') && args.includes('--user-data-dir=C:\\tmp\\profile'));
  check('--app 窗口尺寸和位置参数正确', args.includes('--window-size=1200,800') && args.includes('--window-position=10,20'));

  const store = makeStore([{ id: 'proj-window', title: '双屏工作台', nodes: [], groups: [] }]);
  const server = makeHostServer();
  const connection = makeConnection();
  const launches = [];
  let clock = 1_700_000_000_000;
  const manager = lib.createCanvasWindowManager({
    store,
    getOrigin: () => ORIGIN,
    now: () => clock,
    resolveBrowser: () => ({ path: 'C:\\fake\\msedge.exe', name: 'Microsoft Edge' }),
    launch: async (url, info, launchConfig) => {
      launches.push({ url, browser: info.name, config: launchConfig });
    },
  });
  manager.install(server, connection.connection);
  check('浮窗页面路由与 API 路由都挂上了', server.routes.has(lib.CANVAS_WINDOW_PAGE_PATH) && server.routes.has(lib.CANVAS_WINDOW_API_PREFIX));
  check('浮窗页面明确声明 anonymous（首次要能 ticket 换 Cookie）', server.routes.get(lib.CANVAS_WINDOW_PAGE_PATH)?.auth === 'anonymous');
  check('浮窗 API 未声明 anonymous（仍走默认 required）', server.routes.get(lib.CANVAS_WINDOW_API_PREFIX)?.auth === undefined);

  const opened = await manager.open('proj-window');
  check('打开浮窗返回项目标题与浏览器名', opened.ok === true && opened.title === '双屏工作台' && opened.browser === 'Microsoft Edge', JSON.stringify(opened));
  check('每次 open 都真的启动一次窗口（不是复用）', launches.length === 1);
  const first = new URL(launches[0].url);
  check('启动 URL 是本地 DSH 地址的独立窗口页面', first.origin === ORIGIN && first.pathname === lib.CANVAS_WINDOW_PAGE_PATH);
  const ticket = first.searchParams.get('ticket') ?? '';
  check('启动 URL 带一次性 ticket、带 project 参数', ticket.length >= 32 && first.searchParams.get('project') === 'proj-window');
  check('启动 URL 里没有持久 Cookie secret', !launches[0].url.includes(lib.loadOrCreateCanvasWindowSecret()));

  const pageRoute = pickRoute(server.routes, 'GET', lib.CANVAS_WINDOW_PAGE_PATH);
  const cleanPage = await invoke(pageRoute, 'GET', `${lib.CANVAS_WINDOW_PAGE_PATH}?project=proj-window`);
  check('不带 ticket 时也能取到独立窗口 HTML', cleanPage.status === 200 && cleanPage.text.includes('aifisher-window-root'));
  check('独立窗口 HTML 会载入现有画布产物并直进项目', cleanPage.text.includes('/api/aifisher/canvas-app/canvas-app.js') && cleanPage.text.includes('fisherai.canvas.resume.v1') && cleanPage.text.includes('mountCanvas'));
  check('独立窗口 HTML 没有把当前项目直接写死在 HTML 里（从 URL 读）', cleanPage.text.includes("searchParams.get('project')"));

  // v1.161.1：独立窗口没有 CanvasShell 的 agent-suppress 作用域样式 → 上游旧 Agent 浮钮 / 面板
  // 会冒出来和「界面 − 100% +」胶囊重叠。隐藏规则必须跟着画布产物（skin.ts）走。
  const canvasAppText = readFileSync(join(ROOT, 'lib/canvas/canvas-app.js'), 'utf8');
  check(
    '独立窗口加载的画布产物带全局隐藏旧 Agent 浮钮/面板的规则（不依赖 CanvasShell 的作用域 CSS）',
    canvasAppText.includes('.af-canvas-mount [data-fisherai-agent-launcher]') &&
      canvasAppText.includes('.af-canvas-mount [data-fisherai-agent-panel]') &&
      canvasAppText.includes('display: none !important;'),
  );

  const exchanged = await invoke(pageRoute, 'GET', `${lib.CANVAS_WINDOW_PAGE_PATH}?project=proj-window&ticket=${encodeURIComponent(ticket)}`);
  check('第一次带 ticket 访问 → 303 到干净地址', exchanged.status === 303 && exchanged.headers.location === `${lib.CANVAS_WINDOW_PAGE_PATH}?project=proj-window`, `${exchanged.status} ${exchanged.headers.location}`);
  const cookiePair = cookiePairFrom(exchanged);
  const rawCookie = String(exchanged.headers['set-cookie'] ?? '');
  check('交换 ticket 后种 HttpOnly / SameSite=Strict / Path=/ 的专属 cookie',
    cookiePair.startsWith(`${lib.CANVAS_WINDOW_COOKIE}=`) && rawCookie.includes('HttpOnly') && rawCookie.includes('SameSite=Strict') && rawCookie.includes('Path=/'));
  check('认证提供者确实装到了 Connection 上', connection.providers.length === 1);
  const provider = connection.providers[0];
  check('带正确 cookie 的请求被认证为 owner peer', provider.authenticate({ headers: { cookie: cookiePair } }) === connection.peer);
  check('没有 cookie / cookie 不对 → 拒绝', provider.authenticate({ headers: {} }) === undefined && provider.authenticate({ headers: { cookie: `${lib.CANVAS_WINDOW_COOKIE}=wrong` } }) === undefined);
  const reused = await invoke(pageRoute, 'GET', `${lib.CANVAS_WINDOW_PAGE_PATH}?project=proj-window&ticket=${encodeURIComponent(ticket)}`);
  check('同一张 ticket 第二次使用 → 401（一次性）', reused.status === 401, String(reused.status));

  const statusRoute = pickRoute(server.routes, 'GET', `${lib.CANVAS_WINDOW_API_PREFIX}/status`);
  const statusRes = await invoke(statusRoute, 'GET', `${lib.CANVAS_WINDOW_API_PREFIX}/status`);
  const status = JSON.parse(statusRes.text);
  check('status 报出授权就绪与浏览器信息', statusRes.status === 200 && status.auth === true && status.browser?.name === 'Microsoft Edge');
  check('status 不泄漏 secret', !statusRes.text.includes(lib.loadOrCreateCanvasWindowSecret()) && !statusRes.text.includes(cookiePair.split('=')[1]));
  check('secret 文件落在独立目录且不可被普通文件误当配置', existsSync(join(home, 'aifisher-canvas-windows', 'auth.secret')) && statSync(join(home, 'aifisher-canvas-windows', 'auth.secret')).isFile());

  // 第二、第三次 open：同一项目也要能多开。
  const apiRoute = pickRoute(server.routes, 'GET', `${lib.CANVAS_WINDOW_API_PREFIX}/open`);
  const openAgain = await invoke(apiRoute, 'POST', `${lib.CANVAS_WINDOW_API_PREFIX}/open`, { projectId: 'proj-window' });
  check('API /open 打开另一个窗口成功', openAgain.status === 200 && JSON.parse(openAgain.text).ok === true && launches.length === 2);
  const openedThird = await manager.open('proj-window', { x: 500, y: 300 });
  check('同一项目可以继续多开（每次都新窗口）', openedThird.ok === true && launches.length === 3 && new Set(launches.map((item) => item.url)).size === 3);
  check(
    '拖出落点会作为新窗口的位置（不套默认层叠偏移）',
    launches.at(-1).config.windowPosition === '500,300' && launches.at(-1).config.cascadeStep === 0,
    JSON.stringify({ position: launches.at(-1).config.windowPosition, step: launches.at(-1).config.cascadeStep }),
  );

  const unknownOpen = await invoke(apiRoute, 'POST', `${lib.CANVAS_WINDOW_API_PREFIX}/open`, { projectId: 'nope' });
  check('不存在的项目 → PROJECT_NOT_FOUND', unknownOpen.status === 404 && JSON.parse(unknownOpen.text).code === 'PROJECT_NOT_FOUND', `${unknownOpen.status} ${unknownOpen.text}`);

  // ticket 过期：新开一个窗口拿 URL，时间推进 11 分钟后兑换应 401。
  await manager.open('proj-window');
  const expUrl = new URL(launches.at(-1).url);
  const expTicket = expUrl.searchParams.get('ticket');
  clock += 11 * 60 * 1000;
  const expired = await invoke(pageRoute, 'GET', `${lib.CANVAS_WINDOW_PAGE_PATH}?project=proj-window&ticket=${encodeURIComponent(expTicket)}`);
  check('过期 ticket → 401', expired.status === 401, String(expired.status));

  // 没有 Connection / 没有浏览器时拒绝，并给出可读 code。
  let missingConnectionCode = '';
  try {
    const noAuth = lib.createCanvasWindowManager({
      store,
      getOrigin: () => ORIGIN,
      resolveBrowser: () => ({ path: 'x', name: 'Microsoft Edge' }),
      launch: async () => {},
    });
    noAuth.install(makeHostServer(), undefined);
    await noAuth.open('proj-window');
  } catch (error) {
    missingConnectionCode = error?.code ?? '';
  }
  check('没有 Connection 时 open → WINDOW_AUTH_UNAVAILABLE（不乱开窗口）', missingConnectionCode === 'WINDOW_AUTH_UNAVAILABLE', missingConnectionCode);

  let missingBrowserCode = '';
  try {
    const noBrowser = lib.createCanvasWindowManager({
      store,
      getOrigin: () => ORIGIN,
      resolveBrowser: () => null,
      launch: async () => {},
    });
    noBrowser.install(makeHostServer(), makeConnection().connection);
    await noBrowser.open('proj-window');
  } catch (error) {
    missingBrowserCode = error?.code ?? '';
  }
  check('没有 Edge/Chrome 时 open → BROWSER_MISSING', missingBrowserCode === 'BROWSER_MISSING', missingBrowserCode);

  // —— 真机 404 回归（v1.161.1）——
  // DSH 0.3.0-rc.4 的 Connection 是带 Cordis tracker 的 Service 代理；没在 inject 声明
  // 就直接点 connection.authentication 会抛「cannot get property … without inject」。
  // 旧实现把这句放在 if 条件里（try 之外），异常直接中断 install：页面与 API 路由都
  // 没挂上，前端只看到 POST /open → 404「打开独立窗口失败（HTTP 404）」。
  {
    const routes = makeHostServer();
    const providers = [];
    const tracePath = join(home, 'aifisher-canvas-windows', 'install-trace.log');
    const guarded = {
      createPeer: () => ({ signal: { aborted: false }, dispose: async () => {} }),
    };
    Object.defineProperty(guarded, 'authentication', {
      get() {
        throw new Error('cannot get property "connection.authentication" without inject');
      },
    });
    const authentication = {
      register(provider) {
        providers.push(provider);
        return () => {};
      },
    };
    const manager = lib.createCanvasWindowManager({
      store,
      getOrigin: () => ORIGIN,
      resolveBrowser: () => ({ path: 'C:\\fake\\msedge.exe', name: 'Microsoft Edge' }),
      launch: async () => {},
    });
    let installThrew = false;
    try {
      manager.install(routes, guarded, authentication);
    } catch {
      installThrew = true;
    }
    check(
      '真机 404 回归：connection.authentication 不可直读时，独立传入的授权服务仍能挂上页面/API 路由',
      !installThrew &&
        routes.routes.has(lib.CANVAS_WINDOW_PAGE_PATH) &&
        routes.routes.has(lib.CANVAS_WINDOW_API_PREFIX) &&
        providers.length === 1 &&
        manager.status().auth === true,
    );

    const routes2 = makeHostServer();
    const manager2 = lib.createCanvasWindowManager({
      store,
      getOrigin: () => ORIGIN,
      resolveBrowser: () => ({ path: 'C:\\fake\\msedge.exe', name: 'Microsoft Edge' }),
      launch: async () => {},
    });
    let oldCallThrew = false;
    try {
      manager2.install(routes2, guarded);
    } catch {
      oldCallThrew = true;
    }
    const traceNow = existsSync(tracePath) ? readFileSync(tracePath, 'utf8') : '';
    check(
      '旧式两参调用也不会被异常打断：路由照样注册，只是 auth=false（open 给可读的 WINDOW_AUTH_UNAVAILABLE）',
      !oldCallThrew &&
        routes2.routes.has(lib.CANVAS_WINDOW_PAGE_PATH) &&
        routes2.routes.has(lib.CANVAS_WINDOW_API_PREFIX) &&
        manager2.status().auth === false &&
        traceNow.includes('connection.authentication access failed'),
    );
  }

  connection.peer.signal.aborted = true;
  check('peer 已中止后认证失败', provider.authenticate({ headers: { cookie: cookiePair } }) === undefined);
  connection.peer.signal.aborted = false;
}

// ---------------------------------------------------------------- B. startHost 集成（真 apply / 真路由）

{
  const host = await startHost({ connection: makeConnection().connection });
  const created = await host.hostApi('POST', '/projects', { title: '浮窗集成项目' });
  const projectId = created.json().id;
  check('集成：先建一个项目', typeof projectId === 'string' && projectId.length > 0, String(projectId));
  const opened = await host.dispatch('POST', '/api/aifisher/canvas-window/open', { projectId });
  check('集成：插件自己挂的 /api/aifisher/canvas-window/open 能打开窗口', opened.status === 200 && JSON.parse(opened.body).ok === true, `${opened.status} ${opened.body.slice(0, 200)}`);
  const status = await host.dispatch('GET', '/api/aifisher/canvas-window/status');
  const statusJson = JSON.parse(status.body);
  check('集成：status 报 auth / browser', status.status === 200 && statusJson.auth === true && typeof statusJson.browser?.name === 'string', status.body.slice(0, 200));
  check('集成：匿名页面路由已挂到 fake webServer', host.routes.get(lib.CANVAS_WINDOW_PAGE_PATH)?.auth === 'anonymous');

  // 真实 canvas_control 走一遍：两个窗口同时 poll，会话 A 绑定项目 1，
  // 工具必须把指令交给项目 1 的窗口，而不是最后 poll 的那个窗口。
  const createdSecond = await host.hostApi('POST', '/projects', { title: '第二个窗口' });
  const projectId2 = createdSecond.json().id;
  await host.hostApi('POST', '/dock/presence', { sessionId: 'sess-window', projectId });
  const poll1 = host.dispatch('POST', '/api/aifisher/canvas/agent/external/poll', { clientId: 'host-win-1', projectId });
  const poll2 = host.dispatch('POST', '/api/aifisher/canvas/agent/external/poll', { clientId: 'host-win-2', projectId: projectId2 });
  await sleep(20);
  const tool = host.tool('canvas_control');
  const pending = tool.execute({ action: 'read' }, { agent: { session: { id: 'sess-window' } } });
  const got1 = await withTimeout(poll1, 500, null);
  let requests1 = [];
  try { requests1 = JSON.parse(got1?.body ?? '[]'); } catch { requests1 = []; }
  check('集成：dock 会话绑定的项目决定 canvas_control 去哪个窗口',
    Array.isArray(requests1) && requests1.length === 1 && requests1[0].projectId === projectId,
    JSON.stringify(requests1).slice(0, 200));
  let poll2Finished = false;
  void poll2.then(() => { poll2Finished = true; });
  await sleep(20);
  check('集成：另一个窗口的长轮询没有被顶掉', poll2Finished === false);
  if (requests1[0]) {
    await host.dispatch('POST', '/api/aifisher/canvas/agent/external/complete', {
      clientId: 'host-win-1',
      projectId,
      requestId: requests1[0].requestId,
      result: { ok: true, revision: 'rev-window-host' },
    });
  }
  const toolResult = await withTimeout(pending, 800, null);
  check('集成：canvas_control 真的拿到了对应窗口的回执',
    toolResult?.ok === true && toolResult?.result?.revision === 'rev-window-host',
    JSON.stringify(toolResult).slice(0, 200));
  await host.dispatch('POST', '/api/aifisher/canvas/agent/external/release', { clientId: 'host-win-2', projectId: projectId2 });
  const got2 = await withTimeout(poll2, 500, null);
  check('集成：release 立即结束第二个窗口的 poll', got2?.status === 200 && JSON.parse(got2.body).length === 0,
    JSON.stringify(got2).slice(0, 180));
  await host.dispatch('POST', '/api/aifisher/canvas/agent/external/release', { clientId: 'host-win-1', projectId });
  await host.hostApi('DELETE', '/dock/presence', { sessionId: 'sess-window' });
}

// ---------------------------------------------------------------- C. 多窗口 bridge

{
  const projectMap = { 'sess-a': 'proj-a', 'sess-b': 'proj-b' };
  const bridge = lib.createCanvasBridge({
    pollTimeoutMs: 250,
    requestTimeoutMs: 1200,
    resolveProject: (sessionId) => projectMap[sessionId] ?? '',
  });

  const bridgeApi = async (subPath, body) => {
    const route = {
      handler: async (req, res) => {
        const handled = await bridge.handle(subPath, 'POST', req, res);
        if (!handled) res.end();
      },
    };
    const res = await invoke(route, 'POST', `/api/aifisher/canvas/agent/external${subPath}`, body);
    let json;
    try { json = JSON.parse(res.text); } catch { json = null; }
    return { ...res, json };
  };

  const pollA = bridgeApi('/poll', { clientId: 'win-a', projectId: 'proj-a' });
  const pollB = bridgeApi('/poll', { clientId: 'win-b', projectId: 'proj-b' });
  await sleep(15);

  const pendingA = bridge.request({ action: 'read' }, { sessionId: 'sess-a' });
  const gotA = await withTimeout(pollA, 300, null);
  check('多个窗口同时挂起 poll：sess-a 的窗口 A 先收到指令', Array.isArray(gotA?.json) && gotA.json.length === 1 && gotA.json[0].projectId === 'proj-a', JSON.stringify(gotA?.json));
  let pollBFinished = false;
  void pollB.then(() => { pollBFinished = true; });
  await sleep(30);
  check('窗口 B 的长轮询没有被 A 的 poll 顶掉', pollBFinished === false);
  if (gotA?.json?.[0]) {
    await bridgeApi('/complete', { clientId: 'win-a', projectId: 'proj-a', requestId: gotA.json[0].requestId, result: { ok: true, revision: 'ra' } });
  }
  const resultA = await withTimeout(pendingA, 300, null);
  check('窗口 A 的 complete 能唤醒等回执的工具', resultA?.revision === 'ra', JSON.stringify(resultA));

  const pendingB = bridge.request({ action: 'read' }, { sessionId: 'sess-b' });
  const gotB = await withTimeout(pollB, 300, null);
  check('sess-b 的指令只交给窗口 B', Array.isArray(gotB?.json) && gotB.json.length === 1 && gotB.json[0].projectId === 'proj-b', JSON.stringify(gotB?.json));
  if (gotB?.json?.[0]) {
    await bridgeApi('/complete', { clientId: 'win-b', projectId: 'proj-b', requestId: gotB.json[0].requestId, result: { ok: true, revision: 'rb' } });
  }
  const resultB = await withTimeout(pendingB, 300, null);
  check('窗口 B 的 complete 能唤醒等回执', resultB?.revision === 'rb');
  await bridgeApi('/release', { clientId: 'win-b', projectId: 'proj-b' });

  // 同一个项目再开一个窗口：优先仍给第一个控制窗口 win-a。
  const pollA2 = bridgeApi('/poll', { clientId: 'win-a', projectId: 'proj-a' });
  const pollA3 = bridgeApi('/poll', { clientId: 'win-a-extra', projectId: 'proj-a' });
  await sleep(15);
  const pendingA2 = bridge.request({ action: 'read' }, { sessionId: 'sess-a' });
  const gotA2 = await withTimeout(pollA2, 300, null);
  let pollA3Finished = false;
  void pollA3.then(() => { pollA3Finished = true; });
  await sleep(20);
  check('同项目多开：新窗口不抢走控制权（仍由第一个窗口收到）', Array.isArray(gotA2?.json) && gotA2.json.length === 1 && pollA3Finished === false, JSON.stringify(gotA2?.json));
  if (gotA2?.json?.[0]) {
    await bridgeApi('/complete', { clientId: 'win-a', projectId: 'proj-a', requestId: gotA2.json[0].requestId, result: { ok: true, revision: 'ra2' } });
  }
  await withTimeout(pendingA2, 300, null);

  const released = await bridgeApi('/release', { clientId: 'win-a-extra', projectId: 'proj-a' });
  const gotReleased = await withTimeout(pollA3, 300, null);
  check('release 立刻叫醒那个窗口挂起的 poll（回 []，不干等 20s）', released.status === 200 && Array.isArray(gotReleased?.json) && gotReleased.json.length === 0, JSON.stringify(gotReleased?.json));

  // 正在等回执的窗口被关闭：pending 立刻失败，而不是等满 1.2s。
  const pollC = bridgeApi('/poll', { clientId: 'win-c', projectId: 'proj-c' });
  await sleep(15);
  const pendingC = bridge.request({ action: 'read' }, { projectId: 'proj-c' });
  const gotC = await withTimeout(pollC, 300, null);
  check('无会话绑定时可按 projectId 直接路由', Array.isArray(gotC?.json) && gotC.json.length === 1 && gotC.json[0].projectId === 'proj-c', JSON.stringify(gotC?.json));
  const startedAt = Date.now();
  await bridgeApi('/release', { clientId: 'win-c', projectId: 'proj-c' });
  let pendingCCode = '';
  try { await pendingC; } catch (error) { pendingCCode = error?.code ?? ''; }
  const waited = Date.now() - startedAt;
  check('窗口关闭时，正在等回执的请求立刻失败（NO_OPEN_CANVAS）', pendingCCode === 'NO_OPEN_CANVAS' && waited < 500, `${pendingCCode} waited=${waited}ms`);

  // 没有打开对应项目时要给可读错误，而不是悄悄落到别的窗口。
  let missingProjectCode = '';
  let missingProjectMessage = '';
  try {
    await bridge.request({ action: 'read' }, { sessionId: 'sess-b' });
  } catch (error) {
    missingProjectCode = error?.code ?? '';
    missingProjectMessage = error?.message ?? '';
  }
  check('会话绑定的项目没开 → NO_OPEN_CANVAS + 可读提示', missingProjectCode === 'NO_OPEN_CANVAS' && missingProjectMessage.includes('proj-b'), `${missingProjectCode} ${missingProjectMessage}`);

  await bridgeApi('/release', { clientId: 'win-a', projectId: 'proj-a' });
  // pollA3 已被 release 叫醒、pollB 已经被 complete → 留一个短 sleep 让事件循环收尾。
  await sleep(30);
}

// ---------------------------------------------------------------- D. 撕出 / 拖回 的拖拽协议

{
  const { JSDOM } = await import('jsdom');
  const fakeTransfer = (entries = {}) => {
    const store = new Map(Object.entries(entries));
    return {
      get types() { return [...store.keys()]; },
      dropEffect: 'none',
      effectAllowed: 'none',
      setData(type, value) { store.set(type, String(value)); },
      getData(type) { return store.get(type) ?? ''; },
    };
  };

  const mainDt = fakeTransfer();
  check(
    '顶栏把手写的是 main 专用 MIME（浮窗接收器不会误认自己）',
    lib.writeCanvasWindowDrag(mainDt, 'main', { projectId: 'drag-project', title: '拖拽项目' })
      && mainDt.types.includes(lib.CANVAS_WINDOW_DRAG_MAIN_MIME)
      && !mainDt.types.includes(lib.CANVAS_WINDOW_DRAG_FLOAT_MIME),
    JSON.stringify(mainDt.types),
  );
  const floatDt = fakeTransfer();
  lib.writeCanvasWindowDrag(floatDt, 'floating', { projectId: 'drag-project', title: '拖拽项目' });
  check(
    '浮窗回拖时写 float MIME，包含 projectId / title',
    lib.hasCanvasWindowDrag(floatDt, 'floating')
      && !lib.hasCanvasWindowDrag(floatDt, 'main')
      && lib.readCanvasWindowDrag(floatDt, 'floating')?.projectId === 'drag-project'
      && lib.readCanvasWindowDrag(floatDt, 'floating')?.title === '拖拽项目',
    JSON.stringify(lib.readCanvasWindowDrag(floatDt, 'floating')),
  );
  check(
    '坏 payload / 普通文本拖拽不会被当成画布浮窗',
    lib.readCanvasWindowDrag(fakeTransfer({ 'text/plain': 'hello' }), 'floating') === null
      && lib.writeCanvasWindowDrag(fakeTransfer(), 'main', { projectId: '   ' }) === false
      && lib.readCanvasWindowDrag(fakeTransfer({ [lib.CANVAS_WINDOW_DRAG_FLOAT_MIME]: '{bad' }), 'floating') === null,
  );
  check(
    'dragend 落点：边缘外 → 分离；视口内 → 不是分离',
    lib.dragEndedOutsideViewport(0, 400, 1440, 900)
      && lib.dragEndedOutsideViewport(1600, 400, 1440, 900)
      && lib.dragEndedOutsideViewport(200, 900, 1440, 900)
      && !lib.dragEndedOutsideViewport(600, 400, 1440, 900)
      && !lib.dragEndedOutsideViewport(Number.NaN, 400, 1440, 900),
  );

  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: ORIGIN });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const dragEvent = (type, dataTransfer) => {
    const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer, configurable: true });
    return event;
  };
  const hintSelector = `[${lib.CANVAS_WINDOW_DROP_HINT_ATTR}="true"]`;
  const docked = [];
  const disposeDock = lib.installCanvasWindowDock({ onDock: (id) => docked.push(id) });

  const textOver = dragEvent('dragover', fakeTransfer({ 'text/plain': 'hello' }));
  dom.window.dispatchEvent(textOver);
  check('普通文本拖过不弹提示、不拦', textOver.defaultPrevented === false && dom.window.document.querySelector(hintSelector) === null);

  const floatOver = dragEvent('dragover', floatDt);
  dom.window.dispatchEvent(floatOver);
  const hint = dom.window.document.querySelector(hintSelector);
  check(
    '浮窗拖回主窗口 → 拦下 dragover、dropEffect=move、弹出「松开回到正常画布模式」提示',
    floatOver.defaultPrevented === true
      && floatDt.dropEffect === 'move'
      && hint !== null
      && hint.textContent.includes('松开，回到正常画布模式')
      && hint.textContent.includes('对话并排'),
    String(hint?.textContent ?? ''),
  );

  const floatDrop = dragEvent('drop', floatDt);
  dom.window.dispatchEvent(floatDrop);
  check(
    '松手 drop：回调拿到项目 id，提示层收起',
    floatDrop.defaultPrevented === true
      && docked.length === 1
      && docked[0] === 'drag-project'
      && dom.window.document.querySelector(hintSelector)?.style.display === 'none',
    JSON.stringify(docked),
  );
  disposeDock();
  const afterDispose = dragEvent('dragover', floatDt);
  dom.window.dispatchEvent(afterDispose);
  check(
    '卸载后监听 / 提示层一起移除（不残留全局 drop 拦截）',
    afterDispose.defaultPrevented === false
      && dom.window.document.querySelector(hintSelector) === null
      && docked.length === 1,
  );
  delete globalThis.window;
  delete globalThis.document;
  dom.window.close();
}

// ---------------------------------------------------------------- 收尾

try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 偶发仍占用：临时目录留给系统清 */ }

console.log(lines.join('\n'));
console.log(`SUMMARY pass=${lines.filter((line) => line.startsWith('PASS')).length} fail=${failures}`);
process.exitCode = failures === 0 ? 0 : 1;
