/**
 * 「OpenAI 通道」设置面板（画布设置 → 闭源服务）。
 *
 * 用户原话（2026-10-16）：「OpenAI通道我希望可以配置好几个，并且可以选择多条单独模型」。
 * v1.4 起这里只有**一个**通用 OpenAI 兼容端点（AIFISHER_CLOUD_BASE_URL），模型也只能从
 * vendor 的静态目录里挑，想换成中转站/魔搭真实模型 ID 时每个目录条目只能存一个覆盖值。
 *
 * 本面板给的是「通道」这个概念：
 *   一条通道 = 名称 + Base URL + API Key（可只留 host，界面永不回显）+ 可选按媒体类型的路径覆盖
 *   + **它提供哪些模型**（点「读取端点模型列表」拉 `GET /models`，然后勾选；也能手填模型 ID）。
 * 勾中的模型会进画布的模型下拉（见 ./CloudChannelModels.ts 与 vendor 补丁 3.8g）。
 *
 * 三个实现约束（都是踩过的坑）：
 *   - **不写 React**：设置页是 vendor 用原生 DOM 搭的，而插件里有**两份 React 19**
 *     （vendor 画布那份 + src/canvas-ui 那份），往 vendor 的 DOM 里塞一棵别的 React 树
 *     会踩 #130。这里全部用原生 DOM + Tailwind 类（Tailwind 会扫 src/canvas-ui，见 tailwind-entry.css）。
 *   - **不改 vendor 文件就能挂上去**：用一个 MutationObserver 盯 `[data-fisherai-settings-page="models"]`，
 *     出现就挂、被 React 卸载（切分区会让 tabpanel 整个重挂，因为外层带 key={section}）就自然消失。
 *   - **密钥只进不出**：界面上永远只有「已保存/未配置」两种占位；留空 = 保持原值。
 */
import {
  channelModelRegistrySnapshot,
  installChannelModelRegistry,
  refreshChannelModelRegistry,
  type ChannelKind,
  type ChannelLike,
} from './CloudChannelModels';

export type CloudChannelKind = ChannelKind;

/** 请求方言（与 host 的 ChannelDialect 同一套值）。 */
export type ChannelDialect =
  | 'openai'
  | 'modelscope'
  | 'workfisher'
  | 'dashscope'
  | 'midjourney'
  | 'zhenzhen'
  | 'ecloud';

const API = '/api/aifisher/canvas/cloud-channels';
const PANEL_ATTRIBUTE = 'data-fisherai-cloud-channels';

const KIND_LABELS: Readonly<Record<ChannelKind, string>> = Object.freeze({
  image: '图像',
  video: '视频',
  audio: '音频',
  text: '文本',
});

const KIND_ORDER: readonly ChannelKind[] = ['image', 'video', 'audio', 'text'];

const DIALECT_LABELS: Readonly<Record<ChannelDialect, string>> = Object.freeze({
  openai: 'OpenAI 兼容',
  modelscope: '魔搭 ModelScope',
  workfisher: 'FisherAI（work-fisher）',
  dashscope: '阿里云百炼（DashScope）',
  midjourney: 'Midjourney（/v1/midjourney）',
  zhenzhen: 'ZZAI 真真AI（api.seedance.nz）',
  ecloud: '移动云 MoMA（cmecloud）',
});

/**
 * 按地址猜方言 —— 与 host 的 `detectChannelDialect` 同一套规则（这里只是为了在输入时
 * 立刻显示「自动 → 判成了哪套」，真正的判定仍在 host，界面不改请求行为）。
 */
export function guessDialect(baseUrl: string): ChannelDialect {
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    if (host === 'modelscope.cn' || host.endsWith('.modelscope.cn')) return 'modelscope';
    if (host === 'work-fisher.com' || host.endsWith('.work-fisher.com')) return 'workfisher';
    if (/(?:^|\.)(?:seedance\.nz|zzai\.app|openzhenzhen\.com)$/.test(host)) return 'zhenzhen';
    if (
      /(?:^|\.)(?:dashscope(?:-intl)?\.aliyuncs\.com|maas\.aliyuncs\.com|(?:dashscope|bailian|maas)\.(?:qianwenai|qianwenaiapi)\.com)$/.test(
        host,
      )
    ) {
      return 'dashscope';
    }
  } catch {
    // 地址还没填完/填错：按 openai 显示，host 那边保存时会自己校验
  }
  return 'openai';
}

/** 「请求方言」下面那行小字：把「实际会用哪套、参考图落在哪个字段」写清楚。 */
function dialectHintText(draft: ChannelDraft): string {
  if (draft.dialect === 'modelscope') {
    return '参考图放 image_url（数组）；异步任务靠 task_id 轮询。';
  }
  if (draft.dialect === 'workfisher') {
    return '路径 /image/generations、宽高比走 size、档位走 resolution（1k/2k/4k）；'
      + '参考图先传成公网直链（/files/upload）再放进 images；异步任务轮询 /image/generations/{id}。';
  }
  if (draft.dialect === 'dashscope') {
    return '路径 /api/v1/services/aigc/image-generation/generation、异步头 X-DashScope-Async；'
      + '参数放 input.messages + parameters（n / aspect_ratio / resolution），轮询 /api/v1/tasks/{id}；'
      + '参考图只收公网 http(s) 直链。';
  }
  if (draft.dialect === 'midjourney') {
    return '路径 /midjourney/generations（计费按路径，model 不参与路由）、参考图走 image_urls；'
      + '任务号在 data[0].task_id，轮询 /midjourney/tasks/{id}；一个任务固定出 4 张候选，'
      + '画布的「生成数量」只决定留几张。';
  }
  if (draft.dialect === 'zhenzhen') {
    return '路径 /v1/video/generations（单数 video）、seconds 是字符串、档位与宽高比在 metadata；'
      + '参考图/参考视频先传成公网直链（/v1/files/upload）再进 images / metadata.video_url；'
      + '轮询 /v1/video/generations/{id}，结果在 data.result_url。ComfyUI 系列各工作流的档位/时长区间不同。';
  }
  if (draft.dialect === 'ecloud') {
    return '路径 /api/v3/contents/generations/tasks（Base URL 填域名或带 /api/v3 都行）；'
      + '请求体是 content:[{type:text}|{type:image_url, role:first_frame|last_frame|reference_image}]，'
      + '时长 4–15s（2.5 到 30s）、档位 480p/720p/1080p；轮询 /api/v3/contents/generations/tasks/{id}，'
      + '结果在 content.video_url（24 小时签名链接，插件会立刻转存）。参考图可以内联 base64，不用图床。';
  }
  if (draft.dialect === 'openai') {
    return '参考图放 image（单张=字符串，多张=数组）。';
  }
  // 移动云的网关不能按域名猜：同一个 cmecloud 域名下既有 Seedance 的 /api/v3，
  // 也有文本/图像的 /v1（OpenAI 兼容）。自动判定只会落到 openai，把视频请求打错路径。
  if (draft.dialect === '') {
    try {
      if (/(?:^|\.)cmecloud\.cn$/i.test(new URL(draft.baseUrl.trim()).hostname)) {
        return '自动：移动云的网关**不能按域名判定**（同域名还有 /v1 的文本/图像接口）'
          + '——请在「请求方言」里显式选「移动云 MoMA」，否则视频请求会走到 OpenAI 兼容的路径上。';
      }
    } catch {
      // 地址还没填完整：按 openai 的默认提示继续
    }
  }
  const detected = guessDialect(draft.baseUrl);
  const detail =
    detected === 'modelscope'
      ? '参考图放 image_url（数组）'
      : detected === 'workfisher'
        ? '路径 /image/generations、size 收宽高比、resolution 收 1k/2k/4k、参考图走公网直链'
        : detected === 'zhenzhen'
          ? '路径 /v1/video/generations、档位与宽高比在 metadata、参考素材走公网直链、轮询 /v1/video/generations/{id}'
          : detected === 'dashscope'
            ? 'input.messages + parameters、异步头 X-DashScope-Async、轮询 /api/v1/tasks/{id}'
            : '参考图放 image（单张=字符串）';
  return `自动：当前判为「${DIALECT_LABELS[detected]}」——${detail}。`;
}

/**
 * 「魔搭 API-Inference」一键预设。
 *
 * 它存在的理由（2026-10-17 实测）：魔搭的 `GET /models` 只回报 36 个模型，里面**没有**
 * `Qwen/Qwen-Image-2.1-Turbo`（用户实际在用的那个）—— 光靠「读取模型列表」勾不出来，
 * 必须手填 ID。预设把地址、方言与这两个图像模型一次填好，省掉手抄。
 */
const MODELSCOPE_PRESET = Object.freeze({
  label: '魔搭',
  baseUrl: 'https://api-inference.modelscope.cn/v1',
  models: Object.freeze([
    { id: 'Qwen/Qwen-Image-2.1-Turbo', kind: 'image' as ChannelKind },
    { id: 'Qwen/Qwen-Image-Edit', kind: 'image' as ChannelKind },
  ]),
});

/**
 * 「FisherAI（work-fisher）」一键预设。
 *
 * 它存在的理由：这套端点的路径、尺寸写法、参考图上传方式**三处都与 OpenAI 兼容不同**
 * （`/image/generations` 单数路径、`size:"16:9"` + `resolution:"1k"` 两件套、
 * 参考图必须先 `/files/upload` 换成公网直链），而且**配错不报错**：路径错是网关 404、
 * 参考图错是「当没传」，出图看起来就是「编辑没生效」。
 *
 * 只预设用户实测的那一条（低价扩展版）；这个网关的 `GET /models` 其实回报 290 个模型、
 * 里面 `workfisher-image-*` 全套都有，想要别的点「读取模型列表」自己勾即可。
 */
