/**
 * 「云端 OpenAI 通道」多通道存储 + 请求翻译（host 半）。
 *
 * 背景（2026-10-16，用户原话「OpenAI通道我希望可以配置好几个，并且可以选择多条单独模型」）：
 * v1.4 起本插件只支持**一个**通用 OpenAI 兼容端点（`AIFISHER_CLOUD_BASE_URL` + `_API_KEY`），
 * 而模型名只能从 vendor 静态目录里挑，想换成中转站/魔搭（ModelScope）真实的模型 ID 时，
 * 每个目录条目只能存**一个** `MODEL_ID_CUSTOM_*` 覆盖值 —— 多个通道、每个通道多条模型都做不到。
 *
 * 本模块提供：
 *   ① 多通道存储 `<画布数据目录>/cloud-channels.json`（通道 = 名称 + baseUrl + apiKey +
 *      可选按媒体类型的路径覆盖 + **它提供哪些模型**（每条 = 端点真实模型 ID + 画布媒体类型））；
 *   ② 模型名 → 通道 的解析（画布节点上存的名字形如 `魔搭 ModelScope · Qwen/Qwen-Image`；
 *      发给端点的 `model` 字段则是纯模型 ID —— 见 channelModelName 的说明）；
 *   ③ 画布请求 → OpenAI 形状请求的翻译（`{model, prompt, n, size, image…}`），
 *      以及参考图内联（画布存的是本站素材 URL，外部端点访问不到）；
 *   ④ `GET {baseUrl}/models` 探测，供界面**多选**模型。
 *
 * 三条红线：
 *   - 密钥只留在 host：`publicChannel()` 永远只回布尔量，不回 apiKey；
 *   - 通道写盘是原子替换（tmp + rename），坏文件当空处理，不让设置页炸掉；
 *   - 未配置任何通道时**不再有兜底端点**可掉：v1.13 起旧版 `AIFISHER_CLOUD_BASE_URL` 单端点已随
 *     那张设置卡片整体移除，没配通道、也不是方舟直连就如实回 501 `CLOUD_NOT_CONFIGURED`。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { MediaStore } from '../canvas/mediaStore';
import type { CloudKind } from './cloudResult';

/** 通道能提供模型的四种媒体类型（与画布四个 composer 对应）。 */
export const CHANNEL_KINDS: readonly CloudKind[] = Object.freeze([
  'image',
  'video',
  'audio',
  'text',
]);

export interface CloudChannelModel {
  /** 端点真实模型 ID（发给端点的 `model` 字段就是它）。 */
  id: string;
  kind: CloudKind;
  /** 可选：这条模型在画布上的名字（缺省 = `${通道名} · ${id}`）。 */
  label?: string;
}

/**
 * 「请求方言」：同一件事各家写的字段名不一样，翻译时要按方言来。
 *
 * 分歧点不止一个，而且**都会静默出错**（2026-10-17 实测 / 2026-10-17 校对上游 relayProvider.js）：
 *   - 参考图放哪个字段：OpenAI 形状是 `image`，魔搭 API-Inference 认 `image_url`（数组）。
 *     魔搭**不报错**，只是把 `image` 丢掉、按纯文生图跑，于是「图片编辑」变成「重新画一张」。
 *   - FisherAI（api.work-fisher.com）那一套既不是 OpenAI 的 `/images/generations` 也不是
 *     `1024x576` 像素串：路径是 `/image/generations`（单数）、宽高比走 `size:"16:9"`、
 *     档位走 `resolution:"1k"`，而且是**异步任务网关**（提交拿 task_id → 轮询 `/image/generations/{id}`）。
 *     参考素材只收**公网直链**（先 POST /files/upload 换链接），data URL 一律不收。
 *   - Midjourney（同一个 work-fisher 网关的 `/v1/midjourney/*`）又是另一套：路径是
 *     `/midjourney/generations`（计费 SKU 由路径决定，`body.model` 不参与路由）、任务号在
 *     `data[0].task_id`、轮询 `/midjourney/tasks/{id}`、收尾给 `image_urls`（4 张）+ `grid_image_url`。
 *     一个任务固定出 4 张候选，`n` 传了也无效。
 */
export type ChannelDialect =
  | 'openai'
  | 'modelscope'
  | 'workfisher'
  | 'dashscope'
  | 'midjourney'
  | 'zhenzhen'
  | 'ecloud';

export const CHANNEL_DIALECTS: readonly ChannelDialect[] = Object.freeze([
  'openai',
  'modelscope',
  'workfisher',
  'dashscope',
  'midjourney',
  'zhenzhen',
  'ecloud',
]);

export const CHANNEL_DIALECT_LABELS: Readonly<Record<ChannelDialect, string>> = Object.freeze({
  openai: 'OpenAI 兼容',
  modelscope: '魔搭 ModelScope',
  workfisher: 'FisherAI（work-fisher）',
  dashscope: '阿里云百炼（DashScope）',
  midjourney: 'Midjourney（/v1/midjourney）',
  zhenzhen: 'ZZAI 真真AI（api.seedance.nz）',
  ecloud: '移动云 MoMA（cmecloud）',
});

/**
 * Midjourney 的 16 个动作（SKU）—— **计费按路径决定**，请求体里的 `model` 不参与路由。
 *
 * 来由（2026-12-01，用户给了 ZZAI 的定价页 `https://www.zzai.app/pricing?kind=image&vendor=Midjourney`）：
 * 这家把每个 MJ 动作各做成一条模型（`midjourney-imagine` / `midjourney-upscale` / …），
 * 而接口形状与 FisherAI 的 `/v1/midjourney/*` **完全一致**（两家同一套上游），所以并到同一套方言里。
 *
 * 提交路径：`POST {base}/midjourney/generations[/{action}]`（不带 action = imagine）；
 * 轮询：`GET {base}/midjourney/tasks/{task_id}`。真机探针（免费、不建任务）确认：
 *   - `/midjourney/generations` 空 body → 400 `prompt is required`（路由在）；
 *   - `/midjourney/generations/upscale` 空 body → 400 `task_id is required`（**动作路由在**）；
 *   - 动作路径**没有** `/estimate` 变体（404），所以别拿预估接口去验动作。
 *
 * 参数表逐条照 seedance 的 `llms.txt`（MJ 专节）抄：
 *   imagine          prompt 必填；image_urls 可选（垫图）
 *   blend            image_urls 2–4 张，**不支持 prompt**
 *   edits            prompt + image_urls（整图改写）
 *   upscale / variation / high-variation / low-variation
 *                    task_id + index（四宫格第几张），或 task_id + custom_id
 *   reroll           task_id（整格重抽，不需要 index）
 *   zoom             task_id（+ zoom_ratio / index 可选）
 *   pan              task_id + direction（left/right/up/down）
 *   remix-strong / remix-subtle
 *                    task_id + index + prompt（改词重塑，分强弱两档）
 *   describe         1 张图 → **文字**（同步返回），画布图像节点用不上
 *   inpaint          提交后进 MODAL，要再调 modal 补 mask —— 画布不接二次补参
 *   modal            同上（补 mask + prompt）
 *   video            产出 mp4，画布视频节点这条路没接
 */
export interface MidjourneyActionSpec {
  /** 端点模型 id（= SKU 名）。 */
  id: string;
  /** 路径尾段；空串 = `/midjourney/generations`（imagine）。 */
  action: string;
  /** 画布上的中文名（设置页与错误文案都用它）。 */
  label: string;
  /** 提示词：必填 / 可选 / 不收（收了会被无视或 400）。 */
  prompt: 'required' | 'optional' | 'forbidden';
  /** 参考图张数区间（0 = 不收图）。 */
  images: readonly [number, number];
  /** 需要上一格 MJ 任务的 `task_id`。 */
  taskId: boolean;
  /** 需要 `index`（四宫格里的第几张，1–4）。 */
  index: boolean;
  /** 需要 `direction`（pan 专用）。 */
  direction: boolean;
  /** 支持 `zoom_ratio`（zoom 专用）。 */
  zoomRatio: boolean;
  /** 一句话说清它和别的动作的区别（设置页/文档共用）。 */
  note: string;
  /**
   * 画布图像节点**能不能**用它：false = 这条动作的产出不是「一张图」或者需要画布没有的二段式交互，
   * 勾了也只会在提交前被 422 挡下（附 `unsupported` 里那句人话）。
   */
  canvas: boolean;
  unsupported?: string;
}

export const MIDJOURNEY_ACTION_SPECS: readonly MidjourneyActionSpec[] = Object.freeze([
  {
    id: 'midjourney-imagine',
    action: '',
    label: 'Imagine 文生图',
    prompt: 'required',
    images: [0, 13],
    taskId: false,
    index: false,
    direction: false,
    zoomRatio: false,
    note: '提示词出图；垫图（image_urls）走 iw / cref / sref 这几个权重。一个任务固定 4 张候选。',
    canvas: true,
  },
  {
    id: 'midjourney-blend',
    action: 'blend',
    label: 'Blend 多图融合',
    prompt: 'forbidden',
    images: [2, 4],
    taskId: false,
    index: false,
    direction: false,
    zoomRatio: false,
    note: '把 2–4 张图融成一张，纯靠图，**不收提示词**；比例优先 size（自由）> dimensions（SQUARE/PORTRAIT/LANDSCAPE）。',
    canvas: true,
  },
  {
    id: 'midjourney-edits',
    action: 'edits',
    label: 'Edits 整图编辑',
    prompt: 'required',
    images: [1, 8],
    taskId: false,
    index: false,
    direction: false,
    zoomRatio: false,
    note: '在已有图上按提示词整张改写（背景替换、风格迁移），不是局部重绘；出 4 张候选。',
    canvas: true,
  },
  {
    id: 'midjourney-upscale',
    action: 'upscale',
    label: 'Upscale 放大单张',
    prompt: 'forbidden',
    images: [0, 0],
    taskId: true,
    index: true,
    direction: false,
    zoomRatio: false,
    note: '把四宫格里第 N 张放大成单图（相当于点 U1–U4）。index 不给就按连线图所在的那一格。',
    canvas: true,
  },
  {
    id: 'midjourney-variation',
    action: 'variation',
    label: 'Variation 弱变体',
    prompt: 'forbidden',
    images: [0, 0],
    taskId: true,
    index: true,
    direction: false,
    zoomRatio: false,
    note: '对四宫格第 N 张生成「弱变体」（V1–V4），构图基本不动、细节重排；出 4 张候选。',
    canvas: true,
  },
  {
    id: 'midjourney-high-variation',
    action: 'high-variation',
    label: 'High Variation 大幅变体',
    prompt: 'forbidden',
    images: [0, 0],
    taskId: true,
    index: true,
    direction: false,
    zoomRatio: false,
    note: '对已放大单图做「强变体」（Vary Strong）：主题保留、构图与风格大幅变化。',
    canvas: true,
  },
  {
    id: 'midjourney-low-variation',
    action: 'low-variation',
    label: 'Low Variation 微调变体',
    prompt: 'forbidden',
    images: [0, 0],
    taskId: true,
    index: true,
    direction: false,
    zoomRatio: false,
    note: '对已放大单图做「弱变体」，行为与 Variation 相同、只是计费 key 不同。',
    canvas: true,
  },
  {
    id: 'midjourney-reroll',
    action: 'reroll',
    label: 'Reroll 重抽一格',
    prompt: 'forbidden',
    images: [0, 0],
    taskId: true,
    index: false,
    direction: false,
    zoomRatio: false,
    note: '拿父任务的提示词整格重抽 4 张（等价 🔄），不需要 index。',
    canvas: true,
  },
  {
    id: 'midjourney-zoom',
    action: 'zoom',
    label: 'Zoom Out 扩图',
    prompt: 'forbidden',
    images: [0, 0],
    taskId: true,
    index: false,
    direction: false,
    zoomRatio: true,
    note: '把画面向外扩、原图留中间（Outpaint）；可给 zoom_ratio（2 / 1.5 这类）。',
    canvas: true,
  },
  {
    id: 'midjourney-pan',
    action: 'pan',
    label: 'Pan 平移扩图',
    prompt: 'forbidden',
    images: [0, 0],
    taskId: true,
    index: false,
    direction: true,
    zoomRatio: false,
    note: '向指定方向接图扩画（left/right/up/down），可连续 pan 拼全景；仅 v6/v6.1/v7/v8.x/niji6。',
    canvas: true,
  },
  {
    id: 'midjourney-remix-strong',
    action: 'remix-strong',
    label: 'Remix 强重塑',
    prompt: 'required',
    images: [0, 0],
    taskId: true,
    index: true,
    direction: false,
    zoomRatio: false,
    note: 'v8 操作面板的「重塑」：在父图上按新提示词重画，强档改动大。',
    canvas: true,
  },
  {
    id: 'midjourney-remix-subtle',
    action: 'remix-subtle',
    label: 'Remix 弱重塑',
    prompt: 'required',
    images: [0, 0],
    taskId: true,
    index: true,
    direction: false,
    zoomRatio: false,
    note: '同上的弱档：保留更多原图特征。',
    canvas: true,
  },
  {
    id: 'midjourney-describe',
    action: 'describe',
    label: 'Describe 图生文',
    prompt: 'forbidden',
    images: [1, 1],
    taskId: false,
    index: false,
    direction: false,
    zoomRatio: false,
    note: '一张图反推提示词，同步返回文字（不进任务队列）。',
    canvas: false,
    unsupported: 'Describe 的产出是**文字提示词**，不是图片；画布图像节点只收图。要反推提示词请用文本节点 + 视觉模型。',
  },
  {
    id: 'midjourney-inpaint',
    action: 'inpaint',
    label: 'Inpaint 局部重绘',
    prompt: 'forbidden',
    images: [0, 0],
    taskId: true,
    index: true,
    direction: false,
    zoomRatio: false,
    note: '局部重绘第一步：提交后任务停在 MODAL，等 mask。',
    canvas: false,
    unsupported: 'Inpaint 是两段式（先进 MODAL，再用 Modal 补 mask + 提示词），画布不接二次补参；请在 Midjourney 网页上做局部重绘。',
  },
  {
    id: 'midjourney-modal',
    action: 'modal',
    label: 'Modal 补参数',
    prompt: 'optional',
    images: [0, 0],
    taskId: true,
    index: false,
    direction: false,
    zoomRatio: false,
    note: '给 MODAL 状态的局部重绘任务补 mask + 提示词。',
    canvas: false,
    unsupported: 'Modal 要给的是 mask 图（`mask_url`）与提示词、且必须接在一个 MODAL 任务后面，画布没有这条链路。',
  },
  {
    id: 'midjourney-video',
    action: 'video',
    label: 'Video 图生视频',
    prompt: 'forbidden',
    images: [0, 1],
    taskId: false,
    index: false,
    direction: false,
    zoomRatio: false,
    note: 'MJ 的图生视频（固定 FAST，约 5s），首帧给 image_urls 或复用 imagine 的 task_id。',
    canvas: false,
    unsupported: 'Video 的产出是 mp4，需要挂在视频节点上；Midjourney 方言目前只翻了图像这一条路。',
  },
]);

const MIDJOURNEY_SPEC_BY_ID: ReadonlyMap<string, MidjourneyActionSpec> = new Map(
  MIDJOURNEY_ACTION_SPECS.map((spec) => [spec.id, spec]),
);

/** 该模型 id 是不是一条 Midjourney 动作（不认识的回 null = 按老路径当 imagine 处理）。 */
export function midjourneyActionSpec(modelId: unknown): MidjourneyActionSpec | null {
  if (typeof modelId !== 'string') return null;
  return MIDJOURNEY_SPEC_BY_ID.get(modelId.trim().toLowerCase()) ?? null;
}

/**
 * 这条 MJ 模型该 POST 到哪：imagine 是 `/midjourney/generations`，
 * 其余动作是 `/midjourney/generations/{action}`（**计费 SKU 由路径决定**）。
 */
export function midjourneySubmitPath(baseUrl: string, modelId: unknown): string {
  const spec = midjourneyActionSpec(modelId);
  const base = baseUrl.replace(/\/+$/u, '');
  return `${base}/midjourney/generations${spec?.action ? `/${spec.action}` : ''}`;
}

/**
 * 百炼 / DashScope 系的异步图像任务网关（2026-11-11 用户给的
 * `kling/kling-v3-omni-image-generation` curl 就是这套）。
 *
 * 它和前面三套方言**没有一处相同**：提交路径是
 * `/api/v1/services/aigc/image-generation/generation`、请求体是
 * `{model, input:{messages:[{role,content:[{text}|{image}]}]}, parameters:{n,aspect_ratio,resolution}}`、
 * 必须带 `X-DashScope-Async: enable`、任务号埋在 `output.task_id`、
 * 轮询 `GET /api/v1/tasks/{id}`、结果在 `output.choices[0].message.content[].image`。
 * 少一处都是 400 / 空结果，且报错信息不会告诉你少的是哪一处。
 *
 * 覆盖三类地址：官方 `dashscope.aliyuncs.com`、按业务空间分域的
 * `{WorkspaceId}.cn-beijing.maas.aliyuncs.com`、以及同协议的千问云镜像
 * `cn-beijing.maas.qianwenaiapi.com`。
 */
const DASHSCOPE_HOST_PATTERN =
  /(?:^|\.)(?:dashscope(?:-intl)?\.aliyuncs\.com|maas\.aliyuncs\.com|(?:dashscope|bailian|maas)\.(?:qianwenai|qianwenaiapi)\.com)$/;

/**
 * ZZAI 真真AI（`www.zzai.app` 的开发者 API，域名 `api.seedance.nz`）。
 *
 * 2026-11-21 用户给的是价格页 `/pricing?tag=comfyui` 上的 MiniMax H3 ComfyUI 系列
 * （`minimax-h3-comfyui-max` / `-max-10020`「WF漫剧版」/ `-max-10021`「JY特调」/
 * `-wuxi` 武戏 / `-wenxi` 文戏 / `-charswap` 角色替换）。它们走的是**旧版异步任务端点**
 * `POST /v1/video/generations`（单数 video）→ 轮询 `GET /v1/video/generations/{id}`，
 * 回执是 `{code:'success', data:{task_id, status, result_url, data:{content:{video_url}}}}`，
 * 与 FisherAI 那套**同形**；官方另外还有一个 `POST /v2/video_generation`（MiniMax V2 原生格式，
 * 任务号 `task_id`、结果 `task.content.url`），画布先接前者。
 *
 * 三处与 FisherAI 不同、照抄 FisherAI 会静默出错的地方：
 *   ① `seconds` 的合法区间按模型不同（通用 3–15、武戏/文戏 5–15），超区间是**提交即拒**；
 *   ② `metadata.resolution` 只收 480p/608p/768p/896p/1088p/1280p/1440p 这类**按短边**的档位，
 *      2026-12-19 起通用档（-max）还多一档 `2k`；画布上的 `720p`/`1080p` 不在表里，原样发上去就是 400；
 *   ③ ComfyUI 通用档（`-max`）的 `metadata.ratio` 只有 16:9 / 9:16，画布给的 1:1、4:3 一律要被夹。
 */
const ZHENZHEN_HOST_PATTERN = /(?:^|\.)(?:seedance\.nz|zzai\.app|openzhenzhen\.com)$/;

/**
 * 按地址猜方言：魔搭 / FisherAI / 百炼 / ZZAI。
 *
 * **`midjourney` 故意不在自动判定里**（2026-11-11 用户原话「帮我再画布接一下 Midjourney 模型」）：
 * 它和 FisherAI 图像/视频**同一个域名、同一个密钥**，唯一的分界是路径 `/v1/midjourney/*`。
 * 按域名猜只会把它判成 workfisher，然后把聊天/图像那套请求体打到 Midjourney 路径上 ——
 * 所以这类通道必须在设置页显式选「Midjourney」，界面上也有「自动 → 判成了哪套」那行小字提醒。
 *
 * **`ecloud` 同样不猜**（2026-12-04 接移动云 MoMA）：同一个 `*.cmecloud.cn` 域名下，
 * Seedance 视频走 `/api/v3/contents/generations/tasks`，而文本/图像走 `/v1`（OpenAI 兼容）；
 * 按域名判成 ecloud 会让文本/图像节点直接 422，判成 openai 又会让视频打到错误路径。
 * 所以这类通道必须显式选方言（设置页有「+ 移动云 MoMA」预设帮你填好）。
 */
export function detectChannelDialect(baseUrl: string): ChannelDialect {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'modelscope.cn' || host.endsWith('.modelscope.cn')) return 'modelscope';
    if (host === 'work-fisher.com' || host.endsWith('.work-fisher.com')) return 'workfisher';
    if (ZHENZHEN_HOST_PATTERN.test(host)) return 'zhenzhen';
    if (DASHSCOPE_HOST_PATTERN.test(host)) return 'dashscope';
  } catch {
    // 地址不合法是 normalizeBaseUrl 的活，这里只负责猜不出来时回 openai
  }
  return 'openai';
}
/** 一条通道**实际**用哪套方言：显式配了就用它，没配就按地址判定。 */
export function channelDialect(channel: Pick<CloudChannel, 'baseUrl' | 'dialect'>): ChannelDialect {
  return channel.dialect ?? detectChannelDialect(channel.baseUrl);
}

export interface CloudChannel {
  /** 稳定 slug：进键名与界面标识。 */
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  /** 按媒体类型覆盖路径；缺省见 DEFAULT_PATHS。 */
  paths: Partial<Record<CloudKind, string>>;
  /** 请求方言；**缺省 = 按 baseUrl 自动判定**（见 detectChannelDialect）。 */
  dialect?: ChannelDialect;
  timeoutMs: number;
  models: CloudChannelModel[];
  createdAt?: number;
  updatedAt?: number;
}

export const DEFAULT_PATHS: Readonly<Record<CloudKind, string>> = Object.freeze({
  image: '/images/generations',
  video: '/videos/generations',
  audio: '/audio/generations',
  text: '/chat/completions',
});

/**
 * 某套方言自己改路径的媒体类型（用户显式填的 `paths` 仍然压过这里）。
 *
 * 只有 FisherAI 需要：图片是 `/image/generations`（**单数** image）、视频是
 * `/video/generations`（**单数** video，2026-10-20 用户给的 minimax-h3-ow-r2v curl）。
 * 照 OpenAI 的复数路径（`/images/generations`、`/videos/generations`）打过去只会拿到网关的 404，
 * 而报错里看不出是路径写错了 —— 实测 `/videos/generations` 就是 404 "Invalid URL"。
 */
const DIALECT_PATHS: Readonly<Partial<Record<ChannelDialect, Partial<Record<CloudKind, string>>>>> =
  Object.freeze({
    workfisher: Object.freeze({
      image: '/image/generations',
      video: '/video/generations',
    }),
    // 百炼的图像路径含 `/api/v1` 前缀（见 dashscopeApiPath：baseUrl 已经带 /api/v1 时不再叠一层）；
    // 文本走它的 OpenAI 兼容模式，路径与 OpenAI 一样是 chat/completions。
    dashscope: Object.freeze({
      text: '/compatible-mode/v1/chat/completions',
    }),
    // Midjourney：计费 SKU 由**路径**决定（`/midjourney/generations` = `midjourney-imagine`），
    // body.model 不参与路由。二次操作（upscale / variation / zoom …）是
    // `/midjourney/generations/{action}`，画布目前只接文生图/垫图这一条。
    midjourney: Object.freeze({
      image: '/midjourney/generations',
    }),
  });

/** FisherAI 换参考图直链的上传路径（挂 baseUrl 之后）。 */
export const WORKFISHER_UPLOAD_PATH = '/files/upload';

/**
 * ZZAI（api.seedance.nz）的 `/v1` 前缀该怎么补。
 *
 * 官方文档写的 Base URL 是**不带 `/v1`** 的 `https://api.seedance.nz`（路径里自带 `/v1`），
 * 而「OpenAI SDK 兼容」那节又让人填 `…/v1`；两边都有人照抄。所以这里自己补：
 * baseUrl 已经带 `/v1` 就原样，不带就补一个（照抄写死 `/v1/...` 会在 `…/v1` 上拼成 `/v1/v1/...`）。
 */
function zhenzhenV1Prefix(baseUrl: string): string {
  return /\/v1$/i.test(baseUrl.replace(/\/+$/u, '')) ? '' : '/v1';
}

/** ZZAI 各媒体类型的提交路径（相对 baseUrl）。 */
export function zhenzhenApiPath(baseUrl: string, kind: CloudKind): string {
  const prefix = zhenzhenV1Prefix(baseUrl);
  if (kind === 'video') return `${prefix}/video/generations`;
  if (kind === 'image') return `${prefix}/image/generations`;
  if (kind === 'audio') return `${prefix}/audio/generations`;
  return `${prefix}/chat/completions`;
}

/** ZZAI 的参考素材上传路径（multipart 的 `file`，回 `{url}`，24 小时有效）。 */
export function zhenzhenUploadPath(baseUrl: string): string {
  return `${zhenzhenV1Prefix(baseUrl)}/files/upload`;
}

/**
 * 一条视频模型在画布上**能选什么**（档位 / 宽高比 / 时长区间 / 素材上限）。
 *
 * 它同时喂两头：host 侧提交前按这些区间夹参数（端点不认识的档位是**提交即拒**，
 * 而且报错里只写 "invalid request"），client 侧按它出模型下拉的可选项
 * （见 `CloudChannelModels.videoEntry`），免得用户选到必然失败的组合。
 */
export interface ChannelVideoProfile {
  /** 该模型真收的档位词（小写 p 档）。 */
  resolutions: string[];
  /** 该模型真收的宽高比。 */
  aspectRatios: string[];
  minSeconds: number;
  maxSeconds: number;
  /**
   * 秒数只能取**等间距的几档**时给步长（v1.118，MiniMax H3 官方 OW 系列 5/10/15）。
   *
   * 这类端点的时长不是区间而是枚举：发 7 会 400（或按未知参数处理）。
   * 两头一起用：client 拿它当滑杆的 `step`（5→10→15 只会停在这三档），
   * host 的 clampSeconds 按 `min + n×step` 吸附（老节点上残留 4/7 这类值也能落地）。
   */
  secondStep?: number;
  maxImages: number;
  maxAudios: number;
  maxVideos: number;
  seed: boolean;
  /**
   * 提示词要不要按 ComfyUI 工作流那套规整（`{image1}` → `<Picture 1>` + 首帧点名）。
   *
   * 缺省 true（ZZAI_H3_PROFILES 那一批工作流没有首帧参数，只能靠提示词点名称呼）。
   * **MiniMax H3 官方 OW 系列显式给 false**：它的 i2v 是原生首帧/尾帧语义（`images[0]`
   * 就是首帧，见官方文档 hailuo-h3-i2v 的 firstFrameUrl / lastFrameUrl 映射），
   * `<Picture n>` 是 ComfyUI 工作流的私有写法，官方模型不认，硬塞进去只会污染提示词。
   */
  pictureMentions?: boolean;
  /**
   * 超分模型（v1.100，Topaz-Upscale）：
   *   - `qualities` 是它自己的「超分模型」词表（Ultra/Max/High/Medium/Low），画布上出一个下拉；
   *   - `upscaler: true` 表示**只收一段源视频**，不要提示词、不要秒数、不要宽高比 ——
   *     时长由上游从源视频读，画布上就不该逼用户填一个它会忽略的数字。
   */
  qualities?: string[];
  defaultQuality?: string;
  upscaler?: boolean;
}

/**
 * ZZAI 上 MiniMax H3 ComfyUI 系列的参数范围（2026-11-21 照 `https://api.seedance.nz/docs/llms.txt`
 * 逐个模型抄的，价格页 `/pricing?tag=comfyui` 上那一排就是它们）。
 *
 * 为什么必须逐条写而不是给一个通用区间：这一家**不同工作流的分辨率词表不一样**
 * （通用档到 2k、漫剧到 1080p、JY特调到 2k、武戏/文戏到 2160p 且多出 704p/928p），
 * 2026-12-19 用户告知「好几个 h3 模型都加上了更高的分辨率」，按价格接口的
 * price_table 实际档位把各模型的更高档位补齐（max 多 1536p；WF漫剧多 1080p；
 * JY特调多 1080p/1088p/1440p/2k；数字人多 768p/1088p/1536p 与 480p）。
 * 时长下限也不一样（武戏/文戏 5 秒起，其余 3 秒起）。少写一条，用户就会撞上
 * 「这个档这个模型不支持」的 400，而面板上看不出是哪一层的问题。
 */
