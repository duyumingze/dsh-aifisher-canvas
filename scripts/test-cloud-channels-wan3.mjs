/**
 * 「百炼万相3.0 视频（wan3.0-video / -prime）」回归（scripts/test-cloud-channels-wan3.mjs）。
 *
 * 起因（2026-12-14，用户原话「再把新一代视频模型也开通一下」）：千问AI平台的
 * 万相3.0 是 all-in-one 视频模型（文生 / 首帧 / 首尾帧 / 全模态参考），走百炼
 * 异步 video-synthesis 接口：
 *
 *   POST {base}/api/v1/services/aigc/video-generation/video-synthesis
 *   X-DashScope-Async: enable
 *   { model:'wan3.0-video', input:{ prompt?, media?:[{type, url}] },
 *     parameters:{ resolution:'480P|720P|1080P', ratio, duration, audio?, watermark? } }
 *   → { output:{ task_id, task_status:'PENDING' } }
 *   GET  {base}/api/v1/tasks/{task_id}
 *   → { output:{ task_status:'SUCCEEDED', video_url:'https://…' } }
 *
 * 与同通道的百炼图像（可灵/Qwen-Image）共用轮询与状态机，分叉在提交路径与请求体。
 * 用真 HTTP 的假上游把六件事钉死：
 *   ① 提交路径 /api/v1/services/aigc/video-generation/video-synthesis + 异步头 + Bearer；
 *   ② 请求体形状：input.prompt / input.media[{type,url}]，parameters 里 resolution 是**大写 P**；
 *   ③ 首帧 / 首尾帧 / 多图参考的 media.type 映射；缺图给可操作的 422，不静默发；
 *   ④ 本机素材内联成 base64（文档明确 media[].url 收 data:）——不走公网直链那条 422；
 *   ⑤ 结果从 output.video_url 认出来并落素材库；任务失败（FAILED / 根上 code）认成失败；
 *   ⑥ 非万相3.0 的视频模型、音频节点：百炼方言给可操作的 422，不打到不存在的路径。
 *
 * 用法：node scripts/test-cloud-channels-wan3.mjs   （需要先 pnpm build）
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

/** 1x1 透明 PNG（真字节：验内联参考图与落盘）。 */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);
/**
 * 同一张图的第 N 个变体：尾部多挂 N 个字节，data URL 字符串互不相同。
 * 为什么必须不同：router 收参考图先过 `new Set([...])` 去重 —— 全用同一个
 * base64 的话，连 4 张到 host 也只剩 1 张，测不出「首尾帧要两张 / 参考图多张」。
 * （host 不解析图片内容，只内联转发，所以尾部字节不影响链路。）
 */
const pngVariant = (n) =>
  `data:image/png;base64,${Buffer.concat([PNG_BYTES, Buffer.from([0x41 + n])]).toString('base64')}`;
/** 假 MP4（ftyp 开头几个字节就够：host 只负责下载转存，不解析内容）。 */
const MP4_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x01, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
]);

const MODEL_ID = 'wan3.0-video';
const PRIME_ID = 'wan3.0-video-prime';
const CHANNEL_ID = 'dashscope-wan3';
const CHANNEL_LABEL = '百炼万相回归';
const OK_TASK = 'task-wan3-ok';
const BAD_TASK = 'task-wan3-bad';
const SUBMIT_PATH = '/api/v1/services/aigc/video-generation/video-synthesis';
const TASKS_PATH = '/api/v1/tasks/';