const WORKFISHER_PRESET = Object.freeze({
  label: 'FisherAI',
  baseUrl: 'https://api.work-fisher.com/v1',
  models: Object.freeze([
    { id: 'workfisher-image-g-v2.5-lowprice', kind: 'image' as ChannelKind },
  ]),
});

/**
 * 「阿里云百炼（DashScope）」一键预设。
 *
 * 它存在的理由：百炼这套与前面三条**没有一处相同** —— 提交路径
 * `/api/v1/services/aigc/image-generation/generation`、请求体是 `input.messages` +
 * `parameters`（n / aspect_ratio / resolution）、必须带 `X-DashScope-Async: enable`、
 * 任务号在 `output.task_id`、轮询 `/api/v1/tasks/{id}`、
 * 结果在 `output.choices[0].message.content[].image`。任何一处照 OpenAI 写都只会得到 400 / 空结果。
 *
 * 地址用千问云镜像（不需要业务空间 ID）；阿里云官方百炼的地址形如
 * `https://{业务空间ID}.cn-beijing.maas.aliyuncs.com`，两种都被 host 判成 dashscope。
 */
const DASHSCOPE_PRESET = Object.freeze({
  label: '百炼',
  baseUrl: 'https://cn-beijing.maas.qianwenaiapi.com',
  models: Object.freeze([
    { id: 'kling/kling-v3-omni-image-generation', kind: 'image' as ChannelKind },
    // v1.159：同一条百炼通道再加可灵 v4 与 Vidu i2.5 FOS（两条都是异步图像任务，
    // 但参数表不同；host 侧按模型 ID 分流，见 cloudChannels 的 dashscopeImageProfile）。
    { id: 'kling/kling-v4-image-generation', kind: 'image' as ChannelKind, label: '可灵 V4 图' },
    {
      id: 'vidu/vidu-i2.5-fos_reference2image',
      kind: 'image' as ChannelKind,
      label: 'Vidu i2.5 FOS 图',
    },
  ]),
});

/**
 * 「FisherAI Midjourney」一键预设（2026-11-11，用户原话「帮我再画布接一下 Midjourney 模型」
 * + 价格页 https://api.work-fisher.com/pricing?search=Midjourney&kind=image）。
 *
 * 它和 FisherAI 的图像/视频**同一个域名、同一个密钥**，所以单独一条通道最省事；
 * 但请求协议完全不同（`/midjourney/generations`、`data[0].task_id`、`/midjourney/tasks/{id}`、
 * 参考图字段是 `image_urls`），而且**按域名猜不出来** —— 必须在保存时显式写 `dialect: 'midjourney'`。
 *
 * 只预设 `midjourney-imagine`（文生图/垫图）；upscale / variation / zoom 这些二次操作
 * 都是 `/generations/{action}` 且要 task_id + index，画布还没接。
 */
const MIDJOURNEY_PRESET = Object.freeze({
  label: 'FisherAI Midjourney',
  baseUrl: 'https://api.work-fisher.com/v1',
  models: Object.freeze([{ id: 'midjourney-imagine', kind: 'image' as ChannelKind }]),
});

/**
 * 「ZZAI 真真AI（api.seedance.nz）」一键预设（2026-11-21，用户原话「我想要接右侧网站的 minimax h3 模型」，
 * 截图是 https://www.zzai.app/pricing?tag=comfyui 的 ComfyUI 低价精选卡片）。
 *
 * 它和 FisherAI 那套**同形但不同处**：路径 `/v1/video/generations` 同为单数 video、回执同样是
 * `{code:'success', data:{…}}`，但（①）`seconds` 的合法区间按工作流不同（通用 3–15、武戏/文戏 5–15）；
 * （②）档位词是 480p/608p/672p/768p/896p/1088p/1280p/1440p/2160p，以及 -max 的 2k，这类**按短边**的档，
 * 与画布默认的 480p/720p/1080p 对不上；（③）通用档的宽高比只有 16:9 / 9:16。
 *
 * 所以预设把价格页上那一排 ComfyUI 工作流整批带进来（左侧「显示名」用短名，画布下拉里才看得清是哪个），
 * host 侧再按模型夹参数（见 cloudChannels.ts 的 ZZAI_H3_PROFILES）。
 * 数字人（-digital-human）没预置：它要求「一张图 + 一段驱动音频」，而画布视频节点还没有音频入口。
 */
const ZHENZHEN_PRESET = Object.freeze({
  label: 'ZZAI 真真AI',
  baseUrl: 'https://api.seedance.nz/v1',
  models: Object.freeze([
    { id: 'minimax-h3-comfyui-max', kind: 'video' as ChannelKind, label: 'H3 通用（3–15s）' },
    { id: 'minimax-h3-comfyui-max-10020', kind: 'video' as ChannelKind, label: 'H3 WF漫剧（15 步）' },
    { id: 'minimax-h3-comfyui-max-10021', kind: 'video' as ChannelKind, label: 'H3 JY特调（12 步）' },
    { id: 'minimax-h3-comfyui-wuxi', kind: 'video' as ChannelKind, label: 'H3 武戏' },
    { id: 'minimax-h3-comfyui-wenxi', kind: 'video' as ChannelKind, label: 'H3 文戏' },
    { id: 'minimax-h3-comfyui-charswap', kind: 'video' as ChannelKind, label: 'H3 角色替换' },
    // v1.100：视频超分（价格页 ?kind=video&capability=video-upscale）——
    // 注意官方模型 ID 把 Price 拼成了 `LowPirce`，照抄才能命中。
    { id: 'Topaz-Upscale-LowPirce', kind: 'video' as ChannelKind, label: '视频超分（Topaz）' },
    // v1.118：MiniMax H3 **官方（OW）** 的图生视频 / 参考生视频（2026-12-03 用户原话
    // 「帮我接入这个模型minimax-h3-ow-i2v和minimax-h3-ow-r2v」，定价页
    // https://www.zzai.app/pricing?kind=video&sort=hottest ）——
    // 与上面 ComfyUI 那批同一个端点，但参数是枚举：时长只有 5/10/15 秒、档位只到 1080p、
    // 9 图 + 3 视频当参考（见 cloudChannels.ts 的 ZZAI_H3_OW_PROFILE）。
    { id: 'minimax-h3-ow-i2v', kind: 'video' as ChannelKind, label: 'H3 OW 首帧生视频' },
    { id: 'minimax-h3-ow-r2v', kind: 'video' as ChannelKind, label: 'H3 OW 参考生视频' },
    // v1.101：图层拆分（价格页 ?kind=image&capability=layer-decomposition）——
    // 一条图 → 底图 + 最多 16 个透明 PNG 图层，按实际输出张数计费；同族的 pro / 5.5 可自行勾选。
    {
      id: 'dola-seedream-5.0-flash-layer-decomposition',
      kind: 'image' as ChannelKind,
      label: '图层拆分 · Seedream 5.0 Flash',
    },
    // v1.104：同族的 **Pro**（2026-11-21 用户原话「dola-seedream-5.0-pro-layer-decomposition
    // 再接一个这个图像拆分模型」）—— 请求形状与 Flash 逐字段相同（一条图 + auto/1k/1.5k/2k），
    // 只有拆得更好/更细与单价不同（参考价 ¥0.27/张 ≤236 万像素、¥0.54/张以上），
    // 所以 host 侧不需要再按模型分叉，这里给个能直接勾的入口即可。
    {
      id: 'dola-seedream-5.0-pro-layer-decomposition',
      kind: 'image' as ChannelKind,
      label: '图层拆分 · Seedream 5.0 Pro',
    },
    // v1.105：GPT Image 2.6 低价版（2026-11-21 用户原话「在画布接入这个模型
    // zhenzhen-image-g-v2.6-lowprice」，定价页 /pricing/zhenzhen-image-g-v2.6-lowprice?kind=image）——
    // 文生图 / 参考图编辑，1K ¥0.044/张、2K/4K 按用量结算；端点 n 固定 1，
    // 画质（auto/low/medium/high/xhigh/max）与输出格式（png/jpeg/webp）都在请求体顶层。
    {
      id: 'zhenzhen-image-g-v2.6-lowprice',
      kind: 'image' as ChannelKind,
      label: 'GPT Image 2.6 低价版',
    },
    // v1.151：GPT Image 2.6 的 Flare / Sunburst 两条（2026-12-16，定价页
    // https://www.zzai.app/pricing?kind=image&sort=hottest ）—— 与低价版同一套顶层参数，
    // 多一个 `complexity`（low/medium/high，规划强度）；精修档适合定点编辑/小字，快速档适合试稿。
    {
      id: 'zhenzhen-image-g-v2.6-flare',
      kind: 'image' as ChannelKind,
      label: 'GPT Image 2.6 Flare 快速版',
    },
    {
      id: 'zhenzhen-image-g-v2.6-sunburst',
      kind: 'image' as ChannelKind,
      label: 'GPT Image 2.6 Sunburst 精修版',
    },
    // v1.117：GPT Image 2.5 三档（2026-12-02 用户原话「接一下 zhenzhen-image-g-v2.5-lowprice
    // 这个模型」+「zhenzhen-image-g-v2.5-sunburst」「zhenzhen-image-g-v2.5-flare」「这三个模型」，
    // 定价页 https://www.zzai.app/pricing?kind=image&sort=hottest ）——
    // 与 2.6 低价版同一套 `POST /v1/image/generations` 顶层参数，差别只在价格与画质档：
    // 低价版最便宜（1K ≈¥0.045）；Sunburst 精细编辑、Flare 日常快出，两者可按画质/输出格式选。
    {
      id: 'zhenzhen-image-g-v2.5-lowprice',
      kind: 'image' as ChannelKind,
      label: 'GPT Image 2.5 低价版',
    },
    {
      id: 'zhenzhen-image-g-v2.5-sunburst',
      kind: 'image' as ChannelKind,
      label: 'GPT Image 2.5 Sunburst 精修版',
    },
    {
      id: 'zhenzhen-image-g-v2.5-flare',
      kind: 'image' as ChannelKind,
      label: 'GPT Image 2.5 Flare 快速版',
    },
    // v1.121：Nano Banana（香蕉）七条（2026-12-06 用户原话「给画布接上真真网站的香蕉模型」，
    // 文档 https://api.seedance.nz/docs/ 的 Nano Banana 三节 + 模型总表）——
    // 与上面 GPT Image 同一套 `/v1/image/generations`，但档位在 `metadata.resolution`
    // （小写 0.5k/1k/2k/4k）、比例走顶层 `size`、**没有** quality/output_format、参考图 ≤14 张、
    // n 恒 1。低价两条按档位固定价，其余按实际消耗结算。
    {
      id: 'zhenzhen-image-nb-2.1-lowprice',
      kind: 'image' as ChannelKind,
      label: 'Nano Banana 2.1 低价版',
    },
    {
      id: 'zhenzhen-image-nb-pro-lowprice',
      kind: 'image' as ChannelKind,
      label: 'Nano Banana Pro 低价版',
    },
    // v1.151：Nano Banana 3（2026-12-16，用户原话「新模型香蕉模型3」）——
    // 与上面七条旧 NB 不同：档位/比例在顶层且档位大写（1K/2K/4K，低价版多 8K），
    // 画幅 14 种（含 1:4 / 1:8 / 8:1），参考图 ≤14 张。图层拆分款的请求体又是另一套（见 host）。
    {
      id: 'zhenzhen-image-nb-3',
      kind: 'image' as ChannelKind,
      label: 'Nano Banana 3',
    },
    {
      id: 'zhenzhen-image-nb-3-lowprice',
      kind: 'image' as ChannelKind,
      label: 'Nano Banana 3 低价版',
    },
    {
      id: 'zhenzhen-image-nb-3-layer-decomposition',
      kind: 'image' as ChannelKind,
      label: '图层拆分 · Nano Banana 3',
    },
    {
      id: 'zhenzhen-image-nb-3-layer-decomposition-lowprice',
      kind: 'image' as ChannelKind,
      label: '图层拆分 · Nano Banana 3 低价版',
    },
    // v1.156：VOSR2 4K 图片超分（2026-12-19 用户原话「帮我接一下真真网站的vosr2-image-upscale这个模型」）——
    // 只收 1 张源图、固定输出 4K、不读提示词 / 档位 / 画幅；请求体只发 model + images[1]。
    {
      id: 'vosr2-image-upscale',
      kind: 'image' as ChannelKind,
      label: 'VOSR2 4K 图片超分',
    },
    { id: 'zhenzhen-image-nb-2.1', kind: 'image' as ChannelKind, label: 'Nano Banana 2.1' },
    { id: 'zhenzhen-image-nb-pro', kind: 'image' as ChannelKind, label: 'Nano Banana Pro' },
    { id: 'zhenzhen-image-nb-2', kind: 'image' as ChannelKind, label: 'Nano Banana 2' },
    { id: 'zhenzhen-image-nb-2-lite', kind: 'image' as ChannelKind, label: 'Nano Banana 2 Lite' },
    { id: 'zhenzhen-image-nb-flash', kind: 'image' as ChannelKind, label: 'Nano Banana Flash' },
    // v1.109：MiniMax Speech 2.8 语音合成（2026-11-24 用户原话「帮我接这个模型
    // minimax-speech-2.8-turbo」，定价页 /pricing?kind=audio&sort=hottest）——
    // 异步 `POST /v1/audio/generations`，提示词 = 台词（5–10000 字）、音色走 metadata.voice_id；
    // 音色不传/传错都是「提交成功、跑完 FAILURE」（usage 0，退款），所以画布上必须给音色下拉。
    // HD 同形状、只贵在音质（6 字实测 ¥0.0129 vs ¥0.0031），一并给个能直接勾的入口。
    {
      id: 'minimax-speech-2.8-turbo',
      kind: 'audio' as ChannelKind,
      label: 'MiniMax 语音 2.8 Turbo',
    },
    {
      id: 'minimax-speech-2.8-hd',
      kind: 'audio' as ChannelKind,
      label: 'MiniMax 语音 2.8 HD',
    },
  ]),
});