const ZZAI_H3_PROFILES: Readonly<Record<string, ChannelVideoProfile>> = Object.freeze({
  'minimax-h3-comfyui-max': Object.freeze({
    // 2026-12-19 用户告知又开了一档 2K（端点校验也认 2k；本族一直用小写档位词，转档逻辑按小写比对）。
    // 同日午后按价格接口 price_table 补 1536p（与 1440p/2k 同价）。
    resolutions: ['480p', '608p', '768p', '896p', '1088p', '1280p', '1440p', '1536p', '2k'],
    aspectRatios: ['16:9', '9:16'],
    minSeconds: 3,
    maxSeconds: 15,
    maxImages: 9,
    maxAudios: 3,
    maxVideos: 0,
    seed: false,
  }),
  'minimax-h3-comfyui-max-10020': Object.freeze({
    // 2026-12-19：price_table 新出现 1080p（与此前 768p 同价）。
    resolutions: ['480p', '608p', '672p', '768p', '1080p'],
    aspectRatios: ['16:9', '9:16'],
    minSeconds: 3,
    maxSeconds: 15,
    maxImages: 6,
    maxAudios: 3,
    maxVideos: 0,
    seed: false,
  }),
  'minimax-h3-comfyui-max-10021': Object.freeze({
    // 2026-12-19：price_table 新出现 1080p/1088p/1440p/2k（与 768p 同价）。
    resolutions: ['480p', '608p', '672p', '768p', '1080p', '1088p', '1440p', '2k'],
    aspectRatios: ['16:9', '9:16'],
    minSeconds: 3,
    maxSeconds: 15,
    maxImages: 9,
    maxAudios: 3,
    maxVideos: 0,
    seed: false,
  }),
  'minimax-h3-comfyui-wuxi': Object.freeze({
    resolutions: ['480p', '704p', '768p', '928p', '1088p', '1440p', '2160p'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    minSeconds: 5,
    maxSeconds: 15,
    maxImages: 9,
    maxAudios: 3,
    maxVideos: 3,
    seed: true,
  }),
  'minimax-h3-comfyui-wenxi': Object.freeze({
    resolutions: ['480p', '704p', '768p', '928p', '1088p', '1440p', '2160p'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4'],
    minSeconds: 5,
    maxSeconds: 15,
    maxImages: 9,
    maxAudios: 3,
    maxVideos: 3,
    seed: true,
  }),
  'minimax-h3-comfyui-charswap': Object.freeze({
    resolutions: ['480p', '768p', '1088p'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    minSeconds: 5,
    maxSeconds: 15,
    maxImages: 9,
    maxAudios: 0,
    maxVideos: 1,
    seed: true,
  }),
  'minimax-h3-comfyui-digital-human': Object.freeze({
    // 2026-12-19：price_table 补齐 480p/768p/1088p/1536p（1536p 为文档里的 2 倍成片档）。
    resolutions: ['480p', '608p', '672p', '768p', '1088p', '1536p'],
    aspectRatios: ['9:16', '16:9'],
    minSeconds: 3,
    maxSeconds: 15,
    maxImages: 1,
    maxAudios: 1,
    maxVideos: 0,
    seed: true,
  }),
  // 按**运行时长**计费的那几个变体：固定 768p 档，参数表另有差异（见文档）。
  'minimax-h3-comfyui-max-10020-token': Object.freeze({
    resolutions: ['768p'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
    minSeconds: 5,
    maxSeconds: 15,
    maxImages: 6,
    maxAudios: 3,
    maxVideos: 0,
    seed: false,
  }),
  'minimax-h3-comfyui-max-10021-token': Object.freeze({
    resolutions: ['768p'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
    minSeconds: 5,
    maxSeconds: 15,
    maxImages: 6,
    maxAudios: 3,
    maxVideos: 1,
    seed: false,
  }),
  'minimax-h3-comfyui-charswap-token': Object.freeze({
    resolutions: ['768p'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    minSeconds: 5,
    maxSeconds: 15,
    maxImages: 5,
    maxAudios: 0,
    maxVideos: 1,
    seed: false,
  }),
  'minimax-h3-comfyui-digital-human-token': Object.freeze({
    resolutions: ['768p'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
    minSeconds: 3,
    maxSeconds: 15,
    maxImages: 1,
    maxAudios: 1,
    maxVideos: 0,
    seed: false,
  }),
});

/**
 * MiniMax H3 **官方（OW）** 系列的参数表（v1.118，2026-12-03 用户给的
 * `https://www.zzai.app/pricing?kind=video&sort=hottest`：要接 `minimax-h3-ow-i2v` 与
 * `minimax-h3-ow-r2v`）。
 *
 * 与上面 ComfyUI 那批的**四处差异**（照 `https://api.seedance.nz/docs/` 的
 * 「Minimax H3 OW / FlashVSR / VOSR2」表，逐条抄）：
 *   ① 时长是**枚举** 5 / 10 / 15 秒，不是区间 —— 所以给 `secondStep: 5`（滑杆只有三档，
 *      host 也把 4/7 这类残值吸附到 5/10/15）；
 *   ② 档位只有 480p / 768p / 1080p（官方表写 `480P/768P/1080P`，免费探针实测大小写都收，
 *      这里统一小写，与 ComfyUI 那批同一个写法）；
 *   ③ 宽高比 8 种：1:1 / 2:3 / 3:2 / 3:4 / 4:3 / 9:16 / 16:9 / 21:9（默认 16:9）；
 *   ④ 素材上限 9 图 + 3 音频 + 3 视频（`-r2v-fast` 只收 1 条视频），媒体都可选。
 *
 * `pictureMentions: false` 的原因：这一族是**原生语义**（i2v 的 `images[0]` 就是首帧、
 * `images[1]` 是尾帧，r2v 传的是参考图），不认 ComfyUI 工作流的 `<Picture n>` 写法，
 * 所以 host 不改写这些模型的提示词（见 ChannelVideoProfile.pictureMentions）。
 *
 * 真机探针（`POST /v1/video/generations/estimate`，不建任务、不扣费）实测：
 *   - `prompt` 必填（缺了 → 400 `prompt is required`），`images` 可选（1 张也能过）；
 *   - `metadata.seed` 传了不报错，但官方参数表没承诺，`seed: false` 照旧不发。
 *
 * 计费是**固定零售价**（失败全额退款）：480P 的 5/10/15s = ¥0.2/0.5/1.0，
 * 768P = ¥0.5/1.0/2.0，1080P = ¥0.6/1.5/3.0；fast 档另价。
 */
const ZZAI_H3_OW_PROFILE: ChannelVideoProfile = Object.freeze({
  resolutions: ['480p', '768p', '1080p'],
  aspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'],
  minSeconds: 5,
  maxSeconds: 15,
  secondStep: 5,
  maxImages: 9,
  maxAudios: 3,
  maxVideos: 3,
  seed: false,
  pictureMentions: false,
});

/** 认 `minimax-h3-ow-*` 这一族里的 t2v / i2v / r2v（含 -fast 变体）。 */
const ZZAI_H3_OW_PATTERN = /^minimax-h3-ow-(?:t2v|i2v|r2v)(?:-fast)?$/i;

/**
 * ZZAI 的「视频超分」模型（2026-11-21 用户给的
 * `https://www.zzai.app/pricing?kind=video&capability=video-upscale`）。
 *
 * 模型 ID 就是 `Topaz-Upscale-LowPirce`（上游把 Price 拼成了 Pirce，**这是官方 ID**，
 * 照抄才能命中；站点内部还有一个旧别名 `RH-Upscale`，也一并认）。
 *
 * 与 H3 那一排的差别不在路径（同样 `POST /v1/video/generations` → `GET /v1/video/generations/{id}`），
 * 而在**请求体**：它不收 prompt / seconds / ratio，只收一段源视频和两个自己的参数 ——
 *   `metadata.video_url`（数组，恰好 1 条，MP4）、`metadata.resolution`（720p/1080p/2K/4K，
 *   注意 2K/4K 是**大写 K**，与 H3 全小写的档位词不兼容）、`metadata.quality`
 *   （Ultra/Max/High/Medium/Low，默认 Max）。
 * 时长由上游按源视频读，计费 = 源视频秒数 × 质量单价 × 档位倍率（720p ×1 / 1080p ×2 / 2K ×3 / 4K ×4）。
 */
const ZZAI_TOPAZ_UPSCALER_PROFILE: ChannelVideoProfile = Object.freeze({
  resolutions: ['720p', '1080p', '2K', '4K'],
  // 超分保持源视频画幅，宽高比只用于界面预览（提交时不会带）
  aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
  minSeconds: 0,
  maxSeconds: 0,
  maxImages: 0,
  maxAudios: 0,
  maxVideos: 1,
  seed: false,
  qualities: ['Ultra', 'Max', 'High', 'Medium', 'Low'],
  defaultQuality: 'Max',
  upscaler: true,
});

/**
 * 该模型在这家端点上的参数表；认不出来（别家的视频模型）回 null = 原样透传，不做夹取。
 *
 * 两个方言共用这一张表：ZZAI（api.seedance.nz）与 FisherAI（api.work-fisher.com）
 * 是**同一套上游**（同样的 `/v1/video/generations` 形状与同样的模型 ID），
 * 所以 FisherAI 通道里那条 `minimax-h3-ow-r2v` 也照着 OW 的枚举夹参数。
 */
export function zzaiVideoProfile(modelId: string): ChannelVideoProfile | null {
  const id = modelId.trim();
  if (id === 'Topaz-Upscale-LowPirce' || id === 'RH-Upscale') return ZZAI_TOPAZ_UPSCALER_PROFILE;
  if (ZZAI_H3_OW_PATTERN.test(id)) return ZZAI_H3_OW_PROFILE;
  return ZZAI_H3_PROFILES[id] ?? null;
}

/**
 * 移动云 MoMA 的 Seedance 视频模型（2026-12-04 用户给
 * `https://ecloud.10086.cn/api/page/maas/moma/modelSquare/modelSquareDetails?modelName=AICC-doubao-seedance-2.0`）。
 *
 * 网关是 `/api/v3/contents/generations/tasks`（与火山方舟**同一套异步任务形状**），
 * 认证头 `Authorization: Bearer {API Key}`：
 *
 *   POST {网关}/api/v3/contents/generations/tasks
 *   { model:'doubao-seedance-2.0', content:[{type:'text',text},
 *       {type:'image_url', image_url:{url}, role:'first_frame'|'last_frame'|'reference_image'}],
 *     resolution:'480p|720p|1080p', ratio:'16:9|…|adaptive', duration:4–15,
 *     generate_audio, watermark, return_last_frame }
 *   → { id, model }
 *   GET  {网关}/api/v3/contents/generations/tasks/{id}
 *   → { id, status:'queued|running|succeeded|failed|cancelled|expired',
 *       content:{ video_url, last_frame_url }, error:{ code, message } }
 *
 * 与方舟的差别只有三处：网关地址、模型 ID（**不带日期后缀**，网关不做名字转换）、
 * 以及 `video_url` 是 24 小时有效的签名地址（host 照常立刻下载转存）。
 *
 * 图片参考可以内联成 base64（文档明确 `data:image/<格式>;base64,…` 与公网 URL 都收，
 * 请求体 ≤64MB），所以画布本机素材能直接喂；**视频/音频参考只收公网直链或素材 ID**，
 * 画布素材传不上去，所以这里不给「视频参考」模式（maxVideos: 0）。
 */
const ECLOUD_SEEDANCE_PATTERN = /^(?:AICC-)?(?:gdmz\/)?doubao-seedance-(2\.0|2\.5)$/i;

const ECLOUD_SEEDANCE_20_PROFILE: ChannelVideoProfile = Object.freeze({
  resolutions: ['480p', '720p', '1080p'],
  aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
  minSeconds: 4,
  maxSeconds: 15,
  maxImages: 9,
  maxAudios: 3,
  maxVideos: 0,
  seed: false,
  pictureMentions: false,
});

/** Seedance 2.5：同一个端点、时长放到 30 秒、参考图最多 30 张（画布界面仍按 9 张给）。 */
const ECLOUD_SEEDANCE_25_PROFILE: ChannelVideoProfile = Object.freeze({
  resolutions: ['480p', '720p', '1080p'],
  aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'],
  minSeconds: 4,
  maxSeconds: 30,
  maxImages: 30,
  maxAudios: 10,
  maxVideos: 0,
  seed: false,
  pictureMentions: false,
});

/** 该模型在移动云 MoMA 上的参数表；认不出来（别家的视频模型）回 null。 */
export function ecloudVideoProfile(modelId: string): ChannelVideoProfile | null {
  const match = ECLOUD_SEEDANCE_PATTERN.exec(modelId.trim());
  if (!match) return null;
  return match[1] === '2.5' ? ECLOUD_SEEDANCE_25_PROFILE : ECLOUD_SEEDANCE_20_PROFILE;
}

/**
 * ZZAI 的**图层拆分**系列（2026-11-21 用户原话「帮我接这个模型 dola-seedream-5.0-flash-layer-decomposition，
 * 我要测试图层拆分功能」）。
 *
 * 这一族有 6 条（`seedream-v5-pro/flash/v5.5` 与海外站别名 `dola-seedream-5.0-pro/5.0-flash/5.5`，
 * 各自都带 `-layer-decomposition` 后缀），请求形状完全相同，所以按后缀认、不逐条枚举 ——
 * 官方定价页换一条 pro/flash 时不必回来改代码。
 *
 * 它们与同通道的 t2i/i2i **只有三处不同**，也正是必须单独认出来的原因：
 *   ① 必须恰好 1 张待拆图（`images` 只有一项；多图是 400）；
 *   ② 档位是 `auto` / `1k` / `1.5k` / `2k`（`4k` 不在表里，普通生成那套 `1k/2k/4k` 直接发会 400）；
 *   ③ 一次请求产出「1 张底图 + 最多 16 个透明图层」，**按实际输出张数计费**（实测 11 张 ¥1.232），
 *      所以「生成数量」对它没有意义 —— 叫 N 次就是 N 次翻倍的钱。
 */
const ZZAI_LAYER_DECOMPOSITION_PATTERN = /-layer-decomposition(?:-lowprice)?$/i;

/** 是不是 ZZAI 的图层拆分模型（只有 zhenzhen 方言走这套请求体）。 */
export function isLayerDecompositionModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && ZZAI_LAYER_DECOMPOSITION_PATTERN.test(modelId.trim());
}

/** 是不是 Nano Banana 3 的图层拆分（它的请求体与 Seedream 那批不同，见 buildChannelRequest）。 */
const ZZAI_NB3_LAYER_DECOMPOSITION_PATTERN =
  /^zhenzhen-image-nb-3-layer-decomposition(?:-lowprice)?$/i;

export function isZzaiNb3LayerDecompositionModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && ZZAI_NB3_LAYER_DECOMPOSITION_PATTERN.test(modelId.trim());
}

/**
 * 图像模型随 `/cloud-channels` 下发给界面的参数表（与视频的 `videoProfile` 同思路）：
 * 档位词按**模型真收的**出下拉，别让人选到必然 400 的组合。
 */
export interface ChannelImageAdvancedParam {
  key: string;
  label: string;
  type: 'select' | 'number' | 'slider' | 'toggle' | 'text';
  default?: unknown;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  placeholder?: string;
  options?: Array<{ value: string | number | boolean; label: string }>;
}

export interface ChannelImageProfile {
  /** true = 这个模型只做图层拆分（画布上带「图层拆分」特殊功能 + 只吃 1 张输入图）。 */
  layerDecomposition?: boolean;
  /**
   * true = 这个模型只做图片超分（画布上带「图片超分」特殊功能 + 只吃 1 张输入图、
   * 固定 1 张、不读提示词/档位/宽高比）。VOSR2 4K 图片超分走这一档。
   */
  upscaler?: boolean;
  /** 该模型真收的档位词（图层拆分是 `auto`/`1k`/`1.5k`/`2k`）。 */
  resolutions?: string[];
  /** 一次生成的固定产出说明（界面提示用）。 */
  outputNote?: string;
  /**
   * 画质词表（GPT Image 2.6 系：`auto`/`low`/`medium`/`high`/`xhigh`/`max`）。
   * 有它 → 界面上出一个「画质」下拉，值直接进请求体的 `quality`。
   */
  qualities?: string[];
  defaultQuality?: string;
  /**
   * 规划强度词表（GPT Image 2.6 Flare / Sunburst：`low`/`medium`/`high`）。
   * 有它 → 界面上出一个「规划强度」下拉，值直接进请求体的 `complexity`。
   */
  complexities?: string[];
  defaultComplexity?: string;
  /** 输出格式词表（`png`/`jpeg`/`webp`；SVG/GIF 只给文生图，画布不收）。 */
  outputFormats?: string[];
  /** 背景透明性词表（Vidu i2.5：`auto` / `opaque` / `transparent`）→「背景」下拉。 */
  backgrounds?: string[];
  defaultBackground?: string;
  /**
   * 一次请求固定出 1 张（端点 `n` 只收 1，传 2 是 400）：
   * 界面上就别给「生成数量」—— 那个控件在这条路上只会让人以为能一次出多张。
   */
  fixedCount?: boolean;
  /**
   * 这个模型真收的参考图上限（缺省：固定 1 张的模型 16 张、其它 14 张）。
   * Nano Banana 全系只收 14 张，多连的图会被端点忽略/400，所以界面按它放行。
   */
  maxImages?: number;
  /**
   * 这个模型真收的宽高比词表（图像侧）：有它界面就直接用，压过方言默认 ——
   * qwen-image 异步接口收 1:8 到 8:1，比可灵那三档宽得多。
   */
  aspectRatios?: string[];
  /**
   * 「生成数量」上限（端点 n 的最大值）：qwen-image 异步接口是 1–6。
   * 缺省时界面沿用方言默认（百炼 9）。
   */
  maxCount?: number;
  /** 自定义说明（下拉里模型名下的那句话）；不填用通用自配通道文案。 */
  description?: string;
  /** 画布下拉里的显示名（不填就退到「通道名 · 模型 ID」）。 */
  label?: string;
  /**
   * 每档参考价（¥/张，键与 `resolutions` 同形）。
   * 只用于界面上「大概多少钱」的提示；按用量结算的档位写成实测均价即可。
   */
  cost?: Record<string, number>;
  /**
   * 价格随「画质 / 有没有参考图」浮动时的说明（有它就不再显示 `cost` 那行数字）：
   * GPT Image 2.5 的 sunburst / flare 三档就是这种，给一个固定数会误导。
   */
  priceNote?: string;
  /**
   * 界面高级设置里额外下发的字段（可灵 v4 的 result_type / series_amount、Vidu 的背景…）。
   * 形状与 vendor 的 advancedParams 一致；值原样回到 `/generate-image` 的 body 顶层。
   */
  advancedParams?: ChannelImageAdvancedParam[];
}

export const ZZAI_LAYER_DECOMPOSITION_PROFILE: ChannelImageProfile = Object.freeze({
  layerDecomposition: true,
  // 画布上的显示值用大写档位（与其它模型的 1K/2K 同形），映射在 zzaiLayerResolution。
  resolutions: ['自动', '1K', '1.5K', '2K'],
  outputNote: '一次产出 1 张底图 + 最多 16 个透明图层，按实际输出张数计费',
});

/**
 * ZZAI 的 **GPT Image「g」系**（2026-11-21 接 2.6 低价版；2026-12-02 用户原话
 * 「接一下 zhenzhen-image-g-v2.5-lowprice 这个模型」「zhenzhen-image-g-v2.5-sunburst」
 * 「zhenzhen-image-g-v2.5-flare」「这三个模型」，定价页
 * https://www.zzai.app/pricing?kind=image&sort=hottest ）。
 *
 * 这四条 SKU 共用一套请求形状（官方定价页的说明 + 2026-11-21 真机实测）：
 *   POST {base}/v1/image/generations
 *   { model, prompt, size:'1:1', resolution:'1k|2k|4k',
 *     quality:'auto|low|medium|high|xhigh|max', output_format:'png|jpeg|webp',
 *     n:1, images:[≤16 张公网直链] }
 *   → **顶层 TaskDto**：{ id, task_id, model, status:'queued', created_at }
 *   GET {base}/v1/image/generations/{id}
 *   → { code:'success', data:{ task_id, status:'IN_PROGRESS' → 'SUCCESS',
 *       result_url, data:{ content:{ image_url, image_urls[] } } } }
 *
 * 注意提交与轮询是**两种包装**：提交是 OpenAI Video 风格的顶层对象（任务号在 `task_id`），
 * 轮询才是 `{code,data}` 两层。`channelTaskId` / `channelTaskState` 两边都认，所以这里不必分叉，
 * 但按 `{code:'success',data:{task_id}}` 去读提交回执会读空 —— 这是 2.6 接的时候踩到的第一处。
 *
 * 与同通道其它图像模型（Seedream 那套）**三处不同**，错一处要么 400、要么白花钱：
 *   ① 档位 / 画质 / 格式 / 张数都在**顶层**（Seedream 在 `metadata` 里）；
 *   ② `n` 固定 1 —— 实测 n=2 直接 400「supports 1K, 2K, 4K and n=1」，
 *      所以「生成数量」在这条路上不是「一次出几张」，要 N 张只能叫 N 次；
 *   ③ 价格按「档位 × 画质 × 有没有参考图」浮动（2.5 的 sunburst / flare 尤其明显），
 *      所以参数表里带的是各档**参考价**，别在界面上承诺一个固定数字。
 *
 * 三档的差别（2026-12-02 定价页 `price_table`）：
 *   - `lowprice`：便宜、快；2.5 ≈ ¥0.045 / ¥0.105 / ¥0.158，2.6 ≈ ¥0.044 / ¥0.236 / ¥0.315（1K/2K/4K）。
 *   - `sunburst`：精细编辑档，可选画质 / 输出格式 / 透明背景；1K 约 ¥0.10–0.39，高画质 4K 可到 ¥4。
 *   - `flare`：日常快出档，可选画质 / 输出格式；1K 低画质能低到 ¥0.03，max 画质会贵十倍。
 * 画质词表只有 sunburst / flare 的定价按它分档；`lowprice` 不按画质计费，
 * 所以那条**不发 quality / output_format** —— 少一个字段就少一处 400 的可能。
 *
 * SVG / GIF 只给文生图且要额外字段（`svg.model` / `frame_count` / `size=auto`），
 * 画布的结果链路只收静态图，一并关掉 —— 给了入口就有人点，点了就是「提交成功、画布上没有图」。
 */
const ZZAI_GPT_IMAGE_PATTERN = /^zhenzhen-image-g-v2\.(?:5-(?:lowprice|sunburst|flare)|6-(?:lowprice|flare|sunburst))$/i;

/** 是不是 ZZAI 的 GPT Image「g」系（只有它们走顶层 size/resolution/quality 那一套）。 */
export function isZzaiGptImageModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && ZZAI_GPT_IMAGE_PATTERN.test(modelId.trim());
}

const ZZAI_GPT_IMAGE_RESOLUTIONS = ['1K', '2K', '4K'];
const ZZAI_GPT_IMAGE_QUALITIES = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
const ZZAI_GPT_IMAGE_COMPLEXITIES = ['low', 'medium', 'high'];
const ZZAI_GPT_IMAGE_OUTPUT_FORMATS = ['png', 'jpeg', 'webp'];

/** GPT Image 2.6 低价版的参数表（v1.105 的默认档；导出给旧调用方与纯函数回归）。 */
export const ZZAI_GPT_IMAGE_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'GPT Image 2.6 低价版',
  resolutions: [...ZZAI_GPT_IMAGE_RESOLUTIONS],
  qualities: [...ZZAI_GPT_IMAGE_QUALITIES],
  defaultQuality: 'auto',
  outputFormats: [...ZZAI_GPT_IMAGE_OUTPUT_FORMATS],
  fixedCount: true,
  cost: { '1K': 0.044, '2K': 0.236, '4K': 0.315 },
  outputNote: '每次出 1 张；1K ¥0.044/张，2K/4K 按实际用量结算',
});

/**
 * GPT Image 2.5 低价版：最便宜的一档，1K 不到 5 分钱。
 * 定价页只按档位分价（没有画质维度），所以不给「画质 / 输出格式」下拉。
 */
const ZZAI_GPT_IMAGE_V25_LOWPRICE_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'GPT Image 2.5 低价版',
  resolutions: [...ZZAI_GPT_IMAGE_RESOLUTIONS],
  fixedCount: true,
  cost: { '1K': 0.0446, '2K': 0.105, '4K': 0.158 },
  outputNote: '每次出 1 张；1K ≈¥0.045/张，2K ≈¥0.105、4K ≈¥0.158（按用量结算）',
});

/** GPT Image 2.5 Sunburst：精细编辑档，画质 / 输出格式 / 透明背景都可选，单价随画质涨。 */
const ZZAI_GPT_IMAGE_V25_SUNBURST_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'GPT Image 2.5 Sunburst 精修版',
  resolutions: [...ZZAI_GPT_IMAGE_RESOLUTIONS],
  qualities: [...ZZAI_GPT_IMAGE_QUALITIES],
  defaultQuality: 'auto',
  outputFormats: [...ZZAI_GPT_IMAGE_OUTPUT_FORMATS],
  fixedCount: true,
  priceNote: '按「档位 × 画质 × 有无参考图」结算：1K 约 ¥0.10–0.39/张，2K/4K 更高。',
  outputNote: '每次出 1 张；价格随画质与参考图浮动',
});

/** GPT Image 2.5 Flare：日常快出档，单价随画质跨度很大（1K 低画质 ¥0.03 → max 画质 ¥0.7+）。 */
const ZZAI_GPT_IMAGE_V25_FLARE_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'GPT Image 2.5 Flare 快速版',
  resolutions: [...ZZAI_GPT_IMAGE_RESOLUTIONS],
  qualities: [...ZZAI_GPT_IMAGE_QUALITIES],
  defaultQuality: 'auto',
  outputFormats: [...ZZAI_GPT_IMAGE_OUTPUT_FORMATS],
  fixedCount: true,
  priceNote: '按「档位 × 画质」结算：1K 低画质约 ¥0.03，max 画质可到 ¥0.7+/张。',
  outputNote: '每次出 1 张；价格随画质浮动',
});

/**
 * GPT Image 2.6 的**官方 Flare / Sunburst**（2026-12-16 接，定价页
 * https://www.zzai.app/pricing?kind=image&sort=hottest ）。
 *
 * 与 2.6 低价版共用 `/v1/image/generations` 的顶层参数，但多两档 SKU 与一个 `complexity`：
 *   - `flare`：快，适合草稿/批量（单次约 ¥0.13–3.25）；
 *   - `sunburst`：精修，定点编辑与小字排版更稳（单次约 ¥0.15–4.27）；
 *   - `complexity`：`low` / `medium` / `high`（模型出图前的规划强度，默认 `high`）。
 * 端点 `n` 收 1–4，但画布沿用「一次一张、要几张就点几次」的口径（避免生成数量变成多笔扣费）。
 * 蒙版/标注（`mask_url` / `markup_url`）画布暂未暴露。
 */
const ZZAI_GPT_IMAGE_V26_FLARE_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'GPT Image 2.6 Flare 快速版',
  resolutions: [...ZZAI_GPT_IMAGE_RESOLUTIONS],
  qualities: [...ZZAI_GPT_IMAGE_QUALITIES],
  defaultQuality: 'auto',
  complexities: [...ZZAI_GPT_IMAGE_COMPLEXITIES],
  defaultComplexity: 'high',
  outputFormats: [...ZZAI_GPT_IMAGE_OUTPUT_FORMATS],
  fixedCount: true,
  priceNote: '按「档位 × 画质 × 有无参考图」结算：单次约 ¥0.13–3.25/张。',
  outputNote: '每次出 1 张；2.6 快速档，支持画质 / 输出格式 / 规划强度',
});

const ZZAI_GPT_IMAGE_V26_SUNBURST_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'GPT Image 2.6 Sunburst 精修版',
  resolutions: [...ZZAI_GPT_IMAGE_RESOLUTIONS],
  qualities: [...ZZAI_GPT_IMAGE_QUALITIES],
  defaultQuality: 'auto',
  complexities: [...ZZAI_GPT_IMAGE_COMPLEXITIES],
  defaultComplexity: 'high',
  outputFormats: [...ZZAI_GPT_IMAGE_OUTPUT_FORMATS],
  fixedCount: true,
  priceNote: '按「档位 × 画质 × 有无参考图」结算：单次约 ¥0.15–4.27/张。',
  outputNote: '每次出 1 张；2.6 精修档，定点编辑与小字排版最稳',
});

const ZZAI_GPT_IMAGE_PROFILES: Readonly<Record<string, ChannelImageProfile>> = Object.freeze({
  'zhenzhen-image-g-v2.5-lowprice': ZZAI_GPT_IMAGE_V25_LOWPRICE_PROFILE,
  'zhenzhen-image-g-v2.5-sunburst': ZZAI_GPT_IMAGE_V25_SUNBURST_PROFILE,
  'zhenzhen-image-g-v2.5-flare': ZZAI_GPT_IMAGE_V25_FLARE_PROFILE,
  'zhenzhen-image-g-v2.6-lowprice': ZZAI_GPT_IMAGE_PROFILE,
  'zhenzhen-image-g-v2.6-flare': ZZAI_GPT_IMAGE_V26_FLARE_PROFILE,
  'zhenzhen-image-g-v2.6-sunburst': ZZAI_GPT_IMAGE_V26_SUNBURST_PROFILE,
});

/**
 * ZZAI 的 **Nano Banana（香蕉）系列**（2026-12-06 用户原话「给画布接上真真网站的香蕉模型」）。
 *
 * 官方文档（https://api.seedance.nz/docs/ 的 Nano Banana 三节 + 模型总表）与实时定价
 * （`GET /api/pricing/fixed-retail?model=…`）合起来是这套形状：
 *
 *   POST {base}/v1/image/generations
 *   { model, prompt, images?[≤14 张公网直链],
 *     n:1, size:'auto|1:1|2:3|3:2|3:4|4:3|9:16|16:9|21:9',
 *     metadata:{ resolution:'0.5k|1k|2k|4k' } }
 *   → 顶层 TaskDto（任务号在 `task_id`），GET /v1/image/generations/{id} 轮询到 SUCCESS，
 *     结果在 `data.result_url`。
 *
 * 与同通道 GPT Image「g」系**三处不同**，混用会 400：
 *   ① 档位在 `metadata.resolution`（g 系在顶层 `resolution`），且这里写小写；
 *   ② **没有画质 / 输出格式**：nb-2 明确写「不支持 output_format，传入返回 400」，
 *      所以画布上不给「画质 / 输出格式」两个下拉，请求里也一个字段都不发；
 *   ③ 参考图上限是 **14 张**（不是 g 系的 16），平台对 `images` 的顺序编号 `<Picture n>`。
 *
 * 七条 SKU 的差别（同一套接口，只有档位 / 张数 / 价格不同）：
 *   - `nb-2.1-lowprice` / `nb-pro-lowprice`：按档位固定价（实时价 1K/2K/4K =
 *     ¥0.06/0.08/0.10 与 ¥0.09/0.12/0.15），最便宜的日常出图档；
 *   - `nb-2.1` / `nb-pro`：同参数按实际消耗结算（贵一档，画质更稳）；
 *   - `nb-2`：多一档 `0.5k`，并额外支持极端比例（1:8 / 8:1，画布只给常用八档）；
 *   - `nb-2-lite` / `nb-flash`：只收 `1k`（flash 的提示词上限 1000 字符），草稿档。
 *
 * 全部 `n` 只收 1（lite 文档写 1–4，但画布按「一次一张、要几张就点几次」处理，
 * 免得「生成数量」在按张计费的模型上变成一笔看不见的重复扣费）。
 */
const ZZAI_NANO_BANANA_PATTERN = /^zhenzhen-image-nb-(?:flash|2-lite|2\.1-lowprice|2\.1|2|pro-lowprice|pro)$/i;

/** 是不是 ZZAI 的 Nano Banana（香蕉）系列。 */
export function isZzaiNanoBananaModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && ZZAI_NANO_BANANA_PATTERN.test(modelId.trim());
}

/**
 * Nano Banana 3（2026-12-16 接，定价页 https://www.zzai.app/pricing?kind=image&sort=hottest ）：
 * `zhenzhen-image-nb-3` / `zhenzhen-image-nb-3-lowprice`。
 *
 * 与上面七条旧 NB 共用 `/v1/image/generations`，但**请求形状不同**（照上游 ComfyUI_Seedance
 * 的 NB3 节点实现，2026-12-16 复读）：
 *   { model, prompt, images?[≤14],
 *     aspect_ratio:'1:1'|'1:4'|…|'21:9'|'auto'（仅低价版收 auto）,
 *     resolution:'1K'|'2K'|'4K'（低价版多一档 '8K'） }
 * 也就是档位/比例都在**顶层**（旧 NB 是 metadata.resolution + 顶层 size），且都是大写 K；
 * 不传 n / quality / output_format。上限：普通档提示词 10000 字，低价档 5000 字。
 */
const ZZAI_NB3_PATTERN = /^zhenzhen-image-nb-3(?:-lowprice)?$/i;

/** 是不是 ZZAI 的 Nano Banana 3（不含它的图层拆分款）。 */
export function isZzaiNanoBanana3Model(modelId: unknown): boolean {
  return typeof modelId === 'string' && ZZAI_NB3_PATTERN.test(modelId.trim());
}

/** 这七条共用的参考图上限（官方文档：`images` 最多 14 张）。 */
const ZZAI_NANO_BANANA_MAX_IMAGES = 14;
const ZZAI_NANO_RES_1K = ['1K'];
const ZZAI_NANO_RES_STANDARD = ['1K', '2K', '4K'];
const ZZAI_NANO_RES_2 = ['0.5K', '1K', '2K', '4K'];
/** 按实际消耗结算时的统一说明（不给假数字，定价以端点控制台为准）。 */
const ZZAI_NANO_USAGE_NOTE = '按实际消耗结算，失败全额退款；单价以端点控制台为准。';

/** Nano Banana 2.1 低价版：按档位固定价，日常出图最便宜的一档。 */
const ZZAI_NANO_BANANA_21_LOWPRICE_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Nano Banana 2.1 低价版',
  resolutions: [...ZZAI_NANO_RES_STANDARD],
  fixedCount: true,
  maxImages: ZZAI_NANO_BANANA_MAX_IMAGES,
  cost: { '1K': 0.06, '2K': 0.08, '4K': 0.1 },
  outputNote: '每次出 1 张；1K ¥0.06 / 2K ¥0.08 / 4K ¥0.10（按档位固定价，失败退费）',
});

/** Nano Banana Pro 低价版：Pro 画质 + 固定价，做人物一致性/局部替换的首选便宜档。 */
const ZZAI_NANO_BANANA_PRO_LOWPRICE_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Nano Banana Pro 低价版',
  resolutions: [...ZZAI_NANO_RES_STANDARD],
  fixedCount: true,
  maxImages: ZZAI_NANO_BANANA_MAX_IMAGES,
  cost: { '1K': 0.09, '2K': 0.12, '4K': 0.15 },
  outputNote: '每次出 1 张；1K ¥0.09 / 2K ¥0.12 / 4K ¥0.15（按档位固定价，失败退费）',
});

/** Nano Banana 2.1：标准档，按实际消耗结算。 */
const ZZAI_NANO_BANANA_21_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Nano Banana 2.1',
  resolutions: [...ZZAI_NANO_RES_STANDARD],
  fixedCount: true,
  maxImages: ZZAI_NANO_BANANA_MAX_IMAGES,
  priceNote: ZZAI_NANO_USAGE_NOTE,
  outputNote: '每次出 1 张；文生图 / 最多 14 张参考图的图生图',
});

/** Nano Banana Pro：参考图改图最强档，按实际消耗结算。 */
const ZZAI_NANO_BANANA_PRO_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Nano Banana Pro',
  resolutions: [...ZZAI_NANO_RES_STANDARD],
  fixedCount: true,
  maxImages: ZZAI_NANO_BANANA_MAX_IMAGES,
  priceNote: ZZAI_NANO_USAGE_NOTE,
  outputNote: '每次出 1 张；人物一致性与局部替换最稳的一档',
});

/** Nano Banana 2：多一档 0.5K，支持极端长条比例（画布只暴露常用八档）。 */
const ZZAI_NANO_BANANA_2_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Nano Banana 2',
  resolutions: [...ZZAI_NANO_RES_2],
  fixedCount: true,
  maxImages: ZZAI_NANO_BANANA_MAX_IMAGES,
  priceNote: ZZAI_NANO_USAGE_NOTE,
  outputNote: '每次出 1 张；档位含 0.5K，适合先出草图再放大',
});

/** Nano Banana 2 Lite：只收 1K 的轻量档。 */
const ZZAI_NANO_BANANA_2_LITE_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Nano Banana 2 Lite',
  resolutions: [...ZZAI_NANO_RES_1K],
  fixedCount: true,
  maxImages: ZZAI_NANO_BANANA_MAX_IMAGES,
  priceNote: ZZAI_NANO_USAGE_NOTE,
  outputNote: '每次出 1 张；只有 1K 档，便宜快，复杂指令会掉',
});

/** Nano Banana Flash：最快最便宜的草稿档，提示词上限 1000 字符。 */
const ZZAI_NANO_BANANA_FLASH_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Nano Banana Flash',
  resolutions: [...ZZAI_NANO_RES_1K],
  fixedCount: true,
  maxImages: ZZAI_NANO_BANANA_MAX_IMAGES,
  priceNote: ZZAI_NANO_USAGE_NOTE,
  outputNote: '每次出 1 张；只有 1K 档，提示词 ≤1000 字符，适合看构图',
});

const ZZAI_NANO_BANANA_PROFILES: Readonly<Record<string, ChannelImageProfile>> = Object.freeze({
  'zhenzhen-image-nb-2.1-lowprice': ZZAI_NANO_BANANA_21_LOWPRICE_PROFILE,
  'zhenzhen-image-nb-pro-lowprice': ZZAI_NANO_BANANA_PRO_LOWPRICE_PROFILE,
  'zhenzhen-image-nb-2.1': ZZAI_NANO_BANANA_21_PROFILE,
  'zhenzhen-image-nb-pro': ZZAI_NANO_BANANA_PRO_PROFILE,
  'zhenzhen-image-nb-2': ZZAI_NANO_BANANA_2_PROFILE,
  'zhenzhen-image-nb-2-lite': ZZAI_NANO_BANANA_2_LITE_PROFILE,
  'zhenzhen-image-nb-flash': ZZAI_NANO_BANANA_FLASH_PROFILE,
});