const received = [];
let submitCount = 0;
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

    if (req.url === '/wan3-result.mp4' || String(req.url).startsWith('/wan3-result.mp4?')) {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end(MP4_BYTES);
      return;
    }

    if (req.method === 'POST' && req.url === SUBMIT_PATH) {
      submitCount += 1;
      // 失败任务用提示词里的 FAIL 触发（模型名必须落在 wan3 正则里，不能另造 doomed 名）
      const text = typeof body?.input?.prompt === 'string' ? body.input.prompt : '';
      const taskId = /FAIL/.test(text) ? BAD_TASK : OK_TASK;
      return json(200, {
        output: { task_id: taskId, task_status: 'PENDING' },
        request_id: 'rid-submit',
      });
    }

    if (req.method === 'GET' && req.url.startsWith(TASKS_PATH)) {
      const taskId = decodeURIComponent(req.url.slice(TASKS_PATH.length));
      const polls = (pollCounts.get(taskId) ?? 0) + 1;
      pollCounts.set(taskId, polls);
      if (polls < 2) {
        return json(200, { request_id: 'rid-poll', output: { task_id: taskId, task_status: 'RUNNING' } });
      }
      if (taskId === BAD_TASK) {
        return json(200, {
          request_id: 'rid-bad',
          output: { task_id: taskId, task_status: 'FAILED', code: 'InvalidParameter', message: 'duration must be 2-30' },
        });
      }
      // 万相3.0 的收尾形状：output.video_url（不是 content.video_url，也不是 results[]）。
      return json(200, {
        request_id: 'rid-poll',
        output: {
          task_id: taskId,
          task_status: 'SUCCEEDED',
          video_url: `${base}/wan3-result.mp4?sig=1`,
        },
        usage: { video_duration: 5, video_ratio: '16:9', video_resolution: '720P' },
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
  return received.filter((item) => item.method === 'GET' && item.url.startsWith(TASKS_PATH));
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
      models: [{ id: MODEL_ID, kind: 'video' }],
      ...patch,
    },
  });
}

// ---------------------------------------------------------------------------
console.log('\n=== 通道：方言与视频参数表 ===');
{
  const saved = await saveChannel();
  const channel = (saved.json().channels ?? []).find((item) => item.id === CHANNEL_ID) ?? {};
  check('保存通道：200', saved.status === 200, String(saved.status));
  check(
    '方言：显式 dashscope 存得住，dialectDetected 也是 dashscope',
    channel.dialect === 'dashscope' && channel.dialectDetected === 'dashscope',
    JSON.stringify({ dialect: channel.dialect, detected: channel.dialectDetected }),
  );
  const profile = channel.models?.[0]?.videoProfile ?? null;
  check(
    'videoProfile 下发：480p/720p/1080p、时长 2–30、参考图最多 10 张',
    Array.isArray(profile?.resolutions) &&
      profile.resolutions.join(',') === '480p,720p,1080p' &&
      profile.minSeconds === 2 &&
      profile.maxSeconds === 30 &&
      profile.maxImages === 10 &&
      profile.maxVideos === 0,
    JSON.stringify(profile ?? null).slice(0, 240),
  );
  check(
    '宽高比含 adaptive（端点默认值，画布下拉里要能选到）',
    Array.isArray(profile?.aspectRatios) && profile.aspectRatios.includes('adaptive'),
    JSON.stringify(profile?.aspectRatios ?? null),
  );
}