/**
 * 「ZZAI Midjourney」一键预设（2026-12-01，用户原话「帮我接入这个网站的 midjourney 模型」
 * + 定价页 https://www.zzai.app/pricing?kind=image&vendor=Midjourney）。
 *
 * ZZAI（真真AI）的 API 域名是 `api.seedance.nz`（与站点的 `www.zzai.app` 同一套服务，
 * 两个域名的 `/v1/midjourney/*` 都能用、同一把密钥），而 MJ 那一套协议与 FisherAI **完全一致**
 * （两家同一套上游）：`POST /v1/midjourney/generations[/{action}]` → `GET /v1/midjourney/tasks/{id}`，
 * 任务号在 `data[0].task_id`，结果给 `image_urls`（4 张）+ `grid_image_url`。
 *
 * 所以这里是「同一条通道、16 个动作各一条模型」：计费 SKU 由**路径**决定，
 * host 按模型 id 选路径（见 cloudChannels.midjourneyActionSpec）。
 * 只预置**能出图的 12 个** —— Describe 出文字、Inpaint/Modal 要二段式补 mask、Video 出 mp4，
 * 这三类在画布图像节点上钩不出结果，勾了只会白扣一次提交。
 */
const ZZAI_MIDJOURNEY_PRESET = Object.freeze({
  label: 'ZZAI Midjourney',
  baseUrl: 'https://api.seedance.nz/v1',
  models: Object.freeze([
    { id: 'midjourney-imagine', kind: 'image' as ChannelKind, label: 'MJ · Imagine 文生图' },
    { id: 'midjourney-blend', kind: 'image' as ChannelKind, label: 'MJ · Blend 多图融合' },
    { id: 'midjourney-edits', kind: 'image' as ChannelKind, label: 'MJ · Edits 整图编辑' },
    { id: 'midjourney-upscale', kind: 'image' as ChannelKind, label: 'MJ · Upscale 放大单张' },
    { id: 'midjourney-variation', kind: 'image' as ChannelKind, label: 'MJ · Variation 弱变体' },
    {
      id: 'midjourney-high-variation',
      kind: 'image' as ChannelKind,
      label: 'MJ · High Variation 大幅变体',
    },
    {
      id: 'midjourney-low-variation',
      kind: 'image' as ChannelKind,
      label: 'MJ · Low Variation 微调变体',
    },
    { id: 'midjourney-reroll', kind: 'image' as ChannelKind, label: 'MJ · Reroll 重抽一格' },
    { id: 'midjourney-zoom', kind: 'image' as ChannelKind, label: 'MJ · Zoom Out 扩图' },
    { id: 'midjourney-pan', kind: 'image' as ChannelKind, label: 'MJ · Pan 平移扩图' },
    {
      id: 'midjourney-remix-strong',
      kind: 'image' as ChannelKind,
      label: 'MJ · Remix 强重塑',
    },
    {
      id: 'midjourney-remix-subtle',
      kind: 'image' as ChannelKind,
      label: 'MJ · Remix 弱重塑',
    },
  ]),
});

/**
 * 「移动云 MoMA」一键预设（2026-12-04，用户原话「帮我接一下这个网站的模型」＋
 * `https://ecloud.10086.cn/api/page/maas/moma/modelSquare/modelSquareDetails?modelName=AICC-doubao-seedance-2.0`）。
 *
 * 它和前面几套都不搭：MoMA 的 Seedance 只在 `/api/v3/contents/generations/tasks` 上，
 * 请求体是方舟那套 `content[] + role`（首帧/尾帧/参考图），**认证走 Bearer API Key**；
 * 而同一个网关的文本/图像模型又在 `/v1/...`（OpenAI 兼容），所以**不能按域名自动判方言** ——
 * 必须显式选「移动云 MoMA」，否则会被当成 OpenAI 兼容打到 /videos/generations 上。
 *
 * 同时把 2.5 也放进来：文档写明同一个端点支持 `doubao-seedance-2.5`（时长到 30 秒、参考图到 30 张），
 * 账号没订购它时创建任务会回 403（报错会带网关原话），不影响 2.0。
 */
const ECLOUD_PRESET = Object.freeze({
  label: '移动云 MoMA',
  baseUrl: 'https://zhenze-huhehaote.cmecloud.cn/api/v3',
  models: Object.freeze([
    { id: 'doubao-seedance-2.0', kind: 'video' as ChannelKind, label: '移动云 · Seedance 2.0' },
    { id: 'doubao-seedance-2.5', kind: 'video' as ChannelKind, label: '移动云 · Seedance 2.5' },
  ]),
});

interface ChannelModelDto {
  id: string;
  kind: ChannelKind;
  /** 自定义显示名（= 这条模型在画布上的名字）；缺省 = `${通道名} · ${id}`。 */
  label?: string;
}

interface ChannelDto {
  id: string;
  label: string;
  baseUrl: string;
  apiKeySet: boolean;
  paths?: Partial<Record<ChannelKind, string>>;
  /** 显式配的方言；null/缺省 = 自动（按 baseUrl 判定）。 */
  dialect?: ChannelDialect | null;
  /** host 实际生效的方言（「自动」时就是它判出来的那套）。 */
  dialectDetected?: ChannelDialect;
  timeoutMs?: number;
  models: ChannelModelDto[];
}

