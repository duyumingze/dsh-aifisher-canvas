/**
 * 自配 OpenAI 通道的模型 → 画布能用的「模型条目」（运行时注册表）。
 *
 * 为什么需要它：画布的四个 composer 都从**静态目录**
 * `vendor/aifisher/src/config/modelConfig.ts` 里取模型（档位、宽高比、模式、高级参数都在条目上），
 * 而用户自己端点上的模型 ID（`Qwen/Qwen-Image`、`Wan2.2-T2V-A14B`…）当然不在那份目录里。
 *
 * 做法：**往那四个数组（IMAGE_MODELS / VIDEO_MODELS / AUDIO_MODELS / TEXT_MODELS）原地追加**
 * 合成的条目，保存时再把上一轮追加的摘掉。这样做的好处是一次改动四处生效，且**数组身份不变**：
 *   - `vendor/.../app/canvasComponents.ts` 里 `models: IMAGE_MODELS` 引的就是同一个数组 → 四个下拉都有了；
 *   - `src/client/canvas/stage.tsx` 模块级的 `models` / `catalog`（喂 useCanvasGeneration 与连线校验）
 *     也是同一个数组 → 请求构造能拿到 advancedParams（否则视频时长会恒为 4）；
 *   - 装在**最前面** → `runtime.imageModels[0]` 就是用户自己通道勾的第一个模型，于是新建节点
 *     的默认模型跟着通道走。v1.30 及以前是追加在末尾（当时默认模型被 vendor 硬编码成
 *     `GPT Image 2 · API`，追加在末尾等于「不影响默认值」；那条路本插件没有后端，新节点点生成
 *     只会 501，所以 v1.31 两头一起改：「不覆盖显式模型」的 vendor 补丁 3.8i + 这里的排在最前）。
 *
 * 唯一改不动的是画布下拉的**常用模型白名单**（`canvasModelCatalogPolicy.ts` 里那个模块级 Set，
 * 在模块求值时就固化了），所以那处走 vendor 补丁（scripts/vendor-aifisher.mjs 3.8g 段）读本模块装的
 * 全局 `__FISHERAI_CHANNEL_MODEL_NAMES__`。
 *
 * 条目形状是照 vendor 各处的硬要求写的（有 subagent 取证报告）：
 *   - image 必须有 `imageModes`、video 必须有 `videoModes`，否则「生成」按钮是禁用的；
 *   - 文本条目的 cost 只能是数字（对象会显示「¥NaN」），这里改用 priceTextByMode 显示「动态」；
 *   - 音频条目不写 cost 会被硬编码成 0.2（假的 ¥0.20），所以显式给 0；
 *   - `provider` 里**不能**出现 doubao/ark 字眼 —— host 靠这两个特征判定「方舟直连」，
 *     这里用 OpenAICompatibleProvider（图标也正好落回 OpenAI 那枚）。
 */
import {
  AUDIO_MODELS,
  IMAGE_MODELS,
  TEXT_MODELS,
  VIDEO_MODELS,
} from '../../../vendor/aifisher/src/config/modelConfig';

/** 通道模型的四种媒体类型（与画布四个 composer 一一对应）。 */
export type CloudChannelKind = 'image' | 'video' | 'audio' | 'text';
export type ChannelKind = CloudChannelKind;

export interface ChannelModelLike {
  id: string;
  kind: ChannelKind;
  label?: string;
  /**
   * host 随 `/cloud-channels` 下发的视频参数表（目前只有 ZZAI 的 ComfyUI 系列带）：
   * 档位 / 宽高比 / 时长区间按**模型真收的**出下拉，别让人选到必然 400 的组合。
   */
  videoProfile?: ChannelVideoProfileLike;
  /**
   * Midjourney 的动作参数表（host 随 `/cloud-channels` 下发，见 cloudChannels.midjourneyActionSpec）：
   * 这条模型是 Imagine 还是 upscale / variation / zoom / pan / remix，要不要任务号/序号/方向，
   * 收不收提示词 —— 都由它决定界面出哪些控件，避免界面自己再抄一份 16 行的表。
   */
  mjProfile?: ChannelMjProfileLike;
  /**
   * 图像参数表（目前只有 ZZAI 的 Seedream 图层拆分系列带）：
   * `layerDecomposition` = 这个模型只做图层拆分（只吃一张图、档位是 auto/1k/1.5k/2k、
   * 一次产出底图 + N 个图层并按时输出张数计费）。
   */
  imageProfile?: ChannelImageProfileLike;
  /**
   * 音频参数表（目前只有 ZZAI 的 MiniMax Speech 2.8 带）：音色下拉 + 台词长度区间。
   * 没有它时音频节点只能给一条「生成音频 / 背景音乐」的通用壳，而语音合成
   * **不传 metadata.voice_id 会跑完才 FAILURE**（不是 400），界面上看不出来。
   */
  audioProfile?: ChannelAudioProfileLike;
  /**
   * 音乐参数表（目前只有 FisherAI 的 Suno `suno-generation` 带）：
   * 版本词表（v6 / v6-wild / v6-mini）+「一次任务固定出 2 首」。
   * 有它就按**音乐条目**出界面（模式 = 音乐生成 / 自定义歌词 / 纯伴奏），
   * 而不是语音合成那条「台词 + 音色」的壳。
   */
  musicProfile?: ChannelMusicProfileLike;
}

/** 与 host 的 `ChannelMusicProfile` 同形（只取界面用得到的那几个字段）。 */
export interface ChannelMusicProfileLike {
  versions?: readonly { label: string; value: string }[];
  defaultVersion?: string;
  tracksPerJob?: number;
  fixedCount?: boolean;
  maxPromptChars?: number;
  maxLyricsChars?: number;
  outputNote?: string;
}

/** 与 host 的 `ChannelAudioProfile` 同形（只取界面用得到的那几个字段）。 */
export interface ChannelAudioProfileLike {
  minPromptChars?: number;
  maxPromptChars?: number;
  voices?: readonly { label: string; value: string }[];
  defaultVoice?: string;
  fixedCount?: boolean;
  outputNote?: string;
}

/** 与 host 的 `MidjourneyActionSpec` 同形（只取界面用得到的那几个字段）。 */
export interface ChannelMjProfileLike {
  /** 端点模型 id（= SKU 名，如 `midjourney-upscale`）。 */
  id?: string;
  /** 路径尾段；空串 = imagine。 */
  action?: string;
  label?: string;
  /** 提示词：必填 / 可选 / 不收。 */
  prompt?: 'required' | 'optional' | 'forbidden';
  /** 参考图张数区间。 */
  images?: [number, number];
  /** 需要上一格 MJ 任务的 task_id。 */
  taskId?: boolean;
  /** 需要四宫格序号（1–4）。 */
  index?: boolean;
  /** 需要方向（pan 专用）。 */
  direction?: boolean;
  /** 支持缩放倍数（zoom 专用）。 */
  zoomRatio?: boolean;
  note?: string;
  canvas?: boolean;
  unsupported?: string;
}