/** Nano Banana 3 的 14 种画幅（含 1:4 / 4:1 / 1:8 / 8:1 四个极端比例）。 */
const ZZAI_NB3_ASPECT_RATIOS = [
  '1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3',
  '4:5', '5:4', '8:1', '9:16', '16:9', '21:9',
];
const ZZAI_NB3_RESOLUTIONS = ['1K', '2K', '4K'];
const ZZAI_NB3_LOWPRICE_RESOLUTIONS = ['1K', '2K', '4K', '8K'];

/** Nano Banana 3 标准档：1K/2K/4K，按实际消耗结算。 */
const ZZAI_NANO_BANANA_3_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Nano Banana 3',
  resolutions: [...ZZAI_NB3_RESOLUTIONS],
  fixedCount: true,
  maxImages: ZZAI_NANO_BANANA_MAX_IMAGES,
  aspectRatios: [...ZZAI_NB3_ASPECT_RATIOS],
  priceNote: ZZAI_NANO_USAGE_NOTE,
  outputNote: '每次出 1 张；1K/2K/4K、14 种画幅、最多 14 张参考图',
});

/** Nano Banana 3 低价版：比标准档便宜，多一档 8K 与「自动画幅」，高峰期排队更久。 */
const ZZAI_NANO_BANANA_3_LOWPRICE_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Nano Banana 3 低价版',
  resolutions: [...ZZAI_NB3_LOWPRICE_RESOLUTIONS],
  fixedCount: true,
  maxImages: ZZAI_NANO_BANANA_MAX_IMAGES,
  // ComfyUI 侧的 RATIOS 把 auto 放第一位；这里也给出，纯文生图时可当 1:1 用。
  aspectRatios: ['auto', ...ZZAI_NB3_ASPECT_RATIOS],
  priceNote: '按实际用量结算：单次约 ¥0.09–0.16（1K–8K 随档位涨）；高峰期排队可能更久，失败退费。',
  outputNote: '每次出 1 张；多一档 8K 与自动画幅',
});

/**
 * Nano Banana 3 图层拆分（普通/低价）：一次把源图拆成 3–6 张同尺寸 PNG
 * （第一层是不透明底图，前景带透明通道），按实际输出张数计费。
 * 请求体与 Seedream 那批不同：档位大写、metadata 带 aspect_ratio（默认 auto）、
 * 用 num_layers 指定层数（这里固定默认 4），没有 output_format。
 */
const ZZAI_NANO_BANANA_3_LAYER_PROFILE: ChannelImageProfile = Object.freeze({
  layerDecomposition: true,
  label: '图层拆分 · Nano Banana 3',
  resolutions: [...ZZAI_NB3_RESOLUTIONS],
  aspectRatios: ['auto', ...ZZAI_NB3_ASPECT_RATIOS],
  outputNote: '一次产出 3–6 张同尺寸 PNG（底图 + 透明前景），按实际输出张数计费',
});

const ZZAI_NANO_BANANA_3_LAYER_LOWPRICE_PROFILE: ChannelImageProfile = Object.freeze({
  layerDecomposition: true,
  label: '图层拆分 · Nano Banana 3 低价版',
  resolutions: [...ZZAI_NB3_RESOLUTIONS],
  aspectRatios: ['auto', ...ZZAI_NB3_ASPECT_RATIOS],
  priceNote: '按实际输出张数计费，失败退费；高峰期排队可能更久。',
  outputNote: '一次产出 3–6 张同尺寸 PNG（底图 + 透明前景）',
});

const ZZAI_NANO_BANANA_3_PROFILES: Readonly<Record<string, ChannelImageProfile>> = Object.freeze({
  'zhenzhen-image-nb-3': ZZAI_NANO_BANANA_3_PROFILE,
  'zhenzhen-image-nb-3-lowprice': ZZAI_NANO_BANANA_3_LOWPRICE_PROFILE,
  'zhenzhen-image-nb-3-layer-decomposition': ZZAI_NANO_BANANA_3_LAYER_PROFILE,
  'zhenzhen-image-nb-3-layer-decomposition-lowprice':
    ZZAI_NANO_BANANA_3_LAYER_LOWPRICE_PROFILE,
});

/**
 * ZZAI 的 VOSR2 4K 图片超分（2026-12-19 用户原话「帮我接一下真真网站的vosr2-image-upscale这个模型」）。
 * 模型页 https://www.zzai.app/en/models/vosr2-image-upscale ：¥0.10/次。
 *
 * 契约（上游 ComfyUI_Seedance 的 VOSR2ImageUpscale 节点 + 模型页）：
 *   POST {base}/v1/image/generations { model:'vosr2-image-upscale', images:[恰好 1 张公网直链] }
 *   → 顶层 TaskDto → GET /v1/image/generations/{id} → 固定 4K 图片（实测样例 4096×2304 PNG）。
 *
 * 与同通道其它图像模型**只有路径/轮询相同**，请求体一个字段都不能照抄：
 *   ① 不收 prompt —— 它不是生成模型，只对一张源图做超分；
 *   ② images 必填且恰好一张（0 张 / 2 张上游都拒）；
 *   ③ 没有 resolution / size / aspectRatio / n / quality：输出固定 4K、画幅跟随输入；
 *   ④ 一个任务固定 1 张、按次计费 ¥0.10 —— 生成数量 > 1 也只提交一次。
 */
export const ZZAI_VOSR2_IMAGE_UPSCALE_ID = 'vosr2-image-upscale';

/** 是不是 ZZAI 的 VOSR2 4K 图片超分（只有 zhenzhen 方言走这套请求体）。 */
export function isZzaiImageUpscaler(modelId: unknown): boolean {
  return typeof modelId === 'string' && modelId.trim().toLowerCase() === ZZAI_VOSR2_IMAGE_UPSCALE_ID;
}

export const ZZAI_VOSR2_IMAGE_UPSCALE_PROFILE: ChannelImageProfile = Object.freeze({
  upscaler: true,
  label: 'VOSR2 4K 图片超分',
  resolutions: ['4K'],
  aspectRatios: ['auto'],
  fixedCount: true,
  maxImages: 1,
  cost: { '4K': 0.1 },
  outputNote: '只收 1 张源图，固定输出 4K；不读提示词 / 档位 / 画幅',
  description:
    'VOSR2 4K 图片超分：连 1 张源图就能把细节还原并放大到 4K，画幅跟随原图；' +
    '不吃提示词 / 档位 / 宽高比，每次固定出 1 张，约 ¥0.10。',
});

/** 该图像模型在这家端点上的参数表；认不出来回 null = 走普通图像分支。 */
export function zzaiImageProfile(modelId: string): ChannelImageProfile | null {
  const id = modelId.trim().toLowerCase();
  if (isZzaiImageUpscaler(modelId)) return ZZAI_VOSR2_IMAGE_UPSCALE_PROFILE;
  const nb3 = ZZAI_NANO_BANANA_3_PROFILES[id];
  if (nb3) return nb3;
  const nb = ZZAI_NANO_BANANA_PROFILES[id];
  if (nb) return nb;
  const gpt = ZZAI_GPT_IMAGE_PROFILES[id];
  if (gpt) return gpt;
  return isLayerDecompositionModel(modelId) ? ZZAI_LAYER_DECOMPOSITION_PROFILE : null;
}

/**
 * ZZAI 的 **MiniMax Speech 2.8** 语音合成（`minimax-speech-2.8-turbo` / `-hd`）。
 *
 * 用户原话（2026-11-24）：「帮我接这个模型 minimax-speech-2.8-turbo」，
 * 定价页 https://www.zzai.app/pricing?kind=audio&sort=hottest 。
 *
 * 官方 llms.txt「音频模型」一节只写了一行 `prompt + metadata.voice_id`，其余全是真机实测
 * （2026-11-24 两轮，合计约 ¥0.04，钱包实数）：
 *
 *   POST {base}/v1/audio/generations
 *   { model, prompt, metadata:{ voice_id } }
 *   → 顶层 TaskDto：{ created_at, id, model, status:'queued', task_id }
 *   GET  {base}/v1/audio/generations/{task_id}
 *   → { code:'success', data:{ status:'IN_PROGRESS'|'SUCCESS'|'FAILURE', usage:{amount},
 *        fail_reason, result_url:'https://…/x.mp3',
 *        data:{ content:{ audio_url:'https://…/<同一份>.mp3' } } } }
 *
 * 五处必须照抄 / 必须知道的（错一处就是「提交成功、跑完失败」或画布上多一条重复音频）：
 *   ① `prompt` 就是**台词本身**（不是风格描述），长度 5–10000 字：1 个字直接 HTTP 400
 *      `prompt length must be between 5 and 10000 characters`；
 *   ② 不传 `metadata.voice_id` **不会**退回默认音色 —— 任务能提交，跑完才 FAILURE
 *      `voice id does not exist`，所以画布上必须给音色下拉、host 兜底填第一个；
 *   ③ 音色 ID 传错同样是「提交成功、跑完 FAILURE」，但 `usage.amount = 0`（退款）：
 *      试音色不花钱（下面 10 个 id 就是逐个试出来的）；
 *   ④ 收尾 mp3 有**两个**地址（`data.result_url` 在 xiaoyaoyou 域名、`data.data.content.audio_url`
 *      在 COS 域名，指向同一份文件）—— 通用收集按完整 URL 去重会算成两条，画布上就会多出
 *      一个「同一句话」的音频（见 cloudResult.dedupeResultRefs 的 audio 分支）；
 *   ⑤ 一个任务固定一条音频（`n` 不参与），「生成数量」由 router 按次提交。
 */
const ZZAI_SPEECH_PATTERN = /^minimax-speech-2\.8-(?:turbo|hd)$/i;

/** 是不是 ZZAI 的 MiniMax Speech 2.8 语音合成。 */
export function isZzaiSpeechModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && ZZAI_SPEECH_PATTERN.test(modelId.trim());
}

/** 音频模型随 `/cloud-channels` 下发给界面的参数表（与 imageProfile / videoProfile 同思路）。 */
export interface ChannelAudioProfile {
  /** 台词最短/最长字符数（端点对区间外是直接 400，画布上先挡住）。 */
  minPromptChars?: number;
  maxPromptChars?: number;
  /** 音色下拉：`value` 原样进请求体的 `metadata.voice_id`。 */
  voices?: readonly { label: string; value: string }[];
  defaultVoice?: string;
  /** true = 一次任务固定 1 条音频（「生成数量」= 真的提交几次）。 */
  fixedCount?: boolean;
  outputNote?: string;
}

/**
 * 2026-11-24 逐个真机试过、每个都成功回 mp3 的音色（6 字台词 ¥0.003142/条）。
 *
 * 只收 MiniMax 官方的**系统音色**：复刻音色（`minimax-voice-clone` 那套）要在端点侧先训练，
 * 画布这边没有「先建音色再合成」的两步流程，给了入口只会让人拿到一句 `voice id does not exist`。
 */
export const ZZAI_SPEECH_VOICES: readonly { label: string; value: string }[] = Object.freeze([
  { label: '青涩青年（男）', value: 'male-qn-qingse' },
  { label: '精英青年（男）', value: 'male-qn-jingying' },
  { label: '少女（女）', value: 'female-shaonv' },
  { label: '御姐（女）', value: 'female-yujie' },
  { label: '甜美女性（女）', value: 'female-tianmei' },
  { label: '男主持人', value: 'presenter_male' },
  { label: '女主持人', value: 'presenter_female' },
  { label: '有声书 · 男声', value: 'audiobook_male_1' },
  { label: '有声书 · 女声', value: 'audiobook_female_1' },
  { label: '温暖女声（普通话）', value: 'Chinese (Mandarin)_Warm_Girl' },
]);

export const ZZAI_SPEECH_PROFILE: ChannelAudioProfile = Object.freeze({
  minPromptChars: 5,
  maxPromptChars: 10000,
  voices: ZZAI_SPEECH_VOICES,
  defaultVoice: 'male-qn-qingse',
  fixedCount: true,
  outputNote: '台词直接写进提示词（5–10000 字），按合成字数计费（6 字实测 ¥0.0031）',
});

/** 该音频模型在这家端点上的参数表；认不出来回 null = 走普通音频分支。 */
export function zzaiAudioProfile(modelId: string): ChannelAudioProfile | null {
  return isZzaiSpeechModel(modelId) ? ZZAI_SPEECH_PROFILE : null;
}

/**
 * FisherAI 的 **MiniMax 声音克隆**（`minimax-voice-clone`，v1.110）。
 *
 * 画布上的模型名是静态目录里的「MiniMax Voice Clone · API」（vendor 的 relay 条目，
 * 带「声音克隆」模式：一条参考音频 + 台词），host 侧按名字落到 FisherAI 通道 ——
 * 因此请求形状必须与这家端点对齐，而不是 vendor 桌面版那套本地 relay。
 *
 * 2026-11-24 真机探到的契约（先用**不存在的 URL** 探参数，任务跑完 `usage.amount=0` 全额退款）：
 *
 *   POST {base}/v1/audio/generations
 *   { model:'minimax-voice-clone', prompt:<台词>,
 *     metadata:{ audio_url:<公网直链>, custom_voice_id:<自建音色 ID>,
 *                accuracy?, need_noise_reduction?, need_volume_normalization?,
 *                tts_model?, language_boost? } }
 *   → { created_at, id, model, status:'queued', task_id }
 *   GET {base}/v1/audio/generations/{task_id}
 *   → { code:'success', data:{ status:'IN_PROGRESS'|'SUCCESS'|'FAILURE',
 *        usage:{amount,currency}, fail_reason, result_url,
 *        data:{content:{audio_url}} } }
 *
 * 四处必须照抄（错一处就是现在这条 400，或者「提交成功、跑完失败」）：
 *   ① 参考音频在 **`metadata.audio_url`**（字符串，恰好一条）—— 放顶层 `audio_url` /
 *      `audio_urls` / `audios` 一律回 400 `requires exactly one audio_url`；
 *   ② `metadata.custom_voice_id` **必填**，且「字母开头 + 至少 8 位字母数字」
 *      （`probe_voice_001` 会被拒：带下划线；`probevoice001` 才过）—— 画布上这个参数
 *      默认是空的，所以 host 必须兜底生成一个，否则用户只会拿到一句 400；
 *   ③ 克隆精度 / 降噪 / 音量标准化 / 合成模型也都在 `metadata` 里（顶层同名参数会被忽略，
 *      端点仍按默认值跑，不报错也看不出）；
 *   ④ 参考音频只收**公网直链**：本机素材先 `POST /files/upload` 换链接（见 router）。
 *
 * 一次任务 = 克隆 + 合成一条音频（`n` 不参与），失败时 `usage.amount=0`（退款）。
 */
const WORKFISHER_VOICE_CLONE_PATTERN = /^minimax-voice-clone$/i;

/** 是不是 FisherAI 的 MiniMax 声音克隆。 */
export function isWorkfisherVoiceCloneModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && WORKFISHER_VOICE_CLONE_PATTERN.test(modelId.trim());
}

/** 端点接受的合成模型（与画布高级设置里的下拉同一份）。 */
export const VOICE_CLONE_TTS_MODELS = Object.freeze([
  'speech-2.8-hd',
  'speech-2.8-turbo',
  'speech-2.6-hd',
  'speech-2.6-turbo',
]);

/** `custom_voice_id` 的校验口径：字母开头、只含字母数字、至少 8 位。 */
const VOICE_CLONE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9]{7,63}$/;

/**
 * `custom_voice_id`：用户填了就用（格式不对直接 422，别浪费一次付费提交），
 * 没填就现生成一个 —— 端点没有默认值，空着必然是 400。
 *
 * 生成规则：`vc` + 节点 id 的字母数字 + 时间戳 base36（都满足「字母开头、字母数字」，
 * 长度 ≥8），保证同一节点反复跑也不会撞上上一次克隆出来的音色 ID。
 */
export function voiceCloneVoiceId(body: Record<string, unknown> | null): string {
  const raw =
    (typeof body?.custom_voice_id === 'string' && body.custom_voice_id.trim()) ||
    (typeof body?.customVoiceId === 'string' && body.customVoiceId.trim()) ||
    '';
  if (raw) {
    if (!VOICE_CLONE_ID_PATTERN.test(raw)) {
      throw new ChannelRequestError(
        `声音克隆的「自定义音色 ID」不合规：${raw}`,
        422,
        'CHANNEL_VOICE_ID_INVALID',
        '端点要求：字母开头、只含字母和数字、至少 8 位（例：myvoice001）。'
          + '这个 ID 也是克隆音色在 MiniMax 侧的名字。',
      );
    }
    return raw;
  }
  const node = typeof body?.nodeId === 'string' ? body.nodeId.replace(/[^A-Za-z0-9]/g, '') : '';
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  return `vc${node.slice(0, 8)}${stamp}`.slice(0, 40);
}

/**
 * **Suno 音乐生成**（`suno-generation`，v1.111）。
 *
 * 用户要的是「在画布上直接出 AI 音乐」，并指定用 ZZAI（https://www.zzai.app，端点
 * `https://api.seedance.nz/v1`）那条通道。vendor 静态目录里早就有「Suno Generation · API」
 * 这条（带 Suno 版本 / 纯伴奏 / 曲名 / 风格 / 人声偏好），但 host 的音频分支只会发
 * `{model, prompt, lyrics?}` —— 端点必填的 `version` 从来没发过，画布上点生成永远是
 * 一句 400 `version is required`。
 *
 * 2026-11-24 真机（ZZAI 与 FisherAI **同一套上游**，两家都实测过，请求体一个字不差）
 * + apimart 官方文档（https://docs.apib.ai/en/api-reference/audios/suno/generation）对齐后：
 *
 *   POST {base}/v1/audio/generations
 *   { model:'suno-generation',
 *     version:'v6'|'v6-wild'|'v6-mini',   // 必填；v5 与更早的版本端点已下线（400「已是旧版本」）
 *     custom,          // false = 灵感模式（prompt 是风格/场景描述，模型自己作词）
 *                      // true  = 自定义模式（prompt 就是**歌词**）
 *     instrumental,    // true = 纯伴奏，此时 prompt 可省
 *     prompt,          // 灵感模式 ≤3000 字；自定义模式（歌词）≤5000 字
 *     title?,          // 曲名，仅 custom=true 生效，≤80 字
 *     style?,          // 风格标签，仅 custom=true 生效，≤1000 字
 *     vocal_gender?,   // Male / Female（两种模式都生效）
 *     audio_format? }  // mp3 / m4a / wav
 *   → { code:200, data:[{ status:'submitted', task_id:'task_…' }] }
 *
 *   GET {base}/v1/audio/generations/{task_id}     ← **不是** /music/tasks/{id}（那是 apimart 自家的）
 *   → { code:'success', data:{ status:'NOT_START|IN_PROGRESS|SUCCESS|FAILURE',
 *        result_url:'…mp3',                      ← 只有**第一首**，别拿它当全部结果
 *        data:{ data:{ result:{ music:[{ audio_url, title, lyrics, duration, … }] } } } } }
 *
 * 三处照抄（错一处就是 400 或「只出一首」）：
 *   ① 提交与轮询都走 **`/audio/generations`**：用静态目录里那条 `/music/generations` 提交也能过，
 *      但轮询 `GET /music/generations/{id}` 实测 404，任务永远等不到结果；
 *   ② 一次任务**固定出 2 首**，「生成数量」在这条路上没有意义（多提交一次 = 多付一次钱）；
 *   ③ 结果在 `data.data.result.music[]`（两首，各有 audio_url / title / lyrics / duration），
 *      通用收集只会捡到 `result_url`（第一首），第二首靠 `sunoMusicTracks()` 单独收（见 router）。
 */
const SUNO_MUSIC_PATTERN = /^suno-generation$/i;

/** 是不是 Suno 音乐生成（FisherAI 的 `suno-generation`）。 */
export function isSunoMusicModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && SUNO_MUSIC_PATTERN.test(modelId.trim());
}

/** 端点当前在售的 Suno 版本；旧版本（v5 / v4.5+ / v4 / v3.5）已下线，发过去是 400。 */
export const SUNO_MUSIC_VERSIONS: readonly { label: string; value: string }[] = Object.freeze([
  { label: 'Suno v6', value: 'v6' },
  { label: 'Suno v6 Wild', value: 'v6-wild' },
  { label: 'Suno v6 Mini', value: 'v6-mini' },
]);

/** 音乐模型随 `/cloud-channels` 下发给界面的参数表（与 imageProfile / audioProfile 同思路）。 */
export interface ChannelMusicProfile {
  versions: readonly { label: string; value: string }[];
  defaultVersion: string;
  /** 一次任务固定出几首（Suno = 2，于是「生成数量」在这条路上没有意义）。 */
  tracksPerJob: number;
  fixedCount: boolean;
  /** 灵感模式（描述词）的字数上限与自定义模式（歌词）的字数上限 —— 端点对越界直接 400。 */
  maxPromptChars: number;
  maxLyricsChars: number;
  outputNote?: string;
}

export const SUNO_MUSIC_PROFILE: ChannelMusicProfile = Object.freeze({
  versions: SUNO_MUSIC_VERSIONS,
  defaultVersion: 'v6',
  tracksPerJob: 2,
  fixedCount: true,
  maxPromptChars: 3000,
  maxLyricsChars: 5000,
  outputNote: '一次任务固定出 2 首（按任务计费）；写风格/场景会自动作词，也可以自己给歌词',
});

/** 该音频模型是不是音乐生成；是就回它的参数表，否则 null（走语音/克隆那几条分支）。 */
export function sunoMusicProfile(modelId: string): ChannelMusicProfile | null {
  return isSunoMusicModel(modelId) ? SUNO_MUSIC_PROFILE : null;
}

/**
 * Suno 的请求体 —— 与语音/克隆那两条分支的差别不只是字段名：
 * `version` 必填、`prompt` 的语义由 `custom` 决定（描述 or 歌词），且这两条都是**端点先校验、
 * 不合格直接 400**。所以在提交前把「版本不认识 / 缺提示词 / 缺歌词 / 超字数」都挡成 422，
 * 文案说清该在画布上改哪个控件 —— 否则用户只会拿到一句英文 400，还得猜是缺哪一项。
 */
export function sunoMusicPayload(
  model: { id: string },
  body: Record<string, unknown> | null,
): Record<string, unknown> {
  const mode = typeof body?.audioMode === 'string' ? body.audioMode.trim() : '';
  // 画布的音频节点用「模式」表达意图；直接调接口的调用方可以用 custom / instrumental 两个开关。
  const instrumental = body?.instrumental === true || mode === 'instrumental';
  const custom = body?.custom === true || mode === 'lyrics-to-music';
  const description = promptOf(body).trim();
  const lyrics = (typeof body?.lyrics === 'string' ? body.lyrics : '').trim();
  const profile = SUNO_MUSIC_PROFILE;

  const allowed = profile.versions.map((item) => item.value);
  const rawVersion = typeof body?.version === 'string' ? body.version.trim().toLowerCase() : '';
  if (rawVersion && !allowed.includes(rawVersion)) {
    throw new ChannelRequestError(
      `Suno 版本「${rawVersion}」不可用：端点只接受 ${allowed.join(' / ')}` +
        '（v5 与更早的版本已下线）。',
      422,
      'CHANNEL_MUSIC_VERSION_INVALID',
      '在音频节点的「高级设置 → Suno 版本」里选一个；清空该参数就用默认的 v6。',
    );
  }
  const version = rawVersion || profile.defaultVersion;

  const payload: Record<string, unknown> = { model: model.id, version, custom, instrumental };

  if (instrumental) {
    // 纯伴奏：prompt 可省（自定义纯音乐省略即可）；给了就按描述发，别当歌词。
    if (description) {
      payload.prompt = clampMusicText(description, profile.maxPromptChars, '描述词');
    }
  } else if (custom) {
    // 自定义模式：端点把 prompt 当歌词（`prompt is required when custom=true and instrumental=false`）。
    const source = lyrics || description;
    if (!source) {
      throw new ChannelRequestError(
        '自定义歌词模式需要先写歌词：Suno 在这个模式下把提示词当歌词用。',
        422,
        'CHANNEL_MUSIC_LYRICS_REQUIRED',
        '在音频节点的歌词框里写歌词（带 [Verse] / [Chorus] 段落标记效果更好）；' +
          '想让模型自己作词就把模式换成「音乐生成」。',
      );
    }
    payload.prompt = clampMusicText(source, profile.maxLyricsChars, '歌词');
    // 风格：高级设置里的「风格」优先；没填就把提示词框那段描述当风格（歌词模式下它就是风格描述）。
    const styleHint = (typeof body?.style === 'string' ? body.style.trim() : '') || description;
    if (styleHint && styleHint !== payload.prompt) payload.style = styleHint.slice(0, 1000);
  } else {
    if (!description) {
      throw new ChannelRequestError(
        '音乐生成需要先写提示词：描述想要的风格、情绪或场景（例：温暖的城市 lo-fi 钢琴，带雨声）。',
        422,
        'CHANNEL_MUSIC_PROMPT_REQUIRED',
        '提示词框写风格/场景，模型会按它自己作词；想自己给歌词就把模式换成「自定义歌词」。',
      );
    }
    payload.prompt = clampMusicText(description, profile.maxPromptChars, '描述词');
  }

  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  if (title && !instrumental) payload.title = title.slice(0, 80);
  const gender = sunoVocalGender(body?.vocal_gender);
  if (gender) payload.vocal_gender = gender;
  return payload;
}

/** 超字数直接 422（不偷偷截断：被截掉的那半句歌词是用户自己的东西）。 */
function clampMusicText(value: string, max: number, label: string): string {
  if (value.length <= max) return value;
  throw new ChannelRequestError(
    `Suno 的${label}最多 ${max} 字，现在是 ${value.length} 字（端点对超长直接 400）。`,
    422,
    'CHANNEL_MUSIC_TEXT_TOO_LONG',
    label === '歌词' ? '删到 5000 字以内（一首歌的歌词通常远不到这个量）。' : '把描述删短一些。',
  );
}

/** 人声偏好归一（端点接受 Male/Female，也接受 m/f/male/female；别的一律当「不指定」）。 */
function sunoVocalGender(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw) return '';
  if (raw === 'male' || raw === 'm' || raw === '男声') return 'Male';
  if (raw === 'female' || raw === 'f' || raw === '女声') return 'Female';
  throw new ChannelRequestError(
    `Suno 的人声偏好只支持 Male / Female，收到的是「${raw}」。`,
    422,
    'CHANNEL_MUSIC_GENDER_INVALID',
    '在音频节点的「高级设置 → 人声偏好」里选「不指定 / 男声 / 女声」。',
  );
}

export interface SunoMusicTrack {
  url: string;
  title?: string;
  lyrics?: string;
  durationSeconds?: number;
  coverUrl?: string;
}

/**
 * 从 Suno 的收尾回执里取出**每一首**（`data.data.result.music[]`）。
 *
 * 为什么不能交给通用收集：`collectResultRefs` 会捡到 `data.result_url`（第一首的 mp3），
 * 但它不认识 `music[]` 这一层，于是「一次出 2 首」在画布上永远只回来 1 首 —— 而钱是按
 * 一次任务（2 首）付的。`result_url` 作为兜底保留（万一某次回执只有它）。
 */
export function sunoMusicTracks(parsed: unknown): SunoMusicTrack[] {
  const root = (parsed ?? {}) as Record<string, unknown>;
  /**
   * 收尾的层数**两层 `data` 起步**（真机：`{code,data:{status,result_url,data:{code,data:{result:{music}}}}}`），
   * 而中转站偶尔会少包一层/多包一层。所以不写死路径：一路沿着 `data` / `output` 往下走，
   * 谁先出现 `result.music[]` 就用谁（最多 5 层，够所有见过的形状）。
   */
  let node: Record<string, unknown> | null = root;
  let music: unknown[] = [];
  for (let depth = 0; node && depth < 6; depth += 1) {
    const result = node.result;
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const list = (result as Record<string, unknown>).music;
      if (Array.isArray(list) && list.length) {
        music = list;
        break;
      }
    }
    const next: unknown = node.data ?? node.output;
    node = next && typeof next === 'object' && !Array.isArray(next)
      ? (next as Record<string, unknown>)
      : null;
  }
  const tracks: SunoMusicTrack[] = [];
  for (const item of music) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const url = typeof record.audio_url === 'string' ? record.audio_url.trim() : '';
    if (!url) continue;
    const duration = Number(record.duration);
    tracks.push({
      url,
      ...(typeof record.title === 'string' && record.title.trim()
        ? { title: record.title.trim() }
        : {}),
      ...(typeof record.lyrics === 'string' && record.lyrics.trim()
        ? { lyrics: record.lyrics.trim() }
        : {}),
      ...(Number.isFinite(duration) && duration > 0 ? { durationSeconds: duration } : {}),
      ...(typeof record.image_url === 'string' && record.image_url.trim()
        ? { coverUrl: record.image_url.trim() }
        : {}),
    });
  }
  if (tracks.length) return tracks;
  // 兜底：真机里 `data.result_url` 是第一首的 mp3（只有它时至少别把任务判成没结果）。
  let task: Record<string, unknown> | null = root;
  for (let depth = 0; task && depth < 3; depth += 1) {
    const value = task.result_url;
    if (typeof value === 'string' && value.trim()) return [{ url: value.trim() }];
    const next: unknown = task.data;
    task = next && typeof next === 'object' && !Array.isArray(next)
      ? (next as Record<string, unknown>)
      : null;
  }
  return [];
}

/**
 * 图层拆分的**结果顺序与去重**。
 *
 * 2026-11-21 真机实测的坑：一次拆分回的 JSON 里同一个底图会出现**两次**，而且 URL 不同 ——
 *   `data.result_url`             = `https://rh-hk-images.xiaoyaoyou.com/…/c891f93e.png`
 *   `data.data.content.image_url` = `https://rh-hk-images-1252422369.cos.ap-hongkong.myqcloud.com/…/c891f93e.png`
 * 两个域名指向同一份对象，通用收集（collectResultRefs）按完整 URL 去重就会算成两张，
 * 于是画布上「13 张结果」里前两格都是底图 —— 用户点的「图层 1」其实是底图，后面全错位一格。
 *
 * 所以图层拆分这条链只认顺序表：`data.data.content.image_urls` 是上游按 zindex 排好的完整列表
 * （底图在最前、图层依次跟上），按**文件名**去重（同名的不同签名域名 = 同一张图）。
 * 列表缺失（少见）回空数组，由调用方退回通用收集。
 */
export function layerResultUrls(parsed: unknown): string[] {
  const content = (
    parsed as { data?: { data?: { content?: { image_urls?: unknown } } } } | null
  )?.data?.data?.content;
  const list = Array.isArray(content?.image_urls)
    ? content.image_urls.filter(
        (item): item is string => typeof item === 'string' && Boolean(item.trim()),
      )
    : [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of list) {
    const url = raw.trim();
    const file = url.split('?')[0].split('/').pop() ?? url;
    if (seen.has(file)) continue;
    seen.add(file);
    urls.push(url);
  }
  return urls;
}

/**
 * 图层的**几何**：文档画布尺寸 + 每一层该贴在哪儿、多大。
 *
 * 为什么必须有它（2026-11-21 用 PIL 对真机回执做过四种假设的像素对比）：
 * 图层 PNG 不是「整幅文档 + 透明」，而是**元素区域按统一倍数放大后的裁片**
 * （例：bbox 588×220 的图层 PNG 是 1062×397，两个方向都是 1.806 倍），
 * 所以贴回文档的正确做法是「按 bbox 的矩形**缩放**贴」——
 * 实测全量重建与原图最接近（平均通道差 17.6，其余假设 26.7 / 27.2）。
 * 拿不到 bbox 时退化成整幅文档（底图 zindex 0 就是这种，没有 boundingBox 字段）。
 *
 * `boundingBox.absolute` 是文档像素坐标 [x0, y0, x1, y1]（`normalized` 是同一组值 ÷ 文档尺寸 ×1000）。
 */
