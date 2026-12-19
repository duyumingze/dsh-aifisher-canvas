/**
 * 模型选择器里的「一句话说明」（v1.114，2026-12-01）。
 *
 * 用户原话（2026-12-01）：**「现在有一些痛点，这么多模型，我不知道它的优点是什么，
 * 在选择模型的时候简单介绍一下」**。
 *
 * 画布的模型下拉是三层（品牌 → 版本 → 来源），二级那一行只写着型号名 + 能力标签
 * （「文生图 / 首帧 / 首尾帧」）+ 最低价 —— 一条通道接上十几个模型之后，
 * 「H3 通用」和「H3 武戏」差在哪、「GPT Image 2」和「Nano Banana Pro」该用哪个，
 * 界面上一个字都没有。这份表就是补那一行：**这个模型擅长什么、代价是什么**。
 *
 * 落地方式（为什么不写在 vendor 里）：数据是产品知识、要随模型目录长期维护，
 * 而 vendor/aifisher 每次构建都会重新生成。所以数据放在这里，
 * 通过全局桥 `__FISHERAI_MODEL_HINT__(name)` 交给 vendor 补丁
 * （scripts/vendor-aifisher.mjs「3.17 模型说明」，落在 modelPicker.ts 的 versionRow）。
 *
 * 写新规则的三条口径：
 *   ① **先具体后笼统**：`MJ · Upscale` 必须排在 `MJ ·` 之前，`H3 武戏` 必须排在 `H3` 之前
 *      —— `modelHintFor` 取**第一条**命中的规则。
 *   ② 一句话、说清「强在哪 / 什么时候别用它」，别超过 ~40 字（下拉只有 384px 宽）。
 *   ③ **认不出来就不给**（返回 ''，界面不显示那一行）：宁可没有，也不要用一句
 *      猜错的"优点"把用户引到错的模型上。
 *
 * 覆盖范围：vendor 目录里画布会列出来的那批（`COMMON_CANVAS_MODEL_NAMES`，
 * 回归 scripts/test-canvas-model-hints.mjs 会逐条断言有说明）+ 本机自配通道里
 * 中文显示名（H3 各档 / MJ 各动作 / 图层拆分 / 超分 / 可灵 / 千问…）。
 * 自配通道里任意新模型不会自动有说明 —— 那是通道主人的命名，猜不得。
 */

export interface ModelHintRule {
  /** 匹配画布上的模型名（= 模型组的 canonicalModel / 通道里的画布显示名）。 */
  match: RegExp;
  /** 一句话：强在哪、什么时候别用。 */
  hint: string;
}

/** 全局桥名（vendor 补丁按这个字符串取说明）。 */
export const MODEL_HINT_BRIDGE = '__FISHERAI_MODEL_HINT__';

/**
 * 说明表。**顺序有意义**：先具体后笼统，第一条命中即返回。
 */
