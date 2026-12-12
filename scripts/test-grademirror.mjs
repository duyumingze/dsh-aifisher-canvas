/**
 * 参考仿色（GradeMirror 外挂 CLI）回归 —— v1.130。
 *
 * 这套测试**不碰真的 GradeMirror**：在临时目录里造三个「假 CLI」（node 脚本），
 * 分别演正常出图 / 报错 / 只认另一种参数写法。跑的是真链路：
 *   画布路由 → 找 exe → 起进程 → 读导出 → copyFrom 落素材库 → 轮询状态
 * 所以能测到的都是用户真会踩的点：没装、路径错、参数方言不对、原片不是本机素材、
 * 一次只跑一对、取消。
 *
 * 用法：node scripts/test-grademirror.mjs   （需要先 build）
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lines = [];
let pass = 0;
let fail = 0;

function check(name, condition, extra = '') {
  if (condition) pass += 1;
  else fail += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
}

// ---------------------------------------------------------------- 假 req / res

function makeReq(method, url, body) {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')],
  );
  stream.method = method;
  stream.url = url;
  stream.headers = {};
  return stream;
}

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
  text() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
  json() {
    try {
      return JSON.parse(this.text());
    } catch {
      return {};
    }
  }
  bytes() {
    return Buffer.concat(this.chunks);
  }
}

const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-grademirror-test-'));
process.env.DSH_HOME = fakeHome;
process.env.DSH_AGENTS_HOME = join(fakeHome, 'agents-home');
delete process.env.GRADEMIRROR_CLI;

const routes = new Map();
const fakeWebServer = {
  register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  },
};
const ctxStub = {
  get(name) {
    if (name === 'webServer') return fakeWebServer;
    return undefined;
  },
  logger: { info() {}, warn() {}, error() {} },
  tools: { register: () => () => {} },
};

const hostMod = await import(`file://${join(ROOT, 'lib/index.js').replace(/\\/g, '/')}`);
hostMod.apply(ctxStub);
const canvasRoute = routes.get('/api/aifisher/canvas');

function waitForFinish(res) {
  if (res.writableFinished) return Promise.resolve();
  return new Promise((done) => res.once('finish', done));
}

async function api(method, path, body) {
  const res = new FakeResponse();
  await canvasRoute.handler(makeReq(method, `/api/aifisher/canvas${path}`, body), res);
  await waitForFinish(res);
  return res;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------- 假 CLI

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

/**
 * 三个假 CLI 共用一段骨架：
 *   doctor --json  → 回一份 JSON
 *   fit ...        → 按 --export 写出 PNG、按 --out 写出工程文件
 * 差异化靠环境变量 / 脚本变体，别在断言里依赖时钟。
 */
function writeFakeCli(name, { fail = false, slow = false, requireAlt = false } = {}) {
  const file = join(fakeHome, `${name}.mjs`);
  writeFileSync(
    file,
    `import { writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const flag = (key) => { const i = argv.indexOf(key); return i >= 0 ? argv[i + 1] : ''; };
const has = (key) => argv.includes(key);
if (argv[0] === 'doctor') {
  console.log(JSON.stringify({ ok: true, product: 'fake-grademirror', mode: has('--json') }));
  process.exit(0);
}
if (argv[0] !== 'fit') {
  console.error('unknown command: ' + argv[0]);
  process.exit(64);
}
${requireAlt ? "if (has('--backend') && !has('--execution-backend')) {\n  console.error('error: unrecognized arguments: --backend');\n  process.exit(2);\n}" : ''}
${fail ? "console.error('boom: reference unreadable');\nprocess.exit(3);" : ''}
const write = () => {
  writeFileSync(flag('--export'), Buffer.from(${JSON.stringify(PNG_BASE64)}, 'base64'));
  writeFileSync(flag('--out'), JSON.stringify({ source: flag('--source'), reference: flag('--reference'), mode: flag('--mode'), backend: flag('--backend') || flag('--execution-backend'), alpha: flag('--alpha') }));
  console.log(JSON.stringify({ ok: true, stage: 'exported', mode: flag('--mode'), backend: flag('--backend') || flag('--execution-backend') }));
  process.exit(0);
};
${slow ? 'setTimeout(write, 4000);' : 'write();'}
`,
    'utf8',
  );
  return file;
}

