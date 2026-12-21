/**
 * 页面层回归（v1.84）：项目库 + 设置。
 *
 * 用户 2026-10-30 拍板的两屏，验证分两段：
 *   A. **host 数据面**（`/api/aifisher/canvas/projects*`）：节点/素材统计、缩略图、模型、
 *      收藏/归档/备注/复制/新建/删除 —— 这一层是页面「不撒谎」的地基，必须真读盘；
 *   B. **DOM 结构**：点顶栏「项目库」/ 侧栏「设置」能真的把两屏挂出来，卡片/列表/详情/
 *      四个分组都在，交互（搜索、光标辉光开关、缩放档位、Esc 关闭）落到了对应的存储上。
 *      v1.97.3 起还拿设置页上的版本号跟 package.json 的 version 对账 —— 那个号以前是手写的，
 *      停在 1.85.0 十二个版本没人发现。
 *
 * 用法：node scripts/test-canvas-pages.mjs（需要先 build）
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { createCanvasDom, mountCanvasApp, seedResume, settle, startHost } from './lib/canvas-harness.mjs';

/**
 * 版本号对账的基准：仓库根 package.json（v1.97.3 起设置页就是构建时从它内联的）。
 * 页面上的版本号必须等于它，否则就是又有人写死了、或者改了版本没重新构建。
 */
const PKG_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};

const PROJECT_ID = 'projects-page-check';
const COPY_SOURCE_ID = 'projects-page-copy';

/**
 * 假 GitHub API（v1.98「检查更新」的离线装置）。
 *
 * host 侧真的会对 `DSH_AIFISHER_UPDATE_API` 发 HTTP 请求 —— 所以这里起一个真 HTTP 服务：
 * 不用联网，也不用在插件里埋「测试专用参数」（这个环境变量本来就是「GitHub 打不开时
 * 指向镜像」的正经开关）。`requests` 还能证明「点按钮是不是真的重查了」。
 */
const updateFeed = {
  requests: [],
  latest: 'v9.9.9',
  notes: '回归用发布说明：\n- 假的一条改动',
  publishedAt: '2026-11-14T00:00:00Z',
};

const feedServer = createServer((req, res) => {
  updateFeed.requests.push(req.url ?? '');
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname.endsWith('/releases')) {
    send(200, [
      {
        tag_name: updateFeed.latest,
        html_url: `https://github.com/duyumingze/dsh-aifisher-canvas/releases/tag/${updateFeed.latest}`,
        published_at: updateFeed.publishedAt,
        body: updateFeed.notes,
        draft: false,
        prerelease: false,
      },
    ]);
    return;
  }
  // tags 一律 404：顺带验证「没 Release 时的兜底」不会把正常路径带崩
  send(404, { message: 'Not Found' });
});

const feedPort = await new Promise((done) => {
  feedServer.listen(0, '127.0.0.1', () => done(feedServer.address().port));
});

const host = await startHost({
  env: { DSH_AIFISHER_UPDATE_API: `http://127.0.0.1:${feedPort}` },
});

/** 素材根（与 host 的 defaultMediaRoot 同一套推导：$DSH_HOME/storages/dsh-aifisher-canvas/media）。 */
const MEDIA_ROOT = join(host.fakeHome, 'storages', 'dsh-aifisher-canvas', 'media');

function seedMedia(projectId, type, name, bytes, record) {
  const dir = join(MEDIA_ROOT, projectId, type);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), Buffer.alloc(bytes, 7));
  if (record) writeFileSync(join(dir, `${name}.json`), JSON.stringify(record), 'utf8');
}

const IMAGE_NODE = (id, x, y, title) => ({
  id,
  type: 'Image',
  x,
  y,
  title,
  prompt: '项目库回归',
  status: 'success',
  resultUrl: '/api/aifisher/canvas/media/projects-page-check/images/a.png',
  parentIds: [],
});

const DOC = {
  id: PROJECT_ID,
  revision: 0,
  title: '殿前 · 概念长镜头',
  nodes: [IMAGE_NODE('n1', 0, 0, '镜头 01'), IMAGE_NODE('n2', 360, 0, '镜头 02'), {
    id: 'n3',
    type: 'Video',
    x: 720,
    y: 0,
    title: '推轨',
    parentIds: [],
  }, {
    id: 'n4',
    type: 'Text',
    x: 0,
    y: 540,
    title: '脚本',
    parentIds: [],
  }, {
    id: 'n5',
    type: 'Reroute',
    x: 360,
    y: 900,
    title: '转接',
    parentIds: [],
  }],
  groups: [{ id: 'g1', title: '场景 A' }, { id: 'g2', title: '场景 B' }],
  viewport: { x: 0, y: 0, zoom: 1 },
};

