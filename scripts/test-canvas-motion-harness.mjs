/**
 * 「启动帧驭」按钮回归（v1.162）。
 *
 * 守三块：
 *   1. host 路由 POST /motion-harness/open 会调 `mh studio home --no-browser --output-format json`
 *      （用假 CLI，不碰真机安装），只把回环 http(s) 的 url 交回前端；
 *      非零退出 / 没有 url / 非回环地址 / 找不到 mh 都有可读的 code + error；
 *   2. 并发两次（连点 / 两个窗口）只起一次 mh，拿到同一份回执；
 *   3. 画布底部真的渲染了「启动帧驭」胶囊（不是在顶栏），点它：
 *      先 call host → 再 window.open(url) → 提示条（role=status）里永远带可点的回退链接；
 *      启动中 disabled + aria-busy；失败显示 role=alert 且不 window.open；
 *      成功后按钮恢复可点，提示条能关掉。
 *
 * 用法：node scripts/test-canvas-motion-harness.mjs （需要先 build）
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCanvasDom,
  mountCanvasApp,
  seedResume,
  settle,
  startHost,
} from './lib/canvas-harness.mjs';

const lines = [];
let failures = 0;
function check(name, condition, extra = '') {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
}

async function waitFor(probe, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await probe();
    if (last) return last;
    await settle(60);
  }
  return last;
}

const HOME = 'http://127.0.0.1:55063/home/fake-token/';
const fakeDir = mkdtempSync(join(tmpdir(), 'dsh-motion-harness-test-'));
const logPath = join(fakeDir, 'mh-calls.jsonl');
const fakeCli = join(fakeDir, 'fake-mh.mjs');

// 假 mh：只模拟 `studio home --no-browser --output-format json`；模式用环境变量切。
writeFileSync(
  fakeCli,
  [
    "import { appendFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    "appendFileSync(process.env.FAKE_MH_LOG, JSON.stringify({ args, at: Date.now() }) + '\\n');",
    "const mode = process.env.FAKE_MH_MODE ?? 'ok';",
    "const delay = Number(process.env.FAKE_MH_DELAY_MS ?? 0);",
    'if (delay > 0) await new Promise((done) => setTimeout(done, delay));',
    "if (mode === 'fail') { console.error('fake-mh: studio home failed on purpose'); process.exit(2); }",
    "if (mode === 'badurl') { console.log(JSON.stringify({ url: 'https://example.com/studio/' })); process.exit(0); }",
    "if (mode === 'nourl') { console.log(JSON.stringify({ ok: true, next: 'nothing here' })); process.exit(0); }",
    'console.log(JSON.stringify({ url: process.env.FAKE_MH_URL ?? ' + JSON.stringify(HOME) + ' }));',
  ].join('\n'),
  'utf8',
);

process.env.FAKE_MH_LOG = logPath;
process.env.FAKE_MH_MODE = 'ok';
process.env.FAKE_MH_DELAY_MS = '0';

function calls() {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const host = await startHost({ env: { MOTIONHARNESS_CLI: fakeCli } });

// ---------------------------------------------------------------- 1. host 路由

{
  const status = await host.hostApi('GET', '/motion-harness/status');
  const body = status.json();
  check('GET /motion-harness/status 报告找到了 mh（假 CLI）',
    status.status === 200 && body.ok === true && body.installed === true && body.cli === fakeCli,
    JSON.stringify(body));

  const before = calls().length;
  const opened = await host.hostApi('POST', '/motion-harness/open');
  const openedBody = opened.json();
  check('POST /motion-harness/open 回 200 + 本机 Studio 地址',
    opened.status === 200 && openedBody.ok === true && openedBody.url === HOME,
    JSON.stringify(openedBody));
  check('host 真的调用了 mh studio home --no-browser --output-format json',
    calls().length === before + 1 &&
      JSON.stringify(calls().at(-1)?.args) ===
        JSON.stringify(['studio', 'home', '--no-browser', '--output-format', 'json']),
    JSON.stringify(calls().at(-1)?.args));
  check('没有要求 mh 自己开浏览器（--no-browser 在）', calls().at(-1)?.args.includes('--no-browser'));

  const wrongMethod = await host.hostApi('GET', '/motion-harness/open');
  check('GET /motion-harness/open 回 405（不会因为误点 GET 就起进程）',
    wrongMethod.status === 405 && wrongMethod.json().code === 'METHOD_NOT_ALLOWED',
    String(wrongMethod.status));

  process.env.FAKE_MH_MODE = 'fail';
  const failed = await host.hostApi('POST', '/motion-harness/open');
  const failedBody = failed.json();
  check('mh 非零退出 → 502 MOTIONHARNESS_LAUNCH_FAILED，error 带原文',
    failed.status === 502 &&
      failedBody.code === 'MOTIONHARNESS_LAUNCH_FAILED' &&
      /studio home failed on purpose/.test(String(failedBody.error)),
    JSON.stringify(failedBody));

  process.env.FAKE_MH_MODE = 'badurl';
  const badUrl = await host.hostApi('POST', '/motion-harness/open');
  check('mh 返回非回环地址 → 502 MOTIONHARNESS_BAD_URL（绝不把它交给 window.open）',
    badUrl.status === 502 && badUrl.json().code === 'MOTIONHARNESS_BAD_URL',
    JSON.stringify(badUrl.json()));

  process.env.FAKE_MH_MODE = 'nourl';
  const noUrl = await host.hostApi('POST', '/motion-harness/open');
  check('mh 没回 url → 502 MOTIONHARNESS_BAD_OUTPUT',
    noUrl.status === 502 && noUrl.json().code === 'MOTIONHARNESS_BAD_OUTPUT',
    JSON.stringify(noUrl.json()));

  // 找不到 mh：显式环境变量指向不存在的文件（不回落去用本机真装的那份）。
  process.env.FAKE_MH_MODE = 'ok';
  const realCli = process.env.MOTIONHARNESS_CLI;
  process.env.MOTIONHARNESS_CLI = join(fakeDir, 'missing', 'mh.exe');
  const missing = await host.hostApi('POST', '/motion-harness/open');
  const missingBody = missing.json();
  check('没有 mh → 501 MOTIONHARNESS_NOT_FOUND，并告诉用户怎么装 / 怎么指路径',
    missing.status === 501 &&
      missingBody.code === 'MOTIONHARNESS_NOT_FOUND' &&
      /@motionharness\/cli/.test(String(missingBody.error)) &&
      /MOTIONHARNESS_CLI/.test(String(missingBody.error)),
    JSON.stringify(missingBody).slice(0, 200));
  check('显式指错的路径会出现在 error 里（不会悄悄换个安装）',
    /missing/.test(String(missingBody.error)), String(missingBody.error).slice(-80));
  process.env.MOTIONHARNESS_CLI = realCli;

  // 并发两次只起一次 mh（单飞）。
  process.env.FAKE_MH_DELAY_MS = '450';
  const beforeConcurrent = calls().length;
  const [a, b] = await Promise.all([
    host.hostApi('POST', '/motion-harness/open'),
    host.hostApi('POST', '/motion-harness/open'),
  ]);
  check('并发两次 POST 都拿到同一份 200 回执',
    a.status === 200 && b.status === 200 && a.json().url === HOME && b.json().url === HOME);
  check('并发两次只起了 1 个 mh 进程（单飞）',
    calls().length === beforeConcurrent + 1,
    `newCalls=${calls().length - beforeConcurrent}`);
  process.env.FAKE_MH_DELAY_MS = '0';
}

// ---------------------------------------------------------------- 2. 画布底部按钮

const PROJECT_ID = 'proj-motion-harness';
const seed = {
  id: PROJECT_ID,
  revision: 0,
  title: '启动帧驭回归',
  nodes: [
    {
      id: 'node-motion-1',
      type: 'Image',
      x: 0,
      y: 0,
      prompt: '启动帧驭回归',
      status: 'idle',
      imageModel: '豆包图片5.0-pro(方舟直连)',
      imageMode: 'text-to-image',
      aspectRatio: '16:9',
      resolution: '1K',
      parentIds: [],
      projectId: PROJECT_ID,
      width: 224,
      height: 209,
      generateCount: 1,
      watermark: false,
    },
  ],
  groups: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};
const saved = await host.hostApi('POST', '/workflows', seed);
check('预置回归项目写入本地后端', saved.status === 200, String(saved.text).slice(0, 100));
const callsBeforeUi = calls().length;

const { window } = await createCanvasDom({ dispatch: host.dispatch });
const openedCalls = [];
window.open = (...args) => {
  openedCalls.push(args);
  return null; // 和 Electron 的 setWindowOpenHandler({action:'deny'}) 一样：开是开了，但返回 null
};
seedResume(window, PROJECT_ID);
const { container, handle } = await mountCanvasApp(window);
await settle(1500);

const launchButton = () =>
  container.querySelector('[data-fisherai-motion-harness-launch="true"]');
const noticeNode = (kind) =>
  container.querySelector(
    kind
      ? `[data-fisherai-motion-harness-notice="${kind}"]`
      : '[data-fisherai-motion-harness-notice]',
  );
const click = (el) => {
  el?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
};

{
  const button = launchButton();
  check('画布底部渲染了「启动帧驭」按钮', Boolean(button));
  check(
    '按钮带 aria-label=启动帧驭 + data-fisherai-motion-harness-launch',
    button?.getAttribute('aria-label') === '启动帧驭' &&
      button?.getAttribute('data-fisherai-motion-harness-launch') === 'true',
  );
  check('按钮文字是「启动帧驭」', /启动帧驭/.test(String(button?.textContent ?? '')),
    String(button?.textContent ?? ''));
  check(
    'tooltip/title 说清是启动帧驭 MotionHarness 的本机 Studio',
    /启动帧驭 MotionHarness/.test(String(button?.getAttribute('title') ?? '')) &&
      /Studio/.test(String(button?.getAttribute('title') ?? '')),
    String(button?.getAttribute('title') ?? ''),
  );
  const header = container.querySelector('.af-canvas-header');
  check('按钮不在顶部拥挤的 header 里（底部工具带才有位置）',
    Boolean(button) && !header?.contains(button) && container.contains(button));
  check(
    '按钮在底部、分镜右侧（left: calc(50% + 62px) / bottom: 24）',
    String(button?.style.left).includes('50%') &&
      String(button?.style.left).includes('62px') &&
      String(button?.style.bottom) === '24px' &&
      String(button?.style.position) === 'absolute',
    JSON.stringify({ left: button?.style.left, bottom: button?.style.bottom }),
  );
  check('未点击前不会自己起 mh，也不 window.open',
    calls().length === callsBeforeUi && openedCalls.length === 0,
    `calls=${calls().length} opens=${openedCalls.length}`);
  check('未点击前没有残留提示条', noticeNode() === null);
}

// 点一次：成功 → window.open(url) + role=status 提示（里面永远有可点的回退链接）
{
  process.env.FAKE_MH_MODE = 'ok';
  process.env.FAKE_MH_DELAY_MS = '0';
  const before = calls().length;
  click(launchButton());
  await waitFor(() => openedCalls.length === 1, 8000);
  check('点「启动帧驭」→ 先向 host 要地址（新的 1 次 mh 调用）', calls().length === before + 1);
  check('再 window.open(本机 Studio 地址, _blank, noopener/noreferrer)',
    openedCalls.length === 1 &&
      openedCalls[0][0] === HOME &&
      openedCalls[0][1] === '_blank' &&
      /noopener/.test(String(openedCalls[0][2] ?? '')) &&
      /noreferrer/.test(String(openedCalls[0][2] ?? '')),
    JSON.stringify(openedCalls));
  const notice = await waitFor(() => noticeNode('ok'), 4000);
  check('成功提示是 role=status（读屏会播报）', notice?.getAttribute('role') === 'status');
  check('成功提示写着「帧驭 Studio 已启动」', /帧驭 Studio 已启动/.test(String(notice?.textContent ?? '')),
    String(notice?.textContent ?? '').slice(0, 120));
  const link = notice?.querySelector('a');
  check('成功提示里永远带「在浏览器打开」的回退链接（弹窗被拦也能开）',
    link?.getAttribute('href') === HOME &&
      link?.getAttribute('target') === '_blank' &&
      /noopener/.test(String(link?.getAttribute('rel') ?? '')) &&
      /点这里打开/.test(String(link?.textContent ?? '')),
    JSON.stringify({ href: link?.getAttribute('href'), rel: link?.getAttribute('rel') }));
  check('成功后按钮恢复可点（未 disabled / 未 aria-busy）',
    launchButton()?.disabled === false && !launchButton()?.hasAttribute('aria-busy'));

  click(notice?.querySelector('[aria-label="关闭帧驭提示"]'));
  await settle(100);
  check('点关闭能收起提示条', noticeNode() === null);
}

// 启动中：disabled + aria-busy + 文案「启动中…」，且连点只发一次请求
{
  process.env.FAKE_MH_MODE = 'ok';
  process.env.FAKE_MH_DELAY_MS = '700';
  const before = calls().length;
  const opensBefore = openedCalls.length;
  click(launchButton());
  const busy = await waitFor(
    () => launchButton()?.getAttribute('aria-busy') === 'true',
    3000,
  );
  check('启动中按钮 aria-busy=true 且 disabled', busy === true && launchButton()?.disabled === true);
  check('启动中文案是「启动中…」', /启动中…/.test(String(launchButton()?.textContent ?? '')),
    String(launchButton()?.textContent ?? ''));
  click(launchButton()); // disabled + busyRef 双重挡住
  await waitFor(() => openedCalls.length === opensBefore + 1, 9000);
  check('启动中再点一次不会多起 mh / 多开窗口',
    calls().length === before + 1 && openedCalls.length === opensBefore + 1,
    `newCalls=${calls().length - before} newOpens=${openedCalls.length - opensBefore}`);
  await waitFor(
    () => launchButton()?.getAttribute('aria-busy') !== 'true',
    4000,
  );
  check('启动完成后按钮恢复可点', launchButton()?.disabled === false);
  click(noticeNode()?.querySelector('[aria-label="关闭帧驭提示"]'));
  await settle(100);
  process.env.FAKE_MH_DELAY_MS = '0';
}

// 失败：role=alert + 可读错误，不 window.open
{
  process.env.FAKE_MH_MODE = 'fail';
  const opensBefore = openedCalls.length;
  click(launchButton());
  const error = await waitFor(() => noticeNode('error'), 8000);
  check('失败提示是 role=alert', error?.getAttribute('role') === 'alert');
  check(
    '失败文案把 mh 的退出码与原因原样告诉用户（不是只弹一个「启动失败」）',
    /mh 退出码 2/.test(String(error?.textContent ?? '')) &&
      /studio home failed on purpose/.test(String(error?.textContent ?? '')),
    String(error?.textContent ?? '').slice(0, 180),
  );
  check('失败时不会 window.open', openedCalls.length === opensBefore);
  check('失败后按钮仍可再次点', launchButton()?.disabled === false);
  check('错误提示有可点的关闭按钮', Boolean(error?.querySelector('[aria-label="关闭帧驭提示"]')));
  click(error?.querySelector('[aria-label="关闭帧驭提示"]'));
  await settle(100);
  process.env.FAKE_MH_MODE = 'ok';
}

check('整个过程中只 window.open 了 host 返回的同一个本机 Studio 地址',
  openedCalls.length > 0 && openedCalls.every((call) => call[0] === HOME));
check('没有把假 CLI 的失败输出 / 非回环地址交给 window.open',
  openedCalls.every((call) => !/example\.com/.test(String(call[0]))));

handle.dispose();
await settle(100);

const pass = lines.filter((line) => line.startsWith('PASS')).length;
lines.push('');
lines.push(`SUMMARY pass=${pass} fail=${failures}`);
console.log(lines.join('\n'));
try {
  rmSync(fakeDir, { recursive: true, force: true });
} catch {
  /* 临时目录清不掉不影响结论 */
}
process.exit(failures === 0 ? 0 : 1);