/** 与 host 的 `ChannelImageProfile` 同形（只取界面用得到的那几个字段）。 */
export interface ChannelImageProfileLike {
  layerDecomposition?: boolean;
  /**
   * true = 这个模型只做图片超分（画布上带「4K 图片超分」特殊功能 + 只吃 1 张源图）。
   * VOSR2 4K 图片超分：固定 1 张、不读提示词 / 档位 / 宽高比。
   */
  upscaler?: boolean;
  resolutions?: string[];
  outputNote?: string;
  /** 画质词表（GPT Image 2.6 系：auto/low/medium/high/xhigh/max）→ 节点上的「画质」下拉。 */
  qualities?: string[];
  defaultQuality?: string;
  /** 规划强度词表（GPT Image 2.6 Flare/Sunburst：low/medium/high）→「规划强度」下拉。 */
  complexities?: string[];
  defaultComplexity?: string;
  /** 输出格式词表（png/jpeg/webp）→ 节点上的「输出格式」下拉。 */
  outputFormats?: string[];
  /** 背景透明性词表（Vidu i2.5：auto/opaque/transparent）→「背景」下拉。 */
  backgrounds?: string[];
  defaultBackground?: string;
  /** true = 端点 n 固定 1：不给「生成数量」，免得以为能一次出多张。 */
  fixedCount?: boolean;
  /** 这个模型真收的参考图张数上限（Nano Banana 全系 14；缺省按 fixedCount 16 / 其它 14）。 */
  maxImages?: number;
  /** 这个模型真收的宽高比词表：有就直接用，压过方言默认（qwen-image 异步接口收八档）。 */
  aspectRatios?: string[];
  /** 「生成数量」上限（端点 n 最大值；qwen-image 异步接口是 6）。缺省沿用方言默认。 */
  maxCount?: number;
  /** 自定义说明（模型名下的那句话）；不填用通用自配通道文案。 */
  description?: string;
  /** 画布下拉里的显示名（host 参数表自带；不填退回模型 label / 「通道名 · 模型 ID」）。 */
  label?: string;
  /** 每档参考价（¥/张）→ 模型条目上的价格提示。 */
  cost?: Record<string, number>;
  /** 价格随画质/参考图浮动时的说明（有它就不显示固定价表）。 */
  priceNote?: string;
  /**
   * host 额外下发的界面字段（可灵 v4 的 result_type / series_amount 等），
   * 形状与 vendor 的 advancedParams 一致；值随请求回到 /generate-image 的 body 顶层。
   */
  advancedParams?: ChannelImageAdvancedParamLike[];
}

/** 与 host 的 `ChannelImageAdvancedParam` 同形（只取界面用得到的那几个字段）。 */
export interface ChannelImageAdvancedParamLike {
  key: string;
  label: string;
  type: string;
  default?: unknown;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  placeholder?: string;
  options?: readonly { value: string | number | boolean; label: string }[];
}

/** 与 host 的 `ChannelVideoProfile` 同形（只取界面用得到的那几个字段）。 */
export interface ChannelVideoProfileLike {
  resolutions?: string[];
  aspectRatios?: string[];
  minSeconds?: number;
  maxSeconds?: number;
  /**
   * 时长只能取等间距几档时的步长（MiniMax H3 OW：5/10/15 → step 5）。
   * 有它就直接当滑杆的 step，用户拖不出 7 秒这种端点不认的档。
   */
  secondStep?: number;
  /** 超分模型的质量词表（Ultra/Max/High/Medium/Low）。 */
  qualities?: string[];
  defaultQuality?: string;
  /** true = 只收一段源视频（不要把节点当文生视频用）。 */
  upscaler?: boolean;
}

export interface ChannelLike {
  id: string;
  label: string;
  /**
   * host 判定的**实际生效**方言（`publicChannel()` 里的 `dialectDetected`）。
   * 只有 `workfisher`（FisherAI）那条链路会**把本机素材上传成公网直链**再提交，
   * 所以只有它给小视频节点挂「视频参考」模式（见 videoEntry 的第三个参数）。
   */
  dialectDetected?: string;
  models: ChannelModelLike[];
}

const PROVIDER = 'OpenAICompatibleProvider';
const SUPPORTED_IMAGE_FORMATS = ['jpeg', 'png', 'webp'];

function baseEntry(name: string, channelLabel: string) {
  return {
    name,
    description: `自配通道「${channelLabel}」提供的模型；请求形状与计费都以该端点为准。`,
    timeEstimate: '2min',
    provider: PROVIDER,
    source: 'dsh_cloud',
    selectable: true,
    maxConcurrent: 0,
    useProxy: false,
  } as Record<string, unknown>;
}

/**
 * Midjourney 节点上的高级参数（v1.112，随模型的动作语义变）。
 *
 * 只有 Imagine / Edits 需要「模型版本」（`--v`）；二次动作的版本跟着父任务走。
 * 任务号（`mj_task_id`）是**兜底**：优先用连线图 sidecar 里的 `mjTaskId`（host 读），
 * 这里填了就以它为准。序号（`mj_index`）不填时同样按连线图自己是第几张。
 */