export interface LayerStackLayer {
  url: string;
  name?: string;
  /** 0 = 底图（最下层），越大越靠上。 */
  zindex: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayerStack {
  /** 文档画布尺寸（= 底图尺寸）。 */
  width: number;
  height: number;
  layers: LayerStackLayer[];
}

/** `"1424x800"` → `{width, height}`；认不出来回 null。 */
function parseSize(value: unknown): { width: number; height: number } | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(value.trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * 从回执的 `data.data.content.layers[]` 取图层几何（按 zindex 升序 = 从下往上）。
 * 拿不到（老端点 / 没有 layers 字段）回 null，调用方退回「当普通多图处理」。
 */
export function layerStackOf(parsed: unknown): LayerStack | null {
  const content = (
    parsed as { data?: { data?: { content?: { layers?: unknown } } } } | null
  )?.data?.data?.content;
  const rawLayers = Array.isArray(content?.layers) ? content.layers : [];
  const items = rawLayers
    .map((raw, index) => (raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item, index) => ({
      item,
      index,
      zindex: Number.isFinite(Number(item.zindex)) ? Number(item.zindex) : index,
      size: parseSize(item.size),
    }));
  if (!items.length) return null;
  // 文档尺寸 = 底图（zindex 0）的 size；底图缺失时取所有 size 里最大的那个
  const base = items.find((entry) => entry.zindex === 0) ?? items[0];
  let width = base?.size?.width ?? 0;
  let height = base?.size?.height ?? 0;
  if (!width || !height) {
    for (const entry of items) {
      if (!entry.size) continue;
      width = Math.max(width, entry.size.width);
      height = Math.max(height, entry.size.height);
    }
  }
  const layers: LayerStackLayer[] = [];
  for (const entry of items.slice().sort((a, b) => a.zindex - b.zindex)) {
    const url = typeof entry.item.url === 'string' ? entry.item.url.trim() : '';
    if (!url) continue;
    const box = (entry.item.boundingBox as { absolute?: unknown } | undefined)?.absolute;
    const values = Array.isArray(box) ? box.map((value) => Number(value)) : [];
    let x = 0;
    let y = 0;
    let w = width;
    let h = height;
    if (values.length === 4 && values.every((value) => Number.isFinite(value))) {
      x = Math.max(0, Math.min(width, Math.round(values[0])));
      y = Math.max(0, Math.min(height, Math.round(values[1])));
      w = Math.max(1, Math.min(width - x, Math.round(values[2] - values[0])));
      h = Math.max(1, Math.min(height - y, Math.round(values[3] - values[1])));
    }
    layers.push({
      url,
      ...(typeof entry.item.name === 'string' && entry.item.name.trim()
        ? { name: entry.item.name.trim().slice(0, 60) }
        : {}),
      zindex: entry.zindex,
      x,
      y,
      width: w,
      height: h,
    });
  }
  if (!layers.length || !width || !height) return null;
  return { width, height, layers };
}

/**
 * 画布档位 → 图层拆分端点真收的档位词。
 *
 * 端点只认 `auto` / `1k` / `1.5k` / `2k` 四个词（官网 llms.txt 的 metadata.resolution 表），
 * 画布下拉里的 `4K`、视频档 `720p/1080p` 一律夹到能跑的档：4K/2K→2k、1.5K→1.5k、1K→1k，
 * 认不出来按官方默认 `auto`（= 沿用输入图的分辨率档，最省也最不容易糊）。
 */
export function zzaiLayerResolution(body: Record<string, unknown> | null): string {
  const raw = typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  if (raw === '1.5k' || raw === '1.5') return '1.5k';
  if (raw === '1k' || raw === '720p') return '1k';
  if (raw === '2k' || raw === '4k' || raw === '1080p' || raw === '1440p') return '2k';
  return 'auto';
}

/**
 * GPT Image 2.6 低价版的档位：只有 `1k` / `2k` / `4k`，**认不出来按 1k**。
 *
 * 为什么不复用 zzaiImageResolution（它的默认是 2k）：这条模型 1K 是固定 ¥0.044，
 * 2K/4K 按实际用量结算（¥0.236 / ¥0.315 量级）—— 一个没填档位的请求不该悄悄按 2K 计费。
 */
export function zzaiGptImageResolution(body: Record<string, unknown> | null): string {
  const raw = typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  if (raw === '4k') return '4k';
  if (raw === '2k' || raw === '1440p' || raw === '1080p') return '2k';
  return '1k';
}

/**
 * Nano Banana（香蕉）系列的档位：`0.5k` / `1k` / `2k` / `4k`，**认不出来按 1k**。
 *
 * 与 g 系同一套「猜不出就走最小档」的思路：文档默认 1k，且 2K/4K 更贵。
 * `0.5K` 只有 nb-2 收；别的 SKU 选了 0.5K（只可能来自手填/旧节点）也按 1k 发，
 * 因为端点是「不认识的档位直接 400」，而不是自动降级。
 */
export function zzaiNanoBananaResolution(body: Record<string, unknown> | null): string {
  const raw = typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  if (raw === '0.5k' || raw === '0.5') return '0.5k';
  if (raw === '4k') return '4k';
  if (raw === '2k' || raw === '1440p' || raw === '1080p') return '2k';
  return '1k';
}

/**
 * Nano Banana 3 的档位：顶层 `resolution` 且**大写**（`1K` / `2K` / `4K` / 低价版 `8K`）。
 * 认不出来按 `1K`（文档默认、也是最便宜的一档）；8K 是否合法由调用方按模型档位表再夹一次。
 */
export function zzaiNb3Resolution(body: Record<string, unknown> | null): string {
  const raw = typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  if (raw === '8k') return '8K';
  if (raw === '4k') return '4K';
  if (raw === '2k' || raw === '1440p' || raw === '1080p') return '2K';
  return '1K';
}

/**
 * Nano Banana 3 的画幅：顶层 `aspect_ratio`（与旧 NB 的 `size` 不同）。
 * 只有模型参数表里列了 `auto` 的（低价版 / 图层拆分）才允许 `auto`；缺省/不认得的按 fallback。
 */
export function zzaiNb3AspectRatio(
  body: Record<string, unknown> | null,
  profile: ChannelImageProfile | null,
  fallback: string,
): string {
  const allowed = profile?.aspectRatios?.length ? profile.aspectRatios : [];
  const raw = typeof body?.aspectRatio === 'string' ? body.aspectRatio.trim().toLowerCase() : '';
  if (raw === 'auto' && allowed.includes('auto')) return 'auto';
  const ratio = channelAspectRatio(body);
  if (ratio && (!allowed.length || allowed.includes(ratio))) return ratio;
  if (allowed.includes(fallback)) return fallback;
  return allowed[0] ?? fallback;
}

/**
 * 画质：`auto` / `low` / `medium` / `high` / `xhigh` / `max`。
 *
 * 画布的图片节点上 `quality` 字段默认是 `auto`（vendor 的 buildImageRequest 兜底写的），
 * 这个模型也正好吃 `auto`，所以认不出来就回 `auto` —— 别把一个端点不认识的词发上去。
 */
export function zzaiImageQuality(body: Record<string, unknown> | null): string {
  const raw = typeof body?.quality === 'string' ? body.quality.trim().toLowerCase() : '';
  const allowed = ZZAI_GPT_IMAGE_PROFILE.qualities ?? ['auto'];
  return allowed.find((item) => item === raw) ?? 'auto';
}

/** 规划强度：`low` / `medium` / `high`（GPT Image 2.6 Flare / Sunburst 的 `complexity`）。 */
export function zzaiImageComplexity(
  body: Record<string, unknown> | null,
  profile: ChannelImageProfile | null = null,
): string {
  const raw = typeof body?.complexity === 'string' ? body.complexity.trim().toLowerCase() : '';
  const allowed = profile?.complexities?.length
    ? profile.complexities
    : ZZAI_GPT_IMAGE_COMPLEXITIES;
  return allowed.find((item) => item === raw) ?? 'high';
}

/** 输出格式：只收 `png` / `jpeg` / `webp`（`jpg` 是别名的兼容写法，这里统一成 `jpeg`）。 */
export function zzaiImageOutputFormat(body: Record<string, unknown> | null): string {
  const raw = typeof body?.output_format === 'string' ? body.output_format.trim().toLowerCase() : '';
  if (raw === 'jpg' || raw === 'jpeg') return 'jpeg';
  if (raw === 'webp') return 'webp';
  // 默认 png：结果要进画布 / 调色合成器，有损格式在这一步就开始掉细节。
  return 'png';
}

/** 这个视频模型是不是「只收源视频」的超分模型（画布上不必填提示词/时长）。 */
export function isVideoUpscaler(modelId: string): boolean {
  return zzaiVideoProfile(modelId)?.upscaler === true;
}

/**
 * 画布档位 → 超分端点真收的档位词。
 *
 * 与 H3 的 `closestVideoResolution` 不同：这家的大档位是 `2K`/`4K`（大写 K），
 * 小档位才是 `720p`/`1080p`（小写 p）。统一转成官方写法，猜不出来按文档默认 1080p。
 */
export function upscaleTargetResolution(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw === '720p' || raw === '1080p') return raw;
  if (raw === '2k') return '2K';
  if (raw === '4k') return '4K';
  return '1080p';
}

/** 画布下拉 → 超分端点真收的质量词（大小写敏感：`Ultra`/`Max`/…；不认识按默认 Max）。 */
export function upscaleQuality(value: unknown): string {
  const allowed = ZZAI_TOPAZ_UPSCALER_PROFILE.qualities ?? ['Max'];
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const hit = allowed.find((item) => item.toLowerCase() === raw);
  return hit ?? ZZAI_TOPAZ_UPSCALER_PROFILE.defaultQuality ?? 'Max';
}

/** 画布档位（720p/1080p/1K…）→ 端点真收的档位。 */
export function closestVideoResolution(desired: string, allowed: readonly string[]): string | null {
  const raw = desired.trim().toLowerCase();
  if (!raw) return null;
  if (allowed.includes(raw)) return raw;
  const pick = /^(\d+(?:\.\d+)?)\s*[pP]$/.exec(raw);
  const wanted = pick ? Number(pick[1]) : null;
  if (wanted === null || !Number.isFinite(wanted)) return allowed[0] ?? null;
  let best = allowed[0] ?? null;
  let bestDistance = Infinity;
  for (const candidate of allowed) {
    const digits = /^(\d+)\s*[pP]$/.exec(candidate);
    if (!digits) continue;
    const distance = Math.abs(Number(digits[1]) - wanted);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

/** 画布宽高比 → 端点真收的宽高比（按对数值最接近，1:1 这种两边都不像时取第一个）。 */
export function closestAspectRatio(desired: string, allowed: readonly string[]): string | null {
  const raw = desired.trim().toLowerCase();
  const parse = (value: string) => {
    const match = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/.exec(value);
    if (!match) return null;
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (!(a > 0) || !(b > 0)) return null;
    return a / b;
  };
  if (!raw) return null;
  if (allowed.includes(raw)) return raw;
  const wanted = parse(raw);
  if (wanted === null) return allowed[0] ?? null;
  let best = allowed[0] ?? null;
  let bestDistance = Infinity;
  for (const candidate of allowed) {
    const value = parse(candidate);
    if (value === null) continue;
    const distance = Math.abs(Math.log(value) - Math.log(wanted));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

/**
 * 视频时长 → 该模型允许的整秒（夹到区间里；有 `secondStep` 时再吸附到等间距的枚举档）。
 *
 * 例（MiniMax H3 OW：5/10/15，step 5）：4 → 5、7 → 5、8 → 10、11 → 10、20 → 15。
 * 吸附而不是直接夹到上下限：用户选 11 秒想要的是「长一点」，给 10 比给 5 更贴近意图。
 */
export function clampSeconds(
  value: unknown,
  profile: Pick<ChannelVideoProfile, 'minSeconds' | 'maxSeconds' | 'secondStep'>,
): number | null {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const clamped = Math.min(profile.maxSeconds, Math.max(profile.minSeconds, Math.round(seconds)));
  const step = Number(profile.secondStep);
  if (!Number.isFinite(step) || step <= 1) return clamped;
  const snapped = profile.minSeconds + Math.round((clamped - profile.minSeconds) / step) * step;
  return Math.min(profile.maxSeconds, Math.max(profile.minSeconds, snapped));
}


const DEFAULT_TIMEOUT_MS = 900_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_MODELS_PER_CHANNEL = 200;
const MAX_MODEL_ID_LENGTH = 160;
/** 自定义显示名（= 画布上的模型名）长度上限；界面输入框也按这个数字限长。 */
const MAX_MODEL_LABEL_LENGTH = 80;
const CHANNEL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function cloudChannelsPath(dataDir: string): string {
  return join(dataDir, 'cloud-channels.json');
}

/** 通道请求/配置相关的错误（带可操作 hint，界面直接显示）。 */
export class ChannelRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint: string | undefined;
  constructor(message: string, status = 422, code = 'CHANNEL_REQUEST_INVALID', hint?: string) {
    super(message);
    this.name = 'ChannelRequestError';
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

// ------------------------------------------------------------------ 存储

function sanitizeModel(input: unknown): CloudChannelModel | null {
  const record = (input ?? {}) as Record<string, unknown>;
  const rawId = typeof record.id === 'string' ? record.id.trim() : '';
  if (!rawId || rawId.length > MAX_MODEL_ID_LENGTH) return null;
  if (/[\s\u0000-\u001f]/.test(rawId)) return null;
  const kind =
    typeof record.kind === 'string' && (CHANNEL_KINDS as readonly string[]).includes(record.kind)
      ? (record.kind as CloudKind)
      : guessChannelModelKind(rawId);
  // 自定义显示名：控制字符换成空格、最长 80 —— 它会被当作**画布上的模型名**，
  // 太长或带换行会把模型下拉与节点撑坏（界面那边也限长，这里只是兜底）。
  const label = (typeof record.label === 'string' ? record.label : '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MODEL_LABEL_LENGTH);
  return { id: rawId, kind, ...(label ? { label } : {}) };
}

function sanitizePaths(input: unknown): Partial<Record<CloudKind, string>> {
  const record = (input ?? {}) as Record<string, unknown>;
  const paths: Partial<Record<CloudKind, string>> = {};
  for (const kind of CHANNEL_KINDS) {
    const value = record[kind];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('/')) continue;
    paths[kind] = trimmed;
  }
  return paths;
}

function normalizeBaseUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return value.replace(/\/+$/, '');
}

/** 通道 slug → 键名/界面标识；只允许小写字母数字与 `-` `_`。 */
export function channelIdFromLabel(label: string, taken: readonly string[] = []): string {
  const ascii = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  let base = ascii && CHANNEL_ID_PATTERN.test(ascii) ? ascii : 'channel';
  if (taken.includes(base)) {
    let index = 2;
    while (taken.includes(`${base}-${index}`)) index += 1;
    base = `${base}-${index}`;
  }
  return base;
}

/**
 * 校验 + 归一一条通道配置。
 * `previous` 是同一 id 的旧配置：**apiKey 缺省（undefined）= 保持旧值**，空串 = 清掉。
 */
export function sanitizeChannel(
  input: unknown,
  previous?: CloudChannel,
): { channel: CloudChannel } | { error: string; code: string } {
  const record = (input ?? {}) as Record<string, unknown>;
  const baseUrl = normalizeBaseUrl(typeof record.baseUrl === 'string' ? record.baseUrl : '');
  if (!baseUrl) {
    return {
      error: 'Base URL 必须是 http/https 地址（例如 https://api-inference.modelscope.cn/v1）。',
      code: 'CHANNEL_BASE_URL_INVALID',
    };
  }
  const rawId = typeof record.id === 'string' ? record.id.trim().toLowerCase() : '';
  const id = rawId && CHANNEL_ID_PATTERN.test(rawId) ? rawId : previous?.id ?? '';
  if (!id) {
    return { error: '通道标识不合法（只允许小写字母、数字、- 和 _）。', code: 'CHANNEL_ID_INVALID' };
  }
  const label =
    (typeof record.label === 'string' ? record.label.trim() : '') || previous?.label || id;
  if (label.length > 60) {
    return { error: '通道名称最长 60 个字符。', code: 'CHANNEL_LABEL_TOO_LONG' };
  }
  let apiKey: string;
  if (typeof record.apiKey === 'string') apiKey = record.apiKey.trim();
  else apiKey = previous?.apiKey ?? '';

  const rawTimeout = Number(record.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= MIN_TIMEOUT_MS && rawTimeout <= MAX_TIMEOUT_MS
      ? Math.trunc(rawTimeout)
      : previous?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const rawModels = Array.isArray(record.models) ? record.models : previous?.models ?? [];
  const models: CloudChannelModel[] = [];
  const seen = new Set<string>();
  for (const item of rawModels.slice(0, MAX_MODELS_PER_CHANNEL * 2)) {
    const model = sanitizeModel(item);
    if (!model) continue;
    const key = model.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(model);
    if (models.length >= MAX_MODELS_PER_CHANNEL) break;
  }

  const paths = sanitizePaths(record.paths !== undefined ? record.paths : previous?.paths);
  // 方言：显式给了 CHANNEL_DIALECTS 里的值才写进去；给空串、给别的值、或不给 = **自动**
  // （按地址判定）。这样界面上的「自动」是可回退的，不会有一个写死的旧值赖着不走。
  const rawDialect = typeof record.dialect === 'string' ? record.dialect.trim().toLowerCase() : '';
  const dialect = (CHANNEL_DIALECTS as readonly string[]).includes(rawDialect)
    ? (rawDialect as ChannelDialect)
    : undefined;
  const now = Date.now();
  return {
    channel: {
      id,
      label,
      baseUrl,
      apiKey,
      paths,
      ...(dialect ? { dialect } : {}),
      timeoutMs,
      models,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    },
  };
}

/** 读通道表；文件不存在/坏 JSON 都当空表（设置页不能因为坏文件打不开）。 */
export async function readCloudChannels(dataDir: string): Promise<CloudChannel[]> {
  const file = cloudChannelsPath(dataDir);
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return [];
  }
  const raw = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { channels?: unknown })?.channels)
      ? ((parsed as { channels: unknown[] }).channels as unknown[])
      : [];
  const channels: CloudChannel[] = [];
  for (const item of raw) {
    const result = sanitizeChannel(item);
    if ('channel' in result) channels.push(result.channel);
  }
  return channels;
}

export async function writeCloudChannels(
  dataDir: string,
  channels: readonly CloudChannel[],
): Promise<void> {
  mkdirSync(dataDir, { recursive: true });
  const file = cloudChannelsPath(dataDir);
  const tmp = `${file}.tmp`;
  const body = JSON.stringify({ version: 1, channels }, null, 2);
  // 密钥明文落盘：POSIX 上把文件权限收紧到仅本人可读写（Windows 继承用户目录 ACL）
  await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, file);
}

// ------------------------------------------------------------------ 模型类型推断

/**
 * 从模型 ID 猜画布媒体类型（界面里每条都能改，猜错的代价只是要手动改一次）。
 *
 * 顺序有意：先视频、再音频、再文本，最后才是图像 —— 因为 `Qwen/Qwen2.5-VL` 这类
 * 名字里同时带 `vl`（视觉）和 `qwen`，它是**文本**模型；而默认值（什么都没命中）
 * 取图像，因为画布上图片节点是最常用的那类。
 */
const KIND_HINTS: ReadonlyArray<readonly [RegExp, CloudKind]> = Object.freeze([
  // 先把「名字里明说了是出图的」钉死：`kling/kling-v3-omni-image-generation` 同时带 kling（视频词根）
  // 与 image-generation，按下面「视频优先」的顺序会被猜成视频，于是勾进来挂到图片节点上是 422。
  [
    /(?:image[-_]?generation|image[-_]?edit|image[-_]?synthesis|text[-_]?to[-_]?image|t2i)$/i,
    'image' as CloudKind,
  ],
  [
    // `minimax-h3-comfyui-*`（ZZAI 的 ComfyUI 工作流系列）名里没有 t2v/video 这类词根，
    // 不单独列就会被落到下面的默认值「图像」—— 勾进来挂到视频节点上是 422。
    // `Topaz-Upscale-*` / `RH-Upscale` 是 ZZAI 的视频超分（v1.100），名字里同样没有 video。
    /(?:^|[-_/.])(?:t2v|i2v|v2v|video|veo|sora|kling|seedance|wan2|hunyuanvideo|hailuo|cogvideo|ltx|minimax-h3-comfyui|topaz[-_ ]?upscale|rh[-_ ]?upscale)/i,
    'video' as CloudKind,
  ],
  [
    /(?:^|[-_/.])(?:tts|asr|audio|music|voice|speech|suno|mureka|cosyvoice|sambert)/i,
    'audio' as CloudKind,
  ],
  [
    /(?:^|[-_/.])(?:chat|llm|instruct|vl|vision|deepseek|glm|kimi|moonshot|qwen\d|qwq|gpt-4|gpt-5|gpt-oss|claude|gemini|minimax-m)/i,
    'text' as CloudKind,
  ],
  [
    /(?:image|t2i|i2i|flux|seedream|stable-diffusion|sd3|sdxl|kolors|dall-e|imagen|hunyuanimage|qwen-image)/i,
    'image' as CloudKind,
  ],
]);

export function guessChannelModelKind(id: string): CloudKind {
  for (const [pattern, kind] of KIND_HINTS) {
    if (pattern.test(id)) return kind;
  }
  return 'image';
}

// ------------------------------------------------------------------ 查询

export interface ResolvedChannelModel {
  channel: CloudChannel;
  model: CloudChannelModel;
}

/** 按模型 ID（画布节点上存的名字）找通道；精确 → 忽略大小写 → 画布显示名 → 端点 ID。 */
export function resolveChannelModel(
  channels: readonly CloudChannel[],
  name: string,
  kind?: CloudKind,
): ResolvedChannelModel | null {
  const wanted = name.trim();
  if (!wanted) return null;
  const candidates: Array<ResolvedChannelModel & { canvasName: string }> = [];
  for (const channel of channels) {
    for (const model of channel.models) {
      if (kind && model.kind !== kind) continue;
      candidates.push({ channel, model, canvasName: channelModelName(channel, model) });
    }
  }
  return (
    candidates.find((item) => item.model.id === wanted) ??
    candidates.find((item) => item.canvasName === wanted) ??
    candidates.find((item) => item.model.id.toLowerCase() === wanted.toLowerCase()) ??
    candidates.find((item) => (item.model.label ?? '') === wanted) ??
    null
  );
}

/**
 * 一条通道模型在**画布上**的名字。
 *
 * 默认是 `${通道名} · ${端点模型 ID}`（与上游「同一 canonicalModel 的多个来源用名字后缀区分」同一套路数）：
 * 两个通道都提供 `gpt-image-1` 时，画布节点上存的名字仍然能分辨出该走哪条通道 ——
 * 否则二级来源选中后落到节点上的还是同一个名字，host 只能永远挑第一条通道（静默走错）。 */
export function channelModelName(channel: CloudChannel, model: CloudChannelModel): string {
  const label = model.label?.trim();
  if (label) return label;
  return `${channel.label} · ${model.id}`;
}

export interface ChannelModelEntry {
  name: string;
  modelId: string;
  kind: CloudKind;
  channelId: string;
  channelLabel: string;
}

/** 所有通道提供的模型（model-availability 与前端运行时注册表都用它）。 */
export function channelModelEntries(channels: readonly CloudChannel[]): ChannelModelEntry[] {
  const entries: ChannelModelEntry[] = [];
  for (const channel of channels) {
    for (const model of channel.models) {
      entries.push({
        name: channelModelName(channel, model),
        modelId: model.id,
        kind: model.kind,
        channelId: channel.id,
        channelLabel: channel.label,
      });
    }
  }
  return entries;
}

/** 界面用：**绝不回密钥**，只回「配没配」。 */
export function publicChannel(channel: CloudChannel): Record<string, unknown> {
  return {
    id: channel.id,
    label: channel.label,
    baseUrl: channel.baseUrl,
    apiKeySet: Boolean(channel.apiKey),
    paths: channel.paths,
    // dialect 缺省 = null（界面显示「自动」）；dialectDetected 是**实际生效**的那套，
    // 让用户一眼看出「自动」现在判成了什么，而不用去猜域名规则。
    dialect: channel.dialect ?? null,
    dialectDetected: channelDialect(channel),
    timeoutMs: channel.timeoutMs,
    // 视频模型的参数表顺手带给界面：档位 / 宽高比 / 时长区间按模型**真收的**来出下拉，
    // 别让用户选到必然 400 的组合（ZZAI 的 ComfyUI 各工作流词表完全不同）。
    models: channel.models.map((model) => {
      const dialectOfChannel = channelDialect(channel);
      const zhenzhen = dialectOfChannel === 'zhenzhen';
      // 视频参数表两个方言都给：FisherAI 与 ZZAI 是同一套上游（同一批模型 ID、
      // 同样的 /video/generations 形状），`zzaiVideoProfile` 只认它认得的那批，
      // 其余（别家 t2v/i2v）照旧回 null —— 界面上不会凭空多出档位限制。
      const sharesVideoProfiles = zhenzhen || dialectOfChannel === 'workfisher';
      if (model.kind === 'video') {
        // 移动云 MoMA 是另一张表（Seedance 2.0/2.5：480p–1080p、4–15s / 4–30s、ratio 7 档）。
        // 百炼只翻了万相3.0（wan3.0-video / -prime）：2–30s、7 档比例（含 adaptive）、参考图 10 张。
        const profile =
          dialectOfChannel === 'ecloud'
            ? ecloudVideoProfile(model.id)
            : sharesVideoProfiles
              ? zzaiVideoProfile(model.id)
              : dialectOfChannel === 'dashscope'
                ? wan3VideoProfile(model.id)
                : null;
        return profile ? { ...model, videoProfile: profile } : model;
      }
      // 图像侧同理：图层拆分模型要带档位表（`auto`/`1k`/`1.5k`/`2k`）与「只吃一张图」的语义，
      // 否则界面上会按普通文生图给它 1K/2K/4K 与 14 张参考图。
      if (model.kind === 'image') {
        // Midjourney 的动作参数表（要不要任务号/序号/方向、收不收提示词）由 host 统一下发，
        // 免得界面自己再抄一份 16 行的表、两边慢慢对不上（v1.112）。
        const mj = channelDialect(channel) === 'midjourney' ? midjourneyActionSpec(model.id) : null;
        // Qwen-Image（百炼异步文生图 3.0/2.1）也有一张自己的参数表：1K/2K 两档、八档宽高比、
        // n≤6、每档参考价 —— 不下发的话界面会按可灵那套给它 1K/2K/4K + 三档比例 + n≤9。
        const profile = zhenzhen
          ? zzaiImageProfile(model.id)
          : dialectOfChannel === 'dashscope'
            ? dashscopeImageProfile(model.id)
            : null;
        return {
          ...model,
          ...(profile ? { imageProfile: profile } : {}),
          ...(mj ? { mjProfile: mj } : {}),
        };
      }
      // 音频侧：语音合成要带音色下拉与台词长度区间（不传 voice_id 的请求会跑完才 FAILURE）；
      // 音乐生成（Suno）带的是版本词表 + 「一次固定 2 首」的语义（见 ChannelMusicProfile）。
      if (model.kind === 'audio') {
        const music = sunoMusicProfile(model.id);
        if (music) return { ...model, musicProfile: music };
        const profile = zhenzhen ? zzaiAudioProfile(model.id) : null;
        return profile ? { ...model, audioProfile: profile } : model;
      }
      return model;
    }),
    updatedAt: channel.updatedAt ?? null,
  };
}

// ------------------------------------------------------------------ 探测端点模型列表

export interface ChannelProbeResult {
  endpoint: string;
  models: string[];
  total: number | null;
  /** 端点自报的名字（某些中转站会回 name/display_name）。 */
  notes: string[];
}

function collectProbeModels(parsed: unknown): { ids: string[]; total: number | null } {
  const ids: string[] = [];
  let total: number | null = null;
  if (!parsed || typeof parsed !== 'object') return { ids, total };
  const body = parsed as Record<string, unknown>;
  if (typeof body.total === 'number' && Number.isFinite(body.total)) total = body.total;
  const push = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) ids.push(value.trim());
  };
  const list = Array.isArray(body.data)
    ? body.data
    : Array.isArray(body.models)
      ? body.models
      : Array.isArray((body.data as { models?: unknown })?.models)
        ? ((body.data as { models: unknown[] }).models as unknown[])
        : [];
  for (const item of list) {
    if (typeof item === 'string') {
      push(item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    push(record.id ?? record.model ?? record.name);
  }
  return { ids: [...new Set(ids)], total };
}

/**
 * 读 `GET {baseUrl}/models`（OpenAI 兼容的模型清单），供界面多选。
 *
 * 兼容三种形状：`{data:[{id}]}`（OpenAI/魔搭）、`{models:[...]}`、`{data:{models:[...]}}`。
 * 魔搭这类分页端点会带 `total`：清单少于 total 时再按 `?page_number=1&page_size=200` 取一次。
 */
export async function probeChannelModels(input: {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}): Promise<ChannelProbeResult> {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  if (!baseUrl) {
    throw new ChannelRequestError(
      'Base URL 必须是 http/https 地址。',
      422,
      'CHANNEL_BASE_URL_INVALID',
    );
  }
  const fetcher = input.fetcher ?? globalThis.fetch;
  const timeout = Math.min(Math.max(input.timeoutMs ?? 20_000, 3_000), 60_000);
  const request = async (url: string) => {
    let response: Response;
    try {
      response = await fetcher(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
        },
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      throw new ChannelRequestError(
        `读模型清单失败：端点不可达（${error instanceof Error ? error.message : String(error)}）。`,
        502,
        'CHANNEL_UNREACHABLE',
        '确认 Base URL 能在这台机器上访问（内网地址、需要代理的地址都可能不通）。',
      );
    }
    const raw = await response.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const message =
        (parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
          ? ((parsed as { error: string }).error)
          : '') ||
        (parsed &&
        typeof parsed === 'object' &&
        typeof ((parsed as { error?: { message?: unknown } }).error?.message) === 'string'
          ? String((parsed as { error: { message: string } }).error.message)
          : '') ||
        raw.slice(0, 200) ||
        `HTTP ${response.status}`;
      throw new ChannelRequestError(
        `读模型清单失败（HTTP ${response.status}）：${message}`,
        502,
        response.status === 401 || response.status === 403
          ? 'CHANNEL_UNAUTHORIZED'
          : 'CHANNEL_MODELS_FAILED',
        response.status === 401 || response.status === 403
          ? '这个端点的 API Key 没通过校验：请核对 Key 是否属于当前 Base URL。'
          : undefined,
      );
    }
    return collectProbeModels(parsed);
  };

  const endpoint = `${baseUrl}/models`;
  let result = await request(endpoint);
  const notes: string[] = [];
  if (result.total !== null && result.ids.length < result.total) {
    try {
      const paged = await request(`${endpoint}?page_number=1&page_size=200`);
      if (paged.ids.length > result.ids.length) {
        notes.push(`端点回报共 ${result.total} 个模型，已按分页取回 ${paged.ids.length} 个。`);
        result = { ids: paged.ids, total: paged.total ?? result.total };
      }
    } catch {
      notes.push(`端点回报共 ${result.total} 个模型，分页请求失败，只拿到前 ${result.ids.length} 个。`);
    }
  }
  return { endpoint, models: result.ids.sort((a, b) => a.localeCompare(b)), total: result.total, notes };
}

// ------------------------------------------------------------------ 画布请求 → OpenAI 请求

const EXTENSION_MIME: Readonly<Record<string, string>> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  // 视频节点的参考素材（`body.videos`）与参考音频（`body.audios`）也要能过 /files/upload：
  // 表里没有的话上传会用 'image/png' 当 MIME，端点收到一个「名字是 .mp4、类型是 png」的文件。
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
});

function referenceList(body: Record<string, unknown> | null): string[] {
  if (!body) return [];
  const raw = body.imageBase64;
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return values.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()));
}

/**
 * 参考素材的三种真实形态：
 *   - `url`：本来就是公网 http(s) 直链（原样给端点）；
 *   - `inline`：`data:image/png;base64,…`（画布内联 / 上游回的就是这种）；
 *   - `bytes`：本站素材库里的文件（字节已经读出来了）。
 *
 * 为什么要分出来：OpenAI / 魔搭要的是**内联或公网链接**，FisherAI **只要公网链接**
 * （data URL 会被当没传）。所以同一份素材在两条路上要落成不同形状。
 */
type ReferenceAsset =
  | { kind: 'url'; url: string }
  | { kind: 'inline'; dataUrl: string }
  | { kind: 'bytes'; filename: string; mime: string; bytes: Buffer };

/** 参考素材 → 真实形态（越界/读不出来都抛 ChannelRequestError，文案给界面直接用）。 */
async function resolveReferenceAssets(
  references: readonly string[],
  deps: { mediaStore?: MediaStore; maxBytes?: number } = {},
): Promise<ReferenceAsset[]> {
  const maxBytes = deps.maxBytes ?? 20 * 1024 * 1024;
  const assets: ReferenceAsset[] = [];
  for (const reference of references) {
    const value = reference.trim();
    if (!value) continue;
    if (value.startsWith('data:')) {
      assets.push({ kind: 'inline', dataUrl: value });
      continue;
    }
    const local = deps.mediaStore?.localPathForUrl(value);
    if (local) {
      const read = await deps.mediaStore?.readBytesForUrl(value);
      if (!read?.bytes) {
        throw new ChannelRequestError(
          `参考素材读不出来：${local.filename}`,
          404,
          'CHANNEL_REFERENCE_MISSING',
        );
      }
      if (read.bytes.byteLength > maxBytes) {
        throw new ChannelRequestError(
          `参考素材 ${local.filename} 超过单张 ${Math.round(maxBytes / 1024 / 1024)}MB 上限。`,
          413,
          'CHANNEL_REFERENCE_TOO_LARGE',
        );
      }
      assets.push({
        kind: 'bytes',
        filename: local.filename,
        mime: EXTENSION_MIME[extname(local.filename).toLowerCase()] ?? 'image/png',
        bytes: read.bytes as Buffer,
      });
      continue;
    }
    // 是我们素材库的 URL，但盘上没有这个文件（被删了 / 从没落盘）。以前这种情况会被下面
    // 那条「外链图片请先下载到素材库」兜住 —— 说的方向完全相反，用户会去重复上传一张明明
    // 在画布上看得见的图。所以先按「已不在库里」报。
    const ref = deps.mediaStore?.parseUrl(value) ?? null;
    if (ref) {
      throw new ChannelRequestError(
        `参考素材已不在素材库里：${ref.filename}。`,
        404,
        'CHANNEL_REFERENCE_MISSING',
        '这张参考图可能已被删除或被清理过；请重新选一张（从画布上重新连一次参考图，或重新上传）。',
      );
    }
    if (/^https?:\/\//i.test(value)) {
      assets.push({ kind: 'url', url: value });
      continue;
    }
    throw new ChannelRequestError(
      `参考素材读不出来：${value}。`,
      422,
      'CHANNEL_REFERENCE_UNREACHABLE',
      '画布素材库里的图片才能内联给云端端点；外链图片请先下载到素材库。',
    );
  }
  return assets;
}

/**
 * 参考素材 → 远程端点能拿到的形式（内联）。
 *
 * 画布节点上存的是本站素材 URL（`/api/aifisher/canvas/media/…`），外部端点访问不到，
 * 所以走素材库把字节读出来内联成 `data:image/png;base64,…`；data URL 与公网 URL 原样带上。
 */
