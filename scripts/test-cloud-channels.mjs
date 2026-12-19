/**
 * 「自配 OpenAI 通道（多通道 + 每通道多模型）」回归（scripts/test-cloud-channels.mjs）。
 *
 * 起因（2026-10-16，用户原话「OpenAI通道我希望可以配置好几个，并且可以选择多条单独模型」）：
 * v1.4 起本插件只能配**一个** OpenAI 兼容端点（AIFISHER_CLOUD_BASE_URL），模型也只能从 vendor
 * 静态目录里挑，想用魔搭/中转站真实的模型 ID 时每个目录条目只能存一个覆盖值。
 * v1.11 把这些做成「通道」：一条通道 = 名称 + Base URL + API Key + 它提供哪些模型（可多选）。
 * v1.13 起那条旧的单端点**整体下架**（设置卡片、可写白名单、生成兜底、importLegacy 全没了），
 * 所以这里也顺手钉住「旧面已经不存在」的几条断言。
 *
 * 这条用例验三层：
 *   ① host 侧通道表：CRUD / 探测（GET /models）/ 密钥不回显 / 旧单端点已下架；
 *   ② 请求翻译：画布请求 → `{model, prompt, n, size, 参考图字段…}`（**不带**画布内部字段），
 *      并且按模型名分发到正确的通道；类型不匹配时给可读的 422；
 *      **请求方言**（openai 用 `image` / 魔搭用 `image_url`）与「n 无效就真的提交几次」
 *      也钉在这里（见 3c）—— 那条静默出错路径没有任何报错可依赖，只能靠断言守；
 *   ③ 画布侧：真挂画布，确认「运行时注册表」把通道模型塞进 vendor 目录、下拉白名单放行，
 *      并且点生图按钮能把请求打到该通道的假端点上、结果落素材库。
 *
 * 用法：node scripts/test-cloud-channels.mjs   （需要先 pnpm build）
 */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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

/** 1x1 透明 PNG（真字节：验落盘的确实是上游给的那张图）。 */
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

const IMAGE_MODEL_ID = 'Qwen/Qwen-Image';
const TEXT_MODEL_ID = 'Qwen/Qwen3-VL-30B';
const CHANNEL_LABEL = '魔搭 ModelScope';
/** 画布上的模型名 = `${通道名} · ${模型 ID}`（两个通道有同名模型时靠它分辨）。 */
const IMAGE_MODEL_NAME = `${CHANNEL_LABEL} · ${IMAGE_MODEL_ID}`;
const TEXT_MODEL_NAME = `${CHANNEL_LABEL} · ${TEXT_MODEL_ID}`;
/** 自定义模型名（别名）：填了它，画布上就显示这个短名字（见「自定义模型名」一节）。 */
const IMAGE_MODEL_ALIAS = '魔搭出图';
const PROJECT_ID = 'proj-cloud-channels';
const NODE_ID = 'node-channel-image';
const TEXT_REPLY = '你好，我是自配通道。';
/** 异步任务（魔搭那套）用的模型与任务号。 */
const ASYNC_MODEL_ID = 'async/Image-Async';
const ASYNC_FAIL_MODEL_ID = 'async/Image-Doomed';
const ASYNC_TASK_ID = 'task-ok';
const ASYNC_FAIL_TASK_ID = 'task-bad';
let asyncPolls = 0;
/** 魔搭方言那条通道的模型：请求形状按魔搭来（参考图放 image_url）。 */
const MS_MODEL_ID = 'ms/Qwen-Image-Turbo';
let msCalls = 0;
/**
 * FisherAI（work-fisher）方言那条通道的模型：**异步任务网关**
 * （POST /image/generations 回 task_id → 轮询 /image/generations/{id}），
 * 参考图必须先 POST /files/upload 换成公网直链再放进 `images`。
 */
const WF_MODEL_ID = 'workfisher-image-g-v2.5-lowprice';
const WF_FAIL_MODEL_ID = 'workfisher-image-g-v2.5-Doomed';
/**
 * FisherAI 视频那条（2026-10-20 用户给的 minimax-h3-ow-r2v curl）：POST /video/generations 回
 * `{id, task_id, status:'queued'}` → 轮询 `/video/generations/{id}`（**图片那套两层 data**：
 * data.status 大写 IN_PROGRESS/SUCCESS，收尾地址在 data.result_url 与 data.data.content.video_url）。
 */
const WF_VIDEO_MODEL_ID = 'minimax-h3-ow-r2v';
let wfVideoSeq = 0;
const wfVideoPolls = new Map();
/** 假视频字节（落盘只验字节与后缀，内容不必是真 mp4）。 */
const MP4_BYTES = Buffer.from('dsh-aifisher-canvas fake mp4 payload');
let wfUploads = 0;
/** 上传请求**尝试次数**（含被掐断的），用来量「重试真的发生了」。 */
let wfUploadAttempts = 0;
/** 还要掐断几次上传（模拟瞬时 ECONNRESET）。 */
let wfUploadFaults = 0;
/** 一直掐断（模拟链路彻底不通）。 */
let wfUploadDead = false;
let wfTaskSeq = 0;
/**
 * v1.31「画布节点上要看得见 403 的真原因」：打开后通用图片路由一律回 403 额度不足。
 * 用它把**同一个节点**第二次生成打成 403，验节点上的 errorMessage 没被 vendor 改写成
 * 「权限被拒绝。请检查 API Key 配置。」（那种改写会把「余额不足」误导成「密钥配错」）。
 */
let quotaGate = false;
const wfPolls = new Map();
/**
 * v1.101 图层拆分（`dola-seedream-5.0-flash-layer-decomposition`）：
 * 一次任务回「1 张底图 + 2 个图层」三张，用来验「多张结果怎么进画布」。
 */
let layerSeq = 0;
const layerPolls = new Map();
/**
 * v1.105 GPT Image 2.6 低价版（`zhenzhen-image-g-v2.6-lowprice`）：
 * 提交回 `{code:'success', data:{task_id}}` → 轮询 → `data.status='SUCCESS'`、`data.result_url`。
 */
const GPT_IMAGE_MODEL_ID = 'zhenzhen-image-g-v2.6-lowprice';
const GPT_26_FLARE_MODEL_ID = 'zhenzhen-image-g-v2.6-flare';
const GPT_26_SUNBURST_MODEL_ID = 'zhenzhen-image-g-v2.6-sunburst';
let gptImageSeq = 0;
const gptImagePolls = new Map();
/**
 * v1.121 Nano Banana（香蕉）系列（2026-12-06 用户原话「给画布接上真真网站的香蕉模型」）：
 * 与 GPT Image「g」系共用 `/v1/image/generations`，但档位在 `metadata.resolution`（小写）、
 * 比例走顶层 `size`、`n` 恒 1、**不发** quality/output_format、参考图 ≤14 张。
 */
const NB_MODEL_ID = 'zhenzhen-image-nb-2.1-lowprice';
const NB_TWO_MODEL_ID = 'zhenzhen-image-nb-2';
/** v1.151 Nano Banana 3：档位/比例在顶层（大写 1K/2K/4K，低价版加 8K），请求形状与旧 NB 不同。 */
const NB3_MODEL_ID = 'zhenzhen-image-nb-3';
const NB3_LOWPRICE_MODEL_ID = 'zhenzhen-image-nb-3-lowprice';
const NB3_LAYER_MODEL_ID = 'zhenzhen-image-nb-3-layer-decomposition';
const NB3_LAYER_LOWPRICE_MODEL_ID = 'zhenzhen-image-nb-3-layer-decomposition-lowprice';
let nbSeq = 0;
const nbPolls = new Map();
/**
 * v1.156 VOSR2 4K 图片超分（`vosr2-image-upscale`）：只收恰好 1 张源图，
 * 请求体只有 `model + images[1]`（没有 prompt / 档位 / 画幅 / n），固定出 4K 一张。
 */
const VOSR2_MODEL_ID = 'vosr2-image-upscale';
let vosr2Seq = 0;
const vosr2Polls = new Map();
/**
 * v1.109 语音合成（`minimax-speech-2.8-turbo`）：异步 `POST /v1/audio/generations`
 * → 顶层 TaskDto → 轮询 `GET /v1/audio/generations/{id}`。
 * 收尾同一份 mp3 给两个地址（不同签名、同文件名），用来验 `dedupeResultRefs` 的音频分支。
 */
const SPEECH_MODEL_ID = 'minimax-speech-2.8-turbo';
const SPEECH_MODEL_NAME = 'MiniMax 语音 2.8 Turbo';
let speechSeq = 0;
const speechPolls = new Map();
/**
 * v1.110 声音克隆（FisherAI 的 `minimax-voice-clone`）：同一套异步音频路径，
 * 但参考音频与克隆参数都在 `metadata` 里，`custom_voice_id` 必填。
 */
const CLONE_MODEL_ID = 'minimax-voice-clone';
let cloneSeq = 0;
const clonePolls = new Map();
/**
 * v1.111 Suno 音乐生成（FisherAI 的 `suno-generation`）：同一套异步音频路径，
 * 但请求体是它自己的（`version` 必填、`prompt` 的语义由 `custom` 决定），
 * 收尾一次回**两首**（`data.data.result.music[]`），`data.result_url` 只是第一首。
 */
const SUNO_MODEL_ID = 'suno-generation';
let sunoSeq = 0;
const sunoPolls = new Map();
/** v1.111：画布那一段要验 Suno 的音频条目，通道在「收尾」那块建、验完就删。 */
let musicEntryChannelId = '';
/** 假 mp3 字节（落盘只验字节与后缀，内容不必是真音频）。 */
const MP3_BYTES = Buffer.from('dsh-aifisher-canvas fake mp3 payload');
/** 假 wav 字节（克隆样本：只要能被 /files/upload 读出来即可）。 */
const WAV_BYTES = Buffer.from('RIFF....WAVEfmt fake wav payload');

// ---------------------------------------------------------------- 假 OpenAI 兼容端点

const received = [];
let base = '';
const upstream = createServer((req, res) => {
  // ---- FisherAI 上传链路：可以按开关「把连接掐掉」（模拟 ECONNRESET / socket hang up）----
  // 2026-10-17 用户报障「上传参考素材到通道「Fisher」失败：fetch failed（ECONNRESET）」：
  // 上传免费、可安全重放，所以这里守的就是「掐断一次 → 自己再试一次就好」「一直断 → 给可读回执」。
  if (req.method === 'POST' && req.url === '/v1/files/upload') {
    wfUploadAttempts += 1;
    if (wfUploadDead || wfUploadFaults > 0) {
      if (!wfUploadDead) wfUploadFaults -= 1;
      // 用 RST 关（而不是普通 FIN）：客户端看到的就是用户那条报错里的 ECONNRESET
      req.socket.resetAndDestroy?.() ?? req.socket.destroy();
      return;
    }
  }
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
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      return json(200, {
        object: 'list',
        data: [
          { id: IMAGE_MODEL_ID },
          { id: 'Qwen/Qwen-Image-Edit' },
          { id: 'Wan2.2-T2V-A14B' },
          { id: TEXT_MODEL_ID },
        ],
      });
    }
    if (req.method === 'GET' && /^\/result-[\w-]+\.png$/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(PNG_BYTES);
    }
    // 音频结果（带签名查询串：同一份 mp3 的两个别名地址就是靠 `?sig=` 区分的）
    if (req.method === 'GET' && /^\/result-[\w-]+\.mp3(\?.*)?$/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      return res.end(MP3_BYTES);
    }
    // ---- FisherAI 视频：提交回 {id,task_id,status:'queued'}，轮询回**图片那套两层 data**
    //      （data.status 大写 IN_PROGRESS/SUCCESS，收尾地址在 data.result_url 与
    //      data.data.content.video_url —— 2026-10-20 用真 key 实测的原始形状）----
    if (req.method === 'POST' && req.url === '/v1/video/generations') {
      // ZZAI（api.seedance.nz）那套：提交回 `{code:'success', data:{task_id}}`（任务号在 data 里）
      if (String(body?.model ?? '').startsWith('minimax-h3-comfyui-')) {
        const taskId = `vid-${++wfVideoSeq}`;
        return json(200, { code: 'success', message: '', data: { task_id: taskId, status: 'SUBMITTED' } });
      }
      if (String(body?.model ?? '').startsWith('minimax-h3-')) {
        const taskId = `vid-${++wfVideoSeq}`;
        return json(200, {
          id: taskId,
          task_id: taskId,
          object: 'video',
          model: body.model,
          status: 'queued',
          progress: 0,
          created_at: 1792482081,
        });
      }
    }
    if (req.method === 'GET' && /^\/v1\/video\/generations\/vid-\d+$/.test(req.url)) {
      const taskId = req.url.split('/').pop();
      const polls = (wfVideoPolls.get(taskId) ?? 0) + 1;
      wfVideoPolls.set(taskId, polls);
      // 第一次故意 IN_PROGRESS：证明等到了终态，而不是把提交回执当结果
      if (polls === 1) {
        return json(200, {
          code: 'success',
          message: '',
          data: { task_id: taskId, status: 'IN_PROGRESS', progress: '50%', fail_reason: '' },
        });
      }
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          progress: '100%',
          usage: { amount: 0.198, currency: '¥' },
          result_url: `${base}/result-${taskId}.mp4`,
          fail_reason: '',
          data: {
            content: { video_url: `${base}/result-${taskId}.mp4` },
            id: taskId,
            status: 'succeeded',
          },
        },
      });
    }
    if (req.method === 'GET' && /^\/result-vid-\d+\.mp4$/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      return res.end(MP4_BYTES);
    }
    // ---- 魔搭方言那条通道的专用模型：每次提交回一个**不同**的结果 URL ----
    // （按次提交要把多份结果合并，撞成同一个 URL 会被去重掉，就验不出「真的提交了几次」）
    if (
      req.url === '/v1/images/generations' &&
      typeof body?.model === 'string' &&
      body.model.startsWith('ms/')
    ) {
      msCalls += 1;
      return json(200, { created: 1, model: body.model, data: [{ url: `${base}/result-ms-${msCalls}.png` }] });
    }
    // ---- 异步任务端点（魔搭那套：POST 只回 task_id，结果要轮询 /tasks/{id}）----
    if (req.url === '/v1/images/generations' && body?.model === ASYNC_MODEL_ID) {
      // 刻意把 task_status 写成 SUCCEED（魔搭实测就是这样，**不能信**它，必须去轮询）
      return json(200, { task_id: ASYNC_TASK_ID, task_status: 'SUCCEED', request_id: 'r1' });
    }
    if (req.url === '/v1/images/generations' && body?.model === ASYNC_FAIL_MODEL_ID) {
      return json(200, { task_id: ASYNC_FAIL_TASK_ID, task_status: 'RUNNING' });
    }
    if (req.method === 'GET' && req.url === `/v1/tasks/${ASYNC_TASK_ID}`) {
      asyncPolls += 1;
      if (asyncPolls === 1) return json(200, { task_id: ASYNC_TASK_ID, task_status: 'RUNNING', outputs: {} });
      return json(200, {
        task_id: ASYNC_TASK_ID,
        task_status: 'SUCCEED',
        output_images: [`${base}/result-2.png`],
      });
    }
    if (req.method === 'GET' && req.url === `/v1/tasks/${ASYNC_FAIL_TASK_ID}`) {
      return json(200, {
        task_id: ASYNC_FAIL_TASK_ID,
        task_status: 'FAILED',
        errors: { code: 500, message: '显存不够' },
      });
    }
    // ---- FisherAI（work-fisher）方言：/image/generations 是异步任务网关 ----
    // 真实形状（上游 relayProvider.js 实读）：提交回 {code,data:{task_id,status}}，
    // 轮询回 {code,data:{status,data:{content:{image_urls}},usage}}，状态机全大写。
    if (req.method === 'POST' && req.url === '/v1/files/upload') {
      wfUploads += 1;
      return json(200, { code: 'success', data: { url: `${base}/uploaded-${wfUploads}.png` } });
    }
    if (req.method === 'POST' && req.url === '/v1/image/generations') {
      const model = String(body?.model ?? '');
      if (model === WF_FAIL_MODEL_ID) {
        return json(200, { code: 'success', data: { task_id: 'wf-bad', status: 'SUBMITTED' } });
      }
      if (model.startsWith('workfisher-image-')) {
        return json(200, {
          code: 'success',
          data: { task_id: `wf-${++wfTaskSeq}`, status: 'SUBMITTED' },
        });
      }
    }
    if (req.method === 'GET' && /^\/v1\/image\/generations\/wf-(?:\d+|bad)$/.test(req.url)) {
      const taskId = req.url.split('/').pop();
      const polls = (wfPolls.get(taskId) ?? 0) + 1;
      wfPolls.set(taskId, polls);
      if (taskId === 'wf-bad' && polls >= 2) {
        return json(200, {
          code: 'success',
          data: { task_id: taskId, status: 'FAILURE', fail_reason: '内容未通过审核' },
        });
      }
      // 第一次故意回 IN_PROGRESS：证明我们真的等到了终态，而不是拿提交回执当结果
      if (polls === 1) return json(200, { code: 'success', data: { task_id: taskId, status: 'IN_PROGRESS' } });
      return json(200, {
        code: 'success',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          data: { content: { image_urls: [`${base}/result-${taskId}.png`] } },
          usage: { amount: 0.05355, currency: 'CNY' },
        },
      });
    }
    // ---- v1.101 ZZAI 图层拆分：真实形状（2026-11-21 实测）----
    //   POST /v1/image/generations → { code:'success', data:{ task_id } }
    //   GET  /v1/image/generations/{id}
    //     → data.status='SUCCESS'、data.data.content.image_urls=[底图, 图层1, 图层2]
    if (
      req.method === 'POST' &&
      req.url === '/v1/image/generations' &&
      /-layer-decomposition(?:-lowprice)?$/.test(String(body?.model ?? ''))
    ) {
      const taskId = `ly-${++layerSeq}`;
      return json(200, { code: 'success', message: '', data: { task_id: taskId, status: 'SUBMITTED' } });
    }
    if (req.method === 'GET' && /^\/v1\/image\/generations\/ly-\d+$/.test(req.url)) {
      const taskId = req.url.split('/').pop();
      const polls = (layerPolls.get(taskId) ?? 0) + 1;
      layerPolls.set(taskId, polls);
      // 第一次故意 IN_PROGRESS：证明等到了终态，而不是把提交回执当结果
      if (polls === 1) {
        return json(200, {
          code: 'success',
          message: '',
          data: { task_id: taskId, status: 'IN_PROGRESS', progress: '40%' },
        });
      }
      const urls = [`${base}/result-${taskId}-0.png`, `${base}/result-${taskId}-1.png`, `${base}/result-${taskId}-2.png`];
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          progress: '100%',
          usage: { amount: 0.336, currency: '¥' },
          // ★ 真实回执里底图会出现两次且**域名不同**（同一个对象两个 CDN 域名）：
          //   这里故意让 result_url / content.image_url 指向一个下载不了的域名，
          //   只有 image_urls 里的三个地址是真的 —— 收尾必须只认 image_urls，
          //   否则画布上会多出一张底图、后面每一格都错位（2026-11-21 真机踩到）。
          result_url: `https://aliased-cdn.invalid/result-${taskId}-0.png`,
          fail_reason: '',
          data: {
            content: {
              image_url: `https://aliased-cdn.invalid/result-${taskId}-0.png`,
              image_urls: urls,
              // 真实回执的几何：底图没有 boundingBox（整幅），图层各带自己的框。
              // host 要把它们换算成 layerStack 交给画布（合成器按框缩放贴回原位）。
              layers: urls.map((url, index) => ({
                url,
                zindex: index,
                outputType: 'png',
                size: '1000x500',
                ...(index === 0
                  ? {}
                  : {
                      name: index === 1 ? '人物' : '气泡',
                      boundingBox: {
                        absolute: index === 1 ? [100, 50, 400, 250] : [700, 20, 900, 170],
                        normalized: index === 1 ? [100, 100, 400, 500] : [700, 40, 900, 340],
                      },
                    }),
              })),
            },
            id: taskId,
            status: 'succeeded',
          },
        },
      });
    }
    // ---- v1.105 ZZAI GPT Image 2.6 低价版：真实形状（2026-11-21 实测）----
    //   POST /v1/image/generations {model,prompt,size,resolution,quality,output_format,n:1,images}
    //     → **顶层 TaskDto**：{ id, task_id, model, status:'queued', created_at }
    //       （与 H3 / 图层拆分的 {code:'success',data:{task_id}} 不是同一种包装）
    //   GET  /v1/image/generations/{id} → {code,data:{status:'SUCCESS', result_url, data.data.content.image_urls}}
    if (
      req.method === 'POST' &&
      req.url === '/v1/image/generations' &&
      /^zhenzhen-image-g-v2\.6-(?:lowprice|flare|sunburst)$/.test(String(body?.model ?? ''))
    ) {
      const taskId = `gi-${++gptImageSeq}`;
      return json(200, {
        created_at: Math.floor(Date.now() / 1000),
        id: taskId,
        task_id: taskId,
        model: GPT_IMAGE_MODEL_ID,
        status: 'queued',
      });
    }
    if (req.method === 'GET' && /^\/v1\/image\/generations\/gi-\d+$/.test(req.url)) {
      const taskId = req.url.split('/').pop();
      const polls = (gptImagePolls.get(taskId) ?? 0) + 1;
      gptImagePolls.set(taskId, polls);
      // 第一次故意 IN_PROGRESS：证明等到了终态，而不是拿提交回执当结果
      if (polls === 1) {
        return json(200, {
          code: 'success',
          message: '',
          data: { task_id: taskId, status: 'IN_PROGRESS', progress: '30%' },
        });
      }
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          progress: '100%',
          usage: { amount: 0.044, currency: '¥' },
          result_url: `${base}/result-${taskId}.png`,
        },
      });
    }
    // ---- v1.121 ZZAI Nano Banana（香蕉）：官方文档形状（2026-12-06）----
    //   POST /v1/image/generations {model,prompt,images?[≤14],n:1,size,metadata:{resolution}}
    //     → 顶层 TaskDto：{ id, task_id, model, status:'queued', created_at }
    //   GET  /v1/image/generations/{id} → {code,data:{status:'SUCCESS', result_url}}
    if (
      req.method === 'POST' &&
      req.url === '/v1/image/generations' &&
      /^zhenzhen-image-nb-/.test(String(body?.model ?? ''))
    ) {
      const taskId = `nb-${++nbSeq}`;
      return json(200, {
        created_at: Math.floor(Date.now() / 1000),
        id: taskId,
        task_id: taskId,
        model: body.model,
        status: 'queued',
      });
    }
    if (req.method === 'GET' && /^\/v1\/image\/generations\/nb-\d+$/.test(req.url)) {
      const taskId = req.url.split('/').pop();
      const polls = (nbPolls.get(taskId) ?? 0) + 1;
      nbPolls.set(taskId, polls);
      // 第一次故意 IN_PROGRESS：证明等到了终态，而不是把提交回执当结果
      if (polls === 1) {
        return json(200, {
          code: 'success',
          message: '',
          data: { task_id: taskId, status: 'IN_PROGRESS', progress: '40%' },
        });
      }
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          progress: '100%',
          usage: { amount: 0.08, currency: '¥' },
          result_url: `${base}/result-${taskId}.png`,
        },
      });
    }
    // ---- v1.156 ZZAI VOSR2 4K 图片超分：上游 ComfyUI_Seedance 的 VOSR2ImageUpscale 节点契约 ----
    //   POST /v1/image/generations { model:'vosr2-image-upscale', images:[恰好 1 张] }
    //     → 顶层 TaskDto（id + task_id）→ GET /v1/image/generations/{id}
    //     → data.status='SUCCESS'、data.result_url = 4K 图片
    if (
      req.method === 'POST' &&
      req.url === '/v1/image/generations' &&
      body?.model === VOSR2_MODEL_ID
    ) {
      const taskId = `vu-${++vosr2Seq}`;
      return json(200, {
        created_at: Math.floor(Date.now() / 1000),
        id: taskId,
        task_id: taskId,
        model: VOSR2_MODEL_ID,
        status: 'queued',
      });
    }
    if (req.method === 'GET' && /^\/v1\/image\/generations\/vu-\d+$/.test(req.url)) {
      const taskId = req.url.split('/').pop();
      const polls = (vosr2Polls.get(taskId) ?? 0) + 1;
      vosr2Polls.set(taskId, polls);
      // 第一次故意 IN_PROGRESS：证明等到了终态，不是把提交回执当结果
      if (polls === 1) {
        return json(200, {
          code: 'success',
          message: '',
          data: { task_id: taskId, status: 'IN_PROGRESS', progress: '40%' },
        });
      }
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          progress: '100%',
          usage: { amount: 0.1, currency: '¥' },
          result_url: `${base}/result-${taskId}.png`,
          data: { content: { image_url: `${base}/result-${taskId}.png` } },
        },
      });
    }
    // ---- v1.109 ZZAI MiniMax Speech 2.8 语音合成：真实形状（2026-11-24 实测）----
    //   POST /v1/audio/generations { model, prompt, metadata:{ voice_id } }
    //     → **顶层 TaskDto**：{ created_at, id, model, status:'queued', task_id }
    //   GET  /v1/audio/generations/{id}
    //     → { code:'success', data:{ status:'SUCCESS', usage, result_url,
    //          data:{ content:{ audio_url } } } }（两个地址 = 同一份 mp3 的两个签名域名）
    if (
      req.method === 'POST' &&
      req.url === '/v1/audio/generations' &&
      body?.model === SPEECH_MODEL_ID
    ) {
      const taskId = `sp-${++speechSeq}`;
      return json(200, {
        created_at: Math.floor(Date.now() / 1000),
        id: taskId,
        task_id: taskId,
        model: SPEECH_MODEL_ID,
        status: 'queued',
      });
    }
    if (req.method === 'GET' && /^\/v1\/audio\/generations\/sp-\d+$/.test(req.url)) {
      const taskId = req.url.split('/').pop();
      const polls = (speechPolls.get(taskId) ?? 0) + 1;
      speechPolls.set(taskId, polls);
      // 第一次故意 IN_PROGRESS：证明等到了终态，而不是把提交回执当结果
      if (polls === 1) {
        return json(200, {
          code: 'success',
          message: '',
          data: { task_id: taskId, status: 'IN_PROGRESS', progress: '50%' },
        });
      }
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          progress: '100%',
          usage: { amount: 0.003142, currency: '¥' },
          fail_reason: '',
          // 同一份文件的**两个签名地址**（真机：result_url 在 xiaoyaoyou 域、content.audio_url 在 COS 域）
          result_url: `${base}/result-${taskId}.mp3?sig=a`,
          data: { content: { audio_url: `${base}/result-${taskId}.mp3?sig=b` } },
        },
      });
    }
    // ---- v1.110 FisherAI MiniMax 声音克隆（`minimax-voice-clone`）：真机形状（2026-11-24）----
    //   POST /v1/audio/generations { model, prompt,
    //     metadata:{ audio_url, custom_voice_id, accuracy, need_noise_reduction,
    //                need_volume_normalization, tts_model } }
    //     → 顶层 TaskDto；参考音频只收公网直链（先 POST /files/upload）
    //   GET  /v1/audio/generations/{id} → data.status=SUCCESS + result_url / content.audio_url
    if (
      req.method === 'POST' &&
      req.url === '/v1/audio/generations' &&
      body?.model === CLONE_MODEL_ID
    ) {
      const taskId = `vc-${++cloneSeq}`;
      return json(200, {
        created_at: Math.floor(Date.now() / 1000),
        id: taskId,
        task_id: taskId,
        model: CLONE_MODEL_ID,
        status: 'queued',
      });
    }
    if (req.method === 'GET' && /^\/v1\/audio\/generations\/vc-\d+$/.test(req.url)) {
      const taskId = req.url.split('/').pop();
      const polls = (clonePolls.get(taskId) ?? 0) + 1;
      clonePolls.set(taskId, polls);
      if (polls === 1) {
        return json(200, {
          code: 'success',
          message: '',
          data: { task_id: taskId, status: 'IN_PROGRESS', progress: '50%' },
        });
      }
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          progress: '100%',
          usage: { amount: 4.16, currency: '¥' },
          fail_reason: '',
          result_url: `${base}/result-${taskId}.mp3?sig=a`,
          data: { content: { audio_url: `${base}/result-${taskId}.mp3?sig=b` } },
        },
      });
    }
    // ---- v1.111 FisherAI Suno 音乐（`suno-generation`）：真机 + apimart 文档形状（2026-11-24）----
    //   POST /v1/audio/generations { model, version, custom, instrumental,
    //     prompt, title?, style?, vocal_gender? } → { code:200, data:[{ status:'submitted', task_id }] }
    //   GET  /v1/audio/generations/{id} → data.status=SUCCESS + data.data.result.music[2 首]
    if (
      req.method === 'POST' &&
      req.url === '/v1/audio/generations' &&
      body?.model === SUNO_MODEL_ID
    ) {
      const taskId = `mu-${++sunoSeq}`;
      return json(200, { code: 200, data: [{ status: 'submitted', task_id: taskId }] });
    }
    if (req.method === 'GET' && /^\/v1\/audio\/generations\/mu-\d+$/.test(req.url)) {
      const taskId = req.url.split('/').pop();
      const polls = (sunoPolls.get(taskId) ?? 0) + 1;
      sunoPolls.set(taskId, polls);
      if (polls === 1) {
        return json(200, {
          code: 'success',
          message: '',
          data: { task_id: taskId, status: 'IN_PROGRESS', progress: '50%' },
        });
      }
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          progress: '100%',
          usage: { amount: 0.407532, currency: '¥' },
          fail_reason: '',
          // 真机：`result_url` 只有**第一首**；两首都在 `data.data.result.music[]` 里，
          // 每首还带一张封面图（`image_url`）—— 封面不能被当成音频结果收下来。
          result_url: `${base}/result-${taskId}-a.mp3`,
          data: {
            code: 200,
            data: {
              result: {
                music: [
                  {
                    audio_url: `${base}/result-${taskId}-a.mp3`,
                    title: 'The Wrong Pie',
                    duration: 113.6,
                    image_url: `${base}/cover-${taskId}-a.jpeg`,
                  },
                  {
                    audio_url: `${base}/result-${taskId}-b.mp3`,
                    title: "It'll Hold",
                    duration: 114.4,
                    image_url: `${base}/cover-${taskId}-b.jpeg`,
                  },
                ],
              },
            },
          },
        },
      });
    }
    // ---- 额度不足（403）：上游原话照传，另外补一句人话 ----
    if (req.url === '/v1/images/generations' && body?.model === 'quota/Exhausted') {      return json(403, { code: 'insufficient_user_quota', message: '用户额度不足，无法预扣 ¥0.048752' });
    }
    if (req.url === '/v1/images/generations') {
      if (quotaGate) {
        return json(403, {
          code: 'insufficient_user_quota',
          message: '用户额度不足，无法预扣 ¥0.048752',
        });
      }
      return json(200, { created: 1, model: body?.model, data: [{ url: `${base}/result-1.png` }] });
    }
    if (req.url === '/v1/chat/completions') {
      return json(200, {
        model: body?.model,
        choices: [{ message: { role: 'assistant', content: TEXT_REPLY } }],
      });
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'no such path' }, path: req.url }));
  });
});
await new Promise((done) => upstream.listen(0, '127.0.0.1', done));
base = `http://127.0.0.1:${upstream.address().port}`;
const CHANNEL_BASE_URL = `${base}/v1`;

// ---------------------------------------------------------------- host 半

const host = await startHost({
  env: {
    // 这轮测的是自配通道：旧单端点（v1.13 已移除）与方舟都清掉，
    // 免得环境里残留的 AIFISHER_CLOUD_* 影响判断（它们的用例在 test-cloud-generation /
    // test-ark-generation 里）
    AIFISHER_CLOUD_BASE_URL: null,
    AIFISHER_CLOUD_API_KEY: null,
    ARK_API_KEY: null,
  },
});

const channelsApi = (method, path = '', body) => host.hostApi(method, `/cloud-channels${path}`, body);