function buildMidjourneyParams(mj?: ChannelMjProfileLike) {
  const params: Record<string, unknown>[] = [
    {
      key: 'generateCount',
      label: '保留结果数',
      type: 'slider',
      // 一个任务固定 4 张候选，默认 4 = 全留下（upscale 这类只回 1 张，多选也无害）。
      // 2026-12-12 用户原话：「设置 mj 默认保留 4 张图」——「保留结果数」只决定画布留几张，
      // 计费按任务与张数无关，所以默认值没理由不是 4（以前默认 1，新节点每开一个都得手动拖）。
      default: 4,
      min: 1,
      max: 4,
    },
  ];
  const versioned = !mj || mj.action === '' || mj.action === 'edits';
  if (versioned) {
    params.push({
      key: 'version',
      label: '模型版本',
      type: 'select',
      default: '8.1',
      options: [
        { label: 'V8.2', value: '8.2' },
        { label: 'V8.1', value: '8.1' },
        { label: 'V7', value: '7' },
        { label: 'V6.1', value: '6.1' },
        { label: 'V5.2', value: '5.2' },
        { label: 'V5.1', value: '5.1' },
      ],
    });
    /**
     * 风格/美化参数（2026-12-12 实测分级后做进字段）：
     * sref / sw / style raw / s 透传生效；seed 留位（本网关是否接受尚未实测）。
     * --no（接受不执行）、--oref/--cref（无增益/硬失败）按 backlog 结论不进字段。
     * 0 / 空 / false 都表示「不写这个参数」，host 侧判空后才拼 `--xx` 尾缀。
     */
    params.push({
      key: 'mj_sref',
      label: '风格码 sref',
      type: 'text',
      placeholder: '数字码，多码空格分隔，留空不用',
    });
    params.push({
      key: 'mj_sw',
      label: '风格权重 sw',
      type: 'slider',
      default: 0,
      min: 0,
      max: 1000,
      step: 10,
    });
    params.push({
      key: 'mj_style_raw',
      label: '贴近原始风格 raw',
      type: 'toggle',
      default: false,
    });
    params.push({
      key: 'mj_s',
      label: '美化强度 s',
      type: 'slider',
      default: 0,
      min: 0,
      max: 1000,
      step: 10,
    });
    params.push({
      key: 'mj_seed',
      label: '种子 seed（留空随机）',
      type: 'number',
      min: 0,
      max: 4294967295,
      step: 1,
    });
  }
  params.push({
    key: 'speed',
    label: '生成速度',
    type: 'select',
    default: 'fast',
    options: [
      { label: 'Relax（最便宜，排队久）', value: 'relax' },
      { label: 'Fast', value: 'fast' },
      { label: 'Turbo（最快，约 2 倍价）', value: 'turbo' },
    ],
  });
  if (mj?.taskId) {
    params.push({ key: 'mj_task_id', label: 'MJ 任务号（兜底）', type: 'text' });
    if (mj.index) {
      params.push({
        key: 'mj_index',
        label: '四宫格序号',
        type: 'select',
        default: '',
        options: [
          { label: '跟随连线图', value: '' },
          { label: '第 1 张（U1/V1）', value: '1' },
          { label: '第 2 张（U2/V2）', value: '2' },
          { label: '第 3 张（U3/V3）', value: '3' },
          { label: '第 4 张（U4/V4）', value: '4' },
        ],
      });
    }
  }
  if (mj?.direction) {
    params.push({
      key: 'direction',
      label: '平移方向',
      type: 'select',
      default: 'right',
      options: [
        { label: '向右', value: 'right' },
        { label: '向左', value: 'left' },
        { label: '向上', value: 'up' },
        { label: '向下', value: 'down' },
      ],
    });
  }
  if (mj?.zoomRatio) {
    params.push({
      key: 'zoom_ratio',
      label: '缩放倍数',
      type: 'number',
      default: 2,
      min: 1,
      max: 4,
      step: 0.5,
    });
  }
  return params;
}