// ---------------------------------------------------------------------------
console.log('\n=== 文生视频：路径 / 异步头 / input.prompt + parameters（大写 P）===');
{
  const before = submitCount;
  const result = await generate({
    projectId: 'proj-wan3',
    nodeId: 'n-wan3',
    prompt: '一只小猫在月光下的屋顶上奔跑，城市的霓虹灯在远处闪烁，电影级画质。',
    videoModel: MODEL_ID,
    resolution: '720p',
    aspectRatio: '16:9',
    duration: 5,
  });
  const body = JSON.parse(result.body);
  check('出片 → 200', result.status === 200, `status=${result.status} ${result.body.slice(0, 200)}`);

  const submit = lastSubmit() ?? {};
  check(
    '提交路径 = /api/v1/services/aigc/video-generation/video-synthesis',
    submit.url === SUBMIT_PATH,
    String(submit.url),
  );
  check(
    '带 X-DashScope-Async: enable',
    submit.headers?.['x-dashscope-async'] === 'enable',
    String(submit.headers?.['x-dashscope-async']),
  );
  check('鉴权头是 Bearer', submit.headers?.authorization === 'Bearer sk-dashscope-test');
  check('model 是纯模型 ID', submit.body?.model === MODEL_ID, String(submit.body?.model));
  check(
    'input.prompt 是画布提示词（没有透 projectId/nodeId）',
    submit.body?.input?.prompt === '一只小猫在月光下的屋顶上奔跑，城市的霓虹灯在远处闪烁，电影级画质。' &&
      submit.body?.projectId === undefined && submit.body?.nodeId === undefined,
    JSON.stringify(Object.keys(submit.body ?? {})),
  );
  check('纯文生视频不发 input.media', submit.body?.input?.media === undefined,
    JSON.stringify(submit.body?.input?.media ?? null));
  const parameters = submit.body?.parameters ?? {};
  check(
    'parameters = {resolution:"720P", ratio:"16:9", duration:5}（resolution 大写 P）',
    parameters.resolution === '720P' && parameters.ratio === '16:9' && parameters.duration === 5,
    JSON.stringify(parameters),
  );
  check(
    'audio / watermark / prompt_extend 不发（走端点默认 true/false/true）',
    parameters.audio === undefined && parameters.watermark === undefined && parameters.prompt_extend === undefined,
    JSON.stringify(Object.keys(parameters)),
  );

  const polls = pollCalls();
  check(
    '任务号取自 output.task_id，轮询 /api/v1/tasks/{id}（与百炼图像同一条轮询口）',
    polls.length >= 2 && polls[0]?.url === `${TASKS_PATH}${OK_TASK}`,
    `${polls.length} 次 · ${polls[0]?.url}`,
  );
  check(
    '结果从 output.video_url 认出来（一条）',
    Array.isArray(body.resultUrls) && body.resultUrls.length === 1,
    JSON.stringify(body.resultUrls ?? null),
  );
  check('返回的是本站素材 URL（临时链接已下载转存）',
    String(body.resultUrl).startsWith('/api/aifisher/canvas/media/'), String(body.resultUrl));
  const filePath = diskPathOf(body.resultUrl);
  check('结果文件真的落盘', existsSync(filePath), filePath.slice(-70));
  if (existsSync(filePath)) {
    check('落盘内容与图床字节一致', readFileSync(filePath).equals(MP4_BYTES));
  }
  check('这一轮真的提交了（不是复用上一轮）', submitCount === before + 1, `${before} → ${submitCount}`);
}

// ---------------------------------------------------------------------------
console.log('\n=== 开关与档位折算 ===');
{
  const audioOff = await generate({
    projectId: 'proj-wan3',
    prompt: '静音版本',
    videoModel: MODEL_ID,
    resolution: '480p',
    aspectRatio: 'adaptive',
    duration: 10,
    generate_audio: false,
    watermark: true,
  });
  const parameters = lastSubmit()?.body?.parameters ?? {};
  check('generate_audio=false → parameters.audio=false', audioOff.status === 200 && parameters.audio === false,
    JSON.stringify(parameters));
  check('watermark=true → parameters.watermark=true', parameters.watermark === true, JSON.stringify(parameters));
  check('ratio=adaptive 原样发', parameters.ratio === 'adaptive', JSON.stringify(parameters));
  check('480p → "480P"', parameters.resolution === '480P', String(parameters.resolution));

  const twoK = await generate({
    projectId: 'proj-wan3',
    prompt: '2K 口径',
    videoModel: MODEL_ID,
    resolution: '2K',
    aspectRatio: '1:1',
    duration: 5,
  });
  check('2K → 折成 1080p 档 → "1080P"', twoK.status === 200 && lastSubmit()?.body?.parameters?.resolution === '1080P',
    String(lastSubmit()?.body?.parameters?.resolution));

  const weird = await generate({
    projectId: 'proj-wan3',
    prompt: '认不出的档位',
    videoModel: MODEL_ID,
    resolution: 'abc',
    aspectRatio: '9:16',
    duration: 5,
  });
  check('认不出的档位 → 按 720P 发（不静默降到 480P）',
    weird.status === 200 && lastSubmit()?.body?.parameters?.resolution === '720P',
    String(lastSubmit()?.body?.parameters?.resolution));

  const overLong = await generate({
    projectId: 'proj-wan3',
    prompt: '超长时长',
    videoModel: MODEL_ID,
    duration: 60,
  });
  check('duration 60 → 夹到 30', overLong.status === 200 && lastSubmit()?.body?.parameters?.duration === 30,
    String(lastSubmit()?.body?.parameters?.duration));
}

