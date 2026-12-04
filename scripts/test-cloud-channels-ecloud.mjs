/**
 * 「移动云 MoMA（cmecloud）方言」回归（scripts/test-cloud-channels-ecloud.mjs）。
 *
 * 起因（2026-12-04，用户原话「帮我接一下这个网站的模型」＋
 * https://ecloud.10086.cn/api/page/maas/moma/modelSquare/modelSquareDetails?modelName=AICC-doubao-seedance-2.0 ）：
 *
 *   POST {网关}/api/v3/contents/generations/tasks
 *   { model:'doubao-seedance-2.0',
 *     content:[{type:'text',text},
 *              {type:'image_url', image_url:{url}, role:'first_frame'|'last_frame'|'reference_image'}],
 *     resolution:'480p|720p|1080p', ratio:'16:9|…|adaptive', duration:4–15,
 *     generate_audio, watermark }
 *   → { id, model }
 *   GET  {网关}/api/v3/contents/generations/tasks/{id}
 *   → { id, status:'queued|running|succeeded|failed|cancelled|expired',
 *       content:{ video_url }, error:{ code, message } }
 *
 * 这套与方舟同源但**网关/模型 ID 都不同**，而配错的表现是 400/403/404 或「跑完没结果」。
 * 所以这里用真 HTTP 的假上游把六件事钉死：
 *   ① 路径、鉴权头、没有 X-ModelScope-Async-Mode；
 *   ② content[] 的形状与 role（首帧 / 尾帧 / 参考图三套互斥场景）；
 *   ③ baseUrl 带不带 /api/v3 都能拼对（不叠两层、也不漏前缀）；
 *   ④ 档位/时长/宽高比按模型表夹（duration 3 → 4、4K → 1080p、adaptive 原样）；
 *   ⑤ 结果从 content.video_url 认出来并落素材库；failed / expired 都当失败报出来；
 *   ⑥ 图像/文本节点打到 ecloud 通道时给可操作的 422（这条通道只翻了视频）。
 *
 * 用法：node scripts/test-cloud-channels-ecloud.mjs   （需要先 pnpm build）
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startHost, ROOT } from './lib/canvas-harness.mjs';

let pass = 0;
let fail = 0;
const failures = [];

function check(name, ok, extra = '') {
  if (ok) {
    pass += 1;
    console.log(`PASS  ${name}${extra ? `  [${extra}]` : ''}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`FAIL  ${name}${extra ? `  [${extra}]` : ''}`);
  }
}

/** 1x1 透明 PNG（真字节：验落盘的确实是上游给的那张图）。 */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);
/** 第二张图（与上面字节不同）：画布侧按字节去重，两张一样的图会被折成一张。 */
const PNG_BYTES_2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const PNG_DATA_URL_2 = `data:image/png;base64,${PNG_BYTES_2.toString('base64')}`;
/** 假 mp4：只要不是 HTML，host 就会按视频落盘。 */
const MP4_BYTES = Buffer.from('FAKE-MP4-BYTES-0123456789-abcdefghijklmnop');

const MODEL_ID = 'doubao-seedance-2.0';
const CHANNEL_ID = 'ecloud';
const CHANNEL_LABEL = '移动云回归';
const MODEL_NAME = `${CHANNEL_LABEL} · ${MODEL_ID}`;
const SUBMIT_PATH = '/api/v3/contents/generations/tasks';
const OK_TASK = 'cgt-ok';
const BAD_TASK = 'cgt-bad';
const EXPIRED_TASK = 'cgt-exp';

const received = [];
let submitCount = 0;
/** 任务 → 已经被轮询几次（第一次给 running，之后给收尾，验「没把 running 当结果」）。 */
const pollCounts = new Map();