/** 往假素材库里塞一张真字节图片，返回画布节点上那种本站 URL。 */
function seedLibraryImage(filename) {
  return seedLibraryFile('images', filename, PNG_BYTES);
}

/** 任意媒体类型的素材落盘（视频节点的参考视频/音频要真的能读出字节，才能过 /files/upload）。 */
function seedLibraryFile(kind, filename, bytes) {
  const dir = join(host.fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', PROJECT_ID, kind);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), bytes);
  return `/api/aifisher/canvas/media/${PROJECT_ID}/${kind}/${filename}`;
}

// ---- 1. 通道表 CRUD + 探测 -------------------------------------------------

console.log('\n=== 通道表：读取 / 探测 / 保存 ===');
{
  const empty = await channelsApi('GET');
  const body = empty.json();
  check('空表：GET /cloud-channels 200', empty.status === 200, String(empty.status));
  check('空表：channels = []', Array.isArray(body.channels) && body.channels.length === 0);
  check(
    '空表：响应里已经没有 legacy 字段（v1.13 移除自配单端点）',
    body.legacy === undefined,
    JSON.stringify(body.legacy),
  );

  const probeCountBefore = received.length;
  const probe = await channelsApi('POST', '', {
    action: 'probe',
    baseUrl: CHANNEL_BASE_URL,
    apiKey: 'sk-channel-1',
  });
  const probeBody = probe.json();
  check('探测：GET {baseUrl}/models 成功', probe.status === 200, String(probe.status));
  check('探测：4 个模型 ID 都读到了', probeBody.models?.length === 4, JSON.stringify(probeBody.models));
  check(
    '探测：把 API Key 作为 Bearer 发出去',
    received
      .slice(probeCountBefore)
      .some((item) => item.headers?.authorization === 'Bearer sk-channel-1'),
    JSON.stringify(received.slice(probeCountBefore).map((item) => item.headers?.authorization)),
  );

  const unreachable = await channelsApi('POST', '', {
    action: 'probe',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'sk-x',
  });
  check(
    '探测：端点不可达 → 502 CHANNEL_UNREACHABLE',
    unreachable.status === 502 && unreachable.json().code === 'CHANNEL_UNREACHABLE',
    `${unreachable.status} ${unreachable.text.slice(0, 120)}`,
  );

  const badUrl = await channelsApi('POST', '', {
    action: 'save',
    channel: { label: 'x', baseUrl: 'not-a-url' },
  });
  check(
    '保存：Base URL 不合法 → 422 CHANNEL_BASE_URL_INVALID',
    badUrl.status === 422 && badUrl.json().code === 'CHANNEL_BASE_URL_INVALID',
    `${badUrl.status} ${badUrl.text.slice(0, 120)}`,
  );

  const save = await channelsApi('POST', '', {
    action: 'save',
    channel: {
      label: CHANNEL_LABEL,
      baseUrl: CHANNEL_BASE_URL,
      apiKey: 'sk-channel-1',
      models: [
        { id: IMAGE_MODEL_ID, kind: 'image' },
        { id: TEXT_MODEL_ID, kind: 'text' },
        { id: 'Wan2.2-T2V-A14B', kind: 'video' },
      ],
    },
  });
  const savedBody = save.json();
  check(
    '保存：200 并回整张表',
    save.status === 200 && savedBody.channels?.length === 1,
    `${save.status} ${save.text.slice(0, 160)}`,
  );
  const saved = savedBody.channels?.[0] ?? {};
  check('保存：模型三条都进去了', saved.models?.length === 3, JSON.stringify(saved.models));
  check(
    '保存：密钥**不**回显（apiKeySet 才是给界面的字段）',
    saved.apiKey === undefined && saved.apiKeySet === true,
    JSON.stringify(saved),
  );
  check('保存：整张表里没有密钥值', !save.text.includes('sk-channel-1'), save.text.slice(0, 200));
  const channelId = saved.id;

  const listed = (await channelsApi('GET')).json();
  check(
    '再读一次：通道还在、三条模型都在',
    listed.channels?.length === 1 && listed.channels[0].models?.length === 3,
    JSON.stringify(listed.channels?.[0]?.models),
  );

  // ---- 2. 模型可用性（画布下拉的数据源）-----------------------------------
  const availability = (
    await host.hostApi('GET', '/generation/model-availability?resolution=1K&aspectRatio=1:1')
  ).json();
  const group = (availability.groups ?? []).find((item) => item.canonicalModel === IMAGE_MODEL_NAME);
  check(
    '可用性：通道模型成了一个模型组',
    Boolean(group),
    JSON.stringify((availability.groups ?? []).map((g) => g.canonicalModel)).slice(0, 200),
  );
  const variant = group?.variants?.[0];
  check('可用性：来源名是通道名', variant?.sourceLabel === CHANNEL_LABEL, String(variant?.sourceLabel));
  check(
    '可用性：标成已连接（否则画布下拉里不显示）',
    variant?.configured === true,
    String(variant?.configured),
  );
  check(
    '可用性：不编价格（null + 说明）',
    variant?.price === null && String(variant?.priceNote).includes('端点'),
    JSON.stringify(variant?.priceNote),
  );

  // ---- 3. 生成分发：图片 / 文本 / 类型不匹配 ------------------------------
  console.log('\n=== 生成分发 ===');
  const before = received.length;
  const image = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
    projectId: PROJECT_ID,
    nodeId: NODE_ID,
    prompt: '一只猫在雨里走过霓虹街道',
    imageModel: IMAGE_MODEL_NAME,
    resolution: '1K',
    aspectRatio: '16:9',
    generateCount: 2,
  });
  const imageBody = JSON.parse(image.body);
  const call = received.slice(before).find((item) => item.url === '/v1/images/generations');
  check(
    '图片：请求打到通道的 /v1/images/generations',
    Boolean(call),
    JSON.stringify(received.slice(before).map((i) => i.url)),
  );
  check('图片：发出去的是**纯模型 ID**', call?.body?.model === IMAGE_MODEL_ID, String(call?.body?.model));
  check(
    '图片：提示词原样带过去',
    call?.body?.prompt === '一只猫在雨里走过霓虹街道',
    String(call?.body?.prompt),
  );
  check('图片：1K + 16:9 → 1024x576', call?.body?.size === '1024x576', String(call?.body?.size));
  check('图片：生成数量 → n', call?.body?.n === 2, String(call?.body?.n));
  check(
    '图片：鉴权用通道自己的 Key',
    call?.headers?.authorization === 'Bearer sk-channel-1',
    String(call?.headers?.authorization),
  );
  check(
    '图片：**不**把画布内部字段透给端点（imageModel/nodeId/projectId）',
    call?.body?.imageModel === undefined &&
      call?.body?.nodeId === undefined &&
      call?.body?.projectId === undefined,
    JSON.stringify(Object.keys(call?.body ?? {})),
  );
  check(
    '图片：200 且结果落素材库',
    image.status === 200 && String(imageBody.resultUrl).startsWith('/api/aifisher/canvas/media/'),
    `${image.status} ${String(imageBody.resultUrl).slice(0, 80)}`,
  );
  check(
    '图片：回执里带通道信息（排查用）',
    imageBody.channel === channelId && imageBody.channelLabel === CHANNEL_LABEL,
    JSON.stringify({ channel: imageBody.channel, label: imageBody.channelLabel }),
  );
  check(
    '图片：结果字节真的落盘',
    (() => {
      if (!imageBody.resultUrl) return false;
      const rel = decodeURIComponent(
        String(imageBody.resultUrl).split('?')[0].replace('/api/aifisher/canvas/media/', ''),
      );
      return existsSync(
        join(host.fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', ...rel.split('/')),
      );
    })(),
    String(imageBody.resultUrl).slice(0, 80),
  );

  const text = await host.dispatch('POST', '/api/aifisher/canvas/generate-text', {
    projectId: PROJECT_ID,
    prompt: '打个招呼',
    textModel: TEXT_MODEL_NAME,
  });
  const textBody = JSON.parse(text.body);
  const textCall = received.find((item) => item.url === '/v1/chat/completions');
  check('文本：打到通道的 /v1/chat/completions', Boolean(textCall), JSON.stringify(received.map((i) => i.url)));
  check('文本：model = 纯模型 ID', textCall?.body?.model === TEXT_MODEL_ID, String(textCall?.body?.model));
  check(
    '文本：没有 messages 时包成 chat 请求',
    textCall?.body?.messages?.[0]?.content === '打个招呼',
    JSON.stringify(textCall?.body).slice(0, 120),
  );
  check('文本：结果文本取回来了', textBody.text === TEXT_REPLY, JSON.stringify(textBody.text));

  // ---- 3b. 异步任务：POST 只回 task_id，结果要轮询（魔搭实测）----------------
  console.log('\n=== 异步任务（task_id 轮询） ===');
  {
    const widened = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        id: channelId,
        label: CHANNEL_LABEL,
        baseUrl: CHANNEL_BASE_URL,
        models: [
          { id: IMAGE_MODEL_ID, kind: 'image' },
          { id: TEXT_MODEL_ID, kind: 'text' },
          { id: 'Wan2.2-T2V-A14B', kind: 'video' },
          { id: ASYNC_MODEL_ID, kind: 'image' },
          { id: ASYNC_FAIL_MODEL_ID, kind: 'image' },
        ],
      },
    });
    check(
      '通道扩到 5 条模型（含两条异步）',
      widened.status === 200 && widened.json().channels?.[0]?.models?.length === 5,
      `${widened.status} ${widened.text.slice(0, 140)}`,
    );

    const asyncStart = received.length;
    const done = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '异步出图',
      imageModel: `${CHANNEL_LABEL} · ${ASYNC_MODEL_ID}`,
      resolution: '1K',
      aspectRatio: '1:1',
    });
    const doneBody = JSON.parse(done.body);
    const calls = received.slice(asyncStart);
    const post = calls.find((item) => item.url === '/v1/images/generations');
    check(
      '异步：POST 带 X-ModelScope-Async-Mode（魔搭要靠它才真建任务）',
      post?.headers?.['x-modelscope-async-mode'] === 'true',
      String(post?.headers?.['x-modelscope-async-mode']),
    );
    const polls = calls.filter((item) => item.url === `/v1/tasks/${ASYNC_TASK_ID}`);
    check('异步：POST 回 task_id → 轮询 /tasks/{id}', polls.length >= 2, String(polls.length));
    check(
      '异步：轮询带 X-ModelScope-Task-Type: image_generation',
      polls[0]?.headers?.['x-modelscope-task-type'] === 'image_generation',
      String(polls[0]?.headers?.['x-modelscope-task-type']),
    );
    check(
      '异步：不把 POST 里的 task_status=SUCCEED 当结果（RUNNING 时继续轮询）',
      polls.length >= 2 && done.status === 200,
      `polls=${polls.length} status=${done.status}`,
    );
    check(
      '异步：收尾 output_images 被认出来并落素材库',
      done.status === 200 && String(doneBody.resultUrl).startsWith('/api/aifisher/canvas/media/'),
      `${done.status} ${String(doneBody.resultUrl).slice(0, 80)}`,
    );

    const failed = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '注定失败',
      imageModel: `${CHANNEL_LABEL} · ${ASYNC_FAIL_MODEL_ID}`,
      resolution: '1K',
      aspectRatio: '1:1',
    });
    const failedBody = JSON.parse(failed.body);
    check(
      '异步：任务 FAILED → 502 CHANNEL_TASK_FAILED 且带上端点给的原因',
      failed.status === 502 && failedBody.code === 'CHANNEL_TASK_FAILED' &&
        String(failedBody.error).includes('显存不够'),
      `${failed.status} ${failed.body.slice(0, 160)}`,
    );
  }

  // ---- 3c. 请求方言：参考图放哪个字段（魔搭只认 image_url）-----------------
  //
  // 2026-10-17 真机取证（scripts/verify-live-modelscope.mjs 复现）：同一张**纯红**参考图 +
  // 一个**一个字都没提颜色**的 prompt「保持原样输出」，看输出里的近红像素比例 ——
  //   image_url（数组）→ 100%；image → 9%；不带参考图 → 0%。
  // 即：用 `image` 时魔搭**不报错、不回 400，直接把参考图丢掉**按纯文生图跑完，
  // 于是「图片编辑」静默变成「重新画一张」。所以方言必须钉死在这个字段上。
  console.log('\n=== 请求方言（参考图字段 / 生成数量） ===');
  const REFERENCE = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
  {
    // ① 没显式配 → 按地址判定（这条通道只为验判定规则，存完即删，别影响后面的条数断言）
    const auto = await channelsApi('POST', '', {
      action: 'save',
      channel: { label: '魔搭自动判定', baseUrl: 'https://api-inference.modelscope.cn/v1', models: [] },
    });
    const autoChannels = auto.json().channels ?? [];
    const autoChannel = autoChannels.find((item) => item.label === '魔搭自动判定') ?? {};
    check(
      '方言：没配时按 Base URL 判定 —— 魔搭域名 → modelscope，本机地址 → openai',
      auto.status === 200 &&
        autoChannel.dialect === null &&
        autoChannel.dialectDetected === 'modelscope' &&
        autoChannels.find((item) => item.id === channelId)?.dialectDetected === 'openai',
      JSON.stringify(autoChannels.map((item) => [item.baseUrl, item.dialect, item.dialectDetected])),
    );
    await channelsApi('POST', '', { action: 'delete', id: autoChannel.id });

    // ② 显式方言优先于地址
    const msSave = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: '魔搭方言',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-ms',
        dialect: 'modelscope',
        models: [{ id: MS_MODEL_ID, kind: 'image' }],
      },
    });
    const msChannel = (msSave.json().channels ?? []).find((item) => item.label === '魔搭方言') ?? {};
    check(
      '方言：显式 modelscope 存得住，且压过地址判定（本机地址本来会判成 openai）',
      msSave.status === 200 &&
        msChannel.dialect === 'modelscope' &&
        msChannel.dialectDetected === 'modelscope',
      JSON.stringify({ dialect: msChannel.dialect, detected: msChannel.dialectDetected }),
    );

    // ③ OpenAI 兼容那条仍是 `image`（单张给字符串）—— 不能为了魔搭把别家一起改了
    const beforeRef = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '加一顶帽子',
      imageModel: IMAGE_MODEL_NAME,
      resolution: '1K',
      aspectRatio: '1:1',
      imageBase64: [REFERENCE],
    });
    const refCall = received.slice(beforeRef).find((item) => item.url === '/v1/images/generations');
    check(
      '方言：OpenAI 兼容那条照旧用 image（单张 = 字符串，没有 image_url）',
      refCall?.body?.image === REFERENCE && refCall?.body?.image_url === undefined,
      JSON.stringify(Object.keys(refCall?.body ?? {})),
    );

    // ④ 魔搭那条：参考图进 image_url（数组）、不带 n、按数量真的提交三次
    const msBefore = received.length;
    const msGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '给这张图加一顶帽子',
      imageModel: `魔搭方言 · ${MS_MODEL_ID}`,
      resolution: '1K',
      aspectRatio: '1:1',
      generateCount: 3,
      imageBase64: [REFERENCE],
    });
    const msBody = JSON.parse(msGen.body);
    const msPosts = received
      .slice(msBefore)
      .filter((item) => item.url === '/v1/images/generations');
    check(
      '方言：参考图放 image_url（数组），值就是画布送来的 data URL（不经公网也能编辑）',
      msPosts.length > 0 &&
        Array.isArray(msPosts[0]?.body?.image_url) &&
        msPosts[0].body.image_url[0] === REFERENCE,
      JSON.stringify(msPosts[0]?.body?.image_url).slice(0, 120),
    );
    check(
      '方言：**不**再带 OpenAI 的 image 字段（带了也会被静默丢掉）',
      msPosts.length > 0 && msPosts.every((item) => item.body?.image === undefined),
      JSON.stringify(msPosts.map((item) => Object.keys(item.body ?? {}))),
    );
    check(
      '方言：魔搭不认 n → 不带 n，改成真的提交 3 次（叫几张就有几张）',
      msPosts.length === 3 && msPosts.every((item) => item.body?.n === undefined),
      `posts=${msPosts.length} bodies=${JSON.stringify(msPosts.map((item) => item.body?.n))}`,
    );
    check(
      '方言：三次的结果合并成 3 张（resultUrls）',
      msGen.status === 200 && msBody.resultUrls?.length === 3,
      `${msGen.status} ${JSON.stringify(msBody.resultUrls)}`,
    );
    check(
      '方言：三张都落进素材库',
      (msBody.resultUrls ?? []).every((url) => String(url).startsWith('/api/aifisher/canvas/media/')),
      JSON.stringify(msBody.resultUrls),
    );
    check(
      '方言：回执里带 channelDialect（排查「图怎么不像编辑的」时第一眼就看它）',
      msBody.channelDialect === 'modelscope' && msBody.channelLabel === '魔搭方言',
      JSON.stringify({ dialect: msBody.channelDialect, label: msBody.channelLabel }),
    );

    // ⑤ 不认识的方言值 → 当「自动」（不留一个写死的错值赖着）
    const bogus = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        id: msChannel.id,
        label: '魔搭方言',
        baseUrl: CHANNEL_BASE_URL,
        dialect: 'not-a-dialect',
        models: [{ id: MS_MODEL_ID, kind: 'image' }],
      },
    });
    const bogusChannel = (bogus.json().channels ?? []).find((item) => item.id === msChannel.id) ?? {};
    check(
      '方言：不认识的取值被丢掉 = 回到自动（按地址判定 openai）',
      bogusChannel.dialect === null && bogusChannel.dialectDetected === 'openai',
      JSON.stringify({ dialect: bogusChannel.dialect, detected: bogusChannel.dialectDetected }),
    );

    // 收尾：这条通道只为上面几验存在，删掉，别影响后面「两条通道」的条数断言
    await channelsApi('POST', '', { action: 'delete', id: msChannel.id });
  }

  // ---- 3c-bis. 参考素材：画布的结果 URL 带缓存戳（?t=）也要读得懂 ----------------
  //
  // 2026-10-17 用户截图报障：节点上「参考素材读不出来：/api/aifisher/canvas/media/<项目>/images/
  // media-f3e89ede.png?t=1792243183952」。那串 `?t=` 是 vendor `withTimestamp()` 给 <img> 破缓存
  // 挂的，而同一个 URL 正好是**下一张图的参考素材** —— host 半必须按「URL 去掉查询串 = 素材身份」
  // 解析（mediaStore.parseMediaUrlRef），否则「拿刚生成的图再编辑一次」永远失败。
  // 另一半诉求：素材已被删时不能再说「外链图片请先下载到素材库」（方向说反了）。
  console.log('\n=== 参考素材：缓存戳（?t=）与已删除素材 ===');
  {
    const plain = seedLibraryImage('ref-plain.png');
    const stamped = `${plain}?t=1792243183952`;

    const before = received.length;
    const gen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '加一顶帽子',
      imageModel: IMAGE_MODEL_NAME,
      resolution: '1K',
      aspectRatio: '1:1',
      imageBase64: [stamped],
    });
    const call = received.slice(before).find((item) => item.url === '/v1/images/generations');
    check(
      '缓存戳：画布的结果 URL（带 ?t=…）照样被内联给端点',
      gen.status === 200 && String(call?.body?.image).startsWith('data:image/png;base64,'),
      `${gen.status} ${String(call?.body?.image).slice(0, 40)}`,
    );
    check(
      '缓存戳：内联的字节就是素材文件本身（?t= 没被算进文件名）',
      String(call?.body?.image) === `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
      String(call?.body?.image).slice(-24),
    );

    const gone = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '加一顶帽子',
      imageModel: IMAGE_MODEL_NAME,
      resolution: '1K',
      aspectRatio: '1:1',
      imageBase64: [`/api/aifisher/canvas/media/${PROJECT_ID}/images/gone-forever.png?t=1`],
    });
    const goneBody = JSON.parse(gone.body);
    check(
      '素材已不在库里 → 404 CHANNEL_REFERENCE_MISSING（不再是那句「外链图片请先下载」）',
      gone.status === 404 && goneBody.code === 'CHANNEL_REFERENCE_MISSING',
      `${gone.status} ${goneBody.code} ${String(goneBody.error).slice(0, 60)}`,
    );
    check(
      '素材已不在库里的文案说的是「已不在素材库里」',
      String(goneBody.error).includes('已不在素材库里'),
      String(goneBody.error).slice(0, 80),
    );
  }

  // ---- 3d. 请求方言：FisherAI（work-fisher，/image/generations + 异步任务）------
  //
  // 依据：用户 2026-10-17 给的 curl 样例（size:"16:9" / resolution:"1k" / nsfw_check:false）
  // + 上游 AIFISHER server/providers/relayProvider.js 实读的协议：
  //   路径 /image/generations（单数）、提交只回 task_id、结果轮询 /image/generations/{id}、
  //   状态机全大写（SUBMITTED/IN_PROGRESS/SUCCESS/FAILURE）、结果埋在 data.data.content.image_urls、
  //   参考图**只收公网直链**（先 POST /files/upload，不收 base64）。
  // 这几处全都「配错不报错」（路径错是网关 404、参考图错是当没传），只能靠断言钉。
  console.log('\n=== 请求方言：FisherAI（work-fisher） ===');
  {
    const auto = await channelsApi('POST', '', {
      action: 'save',
      channel: { label: 'FisherAI 自动判定', baseUrl: 'https://api.work-fisher.com/v1', models: [] },
    });
    const autoChannel =
      (auto.json().channels ?? []).find((item) => item.label === 'FisherAI 自动判定') ?? {};
    check(
      '方言：work-fisher 域名不用配，「自动」就判成 workfisher',
      auto.status === 200 &&
        autoChannel.dialect === null &&
        autoChannel.dialectDetected === 'workfisher',
      JSON.stringify({ dialect: autoChannel.dialect, detected: autoChannel.dialectDetected }),
    );
    await channelsApi('POST', '', { action: 'delete', id: autoChannel.id });

    const saved = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'FisherAI',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-wf',
        dialect: 'workfisher',
        models: [
          { id: WF_MODEL_ID, kind: 'image' },
          { id: WF_FAIL_MODEL_ID, kind: 'image' },
        ],
      },
    });
    const wfChannel = (saved.json().channels ?? []).find((item) => item.label === 'FisherAI') ?? {};
    check(
      '方言：显式 workfisher 存得住（本机地址本来会判成 openai）',
      saved.status === 200 && wfChannel.dialect === 'workfisher',
      JSON.stringify({ status: saved.status, dialect: wfChannel.dialect }),
    );

    const before = received.length;
    const gen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: 'A red ceramic teapot on a white table',
      imageModel: `FisherAI · ${WF_MODEL_ID}`,
      resolution: '1K',
      aspectRatio: '16:9',
    });
    const genBody = JSON.parse(gen.body);
    const calls = received.slice(before);
    const post = calls.find((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    check(
      '方言：路径是 /image/generations（单数），没有走 OpenAI 的 /images/generations',
      Boolean(post) && !calls.some((item) => item.url === '/v1/images/generations'),
      JSON.stringify(calls.map((item) => [item.method, item.url])),
    );
    check(
      '方言：宽高比走 size:"16:9"、档位走 resolution:"1k"（不是 1024x576 像素串）',
      post?.body?.size === '16:9' && post?.body?.resolution === '1k',
      JSON.stringify({ size: post?.body?.size, resolution: post?.body?.resolution }),
    );
    check(
      '方言：带 nsfw_check:false（文档样例里的字段，不传就按上游默认审核跑）',
      post?.body?.nsfw_check === false,
      String(post?.body?.nsfw_check),
    );
    check(
      '方言：一个任务只收 1 张 → n 固定 1（数量靠真的提交几次）',
      post?.body?.n === 1 && post?.body?.model === WF_MODEL_ID,
      JSON.stringify({ n: post?.body?.n, model: post?.body?.model }),
    );
    check(
      '方言：不发魔搭那套 X-ModelScope-Async-Mode 头（两家网关不是一回事）',
      post?.headers?.['x-modelscope-async-mode'] === undefined,
      String(post?.headers?.['x-modelscope-async-mode']),
    );
    const polls = calls.filter(
      (item) => item.method === 'GET' && /^\/v1\/image\/generations\/wf-\d+$/.test(item.url),
    );
    check(
      '方言：提交只回 task_id → 轮询「提交地址 + /{task_id}」',
      polls.length >= 2 && polls[0]?.url === '/v1/image/generations/wf-1',
      JSON.stringify(polls.map((item) => item.url)),
    );
    check(
      '方言：不拿 IN_PROGRESS 当结果（等到 SUCCESS 才收尾）',
      gen.status === 200 && polls.length >= 2,
      `status=${gen.status} polls=${polls.length}`,
    );
    check(
      '方言：结果从 data.data.content.image_urls 里认出来并落素材库',
      gen.status === 200 &&
        String(genBody.resultUrl).startsWith('/api/aifisher/canvas/media/') &&
        genBody.resultUrls?.length === 1,
      `${gen.status} ${JSON.stringify(genBody.resultUrls)}`,
    );
    check(
      '方言：回执带 channelDialect=workfisher（排查「图怎么不像编辑的」第一眼就看它）',
      genBody.channelDialect === 'workfisher' && genBody.channelLabel === 'FisherAI',
      JSON.stringify({ dialect: genBody.channelDialect, label: genBody.channelLabel }),
    );

    // 失败：状态机是大写的 FAILURE，原因在 fail_reason 里
    const failed = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '注定失败',
      imageModel: `FisherAI · ${WF_FAIL_MODEL_ID}`,
      resolution: '1K',
      aspectRatio: '1:1',
    });
    const failedBody = JSON.parse(failed.body);
    check(
      '方言：FAILURE → 502 CHANNEL_TASK_FAILED，并把 fail_reason 带给用户',
      failed.status === 502 &&
        failedBody.code === 'CHANNEL_TASK_FAILED' &&
        String(failedBody.error).includes('内容未通过审核'),
      `${failed.status} ${failed.body.slice(0, 160)}`,
    );

    // 参考图：data URL 必须先 /files/upload 换成公网直链，再放进 images
    const refBefore = received.length;
    const refGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '给这张图加一顶帽子',
      imageModel: `FisherAI · ${WF_MODEL_ID}`,
      resolution: '1K',
      aspectRatio: '1:1',
      imageBase64: [REFERENCE],
    });
    const refCalls = received.slice(refBefore);
    const upload = refCalls.find((item) => item.method === 'POST' && item.url === '/v1/files/upload');
    const refPost = refCalls.find((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    check(
      '方言：参考图先 POST /files/upload 换公网直链（那边不收 base64）',
      Boolean(upload),
      JSON.stringify(refCalls.map((item) => [item.method, item.url])),
    );
    check(
      '方言：请求体里 images 是上传回来的直链，不是 data URL',
      Array.isArray(refPost?.body?.images) &&
        refPost.body.images.length === 1 &&
        /^https?:\/\/.+uploaded-\d+\.png$/.test(String(refPost.body.images[0])),
      JSON.stringify(refPost?.body?.images).slice(0, 160),
    );
    check(
      '方言：不带 OpenAI 的 image / 魔搭的 image_url（带了也会被静默丢掉）',
      refPost?.body?.image === undefined && refPost?.body?.image_url === undefined,
      JSON.stringify(Object.keys(refPost?.body ?? {})),
    );
    check(
      '方言：带参考图那次仍然出图成功',
      refGen.status === 200 && String(JSON.parse(refGen.body).resultUrl).startsWith('/api/aifisher/canvas/media/'),
      `${refGen.status} ${refGen.body.slice(0, 120)}`,
    );

    // 生成数量 2 → 真的提交两次（低价扩展版一个任务只回一张）
    const countBefore = received.length;
    const countGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '两只猫',
      imageModel: `FisherAI · ${WF_MODEL_ID}`,
      resolution: '2K',
      aspectRatio: '9:16',
      generateCount: 2,
    });
    const countBody = JSON.parse(countGen.body);
    const countPosts = received
      .slice(countBefore)
      .filter((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    check(
      '方言：生成数量 2 → 真的提交 2 次（叫几张就有几张）',
      countPosts.length === 2 && countPosts.every((item) => item.body?.n === 1),
      `posts=${countPosts.length} n=${JSON.stringify(countPosts.map((item) => item.body?.n))}`,
    );
    check(
      '方言：2K + 9:16 原样翻成 resolution:"2k" / size:"9:16"',
      countPosts.every((item) => item.body?.resolution === '2k' && item.body?.size === '9:16'),
      JSON.stringify(countPosts.map((item) => [item.body?.resolution, item.body?.size])),
    );
    check(
      '方言：两次结果合并成 2 张',
      countGen.status === 200 && countBody.resultUrls?.length === 2,
      `${countGen.status} ${JSON.stringify(countBody.resultUrls)}`,
    );

    // ---- 3d-bis. 参考素材上传：瞬时被掐要自己重试，一直断要给可读回执（v1.35）---------
    //
    // 用户 2026-10-17 截图：「上传参考素材到通道「Fisher」失败：fetch failed（ECONNRESET）」。
    // 实测：同一台机器、同一份 2.2MB 素材，独立进程里连传 3 次全成（1.6s / 4.1s / 8.4s），
    // DSH 进程里也能「这次断、下次好」—— 属于**瞬时链路中断**，不是地址/字段配错。
    // 上传免费且无副作用，所以这一类失败必须自己重试，不能直接把它变成「这张图永远生成不了」。
    /** 每例用不同字节：直链缓存按「通道 + 字节 sha1」命中，混用会互相顶掉断言。 */
    const refBytes = (tag) =>
      `data:image/png;base64,${Buffer.concat([PNG_BYTES, Buffer.from(tag)]).toString('base64')}`;
    const genWith = (reference) =>
      host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
        projectId: PROJECT_ID,
        prompt: '加一顶帽子',
        imageModel: `FisherAI · ${WF_MODEL_ID}`,
        resolution: '1K',
        aspectRatio: '1:1',
        imageBase64: [reference],
      });

    // ① 直链缓存：同一份字节第二次生成不必再传 2MB 上行
    const cachedRef = refBytes('cache-hit');
    const cacheBefore = received.length;
    const cacheFirst = await genWith(cachedRef);
    const cacheSecond = await genWith(cachedRef);
    const cacheUploads = received
      .slice(cacheBefore)
      .filter((item) => item.method === 'POST' && item.url === '/v1/files/upload').length;
    check(
      '上传：同一份参考素材第二次生成直接复用直链（只有 1 次 /files/upload）',
      cacheUploads === 1 && cacheFirst.status === 200 && cacheSecond.status === 200,
      `uploads=${cacheUploads} status=${cacheFirst.status}/${cacheSecond.status}`,
    );

    // ② 瞬时掐断一次 → 自己再试一次就好
    const retryRef = refBytes('retry-once');
    wfUploadFaults = 1;
    const retryAttemptsBefore = wfUploadAttempts;
    const retryGen = await genWith(retryRef);
    const retryAttempts = wfUploadAttempts - retryAttemptsBefore;
    wfUploadFaults = 0;
    check(
      '上传：连接被掐一次（ECONNRESET / socket hang up）→ 自动重试，生成照常成功',
      retryGen.status === 200 && retryAttempts === 2,
      `status=${retryGen.status} attempts=${retryAttempts} ${retryGen.body.slice(0, 120)}`,
    );

    // ③ 一直掐断 → 3 次封顶后给可读回执，且绝不把请求硬发出去
    const deadRef = refBytes('retry-dead');
    const deadBefore = received.length;
    wfUploadDead = true;
    const deadGen = await genWith(deadRef);
    wfUploadDead = false;
    const deadBody = JSON.parse(deadGen.body);
    check(
      '上传：一直断 → 502 CHANNEL_UPLOAD_UNREACHABLE（不是静默当没传）',
      deadGen.status === 502 && deadBody.code === 'CHANNEL_UPLOAD_UNREACHABLE',
      `${deadGen.status} ${deadBody.code}`,
    );
    check(
      '上传：回执说清「试了几次 / 多大 / 什么原因」（3 次封顶，不再瞎试）',
      /试了 3 次/.test(String(deadBody.error)) &&
        /MB/.test(String(deadBody.error)) &&
        /ECONNRESET|socket hang up|fetch failed/.test(String(deadBody.error)),
      String(deadBody.error).slice(0, 200),
    );
    check(
      '上传：一直断时没有硬发出去（不生成、不计费）',
      !received.slice(deadBefore).some((item) => item.url === '/v1/image/generations'),
      JSON.stringify(received.slice(deadBefore).map((item) => item.url)),
    );
    check(
      '上传：hint 明说「免费、可安全重试」并给代理/VPN 方向',
      /免费/.test(String(deadBody.hint)) &&
        /重试/.test(String(deadBody.hint)) &&
        /代理|VPN/.test(String(deadBody.hint)),
      String(deadBody.hint).slice(0, 200),
    );

    // 收尾：这条通道只为上面几验存在，删掉，别影响后面「两条通道」的条数断言
    await channelsApi('POST', '', { action: 'delete', id: wfChannel.id });
  }

  // ---- 3d-ter. 视频通道：FisherAI /video/generations（minimax-h3-ow-r2v）------
  //
  // 依据：用户 2026-10-20 给的 curl（`POST /v1/video/generations`，body = model/prompt/images/
  // seconds:"5"/metadata:{resolution,ratio,audio_urls,video_url}），配 upstream relayProvider.js
  // 的视频实现。四件事都和图片那套不同，而且**配错都不报错**（路径错是网关 404、seconds 传成数字
  // 是被拒、档位放错层是静默用默认值、参考图放 image 字段是被丢掉）：
  //   ① 路径单数 video；② seconds 是字符串；③ 档位/宽高比在 metadata；
  //   ④ 参考图在顶层 images（公网直链），且画布视频节点把素材放在 body.images 而不是 imageBase64。
  console.log('\n=== 视频通道：FisherAI /video/generations ===');
  {
    const savedVideo = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'FisherAI 视频',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-wf-video',
        dialect: 'workfisher',
        models: [{ id: WF_VIDEO_MODEL_ID, kind: 'video' }],
      },
    });
    const videoChannel =
      (savedVideo.json().channels ?? []).find((item) => item.label === 'FisherAI 视频') ?? {};
    check(
      '视频：workfisher 通道 + 视频模型存得住',
      savedVideo.status === 200 && Boolean(videoChannel.id),
      `${savedVideo.status} ${savedVideo.text.slice(0, 120)}`,
    );
    // v1.118：FisherAI 与 ZZAI 是同一套上游，所以 workfisher 通道里的 H3 官方模型
    // 也随 /cloud-channels 下发同一张参数表（以前只有 zhenzhen 方言给，界面会放出 720p 这种该族不认的档）。
    const wfVideoModel =
      (videoChannel.models ?? []).find((model) => model.id === WF_VIDEO_MODEL_ID) ?? {};
    check(
      '视频：workfisher 通道里的 minimax-h3-ow-r2v 也拿到官方参数表（5/10/15 + 9 图 3 视频）',
      wfVideoModel.videoProfile?.secondStep === 5 &&
        wfVideoModel.videoProfile?.maxImages === 9 &&
        wfVideoModel.videoProfile?.maxVideos === 3,
      JSON.stringify(wfVideoModel.videoProfile ?? null).slice(0, 200),
    );

    // 画布视频节点送的形状：参考素材在 images/videos/audios（本站素材 URL），没有 imageBase64
    const videoRefImage = seedLibraryImage('video-ref.png');
    const videoRefVideo = seedLibraryFile(
      'videos',
      'video-ref.mp4',
      Buffer.concat([MP4_BYTES, Buffer.from('-ref')]),
    );
    const videoRefAudio = seedLibraryFile(
      'audios',
      'video-ref.wav',
      Buffer.from('RIFF....WAVEfmt ', 'utf8'),
    );

    const before = received.length;
    const gen = await host.dispatch('POST', '/api/aifisher/canvas/generate-video', {
      projectId: PROJECT_ID,
      nodeId: 'node-channel-video',
      prompt: '雨滴打在窗上，镜头缓缓推近',
      videoModel: `FisherAI 视频 · ${WF_VIDEO_MODEL_ID}`,
      videoMode: 'reference-video',
      resolution: '480p',
      aspectRatio: '16:9',
      duration: 5,
      images: [videoRefImage],
      videos: [videoRefVideo],
      audios: [videoRefAudio],
      generateCount: 1,
    });
    const genBody = JSON.parse(gen.body);
    const calls = received.slice(before);
    const post = calls.find((item) => item.method === 'POST' && item.url === '/v1/video/generations');
    check(
      '视频：路径是单数 /video/generations（不是 OpenAI 的 /videos/generations）',
      Boolean(post) && !calls.some((item) => item.url === '/v1/videos/generations'),
      JSON.stringify(calls.map((item) => [item.method, item.url])),
    );
    check(
      '视频：seconds 是**字符串**（按数字传会被端点拒）',
      post?.body?.seconds === '5',
      JSON.stringify(post?.body?.seconds),
    );
    check(
      '视频：档位/宽高比在 metadata 里，且档位小写（resolution:"480p" / ratio:"16:9"）',
      post?.body?.metadata?.resolution === '480p' && post?.body?.metadata?.ratio === '16:9',
      JSON.stringify(post?.body?.metadata),
    );
    check(
      '视频：**不**带图片那套字段（duration / n / size / image / image_url 都不该出现）',
      post?.body?.duration === undefined &&
        post?.body?.n === undefined &&
        post?.body?.size === undefined &&
        post?.body?.image === undefined &&
        post?.body?.image_url === undefined,
      JSON.stringify(Object.keys(post?.body ?? {})),
    );
    check(
      '视频：参考图走顶层 images，且是上传回来的公网直链（不是本站 URL）',
      Array.isArray(post?.body?.images) &&
        post.body.images.length === 1 &&
        /^https?:\/\/.+uploaded-\d+\.png$/.test(String(post.body.images[0])),
      JSON.stringify(post?.body?.images).slice(0, 160),
    );
    check(
      '视频：待编辑视频/参考音频进 metadata.video_url / metadata.audio_urls（同样是公网直链）',
      Array.isArray(post?.body?.metadata?.video_url) &&
        /^https?:\/\/.+uploaded-\d+/.test(String(post.body.metadata.video_url[0])) &&
        Array.isArray(post?.body?.metadata?.audio_urls) &&
        /^https?:\/\/.+uploaded-\d+/.test(String(post.body.metadata.audio_urls[0])),
      JSON.stringify(post?.body?.metadata).slice(0, 240),
    );
    const polls = calls.filter(
      (item) => item.method === 'GET' && /^\/v1\/video\/generations\/vid-\d+$/.test(item.url),
    );
    check(
      '视频：提交只回顶层 `{id}` → 轮询「提交地址 + /{id}」',
      polls.length >= 2 && polls[0]?.url === '/v1/video/generations/vid-1',
      JSON.stringify(polls.map((item) => item.url)),
    );
    check(
      '视频：不拿 IN_PROGRESS 当结果（等到 SUCCESS 才收尾）',
      gen.status === 200 && polls.length >= 2,
      `status=${gen.status} polls=${polls.length}`,
    );
    check(
      '视频：轮询带通道自己的 Key',
      polls[0]?.headers?.authorization === 'Bearer sk-wf-video',
      String(polls[0]?.headers?.authorization),
    );
    check(
      '视频：收尾地址从 data.result_url / data.data.content.video_url 认出来，并落成 .mp4 素材',
      gen.status === 200 &&
        /\/videos\/.+\.mp4$/.test(String(genBody.resultUrl)) &&
        genBody.resultUrls?.length === 1,
      `${gen.status} ${String(genBody.resultUrl).slice(0, 120)}`,
    );
    check(
      '视频：回执带 channelDialect=workfisher',
      genBody.channelDialect === 'workfisher' && genBody.channelLabel === 'FisherAI 视频',
      JSON.stringify({ dialect: genBody.channelDialect, label: genBody.channelLabel }),
    );

    await channelsApi('POST', '', { action: 'delete', id: videoChannel.id });
  }

  // ---- 3d-quater. 视频通道：ZZAI 真真AI（api.seedance.nz，MiniMax H3 ComfyUI 系列）------
  //
  // 依据：2026-11-21 用户原话「我想要接右侧网站的 minimax h3 模型」+ 价格页
  // https://www.zzai.app/pricing?tag=comfyui；接口照 https://api.seedance.nz/docs/llms.txt：
  //   POST {base}/v1/video/generations
  //        { model, prompt, images:[公网直链], seconds:"5",
  //          metadata:{ resolution, ratio, audio_urls, video_url } }
  //   → { code:'success', data:{ task_id } }
  //   GET  {base}/v1/video/generations/{id}
  //   → { code:'success', data:{ status:'SUCCESS', result_url, data:{content:{video_url}} } }
  //
  // 与 FisherAI 视频那条的差别正是这里要钉住的四件事（配错全是 400，报错只写 invalid request）：
  //   ① 档位是**按短边**的词表（480p/608p/…/1440p），画布的 720p 要折算成 768p 而不是原样发；
  //   ② 通用档（-max）只收 16:9 / 9:16，画布的 1:1 要折算成 16:9；
  //   ③ 秒数区间按工作流不同（-max 3–15、武戏/文戏 5–15），低于下限要抬到下限；
  //   ④ 参考视频 / 参考音频按模型能力给（-max 不收视频但收音频；武戏收 21:9）。
  console.log('\n=== 视频通道：ZZAI 真真AI /v1/video/generations（MiniMax H3） ===');
  {
    const savedZz = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI 真真AI',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-zhenzhen',
        dialect: 'zhenzhen',
        models: [
          { id: 'minimax-h3-comfyui-max', kind: 'video' },
          { id: 'minimax-h3-comfyui-wuxi', kind: 'video' },
        ],
      },
    });
    const zzChannel =
      (savedZz.json().channels ?? []).find((item) => item.label === 'ZZAI 真真AI') ?? {};
    check(
      'ZZAI：zhenzhen 方言 + 视频模型存得住',
      savedZz.status === 200 && zzChannel.dialectDetected === 'zhenzhen' && Boolean(zzChannel.id),
      `${savedZz.status} ${savedZz.text.slice(0, 120)}`,
    );

    // 参数表随 /cloud-channels 下发：界面靠它出档位 / 宽高比 / 时长下拉
    const zzMax = (zzChannel.models ?? []).find((model) => model.id === 'minimax-h3-comfyui-max') ?? {};
    const zzWuxi = (zzChannel.models ?? []).find((model) => model.id === 'minimax-h3-comfyui-wuxi') ?? {};
    check(
      'ZZAI：视频模型带参数表（-max 到 2k，含 1440p/1536p / 只有 16:9、9:16 / 3 秒起）',
      Array.isArray(zzMax.videoProfile?.resolutions) &&
        zzMax.videoProfile.resolutions.includes('1440p') &&
        zzMax.videoProfile.resolutions.includes('1536p') &&
        zzMax.videoProfile.resolutions.includes('2k') &&
        zzMax.videoProfile.resolutions.length === 9 &&
        !zzMax.videoProfile.resolutions.includes('720p') &&
        zzMax.videoProfile.aspectRatios.join(',') === '16:9,9:16' &&
        zzMax.videoProfile.minSeconds === 3 &&
        zzMax.videoProfile.maxSeconds === 15,
      JSON.stringify(zzMax.videoProfile ?? null).slice(0, 200),
    );
    check(
      'ZZAI：不同工作流各有各的参数表（武戏 5 秒起、到 2160p、收 21:9）',
      zzWuxi.videoProfile?.minSeconds === 5 &&
        zzWuxi.videoProfile.resolutions.includes('2160p') &&
        zzWuxi.videoProfile.aspectRatios.includes('21:9'),
      JSON.stringify(zzWuxi.videoProfile ?? null).slice(0, 200),
    );
    // v1.158.0（2026-12-19 午后）：用户告知「好几个 h3 模型都加上了更高的分辨率」。
    // 按真真 /api/pricing 的 price_table 实际档位补齐：WF漫剧 1080p、JY特调 1080p/1088p/1440p/2k、
    // 数字人 768p/1088p/1536p（+480p）、通用档补 1536p；武戏/文戏/角色替换没出现更高档。
    const readVideoProfile = (await import(pathToFileURL(join(process.cwd(), 'lib/index.js')).href))
      .zzaiVideoProfile;
    const h3More = {
      wf: readVideoProfile('minimax-h3-comfyui-max-10020')?.resolutions ?? [],
      jy: readVideoProfile('minimax-h3-comfyui-max-10021')?.resolutions ?? [],
      human: readVideoProfile('minimax-h3-comfyui-digital-human')?.resolutions ?? [],
    };
    check(
      'ZZAI：多个 H3 模型新增的更高档位都进了参数表（WF漫剧到 1080p / JY特调到 2k / 数字人到 1536p）',
      h3More.wf.join(',') === '480p,608p,672p,768p,1080p' &&
        h3More.jy.join(',') === '480p,608p,672p,768p,1080p,1088p,1440p,2k' &&
        h3More.human.join(',') === '480p,608p,672p,768p,1088p,1536p',
      JSON.stringify(h3More),
    );

    const zzRefImage = seedLibraryImage('zz-ref.png');
    const zzRefVideo = seedLibraryFile(
      'videos',
      'zz-ref.mp4',
      Buffer.concat([MP4_BYTES, Buffer.from('-zz')]),
    );
    const zzRefAudio = seedLibraryFile(
      'audios',
      'zz-ref.wav',
      Buffer.from('RIFF....WAVEfmt ', 'utf8'),
    );

    const beforeZz = received.length;
    const zzGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-video', {
      projectId: PROJECT_ID,
      nodeId: 'node-zz-video',
      prompt: '山谷晨雾，镜头缓慢推进',
      videoModel: 'ZZAI 真真AI · minimax-h3-comfyui-max',
      videoMode: 'first-frame',
      // 画布默认档 + 中间方图：都**不在**该模型词表里，必须被折算
      resolution: '720p',
      aspectRatio: '1:1',
      duration: 2,
      images: [zzRefImage],
      videos: [zzRefVideo],
      audios: [zzRefAudio],
      generateCount: 1,
    });
    const zzBody = JSON.parse(zzGen.body);
    const zzCalls = received.slice(beforeZz);
    const zzPost = zzCalls.find((item) => item.method === 'POST' && item.url === '/v1/video/generations');
    check(
      'ZZAI：提交打到 /v1/video/generations（baseUrl 已带 /v1，不能再拼成 /v1/v1/…）',
      Boolean(zzPost) && !zzCalls.some((item) => item.url.includes('/v1/v1/')),
      JSON.stringify(zzCalls.map((item) => [item.method, item.url])),
    );
    check(
      'ZZAI：请求带自定义 User-Agent（端点前置 Cloudflare 会拦默认 UA）',
      /dsh-aifisher-canvas/.test(String(zzPost?.headers?.['user-agent'] ?? '')),
      String(zzPost?.headers?.['user-agent'] ?? ''),
    );
    check(
      'ZZAI：档位按模型词表折算（720p → 768p）',
      zzPost?.body?.metadata?.resolution === '768p',
      JSON.stringify(zzPost?.body?.metadata),
    );
    check(
      'ZZAI：宽高比按模型收窄（1:1 → 16:9）',
      zzPost?.body?.metadata?.ratio === '16:9',
      JSON.stringify(zzPost?.body?.metadata),
    );
    check(
      'ZZAI：秒数夹到该工作流的区间（2 → 3）',
      zzPost?.body?.seconds === '3',
      JSON.stringify(zzPost?.body?.seconds),
    );
    check(
      'ZZAI：参考图走顶层 images，且已换成端点上传回来的公网直链',
      Array.isArray(zzPost?.body?.images) &&
        zzPost.body.images.length === 1 &&
        /^https?:\/\/.+uploaded-\d+\.png$/.test(String(zzPost.body.images[0])),
      JSON.stringify(zzPost?.body?.images).slice(0, 160),
    );
    check(
      'ZZAI：参考音频进 metadata.audio_urls；该工作流不收视频就不带 video_url',
      Array.isArray(zzPost?.body?.metadata?.audio_urls) &&
        /^https?:\/\/.+uploaded-\d+/.test(String(zzPost.body.metadata.audio_urls[0])) &&
        zzPost?.body?.metadata?.video_url === undefined,
      JSON.stringify(zzPost?.body?.metadata).slice(0, 240),
    );
    const zzPolls = zzCalls.filter(
      (item) => item.method === 'GET' && /^\/v1\/video\/generations\/vid-\d+$/.test(item.url),
    );
    check(
      'ZZAI：任务号在 data.task_id → 轮询「提交地址 + /{id}」并等到终态',
      zzPolls.length >= 2 && zzGen.status === 200,
      `status=${zzGen.status} polls=${JSON.stringify(zzPolls.map((item) => item.url))}`,
    );
    check(
      'ZZAI：收尾从 data.result_url 认出来并落成 .mp4 素材',
      zzGen.status === 200 &&
        /\/videos\/.+\.mp4$/.test(String(zzBody.resultUrl)) &&
        zzBody.resultUrls?.length === 1,
      `${zzGen.status} ${String(zzBody.resultUrl).slice(0, 120)}`,
    );
    check(
      'ZZAI：回执带 channelDialect=zhenzhen',
      zzBody.channelDialect === 'zhenzhen' && zzBody.channelLabel === 'ZZAI 真真AI',
      JSON.stringify({ dialect: zzBody.channelDialect, label: zzBody.channelLabel }),
    );

    // v1.157.0（2026-12-19）：用户告知 minimax-h3-comfyui-max 支持新档位 2k。
    // 端点探针确认 2k 被接受（非法值才回 invalid_parameter）；这一档要能选、且原样发进
    // metadata.resolution —— closestVideoResolution 按小写词表比对，写错大小写会被折回 480p。
    const beforeZz2k = received.length;
    const zz2kGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-video', {
      projectId: PROJECT_ID,
      nodeId: 'node-zz-2k',
      prompt: '山谷晨雾，镜头缓慢推进',
      videoModel: 'ZZAI 真真AI · minimax-h3-comfyui-max',
      videoMode: 'text-to-video',
      resolution: '2k',
      aspectRatio: '16:9',
      duration: 5,
      generateCount: 1,
    });
    const zz2kPost = received
      .slice(beforeZz2k)
      .find((item) => item.method === 'POST' && item.url === '/v1/video/generations');
    check(
      'ZZAI：H3 通用档新 2k 档原样发进 metadata.resolution（不折回 480p / 1440p）',
      zz2kPost?.body?.metadata?.resolution === '2k' && zz2kGen.status === 200,
      `${zz2kGen.status} ${JSON.stringify(zz2kPost?.body?.metadata ?? null)}`,
    );

    // 换一条工作流：武戏 5 秒起、收 21:9、参考视频能带
    const beforeWuxi = received.length;
    const wuxiGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-video', {
      projectId: PROJECT_ID,
      nodeId: 'node-zz-wuxi',
      prompt: '竹林屋顶的追逐打斗',
      videoModel: 'ZZAI 真真AI · minimax-h3-comfyui-wuxi',
      videoMode: 'video-edit',
      resolution: '1080p',
      aspectRatio: '21:9',
      duration: 3,
      videos: [zzRefVideo],
    });
    const wuxiPost = received
      .slice(beforeWuxi)
      .find((item) => item.method === 'POST' && item.url === '/v1/video/generations');
    check(
      'ZZAI：换工作流就换一套区间（武戏 3 → 5 秒、1080p → 1088p、21:9 原样收）',
      wuxiGen.status === 200 &&
        wuxiPost?.body?.seconds === '5' &&
        wuxiPost?.body?.metadata?.resolution === '1088p' &&
        wuxiPost?.body?.metadata?.ratio === '21:9',
      `${wuxiGen.status} ${JSON.stringify(wuxiPost?.body?.metadata)} seconds=${wuxiPost?.body?.seconds}`,
    );
    check(
      'ZZAI：该工作流收参考视频时才带 video_url',
      Array.isArray(wuxiPost?.body?.metadata?.video_url) &&
        /^https?:\/\/.+uploaded-\d+/.test(String(wuxiPost.body.metadata.video_url[0])),
      JSON.stringify(wuxiPost?.body?.metadata?.video_url ?? null).slice(0, 160),
    );

    await channelsApi('POST', '', { action: 'delete', id: zzChannel.id });
  }

  // ---- 3d-quater-bis. MiniMax H3 官方（OW）系列（v1.118，2026-12-03）------------
  //
  // 用户 2026-12-03：「帮我接入这个模型 minimax-h3-ow-i2v 和 minimax-h3-ow-r2v」
  // （定价页 https://www.zzai.app/pricing?kind=video&sort=hottest）。
  //
  // 端点与请求形状和 ComfyUI 那批**一样**（`POST /v1/video/generations`，images 在顶层、
  // 档位在 metadata），差的是参数是**枚举**而不是区间（照官方文档「Minimax H3 OW」表）：
  //   时长 5 / 10 / 15 秒；档位 480p / 768p / 1080p；宽高比 8 种；9 图 + 3 音频 + 3 视频。
  // 免费探针（`POST /v1/video/generations/estimate`，不建任务不扣费）实测：
  //   prompt 必填（缺了 → 400 `prompt is required`）、images 可选（1 张也能过）。
  //
  // 这里钉四件配错就白花钱的事：
  //   ① 时长按 secondStep 吸附（7 → 5、11 → 10、20 → 15），别把 7 秒发给只认三档的端点；
  //   ② 画布的 720p 要折成 768p（该族没有 720p），5:4 这类自由比例折到最近的 4:3；
  //   ③ **不能**给官方模型塞 ComfyUI 的 `<Picture n>` 前缀 —— i2v 是原生首帧语义，
  //      硬塞私有写法只会污染提示词（profile.pictureMentions=false）；
  //   ④ 参考视频 / 参考音频按上限带上（该族收 3 + 3）。
  console.log('\n=== 视频通道：MiniMax H3 官方（minimax-h3-ow-i2v / r2v） ===');
  {
    const hostMod = await import(pathToFileURL(join(process.cwd(), 'lib/index.js')).href);
    const OW_I2V = 'minimax-h3-ow-i2v';
    const OW_R2V = 'minimax-h3-ow-r2v';
    const savedOw = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI H3 官方',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-ow',
        dialect: 'zhenzhen',
        models: [
          { id: OW_I2V, kind: 'video', label: 'H3 OW 首帧生视频' },
          { id: OW_R2V, kind: 'video', label: 'H3 OW 参考生视频' },
        ],
      },
    });
    const owChannel =
      (savedOw.json().channels ?? []).find((item) => item.label === 'ZZAI H3 官方') ?? {};
    const i2vModel = (owChannel.models ?? []).find((model) => model.id === OW_I2V) ?? {};
    const r2vModel = (owChannel.models ?? []).find((model) => model.id === OW_R2V) ?? {};
    check(
      'H3 OW：两条模型都带参数表（480p/768p/1080p + 5/10/15 三档 + 9 图 3 音频 3 视频）',
      i2vModel.videoProfile?.resolutions?.join(',') === '480p,768p,1080p' &&
        i2vModel.videoProfile?.secondStep === 5 &&
        i2vModel.videoProfile?.minSeconds === 5 &&
        i2vModel.videoProfile?.maxSeconds === 15 &&
        i2vModel.videoProfile?.maxImages === 9 &&
        i2vModel.videoProfile?.maxAudios === 3 &&
        i2vModel.videoProfile?.maxVideos === 3 &&
        r2vModel.videoProfile?.secondStep === 5 &&
        r2vModel.videoProfile?.aspectRatios?.length === 8,
      `${JSON.stringify(i2vModel.videoProfile ?? null).slice(0, 240)}`,
    );
    check(
      'H3 OW：官方模型显式关掉 ComfyUI 的 <Picture n> 提示词改写',
      i2vModel.videoProfile?.pictureMentions === false &&
        r2vModel.videoProfile?.pictureMentions === false,
      JSON.stringify({
        i2v: i2vModel.videoProfile?.pictureMentions,
        r2v: r2vModel.videoProfile?.pictureMentions,
      }),
    );

    // 吸附是纯函数：老节点上残留 4/7/11/20 秒都要落到三档里
    const clampByOw = (value) =>
      hostMod.clampSeconds(value, hostMod.zzaiVideoProfile(OW_I2V) ?? {});
    check(
      'H3 OW：秒数按 5/10/15 吸附（4→5、7→5、8→10、11→10、20→15）',
      clampByOw(4) === 5 &&
        clampByOw(7) === 5 &&
        clampByOw(8) === 10 &&
        clampByOw(11) === 10 &&
        clampByOw(20) === 15,
      JSON.stringify([clampByOw(4), clampByOw(7), clampByOw(8), clampByOw(11), clampByOw(20)]),
    );

    const owRefImage = seedLibraryImage('ow-ref.png');
    const owRefVideo = seedLibraryFile(
      'videos',
      'ow-ref.mp4',
      Buffer.concat([MP4_BYTES, Buffer.from('-ow')]),
    );
    const owRefAudio = seedLibraryFile(
      'audios',
      'ow-ref.wav',
      Buffer.from('RIFF....WAVEfmt ', 'utf8'),
    );

    // ① i2v：首帧模式 + 画布默认档 720p + 自由比例 5:4 + 7 秒（都该被折算）
    const beforeI2v = received.length;
    const i2vGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-video', {
      projectId: PROJECT_ID,
      nodeId: 'node-ow-i2v',
      prompt: '少女抬头看向镜头，发丝被风吹起',
      videoModel: 'H3 OW 首帧生视频',
      videoMode: 'first-frame',
      resolution: '720p',
      aspectRatio: '5:4',
      duration: 7,
      images: [owRefImage],
      generateCount: 1,
    });
    const i2vCalls = received.slice(beforeI2v);
    const i2vPost = i2vCalls.find(
      (item) => item.method === 'POST' && item.url === '/v1/video/generations',
    );
    check(
      'H3 OW i2v：时长吸附到 5 秒 + 档位折成 768p + 比例折成 4:3',
      i2vGen.status === 200 &&
        i2vPost?.body?.seconds === '5' &&
        i2vPost?.body?.metadata?.resolution === '768p' &&
        i2vPost?.body?.metadata?.ratio === '4:3',
      `${i2vGen.status} ${JSON.stringify(i2vPost?.body?.metadata)} seconds=${i2vPost?.body?.seconds}`,
    );
    check(
      'H3 OW i2v：提示词原样发（没有 <Picture 1> 前缀），参考图走顶层 images',
      i2vPost?.body?.prompt === '少女抬头看向镜头，发丝被风吹起' &&
        i2vPost?.body?.images?.length === 1 &&
        /^https?:\/\/.+uploaded-\d+\.png$/.test(String(i2vPost.body.images[0])),
      JSON.stringify({
        prompt: i2vPost?.body?.prompt,
        images: i2vPost?.body?.images,
      }).slice(0, 240),
    );

    // ② r2v：参考模式 + 2 图 + 1 视频 + 1 音频 + 20 秒（该夹到 15）
    const beforeR2v = received.length;
    const r2vGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-video', {
      projectId: PROJECT_ID,
      nodeId: 'node-ow-r2v',
      prompt: '同一个人物走进雨夜街头，全身镜头',
      videoModel: 'H3 OW 参考生视频',
      videoMode: 'reference-video',
      resolution: '1080p',
      aspectRatio: '9:16',
      duration: 20,
      images: [seedLibraryImage('ow-ref-a.png'), seedLibraryImage('ow-ref-b.png')],
      videos: [owRefVideo],
      audios: [owRefAudio],
      generateCount: 1,
    });
    const r2vCalls = received.slice(beforeR2v);
    const r2vPost = r2vCalls.find(
      (item) => item.method === 'POST' && item.url === '/v1/video/generations',
    );
    check(
      'H3 OW r2v：20 秒夹到 15 + 1080p / 9:16 原样收',
      r2vGen.status === 200 &&
        r2vPost?.body?.seconds === '15' &&
        r2vPost?.body?.metadata?.resolution === '1080p' &&
        r2vPost?.body?.metadata?.ratio === '9:16',
      `${r2vGen.status} ${JSON.stringify(r2vPost?.body?.metadata)} seconds=${r2vPost?.body?.seconds}`,
    );
    check(
      'H3 OW r2v：2 张参考图 + 1 视频 + 1 音频都按上限带上（3/3 的余地没被截断）',
      r2vPost?.body?.images?.length === 2 &&
        Array.isArray(r2vPost?.body?.metadata?.video_url) &&
        r2vPost.body.metadata.video_url.length === 1 &&
        Array.isArray(r2vPost?.body?.metadata?.audio_urls) &&
        r2vPost.body.metadata.audio_urls.length === 1,
      JSON.stringify(r2vPost?.body?.metadata ?? null).slice(0, 240),
    );
    check(
      'H3 OW r2v：不塞官方没承诺的字段（seed / generate_audio / return_last_frame）',
      r2vPost?.body?.metadata?.seed === undefined &&
        r2vPost?.body?.metadata?.generate_audio === undefined &&
        r2vPost?.body?.metadata?.return_last_frame === undefined,
      JSON.stringify(Object.keys(r2vPost?.body?.metadata ?? {})),
    );

    await channelsApi('POST', '', { action: 'delete', id: owChannel.id });
  }

  // ---- 3d-quinquies. 图像通道：ZZAI 图层拆分（2026-11-21 实测）----------------
  //
  // 用户原话：「帮我接这个模型 dola-seedream-5.0-flash-layer-decomposition，我要测试图层拆分功能。
  // 并接入调色节点测试。」定价页 https://www.zzai.app/pricing?kind=image&capability=layer-decomposition
  //
  // 真机实测（2026-11-21，722KB 的图）：
  //   POST {base}/v1/image/generations
  //        { model, images:[一张公网直链], metadata:{ resolution:'auto', output_format:'png' } }
  //   → { code:'success', data:{ task_id } }
  //   GET  {base}/v1/image/generations/{id}
  //   → data.status='SUCCESS'、data.data.content.image_urls=[底图, 图层1, … 图层N]（按 zindex）
  //   一次 11 张扣 ¥1.232（按实际输出张数计费）。
  //
  // 这里钉住四件配错就白花钱的事：恰好一张输入图、档位折算、png 底图、以及「一次生成只提交一次」。
  console.log('\n=== 图像通道：ZZAI 图层拆分（dola-seedream-5.0-flash-layer-decomposition） ===');
  {
    const LAYER_MODEL_ID = 'dola-seedream-5.0-flash-layer-decomposition';
    const savedLayer = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI 图层',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-layer',
        dialect: 'zhenzhen',
        models: [{ id: LAYER_MODEL_ID, kind: 'image' }],
      },
    });
    const layerChannel =
      (savedLayer.json().channels ?? []).find((item) => item.label === 'ZZAI 图层') ?? {};
    const layerModel = (layerChannel.models ?? []).find((model) => model.id === LAYER_MODEL_ID) ?? {};
    check(
      '图层拆分：通道表里带 imageProfile（只认一张图 + auto/1K/1.5K/2K 四档）',
      layerModel.imageProfile?.layerDecomposition === true &&
        layerModel.imageProfile?.resolutions?.join(',') === '自动,1K,1.5K,2K',
      JSON.stringify(layerModel.imageProfile ?? null),
    );

    const refImage = seedLibraryImage('layer-src.png');
    const beforeLayer = received.length;
    const layerGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-layer',
      // 空提示词：图层拆分的 prompt 是可选的（空着 = 上游自动识别主要元素）
      prompt: '',
      imageModel: `ZZAI 图层 · ${LAYER_MODEL_ID}`,
      imageMode: 'layer-decomposition',
      // 4K 不在该端点词表里（只有 auto/1k/1.5k/2k），必须被夹到 2k
      resolution: '4K',
      aspectRatio: '1:1',
      // 生成数量对图层拆分没有意义：一次请求就是一遍拆分，按输出张数计费
      generateCount: 3,
      imageBase64: [refImage],
    });
    const layerBody = JSON.parse(layerGen.body);
    const layerCalls = received.slice(beforeLayer);
    const layerPosts = layerCalls.filter(
      (item) => item.method === 'POST' && item.url === '/v1/image/generations',
    );
    const layerPost = layerPosts[0];
    check(
      '图层拆分：打到 /v1/image/generations（singular，baseUrl 带 /v1 不叠层）',
      layerPosts.length === 1 && !layerCalls.some((item) => item.url.includes('/v1/v1/')),
      JSON.stringify(layerCalls.map((item) => [item.method, item.url])),
    );
    check(
      '图层拆分：请求体只有 model + images(1) + metadata，不带 prompt / ratio / seconds',
      layerPost?.body?.images?.length === 1 &&
        !('prompt' in (layerPost?.body ?? {})) &&
        !('ratio' in (layerPost?.body?.metadata ?? {})) &&
        !('n' in (layerPost?.body ?? {})),
      JSON.stringify(layerPost?.body ?? null).slice(0, 220),
    );
    check(
      '图层拆分：参考图已换成端点上传回来的公网直链（不是本机素材 URL）',
      /^https?:\/\/.+uploaded-\d+/.test(String(layerPost?.body?.images?.[0] ?? '')),
      String(layerPost?.body?.images?.[0] ?? ''),
    );
    check(
      '图层拆分：档位夹到端点词表（4K → 2k），底图要 png（图层是透明 PNG，底图有损会错位）',
      layerPost?.body?.metadata?.resolution === '2k' &&
        layerPost?.body?.metadata?.output_format === 'png',
      JSON.stringify(layerPost?.body?.metadata ?? null),
    );
    check(
      '图层拆分：生成数量 3 也只提交一次（按输出张数计费，重复提交就是翻倍的钱）',
      layerPosts.length === 1,
      `POST 次数=${layerPosts.length}`,
    );
    check(
      '图层拆分：任务号在 data.task_id → 轮询「提交地址 + /{id}」并等到终态',
      layerCalls.some(
        (item) => item.method === 'GET' && /^\/v1\/image\/generations\/ly-\d+$/.test(item.url),
      ),
      JSON.stringify(layerCalls.filter((item) => item.method === 'GET').map((item) => item.url)),
    );
    check(
      '图层拆分：底图 + N 个图层全部落盘成 resultUrls（第一张是底图）',
      layerGen.status === 200 &&
        Array.isArray(layerBody.resultUrls) &&
        layerBody.resultUrls.length === 3 &&
        layerBody.resultUrl === layerBody.resultUrls[0] &&
        layerBody.resultUrls.every((url) => /\/media\/.+\/images\/.+\.png$/.test(url)),
      `${layerGen.status} ${JSON.stringify(layerBody.resultUrls ?? null).slice(0, 260)}`,
    );
    check(
      '图层拆分：回执带 channelDialect=zhenzhen',
      layerBody.channelDialect === 'zhenzhen' && layerBody.channelLabel === 'ZZAI 图层',
      `${layerBody.channelDialect} ${layerBody.model}`,
    );
    check(
      '图层拆分：回执带 layerStack（文档尺寸 + 每层 URL/矩形，URL 已换成素材库地址）',
      layerBody.layerStack?.width === 1000 &&
        layerBody.layerStack?.height === 500 &&
        (layerBody.layerStack?.layers ?? []).length === 3 &&
        layerBody.layerStack.layers[1].x === 100 &&
        layerBody.layerStack.layers[1].y === 50 &&
        layerBody.layerStack.layers[1].width === 300 &&
        layerBody.layerStack.layers[1].height === 200 &&
        layerBody.layerStack.layers[1].name === '人物' &&
        layerBody.layerStack.layers[1].url === layerBody.resultUrls[1] &&
        layerBody.layerStack.layers[2].x === 700,
      JSON.stringify(layerBody.layerStack ?? null).slice(0, 320),
    );

    // 没连图：说清「这个模型不会凭空画图」，而不是发一个空 images 的请求上去
    const noInput = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-layer-empty',
      prompt: '拆成图层',
      imageModel: `ZZAI 图层 · ${LAYER_MODEL_ID}`,
      imageMode: 'layer-decomposition',
      resolution: '自动',
      aspectRatio: '1:1',
    });
    const noInputBody = JSON.parse(noInput.body);
    check(
      '图层拆分：没有输入图时 422 CHANNEL_LAYER_INPUT_REQUIRED（带可操作 hint）',
      noInput.status === 422 &&
        noInputBody.code === 'CHANNEL_LAYER_INPUT_REQUIRED' &&
        /连到图层拆分节点/.test(String(noInputBody.hint)),
      `${noInput.status} ${noInput.body.slice(0, 160)}`,
    );

    await channelsApi('POST', '', { action: 'delete', id: layerChannel.id });
  }

  // ---- 3d-sexies. 图像通道：ZZAI GPT Image 2.6 低价版（v1.105）----------------
  //
  // 用户原话（2026-11-21）：「在画布接入这个模型 zhenzhen-image-g-v2.6-lowprice」，
  // 定价页 https://www.zzai.app/pricing/zhenzhen-image-g-v2.6-lowprice?kind=image
  //
  // 官方 llms.txt「GPT Image 2.6 低价版」+ 真机 estimate 实测（2026-11-21）：
  //   POST /v1/image/generations
  //        { model, prompt, size:'1:1', resolution:'1k|2k|4k',
  //          quality:'auto|low|medium|high|xhigh|max', output_format:'png|jpeg|webp',
  //          n:1, images:[≤16] }
  //   n=2 → 400「GPT Image 2.6 lowprice supports 1K, 2K, 4K and n=1」；
  //   1K 固定 ¥0.044/张（estimate basis=fixed），4K 预估 ¥0.315（按用量结算）。
  //
  // 这里钉住四件配错就白花钱的事：字段在**顶层**（不是 metadata）、n 恒 1、
  // 生成数量再大也只提交一次、缺省档位走 1k / 缺省格式走 png。
  console.log('\n=== 图像通道：ZZAI GPT Image 2.6 低价版（zhenzhen-image-g-v2.6-lowprice） ===');
  {
    const savedGpt = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI 图像',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-gpt-image',
        dialect: 'zhenzhen',
        models: [{ id: GPT_IMAGE_MODEL_ID, kind: 'image' }],
      },
    });
    const gptChannel =
      (savedGpt.json().channels ?? []).find((item) => item.label === 'ZZAI 图像') ?? {};
    const gptModel =
      (gptChannel.models ?? []).find((model) => model.id === GPT_IMAGE_MODEL_ID) ?? {};
    check(
      'GPT Image 2.6：通道表带 imageProfile（1K/2K/4K + 画质/格式词表 + n 固定 1）',
      gptModel.imageProfile?.resolutions?.join(',') === '1K,2K,4K' &&
        gptModel.imageProfile?.qualities?.join(',') === 'auto,low,medium,high,xhigh,max' &&
        gptModel.imageProfile?.outputFormats?.join(',') === 'png,jpeg,webp' &&
        gptModel.imageProfile?.fixedCount === true,
      JSON.stringify(gptModel.imageProfile ?? null),
    );

    const refImage = seedLibraryImage('gpt-image-src.png');
    const beforeGpt = received.length;
    const gptGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-gpt-image',
      prompt: '白色陶瓷杯产品图',
      imageModel: `ZZAI 图像 · ${GPT_IMAGE_MODEL_ID}`,
      imageMode: 'image-to-image',
      resolution: '4K',
      aspectRatio: '16:9',
      quality: 'xhigh',
      output_format: 'webp',
      // n 固定 1：生成数量 3 也不能变成 3 次付费提交
      generateCount: 3,
      imageBase64: [refImage],
    });
    const gptBody = JSON.parse(gptGen.body);
    const gptCalls = received.slice(beforeGpt);
    const gptPosts = gptCalls.filter(
      (item) => item.method === 'POST' && item.url === '/v1/image/generations',
    );
    const gptPost = gptPosts[0];
    check(
      'GPT Image 2.6：打到 /v1/image/generations（baseUrl 带 /v1 不叠层）',
      gptPosts.length === 1 && !gptCalls.some((item) => item.url.includes('/v1/v1/')),
      JSON.stringify(gptCalls.map((item) => [item.method, item.url])),
    );
    check(
      'GPT Image 2.6：档位/画质/格式/张数都在顶层（不是 metadata），n 恒 1',
      gptPost?.body?.size === '16:9' &&
        gptPost?.body?.resolution === '4k' &&
        gptPost?.body?.quality === 'xhigh' &&
        gptPost?.body?.output_format === 'webp' &&
        gptPost?.body?.n === 1 &&
        !('metadata' in (gptPost?.body ?? {})),
      JSON.stringify(gptPost?.body ?? null).slice(0, 260),
    );
    check(
      'GPT Image 2.6：参考图走顶层 images（已换成端点上传回来的公网直链）',
      gptPost?.body?.images?.length === 1 &&
        /^https?:\/\/.+uploaded-\d+/.test(String(gptPost?.body?.images?.[0] ?? '')),
      String(gptPost?.body?.images?.[0] ?? ''),
    );
    check(
      'GPT Image 2.6：生成数量 3 也只提交一次（端点 n 固定 1，重复提交就是重复付费）',
      gptPosts.length === 1,
      `POST 次数=${gptPosts.length}`,
    );
    check(
      'GPT Image 2.6：提交回执是顶层 TaskDto（task_id 在根上）也能认出任务号并轮询到终态',
      gptCalls.some(
        (item) => item.method === 'GET' && /^\/v1\/image\/generations\/gi-\d+$/.test(item.url),
      ),
      JSON.stringify(gptCalls.filter((item) => item.method === 'GET').map((item) => item.url)),
    );
    check(
      'GPT Image 2.6：结果落盘成素材（resultUrl/resultUrls 都指向本站图片）',
      gptGen.status === 200 &&
        Array.isArray(gptBody.resultUrls) &&
        gptBody.resultUrls.length === 1 &&
        gptBody.resultUrl === gptBody.resultUrls[0] &&
        /\/media\/.+\/images\/.+\.png$/.test(gptBody.resultUrl),
      `${gptGen.status} ${JSON.stringify(gptBody.resultUrls ?? null).slice(0, 200)}`,
    );
    check(
      'GPT Image 2.6：回执带 channelDialect=zhenzhen',
      gptBody.channelDialect === 'zhenzhen' && gptBody.channelLabel === 'ZZAI 图像',
      `${gptBody.channelDialect} ${gptBody.model}`,
    );

    // 缺省参数：画布不传 quality / output_format 时按 auto / png，档位认不出来按 1k（1K 是固定价）
    const beforeDefault = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-gpt-default',
      prompt: '一只橘猫',
      imageModel: `ZZAI 图像 · ${GPT_IMAGE_MODEL_ID}`,
      resolution: '自动',
      aspectRatio: '1:1',
    });
    const defaultPost = received
      .slice(beforeDefault)
      .find((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    check(
      'GPT Image 2.6：缺省 quality/output_format 按 auto/png，档位认不出来按 1k（不让没填档位的请求按 2K 计费）',
      defaultPost?.body?.quality === 'auto' &&
        defaultPost?.body?.output_format === 'png' &&
        defaultPost?.body?.resolution === '1k' &&
        defaultPost?.body?.size === '1:1',
      JSON.stringify(defaultPost?.body ?? null).slice(0, 200),
    );

    await channelsApi('POST', '', { action: 'delete', id: gptChannel.id });
  }

  // ---- 3d-sexies-bis. 图像通道：ZZAI GPT Image 2.6 Flare / Sunburst（v1.151）----------
  //
  // 2026-12-16 用户原话「最近它加了几个新模型，香蕉模型3和GPT2.6」，定价页
  // https://www.zzai.app/pricing?kind=image&sort=hottest 。
  // 与 2.6 低价版共用顶层 size/resolution/quality/output_format/n=1，多一个
  // `complexity`（low/medium/high，默认 high）与独立的 flare / sunburst 两个模型 ID。
  console.log('\n=== 图像通道：ZZAI GPT Image 2.6 Flare / Sunburst（v1.151） ===');
  {
    const saved26 = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI 2.6 两档',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-gpt26',
        dialect: 'zhenzhen',
        models: [
          { id: GPT_26_FLARE_MODEL_ID, kind: 'image' },
          { id: GPT_26_SUNBURST_MODEL_ID, kind: 'image' },
        ],
      },
    });
    const ch26 =
      (saved26.json().channels ?? []).find((item) => item.label === 'ZZAI 2.6 两档') ?? {};
    const flareProfile = (ch26.models ?? []).find(
      (model) => model.id === GPT_26_FLARE_MODEL_ID,
    )?.imageProfile;
    const sunburstProfile = (ch26.models ?? []).find(
      (model) => model.id === GPT_26_SUNBURST_MODEL_ID,
    )?.imageProfile;
    check(
      'GPT Image 2.6 Flare/Sunburst：参数表带规划强度三档 + 画质/格式 + n 固定 1',
      flareProfile?.resolutions?.join(',') === '1K,2K,4K' &&
        flareProfile?.qualities?.join(',') === 'auto,low,medium,high,xhigh,max' &&
        flareProfile?.complexities?.join(',') === 'low,medium,high' &&
        flareProfile?.defaultComplexity === 'high' &&
        flareProfile?.outputFormats?.join(',') === 'png,jpeg,webp' &&
        flareProfile?.fixedCount === true &&
        sunburstProfile?.complexities?.join(',') === 'low,medium,high' &&
        sunburstProfile?.fixedCount === true,
      JSON.stringify([flareProfile ?? null, sunburstProfile ?? null]).slice(0, 360),
    );

    const refImage = seedLibraryImage('gpt26-src.png');
    const beforeFlare = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-gpt26-flare',
      prompt: '雨夜霓虹街道上的红色跑车',
      imageModel: `ZZAI 2.6 两档 · ${GPT_26_FLARE_MODEL_ID}`,
      imageMode: 'image-to-image',
      resolution: '2K',
      aspectRatio: '16:9',
      quality: 'high',
      output_format: 'webp',
      complexity: 'low',
      generateCount: 3,
      imageBase64: [refImage],
    });
    const flarePosts = received
      .slice(beforeFlare)
      .filter((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    const flarePost = flarePosts[0];
    check(
      'GPT Image 2.6 Flare：顶层 complexity 进请求体，画质/格式/档位照旧，n 仍是 1 且只提交一次',
      flarePost?.body?.complexity === 'low' &&
        flarePost?.body?.quality === 'high' &&
        flarePost?.body?.output_format === 'webp' &&
        flarePost?.body?.resolution === '2k' &&
        flarePost?.body?.size === '16:9' &&
        flarePost?.body?.n === 1 &&
        !('metadata' in (flarePost?.body ?? {})) &&
        flarePosts.length === 1,
      JSON.stringify(flarePost?.body ?? null).slice(0, 260),
    );

    const beforeSun = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-gpt26-sunburst',
      prompt: '产品海报：一瓶矿泉水的棚拍',
      imageModel: `ZZAI 2.6 两档 · ${GPT_26_SUNBURST_MODEL_ID}`,
      resolution: '1K',
      aspectRatio: '1:1',
    });
    const sunPost = received
      .slice(beforeSun)
      .find((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    check(
      'GPT Image 2.6 Sunburst：缺省 planning 按 high、quality 按 auto、格式按 png',
      sunPost?.body?.complexity === 'high' &&
        sunPost?.body?.quality === 'auto' &&
        sunPost?.body?.output_format === 'png' &&
        sunPost?.body?.resolution === '1k',
      JSON.stringify(sunPost?.body ?? null).slice(0, 220),
    );

    await channelsApi('POST', '', { action: 'delete', id: ch26.id });
  }

  // ---- 3d-septies. 图像通道：ZZAI Nano Banana（香蕉）系列（v1.121）------------
  //
  // 用户原话（2026-12-06）：「给画布接上真真网站的香蕉模型」。
  // 官方文档 https://api.seedance.nz/docs/（Nano Banana 2.1 / 2.1 低价版 / Pro 低价版三节 +
  // 模型总表）与实时定价 `GET /api/pricing/fixed-retail?model=…` 合起来是这套形状：
  //   POST /v1/image/generations
  //        { model, prompt, images?[≤14], n:1, size:'16:9',
  //          metadata:{ resolution:'1k|2k|4k' } }
  //   → 顶层 TaskDto → GET /v1/image/generations/{id} → data.result_url
  // 与同通道 GPT Image「g」系**三处不能混**：档位在 metadata（不是顶层）、
  // 没有 quality / output_format（nb-2 传入直接 400）、参考图上限 14（不是 16）。
  console.log('\n=== 图像通道：ZZAI Nano Banana（zhenzhen-image-nb-*） ===');
  {
    const savedNb = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI 香蕉',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-nano-banana',
        dialect: 'zhenzhen',
        models: [
          { id: NB_MODEL_ID, kind: 'image' },
          { id: NB_TWO_MODEL_ID, kind: 'image' },
        ],
      },
    });
    const nbChannel =
      (savedNb.json().channels ?? []).find((item) => item.label === 'ZZAI 香蕉') ?? {};
    const nbModel = (nbChannel.models ?? []).find((model) => model.id === NB_MODEL_ID) ?? {};
    check(
      'Nano Banana：通道表带 imageProfile（1K/2K/4K + n 固定 1 + 参考图上限 14 + 按档位固定价）',
      nbModel.imageProfile?.resolutions?.join(',') === '1K,2K,4K' &&
        nbModel.imageProfile?.fixedCount === true &&
        nbModel.imageProfile?.maxImages === 14 &&
        nbModel.imageProfile?.cost?.['1K'] === 0.06 &&
        !nbModel.imageProfile?.qualities &&
        !nbModel.imageProfile?.outputFormats,
      JSON.stringify(nbModel.imageProfile ?? null).slice(0, 260),
    );
    const nbTwoProfile = (nbChannel.models ?? []).find(
      (model) => model.id === NB_TWO_MODEL_ID,
    )?.imageProfile;
    check(
      'Nano Banana 2：档位多一档 0.5K（其余六条只有 1K/2K/4K）',
      nbTwoProfile?.resolutions?.join(',') === '0.5K,1K,2K,4K' &&
        nbTwoProfile?.fixedCount === true &&
        nbTwoProfile?.maxImages === 14,
      JSON.stringify(nbTwoProfile ?? null).slice(0, 220),
    );

    const refImage = seedLibraryImage('nano-banana-src.png');
    const beforeNb = received.length;
    const nbGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-nano-banana',
      prompt: '把第一张图里的人换成第二张图的角色，保留原姿势与光线',
      imageModel: `ZZAI 香蕉 · ${NB_MODEL_ID}`,
      imageMode: 'image-to-image',
      resolution: '2K',
      aspectRatio: '16:9',
      // 界面上不存在的两个字段也故意带上：端点不支持，host 一个都不许发出去
      quality: 'xhigh',
      output_format: 'webp',
      // n 固定 1：生成数量 3 也不能变成 3 次付费提交
      generateCount: 3,
      imageBase64: [refImage],
    });
    const nbBody = JSON.parse(nbGen.body);
    const nbCalls = received.slice(beforeNb);
    const nbPosts = nbCalls.filter(
      (item) => item.method === 'POST' && item.url === '/v1/image/generations',
    );
    const nbPost = nbPosts[0];
    check(
      'Nano Banana：打到 /v1/image/generations（baseUrl 带 /v1 不叠层）且只提交一次',
      nbPosts.length === 1 && !nbCalls.some((item) => item.url.includes('/v1/v1/')),
      JSON.stringify(nbCalls.map((item) => [item.method, item.url])),
    );
    check(
      'Nano Banana：档位在 metadata.resolution（小写），比例走顶层 size，n 恒 1',
      nbPost?.body?.size === '16:9' &&
        nbPost?.body?.n === 1 &&
        nbPost?.body?.metadata?.resolution === '2k' &&
        !('resolution' in (nbPost?.body ?? {})) &&
        !('quality' in (nbPost?.body ?? {})) &&
        !('output_format' in (nbPost?.body ?? {})),
      JSON.stringify(nbPost?.body ?? null).slice(0, 300),
    );
    check(
      'Nano Banana：参考图走顶层 images（已换成端点上传回来的公网直链，最多 14 张）',
      nbPost?.body?.images?.length === 1 &&
        /^https?:\/\/.+uploaded-\d+/.test(String(nbPost?.body?.images?.[0] ?? '')),
      String(nbPost?.body?.images?.[0] ?? ''),
    );
    check(
      'Nano Banana：任务号在顶层 task_id → 轮询 /v1/image/generations/{id} 到终态',
      nbCalls.some(
        (item) => item.method === 'GET' && /^\/v1\/image\/generations\/nb-\d+$/.test(item.url),
      ),
      JSON.stringify(nbCalls.filter((item) => item.method === 'GET').map((item) => item.url)),
    );
    check(
      'Nano Banana：结果落盘成素材（resultUrls 一条，指向本站图片）',
      nbGen.status === 200 &&
        nbBody.resultUrls?.length === 1 &&
        /\/media\/.+\/images\/.+\.png$/.test(String(nbBody.resultUrl ?? '')) &&
        nbBody.channelDialect === 'zhenzhen',
      `${nbGen.status} ${JSON.stringify(nbBody.resultUrls ?? null).slice(0, 200)}`,
    );

    // 缺省参数：档位按 1k（文档默认、也是固定价里最便宜那档），比例按 1:1
    const beforeNbDefault = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-nano-banana-default',
      prompt: '一只橘猫坐在窗台上看夕阳',
      imageModel: `ZZAI 香蕉 · ${NB_MODEL_ID}`,
    });
    const nbDefaultPost = received
      .slice(beforeNbDefault)
      .find((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    check(
      'Nano Banana：缺省档位按 1k、缺省比例按 1:1（不让没填档位的请求按 2K/4K 计费）',
      nbDefaultPost?.body?.metadata?.resolution === '1k' &&
        nbDefaultPost?.body?.size === '1:1' &&
        nbDefaultPost?.body?.n === 1,
      JSON.stringify(nbDefaultPost?.body ?? null).slice(0, 220),
    );

    // 0.5K 只有 nb-2 收：画布下拉里选了它，要原样发成小写 0.5k
    const beforeNbHalf = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-nano-banana-half',
      prompt: '先出个草图看构图',
      imageModel: `ZZAI 香蕉 · ${NB_TWO_MODEL_ID}`,
      resolution: '0.5K',
      aspectRatio: '21:9',
    });
    const nbHalfPost = received
      .slice(beforeNbHalf)
      .find((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    check(
      'Nano Banana 2：0.5K 档原样发成 0.5k（21:9 也支持）',
      nbHalfPost?.body?.metadata?.resolution === '0.5k' && nbHalfPost?.body?.size === '21:9',
      JSON.stringify(nbHalfPost?.body ?? null).slice(0, 220),
    );

    await channelsApi('POST', '', { action: 'delete', id: nbChannel.id });
  }

  // ---- 3d-septies-bis. 图像通道：ZZAI Nano Banana 3（v1.151）------------------
  //
  // 2026-12-16 用户原话「香蕉模型3」，定价页
  // https://www.zzai.app/pricing?kind=image&sort=hottest 。
  // 请求形状与旧 NB 不同（照上游 ComfyUI_Seedance 的 NB3 / dec09 节点实现复读）：
  //   文生图：{ model, prompt, images?[≤14], aspect_ratio:'1:1'|…|'auto',
  //            resolution:'1K'|'2K'|'4K'（低价版多 '8K'） } —— 档位/比例都在顶层、大写 K；
  //   图层拆分：{ model, images:[1], metadata:{ resolution:'1K'|'2K'|'4K',
  //               aspect_ratio, num_layers:3–6 }, prompt?, seed? }
  // 两条都不发 n / quality / output_format；一次固定 1 张，生成数量 >1 也只提交一次。
  console.log('\n=== 图像通道：ZZAI Nano Banana 3（zhenzhen-image-nb-3*） ===');
  {
    const savedNb3 = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI 香蕉3',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-nano-banana-3',
        dialect: 'zhenzhen',
        models: [
          { id: NB3_MODEL_ID, kind: 'image' },
          { id: NB3_LOWPRICE_MODEL_ID, kind: 'image' },
          { id: NB3_LAYER_MODEL_ID, kind: 'image' },
          { id: NB3_LAYER_LOWPRICE_MODEL_ID, kind: 'image' },
        ],
      },
    });
    const ch3 =
      (savedNb3.json().channels ?? []).find((item) => item.label === 'ZZAI 香蕉3') ?? {};
    const p3 = (id) => (ch3.models ?? []).find((model) => model.id === id)?.imageProfile;
    check(
      'Nano Banana 3：标准档 1K/2K/4K + 14 种画幅（含 1:8/8:1）+ 参考图 ≤14 + n 固定 1',
      p3(NB3_MODEL_ID)?.resolutions?.join(',') === '1K,2K,4K' &&
        p3(NB3_MODEL_ID)?.aspectRatios?.includes('1:8') === true &&
        p3(NB3_MODEL_ID)?.aspectRatios?.includes('8:1') === true &&
        p3(NB3_MODEL_ID)?.maxImages === 14 &&
        p3(NB3_MODEL_ID)?.fixedCount === true &&
        !p3(NB3_MODEL_ID)?.qualities &&
        !p3(NB3_MODEL_ID)?.outputFormats,
      JSON.stringify(p3(NB3_MODEL_ID) ?? null).slice(0, 280),
    );
    check(
      'Nano Banana 3 低价版：多一档 8K，画幅含 auto',
      p3(NB3_LOWPRICE_MODEL_ID)?.resolutions?.join(',') === '1K,2K,4K,8K' &&
        p3(NB3_LOWPRICE_MODEL_ID)?.aspectRatios?.[0] === 'auto' &&
        p3(NB3_LOWPRICE_MODEL_ID)?.fixedCount === true,
      JSON.stringify(p3(NB3_LOWPRICE_MODEL_ID) ?? null).slice(0, 240),
    );
    check(
      'Nano Banana 3 图层拆分两条：带 layerDecomposition 标记 + 1K/2K/4K + auto 画幅',
      p3(NB3_LAYER_MODEL_ID)?.layerDecomposition === true &&
        p3(NB3_LAYER_MODEL_ID)?.resolutions?.join(',') === '1K,2K,4K' &&
        p3(NB3_LAYER_MODEL_ID)?.aspectRatios?.[0] === 'auto' &&
        p3(NB3_LAYER_LOWPRICE_MODEL_ID)?.layerDecomposition === true,
      JSON.stringify([p3(NB3_LAYER_MODEL_ID) ?? null, p3(NB3_LAYER_LOWPRICE_MODEL_ID) ?? null]).slice(0, 300),
    );

    const refImage = seedLibraryImage('nb3-src.png');
    const beforeNb3 = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-nb3-lowprice',
      prompt: '把参考图改成黄昏暖光，人物不动',
      imageModel: `ZZAI 香蕉3 · ${NB3_LOWPRICE_MODEL_ID}`,
      imageMode: 'image-to-image',
      resolution: '8K',
      aspectRatio: '8:1',
      // 旧 NB / g 系才有这两个字段：NB3 的端点不收，host 一个都不许发
      quality: 'xhigh',
      output_format: 'webp',
      generateCount: 3,
      imageBase64: [refImage],
    });
    const nb3Calls = received.slice(beforeNb3);
    const nb3Posts = nb3Calls.filter(
      (item) => item.method === 'POST' && item.url === '/v1/image/generations',
    );
    const nb3Post = nb3Posts[0];
    check(
      'Nano Banana 3 低价版：档位/比例在顶层且大写（8K + 8:1），不发 metadata/size/n/quality/output_format',
      nb3Post?.body?.resolution === '8K' &&
        nb3Post?.body?.aspect_ratio === '8:1' &&
        nb3Post?.body?.images?.length === 1 &&
        !('metadata' in (nb3Post?.body ?? {})) &&
        !('size' in (nb3Post?.body ?? {})) &&
        !('n' in (nb3Post?.body ?? {})) &&
        !('quality' in (nb3Post?.body ?? {})) &&
        !('output_format' in (nb3Post?.body ?? {})),
      JSON.stringify(nb3Post?.body ?? null).slice(0, 280),
    );
    check(
      'Nano Banana 3：生成数量 3 只提交一次（每次固定 1 张，重复提交就是多付钱）',
      nb3Posts.length === 1,
      `POST 次数=${nb3Posts.length}`,
    );
    check(
      'Nano Banana 3 低价版：参考图换成端点上传回来的公网直链',
      /^https?:\/\/.+uploaded-\d+/.test(String(nb3Post?.body?.images?.[0] ?? '')),
      String(nb3Post?.body?.images?.[0] ?? ''),
    );

    // 标准档只收 1K/2K/4K + 14 种固定比例：选了 8K / auto（旧节点残留）要夹回合法值
    const beforeNb3Std = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-nb3-standard',
      prompt: '一只橘猫',
      imageModel: `ZZAI 香蕉3 · ${NB3_MODEL_ID}`,
      resolution: '8K',
      aspectRatio: 'auto',
    });
    const nb3StdPost = received
      .slice(beforeNb3Std)
      .find((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    check(
      'Nano Banana 3 标准档：8K 不在档位表里夹回 1K，auto 不在画幅表里回 1:1',
      nb3StdPost?.body?.resolution === '1K' && nb3StdPost?.body?.aspect_ratio === '1:1',
      JSON.stringify(nb3StdPost?.body ?? null).slice(0, 200),
    );

    // 图层拆分（低价版）：与 Seedream 那批不同的 metadata 形状
    const beforeNb3Layer = received.length;
    const nb3LayerGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-nb3-layer',
      prompt: '',
      imageModel: `ZZAI 香蕉3 · ${NB3_LAYER_LOWPRICE_MODEL_ID}`,
      imageMode: 'layer-decomposition',
      resolution: '2K',
      aspectRatio: 'auto',
      generateCount: 3,
      imageBase64: [refImage],
    });
    const nb3LayerBody = JSON.parse(nb3LayerGen.body);
    const nb3LayerPosts = received
      .slice(beforeNb3Layer)
      .filter((item) => item.method === 'POST' && item.url === '/v1/image/generations');
    const nb3LayerPost = nb3LayerPosts[0];
    check(
      'Nano Banana 3 图层拆分：恰好一张输入 + metadata 档位大写/aspect_ratio/num_layers，没有 output_format',
      nb3LayerPost?.body?.images?.length === 1 &&
        nb3LayerPost?.body?.metadata?.resolution === '2K' &&
        nb3LayerPost?.body?.metadata?.aspect_ratio === 'auto' &&
        nb3LayerPost?.body?.metadata?.num_layers === 4 &&
        !('output_format' in (nb3LayerPost?.body?.metadata ?? {})) &&
        !('prompt' in (nb3LayerPost?.body ?? {})) &&
        !('resolution' in (nb3LayerPost?.body ?? {})),
      JSON.stringify(nb3LayerPost?.body ?? null).slice(0, 260),
    );
    check(
      'Nano Banana 3 图层拆分：生成数量 3 只提交一次，底图 + N 层全部落盘',
      nb3LayerPosts.length === 1 &&
        nb3LayerGen.status === 200 &&
        nb3LayerBody.resultUrls?.length === 3 &&
        nb3LayerBody.resultUrl === nb3LayerBody.resultUrls?.[0],
      `POST=${nb3LayerPosts.length} ${nb3LayerGen.status} ${JSON.stringify(nb3LayerBody.resultUrls ?? null).slice(0, 160)}`,
    );

    await channelsApi('POST', '', { action: 'delete', id: ch3.id });
  }

  // ---- 3d-septies-ter. 图像通道：ZZAI VOSR2 4K 图片超分（v1.156）------------------
  //
  // 2026-12-19 用户原话「帮我接一下真真网站的vosr2-image-upscale这个模型」。
  // 模型页 https://www.zzai.app/en/models/vosr2-image-upscale ：¥0.10/次。
  // 上游 ComfyUI_Seedance 的 VOSR2ImageUpscale 节点契约：
  //   POST /v1/image/generations { model, images:[恰好 1 张] } → 顶层 TaskDto
  //   → GET /v1/image/generations/{id} → 固定 4K 一张。
  // 它与同通道其它图像模型的请求体完全不同：不收 prompt（写了也不看）、
  // 没有 resolution / size / aspectRatio / n / quality / metadata，images 只能有一张。
  console.log('\n=== 图像通道：ZZAI VOSR2 4K 图片超分（vosr2-image-upscale） ===');
  {
    const savedVosr2 = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI 图片超分',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-vosr2',
        dialect: 'zhenzhen',
        models: [{ id: VOSR2_MODEL_ID, kind: 'image', label: 'VOSR2 4K 图片超分' }],
      },
    });
    const chVosr2 =
      (savedVosr2.json().channels ?? []).find((item) => item.label === 'ZZAI 图片超分') ?? {};
    const pVosr2 = (chVosr2.models ?? []).find((model) => model.id === VOSR2_MODEL_ID)?.imageProfile;
    check(
      'VOSR2 4K 图片超分：imageProfile 标 upscaler + 固定 4K / 只收 1 张 / ¥0.10 / 不给画质或张数',
      pVosr2?.upscaler === true &&
        JSON.stringify(pVosr2?.resolutions) === '["4K"]' &&
        pVosr2?.fixedCount === true &&
        pVosr2?.maxImages === 1 &&
        pVosr2?.cost?.['4K'] === 0.1 &&
        !pVosr2?.qualities &&
        !pVosr2?.outputFormats,
      JSON.stringify(pVosr2 ?? null).slice(0, 320),
    );

    const refImage = seedLibraryImage('vosr2-src.png');
    const beforeVosr2 = received.length;
    const vosr2Gen = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-vosr2',
      prompt: '这段提示词不该发给超分模型',
      imageModel: 'VOSR2 4K 图片超分',
      imageMode: 'image-upscale',
      resolution: '4K',
      aspectRatio: 'auto',
      generateCount: 3,
      imageBase64: [refImage],
    });
    const vosr2Calls = received.slice(beforeVosr2);
    const vosr2Posts = vosr2Calls.filter(
      (item) => item.method === 'POST' && item.url === '/v1/image/generations',
    );
    const vosr2Post = vosr2Posts[0];
    check(
      'VOSR2 4K 图片超分：请求体只有 model + 上传后的 images[1]（不发 prompt / 档位 / 画幅 / n / metadata）',
      vosr2Post?.body &&
        Object.keys(vosr2Post.body).sort().join(',') === 'images,model' &&
        vosr2Post.body.model === VOSR2_MODEL_ID &&
        vosr2Post.body.images?.length === 1 &&
        /^https?:\/\/.+uploaded-\d+/.test(String(vosr2Post.body.images?.[0] ?? '')),
      JSON.stringify(vosr2Post?.body ?? null).slice(0, 240),
    );
    check(
      'VOSR2 4K 图片超分：生成数量 3 仍只提交一次（按次 ¥0.10，重复提交就是重复扣费）',
      vosr2Posts.length === 1,
      `POST 次数=${vosr2Posts.length}`,
    );
    check(
      'VOSR2 4K 图片超分：提交后轮询 /v1/image/generations/{id} 到终态并落 1 张图',
      vosr2Calls.filter(
        (item) => item.method === 'GET' && /^\/v1\/image\/generations\/vu-\d+$/.test(item.url),
      ).length >= 2 &&
        vosr2Gen.status === 200 &&
        JSON.parse(vosr2Gen.body).resultUrls?.length === 1 &&
        /\.png$/.test(String(JSON.parse(vosr2Gen.body).resultUrl ?? '')),
      `${vosr2Gen.status} ${String(vosr2Gen.body).slice(0, 180)}`,
    );

    // 没连源图：提交前就 422，不能把空 images 发上去白等一次。
    const beforeVosr2Missing = received.length;
    const vosr2Missing = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-vosr2-missing',
      prompt: '',
      imageModel: 'VOSR2 4K 图片超分',
      imageMode: 'image-upscale',
      resolution: '4K',
      aspectRatio: 'auto',
      imageBase64: [],
    });
    const vosr2MissingBody = JSON.parse(vosr2Missing.body);
    check(
      'VOSR2 4K 图片超分：没连源图时提交前 422 CHANNEL_SOURCE_IMAGE_REQUIRED，不发 POST',
      vosr2Missing.status === 422 &&
        vosr2MissingBody.code === 'CHANNEL_SOURCE_IMAGE_REQUIRED' &&
        !received
          .slice(beforeVosr2Missing)
          .some((item) => item.method === 'POST' && item.url === '/v1/image/generations'),
      `${vosr2Missing.status} ${ vosr2MissingBody.code ?? '' }`,
    );

    // 连两张：上游写明 images 只能有一张，先在画布这边说清楚。
    const refImageB = seedLibraryImage('vosr2-src-b.png');
    const beforeVosr2Multi = received.length;
    const vosr2Multi = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      nodeId: 'node-vosr2-multi',
      prompt: '',
      imageModel: 'VOSR2 4K 图片超分',
      imageMode: 'image-upscale',
      resolution: '4K',
      aspectRatio: 'auto',
      imageBase64: [refImage, refImageB],
    });
    const vosr2MultiBody = JSON.parse(vosr2Multi.body);
    check(
      'VOSR2 4K 图片超分：连两张时提交前 422 CHANNEL_SINGLE_IMAGE_ONLY，不发 POST',
      vosr2Multi.status === 422 &&
        vosr2MultiBody.code === 'CHANNEL_SINGLE_IMAGE_ONLY' &&
        !received
          .slice(beforeVosr2Multi)
          .some((item) => item.method === 'POST' && item.url === '/v1/image/generations'),
      `${vosr2Multi.status} ${vosr2MultiBody.code ?? ''}`,
    );

    // 纯函数：请求路径 / 请求体 / 参数表 / 模型识别
    const hostMod = await import(pathToFileURL(join(process.cwd(), 'lib/index.js')).href);
    const vosr2Plan = hostMod.buildChannelRequest({
      channel: {
        id: 'zzai-vosr2-fn',
        label: 'ZZAI 图片超分',
        baseUrl: 'https://api.seedance.nz/v1',
        apiKey: 'sk-vosr2-fn',
        paths: {},
        dialect: 'zhenzhen',
        timeoutMs: 900000,
        models: [],
      },
      model: { id: VOSR2_MODEL_ID, kind: 'image' },
      kind: 'image',
      body: { prompt: '不该发出去', resolution: '4K', aspectRatio: 'auto', generateCount: 3 },
      images: ['https://cdn.example.com/vosr2-src.png'],
    });
    check(
      'VOSR2 4K 图片超分：路径是 /v1/image/generations（不叠 v1），payload 只发 model + images',
      vosr2Plan.url === 'https://api.seedance.nz/v1/image/generations' &&
        JSON.stringify(vosr2Plan.payload) ===
          JSON.stringify({ model: VOSR2_MODEL_ID, images: ['https://cdn.example.com/vosr2-src.png'] }),
      JSON.stringify(vosr2Plan.payload).slice(0, 220),
    );
    check(
      'VOSR2 4K 图片超分：参数表只认 4K + auto + upscaler，固定 1 张；不误伤别的模型',
      hostMod.isZzaiImageUpscaler(VOSR2_MODEL_ID) &&
        hostMod.zzaiImageProfile(VOSR2_MODEL_ID)?.upscaler === true &&
        hostMod.zzaiImageProfile(VOSR2_MODEL_ID)?.fixedCount === true &&
        hostMod.ZZAI_VOSR2_IMAGE_UPSCALE_PROFILE?.resolutions?.join(',') === '4K' &&
        hostMod.ZZAI_VOSR2_IMAGE_UPSCALE_PROFILE?.aspectRatios?.join(',') === 'auto' &&
        !hostMod.isZzaiImageUpscaler('zhenzhen-image-g-v2.6-lowprice'),
      JSON.stringify(hostMod.ZZAI_VOSR2_IMAGE_UPSCALE_PROFILE ?? null).slice(0, 220),
    );

    await channelsApi('POST', '', { action: 'delete', id: chVosr2.id });
  }

  // ---- 3f. 音频通道：ZZAI MiniMax Speech 2.8 语音合成（v1.109）----------------
  //
  // 用户原话（2026-11-24）：「帮我接这个模型 minimax-speech-2.8-turbo」，
  // 定价页 https://www.zzai.app/pricing?kind=audio&sort=hottest
  //
  // 官方 llms.txt 只有一行 `prompt + metadata.voice_id`，其余全是真机实测（2026-11-24）：
  //   POST /v1/audio/generations { model, prompt, metadata:{ voice_id } } → 顶层 TaskDto；
  //   GET  /v1/audio/generations/{id} → data.status='SUCCESS'、data.result_url 与
  //   data.data.content.audio_url 指向**同一份 mp3**（两个签名域名）；
  //   prompt 是台词本身、长度 5–10000（1 个字直接 400）；不传 voice_id 是「跑完 FAILURE」
  //   （不是 400、也不会退回默认音色）。
  //
  // 这里钉住四件配错就白花钱/白等的事：路径与顶层 TaskDto、prompt/voice_id 的摆放、
  // 「同一份文件两个地址」只算一条结果、台词长度不足时提交前就 422。
  console.log('\n=== 音频通道：ZZAI MiniMax Speech 2.8（minimax-speech-2.8-turbo） ===');
  {
    const savedSpeech = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI 语音',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-speech',
        dialect: 'zhenzhen',
        models: [{ id: SPEECH_MODEL_ID, kind: 'audio' }],
      },
    });
    const speechChannel =
      (savedSpeech.json().channels ?? []).find((item) => item.label === 'ZZAI 语音') ?? {};
    const speechModel =
      (speechChannel.models ?? []).find((model) => model.id === SPEECH_MODEL_ID) ?? {};
    check(
      '语音合成：通道表带 audioProfile（10 个音色 + 台词 5–10000 字 + 一任务一条）',
      speechModel.audioProfile?.voices?.length === 10 &&
        speechModel.audioProfile?.defaultVoice === 'male-qn-qingse' &&
        speechModel.audioProfile?.minPromptChars === 5 &&
        speechModel.audioProfile?.maxPromptChars === 10000 &&
        speechModel.audioProfile?.fixedCount === true,
      JSON.stringify(speechModel.audioProfile ?? null).slice(0, 260),
    );

    const speechName = `ZZAI 语音 · ${SPEECH_MODEL_ID}`;
    const beforeSpeech = received.length;
    const speechGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-speech',
      prompt: '盐镇的早晨，雾还没散。',
      audioModel: speechName,
      audioMode: 'generate-audio',
      voice_id: 'female-yujie',
      generateCount: 1,
    });
    const speechBody = JSON.parse(speechGen.body);
    const speechCalls = received.slice(beforeSpeech);
    const speechPosts = speechCalls.filter(
      (item) => item.method === 'POST' && item.url === '/v1/audio/generations',
    );
    const speechPost = speechPosts[0];
    check(
      '语音合成：打到 /v1/audio/generations（baseUrl 带 /v1 不叠层，也不是同步的 /audio/speech）',
      speechPosts.length === 1 &&
        !speechCalls.some(
          (item) => item.url.includes('/v1/v1/') || item.url.includes('/audio/speech'),
        ),
      JSON.stringify(speechCalls.map((item) => [item.method, item.url])),
    );
    check(
      '语音合成：请求体只有 model / prompt（= 台词）/ metadata.voice_id（没有 n/size/images）',
      speechPost?.body?.model === SPEECH_MODEL_ID &&
        speechPost?.body?.prompt === '盐镇的早晨，雾还没散。' &&
        speechPost?.body?.metadata?.voice_id === 'female-yujie' &&
        !('n' in (speechPost?.body ?? {})) &&
        !('size' in (speechPost?.body ?? {})) &&
        !('images' in (speechPost?.body ?? {})),
      JSON.stringify(speechPost?.body ?? null).slice(0, 260),
    );
    check(
      '语音合成：任务号在顶层 task_id → 轮询 /v1/audio/generations/{id} 直到终态',
      speechCalls.some(
        (item) => item.method === 'GET' && /^\/v1\/audio\/generations\/sp-\d+$/.test(item.url),
      ),
      JSON.stringify(speechCalls.filter((item) => item.method === 'GET').map((item) => item.url)),
    );
    check(
      '语音合成：同一份 mp3 的两个签名地址只算一条结果（按文件名去重，落盘成素材库 audio）',
      speechGen.status === 200 &&
        speechBody.resultUrls?.length === 1 &&
        /\/media\/.+\/audios\/.+\.mp3$/.test(String(speechBody.resultUrl)),
      `${speechGen.status} ${JSON.stringify(speechBody.resultUrls ?? null).slice(0, 200)}`,
    );
    check(
      '语音合成：回执带 channelDialect=zhenzhen',
      speechBody.channelDialect === 'zhenzhen' && speechBody.channelLabel === 'ZZAI 语音',
      `${speechBody.channelDialect} ${speechBody.model}`,
    );

    // 没选音色 → 兜底 audioProfile.defaultVoice（端点那边不传是「跑完 FAILURE」）
    const beforeDefaultVoice = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-speech-default',
      prompt: '这一段没有选音色，也要能出声。',
      audioModel: speechName,
      audioMode: 'generate-audio',
    });
    const defaultVoicePost = received
      .slice(beforeDefaultVoice)
      .find((item) => item.method === 'POST' && item.url === '/v1/audio/generations');
    check(
      '语音合成：没选音色时兜底第一个（不传 voice_id 端点不会用默认音色，只会跑完失败）',
      defaultVoicePost?.body?.metadata?.voice_id === 'male-qn-qingse',
      JSON.stringify(defaultVoicePost?.body?.metadata ?? null),
    );

    // 台词太短：**提交前**挡住（端点那边是一句 HTTP 400 prompt length...）
    const shortPrompt = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-speech-short',
      prompt: '好',
      audioModel: speechName,
    });
    const shortBody = JSON.parse(shortPrompt.body);
    check(
      '语音合成：台词不足 5 字 → 提交前 422 CHANNEL_SPEECH_TEXT_INVALID（说清是台词长度）',
      shortPrompt.status === 422 &&
        shortBody.code === 'CHANNEL_SPEECH_TEXT_INVALID' &&
        /5–10000/.test(String(shortBody.error)) &&
        /台词/.test(String(shortBody.hint)),
      `${shortPrompt.status} ${shortPrompt.body.slice(0, 200)}`,
    );

    // 生成数量 2：端点一任务只出一条音频，所以**真的提交两次**再合并
    const beforeTwo = received.length;
    const twoAudios = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-speech-two',
      prompt: '这一句要出两条，用来验按次提交。',
      audioModel: speechName,
      generateCount: 2,
    });
    const twoBody = JSON.parse(twoAudios.body);
    const twoPosts = received
      .slice(beforeTwo)
      .filter((item) => item.method === 'POST' && item.url === '/v1/audio/generations');
    check(
      '语音合成：「生成数量 2」真的按次提交两次，合并成两条音频',
      twoPosts.length === 2 &&
        twoBody.resultUrls?.length === 2 &&
        new Set(twoBody.resultUrls).size === 2,
      `POST 次数=${twoPosts.length} 结果=${JSON.stringify(twoBody.resultUrls ?? null).slice(0, 160)}`,
    );

    await channelsApi('POST', '', { action: 'delete', id: speechChannel.id });
  }

  // ---- 3g. 音频通道：FisherAI MiniMax 声音克隆（minimax-voice-clone，v1.110）------
  //
  // 用户原话（2026-11-24）：「声音克隆报错了帮我看看」，节点上挂着「克隆试音｜旁白 01」，
  // 错误是 `HTTP 400 ... minimax voice clone requires exactly one audio_url`。
  //
  // 真机探到的契约（先用**不存在的 URL** 探参数，任务跑完 usage.amount=0 全额退款）：
  //   ① 参考音频在 `metadata.audio_url`（恰好一条，公网直链）；放顶层一律 400；
  //   ② `metadata.custom_voice_id` 必填、字母开头 + ≥8 位字母数字；
  //   ③ 精度/降噪/音量标准化/合成模型也都在 `metadata`（顶层同名参数被静默忽略）。
  //
  // 这里钉住：参考音频真的被上传并放进 metadata、voice id 兜底/校验、参数全在 metadata、
  // 收尾两个签名地址只算一条音频。
  console.log('\n=== 音频通道：FisherAI MiniMax 声音克隆（minimax-voice-clone） ===');
  {
    const savedClone = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'FisherAI 克隆',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-clone',
        dialect: 'workfisher',
        models: [{ id: CLONE_MODEL_ID, kind: 'audio', label: 'MiniMax Voice Clone · API' }],
      },
    });
    const cloneChannel =
      (savedClone.json().channels ?? []).find((item) => item.label === 'FisherAI 克隆') ?? {};
    check(
      '声音克隆：通道存得住（workfisher 方言 + 独立显示名）',
      cloneChannel.dialectDetected === 'workfisher' &&
        (cloneChannel.models ?? []).some((model) => model.id === CLONE_MODEL_ID),
      JSON.stringify(cloneChannel).slice(0, 240),
    );

    const cloneName = 'MiniMax Voice Clone · API';
    const cloneScript = '大山曾经是他想要逃离的地方。';

    // 没连参考音频：提交前就 422（端点那边只回一句 requires exactly one audio_url）
    const noSample = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-clone-empty',
      prompt: cloneScript,
      audioModel: cloneName,
      audioMode: 'voice-clone',
    });
    const noSampleBody = JSON.parse(noSample.body);
    check(
      '声音克隆：没连参考音频 → 提交前 422 CHANNEL_VOICE_SAMPLE_REQUIRED（说清要连一条音频）',
      noSample.status === 422 &&
        noSampleBody.code === 'CHANNEL_VOICE_SAMPLE_REQUIRED' &&
        /参考音频/.test(String(noSampleBody.error)) &&
        /上传音频/.test(String(noSampleBody.hint)),
      `${noSample.status} ${noSample.body.slice(0, 220)}`,
    );

    const cloneSample = seedLibraryFile('audios', 'clone-sample.wav', WAV_BYTES);
    const beforeClone = received.length;
    const cloneGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-clone-1',
      prompt: cloneScript,
      audioModel: cloneName,
      audioMode: 'voice-clone',
      accuracy: 0.85,
      need_noise_reduction: true,
      need_volume_normalization: true,
      tts_model: 'speech-2.8-hd',
      audios: [cloneSample],
      generateCount: 1,
    });
    const cloneBody = JSON.parse(cloneGen.body);
    const cloneCalls = received.slice(beforeClone);
    const cloneUpload = cloneCalls.find(
      (item) => item.method === 'POST' && item.url === '/v1/files/upload',
    );
    const clonePost = cloneCalls.find(
      (item) => item.method === 'POST' && item.url === '/v1/audio/generations',
    );
    check(
      '声音克隆：参考音频先 POST /files/upload 换公网直链（端点只收直链）',
      Boolean(cloneUpload),
      JSON.stringify(cloneCalls.map((item) => [item.method, item.url])),
    );
    check(
      '声音克隆：audio_url 在 metadata 里（不是顶层），且恰好一条',
      Boolean(clonePost) &&
        typeof clonePost.body?.metadata?.audio_url === 'string' &&
        /^https?:\/\//.test(String(clonePost.body?.metadata?.audio_url)) &&
        !('audio_url' in (clonePost.body ?? {})) &&
        !('audio_urls' in (clonePost.body ?? {})),
      JSON.stringify(clonePost?.body ?? null).slice(0, 320),
    );
    check(
      '声音克隆：custom_voice_id 没填时兜底生成「字母开头 + 字母数字 ≥8 位」的 id',
      /^[A-Za-z][A-Za-z0-9]{7,}$/.test(String(clonePost?.body?.metadata?.custom_voice_id ?? '')),
      String(clonePost?.body?.metadata?.custom_voice_id ?? '(missing)'),
    );
    check(
      '声音克隆：精度/降噪/音量标准化/合成模型都在 metadata 里（顶层会被静默忽略）',
      clonePost?.body?.metadata?.accuracy === 0.85 &&
        clonePost?.body?.metadata?.need_noise_reduction === true &&
        clonePost?.body?.metadata?.need_volume_normalization === true &&
        clonePost?.body?.metadata?.tts_model === 'speech-2.8-hd' &&
        !('accuracy' in (clonePost?.body ?? {})),
      JSON.stringify(clonePost?.body?.metadata ?? null).slice(0, 320),
    );
    check(
      '声音克隆：任务号在顶层 task_id → 轮询 /v1/audio/generations/{id} 直到终态',
      cloneCalls.some(
        (item) => item.method === 'GET' && /^\/v1\/audio\/generations\/vc-\d+$/.test(item.url),
      ),
      JSON.stringify(cloneCalls.filter((item) => item.method === 'GET').map((item) => item.url)),
    );
    check(
      '声音克隆：result_url 与 content.audio_url 是同一份 mp3 的两个签名地址 → 只算一条结果',
      cloneGen.status === 200 &&
        cloneBody.resultUrls?.length === 1 &&
        /\/media\/.+\/audios\/.+\.mp3$/.test(String(cloneBody.resultUrl)),
      `${cloneGen.status} ${JSON.stringify(cloneBody.resultUrls ?? null).slice(0, 200)}`,
    );
    check(
      '声音克隆：回执带 channelDialect=workfisher',
      cloneBody.channelDialect === 'workfisher' && cloneBody.channelLabel === 'FisherAI 克隆',
      `${cloneBody.channelDialect} ${cloneBody.model}`,
    );

    // 用户自己填的 custom_voice_id 原样透传（可用它固定音色名）
    const beforeNamed = received.length;
    await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-clone-2',
      prompt: cloneScript,
      audioModel: cloneName,
      audioMode: 'voice-clone',
      custom_voice_id: 'narrator001',
      audios: [cloneSample],
    });
    const namedPost = received
      .slice(beforeNamed)
      .find((item) => item.method === 'POST' && item.url === '/v1/audio/generations');
    check(
      '声音克隆：用户填的 custom_voice_id 原样透传',
      namedPost?.body?.metadata?.custom_voice_id === 'narrator001',
      JSON.stringify(namedPost?.body?.metadata ?? null),
    );

    // 不合规的 id：提交前 422（否则是端点一句 400，钱没花但看不懂）
    const badVoiceId = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-clone-3',
      prompt: cloneScript,
      audioModel: cloneName,
      audioMode: 'voice-clone',
      custom_voice_id: 'probe_voice_001',
      audios: [cloneSample],
    });
    const badVoiceBody = JSON.parse(badVoiceId.body);
    check(
      '声音克隆：custom_voice_id 不合规 → 提交前 422 CHANNEL_VOICE_ID_INVALID',
      badVoiceId.status === 422 &&
        badVoiceBody.code === 'CHANNEL_VOICE_ID_INVALID' &&
        /字母开头/.test(String(badVoiceBody.hint)),
      `${badVoiceId.status} ${badVoiceId.body.slice(0, 220)}`,
    );

    await channelsApi('POST', '', { action: 'delete', id: cloneChannel.id });
  }

  // ---- 3h. 音频通道：FisherAI Suno 音乐生成（suno-generation，v1.111）-----------
  //
  // 用户原话（2026-11-24）：「suno-generation 帮我接这个模型到画布里，我要生成 AI 音乐」。
  //
  // 契约（真机 + apimart 官方文档，2026-11-24）：
  //   POST {base}/v1/audio/generations
  //   { model:'suno-generation', version:'v6'|'v6-wild'|'v6-mini',
  //     custom:false → prompt 是**风格/场景描述**（≤3000 字，模型自己作词）
  //     custom:true  → prompt 就是**歌词**（≤5000 字；instrumental=true 时可省）
  //     title?（仅 custom 生效，≤80）/ style?（仅 custom 生效，≤1000）/ vocal_gender?（两种模式都生效） }
  //   → { code:200, data:[{ status:'submitted', task_id }] }（任务号在 **data[] 数组**里）
  //   GET {base}/v1/audio/generations/{id}（**不是** /music/tasks/{id}，那条只有 apimart 自家有）
  //   → data.status=SUCCESS，两首在 `data.data.result.music[]`，`data.result_url` 只是第一首
  //
  // 这里钉住五件配错就白花钱/白等的事：版本必填（v5 已下线）、custom 决定 prompt 的语义、
  // 一次任务出 2 首（「生成数量」不能再提交）、两首都要回来、非 FisherAI 通道直接说清。
  console.log('\n=== 音频通道：FisherAI Suno 音乐生成（suno-generation） ===');
  {
    const savedMusic = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'FisherAI 音乐',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-music',
        dialect: 'workfisher',
        models: [{ id: SUNO_MODEL_ID, kind: 'audio', label: 'Suno 音乐生成' }],
      },
    });
    const musicChannel =
      (savedMusic.json().channels ?? []).find((item) => item.label === 'FisherAI 音乐') ?? {};
    const musicModel =
      (musicChannel.models ?? []).find((model) => model.id === SUNO_MODEL_ID) ?? {};
    check(
      'Suno：通道表带 musicProfile（3 个版本 / 默认 v6 / 一次固定 2 首）',
      musicModel.musicProfile?.versions?.length === 3 &&
        musicModel.musicProfile?.defaultVersion === 'v6' &&
        musicModel.musicProfile?.tracksPerJob === 2 &&
        musicModel.musicProfile?.fixedCount === true,
      JSON.stringify(musicModel.musicProfile ?? null).slice(0, 240),
    );

    const musicName = 'Suno 音乐生成';
    const musicPrompt = '温暖的城市 lo-fi 钢琴，带雨声，适合深夜写作';

    // 灵感模式（custom=false）：提示词写风格/场景，模型自己作词。
    // 故意带 generateCount:2 —— 一次任务本来就出 2 首，绝不能变成「提交两次、付两份钱」。
    const beforeMusic = received.length;
    const musicGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-suno-1',
      prompt: musicPrompt,
      audioModel: musicName,
      audioMode: 'music-generation',
      version: 'v6',
      vocal_gender: 'Female',
      generateCount: 2,
    });
    const musicBody = JSON.parse(musicGen.body);
    const musicCalls = received.slice(beforeMusic);
    const musicPosts = musicCalls.filter(
      (item) => item.method === 'POST' && item.url === '/v1/audio/generations',
    );
    const musicPost = musicPosts[0];
    check(
      'Suno：走 /v1/audio/generations，且「生成数量 2」只提交一次（一次任务固定出 2 首）',
      musicPosts.length === 1 &&
        !musicCalls.some((item) => item.method === 'POST' && item.url === '/v1/music/generations'),
      `POST 次数=${musicPosts.length} ${JSON.stringify(musicCalls.map((item) => [item.method, item.url])).slice(0, 200)}`,
    );
    check(
      'Suno 灵感模式：{model, version, custom:false, instrumental:false, prompt, vocal_gender}，不带 lyrics/n',
      musicPost?.body?.model === SUNO_MODEL_ID &&
        musicPost?.body?.version === 'v6' &&
        musicPost?.body?.custom === false &&
        musicPost?.body?.instrumental === false &&
        musicPost?.body?.prompt === musicPrompt &&
        musicPost?.body?.vocal_gender === 'Female' &&
        !('lyrics' in (musicPost?.body ?? {})) &&
        !('n' in (musicPost?.body ?? {})),
      JSON.stringify(musicPost?.body ?? null).slice(0, 320),
    );
    check(
      'Suno：任务号在 data[0].task_id → 轮询 /v1/audio/generations/{id} 直到终态',
      musicCalls.some(
        (item) => item.method === 'GET' && /^\/v1\/audio\/generations\/mu-\d+$/.test(item.url),
      ),
      JSON.stringify(musicCalls.filter((item) => item.method === 'GET').map((item) => item.url)),
    );
    check(
      'Suno：两首都要回来（music[] 里的 audio_url），封面图不能混成音频结果',
      musicGen.status === 200 &&
        musicBody.resultUrls?.length === 2 &&
        new Set(musicBody.resultUrls).size === 2 &&
        musicBody.resultUrls.every((url) => /\/audios\/.+\.mp3$/.test(String(url))),
      `${musicGen.status} ${JSON.stringify(musicBody.resultUrls ?? null).slice(0, 240)}`,
    );
    check(
      'Suno：回执带 channelDialect=workfisher 与端点模型 id',
      musicBody.channelDialect === 'workfisher' && musicBody.model === SUNO_MODEL_ID,
      `${musicBody.channelDialect} ${musicBody.model}`,
    );

    // 自定义歌词（custom=true）：端点把 prompt 当歌词，所以提示词框那段描述要挪到 style。
    const beforeLyrics = received.length;
    const lyricsText = '[Verse]\n霓虹在雨里化开\n[Chorus]\n再走一条街就到家';
    await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-suno-2',
      prompt: 'city pop，复古合成器',
      lyrics: lyricsText,
      audioModel: musicName,
      audioMode: 'lyrics-to-music',
      version: 'v6-wild',
      style: 'synthwave, female vocal',
      title: '夜行',
    });
    const lyricsPost = received
      .slice(beforeLyrics)
      .find((item) => item.method === 'POST' && item.url === '/v1/audio/generations');
    check(
      'Suno 自定义歌词：custom=true、prompt = 歌词、风格进 style、曲名进 title',
      lyricsPost?.body?.custom === true &&
        lyricsPost?.body?.instrumental === false &&
        lyricsPost?.body?.prompt === lyricsText &&
        lyricsPost?.body?.style === 'synthwave, female vocal' &&
        lyricsPost?.body?.title === '夜行' &&
        lyricsPost?.body?.version === 'v6-wild',
      JSON.stringify(lyricsPost?.body ?? null).slice(0, 320),
    );

    // 自定义歌词但没给歌词：提交前 422（端点那边是 prompt is required when custom=true...）
    const noLyrics = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-suno-3',
      prompt: '',
      audioModel: musicName,
      audioMode: 'lyrics-to-music',
      version: 'v6',
    });
    const noLyricsBody = JSON.parse(noLyrics.body);
    check(
      'Suno：自定义歌词却没歌词 → 提交前 422 CHANNEL_MUSIC_LYRICS_REQUIRED',
      noLyrics.status === 422 &&
        noLyricsBody.code === 'CHANNEL_MUSIC_LYRICS_REQUIRED' &&
        /歌词/.test(String(noLyricsBody.hint)),
      `${noLyrics.status} ${noLyrics.body.slice(0, 240)}`,
    );

    // 旧版本（静态目录里的默认 v5）：端点已下线，host 要在提交前说清选哪个
    const oldVersion = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-suno-4',
      prompt: musicPrompt,
      audioModel: musicName,
      version: 'v5',
    });
    const oldVersionBody = JSON.parse(oldVersion.body);
    check(
      'Suno：v5 这类已下线版本 → 提交前 422 CHANNEL_MUSIC_VERSION_INVALID（列出 v6 / v6-wild / v6-mini）',
      oldVersion.status === 422 &&
        oldVersionBody.code === 'CHANNEL_MUSIC_VERSION_INVALID' &&
        /v6-wild/.test(String(oldVersionBody.error)) &&
        /下线/.test(String(oldVersionBody.error)),
      `${oldVersion.status} ${oldVersion.body.slice(0, 240)}`,
    );

    // 纯伴奏：提示词可以留空（端点：自定义纯音乐可省略 prompt）
    const beforeInstrumental = received.length;
    const instrumental = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-suno-5',
      prompt: '',
      audioModel: musicName,
      audioMode: 'instrumental',
    });
    const instrumentalPost = received
      .slice(beforeInstrumental)
      .find((item) => item.method === 'POST' && item.url === '/v1/audio/generations');
    check(
      'Suno 纯伴奏：提示词留空也能提交，instrumental=true 且版本兜底 v6',
      instrumental.status === 200 &&
        instrumentalPost?.body?.instrumental === true &&
        instrumentalPost?.body?.version === 'v6' &&
        !('prompt' in (instrumentalPost?.body ?? {})),
      `${instrumental.status} ${JSON.stringify(instrumentalPost?.body ?? null).slice(0, 240)}`,
    );

    // 同一条模型挂在 ZZAI（用户指定的 https://www.zzai.app 那条通道）上也要能跑：
    // 两家是同一套上游（提交/轮询都在 /audio/generations），差别只在方言认的路径前缀。
    const savedZzMusic = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: 'ZZAI 音乐',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-music-zz',
        dialect: 'zhenzhen',
        models: [{ id: SUNO_MODEL_ID, kind: 'audio', label: 'ZZAI Suno 音乐' }],
      },
    });
    const zzMusicChannel =
      (savedZzMusic.json().channels ?? []).find((item) => item.label === 'ZZAI 音乐') ?? {};
    const beforeZzMusic = received.length;
    const zzMusicGen = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-suno-zz',
      prompt: '复古 city pop，夜里开车',
      audioModel: 'ZZAI Suno 音乐',
      audioMode: 'music-generation',
      version: 'v6-mini',
    });
    const zzMusicBody = JSON.parse(zzMusicGen.body);
    const zzCalls = received.slice(beforeZzMusic);
    const zzPost = zzCalls.find(
      (item) => item.method === 'POST' && item.url === '/v1/audio/generations',
    );
    check(
      'Suno（ZZAI 方言）：同一条模型同样打到 /v1/audio/generations（baseUrl 带 /v1 不叠层）',
      Boolean(zzPost) &&
        zzPost.body?.version === 'v6-mini' &&
        !zzCalls.some((item) => item.url.includes('/v1/v1/')),
      JSON.stringify(zzCalls.map((item) => [item.method, item.url])).slice(0, 240),
    );
    check(
      'Suno（ZZAI 方言）：两首都回来、回执带 channelDialect=zhenzhen',
      zzMusicGen.status === 200 &&
        zzMusicBody.resultUrls?.length === 2 &&
        zzMusicBody.channelDialect === 'zhenzhen',
      `${zzMusicGen.status} ${JSON.stringify(zzMusicBody.resultUrls ?? null).slice(0, 200)}`,
    );
    await channelsApi('POST', '', { action: 'delete', id: zzMusicChannel.id });

    // 走错通道（非 workfisher / zhenzhen）：这套 music 路径只在上面两家，提交前直接说清
    const savedWrong = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: '音乐走错通道',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-music-wrong',
        dialect: 'openai',
        models: [{ id: SUNO_MODEL_ID, kind: 'audio', label: 'Suno 走错通道' }],
      },
    });
    const wrongChannel =
      (savedWrong.json().channels ?? []).find((item) => item.label === '音乐走错通道') ?? {};
    const wrongDialect = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', {
      projectId: PROJECT_ID,
      nodeId: 'node-suno-6',
      prompt: musicPrompt,
      audioModel: 'Suno 走错通道',
    });
    const wrongBody = JSON.parse(wrongDialect.body);
    check(
      'Suno：非 FisherAI / ZZAI 通道 → 提交前 422 CHANNEL_MUSIC_DIALECT（指路改到那两家）',
      wrongDialect.status === 422 &&
        wrongBody.code === 'CHANNEL_MUSIC_DIALECT' &&
        /work-fisher/.test(String(wrongBody.hint)) &&
        /seedance/.test(String(wrongBody.hint)),
      `${wrongDialect.status} ${wrongDialect.body.slice(0, 240)}`,
    );

    await channelsApi('POST', '', { action: 'delete', id: wrongChannel.id });
    await channelsApi('POST', '', { action: 'delete', id: musicChannel.id });
  }

  // ---- 3e. 端点额度不足（403）：原话照传 + 补一句人话 -------------------------
  //
  // 2026-10-17 实测 FisherAI 真的会回 `403 insufficient_user_quota`（「用户额度不足，无法预扣 ¥0.048752」）。
  // 这种报错最容易被当成「画布坏了」；测试账号余额耗尽时也会撞上，所以文案必须能自解释。
  console.log('\n=== 端点额度不足（403） ===');
  {
    const quota = await channelsApi('POST', '', {
      action: 'save',
      channel: {
        label: '余额检查',
        baseUrl: CHANNEL_BASE_URL,
        apiKey: 'sk-quota',
        models: [{ id: 'quota/Exhausted', kind: 'image' }],
      },
    });
    const quotaChannel = (quota.json().channels ?? []).find((item) => item.label === '余额检查') ?? {};
    const out = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
      projectId: PROJECT_ID,
      prompt: '余额不足',
      imageModel: `余额检查 · quota/Exhausted`,
      resolution: '1K',
      aspectRatio: '1:1',
    });
    const outBody = JSON.parse(out.body);
    check(
      '额度不足：502 CLOUD_UPSTREAM_ERROR，且把上游原话（含金额）带出来',
      out.status === 502 &&
        outBody.code === 'CLOUD_UPSTREAM_ERROR' &&
        String(outBody.error).includes('用户额度不足') &&
        String(outBody.error).includes('0.048752'),
      `${out.status} ${out.body.slice(0, 180)}`,
    );
    check(
      '额度不足：hint 说清是账户余额的事（不是画布/密钥）并指路充值',
      /余额|额度/.test(String(outBody.hint)) && /充|充值/.test(String(outBody.hint)) &&
        /画布/.test(String(outBody.hint)),
      String(outBody.hint),
    );
    await channelsApi('POST', '', { action: 'delete', id: quotaChannel.id });
  }

  const mismatch = await host.dispatch('POST', '/api/aifisher/canvas/generate-video', {
    projectId: PROJECT_ID,
    prompt: 'x',
    videoModel: IMAGE_MODEL_NAME,
  });
  const mismatchBody = JSON.parse(mismatch.body);
  check(
    '类型不匹配：图片模型用在视频节点 → 422 CHANNEL_KIND_MISMATCH',
    mismatch.status === 422 && mismatchBody.code === 'CHANNEL_KIND_MISMATCH',
    `${mismatch.status} ${mismatch.body.slice(0, 160)}`,
  );
  check(
    '类型不匹配：文案说清是哪个通道的哪种模型',
    String(mismatchBody.error).includes('图片') && String(mismatchBody.error).includes(CHANNEL_LABEL),
    String(mismatchBody.error),
  );

  const orphan = await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
    projectId: PROJECT_ID,
    prompt: 'x',
    imageModel: '没人登记的模型',
  });
  check(
    '名字对不上任何通道、也没配旧端点 → 501 CLOUD_NOT_CONFIGURED',
    orphan.status === 501 && JSON.parse(orphan.body).code === 'CLOUD_NOT_CONFIGURED',
    `${orphan.status} ${orphan.body.slice(0, 140)}`,
  );

  // ---- 4. 第二条通道：同名模型分得清 --------------------------------------
  console.log('\n=== 多通道（同名模型） ===');
  const second = await channelsApi('POST', '', {
    action: 'save',
    channel: {
      label: '另一家中转',
      baseUrl: CHANNEL_BASE_URL,
      apiKey: 'sk-channel-2',
      models: [{ id: IMAGE_MODEL_ID, kind: 'image' }],
    },
  });
  check(
    '第二条通道保存成功',
    second.status === 200 && second.json().channels?.length === 2,
    `${second.status} ${second.text.slice(0, 120)}`,
  );
  const groups = (await host.hostApi('GET', '/generation/model-availability')).json().groups ?? [];
  const first = groups.find((item) => item.canonicalModel === IMAGE_MODEL_NAME);
  const secondGroup = groups.find((item) => item.canonicalModel === `另一家中转 · ${IMAGE_MODEL_ID}`);
  check(
    '同名模型在画布上是两个模型名（通道名在前）',
    Boolean(first) && Boolean(secondGroup),
    JSON.stringify(groups.map((g) => g.canonicalModel)).slice(0, 200),
  );

  const beforeSecond = received.length;
  await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
    projectId: PROJECT_ID,
    prompt: 'x',
    imageModel: `另一家中转 · ${IMAGE_MODEL_ID}`,
    resolution: '1K',
    aspectRatio: '1:1',
  });
  const secondCall = received.slice(beforeSecond).find((item) => item.url === '/v1/images/generations');
  check(
    '按名字分发到第二条通道（用它的密钥）',
    secondCall?.headers?.authorization === 'Bearer sk-channel-2',
    String(secondCall?.headers?.authorization),
  );

  // ---- 4b. 自定义模型名（别名）--------------------------------------------
  //
  // 用户原话（2026-10-16）：「看不到模型名称，还有自定义模型名称」。
  // 「看不到」是界面的布局 bug（行内 select 带 w-full 把名字挤成 0 宽，见 browser-check）；
  // 「自定义模型名称」就是这里：每条模型可以另起一个短名字，**它就是画布上的模型名**，
  // 发给端点的仍必须是纯模型 ID。所以别名必须满足三条：原样回读、进可用性清单、按它分发。
  console.log('\n=== 自定义模型名（别名） ===');
  const aliasSave = await channelsApi('POST', '', {
    action: 'save',
    channel: {
      id: channelId,
      label: CHANNEL_LABEL,
      baseUrl: CHANNEL_BASE_URL,
      apiKey: 'sk-channel-1',
      models: [
        { id: IMAGE_MODEL_ID, kind: 'image', label: IMAGE_MODEL_ALIAS },
        { id: TEXT_MODEL_ID, kind: 'text' },
      ],
    },
  });
  const aliasChannel = (aliasSave.json().channels ?? []).find((item) => item.id === channelId) ?? {};
  check(
    '别名：保存后原样回来',
    aliasSave.status === 200 &&
      aliasChannel.models?.find((model) => model.id === IMAGE_MODEL_ID)?.label === IMAGE_MODEL_ALIAS,
    `${aliasSave.status} ${JSON.stringify(aliasChannel.models)}`,
  );
  const aliasGroups = (await host.hostApi('GET', '/generation/model-availability')).json().groups ?? [];
  check(
    '别名：画布可用性里的模型名就是别名（默认的「通道名 · 模型 ID」不再出现）',
    aliasGroups.some((item) => item.canonicalModel === IMAGE_MODEL_ALIAS) &&
      !aliasGroups.some((item) => item.canonicalModel === IMAGE_MODEL_NAME),
    JSON.stringify(aliasGroups.map((item) => item.canonicalModel)).slice(0, 240),
  );

  const beforeAlias = received.length;
  await host.dispatch('POST', '/api/aifisher/canvas/generate-image', {
    projectId: PROJECT_ID,
    prompt: '按别名分发',
    imageModel: IMAGE_MODEL_ALIAS,
    resolution: '1K',
    aspectRatio: '1:1',
  });
  const aliasCall = received.slice(beforeAlias).find((item) => item.url === '/v1/images/generations');
  check(
    '别名：按别名分发到这条通道，发给端点的仍是**纯模型 ID**',
    aliasCall?.body?.model === IMAGE_MODEL_ID && aliasCall?.headers?.authorization === 'Bearer sk-channel-1',
    JSON.stringify({ model: aliasCall?.body?.model, auth: aliasCall?.headers?.authorization }),
  );

  // 兜底：别名会被当画布模型名用，太长/带换行会撑坏模型下拉 —— host 必须归一（压空格 + 截 80）
  const messyAlias = await channelsApi('POST', '', {
    action: 'save',
    channel: {
      id: channelId,
      label: CHANNEL_LABEL,
      baseUrl: CHANNEL_BASE_URL,
      apiKey: 'sk-channel-1',
      models: [{ id: IMAGE_MODEL_ID, kind: 'image', label: `  乱   名\n${'x'.repeat(200)}  ` }],
    },
  });
  const messyLabel =
    ((messyAlias.json().channels ?? []).find((item) => item.id === channelId)?.models ?? []).find(
      (model) => model.id === IMAGE_MODEL_ID,
    )?.label ?? '';
  check(
    '别名：控制字符压成空格、超长截到 80（不会撑坏模型下拉）',
    messyLabel.length === 80 && !messyLabel.includes('\n') && !messyLabel.includes('  '),
    JSON.stringify(messyLabel.slice(0, 30)) + ` len=${messyLabel.length}`,
  );

  // 清空别名 = 回到默认名（条目上不再有 label）
  const clearedAlias = await channelsApi('POST', '', {
    action: 'save',
    channel: {
      id: channelId,
      label: CHANNEL_LABEL,
      baseUrl: CHANNEL_BASE_URL,
      apiKey: 'sk-channel-1',
      models: [
        { id: IMAGE_MODEL_ID, kind: 'image', label: '   ' },
        { id: TEXT_MODEL_ID, kind: 'text' },
      ],
    },
  });
  const clearedChannel = (clearedAlias.json().channels ?? []).find((item) => item.id === channelId) ?? {};
  const backToDefault =
    ((await host.hostApi('GET', '/generation/model-availability')).json().groups ?? []).some(
      (item) => item.canonicalModel === IMAGE_MODEL_NAME,
    );
  check(
    '别名：清空后回到默认名（条目上不再有 label）',
    clearedChannel.models?.find((model) => model.id === IMAGE_MODEL_ID)?.label === undefined && backToDefault,
    JSON.stringify(clearedChannel.models),
  );

  // ---- 5. 旧单端点彻底下架（v1.13）----------------------------------------
  console.log('\n=== 旧单端点已下架 ===');
  const importGone = await channelsApi('POST', '', { action: 'importLegacy' });
  check(
    'importLegacy 已随单端点移除 → 422 CHANNEL_ACTION_UNKNOWN',
    importGone.status === 422 && importGone.json().code === 'CHANNEL_ACTION_UNKNOWN',
    `${importGone.status} ${importGone.text.slice(0, 120)}`,
  );
  process.env.AIFISHER_CLOUD_BASE_URL = `${base}/legacy-v1`;
  const stillGone = await channelsApi('POST', '', { action: 'importLegacy' });
  check(
    '就算环境变量还留着，也不再被当成「隐式通道」收编',
    stillGone.status === 422 && (await channelsApi('GET')).json().legacy === undefined,
    `${stillGone.status} ${stillGone.text.slice(0, 120)}`,
  );
  delete process.env.AIFISHER_CLOUD_BASE_URL;

  const sources = (await host.hostApi('GET', '/generation/sources')).json();
  const sourceBlocks = sources.blocks ?? [];
  const channelSources = sourceBlocks.filter((block) => String(block.source).startsWith('channel:'));
  check(
    '闭源服务来源清单：方舟卡片仍在，自配通道以只读块出现（v1.52）',
    sourceBlocks[0]?.source === 'ark' &&
      channelSources.length >= 1 &&
      channelSources.every(
        (block) =>
          block.accountManaged === true &&
          Array.isArray(block.secrets) &&
          block.secrets.length === 0,
      ),
    JSON.stringify(sourceBlocks.map((block) => block.source)),
  );
  check(
    '通道块里的模型名是画布显示名且 configured（Agent 准备生成要用它逐字匹配）',
    channelSources.some((block) =>
      (block.media ?? []).some(
        (media) =>
          media.kind === 'image' &&
          media.models.some((model) => typeof model.name === 'string' && model.name.length > 0 && model.configured === true),
      ),
    ),
    JSON.stringify(channelSources.map((block) => block.media?.map((media) => media.models?.map((model) => model.name)))).slice(0, 240),
  );

  // ---- 6. 删除 ------------------------------------------------------------
  const beforeDelete = ((await channelsApi('GET')).json().channels ?? []).length;
  const removed = await channelsApi('POST', '', { action: 'delete', id: channelId });
  check(
    '删除通道 → 200 且表里少一条',
    removed.status === 200 && removed.json().channels?.length === beforeDelete - 1,
    `${removed.status} before=${beforeDelete} after=${removed.json().channels?.length}`,
  );
  const gone = (await host.hostApi('GET', '/generation/model-availability')).json().groups ?? [];
  check(
    '删掉之后它的模型不再出现在可用性里',
    !gone.some((item) => item.canonicalModel === IMAGE_MODEL_NAME),
    JSON.stringify(gone.map((g) => g.canonicalModel)).slice(0, 160),
  );

  // 收尾：只留一条干净通道给画布用例用 —— 否则上面导入/新建留下的通道标签重复，
  // 画布上的「通道名 · 模型 ID」会撞名。图片那条**带别名**：画布那一段要验「别名就是画布模型名」。
  const leftovers = (await channelsApi('GET')).json().channels ?? [];
  for (const item of leftovers) await channelsApi('POST', '', { action: 'delete', id: item.id });
  const fresh = await channelsApi('POST', '', {
    action: 'save',
    channel: {
      label: CHANNEL_LABEL,
      baseUrl: CHANNEL_BASE_URL,
      apiKey: 'sk-channel-1',
      models: [
        { id: IMAGE_MODEL_ID, kind: 'image', label: IMAGE_MODEL_ALIAS },
        { id: TEXT_MODEL_ID, kind: 'text' },
      ],
    },
  });
  check(
    '收尾：只留一条干净通道（图片模型带别名，共两条模型）',
    fresh.status === 200 &&
      fresh.json().channels?.length === 1 &&
      fresh.json().channels[0].models?.length === 2 &&
      fresh.json().channels[0].models?.[0]?.label === IMAGE_MODEL_ALIAS,
    `${fresh.status} ${fresh.text.slice(0, 160)}`,
  );
  // v1.105：**第二条通道**挂 GPT Image 2.6 低价版（zzai 真实方言）——
  // 画布侧那一段顺手验它的条目：1K/2K/4K + 画质/格式下拉 + 没有「生成数量」。
  // 放在第二条是为了不动「默认模型=第一条通道第一个模型」那条断言。
  const gptEntryChannel = await channelsApi('POST', '', {
    action: 'save',
    channel: {
      label: 'ZZAI 图像',
      baseUrl: CHANNEL_BASE_URL,
      apiKey: 'sk-gpt-entry',
      dialect: 'zhenzhen',
      models: [
        { id: GPT_IMAGE_MODEL_ID, kind: 'image', label: 'GPT Image 2.6 低价版' },
        // v1.117：同通道再挂一条 GPT Image 2.5 低价版 —— 画布那一段验「lowprice 不给画质/格式下拉」。
        { id: 'zhenzhen-image-g-v2.5-lowprice', kind: 'image', label: 'GPT Image 2.5 低价版' },
        // v1.121：同通道再挂两条 Nano Banana（香蕉）—— 画布那一段验「档位/参考图上限/价格」。
        { id: NB_MODEL_ID, kind: 'image', label: 'Nano Banana 2.1 低价版' },
        { id: NB_TWO_MODEL_ID, kind: 'image', label: 'Nano Banana 2' },
        // v1.109：同通道再挂一条音频模型 —— 画布那一段验「音频条目带音色下拉」
        { id: SPEECH_MODEL_ID, kind: 'audio', label: SPEECH_MODEL_NAME },
        // v1.156：VOSR2 4K 图片超分 —— 画布那一段验「只吃 1 张图 / 只给 4K / 无生成数量」。
        { id: VOSR2_MODEL_ID, kind: 'image', label: 'VOSR2 4K 图片超分' },
      ],
    },
  });
  const savedGptChannel =
    (gptEntryChannel.json().channels ?? []).find((item) => item.label === 'ZZAI 图像') ?? {};
  check(
    '第二条通道（zzai 方言）里 GPT Image 2.6 带 imageProfile（画布条目靠它出档位/画质/格式）',
    savedGptChannel.models?.[0]?.imageProfile?.fixedCount === true &&
      savedGptChannel.models?.[0]?.imageProfile?.resolutions?.join(',') === '1K,2K,4K',
    JSON.stringify(savedGptChannel.models?.[0]?.imageProfile ?? null),
  );
  const v25SavedProfile = savedGptChannel.models?.find(
    (model) => model.id === 'zhenzhen-image-g-v2.5-lowprice',
  )?.imageProfile;
  check(
    '第二条通道里 GPT Image 2.5 低价版也带 imageProfile（自己的显示名 + 2.5 的价格，不按画质分档）',
    v25SavedProfile?.label === 'GPT Image 2.5 低价版' &&
      v25SavedProfile?.fixedCount === true &&
      v25SavedProfile?.cost?.['1K'] === 0.0446 &&
      !v25SavedProfile?.qualities,
    JSON.stringify(v25SavedProfile ?? null).slice(0, 260),
  );
  check(
    '同一通道的语音合成带 audioProfile（画布条目靠它出音色下拉）',
    savedGptChannel.models?.find((model) => model.id === SPEECH_MODEL_ID)?.audioProfile?.voices?.length === 10 &&
      savedGptChannel.models?.find((model) => model.id === SPEECH_MODEL_ID)?.audioProfile?.defaultVoice ===
        'male-qn-qingse',
    JSON.stringify(savedGptChannel.models?.find((model) => model.id === SPEECH_MODEL_ID)?.audioProfile ?? null).slice(
      0,
      200,
    ),
  );

  // v1.111：再挂一条 Suno 音乐（workfisher 方言，与真实用法一致）——
  // 画布那一段验「音频条目出音乐模式 + 版本下拉 + 没有生成数量」。
  const musicEntryChannel = await channelsApi('POST', '', {
    action: 'save',
    channel: {
      label: 'FisherAI 音乐',
      baseUrl: CHANNEL_BASE_URL,
      apiKey: 'sk-music-entry',
      dialect: 'workfisher',
      models: [{ id: SUNO_MODEL_ID, kind: 'audio', label: 'Suno 音乐生成' }],
    },
  });
  const savedMusicChannel =
    (musicEntryChannel.json().channels ?? []).find((item) => item.label === 'FisherAI 音乐') ?? {};
  check(
    'Suno 音乐：通道表带 musicProfile（3 个版本 / 默认 v6 / 一次 2 首）',
    savedMusicChannel.models?.[0]?.musicProfile?.versions?.length === 3 &&
      savedMusicChannel.models?.[0]?.musicProfile?.defaultVersion === 'v6' &&
      savedMusicChannel.models?.[0]?.musicProfile?.tracksPerJob === 2,
    JSON.stringify(savedMusicChannel.models?.[0]?.musicProfile ?? null).slice(0, 220),
  );
  musicEntryChannelId = savedMusicChannel.id ?? '';
}

// ---------------------------------------------------------------- 画布侧
//
// 这一段验的是「画布上真的能选到并跑通」：运行时注册表（CloudChannelModels.ts）把通道模型
// 原地追加进 vendor 的 IMAGE_MODELS，画布下拉白名单由 vendor 补丁 3.8g 放行。

console.log('\n=== 画布：模型目录 + 真发一次生成 ===');
{
  const IMAGE_NODE = {
    id: NODE_ID,
    type: 'Image',
    x: 0,
    y: 0,
    prompt: '一只猫在雨里走过霓虹街道',
    status: 'idle',
    // ★ 节点上存的是**别名**（自定义模型名）：注册表与白名单都要认这个名字
    imageModel: IMAGE_MODEL_ALIAS,
    imageMode: 'text-to-image',
    aspectRatio: '1:1',
    resolution: '1K',
    parentIds: [],
    projectId: PROJECT_ID,
    width: 224,
    height: 209,
    generateCount: 1,
  };
  /**
   * v1.101：一张「图层文档」节点（图层拆分的结果）。三层几何都是真形状：
   * 底图整幅、两个图层各占一块（第二个贴近右缘，验证贴回原位）。
   * 用 Upload Image 而不是 Image，免得撞上下面「新建 Image 节点的默认模型」那条断言。
   */
  const LAYER_SRC_NODE = {
    id: 'node-layer-src',
    type: 'Upload Image',
    x: 320,
    y: 0,
    title: '图层拆分结果',
    status: 'success',
    resultUrl: `/api/aifisher/canvas/media/${PROJECT_ID}/images/layer-0.png`,
    resultUrls: [
      `/api/aifisher/canvas/media/${PROJECT_ID}/images/layer-0.png`,
      `/api/aifisher/canvas/media/${PROJECT_ID}/images/layer-1.png`,
      `/api/aifisher/canvas/media/${PROJECT_ID}/images/layer-2.png`,
    ],
    layerStack: {
      width: 1000,
      height: 500,
      layers: [
        {
          url: `/api/aifisher/canvas/media/${PROJECT_ID}/images/layer-0.png`,
          zindex: 0,
          x: 0,
          y: 0,
          width: 1000,
          height: 500,
        },
        {
          url: `/api/aifisher/canvas/media/${PROJECT_ID}/images/layer-1.png`,
          name: '人物',
          zindex: 1,
          x: 100,
          y: 50,
          width: 300,
          height: 200,
        },
        {
          url: `/api/aifisher/canvas/media/${PROJECT_ID}/images/layer-2.png`,
          name: '气泡',
          zindex: 2,
          x: 700,
          y: 20,
          width: 200,
          height: 150,
        },
      ],
    },
    aspectRatio: '2:1',
    parentIds: [],
    projectId: PROJECT_ID,
    width: 224,
    height: 112,
  };
  const save = await host.hostApi('POST', '/workflows', {
    id: PROJECT_ID,
    revision: 0,
    title: '自配通道验证',
    nodes: [IMAGE_NODE, LAYER_SRC_NODE],
    groups: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  check('预置项目（节点用通道模型名）写入本地后端', save.status === 200, String(save.text).slice(0, 160));

  const nodeFetch = globalThis.fetch;
  const { window, fetchCalls } = await createCanvasDom({ dispatch: host.dispatch });
  {
    const routedFetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      const url = typeof input === 'string' ? input : (input?.url ?? String(input));
      if (/^https?:\/\//i.test(url)) return nodeFetch(input, init);
      return routedFetch(input, init);
    };
    globalThis.fetch = window.fetch;
  }
  seedResume(window, PROJECT_ID);
  const { container, handle } = await mountCanvasApp(window);
  await settle(1500);

  const nodeElement = () => container.querySelector(`[data-node-id="${NODE_ID}"]`);
  const generateButton = () =>
    nodeElement()?.querySelector('button[aria-label="生成图片"]') ??
    nodeElement()?.querySelector('button[aria-label="正在生成图片"]');
  check(
    '画布渲染出那个节点',
    Boolean(nodeElement()),
    container.innerHTML.slice(0, 200).replace(/\s+/g, ' '),
  );
  check(
    '画布启动时读过通道表（注册表数据源）',
    fetchCalls.some((call) => call === 'GET /api/aifisher/canvas/cloud-channels'),
    fetchCalls.filter((call) => call.includes('cloud-channels')).join(' | ') || '(none)',
  );
  // 关键：注册表把通道模型追加进了 vendor 目录，所以节点上的模型名能被认出来；
  // 认不出来时 composer 会退回 models[0]，模型按钮上显示的就会是内置模型名。
  // 注意 composer 只在节点被选中时渲染，这条断言要放在 selectNode() 之后。

  async function selectNode() {
    const element = nodeElement();
    if (!element) return false;
    const options = {
      bubbles: true,
      cancelable: true,
      clientX: 60,
      clientY: 60,
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
      element.dispatchEvent(new window.MouseEvent(type, options));
    }
    return (
      (await waitFor(async () => element.getAttribute('data-node-selected') === 'true', 8000)) === true
    );
  }
  check('点一下节点能选中', await selectNode(), String(nodeElement()?.getAttribute('data-node-selected')));

  const button = await waitFor(async () => generateButton(), 8000);
  check('选中后渲染出生图按钮', Boolean(button));
  check('生图按钮可点（通道模型的 imageModes 有效）', button?.disabled === false, String(button?.disabled));
  // 别名链路：注册表把带 label 的条目按别名追加进 vendor 目录 + 白名单放行 + 节点显示。
  // 注意这两个全局挂在 **Node 的 globalThis** 上：画布产物在 harness 里是 `import()` 进来的
  // Node ESM（浏览器全局是灌到 globalThis 的），所以 window.X 永远读不到它们。
  const registry = globalThis.__FISHERAI_CHANNEL_MODELS__;
  check(
    '注册表按别名建条目（画布目录里查得到这个名字）',
    Boolean(registry?.image?.some((entry) => entry?.name === IMAGE_MODEL_ALIAS)),
    JSON.stringify((registry?.image ?? []).map((entry) => entry?.name)).slice(0, 200),
  );
  const whitelist = globalThis.__FISHERAI_CHANNEL_MODEL_NAMES__;
  check(
    '画布下拉白名单里有别名（否则它一个选项都露出不来）',
    Boolean(whitelist) && typeof whitelist.has === 'function' && whitelist.has(IMAGE_MODEL_ALIAS),
    '(no whitelist)',
  );
  const gptEntry = registry?.image?.find((entry) => entry?.name === 'GPT Image 2.6 低价版');
  const gptParams = (gptEntry?.advancedParams ?? []).map((item) => item?.key);
  check(
    'GPT Image 2.6：画布条目带 1K/2K/4K 三档 + 画质/输出格式两个下拉',
    Boolean(gptEntry) &&
      JSON.stringify(gptEntry.resolutions) === '["1K","2K","4K"]' &&
      gptParams.join(',') === 'quality,output_format' &&
      (gptEntry.advancedParams ?? []).every((item) => item?.type === 'select'),
    `${JSON.stringify(gptEntry?.resolutions ?? null)} ${JSON.stringify(gptParams)}`,
  );
  check(
    'GPT Image 2.6：条目里没有「生成数量」（端点 n 固定 1，那个控件只会让人以为能一次出多张）',
    Boolean(gptEntry) && !gptParams.includes('generateCount') && gptEntry.cost?.['1K'] === 0.044,
    JSON.stringify({ params: gptParams, cost: gptEntry?.cost ?? null }),
  );
  check(
    'GPT Image 2.6：条目带「档位 → 输出面积」表（扩图按它挑不把原图缩掉的档）',
    gptEntry?.resolutionPixels?.['1K'] === 1572864 &&
      gptEntry?.resolutionPixels?.['2K'] === 6291456 &&
      gptEntry?.resolutionPixels?.['4K'] === 25165824,
    JSON.stringify(gptEntry?.resolutionPixels ?? null),
  );
  check(
    'GPT Image 2.6：图生图能接 16 张参考图（与官方上限一致）',
    Boolean(gptEntry) &&
      (gptEntry.imageModes ?? []).some(
        (mode) => mode?.value === 'image-to-image' && mode?.allowedInputs?.image === 16,
      ) &&
      gptEntry.maxInputs === 16,
    JSON.stringify({
      maxInputs: gptEntry?.maxInputs,
      modes: (gptEntry?.imageModes ?? []).map((mode) => [mode?.value, mode?.allowedInputs]),
    }),
  );
  const nbEntry = registry?.image?.find((entry) => entry?.name === 'Nano Banana 2.1 低价版');
  const nbParams = (nbEntry?.advancedParams ?? []).map((item) => item?.key);
  check(
    'Nano Banana：画布条目 1K/2K/4K、无画质/格式下拉、无「生成数量」、参考图 14 张、固定价',
    Boolean(nbEntry) &&
      JSON.stringify(nbEntry.resolutions) === '["1K","2K","4K"]' &&
      nbParams.length === 0 &&
      !nbParams.includes('generateCount') &&
      nbEntry.cost?.['1K'] === 0.06 &&
      nbEntry.maxInputs === 14 &&
      (nbEntry.imageModes ?? []).some(
        (mode) => mode?.value === 'image-to-image' && mode?.allowedInputs?.image === 14,
      ) &&
      String(nbEntry.description ?? '').includes('Nano Banana 2.1 低价版'),
    JSON.stringify({
      params: nbParams,
      cost: nbEntry?.cost ?? null,
      maxInputs: nbEntry?.maxInputs,
      description: nbEntry?.description ?? '',
    }).slice(0, 300),
  );
  const nbTwoEntry = registry?.image?.find((entry) => entry?.name === 'Nano Banana 2');
  check(
    'Nano Banana 2：画布条目多一档 0.5K（0.5K/1K/2K/4K）',
    JSON.stringify(nbTwoEntry?.resolutions ?? null) === '["0.5K","1K","2K","4K"]',
    JSON.stringify(nbTwoEntry?.resolutions ?? null),
  );
  const vosr2Entry = registry?.image?.find((entry) => entry?.name === 'VOSR2 4K 图片超分');
  const vosr2Modes = vosr2Entry?.imageModes ?? [];
  check(
    'VOSR2 4K 图片超分：画布条目只给 4K / 1 张源图 / 无生成数量 / 空提示词可生成',
    Boolean(vosr2Entry) &&
      JSON.stringify(vosr2Entry.resolutions) === '["4K"]' &&
      vosr2Entry.aspectRatios?.join(',') === 'auto' &&
      vosr2Entry.maxInputs === 1 &&
      (vosr2Entry.advancedParams ?? []).length === 0 &&
      vosr2Entry.promptOptional === true &&
      vosr2Entry.cost?.['4K'] === 0.1 &&
      vosr2Modes.some(
        (mode) => mode?.value === 'image-upscale' && mode?.allowedInputs?.image === 1,
      ) &&
      !String(vosr2Entry.supportedReferenceTypes ?? '').includes('text') &&
      /VOSR2|超分/.test(String(vosr2Entry.description ?? '')),
    JSON.stringify({
      resolutions: vosr2Entry?.resolutions ?? null,
      maxInputs: vosr2Entry?.maxInputs,
      params: (vosr2Entry?.advancedParams ?? []).map((item) => item?.key),
      modes: vosr2Modes.map((mode) => [mode?.value, mode?.allowedInputs]),
      description: vosr2Entry?.description ?? '',
    }).slice(0, 360),
  );
  check(
    'VOSR2 4K 图片超分：自动模式两档也在（vendor 只把 text/image-to-image 当自动，别一选就变不支持）',
    vosr2Modes.some(
      (mode) => mode?.value === 'image-to-image' && mode?.allowedInputs?.image === 1,
    ) && vosr2Modes.some((mode) => mode?.value === 'text-to-image'),
    JSON.stringify(vosr2Modes.map((mode) => [mode?.value, mode?.allowedInputs])),
  );
  const lowEntry = registry?.image?.find((entry) => entry?.name === 'GPT Image 2.5 低价版');  const lowParams = (lowEntry?.advancedParams ?? []).map((item) => item?.key);
  check(
    'GPT Image 2.5 低价版：画布条目没有画质/格式下拉（请求里也不发），价格换成 2.5 的三档',
    Boolean(lowEntry) &&
      lowParams.length === 0 &&
      lowEntry.cost?.['1K'] === 0.0446 &&
      lowEntry.cost?.['2K'] === 0.105 &&
      lowEntry.cost?.['4K'] === 0.158 &&
      String(lowEntry.description ?? '').includes('GPT Image 2.5 低价版'),
    `${JSON.stringify(lowParams)} ${JSON.stringify(lowEntry?.cost ?? null)} ${lowEntry?.description ?? ''}`,
  );
  const speechEntry = registry?.audio?.find((entry) => entry?.name === SPEECH_MODEL_NAME);
  const speechParams = (speechEntry?.advancedParams ?? []).map((item) => item?.key);
  const voiceParam = (speechEntry?.advancedParams ?? []).find((item) => item?.key === 'voice_id');
  check(
    '语音合成：画布条目只有「语音合成」一档 + 音色下拉（10 个音色，默认 male-qn-qingse）',
    Boolean(speechEntry) &&
      (speechEntry.audioModes ?? []).length === 1 &&
      speechEntry.audioModes?.[0]?.label === '语音合成' &&
      speechParams[0] === 'voice_id' &&
      voiceParam?.type === 'select' &&
      (voiceParam?.options ?? []).length === 10 &&
      voiceParam?.default === 'male-qn-qingse',
    JSON.stringify({
      modes: (speechEntry?.audioModes ?? []).map((mode) => mode?.label),
      params: speechParams,
      options: (voiceParam?.options ?? []).length,
      default: voiceParam?.default ?? null,
    }).slice(0, 240),
  );
  check(
    '语音合成：画布条目说清「提示词就是台词」（5–10000 字），不是风格描述',
    /台词/.test(String(speechEntry?.description ?? '')) &&
      /10000/.test(String(speechEntry?.description ?? '')),
    String(speechEntry?.description ?? ''),
  );
  // v1.111：Suno 音乐条目 —— 三档模式（音乐生成 / 自定义歌词 / 纯伴奏）+ 版本下拉，
  // 而且**没有「生成数量」**（一次任务固定 2 首，多提交一次就是多付一次钱）。
  const musicEntry = registry?.audio?.find((entry) => entry?.name === 'Suno 音乐生成');
  const musicParams = (musicEntry?.advancedParams ?? []).map((item) => item?.key);
  const versionParam = (musicEntry?.advancedParams ?? []).find((item) => item?.key === 'version');
  check(
    'Suno 音乐：画布条目三档模式（音乐生成 / 自定义歌词 / 纯伴奏）',
    Boolean(musicEntry) &&
      (musicEntry.audioModes ?? []).map((mode) => mode?.value).join(',') ===
        'music-generation,lyrics-to-music,instrumental',
    JSON.stringify((musicEntry?.audioModes ?? []).map((mode) => mode?.label)),
  );
  check(
    'Suno 音乐：版本下拉只给 v6 / v6-wild / v6-mini（默认 v6），且没有「生成数量」',
    versionParam?.type === 'select' &&
      versionParam?.default === 'v6' &&
      (versionParam?.options ?? []).map((item) => item?.value).join(',') ===
        'v6,v6-wild,v6-mini' &&
      !musicParams.includes('generateCount'),
    JSON.stringify({ params: musicParams, options: versionParam?.options ?? null }).slice(0, 240),
  );

  await channelsApi('POST', '', { action: 'delete', id: musicEntryChannelId });
  const modelShown = await waitFor(
    async () => ((nodeElement()?.textContent ?? '').includes(IMAGE_MODEL_ALIAS) ? true : null),
    8000,
  );
  check(
    '节点上显示的就是别名（注册表生效，没退回默认模型）',
    modelShown === true,
    (nodeElement()?.textContent ?? '').slice(0, 160),
  );
  check(
    '节点上存的也是别名（host 靠它反查通道）',
    (await savedNode(host))?.imageModel === IMAGE_MODEL_ALIAS,
    String((await savedNode(host))?.imageModel),
  );

  const beforeCanvas = received.length;
  button?.click();
  const call = await waitFor(
    async () => received.slice(beforeCanvas).find((item) => item.url === '/v1/images/generations') ?? null,
    12000,
  );
  check(
    '点生图 → 请求真的打到了自配通道的端点',
    Boolean(call),
    JSON.stringify(received.slice(beforeCanvas).map((item) => item.url)),
  );
  check(
    '画布发的是 host 的 /generate-image',
    fetchCalls.some((item) => item === 'POST /api/aifisher/canvas/generate-image'),
    fetchCalls.filter((item) => item.includes('generate-image')).join(' | ') || '(none)',
  );
  check('通道端点收到的是纯模型 ID', call?.body?.model === IMAGE_MODEL_ID, String(call?.body?.model));
  check('通道端点收到 size=1024x1024', call?.body?.size === '1024x1024', String(call?.body?.size));

  const done = await waitFor(async () => {
    const node = await savedNode(host);
    return node?.status === 'success' ? node : null;
  }, 25000);
  check('节点最终 success', done?.status === 'success', String((await savedNode(host))?.status));
  check(
    '结果 URL 指向本站素材库',
    String(done?.resultUrl).startsWith('/api/aifisher/canvas/media/'),
    String(done?.resultUrl).slice(0, 80),
  );

  const diag = (await host.hostApi('GET', '/diagnostics?limit=200')).json();
  const errors = (diag.entries ?? []).filter((entry) => entry.level === 'error');
  check(
    '画布这一段无运行时错误',
    errors.length === 0,
    errors.map((entry) => entry.message).join(' | ') || '(none)',
  );

  // ---- v1.31 ①：403 额度不足时，节点上要显示 host 说清楚的那句 ----
  //
  // 上游 canvasGeneration 原来只要看到消息里有 `403` 就把整句换成
  // 「权限被拒绝。请检查 API Key 配置。」—— 余额不足被说成密钥配错，用户只会去翻 Key。
  // 这里把**同一个节点**再点一次生成（假端点改回 403），验节点上落的是原话。
  quotaGate = true;
  const generateAgain =
    nodeElement()?.querySelector('button[aria-label="生成图片"]') ?? button;
  generateAgain?.click();
  const failedNode = await waitFor(async () => {
    const node = await savedNode(host);
    return node?.status === 'error' ? node : null;
  }, 25000);
  const failureText = String(failedNode?.errorMessage ?? '');
  check(
    '403 额度不足时节点落到 error',
    failedNode?.status === 'error',
    String((await savedNode(host))?.status),
  );
  check(
    '失败诊断码仍是 CLOUD_UPSTREAM_ERROR',
    failedNode?.generationDiagnosticCode === 'CLOUD_UPSTREAM_ERROR',
    String(failedNode?.generationDiagnosticCode),
  );
  check(
    '节点上显示的是上游原话「额度不足」（没被改写成「请检查 API Key」）',
    /额度不足/.test(failureText) && !/请检查 API Key/.test(failureText),
    failureText.slice(0, 240),
  );
  check(
    '节点上带得出 HTTP 403（用户能看出是端点拒绝）',
    /HTTP 403/.test(failureText),
    failureText.slice(0, 240),
  );
  quotaGate = false;

  // ---- v1.31 ②：新建节点的默认模型跟着通道走 ----
  //
  // 用户原话「新建节点的时候默认模型不是我配置好的」。根因有两截：
  //   · createCanvasNode 已经按 runtime.imageModels[0] 填好了模型，
  //     但 createFresh 里的 applyFreshCanvasNodeDefaults 又无条件覆盖成 GPT Image 2 · API
  //     （vendor 补丁 3.8i 改成「给了就尊重」）；
  //   · 通道模型原来追加在目录**末尾**，imageModels[0] 还是内置模型
  //     （CloudChannelModels 改成装在最前面）。
  // 两条缺一，新节点默认模型都不会是用户在设置里勾的那个。
  window.dispatchEvent(
    new window.CustomEvent('fisherai:add-canvas-node', {
      detail: { type: 'Image', point: { x: 760, y: 160 } },
    }),
  );
  const freshNode = await waitFor(async () => {
    const doc = await savedDocument(host);
    return (doc?.nodes ?? []).find((node) => node.id !== NODE_ID && node.type === 'Image') ?? null;
  }, 20000);
  check(
    '新建 Image 节点默认模型 = 通道里的模型（不再是上游内置 GPT Image 2 · API）',
    freshNode?.imageModel === IMAGE_MODEL_ALIAS,
    String(freshNode?.imageModel),
  );
  check(
    '新建节点的 model 字段与 imageModel 一致（不再一个内置一个通道）',
    freshNode?.model === IMAGE_MODEL_ALIAS,
    String(freshNode?.model),
  );

  // ---- v1.101：图层拆分的「转成 PSD」出口 ----
  //
  // 用户原话（2026-11-21）：「还有这样拆分出来的图堆叠的形式不好看，就做成一个psd节点，接入调色节点」
  // + 「psd节点可以下载导入ps里」。所以这里验三件事：
  //   ① 节点上出现「N 层」徽标与「转成 PSD」「下载 PSD」两个按钮，且**不再画那一叠卡片**；
  //   ② 点「转成 PSD」把各层按位置合成一张扁平图、写回**同一个节点**（不新建节点）；
  //   ③ layerStack 保留在节点上（调色合成器靠它一层一个口按原位叠）。
  const layerBridge = window.__FISHERAI_CANVAS_LAYERS__;
  check(
    '画布装了图层文档桥（__FISHERAI_CANVAS_LAYERS__.toPsd）',
    typeof layerBridge?.toPsd === 'function',
  );
  const layerNodeElement = () => container.querySelector(`[data-node-id="${LAYER_SRC_NODE.id}"]`);
  const psdButton = layerNodeElement()?.querySelector('[data-fisherai-image-psd]');
  check(
    '图层文档节点的头部出现「转成 PSD」按钮',
    Boolean(psdButton),
    layerNodeElement()?.outerHTML?.slice(0, 200) ?? '(节点没渲染出来)',
  );
  check(
    '转成 PSD 按钮上写着层数（3 层）',
    /3 层/.test(String(psdButton?.textContent ?? '')),
    String(psdButton?.textContent ?? ''),
  );
  check(
    '节点上有「N 层」徽标（data-fisherai-image-layers=3）',
    layerNodeElement()?.querySelector('[data-fisherai-image-layers="3"]') != null,
    String(layerNodeElement()?.querySelector('[data-fisherai-image-layers]')?.outerHTML ?? ''),
  );
  check(
    '节点上有「下载 PSD」按钮（用户：psd节点可以下载导入ps里）',
    layerNodeElement()?.querySelector('[data-fisherai-image-psd-download]') != null,
  );
  // jsdom 没有 2D 画布：把扁平合成桥换成桩，验「点按钮 → 写回同一节点」这条链路本身
  const flatUrl = `/api/aifisher/canvas/media/${PROJECT_ID}/images/psd-flat.png`;
  window.__FISHERAI_LAYER_STACK__ = {
    flatten: async () => ({ ok: true, url: flatUrl }),
    downloadPsd: async () => ({ ok: true, bytes: 4242 }),
  };
  const nodeCountBefore = ((await savedDocument(host))?.nodes ?? []).length;
  psdButton?.click();
  const psdDoc = await waitFor(async () => {
    const doc = await savedDocument(host);
    const node = (doc?.nodes ?? []).find((item) => item.id === LAYER_SRC_NODE.id);
    return node && node.resultUrl === flatUrl ? doc : null;
  }, 20000);
  const psdNode = (psdDoc?.nodes ?? []).find((item) => item.id === LAYER_SRC_NODE.id);
  check(
    '转成 PSD：扁平合成图写回同一个节点（resultUrl = 合成图）',
    psdNode?.resultUrl === flatUrl,
    `${psdNode?.resultUrl ?? '(none)'}`,
  );
  check(
    '转成 PSD：只剩一张结果（不再是一叠 11 张）',
    Array.isArray(psdNode?.resultUrls) &&
      psdNode.resultUrls.length === 1 &&
      psdNode.resultUrls[0] === flatUrl,
    JSON.stringify(psdNode?.resultUrls ?? null),
  );
  check(
    '转成 PSD：layerStack 仍留在节点上（合成器还要按层递进去）',
    (psdNode?.layerStack?.layers ?? []).length === 3 &&
      psdNode?.layerStack?.width === 1000 &&
      psdNode?.layerStack?.height === 500,
    JSON.stringify(psdNode?.layerStack ?? null).slice(0, 200),
  );
  check(
    '转成 PSD：画布上没有多出节点（没有调色节点、没有 11 张拆开的图）',
    (psdDoc?.nodes ?? []).length === nodeCountBefore,
    `before=${nodeCountBefore} after=${(psdDoc?.nodes ?? []).length}`,
  );
  const rejected = await layerBridge?.toPsd?.({ sourceId: NODE_ID });
  check(
    '没有图层几何的节点调用 toPsd 会被拒绝（并说清原因）',
    rejected?.ok === false,
    JSON.stringify(rejected ?? null),
  );

  try {
    handle.dispose();
  } catch {
    /* 卸载失败在渲染测试里单独断言 */
  }
}

/** 存盘的项目文档。 */
async function savedDocument(target) {
  const result = await target.hostApi('GET', `/workflows/${PROJECT_ID}`);
  if (result.status !== 200) return undefined;
  try {
    return JSON.parse(result.text);
  } catch {
    return undefined;
  }
}

/** 存盘的节点（画布把状态写回本地后端）。 */
async function savedNode(target) {
  const doc = await savedDocument(target);
  return (doc?.nodes ?? []).find((node) => node.id === NODE_ID);
}

async function waitFor(probe, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await probe();
    if (last) return last;
    await settle(200);
  }
  return last;
}

// ---------------------------------------------------------------- 视频超分（Topaz-Upscale，v1.100）

/**
 * 用户 2026-11-21：「现在想要做视频超分节点，接入模型 Topaz-Upscale-LowPirce」。
 *
 * 这家超分模型的请求形状与 H3 那批**完全不同**：只收 `metadata.video_url`（恰好 1 条）、
 * `metadata.resolution`（720p / 1080p / 2K / 4K，后两档是大写 K）与 `metadata.quality`
 * （Ultra/Max/High/Medium/Low）。照 H3 的 prompt/seconds/images 发过去端点不报错，
 * 只当没收到视频、最后回一句「没有结果」—— 所以这里把请求体逐字段钉住。
 */
console.log('\n=== 视频超分（Topaz-Upscale-LowPirce） ===');
{
  const hostMod = await import(pathToFileURL(join(process.cwd(), 'lib/index.js')).href);
  const upscaleProfile = hostMod.zzaiVideoProfile('Topaz-Upscale-LowPirce');
  check(
    '超分模型有参数表：只收 1 段视频 + 5 档质量',
    upscaleProfile?.upscaler === true &&
      upscaleProfile?.maxVideos === 1 &&
      upscaleProfile?.maxImages === 0 &&
      upscaleProfile?.qualities?.length === 5,
    JSON.stringify(upscaleProfile),
  );
  check(
    '旧别名 RH-Upscale 也认（站点内部会重定向到新 ID）',
    hostMod.isVideoUpscaler('RH-Upscale') && hostMod.isVideoUpscaler('Topaz-Upscale-LowPirce'),
  );
  check(
    '档位按官方写法归一：2k → 2K、4k → 4K、720p/1080p 保持小写',
    hostMod.upscaleTargetResolution('2k') === '2K' &&
      hostMod.upscaleTargetResolution('4k') === '4K' &&
      hostMod.upscaleTargetResolution('720p') === '720p' &&
      hostMod.upscaleTargetResolution('1080p') === '1080p',
    JSON.stringify([
      hostMod.upscaleTargetResolution('2k'),
      hostMod.upscaleTargetResolution('4k'),
    ]),
  );
  check(
    '质量词大小写按官方：ultra → Ultra、缺省 → Max',
    hostMod.upscaleQuality('ultra') === 'Ultra' && hostMod.upscaleQuality('') === 'Max',
    JSON.stringify([hostMod.upscaleQuality('ultra'), hostMod.upscaleQuality('')]),
  );

  const upscaleChannel = {
    id: 'zzai-upscale',
    label: 'ZZAI 真真AI',
    baseUrl: 'https://api.seedance.nz/v1',
    apiKey: 'sk-upscale-test',
    paths: {},
    dialect: 'zhenzhen',
    timeoutMs: 900000,
    models: [],
  };
  const upscalePlan = hostMod.buildChannelRequest({
    channel: upscaleChannel,
    model: { id: 'Topaz-Upscale-LowPirce', kind: 'video' },
    kind: 'video',
    // 画布视频节点会顺手带 duration/prompt，超分必须**丢掉**它们
    body: { prompt: '不该出现在请求体里', duration: 4, resolution: '2k', quality: 'Ultra' },
    videos: ['https://cdn.example.com/source.mp4'],
  });
  check(
    '超分：路径仍是 /v1/video/generations（baseUrl 带 /v1 不叠层）',
    upscalePlan.url === 'https://api.seedance.nz/v1/video/generations',
    upscalePlan.url,
  );
  check(
    '超分：请求体只有 model + metadata（没有 prompt / seconds / images）',
    upscalePlan.payload.model === 'Topaz-Upscale-LowPirce' &&
      !('prompt' in upscalePlan.payload) &&
      !('seconds' in upscalePlan.payload) &&
      !('images' in upscalePlan.payload),
    JSON.stringify(upscalePlan.payload),
  );
  check(
    '超分：video_url 是数组且恰好 1 条源视频',
    Array.isArray(upscalePlan.payload.metadata?.video_url) &&
      upscalePlan.payload.metadata.video_url.length === 1 &&
      upscalePlan.payload.metadata.video_url[0] === 'https://cdn.example.com/source.mp4',
    JSON.stringify(upscalePlan.payload.metadata),
  );
  check(
    '超分：档位 2K + 质量 Ultra 原样进 metadata',
    upscalePlan.payload.metadata?.resolution === '2K' &&
      upscalePlan.payload.metadata?.quality === 'Ultra',
    JSON.stringify(upscalePlan.payload.metadata),
  );

  // baseUrl 不带 /v1 时由 host 自己补（官方文档让人填裸域名）
  const barePlan = hostMod.buildChannelRequest({
    channel: { ...upscaleChannel, baseUrl: 'https://api.seedance.nz' },
    model: { id: 'Topaz-Upscale-LowPirce', kind: 'video' },
    kind: 'video',
    body: { resolution: '1080p' },
    videos: ['https://cdn.example.com/source.mp4'],
  });
  check(
    '超分：baseUrl 不带 /v1 时补成 /v1/video/generations',
    barePlan.url === 'https://api.seedance.nz/v1/video/generations',
    barePlan.url,
  );

  let missingSource = null;
  try {
    hostMod.buildChannelRequest({
      channel: upscaleChannel,
      model: { id: 'Topaz-Upscale-LowPirce', kind: 'video' },
      kind: 'video',
      body: { resolution: '1080p' },
      videos: [],
    });
  } catch (error) {
    missingSource = error;
  }
  check(
    '超分：没有源视频时明确报 CHANNEL_SOURCE_VIDEO_REQUIRED（422）',
    missingSource?.code === 'CHANNEL_SOURCE_VIDEO_REQUIRED' && missingSource?.status === 422,
    missingSource ? `${missingSource.code}/${missingSource.status}` : '没抛错',
  );

  // 别把 H3 那批带偏：它们仍要 prompt + seconds
  const h3Plan = hostMod.buildChannelRequest({
    channel: upscaleChannel,
    model: { id: 'minimax-h3-comfyui-max', kind: 'video' },
    kind: 'video',
    body: { prompt: '一只猫', duration: 5, resolution: '480p' },
    videos: [],
  });
  check(
    '普通 H3 模型仍然带 prompt / seconds（没被超分分支带偏）',
    h3Plan.payload.prompt === '一只猫' &&
      h3Plan.payload.seconds === '5' &&
      h3Plan.payload.metadata?.resolution === '480p',
    JSON.stringify(h3Plan.payload),
  );
  const h3TwoKPlan = hostMod.buildChannelRequest({
    channel: upscaleChannel,
    model: { id: 'minimax-h3-comfyui-max', kind: 'video' },
    kind: 'video',
    body: { prompt: '一只猫', duration: 5, resolution: '2k' },
  });
  check(
    '普通 H3 通用档 2k：closestVideoResolution 原样命中（小写词表），不折回 480p',
    h3TwoKPlan.payload.metadata?.resolution === '2k',
    JSON.stringify(h3TwoKPlan.payload.metadata ?? null),
  );
  const h3RaisedPlans = [
    ['minimax-h3-comfyui-max-10020', '1080p'],
    ['minimax-h3-comfyui-max-10021', '2k'],
    ['minimax-h3-comfyui-digital-human', '1536p'],
  ].map(([id, resolution]) => ({
    id,
    resolution,
    plan: hostMod.buildChannelRequest({
      channel: upscaleChannel,
      model: { id, kind: 'video' },
      kind: 'video',
      body: { prompt: '一只猫', duration: 5, resolution },
    }),
  }));
  check(
    'H3 多个模型新增的更高档位都原样发：WF漫剧 1080p / JY特调 2k / 数字人 1536p',
    h3RaisedPlans.every((item) => item.plan.payload.metadata?.resolution === item.resolution),
    JSON.stringify(h3RaisedPlans.map((item) => [item.id, item.plan.payload.metadata?.resolution])),
  );

  // ---- H3 提示词规整（v1.113，2026-12-01）------------------------------------
  //
  // 起因：用户报「H3 通用生成的视频和参考没关系」。查下来参考图**确实上传并随请求发了**，
  // 病根是 ZZAI 的 H3 ComfyUI 系列**没有首帧参数**——`images` 只是一组参考图，
  // 提示词里得用 `<Picture n>` 点名（官方 llms.txt：「提示词用 <Picture n> 指第 n 张参考图」）。
  // 而画布上打 `@图1` 插的是 mention 节点，落盘成 `{image1}`，云端这条链没人换它。
  // 所以 host 在提交前做两件事：①私有写法统一成 `<Picture n>`；②选了首帧就在开头点名。
  const h3ImageA = 'https://cdn.example.com/ref-a.png';
  const h3ImageB = 'https://cdn.example.com/ref-b.png';
  const h3Payload = (overrides = {}, images = [h3ImageA]) =>
    hostMod.buildChannelRequest({
      channel: upscaleChannel,
      model: { id: 'minimax-h3-comfyui-max', kind: 'video' },
      kind: 'video',
      body: { prompt: '山谷晨雾，镜头缓慢推进', duration: 5, resolution: '480p', ...overrides },
      images,
    }).payload;

  const plainFrame = h3Payload({ videoMode: 'first-frame' });
  check(
    'H3：选首帧时在提示词头补 <Picture 1>（上游没有首帧参数，只能靠点名称呼）',
    plainFrame.prompt ===
      '<Picture 1> 为视频首帧与唯一参考画面：山谷晨雾，镜头缓慢推进' &&
      plainFrame.images?.length === 1,
    JSON.stringify(plainFrame.prompt),
  );
  const mentioned = h3Payload({
    videoMode: 'first-frame',
    prompt: '{image1}为唯一参考画面：山谷晨雾',
  });
  check(
    'H3：画布的 @图1（落盘是 {image1}）换成 <Picture 1>，且不重复补首帧那句',
    mentioned.prompt === '<Picture 1>为唯一参考画面：山谷晨雾',
    JSON.stringify(mentioned.prompt),
  );
  const lastFrame = h3Payload(
    { videoMode: 'i2v-first-last-frame', prompt: '沿着山脊缓慢平移' },
    [h3ImageA, h3ImageB],
  );
  check(
    'H3：首尾帧模式点名两张（<Picture 1> 首帧、<Picture 2> 尾帧）',
    lastFrame.prompt ===
      '<Picture 1> 为视频首帧、<Picture 2> 为视频尾帧：沿着山脊缓慢平移' &&
      lastFrame.images?.length === 2,
    JSON.stringify(lastFrame.prompt),
  );
  const outOfRange = h3Payload({ videoMode: 'first-frame', prompt: '角色转身 {image3}' });
  check(
    'H3：mention 编号超过实际张数时夹到最后一档（越界是提交即拒；已有 <Picture n> 就不再补首帧句）',
    outOfRange.prompt === '角色转身 <Picture 1>',
    JSON.stringify(outOfRange.prompt),
  );
  const plainT2V = h3Payload({ videoMode: 'text-to-video', prompt: '山谷晨雾' }, []);
  check(
    'H3：文生视频且没连图时不改提示词',
    plainT2V.prompt === '山谷晨雾' && !('images' in plainT2V),
    JSON.stringify(plainT2V.prompt),
  );
  const otherModel = hostMod.buildChannelRequest({
    channel: upscaleChannel,
    model: { id: 'some-other-t2v', kind: 'video' },
    kind: 'video',
    body: { prompt: '山谷晨雾 {image1}', duration: 5, videoMode: 'first-frame' },
    images: [h3ImageA],
  }).payload;
  check(
    'H3：认不出来的模型（别家 t2v/i2v）不动它的提示词',
    otherModel.prompt === '山谷晨雾 {image1}',
    JSON.stringify(otherModel.prompt),
  );

  // vendor 补丁必须真在源码里（否则上面的行为断言会以别的方式悄悄绿掉）
  const composerSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/nodes/canvasVideoComposer.tsx'),
    'utf8',
  );
  check(
    'vendor 补丁 3.12：超分模型不要求提示词（promptOptional）',
    composerSource.includes('const promptOptional') &&
      composerSource.includes('const hasInput = promptOptional ||'),
    composerSource.includes('promptOptional') ? 'ok' : '补丁缺失',
  );
  const createSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/nodes/canvasNodeOperations.ts'),
    'utf8',
  );
  check(
    'vendor 补丁 3.12：「视频超分」预设落成普通 Video 节点',
    createSource.includes("type === 'Video Upscale'") &&
      createSource.includes("upscaleRequested ? 'video-edit'") &&
      createSource.includes("upscaleRequested ? '1080p'"),
    createSource.includes('upscaleRequested') ? 'ok' : '补丁缺失',
  );
}

// ---------------------------------------------------------------- 图层拆分（v1.101）

/**
 * 用户 2026-11-21：「帮我接这个模型 dola-seedream-5.0-flash-layer-decomposition，我要测试图层拆分功能。
 * 并接入调色节点测试。」定价页：
 * https://www.zzai.app/pricing?sort=hottest&kind=image&capability=layer-decomposition
 *
 * 请求/收尾形状已经在上面那段真跑过一次（假端点按实测形状回），这一段钉**纯函数与源码**：
 * 模型识别（6 条同后缀的都认）、档位折算、请求体逐字段、以及 vendor 补丁真的在源码里。
 */
console.log('\n=== 图层拆分（纯函数 + vendor 补丁） ===');
{
  const hostMod = await import(pathToFileURL(join(process.cwd(), 'lib/index.js')).href);
  const layerIds = [
    'dola-seedream-5.0-flash-layer-decomposition',
    'seedream-v5-flash-layer-decomposition',
    'dola-seedream-5.0-pro-layer-decomposition',
    'seedream-v5-pro-layer-decomposition',
    'dola-seedream-5.5-layer-decomposition',
    'seedream-v5.5-layer-decomposition',
  ];
  check(
    '图层拆分：一族 6 条（pro / flash / 5.5 × 国内站与海外站别名）全都认',
    layerIds.every((id) => hostMod.isLayerDecompositionModel(id)),
    JSON.stringify(layerIds.filter((id) => !hostMod.isLayerDecompositionModel(id))),
  );
  check(
    '图层拆分：不误伤 t2i/i2i 与别的模型',
    !hostMod.isLayerDecompositionModel('dola-seedream-5.0-flash-i2i') &&
      !hostMod.isLayerDecompositionModel('seedream-v5-flash-t2i') &&
      !hostMod.isLayerDecompositionModel('minimax-h3-comfyui-max') &&
      !hostMod.isLayerDecompositionModel(''),
  );
  check(
    '图层拆分：档位折算 auto/1k/1.5k/2k（4K、视频档一律夹到能跑的档）',
    hostMod.zzaiLayerResolution({ resolution: '自动' }) === 'auto' &&
      hostMod.zzaiLayerResolution({ resolution: '1K' }) === '1k' &&
      hostMod.zzaiLayerResolution({ resolution: '1.5K' }) === '1.5k' &&
      hostMod.zzaiLayerResolution({ resolution: '2K' }) === '2k' &&
      hostMod.zzaiLayerResolution({ resolution: '4K' }) === '2k' &&
      hostMod.zzaiLayerResolution({ resolution: '1080p' }) === '2k' &&
      hostMod.zzaiLayerResolution({}) === 'auto',
    JSON.stringify(
      ['自动', '1K', '1.5K', '2K', '4K', '1080p', ''].map((value) => [
        value,
        hostMod.zzaiLayerResolution({ resolution: value }),
      ]),
    ),
  );

  const layerChannel = {
    id: 'zzai-layer',
    label: 'ZZAI 图层',
    baseUrl: 'https://api.seedance.nz/v1',
    apiKey: 'sk-layer-test',
    paths: {},
    dialect: 'zhenzhen',
    timeoutMs: 900000,
    models: [],
  };
  const layerPlan = hostMod.buildChannelRequest({
    channel: layerChannel,
    model: { id: 'dola-seedream-5.0-flash-layer-decomposition', kind: 'image' },
    kind: 'image',
    // 画布节点会顺手带这些；图层拆分必须只发 model + images(1) + metadata
    body: { prompt: '', resolution: '自动', aspectRatio: '21:9', generateCount: 4, web_search: true },
    images: ['https://cdn.example.com/a.png', 'https://cdn.example.com/b.png'],
  });
  check(
    '图层拆分：路径是 /v1/image/generations（singular，baseUrl 带 /v1 不叠层）',
    layerPlan.url === 'https://api.seedance.nz/v1/image/generations',
    layerPlan.url,
  );
  check(
    '图层拆分：多给了参考图也只发第一张（端点只收恰好 1 张）',
    Array.isArray(layerPlan.payload.images) &&
      layerPlan.payload.images.length === 1 &&
      layerPlan.payload.images[0] === 'https://cdn.example.com/a.png',
    JSON.stringify(layerPlan.payload.images ?? null),
  );
  check(
    '图层拆分：空提示词就不发 prompt 字段（上游按「自动识别主要元素」跑）',
    !('prompt' in layerPlan.payload),
    JSON.stringify(layerPlan.payload),
  );
  check(
    '图层拆分：metadata 只有 resolution + output_format，不带 ratio / 宽高像素',
    JSON.stringify(layerPlan.payload.metadata) === '{"resolution":"auto","output_format":"png"}',
    JSON.stringify(layerPlan.payload.metadata),
  );
  const withPrompt = hostMod.buildChannelRequest({
    channel: layerChannel,
    model: { id: 'dola-seedream-5.0-flash-layer-decomposition', kind: 'image' },
    kind: 'image',
    body: { prompt: '把人物和背景拆开，文字单独一层', resolution: '2K' },
    images: ['https://cdn.example.com/a.png'],
  });
  check(
    '图层拆分：给了提示词就带上（档位 2K → 2k）',
    withPrompt.payload.prompt === '把人物和背景拆开，文字单独一层' &&
      withPrompt.payload.metadata.resolution === '2k',
    JSON.stringify(withPrompt.payload).slice(0, 200),
  );
  // v1.104：同族的 Pro 与 Flash **请求形状完全一致**（2026-11-21 用户「再接一个
  // dola-seedream-5.0-pro-layer-decomposition」）—— 接新模型不再改代码，这里钉住「换 pro 后照旧」。
  const proPlan = hostMod.buildChannelRequest({
    channel: layerChannel,
    model: { id: 'dola-seedream-5.0-pro-layer-decomposition', kind: 'image' },
    kind: 'image',
    body: { prompt: '', resolution: '自动', generateCount: 2 },
    images: ['https://cdn.example.com/a.png'],
  });
  check(
    '图层拆分 Pro：与 Flash 同一套请求体（model / 恰好 1 张图 / metadata 两字段）',
    proPlan.url === 'https://api.seedance.nz/v1/image/generations' &&
      proPlan.payload.model === 'dola-seedream-5.0-pro-layer-decomposition' &&
      proPlan.payload.images?.length === 1 &&
      !('prompt' in proPlan.payload) &&
      JSON.stringify(proPlan.payload.metadata) === '{"resolution":"auto","output_format":"png"}',
    JSON.stringify(proPlan.payload).slice(0, 240),
  );
  const proProfile = hostMod.zzaiImageProfile('dola-seedream-5.0-pro-layer-decomposition');
  check(
    '图层拆分 Pro：通道表带同一份 imageProfile（四档 + 只吃一张图的语义）',
    proProfile?.layerDecomposition === true &&
      JSON.stringify(proProfile?.resolutions) === '["自动","1K","1.5K","2K"]',
    JSON.stringify(proProfile ?? null),
  );

  // 收尾只认 image_urls，并按文件名去重（真机回执里底图会在 result_url / image_url 各出现一次、
  // 域名不同但指向同一份对象；不按文件名去重就会多一张底图、后面每一格都错位）
  const layerUrls = hostMod.layerResultUrls({
    data: {
      result_url: 'https://cdn-a.example.com/base.png',
      data: {
        content: {
          image_url: 'https://cdn-b.example.com/base.png',
          image_urls: [
            'https://cdn-a.example.com/base.png',
            'https://cdn-b.example.com/base.png?sign=2',
            'https://cdn-a.example.com/layer-1.png',
            'https://cdn-a.example.com/layer-2.png',
          ],
        },
      },
    },
  });
  check(
    '图层拆分：收尾按 image_urls 顺序 + 文件名去重（底图只留一张，图层顺序不错位）',
    layerUrls.length === 3 &&
      layerUrls[0].includes('base.png') &&
      layerUrls[1].includes('layer-1.png') &&
      layerUrls[2].includes('layer-2.png'),
    JSON.stringify(layerUrls),
  );
  check(
    '图层拆分：没有 image_urls 时回空数组（调用方退回通用收集）',
    hostMod.layerResultUrls({ data: { result_url: 'https://cdn-a.example.com/base.png' } }).length === 0,
    JSON.stringify(hostMod.layerResultUrls({ data: { result_url: 'x' } })),
  );

  const noReference = [];  try {
    hostMod.buildChannelRequest({
      channel: layerChannel,
      model: { id: 'dola-seedream-5.0-flash-layer-decomposition', kind: 'image' },
      kind: 'image',
      body: { resolution: '自动' },
      images: [],
    });
  } catch (error) {
    noReference.push(error?.code, error?.status);
  }
  check(
    '图层拆分：没有输入图时抛 CHANNEL_LAYER_INPUT_REQUIRED（422）',
    noReference[0] === 'CHANNEL_LAYER_INPUT_REQUIRED' && noReference[1] === 422,
    JSON.stringify(noReference),
  );

  // 别把普通图像分支带偏：同通道的 t2i/i2i 仍要 prompt + images + ratio
  const normalImage = hostMod.buildChannelRequest({
    channel: layerChannel,
    model: { id: 'dola-seedream-5.0-flash-i2i', kind: 'image' },
    kind: 'image',
    body: { prompt: '改成雨夜', resolution: '1K', aspectRatio: '16:9' },
    images: ['https://cdn.example.com/a.png'],
  });
  check(
    '普通图像（i2i）仍走原分支（prompt + images + metadata.ratio）',
    normalImage.payload.prompt === '改成雨夜' &&
      normalImage.payload.images?.length === 1 &&
      normalImage.payload.metadata?.ratio === '16:9' &&
      normalImage.payload.metadata?.resolution === '1k',
    JSON.stringify(normalImage.payload).slice(0, 240),
  );

  // vendor 补丁必须真在源码里（否则「转成 PSD / 下载 PSD」与图层几何链会在真机上悄悄没有）
  const previewSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/media/canvasImagePreview.tsx'),
    'utf8',
  );
  check(
    'vendor 补丁 3.13：图片节点头部有「转成 PSD」/「下载 PSD」按钮 + 层数徽标',
    previewSource.includes('data-fisherai-image-psd') &&
      previewSource.includes('data-fisherai-image-psd-download') &&
      previewSource.includes('data-fisherai-image-layers') &&
      previewSource.includes('__FISHERAI_CANVAS_LAYERS__') &&
      previewSource.includes('__FISHERAI_LAYER_STACK__'),
    previewSource.includes('data-fisherai-image-psd') ? 'ok' : '补丁缺失',
  );
  check(
    'vendor 补丁 3.13：图层文档不再画「一叠卡片」',
    previewSource.includes('!hasLayers &&'),
    previewSource.includes('!hasLayers &&') ? 'ok' : '补丁缺失',
  );
  const appSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/canvas/canvasApplication.tsx'),
    'utf8',
  );
  check(
    'vendor 补丁 3.13：toPsd 把扁平合成图写回同一节点（不新建节点）',
    appSource.includes('async toPsd(') &&
      appSource.includes('resultUrls: [flattened.url]') &&
      !appSource.includes("createAgentNode('Color Grade'"),
    appSource.includes('async toPsd(') ? 'ok' : '补丁缺失',
  );
  const generationClientSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/generation/generationClient.ts'),
    'utf8',
  );
  check(
    'vendor 补丁 3.13b：回执里的 layerStack 按 nodeId 暂存',
    generationClientSource.includes('__FISHERAI_LAYER_RESULTS__'),
    generationClientSource.includes('__FISHERAI_LAYER_RESULTS__') ? 'ok' : '补丁缺失',
  );
  const generationSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/generation/canvasGeneration.ts'),
    'utf8',
  );
  check(
    'vendor 补丁 3.13b：canvasGeneration 把 layerStack 写进节点 patch',
    generationSource.includes('__FISHERAI_LAYER_RESULTS__') &&
      generationSource.includes('...(layerStack ? { layerStack } : {})'),
    generationSource.includes('...(layerStack ? { layerStack } : {})') ? 'ok' : '补丁缺失',
  );
  const nodesSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/nodes/canvasImageNodes.tsx'),
    'utf8',
  );
  check(
    'vendor 补丁 3.13b：调色节点把 layerStack 递给合成器',
    nodesSource.includes('layerStack: (node as unknown as { layerStack?: unknown }).layerStack'),
    nodesSource.includes('layerStack') ? 'ok' : '补丁缺失',
  );
  const imageComposerSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/nodes/canvasImageComposer.tsx'),
    'utf8',
  );
  check(
    'vendor 补丁 3.13：图片 composer 认 promptOptional（空提示词可生成）',
    // 行尾不写死 LF：这个工作副本是 Windows 拷贝（CRLF），而仓库里 `* text=auto` 是 LF ——
    // 按字面量比 `\n` 会在 CRLF 的机器上假红（2026-11-24 升级 v1.108 后实测撞到）。
    imageComposerSource.includes('const promptOptional') &&
      /const hasInput =\r?\n\s+promptOptional \|\|/.test(imageComposerSource),
    imageComposerSource.includes('const promptOptional') ? 'ok' : '补丁缺失',
  );
}

// ---------------------------------------------------------------- 产物断言

console.log('\n=== GPT Image 2.6 低价版（纯函数） ===');
{
  const hostMod = await import(pathToFileURL(join(process.cwd(), 'lib/index.js')).href);
  check(
    'GPT Image「g」系：认 2.5 三档（lowprice/sunburst/flare）与 2.6 低价版，大小写/首尾空格都收，不误伤同通道别的模型',
    hostMod.isZzaiGptImageModel('zhenzhen-image-g-v2.6-lowprice') &&
      hostMod.isZzaiGptImageModel('zhenzhen-image-g-v2.5-lowprice') &&
      hostMod.isZzaiGptImageModel('zhenzhen-image-g-v2.5-sunburst') &&
      hostMod.isZzaiGptImageModel('  ZHENZHEN-IMAGE-G-V2.5-FLARE  ') &&
      !hostMod.isZzaiGptImageModel('zhenzhen-image-g-v2-lowprice') &&
      !hostMod.isZzaiGptImageModel('zhenzhen-image-g-v2.5-lowprice-preview') &&
      !hostMod.isZzaiGptImageModel('dola-seedream-5.0-flash-layer-decomposition') &&
      !hostMod.isZzaiGptImageModel(''),
  );
  check(
    'GPT Image「g」系：2.5 三档各带自己的显示名与价格（低价版给固定价，sunburst/flare 只给浮动说明）',
    hostMod.zzaiImageProfile('zhenzhen-image-g-v2.5-lowprice')?.label === 'GPT Image 2.5 低价版' &&
      hostMod.zzaiImageProfile('zhenzhen-image-g-v2.5-lowprice')?.cost?.['1K'] === 0.0446 &&
      !hostMod.zzaiImageProfile('zhenzhen-image-g-v2.5-lowprice')?.qualities &&
      hostMod.zzaiImageProfile('zhenzhen-image-g-v2.5-sunburst')?.qualities?.length === 6 &&
      Boolean(hostMod.zzaiImageProfile('zhenzhen-image-g-v2.5-sunburst')?.priceNote) &&
      !hostMod.zzaiImageProfile('zhenzhen-image-g-v2.5-sunburst')?.cost &&
      hostMod.zzaiImageProfile('zhenzhen-image-g-v2.5-flare')?.label === 'GPT Image 2.5 Flare 快速版' &&
      hostMod.zzaiImageProfile('zhenzhen-image-g-v2.6-lowprice')?.cost?.['2K'] === 0.236,
    JSON.stringify(
      ['zhenzhen-image-g-v2.5-lowprice', 'zhenzhen-image-g-v2.5-sunburst', 'zhenzhen-image-g-v2.5-flare']
        .map((id) => [id, hostMod.zzaiImageProfile(id)]),
    ).slice(0, 400),
  );
  check(
    'GPT Image 2.6：档位只有 1k/2k/4k，认不出来按 1k（1K 是固定价，别让空档位按 2K 计费）',
    hostMod.zzaiGptImageResolution({ resolution: '1K' }) === '1k' &&
      hostMod.zzaiGptImageResolution({ resolution: '2K' }) === '2k' &&
      hostMod.zzaiGptImageResolution({ resolution: '4K' }) === '4k' &&
      hostMod.zzaiGptImageResolution({ resolution: '自动' }) === '1k' &&
      hostMod.zzaiGptImageResolution({ resolution: '1080p' }) === '2k' &&
      hostMod.zzaiGptImageResolution({}) === '1k',
    JSON.stringify(
      ['1K', '2K', '4K', '自动', '1080p', ''].map((value) => [
        value,
        hostMod.zzaiGptImageResolution({ resolution: value }),
      ]),
    ),
  );
  check(
    'GPT Image 2.6：画质只放行官方六档（xhigh 保留，端点不认识的词夹回 auto）',
    hostMod.zzaiImageQuality({ quality: 'xhigh' }) === 'xhigh' &&
      hostMod.zzaiImageQuality({ quality: 'MAX' }) === 'max' &&
      hostMod.zzaiImageQuality({ quality: 'ultra' }) === 'auto' &&
      hostMod.zzaiImageQuality({}) === 'auto',
    JSON.stringify(
      ['xhigh', 'MAX', 'ultra', ''].map((value) => [value, hostMod.zzaiImageQuality({ quality: value })]),
    ),
  );
  check(
    'GPT Image 2.6：输出格式只放行 png/jpeg/webp（jpg 统一成 jpeg，缺省 png）',
    hostMod.zzaiImageOutputFormat({ output_format: 'jpg' }) === 'jpeg' &&
      hostMod.zzaiImageOutputFormat({ output_format: 'webp' }) === 'webp' &&
      hostMod.zzaiImageOutputFormat({}) === 'png',
    JSON.stringify(
      ['jpg', 'jpeg', 'webp', 'gif', ''].map((value) => [
        value,
        hostMod.zzaiImageOutputFormat({ output_format: value }),
      ]),
    ),
  );
  const gptChannel = {
    id: 'zzai-gpt-image',
    label: 'ZZAI 图像',
    baseUrl: 'https://api.seedance.nz/v1',
    apiKey: 'sk-gpt-image-test',
    paths: {},
    dialect: 'zhenzhen',
    timeoutMs: 900000,
    models: [],
  };
  const gptPlan = hostMod.buildChannelRequest({
    channel: gptChannel,
    model: { id: 'zhenzhen-image-g-v2.6-lowprice', kind: 'image' },
    kind: 'image',
    body: {
      prompt: '白色陶瓷杯产品图',
      resolution: '2K',
      aspectRatio: '9:16',
      quality: 'high',
      output_format: 'webp',
      generateCount: 4,
    },
    images: ['https://cdn.example.com/a.png'],
  });
  check(
    'GPT Image 2.6：请求体顶层四件套 + n=1 + images（没有 metadata，生成数量不变成 n）',
    gptPlan.url === 'https://api.seedance.nz/v1/image/generations' &&
      gptPlan.payload.model === 'zhenzhen-image-g-v2.6-lowprice' &&
      gptPlan.payload.prompt === '白色陶瓷杯产品图' &&
      gptPlan.payload.size === '9:16' &&
      gptPlan.payload.resolution === '2k' &&
      gptPlan.payload.quality === 'high' &&
      gptPlan.payload.output_format === 'webp' &&
      gptPlan.payload.n === 1 &&
      JSON.stringify(gptPlan.payload.images) === '["https://cdn.example.com/a.png"]' &&
      !('metadata' in gptPlan.payload),
    JSON.stringify(gptPlan.payload).slice(0, 280),
  );
  const gptNoRatio = hostMod.buildChannelRequest({
    channel: gptChannel,
    model: { id: 'zhenzhen-image-g-v2.6-lowprice', kind: 'image' },
    kind: 'image',
    body: { prompt: '一只橘猫', resolution: '自动', aspectRatio: 'Auto', generateCount: 9 },
    images: [],
  });
  check(
    'GPT Image 2.6：没有画幅时 size 落 1:1、缺省 quality/png、无参考图就不带 images',
    gptNoRatio.payload.size === '1:1' &&
      gptNoRatio.payload.quality === 'auto' &&
      gptNoRatio.payload.output_format === 'png' &&
      gptNoRatio.payload.n === 1 &&
      !('images' in gptNoRatio.payload),
    JSON.stringify(gptNoRatio.payload).slice(0, 220),
  );
  // v1.117：2.5 三档 —— lowprice 不按画质计费，所以**不发** quality/output_format；
  // sunburst/flare 的定价按画质分档，这两个下拉照旧发。
  const v25Low = hostMod.buildChannelRequest({
    channel: gptChannel,
    model: { id: 'zhenzhen-image-g-v2.5-lowprice', kind: 'image' },
    kind: 'image',
    body: {
      prompt: '雨夜的旧码头',
      resolution: '2K',
      aspectRatio: '3:2',
      quality: 'xhigh',
      output_format: 'webp',
      generateCount: 3,
    },
    images: [],
  });
  check(
    'GPT Image 2.5 低价版：顶层 size/resolution/n，但不发 quality/output_format（定价表没有这两个维度）',
    v25Low.payload.model === 'zhenzhen-image-g-v2.5-lowprice' &&
      v25Low.payload.size === '3:2' &&
      v25Low.payload.resolution === '2k' &&
      v25Low.payload.n === 1 &&
      !('quality' in v25Low.payload) &&
      !('output_format' in v25Low.payload) &&
      !('metadata' in v25Low.payload),
    JSON.stringify(v25Low.payload).slice(0, 240),
  );
  const v25Sun = hostMod.buildChannelRequest({
    channel: gptChannel,
    model: { id: 'zhenzhen-image-g-v2.5-sunburst', kind: 'image' },
    kind: 'image',
    body: { prompt: '玻璃质感的香水瓶', resolution: '4K', quality: 'high', output_format: 'png' },
    images: ['https://cdn.example.com/b.png'],
  });
  check(
    'GPT Image 2.5 Sunburst/Flare：照旧带画质与输出格式（定价按画质分档，界面也给这两个下拉）',
    v25Sun.payload.quality === 'high' &&
      v25Sun.payload.output_format === 'png' &&
      v25Sun.payload.resolution === '4k' &&
      v25Sun.payload.n === 1 &&
      JSON.stringify(v25Sun.payload.images) === '["https://cdn.example.com/b.png"]' &&
      hostMod.zzaiImageProfile('zhenzhen-image-g-v2.5-flare')?.qualities?.length === 6,
    JSON.stringify(v25Sun.payload).slice(0, 240),
  );
}

console.log('\n=== Nano Banana（香蕉）系列（纯函数） ===');
{
  const hostMod = await import(pathToFileURL(join(process.cwd(), 'lib/index.js')).href);
  const ids = [
    'zhenzhen-image-nb-flash',
    'zhenzhen-image-nb-2',
    'zhenzhen-image-nb-2-lite',
    'zhenzhen-image-nb-2.1',
    'zhenzhen-image-nb-2.1-lowprice',
    'zhenzhen-image-nb-pro',
    'zhenzhen-image-nb-pro-lowprice',
  ];
  check(
    'Nano Banana：七条 SKU 全认（大小写/首尾空格都收），不误伤同通道的 g 系 / nb 之外的变体',
    ids.every((id) => hostMod.isZzaiNanoBananaModel(id)) &&
      hostMod.isZzaiNanoBananaModel('  ZHENZHEN-IMAGE-NB-PRO  ') &&
      !hostMod.isZzaiNanoBananaModel('zhenzhen-image-nb-2-preview') &&
      !hostMod.isZzaiNanoBananaModel('zhenzhen-image-g-v2.6-lowprice') &&
      !hostMod.isZzaiNanoBananaModel('zhenzhen-image-g2-t2i') &&
      !hostMod.isZzaiNanoBananaModel('nb-2') &&
      !hostMod.isZzaiNanoBananaModel(''),
    JSON.stringify(ids.map((id) => hostMod.isZzaiNanoBananaModel(id))),
  );
  check(
    'Nano Banana：七条各有参数表（n 固定 1 + 参考图 14 张 + 无画质/格式下拉），低价两条带固定档位价',
    ids.every((id) => {
      const profile = hostMod.zzaiImageProfile(id);
      return (
        Boolean(profile) &&
        profile.fixedCount === true &&
        profile.maxImages === 14 &&
        !profile.qualities &&
        !profile.outputFormats &&
        profile.resolutions.length >= 1
      );
    }) &&
      hostMod.zzaiImageProfile('zhenzhen-image-nb-flash')?.resolutions.join(',') === '1K' &&
      hostMod.zzaiImageProfile('zhenzhen-image-nb-2-lite')?.resolutions.join(',') === '1K' &&
      hostMod.zzaiImageProfile('zhenzhen-image-nb-2')?.resolutions.join(',') === '0.5K,1K,2K,4K' &&
      hostMod.zzaiImageProfile('zhenzhen-image-nb-2.1-lowprice')?.cost?.['1K'] === 0.06 &&
      hostMod.zzaiImageProfile('zhenzhen-image-nb-2.1-lowprice')?.cost?.['4K'] === 0.1 &&
      hostMod.zzaiImageProfile('zhenzhen-image-nb-pro-lowprice')?.cost?.['2K'] === 0.12 &&
      !hostMod.zzaiImageProfile('zhenzhen-image-nb-2.1-lowprice')?.priceNote &&
      Boolean(hostMod.zzaiImageProfile('zhenzhen-image-nb-2.1')?.priceNote),
    JSON.stringify(ids.map((id) => [id, hostMod.zzaiImageProfile(id)])).slice(0, 600),
  );
  check(
    'Nano Banana：档位映射（0.5K→0.5k、4K→4k、1080p→2k、自动/乱写→1k）',
    hostMod.zzaiNanoBananaResolution({ resolution: '0.5K' }) === '0.5k' &&
      hostMod.zzaiNanoBananaResolution({ resolution: '1K' }) === '1k' &&
      hostMod.zzaiNanoBananaResolution({ resolution: '2K' }) === '2k' &&
      hostMod.zzaiNanoBananaResolution({ resolution: '4K' }) === '4k' &&
      hostMod.zzaiNanoBananaResolution({ resolution: '1080p' }) === '2k' &&
      hostMod.zzaiNanoBananaResolution({ resolution: '自动' }) === '1k' &&
      hostMod.zzaiNanoBananaResolution({}) === '1k',
    JSON.stringify(
      ['0.5K', '1K', '2K', '4K', '1080p', '自动', ''].map((value) => [
        value,
        hostMod.zzaiNanoBananaResolution({ resolution: value }),
      ]),
    ),
  );
  const nbChannel = {
    id: 'zzai-nano-banana',
    label: 'ZZAI 香蕉',
    baseUrl: 'https://api.seedance.nz/v1',
    apiKey: 'sk-nano-banana-test',
    paths: {},
    dialect: 'zhenzhen',
    timeoutMs: 900000,
    models: [],
  };
  const nbPlan = hostMod.buildChannelRequest({
    channel: nbChannel,
    model: { id: 'zhenzhen-image-nb-2.1-lowprice', kind: 'image' },
    kind: 'image',
    body: {
      prompt: '把第二张图的角色放进第一张图的场景',
      resolution: '2K',
      aspectRatio: '3:4',
      quality: 'xhigh',
      output_format: 'webp',
      generateCount: 4,
    },
    images: ['https://cdn.example.com/a.png', 'https://cdn.example.com/b.png'],
  });
  check(
    'Nano Banana：请求体 = model/prompt/images + 顶层 size/n + metadata.resolution（不发 quality/output_format）',
    nbPlan.url === 'https://api.seedance.nz/v1/image/generations' &&
      nbPlan.dialect === 'zhenzhen' &&
      nbPlan.payload.n === 1 &&
      nbPlan.payload.size === '3:4' &&
      nbPlan.payload.metadata?.resolution === '2k' &&
      JSON.stringify(nbPlan.payload.images) ===
        '["https://cdn.example.com/a.png","https://cdn.example.com/b.png"]' &&
      !('quality' in nbPlan.payload) &&
      !('output_format' in nbPlan.payload) &&
      !('resolution' in nbPlan.payload),
    JSON.stringify(nbPlan.payload).slice(0, 300),
  );
  const nbClamp = hostMod.buildChannelRequest({
    channel: nbChannel,
    model: { id: 'zhenzhen-image-nb-2.1', kind: 'image' },
    kind: 'image',
    body: { prompt: '多图融合' },
    images: Array.from({ length: 20 }, (_, index) => `https://cdn.example.com/${index}.png`),
  });
  check(
    'Nano Banana：参考图超过 14 张时只取前 14 张（端点上限，多发的会被 400/忽略）',
    nbClamp.payload.images?.length === 14 &&
      nbClamp.payload.size === '1:1' &&
      nbClamp.payload.metadata?.resolution === '1k',
    JSON.stringify({ images: nbClamp.payload.images?.length, size: nbClamp.payload.size }),
  );
}