export async function inlineChannelReferences(
  references: readonly string[],
  deps: { mediaStore?: MediaStore; maxBytes?: number } = {},
): Promise<string[]> {
  const assets = await resolveReferenceAssets(references, deps);
  return assets.map((asset) => {
    if (asset.kind === 'url') return asset.url;
    if (asset.kind === 'inline') return asset.dataUrl;
    return `data:${asset.mime};base64,${asset.bytes.toString('base64')}`;
  });
}

/**
 * 参考素材 → **公网 http(s) 直链**（百炼/可灵那条路只收这种）。
 *
 * 为什么不能像魔搭那样内联：可灵图像生成的 `content[].image` 文档写死了
 * 「参考图像的 URL，支持 HTTP 或 HTTPS 协议」，data URL 会直接被拒（或当没传）。
 * 画布上的素材都存在本机（`/api/aifisher/canvas/media/…`），外面看不见 ——
 * 所以这里**宁可报错也不偷偷丢掉参考图**：静默丢图听起来像「画布坏了」，用户根本无从下手。
 */
export async function publicChannelReferences(
  references: readonly string[],
  deps: { mediaStore?: MediaStore } = {},
): Promise<string[]> {
  const assets = await resolveReferenceAssets(references, deps);
  const urls: string[] = [];
  for (const asset of assets) {
    if (asset.kind === 'url') {
      urls.push(asset.url);
      continue;
    }
    const name = asset.kind === 'bytes' ? asset.filename : '（内联图）';
    throw new ChannelRequestError(
      `这条通道只收公网 http(s) 参考图，画布本机素材「${name}」不能直接提交。`,
      422,
      'CHANNEL_REFERENCE_NOT_PUBLIC',
      '可灵/百炼的图像任务要求参考图是公网直链；画布上的图片存在本机、外面访问不到。'
        + '先用「文生图」出图，或把这张图传到图床换成公网链接再连进来。',
    );
  }
  return urls;
}

// ------------------------------------------------------------------ 百炼临时文件上传（oss:// 临时 URL）

/**
 * 百炼「上传本地文件获取临时 URL」的凭证接口：
 *   GET {base}/api/v1/uploads?action=getPolicy&model={模型 ID}
 *
 * 参考图只收 HTTP(S) 的模型（可灵 v4 / Vidu i2.5 等）也能用本地素材了 ——
 * 官方免费临时存储会把文件放到 `oss://…`（48 小时有效），随后在**模型调用**的请求头里
 * 带 `X-DashScope-OssResourceResolve: enable` 就能用。
 * 文件与模型绑定：上传时指定的 model 必须与后面生成请求的 model 逐字一致。
 * 文档：https://help.aliyun.com/zh/model-studio/get-temporary-file-url
 */
export function dashscopeUploadPolicyUrl(baseUrl: string, modelId: string): string {
  const query = new URLSearchParams({ action: 'getPolicy', model: modelId });
  return `${dashscopeApiRoot(baseUrl)}/uploads?${query.toString()}`;
}

/**
 * 把一份素材字节传进百炼免费临时存储，拿到 `oss://…` 临时 URL（48 小时有效）。
 *
 * 三步（少一步就会被 endpoint 当无效 URL / 鉴权失败）：
 *   ① GET  /api/v1/uploads?action=getPolicy&model=…
 *      → data: { policy, signature, upload_dir, upload_host, oss_access_key_id,
 *                x_oss_object_acl, x_oss_forbid_overwrite, … }
 *   ② POST {data.upload_host}（multipart/form-data：OSS 的签名字段 + 最后一项 `file`）
 *      → 200；不返回 URL，要自己拼 `oss://{upload_dir}/{filename}`
 *   ③ 之后调用生成接口时带 `X-DashScope-OssResourceResolve: enable`（见 buildChannelRequest）
 *
 * 临时存储「上传免费、不做查询/修改」，所以按「通道 + 模型 + API Key + 字节」缓存 12 小时
 * （与 FisherAI / ZZAI 的参考图直链缓存共用一张表；不同模型的 oss URL 不能互用，key 必须带模型）。
 */
