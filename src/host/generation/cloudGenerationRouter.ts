/**
 * 云端模型生成代理（host 半）。
 *
 * 背景：画布的「云端模型」节点（`src/config/modelConfig.ts` 里那批）生成时不走本地 ComfyUI，
 * 而是把请求交给后端代跑 —— 因为 API Key 不能进浏览器。上游 AIFISHER server 里那套是
 * 「服务商矩阵」（work-fisher relay / runninghub / 即梦 / 豆包直连…），每个都有各自的私密协议和密钥，
 * 未移植也不该照猜。
 *
 * 本文件负责**第一层**：把画布发来的「AIFISHER 形状」请求（{prompt, imageModel, resolution,
 * aspectRatio, imageBase64…}）分发到真正会讲那种协议的后端。目前两条路：
 *
 *   ① 用户自配的 OpenAI 兼容通道（v1.11，多通道）—— 见 `cloudChannels.ts`。
 *      模型名就是**端点真实的模型 ID**（用户在自己的中转站/魔搭上勾选的那些），host 按名字反查通道，
 *      把请求翻译成 `{model, prompt, n, size, image…}` 再发出去。多个通道可以并存，各带各的密钥。
 *   ② 火山方舟直连 —— 请求的模型在目录里标着 `DoubaoImageProvider` 且端点指向
 *      ark.cn-beijing.volces.com 时，交给 `arkImageProvider.ts` 翻成方舟的
 *      `{model, prompt, image, size, watermark…}`；视频（`DoubaoVideoProvider`，Seedance）
 *      交给 `arkVideoProvider.ts` 走方舟的异步任务接口（提交 → 轮询 → 落盘）。
 *      这两条都**不需要**任何通道，只要配了 ARK_API_KEY（设置 → 闭源服务 → 火山方舟）。
 *
 * v1.4–v1.12 还有第三条「旧版单端点」路（`AIFISHER_CLOUD_BASE_URL`：其余模型原样转给一个自建
 * AIFISHER 兼容端点），已在 v1.13 随那张设置卡片**整体移除**（2026-10-16，用户要求「移除这个
 * api 配置」）。现在模型不在任何通道、也不是方舟直连时 → 501 `CLOUD_NOT_CONFIGURED`，
 * 提示去「闭源服务 → OpenAI 通道」加通道，而不是让人去猜环境变量。
 *
 * 两条路都共用同一套响应归一化：`extractText` / `collectResultRefs` / `localizeCloudResult`
 * （见 cloudResult.ts），所以画布只需要认 `{ resultUrl | resultUrls | text }`。
 *
 * 一条配置都没有时返回 501 `CLOUD_NOT_CONFIGURED`（带可操作提示），而不是让前端拿到 401/NOT_PORTED 猜谜。
 */
import type { ServerResponse } from 'node:http';
import { sendJson } from '../http/httpUtil';
import {
  collectResultRefs,
  dedupeResultRefs,
  extractText,
  isObject,
  localizeCloudResult,
  toTextRequest,
  type CloudGenerationDeps,
  type CloudKind,
} from './cloudResult';
import {
  findArkImageTarget,
  handleArkImageGeneration,
  readArkConfig,
} from './arkImageProvider';
import {
  findArkVideoTarget,
  handleArkVideoGeneration,
} from './arkVideoProvider';
import {
  ChannelRequestError,
  buildChannelRequest,
  channelAsyncHeaders,
  channelDialect,
  channelPath,
  channelRequestCount,
  channelTaskError,
  channelTaskId,
  channelTaskPoll,
  channelTaskState,
  CHANNEL_USER_AGENT,
  describeFetchFailure,
  inlineChannelReferences,
  isConnectLevelFetchFailure,
  isKlingV4ImageModel,
  isLayerDecompositionModel,
  isQwenImageAsyncModel,
  isViduI25FosImageModel,
  isVideoUpscaler,
  isWan3VideoModel,
  isWorkfisherVoiceCloneModel,
  isZzaiGptImageModel,
  isZzaiImageUpscaler,
  isZzaiNanoBananaModel,
  isZzaiNanoBanana3Model,
  isZzaiSpeechModel,
  isSunoMusicModel,
  layerResultUrls,
  layerStackOf,
  midjourneyActionSpec,
  midjourneyImageUrls,
  publicChannelReferences,
  readCloudChannels,
  resolveChannelModel,
  sunoMusicTracks,
  uploadDashscopeReferences,
  uploadChannelReferences,
  zzaiAudioProfile,
  type ChannelDialect,
  type ChannelRequestPlan,
  type CloudChannel,
  type CloudChannelModel,
  type ResolvedChannelModel,
} from './cloudChannels';

export type { CloudKind } from './cloudResult';
export {
  collectResultRefs,
  extractText,
  toTextRequest,
  type CloudGenerationDeps,
} from './cloudResult';

/** 媒体类型的中文名（报错文案用）。 */
const KIND_LABELS: Readonly<Record<CloudKind, string>> = {
  image: '图片',
  video: '视频',
  audio: '音频',
  text: '文本',
};

/** 响应可能要装下 base64 图片，别用默认的小上限。 */
export const CLOUD_REQUEST_LIMIT_BYTES = 32 * 1024 * 1024;

/** 请求体里「用户选了哪个模型」的字段名（画布把模型名放在 imageModel/videoModel/… 里）。 */
export function requestedModelName(body: Record<string, unknown> | null): string {
  if (!body) return '';
  for (const key of ['imageModel', 'videoModel', 'audioModel', 'textModel', 'model']) {
    const value = body[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** 参考素材列表（画布存的是本站素材 URL，名字里的 base64 是历史遗留）。 */
function referenceList(body: Record<string, unknown> | null): string[] {
  if (!body) return [];
  const raw = body.imageBase64;
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return values.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()));
}

/**
 * 画布送来的 URL 数组。
 *
 * 视频节点不带 `imageBase64`：`buildVideoRequest` 把连过来的素材放在 `images`（图片/首帧）、
 * `videos`（待编辑/参考视频）、`audios`（参考音频）三个数组里，元素都是本站素材 URL。
 * 只读 `imageBase64` 的话，视频通道会「连了三张参考图却按文生视频发出去」—— 端点那边不会报错。
 */
function urlList(value: unknown): string[] {
  const values = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return values.filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim()));
}

/** 视频参考素材（待编辑 / 参考视频）可以很大，别用图片那个 20MB 上限卡它。 */
const VIDEO_REFERENCE_MAX_BYTES = 200 * 1024 * 1024;

/** 上游报错文本归一：OpenAI 形状的 `{error:{message}}` 与 `{error:'...'}` 都要认。 */
function upstreamErrorMessage(parsed: unknown, raw: string, status: number): string {
  return (
    (isObject(parsed) && typeof parsed.error === 'string' && parsed.error) ||
    (isObject(parsed) && isObject(parsed.error) && typeof parsed.error.message === 'string'
      ? parsed.error.message
      : '') ||
    raw.slice(0, 400) ||
    `HTTP ${status}`
  );
}

interface FinishContext {
  body: Record<string, unknown> | null;
  provider: string;
  model?: string;
  /** 异步通道的上游任务号；「重新获取」按钮靠它回到原任务查询结果，不重新提交。 */
  taskId?: string;
  /** 自配通道：回执里带上通道信息（含实际生效的请求方言），画布/日志能看出这批图是走哪条通道、哪套方言来的。 */
  channel?: { id: string; label: string; dialect?: ChannelDialect };
  /** 图层拆分的几何（远端 URL）；落盘后换成素材库 URL 再回给画布。 */
  layerStack?: ReturnType<typeof layerStackOf>;
  /**
   * Midjourney：这批结果属于哪次上游任务、走的是哪个动作。
   * 落盘时写进每张图的 sidecar（`mjTaskId` / `mjIndex`），二次动作靠它认出父任务。
   */
  mj?: { taskId?: string; action?: string };
}

