/**
 * 模型下拉「一句话说明」回归（v1.114）。
 *
 * 用户原话（2026-12-01）：
 *   「现在有一些痛点，这么多模型，我不知道它的优点是什么，在选择模型的时候简单介绍一下」
 *
 * 这条用例守五件事：
 *   A. **纯逻辑**（跑在构建产物上）：说明表取的是**具体那一条**（H3 武戏 ≠ H3 通用、
 *      MJ · Upscale ≠ MJ · Imagine）、认不出来的模型回空串（宁可没有，也不给错的），
 *      以及 vendor 目录里画布会列出的那批模型**逐条都有说明**（漏一个就是未来的空洞）。
 *   B. **画布内真行为**：真点开模型下拉 → 二级版本行里真的多出一行说明文字；
 *      没登记的模型**没有**那一行（不是空 div）。
 *   C. **产物 / 补丁存在性**：桥在、vendor 补丁真的落进源码、产物里带属性名。
 *   D. **参数说明**（v1.128）：带 `mj_sref` 的模型有「风格码怎么填」，其余模型返回空串。
 *   E. **MJ「保留结果数」默认 4**（v1.128，用户原话「设置 mj 默认保留 4 张图」）：
 *      直接喂一条假通道读构建产物里的模型条目，断言 `generateCount.default === 4`。
 *
 * 用法：node scripts/test-canvas-model-hints.mjs    （需要先 build）
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvasDom, mountCanvasApp, seedResume, settle, startHost } from './lib/canvas-harness.mjs';

const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};

async function waitFor(probe, timeoutMs = 9000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await probe();
    if (last) return last;
    await settle(120);
  }
  return last;
}

const PROJECT_ID = 'proj-canvas-model-hints';
const SEED_NODE_ID = 'node-model-hints-seed';

/**
 * 一条通道 + 四个模型，覆盖三种情况：
 *   - `known`   有说明（Sunburst / Qwen / H3 武戏）
 *   - `unknown` 没有说明（用户自己起的名字，猜不得 —— 那一行必须不存在）
 *   - 视频模型只在 `modelHintFor` 里验（图片节点的下拉不列视频模型）
 */
const CHANNEL = {
  label: '模型说明测试通道',
  known: [
    {
      id: 'workfisher-image-g-v2.5-sunburst',
      kind: 'image',
      label: 'GPT-Image-2.5-Sunburst 高精度成品版',
      expect: /高精度成品档/,
    },
    {
      id: 'Qwen/Qwen-Image-2.1-Turbo',
      kind: 'image',
      label: '魔塔/Qwen-lmage-2.1-Turbo',
      expect: /开源文生图/,
    },
    {
      id: 'custom-unknown-image-model',
      kind: 'image',
      label: '我自己接的模型',
      expect: null,
    },
  ],
  video: { id: 'minimax-h3-comfyui-wuxi', kind: 'video', label: 'H3 武戏' },
};