export async function uploadDashscopeFile(input: {
  channel: CloudChannel;
  modelId: string;
  bytes: Uint8Array;
  filename: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): Promise<string> {
  const fetcher = input.fetcher ?? globalThis.fetch;
  const timeoutMs = input.timeoutMs ?? 120_000;
  const baseUrl = input.channel.baseUrl.replace(/\/+$/u, '');
  const apiKey = input.channel.apiKey ?? '';
  const cacheKey = `dashscope|${baseUrl}|${input.modelId}|${createHash('sha1')
    .update(apiKey)
    .update('|')
    .update(input.bytes)
    .digest('hex')}`;
  const cached = uploadUrlCache.get(cacheKey);
  if (cached && Date.now() - cached.at < UPLOAD_URL_TTL_MS) return cached.url;

  let policyResponse: Response;
  try {
    policyResponse = await fetcher(dashscopeUploadPolicyUrl(baseUrl, input.modelId), {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ChannelRequestError(
      `获取百炼参考图上传凭证时连接失败：${describeFetchFailure(error)}`,
      502,
      'CHANNEL_UPLOAD_UNREACHABLE',
      '这一步只是给画布里的参考图换一张百炼临时 URL（免费）；确认这台机器能访问百炼接入地址后再点一次生成。',
    );
  }
  const policyRaw = await policyResponse.text().catch(() => '');
  let policyParsed: unknown = null;
  try {
    policyParsed = policyRaw ? JSON.parse(policyRaw) : null;
  } catch {
    policyParsed = null;
  }
  const policyBody = (policyParsed ?? {}) as Record<string, unknown>;
  const policyData =
    policyBody.data && typeof policyBody.data === 'object' && !Array.isArray(policyBody.data)
      ? (policyBody.data as Record<string, unknown>)
      : null;
  if (!policyResponse.ok || !policyData) {
    const message =
      (typeof policyBody.message === 'string' && policyBody.message) ||
      (typeof policyBody.code === 'string' && policyBody.code) ||
      policyRaw.slice(0, 200) ||
      `HTTP ${policyResponse.status}`;
    throw new ChannelRequestError(
      `百炼参考图上传凭证获取失败（HTTP ${policyResponse.status}）：${message}`,
      502,
      'CHANNEL_UPLOAD_REJECTED',
      '确认 API Key 属于北京地域、该模型已开通，并且通道 Base URL 是百炼的北京接入地址。',
    );
  }
  const field = (key: string): string =>
    typeof policyData[key] === 'string' ? String(policyData[key]).trim() : '';
  const uploadHost = field('upload_host');
  const uploadDir = field('upload_dir');
  const policy = field('policy');
  const signature = field('signature');
  const accessKeyId = field('oss_access_key_id');
  const objectAcl = field('x_oss_object_acl') || 'private';
  const forbidOverwrite = field('x_oss_forbid_overwrite') || 'true';
  if (!uploadHost || !uploadDir || !policy || !signature || !accessKeyId) {
    const missing = [
      !uploadHost && 'upload_host',
      !uploadDir && 'upload_dir',
      !policy && 'policy',
      !signature && 'signature',
      !accessKeyId && 'oss_access_key_id',
    ].filter(Boolean);
    throw new ChannelRequestError(
      `百炼返回的上传凭证不完整（缺少 ${missing.join(' / ')}），没法上传参考图。`,
      502,
      'CHANNEL_UPLOAD_REJECTED',
    );
  }
  const maxMb = Number(policyData.max_file_size_mb);
  if (Number.isFinite(maxMb) && maxMb > 0 && input.bytes.byteLength > maxMb * 1024 * 1024) {
    throw new ChannelRequestError(
      `参考素材「${input.filename}」超过百炼上传凭证允许的 ${maxMb}MB。`,
      413,
      'CHANNEL_REFERENCE_TOO_LARGE',
    );
  }

  const key = `${uploadDir.replace(/\/+$/u, '')}/${input.filename}`;
  const form = new FormData();
  // 字段名按官方 OSS 表单：file 必须放最后一项（其余顺序无关）。
  form.append('OSSAccessKeyId', accessKeyId);
  form.append('Signature', signature);
  form.append('policy', policy);
  form.append('x-oss-object-acl', objectAcl);
  form.append('x-oss-forbid-overwrite', forbidOverwrite);
  form.append('key', key);
  form.append('success_action_status', '200');
  const mime = EXTENSION_MIME[extname(input.filename).toLowerCase()] ?? 'image/png';
  form.append(
    'file',
    new Blob([input.bytes as unknown as BlobPart], { type: mime }),
    input.filename,
  );

  let uploadResponse: Response;
  try {
    uploadResponse = await fetcher(uploadHost, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ChannelRequestError(
      `上传参考素材到百炼临时存储失败：${describeFetchFailure(error)}`,
      502,
      'CHANNEL_UPLOAD_UNREACHABLE',
      '这一步只是上传参考图（免费、可安全重试）：确认这台机器能访问百炼返回的 OSS 上传地址后再点一次生成。',
    );
  }
  const uploadRaw = await uploadResponse.text().catch(() => '');
  if (!uploadResponse.ok) {
    throw new ChannelRequestError(
      `百炼临时存储拒收参考素材（HTTP ${uploadResponse.status}）：${uploadRaw.slice(0, 200) || '无响应正文'}`,
      502,
      'CHANNEL_UPLOAD_REJECTED',
      '上传凭证 300 秒内有效；重新点一次生成会重新申请凭证。',
    );
  }
  const url = `oss://${key}`;
  rememberUploadUrl(cacheKey, url);
  return url;
}

/**
 * 百炼模型的参考素材 → `oss://` 临时 URL（公网 http(s) 原样通过，不重复上传）。
 *
 * 只给「文档只收 URL、不支持内联 base64」的百炼图像模型用（可灵 v4 / Vidu i2.5）。
 * Qwen-Image 的同步编辑口走自己的 base64 内联（`inlineChannelReferences`）；
 * 可灵 v3-omni 暂时保持原样（文档只收 http(s)，本机素材仍给可操作 422）。
 */
export async function uploadDashscopeReferences(input: {
  channel: CloudChannel;
  modelId: string;
  references: readonly string[];
  mediaStore?: MediaStore;
  fetcher?: typeof fetch;
  maxBytes?: number;
}): Promise<string[]> {
  const assets = await resolveReferenceAssets(input.references, {
    ...(input.mediaStore ? { mediaStore: input.mediaStore } : {}),
    ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
  });
  const urls: string[] = [];
  for (let index = 0; index < assets.length; index += 1) {
    const asset = assets[index]!;
    if (asset.kind === 'url') {
      urls.push(asset.url);
      continue;
    }
    let bytes: Uint8Array;
    let mime: string;
    let extension: string;
    if (asset.kind === 'inline') {
      const comma = asset.dataUrl.indexOf(',');
      bytes = Buffer.from(comma >= 0 ? asset.dataUrl.slice(comma + 1) : '', 'base64');
      mime = /^data:([^;,]+)/.exec(asset.dataUrl)?.[1] ?? 'image/png';
      extension =
        Object.entries(EXTENSION_MIME).find(([, value]) => value === mime)?.[0] ?? '.png';
    } else {
      bytes = asset.bytes;
      mime = asset.mime;
      extension = extname(asset.filename).toLowerCase() || '.png';
    }
    // 文件名只用来 URLs 路径，不含用户数据；用序号避免多张同名图互相覆盖（凭证是 forbid-overwrite）。
    urls.push(
      await uploadDashscopeFile({
        channel: input.channel,
        modelId: input.modelId,
        bytes,
        filename: `reference-${index + 1}${extension}`,
        ...(input.fetcher ? { fetcher: input.fetcher } : {}),
      }),
    );
  }
  return urls;
}

/**
 * 参考素材 → FisherAI 的 `images[]`（**只收公网直链**）。
 *
 * 已经是公网链接的原样用；data URL / 本站素材先解码成字节，再 `POST /files/upload` 换直链。
 * 上传结果不吃缓存：签名链接会过期，缓存下来的反而是坏链接。
 */
export async function uploadChannelReferences(
  channel: CloudChannel,
  references: readonly string[],
  deps: { mediaStore?: MediaStore; maxBytes?: number; fetcher?: typeof fetch } = {},
): Promise<string[]> {
  const assets = await resolveReferenceAssets(references, deps);
  const urls: string[] = [];
  for (let index = 0; index < assets.length; index += 1) {
    const asset = assets[index]!;
    if (asset.kind === 'url') {
      urls.push(asset.url);
      continue;
    }
    const bytes =
      asset.kind === 'inline'
        ? Buffer.from(asset.dataUrl.slice(asset.dataUrl.indexOf(',') + 1), 'base64')
        : asset.bytes;
    const mime =
      asset.kind === 'inline'
        ? /^data:([^;,]+)/.exec(asset.dataUrl)?.[1] ?? 'image/png'
        : asset.mime;
    const extension =
      (asset.kind === 'bytes' && extname(asset.filename).toLowerCase()) ||
      Object.entries(EXTENSION_MIME).find(([, value]) => value === mime)?.[0] ||
      '.png';
    urls.push(
      await uploadChannelAsset({
        channel,
        bytes,
        filename: `reference-${index + 1}${extension}`,
        ...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
      }),
    );
  }
  return urls;
}

function roundTo(value: number, step: number): number {
  return Math.max(step, Math.round(value / step) * step);
}

/**
 * 画布档位 + 宽高比 → `长边 x 短边` 像素串（`1328x1328` 这种，魔搭/OpenAI 图像端点都用它）。
 *
 * 档位口径：`1K/2K/4K` = 长边 1024/2048/4096；`720p/1080p` = 长边 1280/1920；
 * `512` 这类纯数字 = 长边就是它。宽高比按 `a:b` 解，短边按比例算，最后对齐到 16 的倍数
 * （扩散模型的 VAE 下采样要求），并夹在 256–4096 之间。给不出档位就回 null（那就不带 size 字段）。
 */
export function sizeForRequest(body: Record<string, unknown> | null): string | null {
  const resolution = typeof body?.resolution === 'string' ? body.resolution.trim() : '';
  let longSide: number | null = null;
  const kilo = /^(\d+(?:\.\d+)?)\s*[kK]$/.exec(resolution);
  if (kilo) longSide = Math.round(Number(kilo[1]) * 1024);
  if (longSide === null) {
    const progressive = /^(\d{3,4})\s*[pP]$/.exec(resolution);
    if (progressive) longSide = Math.round((Number(progressive[1]) * 16) / 9);
  }
  if (longSide === null) {
    const plain = /^(\d{3,4})$/.exec(resolution);
    if (plain) longSide = Number(plain[1]);
  }
  if (longSide === null || !Number.isFinite(longSide)) return null;
  longSide = Math.min(Math.max(longSide, 256), 4096);

  const ratio = typeof body?.aspectRatio === 'string' ? body.aspectRatio.trim() : '';
  const match = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/i.exec(ratio);
  let width = longSide;
  let height = longSide;
  if (match) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (a > 0 && b > 0) {
      if (a >= b) {
        width = longSide;
        height = (longSide * b) / a;
      } else {
        height = longSide;
        width = (longSide * a) / b;
      }
    }
  }
  return `${roundTo(width, 16)}x${roundTo(height, 16)}`;
}

/**
 * FisherAI 的档位词：只认 `1k` / `2k` / `4k`（文档与上游 relayProvider 都是小写这三档）。
 *
 * 画布给的是 `1K`/`2K`/`4K`，也可能给 `720p`/`1080p` 这类视频档 —— 后者一律按 1k 处理，
 * 因为把这个端点不认识的档位原样发上去会 400，而不是自动降级。
 */
export function workfisherResolution(body: Record<string, unknown> | null): string {
  const raw = typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  if (raw === '4k') return '4k';
  if (raw === '2k' || raw === '1440p') return '2k';
  return '1k';
}

/**
 * ZZAI 图像的档位词：`1k` / `2k` / `4k`（文档默认 2k）。
 *
 * 与 FisherAI 同一套口径，但视频档（720p/1080p）按长短边折到 1k/2k ——
 * 图像任务拿到画布的视频档只可能来自「模型类型勾错」，原样发上去是 400。
 */
export function zzaiImageResolution(body: Record<string, unknown> | null): string {
  const raw = typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  if (raw === '4k') return '4k';
  if (raw === '2k' || raw === '1440p' || raw === '1080p') return '2k';
  if (raw === '1k' || raw === '720p') return '1k';
  return '2k';
}

/**
 * 百炼的档位词：`1k` / `2k` / `4k`（可灵 v3-omni 三档都收，v3 只收前三档里的 1k/2k）。
 * 视频档（720p/1080p）一律按 1k —— 这个端点不收像素档，原样发上去是 400。
 */
export function dashscopeResolution(body: Record<string, unknown> | null): string {
  const raw = typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  if (raw === '4k') return '4k';
  if (raw === '2k' || raw === '1440p') return '2k';
  return '1k';
}

/**
 * 百炼的图像张数：端点收 1–9（`parameters.n`），比通用的 `countOf` 上限 8 多一张。
 * 用户填 9 却只出 8 张是那种「没有任何报错」的失望，所以按端点自己的范围夹。
 */
export function dashscopeCount(body: Record<string, unknown> | null): number {
  const raw = Number(body?.generateCount);
  return Number.isFinite(raw) && raw > 1 ? Math.min(Math.trunc(raw), 9) : 1;
}

// ------------------------------------------------------------------ 百炼 Qwen-Image（3.0 / 2.1 系列：异步文生图 + 同步图生图）

/**
 * 百炼「Qwen-Image」3.0 / 2.1 系列有**两张口**（2026-12-14 接入文生图，同日补图生图）：
 *
 * 【文生图 · 异步】（没连参考图时走这条，文档：platform.qianwenai.com「Qwen — 异步图像生成」）
 *   POST {base}/api/v1/services/aigc/image-generation/generation   ← 与可灵 v3 同一条路径
 *   X-DashScope-Async: enable
 *   { model, input:{messages:[{role:'user', content:[{text}]}]},   ← content 有且只有一个 text（items:1–1）
 *     parameters:{ n:1-6, size:'宽*高', prompt_extend?=true, prompt_extend_mode?,
 *                  negative_prompt?（仅 3.0 系）, watermark?=false, enable_thinking?=true, seed? } }
 *   → { output:{ task_id, task_status:'PENDING' }, request_id }
 *   GET {base}/api/v1/tasks/{task_id}
 *   → SUCCEEDED：output.results[] = [{orig_prompt, actual_prompt, url}]   ← 不是可灵的 choices[].image
 *
 * 【图生图 · 同步】（连了参考图时自动切这条，文档：help.aliyun.com「图像编辑-千问 Qwen-Image-Edit」）
 *   POST {base}/api/v1/services/aigc/multimodal-generation/generation
 *   **不带**异步头（这张口收同步调用；带了反而可能被当异步任务）
 *   { model, input:{messages:[{role:'user', content:[{image},…,{text}]}]},   ← 参考图在前、文本在后
 *     parameters:{ size?:'宽*高', prompt_extend:false } }
 *   → 当场回 { output:{ choices:[{ message:{ content:[{image:'https://…'}] } }] }, request_id }
 *   参考图收**公网 URL 或 base64 data URL**（文档「方法二」）—— 本机素材由 router 内联，不用图床。
 *   不发 n：一次只出一张，「生成数量」由 router 按次提交合并（plan.sync 标记）。
 *   prompt_extend 显式 false：改图指令已经很详细，智能改写会破坏「只改招牌文字」这类约束。
 *
 * 与同路径的可灵分支有三处不同（错一处就是 400 或静默错）：
 *   ① 分辨率走 `size`（"宽*高"，总像素 512*512 到 2048*2048、宽高比 1:8 到 8:1），
 *      **不是** `aspect_ratio` / `resolution` 档位词；
 *   ② 异步口 `n` 是 1–6（可灵是 1–9）；
 *   ③ 异步口 content 不收参考图 —— 带图必须切同步编辑口，而不是把图塞进异步请求。
 *
 * 结果：异步口在 `output.results[].url`，同步口在 `output.choices[].message.content[].image`，
 * 通用收集器（collectResultRefs）两种都认；签名链接 24 小时过期，照旧走 localizeCloudResult 立刻转存。
 * 异步口的 prompt_extend / watermark / enable_thinking 全走端点默认（true / false / true），
 * 画布没有对应开关，就不发 —— 少一个字段少一处 400 的可能。
 */
const QWEN_IMAGE_ASYNC_MODEL_IDS: readonly string[] = Object.freeze([
  'qwen-image-3.0-pro',
  'qwen-image-3.0',
  'qwen-image-2.1-pro',
  'qwen-image-2.1-turbo',
]);

/** 是否走 Qwen-Image 异步文生图分支（端点模型枚举就这四个；2.0 系是另一套接口，不在内）。 */
export function isQwenImageAsyncModel(modelId: string): boolean {
  return QWEN_IMAGE_ASYNC_MODEL_IDS.includes(String(modelId ?? '').trim().toLowerCase());
}

/** 画布常用的八档宽高比（接口实际收 1:8 到 8:1，画布只放这八档）。 */
const QWEN_IMAGE_ASPECT_RATIOS: readonly string[] = Object.freeze([
  '1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9',
]);

const QWEN_IMAGE_PROFILES: Readonly<Record<string, ChannelImageProfile>> = Object.freeze({
  'qwen-image-3.0-pro': Object.freeze({
    resolutions: ['1K', '2K'],
    aspectRatios: [...QWEN_IMAGE_ASPECT_RATIOS],
    maxCount: 6,
    // 定价页（model-prices）：1k 0.25 元/张、2k 0.5 元/张（输入图另计 0.02 元/张）。
    cost: { '1K': 0.25, '2K': 0.5 },
    description:
      '百炼通道 · 千问旗舰生图：4.5k token 输入，报纸/分镜/菜单/试卷等密集排版、10px 小字精准渲染。'
      + '文生图走异步口（一次 1–6 张）；连参考图自动切同步编辑口（本机图 base64 直喂，无需图床）。',
  }),
  'qwen-image-3.0': Object.freeze({
    resolutions: ['1K', '2K'],
    aspectRatios: [...QWEN_IMAGE_ASPECT_RATIOS],
    maxCount: 6,
    // 定价页：1k / 2k 都是 0.18 元/张。
    cost: { '1K': 0.18, '2K': 0.18 },
    description:
      '百炼通道 · 千问图像 3.0：密集排版与小字渲染强，比 Pro 便宜（两档都 ¥0.18/张）。'
      + '文生图走异步口（一次 1–6 张）；连参考图自动切同步编辑口（本机图 base64 直喂，无需图床）。',
  }),
  'qwen-image-2.1-pro': Object.freeze({
    resolutions: ['1K', '2K'],
    aspectRatios: [...QWEN_IMAGE_ASPECT_RATIOS],
    maxCount: 6,
    // 定价页按张一价（不分档）：0.25 元/张 —— 档位不影响价，cost 表放不下，写进说明。
    description:
      '百炼通道 · 千问图像 2.1 Pro：高质量档（¥0.25/张，不分档）。'
      + '文生图走异步口（一次 1–6 张）；连参考图自动切同步编辑口（本机图 base64 直喂，无需图床）。',
  }),
  'qwen-image-2.1-turbo': Object.freeze({
    resolutions: ['1K', '2K'],
    aspectRatios: [...QWEN_IMAGE_ASPECT_RATIOS],
    maxCount: 6,
    description:
      '百炼通道 · 千问图像 2.1 Turbo：快速便宜档（¥0.1/张），适合试稿。'
      + '文生图走异步口（一次 1–6 张）；连参考图自动切同步编辑口（本机图 base64 直喂，无需图床）。',
  }),
});

// ------------------------------------------------------------------ 百炼 可灵 v4 图像（kling/kling-v4-image-generation）

/**
 * 百炼「可灵 v4 图像」（2026-12-19 接；官方文档：
 * https://help.aliyun.com/zh/model-studio/kling-image-generation-api-reference ）。
 *
 * 提交形状与可灵 v3-omni 同一条路径（`/api/v1/services/aigc/image-generation/generation`
 * + `X-DashScope-Async: enable`，结果同样在 `output.choices[0].message.content[].image`），
 * 但参数表**五处不同**，照抄 v3 的 1k / 三档比例 / 不问就发会 400：
 *   - `resolution` 只有 `2k` / `4k` / `8k`（默认 2k，**没有 1k**）；
 *   - `aspect_ratio` 多 `auto`（默认）与 2:3 / 3:2 / 3:4 / 4:3 / 21:9 共九档；
 *   - 单图 `result_type:'single'` 时 `n` 收 1–9；
 *   - 组图 `result_type:'series'` 时用 `series_amount`（2–10 或 `'auto'`，默认 4），`n` 被忽略；
 *   - 参考图 + 官方多图主体合计 ≤10 张（这里只开参考图；`element_list` 画布没有入口，不发）。
 *
 * `text` 必须且只能一份（v4：英文字符 ≤50000 / 非英文字符 ≤21000，混合按比例）；
 * 参考图字段只收 URL：公网 http(s) 原样通过，画布本机素材由 router 先走百炼免费临时文件上传
 * （`uploadDashscopeReferences` → `oss://` 临时 URL，提交时带 X-DashScope-OssResourceResolve），
 * 不是发 data URL（文档没有承诺 base64）。文档还要求 `content[].image_type` 不能出现 —— 我们不传。
 * 结果链接 30 天有效，host 照旧拿到就下载转存素材库。
 */
export const KLING_V4_IMAGE_MODEL_ID = 'kling/kling-v4-image-generation';

/** 是不是百炼的可灵 v4 图像模型（只有这个 ID 走 v4 的 result_type / 2k–8k 分支）。 */
export function isKlingV4ImageModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && modelId.trim().toLowerCase() === KLING_V4_IMAGE_MODEL_ID;
}

const KLING_V4_IMAGE_RESOLUTIONS: readonly string[] = Object.freeze(['2K', '4K', '8K']);

/** 可灵 v4 的画幅：默认 auto + 官方另外八档（与画布常规八档同形，只是多了 auto）。 */
const KLING_V4_IMAGE_ASPECT_RATIOS: readonly string[] = Object.freeze([
  'auto', '1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9',
]);

const KLING_V4_SERIES_OPTIONS = Object.freeze([
  { label: '自动（2–9 张）', value: 'auto' },
  ...Array.from({ length: 9 }, (_, index) => ({
    label: `${index + 2} 张`,
    value: String(index + 2),
  })),
]);

const KLING_V4_IMAGE_ADVANCED_PARAMS: ChannelImageAdvancedParam[] = [
  {
    key: 'result_type',
    label: '生成类型',
    type: 'select',
    default: 'single',
    options: [
      { label: '单图（独立）', value: 'single' },
      { label: '关联组图', value: 'series' },
    ],
  },
  {
    key: 'series_amount',
    label: '组图张数（仅组图模式）',
    type: 'select',
    default: '4',
    options: [...KLING_V4_SERIES_OPTIONS],
  },
];

export const KLING_V4_IMAGE_PROFILE: ChannelImageProfile = Object.freeze({
  label: '可灵 v4 图像',
  resolutions: [...KLING_V4_IMAGE_RESOLUTIONS],
  aspectRatios: [...KLING_V4_IMAGE_ASPECT_RATIOS],
  maxCount: 9,
  maxImages: 10,
  priceNote: '按积分计费（¥0.025/积分，实际费用以百炼账单为准）。',
  description:
    '百炼通道 · 可灵 v4 图像：2K/4K/8K 三档、九档画幅含 auto；'
    + '单图一次 1–9 张，支持关联组图（2–10 张或 auto）；参考图最多 10 张'
    + '（画布本机图自动上传百炼临时存储换 oss:// 临时 URL）。',
  advancedParams: KLING_V4_IMAGE_ADVANCED_PARAMS,
});

/**
 * 可灵 v4 的分辨率档：只有 `2k` / `4k` / `8k`，**认不出来按 2k**（不落到 1k —— v4 不收 1k）。
 * 画布视频档（720p/1080p/1440p）也按最近档折：1440p/2160p/4320p 分别对应 2k/4k/8k。
 */
export function klingV4ImageResolution(body: Record<string, unknown> | null): string {
  const raw = typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  if (raw === '8k' || raw === '4320p') return '8k';
  if (raw === '4k' || raw === '2160p') return '4k';
  return '2k';
}

/**
 * 可灵 v4 的宽高比：`auto`（端点的默认值）与数值比例分开放。
 * 画布的 `Auto` / 空值 → `auto`；不认识的数值比例按对数距离折到最近的一档（端点对不认的值直接 400）。
 */
export function klingV4ImageAspectRatio(body: Record<string, unknown> | null): string {
  const raw = typeof body?.aspectRatio === 'string' ? body.aspectRatio.trim().toLowerCase() : '';
  if (!raw || raw === 'auto') return 'auto';
  const ratio = channelAspectRatio(body);
  if (!ratio) return 'auto';
  const numeric = KLING_V4_IMAGE_ASPECT_RATIOS.filter((value) => value !== 'auto');
  return closestAspectRatio(ratio, numeric) ?? 'auto';
}

/**
 * 组图张数（`result_type=series` 才用）：2–10 的整数或 `auto`，文档默认 4。
 * 画布下拉给的是字符串（`select` 的 value），端点两种类型都收；这里把数字统一回 number。
 */
export function klingV4SeriesAmount(value: unknown): number | 'auto' {
  if (typeof value === 'string' && value.trim().toLowerCase() === 'auto') return 'auto';
  const amount = Number(value);
  if (!Number.isFinite(amount)) return 4;
  return Math.min(10, Math.max(2, Math.round(amount)));
}

// ------------------------------------------------------------------ 百炼 Vidu i2.5 FOS 图像

/**
 * 百炼「Vidu i2.5 FOS 参考生图」（2026-12-19 接；官方文档：
 * https://help.aliyun.com/zh/model-studio/vidu-image-generation-api-reference ）。
 *
 * 与可灵同一条异步提交 / 轮询路径，但 `parameters` 是另一套：
 *   - 尺寸走 `size:'宽*高'`（不是 `resolution` / `aspect_ratio`），不传或传 `auto` 时由模型决定；
 *     显式尺寸必须：宽高都是 16 的倍数、最长边 ≤3840、宽高比在 1:3–3:1、
 *     总像素在 655360–8294400 之间。画布上的「档位 + 比例」在 host 折成合法 size（见 viduI25ImageSize）。
 *   - `n` 收 1–10（比可灵/通用 8 档都多）；
 *   - `quality`（auto / Lite / Std / Pro / Prime / Ultra，默认 auto）、
 *     `output_format`（png/jpeg/webp，默认 png）、`background`（auto/opaque/transparent，默认 auto）；
 *   - 参考图最多 16 张（全部图片合计 ≤50MB），内容与文生图同形 `input.messages[].content[]`；
 *     `image` 字段只收 URL：公网 http(s) 原样通过，画布本机素材由 router 先走百炼免费临时文件上传
 *     （`uploadDashscopeReferences` → `oss://` 临时 URL，提交时带 X-DashScope-OssResourceResolve）。
 *
 * 不支持 `resolution` / `aspect_ratio` 参数（这两个是 `vidu/viduq3.1-fast_reference2image` 的，
 * 把 i2.5 的 size 那套照抄到那边 / 反过来都会 400）。
 */
export const VIDU_I25_FOS_IMAGE_MODEL_ID = 'vidu/vidu-i2.5-fos_reference2image';

/** 是不是百炼的 Vidu i2.5 FOS 参考生图（只有这个 ID 走 size / quality / background 这套）。 */
export function isViduI25FosImageModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && modelId.trim().toLowerCase() === VIDU_I25_FOS_IMAGE_MODEL_ID;
}

/** Vidu i2.5 的画幅：auto + 画布常用八档（都落在接口 1:3–3:1 的范围内）。 */
const VIDU_I25_ASPECT_RATIOS: readonly string[] = Object.freeze([
  'auto', '1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9',
]);
const VIDU_I25_RESOLUTIONS: readonly string[] = Object.freeze(['1K', '2K', '4K']);
const VIDU_I25_QUALITIES: readonly string[] = Object.freeze([
  'auto', 'Lite', 'Std', 'Pro', 'Prime', 'Ultra',
]);
const VIDU_I25_OUTPUT_FORMATS: readonly string[] = Object.freeze(['png', 'jpeg', 'webp']);
const VIDU_I25_BACKGROUNDS: readonly string[] = Object.freeze(['auto', 'opaque', 'transparent']);

export const VIDU_I25_FOS_IMAGE_PROFILE: ChannelImageProfile = Object.freeze({
  label: 'Vidu i2.5 FOS',
  resolutions: [...VIDU_I25_RESOLUTIONS],
  aspectRatios: [...VIDU_I25_ASPECT_RATIOS],
  qualities: [...VIDU_I25_QUALITIES],
  defaultQuality: 'auto',
  outputFormats: [...VIDU_I25_OUTPUT_FORMATS],
  backgrounds: [...VIDU_I25_BACKGROUNDS],
  defaultBackground: 'auto',
  maxCount: 10,
  maxImages: 16,
  priceNote: '按 Token 折算积分计费（¥0.03125/积分，实际费用以百炼账单为准）。',
  description:
    '百炼通道 · Vidu i2.5 FOS：文生图 / 参考生图 / 图片编辑，最多 16 张参考图'
    + '（画布本机图自动上传百炼临时存储换 oss:// 临时 URL），一次 1–10 张，1K/2K/4K 随比例折成自定义尺寸；'
    + '可选画质、输出格式与透明背景。',
});

/** Vidu i2.5 的生成张数：端点收 1–10（默认 1）。 */
export function viduI25ImageCount(body: Record<string, unknown> | null): number {
  const raw = Number(body?.generateCount);
  return Number.isFinite(raw) && raw > 1 ? Math.min(Math.trunc(raw), 10) : 1;
}

const VIDU_I25_MIN_PIXELS = 655360;
const VIDU_I25_MAX_PIXELS = 8294400;
const VIDU_I25_MAX_SIDE = 3840;

/**
 * 画布「档位 + 画幅」→ Vidu i2.5 的 `size:'宽*高'`（或 `'auto'`）。
 *
 * 端点对 i2.5 没有固定尺寸表，但显式 size 有硬约束：两边都是 16 的倍数、最长边 ≤3840、
 * 比例 1:3–3:1、总像素 655360–8294400。做法与 qwenImageSize 同思路：
 * 长边按 1K=1024 / 2K=2048 / 4K=3840，短边按比例取 16 的倍数；面积越界时按平方根缩放并重新
 * 对齐到 16 的倍数（1K 的 16:9 太小 → 放大到 1088*608；4K 的 1:1 太大 → 收到 2880*2880）。
 * 画幅为 auto（或给不出比例）时**不发 size** 的另一种写法 —— 这里直接返回 `'auto'` 让模型自己定；
 * 档位为 auto 时同理。
 */
export function viduI25ImageSize(body: Record<string, unknown> | null): string {
  const rawRatio = typeof body?.aspectRatio === 'string' ? body.aspectRatio.trim().toLowerCase() : '';
  if (!rawRatio || rawRatio === 'auto') return 'auto';
  const wanted = channelAspectRatio(body);
  if (!wanted) return 'auto';
  const numeric = VIDU_I25_ASPECT_RATIOS.filter((value) => value !== 'auto');
  const ratio = closestAspectRatio(wanted, numeric);
  if (!ratio) return 'auto';
  const [a, b] = ratio.split(':').map(Number);
  const rawResolution =
    typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  if (rawResolution === 'auto') return 'auto';
  // 1K → 1024、2K → 2048、4K → 3840（最长边上限）；视频档也按最近的那层折。
  const longSide =
    rawResolution === '4k' ||
    rawResolution === '8k' ||
    rawResolution === '2160p' ||
    rawResolution === '4320p'
      ? 3840
      : rawResolution === '2k' || rawResolution === '1440p' || rawResolution === '1080p'
        ? 2048
        : 1024;
  const round16 = (value: number) => Math.max(16, Math.round(value / 16) * 16);
  let width = a >= b ? longSide : round16((longSide * a) / b);
  let height = a >= b ? round16((longSide * b) / a) : longSide;
  for (let i = 0; i < 8; i += 1) {
    const area = width * height;
    if (area > VIDU_I25_MAX_PIXELS) {
      const scale = Math.sqrt(VIDU_I25_MAX_PIXELS / area);
      width = Math.max(16, Math.floor((width * scale) / 16) * 16);
      height = Math.max(16, Math.floor((height * scale) / 16) * 16);
    } else if (area < VIDU_I25_MIN_PIXELS) {
      const scale = Math.sqrt(VIDU_I25_MIN_PIXELS / area);
      width = Math.max(16, Math.ceil((width * scale) / 16) * 16);
      height = Math.max(16, Math.ceil((height * scale) / 16) * 16);
    } else {
      break;
    }
  }
  // 最后一道保险：最长边不越界（正常比例走不到这里，防旧节点 / 直连请求的极端比例）。
  if (Math.max(width, height) > VIDU_I25_MAX_SIDE) {
    const scale = VIDU_I25_MAX_SIDE / Math.max(width, height);
    width = Math.max(16, Math.floor((width * scale) / 16) * 16);
    height = Math.max(16, Math.floor((height * scale) / 16) * 16);
  }
  return `${width}*${height}`;
}

/** Vidu i2.5 的画质：大小写不敏感，认不出回 `auto`（文档默认）。 */
export function viduI25ImageQuality(body: Record<string, unknown> | null): string {
  const raw = typeof body?.quality === 'string' ? body.quality.trim().toLowerCase() : '';
  return (
    VIDU_I25_QUALITIES.find((value) => value.toLowerCase() === raw) ?? 'auto'
  );
}

/** Vidu i2.5 的输出格式：png / jpeg / webp（jpg 归一成 jpeg），默认 png。 */
export function viduI25OutputFormat(body: Record<string, unknown> | null): string {
  const raw = typeof body?.output_format === 'string' ? body.output_format.trim().toLowerCase() : '';
  if (raw === 'jpg' || raw === 'jpeg') return 'jpeg';
  if (raw === 'webp') return 'webp';
  return 'png';
}

/** Vidu i2.5 的背景：auto / opaque / transparent，认不出回 auto。 */
export function viduI25Background(body: Record<string, unknown> | null): string {
  const raw = typeof body?.background === 'string' ? body.background.trim().toLowerCase() : '';
  return VIDU_I25_BACKGROUNDS.find((value) => value === raw) ?? 'auto';
}

/** 该百炼图像模型的参数表；认不出来回 null = 走可灵 v3 那套普通分支。 */
export function dashscopeImageProfile(modelId: string): ChannelImageProfile | null {
  const id = String(modelId ?? '').trim().toLowerCase();
  if (QWEN_IMAGE_PROFILES[id]) return QWEN_IMAGE_PROFILES[id];
  if (id === KLING_V4_IMAGE_MODEL_ID) return KLING_V4_IMAGE_PROFILE;
  if (id === VIDU_I25_FOS_IMAGE_MODEL_ID) return VIDU_I25_FOS_IMAGE_PROFILE;
  return null;
}

/**
 * Qwen-Image 的生成张数：端点收 1–6（可灵收 1–9）。
 * 用户填 9 却只出 6 张是那种「没有任何报错」的失望，所以按端点自己的范围夹。
 */
export function qwenImageCount(body: Record<string, unknown> | null): number {
  const raw = Number(body?.generateCount);
  return Number.isFinite(raw) && raw > 1 ? Math.min(Math.trunc(raw), 6) : 1;
}

/** 总像素上下限（文档：512*512 到 2048*2048）。 */
const QWEN_IMAGE_MIN_PIXELS = 512 * 512;
const QWEN_IMAGE_MAX_PIXELS = 2048 * 2048;

/**
 * 画布档位（1K/2K）+ 宽高比 → `size`（"宽*高"）。
 *
 * 端点不收 `aspect_ratio` / `resolution` 档位词（那是可灵那套），只收像素尺寸：
 * 长边 1K=1024 / 2K=2048，短边按比例算、取 8 的倍数；总像素出界时按比例缩回
 * （画布八档比例在这两档下都不会出界，这里是保险）。
 * 比例给不出（Auto / 空）就不发 size —— 文档说不指定时由模型自动推荐分辨率。
 */
export function qwenImageSize(body: Record<string, unknown> | null): string | null {
  const ratio = channelAspectRatio(body);
  if (!ratio) return null;
  const match = /^(\d+):(\d+)$/.exec(ratio);
  if (!match) return null;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (!(a > 0 && b > 0)) return null;
  const raw = typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
  // 档位缺省按 1K（与画布新节点的默认档一致）；4K 也折到 2048（端点最大就这档）。
  const longSide = raw.startsWith('2') || raw.startsWith('4') ? 2048 : 1024;
  const round8 = (value: number) => Math.max(8, Math.round(value / 8) * 8);
  let width = a >= b ? longSide : round8((longSide * a) / b);
  let height = a >= b ? round8((longSide * b) / a) : longSide;
  for (let i = 0; i < 4; i += 1) {
    const area = width * height;
    if (area > QWEN_IMAGE_MAX_PIXELS) {
      const f = Math.sqrt(QWEN_IMAGE_MAX_PIXELS / area);
      width = round8(width * f);
      height = round8(height * f);
    } else if (area < QWEN_IMAGE_MIN_PIXELS) {
      const f = Math.sqrt(QWEN_IMAGE_MIN_PIXELS / area);
      width = round8(width * f);
      height = round8(height * f);
    } else {
      break;
    }
  }
  return `${width}*${height}`;
}

// ------------------------------------------------------------------ 百炼 Wanxiang-3.0 视频（wan3.0-video / -prime）

/**
 * 百炼「万相3.0」视频生成（2026-12-14 接入，文档：
 * platform.qianwenai.com「wan3.0-video 视频生成」create-task 参考）。
 *
 *   POST {base}/api/v1/services/aigc/video-generation/video-synthesis
 *   X-DashScope-Async: enable
 *   { model:'wan3.0-video'|'wan3.0-video-prime',
 *     input:{ prompt?, media?:[{ type:'first_frame'|'last_frame'|'reference_image'|…, url }] },
 *     parameters:{ resolution:'480P|720P|1080P', ratio:'adaptive|21:9|…|9:16',
 *                  duration:2-30 或 -1, audio?=true, watermark?=false, prompt_extend?=true, seed? } }
 *   → { output:{ task_id, task_status:'PENDING' } }
 *   GET {base}/api/v1/tasks/{task_id}   ← 与百炼图像任务同一条轮询口
 *   → SUCCEEDED：output.video_url（24 小时有效，host 照常立刻转存）
 *
 * 与百炼图像那套的四处不同（错一处就是 400 或静默错）：
 *   ① 路径是 `video-generation/video-synthesis`，不是 image-generation；
 *   ② 素材走 `input.media[]`（{type,url}），**不是** input.messages；
 *      `media[].url` 明确收 base64（`data:{MIME};base64,…`）—— 画布本机素材不用图床；
 *   ③ 档位/比例/时长全在 `parameters` 里，且 resolution 是**大写 P**（480P/720P/1080P）；
 *   ④ 首帧/尾帧与参考类素材互斥（first_frame/last_frame 不能与 reference_xx 混用）。
 *
 * 没翻的：reference_video / reference_audio / file / link（视频编辑与延长要传视频，
 * 画布的视频参考模式只给 workfisher 方言开；音频参考本机文件内联会顶爆请求体）。
 * prompt_extend / seed 走端点默认（true / 随机），画布没有对应开关就不发。
 *
 * 价格（model-prices，无免费额度，失败不计费）：wan3.0-video 480P/720P/1080P =
 * ¥0.3/0.6/1.2 每秒；prime = ¥0.45/0.9/1.8 每秒（资源紧张时个别 prime 任务降级成
 * wan3.0-video 推理、按后者单价计费，以 usage.served_model 为准）。
 */
const WAN3_VIDEO_PATTERN = /^wan3\.0-video(?:-prime)?$/i;

/** 是否走万相3.0 视频分支（端点模型枚举就这两个）。 */
export function isWan3VideoModel(modelId: string): boolean {
  return WAN3_VIDEO_PATTERN.test(String(modelId ?? '').trim());
}

const WAN3_VIDEO_PROFILE: ChannelVideoProfile = Object.freeze({
  resolutions: ['480p', '720p', '1080p'],
  aspectRatios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
  minSeconds: 2,
  maxSeconds: 30,
  // 参考图最多 10 张（文档）；画布「多图参考」模式本来就只放 9 张。
  maxImages: 10,
  maxAudios: 0,
  maxVideos: 0,
  seed: false,
  // 首帧/尾帧是原生语义（media[].type），不是 ComfyUI 工作流那套 <Picture n> 点名。
  pictureMentions: false,
});

/** 该模型在百炼上的视频参数表；认不出来（别家视频模型）回 null。 */
export function wan3VideoProfile(modelId: string): ChannelVideoProfile | null {
  return isWan3VideoModel(modelId) ? WAN3_VIDEO_PROFILE : null;
}

/** 画布的宽高比 → `16:9` 这种串（FisherAI 的 `size` 就收它；给不出 / 是 Auto 就不带）。 */
export function channelAspectRatio(body: Record<string, unknown> | null): string | null {
  const raw = typeof body?.aspectRatio === 'string' ? body.aspectRatio.trim() : '';
  const match = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/i.exec(raw);
  if (!match) return null;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (!(a > 0 && b > 0)) return null;
  return `${a}:${b}`;
}

function promptOf(body: Record<string, unknown> | null): string {
  if (!body) return '';
  if (typeof body.prompt === 'string' && body.prompt.trim()) return body.prompt;
  if (typeof body.text === 'string' && body.text.trim()) return body.text;
  return '';
}

function countOf(body: Record<string, unknown> | null): number {
  const raw = Number(body?.generateCount);
  return Number.isFinite(raw) && raw > 1 ? Math.min(Math.trunc(raw), 8) : 1;
}

/**
 * 画布要求的生成数量（与 `buildChannelPayload` 里用的是同一个上限 8）。
 *
 * 为什么要把这个上限暴露出去：魔搭的图像端点**不认 OpenAI 的 `n`**（2026-10-17 实测 n=2
 * 仍只回 1 张图），于是 host 侧得按这个数量**真的提交几次**，否则用户在画布上把
 * 「生成数量」调成 3 却只拿到一张，界面上没有任何解释。
 */
export function channelRequestCount(body: Record<string, unknown> | null): number {
  return countOf(body);
}

/**
 * 参考图落进请求体的字段 —— **各家的分歧点，而且都是静默出错**。
 *
 * 2026-10-17 用纯红参考图 + 「一个字没提颜色」的 prompt 实测（判据=输出里近红像素比例）：
 *   - `image_url`（数组）：100% → 参考图真的被用上了；
 *   - `image`：9%（无参考图的对照是 0%）→ 等于**被丢掉**，只有 prompt 生效；
 *   - 魔搭对不认识的 `image` 字段不报错、不回 400，直接按纯文生图跑完回一张图。
 * 所以「图片编辑变成重新画一张」这种故障在日志里一个字都看不出来，只能靠字段名对。
 *
 * FisherAI 那边是 `images`（数组），但值必须是**公网 http(s) 直链**：
 * 上游文档明确不收 base64 / 本地路径，data URL 传过去只会被忽略或 400，
 * 所以调用方必须先过 `/files/upload`（见 uploadChannelAsset），这里只负责摆字段。
 */
function referenceFields(
  dialect: ChannelDialect,
  images: readonly string[],
): Record<string, unknown> {
  if (!images.length) return {};
  if (dialect === 'modelscope') return { image_url: [...images] };
  // FisherAI 与 ZZAI 都是顶层 `images[]`（公网直链），不是 OpenAI 的 `image`。
  if (dialect === 'workfisher' || dialect === 'zhenzhen') return { images: [...images] };
  return { image: images.length === 1 ? images[0] : images };
}

/**
 * 提示词里的素材引用统一成 MiniMax H3 认识的 `<Picture n>`（2026-12-01）。
 *
 * 画布上打 `@图1` 插进来的其实是 mention 节点，落到 `node.prompt` 是 `{image1}`
 * （vendor `promptDocument.documentToPrompt` 的序列化结果，见 `documentToPrompt`）。
 * 本地 ComfyUI 那条链在 `canonicalizeMiniMaxH3Mentions` 里换成 `<Picture n>`，
 * **云端通道这条链没有做**，于是 `{image1}` 被原样发给 ZZAI。上游文档只承诺 `<Picture n>`
 * （「提示词用 <Picture n> 指第 n 张参考图，按 images 顺序从 1 编号」），
 * 与其赌上游认不认私有写法，不如在这里统一成它明确承诺的那种。
 *
 * 编号超过实际张数的（画布上删了图、提示词里的 mention 没跟着删）夹到最后一档：
 * 文档写明「编号不能超过实际张数」，越界是提交即拒，而报错只说参数不合法。
 */
export function canonicalizeH3PictureMentions(text: string, imageCount = 0): string {
  const clamp = (raw: string): string => {
    const number = Number(raw);
    if (!Number.isFinite(number) || number < 1) return `<Picture ${raw}>`;
    const capped = imageCount > 0 ? Math.min(number, imageCount) : number;
    return `<Picture ${capped}>`;
  };
  return String(text ?? '')
    .replace(/\{image\s*(\d+)\}/gi, '<Picture $1>')
    .replace(/@(?:图片|图)\s*(\d+)/gu, '<Picture $1>')
    .replace(/\bimage\s+(\d+)\b/gi, '<Picture $1>')
    .replace(/<Picture\s*(\d+)>/gi, (_match, number: string) => clamp(number));
}

/** 视频节点这次选的是哪种生成模式（画布发 `videoMode`，个别版本只带 `mode`）。 */
function videoModeOf(body: Record<string, unknown> | null): string {
  for (const key of ['videoMode', 'imageMode', 'mode']) {
    const value = body?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * ZZAI 的 H3 ComfyUI 系列**没有「首帧」参数**：request 里只有 `images`（一组参考图）+
 * 提示词，没有任何「哪张是首帧」的字段。2026-12-01 用户的实测就是活例子——
 * 参考图确实上传并随请求发出了，但提示词一个字没提它，出片变成纯文生视频，跟参考毫无关系。
 *
 * 所以画布上选了「首帧 / 首尾帧」时，在提示词开头补一句点名；用户自己已经写过
 * `<Picture n>` 的（或刚被 canonicalizeH3PictureMentions 换出来的）就不再重复补。
 */
export function applyH3FrameCue(prompt: string, mode: string, imageCount: number): string {
  if (imageCount <= 0) return prompt;
  const text = prompt.trim();
  if (/<Picture\s*\d+>/i.test(text)) return prompt;
  const normalized = mode.trim().toLowerCase();
  const cue =
    normalized === 'i2v-first-last-frame' && imageCount >= 2
      ? '<Picture 1> 为视频首帧、<Picture 2> 为视频尾帧'
      : normalized === 'first-frame' || normalized === 'i2v-first-last-frame'
        ? '<Picture 1> 为视频首帧与唯一参考画面'
        : '';
  if (!cue) return prompt;
  return text ? `${cue}：${text}` : cue;
}

/**
 * 画布请求 → 该通道该模型能吃的请求体。
 *
 * **只带标准字段**（`model` / `prompt` / `size` / `n` / 参考图字段 / messages），不把画布的内部字段
 * （nodeId、projectId、cost、imageModel…）透出去：很多中转站对未知字段是**严格校验**，
 * 414 报错说明里还看不出是我们多带字段导致的。
 *
 * `dialect` 决定三件事：
 *   - 参考图放哪个字段（见 referenceFields）；
 *   - 要不要带 `n`：魔搭图像端点不认 OpenAI 的 `n`，FisherAI 的「低价扩展版」一个任务只收 1 张，
 *     两者的数量都靠调用方**真的提交几次**（见 cloudGenerationRouter）；
 *   - 尺寸怎么写：OpenAI 是 `1024x576` 像素串，FisherAI 是 `size:"16:9"` + `resolution:"1k"` 两件套。
 */
export function buildChannelPayload(input: {
  kind: CloudKind;
  model: CloudChannelModel;
  body: Record<string, unknown> | null;
  images?: readonly string[];
  /** 视频节点连过来的待编辑/参考视频（只有部分中转扩展模型收，见下面的分支）。 */
  videos?: readonly string[];
  /** 视频节点连过来的参考音频。 */
  audios?: readonly string[];
  dialect?: ChannelDialect;
  /**
   * Midjourney 二次动作的「上一格」上下文：router 已经按参数 / 连线图解析好了。
   * 分开传而不是塞进 body，是为了不把内部字段透给端点（payload 只挑该发的字段）。
   */
  mjTask?: { taskId?: string; index?: number };
}): Record<string, unknown> {
  const { kind, model, body } = input;
  const images = input.images ?? [];
  const videos = input.videos ?? [];
  const audios = input.audios ?? [];
  const dialect = input.dialect ?? 'openai';
  const prompt = promptOf(body);
  if (kind === 'text') {
    const messages = Array.isArray(body?.messages)
      ? (body?.messages as unknown[])
      : [{ role: 'user', content: prompt }];
    const payload: Record<string, unknown> = { model: model.id, messages, stream: false };
    const temperature = Number(body?.temperature);
    if (Number.isFinite(temperature)) payload.temperature = temperature;
    return payload;
  }
  const count = countOf(body);
  if (kind === 'image' && dialect === 'midjourney') {
    /**
     * Midjourney（`api.work-fisher.com` 的 `/v1/midjourney/*`，2026-11-11 用户给了价格页
     * https://api.work-fisher.com/pricing?search=Midjourney&kind=image）。
     *
     * **与同域名下 FisherAI 的图像/视频不是一套协议**，官方文档也特意写了
     * 「与历史 /mj/* Discord 代理协议不是同一套」：
     *
     *   POST {base}/midjourney/generations
     *   { model:'midjourney', prompt, size:'16:9', version:'8.1', speed:'fast',
     *     image_urls:[公网直链] }
     *   → { code:200, data:[{ status:'submitted', task_id:'task_…' }] }
     *   GET  {base}/midjourney/tasks/{task_id}
     *   → { id, status:'SUCCESS'|'IN_PROGRESS'|'FAILURE'|'MODAL', progress,
     *       grid_image_url, image_urls:[4 张], buttons:[{customId,label}] }
     *
     * 四处照抄（错一处都是 400 / 空结果，报错里看不出缺的是哪个）：
     *   ① 计费 SKU 由**路径**决定（kebab-case action），`body.model` 不参与路由 —— 这里写文档里的 `midjourney`；
     *   ② 任务号在 `data[0].task_id`（**数组**，不是工作流那套 `data.task_id`）；
     *   ③ 轮询是 `/midjourney/tasks/{id}` —— 既不是「提交地址 + /{id}」，也不是 `/v1/tasks/{id}`（实测 404 Invalid URL）；
     *   ④ 参考图走 `image_urls`（垫图），和 FisherAI 的 `images` 不是同一个字段名。
     *
     * 一个 Imagine 任务**固定出 4 张候选**（四宫格 + 4 张单图），`n` 传了也无效；
     * 画布的「生成数量」在这里表示「保留几张」，由 cloudGenerationRouter 在收尾时按 `image_urls` 截取。
     */
    const spec = midjourneyActionSpec(model.id);
    if (spec && spec.action) {
      return midjourneyActionPayload({ spec, body, images, ...(input.mjTask ? { mjTask: input.mjTask } : {}) });
    }
    const payload: Record<string, unknown> = {
      model: 'midjourney',
      prompt: applyMjStyleSuffix(prompt, body),
    };
    const ratio = channelAspectRatio(body);
    if (ratio) payload.size = ratio;
    const version = typeof body?.version === 'string' ? body.version.trim() : '';
    if (version) payload.version = version;
    const speed = typeof body?.speed === 'string' ? body.speed.trim().toLowerCase() : '';
    if (speed === 'relax' || speed === 'fast' || speed === 'turbo') payload.speed = speed;
    // `count` 不发给端点（MJ 不收 n）；它只在 router 收尾时决定留几张。
    if (images.length) payload.image_urls = [...images];
    return payload;
  }
  if (kind === 'image' && dialect === 'zhenzhen') {
    /**
     * ZZAI 的异步图片任务（`POST /v1/image/generations` → `GET /v1/image/generations/{id}`）。
     *
     * 与 FisherAI 图像分支的区别：档位 / 宽高比 / 输出格式**全在 `metadata` 里**，顶层没有
     * `size` / `resolution`（文档里 Seedream 那套认 `metadata.width/height`，但传它不认识的
     * 分辨率词是 400，所以这里只发它列过的 `1k` / `2k` / `4k`）。
     * 参考图同样只收公网直链，调用方已经过 `/files/upload` 换好链接。
     */
    if (isZzaiImageUpscaler(model.id)) {
      /**
       * VOSR2 4K 图片超分（v1.156，2026-12-19 接；契约照上游 ComfyUI_Seedance 的
       * VOSR2ImageUpscale 节点）：POST /v1/image/generations
       * { model:'vosr2-image-upscale', images:[恰好 1 张公网直链] }。
       *
       * 只发 model 与 images 两个字段：上游不收 prompt，也没有档位 / 画幅 / 张数
       * （固定 4K、画幅跟随源图）。多带字段只会让它误以为这是文生图/图生图。
       */
      if (images.length !== 1) {
        throw new ChannelRequestError(
          images.length === 0
            ? 'VOSR2 4K 图片超分需要先连接一张源图片（它不会凭空画图）。'
            : `VOSR2 4K 图片超分一次只能超分一张源图（现在有 ${images.length} 张），请只留一张。`,
          422,
          images.length === 0 ? 'CHANNEL_SOURCE_IMAGE_REQUIRED' : 'CHANNEL_SINGLE_IMAGE_ONLY',
          '把任意图片节点（或上传图片）连到超分节点的输入端，断开多余的图片后再点生成。',
        );
      }
      return { model: model.id, images: [images[0]] };
    }
    if (isZzaiNb3LayerDecompositionModel(model.id)) {
      /**
       * Nano Banana 3 图层拆分（2026-12-16 接；契约照上游 ComfyUI_Seedance 的 dec09 节点）：
       *
       *   POST {base}/v1/image/generations
       *   { model, images:[恰好一张公网直链],
       *     metadata:{ resolution:'1K|2K|4K', aspect_ratio:'auto|比例', num_layers:3–6 },
       *     prompt?: '可选整体拆分要求', seed?: 非负整数 }
       *   → data.data.content.image_urls（按 zindex 排好：底图 → 前景图层）共 3–6 张。
       *
       * 与 Seedream 图层拆分（下面那条）的差别：档位是**大写**的 1K/2K/4K（不是 auto/1.5k），
       * metadata 里带 `aspect_ratio`（默认 auto）、用 `num_layers` 指定层数、且**没有** output_format。
       * 画布节点只有一个提示词框，所以层数固定用上游默认 4 层；提示词可留空。
       */
      if (!images.length) {
        throw new ChannelRequestError(
          '图层拆分需要一张待拆分的图片（这个模型不会凭空画图）。',
          422,
          'CHANNEL_LAYER_INPUT_REQUIRED',
          '把任意图片节点（或上传图片）连到图层拆分节点的输入端，再点生成。',
        );
      }
      const profile = zzaiImageProfile(model.id);
      const resolution = zzaiNb3Resolution(body);
      const metadata: Record<string, unknown> = {
        resolution: profile?.resolutions?.includes(resolution) ? resolution : '1K',
        aspect_ratio: zzaiNb3AspectRatio(body, profile, 'auto'),
        num_layers: 4,
      };
      const text = prompt.trim().slice(0, 10000);
      return {
        model: model.id,
        images: [images[0]],
        metadata,
        ...(text ? { prompt: text } : {}),
      };
    }
    if (isLayerDecompositionModel(model.id)) {
      /**
       * 图层拆分（2026-11-21 实测通过，官方 docs/llms.txt 与定价页同一套）：
       *
       *   POST {base}/v1/image/generations
       *   { model:'dola-seedream-5.0-flash-layer-decomposition', images:[一张公网直链],
       *     prompt?: '可选：想拆哪些元素', metadata:{ resolution:'auto', output_format:'png' } }
       *   → { code:'success', data:{ task_id } }
       *   GET {base}/v1/image/generations/{id}
       *   → data.status='SUCCESS'、data.data.content.image_urls = [底图, 图层1, … 图层N]
       *     （按 zindex 排好；`layers[]` 里是同一批 URL 加名字/包围盒，画布只吃 URL 列表）
       *
       * 三处与普通图像分支不同，错一处都是白花钱：
       *   ① `images` 必须**恰好一张**（多图是 400；少图是「提交成功、跑完没结果」）；
       *   ② 档位换成 `auto`/`1k`/`1.5k`/`2k`（普通那套的 4k 不在表里）；
       *   ③ 底图给 `png`（默认 jpeg）—— 拆分结果后面要进调色合成器，有损底图会让图层对不上。
       *
       * `prompt` 是**可选**的（0~2000 字）：留空时上游按「自动识别主要元素」拆，
       * 这正是用户「我只想拆图」的场景，所以空串就不发这个字段。
       */
      if (!images.length) {
        throw new ChannelRequestError(
          '图层拆分需要一张待拆分的图片（这个模型不会凭空画图）。',
          422,
          'CHANNEL_LAYER_INPUT_REQUIRED',
          '把任意图片节点（或上传图片）连到图层拆分节点的输入端，再点生成。',
        );
      }
      const metadata: Record<string, unknown> = {
        resolution: zzaiLayerResolution(body),
        output_format: 'png',
      };
      const text = prompt.trim().slice(0, 2000);
      return {
        model: model.id,
        images: [images[0]],
        ...(text ? { prompt: text } : {}),
        metadata,
      };
    }
    const payload: Record<string, unknown> = { model: model.id, prompt };
    // GPT Image「g」系（2.5 三档 + 2.6 低价版）：顶层 size/resolution/quality/output_format/n=1。
    // 与下面 Seedream 那套（metadata）**不能混** —— 顶层字段是官方示例的写法，
    // 而 metadata 里只放 ratio 的写法在这条模型上会被当作「没给档位/画质」。
    const gptProfile = isZzaiGptImageModel(model.id) ? zzaiImageProfile(model.id) : null;
    if (gptProfile) {
      payload.size = channelAspectRatio(body) ?? '1:1';
      payload.resolution = zzaiGptImageResolution(body);
      // lowprice 不按画质/格式分档（定价表里没有这两个维度）：不发这两个字段，
      // 少一个字段就少一处 400 的可能。sunburst / flare 才带。
      if (gptProfile.qualities?.length) payload.quality = zzaiImageQuality(body);
      if (gptProfile.outputFormats?.length) payload.output_format = zzaiImageOutputFormat(body);
      if (gptProfile.complexities?.length) payload.complexity = zzaiImageComplexity(body, gptProfile);
      // n 固定 1（n=2 是 400）；参考图最多 16 张（多出来的由 router 在提交前拦）。
      payload.n = 1;
      if (images.length) payload.images = [...images.slice(0, 16)];
      return payload;
    }
    // Nano Banana 3（两条）：档位与比例都在**顶层**且档位用大写 K（旧 NB 在 metadata / size）；
    // 参考图 ≤14 张、每次固定 1 张、不收 quality / output_format。
    if (isZzaiNanoBanana3Model(model.id)) {
      const profile = zzaiImageProfile(model.id);
      const resolution = zzaiNb3Resolution(body);
      payload.aspect_ratio = zzaiNb3AspectRatio(body, profile, '1:1');
      payload.resolution = profile?.resolutions?.includes(resolution) ? resolution : '1K';
      if (images.length) payload.images = [...images.slice(0, 14)];
      return payload;
    }
    // Nano Banana（香蕉）七条：**档位在 metadata.resolution**（g 系在顶层），比例走顶层
    // `size`，参考图 ≤14 张且 `n` 只收 1。刻意不发 quality / output_format ——
    // nb-2 文档写「传入 output_format 返回 400」，而另几条也不按画质分档。
    if (isZzaiNanoBananaModel(model.id)) {
      payload.size = channelAspectRatio(body) ?? '1:1';
      payload.n = 1;
      if (images.length) payload.images = [...images.slice(0, 14)];
      payload.metadata = { resolution: zzaiNanoBananaResolution(body) };
      return payload;
    }
    if (images.length) payload.images = [...images];
    const metadata: Record<string, unknown> = { resolution: zzaiImageResolution(body) };
    const ratio = channelAspectRatio(body);
    if (ratio) metadata.ratio = ratio;
    payload.metadata = metadata;
    return payload;
  }
  if (kind === 'image' && dialect === 'workfisher') {
    /*
     * FisherAI 图像任务。`nsfw_check: false` 是他们文档里的必填项（用户给的 curl 样例也带着它），
     * 不传时上游按自己的默认值跑，画风/审核策略就跟用户在别处实测的对不上。
     * `n` 固定 1：低价扩展版一个任务只回一张，数量由 router 按次提交。
     */
    const payload: Record<string, unknown> = {
      model: model.id,
      prompt,
      n: 1,
      resolution: workfisherResolution(body),
      nsfw_check: false,
    };
    const ratio = channelAspectRatio(body);
    if (ratio) payload.size = ratio;
    return { ...payload, ...referenceFields(dialect, images) };
  }
  if (kind === 'image' && dialect === 'dashscope') {
    /**
     * Qwen-Image 异步文生图（3.0/2.1 系列）：同路径、同异步头、同 input.messages 形状，
     * 但 parameters 与可灵不同 —— `size`（"宽*高"）替代 aspect_ratio/resolution，n 是 1–6。
     * content 有且只有一个 text（items:1–1）：参考图已被 router 用 422 拦在前面；
     * 真到了这里还带着图就抛错（不静默丢、也不发一张必然 400 的图）。
     */
    if (isQwenImageAsyncModel(model.id)) {
      /**
       * 连了参考图 → 同步多模态编辑口（官方「图像编辑-千问」）：content 参考图在前、文本在后，
       * 图收 base64 data URL（router 已把本机素材内联）或公网直链。路径与异步头由
       * buildChannelRequest 按 plan.sync 一起切 —— 这里只管请求体。
       * 不发 n（一次一张，张数由 router 按次提交合并）；prompt_extend 显式 false，
       * 免得智能改写把「只改招牌文字」这类详细改图指令重写跑偏。
       */
      if (images.length) {
        const editContent: Array<Record<string, unknown>> = images.map((image) => ({ image }));
        editContent.push({ text: prompt });
        const editParameters: Record<string, unknown> = { prompt_extend: false };
        const editSize = qwenImageSize(body);
        if (editSize) editParameters.size = editSize;
        return {
          model: model.id,
          input: { messages: [{ role: 'user', content: editContent }] },
          parameters: editParameters,
        };
      }
      const qwenParameters: Record<string, unknown> = { n: qwenImageCount(body) };
      const size = qwenImageSize(body);
      if (size) qwenParameters.size = size;
      return {
        model: model.id,
        input: { messages: [{ role: 'user', content: [{ text: prompt }] }] },
        parameters: qwenParameters,
      };
    }
    /**
     * 可灵 v4 图像（kling/kling-v4-image-generation）：与 v3 同一条异步路径 / 结果形状，
     * 但分辨率和画幅词表、张数参数都不一样 —— 见 KLING_V4_IMAGE_PROFILE 上方那段契约。
     *
     *   { model, input:{messages:[{role:'user', content:[{text}, {image}…]}]},
     *     parameters:{ result_type:'single'|'series',
     *                  n:1–9（single 才发） / series_amount:2–10|'auto'（series 才发）,
     *                  aspect_ratio:'auto'|'1:1'|…|'21:9', resolution:'2k'|'4k'|'8k' } }
     *
     * 这里把画布传来的值都归一成端点词表：旧节点上的 1K / 16:9 三档不会原样把 400 发出去；
     * `result_type` 只认 series，其余按 single；组图模式**不发 n**（端点会忽略它）。
     */
    if (isKlingV4ImageModel(model.id)) {
      if (images.length > 10) {
        throw new ChannelRequestError(
          `可灵 v4 图像最多接受 10 张参考图，现在连了 ${images.length} 张。`,
          422,
          'CHANNEL_REFERENCE_LIMIT',
          '断开多余的参考图，只保留 10 张以内再点生成。',
        );
      }
      const content: Array<Record<string, unknown>> = [{ text: prompt }];
      for (const image of images) content.push({ image });
      const resultType =
        typeof body?.result_type === 'string' && body.result_type.trim().toLowerCase() === 'series'
          ? 'series'
          : 'single';
      const parameters: Record<string, unknown> = {
        result_type: resultType,
        aspect_ratio: klingV4ImageAspectRatio(body),
        resolution: klingV4ImageResolution(body),
      };
      if (resultType === 'series') {
        parameters.series_amount = klingV4SeriesAmount(body?.series_amount);
      } else {
        parameters.n = dashscopeCount(body);
      }
      return {
        model: model.id,
        input: { messages: [{ role: 'user', content }] },
        parameters,
      };
    }
    /**
     * Vidu i2.5 FOS（vidu/vidu-i2.5-fos_reference2image）：同一条异步路径，但 parameters
     * 换成 size / n / quality / output_format / background —— 详见 VIDU_I25_FOS_IMAGE_PROFILE。
     *
     *   size = '宽*高'（或 'auto'），宽高是 16 的倍数、最长边 ≤3840、比例 1:3–3:1、
     *   总像素 655360–8294400；画布档位+比例由 viduI25ImageSize 折成合法像素。
     *   n 收 1–10；quality / output_format / background 取端点词表（认不出回端点默认）。
     * 特别不能发 `resolution` / `aspect_ratio`：那是同通道 viduq3.1-fast 的字段，i2.5 不收。
     */
    if (isViduI25FosImageModel(model.id)) {
      if (images.length > 16) {
        throw new ChannelRequestError(
          `Vidu i2.5 FOS 最多接受 16 张参考图，现在连了 ${images.length} 张。`,
          422,
          'CHANNEL_REFERENCE_LIMIT',
          '断开多余的参考图，只保留 16 张以内再点生成。',
        );
      }
      const content: Array<Record<string, unknown>> = [{ text: prompt }];
      for (const image of images) content.push({ image });
      return {
        model: model.id,
        input: { messages: [{ role: 'user', content }] },
        parameters: {
          size: viduI25ImageSize(body),
          n: viduI25ImageCount(body),
          quality: viduI25ImageQuality(body),
          output_format: viduI25OutputFormat(body),
          background: viduI25Background(body),
        },
      };
    }
    /**
     * 百炼（DashScope）异步图像任务 —— 与前面三套方言没有一处相同：
     *
     *   POST {base}/api/v1/services/aigc/image-generation/generation
     *   header X-DashScope-Async: enable
     *   { model, input: { messages: [{ role: 'user', content: [{ text }, { image }, …] }] },
     *     parameters: { n, aspect_ratio: '16:9', resolution: '1k' } }
     *   → { output: { task_id, task_status: 'PENDING' }, request_id }
     *
     * 四个必须照抄的点（缺一个都是 400 或空结果，报错里看不出缺的是哪个）：
     *   ① `content` 是**数组**、文本与参考图放在同一个数组里（不是 OpenAI 的 prompt 字段）；
     *   ② `n` / `aspect_ratio` / `resolution` 在 `parameters` 里，不在顶层；
     *   ③ 异步头必须带（缺了会报 "current user api does not support synchronous calls"）；
     *   ④ 一个 text 只能有**一个**，多传会报错 —— 所以这里只放一份 prompt。
     *
     * 参考图（`image`）只收公网 http(s) 直链，本机素材要先换链接（见 publicChannelReferences）；
     * 画布上暂时只给这类通道开「文生图」，等有公网图床再开图生图。
     */
    const content: Array<Record<string, unknown>> = [{ text: prompt }];
    for (const image of images) content.push({ image });
    const parameters: Record<string, unknown> = { n: dashscopeCount(body) };
    const ratio = channelAspectRatio(body);
    if (ratio) parameters.aspect_ratio = ratio;
    parameters.resolution = dashscopeResolution(body);
    return {
      model: model.id,
      input: { messages: [{ role: 'user', content }] },
      parameters,
    };
  }
  if (kind === 'video' && (dialect === 'workfisher' || dialect === 'zhenzhen')) {
    /**
     * 异步视频任务（两家**同一套上游**，v1.118 起合并成一条分支）。
     *
     *   FisherAI: POST {base}/video/generations  → GET {base}/video/generations/{id}
     *   ZZAI:     POST {base}/v1/video/generations → GET {base}/v1/video/generations/{id}
     *   { model, prompt, images:[公网直链], seconds:"5",
     *     metadata:{ resolution:"480p", ratio:"16:9", audio_urls:[…], video_url:[…] } }
     *   → 任务号在 `id` / `data.task_id`，状态全大写（SUCCESS / FAILURE / IN_PROGRESS），
     *     视频地址在 `data.result_url` 与 `data.data.content.video_url` 两处。
     *
     * 与图片那套的四处不同，每一处配错都不报错：
     *   ① 路径是**单数** video（`/videos/generations` 实测 404 "Invalid URL"）；
     *   ② `seconds` 必须是**字符串**（实测传数字：`cannot unmarshal number into Go struct
     *      field .Alias.seconds of type string`）；
     *   ③ 档位/宽高比不在顶层，而在 `metadata` 里；
     *   ④ 参考图走顶层 `images`（数组，公网直链），不是 OpenAI 的 `image`。
     *
     * 三处**按模型夹**（表在 ZZAI_H3_PROFILES / ZZAI_H3_OW_PROFILE）：秒数（区间或枚举档）、
     * 分辨率档、宽高比 —— 这一家对不认识的档位是提交即拒，报错只写
     * "invalid request parameters"，从画布这边看不出是档位的问题。
     * 认不出来的模型（别家的 t2v/i2v）原样透传。
     * 参考视频 / 参考音频只在该模型真收时才带上（角色替换收视频、数字人收音频）。
     */
    const profile = zzaiVideoProfile(model.id);
    // 超分模型（Topaz-Upscale-LowPirce / RH-Upscale，v1.100）：只收一段源视频 + 目标档位 + 超分质量。
    // 与 H3 那批**形状完全不同**（没有 prompt/seconds/ratio/images）—— 照 H3 的字段发过去
    // 端点不会报错，只会当没收到视频，最后回一句「没有结果」，所以单独一条分支。
    if (profile?.upscaler === true) {
      const source = videos[0];
      if (!source) {
        throw new ChannelRequestError(
          '视频超分需要先连接一段源视频（MP4）：这个模型不按提示词生成，只把已有视频提升分辨率。',
          422,
          'CHANNEL_SOURCE_VIDEO_REQUIRED',
          '把「上传视频」或任意视频节点的输出连到超分节点的输入端，再点生成。',
        );
      }
      return {
        model: model.id,
        metadata: {
          video_url: [source],
          resolution: upscaleTargetResolution(body?.resolution),
          quality: upscaleQuality(body?.quality),
        },
      };
    }
    /**
     * 提示词规整只对 **ComfyUI 工作流**那批（`pictureMentions` 缺省 true）：
     * 它们的 `images` 只是参考图，提示词里得用 `<Picture n>` 点名，选了首帧还得说清
     * 「哪张是首帧」（上游没有这个参数）。
     * MiniMax H3 官方 OW 系列是原生首帧/尾帧语义（见 ZZAI_H3_OW_PROFILE），
     * 不认这套私有写法，所以原样透传。
     */
    const promptText =
      profile && profile.pictureMentions !== false
        ? applyH3FrameCue(
            canonicalizeH3PictureMentions(prompt, images.length),
            videoModeOf(body),
            images.length,
          )
        : prompt;
    const payload: Record<string, unknown> = { model: model.id, prompt: promptText };
    const requestedSeconds = Number(body?.duration);
    const seconds = profile
      ? clampSeconds(requestedSeconds, profile)
      : Number.isFinite(requestedSeconds) && requestedSeconds > 0
        ? Math.round(requestedSeconds)
        : null;
    if (seconds !== null) payload.seconds = String(seconds);
    if (images.length) {
      payload.images = [...images.slice(0, profile?.maxImages ?? images.length)];
    }
    const metadata: Record<string, unknown> = {};
    const rawResolution = typeof body?.resolution === 'string' ? body.resolution.trim() : '';
    if (profile) {
      const resolution = closestVideoResolution(rawResolution, profile.resolutions);
      if (resolution) metadata.resolution = resolution;
      const ratio = closestAspectRatio(channelAspectRatio(body) ?? '', profile.aspectRatios);
      if (ratio) metadata.ratio = ratio;
    } else {
      if (rawResolution) metadata.resolution = rawResolution.toLowerCase();
      const ratio = channelAspectRatio(body);
      if (ratio) metadata.ratio = ratio;
    }
    // 画布视频节点自带的高级参数（有才带，别把未声明的字段塞给端点）。
    // 这两条只在 FisherAI 那条链上实测过，ZZAI 的 H3 文档没承诺，所以只给 workfisher。
    if (dialect === 'workfisher') {
      if (typeof body?.generate_audio === 'boolean') metadata.generate_audio = body.generate_audio;
      if (typeof body?.return_last_frame === 'boolean') {
        metadata.return_last_frame = body.return_last_frame;
      }
    }
    const seed = Number(body?.seed);
    if (body?.seed !== undefined && body.seed !== '' && Number.isFinite(seed)) {
      if (!profile || profile.seed) metadata.seed = profile ? Math.trunc(seed) : seed;
    }
    if (audios.length && (!profile || profile.maxAudios > 0)) {
      metadata.audio_urls = [...audios.slice(0, profile?.maxAudios ?? audios.length)];
    }
    if (videos.length && (!profile || profile.maxVideos > 0)) {
      metadata.video_url = [...videos.slice(0, profile?.maxVideos ?? videos.length)];
    }
    if (Object.keys(metadata).length) payload.metadata = metadata;
    return payload;
  }
  if (kind === 'video' && dialect === 'dashscope' && isWan3VideoModel(model.id)) {
    /**
     * 万相3.0 视频（wan3.0-video / -prime）：异步提交 + `/api/v1/tasks/{id}` 轮询，
     * 与百炼图像任务共用那套轮询/状态机；分叉的只有提交路径与请求体（见上方契约段）。
     *
     * 素材映射照 ecloud 的语义走，但形状不同：
     *   - 首尾帧 / 首帧模式 → media[].type = first_frame / last_frame（原生语义，
     *     不补 `<Picture n>` 点名，profile.pictureMentions=false）；
     *   - 其余（多图参考）→ 全部 reference_image（最多 10 张）；
     *   - 文档明确 `media[].url` 收 base64，router 已经把本机素材内联成 data URL。
     *
     * 档位大写 P（480P/720P/1080P）；画布传来的是小写 p / K 口径，先折成 p 再取最近档。
     * audio / watermark 只在画布显式给了布尔值时才发（端点默认 true / false，
     * 「生成视频音频」开关关掉才需要发 audio:false）。
     */
    const profile = wan3VideoProfile(model.id);
    if (!profile) {
      throw new ChannelRequestError(
        `「${model.label ?? model.id}」不是万相3.0 视频模型。`,
        422,
        'CHANNEL_WAN3_MODEL_UNSUPPORTED',
        '百炼的视频任务目前只翻了 wan3.0-video / wan3.0-video-prime。',
      );
    }
    const mode = videoModeOf(body).toLowerCase();
    const text = prompt.trim();
    const media: Array<Record<string, unknown>> = [];
    const firstLast = mode === 'i2v-first-last-frame';
    const firstFrame = firstLast || mode === 'first-frame' || mode === 'omni-image-to-video';
    if (firstLast) {
      if (images.length < 2) {
        throw new ChannelRequestError(
          `「${model.label ?? model.id}」的首尾帧模式要连接两张图（首帧 + 尾帧），现在连了 ${images.length} 张。`,
          422,
          'CHANNEL_WAN3_FRAMES_REQUIRED',
          '把首帧与尾帧两张图都连到视频节点上；只想用一张就切「首帧」模式。',
        );
      }
      media.push({ type: 'first_frame', url: images[0] });
      media.push({ type: 'last_frame', url: images[1] });
    } else if (firstFrame) {
      if (!images.length) {
        throw new ChannelRequestError(
          `「${model.label ?? model.id}」选了${mode === 'first-frame' ? '首帧' : '图生视频'}模式，但节点上没有连图片。`,
          422,
          'CHANNEL_WAN3_FRAME_REQUIRED',
          '连一张图作首帧，或把模式切回「文生视频」。',
        );
      }
      media.push({ type: 'first_frame', url: images[0] });
    } else {
      for (const url of images.slice(0, profile.maxImages)) {
        media.push({ type: 'reference_image', url });
      }
    }
    if (!text && !media.length) {
      throw new ChannelRequestError(
        '万相3.0 的视频任务至少要有提示词或一张素材图。',
        422,
        'CHANNEL_WAN3_INPUT_EMPTY',
        '在节点里写提示词，或连一张图（首帧 / 参考图）。',
      );
    }
    const input: Record<string, unknown> = {};
    if (text) input.prompt = text;
    if (media.length) input.media = media;
    const parameters: Record<string, unknown> = {};
    // 档位：画布下拉只给 480p/720p/1080p，但 agent 直连时可能传 `2K`/`4K`；
    // 先把 K 口径折成 p 长边（与 ecloud 分支同一套折法），认不出的词按 720p。
    const rawResolution =
      typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
    const tierMatch = /^(\d+(?:\.\d+)?)\s*k$/.exec(rawResolution);
    const resolutionHint = tierMatch ? `${Number(tierMatch[1]) * 540}p` : rawResolution;
    const resolutionKnown = !rawResolution || /^\d+(?:\.\d+)?\s*[pk]$/.test(rawResolution);
    parameters.resolution = (
      resolutionKnown
        ? (closestVideoResolution(resolutionHint, profile.resolutions) ?? '720p')
        : '720p'
    ).toUpperCase();
    const rawRatio = typeof body?.aspectRatio === 'string' ? body.aspectRatio.trim().toLowerCase() : '';
    if (rawRatio === 'adaptive') {
      parameters.ratio = 'adaptive';
    } else {
      const ratio = closestAspectRatio(
        rawRatio,
        profile.aspectRatios.filter((value) => value !== 'adaptive'),
      );
      if (ratio) parameters.ratio = ratio;
    }
    const seconds = clampSeconds(body?.duration, profile);
    if (seconds !== null) parameters.duration = seconds;
    if (typeof body?.generate_audio === 'boolean') parameters.audio = body.generate_audio;
    if (typeof body?.watermark === 'boolean') parameters.watermark = body.watermark;
    return { model: model.id, input, parameters };
  }
  if (kind === 'video' && dialect === 'ecloud') {
    /**
     * 移动云 MoMA 的 Seedance 视频（`/api/v3/contents/generations/tasks`）。
     *
     * 请求形状与方舟同源，但**参数校验是强校验**：resolution / ratio / duration 写错会直接 400，
     * 所以按 `ecloudVideoProfile` 的档位夹一遍再发。四个必须照抄的点：
     *   ① `content` 是数组，文本与图片都在里面（没有顶层 `prompt`）；
     *   ② 图片靠 `role` 区分语义：`first_frame` / `last_frame` / `reference_image`，
     *      三种场景互斥（首帧、首尾帧、多模态参考不能混用）；
     *   ③ 时长是**整数秒** 4–15（2.5 到 30），最小 4 —— 画布传来 3 会被夹成 4；
     *   ④ 默认**有声**（`generate_audio` 缺省 true），画布视频节点的「生成视频音频」开关控制它。
     *
     * 图片是 host 已经内联好的 `data:image/...;base64,…`（文档明确收 base64），
     * 所以本机素材不需要图床；视频/音频参考只收公网直链，这条路没开（profile.maxVideos=0）。
     */
    const profile = ecloudVideoProfile(model.id);
    if (!profile) {
      throw new ChannelRequestError(
        `「${model.label ?? model.id}」不是移动云 MoMA 的 Seedance 视频模型：` +
          '这条通道只翻了 Seedance 2.0 / 2.5 的 /api/v3/contents/generations/tasks。',
        422,
        'CHANNEL_ECLOUD_MODEL_UNSUPPORTED',
        '在设置页把这条模型换成 doubao-seedance-2.0（或 2.5），别的视频模型在 MoMA 上不是这套请求体。',
      );
    }
    const mode = videoModeOf(body).toLowerCase();
    const text = prompt.trim();
    const content: Array<Record<string, unknown>> = [];
    if (text) content.push({ type: 'text', text });
    const pushImage = (url: string, role: string) => {
      content.push({ type: 'image_url', image_url: { url }, role });
    };
    const firstLast = mode === 'i2v-first-last-frame';
    const firstFrame = firstLast || mode === 'first-frame' || mode === 'omni-image-to-video';
    if (firstLast) {
      if (images.length < 2) {
        throw new ChannelRequestError(
          `「${model.label ?? model.id}」的首尾帧模式要连接两张图（首帧 + 尾帧），现在连了 ${images.length} 张。`,
          422,
          'CHANNEL_ECLOUD_FRAMES_REQUIRED',
          '把首帧与尾帧两张图都连到视频节点上；只想用一张就切「首帧」模式。',
        );
      }
      pushImage(images[0]!, 'first_frame');
      pushImage(images[1]!, 'last_frame');
    } else if (firstFrame) {
      if (!images.length) {
        throw new ChannelRequestError(
          `「${model.label ?? model.id}」选了${mode === 'first-frame' ? '首帧' : '图生视频'}模式，但节点上没有连图片。`,
          422,
          'CHANNEL_ECLOUD_FRAME_REQUIRED',
          '连一张图作首帧，或把模式切回「文生视频」。',
        );
      }
      pushImage(images[0]!, 'first_frame');
    } else {
      for (const url of images.slice(0, profile.maxImages)) pushImage(url, 'reference_image');
    }
    if (!content.length) {
      throw new ChannelRequestError(
        '移动云 MoMA 的视频任务至少要有提示词或一张参考图。',
        422,
        'CHANNEL_ECLOUD_INPUT_EMPTY',
        '在节点里写提示词，或连一张图（首帧 / 参考图）。',
      );
    }
    const payload: Record<string, unknown> = { model: model.id, content };
    /**
     * 档位：画布下拉只给 480p/720p/1080p，但 agent 直连时可能传 `4K`/`2K`。
     * `closestVideoResolution` 对认不出的词会退回 allowed[0]（480p）—— 那看起来像「画质被悄悄降了」，
     * 所以先把 K 口径换成 p 长边（2K≈1440p、4K≈2160p）再取最近档；认不出的词按平台默认 720p。
     */
    const rawResolution =
      typeof body?.resolution === 'string' ? body.resolution.trim().toLowerCase() : '';
    const tierMatch = /^(\d+(?:\.\d+)?)\s*k$/.exec(rawResolution);
    const resolutionHint = tierMatch ? `${Number(tierMatch[1]) * 540}p` : rawResolution;
    const resolutionKnown = !rawResolution || /^\d+(?:\.\d+)?\s*[pk]$/.test(rawResolution);
    payload.resolution = resolutionKnown
      ? (closestVideoResolution(resolutionHint, profile.resolutions) ?? '720p')
      : '720p';
    const rawRatio = typeof body?.aspectRatio === 'string' ? body.aspectRatio.trim().toLowerCase() : '';
    if (rawRatio === 'adaptive') payload.ratio = 'adaptive';
    else {
      const ratio = closestAspectRatio(
        rawRatio,
        profile.aspectRatios.filter((value) => value !== 'adaptive'),
      );
      if (ratio) payload.ratio = ratio;
    }
    const seconds = clampSeconds(body?.duration, profile);
    if (seconds !== null) payload.duration = seconds;
    if (typeof body?.generate_audio === 'boolean') payload.generate_audio = body.generate_audio;
    if (typeof body?.watermark === 'boolean') payload.watermark = body.watermark;
    if (typeof body?.return_last_frame === 'boolean') payload.return_last_frame = body.return_last_frame;
    // Seedance 2.5 专属参数（2.0 发过去会被上游当未知参数，所以只给 2.5 带）。
    if (profile.maxSeconds > 15) {
      const format = typeof body?.output_format === 'string' ? body.output_format.trim().toLowerCase() : '';
      if (format === 'mp4' || format === 'mov') payload.output_format = format;
      const taskType =
        typeof body?.omni_reference_task_type === 'string'
          ? body.omni_reference_task_type.trim().toLowerCase()
          : '';
      if (['auto', 'reference', 'edit', 'extend'].includes(taskType)) {
        payload.omni_reference_task_type = taskType;
      }
      if (typeof body?.draft === 'boolean') payload.draft = body.draft;
    }
    return payload;
  }
  if (kind === 'audio' && isSunoMusicModel(model.id)) {
    /**
     * Suno 音乐生成：提交与轮询都走 `/audio/generations`（见 sunoMusicPayload 上方那段契约），
     * 请求体与「描述词 / 歌词」的语义也完全是它自己的 —— 走下面通用的 `{model, prompt, lyrics}`
     * 只会拿到 400 `version is required`。
     *
     * 两家都能接（同一套上游）：FisherAI（api.work-fisher.com）与 ZZAI（api.seedance.nz）
     * 都用 `/v1/audio/generations` 提交、`…/{task_id}` 轮询，请求体一个字不差。
     */
    if (dialect !== 'workfisher' && dialect !== 'zhenzhen') {
      throw new ChannelRequestError(
        `「${model.label ?? model.id}」只能接在 FisherAI / ZZAI 这类通道上：` +
          '音乐任务的提交与轮询都挂在 /audio/generations 上，别的方言没有这条路径。',
        422,
        'CHANNEL_MUSIC_DIALECT',
        '到「设置 → 闭源服务 → OpenAI 通道」把这条模型挪到 FisherAI（https://api.work-fisher.com/v1）' +
          '或 ZZAI（https://api.seedance.nz/v1）通道。',
      );
    }
    return sunoMusicPayload(model, body);
  }
  if (kind === 'audio' && dialect === 'workfisher' && isWorkfisherVoiceCloneModel(model.id)) {
    /**
     * 声音克隆：一条参考音频 + 台词 → 克隆音色并合成（契约见 isWorkfisherVoiceCloneModel 上方）。
     *
     * 参考音频已经由 router 过 `/files/upload` 换成了公网直链；这里只认第一条 ——
     * 端点「恰好一条」，多传不是 400 就是静默只用一条，两种都不该让画布猜。
     */
    const source = audios[0];
    if (!source) {
      throw new ChannelRequestError(
        '声音克隆需要先连接一段参考音频（10 秒以上的清晰人声）。',
        422,
        'CHANNEL_VOICE_SAMPLE_REQUIRED',
        '把「上传音频」或任意音频节点的输出连到克隆节点的输入端；端点只认一条公网直链。',
      );
    }
    if (!prompt.trim()) {
      throw new ChannelRequestError(
        '声音克隆的提示词就是要念的台词，现在是空的。',
        422,
        'CHANNEL_VOICE_TEXT_REQUIRED',
        '在节点里写要念的台词（不是音色描述），再点生成。',
      );
    }
    const metadata: Record<string, unknown> = {
      audio_url: source,
      custom_voice_id: voiceCloneVoiceId(body),
    };
    // 克隆精度：画布滑杆是 0–1（步进 0.05），越界就夹住 —— 端点对越界值直接 400。
    const accuracy = Number(body?.accuracy);
    if (Number.isFinite(accuracy)) {
      metadata.accuracy = Math.min(1, Math.max(0, accuracy));
    }
    if (typeof body?.need_noise_reduction === 'boolean') {
      metadata.need_noise_reduction = body.need_noise_reduction;
    }
    if (typeof body?.need_volume_normalization === 'boolean') {
      metadata.need_volume_normalization = body.need_volume_normalization;
    }
    // 合成模型：只发端点列过的那四档，认不出来退回默认（HD），别把画布里的怪词原样透传。
    const tts = typeof body?.tts_model === 'string' ? body.tts_model.trim().toLowerCase() : '';
    metadata.tts_model = (VOICE_CLONE_TTS_MODELS as readonly string[]).includes(tts)
      ? tts
      : 'speech-2.8-hd';
    const boost = typeof body?.language_boost === 'string' ? body.language_boost.trim() : '';
    if (boost) metadata.language_boost = boost.slice(0, 32);
    return { model: model.id, prompt, metadata };
  }
  if (kind === 'audio' && dialect === 'zhenzhen') {
    /*
     * ZZAI 的异步音频任务（`POST /v1/audio/generations` → `GET /v1/audio/generations/{id}`）。
     *
     * 目前只翻 MiniMax Speech 2.8（2026-11-24 用户要的 `minimax-speech-2.8-turbo`）：
     * 请求体就三件 —— `model` / `prompt`（= 台词）/ `metadata.voice_id`。
     * 认不出来的音频模型（Mureka、Qwen3 TTS、doubao-seed-audio…）**不在这里猜字段**，
     * 落到下面通用的 `{model, prompt, lyrics}`：猜错的代价是「提交成功、跑完失败」，
     * 报错里还看不出是哪一层的问题。
     *
     * 音色兜底用参数表里的第一个：不传 voice_id 时端点**不会**用默认音色，
     * 而是跑完回 FAILURE `voice id does not exist`（画布上看起来就像「模型坏了」）。
     */
    const profile = zzaiAudioProfile(model.id);
    if (profile) {
      const voice =
        (typeof body?.voice_id === 'string' && body.voice_id.trim()) ||
        (typeof body?.voiceId === 'string' && body.voiceId.trim()) ||
        (typeof body?.voice === 'string' && body.voice.trim()) ||
        profile.defaultVoice ||
        '';
      const payload: Record<string, unknown> = { model: model.id, prompt };
      if (voice) payload.metadata = { voice_id: voice };
      return payload;
    }
  }
  const payload: Record<string, unknown> = { model: model.id, prompt };
  if (count > 1 && dialect !== 'modelscope') payload.n = count;
  if (kind === 'image') {
    const size = sizeForRequest(body);
    if (size) payload.size = size;
    return { ...payload, ...referenceFields(dialect, images) };
  }
  if (kind === 'video') {
    const duration = Number(body?.duration);
    if (Number.isFinite(duration) && duration > 0) payload.duration = duration;
    return { ...payload, ...referenceFields(dialect, images) };
  }
  // audio：prompt 之外只带歌词（纯音乐类端点根本不看它）
  const lyrics = typeof body?.lyrics === 'string' ? body.lyrics.trim() : '';
  if (lyrics) payload.lyrics = lyrics;
  return payload;
}

export interface ChannelRequestPlan {
  url: string;
  payload: Record<string, unknown>;
  timeoutMs: number;
  /** 实际生效的请求方言（诊断/报错里回给用户看）。 */
  dialect: ChannelDialect;
  /** 诊断/报错里回给用户的端点地址（不含密钥）。 */
  endpoint: string;
  /**
   * 同步调用（百炼 Qwen-Image 图生图）：不带异步头、POST 当场回结果、
   * 「生成数量」由 router 按次提交合并。缺省 = 异步任务（提交拿号 → 轮询）。
   */
  sync?: boolean;
  /**
   * 百炼 oss:// 临时文件（`uploadDashscopeFile` 上传的参考图）：提交请求必须带
   * `X-DashScope-OssResourceResolve: enable`，否则服务端解析不了 oss:// URL。
   */
  ossResolve?: boolean;
}

/**
 * Midjourney 二次动作（upscale / variation / zoom / pan / remix …）的请求体。
 *
 * 与 imagine 那条路**不是加几个字段的关系**：动作不是「再画一张」，而是「对某一格的父任务做一件事」，
 * 所以它要 `task_id`（父任务）和 `index`（四宫格里的第几张），而且**大部分动作不收提示词**
 * （收了会被无视）。把这些差别在提交前挡住，比让端点回一句 400 好 —— 更要紧的是：
 * 要是把动作错发到 imagine 的路径上，端点不报错、直接按 imagine 收一次钱。
 *
 * 参数按 `llms.txt` 的 MJ 专节逐条对齐（见 MIDJOURNEY_ACTION_SPECS 的注释）。
 */
export function midjourneyActionPayload(input: {
  spec: MidjourneyActionSpec;
  body: Record<string, unknown> | null;
  images?: readonly string[];
  mjTask?: { taskId?: string; index?: number };
}): Record<string, unknown> {
  const { spec, body } = input;
  const images = input.images ?? [];
  const prompt = promptOf(body).trim();

  if (!spec.canvas) {
    throw new ChannelRequestError(
      `「${spec.label}」不能画布上用：${spec.unsupported ?? '这条动作的产出不是一张图。'}`,
      422,
      'CHANNEL_MJ_ACTION_UNSUPPORTED',
      '在设置页把这条模型从通道里去掉，或换成 Imagine / Upscale / Variation 这些能出图的动作。',
    );
  }

  // 提示词：文档写明不收的动作（upscale / zoom / pan / blend / reroll / variation …）带上只会让人困惑
  if (spec.prompt === 'required' && !prompt) {
    throw new ChannelRequestError(
      `「${spec.label}」需要提示词：它是按你的描述重画，不是纯按钮操作。`,
      422,
      'CHANNEL_MJ_PROMPT_REQUIRED',
      '在节点提示词里写这回想怎么改（例：换成黄昏光线、把背景改成雨夜）。',
    );
  }

  // 参考图区间：blend 少于 2 张是 400、多于 4 张也是 400（文档明确）
  if (spec.images[1] > 0 && (images.length < spec.images[0] || images.length > spec.images[1])) {
    const range =
      spec.images[0] === spec.images[1]
        ? `${spec.images[0]} 张`
        : `${spec.images[0]}–${spec.images[1]} 张`;
    throw new ChannelRequestError(
      `「${spec.label}」要 ${range}参考图，现在连了 ${images.length} 张。`,
      422,
      'CHANNEL_MJ_IMAGES_INVALID',
      spec.id === 'midjourney-blend'
        ? 'Blend 靠 2–4 张图融合出图：连两张以上图片节点（或上传图片）再生成。'
        : '按节点上的图片数量调整连线后再试。',
    );
  }

  const payload: Record<string, unknown> = {};
  const speed = typeof body?.speed === 'string' ? body.speed.trim().toLowerCase() : '';
  if (speed === 'relax' || speed === 'fast' || speed === 'turbo') payload.speed = speed;

  if (spec.taskId) {
    /**
     * 父任务号：优先用 router 解析好的（参数里填了，或者连着一张带 MJ 任务号的图），
     * 其次认调用方直接给的 `task_id` / `mj_task_id`。都没有就是 422 —— 绝不猜。
     */
    const taskId =
      (input.mjTask?.taskId ?? '').trim() ||
      (typeof body?.mj_task_id === 'string' ? body.mj_task_id.trim() : '') ||
      (typeof body?.task_id === 'string' ? body.task_id.trim() : '');
    if (!taskId) {
      throw new ChannelRequestError(
        `「${spec.label}」需要上一格 Midjourney 的任务号（task_…）：它是在已有图上做动作，不是凭空再画一张。`,
        422,
        'CHANNEL_MJ_TASK_REQUIRED',
        '把这次要放大/变体/扩图的那张图（同一张四宫格里的任一格都行）连到这个节点的输入端；'
          + '插件会从那批图的元数据里读出任务号。也可以用高级设置里的「MJ 任务号」手填。',
      );
    }
    payload.task_id = taskId;
    if (spec.index) {
      /**
       * 序号：**手填优先**（高级设置里的「四宫格序号」），没填才用连线图自己是第几张，
       * 都没有就按第 1 张。注意 `''` 是「跟随连线图」的界面值，不能被 Number('') 当成 0。
       */
      const explicit = body?.mj_index ?? body?.index;
      const source =
        explicit !== undefined && explicit !== null && String(explicit).trim() !== ''
          ? explicit
          : input.mjTask?.index;
      const raw = Number(source);
      const index = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 1;
      if (index < 1 || index > 4) {
        throw new ChannelRequestError(
          `「${spec.label}」的序号只能是 1–4（四宫格第几张），收到的是 ${index}。`,
          422,
          'CHANNEL_MJ_INDEX_INVALID',
          '在高级设置里把「四宫格序号」改成 1–4（不填时按连线图自己是第几张）。',
        );
      }
      payload.index = index;
    }
  }

  if (spec.direction) {
    const raw = typeof body?.direction === 'string' ? body.direction.trim().toLowerCase() : '';
    const direction = ['left', 'right', 'up', 'down'].includes(raw) ? raw : '';
    if (!direction) {
      throw new ChannelRequestError(
        '「Pan 平移扩图」要选方向：left / right / up / down。',
        422,
        'CHANNEL_MJ_DIRECTION_REQUIRED',
        '在高级设置里选一个方向；连 v6.1 之前的版本或已放大过的整图时，端点会直接拒（MJ 自己的限制）。',
      );
    }
    payload.direction = direction;
  }

  if (spec.zoomRatio) {
    const ratio = Number(body?.zoom_ratio ?? body?.zoomRatio);
    if (Number.isFinite(ratio) && ratio > 0) payload.zoom_ratio = ratio;
  }

  if (spec.prompt === 'required') payload.prompt = clampMjPrompt(applyMjStyleSuffix(prompt, body));
  if (spec.id === 'midjourney-blend') {
    // blend 不收 prompt，比例优先 size（自由比例），没有就给三档 dimensions
    const ratio = channelAspectRatio(body);
    if (ratio) payload.size = ratio;
    else {
      const three = typeof body?.dimensions === 'string' ? body.dimensions.trim().toUpperCase() : '';
      if (['SQUARE', 'PORTRAIT', 'LANDSCAPE'].includes(three)) payload.dimensions = three;
    }
  } else if (spec.action === 'edits') {
    const ratio = channelAspectRatio(body);
    if (ratio) payload.size = ratio;
  }

  // 只有真收参考图的动作（imagine / blend / edits）才带 image_urls。
  // Upscale / variation / zoom / pan / remix 的「连线图」只用来认父任务号（见 router），
  // 发上去等于让端点以为这是垫图。
  if (images.length && spec.images[1] > 0) payload.image_urls = [...images];
  return payload;
}

/** MJ 的提示词上限按 Discord 那句 2000 字符算（超了是 400，截断反而会改掉用户的意思，先拦）。 */
const MJ_PROMPT_MAX = 2000;

function clampMjPrompt(prompt: string): string {
  if (prompt.length <= MJ_PROMPT_MAX) return prompt;
  throw new ChannelRequestError(
    `Midjourney 的提示词最多 ${MJ_PROMPT_MAX} 字符，现在是 ${prompt.length} 字符。`,
    422,
    'CHANNEL_MJ_PROMPT_TOO_LONG',
    '把负面词/风格串收短一些（MJ 的 --ar / --v 这类参数也算在长度里）。',
  );
}

/**
 * MJ 节点上的结构化风格参数 → `--xx` 尾缀片段。
 *
 * 实测分级（2026-12-12，见 skill references/midjourney.md 参数透传分级表）：
 * 生效：`--sref`（固定数字码）/ `--sw` / `--style raw` / `--s`；
 * 留位：`--seed`（本网关是否接受尚未实测）；
 * 不进字段：`--no`（接受但不执行）、`--oref` / `--cref`（无增益 / 硬失败）。
 * 0 / 空串 / false 一律不产出片段，避免把默认值变成 `--sw 0` 这类噪声参数。
 */
function midjourneyStyleSuffix(body: Record<string, unknown> | null): string[] {
  const out: string[] = [];
  if (!body) return out;

  const sref = typeof body.mj_sref === 'string' ? body.mj_sref.trim() : '';
  if (sref) {
    const codes = sref.split(/\s+/).filter(Boolean);
    if (codes.some((code) => !/^\d+$/.test(code))) {
      throw new ChannelRequestError(
        '风格码只填数字编号（多个码用空格分隔）；图片 URL 作风格参考暂不支持。',
        422,
        'CHANNEL_MJ_SREF_INVALID',
        '在节点「风格码 sref」里填 sref 数字码（如 1675633177），别贴链接。',
      );
    }
    out.push(`--sref ${codes.join(' ')}`);
  }

  const sw = Number(body.mj_sw);
  if (Number.isFinite(sw) && sw > 0) out.push(`--sw ${Math.trunc(sw)}`);

  if (body.mj_style_raw === true) out.push('--style raw');

  const stylize = Number(body.mj_s);
  if (Number.isFinite(stylize) && stylize > 0) out.push(`--s ${Math.trunc(stylize)}`);

  const seed = Number(body.mj_seed);
  if (Number.isFinite(seed) && seed > 0) out.push(`--seed ${Math.trunc(seed)}`);

  return out;
}

/** 手写提示词尾部是否已经带了某个 MJ 旗标（避免结构化字段再拼一遍造成重复参数）。 */
function promptHasMjFlag(prompt: string, flag: string): boolean {
  return new RegExp(`--${flag}(?=\\s|$)`).test(prompt);
}

/** 把结构化风格参数拼到提示词尾部；手写已带同名旗标时跳过该字段。 */
function applyMjStyleSuffix(prompt: string, body: Record<string, unknown> | null): string {
  const suffix = midjourneyStyleSuffix(body).filter((frag) => {
    const head = frag.slice(2).split(/\s+/)[0];
    const key = head === 'style' ? 'style' : head;
    return !promptHasMjFlag(prompt, key);
  });
  return [prompt.trim(), ...suffix].filter(Boolean).join(' ');
}


/**
 * 百炼的 API 根：`https://host` 或 `https://host/api/v1` 都兼容。
 *
 * 文档给的提交地址带 `/api/v1`（`…/api/v1/services/aigc/image-generation/generation`），
 * 而界面上的 Base URL 通常只填到域名 —— 两种写法都不该让人手动补。所以这里统一算出
 * 「到 api/v1 为止」的前缀，再加各自的资源路径。
 */
export function dashscopeApiRoot(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/u, '');
  return /\/api\/v1$/i.test(base) ? base : `${base}/api/v1`;
}

/** 百炼异步图像任务的提交路径（相对 Base URL）。 */
export function dashscopeImagePath(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/u, '');
  const prefix = /\/api\/v1$/i.test(base) ? '' : '/api/v1';
  return `${prefix}/services/aigc/image-generation/generation`;
}

/**
 * 百炼 Qwen-Image **同步图生图/图像编辑**的提交路径（相对 Base URL）。
 * 与异步文生图不是同一张口：multimodal-generation/generation，不带异步头，POST 当场回结果。
 */
export function dashscopeImageEditPath(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/u, '');
  const prefix = /\/api\/v1$/i.test(base) ? '' : '/api/v1';
  return `${prefix}/services/aigc/multimodal-generation/generation`;
}