/** 三条路共用的收尾：文本取 text，媒体取 resultUrl/resultUrls 并落素材库。 */
async function finishCloudResponse(
  kind: CloudKind,
  parsed: unknown,
  raw: string,
  res: ServerResponse,
  deps: CloudGenerationDeps,
  context: FinishContext,
): Promise<boolean> {
  const body = context.body;
  const projectId =
    typeof body?.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : 'default';
  const nodeId = typeof body?.nodeId === 'string' && body.nodeId ? body.nodeId : undefined;
  const prompt =
    (typeof body?.prompt === 'string' && body.prompt) ||
    (typeof body?.text === 'string' && body.text) ||
    undefined;
  const channel = context.channel
    ? {
        channel: context.channel.id,
        channelLabel: context.channel.label,
        ...(context.channel.dialect ? { channelDialect: context.channel.dialect } : {}),
      }
    : {};

  if (kind === 'text') {
    const text = extractText(parsed);
    if (!text) {
      sendJson(res, 502, {
        error: '云端返回里没有可识别的文本结果。',
        code: 'CLOUD_RESULT_UNRECOGNIZED',
        raw: isObject(parsed) ? parsed : raw.slice(0, 400),
        ...channel,
      });
      return true;
    }
    sendJson(res, 200, {
      ...(isObject(parsed) ? parsed : {}),
      text,
      provider: context.provider,
      model:
        context.model ??
        (isObject(parsed) && typeof parsed.model === 'string' ? parsed.model : undefined),
      ...channel,
    });
    return true;
  }

  // 音频结果的「别名地址」去重（同一份 mp3 两个域名，见 dedupeResultRefs）；
  // 图片/视频原样返回 —— 它们同名的两个 URL 真的是两张不同的素材。
  const refs = dedupeResultRefs(collectResultRefs(parsed), kind);
  if (!refs.length) {
    sendJson(res, 502, {
      error: '云端返回里没有可识别的结果素材（既没有 url 也没有 b64_json）。',
      code: 'CLOUD_RESULT_UNRECOGNIZED',
      raw: isObject(parsed) ? parsed : raw.slice(0, 400),
      ...channel,
    });
    return true;
  }
  const urls: string[] = [];
  for (const [index, ref] of refs.entries()) {
    const url = await localizeCloudResult(
      kind,
      ref,
      {
        projectId,
        ...(nodeId ? { nodeId } : {}),
        ...(prompt ? { prompt } : {}),
        ...(context.model ? { model: context.model } : {}),
        provider: context.provider,
        // MJ：四宫格里的第几张就是 1-based 下标（二次动作的 `index`），跟着这张图一起存。
        ...(context.mj
          ? { mj: { ...context.mj, index: index + 1 } }
          : {}),
      },
      deps,
    );
    if (url) urls.push(url);
  }
  if (!urls.length) {
    sendJson(res, 502, { error: '云端结果无法落盘。', code: 'CLOUD_RESULT_UNRECOGNIZED', ...channel });
    return true;
  }
  /**
   * 图层几何：把每层的远端 URL 换成刚落盘的素材库 URL（同一个下标 —— 两边都由
   * `layerResultUrls` 的规范化顺序决定）。数量对不上就不回几何，
   * 宁可在画布上退回「多图」也不要给一组错位的坐标。
   */
  let layerStack: Record<string, unknown> | undefined;
  if (context.layerStack) {
    const layers = context.layerStack.layers;
    if (layers.length === urls.length) {
      layerStack = {
        width: context.layerStack.width,
        height: context.layerStack.height,
        layers: layers.map((layer, index) => ({
          url: urls[index],
          ...(layer.name ? { name: layer.name } : {}),
          zindex: layer.zindex,
          x: layer.x,
          y: layer.y,
          width: layer.width,
          height: layer.height,
        })),
      };
    }
  }
  sendJson(res, 200, {
    success: true,
    status: 'success',
    type: kind,
    provider: context.provider,
    resultUrl: urls[0],
    resultUrls: urls,
    ...(layerStack ? { layerStack } : {}),
    ...(context.model ? { model: context.model } : {}),
    ...(isObject(parsed) && typeof parsed.created === 'number' ? { createdAt: parsed.created } : {}),
    ...(context.taskId ? { taskId: context.taskId } : {}),
    ...channel,
  });
  return true;
}

/**
 * 把 POST 的响应体读成 `{ parsed, raw }`（用 text 读再自己 parse：报错时上游常回 HTML）。
 */
async function readUpstreamBody(response: Response): Promise<{ parsed: unknown; raw: string }> {
  const raw = await response.text().catch(() => '');
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  return { parsed, raw };
}

/**
 * 一次提交/轮询的失败形状（POST 不可达、上游非 2xx、轮询超时/失败都用它）。
 * 抽出来是为了让「按次提交」（魔搭的多张）与单次提交共用同一套文案与状态码。
 */
interface ChannelAttemptError {
  status: number;
  code: string;
  message: string;
  hint?: string;
  endpoint?: string;
  /** 异步任务失败时带上任务号，方便用户去端点后台查。 */
  taskId?: string;
  /** true = 上游任务还在跑/结果还没就绪，可用同一个任务号再查；false = 上游已明确失败。 */
  taskPending?: boolean;
}

/** 提交一次（POST）—— 只负责发出去，不解读结果。 */
async function postChannelRequest(input: {
  plan: ChannelRequestPlan;
  kind: CloudKind;
  channel: CloudChannel;
  fetcher: typeof fetch;
  authHeader: Record<string, string>;
}): Promise<{ ok: true; response: Response } | { ok: false; error: ChannelAttemptError }> {
  const { plan, kind, channel, fetcher, authHeader } = input;
  /**
   * 连接阶段失败可以重来，**已发出去的不行**。
   *
   * 2026-10-17 实测：这台机器到 api.work-fisher.com（Cloudflare）约 1/6 次连接 10.5s 超时
   * （`UND_ERR_CONNECT_TIMEOUT`），一次失败就报「不可达」等于把三成用户的不敢重试。
   * 而「请求已发出、响应没回来」绝不能重放 —— 对端可能已经建了任务并在计费。
   */
  const MAX_CONNECT_ATTEMPTS = 3;
  let reason = '';
  for (let attempt = 1; attempt <= MAX_CONNECT_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetcher(plan.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          // 文本请求本来不带异步头；但 ZZAI 的入口有 Cloudflare 防护，**所有**请求都得带 UA，
          // 所以这一处单独补（其余方言维持原样）。
          // plan.sync（百炼 Qwen-Image 同步编辑口）也不带异步头：那张口收同步调用。
          ...(kind === 'text'
            ? plan.dialect === 'zhenzhen'
              ? { 'user-agent': CHANNEL_USER_AGENT }
              : {}
            : plan.sync
              ? {}
              : channelAsyncHeaders(plan.dialect)),
          // 百炼临时文件（oss://）：必须带这句，服务端才会解析 oss:// 临时 URL。
          ...(plan.ossResolve ? { 'x-dashscope-ossresourceresolve': 'enable' } : {}),
          ...authHeader,
        },
        body: JSON.stringify(plan.payload),
        signal: AbortSignal.timeout(plan.timeoutMs),
      });
      return { ok: true, response };
    } catch (error) {
      reason = describeFetchFailure(error);
      if (attempt < MAX_CONNECT_ATTEMPTS && isConnectLevelFetchFailure(error)) {
        console.warn(
          `[aifisher-canvas] 通道「${channel.label}」提交时连接没建立（第 ${attempt} 次），重试：${reason}`,
        );
        await new Promise((done) => setTimeout(done, 400 * attempt));
        continue;
      }
      break;
    }
  }
  return {
    ok: false,
    error: {
      status: 502,
      code: 'CLOUD_UNREACHABLE',
      message: `云端通道「${channel.label}」不可达：${reason}`,
      hint: '确认这台机器能访问该地址（内网地址、需要代理的地址都可能不通）；'
        + '若报的是「已发出但没回应」，别急着重发 —— 对端可能已经建了任务并在计费。',
      endpoint: plan.endpoint,
    },
  };
}

/**
 * POST 响应 → 收尾响应。异步端点（魔搭实测）只回 task_id 时按
 * `GET {base}/tasks/{id}` 轮询到收尾，再原样交给归一化。
 */