function imageEntry(
  name: string,
  channelLabel: string,
  dialect?: string,
  profile?: ChannelImageProfileLike,
  mj?: ChannelMjProfileLike,
) {
  /**
   * 百炼（DashScope）这套图像模型（可灵 v3 系）只收三种宽高比、三档分辨率；
   * 参考图虽然模型支持，但端点只要公网 http(s) 直链，画布上的素材都在本机 ——
   * 所以「图生图」照常给（连线不该被静默挡住），真提交时 host 会给一条说清原因的 422
   * （CHANNEL_REFERENCE_NOT_PUBLIC），而不是让「图片编辑」悄悄变成「重新画一张」。
   */
  const dashscope = dialect === 'dashscope';
  /**
   * Midjourney（`/v1/midjourney/*`）与上面几套的差别落在节点上就是三件事：
   *   - 没有「分辨率」概念（只出宽高比），所以只留一档 1K，别让人以为能选 4K；
   *   - 一个任务**固定出 4 张候选**，`n` 无效，所以「生成数量」上限是 4（只决定留几张）；
   *   - 版本（--v）与速度（relax/fast/turbo）是它自己的参数，垫图则是 `image_urls`。
   * 参考图和 FisherAI 一样要公网直链，host 会自动上传并缓存 12h。
   */
  /**
   * Midjourney 的动作语义（v1.112，16 个 SKU 里的 12 个能出图）。
   *
   * 三件事必须在节点上表达清楚，否则用户会以为「upscale 就是再画一张大的」：
   *   - 「生成数量」= **保留几张候选**（一个任务固定出 4 张，`n` 无效）；
   *   - 二次动作（upscale / variation / zoom / pan / remix）**不是文生图**：
   *     它要上一格的 `task_id` + 四宫格序号，提示词大多不收；
   *   - 任务号优先从**连线图自己的 sidecar** 里读（出图时就存了），所以
   *     「把 imagine 的图连给 upscale」= 自动认出父任务；手填只是兜底。
   */
  const mjAction = mj && typeof mj.action === 'string' ? mj.action : '';
  const mjNeedsTask = mj?.taskId === true;
  const midjourney = dialect === 'midjourney';
  // 不收提示词的动作（upscale / zoom / pan / blend / reroll / variation…）要放行空提示词，
  // 否则 composer 的「没提示词不许生成」会把这个节点直接锁死。
  const mjNoPrompt = mj?.prompt === 'forbidden';
  /** 二次动作的参考图上限：带任务号的动作最多连 1 张（它只是用来认父任务），blend 要 2–4 张。 */
  const mjImageCap = mjNeedsTask ? 1 : Math.max(1, mj?.images?.[1] ?? 14);
  const midjourneyInputs = mjNeedsTask
    ? { text: 16, image: 1 }
    : { text: 16, image: mjImageCap };
  /**
   * 图层拆分（ZZAI 的 Seedream 系列，2026-11-21 接）：这个模型**只做一件事** ——
   * 拿一张图拆成「底图 + 最多 16 个透明图层」。
   *
   * 三处必须跟着变的界面语义：
   *   - 档位换成 `自动 / 1K / 1.5K / 2K`（端点不认 4K，也不认 auto 以外的像素词）；
   *   - 只留一张图的输入（多图是 400，见模式里的 allowedInputs.image = 1）；
   *   - 没有「生成数量」（一次请求就是一遍拆分，按实际输出张数计费），所以高级参数里只留说明；
   *   - 提示词是**可选**的（空着 = 自动识别主要元素），所以条目挂 `promptOptional`。
   */
  const layer = profile?.layerDecomposition === true;
  /**
   * 图片超分（v1.156，ZZAI 的 `vosr2-image-upscale`）：只做一件事 —— 把 1 张源图放大到 4K。
   * 与上面「图层拆分」同样是单一用途模型：只留一张图的输入、不给生成数量、空提示词也放行
   * （它**不读**提示词）；档位 / 画幅用 profile 给的固定值，请求体里一个都不发。
   */
  const upscaler = profile?.upscaler === true;
  /**
   * GPT Image 2.6 低价版（v1.105，ZZAI 的 `zhenzhen-image-g-v2.6-lowprice`）：
   * 与普通自配图像模型只差三处界面语义 ——
   *   - 档位 1K/2K/4K（随 `profile.resolutions` 出）；
   *   - 多两个自己的下拉「画质」（quality）与「输出格式」（output_format），值直接进请求体；
   *   - 端点 n 固定 1：**不给「生成数量」**（那个控件在这条路上只会让人以为能一次出多张）。
   * 参考图最多 16 张（与官方一致），所以 maxInputs / allowedInputs 一起放到 16。
   */
  const fixedCount = profile?.fixedCount === true;
  const referenceCap = profile?.maxImages ?? (fixedCount ? 16 : 14);
  const lazyInputs = layer ? { text: 10, image: 1 } : { text: 14, image: 14 };
  /**
   * 固定价模型的「大概多少钱」一句：优先用 host 给的浮动说明（sunburst / flare / 香蕉按用量），
   * 其次按参数表里的档位价拼，都没有就说「按端点实际结算」——
   * 不要再退到某一家的老数字，那会在别的模型上显示成错误的价。
   */
  const priceLine =
    profile?.priceNote
    ?? (profile?.cost
      ? `1K ¥${profile.cost['1K'] ?? '—'}/张、2K ¥${profile.cost['2K'] ?? '—'}/张、`
        + `4K ¥${profile.cost['4K'] ?? '—'}/张（按实际用量结算）。`
      : '价格按端点实际结算，失败退款。');
  /**
   * 可选项下拉（画质 / 规划强度 / 背景 / 输出格式）：以前只在 `fixedCount` 模型上出；
   * v1.159 起只要 profile 给了词表就都出 —— Vidu i2.5 的 n 可到 10（不是固定单张），
   * 但它的画质、输出格式、透明背景都是模型真收的参数。
   */
  const optionParams = [
    ...(profile?.qualities?.length
      ? [
          {
            key: 'quality',
            label: '画质',
            type: 'select',
            default: profile.defaultQuality ?? profile.qualities[0],
            options: profile.qualities.map((quality) => ({
              label: quality,
              value: quality,
            })),
          },
        ]
      : []),
    ...(profile?.complexities?.length
      ? [
          {
            key: 'complexity',
            label: '规划强度',
            type: 'select',
            default: profile.defaultComplexity ?? profile.complexities[0],
            options: profile.complexities.map((complexity) => ({
              label: complexity,
              value: complexity,
            })),
          },
        ]
      : []),
    ...(profile?.backgrounds?.length
      ? [
          {
            key: 'background',
            label: '背景',
            type: 'select',
            default: profile.defaultBackground ?? profile.backgrounds[0],
            options: profile.backgrounds.map((background) => ({
              label: background,
              value: background,
            })),
          },
        ]
      : []),
    ...(profile?.outputFormats?.length
      ? [
          {
            key: 'output_format',
            label: '输出格式',
            type: 'select',
            default: profile.outputFormats.includes('png')
              ? 'png'
              : profile.outputFormats[0],
            options: profile.outputFormats.map((format) => ({
              label: format,
              value: format,
            })),
          },
        ]
      : []),
  ];
  return {
    ...baseEntry(name, channelLabel),
    // 4K 超分比普通出图慢：给客户端等待预算留足（host 侧仍按通道 timeout 轮询）。
    ...(upscaler ? { timeEstimate: '5min' } : {}),
    // host 参数表自带的说明优先（qwen-image 那套要写清「文生图异步口 / 图生图同步编辑口」，
    // 通用文案会让人以为连上参考图也能改图）。放在最前：layer / fixedCount / MJ 的专用文案还能压过它。
    ...(profile?.description ? { description: profile.description } : {}),
    ...(layer
      ? {
          description:
            `自配通道「${channelLabel}」提供的图层拆分模型：一次产出 1 张底图 + 最多 16 个透明图层，`
            + '按实际输出张数计费。提示词可留空（自动识别主要元素）。',
        }
      : {}),
    ...(fixedCount && !layer && !upscaler
      ? {
          description:
            `自配通道「${channelLabel}」提供的${profile?.label ?? '固定单张档'}：`
            + `文生图 / 参考图编辑，每次出 1 张（端点 n 固定 1）。${priceLine}`,
        }
      : {}),
    ...(upscaler
      ? {
          description:
            `自配通道「${channelLabel}」提供的 VOSR2 4K 图片超分：连 1 张源图就能把细节还原并放大到 4K，`
            + '画幅跟随原图。不吃提示词 / 档位 / 宽高比，每次固定出 1 张（约 ¥0.10/次）。',
        }
      : {}),
    ...(midjourney
      ? {
          description: mj?.canvas === false
            ? `自配通道「${channelLabel}」里的 Midjourney「${mj.label ?? name}」：画布暂不支持 —— `
              + (mj.unsupported ?? '这条动作的产出不是一张图。')
            : mj && mj.action
              ? `自配通道「${channelLabel}」提供的 Midjourney「${mj.label ?? name}」：${mj.note ?? ''}` +
                '（二次动作按一次上游任务计费；父任务号来自连线图的元数据，也可在高级设置里手填）'
              : `自配通道「${channelLabel}」提供的 Midjourney Imagine：一个任务固定出 4 张候选，`
                + '「生成数量」只决定画布保留几张（计费按任务，与张数无关）。'
                + '参考图走垫图（公网直链，插件自动上传并缓存 12h）。',
        }
      : {}),
    // 有档位价的模型给画布一个「每张多少钱」的估算（按 host 参数表；没有价就不瞎给）。
    // 不再限 fixedCount：qwen-image 这类「n 可大于 1」的按档价模型同样该显示每档单价。
    ...(!layer && profile?.cost ? { cost: { ...profile.cost } } : {}),
    maxInputs: layer ? 11 : upscaler ? 1 : midjourney ? Math.max(1, midjourneyInputs.image) : referenceCap,
    // composer 的「没提示词不让生成」那道门按这个放行（vendor 补丁 3.13）：
    // 图层拆分与 MJ 的无提示词动作（upscale / zoom / pan / blend / reroll …）都要放行。
    ...(layer || upscaler || (midjourney && mjNoPrompt) ? { promptOptional: true } : {}),
    supportedReferenceTypes: upscaler ? ['image'] : ['text', 'image'],
    supportedImageFormats: SUPPORTED_IMAGE_FORMATS,
    maxImageSizeMb: 20,
    maxResolution: '',
    resolutions: profile?.resolutions?.length
      ? [...profile.resolutions]
      : midjourney
        ? ['1K']
        : ['1K', '2K', '4K'],
    // 可灵 v3-omni 的 aspect_ratio 只有 16:9 / 9:16 / 1:1；选别的会被端点 400。
    // host 参数表自带宽高比时直接用它（qwen-image 异步接口收 1:8–8:1，画布放八档）。
    // Midjourney 收 MJ 自己的宽高比词表（与 vendor 内置的 Midjourney 条目同口径）。
    // 图层拆分的画幅由输入图决定（端点不收 ratio），所以只给一个不参与请求的默认值。
    aspectRatios: midjourney
      ? mj && !['', 'blend', 'edits'].includes(mjAction)
        // 二次动作（upscale / variation / zoom / pan / remix…）不出新构图：比例跟着父任务，
        // 节点上给一个不参与请求的值，别让人以为选了 16:9 就能改比例。
        ? ['1:1']
        : ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9']
      : profile?.aspectRatios?.length
        ? [...profile.aspectRatios]
        : dashscope
          ? ['16:9', '9:16', '1:1']
          : layer
            ? ['1:1']
            : ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'],
    // ★ 必需：没有 imageModes 时 composer 会认为「当前模型不支持文生图」，生成按钮直接禁用
    imageModes: upscaler
      ? [
          // 特殊功能：选到模型就自动落这一档（changeComposerModel 取 modes[0]）。
          { label: '4K 图片超分（1 张源图）', value: 'image-upscale', allowedInputs: { image: 1 } },
          // 普通生成（自动）那档还要能用：vendor 只把 text/image-to-image 当自动模式。
          // 真提交时 host 按模型 id 一律走超分请求体（与这两档叫什么无关）。
          { label: '文生图', value: 'text-to-image', allowedInputs: { text: 16 } },
          { label: '图生图', value: 'image-to-image', allowedInputs: { image: 1 } },
        ]
      : layer
      ? [
          // 「图层拆分」是唯一的特殊功能；文生图/图生图两档留着只是为了「自动」不变成死路
          // （vendor 的 resolveImageGenerationMode 只认这两档名，否则连上图片就判成不支持）。
          { label: '图层拆分', value: 'layer-decomposition', allowedInputs: lazyInputs },
          { label: '文生图', value: 'text-to-image', allowedInputs: { text: 10 } },
          { label: '图生图', value: 'image-to-image', allowedInputs: lazyInputs },
        ]
      : midjourney && mjNeedsTask
        ? [
            // 二次动作：连一张图 = 告诉插件「对这一格做什么」（任务号与序号从这张图的元数据里读），
            // 不连也行 —— 那就在高级设置里手填任务号。
            {
              label: '沿用连线图（MJ 任务号）',
              value: 'image-to-image',
              allowedInputs: midjourneyInputs,
            },
            { label: '手填任务号', value: 'text-to-image', allowedInputs: { text: 16 } },
          ]
        : [
            { label: '文生图', value: 'text-to-image', allowedInputs: { text: 16 } },
            {
              label: '图生图',
              value: 'image-to-image',
              allowedInputs: midjourney ? midjourneyInputs : { text: 16, image: referenceCap },
            },
          ],
    advancedParams: layer
      ? []
      : midjourney
        ? buildMidjourneyParams(mj)
        : [
            ...optionParams,
            ...(profile?.advancedParams ?? []).map((parameter) => ({
              ...parameter,
              ...(parameter.options
                ? { options: parameter.options.map((option) => ({ ...option })) }
                : {}),
            })),
            ...(fixedCount
              ? []
              : [
                  {
                    key: 'generateCount',
                    label: '生成数量',
                    type: 'number',
                    default: 1,
                    min: 1,
                    step: 1,
                    // host 参数表给了 n 上限就按它（qwen-image 1–6 / Vidu 1–10）；
                    // 可灵 v4 的 n 收 1–9；别的方言 host 侧统一夹在 8，这里只对百炼放到 9
                    ...(profile?.maxCount ? { max: profile.maxCount } : dashscope ? { max: 9 } : {}),
                  },
                ]),
          ],
  };
}