interface ChannelsPayload {
  channels?: ChannelDto[];
  defaults?: Partial<Record<ChannelKind, string>>;
}

interface ChannelDraft {
  /** 界面身份（新建时是本地序号，保存成功后换成服务端 id）。 */
  key: string;
  /** 服务端 id；新建通道留空，由 host 按名字生成。 */
  id: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  apiKeySet: boolean;
  paths: Partial<Record<ChannelKind, string>>;
  /** 请求方言：空串 = 自动（按地址判定），与 host 的 dialect 缺省语义一致。 */
  dialect: ChannelDialect | '';
  timeoutMs: number;
  /** 已勾选的模型：模型 ID → { 媒体类型, 自定义显示名 }。 */
  models: Map<string, ChannelModelDraft>;
  /** 端点探测回来的模型 ID（勾选框的全集）。 */
  probed: string[];
  probedNote: string;
  /** 卡片展开状态（模型列表默认收起 —— 实测魔搭一次回几百个）。 */
  modelsOpen: boolean;
  filter: string;
  dirty: boolean;
}

interface ChannelModelDraft {
  kind: ChannelKind;
  /** 自定义显示名；空串 = 用默认的 `${通道名} · ${模型 ID}`（与 host 的 channelModelName 一致）。 */
  label: string;
}

/** 别名长度上限（与 host 的 MAX_MODEL_LABEL_LENGTH 对齐）。 */
const MAX_MODEL_LABEL_LENGTH = 80;

/** 某套方言某媒体类型的默认路径（与 host 的 channelPath 对齐；界面只用于占位提示）。 */
function defaultPathFor(dialect: ChannelDialect, kind: ChannelKind): string {
  if (dialect === 'workfisher' && kind === 'image') return '/image/generations';
  if (dialect === 'midjourney' && kind === 'image') return '/midjourney/generations';
  if (dialect === 'dashscope') {
    if (kind === 'image') return '/api/v1/services/aigc/image-generation/generation';
    if (kind === 'text') return '/compatible-mode/v1/chat/completions';
  }
  // ZZAI：baseUrl 带不带 /v1 由 host 自己补（见 zhenzhenApiPath），这里只显示它补完的样子。
  if (dialect === 'zhenzhen') {
    if (kind === 'image') return '/v1/image/generations';
    if (kind === 'video') return '/v1/video/generations';
    if (kind === 'audio') return '/v1/audio/generations';
    return '/v1/chat/completions';
  }
  if (dialect === 'ecloud') {
    // Base URL 可以只填域名（host 会补 /api/v3），这里显示补完后的提交路径。
    return '/api/v3/contents/generations/tasks';
  }
  if (kind === 'image') return '/images/generations';
  if (kind === 'video') return '/videos/generations';
  if (kind === 'audio') return '/audio/generations';
  return '/chat/completions';
}

// ------------------------------------------------------------------ 小工具

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const CARD = 'rounded-lg border border-[var(--af-border)] bg-[var(--af-surface-raised)]';
/**
 * 表单控件的基础样式，**不含宽度**。
 *
 * 为什么必须拆开（2026-10-16 用户报「看不到模型名称」的根因）：
 * Tailwind 产物里 `.w-full` 排在 `.w-28` 之后（同一优先级、后写的赢），所以
 * `${INPUT} w-28` 上的 `w-28` 会被 `w-full` 完全盖掉 —— 行内的类型下拉就变成整行宽，
 * 而模型名那个 `flex-1`（basis 0）的 span 被挤成 0 宽，整列名字全部看不见。
 * 结论：**要限宽就别带 w-full**，用 INPUT_BASE 自己配宽度；需要占满一行的地方用 INPUT。
 */
const INPUT_BASE =
  'min-w-0 rounded-lg border border-[var(--af-border)] bg-[var(--af-input)] px-3 py-2 text-sm text-[var(--af-text)] outline-none focus:border-[var(--af-info)]';
const INPUT = `${INPUT_BASE} w-full`;
const BUTTON =
  'rounded-lg border border-[var(--af-border-control)] px-3 py-2 text-sm font-medium text-[var(--af-text)] hover:bg-[var(--af-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--af-focus)] disabled:cursor-not-allowed disabled:opacity-40';
const BUTTON_PRIMARY =
  'rounded-lg bg-[var(--af-primary)] px-3 py-2 text-sm font-bold text-[var(--af-on-primary)] hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--af-focus)] disabled:cursor-not-allowed disabled:opacity-40';
const LABEL = 'text-sm font-medium text-[var(--af-text-secondary)]';
const MUTED = 'text-xs leading-5 text-[var(--af-text-muted)]';

function button(label: string, className = BUTTON): HTMLButtonElement {
  const node = el('button', className, label);
  node.type = 'button';
  return node;
}

/**
 * `<option>`（v1.85）。不用 `new Option(...)`：那依赖 `Option` 这个浏览器全局，
 * jsdom 的测试宿主只灌了常用全局，没灌它 —— 面板被挂进新设置页之后，回归里
 * 第一帧就抛「Option is not defined」（browser-check 里没事，只有 jsdom 炸）。
 */
function optionElement(label: string, value: string): HTMLOptionElement {
  const node = document.createElement('option');
  node.textContent = label;
  node.value = value;
  return node;
}

/** 模型 ID → 媒体类型（与 host 的 guessChannelModelKind 同一套启发式，界面里可改）。 */
export function guessKind(id: string): ChannelKind {
  const value = id.toLowerCase();
  if (/(?:^|[-_/.])(?:t2v|i2v|v2v|video|veo|sora|kling|seedance|wan2|hunyuanvideo|hailuo|cogvideo|ltx)/.test(value))
    return 'video';
  if (/(?:^|[-_/.])(?:tts|asr|audio|music|voice|speech|suno|mureka|cosyvoice|sambert)/.test(value))
    return 'audio';
  if (
    /(?:^|[-_/.])(?:chat|llm|instruct|vl|vision|deepseek|glm|kimi|moonshot|qwen\d|qwq|gpt-4|gpt-5|gpt-oss|claude|gemini|minimax-m)/.test(
      value,
    )
  )
    return 'text';
  return 'image';
}

async function callApi(body: Record<string, unknown>): Promise<ChannelsPayload> {
  const response = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => null)) as
    | (ChannelsPayload & { error?: string; hint?: string; code?: string })
    | null;
  if (!response.ok) {
    const message = payload?.error || `请求失败（HTTP ${response.status}）`;
    throw new Error(payload?.hint ? `${message}（${payload.hint}）` : message);
  }
  return payload ?? {};
}

async function loadChannels(): Promise<ChannelsPayload> {
  const response = await fetch(API, { cache: 'no-store' });
  if (!response.ok) throw new Error(`读取通道失败（HTTP ${response.status}）`);
  return ((await response.json().catch(() => ({}))) ?? {}) as ChannelsPayload;
}

function draftOf(channel: ChannelDto, index: number): ChannelDraft {
  return {
    key: `c${index}`,
    id: channel.id,
    label: channel.label ?? channel.id,
    baseUrl: channel.baseUrl ?? '',
    apiKey: '',
    apiKeySet: Boolean(channel.apiKeySet),
    paths: { ...(channel.paths ?? {}) },
    dialect: channel.dialect ?? '',
    timeoutMs: channel.timeoutMs ?? 900_000,
    models: new Map(
      (channel.models ?? []).map((model) => [
        model.id,
        { kind: model.kind, label: model.label ?? '' },
      ]),
    ),
    probed: [],
    probedNote: '',
    modelsOpen: false,
    filter: '',
    dirty: false,
  };
}

function emptyDraft(index: number): ChannelDraft {
  return {
    key: `new${index}`,
    id: '',
    label: '',
    baseUrl: '',
    apiKey: '',
    apiKeySet: false,
    paths: {},
    dialect: '',
    timeoutMs: 900_000,
    models: new Map(),
    probed: [],
    probedNote: '',
    modelsOpen: true,
    filter: '',
    dirty: true,
  };
}

/** 「+ 魔搭 API-Inference」预设草稿：地址、方言与两个图像模型一次填好。 */
function modelscopeDraft(index: number): ChannelDraft {
  const draft = emptyDraft(index);
  draft.key = `ms${index}`;
  draft.label = MODELSCOPE_PRESET.label;
  draft.baseUrl = MODELSCOPE_PRESET.baseUrl;
  // 方言留「自动」：地址已经是魔搭域名，host 会判成 modelscope；显式写死反而在换镜像域名时要改两处
  draft.dialect = '';
  draft.models = new Map(
    MODELSCOPE_PRESET.models.map((model) => [model.id, { kind: model.kind, label: '' }]),
  );
  draft.probed = MODELSCOPE_PRESET.models.map((model) => model.id);
  draft.probedNote =
    '预设的两个模型是手写的：魔搭的 GET /models 只回报少量模型，Qwen/Qwen-Image-2.1-Turbo 不在其中。'
    + '填好 API Key 后点「保存通道」即可在画布模型下拉里选到它（图生图会带上参考图）。';
  return draft;
}

/** 「+ FisherAI（work-fisher）」预设草稿：地址、方言与在用的低价扩展版一次填好。 */
function workfisherDraft(index: number): ChannelDraft {
  const draft = emptyDraft(index);
  draft.key = `wf${index}`;
  draft.label = WORKFISHER_PRESET.label;
  draft.baseUrl = WORKFISHER_PRESET.baseUrl;
  // 同样留「自动」：api.work-fisher.com 这个域名 host 会判成 workfisher
  draft.dialect = '';
  draft.models = new Map(
    WORKFISHER_PRESET.models.map((model) => [model.id, { kind: model.kind, label: '' }]),
  );
  draft.probed = WORKFISHER_PRESET.models.map((model) => model.id);
  draft.probedNote =
    '预设的模型是手写的便捷版；这个网关的 GET /models 其实回报 290 个模型'
    + '（workfisher-image-* 全套都在），想要别的点「读取模型列表」自己勾。'
    + '填好 API Key 后点「保存通道」；出图走异步任务（提交→轮询），参考图会先上传成公网直链。';
  return draft;
}