/** 百炼万相3.0 视频任务的提交路径（相对 Base URL；轮询与图像任务同走 /api/v1/tasks/{id}）。 */
export function dashscopeVideoPath(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/u, '');
  const prefix = /\/api\/v1$/i.test(base) ? '' : '/api/v1';
  return `${prefix}/services/aigc/video-generation/video-synthesis`;
}

/**
 * 移动云 MoMA 的网关根（`…/api/v3`）。
 *
 * 文档给的「网关地址」是域名（`https://zhenze-huhehaote.cmecloud.cn`），而接口基础路径是
 * `/api/v3/contents/generations/tasks`；控制台「接入点列表」里又常把两者拼在一起给。
 * 两种写法都不该让人手动补前缀 —— 带 `/api/v3` 就用，带 `/api` 补 `/v3`，只给域名补 `/api/v3`。
 */
export function ecloudApiRoot(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/u, '');
  if (/\/api\/v3$/i.test(base)) return base;
  if (/\/api$/i.test(base)) return `${base}/v3`;
  return `${base}/api/v3`;
}

/** 移动云 MoMA 的视频任务提交/轮询路径（相对 Base URL；补前缀规则见 ecloudApiRoot）。 */
export function ecloudTaskPath(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/u, '');
  if (/\/api\/v3$/i.test(base)) return '/contents/generations/tasks';
  if (/\/api$/i.test(base)) return '/v3/contents/generations/tasks';
  return '/api/v3/contents/generations/tasks';
}