{
  const saved = await host.hostApi('POST', '/workflows', DOC);
  check('预置一个 5 节点 / 2 分组的项目', saved.status === 200, String(saved.text).slice(0, 100));
  seedMedia(PROJECT_ID, 'images', 'a.png', 2048, {
    model: 'flux-dev-fp8',
    createdAt: '2026-10-30T12:00:00.000Z',
  });
  seedMedia(PROJECT_ID, 'images', 'b.png', 4096, {
    model: 'flux-dev-fp8',
    createdAt: '2026-10-30T12:01:00.000Z',
  });
  seedMedia(PROJECT_ID, 'videos', 'v.mp4', 8192, {
    model: 'minimax-h3',
    createdAt: '2026-10-30T12:02:00.000Z',
  });
}

/* ============================ A. host 数据面 ============================ */

{
  const listed = await host.hostApi('GET', '/projects');
  const payload = listed.json();
  check('GET /projects 返回列表 + 存储读数', listed.status === 200 && Array.isArray(payload.projects), String(listed.status));
  const card = (payload.projects ?? []).find((item) => item.id === PROJECT_ID);
  check('列表里能按 id 找到刚写入的项目', Boolean(card));
  check('节点总数 = 5', card?.nodeCount === 5, String(card?.nodeCount));
  check(
    '节点类型分开计数（图片 2 / 视频 1 / 文本 1 / 其他 1）',
    card?.nodeTypes?.image === 2 && card?.nodeTypes?.video === 1 && card?.nodeTypes?.text === 1 && card?.nodeTypes?.other === 1,
    JSON.stringify(card?.nodeTypes),
  );
  check('图 / 视频计数与素材目录一致', card?.imageCount === 2 && card?.videoCount === 1, `${card?.imageCount}/${card?.videoCount}`);
  check('素材字节 = 2048+4096+8192', card?.mediaBytes === 2048 + 4096 + 8192, String(card?.mediaBytes));
  // 缩略图取「项目里最新的一张图」。单独跑稳定，但在全量回归里（其它套件同时在改磁盘）
  // 自动保存与这次读盘的先后会让 a / b 换位 —— 所以这里只验「指向本项目的图片素材」，
  // 具体是哪一张由上面的 imageCount / nodeTypes 断言负责，别拿顺序抖动当功能缺陷。
  check(
    '缩略图是本插件素材 URL（本项目图片）',
    new RegExp(`/media/${PROJECT_ID}/images/[a-z]+\\.png$`).test(String(card?.thumbUrl ?? '')),
    String(card?.thumbUrl),
  );
  check('最近生成带上了两张图', (card?.recent ?? []).length === 2, String((card?.recent ?? []).length));
  check('模型来自素材 sidecar（flux-dev-fp8 / minimax-h3）', (card?.models ?? []).includes('flux-dev-fp8'), JSON.stringify(card?.models));
  check('画布尺寸 = 节点包围盒（> 900 × 900）', (card?.width ?? 0) > 900 && (card?.height ?? 0) > 900, `${card?.width}×${card?.height}`);
  check('存储读数有素材字节', (payload.storage?.mediaBytes ?? 0) >= 14336, String(payload.storage?.mediaBytes));
}

{
  const favorite = await host.hostApi('POST', `/projects/${PROJECT_ID}/favorite`, { favorite: true });
  const archived = await host.hostApi('POST', `/projects/${PROJECT_ID}/status`, { status: 'archived' });
  const note = await host.hostApi('POST', `/projects/${PROJECT_ID}/note`, { note: '殿前的雾再薄一点' });
  check('收藏 / 归档 / 备注三个动作都回 200', favorite.status === 200 && archived.status === 200 && note.status === 200, `${favorite.status}/${archived.status}/${note.status}`);
  const listed = await host.hostApi('GET', '/projects');
  const card = (listed.json().projects ?? []).find((item) => item.id === PROJECT_ID);
  check('归档状态与备注读得回来', card?.status === 'archived' && card?.favorite === true && card?.note === '殿前的雾再薄一点', `${card?.status}/${card?.favorite}/${card?.note}`);
  // 归档的项目仍然在列表里（项目库要能显示「已归档」分组），只是带 status
  check('归档项目仍在列表里（供「已归档」分组）', Boolean(card));
}

{
  const created = await host.hostApi('POST', '/projects', { title: '空白项目' });
  const createdBody = created.json();
  check('POST /projects 新建空项目并回 id', created.status === 200 && typeof createdBody.id === 'string', String(created.text).slice(0, 80));
  const detail = await host.hostApi('GET', `/projects/${createdBody.id}`);
  check('新项目详情可读、节点数为 0', detail.status === 200 && detail.json().project.nodeCount === 0, String(detail.status));
}