console.log('\n=== MiniMax Speech 2.8（纯函数） ===');
{
  const hostMod = await import(pathToFileURL(join(process.cwd(), 'lib/index.js')).href);
  check(
    'MiniMax 语音：只认 minimax-speech-2.8-turbo / -hd（大小写/首尾空格都收，不误伤 Mureka / Qwen3 / 语音克隆）',
    hostMod.isZzaiSpeechModel('minimax-speech-2.8-turbo') &&
      hostMod.isZzaiSpeechModel('  MINIMAX-SPEECH-2.8-HD  ') &&
      !hostMod.isZzaiSpeechModel('mureka-v9-song') &&
      !hostMod.isZzaiSpeechModel('qwen3-tts-flash') &&
      !hostMod.isZzaiSpeechModel('minimax-voice-clone') &&
      !hostMod.isZzaiSpeechModel('minimax-music-2.6') &&
      !hostMod.isZzaiSpeechModel(''),
  );
  check(
    'MiniMax 语音：参数表 = 10 个音色 + 台词 5–10000 字 + 一任务一条',
    hostMod.ZZAI_SPEECH_PROFILE.voices.length === 10 &&
      hostMod.ZZAI_SPEECH_PROFILE.defaultVoice === 'male-qn-qingse' &&
      hostMod.ZZAI_SPEECH_PROFILE.minPromptChars === 5 &&
      hostMod.ZZAI_SPEECH_PROFILE.maxPromptChars === 10000 &&
      hostMod.ZZAI_SPEECH_PROFILE.fixedCount === true &&
      hostMod.zzaiAudioProfile('minimax-speech-2.8-hd') === hostMod.ZZAI_SPEECH_PROFILE &&
      hostMod.zzaiAudioProfile('mureka-v9-song') === null,
    JSON.stringify({
      voices: hostMod.ZZAI_SPEECH_PROFILE.voices.length,
      default: hostMod.ZZAI_SPEECH_PROFILE.defaultVoice,
      range: [hostMod.ZZAI_SPEECH_PROFILE.minPromptChars, hostMod.ZZAI_SPEECH_PROFILE.maxPromptChars],
    }),
  );
  const zzChannel = {
    id: 'zzai-speech',
    label: 'ZZAI 语音',
    baseUrl: 'https://api.seedance.nz/v1',
    apiKey: 'sk-speech-test',
    paths: {},
    dialect: 'zhenzhen',
    timeoutMs: 900000,
    models: [],
  };
  const withVoice = hostMod.buildChannelRequest({
    channel: zzChannel,
    model: { id: 'minimax-speech-2.8-turbo', kind: 'audio' },
    kind: 'audio',
    body: {
      prompt: '盐镇的早晨，雾还没散。',
      voice_id: 'female-yujie',
      // 音频节点也会把 count 送进来：语音合成**不能**把它变成请求体里的 n
      generateCount: 3,
    },
  });
  check(
    'MiniMax 语音：请求体只有 model / prompt（= 台词）/ metadata.voice_id（没有 n / size / lyrics）',
    withVoice.url === 'https://api.seedance.nz/v1/audio/generations' &&
      withVoice.dialect === 'zhenzhen' &&
      withVoice.payload.model === 'minimax-speech-2.8-turbo' &&
      withVoice.payload.prompt === '盐镇的早晨，雾还没散。' &&
      JSON.stringify(withVoice.payload.metadata) === '{"voice_id":"female-yujie"}' &&
      !('n' in withVoice.payload) &&
      !('lyrics' in withVoice.payload),
    `${withVoice.url} ${JSON.stringify(withVoice.payload).slice(0, 240)}`,
  );
  const noVoice = hostMod.buildChannelRequest({
    channel: zzChannel,
    model: { id: 'minimax-speech-2.8-hd', kind: 'audio' },
    kind: 'audio',
    body: { prompt: '这一段没有选音色，也要能出声。' },
  });
  check(
    'MiniMax 语音：没给 voice_id 时兜底默认音色（端点不传是「跑完 FAILURE」，不会用默认值）',
    JSON.stringify(noVoice.payload.metadata) === '{"voice_id":"male-qn-qingse"}',
    JSON.stringify(noVoice.payload).slice(0, 200),
  );
  const otherAudio = hostMod.buildChannelRequest({
    channel: zzChannel,
    model: { id: 'mureka-v9-song', kind: 'audio' },
    kind: 'audio',
    body: { prompt: 'warm acoustic pop', lyrics: '[Verse]\nCity lights' },
  });
  check(
    'MiniMax 语音：别的音频模型不猜字段（落回通用的 model/prompt/lyrics，不硬塞 metadata.voice_id）',
    otherAudio.payload.model === 'mureka-v9-song' &&
      otherAudio.payload.lyrics === '[Verse]\nCity lights' &&
      !('metadata' in otherAudio.payload),
    JSON.stringify(otherAudio.payload).slice(0, 200),
  );
}