async function resolveChannelResult(input: {
  kind: CloudKind;
  channel: CloudChannel;
  response: Response;
  plan: ChannelRequestPlan;
  fetcher: typeof fetch;
  authHeader: Record<string, string>;
  /** 一拿到上游任务号就通知调用方（不必等轮询结束）。 */
  onTaskId?: (taskId: string) => void;
}): Promise<{ ok: true; parsed: unknown; raw: string; taskId?: string } | { ok: false; error: ChannelAttemptError }> {
  const { kind, channel, response, plan, fetcher, authHeader } = input;
  let { parsed, raw } = await readUpstreamBody(response);
  if (!response.ok) {
    const message = `云端通道「${channel.label}」生成失败（HTTP ${response.status}）：${upstreamErrorMessage(parsed, raw, response.status)}`;
    /**
     * 「额度不足」这类 403 是账户余额的事，不是请求写错了（2026-10-17 实测 FisherAI：
     * `insufficient_user_quota` + 「用户额度不足，无法预扣 ¥0.048752」）。上游原话照传，
     * 另外补一句人话，免得被当成「画布又坏了」。
     */
    const quotaExhausted = /insufficient_user_quota|insufficient_quota|额度不足|余额不足/i.test(
      `${raw} ${message}`,
    );
    return {
      ok: false,
      error: {
        status: 502,
        code: 'CLOUD_UPSTREAM_ERROR',
        message,
        ...(quotaExhausted
          ? {
              hint:
                `通道「${channel.label}」的账户余额/额度不足 —— 到该服务商的充值页充完值再试；` +
                '这条 403 是端点侧拒绝，与画布、与密钥格式都无关。',
            }
          : {}),
        endpoint: plan.endpoint,
      },
    };
  }
  // 异步端点：没有素材但有 task_id → 轮询到收尾再归一（魔搭的 task_status 当场就是 SUCCEED，不能信）
  const taskId = kind === 'text' ? null : channelTaskId(parsed);
  if (taskId) input.onTaskId?.(taskId);
  if (taskId && !collectResultRefs(parsed).length) {
    const completed = await pollChannelTask({
      kind,
      channel,
      taskId,
      submitUrl: plan.url,
      fetcher,
      authHeader,
    });
    if ('error' in completed) return { ok: false, error: completed.error };
    return { ok: true, parsed: completed.parsed, raw: completed.raw, taskId };
  }
  return { ok: true, parsed, raw, ...(taskId ? { taskId } : {}) };
}

/** 把一份收尾响应里的结果素材并进 `urls`/`b64`（供按次提交时合并多份结果）。 */
function collectInto(parsed: unknown, urls: string[], b64: string[], kind: CloudKind): void {
  for (const ref of dedupeResultRefs(collectResultRefs(parsed), kind)) {
    if (ref.url) urls.push(ref.url);
    else if (ref.base64) b64.push(ref.base64);
  }
}

/** 多份结果 → 一份「像端点回的那样」的收尾响应，继续走同一套归一化与落盘。 */
function mergeChannelResults(urls: readonly string[], b64: readonly string[]): Record<string, unknown> {
  return {
    output_images: [...urls],
    ...(b64.length ? { data: b64.map((value) => ({ b64_json: value })) } : {}),
  };
}

/**
 * 把异步通道返回的「任务已结束」统一成画布结果（Suno 双曲 / MJ 候选 / 图层拆分）。
 *
 * 初次提交和「重新获取」共用这一段，避免两条路对同一份上游响应的解读慢慢漂开。
 */
function normalizeChannelCompletedResult(input: {
  kind: CloudKind;
  channel: CloudChannel;
  model: CloudChannelModel;
  dialect: ChannelDialect;
  parsed: unknown;
  raw: string;
  body: Record<string, unknown> | null;
  taskId?: string;
}): {
  parsed: unknown;
  raw: string;
  layerStack: ReturnType<typeof layerStackOf>;
  mj?: { taskId?: string; action?: string };
} {
  const { kind, model, dialect, body, taskId } = input;
  let { parsed, raw } = input;
  let layerStack: ReturnType<typeof layerStackOf> = null;

  // Suno 音乐：一次任务回两首，结果埋在 data.data.result.music[] 里。
  if (kind === 'audio' && isSunoMusicModel(model.id)) {
    const tracks = sunoMusicTracks(parsed);
    if (tracks.length) {
      parsed = { audios: tracks.map((track) => track.url) };
      raw = JSON.stringify(parsed);
    }
  }

  // Midjourney：一个 Imagine 任务固定回 4 张候选，按节点上的「保留结果数」截取。
  if (dialect === 'midjourney') {
    const candidates = midjourneyImageUrls(parsed);
    const grid =
      isObject(parsed) && typeof parsed.grid_image_url === 'string' && parsed.grid_image_url.trim()
        ? parsed.grid_image_url.trim()
        : '';
    const pool = candidates.length ? candidates : grid ? [grid] : [];
    if (!candidates.length && pool.length) {
      console.warn(
        `[aifisher-canvas] Midjourney 任务没有 image_urls，回退为四宫格大图（${grid.slice(0, 80)}）`,
      );
    }
    const keep = Math.min(channelRequestCount(body), pool.length);
    parsed = { output_images: pool.slice(0, keep) };
    raw = JSON.stringify(parsed);
  }

  // 图层拆分：收尾只认 data.data.content.image_urls（上游按 zindex 排好）。
  if (kind === 'image' && isLayerDecompositionModel(model.id)) {
    layerStack = layerStackOf(parsed);
    const ordered = layerResultUrls(parsed);
    if (ordered.length) {
      parsed = { output_images: ordered };
      raw = JSON.stringify(parsed);
    }
  }

  return {
    parsed,
    raw,
    layerStack,
    ...(dialect === 'midjourney' && taskId
      ? { mj: { taskId, action: midjourneyActionSpec(model.id)?.action || 'imagine' } }
      : {}),
  };
}

/**
 * 自配通道那一条：画布请求 → `{model, prompt, n, size, image_url…}` → 端点 → 归一化。
 *
 * 关于「生成数量」：只有 OpenAI 兼容那套能靠请求体里的 `n` 一次出多张。魔搭**不认 `n`**
 * （实测 n=2 只回 1 张），FisherAI 的低价扩展版**一个任务只收 1 张** —— 所以这两种方言
 * 按数量**真的提交几次**并合并结果：叫了 3 张就得有 3 张，不能让那个控件变成空转。
 */