const host = await startHost();
{
  const saved = await host.hostApi('POST', '/cloud-channels', {
    action: 'save',
    channel: {
      label: CHANNEL.label,
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-model-hints-check',
      models: [...CHANNEL.known, CHANNEL.video].map(({ id, kind, label }) => ({ id, kind, label })),
    },
  });
  check('预置一条通道（3 个图片模型 + 1 个视频模型）', saved.status === 200, String(saved.text).slice(0, 120));
}
{
  const saved = await host.hostApi('POST', '/workflows', {
    id: PROJECT_ID,
    revision: 0,
    title: '模型说明回归',
    nodes: [
      {
        id: SEED_NODE_ID,
        type: 'Image',
        x: 40,
        y: 40,
        title: '打开模型下拉',
        prompt: '一只猫趴在窗台上',
        status: 'idle',
        imageModel: CHANNEL.known[0].label,
        imageMode: 'text-to-image',
        aspectRatio: '1:1',
        resolution: '1K',
        parentIds: [],
        projectId: PROJECT_ID,
        width: 360,
        height: 420,
        generateCount: 1,
      },
    ],
    groups: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  check('预置项目（一个用第一张图片模型的 Image 节点）', saved.status === 200, String(saved.text).slice(0, 120));
}

const { window } = await createCanvasDom({ dispatch: host.dispatch });
seedResume(window, PROJECT_ID);
const { container, canvasApp, handle } = await mountCanvasApp(window);
await settle(1800);
const nodeElement = (id) => container.querySelector(`[data-node-id="${id}"]`);

/** 点一下节点（composer / 模型下拉只在节点被选中时渲染）。 */
function clickNode(element) {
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
  return true;
}

/**
 * 打开节点的模型下拉，进到二级版本列表，把「型号名 → 说明文字」读出来。
 *
 * 三级（来源）只在这条通道有多个来源时才飞出；这里每个模型只有一个来源，
 * 所以停在一级（品牌）→ 二级（版本）就够。
 */
async function readVersionHints(frame) {
  const detail = { composer: false, opened: false, rows: [], reason: '' };
  clickNode(frame);
  await settle(400);
  const composer = frame?.querySelector('[data-fisherai-generation-composer="image"]');
  if (!composer) {
    detail.reason = 'no composer';
    return detail;
  }
  detail.composer = true;
  const button = [...composer.querySelectorAll('button[aria-expanded]')].find(
    (candidate) => !candidate.hasAttribute('aria-label'),
  );
  if (!button) {
    detail.reason = 'no model button';
    return detail;
  }
  button.click();
  const picker = await waitFor(
    () =>
      composer.querySelector('[data-fisherai-model-brand-header]')
        ? composer.querySelector('[data-fisherai-model-picker]')
        : null,
    12000,
  );
  if (!picker) {
    detail.reason = 'picker not ready';
    return detail;
  }
  detail.opened = true;
  const brand = [...picker.querySelectorAll('[data-fisherai-model-brand-header]')].find((candidate) =>
    String(candidate.textContent ?? '').includes(CHANNEL.label),
  );
  if (!brand) {
    detail.reason = 'no channel brand';
    return detail;
  }
  brand.click();
  const flyout = await waitFor(
    () =>
      composer.querySelector('[data-fisherai-model-flyout] [data-fisherai-model-header]')
        ? composer.querySelector('[data-fisherai-model-flyout]')
        : null,
    6000,
  );
  if (!flyout) {
    detail.reason = 'no version flyout';
    return detail;
  }
  detail.rows = [...flyout.querySelectorAll('[data-fisherai-model-header]')].map((row) => ({
    name: String(row.getAttribute('data-fisherai-model-header') ?? ''),
    hint: row.querySelector('[data-fisherai-model-hint]')?.textContent ?? '',
  }));
  return detail;
}

// ---------------------------------------------------------------- A) 纯逻辑（构建产物）
console.log('\n=== A) 纯逻辑：取到的是具体那一条 / 认不出来就不给 ===');
{
  const { modelHintFor, MODEL_HINT_RULES, MODEL_HINT_BRIDGE, modelHintReport } = canvasApp;
  check(
    '产物导出了说明表与查找函数（modelHintFor / MODEL_HINT_RULES / 桥名）',
    typeof modelHintFor === 'function' &&
      Array.isArray(MODEL_HINT_RULES) &&
      MODEL_HINT_RULES.length > 20 &&
      MODEL_HINT_BRIDGE === '__FISHERAI_MODEL_HINT__',
    `${typeof modelHintFor}/${MODEL_HINT_RULES?.length}/${MODEL_HINT_BRIDGE}`,
  );
  check(
    '每条规则都有正则与一句话说明（不会出现空说明的空行）',
    MODEL_HINT_RULES.every(
      (rule) => rule.match instanceof RegExp && typeof rule.hint === 'string' && rule.hint.trim(),
    ),
    String(MODEL_HINT_RULES.filter((rule) => !rule.hint?.trim()).length),
  );
  check(
    '说明长度都在一句话内（≤ 46 字，否则下拉那一行会糊成一片）',
    MODEL_HINT_RULES.every((rule) => rule.hint.length <= 46),
    String(Math.max(...MODEL_HINT_RULES.map((rule) => rule.hint.length))),
  );

  // 具体 > 笼统：同一家族必须取到更具体的那条，不能都被笼统规则吃掉
  const specific = [
    ['H3 武戏', /打斗专用/],
    ['H3 文戏', /情绪戏/],
    ['H3 通用（3–15s）', /通用档/],
    ['H3 WF漫剧（15 步）', /漫剧分镜/],
    ['H3 JY特调（12 步）', /风格特调/],
    ['H3 角色替换', /换成你的人物/],
    ['H3 OW 首帧生视频', /官方图生视频/],
    ['H3 OW 参考生视频', /官方参考生视频/],
    ['FisherAI · MiniMax H3 参考生视频', /官方参考生视频/],
    ['MJ · Upscale 放大单张', /放大单张/],
    ['MJ · Imagine 文生图', /4 格候选/],
    ['MJ · Remix 强重塑', /大幅改写/],
    ['MJ · Remix 弱重塑/轻微改写', /轻微改写/],
    ['GPT-Image-2.5-Sunburst 高精度成品版', /高精度成品档/],
    ['GPT-Image-2.5-flare 低价版', /低价档/],
    ['GPT-Image-2.5-lowprice 高速标准版', /高速标准档/],
    ['GPT Image 2.5 Sunburst 精修版', /高精度成品档/],
    ['GPT Image 2.5 Flare 快速版', /低价档/],
    ['GPT Image 2.5 低价版', /高速标准档/],
    ['GPT Image 2.6 低价版', /2\.6 低价档/],
    ['GPT Image 2.6 Sunburst 精修版', /精修档/],
    ['GPT Image 2.6 Flare 快速版', /快速档/],
    // v1.121 真真通道的 Nano Banana（香蕉）系列：具体档位不能被笼统的「Nano Banana 2」吃掉
    ['Nano Banana Pro 低价版', /最强档/],
    ['Nano Banana 2.1 低价版', /2\.1/],
    ['Nano Banana 2', /性价比改图/],
    ['Nano Banana 2 Lite', /轻量改图/],
    ['Nano Banana Flash', /草稿档/],
    // v1.151：Nano Banana 3 与它的图层拆分
    ['Nano Banana 3 低价版', /低价档/],
    ['Nano Banana 3', /3 代/],
    ['图层拆分 · Nano Banana 3', /拆成前景/],
    ['豆包图片5.0-pro(方舟直连)', /中文提示词友好/],
    ['豆包图片4.0(多参考)', /老版多参考/],
    ['魔塔/Qwen-lmage-2.1-Turbo', /开源文生图/],
    ['可灵 V3 Omni 图', /可灵图像/],
    ['图层拆分 · Seedream 5.0 Pro', /拆成前景/],
    ['视频超分（Topaz）', /放大到 2K\/4K/],
    // v1.156：VOSR2 图片超分必须拿到图片那条说明，不能被笼统的「超分」视频规则吃掉
    ['VOSR2 4K 图片超分', /4K 图片超分/],
    ['vosr2-image-upscale', /4K 图片超分/],
    ['Seedance 2.0 Fast', /快速档/],
    ['Seedance 2.0 Mini', /最便宜的草稿档/],
    ['Seedance 2.0', /运动流畅/],
    ['Veo 3.1 Fast', /Veo 快速档/],
    ['Kling V3.0', /动作与物理最稳/],
    ['MiniMax H3', /首帧\/首尾帧/],
    ['DeepSeek-V4-Pro', /最强推理/],
    ['DeepSeek-V4-Flash', /便宜快的写作/],
    ['豆包 Seed Audio 1.0', /配音自然/],
    ['Suno Stems', /分轨/],
  ];
  const misses = [];
  for (const [name, pattern] of specific) {
    const hint = modelHintFor(name);
    if (!pattern.test(hint)) misses.push(`${name} → ${hint || '(空)'}`);
  }
  check('家族内部按「具体 > 笼统」取说明（逐条抽查）', misses.length === 0, misses.join(' | '));

  check(
    '认不出来的模型回空串（界面就不显示那一行，绝不瞎猜）',
    modelHintFor('我自己接的模型') === '' &&
      modelHintFor('') === '' &&
      modelHintFor(null) === '' &&
      modelHintFor(undefined) === '' &&
      modelHintFor(42) === '',
    `[${modelHintFor('我自己接的模型')}]`,
  );
  check(
    '名字两侧空白先削掉（通道里的显示名是手填的）',
    /打斗专用/.test(modelHintFor('  H3 武戏  ')),
    modelHintFor('  H3 武戏  '),
  );

  // vendor 目录里画布会列出的那批模型，必须逐条都有说明 —— 漏一个就是未来的空洞
  const policy = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/generation/canvasModelCatalogPolicy.ts'),
    'utf8',
  );
  const listBlock = policy.slice(
    policy.indexOf('COMMON_CANVAS_MODEL_NAMES = ['),
    policy.indexOf('] as const;'),
  );
  const catalogNames = [...listBlock.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const catalogMisses = catalogNames.filter((name) => !modelHintFor(name));
  check(
    `vendor 目录里画布会列出的每个模型都有说明（${catalogNames.length} 个）`,
    catalogNames.length >= 35 && catalogMisses.length === 0,
    catalogMisses.join(' | ') || 'all covered',
  );

  const report = modelHintReport();
  check('画布挂载后桥已装上（报告里 installed=true）', report.installed && report.rules === MODEL_HINT_RULES.length,
    JSON.stringify(report));
  const again = canvasApp.installCanvasModelHints();
  again.dispose();
  check('重复安装是幂等的：撤销多装的那一份不会把画布的桥摘掉',
    canvasApp.modelHintReport().installed === true,
    JSON.stringify(canvasApp.modelHintReport()));
}

// ---------------------------------------------------------------- B) 画布内真行为
console.log('\n=== B) 画布：下拉里真出现说明那一行 ===');
{
  check(
    '桥在 window 与 globalThis 各一份（产物跑在 Node 进程，画布读 window）',
    typeof window.__FISHERAI_MODEL_HINT__ === 'function' &&
      typeof globalThis.__FISHERAI_MODEL_HINT__ === 'function',
    `${typeof window.__FISHERAI_MODEL_HINT__}/${typeof globalThis.__FISHERAI_MODEL_HINT__}`,
  );

  const frame = nodeElement(SEED_NODE_ID);
  check('画布渲染出那个种子节点', Boolean(frame), container.innerHTML.slice(0, 160).replace(/\s+/g, ' '));

  const detail = await readVersionHints(frame);
  check('能在节点上真打开模型下拉并进到二级版本列表', detail.opened && detail.rows.length >= 3,
    JSON.stringify({ ...detail, rows: detail.rows.map((row) => row.name) }));

  const byName = new Map(detail.rows.map((row) => [row.name, row.hint]));
  for (const model of CHANNEL.known) {
    const hint = byName.get(model.label);
    if (model.expect) {
      check(`「${model.label}」那一行有说明（${model.expect.source}）`,
        typeof hint === 'string' && model.expect.test(hint), String(hint));
    } else {
      check(`没登记的「${model.label}」不显示说明行（不是空 div）`, hint === '', String(hint));
    }
  }

  // 与纯函数逐字对齐：界面上的文字就是说明表里的那一句（没有二次改写）
  const mismatched = detail.rows
    .filter((row) => (canvasApp.modelHintFor(row.name) || '') !== row.hint)
    .map((row) => `${row.name}: [${row.hint}] ≠ [${canvasApp.modelHintFor(row.name)}]`);
  check('二级版本行里的文字与说明表逐字一致（界面没有二次改写）', mismatched.length === 0,
    mismatched.join(' | ') || `${detail.rows.length} 行对齐`);

  // 关掉下拉再开一次：说明不能丢（vendor 每次打开都重新挂 picker）
  const reopened = await readVersionHints(frame);
  check('关掉再打开，说明仍在（不是只渲染一次就没了）',
    reopened.rows.some((row) => /高精度成品档/.test(row.hint)),
    JSON.stringify(reopened.rows));

  await settle(600);
  const diag = await host.hostApi('GET', '/diagnostics?limit=80');
  const errors = (diag.json().entries ?? []).filter((entry) => entry.level === 'error');
  check('整轮没有运行时错误', errors.length === 0,
    errors.map((entry) => entry.message).join(' | ') || '(none)');
}

// ---------------------------------------------------------------- C) 产物与补丁
console.log('\n=== C) 产物 / vendor 补丁 ===');
{
  const bundle = readFileSync(join(process.cwd(), 'lib/canvas/canvas-app.js'), 'utf8');
  check('画布产物里有桥名与说明行属性（vendor 只认这两个字符串）',
    bundle.includes('__FISHERAI_MODEL_HINT__') && bundle.includes('data-fisherai-model-hint'));
  check('画布产物里有说明表装配器', bundle.includes('installCanvasModelHints'));

  const picker = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/generation/modelPicker.ts'),
    'utf8',
  );
  check('vendor 补丁 3.17：二级版本行里插说明（读桥 → 追加带 data 属性的 span）',
    picker.includes('__FISHERAI_MODEL_HINT__') &&
      picker.includes('data-fisherai-model-hint') &&
      picker.includes('group.canonicalModel'),
    picker.includes('__FISHERAI_MODEL_HINT__') ? 'ok' : '补丁缺失');
  check('vendor 补丁 3.17 是「有才画」：桥没装或没登记的模型直接跳过',
    /if \(typeof modelHint === 'string' && modelHint\.trim\(\)\)/.test(picker),
    'guard');

  // v1.128：MJ 高级参数说明（用户 2026-12-12：「mj 不是有一个风格码吗？现在我看不懂什么意思」）
  check('画布产物里有参数说明桥与说明块属性',
    bundle.includes('__FISHERAI_PARAM_HELP__') && bundle.includes('data-fisherai-param-help'));
  const controls = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/nodes/canvasNodeControls.tsx'),
    'utf8',
  );
  check('vendor 补丁 3.19：高级参数区插说明（读桥 → 有才画）',
    controls.includes('__FISHERAI_PARAM_HELP__') &&
      controls.includes('data-fisherai-param-help') &&
      /paramHelp\.trim\(\)/.test(controls),
    controls.includes('__FISHERAI_PARAM_HELP__') ? 'ok' : '补丁缺失');
  check('vendor 补丁 3.19 把参数键数组交给桥（不是靠模型名猜）',
    /__FISHERAI_PARAM_HELP__\?\.\(/.test(controls) && /map\(\(parameter\) => parameter\.key\)/.test(controls),
    'keys');

  // v1.128：滑块进度条（用户 2026-12-12：「现在看不见滑块的进度条」）
  check('vendor 补丁 3.20：滑杆自绘轨道 / 进度 / 拇指（原生 input 降为透明交互层）',
    controls.includes('data-fisherai-slider-fill') &&
      controls.includes('data-fisherai-slider-thumb') &&
      /opacity: 0/.test(controls),
    controls.includes('data-fisherai-slider-fill') ? 'ok' : '补丁缺失');
  check('vendor 补丁 3.20 把「只有一个圆点」的旧写法删干净（appearance-none + 近似底色）',
    !controls.includes('bg-[var(--af-surface-raised)] rounded-full appearance-none'),
    'old-slider');
  check('画布产物里带滑杆进度层与拇指的属性名',
    bundle.includes('data-fisherai-slider-fill') && bundle.includes('data-fisherai-slider-thumb'));

  const operations = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/stable/nodes/canvasNodeOperations.ts'),
    'utf8',
  );
  check('vendor 补丁 3.20：新建节点把模型的默认生成数量写进节点（否则界面 4、请求 1）',
    /defaultCount\s*=\s*selectedModel\?\.advancedParams\?\.find/.test(operations) &&
      /defaultCount > 1\)\s*\n\s*node\.generateCount = defaultCount/.test(operations),
    operations.includes('defaultCount') ? 'ok' : '补丁缺失');
  const modelConfig = readFileSync(
    join(process.cwd(), 'vendor/aifisher/src/config/modelConfig.ts'),
    'utf8',
  );
  check('内置 MJ 的「保留结果数」也是默认 4',
    /label: '保留结果数', type: 'slider', default: 4/.test(modelConfig),
    'builtin-default');
}

