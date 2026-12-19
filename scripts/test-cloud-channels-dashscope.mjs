/**
 * 「阿里云百炼（DashScope）方言」回归（scripts/test-cloud-channels-dashscope.mjs）。
 *
 * 起因（2026-11-11，用户原话「帮我在画布接一下这个模型
 * kling/kling-v3-omni-image-generation」并贴了 curl）：
 *
 *   POST https://…/api/v1/services/aigc/image-generation/generation
 *   X-DashScope-Async: enable
 *   { model, input:{messages:[{role:'user',content:[{text}]}]},
 *     parameters:{ n, aspect_ratio, resolution } }
 *   → { output:{ task_id, task_status:'PENDING' } }
 *   GET  {base}/api/v1/tasks/{task_id}
 *   → { output:{ task_status:'SUCCEEDED', choices:[{ message:{ content:[{image:'https://…'}] } }] } }
 *
 * 这套和 OpenAI / 魔搭 / FisherAI **没有一处相同**，而配错的表现是 400 或空结果
 * （报错里看不出缺的是哪个字段）。所以这里用真 HTTP 的假上游把六件事钉死：
 *   ① 路径、异步头、请求体形状（input.messages + parameters，没有顶层 prompt）；
 *   ② 任务号在 output.task_id、轮询地址是 /api/v1/tasks/{id}（baseUrl 带不带 /api/v1 都要对）；
 *   ③ 结果从 output.choices[0].message.content[].image 里认出来并落素材库；
 *   ④ 只收公网直链参考图 —— 本机素材给可操作的 422，不静默丢掉；
 *   ⑤ 模型类型推断：名字带 image-generation 的不能被 `kling` 这个视频词根带偏成视频；
 *   ⑥ Qwen-Image（3.0/2.1 系列，2026-12-14 接）：文生图走异步口 ——
 *      `size`（"宽*高"）替代 aspect_ratio/resolution、n 夹 1–6、content 只一个 text；
 *      结果从 output.results[].url 认出来。
 *   ⑦ Qwen-Image 连参考图 → **同步多模态编辑口**（2026-12-14 补，官方「图像编辑-千问」）：
 *      路径切 multimodal-generation/generation、不带异步头、content 图在前文在后、
 *      本机素材 base64 直喂（不用图床）、prompt_extend:false、不发 n；
 *      POST 当场回 choices[].message.content[].image，不轮询；张数按次提交合并。
 *   ⑧ 可灵 v4（kling/kling-v4-image-generation，2026-12-19 接）：2k/4k/8k、auto+八档比例、
 *      result_type single/series、series_amount 2–10|auto；旧 1K / 不认比例折到合法值。
 *   ⑨ Vidu i2.5 FOS（vidu/vidu-i2.5-fos_reference2image，2026-12-19 接）：size 折像素
 *      （16 倍数 / ≤3840 / 655360–8294400 / 1:3–3:1）、n≤10、quality / output_format /
 *      background；本机参考图仍 422，公网直链进 content。
 *
 * 用法：node scripts/test-cloud-channels-dashscope.mjs   （需要先 pnpm build）
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCanvasDom, startHost, ROOT } from './lib/canvas-harness.mjs';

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

const MODEL_ID = 'kling/kling-v3-omni-image-generation';
const QWEN_MODEL = 'qwen-image-3.0-pro';
const CHANNEL_ID = 'dashscope';
const CHANNEL_LABEL = '百炼回归';
const OK_TASK = 'task-ds-ok';
const BAD_TASK = 'task-ds-bad';
const QWEN_TASK = 'task-ds-qwen';
const SUBMIT_PATH = '/api/v1/services/aigc/image-generation/generation';
const EDIT_PATH = '/api/v1/services/aigc/multimodal-generation/generation';

const received = [];
let submitCount = 0;
let editSubmitCount = 0;
let uploadPolicyCount = 0;
let uploadFileCount = 0;
/** 任务 → 已经被轮询几次（第一次给 PENDING，之后给 SUCCEEDED，验「没把 PENDING 当结果」）。 */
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

    if (req.url === '/ds-result.png' || String(req.url).startsWith('/ds-result.png?')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_BYTES);
      return;
    }

    // 百炼「上传本地文件获取临时 URL」：凭证 → OSS multipart 上传 → 自己拼 oss:// URL。
    if (req.method === 'GET' && String(req.url).startsWith('/api/v1/uploads?')) {
      uploadPolicyCount += 1;
      return json(200, {
        request_id: 'rid-upload-policy',
        data: {
          policy: `policy-${uploadPolicyCount}`,
          signature: `signature-${uploadPolicyCount}`,
          upload_dir: `dashscope-instant/test-${uploadPolicyCount}`,
          upload_host: `${base}/fake-oss-upload`,
          expire_in_seconds: 300,
          max_file_size_mb: 100,
          capacity_limit_mb: 999999,
          oss_access_key_id: 'ak-test',
          x_oss_object_acl: 'private',
          x_oss_forbid_overwrite: 'true',
        },
      });
    }
    if (req.method === 'POST' && req.url === '/fake-oss-upload') {
      uploadFileCount += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (req.method === 'POST' && req.url === SUBMIT_PATH) {
      submitCount += 1;
      const modelId = String(body?.model ?? '');
      const taskId = modelId.includes('doomed')
        ? BAD_TASK
        : modelId.startsWith('qwen-image')
          ? QWEN_TASK
          : OK_TASK;
      return json(200, {
        output: { task_id: taskId, task_status: 'PENDING' },
        request_id: 'rid-submit',
      });
    }

    if (req.method === 'POST' && req.url === EDIT_PATH) {
      // 同步编辑口：不带任务号，POST 当场回结果（choices[].message.content[].image）。
      editSubmitCount += 1;
      return json(200, {
        output: {
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: [{ type: 'image', image: `${base}/ds-result.png?edit=${editSubmitCount}` }],
              },
            },
          ],
        },
        usage: { image_count: 1 },
        request_id: 'rid-edit',
      });
    }

    if (req.method === 'GET' && req.url.startsWith('/api/v1/tasks/')) {
      const taskId = decodeURIComponent(req.url.slice('/api/v1/tasks/'.length));
      const polls = (pollCounts.get(taskId) ?? 0) + 1;
      pollCounts.set(taskId, polls);
      if (taskId === BAD_TASK) {
        // 百炼「任务失败」还有一种没有 output 的形状：HTTP 200 + 根上 code/message。
        return json(200, {
          request_id: 'rid-bad',
          code: 'InvalidParameter',
          message: 'num_images_per_prompt must be 1',
        });
      }
      if (polls < 2) {
        return json(200, { request_id: 'rid-poll', output: { task_id: taskId, task_status: 'RUNNING' } });
      }
      if (taskId === QWEN_TASK) {
        // qwen-image 异步接口的收尾形状：output.results[]（不是可灵的 choices[].message.content[].image）。
        return json(200, {
          request_id: 'rid-poll',
          output: {
            task_id: taskId,
            task_status: 'SUCCEEDED',
            results: [
              { orig_prompt: '一张海报', actual_prompt: '一张海报，高品质', url: `${base}/ds-result.png?q=1` },
              { orig_prompt: '一张海报', actual_prompt: '一张海报，高品质', url: `${base}/ds-result.png?q=2` },
            ],
            task_metrics: { TOTAL: 2, SUCCEEDED: 2, FAILED: 0 },
          },
          usage: { image_count: 2 },
        });
      }
      return json(200, {
        request_id: 'rid-poll',
        output: {
          task_id: taskId,
          task_status: 'SUCCEEDED',
          finished: true,
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: [
                  { type: 'image', image: `${base}/ds-result.png?a=1` },
                  { type: 'image', image: `${base}/ds-result.png?a=2` },
                ],
              },
            },
          ],
        },
        usage: { image_count: 2, size: '1024*1024', SR: '1080' },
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
const builtHost = await import(pathToFileURL(join(ROOT, 'lib/index.js')).href);