async function handleChannelGeneration(
  kind: CloudKind,
  body: Record<string, unknown>,
  res: ServerResponse,
  deps: CloudGenerationDeps,
  resolved: ResolvedChannelModel,
): Promise<boolean> {
  const { channel, model } = resolved;
  const fetcher = deps.fetcher ?? globalThis.fetch;
  // 视频节点的参考素材在 `images` 里（图片/文本节点是 `imageBase64`）；两者都认，去掉重复。
  const references = [
    ...new Set([
      ...(kind === 'video' ? urlList(body?.images) : []),
      ...referenceList(body),
    ]),
  ];
  const videoReferences = kind === 'video' ? urlList(body?.videos) : [];
  // 参考音频有两条用处：视频节点的「参考音频」和**声音克隆节点的克隆样本**。
  // 以前只认第一条，于是克隆节点连着参考音频、发出去的请求却一条音频都没有 ——
  // 端点在 2026-11-24 直接回 400 `minimax voice clone requires exactly one audio_url`。
  const audioReferences = kind === 'video' || kind === 'audio' ? urlList(body?.audios) : [];
  const dialect = channelDialect(channel);
  // 百炼方言翻了图像（可灵 v3-omni / v4 + Vidu i2.5 FOS + Qwen-Image）、视频（万相3.0）与文本（兼容模式）；
  // 音频的提交形状不同，与其打到不存在的路径拿一个 404，不如在这里说清楚。
  if (dialect === 'dashscope' && kind !== 'image' && kind !== 'text' && kind !== 'video') {
    sendJson(res, 422, {
      error: `通道「${channel.label}」的请求方言是阿里云百炼（DashScope），目前只支持图像与视频生成；${KIND_LABELS[kind]}节点请换别的通道。`,
      code: 'CHANNEL_KIND_UNSUPPORTED',
      channel: channel.id,
      channelLabel: channel.label,
      model: model.id,
      hint: '百炼已翻：可灵 v3-omni / v4 图像、Vidu i2.5 FOS、Qwen-Image 3.0/2.1 文生图（异步）与图生图（同步编辑）、万相3.0 视频；音频任务还没翻。',
    });
    return true;
  }
  // 百炼的视频只翻了万相3.0（wan3.0-video / -prime）：别的视频模型提交形状不同，
  // 打到 video-synthesis 路径上只会拿一个看不懂的 400。
  if (dialect === 'dashscope' && kind === 'video' && !isWan3VideoModel(model.id)) {
    sendJson(res, 422, {
      error: `通道「${channel.label}」的百炼方言目前只翻了万相3.0 的视频任务；${model.id} 不是这套接口。`,
      code: 'CHANNEL_KIND_UNSUPPORTED',
      channel: channel.id,
      channelLabel: channel.label,
      model: model.id,
      hint: '把这条模型换成 wan3.0-video（或 wan3.0-video-prime），视频请换 FisherAI / ZZAI / 移动云通道。',
    });
    return true;
  }
  // Midjourney 目前只翻了图像（`/midjourney/generations`）。同网关的
  // `/midjourney/generations/video` 是另一套参数（video_type / batch_size），没接。
  if (dialect === 'midjourney' && kind !== 'image') {
    sendJson(res, 422, {
      error: `通道「${channel.label}」的请求方言是 Midjourney，目前只支持图像生成；${KIND_LABELS[kind]}节点请换别的通道。`,
      code: 'CHANNEL_KIND_UNSUPPORTED',
      channel: channel.id,
      channelLabel: channel.label,
      model: model.id,
      hint: 'Midjourney 的图生视频走 /midjourney/generations/video（video_type / batch_size），还没接。',
    });
    return true;
  }
  // 移动云 MoMA 的视频任务（/api/v3/contents/generations/tasks）与它的文本/图像端点
  // （/v1/...）不是同一套协议；把视频请求体打到图像节点上只会拿到 404/400。
  if (dialect === 'ecloud' && kind !== 'video') {
    sendJson(res, 422, {
      error: `通道「${channel.label}」的请求方言是移动云 MoMA，目前只支持视频生成；${KIND_LABELS[kind]}节点请换别的通道。`,
      code: 'CHANNEL_KIND_UNSUPPORTED',
      channel: channel.id,
      channelLabel: channel.label,
      model: model.id,
      hint: 'MoMA 的图像/文本走 /v1 那套 OpenAI 兼容接口，还没翻；这条通道只接了 Seedance 2.0/2.5 的视频任务（/api/v3/contents/generations/tasks）。',
    });
    return true;
  }
  // 百炼 Qwen-Image（3.0/2.1 系列）：没连参考图走异步文生图口（content 只收一个 text）；
  // 连了参考图**自动切同步多模态编辑口**（multimodal-generation/generation，base64 直喂、
  // 无需图床）—— 模型本身支持图生图（官方「图像编辑-千问」文档方法二收 base64），
  // 切口逻辑在 buildChannelRequest（plan.sync）与 buildChannelPayload 的 qwen 分支。
  // 旧版在这里 422（CHANNEL_REFERENCE_UNSUPPORTED）一刀切拦死，2026-12-14 移除。

  let images: string[] = [];
  let videos: string[] = [];
  let audios: string[] = [];
  /**
   * Midjourney 的二次动作（upscale / variation / zoom / pan / remix）**不吃参考图**：
   * 连过来的那张图只用来认出父任务号（见下面的 mjTask 解析），不该被上传成 image_urls
   * （多传一张图等于让端点以为这是垫图 imagine）。
   */
  const mjActionNeedsNoImages =
    dialect === 'midjourney' && midjourneyActionSpec(model.id)?.taskId === true;
  // 这几套方言的端点只收**公网直链**（画布本机素材要先过 /files/upload 换链接）：
  // FisherAI、Midjourney（同一网关）、ZZAI 真真AI（api.seedance.nz）。
  const uploadReferences =
    (dialect === 'workfisher' || dialect === 'midjourney' || dialect === 'zhenzhen') &&
    !mjActionNeedsNoImages;
  /**
   * 百炼只收 URL 的新图像模型（可灵 v4 / Vidu i2.5 FOS）：本机参考图先传百炼免费临时存储，
   * 换成 `oss://` 临时 URL（48 小时）再提交 —— 这条路只改这两条新模型，不碰：
   *   - Qwen-Image 的同步编辑口（仍走 inlineChannelReferences 的 base64）；
   *   - ZZAI / FisherAI / Midjourney 的 `/files/upload`（uploadReferences，GPT 的参考图靠它）；
   *   - 可灵 v3-omni 原来的「只收公网直链 → 本机 422」行为。
   * 之前若把上传条件放宽到别的方言，GPT 的参考图会从 /files/upload 掉到别处而失效。
   */
  const dashscopeTempUpload =
    dialect === 'dashscope' &&
    kind === 'image' &&
    (isKlingV4ImageModel(model.id) || isViduI25FosImageModel(model.id));
  try {
    if (references.length && (kind === 'image' || kind === 'video')) {
      // FisherAI 只收公网直链：data URL / 本站素材要先 /files/upload 换链接；
      // 魔搭/OpenAI 兼容要的是内联（或原样带公网链接）；
      // 百炼**可灵 v3-omni** 图像只收公网直链 → 本机素材直接给可操作的 422（不把 data URL
      // 发过去被当成「没传参考图」）。**可灵 v4 / Vidu i2.5** 先走上面那条临时上传换 oss://。
      // 百炼 **Qwen-Image** 图生图走同步编辑口：文档明确收 base64 data URL，本机素材内联直喂。
      // 百炼**视频**（万相3.0）不一样：文档明确 media[].url 收 base64（data:{MIME};base64,…），
      // 本机素材走内联，不需要图床。
      // Midjourney 与 FisherAI 同一个网关，`image_urls` 同样只认公网直链，走同一个上传口。
      // ZZAI 也有自己的 `/v1/files/upload`（multipart 的 `file`，回 `{url}`，24 小时有效）。
      images = uploadReferences
        ? await uploadChannelReferences(channel, references, {
            ...(deps.mediaStore ? { mediaStore: deps.mediaStore } : {}),
            fetcher,
          })
        : dashscopeTempUpload
          ? await uploadDashscopeReferences({
              channel,
              modelId: model.id,
              references,
              ...(deps.mediaStore ? { mediaStore: deps.mediaStore } : {}),
              fetcher,
            })
          : dialect === 'dashscope' && kind === 'image' && !isQwenImageAsyncModel(model.id)
            ? await publicChannelReferences(references, {
                ...(deps.mediaStore ? { mediaStore: deps.mediaStore } : {}),
              })
            : await inlineChannelReferences(references, {
                ...(deps.mediaStore ? { mediaStore: deps.mediaStore } : {}),
              });
    }
    // 待编辑视频 / 参考音频同样只在 FisherAI / ZZAI 那两套请求体里出现，也只收公网直链。
    // 声音克隆（audio + minimax-voice-clone）的参考音频走同一条上传口，见 buildChannelPayload。
    if (
      uploadReferences &&
      (kind === 'video' || kind === 'audio') &&
      (videoReferences.length || audioReferences.length)
    ) {
      videos =
        kind === 'video' && videoReferences.length
          ? await uploadChannelReferences(channel, videoReferences, {
              ...(deps.mediaStore ? { mediaStore: deps.mediaStore } : {}),
              fetcher,
              maxBytes: VIDEO_REFERENCE_MAX_BYTES,
            })
          : [];
      audios = audioReferences.length
        ? await uploadChannelReferences(channel, audioReferences, {
            ...(deps.mediaStore ? { mediaStore: deps.mediaStore } : {}),
            fetcher,
          })
        : [];
    }
  } catch (error) {
    if (error instanceof ChannelRequestError) {
      sendJson(res, error.status, {
        error: error.message,
        code: error.code,
        ...(error.hint ? { hint: error.hint } : {}),
        channel: channel.id,
        channelLabel: channel.label,
      });
      return true;
    }
    throw error;
  }

  /**
   * Midjourney 二次动作（v1.112）：upscale / variation / zoom / pan / remix 这些
   * **不是「再画一张」**，而是「对某一格的父任务做一件事」，所以要父任务的 `task_id`。
   *
   * 任务号从两处来，优先级从高到低：
   *   ① 节点高级设置里手填的「MJ 任务号」；
   *   ② **连过来的那张图自己带的**（出图时已把 `mjTaskId` / `mjIndex` 写进 sidecar，
   *      见 cloudResult.localizeCloudResult 与 mediaStore.recordForUrl）——
   *      把 imagine 的四张里任何一张连到 upscale 节点，就自动认它那一次任务与那一格。
   *
   * 一个都不给就让 buildChannelPayload 回一条 422（而不是猜一个任务号去花钱）。
   */
  const mjSpec = dialect === 'midjourney' ? midjourneyActionSpec(model.id) : null;
  let mjTask: { taskId?: string; index?: number } | undefined;
  if (mjSpec?.taskId) {
    const manual =
      (typeof body?.mj_task_id === 'string' ? body.mj_task_id.trim() : '') ||
      (typeof body?.task_id === 'string' ? body.task_id.trim() : '');
    if (manual) mjTask = { taskId: manual };
    if (!mjTask && deps.mediaStore) {
      for (const reference of references) {
        const record = deps.mediaStore.recordForUrl(reference);
        const taskId = typeof record?.mjTaskId === 'string' ? record.mjTaskId : '';
        if (!taskId) continue;
        mjTask = {
          taskId,
          ...(Number.isFinite(Number(record?.mjIndex)) ? { index: Number(record?.mjIndex) } : {}),
        };
        break;
      }
    }
  }

  // 视频超分（Topaz-Upscale-LowPirce / RH-Upscale，v1.100）只收一段源视频：
  // 没有源视频时上游会「提交成功、跑完没结果」，用户只看到一句没头没尾的失败，
  // 所以在这里先说清楚缺的是哪一步。
  if (kind === 'video' && isVideoUpscaler(model.id) && !videoReferences.length) {
    sendJson(res, 422, {
      error:
        `模型「${model.id}」是视频超分：需要先连接一段源视频（MP4），它不按提示词生成。`,
      code: 'CHANNEL_SOURCE_VIDEO_REQUIRED',
      channel: channel.id,
      channelLabel: channel.label,
      model: model.id,
      hint: '把「上传视频」或任意视频节点的输出连到超分节点的输入端，再点生成。',
    });
    return true;
  }

  // 图层拆分（ZZAI 的 Seedream 系列，v1.101）必须**恰好一张**待拆图：
  // 没连图时上游会「提交成功、跑完没结果」（凭空画不了图），所以在这里先说清缺什么，
  // 而不是发一个空 images 的请求上去等一次白跑。多连的图也只取第一张（端点只收一张）。
  if (kind === 'image' && isLayerDecompositionModel(model.id) && !images.length) {
    sendJson(res, 422, {
      error: `模型「${model.id}」是图层拆分：需要先连接一张待拆分的图片，它不会凭空画图。`,
      code: 'CHANNEL_LAYER_INPUT_REQUIRED',
      channel: channel.id,
      channelLabel: channel.label,
      model: model.id,
      hint: '把任意图片节点（或上传图片）连到图层拆分节点的输入端，再点生成。',
    });
    return true;
  }

  // 图片超分（ZZAI 的 vosr2-image-upscale，v1.156）：只收恰好一张源图，不读提示词。
  // 没连图时在提交前挡住，别发一个空 images 上去等一次白跑；连多了也说清只收一张。
  if (kind === 'image' && isZzaiImageUpscaler(model.id)) {
    if (!images.length) {
      sendJson(res, 422, {
        error: `模型「${model.id}」是 VOSR2 4K 图片超分：需要先连接一张源图片（它不会凭空画图）。`,
        code: 'CHANNEL_SOURCE_IMAGE_REQUIRED',
        channel: channel.id,
        channelLabel: channel.label,
        model: model.id,
        hint: '把任意图片节点（或上传图片）连到超分节点的输入端，再点生成。',
      });
      return true;
    }
    if (images.length > 1) {
      sendJson(res, 422, {
        error: `模型「${model.id}」是 VOSR2 4K 图片超分：一次只超分一张图（现在连了 ${images.length} 张）。`,
        code: 'CHANNEL_SINGLE_IMAGE_ONLY',
        channel: channel.id,
        channelLabel: channel.label,
        model: model.id,
        hint: '断开多余的图片，只保留一张源图再点生成。',
      });
      return true;
    }
  }

  // 声音克隆（FisherAI 的 `minimax-voice-clone`）：端点要求「恰好一条」参考音频。
  // 没连音频时在提交前就挡住 —— 否则端点只回一句 `requires exactly one audio_url`，
  // 从画布上看不出是「少连了一条线」。
  if (kind === 'audio' && isWorkfisherVoiceCloneModel(model.id)) {
    if (dialect !== 'workfisher') {
      sendJson(res, 422, {
        error:
          `「${model.label ?? model.id}」只能接在 FisherAI（workfisher 方言）通道上：` +
          '它的参考音频要走这家的 /files/upload 换直链，请求体也是这家的形状。',
        code: 'CHANNEL_VOICE_CLONE_DIALECT',
        channel: channel.id,
        channelLabel: channel.label,
        model: model.id,
        hint: '到「设置 → 自定义通道」把这条模型挪到 FisherAI 通道（Base URL 填 https://api.work-fisher.com/v1）。',
      });
      return true;
    }
    if (!audioReferences.length) {
      sendJson(res, 422, {
        error: '声音克隆需要先连接一段参考音频（10 秒以上的清晰人声），它不会凭空克隆。',
        code: 'CHANNEL_VOICE_SAMPLE_REQUIRED',
        channel: channel.id,
        channelLabel: channel.label,
        model: model.id,
        hint: '把「上传音频」或任意音频节点的输出连到克隆节点的输入端，再点生成。',
      });
      return true;
    }
  }

  // 语音合成（ZZAI 的 MiniMax Speech 2.8，v1.109）：提示词就是**台词本身**，端点对区间外
  // 直接 400（`prompt length must be between 5 and 10000 characters`）。提交前挡住，
  // 省得用户对着一句 HTTP 400 猜是不是模型/通道坏了。
  if (kind === 'audio' && isZzaiSpeechModel(model.id)) {
    const profile = zzaiAudioProfile(model.id);
    const min = profile?.minPromptChars ?? 5;
    const max = profile?.maxPromptChars ?? 10000;
    const text = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
    if (text.length < min || text.length > max) {
      sendJson(res, 422, {
        error:
          `「${model.label ?? model.id}」是语音合成：提示词就是台词本身，长度必须在 ${min}–${max} 字之间` +
          `（现在是 ${text.length} 字）。`,
        code: 'CHANNEL_SPEECH_TEXT_INVALID',
        channel: channel.id,
        channelLabel: channel.label,
        model: model.id,
        hint: '把要念的台词写进提示词（不是描述音色）；音色在节点的「高级设置 → 音色」里选。',
      });
      return true;
    }
  }

  /**
   * 请求体由 buildChannelPayload 拼；它会在「参数根本发不出去」时抛 ChannelRequestError
   * （例：声音克隆的 custom_voice_id 格式不合规）。这类错误必须在提交前回给界面 ——
   * 让它冒到外层会变成一条未处理异常，用户只看到节点转圈或整条连接断掉。
   */
  let plan: ChannelRequestPlan;
  try {
    plan = buildChannelRequest({
      channel,
      model,
      kind,
      body,
      images,
      videos,
      audios,
      ...(mjTask ? { mjTask } : {}),
    });
  } catch (error) {
    if (error instanceof ChannelRequestError) {
      sendJson(res, error.status, {
        error: error.message,
        code: error.code,
        ...(error.hint ? { hint: error.hint } : {}),
        channel: channel.id,
        channelLabel: channel.label,
        model: model.id,
      });
      return true;
    }
    throw error;
  }
  const authHeader: Record<string, string> = channel.apiKey
    ? { authorization: `Bearer ${channel.apiKey}` }
    : {};
  const noticeTask = (taskId: string) => {
    deps.onRemoteTask?.({
      ...(typeof body?.nodeId === 'string' && body.nodeId ? { nodeId: body.nodeId } : {}),
      taskId,
      channelId: channel.id,
      model: model.id,
    });
  };
  const fail = (error: ChannelAttemptError): true => {
    sendJson(res, error.status, {
      error: error.message,
      code: error.code,
      ...(error.hint ? { hint: error.hint } : {}),
      ...(error.endpoint ? { endpoint: error.endpoint } : {}),
      ...(error.taskId ? { taskId: error.taskId } : {}),
      ...(error.taskPending !== undefined ? { taskPending: error.taskPending } : {}),
      channel: channel.id,
      channelLabel: channel.label,
      model: model.id,
      channelDialect: plan.dialect,
    });
    return true;
  };

  const first = await postChannelRequest({ plan, kind, channel, fetcher, authHeader });
  if (!first.ok) return fail(first.error);
  const settled = await resolveChannelResult({
    kind,
    channel,
    response: first.response,
    plan,
    fetcher,
    authHeader,
    onTaskId: noticeTask,
  });
  if (!settled.ok) return fail(settled.error);

  /** Midjourney：这次（父）任务号 —— 落盘时写进每张图的 sidecar，供下一张图做二次动作。 */
  const mjTaskId = settled.taskId;
  const normalized = normalizeChannelCompletedResult({
    kind,
    channel,
    model,
    dialect: plan.dialect,
    parsed: settled.parsed,
    raw: settled.raw,
    body,
    ...(mjTaskId ? { taskId: mjTaskId } : {}),
  });
  let parsed = normalized.parsed;
  let raw = normalized.raw;
  const layerStack = normalized.layerStack;
  if (plan.dialect === 'midjourney' && !collectResultRefs(parsed).length) {
    return fail({
      status: 502,
      code: 'CLOUD_RESULT_UNRECOGNIZED',
      ...(mjTaskId ? { taskId: mjTaskId, taskPending: true } : {}),
      message:
        `通道「${channel.label}」的 Midjourney 任务已结束，但响应里既没有 image_urls 也没有 grid_image_url` +
        '（可能是上游还在收尾，稍后点「重新获取」查询原任务；不要重复生成）。',
      endpoint: plan.endpoint,
    });
  }

  // 视频超分一个任务只处理一段源视频：生成数量 > 1 也不该真的提交多次
  // （每次都会按秒计费，而同一个源视频再超分一次没有意义）。
  // 图层拆分同理：一次请求就产出「1 张底图 + 最多 16 个图层」并按**实际输出张数**计费
  // （2026-11-21 实测 11 张 ¥1.232），「生成数量」在这条路上等于「把同一张图拆 N 遍、付 N 次钱」。
  // GPT Image「g」系（2.5 三档 + 2.6 低价版）再同理：端点 n 固定 1，「张数」只可能是重复付费提交。
  const singleShot =
    kind === 'text' ||
    (kind === 'video' && isVideoUpscaler(model.id)) ||
    (kind === 'image' && isLayerDecompositionModel(model.id)) ||
    // Suno 音乐：一次任务固定出 2 首、按任务计费 —— 「生成数量」再提交一次就是多付一次钱。
    (kind === 'audio' && isSunoMusicModel(model.id)) ||
    // GPT Image「g」系：端点 n 只收 1（n=2 是 400），「生成数量」不能变成多次付费提交
    (kind === 'image' && isZzaiGptImageModel(model.id)) ||
    // Nano Banana 同理（n 只收 1，按张计费）：旧节点上残留的 generateCount>1 也只提交一次
    (kind === 'image' && isZzaiNanoBananaModel(model.id)) ||
    // Nano Banana 3：每次固定 1 张（旧 NB 与它同属按张计费），同样不能按生成数量重复提交
    (kind === 'image' && isZzaiNanoBanana3Model(model.id)) ||
    // VOSR2 4K 图片超分同理：一个任务固定 1 张，按次 ¥0.10，repeat 提交就是重复扣费
    (kind === 'image' && isZzaiImageUpscaler(model.id));
  const wanted = singleShot ? 1 : channelRequestCount(body);
  // 魔搭与 FisherAI 都不认「一次多张」：魔搭忽略 n，FisherAI 的低价扩展版一个任务只回一张；
  // ZZAI 的这批工作流同样是一任务一结果（n 不参与），所以叫了几张就真的提交几次，再合并 ——
  // 不能让「生成数量」那个控件空转。百炼 Qwen-Image 同步编辑口同理（不发 n，一次一张）。
  if (
    (plan.dialect === 'modelscope' || plan.dialect === 'workfisher' || plan.dialect === 'zhenzhen' ||
      (plan.dialect === 'dashscope' && plan.sync === true)) &&
    wanted > 1
  ) {
    const urls: string[] = [];
    const b64: string[] = [];
    collectInto(parsed, urls, b64, kind);
    // 只补「还差几张」：万一某个模型一次就回了多张，别再画蛇添足多提交
    const missing = Math.max(0, wanted - (urls.length + b64.length));
    const rest = await Promise.all(
      Array.from({ length: missing }, () =>
        submitChannelOnce({ plan, kind, channel, fetcher, authHeader, onTaskId: noticeTask }),
      ),
    );
    const failures = rest.filter((item) => !item.ok) as Array<{ ok: false; error: ChannelAttemptError }>;
    for (const item of rest) {
      if (item.ok) collectInto(item.parsed, urls, b64, kind);
    }
    if (!urls.length && !b64.length) {
      return fail(
        failures[0]?.error ?? {
          status: 502,
          code: 'CLOUD_RESULT_UNRECOGNIZED',
          message: `云端通道「${channel.label}」没有产出任何结果素材。`,
        },
      );
    }
    parsed = mergeChannelResults(urls, b64);
    raw = JSON.stringify(parsed);
    if (failures.length) {
      console.warn(
        `[aifisher-canvas] 通道「${channel.label}」按次提交 ${wanted} 次，其中 ${failures.length} 次失败` +
          `（仍然返回 ${urls.length + b64.length} 张）：${failures.map((item) => item.error.message).join(' / ')}`,
      );
    }
  }

  return finishCloudResponse(kind, parsed, raw, res, deps, {
    body,
    provider: 'cloud',
    model: model.id,
    ...(mjTaskId ? { taskId: mjTaskId } : {}),
    channel: { id: channel.id, label: channel.label, dialect: plan.dialect },
    ...(layerStack ? { layerStack } : {}),
    // 父任务号写进每张结果的 sidecar：下一张图（upscale / variation / …）靠它认出这一格
    ...(normalized.mj ? { mj: normalized.mj } : {}),
  });
}