/**
 * 视频「多图参考」能接几张图：**9 张**，与 MiniMax H3 参考模式同口径
 * （vendor `media/minimaxH3.ts` 的 `SLOT_RANGES.referenceImage = [3, 11]`，正好 9 个图片槽）。
 *
 * 用户原话（2026-10-23）：「视频生成图像参考只能拖入三张，修复一下，按 minimaxh3 的标准来」。
 */
export const VIDEO_REFERENCE_IMAGE_LIMIT = 9;

/** 一个模式声明的输入上限（`allowedInputs` 的键就是 text / image / video / audio）。 */
export interface VideoModeInputs {
  value?: string;
  label?: string;
  allowedInputs?: Partial<Record<string, number>>;
}

/**
 * 视频条目的「总输入上限」（`maxInputs`）该怎么算。
 *
 * `maxInputs` 只是粗糙兜底 —— 真正按模式准入的是每个模式的 `allowedInputs`
 * （vendor `canvasNodeRules.validateConnection` 两道都判：先 `parents.length >= maxInputs`，
 * 再按素材种类查 `allowedInputs`）。以前这里写死 3，于是「多图参考」明明声明了 9 张图，
 * 拖到第 4 张就先撞上总上限 —— 用户看到的就是「只能拖入三张」，且没有任何提示说明是哪个上限。
 *
 * 所以按**各模式 allowedInputs 之和的最大值**算：声明的准入范围与实际能连的数量永远一致，
 * 改模式上限时不必再回来同步这个数。
 */
export function videoInputCap(modes: readonly VideoModeInputs[]): number {
  let cap = 1;
  for (const mode of modes) {
    const total = Object.values(mode.allowedInputs ?? {}).reduce<number>((sum, value) => {
      const count = Number(value);
      return sum + (Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0);
    }, 0);
    if (total > cap) cap = total;
  }
  return cap;
}