/** 「+ 阿里云百炼（DashScope）」预设草稿：调好的地址、方言与可灵 / Vidu 图像模型。 */
function dashscopeDraft(index: number): ChannelDraft {
  const draft = emptyDraft(index);
  draft.key = `ds${index}`;
  draft.label = DASHSCOPE_PRESET.label;
  draft.baseUrl = DASHSCOPE_PRESET.baseUrl;
  // 显式写 dashscope：这套的地址可能是业务空间专属域名，显式配一次就不用赌域名判定
  draft.dialect = 'dashscope';
  draft.models = new Map(
    DASHSCOPE_PRESET.models.map((model) => [model.id, { kind: model.kind, label: '' }]),
  );
  draft.probed = DASHSCOPE_PRESET.models.map((model) => model.id);
  draft.probedNote =
    '预设的地址是千问云镜像（不需要业务空间 ID）；用阿里云官方百炼就换成'
    + ' https://{业务空间ID}.cn-beijing.maas.aliyuncs.com（控制台 → 业务空间里能看到 ID）。'
    + '填好 API Key 后点「保存通道」。出图都走异步任务（提交→轮询）：'
    + '可灵 v3-omni 的 aspect_ratio 是 16:9 / 9:16 / 1:1、resolution 是 1k/2k/4k；'
    + '可灵 v4 是 2K/4K/8K + auto 等九档画幅，高级设置可切单图 / 关联组图；'
    + 'Vidu i2.5 FOS 的 size 随档位+比例自动算，最多 10 张、16 张参考图，可选画质 / 输出格式 / 透明背景。'
    + '可灵 v4 / Vidu 连画布本机参考图时，插件会先上传百炼临时存储换 oss:// 临时 URL（48 小时）；'
    + '可灵 v3-omni 仍只收公网 http(s) 直链（本机素材给可操作的 422）。';
  return draft;
}

/** 「+ FisherAI Midjourney」预设草稿：调好的地址、方言与 Imagine 模型。 */
function midjourneyDraft(index: number): ChannelDraft {
  const draft = emptyDraft(index);
  draft.key = `mj${index}`;
  draft.label = MIDJOURNEY_PRESET.label;
  draft.baseUrl = MIDJOURNEY_PRESET.baseUrl;
  // 必须显式写 midjourney：同一个 work-fisher 域名按地址会被判成 workfisher（那是图像/视频那套）
  draft.dialect = 'midjourney';
  draft.models = new Map(
    MIDJOURNEY_PRESET.models.map((model) => [model.id, { kind: model.kind, label: '' }]),
  );
  draft.probed = MIDJOURNEY_PRESET.models.map((model) => model.id);
  draft.probedNote =
    '预设的模型是 Midjourney 的 Imagine（文生图 / 垫图）。一个任务固定出 4 张候选，'
    + '计费按任务（relax / fast / turbo 三档价不同），画布的「生成数量」只决定留几张。'
    + '参考图走垫图：插件会先上传成本站公网直链再放进 image_urls。'
    + 'upscale / variation / zoom 这些二次操作画布还没接，需要的话到端点后台用任务号操作。';
  return draft;
}

/** 「+ ZZAI 真真AI」预设草稿：MiniMax H3 ComfyUI 系列整批带进来。 */
function zhenzhenDraft(index: number): ChannelDraft {
  const draft = emptyDraft(index);
  draft.key = `zz${index}`;
  draft.label = ZHENZHEN_PRESET.label;
  draft.baseUrl = ZHENZHEN_PRESET.baseUrl;
  // 留「自动」：api.seedance.nz / *.zzai.app 这两个域名 host 都会判成 zhenzhen
  draft.dialect = '';
  draft.models = new Map(
    ZHENZHEN_PRESET.models.map((model) => [
      model.id,
      { kind: model.kind, label: model.label ?? '' },
    ]),
  );
  draft.probed = ZHENZHEN_PRESET.models.map((model) => model.id);
  /**
   * v1.101：同一条通道里还带一条**图片**模型（图层拆分，价格页
   * `?kind=image&capability=layer-decomposition`）。它不在上面那段「视频工作流」叙述里，
   * 所以单独补一句，免得用户以为预置里只有视频。
   */
  draft.probedNote =
    '预设的是价格页 /pricing?tag=comfyui 上那一排 MiniMax H3 ComfyUI 工作流：'
    + '通用（最高 2k，含 1536p）、WF漫剧 15 步（到 1080p）、JY特调 12 步（到 2k）、武戏、文戏（到 2160p）、角色替换；'
    + '外加「视频超分（Topaz）」（Topaz-Upscale-LowPirce：把已有视频提升到 720p/1080p/2K/4K，'
    + '按源视频秒数计费）。'
    + '档位 / 宽高比 / 时长区间按每个工作流真收的范围出下拉（通用档只有 16:9、9:16）。'
    + '填好 API Key 后点「保存通道」，画布视频节点里就能选到它们；参考图与参考视频会先上传成公网直链。'
    + '数字人（-digital-human）没预置：它要「一张图 + 一段驱动音频」，画布视频节点还没有音频入口。'
    + ' 另带一条图片模型「图层拆分 · Seedream 5.0 Flash」：一张图拆成底图 + 最多 16 个透明 PNG 图层，'
    + '提示词可留空（自动识别主要元素），按实际输出张数计费；'
    + '生完在图片节点头部点「摊开 N」，即可把每层摊成独立节点并自动接一个调色节点。'
    + ' 另带图片超分「VOSR2 4K 图片超分」（vosr2-image-upscale）：只收 1 张源图、固定输出 4K 图片，'
    + '不读提示词 / 档位 / 画幅，约 ¥0.10/次。';
  return draft;
}

/** 「+ ZZAI Midjourney」预设草稿：16 个动作里能出图的 12 个整批带进来。 */
function zzaiMidjourneyDraft(index: number): ChannelDraft {
  const draft = emptyDraft(index);
  draft.key = `zjm${index}`;
  draft.label = ZZAI_MIDJOURNEY_PRESET.label;
  draft.baseUrl = ZZAI_MIDJOURNEY_PRESET.baseUrl;
  // 必须显式写 midjourney：与 ZZAI 那条 zhenzhen 通道同域名、同密钥，
  // 按域名猜只会判成 zhenzhen（然后把 /image/generations 那套发到 MJ 路径上）。
  draft.dialect = 'midjourney';
  draft.models = new Map(
    ZZAI_MIDJOURNEY_PRESET.models.map((model) => [
      model.id,
      { kind: model.kind, label: model.label ?? '' },
    ]),
  );
  draft.probed = ZZAI_MIDJOURNEY_PRESET.models.map((model) => model.id);
  draft.probedNote =
    '预设的是 ZZAI 定价页 /pricing?kind=image&vendor=Midjourney 上的 MJ 动作（能出图的 12 个）：'
    + 'Imagine（文生图/垫图）、Blend（2–4 图融合）、Edits（整图改写）、'
    + 'Upscale / Variation / High-Variation / Low-Variation / Reroll / Zoom / Pan / Remix×2。'
    + '一个任务固定出 4 张候选，「生成数量」只决定留几张；计费按任务、按路径 SKU 走（relax/fast/turbo 不同价）。'
    + '二次动作（Upscale / 变体 / 扩图 / 重塑）要先有一格 imagine 的结果：'
    + '把那张图连到动作节点上，插件会从它的元数据里读出父任务号与序号；也可以在高级设置里手填「MJ 任务号」。'
    + 'Describe（出文字）、Inpaint/Modal（要二段式补 mask）、Video（出 mp4）没预置，画布图像节点接不住。';
  return draft;
}

/** 「+ 移动云 MoMA」预设草稿：网关地址、方言与 Seedance 2.0 / 2.5 一次填好。 */
function ecloudDraft(index: number): ChannelDraft {
  const draft = emptyDraft(index);
  draft.key = `ec${index}`;
  draft.label = ECLOUD_PRESET.label;
  draft.baseUrl = ECLOUD_PRESET.baseUrl;
  // 必须显式写 ecloud：同一个网关的文本/图像模型走 /v1（OpenAI 兼容），
  // 按域名判定会把它当 openai，把视频请求发到 /videos/generations 上。
  draft.dialect = 'ecloud';
  draft.models = new Map(
    ECLOUD_PRESET.models.map((model) => [model.id, { kind: model.kind, label: model.label ?? '' }]),
  );
  draft.probed = ECLOUD_PRESET.models.map((model) => model.id);
  draft.probedNote =
    '预设的是移动云 MoMA 的 Seedance 2.0 / 2.5（AICC-Doubao-Seedance，网关 zhenze-huhehaote.cmecloud.cn）：'
    + '路径 /api/v3/contents/generations/tasks，请求体 content[] + role（首帧 first_frame / 尾帧 last_frame / 参考图 reference_image），'
    + '时长 4–15s（2.5 到 30s）、档位 480p/720p/1080p、宽高比 16:9 / 4:3 / 1:1 / 3:4 / 9:16 / 21:9 / adaptive。'
    + '参考图可以内联 base64（本机素材直接喂，不用图床）；视频/音频参考只收公网直链，画布没开那一档。'
    + '填上 API Key、点「保存通道」即可在画布视频节点里选到它们。'
    + 'API Key 在 MoMA 控制台「API KEY 管理」里创建（创建后约 1 分钟才可调用）；'
    + '没订购 2.5 时创建任务会回 403，把那条模型从通道里去掉或换 2.0 即可。';
  return draft;
}