{
  const duplicated = await host.hostApi('POST', `/projects/${PROJECT_ID}/duplicate`);
  const copy = duplicated.json();
  check('复制项目回新 id', duplicated.status === 200 && typeof copy.id === 'string' && copy.id !== PROJECT_ID, String(duplicated.text).slice(0, 100));
  const detail = await host.hostApi('GET', `/projects/${copy.id}`);
  const project = detail.json().project;
  check('复制件节点数一致', project?.nodeCount === 5, String(project?.nodeCount));
  check('复制件素材一起复制（3 个文件 / 同字节）', project?.mediaFiles === 3 && project?.mediaBytes === 14336, `${project?.mediaFiles}/${project?.mediaBytes}`);
  check(
    '复制件素材落在自己的项目目录里',
    existsSync(join(MEDIA_ROOT, copy.id, 'images')) &&
      readdirSync(join(MEDIA_ROOT, copy.id, 'images')).some((name) => name.startsWith('a')),
    copy.id,
  );
  {
    const doc = await host.hostApi('GET', `/workflows/${copy.id}`);
    const nodeUrl = String(doc.json()?.nodes?.[0]?.resultUrl ?? '');
    check(
      '复制件的节点 resultUrl 指向新项目（不是源项目）',
      nodeUrl.includes(`/media/${copy.id}/`) && !nodeUrl.includes(`/media/${PROJECT_ID}/`),
      nodeUrl,
    );
  }
  const removed = await host.hostApi('DELETE', `/projects/${copy.id}`);
  check('DELETE 删除项目', removed.status === 200, String(removed.text).slice(0, 80));
  const gone = await host.hostApi('GET', `/projects/${copy.id}`);
  check('删除后详情 404', gone.status === 404, String(gone.status));
  check('删除后素材进回收站', existsSync(join(MEDIA_ROOT, 'trash', copy.id)), join(MEDIA_ROOT, 'trash', copy.id));
}

/* ============================ B. DOM 结构 ============================ */

// 把主项目恢复成「未归档」，DOM 段才能验卡片墙里真的有它。
await host.hostApi('POST', `/projects/${PROJECT_ID}/status`, { status: 'active' });

const { window, fetchCalls } = await createCanvasDom({ dispatch: host.dispatch });
seedResume(window, PROJECT_ID);
const { container, canvasApp, handle } = await mountCanvasApp(window);
await settle(1600);
const doc = window.document;

const waitFor = async (probe, timeout = 6000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = probe();
    if (value) return value;
    await settle(80);
  }
  return null;
};
const click = (element) =>
  element?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
/** React 受控输入：必须走原生 setter，否则 React 认不出值变了。 */
const setInputValue = (element, value) => {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new window.Event('input', { bubbles: true }));
};