const okCli = writeFakeCli('fake-ok');
const failCli = writeFakeCli('fake-fail', { fail: true });
const altCli = writeFakeCli('fake-alt', { requireAlt: true });
const slowCli = writeFakeCli('fake-slow', { slow: true });

async function pollJob(jobId, timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    const res = await api('GET', `/grademirror/jobs/${jobId}`);
    const job = res.json();
    if (job.state !== 'running') return job;
    if (Date.now() - started > timeoutMs) return job;
    await sleep(120);
  }
}

async function uploadPng(projectId, name) {
  const res = await api('POST', '/media/images/annotation', {
    projectId,
    dataUrl: `data:image/png;base64,${PNG_BASE64}`,
    mode: 'draw',
    nodeId: name,
  });
  const body = res.json();
  return typeof body?.asset?.url === 'string' ? body.asset.url : '';
}

// ---------------------------------------------------------------- 用例

{
  const res = await api('GET', '/grademirror');
  const body = res.json();
  check('GET /grademirror 返回状态', res.statusCode === 200 && body.ok === true, String(res.statusCode));
  check('状态里有配置文件路径', typeof body.configPath === 'string' && body.configPath.endsWith('grademirror.json'), body.configPath);
  check('状态里带回 fitArgs 模板', Array.isArray(body.config?.fitArgs) && body.config.fitArgs[0] === 'fit');
  const status = await api('GET', '/status');
  check('/status 里有一块 gradeMirror 诊断', Boolean(status.json().gradeMirror), JSON.stringify(status.json().gradeMirror));
}

{
  const res = await api('POST', '/grademirror/config', { cliPath: okCli, mode: 'fast', backend: 'cpu' });
  const body = res.json();
  check('改配置后 found=true', res.statusCode === 200 && body.found === true, JSON.stringify(body));
  check('配置回显了假 CLI 路径', body.cliPath === okCli);
}

{
  const res = await api('POST', '/grademirror/config', { cliPath: join(fakeHome, 'nope', 'GradeMirror-CLI.exe') });
  check('路径不存在 → found=false', res.statusCode === 200 && res.json().found === false);
  await api('POST', '/grademirror/config', { cliPath: okCli });
}

{
  const res = await api('POST', '/grademirror/probe');
  const body = res.json();
  check('probe（doctor）通过', res.statusCode === 200 && body.ok === true, JSON.stringify(body));
}

{
  const source = await uploadPng('gm-proj', 'source');
  const reference = await uploadPng('gm-proj', 'reference');
  check('两张测试素材落盘', Boolean(source) && Boolean(reference), source);

  const fit = await api('POST', '/grademirror/fit', {
    projectId: 'gm-proj',
    nodeId: 'node-a',
    sourceUrl: source,
    referenceUrl: reference,
    mode: 'fast',
    backend: 'cpu',
  });
  const body = fit.json();
  check('提交仿色 → 202 + jobId', fit.statusCode === 202 && typeof body.jobId === 'string', JSON.stringify(body));
  const job = await pollJob(body.jobId);
  check('作业最终成功', job.state === 'succeeded', JSON.stringify(job));
  check('结果 URL 指向本项目素材', typeof job.url === 'string' && job.url.includes('/media/gm-proj/images/'), job.url);
  check('作业耗时字段有值', typeof job.elapsedMs === 'number' && job.elapsedMs >= 0);

  const image = await api('GET', job.url.replace('/api/aifisher/canvas', ''));
  check('结果图能取回且是 PNG', image.statusCode === 200 && image.bytes().subarray(1, 4).toString() === 'PNG', String(image.statusCode));
}