function videoEntry(
  name: string,
  channelLabel: string,
  videoReference = false,
  profile?: ChannelVideoProfileLike,
) {
  /**
   * 视频超分（v1.100，ZZAI 的 `Topaz-Upscale-LowPirce`）：节点上只需要「一段源视频 +
   * 目标档位 + 超分模型」。它**不认**提示词、秒数与宽高比（时长由上游读源视频），
   * 所以这里不给那 4 个生成模式，也不给时长滑杆 —— 否则用户会被要求填一个端点会忽略的值，
   * 而且空提示词会把生成按钮一直禁用。
   */
  const upscaler = profile?.upscaler === true;
  // ★ 必需，且值必须落在 vendor videoMode.ts 的词表里（image-to-video 之类不在词表里）
  const videoModes: VideoModeInputs[] = upscaler
    ? [{ label: '视频超分', value: 'video-edit', allowedInputs: { video: 1 } }]
    : [
        { label: '文生视频', value: 'text-to-video', allowedInputs: { text: 10 } },
        { label: '首帧', value: 'first-frame', allowedInputs: { text: 10, image: 1 } },
        { label: '首尾帧', value: 'i2v-first-last-frame', allowedInputs: { text: 10, image: 2 } },
        {
          label: '多图参考',
          value: 'reference-video',
          allowedInputs: { text: 10, image: VIDEO_REFERENCE_IMAGE_LIMIT },
        },
      ];
  // 视频参考（v1.62，用户原话「帮我配置一个视频参考通道」）：
  // FisherAI（workfisher 方言）的 host 链路会把画布上的本机视频当成 `body.videos`，
  // 先 POST /files/upload 换成公网直链，再放进 metadata.video_url 提交；
  // 所以只有这类通道才多这一档，别的方言收到视频会**静默丢掉**（不如不给这一档）。
  // 值用 video-edit：vendor 的 resolveVideoGenerationMode 在「连了视频」时优先挑它。
  if (!upscaler && videoReference) {
    videoModes.push({ label: '视频参考', value: 'video-edit', allowedInputs: { text: 10, video: 1 } });
  }
  /**
   * 档位 / 宽高比 / 时长区间：有 host 下发的参数表就照它的来（ZZAI 的 ComfyUI 各工作流词表不同，
   * 例如通用档只有 16:9/9:16、武戏/文戏 5 秒起、漫剧只到 768p）—— 选到不支持的组合会被端点直接拒。
   */
  const resolutions = profile?.resolutions?.length ? [...profile.resolutions] : ['480p', '720p', '1080p'];
  const aspectRatios = profile?.aspectRatios?.length ? [...profile.aspectRatios] : ['16:9', '9:16', '1:1'];
  const minSeconds = Math.max(1, Math.round(profile?.minSeconds ?? 2));
  const maxSeconds = Math.max(minSeconds, Math.round(profile?.maxSeconds ?? 10));
  const defaultSeconds = Math.min(maxSeconds, Math.max(minSeconds, 5));
  /**
   * 时长档位步长（v1.118）：MiniMax H3 OW 只收 5/10/15 三档，滑杆 step 就设成 5 ——
   * 这样拖出来的只有端点认的三个值，不用靠 host 事后吸附（见 clampSeconds）。
   */
  const secondStep =
    Number.isFinite(Number(profile?.secondStep)) && Number(profile?.secondStep) > 1
      ? Math.round(Number(profile?.secondStep))
      : 1;
  const qualities = profile?.qualities ?? [];
  return {
    ...baseEntry(name, channelLabel),
    timeEstimate: upscaler ? '10min' : '5min',
    // composer 里「没有提示词就不许生成」的那道门：超分模型按 true 放行（vendor 补丁 3.12）
    promptOptional: upscaler,
    // 见 videoInputCap：跟各模式的 allowedInputs 走，别再写死一个小数字把参考图挡在外面
    maxInputs: videoInputCap(videoModes),
    supportedReferenceTypes: upscaler ? ['video'] : ['text', 'image'],
    supportedImageFormats: SUPPORTED_IMAGE_FORMATS,
    maxImageSizeMb: 20,
    resolutions,
    aspectRatios,
    videoModes,
    advancedParams: upscaler
      ? [
          ...(qualities.length
            ? [
                {
                  key: 'quality',
                  label: '超分模型',
                  type: 'select',
                  default: profile?.defaultQuality ?? qualities[0],
                  options: qualities.map((quality) => ({ label: quality, value: quality })),
                },
              ]
            : []),
        ]
      : [
          {
            key: 'duration',
            label: '生成时长',
            type: 'slider',
            default: defaultSeconds,
            min: minSeconds,
            max: maxSeconds,
            ...(secondStep > 1 ? { step: secondStep } : {}),
            unit: 's',
          },
          { key: 'generateCount', label: '生成数量', type: 'number', default: 1, min: 1, step: 1 },
        ],
  };
}

function textEntry(name: string, channelLabel: string) {
  return {
    ...baseEntry(name, channelLabel),
    maxInputs: 4,
    supportedReferenceTypes: ['text', 'image'],
    supportedImageFormats: SUPPORTED_IMAGE_FORMATS,
    maxImageSizeMb: 10,
    maxResolution: '4096*4096',
    resolutions: [],
    aspectRatios: [],
    // 价格未知时显示「动态」而不是 ¥0.00（cost 写对象会让 composer 显示出 ¥NaN）
    priceTextByMode: { 'multimodal-chat': { default: '按你自配端点的账单结算' } },
    languageModes: [
      { label: '多模态对话', value: 'multimodal-chat', allowedInputs: { text: 10, image: 4 } },
    ],
    advancedParams: [],
  };
}

/**
 * 音乐生成条目（FisherAI 的 Suno `suno-generation`，v1.111）。
 *
 * 与语音合成只差三处界面语义，但三处都决定「能不能用对」：
 *   - **模式**：`music-generation`（描述词 → 自动作词）/ `lyrics-to-music`（歌词框自己写词）/
 *     `instrumental`（纯伴奏）。host 按这个值决定 `custom` / `instrumental` 两个开关；
 *   - **版本**：端点必填且只认 v6 / v6-wild / v6-mini（v5 那批已下线），默认 v6；
 *   - **不要「生成数量」**：一次任务固定出 2 首、按任务计费，多提交一次就是多付一次钱。
 *
 * `cost` 写 0：不写会被 canvasAudioNode 硬编码成 0.2（假的 ¥0.20），真实价格以端点账单为准。
 */