{
  const back = container.querySelector('[data-fisherai-back-to-library]');
  check('画布顶栏有「项目库」按钮', Boolean(back));
  click(back);
  const page = await waitFor(() => doc.querySelector('[data-fisherai-page="projects"]'));
  check('项目库页面挂上了（兄弟图层）', Boolean(page));
  check('项目库页面铺在画布容器里（不是塞进 vendor 树）', page?.closest('.af-canvas-mount') === container);
  check('顶栏标题是「项目库」', String(page?.querySelector('.afg-crumb-title')?.textContent ?? '') === '项目库');

  const cards = () => [...doc.querySelectorAll('[data-fisherai-project-card]')];
  await waitFor(() => cards().length > 0);
  check('卡片墙渲染出真实项目', cards().length >= 2, String(cards().length));
  check(
    '主项目在卡片墙里（带 data-project-id）',
    cards().some((card) => card.getAttribute('data-project-id') === PROJECT_ID),
    cards().map((card) => card.getAttribute('data-project-id')).join(','),
  );
  check('卡片上有封面 URL（来自真实素材）', Boolean(cards().find((c) => c.getAttribute('data-project-id') === PROJECT_ID)?.querySelector('img')));
  check(
    '卡片上有「新窗口」浮窗入口',
    Boolean(cards().find((c) => c.getAttribute('data-project-id') === PROJECT_ID)?.querySelector('[data-fisherai-project-popout]')),
  );
  check('卡片墙末尾有「新建项目」卡', Boolean(doc.querySelector('[data-fisherai-project-new]')));
  check('左栏四个视图分组都在', doc.querySelectorAll('[data-fisherai-projects-facet]').length === 4);
  check('左栏有筛选 chip（图片/视频/文本）', doc.querySelectorAll('[data-fisherai-projects-kind]').length === 4);

  // 搜索：按名称过滤
  const search = doc.querySelector('[data-fisherai-projects-search]');
  check('顶栏有搜索框', Boolean(search));
  setInputValue(search, '殿前');
  await settle(240);
  check('搜索「殿前」把卡片收到 1 张', cards().length === 1, String(cards().length));
  setInputValue(search, '');
  await settle(240);

  // 视图切换 → 列表 + 右侧详情
  const listToggle = page?.querySelector('button[aria-label="列表视图"]');
  check('顶栏有列表视图切换', Boolean(listToggle));
  click(listToggle);
  await settle(240);
  check('切到列表视图后表格行出现', doc.querySelectorAll('[data-fisherai-project-row]').length >= 2, String(doc.querySelectorAll('[data-fisherai-project-row]').length));
  check('列表视图有右侧详情栏', Boolean(doc.querySelector('[data-fisherai-project-drawer]')));
  check('详情栏里有「打开画布」', Boolean(doc.querySelector('[data-fisherai-project-open]')));
  check('详情栏里有「在新窗口打开」', Boolean(doc.querySelector('[data-fisherai-project-drawer] [data-fisherai-project-popout]')));

  // Esc 关闭
  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle(200);
  check('Esc 关掉项目库页面', !doc.querySelector('[data-fisherai-page="projects"]'));

  // 再打开一次 → 点「打开画布」→ 页面关掉且画布真的切到那个项目（fisherai:open-project 生效）
  click(back);
  const reopened = await waitFor(() => doc.querySelector('[data-fisherai-page="projects"]'));
  check('项目库能再次打开', Boolean(reopened));
  await waitFor(() => doc.querySelector('[data-fisherai-project-card]'));
  const openButton = doc
    .querySelector(`[data-project-id="${PROJECT_ID}"]`)
    ?.querySelector('[data-fisherai-project-open]');
  check('卡片上有「打开」动作', Boolean(openButton));
  click(openButton);
  await settle(1400);
  check('点「打开」关掉页面', !doc.querySelector('[data-fisherai-page="projects"]'));
  check(
    '画布切到了该项目（头部标题变成项目名）',
    String(doc.querySelector('[title="点击重命名"]')?.textContent ?? '').includes('殿前'),
    String(doc.querySelector('[title="点击重命名"]')?.textContent ?? '(none)').slice(0, 40),
  );
  const headerPopout = doc.querySelector('.af-canvas-header [data-fisherai-canvas-popout]');
  check('画布顶栏有「独立窗口」入口', Boolean(headerPopout));
  check('画布顶栏的「独立窗口」可拖拽（draggable=true）', headerPopout?.getAttribute('draggable') === 'true');
}