const generate = (body) => host.dispatch('POST', '/api/aifisher/canvas/generate-image', body);
const channelsApi = (method, body) => host.hostApi(method, '/cloud-channels', body);

function diskPathOf(url) {
  const rel = decodeURIComponent(String(url).replace('/api/aifisher/canvas/media/', ''));
  return join(host.fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', ...rel.split('/'));
}

/** 最后一次提交（排除结果图床与轮询 GET）。 */
function lastSubmit() {
  return [...received].reverse().find((item) => item.method === 'POST' && item.url === SUBMIT_PATH);
}
/** 最后一次同步编辑口提交。 */
function lastEditSubmit() {
  return [...received].reverse().find((item) => item.method === 'POST' && item.url === EDIT_PATH);
}
function pollCalls() {
  return received.filter((item) => item.method === 'GET' && item.url.startsWith('/api/v1/tasks/'));
}

async function saveChannel(patch = {}) {
  return channelsApi('POST', {
    action: 'save',
    channel: {
      id: CHANNEL_ID,
      label: CHANNEL_LABEL,
      baseUrl: base,
      apiKey: 'sk-dashscope-test',
      dialect: 'dashscope',
      paths: {},
      models: [{ id: MODEL_ID, kind: 'image' }],
      ...patch,
    },
  });
}

// ---------------------------------------------------------------------------
console.log('\n=== 通道：方言与模型类型 ===');
{
  const saved = await saveChannel();
  const channel = (saved.json().channels ?? []).find((item) => item.id === CHANNEL_ID) ?? {};
  check('保存通道：200', saved.status === 200, String(saved.status));
  check(
    '方言：显式 dashscope 存得住，dialectDetected 也是 dashscope',
    channel.dialect === 'dashscope' && channel.dialectDetected === 'dashscope',
    JSON.stringify({ dialect: channel.dialect, detected: channel.dialectDetected }),
  );
  check('密钥不回显（只有 apiKeySet）', channel.apiKey === undefined && channel.apiKeySet === true);

  // 不写 kind 时按 ID 猜：`kling/…-image-generation` 不能被 kling 这个视频词根带偏
  const guessed = await saveChannel({ id: 'dashscope-guess', models: [{ id: MODEL_ID }] });
  const guessChannel = (guessed.json().channels ?? []).find((item) => item.id === 'dashscope-guess') ?? {};
  check(
    '类型推断：kling/kling-v3-omni-image-generation → image（不是 video）',
    guessChannel.models?.[0]?.kind === 'image',
    JSON.stringify(guessChannel.models?.[0] ?? null),
  );
  await channelsApi('POST', { action: 'delete', id: 'dashscope-guess' });
}

// ---------------------------------------------------------------------------
console.log('\n=== 出图：路径 / 异步头 / input.messages + parameters ===');
let firstGeneration = null;
{
  const result = await generate({
    projectId: 'proj-dashscope',
    nodeId: 'n-ds',
    prompt: '一间有着精致窗户的花店，漂亮的木质门，摆放着花朵',
    imageModel: MODEL_ID,
    aspectRatio: '9:16',
    resolution: '2K',
    generateCount: 2,
  });
  const body = JSON.parse(result.body);
  firstGeneration = body;
  check('出图 → 200', result.status === 200, `status=${result.status} ${result.body.slice(0, 200)}`);

  const submit = lastSubmit() ?? {};
  check(
    '提交路径 = /api/v1/services/aigc/image-generation/generation',
    submit.url === SUBMIT_PATH,
    String(submit.url),
  );
  check(
    '带 X-DashScope-Async: enable（缺了会报 current user api does not support synchronous calls）',
    submit.headers?.['x-dashscope-async'] === 'enable',
    String(submit.headers?.['x-dashscope-async']),
  );
  check('鉴权头是 Bearer', submit.headers?.authorization === 'Bearer sk-dashscope-test');
  check('model 是纯模型 ID', submit.body?.model === MODEL_ID, String(submit.body?.model));
  check('没有把画布字段（prompt / projectId / nodeId）透给端点',
    submit.body?.prompt === undefined && submit.body?.projectId === undefined && submit.body?.nodeId === undefined,
    JSON.stringify(Object.keys(submit.body ?? {})).slice(0, 160));

  const message = submit.body?.input?.messages?.[0] ?? {};
  check(
    'input.messages[0] = {role:user, content:[{text}]}',
    message.role === 'user' &&
      Array.isArray(message.content) &&
      message.content[0]?.text === '一间有着精致窗户的花店，漂亮的木质门，摆放着花朵',
    JSON.stringify(message).slice(0, 200),
  );
  const parameters = submit.body?.parameters ?? {};
  check(
    'parameters = {n:2, aspect_ratio:"9:16", resolution:"2k"}',
    parameters.n === 2 && parameters.aspect_ratio === '9:16' && parameters.resolution === '2k',
    JSON.stringify(parameters),
  );

  const polls = pollCalls();
  check(
    '任务号取自 output.task_id，轮询 /api/v1/tasks/{id}',
    polls.length >= 2 && polls[0]?.url === `/api/v1/tasks/${OK_TASK}`,
    `${polls.length} 次 · ${polls[0]?.url}`,
  );
  check('轮询 GET 不带异步头（只有提交需要）', polls[0]?.headers?.['x-dashscope-async'] === undefined);
  check('没把 PENDING/RUNNING 当结果（至少轮询两次才收尾）', (pollCounts.get(OK_TASK) ?? 0) >= 2,
    `polls=${pollCounts.get(OK_TASK) ?? 0}`);

  check(
    '结果从 output.choices[].message.content[].image 认出来（两张）',
    Array.isArray(body.resultUrls) && body.resultUrls.length === 2,
    JSON.stringify(body.resultUrls ?? null),
  );
  check(
    '返回的是本站素材 URL（临时链接已下载转存）',
    String(body.resultUrl).startsWith('/api/aifisher/canvas/media/'),
    String(body.resultUrl),
  );
  const filePath = diskPathOf(body.resultUrl);
  check('结果文件真的落盘', existsSync(filePath), filePath.slice(-70));
  if (existsSync(filePath)) {
    check('落盘内容与图床字节一致', readFileSync(filePath).equals(PNG_BYTES));
  }
  check('回执带 channelDialect=dashscope（排查「图怎么不对」第一眼就看它）',
    body.channelDialect === 'dashscope' && body.channelLabel === CHANNEL_LABEL,
    JSON.stringify({ dialect: body.channelDialect, label: body.channelLabel }));
}

// ---------------------------------------------------------------------------
console.log('\n=== Base URL 已经带 /api/v1 也不叠两层 ===');
{
  const before = submitCount;
  const saved = await saveChannel({ baseUrl: `${base}/api/v1` });
  check('保存带 /api/v1 的 Base URL：200', saved.status === 200, String(saved.status));
  const result = await generate({ projectId: 'proj-dashscope', prompt: '测试', imageModel: MODEL_ID });
  const body = JSON.parse(result.body);
  check('出图 → 200', result.status === 200, `status=${result.status} ${result.body.slice(0, 160)}`);
  check('提交路径没有变成 /api/v1/api/v1/…', lastSubmit()?.url === SUBMIT_PATH, String(lastSubmit()?.url));
  check('轮询路径仍是 /api/v1/tasks/{id}', pollCalls().at(-1)?.url === `/api/v1/tasks/${OK_TASK}`,
    String(pollCalls().at(-1)?.url));
  check('默认 generateCount=1 → parameters.n=1', lastSubmit()?.body?.parameters?.n === 1,
    JSON.stringify(lastSubmit()?.body?.parameters ?? null));
  check('这一轮真的提交了（不是复用上一轮）', submitCount === before + 1, `${before} → ${submitCount}`);
  check('resultUrl 仍是本站素材', String(body.resultUrl).startsWith('/api/aifisher/canvas/media/'));

  // 端点收 1–9 张；通用的 countOf 上限是 8，别把用户填的 9 悄悄变成 8
  const nine = await generate({
    projectId: 'proj-dashscope',
    prompt: '九张',
    imageModel: MODEL_ID,
    generateCount: 9,
  });
  check('生成数量 9 → parameters.n=9（不被通用上限 8 夹掉）',
    nine.status === 200 && lastSubmit()?.body?.parameters?.n === 9,
    `status=${nine.status} n=${lastSubmit()?.body?.parameters?.n}`);
}

// ---------------------------------------------------------------------------
console.log('\n=== 参考图：只收公网直链，本机素材给可操作的 422 ===');
{
  const before = submitCount;
  const result = await generate({
    projectId: 'proj-dashscope',
    prompt: '把这张图改成水彩',
    imageModel: MODEL_ID,
    imageBase64: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
  });
  const body = JSON.parse(result.body);
  check('本机/内联参考图 → 422', result.status === 422, `status=${result.status} ${result.body.slice(0, 160)}`);
  check('错误码是 CHANNEL_REFERENCE_NOT_PUBLIC', body.code === 'CHANNEL_REFERENCE_NOT_PUBLIC', String(body.code));
  check(
    'hint 说清了原因（要公网直链，画布素材在外访问不到）',
    /公网/.test(String(body.hint)) && /本机/.test(String(body.hint)),
    String(body.hint).slice(0, 120),
  );
  check('**没有**把请求发出去（不静默丢图、也不白花钱）', submitCount === before, `${before} → ${submitCount}`);
}

// ---------------------------------------------------------------------------
console.log('\n=== Qwen-Image（百炼异步文生图 3.0/2.1 系列）===');
{
  const saved = await saveChannel({ models: [{ id: QWEN_MODEL, kind: 'image' }] });
  check('保存 qwen-image 模型：200', saved.status === 200, String(saved.status));
  const qwenEntry = ((saved.json().channels ?? []).find((item) => item.id === CHANNEL_ID)?.models ?? [])
    .find((item) => item.id === QWEN_MODEL) ?? {};
  const profile = qwenEntry.imageProfile ?? {};
  check(
    'imageProfile：1K/2K 两档 + 八档宽高比 + n≤6 + 每档价（1K ¥0.25 / 2K ¥0.5）',
    JSON.stringify(profile.resolutions) === '["1K","2K"]' &&
      Array.isArray(profile.aspectRatios) && profile.aspectRatios.length === 8 &&
      profile.maxCount === 6 && profile.cost?.['1K'] === 0.25 && profile.cost?.['2K'] === 0.5,
    JSON.stringify(profile),
  );

  const before = submitCount;
  const result = await generate({
    projectId: 'proj-dashscope',
    nodeId: 'n-qwen',
    prompt: '一张竖幅户外人像摄影海报',
    imageModel: QWEN_MODEL,
    aspectRatio: '16:9',
    resolution: '2K',
    generateCount: 2,
  });
  const body = JSON.parse(result.body);
  check('出图 → 200', result.status === 200, `status=${result.status} ${result.body.slice(0, 200)}`);
  const submit = lastSubmit() ?? {};
  check('提交路径仍是 image-generation/generation（与可灵同一条）', submit.url === SUBMIT_PATH, String(submit.url));
  const parameters = submit.body?.parameters ?? {};
  check(
    'parameters = {n:2, size:"2048*1152"}（size 替代 aspect_ratio/resolution）',
    parameters.n === 2 && parameters.size === '2048*1152' &&
      parameters.aspect_ratio === undefined && parameters.resolution === undefined,
    JSON.stringify(parameters),
  );
  check(
    'prompt_extend / watermark 不发（走端点默认 true/false）',
    parameters.prompt_extend === undefined && parameters.watermark === undefined,
    JSON.stringify(Object.keys(parameters)),
  );
  const content = submit.body?.input?.messages?.[0]?.content ?? [];
  check(
    'content 只有一个 text（items:1–1，没有 image）',
    content.length === 1 && typeof content[0]?.text === 'string' && content[0]?.image === undefined,
    JSON.stringify(content).slice(0, 120),
  );
  check(
    '结果从 output.results[].url 认出来（两张）',
    Array.isArray(body.resultUrls) && body.resultUrls.length === 2,
    JSON.stringify(body.resultUrls ?? null),
  );
  check('返回的是本站素材 URL（临时链接已下载转存）',
    String(body.resultUrl).startsWith('/api/aifisher/canvas/media/'), String(body.resultUrl));

  // n 夹 1–6：端点收 6 张封顶，用户填 9 不能原样发上去
  const nine = await generate({
    projectId: 'proj-dashscope',
    prompt: '九张',
    imageModel: QWEN_MODEL,
    generateCount: 9,
  });
  check('生成数量 9 → parameters.n=6（夹到端点上限，不是可灵的 9）',
    nine.status === 200 && lastSubmit()?.body?.parameters?.n === 6,
    `status=${nine.status} n=${lastSubmit()?.body?.parameters?.n}`);

  // 档位 + 比例 → 像素尺寸；比例给不出就不发 size（端点自动推荐分辨率）
  const oneK = await generate({
    projectId: 'proj-dashscope',
    prompt: '方图',
    imageModel: QWEN_MODEL,
    aspectRatio: '1:1',
    resolution: '1K',
  });
  check('1K + 1:1 → size "1024*1024"',
    oneK.status === 200 && lastSubmit()?.body?.parameters?.size === '1024*1024',
    JSON.stringify(lastSubmit()?.body?.parameters ?? null));
  const noRatio = await generate({ projectId: 'proj-dashscope', prompt: '自动', imageModel: QWEN_MODEL });
  check('没给比例 → 不发 size（模型自动推荐分辨率）',
    noRatio.status === 200 && lastSubmit()?.body?.parameters?.size === undefined,
    JSON.stringify(lastSubmit()?.body?.parameters ?? null));

  // 参考图：自动切同步多模态编辑口（base64 直喂，不用图床），不再 422
  const beforeRef = submitCount;
  const beforeEdit = editSubmitCount;
  const beforePolls = pollCalls().length;
  const refResult = await generate({
    projectId: 'proj-dashscope',
    prompt: '把这张图改成水彩',
    imageModel: QWEN_MODEL,
    aspectRatio: '16:9',
    resolution: '1K',
    imageBase64: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
  });
  const refBody = JSON.parse(refResult.body);
  check('参考图 → 200（同步编辑口，不再一刀切 422）', refResult.status === 200,
    `status=${refResult.status} ${refResult.body.slice(0, 160)}`);
  const editSubmit = lastEditSubmit() ?? {};
  check('提交路径切到 multimodal-generation/generation', editSubmit.url === EDIT_PATH, String(editSubmit.url));
  check('不带 X-DashScope-Async（同步口收同步调用）',
    editSubmit.headers?.['x-dashscope-async'] === undefined, String(editSubmit.headers?.['x-dashscope-async']));
  check('没有打到异步文生图口', submitCount === beforeRef, `${beforeRef} → ${submitCount}`);
  check('没有轮询（POST 当场回结果）', pollCalls().length === beforePolls,
    `${beforePolls} → ${pollCalls().length}`);
  const editContent = editSubmit.body?.input?.messages?.[0]?.content ?? [];
  check(
    'content = [{image:dataURL},{text}]（参考图在前、文本在后，本机图 base64 直喂）',
    editContent.length === 2 &&
      String(editContent[0]?.image).startsWith('data:image/png;base64,') &&
      editContent[1]?.text === '把这张图改成水彩',
    JSON.stringify(editContent).slice(0, 120),
  );
  const editParams = editSubmit.body?.parameters ?? {};
  check(
    'parameters = {prompt_extend:false, size:"1024*576"}，不发 n（张数按次提交）',
    editParams.prompt_extend === false && editParams.size === '1024*576' && editParams.n === undefined,
    JSON.stringify(editParams),
  );
  check(
    '结果从 choices[].message.content[].image 认出来（一张）',
    Array.isArray(refBody.resultUrls) && refBody.resultUrls.length === 1,
    JSON.stringify(refBody.resultUrls ?? null),
  );
  check('编辑结果转存本站素材', String(refBody.resultUrl).startsWith('/api/aifisher/canvas/media/'),
    String(refBody.resultUrl));
  const editDisk = diskPathOf(refBody.resultUrl);
  check('编辑结果落盘且字节与图床一致',
    existsSync(editDisk) && readFileSync(editDisk).equals(PNG_BYTES), editDisk.slice(-70));

  // 生成数量 2 → 同步口按次提交合并（一次一张）
  const two = await generate({
    projectId: 'proj-dashscope',
    prompt: '改两张',
    imageModel: QWEN_MODEL,
    imageBase64: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
    generateCount: 2,
  });
  const twoBody = JSON.parse(two.body);
  check('生成数量 2 → 200 且两张都回来', two.status === 200 && twoBody.resultUrls?.length === 2,
    `status=${two.status} n=${twoBody.resultUrls?.length}`);
  check('同步口真的提交了 2 次（不是 n 空转）', editSubmitCount === beforeEdit + 3,
    `${beforeEdit} → ${editSubmitCount}`);

  // 公网直链参考图也收（原样带上，文档方法一）
  const pub = await generate({
    projectId: 'proj-dashscope',
    prompt: '公网参考',
    imageModel: QWEN_MODEL,
    imageBase64: `${base}/ds-result.png?ref=1`,
  });
  const pubContent = lastEditSubmit()?.body?.input?.messages?.[0]?.content ?? [];
  check('公网直链参考图原样进 content（不强转 base64）',
    pub.status === 200 && pubContent[0]?.image === `${base}/ds-result.png?ref=1`,
    `status=${pub.status} image=${String(pubContent[0]?.image).slice(0, 60)}`);

  // 恢复可灵通道（后面的段落还用 MODEL_ID）
  await saveChannel();
}

// ---------------------------------------------------------------------------
console.log('\n=== 百炼 可灵 v4 图像（kling/kling-v4-image-generation）===');
const KLING_V4_MODEL = 'kling/kling-v4-image-generation';
const VIDU_I25_MODEL = 'vidu/vidu-i2.5-fos_reference2image';
{
  const saved = await saveChannel({
    models: [
      { id: MODEL_ID, kind: 'image' },
      { id: KLING_V4_MODEL, kind: 'image' },
      { id: VIDU_I25_MODEL, kind: 'image' },
    ],
  });
  check('保存可灵 v4 + Vidu 模型：200', saved.status === 200, String(saved.status));
  const models = (saved.json().channels ?? []).find((item) => item.id === CHANNEL_ID)?.models ?? [];
  const v4Entry = models.find((item) => item.id === KLING_V4_MODEL) ?? {};
  const v4Profile = v4Entry.imageProfile ?? {};
  check(
    'v4 imageProfile：2K/4K/8K 三档 + 九档画幅（含 auto）+ n≤9 + 参考图≤10',
    JSON.stringify(v4Profile.resolutions) === '["2K","4K","8K"]' &&
      Array.isArray(v4Profile.aspectRatios) &&
      v4Profile.aspectRatios.length === 9 &&
      v4Profile.aspectRatios.includes('auto') &&
      v4Profile.aspectRatios.includes('21:9') &&
      v4Profile.maxCount === 9 &&
      v4Profile.maxImages === 10,
    JSON.stringify(v4Profile),
  );
  check(
    'v4 高级参数：result_type（single/series）+ series_amount（auto 或 2–10）',
    v4Profile.advancedParams?.some((item) => item.key === 'result_type') &&
      v4Profile.advancedParams?.some((item) => item.key === 'series_amount'),
    JSON.stringify(v4Profile.advancedParams ?? null),
  );
  check('v4 不谎报固定价：无 cost、有 priceNote（按积分以账单为准）',
    v4Profile.cost === undefined && /积分/.test(String(v4Profile.priceNote ?? '')),
    String(v4Profile.priceNote ?? ''));

  const single = await generate({
    projectId: 'proj-dashscope',
    prompt: '一间花店，橙色暖光',
    imageModel: KLING_V4_MODEL,
    aspectRatio: 'auto',
    resolution: '8K',
    generateCount: 3,
    result_type: 'single',
  });
  check('v4 单图 → 200', single.status === 200, `status=${single.status} ${single.body.slice(0, 200)}`);
  const singleSubmit = lastSubmit() ?? {};
  const singleParams = singleSubmit.body?.parameters ?? {};
  check(
    'v4 请求体：result_type=single、n=3、aspect_ratio=auto、resolution=8k',
    singleSubmit.body?.model === KLING_V4_MODEL &&
      singleParams.result_type === 'single' &&
      singleParams.n === 3 &&
      singleParams.aspect_ratio === 'auto' &&
      singleParams.resolution === '8k' &&
      singleParams.series_amount === undefined,
    JSON.stringify(singleParams),
  );
  check(
    'v4 走同一条 image-generation 异步口（仍带 X-DashScope-Async）',
    singleSubmit.url === SUBMIT_PATH && singleSubmit.headers?.['x-dashscope-async'] === 'enable',
    String(singleSubmit.url),
  );
  const singleContent = singleSubmit.body?.input?.messages?.[0]?.content ?? [];
  check('v4 content 只有一个 text（不传 image_type）',
    singleContent.length === 1 && singleContent[0]?.text === '一间花店，橙色暖光' &&
      singleContent[0]?.image_type === undefined,
    JSON.stringify(singleContent).slice(0, 160));

  await generate({
    projectId: 'proj-dashscope',
    prompt: '系列：清晨到夜晚',
    imageModel: KLING_V4_MODEL,
    aspectRatio: '21:9',
    resolution: '4K',
    generateCount: 3,
    result_type: 'series',
    series_amount: 'auto',
  });
  const seriesParams = lastSubmit()?.body?.parameters ?? {};
  check(
    'v4 关联组图：result_type=series、series_amount=auto、不发 n；4K + 21:9 原样',
    seriesParams.result_type === 'series' &&
      seriesParams.series_amount === 'auto' &&
      seriesParams.n === undefined &&
      seriesParams.aspect_ratio === '21:9' &&
      seriesParams.resolution === '4k',
    JSON.stringify(seriesParams),
  );

  await generate({
    projectId: 'proj-dashscope',
    prompt: '系列两张',
    imageModel: KLING_V4_MODEL,
    resolution: '1K',
    result_type: 'series',
    series_amount: 99,
  });
  const clampedSeries = lastSubmit()?.body?.parameters ?? {};
  check(
    'v4 组图张数 99 夹到 10；旧节点上的 1K 折成 2k（v4 不收 1k）',
    clampedSeries.series_amount === 10 && clampedSeries.resolution === '2k' &&
      clampedSeries.result_type === 'series',
    JSON.stringify(clampedSeries),
  );

  await generate({
    projectId: 'proj-dashscope',
    prompt: '两张独立图',
    imageModel: KLING_V4_MODEL,
    generateCount: 9,
    aspectRatio: '5:4',
  });
  const lastV4Params = lastSubmit()?.body?.parameters ?? {};
  check(
    'v4 未给 result_type → single、n=9 不被夹到 8；5:4 折到最近的合法画幅 4:3',
    lastV4Params.result_type === 'single' && lastV4Params.n === 9 &&
      lastV4Params.aspect_ratio === '4:3' &&
      lastV4Params.resolution === '2k',
    JSON.stringify(lastV4Params),
  );

  // 画布本机参考图 → 百炼临时上传（凭证 → OSS multipart → oss://）→ 提交时带解析头。
  const beforeV4Upload = received.length;
  const beforeV4Submits = submitCount;
  const v4Local = await generate({
    projectId: 'proj-dashscope',
    prompt: '参考这张本机图改一改',
    imageModel: KLING_V4_MODEL,
    imageBase64: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
  });
  const v4LocalBody = JSON.parse(v4Local.body);
  check(
    '可灵 v4 本机参考图 → 200（先上传百炼临时存储，不再 422 CHANNEL_REFERENCE_NOT_PUBLIC）',
    v4Local.status === 200 && !v4LocalBody.code,
    `status=${v4Local.status} ${v4Local.body.slice(0, 200)}`,
  );
  const v4UploadCalls = received.slice(beforeV4Upload);
  const policyCall = v4UploadCalls.find(
    (item) => item.method === 'GET' && String(item.url).startsWith('/api/v1/uploads?'),
  );
  const uploadCall = v4UploadCalls.find(
    (item) => item.method === 'POST' && item.url === '/fake-oss-upload',
  );
  const policyQuery = new URL(String(policyCall?.url ?? ''), 'http://x');
  check(
    '先按当前模型申请上传凭证（GET /api/v1/uploads?action=getPolicy&model=…）+ Bearer 鉴权',
    policyQuery.pathname === '/api/v1/uploads' &&
      policyQuery.searchParams.get('action') === 'getPolicy' &&
      policyQuery.searchParams.get('model') === KLING_V4_MODEL &&
      policyCall?.headers?.authorization === 'Bearer sk-dashscope-test',
    String(policyCall?.url ?? ''),
  );
  const uploadText = typeof uploadCall?.body === 'string' ? uploadCall.body : '';
  check(
    '第二步 POST upload_host（multipart）：OSS 签名字段齐、file 最后一项、文件名 reference-1.png',
    Boolean(uploadCall) &&
      uploadText.includes('name="OSSAccessKeyId"') &&
      uploadText.includes('name="Signature"') &&
      uploadText.includes('name="policy"') &&
      uploadText.includes('name="x-oss-object-acl"') &&
      uploadText.includes('name="x-oss-forbid-overwrite"') &&
      uploadText.includes('name="key"') &&
      uploadText.includes('dashscope-instant/test-') &&
      uploadText.includes('filename="reference-1.png"') &&
      uploadText.indexOf('name="file"') > uploadText.indexOf('name="success_action_status"'),
    uploadText.slice(0, 260),
  );
  check('上传到 OSS 的请求不带百炼 API Key（Key 只给百炼凭证接口）',
    Boolean(uploadCall) && uploadCall.headers?.authorization === undefined,
    String(uploadCall?.headers?.authorization ?? '(none)'));
  const v4LocalSubmit = lastSubmit() ?? {};
  const v4LocalContent = v4LocalSubmit.body?.input?.messages?.[0]?.content ?? [];
  const v4OssUrl = String(v4LocalContent[1]?.image ?? '');
  check(
    'v4 提交用上传返回的 oss:// 临时 URL（文本在前 + 一张 image）',
    v4LocalContent.length === 2 &&
      v4LocalContent[0]?.text === '参考这张本机图改一改' &&
      /^oss:\/\/dashscope-instant\/test-\d+\/reference-1\.png$/.test(v4OssUrl) &&
      submitCount === beforeV4Submits + 1,
    JSON.stringify(v4LocalContent).slice(0, 200),
  );
  check(
    '提交请求带 X-DashScope-OssResourceResolve: enable（缺了服务端解析不了 oss://）',
    v4LocalSubmit.headers?.['x-dashscope-ossresourceresolve'] === 'enable' &&
      v4LocalSubmit.headers?.['x-dashscope-async'] === 'enable',
    JSON.stringify({
      resolve: v4LocalSubmit.headers?.['x-dashscope-ossresourceresolve'],
      async: v4LocalSubmit.headers?.['x-dashscope-async'],
    }),
  );
  check(
    'v4 上传后的生成结果正常落成本站素材（resultUrl）',
    Array.isArray(v4LocalBody.resultUrls) && v4LocalBody.resultUrls.length >= 1 &&
      String(v4LocalBody.resultUrl).startsWith('/api/aifisher/canvas/media/'),
    String(v4LocalBody.resultUrl ?? '').slice(0, 100),
  );

  const policyAfterFirstUpload = uploadPolicyCount;
  const fileAfterFirstUpload = uploadFileCount;
  await generate({
    projectId: 'proj-dashscope',
    prompt: '同一张图再生成一次',
    imageModel: KLING_V4_MODEL,
    imageBase64: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
  });
  const v4SecondContent = lastSubmit()?.body?.input?.messages?.[0]?.content ?? [];
  check(
    '同模型 + 同一张参考图第二次：复用 oss URL，不重复申请凭证/上传',
    uploadPolicyCount === policyAfterFirstUpload &&
      uploadFileCount === fileAfterFirstUpload &&
      v4SecondContent[1]?.image === v4OssUrl,
    `policy=${uploadPolicyCount - policyAfterFirstUpload} file=${uploadFileCount - fileAfterFirstUpload}`,
  );
}

// ---------------------------------------------------------------------------
console.log('\n=== 百炼 Vidu i2.5 FOS（vidu/vidu-i2.5-fos_reference2image）===');
{
  const saved = await channelsApi('GET', undefined);
  const models = (saved.json().channels ?? []).find((item) => item.id === CHANNEL_ID)?.models ?? [];
  const entry = models.find((item) => item.id === VIDU_I25_MODEL) ?? {};
  const profile = entry.imageProfile ?? {};
  check(
    'Vidu imageProfile：1K/2K/4K、九档画幅含 auto、n≤10、参考图≤16',
    JSON.stringify(profile.resolutions) === '["1K","2K","4K"]' &&
      Array.isArray(profile.aspectRatios) &&
      profile.aspectRatios.length === 9 &&
      profile.aspectRatios.includes('auto') &&
      profile.maxCount === 10 &&
      profile.maxImages === 16,
    JSON.stringify(profile),
  );
  check(
    'Vidu imageProfile：画质六档 / 输出格式三档 / 背景三档',
    JSON.stringify(profile.qualities) === '["auto","Lite","Std","Pro","Prime","Ultra"]' &&
      JSON.stringify(profile.outputFormats) === '["png","jpeg","webp"]' &&
      JSON.stringify(profile.backgrounds) === '["auto","opaque","transparent"]',
    JSON.stringify({
      qualities: profile.qualities,
      outputFormats: profile.outputFormats,
      backgrounds: profile.backgrounds,
    }),
  );

  const result = await generate({
    projectId: 'proj-dashscope',
    prompt: '雨后街角的花店，水彩插画风格',
    imageModel: VIDU_I25_MODEL,
    aspectRatio: '16:9',
    resolution: '2K',
    generateCount: 10,
    quality: 'Ultra',
    output_format: 'webp',
    background: 'transparent',
  });
  const body = JSON.parse(result.body);
  check('Vidu 出图 → 200', result.status === 200, `status=${result.status} ${result.body.slice(0, 200)}`);
  const submit = lastSubmit() ?? {};
  const parameters = submit.body?.parameters ?? {};
  check(
    'Vidu parameters：size=2048*1152、n=10、quality=Ultra、output_format=webp、background=transparent',
    submit.body?.model === VIDU_I25_MODEL &&
      parameters.size === '2048*1152' &&
      parameters.n === 10 &&
      parameters.quality === 'Ultra' &&
      parameters.output_format === 'webp' &&
      parameters.background === 'transparent',
    JSON.stringify(parameters),
  );
  check(
    'Vidu 不发 resolution / aspect_ratio（那是 viduq3.1-fast 的字段；i2.5 只收 size）',
    parameters.resolution === undefined && parameters.aspect_ratio === undefined,
    JSON.stringify(Object.keys(parameters)),
  );
  check(
    'Vidu 走同一条 image-generation 异步口 + 结果能收尾（resultUrls）',
    submit.url === SUBMIT_PATH && submit.headers?.['x-dashscope-async'] === 'enable' &&
      Array.isArray(body.resultUrls) && body.resultUrls.length >= 1,
    `${String(submit.url)} · ${body.resultUrls?.length}`,
  );

  await generate({
    projectId: 'proj-dashscope',
    prompt: '自动画幅',
    imageModel: VIDU_I25_MODEL,
    aspectRatio: 'auto',
    resolution: '1K',
    quality: 'not-a-tier',
    output_format: 'jpg',
    background: 'not-a-bg',
  });
  const autoParams = lastSubmit()?.body?.parameters ?? {};
  check(
    'Vidu 自动画幅 → size=auto；认不出的画质/背景回 auto、jpg 归一成 jpeg',
    autoParams.size === 'auto' && autoParams.n === 1 && autoParams.quality === 'auto' &&
      autoParams.output_format === 'jpeg' && autoParams.background === 'auto',
    JSON.stringify(autoParams),
  );

  const { viduI25ImageSize } = builtHost;
  const ratios = ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'];
  let allValid = true;
  let invalid = '';
  for (const resolution of ['1K', '2K', '4K']) {
    for (const ratio of ratios) {
      const [width, height] = viduI25ImageSize({ resolution, aspectRatio: ratio }).split('*').map(Number);
      const area = width * height;
      const ok =
        width % 16 === 0 && height % 16 === 0 && Math.max(width, height) <= 3840 &&
        area >= 655360 && area <= 8294400 && width / height >= 1 / 3 && width / height <= 3;
      if (!ok && allValid) invalid = `${resolution} ${ratio} → ${width}*${height}`;
      allValid = allValid && ok;
    }
  }
  check('Vidu 尺寸映射 3 档 × 8 比例全部满足端点约束（16 倍数/≤3840/像素区间/1:3–3:1）',
    allValid, invalid);
  check(
    'Vidu 尺寸映射：1K 16:9 → 1088*608；4K 1:1 → 2880*2880；4K 16:9 → 3840*2160',
    viduI25ImageSize({ resolution: '1K', aspectRatio: '16:9' }) === '1088*608' &&
      viduI25ImageSize({ resolution: '4K', aspectRatio: '1:1' }) === '2880*2880' &&
      viduI25ImageSize({ resolution: '4K', aspectRatio: '16:9' }) === '3840*2160',
  );
  check('Vidu 数字夹：99 张 → n=10（不是可灵/Qwen 的 9 / 6）',
    builtHost.viduI25ImageCount({ generateCount: 99 }) === 10,
    String(builtHost.viduI25ImageCount({ generateCount: 99 })));

  const before = submitCount;
  const beforeViduUploads = received.length;
  const beforeViduPolicies = uploadPolicyCount;
  const beforeViduFiles = uploadFileCount;
  const localRef = await generate({
    projectId: 'proj-dashscope',
    prompt: '用这张图做参考',
    imageModel: VIDU_I25_MODEL,
    imageBase64: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
  });
  const localBody = JSON.parse(localRef.body);
  check('Vidu 本机参考图 → 200（同样先传百炼临时存储，不再 422）',
    localRef.status === 200 && !localBody.code && submitCount === before + 1,
    `status=${localRef.status} code=${localBody.code} submits=${submitCount - before}`);
  const viduUploadCalls = received.slice(beforeViduUploads);
  const viduPolicyCall = viduUploadCalls.find(
    (item) => item.method === 'GET' && String(item.url).startsWith('/api/v1/uploads?'),
  );
  check(
    'Vidu 申请凭证时 model 用 vidu 的 ID（文件与模型绑定，不能拿可灵的 oss URL 复用）',
    new URL(String(viduPolicyCall?.url ?? ''), 'http://x').searchParams.get('model') === VIDU_I25_MODEL &&
      uploadPolicyCount === beforeViduPolicies + 1 &&
      uploadFileCount === beforeViduFiles + 1,
    String(viduPolicyCall?.url ?? ''),
  );
  const viduSubmit = lastSubmit() ?? {};
  const viduRefContent = viduSubmit.body?.input?.messages?.[0]?.content ?? [];
  check(
    'Vidu 本机参考图上传后提交：content 带 oss:// URL，并带 OssResourceResolve 头',
    viduRefContent.length === 2 &&
      /^oss:\/\/dashscope-instant\/test-\d+\/reference-1\.png$/.test(String(viduRefContent[1]?.image)) &&
      viduSubmit.headers?.['x-dashscope-ossresourceresolve'] === 'enable',
    JSON.stringify(viduRefContent).slice(0, 200),
  );

  const policiesBeforePublic = uploadPolicyCount;
  const uploadsBeforePublic = uploadFileCount;
  await generate({
    projectId: 'proj-dashscope',
    prompt: '参考这张公网图',
    imageModel: VIDU_I25_MODEL,
    imageBase64: `${base}/ds-result.png?vidu-ref=1`,
  });
  const refContent = lastSubmit()?.body?.input?.messages?.[0]?.content ?? [];
  check('Vidu 公网直链参考图原样进 content（text 后跟 image）',
    refContent.length === 2 &&
      refContent[0]?.text === '参考这张公网图' &&
      refContent[1]?.image === `${base}/ds-result.png?vidu-ref=1`,
    JSON.stringify(refContent).slice(0, 180));
  check(
    'Vidu 公网直链参考图不触发临时上传（无谓的凭证/上传次数不增加）',
    uploadPolicyCount === policiesBeforePublic && uploadFileCount === uploadsBeforePublic,
    `policy=${uploadPolicyCount - policiesBeforePublic} file=${uploadFileCount - uploadsBeforePublic}`,
  );

  await generate({
    projectId: 'proj-dashscope',
    prompt: '回归可灵 v4 参考图',
    imageModel: KLING_V4_MODEL,
    imageBase64: `${base}/ds-result.png?v4-ref=1`,
  });
  const v4RefContent = lastSubmit()?.body?.input?.messages?.[0]?.content ?? [];
  check('可灵 v4 公网直链参考图进 content（类型推断/路由都认这个模型）',
    v4RefContent.length === 2 &&
      v4RefContent[1]?.image === `${base}/ds-result.png?v4-ref=1`,
    JSON.stringify(v4RefContent).slice(0, 180));

  // 恢复可灵 v3（后面的任务失败段落还要用到 saveChannel 的默认模型形状）
  await saveChannel();
}

// ---------------------------------------------------------------------------
console.log('\n=== 任务失败：HTTP 200 + 根上 code/message 也要认成失败 ===');
{
  const saved = await saveChannel({ models: [{ id: `${MODEL_ID}-doomed`, kind: 'image' }] });
  check('保存 doomed 模型：200', saved.status === 200, String(saved.status));
  const result = await generate({ projectId: 'proj-dashscope', prompt: 'x', imageModel: `${MODEL_ID}-doomed` });
  const body = JSON.parse(result.body);
  check('任务失败 → 502', result.status === 502, `status=${result.status} ${result.body.slice(0, 160)}`);
  check('错误码是 CHANNEL_TASK_FAILED', body.code === 'CHANNEL_TASK_FAILED', String(body.code));
  check('把端点原话带回来（num_images_per_prompt must be 1）',
    String(body.error).includes('num_images_per_prompt must be 1'), String(body.error).slice(0, 160));
  check('带任务号，方便去端点后台查', String(body.taskId) === BAD_TASK, String(body.taskId));
}

// ---------------------------------------------------------------------------
console.log('\n=== 产物契约 ===');
{
  const hostBundle = readFileSync(resolve(ROOT, 'lib/index.js'), 'utf8');
  check('产物里有百炼提交路径', hostBundle.includes('services/aigc/image-generation/generation'));
  check('产物里有 X-DashScope-Async', hostBundle.includes('X-DashScope-Async'));
  check('产物里有 qwen-image 异步模型枚举', hostBundle.includes('qwen-image-3.0-pro'));
  check('产物里有同步编辑路径 multimodal-generation/generation',
    hostBundle.includes('services/aigc/multimodal-generation/generation'));
  check('旧的一刀切拦截码已移除（参考图改走同步编辑口）',
    !hostBundle.includes('CHANNEL_REFERENCE_UNSUPPORTED'));
}

// ---------------------------------------------------------------------------
console.log('\n=== 画布条目（模型注册表 / 高级参数）===');
{
  await createCanvasDom({ dispatch: host.dispatch });
  const canvasApp = await import(pathToFileURL(join(ROOT, 'lib/canvas/canvas-app.js')).href);
  const entries = canvasApp.buildChannelModelEntries([
    {
      id: 'dashscope',
      label: '百炼',
      dialectDetected: 'dashscope',
      models: [
        { id: KLING_V4_MODEL, kind: 'image', imageProfile: builtHost.KLING_V4_IMAGE_PROFILE },
        { id: VIDU_I25_MODEL, kind: 'image', imageProfile: builtHost.VIDU_I25_FOS_IMAGE_PROFILE },
      ],
    },
  ]).image;
  const v4Entry = entries.find((entry) => String(entry.name).includes(KLING_V4_MODEL));
  const viduEntry = entries.find((entry) => String(entry.name).includes(VIDU_I25_MODEL));
  const v4Params = (v4Entry?.advancedParams ?? []).map((item) => item.key);
  const viduParams = (viduEntry?.advancedParams ?? []).map((item) => item.key);
  check(
    '可灵 v4 画布条目：2K/4K/8K + auto 画幅 + 参考图 10 + result_type/series_amount/generateCount',
    Boolean(v4Entry) &&
      JSON.stringify(v4Entry.resolutions) === '["2K","4K","8K"]' &&
      v4Entry.aspectRatios?.includes('auto') &&
      v4Entry.aspectRatios?.includes('21:9') &&
      v4Entry.maxInputs === 10 &&
      v4Entry.imageModes?.some((mode) => mode.value === 'image-to-image' && mode.allowedInputs?.image === 10) &&
      v4Params.join(',') === 'result_type,series_amount,generateCount' &&
      v4Entry.advancedParams?.find((item) => item.key === 'result_type')?.options?.length === 2,
    JSON.stringify({ params: v4Params, res: v4Entry?.resolutions, max: v4Entry?.maxInputs }),
  );
  check(
    'Vidu 画布条目：画质 / 背景 / 输出格式三个下拉 + 生成数量上限 10 + 参考图 16',
    Boolean(viduEntry) &&
      viduParams.join(',') === 'quality,background,output_format,generateCount' &&
      viduEntry.advancedParams?.find((item) => item.key === 'generateCount')?.max === 10 &&
      viduEntry.advancedParams?.find((item) => item.key === 'quality')?.options?.length === 6 &&
      viduEntry.maxInputs === 16 &&
      viduEntry.imageModes?.some((mode) => mode.value === 'image-to-image' && mode.allowedInputs?.image === 16),
    JSON.stringify({ params: viduParams, max: viduEntry?.maxInputs }),
  );
  check(
    '模型提示认得出两条新模型（可灵 v4 在笼统的 kling.*image 之前命中）',
    /可灵 v4/.test(canvasApp.modelHintFor('百炼 · kling/kling-v4-image-generation')) &&
      /Vidu i2\.5/.test(canvasApp.modelHintFor('百炼 · vidu/vidu-i2.5-fos_reference2image')),
  );
}

upstream.close();
console.log(`\nSUMMARY pass=${pass} fail=${fail}`);
if (fail) {
  console.log('失败项：');
  for (const name of failures) console.log(`  - ${name}`);
}
process.exit(fail ? 1 : 0);