// ---------------------------------------------------------------------------
console.log('\n=== 首帧 / 首尾帧 / 多图参考：media[].type 与 base64 内联 ===');
{
  // 首帧：本机素材内联成 data URL（文档明确 media[].url 收 base64），且可以不带提示词
  const first = await generate({
    projectId: 'proj-wan3',
    prompt: '',
    videoModel: MODEL_ID,
    videoMode: 'first-frame',
    resolution: '720p',
    aspectRatio: 'adaptive',
    duration: 5,
    imageBase64: pngVariant(0),
  });
  const media = lastSubmit()?.body?.input?.media ?? [];
  check('首帧模式出片 → 200', first.status === 200, `status=${first.status} ${first.body.slice(0, 160)}`);
  check(
    'media = [{type:"first_frame", url:"data:image/png;base64,…"}]（内联，不走公网直链 422）',
    media.length === 1 && media[0]?.type === 'first_frame' &&
      String(media[0]?.url).startsWith('data:image/png;base64,'),
    JSON.stringify(media).slice(0, 160),
  );
  check('没提示词就不发 input.prompt', lastSubmit()?.body?.input?.prompt === undefined);

  // 首尾帧：两张图（必须是两个不同的 data URL，否则被 Set 去重成一张）
  const both = await generate({
    projectId: 'proj-wan3',
    prompt: '转场',
    videoModel: MODEL_ID,
    videoMode: 'i2v-first-last-frame',
    duration: 5,
    imageBase64: [pngVariant(0), pngVariant(1)],
  });
  const bothMedia = lastSubmit()?.body?.input?.media ?? [];
  check(
    '首尾帧：media = [first_frame, last_frame]',
    both.status === 200 && bothMedia.length === 2 &&
      bothMedia[0]?.type === 'first_frame' && bothMedia[1]?.type === 'last_frame',
    JSON.stringify(bothMedia.map((m) => m.type)),
  );

  // 首尾帧只连了一张 → 422，不提交
  const beforeBad = submitCount;
  const oneFrame = await generate({
    projectId: 'proj-wan3',
    prompt: '转场',
    videoModel: MODEL_ID,
    videoMode: 'i2v-first-last-frame',
    duration: 5,
    imageBase64: pngVariant(0),
  });
  const oneBody = JSON.parse(oneFrame.body);
  check('首尾帧只连一张 → 422', oneFrame.status === 422, `status=${oneFrame.status} ${oneFrame.body.slice(0, 160)}`);
  check('错误码 CHANNEL_WAN3_FRAMES_REQUIRED', oneBody.code === 'CHANNEL_WAN3_FRAMES_REQUIRED', String(oneBody.code));
  check('**没有**把请求发出去', submitCount === beforeBad, `${beforeBad} → ${submitCount}`);

  // 首帧模式没连图 → 422
  const noFrame = await generate({
    projectId: 'proj-wan3',
    prompt: 'x',
    videoModel: MODEL_ID,
    videoMode: 'first-frame',
    duration: 5,
  });
  check('首帧模式没连图 → 422 CHANNEL_WAN3_FRAME_REQUIRED',
    noFrame.status === 422 && JSON.parse(noFrame.body).code === 'CHANNEL_WAN3_FRAME_REQUIRED',
    noFrame.body.slice(0, 160));

  // 多图参考：全部 reference_image（四张互不相同的 data URL）
  const refs = await generate({
    projectId: 'proj-wan3',
    prompt: '图1 里的角色在图2 的场景里跑步',
    videoModel: MODEL_ID,
    videoMode: 'reference-video',
    duration: 5,
    imageBase64: [pngVariant(0), pngVariant(1), pngVariant(2), pngVariant(3)],
  });
  const refMedia = lastSubmit()?.body?.input?.media ?? [];
  check(
    '多图参考：4 张全部 reference_image',
    refs.status === 200 && refMedia.length === 4 && refMedia.every((m) => m.type === 'reference_image'),
    JSON.stringify(refMedia.map((m) => m.type)),
  );

  // 空提示词 + 无素材 → 422
  const empty = await generate({ projectId: 'proj-wan3', prompt: '', videoModel: MODEL_ID, duration: 5 });
  check('空提示词 + 无素材 → 422 CHANNEL_WAN3_INPUT_EMPTY',
    empty.status === 422 && JSON.parse(empty.body).code === 'CHANNEL_WAN3_INPUT_EMPTY',
    empty.body.slice(0, 160));
}