export const MODEL_HINT_RULES: readonly ModelHintRule[] = Object.freeze([
  {
    // 必须排在最前面：图层拆分的显示名里也会带「Nano Banana 3」「Seedream 5.0 Pro」，
    // 但它要干的事（拆图层）和文生图完全不同。
    match: /图层拆分/i,
    hint: '把一张图拆成前景/人物/背景等图层，交给后期',
  },

  // ---------------------------------------------------------------- 图片：GPT Image 系列
  {
    // 2.6 的 Flare / Sunburst 两条要有各自的说明，别被下面笼统的 2.6 规则吃掉。
    match: /GPT[- ]?Image[- ]?2\.6.*sunburst/i,
    hint: '2.6 精修档：定点编辑与小字排版最稳，价格最高',
  },
  {
    match: /GPT[- ]?Image[- ]?2\.6.*flare/i,
    hint: '2.6 快速档：出图快，适合试稿与批量',
  },
  {
    // FisherAI 的 Sunburst 档（「GPT-Image-2.5-Sunburst 高精度成品版」）
    match: /GPT[- ]?Image[- ]?2\.5.*sunburst/i,
    hint: '2.5 高精度成品档：细节与光影最足，价格也最高',
  },
  {
    // FisherAI 的 flare 档（「GPT-Image-2.5-flare 低价版」）
    match: /GPT[- ]?Image[- ]?2\.5.*flare/i,
    hint: '2.5 低价档：便宜、适合试稿，复杂构图会掉细节',
  },
  {
    // FisherAI 的 lowprice 档（「GPT-Image-2.5-lowprice 高速标准版」）
    match: /GPT[- ]?Image[- ]?2\.5.*(?:lowprice|低价|高速)/i,
    hint: '2.5 高速标准档：速度与质量折中，日常主力',
  },
  {
    match: /GPT[- ]?Image[- ]?2\.6/i,
    hint: '2.6 低价档：比 2.5 新、按低价计费，正式出图前先试一张',
  },
  {
    match: /GPT[- ]?Image[- ]?2\.5/i,
    hint: 'GPT 图像 2.5：图内文字与指令跟随比 2 更稳，出图偏慢',
  },
  {
    match: /GPT[- ]?Image[- ]?2(?!\.)/i,
    hint: 'GPT 图像 2：指令跟得准、图里文字写得好；出图慢',
  },
  {
    match: /^Grok[- ]?2\b/i,
    hint: '出图快、构图敢玩，偏网感/梗图；精细度一般',
  },

  // ---------------------------------------------------------------- 图片：Nano Banana 系列
  {
    // 3 代必须排在 2.1 / Pro 之前：显示名「Nano Banana 3 低价版」也会被更笼统的规则接住。
    match: /nano[- ]?banana[- ]?3.*(?:低价|lowprice)/i,
    hint: '3 代低价档：便宜快、多一档 8K 与自动画幅；高峰期排队更久',
  },
  {
    match: /nano[- ]?banana[- ]?3/i,
    hint: '3 代：改图更准、原生图层与 8K，按实际用量计费',
  },
  {
    match: /nano[- ]?banana[- ]?pro/i,
    hint: '参考图改图最强档：人物一致性、局部替换都稳',
  },
  {
    // 2.1 必须排在 `2\b` 之前：`\b` 在「2.1」的「2」和「.」之间也成立，否则 2.1 会被
    // 当成 2 代拿到那条「性价比改图」的说明。
    match: /nano[- ]?banana[- ]?2\.1/i,
    hint: '2.1：Pro 级一致性 + 按张便宜，日常改图首选',
  },
  {
    match: /nano[- ]?banana[- ]?2[- ]?lite/i,
    hint: '轻量改图：便宜快，复杂指令会掉',
  },
  {
    match: /nano[- ]?banana[- ]?2\b/i,
    hint: '性价比改图：一张参考图就能锁住人物',
  },
  {
    match: /nano[- ]?banana[- ]?flash/i,
    hint: '最快最便宜的草稿档，只适合看构图',
  },

  // ---------------------------------------------------------------- 图片：Midjourney（含 12 个动作）
  { match: /^MJ\s*·?\s*Imagine|midjourney\W*imagine/i, hint: '文生图：一张出 4 格候选，挑中再放大' },
  { match: /^MJ\s*·?\s*Blend|midjourney\W*blend/i, hint: '多图融合：2–5 张参考合成一张' },
  { match: /^MJ\s*·?\s*Edits|midjourney\W*edits/i, hint: '整图编辑：只改要改的地方，其余保持' },
  { match: /^MJ\s*·?\s*Upscale|midjourney\W*upscale/i, hint: '放大单张：不重画，只提分辨率与细节' },
  {
    match: /^MJ\s*·?\s*High\s*Variation|midjourney\W*high[- ]?variation/i,
    hint: '大幅变体：换构图换姿态，保留主题',
  },
  {
    match: /^MJ\s*·?\s*Low\s*Variation|midjourney\W*low[- ]?variation/i,
    hint: '微调变体：几乎一样，只动小细节',
  },
  { match: /^MJ\s*·?\s*Variation|midjourney\W*variation/i, hint: '弱变体：风格不变，细节重排' },
  { match: /^MJ\s*·?\s*Reroll|midjourney\W*reroll/i, hint: '同提示词重抽 4 格：不满意再来一次' },
  {
    match: /^MJ\s*·?\s*(?:Zoom|Pan)|midjourney\W*(?:zoom|pan)/i,
    hint: '扩图：把画面往外拉开/平移，补出四周',
  },
  {
    match: /^MJ\s*·?\s*Remix.*(?:强|strong)|midjourney\W*remix[- ]?strong/i,
    hint: '强重塑：按新提示词大幅改写',
  },
  {
    match: /^MJ\s*·?\s*Remix.*(?:弱|subtle)|midjourney\W*remix[- ]?subtle/i,
    hint: '弱重塑：轻微改写，尽量保留原图',
  },
  {
    // 兜底：认出是 MJ 但没认到具体动作时，别让那一行空着（例如只写了「Midjourney」）。
    match: /midjourney|^MJ\b/i,
    hint: 'MJ：审美与光影强；不擅长图内文字',
  },

  // ---------------------------------------------------------------- 图片：Seedream / 豆包
  {
    match: /豆包图片5\.0-pro|seedream\s*v?5.*pro/i,
    hint: '中文提示词友好、人像与国风质感好，细节足',
  },
  {
    match: /豆包图片5\.0-lite/i,
    hint: '方舟轻量档：便宜快，适合批量试稿',
  },
  {
    match: /豆包图片4\.5/i,
    hint: '多图参考合成：适合换装、换景、风格迁移',
  },
  {
    match: /豆包图片4\.0/i,
    hint: '老版多参考：便宜，细节一般',
  },

  // ---------------------------------------------------------------- 图片：开源 / 可灵 / 图层拆分
  // 百炼 Qwen-Image（3.0/2.1 系列，2026-12-14 接）：文生图走异步口，连参考图自动切
  // 同步编辑口（base64 直喂）。必须排在下面「开源文生图」那条通用规则之前
  // （先具体后笼统，第一条命中即返回）。
  {
    match: /qwen-image-3\.0-pro/i,
    hint: '千问旗舰生图：密集排版与小字最强；连参考图可改图（本机图直喂）',
  },
  {
    match: /qwen-image-3\.0/i,
    hint: '千问图像 3.0：复杂排版强、比 Pro 便宜；连参考图可改图',
  },
  {
    match: /qwen-image-2\.1-pro/i,
    hint: '千问图像 2.1 Pro：高质量档；连参考图可改图（最多 10 张）',
  },
  {
    match: /qwen-image-2\.1-turbo/i,
    hint: '千问图像 2.1 Turbo：快而便宜，试稿用；连参考图可改图',
  },
  {
    match: /qwen[-/_ ]?[il]mage/i,
    hint: '开源文生图：改图、局部编辑听话且便宜；大场景弱一点',
  },
  {
    // 百炼 v1.159 新接：可灵 v4 必须先于下面那条笼统的「kling.*image」。
    match: /kling[-_/ ]?v4.*image|可灵\s*v4.*图/i,
    hint: '可灵 v4 图像：2K/4K/8K，多图参考≤10 张，支持关联组图；写实质感好',
  },
  {
    // 百炼 v1.159 新接：Vidu i2.5 FOS（参考生图 / 编辑，可透明背景）。
    match: /vidu[-_/ ]?i2\.5.*(?:fos|solis)|vidu\s*i2\.5\s*fos/i,
    hint: 'Vidu i2.5：参考生图/编辑，最多 16 张参考图、一次 1–10 张，可透明背景',
  },
  {
    match: /可灵.*omni.*图|kling.*image/i,
    hint: '可灵图像：人体与写实质感好，适合人物海报',
  },

  // ---------------------------------------------------------------- 视频：H3 各档（先具体后笼统）
  // 百炼万相3.0（2026-12-14 接）：prime 必须排在普通版之前（先具体后笼统）。
  {
    match: /wan3\.0-video-prime/i,
    hint: '万相3.0 高质档：¥0.45–1.8/秒；音画一致性强，复杂运镜更稳',
  },
  {
    match: /wan3\.0-video/i,
    hint: '万相3.0：2–30s 有声视频，首尾帧/全模态参考；¥0.3–1.2/秒',
  },
  {
    match: /H3.*漫剧|H3.*WF/i,
    hint: '漫剧分镜专用工作流：15 步，画质比通用档细',
  },
  {
    match: /H3.*JY|H3.*特调/i,
    hint: '风格特调档：12 步，氛围/色调更重',
  },
  { match: /H3.*武戏/i, hint: '打斗专用：动作连贯、招式不乱' },
  { match: /H3.*文戏/i, hint: '对话/情绪戏专用：脸稳、表演细' },
  { match: /H3.*角色替换/i, hint: '保留原视频动作，把角色换成你的人物图' },
  {
    match: /H3.*通用/i,
    hint: '通用档：一句提示词出 3–15s，最省心',
  },
  /**
   * MiniMax H3 **官方（OW）** 系列（v1.118，2026-12-03 接的 i2v / r2v）。
   * 与 ComfyUI 那批的区别要写在说明里：时长只有 5/10/15 三档、档位只到 1080p，
   * 而画布默认滑杆是「区间」—— 不说清的话用户会以为能拖 7 秒。
   */
  {
    match: /H3\s*OW.*首帧|H3.*首帧生视频|minimax-h3-ow-i2v/i,
    hint: '官方图生视频：一张图起画，动作自然；只有 5/10/15s 三档',
  },
  {
    match: /H3\s*OW.*参考|H3.*参考生视频|minimax-h3-ow-r2v/i,
    hint: '官方参考生视频：最多 9 图 + 3 视频当参考，5/10/15s',
  },
  {
    match: /^MiniMax\s*H3/i,
    hint: '首帧/首尾帧控镜最准、人物动作自然，5–10s 主力',
  },

  // ---------------------------------------------------------------- 视频：可灵 / 豆包 Seedance / Veo / Grok
  {
    match: /Kling.*V3\.0/i,
    hint: '动作与物理最稳、运镜听话，写实首选；出片慢',
  },
  {
    match: /Kling.*O3/i,
    hint: '多图参考＋写实质感，适合人物/产品镜头',
  },
  {
    match: /Seedance\s*2\.0\s*Fast/i,
    hint: '快速档：便宜、出片快，适合铺量',
  },
  {
    match: /Seedance\s*2\.0\s*Mini/i,
    hint: '最便宜的草稿档：先看运动对不对',
  },
  {
    match: /Seedance\s*2\.5/i,
    hint: '字节最新档：画质与一致性最高，代价是贵',
  },
  {
    match: /Seedance\s*2\.0/i,
    hint: '运动流畅、镜头语言好，价格与质量平衡',
  },
  {
    match: /Veo\s*3\.1\s*Fast/i,
    hint: 'Veo 快速档：写实与光影强，带环境音',
  },
  {
    match: /Veo\s*3\.1\s*Lite/i,
    hint: 'Veo 最便宜档：够看的写实短片',
  },
  { match: /^Veo\b/i, hint: '写实与光影最强、带音效；贵且慢' },
  { match: /^Grok$/i, hint: '一句话出短片段，脑洞大；跨镜一致性弱' },

  // ---------------------------------------------------------------- 图片：超分（后处理）
  {
    // v1.156：真真 VOSR2 图片超分。必须排在下面通用的「超分」视频规则之前，
    // 否则「VOSR2 4K 图片超分」会被吃成「把已有成片放大到 2K/4K」那句（成片是视频的说法）。
    match: /vosr2[-_\s]*image|VOSR2\s*4K\s*图片超分/i,
    hint: '4K 图片超分：1 张源图还原细节、固定出 4K，不吃提示词',
  },

  // ---------------------------------------------------------------- 视频：后处理
  {
    match: /超分|topaz/i,
    hint: '把已有成片放大到 2K/4K，只补细节不重绘',
  },

  // ---------------------------------------------------------------- 文本
  {
    match: /deepseek-v4-pro/i,
    hint: '最强推理与长文：写剧本、拆分镜、改长提示词',
  },
  {
    match: /deepseek.*vision/i,
    hint: '能读图：看图写描述、反推提示词',
  },
  {
    match: /deepseek-v4(?:\.\d)?-flash/i,
    hint: '便宜快的写作/推理，日常改稿够用',
  },
  { match: /^GLM\s*5\.3\s*Flash/i, hint: 'GLM 轻快档：便宜够用，适合短指令' },
  { match: /^GLM\s*5\.3/i, hint: '中文表达自然，写文案/对白好用' },
  { match: /kimi\s*k3/i, hint: '超长上下文：读整本剧本、长文档不丢' },
  {
    match: /豆包大语言2\.0-pro/i,
    hint: '中文写作与改写稳，适合长提示词、剧本',
  },
  {
    match: /豆包大语言2\.0-lite/i,
    hint: '便宜快，适合起名、摘要这类小活',
  },
  {
    match: /豆包大语言2\.0-mini/i,
    hint: '最省的一档，短指令够用',
  },
  {
    match: /豆包\s*seed\s*evolving/i,
    hint: '灰度新模型：能力随版本变，适合尝鲜',
  },

  // ---------------------------------------------------------------- 音频
  {
    match: /seed\s*audio/i,
    hint: '中文配音自然，旁白首选',
  },
  {
    match: /voice\s*clone/i,
    hint: '克隆你的音色，整片配音保持一致',
  },
  {
    match: /qwen3\s*tts/i,
    hint: '极快 TTS：批量对白、口播',
  },
  {
    match: /suno.*stems/i,
    hint: '把成品拆成人声/鼓/贝斯等分轨',
  },
  {
    match: /suno/i,
    hint: '整首歌：人声＋编曲一次出',
  },
]);