const upstream = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }
    received.push({ url: req.url, method: req.method, headers: req.headers, body });

    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (req.url === '/ecloud-result.mp4' || String(req.url).startsWith('/ecloud-result.mp4?')) {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end(MP4_BYTES);
      return;
    }

    if (req.method === 'POST' && req.url === SUBMIT_PATH) {
      submitCount += 1;
      const text = (Array.isArray(body?.content) ? body.content : [])
        .filter((part) => part?.type === 'text')
        .map((part) => part.text)
        .join(' ');
      const taskId = /FAIL/.test(text) ? BAD_TASK : /EXPIRE/.test(text) ? EXPIRED_TASK : OK_TASK;
      return json(200, { id: taskId, model: body?.model ?? MODEL_ID });
    }

    if (req.method === 'GET' && req.url.startsWith(`${SUBMIT_PATH}/`)) {
      const taskId = decodeURIComponent(req.url.slice(`${SUBMIT_PATH}/`.length));
      const polls = (pollCounts.get(taskId) ?? 0) + 1;
      pollCounts.set(taskId, polls);
      if (polls < 2) {
        return json(200, { id: taskId, model: MODEL_ID, status: 'running' });
      }
      if (taskId === BAD_TASK) {
        return json(200, {
          id: taskId,
          model: MODEL_ID,
          status: 'failed',
          error: { code: 'InvalidParameter', message: 'The parameter `duration` is not valid' },
        });
      }
      if (taskId === EXPIRED_TASK) {
        return json(200, { id: taskId, model: MODEL_ID, status: 'expired' });
      }
      return json(200, {
        id: taskId,
        model: MODEL_ID,
        status: 'succeeded',
        content: { video_url: `${base}/ecloud-result.mp4?sig=1` },
        resolution: '720p',
        ratio: '16:9',
        duration: 5,
        framespersecond: 24,
        generate_audio: true,
      });
    }

    return json(404, { error: 'no such path', url: req.url });
  });
});