{
  const source = await uploadPng('gm-proj', 'source2');
  const reference = await uploadPng('gm-proj', 'reference2');
  await api('POST', '/grademirror/config', { cliPath: failCli });
  const fit = await api('POST', '/grademirror/fit', {
    projectId: 'gm-proj',
    sourceUrl: source,
    referenceUrl: reference,
  });
  const job = await pollJob(fit.json().jobId);
  check('CLI 报错 → 作业 failed', job.state === 'failed', JSON.stringify(job));
  check('失败原因里带 CLI 原文', typeof job.detail === 'string' && job.detail.includes('boom'), job.detail);
  await api('POST', '/grademirror/config', { cliPath: okCli });
}

{
  const source = await uploadPng('gm-proj', 'source3');
  const reference = await uploadPng('gm-proj', 'reference3');
  await api('POST', '/grademirror/config', { cliPath: altCli });
  const fit = await api('POST', '/grademirror/fit', {
    projectId: 'gm-proj',
    sourceUrl: source,
    referenceUrl: reference,
  });
  const job = await pollJob(fit.json().jobId);
  check('参数方言不符时自动换 --execution-backend 重试成功', job.state === 'succeeded', JSON.stringify(job));
  await api('POST', '/grademirror/config', { cliPath: okCli });
}

{
  const source = await uploadPng('gm-proj', 'source4');
  const bad = await api('POST', '/grademirror/fit', {
    projectId: 'gm-proj',
    sourceUrl: 'https://example.com/a.png',
    referenceUrl: source,
  });
  check('远程原片 → 422 LOCAL_ONLY', bad.statusCode === 422 && bad.json().code === 'GRADEMIRROR_LOCAL_ONLY', JSON.stringify(bad.json()));

  const missing = await api('POST', '/grademirror/fit', {
    projectId: 'gm-proj',
    sourceUrl: source,
  });
  check('缺参考 → 422', missing.statusCode === 422, String(missing.statusCode));

  const same = await api('POST', '/grademirror/fit', {
    projectId: 'gm-proj',
    sourceUrl: source,
    referenceUrl: source,
  });
  check('原片=参考 → 422 SAME_IMAGE', same.statusCode === 422 && same.json().code === 'GRADEMIRROR_SAME_IMAGE');
}

{
  const source = await uploadPng('gm-proj', 'source5');
  const reference = await uploadPng('gm-proj', 'reference5');
  await api('POST', '/grademirror/config', { cliPath: slowCli });
  const first = await api('POST', '/grademirror/fit', {
    projectId: 'gm-proj',
    sourceUrl: source,
    referenceUrl: reference,
  });
  check('慢作业已起', first.statusCode === 202, String(first.statusCode));
  const second = await api('POST', '/grademirror/fit', {
    projectId: 'gm-proj',
    sourceUrl: source,
    referenceUrl: reference,
  });
  check('同时只允许一对图 → 409 BUSY', second.statusCode === 409 && second.json().code === 'GRADEMIRROR_BUSY', JSON.stringify(second.json()));
  const cancel = await api('POST', `/grademirror/jobs/${first.json().jobId}/cancel`);
  check('取消返回 ok', cancel.statusCode === 200 && cancel.json().ok === true, JSON.stringify(cancel.json()));
  const job = await pollJob(first.json().jobId);
  check('取消后状态是 cancelled', job.state === 'cancelled', JSON.stringify(job));
  await api('POST', '/grademirror/config', { cliPath: okCli });
}

{
  const missing = await api('GET', '/grademirror/jobs/gm-nope');
  check('未知作业 → 404', missing.statusCode === 404 && missing.json().code === 'GRADEMIRROR_JOB_MISSING');
  const wrong = await api('POST', '/grademirror/fit', { nope: true });
  check('缺参数 → 422', wrong.statusCode === 422);
}

rmSync(fakeHome, { recursive: true, force: true });

for (const line of lines) console.log(line);
console.log(`SUMMARY pass=${pass} fail=${fail}`);
process.exitCode = fail === 0 ? 0 : 1;