// ---------------------------------------------------------------- D) 参数说明（v1.128）
console.log('\n=== D) 参数说明：MJ 风格码怎么填 ===');
{
  const { paramHelpFor, paramHelpReport, PARAM_HELP_BRIDGE, installCanvasParamHelp } = canvasApp;
  const mjKeys = [
    'mode', 'resolution', 'aspectRatio', 'generateCount', 'version',
    'mj_sref', 'mj_sw', 'mj_style_raw', 'mj_s', 'mj_seed', 'speed',
  ];
  const text = paramHelpFor(mjKeys);
  check('带 mj_sref 的模型有说明（讲清 sref 是什么，并解释 sw/raw/s/seed）',
    /风格码/.test(text) && /sw/.test(text) && /raw/.test(text) && /seed/.test(text),
    text.slice(0, 44) + '…');
  check('没有 mj_sref 的模型返回空串（界面不画说明块）',
    paramHelpFor(['mode', 'quality']) === '' && paramHelpFor([]) === '' && paramHelpFor(null) === '');
  check('参数说明桥 window 与 globalThis 各一份',
    typeof window[PARAM_HELP_BRIDGE] === 'function' &&
      typeof globalThis[PARAM_HELP_BRIDGE] === 'function',
    `${typeof window[PARAM_HELP_BRIDGE]}/${typeof globalThis[PARAM_HELP_BRIDGE]}`);
  check('挂载后报告 installed=true 且示例说明非空',
    paramHelpReport().installed && paramHelpReport().sample.length > 20,
    JSON.stringify({ installed: paramHelpReport().installed, sample: paramHelpReport().sample.slice(0, 18) }));
  const againHelp = installCanvasParamHelp();
  againHelp.dispose();
  check('重复安装参数说明桥幂等：撤销多装的那份不会把画布的桥摘掉',
    paramHelpReport().installed === true,
    JSON.stringify(paramHelpReport()));
}