console.log('\n=== 产物 ===');
{
  const canvasBundle = readFileSync(join(process.cwd(), 'lib/canvas/canvas-app.js'), 'utf8');
  check('画布产物里有通道注册表（provider 标记）', canvasBundle.includes('OpenAICompatibleProvider'));
  check('画布产物里有面板挂载点全局', canvasBundle.includes('__FISHERAI_MOUNT_CLOUD_CHANNELS__'));
  check(
    '画布产物里有画布下拉白名单的运行时集合',
    canvasBundle.includes('__FISHERAI_CHANNEL_MODEL_NAMES__'),
  );
  const hostBundle = readFileSync(join(process.cwd(), 'lib/index.js'), 'utf8');
  check('host 产物里有通道路由', hostBundle.includes('cloud-channels'));
  check('host 产物里有通道存储文件名', hostBundle.includes('cloud-channels.json'));
  // v1.12：设置面板的模型行 —— 名字必须能撑开（行内控件不能带 w-full），每条模型能填别名
  check('画布产物里有模型行的模型名标记', canvasBundle.includes('data-fisherai-channel-model-id'));
  check('画布产物里有别名输入框的标记', canvasBundle.includes('data-fisherai-channel-model-label'));
  check(
    '画布产物里模型行的类型下拉是窄的（w-full 会把它撑满整行、挤掉模型名）',
    canvasBundle.includes('w-24 shrink-0'),
  );
  // v1.31：两处 vendor 补丁必须真在源码里（否则上面两条行为断言会以别的方式悄悄绿掉）
  const frameworkSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/nodes/nodeFramework.ts'),
    'utf8',
  );
  check(
    'vendor 补丁 3.8i：新节点默认模型尊重调用方给的模型',
    frameworkSource.includes('freshCanvasModel(candidate') &&
      !frameworkSource.includes(`      model: DEFAULT_CANVAS_IMAGE_MODEL,\n      imageModel: DEFAULT_CANVAS_IMAGE_MODEL,\n      resolution: '1K',`),
    frameworkSource.includes('freshCanvasModel') ? 'ok' : '补丁缺失',
  );
  const generationSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/generation/canvasGeneration.ts'),
    'utf8',
  );
  check(
    'vendor 补丁 3.8j：host 的详细错误不再被改写成「请检查 API Key」',
    generationSource.includes('hostDetailed'),
    generationSource.includes('hostDetailed') ? 'ok' : '补丁缺失',
  );
  // v1.32：参考素材出请求体前要摘掉显示用缓存戳（3.8l）
  const requestSource = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/generation/canvasGenerationRequests.ts'),
    'utf8',
  );
  check(
    'vendor 补丁 3.8l：参考素材 URL 的缓存戳（?t=）在出请求体前被摘掉',
    requestSource.includes('withoutCacheStamp(') &&
      !requestSource.includes(`      url: output?.url,`),
    requestSource.includes('withoutCacheStamp(') ? 'ok' : '补丁缺失',
  );
}

upstream.close();
rmSync(host.fakeHome, { recursive: true, force: true });

const pass = lines.filter((line) => line.startsWith('PASS')).length;
lines.push('');
lines.push(`SUMMARY pass=${pass} fail=${failures}`);
console.log(lines.join('\n'));
process.exit(failures === 0 ? 0 : 1);