/**
 * 取一个模型的说明。认不出来返回 ''（界面就不显示那一行）。
 * 名字两侧空白先削掉 —— 通道里的显示名是用户手填的，常带尾空格。
 */
export function modelHintFor(name: string | null | undefined): string {
  if (typeof name !== 'string') return '';
  const wanted = name.trim();
  if (!wanted) return '';
  for (const rule of MODEL_HINT_RULES) {
    if (rule.match.test(wanted)) return rule.hint;
  }
  return '';
}

/**
 * 把说明表挂到全局，供 vendor 补丁 3.17（modelPicker 的 versionRow）调用。
 *
 * **window 与 globalThis 各挂一份**：浏览器里两者是同一个对象，但 jsdom 回归里
 * canvas 产物跑在 Node 进程（globalThis）而画布读的是 window 那份 —— 只挂一边，
 * 另一半的用例/代码就看不到（`__FISHERAI_LAST_MODEL__` 同一约定）。
 *
 * 幂等：装两次回来的是同一个函数；撤销时只摘掉自己装的那一份。
 */
export function installCanvasModelHints(): { dispose: () => void } {
  const targets: Array<Record<string, unknown>> = [];
  const push = (target: unknown) => {
    if (!target || typeof target !== 'object') return;
    const holder = target as Record<string, unknown>;
    if (!targets.includes(holder)) targets.push(holder);
  };
  if (typeof window !== 'undefined') push(window);
  push(globalThis);
  const installed: Array<[Record<string, unknown>, (name: string) => string]> = [];
  const bridge = (name: string) => modelHintFor(name);
  for (const holder of targets) {
    if (typeof holder[MODEL_HINT_BRIDGE] === 'function') continue;
    holder[MODEL_HINT_BRIDGE] = bridge;
    installed.push([holder, bridge]);
  }
  return {
    dispose() {
      for (const [holder, fn] of installed.splice(0)) {
        if (holder[MODEL_HINT_BRIDGE] === fn) delete holder[MODEL_HINT_BRIDGE];
      }
    },
  };
}