// ---------------------------------------------------------------------------
console.log('\n=== prime 模型同一条分支 ===');
{
  const saved = await saveChannel({ models: [{ id: PRIME_ID, kind: 'video' }] });
  check('保存 prime 模型：200', saved.status === 200, String(saved.status));
  const primeProfile = (saved.json().channels ?? []).find((item) => item.id === CHANNEL_ID)?.models?.[0]?.videoProfile;
  check('prime 也带 videoProfile', Boolean(primeProfile?.resolutions?.length));
  const prime = await generate({
    projectId: 'proj-wan3',
    prompt: 'prime 档',
    videoModel: PRIME_ID,
    resolution: '1080p',
    duration: 8,
  });
  check('prime 出片 → 200，model 原样是 wan3.0-video-prime',
    prime.status === 200 && lastSubmit()?.body?.model === PRIME_ID,
    String(lastSubmit()?.body?.model));
}

// ---------------------------------------------------------------------------
console.log('\n=== 边界：非万相3.0 的视频模型 / 音频节点 ===');
{
  const saved = await saveChannel({ models: [{ id: 'wan2.6-t2i', kind: 'video' }] });
  check('保存 wan2.6-t2i（视频节点）：200', saved.status === 200, String(saved.status));
  const before = submitCount;
  const result = await generate({ projectId: 'proj-wan3', prompt: 'x', videoModel: 'wan2.6-t2i', duration: 5 });
  const body = JSON.parse(result.body);
  check('非万相3.0 的视频模型 → 422', result.status === 422, `status=${result.status} ${result.body.slice(0, 160)}`);
  check('错误码 CHANNEL_KIND_UNSUPPORTED，hint 指明换 wan3.0-video / -prime',
    body.code === 'CHANNEL_KIND_UNSUPPORTED' && /wan3\.0-video/.test(String(body.hint)),
    `${String(body.code)} · ${String(body.hint).slice(0, 80)}`);
  check('没有把请求发出去', submitCount === before, `${before} → ${submitCount}`);

  // 音频节点：百炼方言还是没翻 —— 通道上得先挂一条 kind=audio 的模型，
  // 才轮得到方言守卫说话（不然先撞「类型勾错」那条 422）。
  await saveChannel({
    models: [
      { id: MODEL_ID, kind: 'video' },
      { id: 'wan-audio-test', kind: 'audio' },
    ],
  });
  const audio = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
    projectId: 'proj-wan3',
    prompt: '一段风声',
    audioModel: 'wan-audio-test',
  });
  check('音频节点 → 422 CHANNEL_KIND_UNSUPPORTED',
    audio.status === 422 && JSON.parse(audio.body).code === 'CHANNEL_KIND_UNSUPPORTED',
    audio.body.slice(0, 160));

  await saveChannel();
}

// ---------------------------------------------------------------------------
console.log('\n=== 任务失败：output.task_status=FAILED 也要认成失败 ===');
{
  const result = await generate({ projectId: 'proj-wan3', prompt: 'FAIL 这条会失败', videoModel: MODEL_ID, duration: 5 });
  const body = JSON.parse(result.body);
  check('任务失败 → 502', result.status === 502, `status=${result.status} ${result.body.slice(0, 160)}`);
  check('错误码是 CHANNEL_TASK_FAILED', body.code === 'CHANNEL_TASK_FAILED', String(body.code));
  check('把端点原话带回来（duration must be 2-30）',
    String(body.error).includes('duration must be 2-30'), String(body.error).slice(0, 160));
  check('带任务号', String(body.taskId) === BAD_TASK, String(body.taskId));
}

// ---------------------------------------------------------------------------
console.log('\n=== 产物契约 ===');
{
  const hostBundle = readFileSync(resolve(ROOT, 'lib/index.js'), 'utf8');
  check('产物里有万相3.0 提交路径', hostBundle.includes('services/aigc/video-generation/video-synthesis'));
  check('产物里有 prime 模型枚举', hostBundle.includes('wan3.0-video-prime'));
  check('产物里有素材类型 first_frame/last_frame', hostBundle.includes('first_frame') && hostBundle.includes('last_frame'));
}

upstream.close();
console.log(`\nSUMMARY pass=${pass} fail=${fail}`);
if (fail) {
  console.log('失败项：');
  for (const name of failures) console.log(`  - ${name}`);
}
process.exit(fail ? 1 : 0);