let base = '';
await new Promise((done) => {
  upstream.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${upstream.address().port}`;
    done();
  });
});

const host = await startHost({
  env: { AIFISHER_CLOUD_BASE_URL: null, AIFISHER_CLOUD_API_KEY: null, ARK_API_KEY: null },
});

const generate = (body) => host.dispatch('POST', '/api/aifisher/canvas/generate-video', body);
const channelsApi = (method, body) => host.hostApi(method, '/cloud-channels', body);

function diskPathOf(url) {
  const rel = decodeURIComponent(String(url).replace('/api/aifisher/canvas/media/', ''));
  return join(host.fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', ...rel.split('/'));
}

function lastSubmit() {
  return [...received].reverse().find((item) => item.method === 'POST' && item.url === SUBMIT_PATH);
}
function pollCalls() {
  return received.filter((item) => item.method === 'GET' && item.url.startsWith(`${SUBMIT_PATH}/`));
}
function contentParts(submit) {
  return Array.isArray(submit?.body?.content) ? submit.body.content : [];
}

async function saveChannel(patch = {}) {
  return channelsApi('POST', {
    action: 'save',
    channel: {
      id: CHANNEL_ID,
      label: CHANNEL_LABEL,
      baseUrl: `${base}/api/v3`,
      apiKey: 'sk-ecloud-test',
      dialect: 'ecloud',
      paths: {},
      models: [{ id: MODEL_ID, kind: 'video' }],
      ...patch,
    },
  });
}

// ---------------------------------------------------------------------------
console.log('\n=== 通道：方言、模型类型与视频参数表 ===');
{
  const saved = await saveChannel();
  const channel = (saved.json().channels ?? []).find((item) => item.id === CHANNEL_ID) ?? {};
  check('保存通道：200', saved.status === 200, String(saved.status));
  check(
    '方言：显式 ecloud 存得住，dialectDetected 也是 ecloud',
    channel.dialect === 'ecloud' && channel.dialectDetected === 'ecloud',
    JSON.stringify({ dialect: channel.dialect, detected: channel.dialectDetected }),
  );
  check('密钥不回显（只有 apiKeySet）', channel.apiKey === undefined && channel.apiKeySet === true);
  const profile = channel.models?.[0]?.videoProfile ?? null;
  check(
    'videoProfile 下发：480p/720p/1080p、时长 4–15、最多 9 张参考图',
    Array.isArray(profile?.resolutions) &&
      profile.resolutions.join(',') === '480p,720p,1080p' &&
      profile.minSeconds === 4 &&
      profile.maxSeconds === 15 &&
      profile.maxImages === 9,
    JSON.stringify(profile ?? null).slice(0, 220),
  );
  check(
    '宽高比含 adaptive（移动云默认值，画布下拉里要能选到）',
    Array.isArray(profile?.aspectRatios) && profile.aspectRatios.includes('adaptive'),
    JSON.stringify(profile?.aspectRatios ?? null),
  );

  // 不写 kind 时按 ID 猜：doubao-seedance-2.0 应该是视频
  const guessed = await saveChannel({ id: 'ecloud-guess', models: [{ id: MODEL_ID }] });
  const guessChannel =
    (guessed.json().channels ?? []).find((item) => item.id === 'ecloud-guess') ?? {};
  check(
    '类型推断：doubao-seedance-2.0 → video',
    guessChannel.models?.[0]?.kind === 'video',
    JSON.stringify(guessChannel.models?.[0] ?? null),
  );
  await channelsApi('POST', { action: 'delete', id: 'ecloud-guess' });
}

// ---------------------------------------------------------------------------
console.log('\n=== 首尾帧：路径 / 鉴权 / content[] 的 role ===');
let firstGeneration = null;
{
  const before = submitCount;
  const result = await generate({
    projectId: 'proj-ecloud',
    nodeId: 'n-ec',
    prompt: '红军战士从渡口涉水，晨雾，慢推',
    videoModel: MODEL_NAME,
    videoMode: 'i2v-first-last-frame',
    images: [PNG_DATA_URL, PNG_DATA_URL_2],
    aspectRatio: '16:9',
    resolution: '1080p',
    duration: 5,
    generate_audio: true,
  });
  const body = JSON.parse(result.body);
  firstGeneration = body;
  check('出视频 → 200', result.status === 200, `status=${result.status} ${result.body.slice(0, 200)}`);

  const submit = lastSubmit() ?? {};
  check('提交路径 = /api/v3/contents/generations/tasks（baseUrl 已带 /api/v3 不叠两层）',
    submit.url === SUBMIT_PATH, String(submit.url));
  check('鉴权头是 Bearer', submit.headers?.authorization === 'Bearer sk-ecloud-test');
  check(
    '不带 X-ModelScope-Async-Mode（那是魔搭的异步头）',
    submit.headers?.['x-modelscope-async-mode'] === undefined,
    String(submit.headers?.['x-modelscope-async-mode']),
  );
  check('model 是纯模型 ID', submit.body?.model === MODEL_ID, String(submit.body?.model));
  check('没有把画布字段（prompt / projectId / nodeId）透给端点',
    submit.body?.prompt === undefined &&
      submit.body?.projectId === undefined &&
      submit.body?.nodeId === undefined,
    JSON.stringify(Object.keys(submit.body ?? {})).slice(0, 160));

  const parts = contentParts(submit);
  check('content[0] 是文本提示词', parts[0]?.type === 'text' &&
    parts[0]?.text === '红军战士从渡口涉水，晨雾，慢推', JSON.stringify(parts[0] ?? null));
  check('content[1] = 首帧（role=first_frame）',
    parts[1]?.type === 'image_url' && parts[1]?.role === 'first_frame', JSON.stringify(parts[1]?.role));
  check('content[2] = 尾帧（role=last_frame）',
    parts[2]?.type === 'image_url' && parts[2]?.role === 'last_frame', JSON.stringify(parts[2]?.role));
  check(
    '参考图内联成 data:image/png;base64（本机素材不用图床）',
    String(parts[1]?.image_url?.url ?? '').startsWith('data:image/png;base64,'),
    String(parts[1]?.image_url?.url ?? '').slice(0, 40),
  );
  check(
    'resolution / ratio / duration / generate_audio 原样发出',
    submit.body?.resolution === '1080p' &&
      submit.body?.ratio === '16:9' &&
      submit.body?.duration === 5 &&
      submit.body?.generate_audio === true,
    JSON.stringify({
      resolution: submit.body?.resolution,
      ratio: submit.body?.ratio,
      duration: submit.body?.duration,
      generate_audio: submit.body?.generate_audio,
    }),
  );

  const polls = pollCalls();
  check('任务号取自回执顶层 id，轮询 /api/v3/contents/generations/tasks/{id}',
    polls.length >= 2 && polls[0]?.url === `${SUBMIT_PATH}/${OK_TASK}`,
    `${polls.length} 次 · ${polls[0]?.url}`);
  check('没把 running 当结果（至少轮询两次才收尾）',
    (pollCounts.get(OK_TASK) ?? 0) >= 2, `polls=${pollCounts.get(OK_TASK) ?? 0}`);
  check('这一轮真的提交了（不是复用上一轮）', submitCount === before + 1, `${before} → ${submitCount}`);

  check('结果从 content.video_url 认出来', body.success === true && Boolean(body.resultUrl),
    String(body.resultUrl ?? ''));
  check('返回的是本站素材 URL（24 小时签名链接已下载转存）',
    String(body.resultUrl).startsWith('/api/aifisher/canvas/media/'), String(body.resultUrl));
  const filePath = diskPathOf(body.resultUrl);
  check('结果文件真的落盘', existsSync(filePath), filePath.slice(-70));
  if (existsSync(filePath)) {
    check('落盘内容与上游给的字节一致', readFileSync(filePath).equals(MP4_BYTES));
  }
  check('回执带 channelDialect=ecloud（排查「片怎么不对」第一眼就看它）',
    body.channelDialect === 'ecloud' && body.channelLabel === CHANNEL_LABEL,
    JSON.stringify({ dialect: body.channelDialect, label: body.channelLabel }));
}

// ---------------------------------------------------------------------------
console.log('\n=== Base URL 只填域名也能补出 /api/v3 ===');
{
  const saved = await saveChannel({ baseUrl: base });
  check('保存不带 /api/v3 的 Base URL：200', saved.status === 200, String(saved.status));
  const before = submitCount;
  const result = await generate({
    projectId: 'proj-ecloud',
    prompt: '渡口空镜',
    videoModel: MODEL_NAME,
    videoMode: 'text-to-video',
    aspectRatio: 'adaptive',
    resolution: '4K',
    duration: 3,
  });
  const body = JSON.parse(result.body);
  check('出视频 → 200', result.status === 200, `status=${result.status} ${result.body.slice(0, 160)}`);
  check('提交路径仍是 /api/v3/contents/generations/tasks（没漏前缀）',
    lastSubmit()?.url === SUBMIT_PATH, String(lastSubmit()?.url));
  check('这一轮真的提交了', submitCount === before + 1, `${before} → ${submitCount}`);
  const submit = lastSubmit() ?? {};
  const parts = contentParts(submit);
  check('文生视频：content 只有文本（没有图片项）',
    parts.length === 1 && parts[0]?.type === 'text', JSON.stringify(parts.map((p) => p?.type)));
  check('ratio=adaptive 原样透传（这是移动云的默认值）',
    submit.body?.ratio === 'adaptive', String(submit.body?.ratio));
  check('档位 4K 不在表里 → 夹到 1080p', submit.body?.resolution === '1080p',
    String(submit.body?.resolution));
  check('duration 3 低于下限 → 夹到 4', submit.body?.duration === 4, String(submit.body?.duration));
  check('没传 generate_audio 时请求体里也不带（交给端点默认值）',
    submit.body?.generate_audio === undefined, String(submit.body?.generate_audio));
  check('结果仍是本站素材', String(body.resultUrl).startsWith('/api/aifisher/canvas/media/'));
}

// ---------------------------------------------------------------------------
console.log('\n=== 多图参考：role=reference_image ===');
{
  const result = await generate({
    projectId: 'proj-ecloud',
    prompt: '参考这两张图的服饰与构图',
    videoModel: MODEL_NAME,
    videoMode: 'reference-video',
    images: [PNG_DATA_URL, PNG_DATA_URL_2],
    aspectRatio: '9:16',
    duration: 6,
  });
  check('多图参考 → 200', result.status === 200, `status=${result.status} ${result.body.slice(0, 160)}`);
  const parts = contentParts(lastSubmit());
  check('两张参考图都发出去、role 都是 reference_image',
    parts.length === 3 &&
      parts[1]?.role === 'reference_image' &&
      parts[2]?.role === 'reference_image',
    JSON.stringify(parts.map((p) => p?.role ?? p?.type)));
}

// ---------------------------------------------------------------------------
console.log('\n=== 首帧模式缺图 / 未知模型 / 图像节点：提交前就挡住 ===');
{
  const before = submitCount;
  const result = await generate({
    projectId: 'proj-ecloud',
    prompt: '首帧模式但没图',
    videoModel: MODEL_NAME,
    videoMode: 'first-frame',
  });
  const body = JSON.parse(result.body);
  check('首帧模式没连图 → 422', result.status === 422, `status=${result.status}`);
  check('错误码 CHANNEL_ECLOUD_FRAME_REQUIRED',
    body.code === 'CHANNEL_ECLOUD_FRAME_REQUIRED', String(body.code));
  check('没有把请求发出去（不白花钱）', submitCount === before, `${before} → ${submitCount}`);

  // 换一条认不出来的视频模型：这条通道只翻了 Seedance 2.0/2.5
  const saved = await saveChannel({ models: [{ id: 'kling-v3-video', kind: 'video' }] });
  check('保存未知视频模型：200', saved.status === 200, String(saved.status));
  const unknown = await generate({
    projectId: 'proj-ecloud',
    prompt: 'x',
    videoModel: `${CHANNEL_LABEL} · kling-v3-video`,
    videoMode: 'text-to-video',
  });
  const unknownBody = JSON.parse(unknown.body);
  check('未知视频模型 → 422', unknown.status === 422, `status=${unknown.status}`);
  check('错误码 CHANNEL_ECLOUD_MODEL_UNSUPPORTED',
    unknownBody.code === 'CHANNEL_ECLOUD_MODEL_UNSUPPORTED', String(unknownBody.code));

  // 图像节点打到 ecloud 通道：这条方言只翻了视频
  // （模型按 kind=image 声明，才会走到方言闸口；声明成 video 的会被「模型类型不匹配」先挡）
  await saveChannel({
    models: [
      { id: MODEL_ID, kind: 'video' },
      { id: 'seedream-4.0', kind: 'image' },
    ],
  });
  const image = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
    projectId: 'proj-ecloud',
    prompt: '一张图',
    imageModel: `${CHANNEL_LABEL} · seedream-4.0`,
  });
  const imageBody = JSON.parse(image.body);
  check('图像节点走 ecloud 通道 → 422（不是 404 死路）', image.status === 422, `status=${image.status}`);
  check('错误码 CHANNEL_KIND_UNSUPPORTED', imageBody.code === 'CHANNEL_KIND_UNSUPPORTED',
    String(imageBody.code));
  check('hint 说清只接了视频那条路', /视频/.test(String(imageBody.hint)), String(imageBody.hint).slice(0, 120));
}

// ---------------------------------------------------------------------------
console.log('\n=== 任务失败 / 过期：都当失败报出来 ===');
{
  const failed = await generate({
    projectId: 'proj-ecloud',
    prompt: 'FAIL 这条任务会失败',
    videoModel: MODEL_NAME,
    videoMode: 'text-to-video',
    duration: 5,
  });
  const failedBody = JSON.parse(failed.body);
  check('任务失败 → 502', failed.status === 502, `status=${failed.status}`);
  check('错误码 CHANNEL_TASK_FAILED', failedBody.code === 'CHANNEL_TASK_FAILED', String(failedBody.code));
  check('把端点原话带回来（The parameter `duration` is not valid）',
    String(failedBody.error).includes('The parameter `duration` is not valid'),
    String(failedBody.error).slice(0, 160));
  check('带任务号，方便去端点后台查', String(failedBody.taskId) === BAD_TASK, String(failedBody.taskId));

  const expired = await generate({
    projectId: 'proj-ecloud',
    prompt: 'EXPIRE 这条任务会过期',
    videoModel: MODEL_NAME,
    videoMode: 'text-to-video',
    duration: 5,
  });
  const expiredBody = JSON.parse(expired.body);
  check('任务过期（status=expired）→ 502，不白等到超时',
    expired.status === 502, `status=${expired.status}`);
  check('过期也带任务号', String(expiredBody.taskId) === EXPIRED_TASK, String(expiredBody.taskId));
}

// ---------------------------------------------------------------------------
console.log('\n=== 产物契约 ===');
{
  const hostBundle = readFileSync(resolve(ROOT, 'lib/index.js'), 'utf8');
  check('产物里有移动云提交路径', hostBundle.includes('/api/v3/contents/generations/tasks'));
  check('产物里有 ecloud 方言', hostBundle.includes('ecloud'));
  check('产物里带移动云的参数表（Seedance 4–15s）', hostBundle.includes('doubao-seedance'));
}

upstream.close();
console.log(`\nSUMMARY pass=${pass} fail=${fail}`);
if (fail) {
  console.log('失败项：');
  for (const name of failures) console.log(`  - ${name}`);
}
process.exit(fail ? 1 : 0);