/** 「提交一次 + 轮询到收尾」，供按次提交的方言复用。 */
async function submitChannelOnce(input: {
  plan: ChannelRequestPlan;
  kind: CloudKind;
  channel: CloudChannel;
  fetcher: typeof fetch;
  authHeader: Record<string, string>;
  onTaskId?: (taskId: string) => void;
}): Promise<{ ok: true; parsed: unknown } | { ok: false; error: ChannelAttemptError }> {
  const posted = await postChannelRequest(input);
  if (!posted.ok) return posted;
  const settled = await resolveChannelResult({ ...input, response: posted.response });
  if (!settled.ok) return settled;
  return { ok: true, parsed: settled.parsed };
}

/**
 * 轮询异步任务直到收尾（或超时/失败）。
 *
 * 间隔 2s 起、每次 ×1.5、上限 6s；总预算取通道的超时（默认 15 分钟）——
 * 与「视频动辄十几分钟」的现实一致，且不给宿主进程留下无限轮询。
 */
async function pollChannelTask(input: {
  kind: CloudKind;
  channel: CloudChannel;
  taskId: string;
  /** 提交时用的地址：FisherAI 的轮询地址就是「提交地址 + /{task_id}」。 */
  submitUrl?: string;
  fetcher: typeof fetch;
  authHeader: Record<string, string>;
}): Promise<{ parsed: unknown; raw: string } | { error: ChannelAttemptError }> {
  const { kind, channel, taskId, fetcher, authHeader } = input;
  const poll = channelTaskPoll({
    channel,
    kind,
    taskId,
    ...(input.submitUrl ? { submitUrl: input.submitUrl } : {}),
  });
  const budgetMs = Math.min(Math.max(channel.timeoutMs, 60_000), 1_800_000);
  const startedAt = Date.now();
  const deadline = startedAt + budgetMs;
  let interval = 2_000;
  /**
   * 连续失败几次才认输。
   *
   * 为什么要有这个：轮询 GET 偶发**把长连接挂住或直接掐断**（2026-10-17 实测 FisherAI 的
   * `/image/generations/{id}`：第一次 30s 超时、下一次就正常回 SUCCESS）。这既不是「任务失败」
   * 也不是「端点不可达」，只是那一次请求没回来 —— 一次失败就放弃，会把一个正在跑、
   * 已经在计费的任务判成失败，而且用户看到的是一句没法处理的 `fetch failed`。
   */
  const MAX_POLL_FAILURES = 8;
  let failures = 0;
  for (;;) {
    if (Date.now() > deadline) {
      return {
        error: {
          status: 504,
          code: 'CHANNEL_TASK_TIMEOUT',
          taskId,
          taskPending: true,
          message:
            `云端通道「${channel.label}」的任务在 ${Math.round(budgetMs / 1000)}s 内没结束` +
            `（任务号 ${taskId}）。可以稍后到端点后台看它是否还在跑。`,
        },
      };
    }
    await new Promise((done) => setTimeout(done, interval));
    interval = Math.min(Math.round(interval * 1.5), 6_000);
    let response: Response;
    try {
      response = await fetcher(poll.url, {
        method: 'GET',
        headers: { ...poll.headers, ...authHeader },
        // 20s：单次查询不该占着预算；慢了就当这一次没回来，下一轮再问
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      failures += 1;
      const reason = describeFetchFailure(error);
      if (failures >= MAX_POLL_FAILURES) {
        return {
          error: {
            status: 502,
            code: 'CLOUD_UNREACHABLE',
            taskId,
            taskPending: true,
            message:
              `查询云端通道「${channel.label}」的任务状态连续 ${failures} 次失败：${reason}` +
              `（任务号 ${taskId}，可能还在跑；它已经计费，别急着重发）。`,
          },
        };
      }
      console.warn(
        `[aifisher-canvas] 通道「${channel.label}」轮询第 ${failures} 次失败，稍后重试：${reason}`,
      );
      continue;
    }
    const read = await readUpstreamBody(response);
    if (!response.ok) {
      // 有些端点在任务跑完后会把 /tasks/{id} 变成 404/"task not found"：这时只要最后一次
      // 响应里**有结果素材**就当成功（魔搭实测过一次这种情况），否则如实报错。
      if (collectResultRefs(read.parsed).length) return read;
      // 5xx / 429 是网关侧的抖动，跟「这一次没回来」一样按可重试处理
      if (response.status >= 500 || response.status === 429) {
        failures += 1;
        if (failures < MAX_POLL_FAILURES) {
          console.warn(
            `[aifisher-canvas] 通道「${channel.label}」轮询拿到 HTTP ${response.status}，稍后重试`,
          );
          continue;
        }
      }
      return {
        error: {
          status: 502,
          code: 'CLOUD_UPSTREAM_ERROR',
          taskId,
          taskPending: response.status !== 404,
          message: `查询云端通道「${channel.label}」的任务状态失败（HTTP ${response.status}）：${upstreamErrorMessage(read.parsed, read.raw, response.status)}`,
        },
      };
    }
    failures = 0;
    const status = channelTaskState(read.parsed);
    if (status.state === 'succeeded') return read;
    if (status.state === 'failed') {
      const reason = channelTaskError(read.parsed);
      /**
       * 「上游拉不到我们给的图」是这家端点最常见的一种失败：素材先 POST /files/upload 换成了
       * 它自己图床上的签名直链，再由**上游模型**去下载 —— 图太大/图床慢就会超时
       * （2026-11-21 实测：8.8MB 的图失败、722KB 的同款图 62 秒成功，两者请求体完全一样）。
       * 端点只回一句「File processing failed due to a timeout while downloading the image」，
       * 从画布这边看不出该改什么，所以在这里补一句人话。
       */
      const downloadTimeout = /timeout while downloading|下载图片时超时/i.test(reason ?? '');
      // Midjourney 的 MODAL 是「任务在等补参数」（局部重绘要先给 mask）；画布不接二次补参，
      // 照通用文案说「端点没给原因」会让人以为任务挂了。
      const modal = /^modal$/i.test(status.raw.trim());
      return {
        error: {
          status: 502,
          code: 'CHANNEL_TASK_FAILED',
          taskId,
          taskPending: false,
          message: modal
            ? `云端通道「${channel.label}」的任务停在 MODAL（等待补参数，画布不支持二次补参）` +
              `（任务号 ${taskId}）。`
            : `云端通道「${channel.label}」的任务失败${reason ? `：${reason}` : '（端点没给原因）'}。`,
          ...(downloadTimeout
            ? {
                hint:
                  '上游下载我们给它的参考图超时了（图太大或图床慢）：换一张小一点的图' +
                  '（几 MB 以内最快），或稍后重试。这次任务失败不扣费。',
              }
            : {}),
        },
      };
    }
  }
}

/**
 * 「重新获取」：只拿原任务号去上游查结果并落盘，**绝不重新提交生成**。
 *
 * 画布客户端会反复调用它直到终态：202=原任务还在跑/结果还没就绪；200=已取回并落进素材库；
 * 其余=查不了或上游明确失败（taskPending 告诉客户端还能不能再点）。
 * 轮询地址从当前通道配置重新算，不接受客户端传入任意 URL。
 */
export async function handleGenerationRefetch(
  body: Record<string, unknown> | null,
  res: ServerResponse,
  deps: CloudGenerationDeps & { dataDir?: string } = {},
): Promise<boolean> {
  if (body === null) {
    sendJson(res, 422, { error: '请求体不是合法 JSON。', code: 'INVALID_BODY' });
    return true;
  }
  const kindRaw = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
  if (!['image', 'video', 'audio'].includes(kindRaw)) {
    sendJson(res, 422, {
      error: '重新获取只支持图片、视频、音频的异步通道任务。',
      code: 'INVALID_REFETCH_KIND',
    });
    return true;
  }
  const kind = kindRaw as CloudKind;
  const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
  const channelId = typeof body.channelId === 'string' ? body.channelId.trim() : '';
  const modelId = typeof body.model === 'string' ? body.model.trim() : '';
  if (!taskId || taskId.length > 512 || /[\u0000-\u001f\u007f]/.test(taskId) || !channelId) {
    sendJson(res, 422, {
      error: '缺少可用的原任务号或通道信息，无法重新获取。',
      code: 'INVALID_REFETCH_REQUEST',
    });
    return true;
  }
  const channels = deps.dataDir ? await readCloudChannels(deps.dataDir) : [];
  const channel = channels.find((candidate) => candidate.id === channelId);
  if (!channel) {
    sendJson(res, 404, {
      error: `找不到原任务所属的通道「${channelId}」（可能已被删除或改名）。`,
      code: 'CHANNEL_NOT_FOUND',
      taskId,
      taskPending: false,
    });
    return true;
  }
  const model: CloudChannelModel =
    channel.models.find((candidate) => candidate.id === modelId) ??
    ({ id: modelId, kind } as CloudChannelModel);
  const dialect = channelDialect(channel);
  const fetcher = deps.fetcher ?? globalThis.fetch;
  const authHeader: Record<string, string> = channel.apiKey
    ? { authorization: `Bearer ${channel.apiKey}` }
    : {};
  const submitUrl =
    `${channel.baseUrl.replace(/\/+$/u, '')}${channelPath(channel, kind, model.id)}`;
  const poll = channelTaskPoll({ channel, kind, taskId, submitUrl });
  const fail = (error: ChannelAttemptError): true => {
    sendJson(res, error.status, {
      status: 'error',
      error: error.message,
      code: error.code,
      ...(error.hint ? { hint: error.hint } : {}),
      taskId,
      ...(error.taskPending !== undefined ? { taskPending: error.taskPending } : {}),
      channel: channel.id,
      channelLabel: channel.label,
      model: model.id,
      channelDialect: dialect,
    });
    return true;
  };

  let response: Response;
  try {
    response = await fetcher(poll.url, {
      method: 'GET',
      headers: { ...poll.headers, ...authHeader },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return fail({
      status: 502,
      code: 'CLOUD_UNREACHABLE',
      taskId,
      taskPending: true,
      message:
        `暂时查不到云端通道「${channel.label}」的原任务（任务号 ${taskId}）：` +
        `${describeFetchFailure(error)}。没有重新提交；可以稍后再点「重新获取」。`,
    });
  }

  const read = await readUpstreamBody(response);
  const hasRefsAlready = collectResultRefs(read.parsed).length > 0;
  if (!response.ok && !hasRefsAlready) {
    return fail({
      status: 502,
      code: 'CLOUD_UPSTREAM_ERROR',
      taskId,
      // 404 多是一次查询没命中，任务可能仍在；保留重试入口，让用户稍后再点。
      taskPending: true,
      message:
        `查询云端通道「${channel.label}」的原任务失败（HTTP ${response.status}）：` +
        `${upstreamErrorMessage(read.parsed, read.raw, response.status)}`,
    });
  }

  const status = hasRefsAlready
    ? ({ state: 'succeeded', raw: 'SUCCESS' } as const)
    : channelTaskState(read.parsed);
  if (status.state === 'failed') {
    const reason = channelTaskError(read.parsed);
    return fail({
      status: 502,
      code: 'CHANNEL_TASK_FAILED',
      taskId,
      taskPending: false,
      message:
        `云端通道「${channel.label}」的原任务已失败${reason ? `：${reason}` : '（端点没给原因）'}。` +
        '这是上游给出的终态，重新获取不会改变结果；如需继续请重新生成。',
    });
  }
  if (status.state === 'running') {
    sendJson(res, 202, {
      status: 'pending',
      taskId,
      taskPending: true,
      message: `原任务还在生成（任务号 ${taskId}），继续等待…`,
    });
    return true;
  }

  const normalized = normalizeChannelCompletedResult({
    kind,
    channel,
    model,
    dialect,
    parsed: read.parsed,
    raw: read.raw,
    body,
    taskId,
  });
  if (!collectResultRefs(normalized.parsed).length) {
    sendJson(res, 202, {
      status: 'pending',
      taskId,
      taskPending: true,
      message: `原任务已完成，结果链接还在准备（任务号 ${taskId}），继续等待…`,
    });
    return true;
  }
  return finishCloudResponse(kind, normalized.parsed, normalized.raw, res, deps, {
    body: {
      projectId:
        typeof body.projectId === 'string' && body.projectId.trim()
          ? body.projectId.trim()
          : 'default',
      ...(typeof body.nodeId === 'string' && body.nodeId ? { nodeId: body.nodeId } : {}),
      ...(typeof body.prompt === 'string' && body.prompt ? { prompt: body.prompt } : {}),
    },
    provider: 'cloud',
    model: model.id,
    taskId,
    channel: { id: channel.id, label: channel.label, dialect },
    ...(normalized.layerStack ? { layerStack: normalized.layerStack } : {}),
    ...(normalized.mj ? { mj: normalized.mj } : {}),
  });
}

/**
 * 处理 `/api/aifisher/canvas/generate-<kind>`。已处理返回 true。
 *
 * `body` 由调用方读好传进来（restRouter 那边已经有读 body 的统一入口），
 * 这样本模块不必关心 node:http 的流细节，也方便单测。
 * `deps.dataDir` = 画布数据目录（读自配通道表用）；缺省则跳过第 ① 条。
 */
export async function handleCloudGeneration(
  kind: CloudKind,
  body: Record<string, unknown> | null,
  res: ServerResponse,
  deps: CloudGenerationDeps & { dataDir?: string } = {},
): Promise<boolean> {
  if (body === null) {
    sendJson(res, 422, { error: '请求体不是合法 JSON。', code: 'INVALID_BODY' });
    return true;
  }

  // ① 用户自配的 OpenAI 通道：模型名就是端点模型 ID（v1.11，可以有多个通道）
  const modelName = requestedModelName(body);
  let channels: CloudChannel[] = [];
  if (deps.dataDir) {
    channels = await readCloudChannels(deps.dataDir);
    if (channels.length) {
      const resolved = resolveChannelModel(channels, modelName, kind);
      if (resolved) return handleChannelGeneration(kind, body, res, deps, resolved);
      // 名字对不上这个媒体类型、但对得上别的类型 → 明确说是「勾错了类型」，
      // 否则会掉到旧版端点那里拿到一句莫名其妙的 400。对不上任何通道就继续往下走。
      const other = resolveChannelModel(channels, modelName);
      if (other) {
        sendJson(res, 422, {
          error:
            `模型「${other.model.id}」在通道「${other.channel.label}」里登记的是` +
            `${KIND_LABELS[other.model.kind]}模型，不能在${KIND_LABELS[kind]}节点上使用。`,
          code: 'CHANNEL_KIND_MISMATCH',
          model: other.model.id,
          expectedKind: other.model.kind,
          receivedKind: kind,
          channel: other.channel.id,
          channelLabel: other.channel.label,
          hint: '到「设置 → 闭源服务 → OpenAI 通道」把这条模型的类型改成正确的，或换一个节点。',
        });
        return true;
      }
    }
  }

  // ② 目录里标着方舟直连的图片模型先走方舟：它有自己的请求形状（size/image/watermark…），
  // 原样转给自配通道只会拿到方舟的 400。
  if (kind === 'image') {
    const target = findArkImageTarget(body);
    if (target) return handleArkImageGeneration(body, res, deps, target);
  }

  // ③ 方舟视频（Seedance）走异步任务接口：提交 → 轮询 → 结果落素材库（见 arkVideoProvider）。
  if (kind === 'video') {
    const target = findArkVideoTarget(body);
    if (target) return handleArkVideoGeneration(body, res, deps, target);
  }

  // 没配通道、也不是方舟直连：如实说清楚去哪儿配（旧版单端点 AIFISHER_CLOUD_BASE_URL 已在
  // v1.13 移除，这里不再兜底转发）。
  sendJson(res, 501, {
    error:
      '云端模型生成未配置：画布可以继续用本地 ComfyUI 工作流。' +
      '要启用云端模型，请在「设置 → 闭源服务 → OpenAI 通道」里添加通道并勾选模型；' +
      '用火山方舟（豆包）直连则只需填 ARK_API_KEY。',
    code: 'CLOUD_NOT_CONFIGURED',
    ...(modelName ? { model: modelName } : {}),
    ...(channels.length ? { channels: channels.map((channel) => channel.id) } : {}),
  });
  return true;
}

/** `/api/aifisher/canvas/generate-<kind>` → kind；不是这条路由返回 null。 */
export function cloudKindOfPath(pathname: string): CloudKind | null {
  const match = /^\/api\/aifisher\/canvas\/generate-(image|video|audio|text)$/.exec(pathname);
  if (!match) return null;
  return match[1] as CloudKind;
}

/** 诊断用：云端生成可用性（**不回显密钥**，只回通道名/条数）。 */
export async function cloudGenerationStatus(dataDir: string): Promise<Record<string, unknown>> {
  const channels = await readCloudChannels(dataDir);
  const arkReady = Boolean(readArkConfig().apiKey);
  const usable = channels.filter((channel) => channel.models.length > 0);
  return {
    configured: usable.length > 0 || arkReady,
    channels: channels.map((channel) => ({
      id: channel.id,
      label: channel.label,
      apiKeySet: Boolean(channel.apiKey),
      models: channel.models.length,
    })),
    arkConfigured: arkReady,
    hint:
      usable.length || arkReady
        ? null
        : '在「设置 → 闭源服务 → OpenAI 通道」里添加通道并勾选模型，或填 ARK_API_KEY 用方舟直连。',
  };
}

export type { CloudChannel, CloudChannelModel };