/** 诊断/回归用：桥在不在、规则几条。 */
export function modelHintReport(): { installed: boolean; rules: number } {
  const holders = [typeof window !== 'undefined' ? window : null, globalThis];
  return {
    installed: holders.some(
      (holder) =>
        Boolean(holder) &&
        typeof (holder as unknown as Record<string, unknown>)[MODEL_HINT_BRIDGE] === 'function',
    ),
    rules: MODEL_HINT_RULES.length,
  };
}

// ================================================================ 参数说明（v1.128，2026-12-12）
/**
 * 节点高级参数区里的「这些参数怎么填」。
 *
 * 用户原话（2026-12-12）：**「mj 不是有一个风格码吗？现在我看不懂什么意思。在画布插件
 * ui 里添加一个说明。」** —— MJ 节点展开「更多参数」后是 `风格码 sref / 风格权重 sw /
 * 贴近原始风格 raw / 美化强度 s / 种子 seed` 五个纯技术字段，界面上除了名字一个字都没有。
 *
 * 落地方式同模型说明：数据在这儿（产品知识、要随实测长期维护），vendor 补丁 3.19 通过
 * 全局桥 `__FISHERAI_PARAM_HELP__(keys)` 取一段说明，插在高级参数区下方。
 * 传 **keys** 而不是模型名：同名模型在不同通道上高级参数可能不同，只有确实声明了
 * `mj_sref` 的模型才给说明，其余返回 ''（界面不画那一块）。
 */