// ---------------------------------------------------------------- E) MJ「保留结果数」默认 4（v1.128）
console.log('\n=== E) Midjourney「保留结果数」默认 4 ===');
{
  // 喂一条假通道（与本机 zzai-mj 同形），直接读构建产物里的条目，
  // 而不是断言源码文本 —— 默认值最终要进 vendor 参数表，读回来才算数。
  const entries = canvasApp.buildChannelModelEntries([
    {
      id: 'zzai-mj',
      label: 'ZZAI Midjourney',
      dialectDetected: 'midjourney',
      models: [
        {
          id: 'midjourney-imagine',
          kind: 'image',
          label: 'MJ · Imagine 文生图',
          mjProfile: { id: 'midjourney-imagine', action: '', label: 'Imagine' },
        },
      ],
    },
  ]);
  const entry = entries.image.find((item) => item.name === 'MJ · Imagine 文生图');
  const params = entry?.advancedParams ?? [];
  const count = params.find((parameter) => parameter.key === 'generateCount');
  check('MJ Imagine 条目存在且带 advancedParams（滑杆不是被清空）',
    Boolean(entry) && params.length > 0,
    JSON.stringify({ name: entry?.name, params: params.map((parameter) => parameter.key) }));
  check('「保留结果数」默认 4 / 范围 1–4（一个任务固定回 4 张，计费按任务）',
    count?.default === 4 && count?.min === 1 && count?.max === 4,
    JSON.stringify(count));
  check('版本 / 速度这些老参数还在（改默认值没碰别的）',
    params.some((parameter) => parameter.key === 'version') &&
      params.some((parameter) => parameter.key === 'speed'),
    JSON.stringify(params.map((parameter) => parameter.key)));
}

try {
  if (handle) handle.dispose();
  check('画布卸载不抛错（桥随之摘掉）', true);
} catch (error) {
  check('画布卸载不抛错（桥随之摘掉）', false, String(error));
}

const pass = lines.filter((line) => line.startsWith('PASS')).length;
lines.push('');
lines.push(`SUMMARY pass=${pass} fail=${failures}`);
console.log(lines.join('\n'));
process.exit(failures === 0 ? 0 : 1);