// ------------------------------------------------------------------ 面板

export function mountCloudChannelPanel(host: HTMLElement): () => void {
  const panel = el('section', 'space-y-4');
  panel.setAttribute(PANEL_ATTRIBUTE, 'true');
  host.prepend(panel);

  let drafts: ChannelDraft[] = [];
  let newCount = 0;
  let disposed = false;
  const globalStatus = el('p', 'text-sm text-[var(--af-text-secondary)]');
  globalStatus.setAttribute('role', 'status');
  const list = el('div', 'space-y-4');

  const setStatus = (message: string, tone: 'info' | 'error' = 'info') => {
    globalStatus.textContent = message;
    globalStatus.className =
      tone === 'error' ? 'text-sm text-[var(--af-warning)]' : 'text-sm text-[var(--af-text-secondary)]';
  };

  /** 保存后：重画列表 + 把注册表灌进全局（不刷新页面也能在模型下拉里看到新模型）。 */
  const applyPayload = (payload: ChannelsPayload, message?: string) => {
    if (disposed) return;
    drafts = (payload.channels ?? []).map((channel, index) => draftOf(channel, index));
    render();
    if (message) setStatus(message);
  };

  const refreshRegistry = async (payload?: ChannelsPayload) => {
    if (payload?.channels) {
      installChannelModelRegistry(payload.channels as unknown as ChannelLike[]);
      window.dispatchEvent(new CustomEvent('fisherai:model-sources-changed'));
      return;
    }
    const result = await refreshChannelModelRegistry();
    if (result) window.dispatchEvent(new CustomEvent('fisherai:model-sources-changed'));
  };

  const snapshot = () => channelModelRegistrySnapshot();

  // ---------------------------------------------------------------- 渲染

  const renderList = () => {
    list.replaceChildren(
      ...(drafts.length
        ? drafts.map((draft) => renderCard(draft))
        : [
            el(
              'p',
              `${CARD} px-5 py-4 text-sm text-[var(--af-text-muted)]`,
              '还没有通道。点上面的「+ 添加通道」。',
            ),
          ]),
    );
  };

  /** 重画整块面板（先 header、再各通道卡片、最后状态行）。 */
  const render = () => {
    if (disposed) return;
    panel.replaceChildren(renderHeader(), list, globalStatus);
    renderList();
  };

  const renderHeader = () => {
    const header = el('div', `${CARD} px-6 py-5 space-y-3`);
    const title = el('div', 'flex items-center gap-3');
    title.append(el('h3', 'text-xl font-bold text-[var(--af-text)]', 'OpenAI 通道'));
    const registry = snapshot();
    const badge = el(
      'span',
      'text-xs px-2 py-0.5 rounded-full font-bold bg-[var(--af-info-bg)] text-[var(--af-info)]',
      `${drafts.length} 条通道 · ${registry.names} 个模型可选`,
    );
    title.append(badge);
    header.append(title);
    header.append(
      el(
        'p',
        MUTED,
        '把你自己买的 OpenAI 兼容端点（中转站、魔搭 API-Inference、自建网关…）加成通道，'
          + '点「读取模型列表」勾选要用的模型 —— 勾中的模型会直接出现在画布节点与助手的模型下拉里，'
          + '画布上的名字默认是「通道名 · 端点模型 ID」（两个通道有同名模型时靠它分辨），'
          + '每条还能单独填「别名」换成好读的名字；发给端点的仍是纯模型 ID；密钥不出本机。',
      ),
    );
    header.append(
      el(
        'p',
        MUTED,
        '「请求方言」决定参考图落在哪个字段、路径与尺寸怎么写：OpenAI 兼容用 image、尺寸给 1024x576；'
          + '魔搭只认 image_url（数组）；FisherAI 走 /image/generations，宽高比给 size、档位给 resolution，'
          + '参考图要先换成公网直链；阿里云百炼走 /api/v1/services/aigc/image-generation/generation，'
          + '参数在 input.messages + parameters，任务号在 output.task_id；'
          + 'Midjourney 走 /midjourney/generations，参考图放在 image_urls，任务号在 data[0].task_id；'
          + 'ZZAI 真真AI 走 /v1/video/generations（seconds 是字符串、档位与宽高比在 metadata，'
          + 'ComfyUI 各工作流的档位/时长区间不同）。'
          + '填错**不会报错** —— 魔搭会把参考图整张丢掉、FisherAI 会把路径错报成 404，'
          + '看到的都像「编辑没生效」。选「自动」就按 Base URL 的域名判定'
          + '（Midjourney 和 FisherAI 同域名、猜不出来，必须显式选）。',
      ),
    );
    const actions = el('div', 'flex flex-wrap items-center gap-3');
    const add = button('+ 添加通道', BUTTON_PRIMARY);
    add.addEventListener('click', () => {
      drafts = [...drafts, emptyDraft(newCount++)];
      render();
      setStatus('填好 Base URL（和 API Key）后点「读取模型列表」，勾选模型再保存。');
    });
    actions.append(add);
    const preset = button('+ 魔搭 API-Inference');
    preset.setAttribute('data-fisherai-channel-preset', 'modelscope');
    preset.addEventListener('click', () => {
      drafts = [...drafts, modelscopeDraft(newCount++)];
      render();
      setStatus(
        '已按魔搭 API-Inference 预设填好地址与两个图像模型（Qwen/Qwen-Image-2.1-Turbo、'
          + 'Qwen/Qwen-Image-Edit）—— 填上 API Key、点「保存通道」即可在画布上用。',
      );
    });
    actions.append(preset);
    const fisherPreset = button('+ FisherAI（work-fisher）');
    fisherPreset.setAttribute('data-fisherai-channel-preset', 'workfisher');
    fisherPreset.addEventListener('click', () => {
      drafts = [...drafts, workfisherDraft(newCount++)];
      render();
      setStatus(
        '已按 FisherAI 预设填好地址（api.work-fisher.com/v1）与图像模型'
          + '（workfisher-image-g-v2.5-lowprice）—— 填上 API Key、点「保存通道」即可在画布上用。',
      );
    });
    actions.append(fisherPreset);
    const dashscopePreset = button('+ 阿里云百炼（DashScope）');
    dashscopePreset.setAttribute('data-fisherai-channel-preset', 'dashscope');
    dashscopePreset.addEventListener('click', () => {
      drafts = [...drafts, dashscopeDraft(newCount++)];
      render();
      setStatus(
        '已按阿里云百炼预设填好地址（qianwenaiapi 镜像）与图像模型'
          + '（kling-v3-omni / kling-v4 / vidu-i2.5-fos_reference2image）'
          + '—— 填上 API Key、点「保存通道」即可在画布上用。',
      );
    });
    actions.append(dashscopePreset);
    const midjourneyPreset = button('+ FisherAI Midjourney');
    midjourneyPreset.setAttribute('data-fisherai-channel-preset', 'midjourney');
    midjourneyPreset.addEventListener('click', () => {
      drafts = [...drafts, midjourneyDraft(newCount++)];
      render();
      setStatus(
        '已按 FisherAI Midjourney 预设填好地址（api.work-fisher.com/v1）与模型'
          + '（midjourney-imagine）—— 填上 API Key、点「保存通道」即可在画布上用。',
      );
    });
    actions.append(midjourneyPreset);
    const zhenzhenPreset = button('+ ZZAI 真真AI（MiniMax H3）');
    zhenzhenPreset.setAttribute('data-fisherai-channel-preset', 'zhenzhen');
    zhenzhenPreset.addEventListener('click', () => {
      drafts = [...drafts, zhenzhenDraft(newCount++)];
      render();
      setStatus(
        '已按 ZZAI 真真AI 预设填好地址（api.seedance.nz/v1）与模型'
          + '（6 条 MiniMax H3 ComfyUI 工作流、GPT Image 2.5/2.6、Nano Banana 2/3/Pro、语音 2.8）'
          + '—— 填上 API 令牌、点「保存通道」即可在画布上用。',
      );
    });
    actions.append(zhenzhenPreset);
    const zzaiMjPreset = button('+ ZZAI Midjourney');
    zzaiMjPreset.setAttribute('data-fisherai-channel-preset', 'zzai-midjourney');
    zzaiMjPreset.addEventListener('click', () => {
      drafts = [...drafts, zzaiMidjourneyDraft(newCount++)];
      render();
      setStatus(
        '已按 ZZAI Midjourney 预设填好地址（api.seedance.nz/v1，方言显式设为 Midjourney）'
          + '与 12 条能出图的 MJ 动作（Imagine / Blend / Edits / Upscale / Variation×2 / '
          + 'Reroll / Zoom / Pan / Remix×2）—— 填上同一把 ZZAI 令牌、点「保存通道」即可在画布上用。',
      );
    });
    actions.append(zzaiMjPreset);
    const ecloudPreset = button('+ 移动云 MoMA');
    ecloudPreset.setAttribute('data-fisherai-channel-preset', 'ecloud');
    ecloudPreset.addEventListener('click', () => {
      drafts = [...drafts, ecloudDraft(newCount++)];
      render();
      setStatus(
        '已按移动云 MoMA 预设填好网关（zhenze-huhehaote.cmecloud.cn/api/v3，方言显式设为移动云 MoMA）'
          + '与 Seedance 2.0 / 2.5 —— 填上 MoMA 控制台的 API Key、点「保存通道」即可在画布视频节点里用。',
      );
    });
    actions.append(ecloudPreset);
    const reload = button('重新读取');
    reload.addEventListener('click', () => {
      void (async () => {
        try {
          applyPayload(await loadChannels(), '已重新读取。');
        } catch (error) {
          setStatus(error instanceof Error ? error.message : '读取失败。', 'error');
        }
      })();
    });
    actions.append(reload);
    header.append(actions);
    header.append(
      el(
        'p',
        MUTED,
        '提示：这里是**唯一**配云端端点的地方 —— 旧的「自配云端端点（OpenAI 兼容）」单端点卡片'
          + '已在 v1.13 移除，环境变量 AIFISHER_CLOUD_BASE_URL 也不再被读取。',
      ),
    );
    return header;
  };

  const cardStatus = (draft: ChannelDraft) => {
    if (!draft.dirty) return '';
    return '有未保存的修改';
  };

  const renderModels = (draft: ChannelDraft, rerender: () => void, markDirty: () => void) => {
    const box = el('div', 'space-y-2');
    const ids = new Set<string>(draft.models.keys());
    for (const id of draft.probed) ids.add(id);
    const all = [...ids].sort((a, b) => a.localeCompare(b));
    const filter = draft.filter.trim().toLowerCase();
    const visible = filter ? all.filter((id) => id.toLowerCase().includes(filter)) : all;

    const toolbar = el('div', 'flex flex-wrap items-center gap-2');
    const filterInput = el('input', `${INPUT} max-w-xs`, '') as HTMLInputElement;
    filterInput.placeholder = `筛选模型（共 ${all.length} 个）`;
    filterInput.value = draft.filter;
    filterInput.setAttribute('data-fisherai-channel-filter', '');
    filterInput.addEventListener('input', () => {
      draft.filter = filterInput.value;
      const fresh = renderModels(draft, rerender, markDirty);
      box.replaceWith(fresh);
    });
    toolbar.append(filterInput);
    // 注意：这里**不能**用 INPUT（它带 w-full，会占满一行并把后面的按钮顶到下一行）
    const allKind = el('select', `${INPUT_BASE} w-40 shrink-0`) as HTMLSelectElement;
    allKind.setAttribute('data-fisherai-channel-mark-kind', '');
    for (const kind of KIND_ORDER) allKind.append(optionElement(KIND_LABELS[kind], kind));
    const markAll = button('把下面列出的都标为');
    markAll.addEventListener('click', () => {
      for (const id of visible) {
        draft.models.set(id, {
          kind: allKind.value as ChannelKind,
          label: draft.models.get(id)?.label ?? '',
        });
      }
      draft.dirty = true;
      rerender();
    });
    const checkAll = button('全选');
    checkAll.addEventListener('click', () => {
      for (const id of visible) {
        draft.models.set(id, {
          kind: draft.models.get(id)?.kind ?? guessKind(id),
          label: draft.models.get(id)?.label ?? '',
        });
      }
      draft.dirty = true;
      rerender();
    });
    const uncheckAll = button('全不选');
    uncheckAll.addEventListener('click', () => {
      for (const id of visible) draft.models.delete(id);
      draft.dirty = true;
      rerender();
    });
    toolbar.append(allKind, markAll, checkAll, uncheckAll);
    box.append(toolbar);

    const rows = el('div', 'max-h-72 overflow-y-auto rounded-lg border border-[var(--af-border)]');
    if (!visible.length) {
      rows.append(
        el(
          'p',
          'px-3 py-4 text-xs text-[var(--af-text-muted)]',
          all.length
            ? '没有匹配的模型。'
            : '还没有模型：点上面的「读取模型列表」从端点取，或在下面手填模型 ID。',
        ),
      );
    }
    for (const id of visible.slice(0, 400)) {
      const current = draft.models.get(id);
      const checked = Boolean(current);
      /**
       * 行结构：勾选框 · 模型 ID · 类型 · 别名。
       *
       * 三个都必须 `shrink-0` + 明确宽度（除了 ID 那个 flex-1），否则长模型 ID
       * 会把这些控件压扁；反过来 ID 用 `min-w-0 flex-1 truncate` 才不会被挤成 0 宽。
       * 行**不再是 `<label>`**：里面的 select/input 一旦被 label 包住，点它们会有
       * 「连带勾选/取消勾选」的行为（改名时很致命），所以改成 div + 点名字切换勾选。
       */
      const row = el('div', 'flex items-center gap-3 px-3 py-1.5 hover:bg-[var(--af-hover)]');
      row.setAttribute('data-fisherai-channel-model-row', id);
      const box_ = el('input', 'shrink-0') as HTMLInputElement;
      box_.type = 'checkbox';
      box_.checked = checked;
      box_.setAttribute('data-fisherai-channel-model-check', id);
      box_.setAttribute('aria-label', `选择模型 ${id}`);
      const toggle = () => {
        if (draft.models.has(id)) draft.models.delete(id);
        else draft.models.set(id, { kind: guessKind(id), label: '' });
        draft.dirty = true;
        rerender();
      };
      box_.addEventListener('change', toggle);
      // 名字这一列是「看不见模型名称」那个 bug 的窗口：必须能撑开、能截断、悬停可看全
      const name = el(
        'span',
        'min-w-0 flex-1 cursor-pointer truncate text-sm text-[var(--af-text)]',
        id,
      );
      name.setAttribute('data-fisherai-channel-model-id', id);
      name.title = id;
      name.addEventListener('click', toggle);

      const kindSelect = el('select', `${INPUT_BASE} w-24 shrink-0`) as HTMLSelectElement;
      kindSelect.setAttribute('data-fisherai-channel-model-kind', id);
      for (const kind of KIND_ORDER) kindSelect.append(optionElement(KIND_LABELS[kind], kind));
      kindSelect.value = current?.kind ?? guessKind(id);
      kindSelect.disabled = !checked;
      kindSelect.addEventListener('change', () => {
        const entry = draft.models.get(id);
        if (!entry) return;
        entry.kind = kindSelect.value as ChannelKind;
        markDirty();
      });

      const labelInput = el('input', `${INPUT_BASE} w-40 shrink-0`, '') as HTMLInputElement;
      labelInput.setAttribute('data-fisherai-channel-model-label', id);
      labelInput.placeholder = '别名（可选）';
      labelInput.maxLength = MAX_MODEL_LABEL_LENGTH;
      labelInput.value = current?.label ?? '';
      labelInput.disabled = !checked;
      labelInput.title = `自定义显示名：画布上就显示这个名字（留空 = ${draft.label || '通道名'} · ${id}）`;
      // 这里**只改草稿不重画**：一重画输入框就失焦，边打字边丢字。
      labelInput.addEventListener('input', () => {
        const entry = draft.models.get(id);
        if (!entry) return;
        entry.label = labelInput.value;
        markDirty();
      });

      row.append(box_, name, kindSelect, labelInput);
      rows.append(row);
    }
    if (visible.length > 400) {
      rows.append(el('p', 'px-3 py-2 text-xs text-[var(--af-text-muted)]', `只显示前 400 个（共 ${visible.length} 个），用筛选缩小范围。`));
    }
    box.append(rows);
    box.append(
      el(
        'p',
        MUTED,
        '勾中的模型会进画布模型下拉：默认名字是「通道名 · 端点模型 ID」（两个通道有同名模型时靠它分辨），'
          + '在行尾「别名」里填一个短名字就改用别名 —— 别名就是画布节点上存的那串名字，'
          + '所以别让两条通道的别名撞车。发给端点的永远是纯模型 ID。',
      ),
    );

    const manual = el('div', 'flex items-center gap-2');
    const manualInput = el('input', `${INPUT} max-w-sm`) as HTMLInputElement;
    manualInput.placeholder = '手填模型 ID（例如 Qwen/Qwen-Image）';
    manualInput.setAttribute('data-fisherai-channel-manual-id', '');
    const manualAdd = button('添加');
    manualAdd.addEventListener('click', () => {
      const id = manualInput.value.trim();
      if (!id) return;
      const existing = draft.models.get(id);
      draft.models.set(id, { kind: existing?.kind ?? guessKind(id), label: existing?.label ?? '' });
      if (!draft.probed.includes(id)) draft.probed = [...draft.probed, id];
      draft.dirty = true;
      rerender();
    });
    manual.append(manualInput, manualAdd);
    box.append(manual);
    if (draft.probedNote) box.append(el('p', MUTED, draft.probedNote));
    return box;
  };

  const renderCard = (draft: ChannelDraft) => {
    const card = el('section', `${CARD} px-5 py-4 space-y-3`);
    card.setAttribute('data-fisherai-cloud-channel', draft.id || draft.key);
    const rerenderCard = () => {
      const fresh = renderCard(draft);
      card.replaceWith(fresh);
    };

    const head = el('div', 'flex flex-wrap items-center gap-3');
    const labelInput = el('input', `${INPUT} max-w-xs`) as HTMLInputElement;
    labelInput.value = draft.label;
    labelInput.placeholder = '通道名称（例如 魔搭 / 我的中转）—— 会出现在画布模型名前，起短一点更好读';
    labelInput.addEventListener('input', () => {
      draft.label = labelInput.value;
      draft.dirty = true;
    });
    const state = el(
      'span',
      `text-xs px-2 py-0.5 rounded-full font-bold ${
        draft.apiKeySet
          ? 'bg-[var(--af-success-bg)] text-[var(--af-success)]'
          : 'bg-[var(--af-surface-raised)] text-[var(--af-text-muted)]'
      }`,
      draft.apiKeySet ? '密钥已保存' : '未配置密钥',
    );
    const openToggle = button(draft.modelsOpen ? '收起模型' : `模型（${draft.models.size}）`);
    openToggle.setAttribute('data-fisherai-channel-models-toggle', '');
    openToggle.addEventListener('click', () => {
      draft.modelsOpen = !draft.modelsOpen;
      rerenderCard();
    });
    const remove = button('删除');
    remove.addEventListener('click', () => {
      if (!draft.id) {
        drafts = drafts.filter((item) => item.key !== draft.key);
        render();
        return;
      }
      if (!window.confirm(`删除通道「${draft.label || draft.id}」？画布上用到它模型的节点会失效。`)) return;
      void (async () => {
        try {
          const payload = await callApi({ action: 'delete', id: draft.id });
          applyPayload(payload, `已删除通道「${draft.label || draft.id}」。`);
          await refreshRegistry(payload);
        } catch (error) {
          setStatus(error instanceof Error ? error.message : '删除失败。', 'error');
        }
      })();
    });
    head.append(labelInput, state, openToggle, remove);
    card.append(head);

    const status = el('p', MUTED, cardStatus(draft));
    status.setAttribute('role', 'status');

    /** 就地改草稿（打字时不重画，免得输入框失焦）时把「有未保存的修改」刷出来。 */
    const markDirty = () => {
      draft.dirty = true;
      status.textContent = cardStatus(draft);
    };

    const baseRow = el('div', 'grid gap-3 md:grid-cols-3');
    const baseField = el('label', 'space-y-1');
    baseField.append(el('span', LABEL, 'Base URL'));
    const baseInput = el('input', INPUT) as HTMLInputElement;
    baseInput.value = draft.baseUrl;
    baseInput.placeholder =
      draft.dialect === 'dashscope'
        ? 'https://{业务空间ID}.cn-beijing.maas.aliyuncs.com'
        : 'https://api-inference.modelscope.cn/v1';
    baseInput.addEventListener('input', () => {
      draft.baseUrl = baseInput.value;
      draft.dirty = true;
      status.textContent = cardStatus(draft);
      // 「自动」时把判定结果跟着地址实时刷出来（host 那边同一套规则）
      dialectHint.textContent = dialectHintText(draft);
    });
    baseField.append(baseInput, el('span', MUTED, 'OpenAI 兼容端点的根地址（含 /v1）；不带结尾斜杠。'));
    const keyField = el('label', 'space-y-1');
    keyField.append(el('span', LABEL, 'API Key'));
    const keyInput = el('input', INPUT) as HTMLInputElement;
    keyInput.type = 'password';
    keyInput.autocomplete = 'off';
    keyInput.placeholder = draft.apiKeySet ? '•••••••• · 已保存（留空即保持不变）' : '未配置';
    keyInput.addEventListener('input', () => {
      draft.apiKey = keyInput.value;
      draft.dirty = true;
      status.textContent = cardStatus(draft);
    });
    keyField.append(keyInput, el('span', MUTED, '密钥只存在本机 host（cloud-channels.json），界面永不回显。'));

    /**
     * 请求方言：**参考图放哪个字段**。配错不会报错，只会静默丢掉参考图
     * （2026-10-17 实测魔搭：`image` 时「图片编辑」变成「重新画一张」），所以这一项必须能看见、能改。
     */
    const dialectField = el('label', 'space-y-1');
    dialectField.append(el('span', LABEL, '请求方言'));
    const dialectSelect = el('select', INPUT) as HTMLSelectElement;
    dialectSelect.setAttribute('data-fisherai-channel-dialect', draft.id || draft.key);
    dialectSelect.append(optionElement('自动（按地址判定）', ''));
    for (const dialect of [
      'openai',
      'modelscope',
      'workfisher',
      'dashscope',
      'midjourney',
      'zhenzhen',
      'ecloud',
    ] as const) {
      dialectSelect.append(optionElement(DIALECT_LABELS[dialect], dialect));
    }
    dialectSelect.value = draft.dialect;
    const dialectHint = el('span', MUTED, dialectHintText(draft));
    dialectSelect.addEventListener('change', () => {
      draft.dialect = dialectSelect.value as ChannelDialect | '';
      draft.dirty = true;
      status.textContent = cardStatus(draft);
      dialectHint.textContent = dialectHintText(draft);
    });
    dialectField.append(dialectSelect, dialectHint);

    baseRow.append(baseField, keyField, dialectField);
    card.append(baseRow);

    const advanced = el('details', 'space-y-2');
    advanced.append(el('summary', 'text-xs text-[var(--af-text-secondary)]', '高级：按类型的路径与超时'));
    const pathRow = el('div', 'grid gap-2 md:grid-cols-4 pt-2');
    for (const kind of KIND_ORDER) {
      const field = el('label', 'space-y-1');
      field.append(el('span', MUTED, `${KIND_LABELS[kind]}路径`));
      const input = el('input', INPUT) as HTMLInputElement;
      input.value = draft.paths[kind] ?? '';
      input.placeholder = `/…（默认 ${defaultPathFor(
        draft.dialect === '' ? guessDialect(draft.baseUrl) : draft.dialect,
        kind,
      )}）`;
      input.addEventListener('input', () => {
        const value = input.value.trim();
        if (value) draft.paths[kind] = value;
        else delete draft.paths[kind];
        draft.dirty = true;
      });
      field.append(input);
      pathRow.append(field);
    }
    const timeoutField = el('label', 'space-y-1');
    timeoutField.append(el('span', MUTED, '超时（毫秒）'));
    const timeoutInput = el('input', INPUT) as HTMLInputElement;
    timeoutInput.value = String(draft.timeoutMs);
    timeoutInput.addEventListener('input', () => {
      const value = Number(timeoutInput.value);
      if (Number.isFinite(value) && value >= 5000) draft.timeoutMs = Math.trunc(value);
      draft.dirty = true;
    });
    timeoutField.append(timeoutInput);
    advanced.append(pathRow, timeoutField);
    card.append(advanced);

    if (draft.modelsOpen) card.append(renderModels(draft, rerenderCard, markDirty));

    const footer = el('div', 'flex flex-wrap items-center gap-3');
    const probe = button('读取模型列表');
    probe.addEventListener('click', () => {
      void (async () => {
        probe.disabled = true;
        status.textContent = '正在读取端点模型列表…';
        try {
          const result = (await callApi({
            action: 'probe',
            ...(draft.id ? { id: draft.id } : {}),
            baseUrl: draft.baseUrl,
            ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
          })) as ChannelsPayload & { models?: string[]; total?: number | null; notes?: string[]; endpoint?: string };
          const models = Array.isArray(result.models) ? result.models : [];
          draft.probed = models;
          draft.modelsOpen = true;
          draft.probedNote = `来自 ${result.endpoint ?? draft.baseUrl}/models：${models.length} 个模型${
            Array.isArray(result.notes) && result.notes.length ? ` · ${result.notes.join(' ')}` : ''
          }`;
          status.textContent = models.length
            ? `读到 ${models.length} 个模型，勾选要用的（类型可逐条改），然后保存。`
            : '这个端点没有回报任何模型，请用下面的「手填模型 ID」。';
          rerenderCard();
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : '读取失败。';
        } finally {
          probe.disabled = false;
        }
      })();
    });
    const save = button('保存通道', BUTTON_PRIMARY);
    save.addEventListener('click', () => {
      void (async () => {
        save.disabled = true;
        status.textContent = '保存中…';
        try {
          const payload = await callApi({
            action: 'save',
            channel: {
              ...(draft.id ? { id: draft.id } : {}),
              label: draft.label || draft.baseUrl,
              baseUrl: draft.baseUrl,
              ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
              paths: draft.paths,
              // 空串 = 自动（host 的 sanitizeChannel 会把它当缺省，按地址判定）
              dialect: draft.dialect,
              timeoutMs: draft.timeoutMs,
              models: [...draft.models].map(([id, model]) => ({
                id,
                kind: model.kind,
                ...(model.label.trim() ? { label: model.label.trim() } : {}),
              })),
            },
          });
          applyPayload(payload, `已保存「${draft.label || draft.baseUrl}」的通道与模型。`);
          await refreshRegistry(payload);
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : '保存失败。';
          save.disabled = false;
        }
      })();
    });
    footer.append(save, probe, status);
    card.append(footer);
    return card;
  };

  // 首次加载
  void (async () => {
    try {
      const payload = await loadChannels();
      drafts = (payload.channels ?? []).map((channel, index) => draftOf(channel, index));
      render();
      await refreshRegistry(payload);
      const registry = snapshot();
      setStatus(
        drafts.length
          ? `${drafts.length} 条通道已读取；当前 ${registry.names} 个通道模型可选（画布模型下拉里能看到）。`
          : '通道与密钥都存在本机画布数据目录的 cloud-channels.json 里，不会上传到任何地方。',
      );
    } catch (error) {
      render();
      setStatus(error instanceof Error ? error.message : '读取通道失败。', 'error');
    }
  })();

  return () => {
    disposed = true;
    panel.remove();
  };
}

interface PanelHolder {
  __FISHERAI_MOUNT_CLOUD_CHANNELS__?: (host: HTMLElement) => void;
}

/**
 * 注册「设置页挂载点」的全局（vendor 补丁 3.8h 会在挂完闭源服务页之后调它）。
 * 返回撤销函数（画布卸载时摘掉全局）。
 */
export function registerCloudChannelPanel(): () => void {
  const holder = globalThis as unknown as PanelHolder;
  holder.__FISHERAI_MOUNT_CLOUD_CHANNELS__ = (host: HTMLElement) => {
    try {
      mountCloudChannelPanel(host);
    } catch (error) {
      // 面板挂不上不该拦住设置页（vendor 那一行调用点没有 try）
      console.error('[aifisher-canvas] 挂载「OpenAI 通道」面板失败', error);
    }
  };
  return () => {
    if (holder.__FISHERAI_MOUNT_CLOUD_CHANNELS__) delete holder.__FISHERAI_MOUNT_CLOUD_CHANNELS__;
  };
}