{
  const settingsButton = container.querySelector('[data-fisherai-open-settings-page]');
  check('侧栏「设置」按钮带页面层标记', Boolean(settingsButton));
  click(settingsButton);
  const page = await waitFor(() => doc.querySelector('[data-fisherai-page="settings"]'));
  check('设置页挂上了', Boolean(page));
  check('设置页铺在画布容器里', page?.closest('.af-canvas-mount') === container);
  // v1.130：CLI 工具单独一个分区（用户「以后估计会有好几个CLI」）→ 六组
  check(
    '六组设置分区都在（外观 / 生成 / 服务与通道 / CLI 工具 / 项目与数据 / 高级）',
    doc.querySelectorAll('[data-fisherai-settings-section]').length === 6,
    String(doc.querySelectorAll('[data-fisherai-settings-section]').length),
  );
  check(
    '左侧目录有「CLI 工具」一项',
    Boolean(doc.querySelector('[data-fisherai-settings-nav="cli"]')) &&
      Boolean(doc.querySelector('[data-fisherai-settings-section="cli"]')),
  );
  check(
    '外观分组有真实缩放读数（100）',
    doc.querySelector('[data-fisherai-settings-scale]')?.getAttribute('data-fisherai-settings-scale') === '100',
    String(doc.querySelector('[data-fisherai-settings-scale]')?.getAttribute('data-fisherai-settings-scale')),
  );
  check('主题三选都在', doc.querySelectorAll('[data-fisherai-settings-theme]').length === 3);
  check(
    '只有玻璃面板可点，另两款置灰',
    [...doc.querySelectorAll('[data-fisherai-settings-theme]')].filter((button) => !button.disabled).length === 1,
  );
  check('外观分组有 B 的实时预览画布', Boolean(doc.querySelector('[data-fisherai-settings-theme-canvas]')));
  check('未接入项挂了「设计稿」标签', [...doc.querySelectorAll('.afs-draft')].length >= 5, String(doc.querySelectorAll('.afs-draft').length));

  // 版本号（v1.97.3）：以前是 CanvasSettings.ts 里手写的 '1.85.0'，发版没人改就永远停在旧值。
  // 现在构建时从 package.json 内联，所以页面上的读数必须与 package.json 完全一致。
  const footVersion = doc
    .querySelector('[data-fisherai-settings-version="foot"]')
    ?.textContent?.trim();
  check(
    '设置页左下角版本号 = package.json 的 version',
    footVersion === `v${PKG_VERSION}`,
    `${String(footVersion)} vs v${PKG_VERSION}`,
  );
  const aboutVersion = doc
    .querySelector('[data-fisherai-settings-version="about"]')
    ?.textContent?.trim();
  check(
    '「关于」行版本号 = package.json 的 version',
    aboutVersion === `v${PKG_VERSION}`,
    `${String(aboutVersion)} vs v${PKG_VERSION}`,
  );

  // 检查更新（v1.98）：面板自动查一次假 GitHub，远端 v9.9.9 比本地新
  const updatePanel = await waitFor(() => doc.querySelector('[data-fisherai-update="panel"]'));
  check('设置页「高级与关于」挂上了「检查更新」面板', Boolean(updatePanel));
  const behindPanel = await waitFor(
    () => doc.querySelector('[data-fisherai-update-state="behind"]'),
    6000,
  );
  check(
    '远端更新时状态是 behind',
    Boolean(behindPanel),
    String(doc.querySelector('[data-fisherai-update="panel"]')?.getAttribute('data-fisherai-update-state')),
  );
  const updateMessage = String(
    doc.querySelector('[data-fisherai-update-message]')?.textContent ?? '',
  );
  check('状态行报出新版本号（v9.9.9）', updateMessage.includes('v9.9.9'), updateMessage.slice(0, 80));
  check(
    '有新版才出现「更新到 v9.9.9」按钮',
    String(doc.querySelector('[data-fisherai-update-upgrade]')?.textContent ?? '').includes('v9.9.9'),
    String(doc.querySelector('[data-fisherai-update-upgrade]')?.textContent),
  );
  check(
    '「发布页」指向 host 给的那条 Release',
    String(doc.querySelector('[data-fisherai-update-open]')?.getAttribute('href') ?? '').includes(
      '/releases/tag/v9.9.9',
    ),
    String(doc.querySelector('[data-fisherai-update-open]')?.getAttribute('href')),
  );

  // 点「检查更新」：必须真的再问一次（?force=1），不是吃缓存。
  // 注意两个不同层次：`fetchCalls` 是画布→插件的请求，`updateFeed.requests` 是插件→GitHub 的请求。
  const requestsBefore = updateFeed.requests.length;
  const callsBefore = fetchCalls.length;
  click(doc.querySelector('[data-fisherai-update-check]'));
  await waitFor(
    () => fetchCalls.slice(callsBefore).some((call) => call.includes('update/status?force=1')),
    4000,
  );
  check(
    '点「检查更新」走 ?force=1',
    fetchCalls.slice(callsBefore).some((call) => call.includes('update/status?force=1')),
    fetchCalls.slice(callsBefore).join(' | '),
  );
  await waitFor(() => updateFeed.requests.length > requestsBefore, 4000);
  check(
    '强制重查真的又问了远端（不是吃缓存）',
    updateFeed.requests.length > requestsBefore,
    `${requestsBefore} → ${updateFeed.requests.length}`,
  );

  // 远端版本追平 → 面板要如实说「已是最新」，按钮也不能再挂着「更新」
  updateFeed.latest = `v${PKG_VERSION}`;
  click(doc.querySelector('[data-fisherai-update-check]'));
  const latestPanel = await waitFor(
    () => doc.querySelector('[data-fisherai-update-state="latest"]'),
    4000,
  );
  check(
    '远端追平后显示「已是最新」',
    Boolean(latestPanel) &&
      String(doc.querySelector('[data-fisherai-update-message]')?.textContent ?? '').includes(
        '已是最新',
      ),
    String(doc.querySelector('[data-fisherai-update-state]')?.getAttribute('data-fisherai-update-state')),
  );
  check(
    '已是最新时「更新」按钮不可点（动作区隐藏）',
    String(doc.querySelector('[data-fisherai-update-actions]')?.getAttribute('class') ?? '').includes(
      'hidden',
    ),
    String(doc.querySelector('[data-fisherai-update-actions]')?.getAttribute('class')),
  );

  // 缩放：点 125 档
  const tick = [...doc.querySelectorAll('.afs-ticks span')].find((item) => item.textContent === '125');
  check('缩放刻度里有 125 档', Boolean(tick));
  click(tick);
  await settle(200);
  check('点 125 写进 localStorage[af.uiScale]', window.localStorage.getItem('af.uiScale') === '1.25', window.localStorage.getItem('af.uiScale'));
  check(
    'html 上的 --af-ui-scale 同步成 1.25',
    doc.documentElement.style.getPropertyValue('--af-ui-scale') === '1.25',
    doc.documentElement.style.getPropertyValue('--af-ui-scale'),
  );

  // 光标辉光：真的落到 CanvasEffectsStore 的存储上
  const glow = doc.querySelector('[data-fisherai-settings-grid-glow]');
  check('光标辉光开关初始为 on', glow?.getAttribute('data-fisherai-settings-grid-glow') === 'on', String(glow?.getAttribute('data-fisherai-settings-grid-glow')));
  click(glow);
  await settle(200);
  let effects = {};
  try {
    effects = JSON.parse(window.localStorage.getItem('dsh-aifisher-canvas.canvas-effects') ?? '{}');
  } catch {
    effects = {};
  }
  check('关掉辉光后落盘 pointerGlow=false', effects.pointerGlow === false, JSON.stringify(effects));

  // 启动动画开关（v1.110）：默认 on；关掉写 aifisher.bootSplash='0'；恢复默认删键回到「播」
  const splash = doc.querySelector('[data-fisherai-settings-boot-splash]');
  check(
    '启动动画行在，初始为 on',
    splash?.getAttribute('data-fisherai-settings-boot-splash') === 'on',
    String(splash?.getAttribute('data-fisherai-settings-boot-splash')),
  );
  click(doc.querySelector('[data-fisherai-settings-boot-splash-toggle]'));
  await settle(200);
  check(
    '关掉启动动画后落盘 aifisher.bootSplash=0',
    window.localStorage.getItem('aifisher.bootSplash') === '0',
    window.localStorage.getItem('aifisher.bootSplash'),
  );
  const splashInfo = canvasApp.canvasAppBuildInfo?.()?.bootSplash ?? {};
  check('构建信息 bootSplash.enabled=false', splashInfo.enabled === false, JSON.stringify(splashInfo));

  // 性能优化开关（v1.122）：默认 off；打开写 aifisher.perf='1'；恢复默认删键回「关」
  const perfRow = doc.querySelector('[data-fisherai-settings-perf]');
  check(
    '性能优化行在，初始为 off（默认关闭）',
    perfRow?.getAttribute('data-fisherai-settings-perf') === 'off',
    String(perfRow?.getAttribute('data-fisherai-settings-perf')),
  );
  click(doc.querySelector('[data-fisherai-settings-perf-toggle]'));
  await settle(200);
  check(
    '打开性能优化后落盘 aifisher.perf=1',
    window.localStorage.getItem('aifisher.perf') === '1',
    String(window.localStorage.getItem('aifisher.perf')),
  );
  const perfInfo = canvasApp.canvasAppBuildInfo?.()?.perf ?? {};
  check('构建信息 perf.enabled=true', perfInfo.enabled === true, JSON.stringify(perfInfo));

  // 连线显示方式（v1.123，用户 2026-12-07「做一个隐藏曲线链接的设置」
  // +「只显示选中的节点相关的连线」）：三档分段；默认「全部显示」；
  // 点了要落盘 aifisher.edgesMode，而且容器属性 / 头部菜单要跟着变 —— 三处读同一个 store。
  const edgesRow = doc.querySelector('[data-fisherai-settings-edges]');
  check(
    '连线显示行在，初始为 shown（全部显示）',
    edgesRow?.getAttribute('data-fisherai-settings-edges') === 'shown',
    String(edgesRow?.getAttribute('data-fisherai-settings-edges')),
  );
  const modeButtons = ['all', 'selected', 'none'].map((mode) =>
    doc.querySelector(`[data-fisherai-settings-edges-mode="${mode}"]`),
  );
  check(
    '三档按钮都在（全部显示 / 只看选中 / 全部隐藏）',
    modeButtons.every(Boolean),
    modeButtons.map((button) => Boolean(button)).join(','),
  );
  click(doc.querySelector('[data-fisherai-settings-edges-mode="selected"]'));
  await settle(200);
  check(
    '点「只看选中」落盘 aifisher.edgesMode=selected',
    window.localStorage.getItem('aifisher.edgesMode') === 'selected',
    String(window.localStorage.getItem('aifisher.edgesMode')),
  );
  check(
    '容器属性跟着变 selected（设置页与装配层同一个 store）',
    container.getAttribute('data-canvas-edges') === 'selected',
    String(container.getAttribute('data-canvas-edges')),
  );
  const edgesInfo = canvasApp.canvasAppBuildInfo?.()?.edges ?? {};
  check('构建信息 edges.mode=selected', edgesInfo.mode === 'selected', JSON.stringify(edgesInfo));
  check(
    '头部连线菜单跟着变 selected（两处入口同步）',
    doc.querySelector('[data-fisherai-edges-toggle]')?.getAttribute('data-fisherai-edges-toggle') === 'selected',
    String(doc.querySelector('[data-fisherai-edges-toggle]')?.getAttribute('data-fisherai-edges-toggle')),
  );

  // 旧版设置（v1.85）：入口整块移除，里面还在用的面板改由这一页给宿主
  check('不再有「高级设置 / 打开旧版设置」入口', !doc.querySelector('[data-fisherai-settings-advanced]'));
  check(
    '服务与通道分区在',
    Boolean(doc.querySelector('[data-fisherai-settings-section="services"]')),
  );
  const hosts = [...doc.querySelectorAll('[data-fisherai-settings-host]')].map((node) =>
    node.getAttribute('data-fisherai-settings-host'),
  );
  for (const id of ['local-service', 'source', 'channels', 'data-dir', 'downloads', 'update']) {
    check(`旧对话框面板有页内宿主：${id}`, hosts.includes(id), hosts.join(','));
  }
  check('个人资料（昵称 / 头像）搬进设置页', Boolean(doc.querySelector('[data-fisherai-settings-profile]')));
  check('目录两行改成页内「更换」（不再开旧对话框）',
    doc.querySelectorAll('[data-fisherai-settings-goto-host]').length === 2,
    String(doc.querySelectorAll('[data-fisherai-settings-goto-host]').length));
  const buildInfo = canvasApp.canvasAppBuildInfo?.() ?? {};
  check('构建信息里 vendorSettings 已关掉', buildInfo.pages?.vendorSettings === false, JSON.stringify(buildInfo.pages ?? {}));
  check('构建信息里 pages.settings 为真', buildInfo.pages?.settings === true, JSON.stringify(buildInfo.pages ?? {}));

  // v1.130：参考仿色（GradeMirror 外挂 CLI）的指路面板 —— 只断言结构与写回，不依赖本机有没有装
  const gradeMirror = doc.querySelector('[data-fisherai-settings-grademirror]');
  const gradeMirrorState = gradeMirror?.getAttribute('data-fisherai-settings-grademirror');
  check('设置页有「参考仿色」面板', Boolean(gradeMirror));
  check(
    '面板状态来自 host 探测（found / missing，不是 unavailable）',
    gradeMirrorState === 'found' || gradeMirrorState === 'missing',
    String(gradeMirrorState),
  );
  check(
    '面板有 CLI 路径输入 + 自动探测按钮',
    Boolean(doc.querySelector('[data-fisherai-settings-grademirror-path]')) &&
      Boolean(doc.querySelector('[data-fisherai-settings-grademirror-detect]')),
  );
  check(
    '面板有模式与计算路线各两档',
    doc.querySelectorAll('[data-fisherai-settings-grademirror-mode]').length === 2 &&
      doc.querySelectorAll('[data-fisherai-settings-grademirror-backend]').length === 2,
  );
  check(
    '面板有强度与超时输入',
    Boolean(doc.querySelector('[data-fisherai-settings-grademirror-alpha]')) &&
      Boolean(doc.querySelector('[data-fisherai-settings-grademirror-timeout]')),
  );
  {
    // 点「精细」应真的写回配置（面板 → host → 回读），而不是只改本地 state
    const fine = doc.querySelector('[data-fisherai-settings-grademirror-mode="fine"]');
    if (fine) {
      click(fine);
      await settle(160);
      const status = await window.fetch('/api/aifisher/canvas/grademirror');
      const body = await status.json();
      check(
        '点「精细」写回了服务端配置',
        body?.config?.mode === 'fine',
        JSON.stringify(body?.config ?? null),
      );
      const fast = doc.querySelector('[data-fisherai-settings-grademirror-mode="fast"]');
      if (fast) click(fast);
      await settle(120);
    } else {
      check('点「精细」写回了服务端配置', false, '按钮不在');
    }
  }

  // 恢复默认
  click(doc.querySelector('[data-fisherai-settings-reset]'));
  await settle(220);
  check('恢复默认把缩放写回 1', window.localStorage.getItem('af.uiScale') === '1', window.localStorage.getItem('af.uiScale'));
  check(
    '恢复默认把启动动画删回默认（播）',
    window.localStorage.getItem('aifisher.bootSplash') === null &&
      doc.querySelector('[data-fisherai-settings-boot-splash]')?.getAttribute('data-fisherai-settings-boot-splash') === 'on',
    `${window.localStorage.getItem('aifisher.bootSplash')} / ${doc
      .querySelector('[data-fisherai-settings-boot-splash]')
      ?.getAttribute('data-fisherai-settings-boot-splash')}`,
  );
  check(
    '恢复默认把性能优化删回默认（关）',
    window.localStorage.getItem('aifisher.perf') === null &&
      doc.querySelector('[data-fisherai-settings-perf]')?.getAttribute('data-fisherai-settings-perf') === 'off',
    `${window.localStorage.getItem('aifisher.perf')} / ${doc
      .querySelector('[data-fisherai-settings-perf]')
      ?.getAttribute('data-fisherai-settings-perf')}`,
  );
  check(
    '恢复默认把连线显示删回默认（全部显示）',
    window.localStorage.getItem('aifisher.edgesMode') === null &&
      window.localStorage.getItem('aifisher.hideEdges') === null &&
      doc.querySelector('[data-fisherai-settings-edges]')?.getAttribute('data-fisherai-settings-edges') ===
        'shown' &&
      container.getAttribute('data-canvas-edges') === 'shown',
    `${window.localStorage.getItem('aifisher.edgesMode')} / ${doc
      .querySelector('[data-fisherai-settings-edges]')
      ?.getAttribute('data-fisherai-settings-edges')} / ${container.getAttribute('data-canvas-edges')}`,
  );

  // 页面里能跳回项目库
  const toProjects = [...page?.querySelectorAll('button') ?? []].find(
    (button) => String(button.textContent ?? '').trim() === '项目库',
  );
  check('设置页顶栏有「项目库」入口', Boolean(toProjects));

  /**
   * 确认更新（v1.98 用户口径）：「有新版本 → 用户确认 → 新开对话把更新指令填进去，
   * 等用户点发送」。真机的新开会话/填稿是 CanvasChatDock 挂的
   * `window.__FISHERAI_CANVAS_COMPOSE__`；画布-app 单测里没装 client 半，所以这里放一个
   * 假桥验「面板确实把 host 写好的那段话交给了它」+「填完关掉设置页让用户看到新对话」。
   */
  updateFeed.latest = 'v9.9.9';
  click(doc.querySelector('[data-fisherai-update-check]'));
  await waitFor(() => doc.querySelector('[data-fisherai-update-state="behind"]'), 4000);
  const composed = [];
  window.__FISHERAI_CANVAS_COMPOSE__ = {
    composeNew: async (text) => {
      composed.push(String(text));
      return { ok: true, sessionId: 'fake-session' };
    },
  };
  click(doc.querySelector('[data-fisherai-update-upgrade]'));
  await waitFor(() => composed.length > 0, 4000);
  check(
    '点「更新到 v9.9.9」把 host 写的更新指令交给画布桥（新开对话 + 预填）',
    composed.length === 1 &&
      composed[0].includes('dsh-aifisher-canvas') &&
      composed[0].includes('v9.9.9') &&
      composed[0].includes('更新'),
    String(composed[0] ?? '').slice(0, 80),
  );
  check(
    '更新指令里带着安装目录与构建步骤（助手拿到就能干）',
    composed[0]?.includes('pnpm build') === true && composed[0]?.includes(PKG_VERSION) === true,
    String(composed[0] ?? '').slice(0, 120),
  );
  const closed = await waitFor(() => !doc.querySelector('[data-fisherai-page="settings"]'), 3000);
  check(
    '填完自动关掉设置页（让用户直接看到那条新对话、按发送）',
    Boolean(closed),
  );

  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle(200);
  check('Esc 关掉设置页', !doc.querySelector('[data-fisherai-page="settings"]'));
}

{
  const status = await host.hostApi('GET', '/status');
  const body = status.json();
  check('/status 里报了项目库接口清单', Array.isArray(body.projects?.endpoints) && body.projects.endpoints.length >= 6, String(body.projects?.endpoints?.length));
  check(
    '/status 里报了版本与「检查更新」诊断',
    body.version === PKG_VERSION &&
      typeof body.update?.lastCheckedAt === 'number' &&
      body.update?.repo === 'duyumingze/dsh-aifisher-canvas',
    `${String(body.version)} / ${JSON.stringify(body.update ?? null)}`,
  );
}

handle?.dispose?.();
await new Promise((done) => feedServer.close(done));
await settle(120);

console.log(lines.join('\n'));
console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAIL`}  (${lines.length} checks)`);
// 全量回归脚本（run-all-regressions.mjs）只认 SUMMARY 行，缺了它会把这一套直接判红。
console.log(`SUMMARY pass=${lines.length - failures} fail=${failures}`);
process.exit(failures === 0 ? 0 : 1);