function musicEntry(name: string, channelLabel: string, music: ChannelMusicProfileLike) {
  const versions = music.versions?.length
    ? music.versions
    : [{ label: 'Suno v6', value: 'v6' }];
  const tracks = music.tracksPerJob ?? 2;
  return {
    ...baseEntry(name, channelLabel),
    description:
      `自配通道「${channelLabel}」提供的 Suno 音乐生成：提示词写风格/场景就自动作词，` +
      `也可以切「自定义歌词」自己写词，或「纯伴奏」只要音乐。` +
      `一次任务固定出 ${tracks} 首（按任务计费）。`,
    maxInputs: 1,
    supportedReferenceTypes: ['text'],
    supportedAudioFormats: ['mp3'],
    resolutions: [],
    aspectRatios: [],
    cost: 0,
    audioModes: [
      { label: '音乐生成', value: 'music-generation', allowedInputs: { text: 10 } },
      { label: '自定义歌词', value: 'lyrics-to-music', allowedInputs: { text: 10 } },
      { label: '纯伴奏', value: 'instrumental', allowedInputs: { text: 10 } },
    ],
    advancedParams: [
      {
        key: 'version',
        label: 'Suno 版本',
        type: 'select',
        default: music.defaultVersion ?? versions[0]?.value ?? 'v6',
        options: versions.map((item) => ({ label: item.label, value: item.value })),
      },
      { key: 'title', label: '曲名', type: 'text' },
      // 风格标签只在「自定义歌词」模式生效（灵感模式下端点会忽略它），文案里写清楚。
      { key: 'style', label: '风格标签', type: 'text' },
      {
        key: 'vocal_gender',
        label: '人声偏好',
        type: 'select',
        default: '',
        options: [
          { label: '不指定', value: '' },
          { label: '男声', value: 'Male' },
          { label: '女声', value: 'Female' },
        ],
      },
    ],
  };
}

function audioEntry(
  name: string,
  channelLabel: string,
  profile?: ChannelAudioProfileLike,
  music?: ChannelMusicProfileLike,
) {
  if (music) return musicEntry(name, channelLabel, music);
  /**
   * 语音合成（v1.109，ZZAI 的 `minimax-speech-2.8-turbo` / `-hd`）与「生成音频 / 背景音乐」
   * 那条通用壳只差三件界面语义，但三件都是必须的：
   *   - 提示词就是**台词**，端点只收 5–10000 字（少了是 400），所以描述里写清楚；
   *   - 音色走 `metadata.voice_id`，不传**不会**用默认音色、而是跑完 FAILURE ——
   *     所以高级设置里必须有一个音色下拉（值从 host 的 `audioProfile.voices` 来）；
   *   - 一个任务固定 1 条音频，「生成数量」= 提交几次（与图片那套按次提交一致）。
   */
  const speech = (profile?.voices?.length ?? 0) > 0;
  const minChars = profile?.minPromptChars ?? 5;
  const maxChars = profile?.maxPromptChars ?? 10000;
  return {
    ...baseEntry(name, channelLabel),
    ...(speech
      ? {
          description:
            `自配通道「${channelLabel}」提供的 MiniMax 语音合成：把台词直接写进提示词` +
            `（${minChars}–${maxChars} 字），音色在高级设置里选，音色不对时端点跑完才报失败。`,
        }
      : {}),
    maxInputs: 1,
    supportedReferenceTypes: ['text'],
    supportedAudioFormats: ['mp3', 'wav', 'm4a'],
    resolutions: [],
    aspectRatios: [],
    // 不写 cost 会被 canvasAudioNode 硬编码成 0.2（假的 ¥0.20）
    cost: 0,
    audioModes: speech
      ? [{ label: '语音合成', value: 'generate-audio', allowedInputs: { text: 10 } }]
      : [
          { label: '生成音频', value: 'generate-audio', allowedInputs: { text: 10 } },
          { label: '背景音乐', value: 'instrumental', allowedInputs: { text: 10 } },
        ],
    advancedParams: [
      ...(speech
        ? [
            {
              key: 'voice_id',
              label: '音色',
              type: 'select',
              default: profile?.defaultVoice ?? profile?.voices?.[0]?.value,
              options: (profile?.voices ?? []).map((voice) => ({
                label: voice.label,
                value: voice.value,
              })),
            },
          ]
        : []),
      { key: 'generateCount', label: '生成数量', type: 'number', default: 1, min: 1, step: 1 },
    ],
  };
}

/**
 * 一条通道模型在**画布上**的名字（必须与 host 的 `channelModelName` 完全一致 ——
 * 画布节点存的就是这个名字，host 靠它反查通道）。
 *
 * 默认 `${通道名} · ${端点模型 ID}`：两个通道都提供 `gpt-image-1` 时画布上仍然分得清，
 * 否则二级来源选完落到节点上的还是同一个名字，host 只能永远挑第一条通道。
 * 通道里给某条模型单独写了 label 就用 label。
 */
export function channelModelDisplayName(channel: ChannelLike, model: ChannelModelLike): string {
  const label = model.label?.trim();
  if (label) return label;
  return `${channel.label} · ${model.id}`;
}

/**
 * 这一条图像模型的「档位 → 输出总面积」表（**只挂在已实测的型号上**）。
 *
 * 这两家的 GPT Image 系不是按长边给档，而是按面积：实测
 *   - `1K`：1:1 = 1254×1254、21:9 = 1916×821（都 ≈ 1.57MP）
 *   - `2K`：21:9 = 3840×1648（≈ 6.29MP）
 * 扩图（`CanvasOutpaint.outpaintResolutionFor`）按它挑「不会把原图缩掉」的档位。
 *
 * 为什么不按方言整条挂：同为 GPT Image 系的 flare 等型号 1K 输出更小（实测 768×1024），
 * 套这张表会**高估**它的面积、反而选到不够的档位。没实测的型号继续走长边表（偏大，安全）。
 */
const RELAY_AREA_TIER_MODELS = [
  /^zhenzhen-image-g-v2\.6-lowprice$/i,
  /^workfisher-image-g-v2\.5-(?:lowprice|sunburst)$/i,
];

export function relayTierPixelsForModel(modelId: string): Record<string, number> | null {
  const id = String(modelId ?? '').trim();
  if (!id || !RELAY_AREA_TIER_MODELS.some((pattern) => pattern.test(id))) return null;
  return { '1K': 1572864, '2K': 6291456, '4K': 25165824 };
}