/**
 * 该通道该媒体类型该打哪个路径：用户显式填的 > 方言自带的 > OpenAI 默认。
 *
 * `modelId` 只对 Midjourney 有意义：它的 16 个动作各是一个路径（`/midjourney/generations/{action}`），
 * 计费 SKU 完全由路径决定 —— 把 `midjourney-upscale` 发到 imagine 的路径上，
 * 端点不会报错，只会**当成一次 imagine 收钱**。用户显式填的 paths 仍然压过它。
 */
export function channelPath(
  channel: CloudChannel,
  kind: CloudKind,
  modelId?: string,
  opts?: { syncEdit?: boolean },
): string {
  const override = channel.paths?.[kind];
  if (override && override.startsWith('/')) return override;
  const dialect = channelDialect(channel);
  if (dialect === 'midjourney' && kind === 'image') {
    const spec = midjourneyActionSpec(modelId);
    return `/midjourney/generations${spec?.action ? `/${spec.action}` : ''}`;
  }
  // 百炼的图像路径依赖 baseUrl 是否已经带 /api/v1，必须按实例算（见 dashscopeImagePath）；
  // Qwen-Image 连参考图时切同步编辑口（dashscopeImageEditPath）；
  // 万相3.0 视频是另一条路径（video-generation/video-synthesis），同样按实例算；
  // 文本走兼容模式，路径固定。
  if (dialect === 'dashscope' && kind === 'image') {
    return opts?.syncEdit
      ? dashscopeImageEditPath(channel.baseUrl)
      : dashscopeImagePath(channel.baseUrl);
  }
  if (dialect === 'dashscope' && kind === 'video' && isWan3VideoModel(modelId ?? '')) {
    return dashscopeVideoPath(channel.baseUrl);
  }
  // 移动云 MoMA：视频任务统一挂 /api/v3/contents/generations/tasks，Base URL 已带 /api/v3 就不叠。
  if (dialect === 'ecloud') return ecloudTaskPath(channel.baseUrl);
  // ZZAI 的路径同样取决于 baseUrl 有没有带 /v1（见 zhenzhenApiPath），必须按实例算。
  if (dialect === 'zhenzhen') return zhenzhenApiPath(channel.baseUrl, kind);
  return DIALECT_PATHS[dialect]?.[kind] ?? DEFAULT_PATHS[kind];
}

export function buildChannelRequest(input: {
  channel: CloudChannel;
  model: CloudChannelModel;
  kind: CloudKind;
  body: Record<string, unknown> | null;
  images?: readonly string[];
  videos?: readonly string[];
  audios?: readonly string[];
  /** Midjourney 二次动作解析好的父任务上下文（见 buildChannelPayload）。 */
  mjTask?: { taskId?: string; index?: number };
}): ChannelRequestPlan {
  const dialect = channelDialect(input.channel);
  /**
   * Qwen-Image 连了参考图 → 同步编辑口：路径、异步头、张数策略三处一起切
   * （payload 分支在 buildChannelPayload，头与按次提交在 router，都认 plan.sync）。
   */
  const syncEdit =
    dialect === 'dashscope' &&
    input.kind === 'image' &&
    isQwenImageAsyncModel(input.model.id) &&
    (input.images?.length ?? 0) > 0;
  const ossResolve =
    dialect === 'dashscope' &&
    (input.images ?? []).some((image) => /^oss:\/\//i.test(image.trim()));
  const url = `${input.channel.baseUrl.replace(/\/+$/u, '')}${channelPath(input.channel, input.kind, input.model.id, { syncEdit })}`;
  return {
    url,
    payload: buildChannelPayload({ ...input, dialect }),
    timeoutMs: input.channel.timeoutMs,
    dialect,
    endpoint: url,
    ...(syncEdit ? { sync: true } : {}),
    ...(ossResolve ? { ossResolve: true } : {}),
  };
}

// ------------------------------------------------------------------ 异步任务（魔搭 / FisherAI / 百炼那套）

/**
 * 三套异步网关都走「提交拿号 → 轮询取结果」，但细节没有一处相同：
 *
 *   - **魔搭**：POST 立刻回 `{task_id, task_status}`（而且 task_status 当场就写 SUCCEED，不能信），
 *     要带 `X-ModelScope-Async-Mode` 才真建任务；轮询 `GET /tasks/{id}`（带 `X-ModelScope-Task-Type`），
 *     收尾是 `output_images: [...]`。
 *   - **FisherAI**：POST `/image/generations` 回任务号（或包在 `{code, data}` 里），
 *     轮询 `GET /image/generations/{id}`；状态机是大写的 NOT_START / SUBMITTED / IN_PROGRESS /
 *     SUCCESS / FAILURE，收尾把图片埋在 `data.data.content.image_urls[]`（`data.result_url` 兜底）。
 *     结果直链带签名、约 24 小时过期，**必须立刻下载转存**。
 *   - **百炼（DashScope）**：POST 回 `{output:{task_id, task_status:'PENDING'}}`，
 *     要带 `X-DashScope-Async: enable`；轮询 `GET {base}/api/v1/tasks/{id}`；
 *     状态在 `output.task_status`（PENDING/RUNNING/SUCCEEDED/FAILED/CANCELED/UNKNOWN），
 *     收尾图片在 `output.choices[0].message.content[].image`。
 *
 * 所以头、轮询地址、状态字段、结果字段四处都按方言分流；只有「POST 没有结果素材却带着任务号
 * → 去轮询」这条判断是三家共用的。
 */
export function channelAsyncHeaders(dialect: ChannelDialect = 'modelscope'): Record<string, string> {
  // 百炼只认它自己的异步头；缺了这一句会直接报
  // "current user api does not support synchronous calls"（图像任务只支持异步）。
  if (dialect === 'dashscope') return { 'X-DashScope-Async': 'enable' };
  // 只有 FisherAI / ZZAI 那两套网关不认这个头；OpenAI 兼容的中转站一律忽略未知头，
  // 所以保持 v1.11 起的老行为（非文本请求都带），免得动到已经跑通的通道。
  // Midjourney 与 FisherAI 是同一个网关（/v1/midjourney/*），同样不带。
  if (dialect === 'zhenzhen') {
    // ZZAI 的入口有 Cloudflare 防护，文档明确要求带一个像样的 User-Agent
    // （Python-urllib 的默认值会被拦成 403 + 非 JSON 的 "error code: 1010"；Node fetch 的默认值同理不保险）。
    return { 'user-agent': CHANNEL_USER_AGENT };
  }
  if (dialect === 'workfisher' || dialect === 'midjourney') return {};
  // 移动云 MoMA（方舟同源网关）不认这个头，带上只会让网关按未知头处理。
  if (dialect === 'ecloud') return {};
  return { 'X-ModelScope-Async-Mode': 'true' };
}

/** 发给端点时自称的身份（ZZAI 那套要求明确的 UA；别的方言沿用默认，不动已跑通的链路）。 */
export const CHANNEL_USER_AGENT = 'dsh-aifisher-canvas/1.100 (+https://github.com/duyumingze/dsh-aifisher-canvas)';

/** 轮询任务的请求地址与头（魔搭从 base 拼 /tasks/{id}；FisherAI 是「提交地址 + /{id}」）。 */
export function channelTaskPoll(input: {
  channel: CloudChannel;
  kind: CloudKind;
  taskId: string;
  /** 提交时用的地址；FisherAI 的轮询地址由它推导，缺省才退回 base + /image/generations。 */
  submitUrl?: string;
}): { url: string; headers: Record<string, string> } {
  const dialect = channelDialect(input.channel);
  if (dialect === 'midjourney') {
    // GET {base}/midjourney/tasks/{task_id}（与提交路径 /midjourney/generations 并列，
    // 不是「提交路径 + /{id}」）。baseUrl 里已含 /v1，所以完整地址是 /v1/midjourney/tasks/…
    return {
      url: `${input.channel.baseUrl.replace(/\/+$/u, '')}/midjourney/tasks/${encodeURIComponent(input.taskId)}`,
      headers: { accept: 'application/json' },
    };
  }
  if (dialect === 'workfisher' || dialect === 'zhenzhen') {
    const submit =
      (input.submitUrl && input.submitUrl.trim()) || `${input.channel.baseUrl}/image/generations`;
    return {
      url: `${submit.replace(/\/+$/, '')}/${encodeURIComponent(input.taskId)}`,
      headers: {
        accept: 'application/json',
        ...(dialect === 'zhenzhen' ? { 'user-agent': CHANNEL_USER_AGENT } : {}),
      },
    };
  }
  if (dialect === 'dashscope') {
    // GET {base}/api/v1/tasks/{task_id}（只要 Authorization，不要异步头）
    return {
      url: `${dashscopeApiRoot(input.channel.baseUrl)}/tasks/${encodeURIComponent(input.taskId)}`,
      headers: { accept: 'application/json' },
    };
  }
  if (dialect === 'ecloud') {
    // GET {网关}/api/v3/contents/generations/tasks/{task_id} —— 与提交地址同一层，不是 base + /tasks。
    return {
      url: `${ecloudApiRoot(input.channel.baseUrl)}/contents/generations/tasks/${encodeURIComponent(input.taskId)}`,
      headers: { accept: 'application/json' },
    };
  }
  return {
    url: `${input.channel.baseUrl}/tasks/${encodeURIComponent(input.taskId)}`,
    headers: {
      accept: 'application/json',
      'X-ModelScope-Task-Type': `${input.kind}_generation`,
    },
  };
}

/**
 * 挑出真正装任务的那层。
 *
 * 三种包法：FisherAI `{code:'success', data:{…}}`；百炼 `{output:{task_id, task_status, choices}}`
 * （错误则只在根上回 `code`/`message`，没有 output）；魔搭直接在根上。
 */
export function channelTaskEnvelope(parsed: unknown): Record<string, unknown> {
  const body = (parsed ?? {}) as Record<string, unknown>;
  for (const key of ['data', 'output']) {
    const inner = body[key];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      return inner as Record<string, unknown>;
    }
  }
  return body;
}

/**
 * 从响应里取任务 ID（魔搭 / FisherAI 都是 `task_id`，FisherAI 还包在 data 里）。
 *
 * Midjourney 的提交回执是 `{code:200, data:[{status:'submitted', task_id}]}` ——
 * `data` 是**数组**（`channelTaskEnvelope` 只认对象，所以这里单独扫一遍 data[]）。
 */
export function channelTaskId(parsed: unknown): string | null {
  const root = (parsed ?? {}) as Record<string, unknown>;
  for (const body of [channelTaskEnvelope(parsed), root]) {
    for (const key of ['task_id', 'taskId']) {
      const value = body[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    if (typeof body.task_status === 'string' && typeof body.id === 'string' && body.id.trim()) {
      return body.id.trim();
    }
  }
  if (Array.isArray(root.data)) {
    for (const item of root.data as unknown[]) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      for (const key of ['task_id', 'taskId']) {
        const value = entry[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
      }
    }
  }
  /**
   * 视频那套（`POST /video/generations`）**只回顶层 `id`**，没有 `task_id`、也没有 task_status。
   * 只认顶层：图片任务响应里的 `data.id` 是数据库行号（上游 relayProvider 特意注明
   * "data.id is a database row ID"），拿它去轮询会打到一个不存在的任务上。
   * 调用方只会在「没有结果素材」时才用这个值，所以成功响应里顺带出现的 id 不会被误用。
   */
  if (typeof root.id === 'string' && root.id.trim()) return root.id.trim();
  return null;
}

export type ChannelTaskState = 'running' | 'succeeded' | 'failed';

/**
 * 任务状态归一（魔搭：PENDING/RUNNING/SUCCEED；FisherAI：SUBMITTED/IN_PROGRESS/SUCCESS/FAILURE；
 * 百炼：PENDING/RUNNING/SUCCEEDED/FAILED/CANCELED/UNKNOWN；
 * Midjourney：NOT_START/SUBMITTED/IN_PROGRESS/SUCCESS/FAILURE/MODAL）。
 *
 * 百炼「任务失败」还有一种没有 output 的形状：HTTP 200 + 根上 `{code, message, request_id}`。
 * 不把它当失败的话，轮询会一直读到「running」直到超时（15 分钟白等）。
 *
 * Midjourney 的 `MODAL` 是「任务在等补参数」（局部重绘要先给 mask）——画布不接二次补参，
 * 当 running 会白等到超时，所以按失败报出来。
 */
export function channelTaskState(parsed: unknown): { state: ChannelTaskState; raw: string } {
  const body = channelTaskEnvelope(parsed);
  const raw = String(body.task_status ?? body.status ?? '').trim();
  const value = raw.toUpperCase();
  if (['SUCCEED', 'SUCCEEDED', 'SUCCESS', 'COMPLETED', 'DONE', 'FINISHED'].includes(value)) {
    return { state: 'succeeded', raw };
  }
  if (
    [
      'FAILED',
      'FAIL',
      'FAILURE',
      'ERROR',
      'CANCELED',
      'CANCELLED',
      'REVOKED',
      'TIMEOUT',
      'UNKNOWN',
      'MODAL',
      // 移动云 MoMA / 方舟那套状态里 expired＝任务超过 execution_expires_after 被终止，
      // 不会再产出结果；当 running 会白等到超时。
      'EXPIRED',
    ].includes(value)
  ) {
    return { state: 'failed', raw };
  }
  if (!raw) {
    const root = (parsed ?? {}) as Record<string, unknown>;
    const code = typeof root.code === 'string' ? root.code.trim() : '';
    if (code && typeof root.message === 'string' && root.message.trim()) {
      return { state: 'failed', raw: code };
    }
  }
  return { state: 'running', raw };
}

/** 任务失败时给用户看的原因（魔搭放在 `errors`，FisherAI 放在 `fail_reason`/`error.message`）。 */
export function channelTaskError(parsed: unknown): string {
  if (!parsed || typeof parsed !== 'object') return '';
  const body = channelTaskEnvelope(parsed);
  for (const key of ['errors', 'fail_reason', 'failReason', 'failed_reason', 'message', 'error']) {
    const value = body[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      for (const inner of ['message', 'error', 'msg']) {
        const message = record[inner];
        if (typeof message === 'string' && message.trim()) return message.trim();
      }
    }
  }
  const root = (parsed ?? {}) as Record<string, unknown>;
  for (const key of ['message', 'error']) {
    const value = root[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * Midjourney 收尾里的单图列表（`image_urls`，一个 Imagine 任务固定 4 张）。
 *
 * 为什么不用通用的 `collectResultRefs`：它会把 `grid_image_url`（四宫格大图）也当成一条结果，
 * 于是画布上多出一张 2×2 拼图，而它并不是用户要的「第 N 张」。这里只认 `image_urls`，
 * 拿到之后再按画布的「生成数量」截取（见 cloudGenerationRouter）。
 */
export function midjourneyImageUrls(parsed: unknown): string[] {
  const body = channelTaskEnvelope(parsed);
  const list = body.image_urls;
  if (!Array.isArray(list)) return [];
  return list
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value.length > 0);
}

/** 参考素材直链缓存：同一通道 + 同一份字节，12 小时内不重复上传（签名直链本身约 24h 过期）。 */
const UPLOAD_URL_TTL_MS = 12 * 60 * 60 * 1000;
const UPLOAD_URL_CACHE_MAX = 64;
/** 一次上传最多试几次（每一步都免费、可安全重放，见 uploadChannelAsset）。 */
const UPLOAD_MAX_ATTEMPTS = 3;
/** 再试也不划算的封顶时间：过了它就别耗着用户。 */
const UPLOAD_TOTAL_BUDGET_MS = 180_000;
const uploadUrlCache = new Map<string, { url: string; at: number }>();

function uploadCacheKey(baseUrl: string, bytes: Uint8Array): string {
  return `${baseUrl.replace(/\/+$/u, '')}|${createHash('sha1').update(bytes).digest('hex')}`;
}

/** 清空直链缓存（回归用：同一进程里要重新量一次「真的发生了上传」）。 */
export function resetChannelUploadCache(): void {
  uploadUrlCache.clear();
}

/** 诊断读数：缓存里几条直链、上限、TTL（不含链接本身）。 */
export function channelUploadCacheReport(): { entries: number; maxEntries: number; ttlMs: number } {
  return { entries: uploadUrlCache.size, maxEntries: UPLOAD_URL_CACHE_MAX, ttlMs: UPLOAD_URL_TTL_MS };
}

function rememberUploadUrl(key: string, url: string): void {
  uploadUrlCache.delete(key);
  uploadUrlCache.set(key, { url, at: Date.now() });
  // 只留最近用过的，别让一张张参考图把进程内存占着
  while (uploadUrlCache.size > UPLOAD_URL_CACHE_MAX) {
    const oldest = uploadUrlCache.keys().next().value;
    if (oldest === undefined) break;
    uploadUrlCache.delete(oldest);
  }
}

/**
 * 把一张参考素材换成 FisherAI 能访问的**公网直链**（`POST {base}/files/upload`，multipart 的 `file`）。
 *
 * 为什么非走这一步：那边只收公网 http(s) 直链，base64 / data URL / 本地路径一律不收。
 * 更麻烦的是它拒的时候常常不是 400 —— 只是把参考图当没传，输出跟纯文生图一模一样，
 * 日志里一个字都看不出来。所以画布上的素材（本站 /api/aifisher/canvas/media/… 或内联 data URL）
 * 必须先换链接，再把链接塞进 `images`。
 *
 * 为什么敢重试到底（2026-10-17 用户报障「上传参考素材到通道「Fisher」失败：fetch failed（ECONNRESET）」）：
 * 上传**不花钱、无副作用**（最坏是对象存储里多一个同样的文件），而这条链路实测会偶发被重置
 * —— 同一台机器、同一份 2.2MB 素材，独立进程里连传 3 次都成，DSH 进程里也会「一次失败、下一次又好」。
 * 以前只重试「连接阶段」那几个码（`UND_ERR_CONNECT_TIMEOUT` 等），`ECONNRESET` 一出现就直通用户，
 * 于是一次瞬时中断就变成了「这张图永远生成不了」。
 *
 * 另外两点：每次尝试都换一条**新的**超时信号（复用同一条的话，第一次超时会把后面几次一起毙掉）；
 * 换回来的直链会按「通道 + 字节 sha1」缓存 12 小时，同一张参考图再生成时不必重传。
 */
export async function uploadChannelAsset(input: {
  channel: CloudChannel;
  bytes: Uint8Array;
  filename: string;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}): Promise<string> {
  const fetcher = input.fetcher ?? globalThis.fetch;
  const extension = extname(input.filename).toLowerCase() || '.png';
  const mime = EXTENSION_MIME[extension] ?? 'image/png';
  const baseUrl = input.channel.baseUrl.replace(/\/+$/u, '');
  const dialect = channelDialect(input.channel);
  const url =
    dialect === 'zhenzhen'
      ? `${baseUrl}${zhenzhenUploadPath(baseUrl)}`
      : `${baseUrl}${WORKFISHER_UPLOAD_PATH}`;
  const cacheKey = uploadCacheKey(baseUrl, input.bytes);
  const cached = uploadUrlCache.get(cacheKey);
  if (cached && Date.now() - cached.at < UPLOAD_URL_TTL_MS) {
    console.log(`[aifisher-canvas] 参考素材已在直链缓存里（${input.bytes.byteLength}B），跳过上传`);
    return cached.url;
  }
  const form = new FormData();
  // TS 5.9 的 BlobPart 要求 ArrayBufferView<ArrayBuffer>，而 Buffer 的类型是
  // Uint8Array<ArrayBufferLike>（可能包 SharedArrayBuffer 的签名）；运行时 Blob
  // 完全接受，这里只做类型收窄，不复制字节。
  form.append('file', new Blob([input.bytes as unknown as BlobPart], { type: mime }), `reference${extension}`);
  const attemptTimeoutMs = input.timeoutMs ?? 120_000;

  const started = Date.now();
  let attempts = 0;
  let response: Response | null = null;
  let lastError: unknown = null;
  while (attempts < UPLOAD_MAX_ATTEMPTS) {
    attempts += 1;
    try {
      response = await fetcher(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          ...(dialect === 'zhenzhen' ? { 'user-agent': CHANNEL_USER_AGENT } : {}),
          ...(input.channel.apiKey ? { authorization: `Bearer ${input.channel.apiKey}` } : {}),
        },
        body: form,
        signal: AbortSignal.timeout(attemptTimeoutMs),
      });
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      const elapsedMs = Date.now() - started;
      const retryable =
        attempts < UPLOAD_MAX_ATTEMPTS &&
        elapsedMs < UPLOAD_TOTAL_BUDGET_MS &&
        isRetryableUploadFailure(error);
      console.warn(
        `[aifisher-canvas] 参考素材上传失败（第 ${attempts}/${UPLOAD_MAX_ATTEMPTS} 次，` +
          `${input.bytes.byteLength}B，${(elapsedMs / 1000).toFixed(1)}s）：${describeFetchFailure(error)}` +
          (retryable ? ' → 这一步免费可重放，再试一次' : ''),
      );
      if (!retryable) break;
      await new Promise((done) => setTimeout(done, 400 * attempts));
    }
  }
  if (!response) {
    const elapsed = Date.now() - started;
    const sizeMb = Math.max(0.1, input.bytes.byteLength / 1024 / 1024).toFixed(1);
    throw new ChannelRequestError(
      `上传参考素材到通道「${input.channel.label}」失败（${sizeMb}MB，试了 ${attempts} 次 / ` +
        `${(elapsed / 1000).toFixed(1)}s）：${describeFetchFailure(lastError)}`,
      502,
      'CHANNEL_UPLOAD_UNREACHABLE',
      '这一步只是把参考图换成公网直链，免费、可安全重试：直接再点一次生成就行。' +
        '每次都断多半是这台机器到该域名的上行被拦（代理/VPN/公司网关最常见），先关掉代理再试；' +
        'FisherAI 的参考图必须是公网直链，base64 传过去会被它静默丢掉。',
    );
  }

  const raw = await response.text().catch(() => '');
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  const envelope = channelTaskEnvelope(parsed);
  const root = (parsed ?? {}) as Record<string, unknown>;
  const relative =
    (typeof envelope.url === 'string' && envelope.url.trim()) ||
    (typeof root.url === 'string' && root.url.trim()) ||
    '';
  if (!response.ok || !relative) {
    throw new ChannelRequestError(
      `通道「${input.channel.label}」没有返回参考素材的公网直链（HTTP ${response.status}）：${raw.slice(0, 200)}`,
      502,
      'CHANNEL_UPLOAD_REJECTED',
    );
  }
  if (/^https?:\/\//i.test(relative)) {
    rememberUploadUrl(cacheKey, relative);
    return relative;
  }
  // 少数网关回相对路径：按通道地址补成绝对链接
  try {
    const absolute = new URL(relative, `${baseUrl}/`).href;
    rememberUploadUrl(cacheKey, absolute);
    return absolute;
  } catch {
    throw new ChannelRequestError(
      `通道「${input.channel.label}」返回的素材链接不可用：${relative.slice(0, 120)}`,
      502,
      'CHANNEL_UPLOAD_REJECTED',
    );
  }
}

/**
 * `fetch failed` 真正有用的信息在 `error.cause.code` 里（undici 只把泛化的 TypeError 抛上来）。
 *
 * 2026-10-17 实测这台机器到 `api.work-fisher.com`（Cloudflare）**约 1/6 次连接会 10.5s 超时**
 * （`UND_ERR_CONNECT_TIMEOUT`），单看 `fetch failed` 完全分不清是「地址不通」还是「这次没连上」。
 */
export function describeFetchFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = (error as { cause?: { code?: string; message?: string } } | null)?.cause;
  const detail = cause?.code ?? cause?.message;
  return detail && !message.includes(detail) ? `${message}（${detail}）` : message;
}

/**
 * 连接阶段就失败（**一个字节都没发出去**）。
 *
 * 这类可以安全重试：请求根本没到对面，不存在「重试一次就多扣一次钱」。
 * 反过来 `UND_ERR_SOCKET` / headers/body timeout 是已经发出去又断了 —— 那种不重试，
 * 尤其是提交请求（对端可能已经建了任务并在计费）。
 */
export function isConnectLevelFetchFailure(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string } } | null)?.cause;
  const code = cause?.code ?? '';
  return [
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_CONNECT_ERROR',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
  ].includes(code);
}

/**
 * 参考素材上传可以重试的那些失败。
 *
 * 与 {@link isConnectLevelFetchFailure}（提交生成请求只认「一个字节都没发出去」）的分界线是**钱**：
 * 上传免费、无副作用，所以「发出去一半被重置」「连上了但管道被掐（socket hang up）」
 * 都能重放；提交任务那边重放等于重复计费，绝不能共用这套判断。
 *
 * `ECONNRESET` 正是 2026-10-17 用户截图里那条报错的 cause —— 以前它不在白名单里，
 * 一次瞬时中断就直接告诉用户「生成不了」。
 */
export function isRetryableUploadFailure(error: unknown): boolean {
  const record = error as { code?: string; message?: string; cause?: { code?: string; message?: string } } | null;
  const code = record?.cause?.code ?? record?.code ?? '';
  if (
    [
      'ECONNRESET',
      'EPIPE',
      'ETIMEDOUT',
      'ECONNABORTED',
      'UND_ERR_SOCKET',
      'UND_ERR_CLOSED',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_CONNECT_ERROR',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
    ].includes(code)
  ) {
    return true;
  }
  // undici 有时把原因折成一句话（没有 code），同样算「链路断了一下」
  return /socket hang up|other side closed|fetch failed/i.test(String(record?.message ?? ''));
}

/** 诊断用（不回密钥）。 */
export function channelDiagnostics(channels: readonly CloudChannel[]): Record<string, unknown> {
  return {
    count: channels.length,
    /** 参考素材直链缓存（v1.35）：同一张图第二次起不再上传，条数/上限/TTL 一眼可见。 */
    uploads: channelUploadCacheReport(),
    channels: channels.map((channel) => ({
      id: channel.id,
      label: channel.label,
      baseUrl: channel.baseUrl,
      apiKey: channel.apiKey ? '已设置' : '未设置',
      /** `自动` = 没显式配，按地址判定为 dialect 那一栏。 */
      dialect: channel.dialect ?? '自动',
      dialectDetected: channelDialect(channel),
      models: channel.models.length,
      kinds: [...new Set(channel.models.map((model) => model.kind))].sort(),
    })),
  };
}