export const PARAM_HELP_BRIDGE = '__FISHERAI_PARAM_HELP__';

const MJ_PARAM_HELP =
  '风格码 sref 填 Midjourney 的风格编号：纯数字，如 1675633177，多个用空格分隔，留空不用。'
  + '它决定笔触、配色和整体调性，不决定画面里画什么。'
  + 'sw 越大越贴近风格码（0 = 不写，上游默认 100），raw 让它更贴你的提示词，'
  + 's 越大越艺术化，seed 填固定值便于对照、留空随机。'
  + '数字码可从 srefs.co 一类风格码库挑。';

/** keys = 当前模型声明的高级参数键；只有带 `mj_sref` 的模型才返回说明。 */
export function paramHelpFor(keys: readonly string[] | null | undefined): string {
  if (!Array.isArray(keys) || !keys.includes('mj_sref')) return '';
  return MJ_PARAM_HELP;
}

/**
 * 把参数说明挂到全局，供 vendor 补丁 3.19（canvasNodeControls 的高级参数区）调用。
 * 与模型说明同样的 window / globalThis 双挂与幂等约定。
 */
export function installCanvasParamHelp(): { dispose: () => void } {
  const targets: Array<Record<string, unknown>> = [];
  const push = (target: unknown) => {
    if (!target || typeof target !== 'object') return;
    const holder = target as Record<string, unknown>;
    if (!targets.includes(holder)) targets.push(holder);
  };
  if (typeof window !== 'undefined') push(window);
  push(globalThis);
  const installed: Array<[Record<string, unknown>, (keys: readonly string[]) => string]> = [];
  const bridge = (keys: readonly string[]) => paramHelpFor(keys);
  for (const holder of targets) {
    if (typeof holder[PARAM_HELP_BRIDGE] === 'function') continue;
    holder[PARAM_HELP_BRIDGE] = bridge;
    installed.push([holder, bridge]);
  }
  return {
    dispose() {
      for (const [holder, fn] of installed.splice(0)) {
        if (holder[PARAM_HELP_BRIDGE] === fn) delete holder[PARAM_HELP_BRIDGE];
      }
    },
  };
}

/** 诊断/回归用：桥在不在、示例说明非空。 */
export function paramHelpReport(): { installed: boolean; sample: string } {
  const holders = [typeof window !== 'undefined' ? window : null, globalThis];
  return {
    installed: holders.some(
      (holder) =>
        Boolean(holder) &&
        typeof (holder as unknown as Record<string, unknown>)[PARAM_HELP_BRIDGE] === 'function',
    ),
    sample: paramHelpFor(['mode', 'mj_sref']),
  };
}