/** 通道表 → 四个 composer 的模型条目。 */
export function buildChannelModelEntries(
  channels: readonly ChannelLike[],
): Record<ChannelKind, Record<string, unknown>[]> {
  const result: Record<ChannelKind, Record<string, unknown>[]> = {
    image: [],
    video: [],
    audio: [],
    text: [],
  };
  const seen = new Set<string>();
  for (const channel of channels) {
    for (const model of channel.models ?? []) {
      const kind: ChannelKind = model.kind ?? 'image';
      if (!result[kind]) continue;
      const name = channelModelDisplayName(channel, model);
      const key = `${kind}\u0000${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const builder =
        kind === 'image'
          ? imageEntry
          : kind === 'video'
            ? videoEntry
            : kind === 'audio'
              ? audioEntry
              : textEntry;
      // 视频模型的「视频参考」模式只给会**把本机视频上传成公网直链**的那两条链路
      // （FisherAI / ZZAI 的 host 侧 /files/upload）；别的方言收到 videos 是静默忽略。
      // 图像条目的宽高比/模式同样按方言收紧（百炼/可灵只收 16:9、9:16、1:1，参考图要公网直链）。
      const dialect = channel.dialectDetected ?? '';
      const entry =
        kind === 'video'
          ? videoEntry(
              name,
              channel.label,
              dialect === 'workfisher' || dialect === 'zhenzhen',
              model.videoProfile,
            )
          : kind === 'image'
            ? (builder as typeof imageEntry)(
                name,
                channel.label,
                dialect,
                model.imageProfile,
                model.mjProfile,
              )
            : kind === 'audio'
              ? (builder as typeof audioEntry)(name, channel.label, model.audioProfile, model.musicProfile)
              : builder(name, channel.label);
      // 扩图选档用：档位 → 输出面积（只有实测过的型号才挂，见 relayTierPixelsForModel）
      const tierPixels = kind === 'image' ? relayTierPixelsForModel(model.id) : null;
      result[kind].push({
        ...entry,
        cloudChannelId: channel.id,
        cloudModelId: model.id,
        ...(tierPixels ? { resolutionPixels: tierPixels } : {}),
      });
    }
  }
  return result;
}

/** 画布要放行的模型名（`canvasModelCatalogPolicy` 的运行时白名单）。 */
export function channelModelNames(channels: readonly ChannelLike[]): string[] {
  const names = new Set<string>();
  for (const channel of channels) {
    for (const model of channel.models ?? []) names.add(channelModelDisplayName(channel, model));
  }
  return [...names];
}

interface RegistryGlobal {
  __FISHERAI_CHANNEL_MODEL_NAMES__?: Set<string>;
  __FISHERAI_CHANNEL_MODELS__?: Record<ChannelKind, unknown[]>;
}

/** 四个静态目录数组（原地追加，所以下游拿到的都是同一份引用）。 */
const CATALOG_ARRAYS: Record<ChannelKind, unknown[]> = {
  image: IMAGE_MODELS as unknown as unknown[],
  video: VIDEO_MODELS as unknown as unknown[],
  audio: AUDIO_MODELS as unknown as unknown[],
  text: TEXT_MODELS as unknown as unknown[],
};

/** 上一轮追加进去的条目（重新安装时先摘掉，避免画布重挂后越积越多）。 */
const installed: Record<ChannelKind, unknown[]> = {
  image: [],
  video: [],
  audio: [],
  text: [],
};

export interface RegistrySnapshot {
  names: number;
  byKind: Record<ChannelKind, number>;
  equipped: Record<ChannelKind, number>;
}

/** 把通道表装进画布目录（可重复调用：先摘旧的，再追加新的）。 */
export function installChannelModelRegistry(channels: readonly ChannelLike[]): RegistrySnapshot {
  const entries = buildChannelModelEntries(channels);
  for (const kind of Object.keys(CATALOG_ARRAYS) as ChannelKind[]) {
    const array = CATALOG_ARRAYS[kind];
    for (const entry of installed[kind]) {
      const index = array.indexOf(entry);
      if (index >= 0) array.splice(index, 1);
    }
    // 与静态目录重名的（用户端点恰好也用某个内置模型名）不追加合成条目：
    // 静态那条元数据更全，而 host 已经给同名模型加了一条「来自该通道」的来源变体。
    const existing = new Set(
      array
        .map((item) => (item as { name?: unknown })?.name)
        .filter((name): name is string => typeof name === 'string'),
    );
    const fresh = entries[kind].filter((entry) => !existing.has(String(entry.name)));
    // 排在最前：第一个已配置通道的第一个模型 = 「新建节点」的默认模型（vendor 补丁 3.8i 让它被尊重）。
    // 用 splice 而不是 unshift(...many)：几百个通道模型时 unshift 的参数个数会顶到调用栈上限。
    array.splice(0, 0, ...fresh);
    installed[kind] = fresh;
  }
  const names = channelModelNames(channels);
  const target = globalThis as unknown as RegistryGlobal;
  target.__FISHERAI_CHANNEL_MODEL_NAMES__ = new Set(names);
  target.__FISHERAI_CHANNEL_MODELS__ = entries;
  return {
    names: names.length,
    byKind: {
      image: entries.image.length,
      video: entries.video.length,
      audio: entries.audio.length,
      text: entries.text.length,
    },
    equipped: {
      image: installed.image.length,
      video: installed.video.length,
      audio: installed.audio.length,
      text: installed.text.length,
    },
  };
}

/** 清空注册表（画布卸载时用；不摘也不会错，只是留着上一轮的条目）。 */
export function clearChannelModelRegistry(): void {
  installChannelModelRegistry([]);
}

/** 画布诊断 / 排查用。 */
export function channelModelRegistrySnapshot(): RegistrySnapshot {
  const target = globalThis as unknown as RegistryGlobal;
  const entries = target.__FISHERAI_CHANNEL_MODELS__;
  return {
    names: target.__FISHERAI_CHANNEL_MODEL_NAMES__?.size ?? 0,
    byKind: {
      image: entries?.image?.length ?? 0,
      video: entries?.video?.length ?? 0,
      audio: entries?.audio?.length ?? 0,
      text: entries?.text?.length ?? 0,
    },
    equipped: {
      image: installed.image.length,
      video: installed.video.length,
      audio: installed.audio.length,
      text: installed.text.length,
    },
  };
}

/**
 * 拉一次 `/cloud-channels` 并安装注册表。
 *
 * 画布启动时调一次（刷新页面后已配好的通道模型立刻可选），
 * 用户在设置里保存通道后再调一次（这样不用刷新页面，重新打开模型下拉就能选到）。
 */
export async function refreshChannelModelRegistry(): Promise<
  (RegistrySnapshot & { channels: number }) | null
> {
  try {
    const response = await fetch('/api/aifisher/canvas/cloud-channels', { cache: 'no-store' });
    if (!response.ok) return null;
    const payload = (await response.json()) as { channels?: ChannelLike[] };
    const channels = Array.isArray(payload.channels) ? payload.channels : [];
    return { ...installChannelModelRegistry(channels), channels: channels.length };
  } catch {
    // 画布不能因为这条失败而白屏：注册表保持空，模型下拉里就没有通道模型而已
    return null;
  }
}
