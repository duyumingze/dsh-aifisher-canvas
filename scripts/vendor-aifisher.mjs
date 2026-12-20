/**
 * vendor-aifisher.mjs —— 把 AIFISHER 开源画布源码树 "vendored" 进本插件。
 *
 * 为什么要 vendor（复制）而不是引用：
 *   隔壁仓库 AIFISHER-main 是 Vite 应用，本插件是 tsdown 打包的 DSH Web 插件，
 *   两边构建链、React 版本、CSS 管线都不同。跨仓库相对路径引用既打不了包，
 *   也会让插件安装包丢失源码。所以复制一份进 vendor/，由本插件自己的构建链打包。
 *
 * 脚本做四件事：
 *   1. 复制 src/ 整棵树 + 许可证/SOURCE-SCOPE 到 vendor/aifisher/（保持 src/ 层级，
 *      这样源码里 `../../../package.json` 这种相对路径依然解析得到）；
 *   2. 生成 vendor/aifisher/package.json，给上面的 import 提供 version；
 *   3. 摘掉源码里的 `import './x.css'`（浏览器 bundle 里 import CSS 没法处理），
 *      把 CSS 文件按首次出现顺序收集起来；
 *   4. 生成 vendor/aifisher/styles.generated.ts：把所有 CSS 拼成一个字符串导出，
 *      client 半在运行时一次性注入 <style>。
 *      —— 顺带把 canvas.css 里 `html, body, #root { height:100% }` 那段中立化：
 *         那段是给 AIFISHER 独立外壳用的，直接注进 DSH 页面会把 DSH 自己的布局搞坏。
 *
 * 用法：pnpm vendor   （或 node scripts/vendor-aifisher.mjs）
 * 源目录可用环境变量 AIFISHER_SRC 覆盖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

/**
 * 上游源码树在哪。
 * 仍然允许 AIFISHER_SRC 覆盖，但默认改成「按候选顺序自动探测」而不是写死盘符 ——
 * 这台机器搬过好几次家（E: 已不存在；2026-10-16 实测上游源码落在
 * `D:\Program Files\AIFISHER-main`，插件本体在 D:\AllAssets\DSH插件\dsh-aifisher-canvas），
 * 写死盘符就再也构建不了。
 * 顺序：环境变量 → 与仓库同级（../AIFISHER-main，最稳） → D:\Program Files\AIFISHER-main
 * → D:\AllAssets\DSH插件\AIFISHER-main → G:/开源项目 → E:/开源项目（历史路径，留着兜底）。
 */
const SRC_CANDIDATES = [
  process.env.AIFISHER_SRC,
  path.resolve(REPO, '..', 'AIFISHER-main'),
  'D:/Program Files/AIFISHER-main',
  'D:/AllAssets/DSH插件/AIFISHER-main',
  'G:/开源项目/AIFISHER-main',
  'E:/开源项目/AIFISHER-main',
].filter((value) => typeof value === 'string' && value.length > 0);

const SRC_ROOT = SRC_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, 'package.json')));
const VENDOR = path.join(REPO, 'vendor', 'aifisher');

if (!SRC_ROOT) {
  console.error(
    `[vendor] 找不到 AIFISHER 源码，试过这些目录：\n  - ${SRC_CANDIDATES.join('\n  - ')}\n` +
      '用环境变量 AIFISHER_SRC 指定源码树根目录。',
  );
  process.exit(1);
}

// ---------------------------------------------------------------- 1) 复制源码树

const SKIP_DIRS = new Set(['test', '__tests__', 'node_modules', '.git']);
const SKIP_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

function copyTree(from, to, stats) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      copyTree(path.join(from, entry.name), path.join(to, entry.name), stats);
      continue;
    }
    if (SKIP_FILE.test(entry.name)) continue;
    fs.copyFileSync(path.join(from, entry.name), path.join(to, entry.name));
    stats.files += 1;
  }
}

fs.rmSync(VENDOR, { recursive: true, force: true });
const stats = { files: 0 };
copyTree(path.join(SRC_ROOT, 'src'), path.join(VENDOR, 'src'), stats);

for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES.md', 'SOURCE-SCOPE.md']) {
  const from = path.join(SRC_ROOT, name);
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(VENDOR, name));
}

// 源码里有 `import { version } from '../../../package.json'`，需要一个真 package.json 兜底
const upstream = JSON.parse(fs.readFileSync(path.join(SRC_ROOT, 'package.json'), 'utf8'));
fs.writeFileSync(
  path.join(VENDOR, 'package.json'),
  `${JSON.stringify(
    {
      name: 'aifisher-canvas-vendor',
      version: upstream.version,
      private: true,
      type: 'module',
    },
    null,
    2,
  )}\n`,
);
fs.writeFileSync(
  path.join(VENDOR, 'VENDOR.md'),
  [
    '# 这里是从 AIFISHER 源码树复制过来的代码',
    '',
    `- 上游仓库：${SRC_ROOT}`,
    `- 上游版本：${upstream.version}`,
    '- 由 `scripts/vendor-aifisher.mjs` 生成，**不要手改**；要改就改脚本或写适配层。',
    '- 许可证沿用上游 `LICENSE`（AIFISHER Noncommercial Source License 1.0，非商用）。',
    '',
  ].join('\n'),
);

// ---------------------------------------------------------------- 2) 摘 CSS import + 收集 CSS

const cssFiles = [];
const cssSeen = new Set();
let touched = 0;

const SIDE_EFFECT_CSS = /^[ \t]*import\s+['"]([^'"]+\.css)['"];?[ \t]*\r?\n/gm;

function walk(dir, visit) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, visit);
    else visit(full);
  }
}

walk(path.join(VENDOR, 'src'), (file) => {
  if (!/\.(ts|tsx|mts|cts)$/.test(file)) return;
  const original = fs.readFileSync(file, 'utf8');
  let next = original;

  // 只允许「副作用式」CSS import；带绑定的形式要显式报错，避免悄悄丢样式
  const boundCss = /^[ \t]*import\s+\w+\s+from\s+['"]([^'"]+\.css)['"]/m.exec(original);
  if (boundCss) {
    throw new Error(`[vendor] 暂不支持带绑定的 CSS import：${boundCss[1]} @ ${path.relative(VENDOR, file)}`);
  }

  next = next.replace(SIDE_EFFECT_CSS, (_m, spec) => {
    const rel = path
      .relative(path.join(VENDOR, 'src'), path.resolve(path.dirname(file), spec))
      .replace(/\\/g, '/');
    if (!cssSeen.has(rel)) {
      cssSeen.add(rel);
      cssFiles.push(rel);
    }
    return '';
  });

  if (next !== original) {
    fs.writeFileSync(file, next);
    touched += 1;
  }
});

// ---------------------------------------------------------------- 3) 改后端 REST 命名空间

/**
 * AIFISHER 前端调自己的后端一律写 `/api/xxx`。DSH 主进程也在 /api 下挂路由
 * （平台账号 RPC 占着 /api/account，抢了会让桌面版起不来），所以插件的一切 HTTP
 * 必须收进自己的命名空间。这里把源码里「以 /api/ 开头的字符串字面量」统一改写成
 * `/api/aifisher/canvas/xxx`：
 *
 *   '/api/workflows'          → '/api/aifisher/canvas/workflows'
 *   `/api/folders/${id}`      → `/api/aifisher/canvas/folders/${id}`
 *
 * 只匹配「引号后面紧跟 /api/」的形式，绝对 URL（https://host/api/…）与
 * 其他不以 / 开头的写法都不会被误伤（脚本会打印命中数，异常时肉眼可见）。
 */
const API_LITERAL = /(['"`])\/api\//g;
let apiRewrites = 0;
let apiFiles = 0;

walk(path.join(VENDOR, 'src'), (file) => {
  if (!/\.(ts|tsx|js|mjs|cjs|mts|cts)$/.test(file)) return;
  const original = fs.readFileSync(file, 'utf8');
  let hits = 0;
  const next = original.replace(API_LITERAL, (_m, quote) => {
    hits += 1;
    return `${quote}/api/aifisher/canvas/`;
  });
  if (hits > 0) {
    fs.writeFileSync(file, next);
    apiRewrites += hits;
    apiFiles += 1;
  }
});

// ---------------------------------------------------------------- 3.5) 修上游缺陷

/**
 * 上游缺陷（已确认，会真崩）：nodes/canvasNodeRules.ts 里
 *   positive(window.__FISHERAI_WORKFLOW_NODES__?.getNodeSize(node).width)
 * `?.` 只保护到方法调用：没有该全局时 `undefined?.getNodeSize(node)` → undefined，
 * 紧接着 `.width` 就 TypeError。而 nodeWidth/nodeHeight 在**每次渲染**都会被调用，
 * 所以只要页面里出现一个 ComfyUI workflow 节点就会白屏。
 *
 * 这里补一个 `?.`（语义等价于上游意图：拿不到就给默认值 520）。
 * 属于「移植期必须修的上游 bug」，改的是 vendor 副本，上游仓库不动。
 */
const UNGUARDED_NODE_SIZE =
  /__FISHERAI_WORKFLOW_NODES__\?\.getNodeSize\(node\)\.(width|height)/g;
let bugFixes = 0;
walk(path.join(VENDOR, 'src'), (file) => {
  if (!/canvasNodeRules\.ts$/.test(file)) return;
  const original = fs.readFileSync(file, 'utf8');
  const next = original.replace(UNGUARDED_NODE_SIZE, (_m, field) => {
    bugFixes += 1;
    return `__FISHERAI_WORKFLOW_NODES__?.getNodeSize(node)?.${field}`;
  });
  if (next !== original) fs.writeFileSync(file, next);
});
if (bugFixes === 0) {
  throw new Error(
    '[vendor] 预期修复的 canvasNodeRules 缺 ?. 缺陷没找到 —— 上游可能已修，请核对后删掉这条补丁',
  );
}

// ---------------------------------------------------------------- 3.6) 媒体 URL 命名空间归一化

/**
 * 上游把「素材是不是本站素材」的判断写死成 `/library/media/...` 前缀
 * （素材库在它自己的 server 里就是挂在 /library 下的）。本插件的素材 URL 是
 * `/api/aifisher/canvas/media/<项目>/<类型>/<文件>`，于是这几处判断会把**我们自己生成/上传的素材**
 * 判成外部资源，表现是：
 *   - 节点图上的缩略图增强层不生效（stableMediaDomAdapter.toPreviewUrl 直接返回原图）；
 *   - dashboard 的项目封面不做预览（projectDashboardChrome）；
 *   - agent 的 media 动作（crop / grid / frames / trim）在进入媒体端点前就回 UNAVAILABLE（canvasMediaControl）。
 *
 * 只改「前缀判断 / 模板拼接」两种形态，不碰真正的 fetch 路径
 * （例如 promptPresets 的 `/library/prompts/prompt.json` 是上游另一个后端，必须原样保留）。
 */
const MEDIA_NAMESPACE_TEMPLATE = /\/library\/media\/\$\{/g;
const MEDIA_NAMESPACE_CHECK = /startsWith\((['"])\/library\/(?:media\/)?\1\)/g;
let mediaNamespaceRewrites = 0;

walk(path.join(VENDOR, 'src'), (file) => {
  if (!/\.(ts|tsx)$/.test(file)) return;
  const original = fs.readFileSync(file, 'utf8');
  let hits = 0;
  let next = original.replace(MEDIA_NAMESPACE_TEMPLATE, () => {
    hits += 1;
    return '/api/aifisher/canvas/media/${';
  });
  next = next.replace(MEDIA_NAMESPACE_CHECK, (_m, quote) => {
    hits += 1;
    return `startsWith(${quote}/api/aifisher/canvas/media/${quote})`;
  });
  if (hits > 0) {
    fs.writeFileSync(file, next);
    mediaNamespaceRewrites += hits;
  }
});
if (mediaNamespaceRewrites < 4) {
  throw new Error(
    `[vendor] 媒体命名空间归一化只命中 ${mediaNamespaceRewrites} 处（预期 ≥4）—— 上游可能改了判断写法，请核对`,
  );
}
console.log(
  `[vendor] 素材 URL 命名空间归一化：${mediaNamespaceRewrites} 处（/library/media → /api/aifisher/canvas/media）`,
);

// ---------------------------------------------------------------- 3.7) 画布外壳贴边元素：fixed → absolute

/**
 * 上游画布是**独占整个窗口**的应用，所以它的「外壳贴边元素」都用 `position: fixed`
 * 相对窗口定位：
 *   - 头部（`fixed top-0 left-0 w-full`，不透明，56px 高）
 *   - 左侧节点工具条（`fixed left-4 top-1/2`）
 *   - 左下缩放控件 / 快捷键问号
 *   - 小地图（`fixed bottom-[80px] left-6`）
 *
 * 嵌进 DSH 后这些元素是相对**整个 DSH 窗口**定位的，而画布只占中间的 main 区：
 * 结果是它们全部跑到左侧边栏上面（头部盖住侧边栏顶部、工具条压在侧边栏中段、
 * 缩放控件压住侧边栏左下角），把 DSH 自己的导航——也就是面板唯一的出口——挡住。
 *
 * 改成 absolute 后，包含块变成最近的定位祖先 = CanvasPanel 的容器（position:relative），
 * 于是它们贴在**画布面板**的边上（这正是本来想要的语义）。
 *
 * 只改这一批「贴边/贴角」元素：右键菜单、媒体工具条、提示气泡那些是**鼠标坐标**定位的
 * （left/top 直接来自 clientX/clientY，见 canvasContextMenu/canvasWorkflow），
 * 它们的坐标系就是视口，改成 absolute 会整体偏移，所以保持 fixed 不动。
 * 全屏对话框（fixed inset-0）同理保持 fixed：它们是模态，盖住整个窗口是预期行为。
 */
const ANCHORED_SHELL_PATCHES = [
  {
    file: 'src/stable/dialogs/canvasHeader.tsx',
    from: 'af-canvas-header fixed top-0 left-0',
    to: 'af-canvas-header absolute top-0 left-0',
    why: '头部横跨整个窗口时会压住侧边栏顶部（新建会话/品牌行）',
  },
  {
    file: 'src/stable/dialogs/canvasSidebar.tsx',
    from: 'fixed left-4 top-1/2 -translate-y-1/2',
    to: 'absolute left-4 top-1/2 -translate-y-1/2',
    why: '左侧节点工具条贴窗口左缘时会压在 DSH 侧边栏中段',
  },
  {
    file: 'src/stable/dialogs/canvasViewportControls.tsx',
    from: 'fixed bottom-6 left-6 h-[42px]',
    to: 'absolute bottom-6 left-6 h-[42px]',
    why: '缩放控件贴窗口左下角时会压在 DSH 侧边栏底部',
  },
  {
    file: 'src/stable/dialogs/canvasViewportControls.tsx',
    from: 'fixed bottom-6 left-[240px] z-50 group',
    to: 'absolute bottom-6 left-[240px] z-50 group',
    why: '快捷键问号跟缩放控件同一排，一起贴画布左边',
  },
  {
    file: 'src/stable/dialogs/canvasMinimap.tsx',
    from: 'fixed bottom-[80px] left-6',
    to: 'absolute bottom-[80px] left-6',
    why: '小地图贴窗口左下角时会压在 DSH 侧边栏底部',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: 'fixed top-0 right-0 h-full border-l flex flex-col z-40',
    to: 'absolute top-0 right-0 h-full border-l flex flex-col z-40',
    why: '右侧对话面板 fixed 时贴的是整个 DSH 窗口的右缘（越过画布面板、压住侧边栏），应贴画布面板右缘',
  },
  {
    file: 'src/stable/agent/canvasAgentChrome.tsx',
    from: 'fixed bottom-6 right-6 rounded-full',
    to: 'absolute bottom-20 right-6 rounded-full',
    why: '助手启动球 fixed 时浮在整个 DSH 窗口右下角，且与我们的「退出画布」按钮重叠；改成贴画布右下并抬高一点',
  },
];

{
  const missing = [];
  for (const patch of ANCHORED_SHELL_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      missing.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      missing.push(`${patch.file}: "${patch.from}" 命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (missing.length > 0) {
    throw new Error(
      `[vendor] 画布外壳 fixed→absolute 补丁没对齐（上游可能改了写法，请核对）：\n  - ${missing.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 画布外壳 fixed→absolute：${ANCHORED_SHELL_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.7a-b) 扩图档位护栏（v1.126）
//
// 用户原话（2026-12-12）：「图像编辑的扩图功能会将图片压缩，修复一下」→
// 「就比如说我正常1080，16：9的图，我扩成21:9后，中间原来那一部分的图会被压缩成720甚至更低」。
//
// 实测病根（同一天查落盘文件）：扩图画面本身逐像素无损，但「扩图 · 比例」草稿的档位会被
// 换模型 / 手动调档 / 生成恢复写回到 1K，端点就按 1K 出图 —— 画面中间那块原图被等比压小。
//
// 所以在这里挂一句「问护栏」：真正算哪一档的是 src/canvas-ui/canvas/outpaintGuard.ts
// （与 CanvasOutpaint.outpaintResolutionFor 同一套面积口径），vendor 只负责在
// 每次节点被 patch 之后问一次、并接受它给出的更高档位。护栏只往上抬，从不往下压。
const OUTPAINT_TIER_GUARD_PATCH = [
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: [
      '  const updated = { ...original, ...patch };',
    ].join('\n'),
    to: [
      '  const updated = { ...original, ...patch };',
      '  // dsh-aifisher-canvas v1.126：扩图档位护栏（算档位在 src/canvas-ui/canvas/outpaintGuard.ts）',
      '  const outpaintTierGuard = (',
      '    globalThis as unknown as {',
      '      __FISHERAI_OUTPAINT_TIER_GUARD__?: (',
      '        node: unknown,',
      '        nodes: unknown[],',
      '        models: unknown[],',
      '      ) => string | null;',
      '    }',
      '  ).__FISHERAI_OUTPAINT_TIER_GUARD__;',
      "  if (typeof outpaintTierGuard === 'function') {",
      '    try {',
      '      const raised = outpaintTierGuard(',
      '        updated,',
      '        nodes,',
      '        (runtime as unknown as { imageModels?: unknown[] }).imageModels ?? [],',
      '      );',
      "      if (typeof raised === 'string' && raised) {",
      '        (updated as unknown as { resolution?: string }).resolution = raised;',
      '      }',
      '    } catch {',
      '      // 护栏自己坏了不能拦住正常编辑',
      '    }',
      '  }',
    ].join('\n'),
    why: '扩图草稿的档位被换模型/调档/恢复写回成 1K，出图比扩图画面还小（原图那块被压成 720）',
  },
];

{
  const missing = [];
  for (const patch of OUTPAINT_TIER_GUARD_PATCH) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      missing.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      missing.push(`${patch.file}: "${patch.from}" 命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (missing.length > 0) {
    throw new Error(
      `[vendor] 扩图档位护栏补丁没对齐（上游可能改了写法，请核对）：\n  - ${missing.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 扩图档位护栏：${OUTPAINT_TIER_GUARD_PATCH.length} 处`);
}

// ---------------------------------------------------------------- 3.7b) 扩图面板 → 工作台式大浮层
//
// 用户拍板 A：按页面稿把扩图做成工作台。面板本体在 vendor 的 canvasMediaToolbar.tsx 里，
// 这里不改逻辑，只把「节点下方 520px 小气泡」放大成「舞台 + 参数」两栏，并交给
// src/client/canvas/workbenchSkin.ts 的 .af-outpaint-page 补视觉。
//
// ⚠️ v1.83 起这一段已经是【兜底】而不是主路径：真正的整页扩图在
// src/canvas-ui/canvas/CanvasOutpaintStudio.tsx（兄弟图层 + portal 到 .af-canvas-mount），
// 工具条通过 __FISHERAI_CANVAS_OUTPAINT_PAGE__.open(node) 交给它；桥没挂上才回落到这里的
// 大浮层。注意 3.9 段的整文件覆盖（scripts/patches/aifisher 里的 canvasMediaToolbar.tsx）
// 在正则改写**之后**执行，会把这里的 880 类名覆盖回 520 —— 那段仍然保留是为了让
// 「没有整页桥」的宿主里也有一个能用的面板，不要再往这里加视觉。
const OUTPAINT_PAGE_PATCHES = [
  {
    file: 'src/stable/nodes/canvasMediaToolbar.tsx',
    from: 'className="absolute top-full left-1/2 -translate-x-1/2 mt-3 w-[520px] max-w-[calc(100vw-40px)] rounded-xl border border-[var(--af-border-control)] bg-[var(--af-input)] text-[var(--af-text)] shadow-xl z-30 animate-in fade-in duration-200 motion-reduce:animate-none"',
    to: 'className="af-outpaint-page absolute top-full left-1/2 -translate-x-1/2 mt-3 w-[880px] max-w-[calc(100vw-40px)] rounded-2xl border border-[var(--af-border-control)] bg-[var(--af-input)] text-[var(--af-text)] shadow-2xl z-30 animate-in fade-in duration-200 motion-reduce:animate-none"',
    why: '扩图面板从节点气泡放大成工作台两栏',
  },
  {
    file: 'src/stable/nodes/canvasMediaToolbar.tsx',
    from: '<div className="flex gap-4 px-4 pb-2 pt-3">',
    to: '<div className="af-outpaint-body flex gap-5 px-5 pb-3 pt-4">',
    why: '舞台与参数区拉开间距',
  },
  {
    file: 'src/stable/nodes/canvasMediaToolbar.tsx',
    from: '<div className="w-[184px] shrink-0">',
    to: '<div className="af-outpaint-stage w-[52%] max-w-[520px] shrink-0">',
    why: '预览从 184px 缩略图放大成舞台',
  },
];

{
  const missing = [];
  for (const patch of OUTPAINT_PAGE_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      missing.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      missing.push(`${patch.file}: "${patch.from.slice(0, 60)}…" 命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (missing.length > 0) {
    // 这一批只服务「扩图工作台」：锚点没对上就告警跳过，别把 vendor 流水线的其它补丁一起拖死。
    console.warn(`[vendor] 扩图工作台补丁跳过（锚点没对上）：\n  - ${missing.join('\n  - ')}`);
  } else {
    console.log(`[vendor] 扩图工作台：${OUTPAINT_PAGE_PATCHES.length} 处`);
  }
}

// ---------------------------------------------------------------- 3.8) 本地工作流节点的入口（两处一行改写）

/**
 * 上游「ComfyUI 节点」只有两条创建路径：旧项目里存着的节点，以及**工作流库**
 * （`fisherai:open-workflow-library` → workflowManager 那套 workflow-runtime）。
 * 本插件没移植 workflow-runtime（它连带 definition store / binding compiler / deployment /
 * run store，见 README 的「还没接上的两块」），于是那个事件没有任何监听者 ——
 * 结果就是：画布上根本没法新建 ComfyUI 节点，我们换掉的通用本地工作流节点没人能到达。
 *
 * 这里把两个入口改到「真的能建出节点」的路上：
 *   ① 右键/加号菜单里的「ComfyUI 工作流」→ 直接建节点（`createCanvasNode('ComfyUI')`
 *      取 workflowTemplates[0]，也就是自定义工作流清单里的第一个；没有自定义工作流时
 *      就是内置的 MiniMax H3，与上游行为一致）；
 *   ② 左侧工具条的「工作流节点」按钮 → 打开同一个「添加节点」菜单（原来派发的是那个没人听的
 *      工作流库事件）。
 *
 * 每条断言「恰好命中 1 次」：上游改了写法就报错，不会静默失效。
 */
const UI_ENTRY_PATCHES = [
  {
    file: 'src/stable/dialogs/canvasContextMenu.tsx',
    from: `                action: () => {
                  onClose();
                  window.dispatchEvent(new CustomEvent('fisherai:open-workflow-library'));
                },`,
    to: `                action: () => {
                  // dsh-aifisher-canvas 覆盖：上游这里打开「工作流库」（未移植），
                  // 改为直接建一个本地工作流节点（模板取 workflowTemplates[0]）。
                  props.onSelectType('ComfyUI');
                },`,
    why: '「ComfyUI 工作流」菜单项原来只派发一个没人监听的工作流库事件',
  },
  {
    file: 'src/stable/dialogs/canvasSidebar.tsx',
    from: `    { label: '工作流节点', action: props.onWorkflowsClick, icon: <Workflow size={20} /> },`,
    to: `    { label: '工作流节点', action: props.onAddClick, icon: <Workflow size={20} /> },`,
    why: '左侧工具条的「工作流节点」原来也只派发那个没人监听的工作流库事件',
  },
];

{
  const missing = [];
  for (const patch of UI_ENTRY_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      missing.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      missing.push(`${patch.file}: ${patch.why} —— 补丁锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (missing.length > 0) {
    throw new Error(
      `[vendor] 本地工作流节点入口补丁没对齐（上游可能改了写法，请核对）：\n  - ${missing.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 本地工作流节点入口：${UI_ENTRY_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8b) UI 补全期的两处一行改写

/**
 * ① projectDashboardChrome 注入的样式表把 dashboard 根写成 `height: 100dvh`。
 *    `dvh` 是**视口**高度：上游是独占窗口的应用，所以对；嵌进 DSH 面板后视口比面板高
 *    （顶栏 + 面板容器），dashboard 会顶出容器、底部被裁、封面区被压。
 *    改成 `100%` —— 包含块是画布挂载容器（CanvasPanel 的 position:relative 盒子），
 *    与既有的「fixed→absolute」补丁同一个坐标系。
 *
 * ② promptPresets 的 `load()` 拉的是上游**另一个后端**的 `/library/prompts/prompt.json`
 *    （3.6 段注释里特意保留过它）。本插件现在自己实现了提示词预设后端，
 *    把这条路径也收进 `/api/aifisher/canvas/*` 命名空间，前端一行逻辑不用改。
 *
 * 每条断言「恰好命中 1 次」：上游改了写法就报错，不会静默失效。
 */
const UI_TEXT_PATCHES = [
  {
    file: 'src/stable/navigation/projectDashboardChrome.ts',
    from: `    \${DASHBOARD_SELECTOR} {
      height: 100dvh;`,
    to: `    \${DASHBOARD_SELECTOR} {
      /* dsh-aifisher-canvas 覆盖：面板内没有「视口高」这回事，100dvh 会顶出容器 */
      height: 100%;`,
    why: 'dashboard 根容器用了视口单位高度，嵌进面板会溢出',
  },
  {
    file: 'src/stable/prompt/promptPresets.ts',
    from: '`/library/prompts/prompt.json?t=${now()}`',
    to: '`/api/aifisher/canvas/prompts/config?t=${now()}`',
    why: '提示词预设清单原来指向未移植的上游后端路径',
  },
];

{
  const missing = [];
  for (const patch of UI_TEXT_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      missing.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      missing.push(`${patch.file}: ${patch.why} —— 补丁锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (missing.length > 0) {
    throw new Error(
      `[vendor] UI 补全期改写没对齐（上游可能改了写法，请核对）：\n  - ${missing.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] UI 补全期改写：${UI_TEXT_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8c) 画布头部的 ComfyUI 状态胶囊

/**
 * 上游的「ComfyUI 状态胶囊」（`installComfyLogPanel`）是给**托管进程**那套后端写的：
 *   - 挂载门槛认 `startable || running || phase === 'error'`；
 *   - 「待启动」时给一个「启动」按钮；
 *   - 「待启动」的说明写着「开始生成时会自动启动」。
 *
 * 本插件的后端是**只读**的（不托管 ComfyUI 进程，见 src/host/canvas/localRuntimeRouter.ts），
 * 于是三处都对不上：
 *   ① `startable` 恒为 false、没连上时 phase 是 `idle` → 胶囊永远不出现（参考图里它一直在）；
 *   ② 出现也带一个点了没用的「启动」按钮（后端回 status:'disabled'）；
 *   ③ 文案承诺「自动启动」，而本插件不会自动启动任何进程。
 *
 * 只改这三行，落到 DSH 的真实语义：胶囊常驻、只报告状态、不承诺它做不到的事。
 * 每条断言「恰好命中 1 次」：上游改了写法就报错，不会静默失效。
 */
const COMFY_CHIP_PATCHES = [
  {
    file: 'src/stable/local/comfyLogPanel.ts',
    from: `    if (!state.startable && !state.running && state.phase !== 'error') return;`,
    to: `    if (!state.startable && !state.running && !['error', 'idle', 'unavailable'].includes(String(state.phase))) return;`,
    why: 'DSH 不托管 ComfyUI 进程（startable 恒为 false），不认 idle 的话状态胶囊永远不出现',
  },
  {
    file: 'src/stable/local/comfyLogPanel.ts',
    from: `      power.hidden = ['external', 'unavailable', 'error'].includes(nextPhase);`,
    to: `      power.hidden = ['external', 'unavailable', 'error', 'idle'].includes(nextPhase);`,
    why: '「待启动」时那个启动按钮点了也起不来（后端明确回 disabled），藏掉避免死按钮',
  },
  {
    file: 'src/stable/local/comfyLogPanel.ts',
    from: `          ? '已配置好本机 ComfyUI。开始生成时会自动启动，也可以现在手动启动（首次约 1-2 分钟）。'`,
    to: `          ? 'DSH 版不托管 ComfyUI 进程：请用绘世启动器启动它，这里显示它的运行状态与队列。'`,
    why: '上游承诺「生成时会自动启动」，本插件不会自动启动任何进程，文案要说实话',
  },
];

{
  const missing = [];
  for (const patch of COMFY_CHIP_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      missing.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      missing.push(`${patch.file}: ${patch.why} —— 补丁锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (missing.length > 0) {
    throw new Error(
      `[vendor] ComfyUI 状态胶囊补丁没对齐（上游可能改了写法，请核对）：\n  - ${missing.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] ComfyUI 状态胶囊：${COMFY_CHIP_PATCHES.length} 处`);
}

/**
 * 3.8n) ComfyUI 状态胶囊停靠到**左侧**（v1.36）。
 *
 * 用户 2026-10-17 原话：「把右上角的 comfui 待启动移动到左边」。
 *
 * 上游 `dockComfyPanel` 只会把胶囊塞到「账号插槽」左边（顶栏右端）。我们这边没有账号
 * 系统、插槽只是个空位，于是胶囊和保存状态徽标挤在同一个角上。现在给头部左侧工具条
 * 加一个专用槽位 `[data-fisherai-comfyui-slot="true"]`（见 src/canvas-ui/canvas/
 * CanvasHeader.tsx），这里让 dock 逻辑**优先**认它：
 *   - 找到左侧槽位就 append 进去，下拉面板改为「贴着胶囊左缘向下展开」；
 *   - 找不到（项目看板视图没有这个头部）才回落到原来的账号插槽，再退到 body 左下角。
 * 两条锚点各断言「恰好命中 1 次」。
 */
const COMFY_CHIP_DOCK_PATCHES = [
  {
    file: 'src/stable/local/comfyLogPanel.ts',
    from: `  const account = root.querySelector<HTMLElement>('[data-fisherai-account-center-slot="true"]');`,
    to: `  // v1.36：左侧专用槽位优先（用户要求把胶囊从右上角移到左边）。
  const leftSlot = root.querySelector<HTMLElement>('[data-fisherai-comfyui-slot="true"]');
  const dockedPanel = host.querySelector<HTMLElement>('[data-fisherai-comfyui-log-panel]');
  if (leftSlot && dockedPanel) {
    if (host.parentElement !== leftSlot) leftSlot.append(host);
    host.dataset.dock = 'topbar-left';
    host.style.cssText =
      'position:relative;left:auto;bottom:auto;z-index:70;flex:none;font-family:Inter,"Microsoft YaHei UI",system-ui,sans-serif;';
    dockedPanel.style.left = '0px';
    dockedPanel.style.right = 'auto';
    dockedPanel.style.top = 'calc(100% + 8px)';
    dockedPanel.style.bottom = '';
    return;
  }
  const account = root.querySelector<HTMLElement>('[data-fisherai-account-center-slot="true"]');`,
    why: '胶囊停在右上角（账号插槽左边），和保存状态挤在一起；左侧槽位优先',
  },
  {
    file: 'src/stable/local/comfyLogPanel.ts',
    from: `  if (host.dataset.dock !== 'topbar') return;`,
    to: `  if (host.dataset.dock !== 'topbar' && host.dataset.dock !== 'topbar-left') return;`,
    why: '胶囊从左侧槽位掉出来时要能回落到 body（否则切到项目看板后它会消失）',
  },
];

{
  const missing = [];
  for (const patch of COMFY_CHIP_DOCK_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      missing.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      missing.push(`${patch.file}: ${patch.why} —— 补丁锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (missing.length > 0) {
    throw new Error(
      `[vendor] ComfyUI 胶囊左侧停靠补丁没对齐（上游可能改了写法，请核对）：\n  - ${missing.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] ComfyUI 胶囊左侧停靠：${COMFY_CHIP_DOCK_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8d) 方舟（豆包）直连模型进画布可选清单

/**
 * 画布目录（vendor/aifisher/src/config/modelConfig.ts）里本来就有三条**火山方舟直连**的图片模型：
 *   `豆包图片4.0(多参考)` / `豆包图片4.5(多参考)` / `豆包图片5.0-lite`
 * 端点都是 https://ark.cn-beijing.volces.com/api/v3/images/generations，模型 ID 也写在目录里
 * （doubao-seedream-4-0-250828 / 4-5-251128 / 5-0-260128）。但上游把它们标成 `selectable: false`，
 * canonicalModel 又不在「新建节点只提供常用模型」的白名单里，于是**画布上选不到** ——
 * 只有上游自己的 server 按 provider 名把请求转出去时才用得上。
 *
 * 本插件实现了同一条直连链路（src/host/generation/arkImageProvider.ts），所以把它们放回清单：
 *   ① 追加一条 5.0 pro（用户手上那条 curl 的模型 doubao-seedream-5-0-pro-260628；
 *      上游目录里没有 5.0 pro 的直连档），形状照抄上面三条；
 *   ② 把三条已有记录的 `selectable` 改 true —— 没配 ARK_API_KEY 时画布模型下拉仍然看不到它们，
 *      因为 model-availability 会把它们的 configured 标成 false（画布只列已连接的来源）；
 *   ③ 把这四个 canonicalModel 加进 canvasModelCatalogPolicy 的常用清单（画布下拉的硬过滤）。
 *
 * 每条断言「恰好命中」N 次：上游改了写法就报错，不会静默失效。
 */
const ARK_SEEDREAM_5_PRO_ENTRY = `    {
        // dsh-aifisher-canvas 追加：火山方舟（豆包）直连的 Seedream 5.0 Pro。
        // 上游目录里只有 4.0 / 4.5 / 5.0-lite 三条方舟直连档；用户手上的模型是 5.0 pro，
        // 所以照同样的形状补一条（host 半的 arkImageProvider 按 provider 与端点认它）。
        name:                       '豆包图片5.0-pro(方舟直连)',
        description:                '火山方舟直连的 doubao-seedream-5-0-pro，支持文生图 / 图生图 / 图层拆分',
        timeEstimate:               '1min',
        provider:                   'DoubaoImageProvider',
        maxConcurrent:              0,
        useProxy:                   false,
        maxInputs:                  10,
        supportedReferenceTypes:    ['text', 'image'],
        supportedImageFormats:      ['jpeg', 'png', 'webp', 'bmp', 'tiff'],
        maxImageSizeMb:             10,
        maxResolution:              '4624220',
        resolutions:                ['1K', '2K'],
        aspectRatios:               ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9'],
        imageModes: [
            { label: '文生图', value: 'text-to-image', allowedInputs: { 'text': 10 } },
            { label: '图生图', value: 'image-to-image', allowedInputs: { 'text': 10, 'image': 10 } },
            { label: '图层拆分', value: 'layer-decomposition', allowedInputs: { 'text': 10, 'image': 1 } }
        ],
        endpoint: {
            'text-to-image':       { url: 'https://ark.cn-beijing.volces.com/api/v3/images/generations', model: 'doubao-seedream-5-0-pro-260628' },
            'image-to-image':      { url: 'https://ark.cn-beijing.volces.com/api/v3/images/generations', model: 'doubao-seedream-5-0-pro-260628' },
            'layer-decomposition': { url: 'https://ark.cn-beijing.volces.com/api/v3/images/generations', model: 'doubao-seedream-5-0-pro-260628' }
        },
        advancedParams: [
            { key: 'watermark', label: 'AI 生成水印', type: 'toggle', default: false },
            { key: 'generateCount', label: '生成数量', type: 'slider', default: 1, min: 1, max: 4 }
        ]
    },
`;

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 上游已有、但被 `selectable: false` 藏起来的方舟直连图片模型。 */
const ARK_DIRECT_MODEL_NAMES = [
  '豆包图片4.0(多参考)',
  '豆包图片4.5(多参考)',
  '豆包图片5.0-lite',
];

/**
 * 同理，上游还有两条**方舟直连的视频模型**（Seedance 2.0 / 2.0 fast，端点是
 * `/api/v3/contents/generations/tasks`）也标着 `selectable: false`。
 *
 * 本插件 v1.60 补上了方舟的视频链路（src/host/generation/arkVideoProvider.ts），
 * 所以同样把它们放回可选清单。**不需要**动 canvasModelCatalogPolicy：它们的
 * canonicalModel `Seedance 2.0` / `Seedance 2.0 Fast` 本来就在常用清单里，
 * 只是之前没有本插件的后端能真的出片（选了一按生成就是 501）。
 */
const ARK_DIRECT_VIDEO_NAMES = ['豆包视频2.0', '豆包视频2.0 fast'];

const ARK_CATALOG_PATCHES = [
  {
    file: 'src/config/modelConfig.ts',
    pattern: /(export const IMAGE_MODELS = \[\r?\n)/,
    expect: 1,
    replace: (match) => `${match}${ARK_SEEDREAM_5_PRO_ENTRY}`,
    why: '给目录补一条方舟直连的 doubao-seedream-5-0-pro（上游只有 4.0/4.5/5.0-lite）',
  },
  ...[...ARK_DIRECT_MODEL_NAMES, ...ARK_DIRECT_VIDEO_NAMES].map((name) => ({
    file: 'src/config/modelConfig.ts',
    pattern: new RegExp(`(name:\\s*'${escapeRegExp(name)}',[\\s\\S]{0,320}?selectable:\\s*)false`),
    expect: 1,
    replace: (_match, head) => `${head}true`,
    why: `把 ${name} 放回画布可选清单（上游标了 selectable: false）`,
  })),
  {
    file: 'src/stable/generation/canvasModelCatalogPolicy.ts',
    pattern: /( {2}'Midjourney Imagine',\r?\n {2}'Seedream v5 Pro',\r?\n)/,
    expect: 1,
    replace: (match) =>
      `${match}\n  // dsh-aifisher-canvas 追加：方舟（豆包）直连的图片模型（只有填了 ARK_API_KEY 才连得上来源）\n  '豆包图片5.0-pro(方舟直连)',\n  '豆包图片5.0-lite',\n  '豆包图片4.5(多参考)',\n  '豆包图片4.0(多参考)',\n`,
    why: '画布下拉只列常用模型白名单里的 canonicalModel，方舟直连的几条不在里面',
  },
];

{
  const problems = [];
  for (const patch of ARK_CATALOG_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = [...original.matchAll(new RegExp(patch.pattern.source, `${patch.pattern.flags}g`))].length;
    if (hits !== patch.expect) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 ${patch.expect} 次）`);
      continue;
    }
    fs.writeFileSync(target, original.replace(patch.pattern, patch.replace));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 方舟直连模型清单补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(
    `[vendor] 方舟（豆包）直连模型：目录补 1 条 + 开放 ${ARK_DIRECT_MODEL_NAMES.length} 条图片 + ` +
      `${ARK_DIRECT_VIDEO_NAMES.length} 条视频 + 常用清单加 4 条`,
  );
}

// ---------------------------------------------------------------- 3.8e) 生成失败的「怎么办」要显示到画布上

/**
 * host 半在方舟回错时除了 `error` 还会带一个 `hint`（『去哪个页面开通』『核对 API Key』这类
 * 可操作的话）。但上游的 `responseBody` 只把 `result.error` 抛成 Error —— `hint` 永远丢在半路，
 * 用户看到的就只有方舟那句英文原文（2026-10-16 用户截图上就是这条：404 ModelNotOpen，
 * 既不知道要做什么，也不知道是我们没接通还是他自己没开通）。
 *
 * 所以把 hint 接在 error 后面抛出：画布节点上的错误文案来自 `error.message`，
 * 接在这里就直接出现在用户眼前，不需要动节点渲染那一层。
 */
const GENERATION_ERROR_HINT_PATCHES = [
  {
    file: 'src/stable/generation/generationClient.ts',
    from: `  if (!response.ok)
    throw Object.assign(
      new Error(typeof result.error === 'string' ? result.error : '生成请求未能完成。'),
      {`,
    to: `  if (!response.ok) {
    // dsh-aifisher-canvas：把 host 半的可操作提示（hint）一起抛出去 —— 否则它永远到不了画布
    const failureMessage = typeof result.error === 'string' ? result.error : '生成请求未能完成。';
    const failureHint = typeof result.hint === 'string' ? result.hint.trim() : '';
    throw Object.assign(
      new Error(failureHint ? \`\${failureMessage}（\${failureHint}）\` : failureMessage),
      {`,
    why: 'canvas 只显示 error 字段，host 给的 hint（去方舟控制台开通/核对 Key）到不了用户眼前',
  },
  {
    // 上一条把无大括号的 if 体扩成了多行语句，必须补上闭合大括号，
    // 否则 vendor 产物是语法错误（lexical declaration in single-statement context）。
    file: 'src/stable/generation/generationClient.ts',
    from: `        status: response.status,
      },
    );
  return result;`,
    to: `        status: response.status,
        // dsh-aifisher-canvas：原任务号和通道信息要跟到节点上，「重新获取」才能只查原任务、不重新生成。
        ...(typeof result.taskId === 'string' && result.taskId ? { taskId: result.taskId } : {}),
        ...(typeof result.channel === 'string' && result.channel ? { channel: result.channel } : {}),
        ...(typeof result.channelLabel === 'string' && result.channelLabel
          ? { channelLabel: result.channelLabel }
          : {}),
        ...(typeof result.model === 'string' && result.model ? { model: result.model } : {}),
        ...(typeof result.taskPending === 'boolean' ? { taskPending: result.taskPending } : {}),
      },
    );
  }
  return result;`,
    why: 'hint 补丁引入的多行 if 体需要补回右大括号',
  },
];

{
  const problems = [];
  for (const patch of GENERATION_ERROR_HINT_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 生成失败提示补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 生成失败提示：${GENERATION_ERROR_HINT_PATCHES.length} 处（hint 接进 error.message）`);
}

// ------------------------------------------------- 3.8e-bis) 结果图链接失效时，别只留一块黑

/**
 * 云端生成的结果如果在 host 侧没能落进素材库，画布节点的 `resultUrl` 就是服务商的
 * **临时链接**（`https://file*.aitohumanize.com/file/<hash>.png`）。链接过期后 <img> 直接 404，
 * 节点看上去「成功但一块黑」—— 2026-10-20 用户就是这么遇到三个节点的。
 *
 * 上游的预览组件（canvasImagePreview.tsx）只挂了 onLoad，没有 onError。补一个：
 * 图片加载失败时把 <img> 隐藏、在同一个容器里放一句人话，并把失败留痕交给 client 半的
 * `installImageLoadTelemetry`（它监听 window 的 error 捕获阶段，不依赖这处补丁）。
 *
 * 不渲染 React 状态（那要动组件签名，跨版本容易碎）：直接操作 DOM —— 这个容器就是
 * 媒体底板，补丁失败也只是「没提示」（和上游行为一致），不会把画布搞崩。
 */
const IMAGE_RESULT_MISSING_PATCH = {
  file: 'src/stable/media/canvasImagePreview.tsx',
  from: `              <img
                src={node.resultUrl}
                key={node.resultUrl}
                onLoad={metadata}
                alt={'生成结果'}
                className={'w-full h-full object-cover pointer-events-none'}
              />`,
  to: `              <img
                src={node.resultUrl}
                key={node.resultUrl}
                onLoad={metadata}
                onError={(event) => {
                  // dsh-aifisher-canvas：结果链接失效（云端临时的图床链接过期 / 没落盘）时，
                  // 不要只留一块黑。提示放在同一个媒体底板里，不新增 DOM 层级。
                  const img = event.currentTarget;
                  const host = img.parentElement as HTMLElement | null;
                  if (!host) return;
                  img.style.opacity = '0';
                  if (host.querySelector('[data-af-image-missing]')) return;
                  const tip = document.createElement('div');
                  tip.setAttribute('data-af-image-missing', '1');
                  tip.textContent = '图片链接已失效\\n云端临时链接过期后不再可读，重新生成即可恢复';
                  tip.style.cssText =
                    'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;' +
                    'padding:16px;text-align:center;white-space:pre-line;' +
                    'font:12px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;' +
                    'color:#e2e8f0;background:rgba(0,0,0,.45)';
                  host.appendChild(tip);
                }}
                alt={'生成结果'}
                className={'w-full h-full object-cover pointer-events-none'}
              />`,
  why: '云端结果回落到临时链接后，过期即 404，节点只剩一块黑（用户无法分辨「没生成」和「链接失效」）',
};

{
  const target = path.join(VENDOR, IMAGE_RESULT_MISSING_PATCH.file);
  if (!fs.existsSync(target)) {
    throw new Error(`[vendor] 结果失效提示补丁没对齐：${IMAGE_RESULT_MISSING_PATCH.file} 不存在`);
  }
  const original = fs.readFileSync(target, 'utf8');
  const hits = original.split(IMAGE_RESULT_MISSING_PATCH.from).length - 1;
  if (hits !== 1) {
    throw new Error(
      `[vendor] 结果失效提示补丁没对齐（上游可能改了写法，请核对）：` +
        `${IMAGE_RESULT_MISSING_PATCH.file}: ${IMAGE_RESULT_MISSING_PATCH.why} —— 锚点命中 ${hits} 次（预期 1 次）`,
    );
  }
  fs.writeFileSync(target, original.split(IMAGE_RESULT_MISSING_PATCH.from).join(IMAGE_RESULT_MISSING_PATCH.to));
  console.log('[vendor] 结果图失效提示：1 处（画布预览 onError → 「图片链接已失效」）');
}

// ---------------------------------------------------------------- 3.8f) 节点搜索面板的「建节点」出口

/**
 * 画布的「节点搜索面板」（Shift+A，仿 Blender，见 src/canvas-ui/canvas/CanvasNodeSearch.tsx）
 * 在 src/canvas-ui 里，拿不到 vendor 的 node store —— 那在 useCanvasNodes 的闭包里。
 *
 * 上游同一个文件里已经有**现成的先例**：`fisherai:add-workflow-node` 就是由
 * canvasNodeState 的 attachWorkflowNodeEvents 直接写 store 的（它同样需要 setNodes +
 * setSelected，而这两个引用是稳定的、不依赖渲染期）。所以给「按类型建节点」也开一条同样形状的
 * 事件，比新增一个 Dependencies 依赖项安全得多：
 *   - 不动 vendor 的依赖契约（CanvasApplication 的 useNodes() 少解构一个字段照样能跑，
 *     而上游升级时不认识我们新加的依赖项、会整体崩）；
 *   - 事件监听器随 useCanvasNodes 的 effect 装/卸，画布卸载即失效。
 *
 * 语义要点：
 *   ① 落点用的是**画布坐标**（面板按 #canvas-background 的 rect 与 viewport 换算好再传）；
 *   ② type 直接交给 vendor 的 createCanvasNode（与右键菜单同一条路），所以每种节点类型的
 *      默认模型/尺寸/端口都由画布自己决定，这里不重复一套；
 *   ③ `comfyMode` 交给 updateCanvasNode（走它的索引重建分支）—— 上游换工作流时就是这么做的，
 *      这样「搜索某个具体工作流」建出来的节点与在节点下拉里选中它是同一个状态；
 *   ④ **必须挂在 useCanvasNodes 里、拿完整的 runtime**：attachWorkflowNodeEvents 收到的
 *      `runtime` 只有 `{getWidth, createId}`（见它的形参类型），而 createCanvasNode 要用
 *      `runtime.imageModels / videoModels / audioModels / textModels / templates` ——
 *      拿那个残缺的 runtime 会抛「Cannot read properties of undefined (reading '0')」
 *      （踩过：现象是「搜索能开、候选能选、点了不建节点」，而且不报错到用户眼前）。
 *      桥接函数幂等 + 只装一次监听器，所以挂在 effect 里也只会有一个实例。
 *
 * 两处断言「恰好命中 N 次」：上游改了写法就报错，不会静默失效。
 */
const NODE_CREATE_BRIDGE_ANCHOR = `  hooks.useEffect(
    () =>
      attachWorkflowNodeEvents(
        { getNodes, setNodes, setSelected: setSelectedNodeIds },
        { getWidth, createId },
      ),
    [getNodes, setNodes, getWidth, createId],
  );`;

const NODE_CREATE_BRIDGE_CODE = [
  `  hooks.useEffect(`,
  `    () =>`,
  `      attachWorkflowNodeEvents(`,
  `        { getNodes, setNodes, setSelected: setSelectedNodeIds },`,
  `        { getWidth, createId },`,
  `      ),`,
  `    [getNodes, setNodes, getWidth, createId],`,
  `  );`,
  `  // dsh-aifisher-canvas 追加：节点搜索面板（Shift+A）的「按类型建节点」出口。`,
  `  // 只在挂载时装一次监听器，runtime/store 走 ref 读最新值 —— 依赖数组写它们会让`,
  `  // effect 每次渲染都重装（中间有一小段没监听器的空档，事件正好落在里面就静默丢失）。`,
  `  // v1.132：建节点时把「当前项目 id」带上 —— 以前传的是 undefined，搜索面板建出来的`,
  `  // 节点没有 projectId（仿色这类需要项目的节点点了就报「三个都要给」，用户 2026-12-12 撞到）。`,
  `  // 这个 hook 够不着 workflowId，项目 id 由 canvasApplication 挂到 window 上（见 3.11 段）。`,
  `  const nodeCreateRef = hooks.useRef({ runtime, getNodes, setNodes, setSelected: setSelectedNodeIds });`,
  `  nodeCreateRef.current = { runtime, getNodes, setNodes, setSelected: setSelectedNodeIds };`,
  `  hooks.useEffect(`,
  `    () => attachCanvasNodeCreateBridge(() => nodeCreateRef.current),`,
  `    [],`,
  `  );`,
].join('\n');

const NODE_CREATE_BRIDGE_HELPER = `/**
 * dsh-aifisher-canvas 追加：节点搜索面板（Shift+A）的「按类型建节点」事件桥。
 *
 * 面板（src/canvas-ui/canvas/CanvasNodeSearch.tsx）拿不到画布的 store，所以走 window 事件；
 * 这里用**完整的** NodeRuntime 建节点 —— 与右键菜单的 createCanvasNode 是同一条路，
 * 于是默认模型、尺寸、连线端口全都一致。
 *
 * detail.place === true 时再进入「新建并移动」（Blender 手感）：
 *   - 节点出现在落点上，随后跟着鼠标走（屏幕位移 ÷ 画布当前缩放）；
 *   - 下一次左键按下 = 放下，并且**这一次 pointerdown 被吞掉**（不吞会顺带开始拖节点，
 *     点在空白处还会清掉刚建好的选中态）；Esc / 画布卸载也会结束跟随。
 *   面板点选（mousedown）之后没有 pointerdown，所以不会把「点候选」误当成放下；
 *   其它调用方（工作流库、browser-check）不传 place，行为完全不变。
 *
 * 监听器只在画布挂载时装一次：runtime 与 store 由 getter 每次读最新值。
 * 为什么不在 effect 里依赖它们（踩过）：那些引用每次渲染都会变，effect 会「卸载→重装」上千次，
 * 每次中间都有一小段没有监听器的窗口 —— 落在里面的点击会**静默丢失**
 * （现象：开头两次建节点成功，之后点了什么都不发生，画布与日志都不报错）。
 */
export function attachCanvasNodeCreateBridge(
  current: () => { runtime: NodeRuntime; getNodes: () => CanvasNode[]; setNodes: Setter<CanvasNode[]>; setSelected: Setter<string[]> },
): () => void {
  let stopPlacement: (() => void) | undefined;
  const listener: EventListener = (event) => {
    try {
      const detail = (event as CustomEvent<{
        type?: string;
        comfyMode?: string;
        point?: { x?: number; y?: number };
        place?: boolean;
      }>).detail;
      if (!detail || typeof detail.type !== 'string' || detail.type.length === 0) return;
      const point = detail.point;
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
      const { runtime, setNodes, setSelected } = current();
      /**
       * v1.132：搜索面板建的节点也要带当前项目 id（canvasApplication 挂的全局）。
       * 拿不到就保持 undefined —— 与以前完全一致，不会把节点建坏。
       */
      const projectId =
        (window as unknown as { __FISHERAI_CANVAS_PROJECT_ID__?: string })
          .__FISHERAI_CANVAS_PROJECT_ID__ || undefined;
      (window as { __DSH_NODE_CREATE_CALLS__?: number }).__DSH_NODE_CREATE_CALLS__ =
        ((window as { __DSH_NODE_CREATE_CALLS__?: number }).__DSH_NODE_CREATE_CALLS__ ?? 0) + 1;
      let node = createCanvasNode(runtime, detail.type, { x: point.x, y: point.y }, projectId);
      if (detail.comfyMode && node.type === 'ComfyUI') {
        const updated = updateCanvasNode([node], node.id, { comfyMode: detail.comfyMode }, runtime);
        if (updated[0]) node = updated[0];
      }
      // 用户 2026-10-30：「添加节点的时候节点位置不会以鼠标为中心点」—— 以前节点的左上角
      // 直接贴着指针，卡片整个往右下铺开。现在按画布自己的尺寸规则（nodeWidth/nodeHeight，
      // Junction 圆点、文本、ComfyUI 都覆盖）反推左上角，让卡片的**中心**落在指针上。
      const width = nodeWidth(node);
      const height = nodeHeight(node);
      node = { ...node, x: point.x - width / 2, y: point.y - height / 2 };
      (window as { __DSH_NODE_CREATE_CENTER__?: unknown }).__DSH_NODE_CREATE_CENTER__ = {
        type: node.type,
        point: { x: point.x, y: point.y },
        width,
        height,
        x: node.x,
        y: node.y,
      };
      setNodes((nodes) => [...nodes, node]);
      setSelected([node.id]);
      if (detail.place === true) {
        stopPlacement?.();
        stopPlacement = attachPointerPlacement(node.id, current);
      }
    } catch (error) {
      // 静默失败会让用户看到「面板能开、候选能选，但点了不出节点」——
      // 这种「什么都不发生」最难排查，所以这里必须把原因喊出来。
      console.error('[aifisher-canvas] 建节点失败', error);
    }
  };
  window.addEventListener('fisherai:add-canvas-node', listener);
  return () => {
    window.removeEventListener('fisherai:add-canvas-node', listener);
    stopPlacement?.();
    stopPlacement = undefined;
  };
}

/** 画布当前缩放：读 #canvas-viewport-content 的内联 transform（量不到就当 1）。 */
function canvasZoom(): number {
  const transform = document.getElementById('canvas-viewport-content')?.style.transform ?? '';
  const scale = /scale\\(\\s*([-0-9.eE+]+)\\s*\\)/.exec(transform);
  const zoom = scale ? Number.parseFloat(scale[1]) : 1;
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

/**
 * 「新建并移动」：把刚建出来的节点挂到鼠标上，下一次左键放下。
 *
 * 为什么按「屏幕位移 ÷ 缩放」而不是每次重算世界坐标：画布自己拖节点就是这么算的
 * （vendor 的 updateNodeDrag：movementX / viewport.zoom），不需要知道画布原点，
 * 中途滚轮缩放也不会跳一下。
 *
 * 为什么放下时要吞掉 pointerdown：用户那一下只是想「确定落点」。传下去会让画布立刻
 * 开始拖这个节点；点在空白处还会把刚建好的选中态清掉。
 */
function attachPointerPlacement(
  id: string,
  current: () => { getNodes: () => CanvasNode[]; setNodes: Setter<CanvasNode[]> },
): () => void {
  const scope = window as unknown as {
    __DSH_NODE_PLACEMENT__?: {
      moves: number;
      flushes: number;
      stops: number;
      zoom: number;
      last: number[];
      log: string[];
    };
  };
  const diag =
    scope.__DSH_NODE_PLACEMENT__ ??
    (scope.__DSH_NODE_PLACEMENT__ = { moves: 0, flushes: 0, stops: 0, zoom: 1, last: [], log: [] });
  const note = (line: string) => {
    diag.log.push(line);
    if (diag.log.length > 40) diag.log.splice(0, diag.log.length - 40);
  };
  note('attach ' + id);
  let lastX: number | null = null;
  let lastY: number | null = null;
  let frame = 0;
  let pendingX = 0;
  let pendingY = 0;

  const flush = () => {
    frame = 0;
    if (pendingX === 0 && pendingY === 0) return;
    const dx = pendingX;
    const dy = pendingY;
    pendingX = 0;
    pendingY = 0;
    diag.flushes += 1;
    note('flush ' + dx + ',' + dy);
    current().setNodes((nodes) =>
      nodes.map((node) => (node.id === id ? { ...node, x: node.x + dx, y: node.y + dy } : node)),
    );
  };

  const onMove = (event: PointerEvent) => {
    diag.moves += 1;
    diag.last = [event.clientX, event.clientY];
    if (lastX === null || lastY === null) {
      // 第一次移动只定基线：落点已经由建节点那一步给过了，不需要再挪一下
      lastX = event.clientX;
      lastY = event.clientY;
      note('baseline ' + event.clientX + ',' + event.clientY);
      return;
    }
    const zoom = canvasZoom();
    diag.zoom = zoom;
    pendingX += (event.clientX - lastX) / zoom;
    pendingY += (event.clientY - lastY) / zoom;
    lastX = event.clientX;
    lastY = event.clientY;
    if (frame === 0) frame = window.requestAnimationFrame(flush);
  };

  const stop = (reason = 'manual') => {
    diag.stops += 1;
    note('stop ' + reason);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('keydown', onKeyDown, true);
    if (frame !== 0) window.cancelAnimationFrame(frame);
    frame = 0;
    pendingX = 0;
    pendingY = 0;
  };

  const onDown = (event: PointerEvent) => {
    if (event.button !== 0) {
      // 右键/中键：结束跟随但**不吞事件**（右键菜单、中键平移要照常工作）
      stop('other-button');
      return;
    }
    const target = event.target;
    const element = target && typeof (target as Element).closest === 'function' ? (target as Element) : null;
    // 点在画布里 → 吞掉（否则会立刻开始拖节点/清选中）；
    // 点在画布外（工具栏、会话栏…）→ 只结束跟随，让那次点击照常生效，不做「死点击」。
    const insideCanvas = !!element?.closest('#canvas-background, .af-canvas-mount');
    stop('down');
    if (insideCanvas) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') stop('escape');
  };

  window.addEventListener('pointermove', onMove, { passive: true });
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('keydown', onKeyDown, true);
  return stop;
}

`;

{
  const target = path.join(VENDOR, 'src/stable/nodes/canvasNodeState.ts');
  if (!fs.existsSync(target)) {
    throw new Error('[vendor] 节点搜索建节点出口：vendor 里找不到 canvasNodeState.ts');
  }
  const original = fs.readFileSync(target, 'utf8');
  const anchorHits = original.split(NODE_CREATE_BRIDGE_ANCHOR).length - 1;
  // 桥接函数插在 workflowNode() 判定函数之前（同文件、模块作用域，能用到 createCanvasNode）
  const helperAnchor = 'function workflowNode(';
  const helperHits = original.split(helperAnchor).length - 1;
  // 「以指针为中心放节点」要用画布自己的尺寸规则（nodeWidth / nodeHeight）
  const importAnchor = `import { installNodeFramework } from './nodeFramework';`;
  const importHits = original.split(importAnchor).length - 1;
  if (anchorHits !== 1 || helperHits !== 1 || importHits !== 1) {
    throw new Error(
      `[vendor] 节点搜索建节点出口没对齐：useCanvasNodes 的 effect 锚点命中 ${anchorHits} 次（预期 1 次）、` +
        `函数插入锚点命中 ${helperHits} 次（预期 1 次）、` +
        `nodeFramework 导入锚点命中 ${importHits} 次（预期 1 次）—— 上游可能改了这段写法，请核对`,
    );
  }
  const patched = original
    .split(importAnchor)
    .join(
      `${importAnchor}\n// dsh-aifisher-canvas 追加：新建节点要以指针为中心，尺寸跟画布同一套规则。\nimport { nodeHeight, nodeWidth } from './canvasNodeRules';`,
    )
    .split(helperAnchor)
    .join(NODE_CREATE_BRIDGE_HELPER + helperAnchor)
    .split(NODE_CREATE_BRIDGE_ANCHOR)
    .join(NODE_CREATE_BRIDGE_CODE);
  fs.writeFileSync(target, patched);
  console.log(
    '[vendor] 节点搜索：fisherai:add-canvas-node 建节点出口 1 处（完整 runtime）+ 落点以指针为中心',
  );
}

// ---------------------------------------------------------------- 3.8f-2) 右键菜单建节点也以指针为中心

/**
 * 用户 2026-10-30：「添加节点的时候节点位置不会以鼠标为中心点，主画布和调色画布都有这个问题」。
 *
 * 画布上「添加节点」有两条 vendor 自己的入口：右键菜单直接建（`createNodeOperations.addNode`）、
 * 从端口拖出选择类型（`handleSelectTypeFromMenu` 的 node-connector 分支）。两条都把
 * **左上角**放在菜单坐标上，卡片整个往右下铺开，看起来就不在鼠标上。
 *
 * 这里按画布自己的尺寸规则（canvasNodeRules 的 nodeWidth / nodeHeight，Junction 圆点、文本、
 * ComfyUI 工作流都对得上）反推左上角，让卡片中心落在指针上。
 * 与 3.8f 里搜索面板建节点的那段是同一套语义。
 *
 * agent 的 create 不走这里（`canvasNodeState.createAgentNode` 直接调 createCanvasNode，
 * 显式坐标原样保留），所以对话建节点的落位契约不受影响。
 */
const NODE_CENTER_PATCHES = [
  {
    from: `import { newNodeDimensions } from './nodeCreationDimensions';`,
    to: `import { newNodeDimensions } from './nodeCreationDimensions';
// dsh-aifisher-canvas 追加：建节点要以指针为中心，尺寸跟画布同一套规则
import { nodeHeight, nodeWidth } from './canvasNodeRules';`,
    why: '右键菜单 / 端口拖出建出来的节点也要以指针为中心',
  },
  {
    from: `    const created = createCanvasNode(runtime, type, point, projectId);
    setNodes((nodes) => {`,
    to: `    const created = createCanvasNode(runtime, type, point, projectId);
    // 用户 2026-10-30：「添加节点的时候节点位置不会以鼠标为中心点」
    created.x -= nodeWidth(created) / 2;
    created.y -= nodeHeight(created) / 2;
    setNodes((nodes) => {`,
    why: '右键菜单直接建节点：左上角贴着指针 → 改为中心落在指针上',
  },
  {
    from: `      const created = createCanvasNode(runtime, type, point, projectId);
      const ids = [`,
    to: `      const created = createCanvasNode(runtime, type, point, projectId);
      created.x -= nodeWidth(created) / 2;
      created.y -= nodeHeight(created) / 2;
      const ids = [`,
    why: '端口拖出选择节点类型：同上，中心落在指针上',
  },
];

{
  const file = 'src/stable/nodes/canvasNodeOperations.ts';
  const target = path.join(VENDOR, file);
  if (!fs.existsSync(target)) {
    throw new Error(`[vendor] 建节点落点补丁没对齐：${file} 不存在`);
  }
  let source = fs.readFileSync(target, 'utf8');
  const problems = [];
  for (const patch of NODE_CENTER_PATCHES) {
    const hits = source.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    source = source.split(patch.from).join(patch.to);
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 建节点落点补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  fs.writeFileSync(target, source);
  console.log('[vendor] 建节点落点：右键菜单 / 端口拖出 2 处（卡片中心落在指针上）');
}// ---------------------------------------------------------------- 3.8g) 自配 OpenAI 通道的模型进画布可选清单

/**
 * v1.11「多通道 + 每通道多模型」（用户原话「OpenAI通道我希望可以配置好几个，并且可以选择多条单独模型」）。
 *
 * host 半（src/host/generation/cloudChannels.ts）按**模型名**把请求分发到用户自己配的通道。
 * 名字要出现在画布的模型下拉里，得同时满足两件事：
 *
 *   ① 该名字在 composer 的候选清单里 —— 这条**不用打 vendor 补丁**：
 *      src/canvas-ui/canvas/CloudChannelModels.ts 直接**原地往 IMAGE_MODELS / VIDEO_MODELS /
 *      AUDIO_MODELS / TEXT_MODELS 里追加**合成条目（数组身份不变，于是 canvasComponents 的注入、
 *      stage.tsx 的 models/catalog、连线校验全都自动认它；保存通道时先摘旧的再追加，可重复安装）。
 *      为什么不用「补丁成 [...STATIC, ...global]」：stage.tsx 里那两个目录对象是**模块级常量**，
 *      补 vendor 那四处也救不了它 —— 而请求构造（advancedParams、视频时长）用的正是它。
 *
 *   ② 该名字通过画布下拉的**常用模型白名单** —— 这条必须打补丁：
 *      `canvasModelCatalogPolicy.ts` 的 `COMMON_CANVAS_MODELS` 是模块级 Set（模块求值时固化），
 *      运行时往目录里追加也进不去。所以把过滤函数改成「静态白名单 ∪ 运行时名字集合」，
 *      运行时集合由 CloudChannelModels.ts 装在 `globalThis.__FISHERAI_CHANNEL_MODEL_NAMES__`
 *      上（保存通道后当场刷新，不用重启 DSH、也不用刷新页面）。
 *
 * 锚点断言「恰好命中 1 次」：上游改了写法就报错，不会静默失效。
 */
const CHANNEL_POLICY_PATCH = {
  file: 'src/stable/generation/canvasModelCatalogPolicy.ts',
  from: `export const filterCanvasModelGroups: ModelGroupFilter = (groups) =>
  groups.filter((group) => COMMON_CANVAS_MODELS.has(group.canonicalModel));`,
  to: `export const filterCanvasModelGroups: ModelGroupFilter = (groups) => {
  // dsh-aifisher-canvas：自配 OpenAI 通道勾选的模型走运行时白名单
  // （src/canvas-ui/canvas/CloudChannelModels.ts 安装，vendor 补丁 3.8g 段）。
  const channelNames = (globalThis as any).__FISHERAI_CHANNEL_MODEL_NAMES__;
  return groups.filter(
    (group) =>
      COMMON_CANVAS_MODELS.has(group.canonicalModel) ||
      (channelNames instanceof Set && channelNames.has(group.canonicalModel)),
  );
};`,
  why: '画布下拉只列常用模型白名单里的 canonicalModel，用户自配通道的模型不在里面',
};

{
  const problems = [];
  const target = path.join(VENDOR, CHANNEL_POLICY_PATCH.file);
  if (!fs.existsSync(target)) {
    problems.push(`${CHANNEL_POLICY_PATCH.file}（文件不存在）`);
  } else {
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(CHANNEL_POLICY_PATCH.from).length - 1;
    if (hits !== 1) {
      problems.push(
        `${CHANNEL_POLICY_PATCH.file}: ${CHANNEL_POLICY_PATCH.why} —— 锚点命中 ${hits} 次（预期 1 次）`,
      );
    } else {
      fs.writeFileSync(
        target,
        original.split(CHANNEL_POLICY_PATCH.from).join(CHANNEL_POLICY_PATCH.to),
      );
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 自配通道模型白名单补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log('[vendor] 自配 OpenAI 通道：画布下拉放行运行时模型名 1 处');
}

// ---------------------------------------------------------------- 3.8h) 通道管理面板挂进「设置 → 闭源服务」

/**
 * 设置页是 vendor 用原生 DOM 搭的（`mountSourceSettings` 把卡片 prepend 进
 * `[data-fisherai-settings-page="models"]`）。我们要把「OpenAI 通道」多通道面板也放进去，
 * 但不能改 vendor 的实现 —— 只在它挂完设置页之后多调一次我们自己的挂载函数：
 *
 *   globalThis.__FISHERAI_MOUNT_CLOUD_CHANNELS__(host)
 *
 * 这个全局由画布装配层注册（src/client/canvas/bootstrap.ts 的 installCloudChannelPanel），
 * 面板本体在 src/canvas-ui/canvas/CloudChannelPanel.ts（纯 DOM + Tailwind，不写 React ——
 * 产物里有两份 React 19，往 vendor 的 DOM 里塞另一棵 React 树会踩 #130）。
 *
 * 为什么不写「MutationObserver 等这一页出现」：画布本身是 DOM 变动大户（拖动/缩放节点），
 * 观察整棵文档等于每次变动都扫一遍 DOM。设置页切换分区时外层容器带 key={section}，
 * 那一页会整体重挂 —— 所以这里挂一次就够了，React 卸载时我们的面板跟着一起消失。
 *
 * 锚点断言「恰好命中 1 次」（含缩进，避免撞到同名调用）。
 */
const CLOUD_CHANNEL_PANEL_PATCH = {
  file: 'src/stable/settings/canvasSettings.tsx',
  from: `      else if (section === 'models')
        pageDisposeRef.current = mountSourceSettings(host, createSourceSettingsClient());`,
  to: `      else if (section === 'models') {
        pageDisposeRef.current = mountSourceSettings(host, createSourceSettingsClient());
        // dsh-aifisher-canvas：自配 OpenAI 通道（多通道 + 每通道多模型）面板。
        // 全局由画布装配层注册（bootstrap.ts 的 installCloudChannelPanel）。
        (globalThis as any).__FISHERAI_MOUNT_CLOUD_CHANNELS__?.(host);
      }`,
  why: '把「OpenAI 通道」多通道面板挂进「设置 → 闭源服务」页',
};

{
  const problems = [];
  const target = path.join(VENDOR, CLOUD_CHANNEL_PANEL_PATCH.file);
  if (!fs.existsSync(target)) {
    problems.push(`${CLOUD_CHANNEL_PANEL_PATCH.file}（文件不存在）`);
  } else {
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(CLOUD_CHANNEL_PANEL_PATCH.from).length - 1;
    if (hits !== 1) {
      problems.push(
        `${CLOUD_CHANNEL_PANEL_PATCH.file}: ${CLOUD_CHANNEL_PANEL_PATCH.why} —— 锚点命中 ${hits} 次（预期 1 次）`,
      );
    } else {
      fs.writeFileSync(
        target,
        original.split(CLOUD_CHANNEL_PANEL_PATCH.from).join(CLOUD_CHANNEL_PANEL_PATCH.to),
      );
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 通道面板挂载补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log('[vendor] 自配 OpenAI 通道：设置页挂载点 1 处');
}

// ---------------------------------------------------------------- 3.8k) 画布互动效果开关挂进「设置 → 画布外观」

/**
 * 用户原话（v1.27，2026-10-17）：「现在画布与鼠标没有互动效果，在设置里做一个开关」。
 *
 * 「画布外观」这一页是 vendor 的 React 组件 `CanvasAppearanceSettings`（主题 + 背景图），
 * 页里**没有**任何宿主节点能塞我们自己的 DOM。所以补两条锚点：
 *   ① 在 `<CanvasAppearanceSettings />` 之后再渲染一个
 *      `[data-fisherai-settings-page="appearance"]` 空 div —— 我们自己的面板挂进它；
 *      面板必须是纯 DOM（src/canvas-ui/canvas/CanvasEffectsPanel.ts）：产物里有两份 React 19，
 *      往 vendor 的 React 树里塞第二棵会踩 #130。
 *   ② 这个分区挂页时调 `__FISHERAI_MOUNT_CANVAS_EFFECTS__(host)`（装配层注册，见
 *      src/client/canvas/bootstrap.ts 的 installCanvasEffectsSupport），并把返回的 disposer
 *      记进 pageDisposeRef —— 切分区/关对话框时组件退订，监听器不泄漏。
 *
 * 两条都断言「恰好命中 1 次」：上游改了写法就报错，不会静默失效。
 */
const CANVAS_EFFECTS_PANEL_PATCHES = [
  {
    file: 'src/stable/settings/canvasSettings.tsx',
    from: `            ) : section === 'appearance' ? (
              <CanvasAppearanceSettings />`,
    to: `            ) : section === 'appearance' ? (
              <div className="space-y-6">
                <CanvasAppearanceSettings />
                {/* dsh-aifisher-canvas：「画布互动」开关面板的宿主（原生 DOM，见 CanvasEffectsPanel.ts） */}
                <div ref={hostRef} data-fisherai-settings-page="appearance" />
              </div>`,
    why: '在「画布外观」页里给「画布互动」开关面板留宿主 div',
  },
  {
    file: 'src/stable/settings/canvasSettings.tsx',
    from: `      else if (section === 'local-service')
        pageDisposeRef.current = mountLocalRuntimeSettings(
          host,
          window.__FISHERAI_LOCAL_RUNTIME__ ?? createLocalRuntimeClient(),
        );`,
    to: `      else if (section === 'local-service')
        pageDisposeRef.current = mountLocalRuntimeSettings(
          host,
          window.__FISHERAI_LOCAL_RUNTIME__ ?? createLocalRuntimeClient(),
        );
      else if (section === 'appearance')
        // dsh-aifisher-canvas：画布互动效果开关（挂载点由装配层注册，返回 disposer 交给 pageDisposeRef）
        pageDisposeRef.current =
          (globalThis as any).__FISHERAI_MOUNT_CANVAS_EFFECTS__?.(host) ?? null;`,
    why: '「画布外观」页挂好后把画布互动开关面板挂上去，并接管它的退订',
  },
];

{
  const problems = [];
  for (const patch of CANVAS_EFFECTS_PANEL_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 画布互动开关挂载补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log('[vendor] 画布互动开关：设置页「画布外观」挂载点 2 处');
}

// ---------------------------------------------------------------- 3.8i) 看板头部的两个站外入口整块移除

/**
 * 用户 2026-10-17 原话（附一张看板头部截图，红框里是两个胶囊）：「移除这两个功能」。
 *
 * `projectDashboardChrome` 里的 `resources` 是**两个站外链接**，被注入到项目看板头部
 * （工具栏左边、设置按钮前）：
 *   ① AIFISHER「API 与服务」→ https://api.work-fisher.com/
 *   ② Work-Fisher「教程与案例」→ B 站教学主页
 *
 * 两个都不该在本插件里出现：插件没有 AIFISHER 的服务/账号体系（账号早在 v1.3 就整体移除），
 * 教学主页也不是画布功能 —— 它们只是上游给自己客户端留的导流口，点了就跳出 DSH。
 *
 * 两条一起改，缺一就会出现「数据没了但空 nav 还插在头部」：
 *   ① `resources` 清空（顺带给它一个显式类型，空数组下 for-of 的元素类型才不是 never）；
 *   ② `reconcileProjectDashboard` 里那次 `insertBefore(createResourceLinks(), toolbar)` 删掉
 *      （这是唯一的注入点；`createResourceLinks` 随之成为死代码，留在 vendor 里不影响产物）。
 * 观察者每次 reconcile 都会跑，所以只有同时删掉注入点才算真移除。
 *
 * 每条断言「恰好命中 1 次」：上游改了写法就报错，不会静默失效。
 */
const DASHBOARD_RESOURCE_PATCHES = [
  {
    file: 'src/stable/navigation/projectDashboardChrome.ts',
    from: `const resources = [
  {
    href: 'https://api.work-fisher.com/',
    label: 'AIFISHER',
    description: 'API 与服务',
    accessibleLabel: '打开 AIFISHER 服务',
    image: '/aifisher-mark-white.svg',
    imageClassName: 'fisherai-resource-link__mark',
  },
  {
    href: 'https://space.bilibili.com/17919458?spm_id_from=333.1007.0.0',
    label: 'Work-Fisher',
    description: '教程与案例',
    accessibleLabel: '打开 Work-Fisher 教学主页',
    image: '/community-placeholder.svg',
    imageClassName: 'fisherai-resource-link__avatar',
  },
] as const;`,
    to: `// dsh-aifisher-canvas 覆盖（v1.15，用户原话「移除这两个功能」）：
// 上游在项目看板头部注入两个**站外**入口 —— AIFISHER「API 与服务」(api.work-fisher.com)、
// Work-Fisher「教程与案例」(B 站教学主页)。本插件没有 AIFISHER 的服务/账号体系
// （账号 v1.3 已整体移除），教学主页也不是画布功能，两块一起去掉。
const resources: ReadonlyArray<{
  href: string;
  label: string;
  description: string;
  accessibleLabel: string;
  image: string;
  imageClassName: string;
}> = [];`,
    why: '看板头部的两个站外资源入口（AIFISHER API 与服务 / Work-Fisher 教程与案例）数据清空',
  },
  {
    file: 'src/stable/navigation/projectDashboardChrome.ts',
    from: `  if (!header.querySelector(RESOURCE_LINKS_SELECTOR)) {
    header.insertBefore(createResourceLinks(), toolbar);
  }`,
    to: `  // dsh-aifisher-canvas 覆盖（v1.15）：站外资源入口不再注入 —— 见文件顶部 resources 的说明。
  // 这里是唯一的注入点，删掉它空 nav 也不会出现在看板头部。`,
    why: '看板头部那次 createResourceLinks() 注入调用',
  },
];

{
  const missing = [];
  for (const patch of DASHBOARD_RESOURCE_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      missing.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      missing.push(`${patch.file}: ${patch.why} —— 补丁锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (missing.length > 0) {
    throw new Error(
      `[vendor] 看板站外入口移除补丁没对齐（上游可能改了写法，请核对）：\n  - ${missing.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 看板站外入口移除：${DASHBOARD_RESOURCE_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8j) 多选折叠成一叠（v1.21）
/**
 * 用户原话（2026-10-17）：「多选图片能进行折叠处理（比如原本四张图可以叠成一张，还可以解散）」。
 *
 * 落法（不进 vendor 新文件，三处正则补丁 + 一个全局桥）：
 *   ① canvasApplication.tsx：注册 `window.__FISHERAI_CANVAS_STACK__`（collapse / expand）。
 *      折叠 = 把选中的节点**从文档里摘下来**塞进最上面那张的 `stackItems` —— 于是它不占位置、
 *      不会被框选/拖动/自动排列碰到，存盘后刷新也保持折叠；展开 = 原样放回去并按网格摊开。
 *   ② dialogs/canvasSelectionBounds.tsx：多选工具条加一个「折叠」按钮（只对纯图片多选出现）。
 *   ③ nodes/canvasNodeFrame.tsx：折叠宿主卡后面垫两层「纸」+ 左下角「N 张叠图 · 展开」徽章。
 *
 * 每条断言「恰好命中 1 次」：上游改了写法就报错，不会静默失效。
 */
const STACK_PATCHES = [
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;
    return () => {
      if (window.__FISHERAI_FOCUS_NODES__ === focusNodes) {
        delete window.__FISHERAI_FOCUS_NODES__;
      }
    };
  }, [focusNodes]);`,
    to: `  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;
    return () => {
      if (window.__FISHERAI_FOCUS_NODES__ === focusNodes) {
        delete window.__FISHERAI_FOCUS_NODES__;
      }
    };
  }, [focusNodes]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.21
  // 多选折叠成一叠：选中几个节点 → 收进最上面那张的 stackItems 里（节点从文档里摘下，
  // 所以不占位置、不会被框选/拖动/自动排列碰到；存盘后刷新仍然折叠）。
  // 展开时把这一叠**摊开**摆到宿主右边 —— 否则放回原来的点会又叠在一起，等于没解散。
  React.useEffect(() => {
    type StackNode = CanvasNode & { stackItems?: CanvasNode[] };
    const sizeOf = (node: CanvasNode) => ({
      width: Math.max(160, Number(getNodeWidth(node)) || 300),
      height: Math.max(120, Number(getNodeHeight(node)) || 280),
    });
    const bridge = {
      collapse(ids: readonly string[]) {
        const wanted = [...new Set(ids)];
        if (wanted.length < 2) return;
        const members = wanted
          .map((id) => nodes.find((node) => node.id === id))
          .filter((node): node is StackNode => Boolean(node))
          .sort((a, b) => a.y - b.y || a.x - b.x);
        if (members.length < 2) return;
        const [host, ...rest] = members;
        const carried = Array.isArray(host.stackItems) ? host.stackItems : [];
        const stackItems = [...carried, ...rest.map((node) => ({ ...node }))];
        setNodes((current) =>
          current
            .filter((node) => node.id === host.id || !wanted.includes(node.id))
            .map((node) => (node.id === host.id ? { ...node, stackItems } : node)),
        );
        setSelectedNodeIds([host.id]);
      },
      expand(hostId: string) {
        setNodes((current) => {
          const host = current.find((node) => node.id === hostId) as StackNode | undefined;
          const items = host && Array.isArray(host.stackItems) ? host.stackItems : [];
          if (!host || !items.length) return current;
          const known = new Set(current.map((node) => node.id));
          // 复制粘贴出来的副本：stackItems 里的 id 还指着原节点 —— 撞了就换新 id，
          // 叠内互相引用也一起改（否则展开等于把原图又放一遍）
          const remap = new Map<string, string>();
          const restored = items.flatMap((item) => {
            if (!item || typeof item.id !== 'string') return [];
            const nextId = known.has(item.id) ? createId() : item.id;
            if (nextId !== item.id) remap.set(item.id, nextId);
            known.add(nextId);
            return [{ ...item, id: nextId }];
          });
          const stripped = current.map((node) =>
            node.id === hostId ? { ...node, stackItems: undefined } : node,
          );
          if (!restored.length) return stripped;
          const cellWidth = Math.max(300, ...restored.map((node) => sizeOf(node).width));
          const cellHeight = Math.max(280, ...restored.map((node) => sizeOf(node).height));
          const hostSize = sizeOf(host);
          const baseX = host.x + hostSize.width + 80;
          const placed = restored.map((node, index) => ({
            ...node,
            parentIds: Array.isArray(node.parentIds)
              ? node.parentIds.map((id: string) => remap.get(id) ?? id)
              : node.parentIds,
            x: baseX + Math.floor(index / 2) * (cellWidth + 24),
            y: host.y + (index % 2) * (cellHeight + 24),
          }));
          return [...stripped, ...placed];
        });
      },
    };
    (window as unknown as { __FISHERAI_CANVAS_STACK__?: typeof bridge }).__FISHERAI_CANVAS_STACK__ =
      bridge;
    return () => {
      const scope = window as unknown as { __FISHERAI_CANVAS_STACK__?: typeof bridge };
      if (scope.__FISHERAI_CANVAS_STACK__ === bridge) scope.__FISHERAI_CANVAS_STACK__ = undefined;
    };
  }, [nodes, setNodes, setSelectedNodeIds, getNodeWidth, getNodeHeight, createId]);`,
    why: '多选折叠/展开的全局桥（画布的 nodes 状态只有这里够得着）',
  },
  {
    file: 'src/stable/dialogs/canvasSelectionBounds.tsx',
    from: `    accent = '#3b82f6',
    borderColor = isSelected ? accent : '#444';`,
    to: `    accent = '#3b82f6',
    borderColor = isSelected ? accent : '#444';
  // dsh-aifisher-canvas v1.21：纯图片多选时，多选工具条上给一个「折叠」（叠成一张，可随时解散）
  const stackableTypes = new Set(['Image', 'Upload Image']);
  const canCollapseStack =
    selectedNodes.length > 1 &&
    selectedNodes.every((node) => stackableTypes.has(String(node.type || '')));`,
    why: '多选工具条要判断「这组选中是不是纯图片」',
  },
  {
    file: 'src/stable/dialogs/canvasSelectionBounds.tsx',
    from: `          {onCreateCollage && (
            <button
              onClick={onCreateCollage}`,
    to: `          {canCollapseStack && (
            <button
              data-fisherai-collapse-stack="true"
              title={'把选中的图片叠成一张（节点上的「展开」可以随时解散）'}
              onClick={() => window.__FISHERAI_CANVAS_STACK__?.collapse(selectedNodes.map((node) => node.id))}
              className={
                'bg-[var(--af-input)] border border-[var(--af-border-control)] hover:bg-[var(--af-surface-raised)] text-[var(--af-text)] text-sm px-4 py-2.5 rounded-[12px] flex items-center gap-2 transition-colors'
              }
            >
              <svg
                width={'16'}
                height={'16'}
                viewBox={'0 0 24 24'}
                fill={'none'}
                stroke={'currentColor'}
                strokeWidth={'2'}
              >
                <rect x={'4'} y={'7'} width={'16'} height={'14'} rx={'2'} />
                <path d={'M4 7 24 24M8 4 4 7M12 3 8 4'} />
              </svg>
              {'折叠'}
            </button>
          )}
          {onCreateCollage && (
            <button
              onClick={onCreateCollage}`,
    why: '多选工具条的「折叠」按钮（拼图/排列/打组那一排）',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: `  const width = dependencies.getWidth(data),
    height = dependencies.getHeight(data),
    zoom = validZoom(props.zoom),
    inverse = 1 / zoom;`,
    to: `  const width = dependencies.getWidth(data),
    height = dependencies.getHeight(data),
    zoom = validZoom(props.zoom),
    inverse = 1 / zoom,
    // dsh-aifisher-canvas v1.21：这张卡里叠着几张（>0 时卡后面垫纸 + 左下角给「展开」徽章）
    stackCount = Array.isArray(data.stackItems) ? (data.stackItems as unknown[]).length : 0;`,
    why: '折叠宿主卡要数出自己叠了几张',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: `      <div className="relative group/nodecard flex flex-col items-center">
        <div`,
    to: `      <div className="relative group/nodecard flex flex-col items-center">
        {stackCount > 0 && (
          <>
            <div
              data-fisherai-stack-layer="2"
              aria-hidden="true"
              className="absolute inset-0 rounded-lg border border-[var(--af-border-control)] bg-[var(--af-surface-raised)] shadow-2xl"
              style={{ transform: 'translate(16px, 16px) rotate(2.4deg)' }}
            />
            <div
              data-fisherai-stack-layer="1"
              aria-hidden="true"
              className="absolute inset-0 rounded-lg border border-[var(--af-border-control)] bg-[var(--af-surface-raised)] shadow-2xl"
              style={{ transform: 'translate(8px, 8px) rotate(1.2deg)' }}
            />
          </>
        )}
        <div`,
    why: '折叠宿主卡的「一叠纸」视觉效果',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: `          {props.children}
        </div>`,
    to: `          {props.children}
          {stackCount > 0 && (
            <div
              data-fisherai-stack-badge="true"
              role="button"
              tabIndex={0}
              aria-label={\`展开 \${stackCount + 1} 张叠图\`}
              title={\`这一叠有 \${stackCount + 1} 张，展开后摊在旁边\`}
              className="absolute left-2 bottom-2 z-[60] flex items-center gap-1.5 rounded-full border border-[var(--af-border-control)] bg-[var(--af-input)] px-2 py-1 text-[10px] font-semibold text-[var(--af-text)] shadow-xl pointer-events-auto"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                window.__FISHERAI_CANVAS_STACK__?.expand(data.id);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                event.stopPropagation();
                window.__FISHERAI_CANVAS_STACK__?.expand(data.id);
              }}
            >
              <span>{\`\${stackCount + 1} 张叠图\`}</span>
              <span className="text-[var(--af-info)]">展开</span>
            </div>
          )}
        </div>`,
    why: '折叠宿主卡左下角的「N 张叠图 · 展开」徽章',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: `  return component ? React.createElement(component, props) : null;
}`,
    to: `  return component ? React.createElement(component, props) : null;
}

declare global {
  interface Window {
    /** dsh-aifisher-canvas v1.21：多选折叠成一叠（canvasApplication 里注册）。 */
    __FISHERAI_CANVAS_STACK__?: {
      collapse(ids: readonly string[]): void;
      expand(hostId: string): void;
    };
  }
}`,
    why: '折叠桥的 window 类型声明',
  },
];

{
  const missing = [];
  for (const patch of STACK_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      missing.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      missing.push(`${patch.file}: ${patch.why} —— 补丁锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (missing.length > 0) {
    throw new Error(
      `[vendor] 多选折叠补丁没对齐（上游可能改了写法，请核对）：\n  - ${missing.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 多选折叠（叠图）：${STACK_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8o) 叠图「切换」按钮（v1.37）
/**
 * 用户原话（2026-10-17，附一张叠了 3 张图的画布截图）：「给这种折叠起来的图添加一个切换按钮」。
 *
 * v1.21 的折叠只给了「展开」一条路：卡上永远只看得见宿主那一张，想看下面那两张就得先展开
 * （节点摊回画布）→ 看完再重新多选 + 折叠。这里的「切换」= **不展开**也能翻看这一叠：
 *
 *   ① canvasApplication.tsx：给 `__FISHERAI_CANVAS_STACK__` 桥加一个 `rotate(hostId, step)`，
 *      它只做一件事 —— 把「纯函数算好的下一个宿主节点」替换进当前 nodes（只有这个 effect 够得着
 *      setNodes）。算法本身在 `src/canvas-ui/canvas/CanvasStack.ts`（可回归、可单测），
 *      通过装配层注册的 `window.__FISHERAI_STACK_ROTATE__` 拿进来。
 *   ② nodes/canvasNodeFrame.tsx：左下角那枚「N 张叠图 · 展开」徽章扩成一条控制条 ——
 *      `N 张叠图` + **`切换 2/3`** + `展开`。切换按钮走 `rotate(id, ±1)`（Shift+点击 = 上一张），
 *      `data-fisherai-stack-controls / -switch / -badge` 三个属性给回归与真机探针用。
 *   ③ 同一个文件：给窗口桥补 `rotate` 与 `__FISHERAI_STACK_ROTATE__` 的类型声明。
 *
 * 为什么不是「只换渲染」：切换要真的换内容（标题/提示词/结果图一起走），否则「看到第 2 张、
 * 点生成却发出第 1 张的提示词」—— 那正是 v1.34 刚修掉的那类串味。壳字段（id/位置/连线/尺寸）
 * 一律不动，所以连线、生成结果、任务队列都还指着同一个节点，卡也不会跳。
 *
 * 每条断言「恰好命中 1 次」：上游改了写法就报错，不会静默失效。
 */
const STACK_SWITCH_PATCHES = [
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `          return [...stripped, ...placed];
        });
      },
    };`,
    to: `          return [...stripped, ...placed];
        });
      },
      // dsh-aifisher-canvas v1.37：叠内「切换」—— 在不展开的前提下把叠在下面的某一张提成宿主卡。
      // 算法在 src/canvas-ui/canvas/CanvasStack.ts（纯函数，装配层注册成 __FISHERAI_STACK_ROTATE__）；
      // 这里只负责把它算出来的新宿主替换进当前 nodes —— 只有这个 effect 够得着 setNodes。
      rotate(hostId: string, step?: number) {
        const rotate = (
          window as unknown as {
            __FISHERAI_STACK_ROTATE__?: (node: CanvasNode, step?: number) => CanvasNode;
          }
        ).__FISHERAI_STACK_ROTATE__;
        if (typeof rotate !== 'function') return;
        setNodes((current) =>
          current.map((node) => (node.id === hostId ? rotate(node as CanvasNode, step) : node)),
        );
      },
    };`,
    why: '折叠桥加 rotate（叠内切换）',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: `    // dsh-aifisher-canvas v1.21：这张卡里叠着几张（>0 时卡后面垫纸 + 左下角给「展开」徽章）
    stackCount = Array.isArray(data.stackItems) ? (data.stackItems as unknown[]).length : 0;`,
    to: `    // dsh-aifisher-canvas v1.21：这张卡里叠着几张（>0 时卡后面垫纸 + 左下角给「展开」徽章）
    stackCount = Array.isArray(data.stackItems) ? (data.stackItems as unknown[]).length : 0,
    // dsh-aifisher-canvas v1.37：这一叠现在显示第几张（「切换」按钮上的 2/3 就是它）
    stackPosition = (() => {
      const total = stackCount + 1;
      const raw = Number((data as { stackPosition?: unknown }).stackPosition);
      return Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) % total : 0;
    })();`,
    why: '折叠宿主卡要知道自己现在显示第几张',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: `          {stackCount > 0 && (
            <div
              data-fisherai-stack-badge="true"
              role="button"
              tabIndex={0}
              aria-label={\`展开 \${stackCount + 1} 张叠图\`}
              title={\`这一叠有 \${stackCount + 1} 张，展开后摊在旁边\`}
              className="absolute left-2 bottom-2 z-[60] flex items-center gap-1.5 rounded-full border border-[var(--af-border-control)] bg-[var(--af-input)] px-2 py-1 text-[10px] font-semibold text-[var(--af-text)] shadow-xl pointer-events-auto"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                window.__FISHERAI_CANVAS_STACK__?.expand(data.id);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                event.stopPropagation();
                window.__FISHERAI_CANVAS_STACK__?.expand(data.id);
              }}
            >
              <span>{\`\${stackCount + 1} 张叠图\`}</span>
              <span className="text-[var(--af-info)]">展开</span>
            </div>
          )}`,
    to: `          {stackCount > 0 && (
            <div
              data-fisherai-stack-controls="true"
              data-fisherai-stack-total={stackCount + 1}
              data-fisherai-stack-position={stackPosition + 1}
              className="absolute left-2 bottom-2 z-[60] flex items-center gap-1 whitespace-nowrap rounded-full border border-[var(--af-border-control)] bg-[var(--af-input)] p-1 text-[10px] font-semibold text-[var(--af-text)] shadow-xl pointer-events-auto"
              onPointerDown={(event) => event.stopPropagation()}
            >
              <span className="px-1 text-[var(--af-text-secondary)]">{\`\${stackCount + 1} 张叠图\`}</span>
              <button
                type="button"
                data-fisherai-stack-switch="true"
                aria-label={\`切换叠图（当前第 \${stackPosition + 1}/\${stackCount + 1} 张，点击看下一张）\`}
                title={\`切换显示这一叠里的下一张；Shift+点击 = 上一张（当前第 \${stackPosition + 1}/\${stackCount + 1} 张）\`}
                className="flex items-center gap-1 rounded-full border border-[var(--af-border-control)] bg-[var(--af-surface)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--af-text)] hover:bg-[var(--af-surface-raised)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--af-info)] pointer-events-auto"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  window.__FISHERAI_CANVAS_STACK__?.rotate(data.id, event.shiftKey ? -1 : 1);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  event.stopPropagation();
                  window.__FISHERAI_CANVAS_STACK__?.rotate(data.id, event.shiftKey ? -1 : 1);
                }}
              >
                <span>{'切换'}</span>
                <span className="text-[var(--af-info)]">{\`\${stackPosition + 1}/\${stackCount + 1}\`}</span>
              </button>
              <button
                type="button"
                data-fisherai-stack-badge="true"
                aria-label={\`展开 \${stackCount + 1} 张叠图\`}
                title={\`这一叠有 \${stackCount + 1} 张，展开后摊在旁边\`}
                className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold text-[var(--af-info)] hover:bg-[var(--af-surface-raised)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--af-info)] pointer-events-auto"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  window.__FISHERAI_CANVAS_STACK__?.expand(data.id);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  event.stopPropagation();
                  window.__FISHERAI_CANVAS_STACK__?.expand(data.id);
                }}
              >
                <span>{'展开'}</span>
              </button>
            </div>
          )}`,
    why: '折叠宿主卡左下角：N 张叠图 + 切换 N/M + 展开（v1.37）',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: `    __FISHERAI_CANVAS_STACK__?: {
      collapse(ids: readonly string[]): void;
      expand(hostId: string): void;
    };`,
    to: `    __FISHERAI_CANVAS_STACK__?: {
      collapse(ids: readonly string[]): void;
      expand(hostId: string): void;
      /** v1.37：叠内切换（step 缺省 = 下一张，-1 = 上一张，环形）。 */
      rotate(hostId: string, step?: number): void;
    };
    /** v1.37：叠内切换的纯逻辑（src/canvas-ui/canvas/CanvasStack.ts，装配层注册）。 */
    __FISHERAI_STACK_ROTATE__?: (node: unknown, step?: number) => unknown;`,
    why: '折叠桥补 rotate / 纯逻辑全局的类型声明',
  },
];

{
  const problems = [];
  for (const patch of STACK_SWITCH_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 补丁锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 叠图切换补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 叠图切换（切换按钮）：${STACK_SWITCH_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8i) 新节点的默认模型要跟着用户配的通道走

/**
 * v1.31（用户原话「新建节点的时候默认模型不是我配置好的」）。
 *
 * 上游 `createCanvasNode` 明明已经把「模型目录里的第一个模型」写进 `model` / `imageModel`：
 *
 *   const image = runtime.imageModels[0];            // 本插件里 = 用户通道勾选的模型
 *   ... createFresh({ model: image?.name, imageModel: image?.name, ... })
 *
 * 但 `createFresh` 接着调 `applyFreshCanvasNodeDefaults`，后者**无条件**把这两个字段覆盖成
 * 上游内置的 `GPT Image 2 · API` / `Seedance 2.5 Standard · API`。本插件没有这两条后端
 * （走的是自配 OpenAI 通道 / 方舟直连 / 本地 ComfyUI），于是新节点一建出来就是一条打不通的
 * 模型：点生成 → `501 CLOUD_NOT_CONFIGURED`（实测：POST /api/aifisher/canvas/generate-image
 * 带 `imageModel: "GPT Image 2 · API"` 就回这条）。
 *
 * 改法：调用方给了模型就尊重它，只有上游原生的 `GPT Image 2`（不带 `· API`）仍然换成 `· API`
 * 那条，没给才兜底。渠道表的「通道模型排在最前」在 src/canvas-ui/canvas/CloudChannelModels.ts，
 * 两边合起来才等于「新节点默认就是我在设置里勾的那个模型」。
 */
const FRESH_MODEL_PATCHES = [
  {
    file: 'src/stable/nodes/nodeFramework.ts',
    from: `function applyFreshCanvasNodeDefaults(candidate: Record<string, unknown>): Record<string, unknown> {`,
    to: `/**
 * dsh-aifisher-canvas：全新节点该用哪个模型。
 *
 * 调用方（createCanvasNode）已经填好「目录里的第一个模型」——在本插件里那就是用户自己
 * 通道勾选的模型；这里再无条件覆盖，新节点就会落回上游内置的 GPT Image 2 · API，
 * 而本插件没有那条后端（点生成只会 501）。所以给了就尊重，只有上游原生名才换成 · API 那条。
 */
function freshCanvasModel(
  candidate: Record<string, unknown>,
  key: 'imageModel' | 'videoModel',
  fallback: string,
): string {
  const explicit = candidate[key];
  if (typeof explicit === 'string') {
    const trimmed = explicit.trim();
    if (trimmed && trimmed !== NATIVE_DEFAULT_IMAGE_MODEL) return trimmed;
  }
  return fallback;
}

function applyFreshCanvasNodeDefaults(candidate: Record<string, unknown>): Record<string, unknown> {`,
    why: '新节点默认模型的解析入口',
  },
  {
    file: 'src/stable/nodes/nodeFramework.ts',
    from: `  if (type === 'image') {
    return {
      ...candidate,
      model: DEFAULT_CANVAS_IMAGE_MODEL,
      imageModel: DEFAULT_CANVAS_IMAGE_MODEL,
      resolution: '1K',
    };
  }`,
    to: `  if (type === 'image') {
    const imageModel = freshCanvasModel(candidate, 'imageModel', DEFAULT_CANVAS_IMAGE_MODEL);
    return {
      ...candidate,
      model: imageModel,
      imageModel,
      resolution: candidate.resolution || '1K',
    };
  }`,
    why: '新 Image 节点无条件覆盖 imageModel',
  },
  {
    file: 'src/stable/nodes/nodeFramework.ts',
    from: `  if (type === 'video') {
    return {
      ...candidate,
      model: DEFAULT_CANVAS_VIDEO_MODEL,
      videoModel: DEFAULT_CANVAS_VIDEO_MODEL,
      resolution: '720p',
    };
  }`,
    to: `  if (type === 'video') {
    const videoModel = freshCanvasModel(candidate, 'videoModel', DEFAULT_CANVAS_VIDEO_MODEL);
    return {
      ...candidate,
      model: videoModel,
      videoModel,
      resolution: candidate.resolution || '720p',
    };
  }`,
    why: '新 Video 节点无条件覆盖 videoModel',
  },
];

{
  const problems = [];
  for (const patch of FRESH_MODEL_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 新节点默认模型补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 新节点默认模型跟着通道走：${FRESH_MODEL_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8q) 新节点默认用「上一次生成任务那个模型」

/**
 * v1.40（用户原话「我刚建完一个节点后需要我再次调整模型，可不可以改成新的节点会默认使用
 * 上一次生成任务所使用的模型」）。
 *
 * 3.8i 之后新节点的默认模型是**模型目录的第一个**（= 用户通道里的第一条模型）。用户实际用法是
 * 在第二款/第三个通道的模型之间来回切，于是每建一个节点都要再调一次下拉。
 *
 * 这里把「上一次用的模型」接进两处（记忆本身在浏览器半 src/canvas-ui/canvas/CanvasLastModel.ts，
 * 装配层注册成 window 上的两个回调，vendor 只读它们，不引入新依赖）：
 *
 *   ① `createCanvasNode`：建节点前按 kind（image/video/audio/text）问一次
 *      `__FISHERAI_LAST_MODEL__(kind, names)`。它**只返回还留在目录里的名字**
 *      （通道被删 / 取消勾选 / 改名就返回空串），拿到空串照旧回落到 `models[0]` ——
 *      绝不能把节点写成一条打不通的模型，那正是 3.8i 修掉的「默认模型点生成 501」。
 *   ② 记的两处入口：
 *      · `updateCanvasNode`：用户在节点上换模型（画布下拉 / composer 的 changeComposerModel 都会
 *        走到这里，patch 里带 imageModel/videoModel/audioModel/textModel）；
 *      · `canvasGeneration.handleGenerate`：真发起一次生成任务时的 modelName（用户嘴里的口径；
 *        它也是唯一能覆盖「节点上的模型是程序设的、没经过下拉」的路径）。
 *
 * 两条都 try/catch 包住：记忆层坏掉最多是「默认模型又回到目录第一个」，不能拦住建节点/改模型/生成。
 */
const LAST_MODEL_PATCHES = [
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: `  const image = runtime.imageModels[0],
    video = runtime.videoModels[0];
  const audio = runtime.audioModels[0],
    text = runtime.textModels[0];`,
    to: `  // dsh-aifisher-canvas（v1.40）：新建节点的默认模型 = **上一次生成任务用过的那个模型**。
  // 记忆在浏览器半（src/canvas-ui/canvas/CanvasLastModel.ts），装配层把它注册成
  // globalThis.__FISHERAI_LAST_MODEL__(kind, names)：只返**还留在目录里**的名字，
  // 通道被删 / 取消勾选 / 改名就返回空 —— 这里照旧回落到目录第一个模型。
  const freshModel = (models: Model[], kind: string): Model | undefined => {
    const pick = (
      globalThis as {
        __FISHERAI_LAST_MODEL__?: (kind: string, names: string[]) => string;
      }
    ).__FISHERAI_LAST_MODEL__;
    if (typeof pick === 'function') {
      try {
        const remembered = pick(kind, models.map((entry) => entry.name));
        const hit = remembered ? models.find((entry) => entry.name === remembered) : undefined;
        if (hit) return hit;
      } catch {
        // 记忆层坏了不能拦住建节点
      }
    }
    return models[0];
  };
  const image = freshModel(runtime.imageModels, 'image'),
    video = freshModel(runtime.videoModels, 'video');
  const audio = freshModel(runtime.audioModels, 'audio'),
    text = freshModel(runtime.textModels, 'text');`,
    why: '新节点默认模型的取值口',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    // 锚点只取这一行：3.7a 的「扩图档位护栏（v1.126）」会紧接着它插入一段判断，
    // 原来带 `if (updated.type === 'ComfyUI' …)` 那行的两行锚点在完整重生成时命中 0 次，
    // 整条 vendor 流水线会直接抛错（2026-12-12 实测：`pnpm build` 卡在这一段）。
    from: `  const updated = { ...original, ...patch };`,
    to: `  const updated = { ...original, ...patch };
  // dsh-aifisher-canvas（v1.40）：在节点上换模型就把这个模型记成「下一次新建节点的默认模型」。
  // 按字段名反推 kind 就够了（imageModel / videoModel / audioModel / textModel）。
  const rememberModel = (
    globalThis as {
      __FISHERAI_REMEMBER_MODEL__?: (kind: string, name: string) => void;
    }
  ).__FISHERAI_REMEMBER_MODEL__;
  if (typeof rememberModel === 'function') {
    const chosen: Array<[string, unknown]> = [
      ['image', patch.imageModel],
      ['video', patch.videoModel],
      ['audio', patch.audioModel],
      ['text', patch.textModel],
    ];
    for (const [kind, value] of chosen) {
      const name = typeof value === 'string' ? value.trim() : '';
      if (!name) continue;
      try {
        rememberModel(kind, name);
      } catch {
        // 记忆层坏了不能拦住改模型
      }
    }
  }`,
    why: '换模型时没有记账',
  },
  {
    file: 'src/stable/generation/canvasGeneration.ts',
    from: `        const catalog =
          node.type === 'Image'`,
    to: `        // dsh-aifisher-canvas（v1.40）：这一次生成任务用的模型就是「上一次生成任务所使用的模型」，
        // 记下来给新建节点当默认值（节点上换过模型还没点生成时，updateCanvasNode 那条也会记）。
        if (modelName) {
          const rememberModel = (
            globalThis as {
              __FISHERAI_REMEMBER_MODEL__?: (kind: string, name: string) => void;
            }
          ).__FISHERAI_REMEMBER_MODEL__;
          if (typeof rememberModel === 'function') {
            try {
              rememberModel(node.type.toLowerCase(), modelName);
            } catch {
              // 记忆层坏了不能拦住生成
            }
          }
        }
        const catalog =
          node.type === 'Image'`,
    why: '发起生成时不记模型',
  },
];

{
  const problems = [];
  for (const patch of LAST_MODEL_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 上一次生成模型记忆补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 新节点默认用上一次的模型：${LAST_MODEL_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8r) 项目归档（导出 / 导入，v1.42）

/**
 * v1.42，用户 2026-10-18 原话：「在无限画布面板做一个项目导出导入的功能」。
 *
 * host 侧早就有 `GET /workflows/<id>/backup` 与 `POST /workflows/restore`（v1.1 补的），
 * 但**画布上没有任何入口**：导出只有 agent 桥那一条（`projectRuntime.download`），
 * 导入埋在品牌下拉的「导入项目 JSON」里、且直接弹一个 file input —— 导入完有没有成功、
 * 素材带没带过来，用户一概看不见。这次补一个真面板（`src/canvas-ui/canvas/CanvasProjectArchive.tsx`），
 * 顺手补两条 host 接口（规模预览 / 直接落盘导出）。
 *
 * vendor 侧只需要三件事（别的一律放装配层与 src/canvas-ui）：
 *
 *   ① `canvasApplication.tsx` 挂一个 `fisherai:open-project` 监听 —— 导入成功后要「切到新项目」，
 *      而 `openProject`（loadProject + setView）只在这个组件里。面板那边派发事件即可。
 *   ② `canvasApplication.tsx` 给 Controls 多喂一个 `projectId` —— 面板要按 id 读规模/导出，
 *      上游只把 workflowId 喂给了 SidePanels。
 *   ③ `projectDashboardChrome.ts` 在项目看板头部注入「导入项目」按钮（和已有的「设置」按钮同款）：
 *      看板视图里 Controls 槽位根本没渲染，导入入口只能在这儿。按钮只调装配层注册的
 *      `window.__FISHERAI_PROJECT_ARCHIVE__.importFromPicker()`，不引新依赖。
 *
 * 每条锚点断言「恰好命中 1 次」：上游改了写法就报错，不会静默失效。
 */
const PROJECT_ARCHIVE_PATCHES = [
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `  React.useEffect(() => {
    const ke = () => setSettingsOpen(true);
    return (
      window.addEventListener('fisherai:open-settings', ke),
      () => window.removeEventListener('fisherai:open-settings', ke)
    );
  }, [setSettingsOpen]);`,
    to: `  React.useEffect(() => {
    const ke = () => setSettingsOpen(true);
    return (
      window.addEventListener('fisherai:open-settings', ke),
      () => window.removeEventListener('fisherai:open-settings', ke)
    );
  }, [setSettingsOpen]);
  // dsh-aifisher-canvas（v1.42）：项目归档（导出/导入）面板导入完成后，靠这个事件把新项目切过来。
  // 面板与 host 都在装配层/浏览器半，只有 openProject 在组件内部（它要 loadProject + setView）。
  // 依赖写空数组：openProject 每次渲染都是新函数，但它的闭包只用到稳定 setter，
  // 抓第一份就够；写成 [openProject] 会在每次渲染时反复解绑/重绑窗口监听。
  React.useEffect(() => {
    const openProjectEvent = (event: Event) => {
      const id = (event as CustomEvent<{ id?: unknown }>).detail?.id;
      if (typeof id !== 'string' || !id) return;
      void openProject(id);
    };
    window.addEventListener('fisherai:open-project', openProjectEvent);
    return () => window.removeEventListener('fisherai:open-project', openProjectEvent);
  }, []);`,
    why: '项目归档面板导入后没法切到新项目（缺 fisherai:open-project 监听）',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `      React.createElement(Controls, {
        key: 'controls',
        view,`,
    to: `      React.createElement(Controls, {
        key: 'controls',
        view,
        // dsh-aifisher-canvas（v1.42）：项目归档面板要按 id 读规模 / 导出。
        // 上游只把 workflowId 喂给了 SidePanels，Controls 槽位拿不到。
        projectId: workflowId || void 0,`,
    why: 'Controls 槽位拿不到当前项目 id（项目归档面板读规模用）',
  },
  {
    file: 'src/stable/navigation/projectDashboardChrome.ts',
    from: `const SETTINGS_BUTTON_SELECTOR = '[data-fisherai-dashboard-settings="true"]';`,
    to: `const SETTINGS_BUTTON_SELECTOR = '[data-fisherai-dashboard-settings="true"]';
// dsh-aifisher-canvas（v1.42）：项目看板头部的「导入项目」按钮（幂等 reconcile 用）
const IMPORT_PROJECT_SELECTOR = '[data-fisherai-project-import="true"]';`,
    why: '看板头部「导入项目」按钮的选择器没定义',
  },
  {
    file: 'src/stable/navigation/projectDashboardChrome.ts',
    from: `  button.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('fisherai:open-settings'));
  });
  return button;
}`,
    to: `  button.addEventListener('click', () => {
    window.dispatchEvent(new CustomEvent('fisherai:open-settings'));
  });
  return button;
}

/**
 * dsh-aifisher-canvas（v1.42）：项目看板头部的「导入项目」按钮。
 *
 * 用户 2026-10-18 原话：「在无限画布面板做一个项目导出导入的功能」。导入逻辑在
 * src/canvas-ui（CanvasProjectArchive.ts：选文件 → host restore → 打开新项目 → 弹回执），
 * 这里属于 vendor 半 —— 两个模块实例，所以只通过装配层注册的 window 桥
 * \`__FISHERAI_PROJECT_ARCHIVE__.importFromPicker()\` 触发；桥还没装好时退回派发
 * \`fisherai:project-import\` 事件（装配层同样监听它）。
 *
 * 不自己造 file input：导入完的「打开新项目 + 回执提示」都在画布那一侧，
 * 两边各做一半会变成「导入了但看起来什么都没发生」。
 */
function createImportProjectButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'fisherai-dashboard-settings';
  button.dataset.fisheraiProjectImport = 'true';
  button.setAttribute('aria-label', '导入项目');
  button.title = '导入项目备份（.fisherai 含素材 / 旧版 .json 文档）';

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M12 4v10M8 8l4-4 4 4M5 16v3a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);

  const label = document.createElement('span');
  label.className = 'fisherai-dashboard-settings__label';
  label.textContent = '导入项目';
  button.append(svg, label);
  button.addEventListener('click', () => {
    const bridge = (
      window as unknown as {
        __FISHERAI_PROJECT_ARCHIVE__?: {
          importFromPicker?: (options?: { open?: boolean }) => void;
        };
      }
    ).__FISHERAI_PROJECT_ARCHIVE__;
    if (bridge && typeof bridge.importFromPicker === 'function') {
      bridge.importFromPicker();
      return;
    }
    window.dispatchEvent(new CustomEvent('fisherai:project-import'));
  });
  return button;
}`,
    why: '看板头部没有「导入项目」按钮',
  },
  {
    file: 'src/stable/navigation/projectDashboardChrome.ts',
    from: `  if (!toolbar.querySelector(SETTINGS_BUTTON_SELECTOR)) {
    const newProject = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === '新建项目',
    );
    toolbar.insertBefore(createSettingsButton(), newProject ?? null);
  }`,
    to: `  if (!toolbar.querySelector(SETTINGS_BUTTON_SELECTOR)) {
    const newProject = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === '新建项目',
    );
    toolbar.insertBefore(createSettingsButton(), newProject ?? null);
  }
  // dsh-aifisher-canvas（v1.42）：「导入项目」按钮（在「新建项目」左边、设置按钮右边）。
  // 观察者每次 reconcile 都会跑，所以这里必须按 data 属性幂等判断。
  if (!toolbar.querySelector(IMPORT_PROJECT_SELECTOR)) {
    const newProject = Array.from(toolbar.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === '新建项目',
    );
    toolbar.insertBefore(createImportProjectButton(), newProject ?? null);
  }`,
    why: '看板头部没有把「导入项目」按钮插进工具栏',
  },
  {
    file: 'src/stable/navigation/projectDashboardChrome.ts',
    from: `  document.querySelectorAll(SETTINGS_BUTTON_SELECTOR).forEach((element) => element.remove());`,
    to: `  document.querySelectorAll(SETTINGS_BUTTON_SELECTOR).forEach((element) => element.remove());
  document.querySelectorAll(IMPORT_PROJECT_SELECTOR).forEach((element) => element.remove());`,
    why: '卸载时没有清掉「导入项目」按钮',
  },
];

{
  const problems = [];
  for (const patch of PROJECT_ARCHIVE_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 项目归档补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 项目归档（导出/导入）：${PROJECT_ARCHIVE_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8s) 「项目数据目录」挂进「设置 → 存储」（v1.43）

/**
 * v1.43，用户 2026-10-18 原话：「设置里添加项目自定义缓存目录」。
 *
 * 「存储」这一页由 vendor 的 `mountMediaDownloadSettings(host, …)` 挂一张卡（下载目录），
 * `host` 就是 JSX 里那个 `<div ref={hostRef} data-fisherai-settings-page="storage" />`。
 * 我们只在这行之后**再挂一张卡**（原生 DOM，见 src/canvas-ui/canvas/CanvasDataDirPanel.ts），
 * 并把两边的 disposer 串起来交给 pageDisposeRef —— 切分区/关对话框时一起退订。
 *
 * 为什么必须串：vendor 那一行是 `pageDisposeRef.current = mountMediaDownloadSettings(...)`，
 * 直接再赋一次会把下载目录面板的 disposer 冲掉（它会一直挂在 DOM 里，下次进存储页会出现两张卡）。
 *
 * 锚点断言「恰好命中 1 次」。
 */
const DATA_DIR_PANEL_PATCHES = [
  {
    file: 'src/stable/settings/canvasSettings.tsx',
    from: `      else if (section === 'storage')
        pageDisposeRef.current = mountMediaDownloadSettings(host, installMediaDownloadFileName());`,
    to: `      else if (section === 'storage') {
        // dsh-aifisher-canvas（v1.43）：「项目数据目录（缓存）」面板挂在下载目录那张卡下面。
        // 两边的 disposer 都要留着 —— 只赋一个会漏掉另一个（切页后会留下孤儿面板）。
        const disposeDownload = mountMediaDownloadSettings(host, installMediaDownloadFileName());
        const disposeDataDir =
          (globalThis as any).__FISHERAI_MOUNT_DATA_DIR__?.(host) ?? null;
        pageDisposeRef.current = () => {
          disposeDownload();
          disposeDataDir?.();
        };
      }`,
    why: '「存储」页里没有「项目数据目录」面板的挂载点',
  },
];

{
  const problems = [];
  for (const patch of DATA_DIR_PANEL_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 项目数据目录面板补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 项目数据目录（设置 → 存储）：${DATA_DIR_PANEL_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8t) 切刀（Ctrl + 右键拖拽切开连线，v1.49）

/**
 * v1.49，用户 2026-10-19 原话：
 *   「现在做一个新功能，像blender一样按住ctrl加鼠标右键切换到切刀工具，划过的线会断开连接」。
 *
 * 两处改动：
 *   ① **连线 `<g>` 上补三个身份属性**。断线要的是 `(parentId, childId, portIndex)` 这组真身份，
 *      而 vendor 只给了 `data-edge-key`（`<parent>-<child>-<port>` 用 `-` 拼起来）——
 *      节点 id 里也可能有 `-`，拆错就会断开**别的**线。属性化之后读的人不用猜。
 *   ② **画布应用里挂 `__FISHERAI_CANVAS_KNIFE__.cut(edges)`**：只有这里握着 `setNodes` 与
 *      连接适配器（双击断线走的就是同一个 `adapter.disconnect`），所以「真断开」只能落在这一层。
 *      与 v1.37 叠图切换、v1.38 扩图是同一套分工：手势/几何/预览在
 *      `src/client/canvas/knife.ts`（装配层，读渲染出来的 `<path>` 采样），
 *      这里只留「够得着 nodes」的那一层薄壳。
 *
 * 撤销 / 脏标记不用额外写：`setNodes` 之后既有的 nodes 变更 effect 会 push 历史并置 dirty，
 * 与双击断线完全同一条路径。
 *
 * 每条锚点断言命中次数：上游改了写法就报错，不会静默失效。
 */
const KNIFE_PATCHES = [
  {
    file: 'src/stable/canvas/canvasEdges.tsx',
    from: `            data-edge-key={\`\${edge.parentId}-\${edge.childId}-\${edge.portIndex}\`}
`,
    to: `            data-edge-key={\`\${edge.parentId}-\${edge.childId}-\${edge.portIndex}\`}
            data-fisherai-edge-parent-id={edge.parentId}
            data-fisherai-edge-child-id={edge.childId}
            data-fisherai-edge-port-index={edge.portIndex}
`,
    why: '连线上没有可读的「父/子/端口」身份，切刀就只能猜 data-edge-key（会断错线）',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;`,
    to: `  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.49
  // 切刀（Ctrl + 右键拖拽）：把「被划过的连线」真的断开。
  // 手势/几何在 src/client/canvas/knife.ts（从渲染出来的 <path> 采样，命中后再来这里）；
  // 只有这里够得着 setNodes 与连接适配器，所以桥只做一件事：拿一串连线身份去断开。
  // 双击断线走的就是同一个 adapter.disconnect，撤销/脏标记由既有的 nodes 变更 effect 照旧处理。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_KNIFE__?: {
        cut(
          edges: ReadonlyArray<{ parentId: string; childId: string; portIndex?: number }>,
        ): number;
      };
    };
    const bridge = {
      cut(edges: ReadonlyArray<{ parentId: string; childId: string; portIndex?: number }>) {
        const adapter = window.__FISHERAI_CANVAS_CONNECTIONS__;
        if (!adapter || !Array.isArray(edges) || edges.length === 0) return 0;
        let next = getNodes();
        let cut = 0;
        for (const identity of edges) {
          if (!identity || typeof identity.parentId !== 'string' || typeof identity.childId !== 'string')
            continue;
          const updated = adapter.disconnect(next, {
            parentId: identity.parentId,
            childId: identity.childId,
            portIndex: typeof identity.portIndex === 'number' ? identity.portIndex : undefined,
          });
          if (updated !== next) {
            next = updated;
            cut += 1;
          }
        }
        if (!cut) return 0;
        flushSync(() => {
          setNodes(next);
          setSelectedConnection(null);
        });
        return cut;
      },
    };
    holder.__FISHERAI_CANVAS_KNIFE__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_KNIFE__ === bridge) holder.__FISHERAI_CANVAS_KNIFE__ = undefined;
    };
  }, [getNodes, setNodes, setSelectedConnection]);
  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;`,
    why: '画布应用里没有「按连线身份断开」的桥，切刀切完只能画个样子',
  },
];

{
  const problems = [];
  for (const patch of KNIFE_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 切刀补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 切刀（Ctrl + 右键）：${KNIFE_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8j) 别把 host 说清楚了的错误再改写掉

/**
 * v1.31（用户报「生图失败」时节点上只写着「权限被拒绝。请检查 API Key 配置。」）。
 *
 * host 半（`cloudGenerationRouter`）对 403 会拼一句能照做的话，例如
 *
 *   云端通道「Fisher」生成失败（HTTP 403）：{"code":"insufficient_user_quota",
 *   "message":"用户额度不足，无法预扣 ¥0.048752"}（通道「Fisher」的账户余额/额度不足 ——
 *   到该服务商的充值页充完值再试；这条 403 是端点侧拒绝，与画布、与密钥格式都无关。）
 *
 * `generationClient` 已经把 `error` + `hint` 拼好后抛出来了，但上游这里只要看到消息里出现
 * `403` 就把整句换成「权限被拒绝。请检查 API Key 配置。」—— 余额不足被说成密钥配错，
 * 用户只会去翻 Key。所以：host 给的详细消息原样显示，只对没有上下文的干巴错误保留兜底。
 */
const HOST_MESSAGE_PATCH = {
  file: 'src/stable/generation/canvasGeneration.ts',
  from: `        const message = /permission_denied|\\b403\\b/i.test(failure.message)
          ? '权限被拒绝。请检查 API Key 配置。'
          : failure.message || '生成任务失败';`,
  to: `        const rawMessage = failure.message || '生成任务失败';
        // dsh-aifisher-canvas：host 半给的「HTTP 状态 + 上游原话 + 可操作 hint」原样显示
        // （403 里最常见的是额度不足，不是密钥错）。
        const hostDetailed = /^云端(通道|模型)/.test(rawMessage);
        const message =
          !hostDetailed && /permission_denied|\\b403\\b/i.test(rawMessage)
            ? '权限被拒绝。请检查 API Key 配置。'
            : rawMessage;`,
  why: '上游把含 403 的错误一律改写成「请检查 API Key」，把余额不足误导成密钥配错',
};

{
  const target = path.join(VENDOR, HOST_MESSAGE_PATCH.file);
  const problems = [];
  if (!fs.existsSync(target)) {
    problems.push(`${HOST_MESSAGE_PATCH.file}（文件不存在）`);
  } else {
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(HOST_MESSAGE_PATCH.from).length - 1;
    if (hits !== 1) {
      problems.push(
        `${HOST_MESSAGE_PATCH.file}: ${HOST_MESSAGE_PATCH.why} —— 锚点命中 ${hits} 次（预期 1 次）`,
      );
    } else {
      fs.writeFileSync(target, original.split(HOST_MESSAGE_PATCH.from).join(HOST_MESSAGE_PATCH.to));
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 错误文案补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log('[vendor] 生成失败文案：host 的详细原因不再被改写成「请检查 API Key」1 处');
}

// ---------------------------------------------------------------- 3.8l) 参考素材别带缓存戳

/**
 * v1.32（用户截图里节点上写着「参考素材读不出来：…/images/media-f3e89ede.png?t=1792243183952」）。
 *
 * 因果链是这样的：画布的结果 URL 由上游 `withTimestamp()` 挂了一个缓存戳
 * （`?t=<毫秒>`，纯粹是给 `<img>` 破缓存用的）；这个 URL 又正好是**下一张图的参考素材**
 * ——`inputMedia()` / `imageReferences()` 原样把它塞进请求体的 `imageBase64`；host 半按
 * 「URL = 素材身份」解析，查询串被当成文件名的一部分 → `existsSync` 落空 → 报读不出来。
 * 「AI 高清放大」那条也一样（`imageBase64: [source.resultUrl]`）。
 *
 * host 半的真修法在 `mediaStore.parseMediaUrlRef`（一律先 `new URL(rawUrl, 占位 origin)`
 * 只取 pathname）。这里再做一层：缓存戳只服务于显示，不该进请求体。两半都改的原因是
 * **生效方式不同** —— 画布产物是 no-store，刷新页面即生效；host 半要重启 DSH。
 *
 * 只对本插件自己的素材 URL 动手：公网签名直链（例如方舟 24h 链接、FisherAI 回传的直链）
 * 的查询串是签名的一部分，动了就 403。
 */
const CACHE_STAMP_PATCHES = [
  {
    file: 'src/stable/generation/canvasGenerationRequests.ts',
    from: `/** Resolve the selected workflow output, preserving its media type and port. */
export function inputMedia(`,
    to: `/**
 * dsh-aifisher-canvas：把「显示用缓存戳」从素材 URL 上摘掉。
 *
 * 节点上存的是 \`.../media-x.png?t=1792243183952\`（withTimestamp 加的），而它同时是
 * 下一张图的参考素材；host 按路径找文件时查询串会被算进文件名。只摘本插件素材 URL 的，
 * 公网签名直链的查询串是签名的一部分，不能动。
 */
export function withoutCacheStamp(url: string | undefined): string | undefined {
  if (typeof url !== 'string' || !url) return url;
  if (url.startsWith('data:') || url.startsWith('blob:')) return url;
  if (!url.includes('/api/aifisher/canvas/media/') && !url.includes('/library/media/')) return url;
  const cut = url.search(/[?#]/);
  return cut < 0 ? url : url.slice(0, cut);
}
/** Resolve the selected workflow output, preserving its media type and port. */
export function inputMedia(`,
    why: '参考素材 URL 上的缓存戳清理函数',
  },
  {
    file: 'src/stable/generation/canvasGenerationRequests.ts',
    from: `    return {
      kind: output?.mediaKind ?? port?.mediaKind ?? 'unknown',
      url: output?.url,
      value: output?.value,
    };`,
    to: `    return {
      kind: output?.mediaKind ?? port?.mediaKind ?? 'unknown',
      url: withoutCacheStamp(output?.url),
      value: output?.value,
    };`,
    why: '工作流输出端口当参考素材时也带缓存戳',
  },
  {
    file: 'src/stable/generation/canvasGenerationRequests.ts',
    from: `    url:
      text(kind === 'video' ? source.networkUrl || source.resultUrl : source.resultUrl) ||
      undefined,`,
    to: `    url:
      withoutCacheStamp(
        text(kind === 'video' ? source.networkUrl || source.resultUrl : source.resultUrl),
      ) || undefined,`,
    why: '图片/视频/音频节点的结果 URL 当参考素材时带缓存戳',
  },
  {
    file: 'src/stable/media/canvasImageUpscale.ts',
    from: `import { generateImage } from '../generation/generationClient';`,
    to: `import { generateImage } from '../generation/generationClient';
import { withoutCacheStamp } from '../generation/canvasGenerationRequests';`,
    why: 'AI 高清放大也要用缓存戳清理函数',
  },
  {
    file: 'src/stable/media/canvasImageUpscale.ts',
    from: `          imageBase64: [source.resultUrl],`,
    to: `          imageBase64: [withoutCacheStamp(source.resultUrl) ?? source.resultUrl],`,
    why: 'AI 高清放大把带缓存戳的结果 URL 当参考图',
  },
];

{
  const problems = [];
  for (const patch of CACHE_STAMP_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 参考素材缓存戳补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 参考素材摘掉显示用缓存戳：${CACHE_STAMP_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8m) 提示词别把上游谱系串成一条
//
/**
 * v1.34（用户报「提示词输入出现污染问题，前面的提示词会输入到后边的提示词」）。
 *
 * 上游 `buildPrompt` 收集提示词时是**沿 parentIds 一路往上爬**的：把整条上游谱系里
 * 所有非空正文的 Text 节点都捞出来，按 y/x 拼成一段，再拼上本节点自己的 prompt。
 *
 * 于是一条再普通不过的改图链就会串味：
 *
 *   Text（整段场景描述） → 图片 A → 图片 B（输入框里只写了「修复一下，人物出现了三条腿」）
 *
 * B 的输入框里只有那句话，真正发出去的却是「整段场景描述 + 那句话」。证据在素材库侧车：
 * `media/<项目>/images/<文件>.json` 里 B 那条 resultUrl 的 `prompt` 字段就是拼接后的全文。
 * 模型拿着完整场景描述整张重画，改图越改越坏。
 *
 * 真机口径应该是「输入框里显示什么，就只发什么」（同步链路 `resolveConnectedText` 的注释
 * 写的也是「只把**第一个直接连入**的 Text 节点作为实时文本源」，两处语义本来就该一致）。
 * 所以这里把上行遍历砍成**只看直接父节点**，不再递归祖辈。
 *
 * 直连的文本节点照旧生效（把它接在提示词槽上仍然是标准用法），只是不再「隔空继承」。
 */
const PROMPT_LINEAGE_PATCH = {
  file: 'src/stable/generation/generationScheduler.ts',
  from: `      const visited = new Set<string>();
      const upstreamTextNodes = new Map<string, GenerationPromptNode>();

      const pending = [...(node.parentIds ?? [])];
      while (pending.length) {
        const nodeId = pending.pop()!;
        if (visited.has(nodeId)) continue;
        visited.add(nodeId);
        const candidate = nodesById.get(nodeId);
        if (!candidate) continue;
        if (candidate.type.toLowerCase() === 'text' && text(candidate.textContent)) {
          upstreamTextNodes.set(candidate.id, candidate);
        }
        for (const parentId of candidate.parentIds ?? []) pending.push(parentId);
      }`,
  to: `      const upstreamTextNodes = new Map<string, GenerationPromptNode>();

      // dsh-aifisher-canvas（v1.34）：上游文本只认**直接连入**的那一层，不再顺着 parentIds 爬谱系。
      // 爬谱系会把「前面那个节点的提示词」并进这一条请求 —— 用户报的提示词污染就是它：
      // 文本节点 → 图片 A → 图片 B（改图）时，B 的输入框里只有「修复一下，人物出现了三条腿」，
      // 真正发出去的却是整段场景描述 + 这句子（素材库侧车 JSON 的 prompt 就是证据），
      // 模型照着重画一遍，改图越改越坏。原则：输入框里显示什么，这里就只发什么。
      const pending = [...(node.parentIds ?? [])];
      while (pending.length) {
        const nodeId = pending.pop()!;
        const candidate = nodesById.get(nodeId);
        if (!candidate || candidate.id === node.id) continue;
        if (candidate.type.toLowerCase() === 'text' && text(candidate.textContent)) {
          upstreamTextNodes.set(candidate.id, candidate);
        }
      }`,
  why: '提示词沿上游谱系继承（前面节点的正文被并进后面节点的请求）',
};

{
  const target = path.join(VENDOR, PROMPT_LINEAGE_PATCH.file);
  const problems = [];
  if (!fs.existsSync(target)) {
    problems.push(`${PROMPT_LINEAGE_PATCH.file}（文件不存在）`);
  } else {
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(PROMPT_LINEAGE_PATCH.from).length - 1;
    if (hits !== 1) {
      problems.push(
        `${PROMPT_LINEAGE_PATCH.file}: ${PROMPT_LINEAGE_PATCH.why} —— 锚点命中 ${hits} 次（预期 1 次）`,
      );
    } else {
      fs.writeFileSync(
        target,
        original.split(PROMPT_LINEAGE_PATCH.from).join(PROMPT_LINEAGE_PATCH.to),
      );
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 提示词谱系补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log('[vendor] 提示词只认直接连入的文本节点（不再沿谱系继承）1 处');
}

// ---------------------------------------------------------------- 3.8p) 扩图（v1.38 / v1.39）：移除 AI 高清放大，先出画面再接生成节点

/**
 * 用户原话（2026-10-17 v1.38，附一张图片节点工具条截图，指着 HD 那个按钮）：
 *   「把这个功能移除，替换成扩图功能；还有一点，这里的功能点击生成后模型走的是之前的通道。
 *    做一个调整，点击生成后不直接生图，先输出一个空的图像生成节点，填好提示词，
 *    由我来点击最后的生成」。
 * 用户原话（2026-10-17 v1.39，附两张参考图：一张带「目标比例 / 原图位置 / 延展内容」的扩图面板，
 * 一张画布上「原图 → 扩图画面 → 扩图 · 21:9」的节点链）：
 *   「图像扩图参考以上参考图，先输出一张图，再接入图像生成节点」。
 *
 * 四段改动：
 *   ① **AI 高清放大（SeedVR2 / RunningHub 国内站）整条拆掉**：`canvasImageUpscale` 的 hook
 *      调用连模型目录里那条 `SeedVr2ImageProvider` 一起删。它点了直接生图，而且只用一条
 *      写死的旧通道（要另外绑 RH 的 Key，本插件也没有这条后端）。
 *   ② **「角度 / 全景图」不再自动生成**：这两处原来建完草稿就 `void handleGenerate(...)`，
 *      于是用户还没看见节点、没挑模型，图就已经发出去了 —— 而且用的是上游写死的那条
 *      Relay 低价版（`imageAngleDraft` 里 find 'workfisher-image-g-v2.5-lowprice'）。
 *      现在只落节点（补丁 3.9 段覆盖的 `imageAngleDraft.ts` 负责改成「跟着用户通道走」）。
 *   ③ **扩图的第一段（v1.39）**：工具条调 `__FISHERAI_CANVAS_OUTPAINT__.create()`，
 *      这个桥先调装配层的 `prepare()` 把原图画成「扩图画面」，落盘素材库，
 *      再建「扩图画面」（真实图片）+「扩图 · 比例」（空生成节点、参考图 = 扩图画面）。
 *   ④ 真正画像素在 `src/client/canvas/bootstrap.ts`、算法在 `src/canvas-ui/canvas/CanvasOutpaint.ts`；
 *      这里只留「够得着 setNodes」的那一层壳 —— 与 v1.37 叠图切换同一套分工。
 *
 * 每条锚点都断言命中次数：上游改了写法就报错，不会静默失效。
 */
const OUTPAINT_PATCHES = [
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `import { useCanvasImageUpscale } from '../media/canvasImageUpscale';
`,
    to: '',
    why: 'AI 高清放大的 hook 连同 import 一起离开画布应用',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `  const handleUpscaleImage = useCanvasImageUpscale(React, {
    projectId: workflowId || undefined,
    enabled: view === 'canvas',
    getNodes,
    setNodes,
    select: setSelectedNodeIds,
  });`,
    to: `  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.39
  // 扩图桥：先把原图画成一张「扩图画面」存进素材库，再落两张节点
  //   ①「扩图画面」= 真实图片（Upload Image），原图按目标比例/九宫格位置摆好，其余留白；
  //   ②「扩图 · 比例」= 空生成节点（提示词已填、模型 = 用户通道模型、status=idle），
  //      参考图连的是那张扩图画面。
  // 像素由装配层画（window.__FISHERAI_OUTPAINT__.prepare，见 src/client/canvas/bootstrap.ts），
  // 算法在 src/canvas-ui/canvas/CanvasOutpaint.ts；这个 effect 只负责「存图 + setNodes 那一层」，
  // 因为只有 canvasApplication 够得着 createAgentNode / setNodes。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_OUTPAINT__?: {
        create(
          sourceId: string,
          options?: { ratio?: string; anchor?: string; content?: string },
        ): Promise<{
          ok: boolean;
          id?: string;
          compositeId?: string;
          url?: string;
          prompt?: string;
          model?: string;
          error?: string;
        }>;
      };
    };
    const bridge = {
      async create(
        sourceId: string,
        options?: { ratio?: string; anchor?: string; content?: string },
      ) {
        if (!workflowId || view !== 'canvas') return { ok: false, error: '请先打开项目。' };
        const source = getNodes().find((node) => node.id === sourceId);
        if (!source) return { ok: false, error: '找不到这张图片，请刷新后重试。' };
        const builder = (window as unknown as {
          __FISHERAI_OUTPAINT__?: {
            prepare(
              node: unknown,
              options?: { ratio?: string; anchor?: string; content?: string },
            ): Promise<{
              dataUrl: string;
              plan: {
                compositePatch: Record<string, unknown>;
                draftPatch: Record<string, unknown>;
                positions: {
                  composite: { x: number; y: number };
                  draft: { x: number; y: number };
                };
              };
            }>;
          };
        }).__FISHERAI_OUTPAINT__;
        if (!builder || typeof builder.prepare !== 'function')
          return { ok: false, error: '扩图模块还没装配好，请刷新页面后重试。' };
        let prepared: Awaited<ReturnType<typeof builder.prepare>>;
        try {
          prepared = await builder.prepare(source, options);
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : '生成扩图画面失败。',
          };
        }
        if (!prepared || typeof prepared.dataUrl !== 'string' || !prepared.plan)
          return { ok: false, error: '扩图画面没画出来，请重试。' };
        // 「扩图画面」先落素材库：借的是 host 现成的 dataURL 落盘接口（与图片标注同一条）。
        const localSource =
          typeof source.resultUrl === 'string' &&
          source.resultUrl.startsWith('/api/aifisher/canvas/media/')
            ? source.resultUrl
            : undefined;
        let assetUrl = '';
        try {
          const response = await fetch('/api/aifisher/canvas/media/images/annotation', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectId: workflowId,
              dataUrl: prepared.dataUrl,
              sourceUrl: localSource,
              mode: 'draw',
            }),
          });
          const body = (await response.json()) as { asset?: { url?: unknown }; error?: unknown };
          if (!response.ok) {
            throw new Error(typeof body?.error === 'string' ? body.error : '扩图画面保存失败。');
          }
          assetUrl = typeof body?.asset?.url === 'string' ? body.asset.url : '';
          if (!assetUrl) throw new Error('素材库没有返回扩图画面的地址。');
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : '扩图画面保存失败。' };
        }
        // 两张节点：先「扩图画面」，再「扩图 · 比例」（空图，生成留给用户在节点上点）。
        const composite = createAgentNode(
          'Upload Image',
          prepared.plan.positions.composite,
          workflowId,
        );
        const compositeWidth = Number((composite as unknown as { width?: unknown }).width);
        const draftPoint = {
          x:
            Number(prepared.plan.positions.composite.x) +
            (Number.isFinite(compositeWidth) && compositeWidth > 0 ? compositeWidth : 360) +
            80,
          y: Number(prepared.plan.positions.composite.y),
        };
        const draft = createAgentNode('Image', draftPoint, workflowId);
        let next = configureAgentNode([...getNodes(), composite], composite.id, {
          ...prepared.plan.compositePatch,
          resultUrl: assetUrl,
          resultUrls: [assetUrl],
        } as never);
        next = configureAgentNode([...next, draft], draft.id, prepared.plan.draftPatch as never);
        next = connectAgentNodes(next, composite.id, draft.id);
        const connected = next.find((node) => node.id === draft.id);
        if (!connected || !(connected.parentIds ?? []).includes(composite.id))
          return {
            ok: false,
            error: '当前图像模型不支持参考图：请先在模型下拉里选一个支持图生图的模型。',
          };
        flushSync(() => {
          setNodes(next);
          setSelectedNodeIds([draft.id]);
        });
        return {
          ok: true,
          id: draft.id,
          compositeId: composite.id,
          url: assetUrl,
          prompt: String(prepared.plan.draftPatch.prompt ?? ''),
          model: String(prepared.plan.draftPatch.imageModel ?? ''),
        };
      },
    };
    holder.__FISHERAI_CANVAS_OUTPAINT__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_OUTPAINT__ === bridge)
        holder.__FISHERAI_CANVAS_OUTPAINT__ = undefined;
    };
  }, [
    workflowId,
    view,
    createAgentNode,
    configureAgentNode,
    connectAgentNodes,
    getNodes,
    setNodes,
    setSelectedNodeIds,
  ]);`,
    why: 'AI 高清放大整条拆掉，换成扩图桥（先出扩图画面，再接图像生成节点）',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `        onResizeImage: handleStartResize,
        onUpscaleImage: handleUpscaleImage,
`,
    to: `        onResizeImage: handleStartResize,
`,
    why: '工具条不再有「AI 高清放大」入口，这个回调也就不该再传下去',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `            void handleGenerate(result.id);
`,
    to: '',
    expect: 2,
    why: '「生成全景图 / 角度」建完草稿不再自动生图（用户要自己点最后的生成）',
  },
  {
    file: 'src/config/modelConfig.ts',
    from: `    {
        name: 'SeedVR2 高清放大 · RH',
        description: '图片工具栏专用；按 RH 云端应用公开字段接入，使用应用默认放大设置。费用以 RunningHub 账单为准。',
        provider: 'SeedVr2ImageProvider', source: 'runninghub', canonicalModel: 'SeedVR2',
        timeEstimate: '20min', maxConcurrent: 1, useProxy: false, maxInputs: 1,
        supportedReferenceTypes: ['image'], supportedImageFormats: ['png', 'jpeg', 'webp'],
        maxImageSizeMb: 30, resolutions: ['Auto'], aspectRatios: ['Auto'], cost: undefined,
        imageModes: [{ label: '高清放大', value: 'image-to-image', allowedInputs: { image: 1 } }],
        endpoint: { 'image-to-image': { url: 'https://www.runninghub.cn/task/openapi/ai-app/run', model: '2097920992202022914' } },
        advancedParams: [],
    },
`,
    to: '',
    why: 'AI 高清放大（SeedVR2/RH）这条模型条目整体移除',
  },
  {
    file: 'src/stable/dialogs/panoramaGenerate.tsx',
    from: `            {error || 'GPT2.5 低价版 · 自动连接原图，生成结果保留为新图片。'}`,
    to: `            {error || '会新建一个图片节点（提示词已填、原图已连上），生成由你在节点上点。'}`,
    why: '全景图面板不再宣称走「GPT2.5 低价版」，也不再假装会自动出图',
  },
  {
    file: 'src/stable/dialogs/panoramaGenerate.tsx',
    from: `            label="生成全景图"`,
    to: `            label="创建全景图节点"`,
    why: '全景图按钮语义变成「只建节点」',
  },
  {
    file: 'src/stable/dialogs/canvasImageAngle.tsx',
    from: `                : 'GPT2.5 低价版 · 自动连接原图，按账户实际用量计费。')}`,
    to: `                : '会新建一个角度节点（参数已填、原图已连上），生成由你在节点上点。')}`,
    why: '角度面板不再宣称走「GPT2.5 低价版」，也不再假装会自动出图',
  },
  {
    file: 'src/stable/dialogs/canvasImageAngle.tsx',
    from: `            label={editing ? '应用设置' : '生成新角度'}`,
    to: `            label={editing ? '应用设置' : '创建角度节点'}`,
    why: '角度按钮语义变成「只建节点」',
  },
];

{
  const problems = [];
  for (const patch of OUTPAINT_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const expected = patch.expect ?? 1;
    const hits = original.split(patch.from).length - 1;
    if (hits !== expected) {
      problems.push(
        `${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 ${expected} 次）`,
      );
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 扩图补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 扩图 / 移除高清放大：${OUTPAINT_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8u) 文本节点的正文别落进「提示词」框（v1.50）

/**
 * 用户报障（2026-10-19）：「发现一个问题，它生成的内容不在文本里，反而在提示词里」。
 *
 * 画布对 Text 节点有**两个文本字段**：
 *   - `textContent`：节点大画布区里的「正文」（用户眼里的文本）；
 *   - `prompt`：「转换模板」（节点下方生成面板里的提示词框），只在发起大模型请求时
 *     与正文拼接（generationScheduler.buildPrompt：上游文本 + 正文 + 模板）。
 * 而 agent 控制通道的 create 只认一个 `prompt` 字段，executor 又原样写进 `node.prompt`
 * —— 于是 agent 建的文本节点，文字全出现在提示词框里、正文一片空白；接给下游时
 * buildPrompt 只认 textContent，这个节点等于没接上。
 *
 * 口径（与用户直觉一致）：
 *   ① create：只给 prompt → 当正文（写 textContent，prompt 留空）；
 *      同时给 text + prompt → text 是正文、prompt 是转换模板；
 *   ② update：只给 prompt → 改写正文；显式 text → 改正文（prompt 不动）。
 * `text` 两个字段都进 validCanvasControl 的白名单（否则指令会被判 INVALID）。
 */
const TEXT_NODE_BODY_PATCHES = [
  {
    file: 'src/stable/agent/canvasControlExecutor.ts',
    from: `          node.title = operation.title || '';
          node.prompt = operation.prompt || '';`,
    to: `          node.title = operation.title || '';
          // dsh-aifisher-canvas：Text 节点的正文是 textContent，prompt 是「转换模板」。
          // 混用会让 agent 写入的文字出现在提示词框里、正文一片空白（下游也读不到）。
          // ① 只给 prompt → 当正文；② 显式 text → 正文 + prompt 作模板。
          if (node.type === 'Text') {
            if (typeof operation.text === 'string') {
              node.textContent = operation.text;
              node.prompt = operation.prompt || '';
            } else {
              node.textContent = operation.prompt || '';
              node.prompt = '';
            }
          } else {
            node.prompt = operation.prompt || '';
          }`,
    why: 'create 把所有类型的 prompt 一律写进 node.prompt，文本节点的正文被落在提示词框',
  },
  {
    file: 'src/stable/agent/canvasControlExecutor.ts',
    from: `          } else if (operation.kind === 'update') next.nodes[index] = { ...next.nodes[index], ...operation.patch };`,
    to: `          } else if (operation.kind === 'update') {
            const current = next.nodes[index];
            const fields: Partial<CanvasNode> & { text?: string } = { ...operation.patch };
            if (typeof fields.text === 'string') {
              // 显式 text：正文写入 textContent；prompt 留给转换模板。
              if (current.type === 'Text') fields.textContent = fields.text;
              delete fields.text;
            } else if (current.type === 'Text' && typeof fields.prompt === 'string') {
              // 只给 prompt（旧口径）：当正文改，避免同样落进提示词框。
              fields.textContent = fields.prompt;
              fields.prompt = '';
            }
            next.nodes[index] = { ...current, ...fields };
          }`,
    why: 'update 的 prompt 打在 Text 节点上同样错了字段（正文 vs 转换模板）',
  },
  {
    file: 'src/shared/canvasControlProtocol.js',
    from: `const patch = value => exact(value, ['title', 'prompt', 'x', 'y']) && Object.keys(value).length > 0
  && Object.entries(value).every(([key, entry]) => ['x', 'y'].includes(key) ? coordinate(entry)
    : typeof entry === 'string' && entry.length <= (key === 'prompt' ? Infinity : 500));`,
    to: `const patch = value => exact(value, ['title', 'prompt', 'text', 'x', 'y']) && Object.keys(value).length > 0
  && Object.entries(value).every(([key, entry]) => ['x', 'y'].includes(key) ? coordinate(entry)
    : typeof entry === 'string' && entry.length <= (['prompt', 'text'].includes(key) ? Infinity : 500));`,
    why: 'update patch 要能带 text（文本节点的正文），否则指令被判 INVALID',
  },
  {
    file: 'src/shared/canvasControlProtocol.js',
    from: `    if (op.kind === 'create') return exact(op, ['kind', 'ref', 'type', 'x', 'y', 'title', 'prompt'])`,
    to: `    if (op.kind === 'create') return exact(op, ['kind', 'ref', 'type', 'x', 'y', 'title', 'prompt', 'text'])`,
    why: 'create 要能带 text（正文），否则正文与 prompt 模板混用没有出口',
  },
  {
    file: 'src/shared/canvasControlProtocol.js',
    from: `      && (op.prompt === undefined || typeof op.prompt === 'string');`,
    to: `      && (op.prompt === undefined || typeof op.prompt === 'string')
      && (op.text === undefined || typeof op.text === 'string');`,
    why: 'create.text 的类型校验（长度不限，与 prompt 同口径）',
  },
  {
    file: 'src/shared/canvasControlProtocol.d.ts',
    from: `  | { kind: 'create'; ref: string; type: 'Image' | 'Video' | 'Audio' | 'Text'; x: number; y: number; title?: string; prompt?: string }
  | { kind: 'update'; nodeId: string; patch: { title?: string; prompt?: string; x?: number; y?: number } }`,
    to: `  | { kind: 'create'; ref: string; type: 'Image' | 'Video' | 'Audio' | 'Text'; x: number; y: number; title?: string; prompt?: string; text?: string }
  | { kind: 'update'; nodeId: string; patch: { title?: string; prompt?: string; text?: string; x?: number; y?: number } }`,
    why: '类型也要认 text，否则 executor 里 operation.text 通不过 tsc',
  },
];

{
  const problems = [];
  for (const patch of TEXT_NODE_BODY_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 文本节点正文补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 文本节点正文：${TEXT_NODE_BODY_PATCHES.length} 处（正文 → textContent）`);
}

// ---------------------------------------------------------------- 3.8v) 生成批次确认卡（v1.58）

/**
 * DSH 版把上游「画布内 Agent 面板」整块压掉了（`CanvasShell` 的 SUPPRESS_VENDOR_AGENT_CSS），
 * 而「确认本批生成与费用」那张卡正好画在那个面板里 —— 于是 Agent 准备的批次停在
 * awaiting-approval，界面上**没有任何地方能按确认**，v1.57 的推送链路永远等不到批次收口。
 *
 * 桥只做一件事：把 `canvasCreation` 控制器挂到 window，由
 * `src/canvas-ui/canvas/CanvasGenerationBatches.tsx` 在画布图层里画确认卡。
 * **只挂对象、不新增协议动作** —— `approve` 仍然只有页面里的 UI 能调，`canvas_control`
 * 拿不到，审批红线不动。
 *
 * 为什么挂在 `restore(activeProjectId)` 的 effect 后面：`canvasCreation` 在切项目时会被
 * useMemo 重建，卡片组件自己会按全局实例比对重订阅（见 CanvasGenerationBatches 的注释）。
 */
const GENERATION_BATCHES_PATCHES = [
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `  React.useEffect(() => {
    if (activeProjectId) void canvasCreation.restore(activeProjectId).catch(() => {});
  }, [activeProjectId, canvasCreation]);`,
    to: `  React.useEffect(() => {
    if (activeProjectId) void canvasCreation.restore(activeProjectId).catch(() => {});
  }, [activeProjectId, canvasCreation]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.58
  // 生成批次的确认 UI 在 DSH 版里被压掉了（上游那块卡在 canvasAgentPanel 里）。
  // 把控制器挂到 window，由 src/canvas-ui/canvas/CanvasGenerationBatches.tsx 画确认卡。
  // 只暴露对象，不新增任何 canvas 协议动作 —— approve 仍然只有页面里的 UI 能调。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_GENERATION_BATCHES__?: typeof canvasCreation;
    };
    holder.__FISHERAI_CANVAS_GENERATION_BATCHES__ = canvasCreation;
    return () => {
      if (holder.__FISHERAI_CANVAS_GENERATION_BATCHES__ === canvasCreation) {
        holder.__FISHERAI_CANVAS_GENERATION_BATCHES__ = undefined;
      }
    };
  }, [canvasCreation]);`,
    why: '画布把生成批次控制器交出来（确认卡是 DSH 版唯一的审批入口）',
  },
];

{
  const problems = [];
  for (const patch of GENERATION_BATCHES_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 生成批次确认卡补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 生成批次确认卡：${GENERATION_BATCHES_PATCHES.length} 处（控制器挂 window）`);
}

// ---------------------------------------------------------------- 3.8w) 视频生成历史（v1.64）

/**
 * 用户原话（2026-10-23）：「仿照图像生成历史记录，做视频生成历史记录功能」。
 *
 * 参照物是图片节点：每次生成都把新结果**并进** `resultUrls`，节点头部一枚「历史 N」，
 * 点开摊出前面那些（下载 / 设为主图）。视频侧以前是**每次覆盖**：
 *   · `generation/canvasGeneration.ts` 的 Video 分支直接 `resultUrls: urls`；
 *   · `generation/generationRecovery.ts` 只在 `result.type === 'image'` 时合并历史。
 * 于是一条几十秒、几毛钱的视频重跑一次，上一条就永远回不来了。
 *
 * 这里只做**接线**（三处一行改写 + 一个共用小函数），合并/换位/文案的算法全在
 * `src/canvas-ui/canvas/CanvasVideoHistory.ts`（回归在构建产物上直接验），
 * 经装配层挂的 `__FISHERAI_VIDEO_RESULT_HISTORY__` 桥调用；桥没装时退回旧行为，不阻断生成。
 */
const VIDEO_HISTORY_PATCHES = [
  {
    file: 'src/stable/generation/canvasGeneration.ts',
    from: `          } else if (node.type === 'Video') {
            const metadata = await runtime.inspectVideo(urls[0]).catch(() => ({}));
            patch = { resultUrl: urls[0], resultUrls: urls, lastFrame: undefined,
              resultAspectRatio: undefined, naturalWidth: undefined, naturalHeight: undefined, ...metadata };
          } else patch = { resultUrl: urls[0], resultUrls: urls };`,
    to: `          } else if (node.type === 'Video') {
            const metadata = await runtime.inspectVideo(urls[0]).catch(() => ({}));
            // dsh-aifisher-canvas v1.64：视频也留生成历史（与图片同一套口径）。
            // 合并算法在 src/canvas-ui/canvas/CanvasVideoHistory.ts，这里只走装配层的桥；
            // 桥不在（例如单测直接挂组件）时退回「只记这一批」，不至于把生成链路带崩。
            const current = binding.getNodes().find((candidate) => candidate.id === id)!;
            const mergeVideoHistory = (
              window as unknown as {
                __FISHERAI_VIDEO_RESULT_HISTORY__?: {
                  merge(node: unknown, urls: readonly unknown[]): Record<string, unknown>;
                };
              }
            ).__FISHERAI_VIDEO_RESULT_HISTORY__?.merge;
            const history = mergeVideoHistory
              ? mergeVideoHistory(current, urls)
              : { resultUrl: urls[0], resultUrls: urls, currentResultCount: urls.length };
            patch = { ...history, lastFrame: undefined,
              resultAspectRatio: undefined, naturalWidth: undefined, naturalHeight: undefined, ...metadata };
          } else patch = { resultUrl: urls[0], resultUrls: urls };`,
    why: '视频成功结果要并进历史，而不是覆盖上一条',
  },
  {
    file: 'src/stable/generation/generationRecovery.ts',
    from: `import { mergeImageResultHistory, type ImageResultHistoryNode } from './imageResultHistory';`,
    to: `import { mergeImageResultHistory, type ImageResultHistoryNode } from './imageResultHistory';

/**
 * dsh-aifisher-canvas v1.64：视频也留生成历史（与图片同一套口径）。
 *
 * 断线/刷新期间跑完的结果以前只给视频写 resultUrl/resultUrls，上一条就没了；
 * 现在走装配层挂的桥（src/canvas-ui/canvas/CanvasVideoHistory.ts）。
 * 桥没装好时退回「只记这一批」，结果回收照旧。
 */
type VideoResultHistoryBridge = {
  merge(node: ImageResultHistoryNode, urls: readonly unknown[]): Record<string, unknown>;
};
function mergeResultHistory(
  node: ImageResultHistoryNode,
  type: string | undefined,
  urls: readonly unknown[],
): Record<string, unknown> {
  if (type !== 'video') return mergeImageResultHistory(node, urls);
  const bridge = (window as unknown as { __FISHERAI_VIDEO_RESULT_HISTORY__?: VideoResultHistoryBridge })
    .__FISHERAI_VIDEO_RESULT_HISTORY__;
  const merged = bridge?.merge(node, urls);
  if (merged) return merged;
  const list = urls.filter((url): url is string => typeof url === 'string' && Boolean(url.trim()));
  return { resultUrl: list[0], resultUrls: list, currentResultCount: list.length };
}`,
    why: '视频结果回收也要走历史合并（先落一个共用函数）',
  },
  {
    file: 'src/stable/generation/generationRecovery.ts',
    from: `      ...(result.code === 'GENERATION_PARTIAL_RESULTS' &&
      result.type === 'image' &&
      result.resultUrls?.length
        ? {
            ...mergeImageResultHistory(node, result.resultUrls),
          }
        : {}),`,
    to: `      ...(result.code === 'GENERATION_PARTIAL_RESULTS' &&
      (result.type === 'image' || result.type === 'video') &&
      result.resultUrls?.length
        ? {
            ...mergeResultHistory(node, result.type, result.resultUrls),
          }
        : {}),`,
    why: '部分成功（视频只回了一条）时也要保留旧的历史',
  },
  {
    file: 'src/stable/generation/generationRecovery.ts',
    from: `    ...(result.type === 'image'
      ? mergeImageResultHistory(node, resultUrls?.length ? resultUrls : [resultUrl])
      : {}),`,
    to: `    ...(result.type === 'image' || result.type === 'video'
      ? mergeResultHistory(node, result.type, resultUrls?.length ? resultUrls : [resultUrl])
      : {}),`,
    why: '回收成功的视频要并进历史',
  },
  {
    file: 'src/stable/nodes/canvasMediaCards.tsx',
    from: `      {(kind !== 'Image' || !(props.isVisible ?? true)) && <Header {...headerProps(props)} />}`,
    to: `      {/* 可见时头部由 Preview 自己画（它还要塞「历史 N」那枚药丸；v1.64 起视频也一样）；
          不可见（被折叠进叠图之类）才在这里补一条。 */}
      {!(props.isVisible ?? true) && <Header {...headerProps(props)} />}`,
    why: '视频卡的头部改由播放器画（要带历史药丸）',
  },
  {
    file: 'src/stable/nodes/canvasMediaCards.tsx',
    from: `  const previewProps =
    kind === 'Video'
      ? {
          inputUrl: props.inputUrl,`,
    to: `  const previewProps =
    kind === 'Video'
      ? {
          // dsh-aifisher-canvas v1.64：视频卡也把「历史 N」放进节点头部（与图片一致）；
          // 扇形叠与「设为主视频」在 scripts/patches/aifisher/.../canvasVideoPlayer.tsx。
          renderHeader: (historyControl: ReactTypes.ReactNode) => (
            <Header {...headerProps(props)}>{historyControl}</Header>
          ),
          inputUrl: props.inputUrl,`,
    why: '视频预览要能往头部塞历史药丸',
  },
  {
    file: 'src/stable/nodes/canvasMediaCards.tsx',
    from: `      : { onUpload: props.onUpload };`,
    to: `      : {
          renderHeader: (historyControl: ReactTypes.ReactNode) => (
            <Header {...headerProps(props)}>{historyControl}</Header>
          ),
          onUpload: props.onUpload,
        };`,
    why: '图片那半的 renderHeader 挪进 previewProps（否则下面那条 spread 删不掉）',
  },
  {
    file: 'src/stable/nodes/canvasMediaCards.tsx',
    from: `          {...(kind === 'Image'
            ? {
                renderHeader: (historyControl: ReactTypes.ReactNode) => (
                  <Header {...headerProps(props)}>{historyControl}</Header>
                ),
              }
            : {})}
`,
    to: ``,
    why: 'renderHeader 已在 previewProps 里给全，这里不再按 Image 分支单给',
  },
  {
    file: 'src/stable/app/canvasComponents.ts',
    from: `export const VideoPlayer = bind(Dialogs.CanvasVideoPlayer)(() => [
  {
    MuteIcon: Icons.VolumeX,`,
    to: `export const VideoPlayer = bind(Dialogs.CanvasVideoPlayer)(() => [
  {
    // dsh-aifisher-canvas v1.64：视频生成历史（头部「历史 N」+ 扇形叠）要用下载图标与节点尺寸
    DownloadIcon: Icons.Download,
    nodeWidth: nodeWidth,
    nodeHeight: nodeHeight,
    MuteIcon: Icons.VolumeX,`,
    why: '视频播放器要多拿下载图标与节点尺寸（画扇形历史叠用）',
  },
];

{
  const problems = [];
  for (const patch of VIDEO_HISTORY_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 视频生成历史补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 视频生成历史：${VIDEO_HISTORY_PATCHES.length} 处（生成/回收/卡片/注入）`);
}

// ---------------------------------------------------------------- 3.8x) 视频截帧（v1.66）

/**
 * 用户原话（2026-10-23）：「完善视频截取首尾帧功能」。
 *
 * 上游的 `canvasMediaOperations.snapshot()` 是整个截帧链路的**落地点**，它有三个问题：
 *   1. 只接受「成对」的帧 —— 想只截尾帧也会多造一个首帧节点；
 *   2. 位置写死 `source.x + 400` / `source.y + frame.offset`，不看视频实际宽度、不避让已有节点；
 *   3. 截完只把新节点选中，不把视口带过去 —— 节点落在视口外时，用户看到的就是「点了没反应」。
 *
 * 算法留在插件：落位在 `src/canvas-ui/canvas/CanvasFrameLayout.ts`（挂成
 * `__FISHERAI_FRAME_LAYOUT__`），取帧在 `CanvasVideoFrames.ts`（挂成 `__FISHERAI_VIDEO_FRAMES__`）。
 * 这里只做接线：空帧跳过、坐标问桥、带 `focus` 的截帧把「视频 + 新帧」聚焦进视口。
 */
const VIDEO_FRAME_PATCHES = [
  {
    file: 'src/stable/media/canvasMediaOperations.ts',
    from: `    async snapshot(sourceId: string, frames: { data: string; title: string; offset: number }[]) {
      if (!active()) return;
      const source = binding.getNodes().find((node) => node.id === sourceId);
      if (!source) return;
      const pending = frames.map((frame) => {
        const id = api.createId(),
          job = start(id);
        const node: CanvasNode = {
          id,
          type: 'Upload Image',
          x: source.x + 400,
          y: source.y + frame.offset,`,
    to: `    async snapshot(
      sourceId: string,
      frames: { data: string; title: string; offset: number; focus?: boolean }[],
    ) {
      if (!active()) return;
      const source = binding.getNodes().find((node) => node.id === sourceId);
      if (!source) return;
      // dsh-aifisher-canvas v1.66：只截一帧时另一帧传空串 —— 空帧直接跳过，不造空节点
      const wanted = frames.filter(
        (frame) => typeof frame.data === 'string' && frame.data.length > 0,
      );
      if (!wanted.length) return;
      // 落位问桥（贴视频右侧 / 首上尾下 / 避开已有节点）；桥不在才退回上游的固定 +400
      const frameLayout = (
        window as unknown as {
          __FISHERAI_FRAME_LAYOUT__?: {
            place(
              source: unknown,
              items: unknown[],
              nodes: unknown[],
            ): Array<{ x: number; y: number }>;
          };
        }
      ).__FISHERAI_FRAME_LAYOUT__;
      const spots =
        frameLayout?.place(
          source,
          wanted.map((frame) => ({ title: frame.title, offset: frame.offset })),
          binding.getNodes(),
        ) ?? wanted.map((frame) => ({ x: source.x + 400, y: source.y + frame.offset }));
      const pending = wanted.map((frame, index) => {
        const id = api.createId(),
          job = start(id);
        const node: CanvasNode = {
          id,
          type: 'Upload Image',
          x: spots[index]?.x ?? source.x + 400,
          y: spots[index]?.y ?? source.y + frame.offset,`,
    why: '截帧要支持单帧、按实际宽度落位并避开已有节点',
  },
  {
    file: 'src/stable/media/canvasMediaOperations.ts',
    from: `      binding.select?.(pending.map(({ node }) => node.id));
      await Promise.all(`,
    to: `      binding.select?.(pending.map(({ node }) => node.id));
      // dsh-aifisher-canvas v1.66：带 focus 的截帧把「视频 + 新帧」一起收进视口，
      // 否则节点落在视口外时用户看到的就是「点了没反应」（v1.64 的视频历史同理，但那边是就地摊开）。
      if (pending.some(({ frame }) => frame.focus)) {
        (
          window as unknown as { __FISHERAI_FOCUS_NODES__?: (ids: readonly string[]) => void }
        ).__FISHERAI_FOCUS_NODES__?.([sourceId, ...pending.map(({ node }) => node.id)]);
      }
      await Promise.all(`,
    why: '截完把结果带进视口（否则在视口外 = 像没反应）',
  },
  {
    file: 'src/stable/media/canvasMediaOperations.ts',
    from: `    handleVideoFirstLastSnapshot: (id: string, first: string, last: string) =>
      owner.current?.snapshot(id, [
        { data: first, title: '视频首帧', offset: -150 },
        { data: last, title: '视频尾帧', offset: 150 },
      ]),`,
    to: `    handleVideoFirstLastSnapshot: (id: string, first: string, last: string) =>
      // dsh-aifisher-canvas v1.66：任一侧传空串 = 只要另一侧的帧（播放器菜单里的「截取首帧 / 尾帧」）
      owner.current?.snapshot(id, [
        { data: first, title: '视频首帧', offset: -150, focus: true },
        { data: last, title: '视频尾帧', offset: 150, focus: true },
      ]),`,
    why: '首帧/尾帧可单独截取，且截完要聚焦',
  },
  {
    file: 'src/stable/media/canvasMediaOperations.ts',
    from: `          title: frame.title,
          prompt: frame.title,`,
    to: `          title: frame.title,
          // v1.66：截帧节点的 prompt 留空 —— 「视频首帧」这种标题会被当成提示词拼给下游
          prompt: '',`,
    why: '截帧节点不要把标题写进提示词',
  },
];

{
  const problems = [];
  for (const patch of VIDEO_FRAME_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 视频截帧补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 视频截帧：${VIDEO_FRAME_PATCHES.length} 处（单帧/落位/聚焦）`);
}

// ---------------------------------------------------------------- 3.8z) 品牌文案（渡雨鸣泽）

/**
 * 把「这个应用 / 这个助手是谁」的文案换成渡雨鸣泽的标识（2026-10-25）。
 *
 * 边界（很重要，不要改成整仓 `AIFISHER → 渡雨鸣泽`）：
 *   - `AIFISHER API` / `AIFISHER 账号` / `AIFISHER Agent 中转线路` / `AIFISHER 中转`
 *     指的是上游那套**第三方中转服务**（api.work-fisher.com）与它的模型目录，
 *     改了就等于在界面上撒谎。这些一律不动。
 *   - 只改自称：画布名、画布内的 Agent、项目看板、设置页、ComfyUI/更新提示里
 *     「我们」的那部分。
 *
 * 图形标识不在这里：`public/brand/aifisher-mark-white.svg` 等文件是上游写死的
 * 根路径 URL（vendor 里十几个 `<img src="/aifisher-mark-white.svg">`），
 * 我们直接换文件内容，见 public/brand/README.md。
 *
 * 每条的命中次数默认 1；上游改了写法就 build 报错，不会静默失效。
 */
const BRAND_NAME = '渡雨鸣泽';
const BRANDING_PATCHES = [
  // ---- 画布头部 / 项目看板
  {
    file: 'src/stable/dialogs/canvasHeader.tsx',
    from: 'alt="AIFISHER 画布 Logo"',
    to: `alt="${BRAND_NAME} 画布 Logo"`,
    why: '画布头部 logo 的无障碍文案',
  },
  {
    file: 'src/stable/navigation/projectDashboardHeader.tsx',
    from: `alt={'AIFISHER 画布 Logo'}`,
    to: `alt={'${BRAND_NAME} 画布 Logo'}`,
    why: '项目看板 logo 的无障碍文案',
  },
  {
    file: 'src/stable/navigation/projectDashboardHeader.tsx',
    from: `{'AIFISHER 画布'}`,
    to: `{'${BRAND_NAME} 画布'}`,
    why: '项目看板标题（用户最常看到的那一行）',
  },
  {
    file: 'src/stable/navigation/projectDashboardChrome.ts',
    from: `'AIFISHER 资源入口'`,
    to: `'${BRAND_NAME} 资源入口'`,
    why: '看板资源入口的无障碍文案',
  },
  // ---- 画布内 Agent
  {
    file: 'src/stable/agent/canvasAgentChrome.tsx',
    from: '打开 AIFISHER Agent',
    to: `打开 ${BRAND_NAME} Agent`,
    why: 'Agent 浮钮的 aria-label',
  },
  {
    file: 'src/stable/agent/canvasAgentChrome.tsx',
    from: 'title="AIFISHER Agent"',
    to: `title="${BRAND_NAME} Agent"`,
    why: 'Agent 浮钮的悬浮提示',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: '"调整 AIFISHER Agent 面板宽度"',
    to: `"调整 ${BRAND_NAME} Agent 面板宽度"`,
    why: 'Agent 面板拖拽分隔条的 aria-label',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: '拖拽调整 AIFISHER Agent 面板宽度',
    to: `拖拽调整 ${BRAND_NAME} Agent 面板宽度`,
    why: 'Agent 面板拖拽分隔条的 title',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: `? '新对话' : 'AIFISHER Agent'`,
    to: `? '新对话' : '${BRAND_NAME} Agent'`,
    why: 'Agent 面板标题（没有话题时的默认名）',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: '关闭 AIFISHER Agent',
    to: `关闭 ${BRAND_NAME} Agent`,
    why: 'Agent 面板关闭按钮的 aria-label',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: `{'AIFISHER AGENT · CANVAS INTELLIGENCE'}`,
    to: `{'${BRAND_NAME} AGENT · CANVAS INTELLIGENCE'}`,
    why: 'Agent 空态顶部的英文标语',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: 'AIFISHER Agent 在画布节点间组织创作素材',
    to: `${BRAND_NAME} Agent 在画布节点间组织创作素材`,
    why: 'Agent 空态配图的 alt',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: `{'AIFISHER Agent'}`,
    to: `{'${BRAND_NAME} Agent'}`,
    why: 'Agent 空态配图上的角标',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: 'AIFISHER Agent 当前只读取图片参考',
    to: `${BRAND_NAME} Agent 当前只读取图片参考`,
    why: 'Agent 空态说明正文',
  },
  {
    file: 'src/stable/agent/canvasAgentPanel.tsx',
    from: '发送给 AIFISHER Agent',
    to: `发送给 ${BRAND_NAME} Agent`,
    why: '发送按钮的 aria-label',
  },
  {
    file: 'src/stable/agent/AgentModelMenu.tsx',
    from: '安装或更新后重启 AIFISHER',
    to: '安装或更新后重启画布',
    why: '模型菜单里的重启提示',
  },
  {
    file: 'src/stable/skills/skillCommunity.ts',
    from: 'AIFISHER Agent 中使用',
    to: `${BRAND_NAME} Agent 中使用`,
    why: '技能卡片的说明文字',
  },
  // ---- 设置页（React 版与 DOM 版各一处，两套都要改）
  {
    file: 'src/stable/settings/canvasSettings.tsx',
    from: `'关于 AIFISHER 画布'`,
    to: `'关于 ${BRAND_NAME} 画布'`,
    why: '设置页左侧「诊断」分类名',
  },
  {
    file: 'src/stable/settings/canvasSettings.tsx',
    from: '"AIFISHER 画布设置"',
    to: `"${BRAND_NAME} 画布设置"`,
    why: '设置弹窗的 aria-label',
  },
  {
    file: 'src/stable/settings/canvasSettings.tsx',
    from: 'AIFISHER 画布 · {build}',
    to: `${BRAND_NAME} 画布 · {build}`,
    why: '设置页左下角的版本行',
  },
  {
    file: 'src/stable/design/designSystem.ts',
    from: `'AIFISHER 画布设置'`,
    to: `'${BRAND_NAME} 画布设置'`,
    why: 'DOM 版设置弹窗的 aria-label',
  },
  {
    file: 'src/stable/design/designSystem.ts',
    from: `'关于 AIFISHER 画布'`,
    to: `'关于 ${BRAND_NAME} 画布'`,
    why: 'DOM 版设置页的分类名映射',
  },
  {
    file: 'src/stable/design/designSystem.ts',
    from: 'AIFISHER 画布 · ',
    to: `${BRAND_NAME} 画布 · `,
    why: 'DOM 版设置页左下角的版本行',
  },
  {
    file: 'src/stable/design/designSystem.ts',
    from: `'AIFISHER 项目'`,
    to: `'${BRAND_NAME} 项目'`,
    why: '项目看板主区的 aria-label',
  },
  // ---- 本机 ComfyUI / 下载占位 / 更新提示
  {
    file: 'src/stable/local/comfyLogPanel.ts',
    from: 'AIFISHER 不会停止它',
    to: '渡雨鸣泽不会停止它',
    why: 'ComfyUI 状态胶囊里「不接管进程」的说明',
  },
  {
    file: 'src/stable/local/localRuntimeSettings.ts',
    from: '由 AIFISHER 画布启动',
    to: '由渡雨鸣泽画布启动',
    why: 'ComfyUI 运行状态：我们自己拉起的实例',
  },
  {
    file: 'src/stable/local/localRuntimeSettings.ts',
    from: '非 AIFISHER 启动',
    to: '非渡雨鸣泽启动',
    why: 'ComfyUI 运行状态：外部实例',
  },
  {
    file: 'src/stable/local/localRuntimeSettings.ts',
    from: 'AIFISHER 内置模型',
    to: '渡雨鸣泽内置模型',
    why: 'ComfyUI 内置模型分组标题',
  },
  {
    file: 'src/stable/local/localRuntimeSettings.ts',
    from: 'AIFISHER 不会自动中断队列',
    to: '渡雨鸣泽不会自动中断队列',
    why: 'ComfyUI 安装完成提示',
  },
  {
    file: 'src/stable/local/workflowManager.ts',
    from: 'AIFISHER 占位图',
    to: '渡雨鸣泽占位图',
    why: '工作流卡片没有封面时的占位图说明（两处）',
    hits: 2,
  },
  {
    file: 'src/stable/update/desktopUpdate.ts',
    from: 'AIFISHER 安全更新',
    to: '渡雨鸣泽安全更新',
    why: '桌面版更新提示的标题（两处）',
    hits: 2,
  },
  // ---- 本机服务（即梦 CLI）
  {
    file: 'src/stable/generation/sourceSettings.ts',
    from: 'AIFISHER 会从即梦官方源安装',
    to: '画布会从即梦官方源安装',
    why: '即梦 CLI 安装说明的主语',
  },
  {
    file: 'src/stable/generation/sourceSettings.ts',
    from: '授权完成后 AIFISHER 会自动确认',
    to: '授权完成后画布会自动确认',
    why: '即梦 CLI 授权说明的主语',
  },
  {
    file: 'src/stable/generation/sourceSettings.ts',
    from: '登录后即可在 AIFISHER 中使用',
    to: '登录后即可在画布中使用',
    why: '即梦 CLI 登录完成提示',
  },
  // ---- Codex 外部连接引导（文案里提到画布自己；`aifisher` 这个 MCP 名不动）
  {
    file: 'src/stable/agent/AgentExternalConnection.tsx',
    from: '请将当前 AIFISHER 画布接入',
    to: '请将当前渡雨鸣泽画布接入',
    why: 'Codex 配对指令的开头',
  },
  {
    file: 'src/stable/agent/AgentExternalConnection.tsx',
    from: '读取当前 AIFISHER 画布',
    to: '读取当前渡雨鸣泽画布',
    why: 'Codex 外部连接的验证提示（两处）',
    hits: 2,
  },
];

{
  const problems = [];
  for (const patch of BRANDING_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    const expected = patch.hits ?? 1;
    if (hits !== expected) {
      problems.push(
        `${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 ${expected} 次）`,
      );
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 品牌文案补丁没对齐（上游可能改了文案，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 品牌文案（${BRAND_NAME}）：${BRANDING_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.8aa) 连线「与选中节点相关」标记（v1.123）

/**
 * 用户 2026-12-07 原话：**「只显示选中的节点相关的连线」**。
 *
 * 「只看选中」这条样式规则需要知道**每条连线跟当前选中的节点有没有关系**。
 * 上游其实已经算过这件事：`canvasEdges.tsx` 里 `related = selected.has(parentId) ||
 * selected.has(childId)`，只是它只用来调透明度（`style.opacity`），没落成 DOM 能读的东西。
 * 这里把那一位补成一个属性，样式就能纯 CSS 过滤，不引入 MutationObserver：
 *
 *   `.af-canvas-mount[data-canvas-edges='selected']:has([data-node-selected='true'])
 *      .fisherai-canvas-edge[data-fisherai-edge-related='false'] { display: none }`
 *
 * 为什么做成锚点补丁而不是整文件覆盖：只加一个属性，覆盖整份 491 行文件等于把上游后续改动
 * 全挡在外面。锚点带命中次数断言，上游改了这行写法就 build 报错。
 *
 * ⚠️ 落点在 `relevant` 局部变量之后（同一个 map 回调里），所以只能挂在 `<g>` 的那些
 * `data-fisherai-edge-*` 属性后面 —— 挪位置就命中不到，会立刻报错。
 */
const EDGE_SELECTION_PATCHES = [
  {
    file: 'src/stable/canvas/canvasEdges.tsx',
    from: '            data-fisherai-edge-port-index={edge.portIndex}\n',
    to:
      '            data-fisherai-edge-port-index={edge.portIndex}\n' +
      "            data-fisherai-edge-related={related ? 'true' : 'false'}\n",
    why: '连线要带上「与选中节点是否相关」，样式才做得了「只看选中」过滤',
  },
];

{
  const problems = [];
  for (const patch of EDGE_SELECTION_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== (patch.hits ?? 1)) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 ${patch.hits ?? 1} 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 连线「与选中相关」标记补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 连线相关标记（v1.123）：${EDGE_SELECTION_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- // ---------------------------------------------------------------- 3.9) 整文件覆盖（scripts/patches/aifisher/**）

/**
 * 正则改写只适合「一句话/一个属性」级别的补丁。当某个上游文件需要**换掉整份实现**
 * （例如把「已停用的旧版工作流节点」换成我们自己的通用本地工作流节点），继续堆正则
 * 只会变成一坨没人敢改的东西，而且上游一改写法就静默失效。
 *
 * 所以这里加一层「覆盖文件」机制：
 *   scripts/patches/aifisher/<与 vendor/aifisher 相同的相对路径>   ← 覆盖 vendor 里的同名文件
 *
 * 规则：
 *   - 每条覆盖都必须**命中 vendor 里已存在的文件**（写错路径 / 上游删了文件 → 直接报错），
 *     这样不会悄悄多出一个没人引用的孤儿文件；
 *   - 覆盖发生在所有正则改写**之后**：补丁文件是我们自己写的，里面的 URL 一律直接写
 *     `/api/aifisher/canvas/...`，不能再被 3) 段的 `/api/` 正则改一遍（会变成双前缀）；
 *   - 覆盖文件的 CSS import 不受 2) 段处理（我们不在补丁里 import CSS）。
 */
const PATCH_ROOT = path.join(REPO, 'scripts', 'patches', 'aifisher');
let overridden = 0;

if (fs.existsSync(PATCH_ROOT)) {
  const patchFiles = [];
  walk(PATCH_ROOT, (file) => patchFiles.push(file));
  const problems = [];
  for (const file of patchFiles.sort()) {
    const rel = path.relative(PATCH_ROOT, file).replace(/\\/g, '/');
    const target = path.join(VENDOR, rel);
    if (!fs.existsSync(target)) {
      problems.push(`${rel}（vendor 里没有这个文件：上游改了路径或删了它）`);
      continue;
    }
    fs.copyFileSync(file, target);
    overridden += 1;
    console.log(`[vendor] 覆盖：${rel}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] scripts/patches/aifisher 里的覆盖文件对不上 vendor（请核对路径）：\n  - ${problems.join('\n  - ')}`,
    );
  }
}

// ---------------------------------------------------------------- 3.10) 调色节点（Color Grade，v1.70）

/**
 * 调色节点 = 一个独立节点类型 + 节点卡上的「合成器」按钮。
 *
 * 为什么用锚点补丁 + 末尾追加，而不是整文件覆盖：
 *   改动全是「在一个列表里加一项」，覆盖会把这 10 个不相关文件都变成我们维护的副本，
 *   上游一升级就全脏。组件本体追加到 canvasImageNodes.tsx 末尾，
 *   用到的 Props / imagesOf / frameProps / headerProps 都是同文件已有的。
 *
 * 运行期分工：按钮只调 `window.__FISHERAI_COMPOSITOR__.open(...)`（src/client 的桥），
 * 应用结果由节点自己的 `onUpdate` 写回 —— `updateCanvasNode` 是 {...original, ...patch}，
 * 所以 resultUrl / compositorGraph 不需要新协议。
 */
const COMPOSITOR_NODE_COMPONENT = `
/**
 * 调色节点（dsh-aifisher-canvas v1.70）——「打开合成器」入口。
 * 合成器本体在 src/client/canvas/compositor/，这里只递上游图片和写回口。
 */
export function CanvasColorGradeNode(
  React: Runtime,
  props: Props,
  { Frame, Header, Empty }: Components,
) {
  const images = imagesOf(props.connectedImageNodes, 10);
  const data = props.data as NodeData & {
    resultUrl?: string;
    projectId?: string;
    compositorGraph?: Record<string, unknown>;
  };
  const resultUrl = typeof data.resultUrl === 'string' ? data.resultUrl : '';
  const open = (event: { stopPropagation(): void }) => {
    event.stopPropagation();
    const bridge = (window as unknown as {
      __FISHERAI_COMPOSITOR__?: { open?: (options: Record<string, unknown>) => void };
    }).__FISHERAI_COMPOSITOR__;
    if (!bridge?.open) return;
    bridge.open({
      nodeId: data.id,
      projectId: data.projectId,
      title: data.title,
      images: images.map((node) => ({ nodeId: node.id, url: node.url, title: node.title })),
      graph: data.compositorGraph,
      onSave: ({ resultUrl: nextUrl, graph }: { resultUrl: string; graph: unknown }) => {
        // dsh-aifisher-canvas v1.73：用户「退出调色节点时应该会在调色节点后添加调整好的图像」。
        // 优先走主画布的 __FISHERAI_CANVAS_GRADE_RESULT__.place：一次 setNodes 里回写调色节点、
        // 在它右边新建一张 Upload Image 并连起来；桥不在（旧页面）才退回 v1.70 的只写回。
        const grade = (window as unknown as {
          __FISHERAI_CANVAS_GRADE_RESULT__?: {
            place(input: Record<string, unknown>): { ok: boolean; error?: string };
          };
        }).__FISHERAI_CANVAS_GRADE_RESULT__;
        const placed = grade?.place?.({
          sourceId: data.id,
          url: nextUrl,
          graph,
          title: '调色结果',
        });
        const update = props.onUpdate as
          | ((id: string, patch: Record<string, unknown>) => void)
          | undefined;
        if (!placed?.ok) {
          // 桥在、但没落成（最典型：这个调色节点已经被删了）。以前这里悄悄退回「只写回」，
          // 画布上什么都没多，合成器却报「已保存，正在写回画布」—— 用户 2026-11-12 看到的就是
          // 「调色节点和新的输出图像都消失了」。现在把失败抛给合成器，让它把原因说出来。
          if (grade?.place) throw new Error(placed?.error || '调色结果没能落到画布上。');
          // 旧页面没有落位桥：退回 v1.70 的只写回。
          update?.(data.id, { resultUrl: nextUrl, compositorGraph: graph, status: 'success' });
        }
      },
    });
  };
  return React.createElement(
    Frame,
    frameProps(props),
    React.createElement(Header, headerProps(props)),
    React.createElement(
      'div',
      {
        className:
          'relative w-full h-full rounded-lg overflow-hidden bg-[var(--af-surface)] ' +
          (images.length ? 'cursor-pointer' : 'cursor-default'),
        onDoubleClick: open,
      },
      resultUrl
        ? React.createElement(
            'div',
            {
              'data-af-media-chrome': 'true',
              className:
                'absolute inset-0 rounded-lg overflow-hidden bg-[var(--af-media-bg)] shadow-xl',
            },
            React.createElement('img', {
              src: resultUrl,
              alt: '调色结果',
              className: 'w-full h-full object-cover pointer-events-none',
              draggable: false,
            }),
          )
        : React.createElement(
            'div',
            { className: 'w-full h-full bg-[var(--af-surface)] flex flex-col items-center justify-center gap-2' },
            React.createElement(
              'div',
              { className: 'text-[var(--af-text-muted)]' },
              React.createElement(Empty, { size: 40 }),
            ),
            React.createElement(
              'div',
              { className: 'text-[10px] text-[var(--af-text-muted)]' },
              images.length ? '双击打开合成器 · 两张可仿色' : '把图像连进来',
            ),
          ),
      React.createElement(
        'button',
        {
          type: 'button',
          'data-fisherai-open-compositor': 'true',
          className:
            'absolute right-2 top-2 z-10 h-7 px-2 rounded-md text-[10px] font-bold bg-black/55 text-white hover:bg-black/75 backdrop-blur-sm',
          onPointerDown: (event: { stopPropagation(): void }) => event.stopPropagation(),
          onClick: open,
        },
        '合成器',
      ),
    ),
  );
}
`;

const COMPOSITOR_PATCHES = [
  {
    file: 'src/stable/dialogs/canvasDialogs.ts',
    from: "export { CanvasCompareNode, CanvasCompositeNode } from '../nodes/canvasImageNodes';",
    to: "export { CanvasCompareNode, CanvasCompositeNode, CanvasColorGradeNode } from '../nodes/canvasImageNodes';",
    why: '对话框导出新节点组件',
  },
  {
    file: 'src/stable/app/canvasComponents.ts',
    from: 'export const CompositeNode = bind(Dialogs.CanvasCompositeNode)(() => [\n  { Frame: NodeFrame, Header: NodeHeader, Empty: Icons.Layers },\n]);',
    to: 'export const CompositeNode = bind(Dialogs.CanvasCompositeNode)(() => [\n  { Frame: NodeFrame, Header: NodeHeader, Empty: Icons.Layers },\n]);\nexport const ColorGradeNode = bind(Dialogs.CanvasColorGradeNode)(() => [\n  { Frame: NodeFrame, Header: NodeHeader, Empty: Icons.Layers },\n]);',
    why: '绑定新节点组件',
  },
  {
    file: 'src/stable/app/canvasComponents.ts',
    from: "  'Image Composite': CompositeNode,",
    to: "  'Image Composite': CompositeNode,\n  'Color Grade': ColorGradeNode,",
    why: 'type → 组件映射',
  },
  {
    file: 'src/stable/canvas/canvasConnections.ts',
    from: "  'Image Composite',\n  'ComfyUI',",
    to: "  'Image Composite',\n  'Color Grade',\n  'ComfyUI',",
    why: '图像参考白名单（下游能把它当图像来源）',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: "  'Image Composite': '图片拼合',",
    to: "  'Image Composite': '图片拼合',\n  'Color Grade': '调色',",
    why: '节点标题',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: "if (target.type === 'Image Composite' && (target.parentIds?.length ?? 0) >= 10) return nodes;",
    to: "if ((target.type === 'Image Composite' || target.type === 'Color Grade') && (target.parentIds?.length ?? 0) >= 10) return nodes;",
    why: '输入上限 10 张',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: '          created.type === \'Image Composite\' &&',
    to: '          (created.type === \'Image Composite\' || created.type === \'Color Grade\') &&',
    why: '建节点时继承上游宽高比',
  },
  {
    file: 'src/stable/media/mediaNodeSizing.ts',
    from: "  'Image Composite',\n]);",
    to: "  'Image Composite',\n  'Color Grade',\n]);",
    why: '可缩放节点类型',
  },
  {
    file: 'src/stable/nodes/nodeFramework.ts',
    from: "  'Image Composite': 'image-composite',",
    to: "  'Image Composite': 'image-composite',\n  'Color Grade': 'color-grade',",
    why: '节点框架类型映射',
  },
  {
    file: 'src/stable/canvas/canvasAssetInsertion.ts',
    from: "  'Image Composite',\n  'ComfyUI',",
    to: "  'Image Composite',\n  'Color Grade',\n  'ComfyUI',",
    why: '拖素材可建节点',
  },
  {
    file: 'src/stable/dialogs/canvasContextMenu.tsx',
    from:
      "            {item(\n              {\n                label: '图片拼合',\n                icon: 'composite',\n                action: () => props.onSelectType('Image Composite'),\n              },\n              true,\n            )}",
    to:
      "            {item(\n              {\n                label: '图片拼合',\n                icon: 'composite',\n                action: () => props.onSelectType('Image Composite'),\n              },\n              true,\n            )}\n            {item(\n              {\n                label: '调色',\n                icon: 'composite',\n                action: () => props.onSelectType('Color Grade'),\n              },\n              true,\n            )}",
    why: '右键菜单「添加节点」',
  },
];

{
  const problems = [];
  for (const patch of COMPOSITOR_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(`[vendor] 调色节点补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`);
  }
  const componentTarget = path.join(VENDOR, 'src/stable/nodes/canvasImageNodes.tsx');
  if (!fs.existsSync(componentTarget)) {
    throw new Error('[vendor] 调色节点组件没找到落点：src/stable/nodes/canvasImageNodes.tsx');
  }
  fs.appendFileSync(componentTarget, COMPOSITOR_NODE_COMPONENT);
  console.log(
    `[vendor] 调色节点：${COMPOSITOR_PATCHES.length} 处锚点 + 组件追加（Color Grade）`,
  );
}

// ---------------------------------------------------------------- 3.11) 转接节点（Junction，v1.71）

/**
 * 用户 2026-10-29 原话：
 *   「加一个shift+鼠标右键划过的线合并并添加转接口的功能」。
 *
 * 语义（用户确认过）：**同源才合并** —— 同一个输出口分出去的几条线并成一条主干，
 * 不同上游各得一个转接点；合线只整理走向，求值结果必须和直连完全一样。
 *
 * 为什么必须是真节点（而不是画布上画个折点）：vendor 的连线完全由 child.parentIds
 * 推导出来，没有「边的对象」可以挂折点；只有「上游 → 转接 → 下游」这种结构才能
 * 既整理走向、又不动参考图。Junction 自己不出图：canvasSceneData 取 connectedImageNodes
 * 时把 Junction 父节点解析成它上游那张（见本段 canvasSceneData 补丁）。
 *
 * 依赖顺序：本段排在 3.10 之后（锚点用到了调色节点插进去的几行），也排在 3.9 之后 ——
 * canvasNodeRules 里的 Junction 由 scripts/patches/aifisher 那份覆盖文件自己维护。
 */
const JUNCTION_NODE_COMPONENT = `
/**
 * 转接节点（dsh-aifisher-canvas v1.71）—— Shift+右键划过的同源连线收进这里。
 * 形态是一个 34×34 的小圆点（Blender Reroute 那种），圆里直接显示上游缩略图；
 * 它不生成图：canvasSceneData 会把 Junction 父节点解析成更上游那张图，
 * 所以下游拿到的参考图与直连完全一致。
 */
export function CanvasJunctionNode(
  React: Runtime,
  props: Props,
  { Frame }: Components,
) {
  const [upstream] = imagesOf(props.connectedImageNodes, 1);
  const url = upstream?.url || '';
  const active = props.selected === true || props.isHoveredForConnection === true;
  return React.createElement(
    Frame,
    { ...frameProps(props), isBareCard: true },
    React.createElement(
      'div',
      {
        title: '转接点：一路进、多路出，只整理连线走向',
        'data-fisherai-junction': 'true',
        style: {
          position: 'relative',
          width: '100%',
          height: '100%',
          borderRadius: '50%',
          border: '2px solid ' + (active ? '#60a5fa' : 'var(--af-border-control)'),
          background: 'var(--af-surface-raised)',
          boxShadow: active ? '0 0 0 3px rgba(96,165,250,.28)' : '0 2px 8px rgba(0,0,0,.45)',
          overflow: 'hidden',
          boxSizing: 'border-box',
        },
      },
      url
        ? React.createElement('img', {
            src: url,
            alt: '转接上游',
            draggable: false,
            className: 'w-full h-full object-cover pointer-events-none',
          })
        : React.createElement('span', {
            style: {
              position: 'absolute',
              left: '50%',
              top: '50%',
              width: '8px',
              height: '8px',
              marginLeft: '-4px',
              marginTop: '-4px',
              borderRadius: '50%',
              background: 'var(--af-text-muted)',
            },
          }),
    ),
  );
}
`;

const REROUTE_BRIDGE = `  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.71
  // 转接（Shift + 右键划选）：把划过的「同源」连线收进一个 Junction 节点。
  // 手势/命中在 src/client/canvas/knife.ts；这里只做结构改写 —— 只有这一层够得着 nodes。
  // 同源的几条边先并成「上游 → 转接」一条主干，再从转接点分回原来的每个输入槽，
  // 槽位 index 原样保留（ComfyUI 的首帧/尾帧槽不会被挪位）。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_REROUTE__?: {
        merge(groups: ReadonlyArray<any>): number;
      };
    };
    const bridge = {
      merge(groups: ReadonlyArray<any>): number {
        if (!Array.isArray(groups) || groups.length === 0) return 0;
        let next: any[] = getNodes() as any[];
        const created: string[] = [];
        for (const group of groups) {
          if (!group || typeof group.parentId !== 'string') continue;
          const children: any[] = Array.isArray(group.children) ? group.children : [];
          if (!children.length) continue;
          if (!next.some((node) => node.id === group.parentId)) continue;
          const junction: any = createAgentNode(
            'Junction',
            { x: Number(group.x) || 0, y: Number(group.y) || 0 },
            workflowId,
          );
          junction.width = 34;
          junction.height = 34;
          const firstSlot = Math.max(0, Math.trunc(Number(children[0] && children[0].portIndex) || 0));
          const firstChild = next.find((node) => node.id === children[0]?.childId);
          const sourcePort = Math.max(
            0,
            Math.trunc(Number(firstChild?.sourcePortIndices?.[firstSlot]) || 0),
          );
          junction.parentIds = [group.parentId];
          junction.sourcePortIndices = [sourcePort];
          const junctionId = junction.id;
          next = next.map((node) => {
            const targets = children.filter((item) => item && item.childId === node.id);
            if (!targets.length) return node;
            const parentIds = [...(node.parentIds || [])];
            const sourcePortIndices = Array.isArray(node.sourcePortIndices)
              ? [...node.sourcePortIndices]
              : undefined;
            let changed = false;
            for (const target of targets) {
              const slot = Math.max(0, Math.trunc(Number(target.portIndex) || 0));
              if (parentIds[slot] !== group.parentId) continue;
              parentIds[slot] = junctionId;
              if (sourcePortIndices && sourcePortIndices.length > slot) sourcePortIndices[slot] = 0;
              changed = true;
            }
            if (!changed) return node;
            return sourcePortIndices
              ? { ...node, parentIds, sourcePortIndices }
              : { ...node, parentIds };
          });
          next = [...next, junction];
          created.push(junctionId);
        }
        if (!created.length) return 0;
        flushSync(() => {
          setNodes(next);
          setSelectedNodeIds(created);
        });
        return created.length;
      },
    };
    holder.__FISHERAI_CANVAS_REROUTE__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_REROUTE__ === bridge) holder.__FISHERAI_CANVAS_REROUTE__ = undefined;
    };
  }, [createAgentNode, getNodes, setNodes, setSelectedNodeIds, workflowId]);
`;

/**
 * 调色结果落位桥（v1.73）。
 *
 * 用户 2026-10-29：「我退出调色节点时应该会在调色节点后添加调整好的图像」。
 * 以前「应用」只把 resultUrl 写回调色节点本身（节点卡换成调好的图），下游没有独立的一张；
 * 现在一次 setNodes 里做三件事：回写调色节点的预览图/图结构 → 在它右边新建一张
 * Upload Image → 连成「调色 → 结果图」。必须一次写完：分两次 setNodes 时第二次拿到的是
 * 旧快照，会把第一次的回写覆盖掉。
 *
 * 放在 canvasApplication 而不在 src/client：只有这一层够得着 createAgentNode /
 * configureAgentNode / connectAgentNodes（vendor 与装配层是两份模块实例）。
 */
const GRADE_RESULT_BRIDGE = `  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.132
  // 当前项目 id 挂到 window：节点搜索面板那条建节点桥（canvasNodeState 里的 hook）够不着
  // workflowId，以前它建的节点没有 projectId —— 仿色/调色这类需要项目的节点点了就报缺参数。
  React.useEffect(() => {
    (window as unknown as { __FISHERAI_CANVAS_PROJECT_ID__?: string }).__FISHERAI_CANVAS_PROJECT_ID__ =
      workflowId || '';
  }, [workflowId]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.73
  // 调色结果落位：应用调色后，在调色节点右边新增一张成品图并连上。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_GRADE_RESULT__?: {
        place(input: {
          sourceId: string;
          url: string;
          graph?: unknown;
          title?: string;
        }): { ok: boolean; id?: string; error?: string };
      };
    };
    const bridge = {
      place(input: { sourceId: string; url: string; graph?: unknown; title?: string }) {
        if (!workflowId || view !== 'canvas') return { ok: false, error: '请先打开项目。' };
        if (!input || typeof input.url !== 'string' || !input.url)
          return { ok: false, error: '调色结果还没生成。' };
        const current: any[] = getNodes() as any[];
        const source = current.find((node) => node.id === input.sourceId);
        if (!source) return { ok: false, error: '找不到调色节点，请刷新后重试。' };
        const width = Number(source.width) || 360;
        const height = Number(source.height) || 360;
        // 落位：优先用截帧那套「贴右缘 + 避开已有节点」的算法（__FISHERAI_FRAME_LAYOUT__），
        // 桥不在才退回固定 +80。用户排布过画布，叠上去等于把结果藏了。
        let point = {
          x: Number(source.x || 0) + width + 80,
          y: Number(source.y || 0) + height / 2 - 180,
        };
        try {
          const layout = (
            window as unknown as {
              __FISHERAI_FRAME_LAYOUT__?: {
                place(
                  source: unknown,
                  items: ReadonlyArray<{ title?: string }>,
                  nodes?: ReadonlyArray<unknown>,
                  options?: { frameWidth?: number; gap?: number },
                ): Array<{ x: number; y: number }>;
              };
            }
          ).__FISHERAI_FRAME_LAYOUT__;
          const rects = layout?.place?.(source, [{ title: '调色结果' }], current, {
            frameWidth: width,
            gap: 80,
          });
          if (rects && rects[0]) point = { x: rects[0].x, y: rects[0].y };
        } catch {
          /* 落位算法失败就用固定偏移 */
        }
        const created: any = createAgentNode('Upload Image', point, workflowId);
        let next = configureAgentNode(current, source.id, {
          resultUrl: input.url,
          status: 'success',
          ...(input.graph ? { compositorGraph: input.graph } : {}),
        } as never);
        next = configureAgentNode([...next, created], created.id, {
          resultUrl: input.url,
          resultUrls: [input.url],
          title: input.title || '调色结果',
          status: 'success',
          aspectRatio: source.aspectRatio || '1:1',
          resultAspectRatio: source.resultAspectRatio,
          projectId: workflowId,
        } as never);
        next = connectAgentNodes(next, source.id, created.id);
        if (!next.some((node) => node.id === created.id))
          return { ok: false, error: '新建调色结果节点失败。' };
        flushSync(() => {
          setNodes(next);
          setSelectedNodeIds([created.id]);
        });
        // 结果图多半落在调色节点右侧、可能已经在视口外：把「调色 + 结果」框进画面，
        // 用户退出合成器就能看见成品（focusNodes 是上游现成的视口聚焦桥）。
        try {
          (
            window as unknown as { __FISHERAI_FOCUS_NODES__?: (ids: readonly string[]) => void }
          ).__FISHERAI_FOCUS_NODES__?.([source.id, created.id]);
        } catch {
          /* 聚焦失败不影响落图 */
        }
        return { ok: true, id: created.id };
      },
    };
    holder.__FISHERAI_CANVAS_GRADE_RESULT__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_GRADE_RESULT__ === bridge)
        holder.__FISHERAI_CANVAS_GRADE_RESULT__ = undefined;
    };
  }, [
    createAgentNode,
    configureAgentNode,
    connectAgentNodes,
    getNodes,
    setNodes,
    setSelectedNodeIds,
    workflowId,
    view,
  ]);
`;

const REROUTE_PATCHES = [
  {
    file: 'src/stable/dialogs/canvasDialogs.ts',
    from: "export { CanvasCompareNode, CanvasCompositeNode, CanvasColorGradeNode } from '../nodes/canvasImageNodes';",
    to: "export { CanvasCompareNode, CanvasCompositeNode, CanvasColorGradeNode, CanvasJunctionNode } from '../nodes/canvasImageNodes';",
    why: '对话框导出转接组件',
  },
  {
    file: 'src/stable/app/canvasComponents.ts',
    from: `export const ColorGradeNode = bind(Dialogs.CanvasColorGradeNode)(() => [
  { Frame: NodeFrame, Header: NodeHeader, Empty: Icons.Layers },
]);`,
    to: `export const ColorGradeNode = bind(Dialogs.CanvasColorGradeNode)(() => [
  { Frame: NodeFrame, Header: NodeHeader, Empty: Icons.Layers },
]);
export const JunctionNode = bind(Dialogs.CanvasJunctionNode)(() => [
  { Frame: NodeFrame, Header: NodeHeader, Empty: Icons.Layers },
]);`,
    why: '绑定转接组件',
  },
  {
    file: 'src/stable/app/canvasComponents.ts',
    from: "  'Color Grade': ColorGradeNode,",
    to: "  'Color Grade': ColorGradeNode,\n  'Junction': JunctionNode,",
    why: 'type → 转接组件映射',
  },
  {
    file: 'src/stable/canvas/canvasConnections.ts',
    from: "  'Color Grade',\n  'ComfyUI',",
    to: "  'Color Grade',\n  'Junction',\n  'ComfyUI',",
    why: '图像来源白名单（下游能把转接当图像用）',
  },
  {
    file: 'src/stable/canvas/canvasSceneData.ts',
    from: '        let url = parent.resultUrl || parent.dataUrl;',
    to: `        let url = parent.resultUrl || parent.dataUrl;
        // dsh-aifisher-canvas v1.71：转接节点自己没有结果图，按它上游那张算
        // （resolvedInputs 里已经有 inputUrl 自底向上解析出来的 url）。
        if (!url && parent.type === 'Junction') url = resolvedInputs.get(parent.id);`,
    why: '转接节点透传上游图片，否则下游参考图为空',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: "  'Color Grade': '调色',",
    to: "  'Color Grade': '调色',\n  'Junction': '转接',",
    why: '节点标题',
  },
  {
    file: 'src/stable/nodes/nodeFramework.ts',
    from: `  {
    type: 'comfyui',`,
    to: `  {
    type: 'junction',
    category: 'tool',
    inputs: [{ id: 'image', media: ['image'], required: true, multiple: false }],
    outputs: [{ id: 'image', media: ['image'], multiple: true }],
    initialStatus: 'success',
  },
  {
    type: 'comfyui',`,
    why: '节点框架定义（透传 image）',
  },
  {
    file: 'src/stable/nodes/nodeFramework.ts',
    from: "  'Color Grade': 'color-grade',",
    to: "  'Color Grade': 'color-grade',\n  'Junction': 'junction',",
    why: '节点框架类型别名',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;`,
    to: `${REROUTE_BRIDGE}  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;`,
    why: '画布应用里没有「插入转接并重接」的桥（只有这里够得着 nodes）',
  },
  {
    // 同一个锚点再插一次：上一次替换后锚点仍在（REROUTE_BRIDGE 拼在它前面），
    // 所以最终顺序是 REROUTE_BRIDGE → GRADE_RESULT_BRIDGE → focusNodes。
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;`,
    to: `${GRADE_RESULT_BRIDGE}  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;`,
    why: '「退出调色后在调色节点后落一张成品图」需要 nodes 的写权限（只有这一层有）',
  },
];

{
  const problems = [];
  for (const patch of REROUTE_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 转接节点补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  const componentTarget = path.join(VENDOR, 'src/stable/nodes/canvasImageNodes.tsx');
  if (!fs.existsSync(componentTarget)) {
    throw new Error('[vendor] 转接节点组件没找到落点：src/stable/nodes/canvasImageNodes.tsx');
  }
  fs.appendFileSync(componentTarget, JUNCTION_NODE_COMPONENT);
  console.log(
    `[vendor] 转接节点：${REROUTE_PATCHES.length} 处锚点 + 组件追加（Junction）`,
  );
}

// ---------------------------------------------------------------- 3.21) 仿色节点（Color Match，v1.131）

/**
 * 用户 2026-12-12 原话：「仿色节点单独作为一个节点出现，不要和合成器抢位置」。
 *
 * 所以参考仿色（GradeMirror 外挂 CLI）从「调色节点卡上的第二个按钮」改成**独立节点类型**：
 *   - 调色卡片只剩「合成器」一个按钮（回到 v1.129 的干净形态）；
 *   - 仿色有自己的一格卡：两个输入口（1 原片 / 2 参考），跑完把结果写回**本节点**的
 *     resultUrl —— 卡片显示成品，下游也能直接把它当图像来源（nodeMediaKind = image），
 *     不再额外往画布上落一张「仿色结果」图。
 *
 * 与视频超分（v1.100）的取舍不同：超分落成普通 Video 节点是因为生成链路/批次审批/历史
 * 都按 Video 分流；仿色是纯本地 CLI 操作，不经过生成管线，所以可以像 Image Compare /
 * Image Composite / Color Grade 那样做一个真类型。注册点照它们那一套复制（11 处锚点）。
 *
 * 依赖顺序：本段必须排在 3.10（调色）与 3.11（转接）之后 —— 锚点用的是它们改完的样子。
 */
const COLOR_MATCH_NODE_COMPONENT = `
/**
 * 仿色节点（dsh-aifisher-canvas v1.131）—— 独立成节点，不占调色（合成器）卡片的位置。
 * 只认前两个输入口：第 1 张=原片，第 2 张=调色参考；点了交给本机 GradeMirror CLI 算。
 * 结果直接写回本节点的 resultUrl：卡片显示成品，下游把它当图像来源用。
 */
export function CanvasColorMatchNode(
  React: Runtime,
  props: Props,
  { Frame, Header, Empty }: Components,
) {
  const images = imagesOf(props.connectedImageNodes, 2);
  const data = props.data as NodeData & {
    resultUrl?: string;
    projectId?: string;
    matchState?: string;
    matchMessage?: string;
  };
  const resultUrl = typeof data.resultUrl === 'string' ? data.resultUrl : '';
  const matchState = typeof data.matchState === 'string' ? data.matchState : '';
  const matchMessage = typeof data.matchMessage === 'string' ? data.matchMessage : '';
  const update = props.onUpdate as
    | ((id: string, patch: Record<string, unknown>) => void)
    | undefined;
  /**
   * v1.132：旧节点的 projectId 可能是空的（搜索面板建的节点以前不带项目 id），
   * host 侧 /grademirror/fit 需要它 —— 从上游素材 URL 里认项目
   * （形如 /api/aifisher/canvas/media/<projectId>/images/...），这样不用重建节点。
   */
  const projectOf = (node?: { url?: string }) => {
    const url = node?.url || '';
    const marker = '/media/';
    const at = url.indexOf(marker);
    if (at < 0) return undefined;
    const rest = url.slice(at + marker.length);
    const end = rest.indexOf('/');
    const id = end < 0 ? rest : rest.slice(0, end);
    return id || undefined;
  };
  const projectId =
    (typeof data.projectId === 'string' && data.projectId) ||
    projectOf(images[0]) ||
    projectOf(images[1]);
  const ready = images.length >= 2;
  const runMatch = (event: { stopPropagation(): void }) => {
    event.stopPropagation();
    if (!ready) {
      update?.(data.id, {
        matchState: 'error',
        matchMessage: '先连两张图：第 1 张原片、第 2 张参考',
      });
      return;
    }
    const bridge = (window as unknown as {
      __FISHERAI_GRADEMIRROR__?: { run(options: Record<string, unknown>): void };
    }).__FISHERAI_GRADEMIRROR__;
    if (!bridge?.run) {
      update?.(data.id, { matchState: 'error', matchMessage: '本页没加载仿色桥，刷新画布页再试' });
      return;
    }
    update?.(data.id, { matchState: 'running', matchMessage: '已交给 GradeMirror…' });
    bridge.run({
      nodeId: data.id,
      projectId,
      sourceUrl: images[0].url,
      referenceUrl: images[1].url,
      onState: ({ message }: { message: string }) => {
        update?.(data.id, { matchState: 'running', matchMessage: message });
      },
      onDone: ({ url, elapsedMs }: { url: string; elapsedMs?: number }) => {
        const seconds = elapsedMs ? Math.round(elapsedMs / 1000) : 0;
        update?.(data.id, {
          resultUrl: url,
          resultUrls: [url],
          status: 'success',
          matchState: 'done',
          matchMessage: seconds ? '仿色完成 · ' + seconds + 's' : '仿色完成',
        });
      },
      onError: ({ message }: { message: string }) => {
        update?.(data.id, { matchState: 'error', matchMessage: message });
      },
    });
  };
  const slot = (label: string, index: number) =>
    React.createElement(
      'div',
      { key: label, className: 'flex flex-col items-center gap-1' },
      React.createElement(
        'div',
        {
          title: label + '（第 ' + (index + 1) + ' 个输入口）',
          className:
            'flex h-9 w-9 items-center justify-center overflow-hidden rounded border border-[var(--af-border-control)] bg-[var(--af-surface-raised)] text-[9px] text-[var(--af-text-muted)]',
        },
        images[index]?.url
          ? React.createElement('img', {
              src: images[index].url,
              alt: label,
              draggable: false,
              className: 'h-full w-full object-cover pointer-events-none',
            })
          : index + 1,
      ),
      React.createElement(
        'span',
        { className: 'text-[9px] text-[var(--af-text-muted)]' },
        label,
      ),
    );
  return React.createElement(
    Frame,
    frameProps(props),
    React.createElement(Header, headerProps(props)),
    React.createElement(
      'div',
      {
        'data-fisherai-color-match': 'true',
        className:
          'relative w-full h-full rounded-lg overflow-hidden bg-[var(--af-surface)] ' +
          (ready ? 'cursor-pointer' : 'cursor-default'),
      },
      resultUrl
        ? React.createElement(
            'div',
            {
              'data-af-media-chrome': 'true',
              className:
                'absolute inset-0 rounded-lg overflow-hidden bg-[var(--af-media-bg)] shadow-xl',
            },
            React.createElement('img', {
              src: resultUrl,
              alt: '仿色结果',
              className: 'w-full h-full object-cover pointer-events-none',
              draggable: false,
            }),
          )
        : React.createElement(
            'div',
            {
              className:
                'w-full h-full bg-[var(--af-surface)] flex flex-col items-center justify-center gap-2',
            },
            React.createElement(
              'div',
              { className: 'text-[var(--af-text-muted)]' },
              React.createElement(Empty, { size: 32 }),
            ),
            React.createElement(
              'div',
              { className: 'flex items-center gap-1.5' },
              slot('原片', 0),
              slot('参考', 1),
            ),
            React.createElement(
              'div',
              { className: 'text-[10px] text-[var(--af-text-muted)]' },
              ready ? '点「仿色」出图' : '连两张图：1 原片、2 参考',
            ),
          ),
      React.createElement(
        'button',
        {
          type: 'button',
          'data-fisherai-run-match': 'true',
          title: '参考仿色（GradeMirror）：第 1 个输入当原片，第 2 个当调色参考',
          className:
            'absolute right-2 top-2 z-10 h-7 px-2 rounded-md text-[10px] font-bold bg-black/55 text-white hover:bg-black/75 backdrop-blur-sm disabled:opacity-40',
          disabled: matchState === 'running',
          onPointerDown: (event: { stopPropagation(): void }) => event.stopPropagation(),
          onClick: runMatch,
        },
        matchState === 'running' ? '仿色中…' : '仿色',
      ),
      matchMessage
        ? React.createElement(
            'div',
            {
              'data-fisherai-match-status': 'true',
              className:
                'absolute left-2 bottom-2 z-10 max-w-[calc(100%-16px)] rounded bg-black/60 px-2 py-1 text-[10px] leading-tight text-white/90 backdrop-blur-sm',
            },
            matchMessage,
          )
        : null,
    ),
  );
}
`;

const COLOR_MATCH_PATCHES = [
  {
    file: 'src/stable/dialogs/canvasDialogs.ts',
    from: "export { CanvasCompareNode, CanvasCompositeNode, CanvasColorGradeNode, CanvasJunctionNode } from '../nodes/canvasImageNodes';",
    to: "export { CanvasCompareNode, CanvasCompositeNode, CanvasColorGradeNode, CanvasJunctionNode, CanvasColorMatchNode } from '../nodes/canvasImageNodes';",
    why: '对话框导出仿色组件',
  },
  {
    file: 'src/stable/app/canvasComponents.ts',
    from: `export const JunctionNode = bind(Dialogs.CanvasJunctionNode)(() => [
  { Frame: NodeFrame, Header: NodeHeader, Empty: Icons.Layers },
]);`,
    to: `export const JunctionNode = bind(Dialogs.CanvasJunctionNode)(() => [
  { Frame: NodeFrame, Header: NodeHeader, Empty: Icons.Layers },
]);
export const ColorMatchNode = bind(Dialogs.CanvasColorMatchNode)(() => [
  { Frame: NodeFrame, Header: NodeHeader, Empty: Icons.Layers },
]);`,
    why: '绑定仿色组件',
  },
  {
    file: 'src/stable/app/canvasComponents.ts',
    from: "  'Junction': JunctionNode,",
    to: "  'Junction': JunctionNode,\n  'Color Match': ColorMatchNode,",
    why: 'type → 仿色组件映射',
  },
  {
    file: 'src/stable/canvas/canvasConnections.ts',
    from: "  'Color Grade',\n  'Junction',\n  'ComfyUI',",
    to: "  'Color Grade',\n  'Junction',\n  'Color Match',\n  'ComfyUI',",
    why: '图像来源白名单（下游能把仿色结果当图像用）',
  },
  {
    file: 'src/stable/canvas/canvasConnections.ts',
    from: `  } else if (!parentIds.includes(options.parentId)) {
    parentIds.push(options.parentId);
  }`,
    to: `  } else if (child.type === 'Color Match' && !parentIds.includes(options.parentId)) {
    // 仿色只有两个槽：满了就顶掉第二张（参考），原片永远留在第 1 位。
    const nextParentIds =
      parentIds.length < 2 ? [...parentIds, options.parentId] : [parentIds[0], options.parentId];
    parentIds.splice(0, parentIds.length, ...nextParentIds);
  } else if (!parentIds.includes(options.parentId)) {
    parentIds.push(options.parentId);
  }`,
    why: '仿色只收两张图（第 1 张原片、第 2 张参考）',
  },
  {
    file: 'src/stable/nodes/canvasNodeFrame.tsx',
    from: "  'Color Grade': '调色',\n  'Junction': '转接',",
    to: "  'Color Grade': '调色',\n  'Junction': '转接',\n  'Color Match': '仿色',",
    why: '节点标题',
  },
  {
    file: 'src/stable/nodes/nodeFramework.ts',
    from: `  {
    type: 'comfyui',`,
    to: `  {
    type: 'color-match',
    category: 'tool',
    inputs: [{ id: 'images', media: ['image'], required: true, multiple: true, maximum: 2 }],
    outputs: [{ id: 'image', media: ['image'], multiple: true }],
    initialStatus: 'idle',
  },
  {
    type: 'comfyui',`,
    why: '节点框架定义（两个图像口）',
  },
  {
    file: 'src/stable/nodes/nodeFramework.ts',
    from: "  'Color Grade': 'color-grade',\n  'Junction': 'junction',",
    to: "  'Color Grade': 'color-grade',\n  'Junction': 'junction',\n  'Color Match': 'color-match',",
    why: '节点框架类型别名',
  },
  {
    file: 'src/stable/media/mediaNodeSizing.ts',
    from: "  'Color Grade',\n]);",
    to: "  'Color Grade',\n  'Color Match',\n]);",
    why: '可缩放节点类型',
  },
  {
    file: 'src/stable/canvas/canvasAssetInsertion.ts',
    from: "  'Color Grade',\n  'ComfyUI',",
    to: "  'Color Grade',\n  'Color Match',\n  'ComfyUI',",
    why: '拖素材可建节点',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: "  if ((target.type === 'Image Composite' || target.type === 'Color Grade') && (target.parentIds?.length ?? 0) >= 10) return nodes;",
    to: "  if (target.type === 'Color Match' && (target.parentIds?.length ?? 0) >= 2) return nodes;\n  if ((target.type === 'Image Composite' || target.type === 'Color Grade') && (target.parentIds?.length ?? 0) >= 10) return nodes;",
    why: '输入上限 2 张',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: "          (created.type === 'Image Composite' || created.type === 'Color Grade') &&",
    to: "          (created.type === 'Image Composite' ||\n            created.type === 'Color Grade' ||\n            created.type === 'Color Match') &&",
    why: '建节点时继承上游宽高比',
  },
  {
    file: 'src/stable/dialogs/canvasContextMenu.tsx',
    from: `            {item(
              {
                label: '调色',
                icon: 'composite',
                action: () => props.onSelectType('Color Grade'),
              },
              true,
            )}`,
    to: `            {item(
              {
                label: '调色',
                icon: 'composite',
                action: () => props.onSelectType('Color Grade'),
              },
              true,
            )}
            {item(
              {
                label: '仿色',
                icon: 'compare',
                action: () => props.onSelectType('Color Match'),
              },
              true,
            )}`,
    why: '右键菜单「添加节点」',
  },
];

{
  const problems = [];
  for (const patch of COLOR_MATCH_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(`[vendor] 仿色节点补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`);
  }
  const componentTarget = path.join(VENDOR, 'src/stable/nodes/canvasImageNodes.tsx');
  if (!fs.existsSync(componentTarget)) {
    throw new Error('[vendor] 仿色节点组件没找到落点：src/stable/nodes/canvasImageNodes.tsx');
  }
  fs.appendFileSync(componentTarget, COLOR_MATCH_NODE_COMPONENT);
  console.log(
    `[vendor] 仿色节点：${COLOR_MATCH_PATCHES.length} 处锚点 + 组件追加（Color Match）`,
  );
}

// ---------------------------------------------------------------- 4) 生成样式模块

/**
 * canvas.css 顶部那段是 AIFISHER 独立外壳的全局规则：
 *   html, body, #root { width/height:100%; margin:0; overflow:hidden }
 *   body { color/background-color }
 * 注入到 DSH 页面里会连带改掉 DSH 自己的 html/body。这里用容器选择器替换掉，
 * 保持文件里其余规则（.text-node-typography / .tiptap-editor / .custom-scrollbar ...）原样。
 */
const SHELL_BLOCK = /html,\s*\r?\nbody,\s*\r?\n#root\s*\{[^}]*\}\s*\r?\nbody\s*\{[^}]*\}/m;
const SHELL_BLOCK_REPLACEMENT = `.af-canvas-mount {
  width: 100%;
  height: 100%;
  margin: 0;
  overflow: hidden;
  overscroll-behavior: none;
  color: var(--af-text);
  background-color: var(--af-canvas, #050505);
}`;

/**
 * 上游 canvas.css 顶部还有 Tailwind 的构建期指令：
 *   @import 'tailwindcss' source(none);
 *   @source "../";
 *   @source not "../**\/*.test.*";
 * 这两类是给 Vite+Tailwind 编译用的，运行时注入的 CSS 里必须去掉：
 * 浏览器会把 `@import 'tailwindcss'` 当相对 URL 去请求（404 噪音）。
 * Tailwind 的编译由 scripts/build-canvas-css.mjs 按 tailwind-entry.css 单独跑。
 */
const TAILWIND_DIRECTIVE = /^[ \t]*@(import\s+['"]tailwindcss[^'"]*['"][^;]*|source\b.*)[ \t]*;?[ \t]*\r?\n/gm;

const parts = [];
let neutralized = false;
let strippedDirectives = 0;
for (const rel of cssFiles) {
  const abs = path.join(VENDOR, 'src', rel);
  let css = fs.readFileSync(abs, 'utf8');
  const before = css;
  css = css.replace(SHELL_BLOCK, () => {
    neutralized = true;
    return SHELL_BLOCK_REPLACEMENT;
  });
  css = css.replace(TAILWIND_DIRECTIVE, () => {
    strippedDirectives += 1;
    return '';
  });
  if (css !== before) {
    // 替换结果写回源码树，保持 "vendor 里的 CSS 就是最终生效的 CSS" 这一直觉
    fs.writeFileSync(abs, css);
  }
  parts.push(`/* ===== ${rel} ===== */\n${css.trim()}`);
}

const stylesModule = `/**
 * 由 scripts/vendor-aifisher.mjs 生成，请勿手改。
 *
 * 上游源码里 \`import './x.css'\` 已被摘掉，CSS 汇总到这里，
 * 由 client 半在挂载画布时注入一个 <style data-aifisher-canvas>。
 * 顺序 = 源码里首次 import 的顺序。
 */
export const AIFISHER_CSS_FILES: readonly string[] = ${JSON.stringify(cssFiles, null, 2)};

export const AIFISHER_CSS = ${JSON.stringify(parts.join('\n\n'))};
`;

fs.writeFileSync(path.join(VENDOR, 'styles.generated.ts'), stylesModule);

// ---------------------------------------------------------------- 3.10) 版本号对齐

/**
 * 上游 `app/canvasComponents.ts` 写的是 `import { version } from '../../../package.json'`
 * —— 从 vendor 里的相对路径解析出来是 **vendor/aifisher/package.json**，也就是上游自己的
 * 版本（2.0.7）。画布看板左上角那个「v2.0.7」、以及任何读 `versionInfo.version` 的地方
 * 都来自它。移植后这里应该显示本插件的版本，否则用户会以为装的是别的东西。
 *
 * 做法：每次 vendor 重建后，把 vendor/aifisher/package.json 的 version 写成本仓库
 * package.json 的 version。上游源码一个字不用改，也不影响依赖解析（vendor 下没有
 * node_modules，依赖全部走本仓库）。
 */
const OWN_PKG = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const VENDOR_PKG_PATH = path.join(VENDOR, 'package.json');
const vendorPkg = JSON.parse(fs.readFileSync(VENDOR_PKG_PATH, 'utf8'));
const versionAligned = vendorPkg.version !== OWN_PKG.version;
if (versionAligned) {
  vendorPkg.version = OWN_PKG.version;
  fs.writeFileSync(VENDOR_PKG_PATH, `${JSON.stringify(vendorPkg, null, 2)}\n`);
}

// ---------------------------------------------------------------- 3.13) Markdown → 文本节点（v1.87）

/**
 * 用户 2026-11-01 原话：「现在画布里的文本节点不兼容 .md 格式的文件，导入 .md 文件内容
 * 格式完全不正确。可以做一个能直接拖入 .md 文件到画布生成文本节点」。
 *
 * 病根：上游「导入文本」把文件送去 host 的 `/agent/drama/script` 解析，拿回来的是**纯文本**
 * —— `## 标题`、`- 列表`、`**加粗**` 全成了字面量，节点里自然「格式完全不正确」。
 *
 * 四处小改动（都不动上游的 DOM 结构，也不改 tiptap schema）：
 *   ① textDocument.ts **末尾追加** `textDocumentFromMarkdown()` 与 `isMarkdownFileName()`。
 *      源码单独存在 `scripts/vendor-patches/text-document-markdown.ts`：两三处正则里全是
 *      反斜杠，塞进模板字符串会被吃掉一层，单独成文件才能原样追加、也方便单独读。
 *      （vendor 里不能新增文件 —— 3.9 段要求覆盖文件必须对应已存在的上游文件。）
 *   ② textNodeImport.ts：`.md/.markdown` 走**本机**解析（`file.text()` + 上面的转换器），
 *      不再交给 host 拉纯文本；其它文档（docx/csv…）原路不变。
 *   ③ CanvasTextNodeContent.tsx：「导入文本」把解析出的富文档一起交给 importText，
 *      追加模式也照用（拿 resolveTextDocument 现成的那条路）。
 *   ④ canvasNodeState.ts：`fisherai:add-canvas-node` 接受 `detail.textPatch` —— 拖入时
 *      节点一建出来就带正文，不会先空一帧再被填。
 *
 * 落库口径不变：textContent（纯文本镜像）与 textRichContent（tiptap 文档）必须由
 * createTextDocumentPatch 一起产出，否则 resolveTextDocument 校验不过会退回纯段落。
 */
const MARKDOWN_TEXT_PATCHES = [
  {
    file: 'src/stable/text/textNodeImport.ts',
    from: "import { readAgentDocument } from '../agent/agentDocuments';",
    to:
      "import { readAgentDocument } from '../agent/agentDocuments';\n" +
      '// dsh-aifisher-canvas v1.87：Markdown 在本机解析成富文档（host 那条路只给回纯文本）。\n' +
      'import {\n  createTextDocumentPatch,\n  isMarkdownFileName,\n  textDocumentFromMarkdown,\n} from \'./textDocument\';',
    why: 'Markdown 走本机解析：补 import',
  },
  {
    file: 'src/stable/text/textNodeImport.ts',
    from: '): Promise<{ name: string; text: string }> {',
    to: '): Promise<{ name: string; text: string; document?: unknown }> {',
    why: 'Markdown 走本机解析：返回值带上富文档',
  },
  {
    file: 'src/stable/text/textNodeImport.ts',
    from:
      "  const document = await readAgentDocument(file, signal, { preserveWhitespace: true });\n" +
      "  if (signal.aborted) throw new DOMException('已取消', 'AbortError');\n" +
      "  if (!document.text.trim()) throw new Error('文档中没有可导入的正文。');\n" +
      '  return { name: document.name, text: document.text };',
    to:
      '  // dsh-aifisher-canvas v1.87：`.md/.markdown` 不走 host 解析（那条路只会给回纯文本，\n' +
      '  // 标题/列表/加粗全变成字面量），本机把正文读成 Markdown 再转成节点富文档。\n' +
      '  if (isMarkdownFileName(file.name)) {\n' +
      '    // FileReader 而不是 Blob.text()：老环境与回归用的 jsdom 都没有 File.text()。\n' +
      '    const source = await new Promise<string>((resolve, reject) => {\n' +
      '      const reader = new FileReader();\n' +
      "      reader.onload = () => resolve(String(reader.result ?? ''));\n" +
      "      reader.onerror = () => reject(new Error('文档读取失败'));\n" +
      '      reader.readAsText(file);\n' +
      '    });\n' +
      "    if (signal.aborted) throw new DOMException('已取消', 'AbortError');\n" +
      "    if (!source.trim()) throw new Error('文档中没有可导入的正文。');\n" +
      '    const patch = createTextDocumentPatch(textDocumentFromMarkdown(source));\n' +
      '    return { name: file.name, text: patch.textContent, document: patch.textRichContent };\n' +
      '  }\n' +
      "  const document = await readAgentDocument(file, signal, { preserveWhitespace: true });\n" +
      "  if (signal.aborted) throw new DOMException('已取消', 'AbortError');\n" +
      "  if (!document.text.trim()) throw new Error('文档中没有可导入的正文。');\n" +
      '  return { name: document.name, text: document.text };',
    why: 'Markdown 走本机解析：读完就转富文档',
  },
  {
    file: 'src/stable/text/CanvasTextNodeContent.tsx',
    from: "  const [pendingImport, setPendingImport] = useState<{ name: string; text: string } | null>(null);",
    to:
      '  // `document` 是 Markdown 解析出来的富文档（v1.87）；其它格式没有这一项，按纯文本落。\n' +
      '  const [pendingImport, setPendingImport] = useState<{\n' +
      '    name: string;\n' +
      '    text: string;\n' +
      '    document?: unknown;\n' +
      '  } | null>(null);',
    why: '导入文本：待确认的导入带上富文档',
  },
  {
    file: 'src/stable/text/CanvasTextNodeContent.tsx',
    from: "  const importText = (text: string, mode: 'append' | 'replace') => {",
    to:
      "  // v1.87：`rich` 有值时按富文档落库（Markdown 导入），否则仍是纯文本逐行成段。\n" +
      "  const importText = (text: string, mode: 'append' | 'replace', rich?: unknown) => {",
    why: '导入文本：接收富文档',
  },
  {
    file: 'src/stable/text/CanvasTextNodeContent.tsx',
    from: '    const incoming = textDocumentFromPlainText(text);',
    to:
      '    const incoming = rich\n' +
      '      ? resolveTextDocument(text, rich)\n' +
      '      : textDocumentFromPlainText(text);',
    why: '导入文本：有富文档就按富文档（含 schema 校验）',
  },
  {
    file: 'src/stable/text/CanvasTextNodeContent.tsx',
    from: "      else importText(imported.text, 'replace');",
    to: "      else importText(imported.text, 'replace', imported.document);",
    why: '导入文本：把富文档带进去',
  },
  {
    file: 'src/stable/text/CanvasTextNodeContent.tsx',
    from: "                onClick={() => importText(pendingImport.text, 'replace')}",
    to: "                onClick={() => importText(pendingImport.text, 'replace', pendingImport.document)}",
    why: '导入确认框：替换正文也要带富文档',
  },
  {
    file: 'src/stable/text/CanvasTextNodeContent.tsx',
    from: "                onClick={() => importText(pendingImport.text, 'append')}",
    to: "                onClick={() => importText(pendingImport.text, 'append', pendingImport.document)}",
    why: '导入确认框：追加到末尾也要带富文档',
  },
  {
    file: 'src/stable/nodes/canvasNodeState.ts',
    from: '        place?: boolean;\n      }>).detail;',
    to: '        place?: boolean;\n        /** 拖入文本文件时一起带来的正文（textContent + textRichContent）。 */\n        textPatch?: Partial<CanvasNode>;\n      }>).detail;',
    why: '建节点事件：接受正文补丁',
  },
  {
    file: 'src/stable/nodes/canvasNodeState.ts',
    // v1.132：建节点那一行现在会带上当前项目 id（projectId），锚点跟着改。
    from: '      let node = createCanvasNode(runtime, detail.type, { x: point.x, y: point.y }, projectId);',
    to:
      '      let node = createCanvasNode(runtime, detail.type, { x: point.x, y: point.y }, projectId);\n' +
      '      // dsh-aifisher-canvas v1.87：拖入 .md/.txt 时把正文一起写进去（同一个 updateCanvasNode，\n' +
      '      // 与节点里手改走同一条路）。镜像文本与富文档的一致性由调用方的\n' +
      '      // createTextDocumentPatch 保证 —— 这里只负责贴上去。\n' +
      '      if (detail.textPatch && node.type === \'Text\') {\n' +
      '        const applied = updateCanvasNode([node], node.id, detail.textPatch, runtime);\n' +
      '        if (applied[0]) node = applied[0];\n' +
      '      }',
    why: '建节点事件：建完立刻带正文',
  },
  {
    file: 'src/stable/nodes/canvasNodeState.ts',
    from: '        textPatch?: Partial<CanvasNode>;\n      }>).detail;',
    to: '        textPatch?: Partial<CanvasNode>;\n        /** 同一次手势的稳定标识：带它时才做「一次只建一个」去重（v1.89）。 */\n        createKey?: string;\n      }>).detail;',
    why: '建节点事件：接受去重键',
  },
  {
    file: 'src/stable/nodes/canvasNodeState.ts',
    from:
      '      const point = detail.point;\n' +
      '      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;',
    to:
      '      const point = detail.point;\n' +
      '      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;\n' +
      '      // dsh-aifisher-canvas v1.89：同一次「建节点」只落一个节点。\n' +
      '      // 拖入文本文件时落点与正文完全一致，一旦这次手势被处理了两遍（监听器装了两份 /\n' +
      '      // dataTransfer.files 给了重复的一份），画布上就会叠出两张一模一样的卡。\n' +
      '      // 只有带 createKey 的调用方参与去重 —— Shift+A、agent 批量建节点这些入口不受影响，\n' +
      '      // 它们本来就允许「同一位置、同样内容建两个」。\n' +
      '      if (typeof detail.createKey === \'string\' && detail.createKey.length > 0) {\n' +
      '        const guardHolder = window as unknown as {\n' +
      '          __FISHERAI_CANVAS_CREATE_KEYS__?: Map<string, number>;\n' +
      '          __FISHERAI_CANVAS_CREATE_DUPES__?: number;\n' +
      '        };\n' +
      '        const guard =\n' +
      '          guardHolder.__FISHERAI_CANVAS_CREATE_KEYS__ ??\n' +
      '          (guardHolder.__FISHERAI_CANVAS_CREATE_KEYS__ = new Map<string, number>());\n' +
      '        const guardNow = Date.now();\n' +
      '        const seenAt = guard.get(detail.createKey);\n' +
      '        if (seenAt !== undefined && guardNow - seenAt < 10000) {\n' +
      '          guardHolder.__FISHERAI_CANVAS_CREATE_DUPES__ =\n' +
      '            (guardHolder.__FISHERAI_CANVAS_CREATE_DUPES__ ?? 0) + 1;\n' +
      '          return;\n' +
      '        }\n' +
      '        guard.set(detail.createKey, guardNow);\n' +
      '        if (guard.size > 128) {\n' +
      '          for (const entry of Array.from(guard.entries())) {\n' +
      '            if (guardNow - entry[1] >= 10000) guard.delete(entry[0]);\n' +
      '          }\n' +
      '          while (guard.size > 128) {\n' +
      '            const oldest = guard.keys().next();\n' +
      '            if (oldest.done) break;\n' +
      '            guard.delete(oldest.value);\n' +
      '          }\n' +
      '        }\n' +
      '      }',
    why: '建节点事件：同一次手势只建一个节点',
  },
];

{
  const problems = [];
  for (const patch of MARKDOWN_TEXT_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] Markdown 文本节点补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }

  const snippetPath = path.join(REPO, 'scripts', 'vendor-patches', 'text-document-markdown.ts');
  const textDocumentTarget = path.join(VENDOR, 'src/stable/text/textDocument.ts');
  if (!fs.existsSync(snippetPath)) {
    throw new Error(`[vendor] 找不到 Markdown 转换器源码：${snippetPath}`);
  }
  if (!fs.existsSync(textDocumentTarget)) {
    throw new Error('[vendor] Markdown 转换器没找到落点：src/stable/text/textDocument.ts');
  }
  const snippet = fs.readFileSync(snippetPath, 'utf8').trimEnd();
  const before = fs.readFileSync(textDocumentTarget, 'utf8');
  if (before.includes('textDocumentFromMarkdown')) {
    throw new Error('[vendor] textDocument.ts 里已经有 textDocumentFromMarkdown（重复追加）');
  }
  fs.writeFileSync(textDocumentTarget, `${before.trimEnd()}\n\n${snippet}\n`);
  console.log(
    `[vendor] Markdown 文本节点：${MARKDOWN_TEXT_PATCHES.length} 处锚点 + 转换器追加（${snippet.split('\n').length} 行）`,
  );
}

// ---------------------------------------------------------------- 3.8x) Blender 手感：G 抓取移动 / X 删除
//
// 用户 2026-11-11：「选中按 g 键移动，再次点击 x 或沿着对应的轴向移动。还有删除节点可以用 x 来删除。
// 仿照 blender 的操作逻辑」。
//
// 主画布的键盘快捷键活在 vendor 的 canvasCommands.ts（React hook 里，握着 nodes / viewport /
// setNodes / selectedNodeIds）。抓取移动必须改节点状态，所以只能在这里补 —— 和调色面板
// （src/client/canvas/compositor/editor.ts 的 startGrab）同一套规则：
//   G            = 选中节点跟着鼠标走；再按 X / Y 把位移锁到那个轴（同一个键再按解锁）
//   左键 / Enter = 落下（这一下被吞掉，不会再开始拖节点或清选区），Esc / 右键 = 取消
//   X            = 删除选中节点（和 Delete / Backspace 同义，只认不带修饰键的 X）
//
// 位移以「起手位置 + 起手指针」为基准算（不累加增量），中途缩放 / 锁轴都不会让节点漂。
const BLENDER_KEYS_PATCHES = [
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `function isTextEditor(element: Element | null): boolean {
  return !!element?.closest('input,textarea,[contenteditable]');
}`,
    to: `function isTextEditor(element: Element | null): boolean {
  return !!element?.closest('input,textarea,[contenteditable]');
}

/**
 * 键盘上按的是哪个字母（dsh-aifisher-canvas，补丁 3.8x）。
 *
 * 中文输入法开着时 \`event.key\` 会是 \`Process\` / \`Unidentified\`，只剩
 * \`event.code\`（KeyG / KeyX / KeyY）认得出按键 —— 用户 2026-11-12 报「按 g 之后按 xy
 * 没有锁轴」，所以两种都认，别让输入法状态把画布快捷键吞掉。
 */
function canvasHotkeyLetter(event: KeyboardEvent): string {
  const key = event.key.toLowerCase();
  if (/^[a-z]$/.test(key)) return key;
  const code = event.code || '';
  if (code.length === 4 && code.startsWith('Key')) return code.slice(3).toLowerCase();
  return key;
}`,
    why: '画布快捷键没有「输入法合成时也能认键」的兜底',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `  focusOnNodes: (nodes: CanvasClipboardNode[], ids: string[]) => void;
  groupSelectedNodes: (ids: string[]) => void;
}`,
    to: `  focusOnNodes: (nodes: CanvasClipboardNode[], ids: string[]) => void;
  groupSelectedNodes: (ids: string[]) => void;
  /** 结束一次编辑时把当前状态推进撤销栈（G 抓取移动用；不给就不记历史）。 */
  pushHistory?: () => void;
}`,
    why: '画布命令的可选项里缺 pushHistory（G 抓取要能撤销）',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `    focusOnNodes,
    groupSelectedNodes,
  } = options;`,
    to: `    focusOnNodes,
    groupSelectedNodes,
    pushHistory,
  } = options;`,
    why: '画布命令没解构 pushHistory',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        isTextEditor(document.activeElement) ||
        (event.target instanceof Element && isTextEditor(event.target))
      )
        return;
      const key = event.key.toLowerCase();
      if (event.ctrlKey && key === 'z' && !event.shiftKey) {`,
    to: `    const onKeyDown = (event: KeyboardEvent) => {
      // 焦点在输入框 / 文本节点里时让路。不再按 event.isComposing 整段跳过：
      // 中文输入法开着时单键（G / X / Y / A）不该被「合成状态」吃掉，
      // 真正的文本框已经由 isTextEditor 挡住了。
      if (
        isTextEditor(document.activeElement) ||
        (event.target instanceof Element && isTextEditor(event.target))
      )
        return;
      // 调色合成器（全屏模态层 .cg-root）开着时，画布快捷键一律让路。
      // 用户 2026-11-12 报「再次调色后点击保存退出到主页面，调色节点和新的输出图像会消失」：
      // 合成器里按 X 删的是合成节点，同一个按键以前会顺着冒泡把画布上**选中的调色节点**
      // 也删掉（打开合成器点的就是它），子节点的连线被一起清掉，下一轮落图就找不到源节点了。
      // 判定和打标在 src/client/canvas/knife.ts 的 compositorOwnsPointer() 是同一个属性。
      if (document.querySelector('[data-fisherai-compositor]')) return;
      const key = canvasHotkeyLetter(event);
      // A = 全选节点 / Alt+A = 取消选择（Blender 手感；Ctrl+A 在画布里选节点而不是选网页文字）。
      // 用户 2026-11-12：「节点全选之后按 g 移动只会移动一个」——先得有个全选的口令。
      if (key === 'a' && !event.shiftKey) {
        if (event.altKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          setSelectedNodeIds([]);
          return;
        }
        if (!event.altKey) {
          event.preventDefault();
          setSelectedNodeIds(nodes.map((node) => node.id));
          return;
        }
      }
      if (event.ctrlKey && key === 'z' && !event.shiftKey) {`,
    why: '画布快捷键没有全选（A/Alt+A）且被输入法合成状态整段跳过',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `  hooks.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {`,
    to: `  // ---- dsh-aifisher-canvas：Blender 手感（G 抓取移动 / X 删除），见补丁 3.8x --------
  //
  // 位移以「起手位置 + 起手指针」为基准算，不累加增量：中途锁轴 / 缩放都不会漂。
  // 监听器只在抓取期间挂在 window 上（capture 阶段），落下 / 取消就摘掉；
  // 不用 effect 依赖 —— 拖动会不停改 nodes，effect 每次重跑会把手势打断。
  const grabRef = hooks.useRef<{
    ids: string[];
    positions: Map<string, { x: number; y: number }>;
    startX: number;
    startY: number;
    zoom: number;
    axis: 'x' | 'y' | null;
    moved: boolean;
    apply: () => void;
    stop: () => void;
  } | null>(null);

  const stopGrab = hooks.useCallback(
    (commit: boolean) => {
      const grab = grabRef.current;
      if (!grab) return;
      grabRef.current = null;
      grab.stop();
      if (!commit) {
        // 取消：把位置放回起手那一刻（不记历史）
        setNodes((current) =>
          current.map((node) => {
            const start = grab.positions.get(node.id);
            return start ? { ...node, x: start.x, y: start.y } : node;
          }),
        );
        return;
      }
      if (!grab.moved) return;
      const commitHistory = pushHistory;
      if (!commitHistory) return;
      // 等 React 把最后一帧位置提交完再记历史（和 vendor 拖节点松手后的 deferFrame 同一做法）
      const run = () => commitHistory();
      if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
      else window.setTimeout(run, 16);
    },
    [pushHistory, setNodes],
  );

  const startGrab = hooks.useCallback(() => {
    if (grabRef.current) return;
    const ids = selectedNodeIds.filter((id) => nodes.some((node) => node.id === id));
    if (!ids.length) return;
    const positions = new Map<string, { x: number; y: number }>();
    for (const node of nodes) {
      if (ids.includes(node.id)) positions.set(node.id, { x: node.x, y: node.y });
    }
    const origin = pointer.current ?? { clientX: 0, clientY: 0 };
    const zoom = Number.isFinite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1;
    const grab: NonNullable<typeof grabRef.current> = {
      ids,
      positions,
      startX: origin.clientX,
      startY: origin.clientY,
      zoom,
      axis: null,
      moved: false,
      apply: () => undefined,
      stop: () => undefined,
    };
    const applyAt = (clientX: number, clientY: number) => {
      let dx = (clientX - grab.startX) / grab.zoom;
      let dy = (clientY - grab.startY) / grab.zoom;
      if (grab.axis === 'x') dy = 0;
      else if (grab.axis === 'y') dx = 0;
      if (Math.abs(dx) > 0.001 || Math.abs(dy) > 0.001) grab.moved = true;
      setNodes((current) =>
        current.map((node) => {
          const home = grab.positions.get(node.id);
          return home ? { ...node, x: home.x + dx, y: home.y + dy } : node;
        }),
      );
    };
    grab.apply = () => {
      const at = pointer.current;
      if (at) applyAt(at.clientX, at.clientY);
    };
    const onMove = (event: PointerEvent) => applyAt(event.clientX, event.clientY);
    const onDown = (event: PointerEvent) => {
      // 落下 / 取消这一下要吞掉：否则会立刻开始拖节点、或点空白把选区清掉
      event.preventDefault();
      event.stopPropagation();
      if (event.button === 0) stopGrab(true);
      else stopGrab(false);
    };
    const onKey = (event: KeyboardEvent) => {
      // 输入法合成时 event.key 可能是 Process，用 canvasHotkeyLetter 退回 event.code
      const key = canvasHotkeyLetter(event);
      if (key === 'x' || key === 'y') {
        event.preventDefault();
        event.stopPropagation();
        grab.axis = grab.axis === key ? null : key;
        grab.apply();
        return;
      }
      if (event.key === 'Enter' || key === 'g') {
        event.preventDefault();
        event.stopPropagation();
        stopGrab(true);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        stopGrab(false);
      }
    };
    const previousCursor = document.body.style.cursor;
    grab.stop = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
      document.body.style.cursor = previousCursor;
    };
    const onBlur = () => stopGrab(false);
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlur);
    document.body.style.cursor = 'move';
    grabRef.current = grab;
  }, [nodes, pointer, selectedNodeIds, setNodes, stopGrab, viewport]);

  // 卸载时把还挂着的抓取监听摘掉（不靠 effect 依赖：拖动中 nodes 会不停变）
  hooks.useEffect(
    () => () => {
      grabRef.current?.stop();
      grabRef.current = null;
    },
    [],
  );

  hooks.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {`,
    why: '画布命令里没有 G 抓取移动',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `      if (key === 'delete' || key === 'backspace') {
        if (selectedNodeIds.length) {`,
    to: `      // G = 抓取移动（Blender 同款；再按 X / Y 锁轴）
      if (key === 'g' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        startGrab();
        return;
      }
      // X 与 Delete / Backspace 同义（Blender 里 X 就是删；Ctrl+X 之类不拦）
      if (
        key === 'delete' ||
        key === 'backspace' ||
        (key === 'x' && !event.ctrlKey && !event.metaKey && !event.altKey)
      ) {
        if (selectedNodeIds.length) {`,
    why: '画布命令的删除键没接 X',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `    groupSelectedNodes,
    handleCopy,
  ]);`,
    to: `    groupSelectedNodes,
    handleCopy,
    startGrab,
  ]);`,
    why: '画布命令的快捷键 effect 依赖里缺 startGrab',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `      groupSelectedNodes: (ke: string[]) => {
        if (ke.length > 1) {
          groupNodes(ke, nodes, setNodes);
        }
      },
    });`,
    to: `      groupSelectedNodes: (ke: string[]) => {
        if (ke.length > 1) {
          groupNodes(ke, nodes, setNodes);
        }
      },
      // G 抓取移动结束时把位置推进撤销栈（Ctrl+Z 能撤）
      pushHistory: () => {
        pushHistory();
      },
    });`,
    why: '画布命令调用处没把 pushHistory 传进去',
  },
];

{
  const problems = [];
  for (const patch of BLENDER_KEYS_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] Blender 手感（G/X）补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] Blender 手感（G 抓取 / X 删除）：${BLENDER_KEYS_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 3.12) 视频超分节点（Video Upscale，v1.100）

/**
 * 用户 2026-11-21：「现在想要做视频超分节点，接入模型 Topaz-Upscale-LowPirce」。
 *
 * 形态：**预设类型**，不是新的 node.type。vendor 的生成链路、批次审批、历史/截帧、
 * agent 契约全都按 `node.type === 'Video'` 分流；另开一个 'Video Upscale' 类型意味着
 * 在十几处分流里逐个补分支，漏一处就是「点了生成、什么都没发生」。
 *
 * 所以「视频超分」= 建节点时下发的 `Video Upscale`：createCanvasNode 先换成 `Video`，
 * 再预置超分模型（按 cloudModelId 找）+ `video-edit` 模式 + 1080p，标题写「视频超分」。
 * 节点底下就是一条正常的 Video 节点，右键菜单和 Shift+A 都能直接建。
 *
 * 补丁四处：
 *   ① canvasVideoComposer：模型带 `promptOptional` 时不要求提示词（超分没有提示词），
 *      提示词框收起；控制条上的「N 秒」不再显示 composer 的 4 秒兜底值。
 *   ② canvasNodeControls：时长为 0 时不画「生成时长」那一行。
 *   ③ canvasNodeOperations：识别预设类型并预置。
 *   ④ canvasContextMenu：「添加节点」里加一项「视频超分」。
 */
const UPSCALE_COMPOSER_PATCHES = [
  {
    file: 'src/stable/nodes/canvasVideoComposer.tsx',
    from: `  const model = models.find((candidate) => candidate.name === node.videoModel) ||
    models[0] || { name: '' };`,
    to: `  const model = models.find((candidate) => candidate.name === node.videoModel) ||
    models[0] || { name: '' };
  // dsh-aifisher-canvas v1.100：超分模型不收提示词，生成按钮不该被空提示词锁住
  const promptOptional = (model as { promptOptional?: boolean }).promptOptional === true;`,
    why: '识别「不需要提示词」的超分模型',
  },
  {
    file: 'src/stable/nodes/canvasVideoComposer.tsx',
    from: `  const modeWarning = !modeKnown
    ? inputs.images === 0
      ? '当前模型不支持文生视频'
      : '当前模型不支持选定的生成模式'`,
    to: `  const modeWarning = !modeKnown
    ? promptOptional
      ? '先连接一段源视频（这个模型只做视频超分）'
      : inputs.images === 0
        ? '当前模型不支持文生视频'
        : '当前模型不支持选定的生成模式'`,
    why: '超分节点没连视频时的提示说人话',
  },
  {
    file: 'src/stable/nodes/canvasVideoComposer.tsx',
    from: `  const hasInput = !!(boundText ? boundText.value : node.prompt || '').trim();`,
    to: `  const hasInput = promptOptional || !!(boundText ? boundText.value : node.prompt || '').trim();`,
    why: '超分模型允许空提示词生成',
  },
  {
    file: 'src/stable/nodes/canvasVideoComposer.tsx',
    from: `            videoSettings={{
              duration,
              parameter: durationParam,
              fixed: fixedDuration !== null || !durationParam,
              // Preserve the existing composer audio toggle and its default.
              audio: node.generate_audio !== false,
            }}`,
    to: `            videoSettings={{
              // 超分：上游按源视频计时，这里的 4 秒是 composer 的兜底默认值，别显示成真实参数
              duration: promptOptional ? 0 : duration,
              parameter: durationParam,
              fixed: fixedDuration !== null || !durationParam,
              // Preserve the existing composer audio toggle and its default.
              audio: promptOptional ? undefined : node.generate_audio !== false,
            }}`,
    why: '超分节点不显示假的「4 秒」与音频开关',
  },
  {
    file: 'src/stable/nodes/canvasVideoComposer.tsx',
    from: `        data-fisherai-bound-text-node-id={boundText?.nodeId}`,
    to: `        style={promptOptional ? { display: 'none' } : undefined}
        data-fisherai-bound-text-node-id={boundText?.nodeId}`,
    why: '超分节点收起提示词输入框',
  },
  {
    file: 'src/stable/nodes/canvasNodeControls.tsx',
    from: '{videoSettings && ` · ${videoSettings.duration}秒`}',
    to: '{videoSettings && videoSettings.duration > 0 && ` · ${videoSettings.duration}秒`}',
    why: '时长为 0（超分）时控制条不显示秒数',
  },
  {
    file: 'src/stable/nodes/canvasNodeControls.tsx',
    from: `          {videoSettings && (
            <div className="mb-3 space-y-2 px-1">`,
    to: `          {videoSettings && videoSettings.duration > 0 && (
            <div className="mb-3 space-y-2 px-1">`,
    why: '时长为 0（超分）时参数弹层里不画「生成时长」',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: `  const image = freshModel(runtime.imageModels, 'image'),
    video = freshModel(runtime.videoModels, 'video');`,
    to: `  const image = freshModel(runtime.imageModels, 'image'),
    video = freshModel(runtime.videoModels, 'video');
  // dsh-aifisher-canvas v1.100：「视频超分」是**预设类型**，落成普通 Video 节点
  // （生成链路 / 批次审批 / 历史与截帧都按 Video 分流，另开类型要把这些门禁全部复制一遍）。
  const upscaleRequested = type === 'Video Upscale';
  if (upscaleRequested) type = 'Video';
  const upscaleModel = upscaleRequested
    ? runtime.videoModels.find((entry) => {
        const extra = entry as unknown as { cloudModelId?: string };
        return extra.cloudModelId === 'Topaz-Upscale-LowPirce'
          || /topaz[-_ ]?upscale/i.test(entry.name);
      })
    : undefined;`,
    why: '建节点时识别「视频超分」预设',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: `  const model =
    type === 'Image'
      ? image
      : type === 'Video'
        ? video`,
    to: `  const model =
    type === 'Image'
      ? image
      : type === 'Video'
        ? (upscaleModel ?? video)`,
    why: '超分预设用超分模型',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: `    prompt: '',
    status: upload ? 'success' : 'idle',`,
    to: `    prompt: '',
    ...(upscaleRequested ? { title: '视频超分' } : {}),
    status: upload ? 'success' : 'idle',`,
    why: '超分节点标题',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: `    videoModel: type === 'Video' ? video?.name : undefined,`,
    to: `    videoModel: type === 'Video' ? (upscaleModel ?? video)?.name : undefined,`,
    why: '超分预设写 videoModel',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: `    videoMode: type === 'Video' ? (video?.videoModes?.[0]?.value ?? 'text-to-video') : undefined,`,
    to: `    videoMode: type === 'Video'
      ? (upscaleRequested ? 'video-edit' : (video?.videoModes?.[0]?.value ?? 'text-to-video'))
      : undefined,`,
    why: '超分预设用「视频编辑」模式（只收一段源视频）',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: `    resolution: type === 'Video' ? '720p' : '1K',`,
    to: `    resolution: type === 'Video' ? (upscaleRequested ? '1080p' : '720p') : '1K',`,
    why: '超分预设默认目标 1080p',
  },
  {
    file: 'src/stable/generation/canvasGeneration.ts',
    from: `        const klingFrames =
          node.type === 'Video' &&
          text(node.videoModel).startsWith('kling-') &&
          (node.parentIds?.length ?? 0) >= 2;
        if (
          (!prompt && !lyrics && !stems && !klingFrames) ||`,
    to: `        const klingFrames =
          node.type === 'Video' &&
          text(node.videoModel).startsWith('kling-') &&
          (node.parentIds?.length ?? 0) >= 2;
        // dsh-aifisher-canvas v1.100：视频超分模型只处理源视频，空提示词不是错误
        const promptOptional =
          node.type === 'Video' &&
          (model as unknown as { promptOptional?: boolean } | undefined)?.promptOptional === true;
        if (
          (!prompt && !promptOptional && !lyrics && !stems && !klingFrames) ||`,
    why: '超分模型空提示词不再被当成「没写提示词」拒掉',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: `  if (type === 'Image' || type === 'Video') {
    const models = type === 'Image' ? runtime.imageModels : runtime.videoModels;
    const selectedModel = models.find((entry) => entry.name === node.model);
    Object.assign(node, newNodeDimensions(type, projectId, selectedModel));
  }`,
    to: `  if (type === 'Image' || type === 'Video') {
    const models = type === 'Image' ? runtime.imageModels : runtime.videoModels;
    const selectedModel = models.find((entry) => entry.name === node.model);
    Object.assign(node, newNodeDimensions(type, projectId, selectedModel));
    // 超分预设的「1080p」是用户点「视频超分」那一瞬的意图，不能被「上一次用过的视频档位」
    // 覆盖（上一次可能只是 480p 草稿）。
    if (upscaleRequested) Object.assign(node, { resolution: '1080p' });
  }`,
    why: '超分预设的 1080p 不被「上次用过的尺寸」覆盖',
  },
  {
    file: 'src/stable/dialogs/canvasContextMenu.tsx',
    from: `            {item(
              {
                label: '调色',
                icon: 'composite',
                action: () => props.onSelectType('Color Grade'),
              },
              true,
            )}`,
    to: `            {item(
              {
                label: '调色',
                icon: 'composite',
                action: () => props.onSelectType('Color Grade'),
              },
              true,
            )}
            {item(
              {
                label: '视频超分',
                icon: 'video',
                action: () => props.onSelectType('Video Upscale'),
              },
              true,
            )}`,
    why: '右键「添加节点」里的视频超分入口',
  },
];

{
  const problems = [];
  for (const patch of UPSCALE_COMPOSER_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 视频超分节点补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 视频超分节点：${UPSCALE_COMPOSER_PATCHES.length} 处（Video Upscale 预设 + 空提示词放行）`);
}

// ---------------------------------------------------------------- 3.13) 图层拆分（Layer Decomposition，v1.101）

/**
 * 用户 2026-11-21：「帮我接这个模型 dola-seedream-5.0-flash-layer-decomposition，我要测试图层拆分功能。
 * 并接入调色节点测试。」
 *
 * host 侧（请求翻译 / 档位 / 结果归一）在 src/host/generation/cloudChannels.ts 与
 * cloudGenerationRouter.ts；vendor 这半边只有两件事：
 *
 *   ① **空提示词放行**：图层拆分的 `prompt` 是可选的（空着 = 上游自动识别主要元素），
 *      而 composer 的「没提示词不让生成」与 canvasGeneration 的那道门都只认视频超分的
 *      `promptOptional`。这里把同一套语义扩到图片（模型条目挂 `promptOptional: true` 才生效）。
 *   ② **「摊开」出口**：一次结果给了多张图（底图 + N 个图层），图片节点头部的「历史 N」里
 *      多一颗「摊开 N」按钮：把每张摊成画布上独立的图片节点，并在右边建一个调色节点把所有
 *      摊开的图接起来（调色节点的输入节点按上游图片数出端口 = 一层一个输入口），
 *      这样「图层拆分 → 调色」一键就能接上。落位/建节点在 canvasApplication 的桥里做
 *      （只有那里够得着 createAgentNode / setNodes）。
 */
const LAYER_DECOMPOSITION_PATCHES = [
  {
    file: 'src/stable/nodes/canvasImageComposer.tsx',
    from: `  const hasInput =
    !!node.imageAngle ||`,
    to: `  // dsh-aifisher-canvas v1.101：图层拆分这类单一用途模型不收提示词（空着 = 自动识别主要元素），
  // 生成按钮不该被空提示词锁住（与视频超分的 promptOptional 同一套语义）。
  const promptOptional = (model as { promptOptional?: boolean }).promptOptional === true;
  const hasInput =
    promptOptional ||
    !!node.imageAngle ||`,
    why: '图层拆分模型允许空提示词生成',
  },
  {
    file: 'src/stable/generation/canvasGeneration.ts',
    from: `        const promptOptional =
          node.type === 'Video' &&
          (model as unknown as { promptOptional?: boolean } | undefined)?.promptOptional === true;`,
    to: `        const promptOptional =
          (node.type === 'Video' || node.type === 'Image') &&
          (model as unknown as { promptOptional?: boolean } | undefined)?.promptOptional === true;`,
    why: '图片的 promptOptional（图层拆分）空提示词不被拒',
  },
  {
    file: 'src/stable/media/canvasImagePreview.tsx',
    from: `  ) : null;
  return (
    <div className={'w-full h-full relative'} data-fisherai-image-preview="true">`,
    to: `  ) : null;
  /**
   * dsh-aifisher-canvas v1.101「转成 PSD」：一次生成回了多张（图层拆分的底图 + N 个图层
   * 就是这种）时，把各层**按位置**扁平合成一张图并写回同一个节点 —— 画布上只留这一个节点
   * （用户原话：「这样拆分出来的图堆叠的形式不好看，就做成一个psd节点，接入调色节点」）。
   *
   * 节点上同时留着 \`layerStack\`（每一层的 URL + bbox）：调色合成器靠它把图层**一层一个口**
   * 递进去、并按原位叠起来；扁平图只是「卡片上看得见的预览 + 下游当普通参考图用」。
   * 合成在 src/client/canvas/layerStack.ts（按 bbox 缩放贴），由
   * \`__FISHERAI_CANVAS_LAYERS__.toPsd\` 调起来写回节点。
   */
  const layerStack = (node as unknown as {
    layerStack?: { width: number; height: number; layers: unknown[] };
  }).layerStack;
  const layerCount = Array.isArray(layerStack?.layers) ? layerStack!.layers.length : 0;
  const hasLayers = layerCount > 0;
  const [flattening, setFlattening] = React.useState(false);
  const psdControl =
    hasLayers && hasResult && !busy ? (
      <button
        type="button"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          event.currentTarget.blur();
          const bridge = (
            window as unknown as {
              __FISHERAI_CANVAS_LAYERS__?: {
                toPsd(input: { sourceId: string }): Promise<{
                  ok: boolean;
                  url?: string;
                  error?: string;
                }>;
              };
            }
          ).__FISHERAI_CANVAS_LAYERS__;
          if (!bridge?.toPsd || flattening) return;
          setFlattening(true);
          void bridge
            .toPsd({ sourceId: node.id })
            .catch((error: unknown) => ({
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }))
            .then((placed) => {
              setFlattening(false);
              if (!placed.ok)
                console.warn(
                  \`[dsh-aifisher-canvas] 转成 PSD 失败：\${placed.error ?? '未知原因'}\`,
                );
            });
        }}
        disabled={flattening}
        data-fisherai-image-psd="true"
        aria-label={\`把 \${layerCount} 层合成一张扁平图\`}
        title="按每层的原始位置合成一张扁平图写回这个节点（图层几何保留，接调色节点时一层一个输入口）"
        className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-[var(--af-surface)] text-[var(--af-text-secondary)] hover:bg-[var(--af-hover)] hover:text-[var(--af-text)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--af-focus)] transition-colors disabled:opacity-60"
      >
        {flattening ? '合成中…' : multiple ? \`转成 PSD · \${layerCount} 层\` : '重合成'}
      </button>
    ) : null;
  const layerBadge = hasLayers ? (
    <span
      data-fisherai-image-layers={String(layerCount)}
      title={\`这个节点是一个 \${layerCount} 层的图层文档（底图 + \${Math.max(0, layerCount - 1)} 个图层）\`}
      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-[var(--af-surface)] text-[var(--af-info)]"
    >
      {layerCount} 层
    </span>
  ) : null;
  const headerControls = (
    <>
      {layerBadge}
      {psdControl}
      {historyControl}
    </>
  );
  return (
    <div className={'w-full h-full relative'} data-fisherai-image-preview="true">`,
    why: '图片节点头部的「转成 PSD」按钮 + 层数徽标',
  },
  {
    file: 'src/stable/media/canvasImagePreview.tsx',
    from: `      {multiple &&
        !expanded &&
        urls.slice(1, 4).map((_, S) => {`,
    to: `      {/* 图层文档不叠卡片：用户 2026-11-21「这样拆分出来的图堆叠的形式不好看」 */}
      {multiple &&
        !expanded &&
        !hasLayers &&
        urls.slice(1, 4).map((_, S) => {`,
    why: '图层文档不再画「一叠卡片」',
  },
  {
    file: 'src/stable/media/canvasImagePreview.tsx',
    from: `        renderHeader(historyControl)`,
    to: `        renderHeader(headerControls)`,
    why: '头部渲染带上摊开按钮',
  },
  {
    file: 'src/stable/media/canvasImagePreview.tsx',
    from: `          {historyControl}
        </div>`,
    to: `          {headerControls}
        </div>`,
    why: '无头部渲染时的兜底位置也带摊开按钮',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;`,
    to: `  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.101
  // 「转成 PSD」落位：把图层文档按位置扁平合成一张图，写回**同一个节点**。
  // 用户原话（2026-11-21）：「这样拆分出来的图堆叠的形式不好看，就做成一个psd节点，接入调色节点」。
  // 卡片的按钮只认 window.__FISHERAI_CANVAS_LAYERS__.toPsd；真正的合成（按 bbox 缩放贴）
  // 在 src/client/canvas/layerStack.ts，通过 __FISHERAI_LAYER_STACK__ 桥调进来。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_LAYERS__?: {
        toPsd(input: { sourceId: string }): Promise<{
          ok: boolean;
          url?: string;
          error?: string;
          layers?: number;
        }>;
      };
    };
    const bridge = {
      async toPsd(input: { sourceId: string }) {
        if (!workflowId || view !== 'canvas') return { ok: false, error: '请先打开项目。' };
        const current: any[] = getNodes() as any[];
        const source = current.find((node) => node.id === input.sourceId);
        if (!source) return { ok: false, error: '找不到这个节点，请刷新后重试。' };
        const stack = source.layerStack;
        const layerCount = Array.isArray(stack?.layers) ? stack.layers.length : 0;
        if (!layerCount) return { ok: false, error: '这个节点上没有图层几何（不是图层拆分的结果）。' };
        const flatten = (
          window as unknown as {
            __FISHERAI_LAYER_STACK__?: {
              flatten(
                stack: unknown,
                projectId: string,
                fallbackUrl?: string,
              ): Promise<{ ok: boolean; url?: string; reason?: string }>;
            };
          }
        ).__FISHERAI_LAYER_STACK__;
        if (!flatten?.flatten)
          return { ok: false, error: '图层合成桥不在（页面还是旧版），刷新一下再试。' };
        const flattened = await flatten.flatten(stack, workflowId, source.resultUrl);
        if (!flattened.url)
          return { ok: false, error: flattened.reason || '图层合成失败。' };
        // 写回同一个节点：一张扁平图 + 保留 layerStack（合成器还要按层递进去）。
        // 标题还是默认的「图片生成」时顺手改成「图层文档 · N 层」—— 用户要的就是「一个 psd 节点」。
        const currentTitle = typeof source.title === 'string' ? source.title.trim() : '';
        const title =
          !currentTitle || currentTitle === '图片生成'
            ? \`图层文档 · \${layerCount} 层\`
            : currentTitle;
        const next = configureAgentNode(getNodes() as any[], source.id, {
          resultUrl: flattened.url,
          resultUrls: [flattened.url],
          title,
          status: 'success',
          resultAspectRatio:
            stack?.width && stack?.height ? \`\${stack.width}/\${stack.height}\` : source.resultAspectRatio,
          layerStack: stack,
        } as never);
        flushSync(() => {
          setNodes(next);
          setSelectedNodeIds([source.id]);
        });
        return { ok: true, url: flattened.url, layers: layerCount };
      },
    };
    holder.__FISHERAI_CANVAS_LAYERS__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_LAYERS__ === bridge)
        holder.__FISHERAI_CANVAS_LAYERS__ = undefined;
    };
  }, [
    configureAgentNode,
    getNodes,
    setNodes,
    setSelectedNodeIds,
    workflowId,
    view,
  ]);
  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;`,
    why: '图片节点「转成 PSD」落位桥（合成一张扁平图写回同一节点）',
  },
  // ---- 3.13b：把图层几何从 host 回执一路送进节点 / 合成器 / 下载 ----
  {
    file: 'src/stable/generation/generationClient.ts',
    from: `  const result = await responseBody(response);
  if (!response.ok) {`,
    to: `  const result = await responseBody(response);
  /**
   * dsh-aifisher-canvas v1.101：图层拆分的**几何**别丢。
   *
   * host 在 /generate-image 的回执里带了 \`layerStack\`（每层 URL + bbox + 文档尺寸），
   * 而 generateMedia 只把 resultUrls 交出去 —— 这里先按 nodeId 存一份，
   * 由 canvasGeneration 在写节点 patch 时取走（取完即删）。
   */
  {
    const layerStack = result.layerStack;
    const nodeId = typeof request.nodeId === 'string' ? request.nodeId : '';
    if (layerStack && nodeId) {
      const holder = window as unknown as {
        __FISHERAI_LAYER_RESULTS__?: Map<string, unknown>;
      };
      if (!holder.__FISHERAI_LAYER_RESULTS__) holder.__FISHERAI_LAYER_RESULTS__ = new Map();
      holder.__FISHERAI_LAYER_RESULTS__.set(nodeId, layerStack);
    }
  }
  if (!response.ok) {`,
    why: 'generationClient：按 nodeId 暂存回执里的 layerStack',
  },
  {
    file: 'src/stable/generation/canvasGeneration.ts',
    from: `            const current = binding.getNodes().find((candidate) => candidate.id === id)!;
            const history = mergeImageResultHistory({ resultUrl: current.resultUrl, resultUrls: current.resultUrls }, urls);
            patch = {
              ...history,
              ...('resultAspectRatio' in metadata
                ? { resultAspectRatio: metadata.resultAspectRatio }
                : {}),
            };`,
    to: `            const current = binding.getNodes().find((candidate) => candidate.id === id)!;
            const history = mergeImageResultHistory({ resultUrl: current.resultUrl, resultUrls: current.resultUrls }, urls);
            // dsh-aifisher-canvas v1.101：图层拆分的几何（generationClient 暂存的那份）
            const layerResults = (
              window as unknown as { __FISHERAI_LAYER_RESULTS__?: Map<string, unknown> }
            ).__FISHERAI_LAYER_RESULTS__;
            const layerStack = layerResults?.get(id);
            if (layerStack) layerResults!.delete(id);
            patch = {
              ...history,
              ...(layerStack ? { layerStack } : {}),
              ...('resultAspectRatio' in metadata
                ? { resultAspectRatio: metadata.resultAspectRatio }
                : {}),
            };`,
    why: 'canvasGeneration：把 layerStack 写进节点 patch',
  },
  {
    file: 'src/stable/nodes/canvasImageNodes.tsx',
    from: `      images: images.map((node) => ({ nodeId: node.id, url: node.url, title: node.title })),`,
    to: `      // dsh-aifisher-canvas v1.101：图层文档把几何一起递进合成器
      // （输入节点会一层一个口展开，并按 bbox 贴回原位）
      images: images.map((node) => ({
        nodeId: node.id,
        url: node.url,
        title: node.title,
        ...((node as unknown as { layerStack?: unknown }).layerStack
          ? { layerStack: (node as unknown as { layerStack?: unknown }).layerStack }
          : {}),
      })),`,
    why: '调色节点：把上游的 layerStack 递给合成器',
  },
  {
    file: 'src/stable/media/canvasImagePreview.tsx',
    from: `  const headerControls = (
    <>
      {layerBadge}
      {psdControl}
      {historyControl}
    </>
  );`,
    to: `  /**
   * 「下载 PSD」：把图层文档写成真的 .psd（一层一个图层、位置/顺序/透明度都按原样），
   * 用户直接丢进 Photoshop 就能继续改（用户 2026-11-21：「psd节点可以下载导入ps里」）。
   * 编码器在 src/client/canvas/psdWriter.ts，由 __FISHERAI_LAYER_STACK__.downloadPsd 调起来。
   */
  const psdDownload =
    hasLayers && hasResult && !busy ? (
      <button
        type="button"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          event.currentTarget.blur();
          const bridge = (
            window as unknown as {
              __FISHERAI_LAYER_STACK__?: {
                downloadPsd(
                  stack: unknown,
                  name: string,
                ): Promise<{ ok: boolean; bytes?: number; error?: string }>;
              };
            }
          ).__FISHERAI_LAYER_STACK__;
          if (!bridge?.downloadPsd) {
            console.warn('[dsh-aifisher-canvas] PSD 下载桥不在（页面还是旧版），刷新一下再试。');
            return;
          }
          void bridge
            .downloadPsd(layerStack, node.title || '图层文档')
            .catch((error: unknown) => ({
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            }))
            .then((saved) => {
              if (!saved.ok)
                console.warn(\`[dsh-aifisher-canvas] 下载 PSD 失败：\${saved.error ?? '未知原因'}\`);
            });
        }}
        data-fisherai-image-psd-download="true"
        aria-label="下载 PSD"
        title="下载成 PSD 文件（一层一个图层、保留位置与顺序，可直接在 Photoshop 里打开）"
        className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium bg-[var(--af-surface)] text-[var(--af-text-secondary)] hover:bg-[var(--af-hover)] hover:text-[var(--af-text)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--af-focus)] transition-colors"
      >
        下载 PSD
      </button>
    ) : null;
  const headerControls = (
    <>
      {layerBadge}
      {psdControl}
      {psdDownload}
      {historyControl}
    </>
  );`,
    why: '图片节点头部「下载 PSD」按钮',
  },
];

{
  const problems = [];
  for (const patch of LAYER_DECOMPOSITION_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 图层拆分补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(
    `[vendor] 图层拆分：${LAYER_DECOMPOSITION_PATCHES.length} 处（空提示词放行 + 摊开图层入口）`,
  );
}

// ---------------------------------------------------------------- 3.16) 复制并移动（Shift+D / Alt+D，v1.103）
//
// 用户 2026-11-21 原话：「做一个画布功能，节点复制并移动。按alt或者shift+d。调色节点也要」。
//
// 语义（照 Blender 的 duplicate，和本插件既有的 G / X / A 同一套手感）：
//   Shift+D / Alt+D = 选中的节点整批复制、原地偏移 40px，复制完直接进入抓取移动：
//     移动鼠标 = 副本跟着走；X / Y = 锁轴；左键 / Enter = 落下；Esc = 连这批复制的节点一起撤销。
//   连线：选中集合内部的线整段复制；连到**没被选中**的上游时继续指着原上游（链接式复制）。
//     这一点和 Ctrl+C / Ctrl+V 相同 —— 复制一张参考图 / 一个调色节点立刻能接着用。
//   调色节点（Color Grade）不需要特殊处理：节点数据是整份克隆，resultUrl / compositorGraph
//     一起带过去，副本打开合成器看到的就是复制时那份图。
//
// 为什么改在这里而不是插件侧：复制要动 nodes / setNodes / 选中态，这些只有 vendor 的
// canvasCommands hook 握着；插件侧没有这份状态，硬造一份反而会和画布打架。
const DUPLICATE_NODE_PATCHES = [
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `import {
  cloneCanvasNodes,
  hasGeneratingCanvasNodes,`,
    to: `import {
  cloneCanvasNodes,
  deleteCanvasNodes,
  hasGeneratingCanvasNodes,`,
    why: '画布命令没导入 deleteCanvasNodes（Esc 取消复制要整批删掉副本）',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `  const handlePaste = hooks.useCallback(() => insertCopy(clipboard.current, true), [insertCopy]);
  const hasCopiedNodes = hooks.useCallback(() => clipboard.current.length > 0, []);`,
    to: `  const handlePaste = hooks.useCallback(() => insertCopy(clipboard.current, true), [insertCopy]);
  const hasCopiedNodes = hooks.useCallback(() => clipboard.current.length > 0, []);

  // ---- dsh-aifisher-canvas：Shift+D / Alt+D 复制并移动（补丁 3.16）----
  //
  // 和 Ctrl+C/V 的两点差别：
  //   ① 落点是「原地偏移 40px」而不是鼠标处，复制完直接进抓取（Blender 的 Shift+D）；
  //   ② Esc 取消时连这批复制的节点一起撤掉（粘贴错了只能再删一次）。
  //
  // 复制前先 pushHistory：把「上一次提交之后攒下的改动」（建节点这类不会自己提交的操作）
  // 顺手落成一步，撤销才不会跨过它跳回很早以前。落在同一状态上是空操作，没有副作用。
  const DUPLICATE_OFFSET = 40;
  const duplicateSelection = hooks.useCallback(() => {
    const selected = nodes.filter((node) => selectedNodeIds.includes(node.id));
    if (!selected.length) return null;
    if (hasGeneratingCanvasNodes(selected)) {
      window.alert(GENERATING_COPY_MESSAGE);
      return null;
    }
    const previousSelection = [...selectedNodeIds];
    const adapter = window.__FISHERAI_CANVAS_CLIPBOARD__;
    const { newNodes, idMap } = (adapter?.clone ?? cloneCanvasNodes)(snapshot(selected), {
      offset: DUPLICATE_OFFSET,
      createId,
      preserveParentConnections: true,
    });
    if (!newNodes.length) return null;
    pushHistory?.();
    setNodes((current) =>
      (adapter?.insert ?? insertClonedCanvasNodes)(current, newNodes, idMap, {
        preserveChildConnections: false,
      }),
    );
    setSelectedNodeIds(newNodes.map((node) => node.id));
    return {
      ids: newNodes.map((node) => node.id),
      nodes: newNodes,
      previousSelection,
    };
  }, [nodes, selectedNodeIds, createId, setNodes, setSelectedNodeIds, pushHistory]);`,
    why: '画布命令没有「复制一批选中节点」的出口',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `    axis: 'x' | 'y' | null;
    moved: boolean;
    apply: () => void;
    stop: () => void;
  } | null>(null);`,
    to: `    axis: 'x' | 'y' | null;
    moved: boolean;
    /** 复制并移动（Shift+D）：Esc 要把这批复制的节点整个撤掉。 */
    removeOnCancel: boolean;
    /** 取消复制时把选区还给复制前那些节点。 */
    previousSelection: string[];
    apply: () => void;
    stop: () => void;
  } | null>(null);`,
    why: '抓取状态里没有「这次是复制出来的」标记',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `    [pushHistory, setNodes],
  );

  const startGrab = hooks.useCallback(() => {
    if (grabRef.current) return;
    const ids = selectedNodeIds.filter((id) => nodes.some((node) => node.id === id));
    if (!ids.length) return;
    const positions = new Map<string, { x: number; y: number }>();
    for (const node of nodes) {
      if (ids.includes(node.id)) positions.set(node.id, { x: node.x, y: node.y });
    }`,
    to: `    [pushHistory, setNodes, setSelectedNodeIds],
  );

  const startGrab = hooks.useCallback((forced?: {
    ids?: string[];
    nodes?: CanvasClipboardNode[];
    previousSelection?: string[];
    removeOnCancel?: boolean;
  }) => {
    if (grabRef.current) return;
    // 「复制并移动」会传入刚复制出来的那批：那次 setNodes 还没回到 props，不能用 nodes 算。
    const sourceNodes = forced?.nodes ?? nodes;
    const sourceIds = forced?.ids ?? selectedNodeIds;
    const ids = sourceIds.filter((id) => sourceNodes.some((node) => node.id === id));
    if (!ids.length) return;
    const positions = new Map<string, { x: number; y: number }>();
    for (const node of sourceNodes) {
      if (ids.includes(node.id)) positions.set(node.id, { x: node.x, y: node.y });
    }`,
    why: 'G 抓取只认当前选中项，接不了「刚复制出来的那批」',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `      axis: null,
      moved: false,
      apply: () => undefined,
      stop: () => undefined,
    };`,
    to: `      axis: null,
      moved: false,
      removeOnCancel: Boolean(forced?.removeOnCancel),
      previousSelection: forced?.previousSelection ?? ids,
      apply: () => undefined,
      stop: () => undefined,
    };`,
    why: '抓取对象缺少复制标记与「取消时还原哪个选区」',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `      if (!commit) {
        // 取消：把位置放回起手那一刻（不记历史）`,
    to: `      if (!commit) {
        // Shift+D 复制并移动：Esc = 连刚复制出来的整批节点一起取消（Blender 同款）。
        // 位置不用回正 —— 它们本来就站在复制时的偏移落点上，整批删掉即可；
        // 这时画布状态已经回到复制前，所以不必再往撤销栈里补一步。
        if (grab.removeOnCancel) {
          const adapter = window.__FISHERAI_CANVAS_CLIPBOARD__;
          setNodes((current) => (adapter?.delete ?? deleteCanvasNodes)(current, grab.ids));
          setSelectedNodeIds(grab.previousSelection);
          return;
        }
        // 取消：把位置放回起手那一刻（不记历史）`,
    why: '抓取取消只回正位置，复制出来的副本会留在画布上',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `      if (!grab.moved) return;
      const commitHistory = pushHistory;`,
    to: `      // 复制并移动：复制这一下本身也算一步 —— 复制完没移动也要能 Ctrl+Z 撤回去。
      if (!grab.moved && !grab.removeOnCancel) return;
      const commitHistory = pushHistory;`,
    why: '落下时没移动过就不记历史，复制出来的节点撤不掉',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `      // X 与 Delete / Backspace 同义（Blender 里 X 就是删；Ctrl+X 之类不拦）`,
    to: `      // Shift+D / Alt+D = 复制选中节点并跟着鼠标移动（Blender 的 duplicate；Alt 是同义键）
      if (
        key === 'd' &&
        (event.shiftKey || event.altKey) &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        // 抓取中再按不算：一次手势只复制一批
        if (!grabRef.current) {
          event.preventDefault();
          const duplicated = duplicateSelection();
          if (duplicated) {
            startGrab({
              ids: duplicated.ids,
              nodes: [...nodes, ...duplicated.nodes],
              previousSelection: duplicated.previousSelection,
              removeOnCancel: true,
            });
          }
        }
        return;
      }
      // X 与 Delete / Backspace 同义（Blender 里 X 就是删；Ctrl+X 之类不拦）`,
    why: '键盘里没有 Shift+D / Alt+D 复制',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: `    groupSelectedNodes,
    handleCopy,
    startGrab,
  ]);`,
    to: `    groupSelectedNodes,
    handleCopy,
    startGrab,
    duplicateSelection,
  ]);`,
    why: '快捷键 effect 依赖里缺 duplicateSelection',
  },
];

{
  const problems = [];
  for (const patch of DUPLICATE_NODE_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 复制并移动（Shift+D）补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(
    `[vendor] 复制并移动（Shift+D / Alt+D）：${DUPLICATE_NODE_PATCHES.length} 处（含调色节点）`,
  );
}

// ---------------------------------------------------------------- 3.17) 模型说明（v1.114）
/**
 * 模型下拉二级的那一行，除了型号名 + 能力标签 + 最低价，再补一句「它擅长什么」。
 *
 * 用户原话（2026-12-01）：「现在有一些痛点，这么多模型，我不知道它的优点是什么，
 * 在选择模型的时候简单介绍一下」。
 *
 * 说明内容**不在 vendor 里**（那是产品知识、要随模型目录长期维护，而 vendor 每次构建都会
 * 重新生成）：画布侧 `src/client/canvas/modelHints.ts` 装一个全局桥
 * `__FISHERAI_MODEL_HINT__(name)`，这里只负责把返回值插进 versionRow。
 * 桥没装（或这个模型没登记说明）时**什么都不做** —— 没有说明比说错强。
 */
const MODEL_HINT_PATCHES = [
  {
    file: 'src/stable/generation/modelPicker.ts',
    from: `  line.append(chevron, name);
  title.append(line);
  if (group.capabilities.length) title.append(capabilityChips(group.capabilities));`,
    to: `  line.append(chevron, name);
  title.append(line);
  // dsh-aifisher-canvas：一句话说明这个模型擅长什么（v1.114）。
  // 放在型号名下面、能力标签和价格之前 —— 挑模型先看「它强在哪」，
  // 能力标签和价格是次要信息。表在 src/client/canvas/modelHints.ts，
  // 认不出来就不显示这一行（没有说明比说错强）。
  const modelHint = (globalThis as any).__FISHERAI_MODEL_HINT__?.(group.canonicalModel);
  if (typeof modelHint === 'string' && modelHint.trim()) {
    const hintElement = textElement('span', modelHint.trim(), '');
    hintElement.setAttribute('data-fisherai-model-hint', 'true');
    // 结构性样式一律内联：稳定版 CSS 是构建期按它自己的源码裁剪过的，
    // 没用过的 Tailwind 类（pl-*、text-wrap…）在产物里压根没有规则。
    Object.assign(hintElement.style, {
      marginTop: '2px',
      fontSize: '11px',
      lineHeight: '15px',
      color: 'var(--af-text-secondary)',
      whiteSpace: 'normal',
      wordBreak: 'break-word',
    });
    title.append(hintElement);
  }
  if (group.capabilities.length) title.append(capabilityChips(group.capabilities));`,
    why: '模型说明插不进二级版本行（用户看不出模型之间的区别）',
  },
];

{
  const problems = [];
  for (const patch of MODEL_HINT_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 模型说明补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 模型说明：${MODEL_HINT_PATCHES.length} 处（__FISHERAI_MODEL_HINT__ → 二级版本行）`);
}

// ---------------------------------------------------------------- 3.19) 参数说明（v1.128）
/**
 * 高级参数区里的「这些参数怎么填」。
 *
 * 用户原话（2026-12-12）：「mj 不是有一个风格码吗？现在我看不懂什么意思。在画布插件
 * ui 里添加一个说明。」—— MJ 节点的高级参数（风格码 sref / 风格权重 sw / raw / s / seed）
 * 界面上只有名字，没有一句话解释。
 *
 * 说明数据不在 vendor：画布侧 src/client/canvas/modelHints.ts 装桥
 * `__FISHERAI_PARAM_HELP__(keys)`，这里只负责把返回值插到高级参数区下方。
 * 桥没装、或该模型没声明 mj_sref 时返回 ''，这里就什么都不画（没有说明比说错强）。
 */
const PARAM_HELP_PATCHES = [
  {
    file: 'src/stable/nodes/canvasNodeControls.tsx',
    from: "      {isMidjourney &&\n        currentModel.advancedParams &&\n        currentModel.advancedParams.length > coreKeys.size && (",
    to: "      {(() => {\n        // dsh-aifisher-canvas v1.128：MJ 高级参数怎么填（表在 src/client/canvas/modelHints.ts）。\n        // 只有声明了 mj_sref 的模型才画；桥没装（或模型没这几个参数）就什么都不画。\n        const paramHelp = (globalThis as any).__FISHERAI_PARAM_HELP__?.(\n          (currentModel.advancedParams || []).map((parameter) => parameter.key),\n        );\n        if (typeof paramHelp !== 'string' || !paramHelp.trim()) return null;\n        if (isMidjourney && !showMore) return null;\n        return (\n          <div\n            data-fisherai-param-help\n            style={{\n              marginTop: '8px',\n              padding: '6px 8px',\n              borderRadius: '8px',\n              border: '1px solid rgba(94, 234, 212, 0.18)',\n              background: 'rgba(94, 234, 212, 0.06)',\n              color: 'var(--af-text-secondary)',\n              fontSize: '10px',\n              lineHeight: '15px',\n              whiteSpace: 'normal',\n              wordBreak: 'break-word',\n            }}\n          >\n            <span style={{ color: 'var(--af-text)', fontWeight: 700, marginRight: '4px' }}>参数说明</span>\n            {paramHelp.trim()}\n          </div>\n        );\n      })()}\n      {isMidjourney &&\n        currentModel.advancedParams &&\n        currentModel.advancedParams.length > coreKeys.size && (",
    why: 'MJ 高级参数只有名字、没有说明（用户看不懂风格码）',
  },
];

{
  const problems = [];
  for (const patch of PARAM_HELP_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 参数说明补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 参数说明：${PARAM_HELP_PATCHES.length} 处（__FISHERAI_PARAM_HELP__ → 高级参数区）`);
}


// ---------------------------------------------------------------- 3.8ab) 组连线桥（v1.124）

/**
 * 用户原话（2026-12-11）：**「打完组后的节点组可以在右侧有一个端口可以拉出接到节点上。
 * 还可以通过特定的符号+组名字快速链接节点组」**。
 *
 * 两件事，vendor 侧只需要一件半：
 *   ① **组框右侧的端口**由客户端自己画（`src/client/canvas/groupLink.ts` 往
 *      `#canvas-viewport-content` 里挂一层 `pointer-events` 托管的端口按钮，位置跟着组框
 *      的 inline left/top/width/height 走，z-index 压过节点卡）。**没有**放进组框 JSX 里 ——
 *      实测那样会被「选中节点的 Composer」（节点卡内部的 z:100，外层卡 z:30）盖住，
 *      指针根本点不到端口。挂在 content 这一层（z:50）就在所有节点卡与 Composer 之上。
 *   ② **真的落线 / 新节点菜单**只有这一层做得到（它握着 setNodes、连接模式判定与
 *      vendor 自己的「新建节点」菜单）：
 *      `__FISHERAI_CANVAS_GROUP_LINK__.snapshot()` 报组 / 节点 / 选中，`.link(targetNodeId,
 *      parentIds)` 把一串父节点接到目标；`.openAddNext(parentIds, x, y)` 在空画布上松手时
 *      调 `handleAddNext` 弹同一个菜单（选类型后按 sourceNodeIds 批量连过来）。
 *      连接走 `useCanvasConnections().connectMany`
 *      （本次给连接 hook 新增的出口），与「多选拖批量输出端口」共用 `resolveOperation`：
 *      Image 会切 image-to-image、视频会认首帧、ComfyUI 会挑槽位。少了这一步，图只是连了
 *      一条线、生成时用不上。
 */
const GROUP_LINK_APPLICATION_PATCHES = [
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: '      updateConnectionDrag,\n      completeConnectionDrag,\n',
    to: '      updateConnectionDrag,\n      completeConnectionDrag,\n      connectMany,\n',
    why: '组连线桥要用连接 hook 的 connectMany（与拖线同一套模式判定）',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: '  }, [getNodes, setNodes, setSelectedConnection]);\n',
    to:
      '  }, [getNodes, setNodes, setSelectedConnection]);\n' +
      `  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.124
  // 组连线桥（用户 2026-12-11：「节点组右侧的端口可以拉出接到节点上」+「符号+组名快速链接」）。
  // 手势 / 预览 / 浮层都在 src/client/canvas/groupLink.ts（纯 DOM）；这一层只做两件
  // 客户端够不着的事：报当前项目的组与节点结构、把一串父节点真的接到目标节点上。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_GROUP_LINK__?: {
        snapshot(): {
          groups: { id: string; label: string; nodeIds: string[] }[];
          nodes: {
            id: string;
            groupId: string;
            parentIds: string[];
            title: string;
            type: string;
            imageMode: string;
            videoMode: string;
          }[];
          selected: string[];
        };
        link(
          targetNodeId: string,
          parentIds: readonly string[],
        ): { connected: number; refused: number };
        /**
         * 空画布上松手：弹 vendor 自己的「新建节点」菜单（和从节点端口拖出去同一套 UX）。
         * 选类型之后 vendor 会按 sourceNodeIds 把这一串父节点都连到新节点上。
         */
        openAddNext(parentIds: readonly string[], x: number, y: number): boolean;
      };
    };
    const bridge = {
      snapshot() {
        return {
          groups: (groups || []).map((group) => ({
            id: String(group.id),
            label: String(group.label ?? ''),
            nodeIds: Array.isArray(group.nodeIds) ? group.nodeIds.map((id) => String(id)) : [],
          })),
          nodes: getNodes().map((node) => ({
            id: String(node.id),
            groupId: String(node.groupId ?? ''),
            parentIds: Array.isArray(node.parentIds) ? node.parentIds.map((id) => String(id)) : [],
            title: String(node.title ?? ''),
            type: String(node.type ?? ''),
            imageMode: String(node.imageMode ?? ''),
            videoMode: String(node.videoMode ?? ''),
          })),
          selected: selectedNodeIds.map((id) => String(id)),
        };
      },
      link(targetNodeId: string, parentIds: readonly string[]) {
        const target = getNodes().find((node) => node.id === targetNodeId);
        const parents = Array.isArray(parentIds)
          ? parentIds.filter((id) => typeof id === 'string' && id !== targetNodeId)
          : [];
        if (!target || parents.length === 0) return { connected: 0, refused: parents.length };
        const result = connectMany(getNodes(), targetNodeId, parents);
        if (!result.operations.length) return { connected: 0, refused: parents.length };
        flushSync(() => {
          setNodes(result.nodes);
        });
        return {
          connected: result.operations.length,
          refused: parents.length - result.operations.length,
        };
      },
      openAddNext(parentIds: readonly string[], x: number, y: number) {
        const ids = Array.isArray(parentIds)
          ? parentIds.filter((id) => typeof id === 'string')
          : [];
        if (!ids.length) return false;
        // 起点用第一个父节点、side=right：菜单里的每个类型都会把 sourceNodeIds 全部连过来。
        handleAddNext(ids[0], 'right', x, y, ids, 0);
        return true;
      },
    };
    holder.__FISHERAI_CANVAS_GROUP_LINK__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_GROUP_LINK__ === bridge)
        holder.__FISHERAI_CANVAS_GROUP_LINK__ = undefined;
    };
  }, [connectMany, getNodes, groups, handleAddNext, setNodes, selectedNodeIds]);
`,
    why: '组连线桥（snapshot + link）要挂在画布应用里才有 setNodes 与连接模式判定',
  },
];


{
  const problems = [];
  for (const patch of GROUP_LINK_APPLICATION_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 节点组连线补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(
    `[vendor] 节点组连线：${GROUP_LINK_APPLICATION_PATCHES.length} 处（组连线桥 → __FISHERAI_CANVAS_GROUP_LINK__）`,
  );
}

// ---------------------------------------------------------------- 3.19b) 整组连线 + 单节点打组（v1.160）

/**
 * 用户 2026-12-20：
 *   - 「当图像节点之间有连线的时候会自动把前面连线的节点过滤，只保留尾端的图。
 *      这要改一下，改成节点组全部的图。」
 *   - 「还有设置一个单节点也能打组的功能。」
 *   - 「还有节点组选中后拉出输出端接入的时候也会过滤。」
 *
 * ① 整组连线：`groupLink.ts` 已改成 `groupLinkParents()` 直接返回整组；这里不用动 vendor。
 * ② 单节点打组：原来上游有四处硬门槛（分组函数 <2、清理 <2、选择框 >1、Ctrl+G >1），
 *    还有两处投影门槛（分组框只在成员 >=2 时显示、单选不出选择框）。逐处打开到 1 个节点，
 *    但单选未打组时只显示「打组」按钮：不画虚线框、不显示批量缩放手柄，也不把整块透明区域
 *    变成可拖拽热区（pointer-events: none），避免影响原来的单选手感。
 */
const SINGLE_NODE_GROUP_PATCHES = [
  {
    file: 'src/stable/canvas/canvasGroups.ts',
    from: '  if (nextNodeIds.length < 2) return state;',
    to: '  if (nextNodeIds.length < 1) return state;',
    why: 'groupCanvasNodes 拦住了单节点打组',
  },
  {
    file: 'src/stable/canvas/canvasGroups.ts',
    from: '    if (remainingNodeIds.length >= 2) {',
    to: '    if (remainingNodeIds.length >= 1) {',
    why: '从一个组里拉走节点时，剩下的单节点组不应该被顺带拆掉',
  },
  {
    file: 'src/stable/canvas/canvasGroups.ts',
    from: '        (group) => state.nodes.filter((node) => node.groupId === group.id).length < 2,',
    to: '        (group) => state.nodes.filter((node) => node.groupId === group.id).length < 1,',
    why: 'cleanupCanvasGroups 会把单节点组当无效组删掉',
  },
  {
    file: 'src/stable/canvas/canvasSceneData.ts',
    from: '    return children.length >= 2 && children.some((node) => visibleNodeIds.has(node.id));',
    to: '    return children.length >= 1 && children.some((node) => visibleNodeIds.has(node.id));',
    why: '单节点组的分组框被 visibleGroups 过滤掉',
  },
  {
    file: 'src/stable/dialogs/canvasSelectionBounds.tsx',
    from: `    isGroup = !!group,
    canGroup = selectedNodes.length > 1 && !isGroup,
    controlScale = Math.min(1 / viewport.zoom, 1.5),`,
    to: `    isGroup = !!group,
    singleUngrouped = selectedNodes.length === 1 && !isGroup,
    canGroup = !isGroup,
    controlScale = Math.min(1 / viewport.zoom, 1.5),`,
    why: '单选节点的选择框不显示「打组」按钮',
  },
  {
    file: 'src/stable/dialogs/canvasSelectionBounds.tsx',
    from: `  if (
    !frames.length ||
    (frames.length === 1 && !group) ||
    ![left, top, width, height, controlScale].every(Number.isFinite)
  )
    return null;`,
    to: `  if (
    !frames.length ||
    ![left, top, width, height, controlScale].every(Number.isFinite)
  )
    return null;`,
    why: '单选节点不渲染选择框（也就没有打组工具条）',
  },
  {
    file: 'src/stable/dialogs/canvasSelectionBounds.tsx',
    from: `        border: isGroup ? \`2px solid \${borderColor}\` : \`2px dashed \${borderColor}\`,
        borderRadius: '12px',`,
    to: `        border: singleUngrouped
          ? 'none'
          : isGroup
            ? \`2px solid \${borderColor}\`
            : \`2px dashed \${borderColor}\`,
        pointerEvents: singleUngrouped ? 'none' : 'auto',
        borderRadius: '12px',`,
    why: '单选未打组只露出「打组」按钮（不要虚线框，也不要挡住原节点拖拽热区）',
  },
  {
    file: 'src/stable/dialogs/canvasSelectionBounds.tsx',
    from: `      {!isGroup &&
        [
          { pos: 'top-left', cursor: 'nw-resize', top: -4, left: -4 },`,
    to: `      {!isGroup && selectedNodes.length > 1 &&
        [
          { pos: 'top-left', cursor: 'nw-resize', top: -4, left: -4 },`,
    why: '单选时不该冒出一套批量缩放手柄（节点自己有缩放手柄）',
  },
  {
    file: 'src/stable/dialogs/canvasSelectionBounds.tsx',
    from: '          {onCreateCollage && (',
    to: '          {!singleUngrouped && onCreateCollage && (',
    why: '单选工具条不该出现「拼图」',
  },
  {
    file: 'src/stable/dialogs/canvasSelectionBounds.tsx',
    from: `          <div className={'relative flex items-center'}>
            <button
              onClick={() => {
                if (onToggleGridSlider) {`,
    to: `          {!singleUngrouped && (
          <div className={'relative flex items-center'}>
            <button
              onClick={() => {
                if (onToggleGridSlider) {`,
    why: '单选工具条不该出现「排列」',
  },
  {
    file: 'src/stable/dialogs/canvasSelectionBounds.tsx',
    from: `            </button>
          </div>
          <button
            onClick={onGroup}`,
    to: `            </button>
          </div>
          )}
          <button
            onClick={onGroup}`,
    why: '补上「排列」条件渲染的右括号',
  },
  {
    file: 'src/stable/canvas/canvasScene.tsx',
    from: `  const selectedNodes = React.useMemo(
    () => nodes.filter((node) => selected.has(node.id)),
    [nodes, selected],
  );`,
    to: `  const selectedNodes = React.useMemo(
    () => nodes.filter((node) => selected.has(node.id)),
    [nodes, selected],
  );
  // v1.160：单节点也能打组。未打组的单选节点要露出「打组」工具条；
  // 已在多节点组里的单选节点仍由下方 group 框承接，避免两个框叠在一起。
  const selectedGroup = selectedNodeIds.length
    ? props.getCommonGroup(selectedNodeIds)
    : null;
  const selectedGroupMemberCount = selectedGroup
    ? (nodesByGroupId.get(selectedGroup.id)?.length ?? 0)
    : 0;`,
    why: '单节点（未打组或独占一个组）也要渲染选择框',
  },
  {
    file: 'src/stable/canvas/canvasScene.tsx',
    from: `        {selectedNodeIds.length > 1 && (
          <Selection
            {...selectionProps}
            selectedNodes={selectedNodes}
            group={props.getCommonGroup(selectedNodeIds)}
            onGroup={() => props.onGroup(selectedNodeIds)}
            onUngroup={() => {
              const group = props.getCommonGroup(selectedNodeIds);
              if (group) props.onUngroup(group.id);
            }}`,
    to: `        {(selectedNodeIds.length > 1 ||
          (selectedNodeIds.length === 1 &&
            (!selectedGroup || selectedGroupMemberCount === 1))) && (
          <Selection
            {...selectionProps}
            selectedNodes={selectedNodes}
            group={selectedGroup}
            onGroup={() => props.onGroup(selectedNodeIds)}
            onUngroup={() => {
              if (selectedGroup) props.onUngroup(selectedGroup.id);
            }}`,
    why: 'canvasScene 只在多选时渲染选择框，单选节点根本看不到打组按钮',
  },
  {
    file: 'src/stable/canvas/canvasCommands.ts',
    from: '        if (selectedNodeIds.length > 1) groupSelectedNodes(selectedNodeIds);',
    to: '        if (selectedNodeIds.length > 0) groupSelectedNodes(selectedNodeIds);',
    why: 'Ctrl+G 仍然只允许两个以上节点打组',
  },
  {
    file: 'src/stable/canvas/canvasApplication.tsx',
    from: `      groupSelectedNodes: (ke: string[]) => {
        if (ke.length > 1) {
          groupNodes(ke, nodes, setNodes);
        }
      },`,
    to: `      groupSelectedNodes: (ke: string[]) => {
        if (ke.length > 0) {
          groupNodes(ke, nodes, setNodes);
        }
      },`,
    why: '画布命令回调又拦了一层 ke.length > 1',
  },
];

{
  const problems = [];
  for (const patch of SINGLE_NODE_GROUP_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 整组连线 + 单节点打组补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(
    `[vendor] 整组连线 + 单节点打组：${SINGLE_NODE_GROUP_PATCHES.length} 处（阈值 2→1 / 单选工具条）`,
  );
}

// ---------------------------------------------------------------- 3.20) 滑块进度条 + MJ 默认保留 4 张（v1.128）

/**
 * 用户原话（2026-12-12）：**「现在看不见滑块的进度条，还有设置mj默认保留4张图」**。
 *
 * ① 滑杆：节点高级参数里的 `<input type="range">` 带 Tailwind `appearance-none` ——
 *    vendor 想自己画轨道，但**从来没画过**。Chrome 在 `appearance: none` 下连原生轨道一起
 *    关掉，只剩一个圆拇指；底色 `bg-[var(--af-surface-raised)]` 又与卡片底几乎同色，
 *    于是「值走到哪了」完全看不出来（保留结果数 / 风格权重 sw / 美化强度 s……全是这样）。
 *    做法：轨道、进度、拇指全部自己画，原生 input 只留一层**透明交互层**（拖拽 / 方向键 /
 *    点轨道跳位都还走它，`aria-label` 与 `onChange` 原样保留）。
 *
 * ② 保留结果数默认 4：MJ 一个 Imagine 任务**固定返回 4 张候选**，`generateCount` 只决定
 *    画布留几张（计费按任务，与张数无关）。以前默认 1，新节点每开一个都要手动拖一次，
 *    留着另外三张没有任何代价。云通道那条在 `src/canvas-ui/canvas/CloudChannelModels.ts`
 *    的 `buildMidjourneyParams`；vendor 里这条是内置的「Midjourney Imagine · API」。
 *
 * ③ 顺带补一个对齐缺口：新建节点时把模型声明的 `generateCount` 默认值**写进节点**。
 *    界面滑杆显示的是参数表的 `default`，生成请求取的是 `node.generateCount`（缺省 1）——
 *    两者只在「换模型」那条路上同步过（`mediaComposer.changeComposerModel`），新建节点这条
 *    没有，于是「上一次用过 MJ」时新建的 MJ 节点会显示「保留结果数 4」却只留 1 张。
 *    只对 `default > 1` 的模型写，其余模型行为一个字都不变。
 */
const SLIDER_AND_MJ_COUNT_PATCHES = [
  {
    file: 'src/stable/nodes/canvasNodeControls.tsx',
    from: `              {parameter.type === 'slider' ? (
                <input
                  type="range"
                  aria-label={parameter.label}
                  min={parameter.min}
                  max={max}
                  step={parameter.step || 1}
                  value={controlValue(value)}
                  disabled={busy}
                  onChange={numeric}
                  className="w-full h-1 bg-[var(--af-surface-raised)] rounded-full appearance-none cursor-pointer accent-blue-500"
                />`,
    to: `              {parameter.type === 'slider' ? (
                (() => {
                  // dsh-aifisher-canvas v1.128：自绘轨道 / 进度 / 拇指（原生 range 只当透明交互层）。
                  const from = Number(parameter.min ?? 0);
                  const to = Number(max ?? 100);
                  const current = Number(controlValue(value));
                  const ratio =
                    Number.isFinite(current) && Number.isFinite(to) && to > from
                      ? Math.min(1, Math.max(0, (current - from) / (to - from)))
                      : 0;
                  const percent = (ratio * 100).toFixed(2) + '%';
                  const travel = (ratio * 12).toFixed(2) + 'px';
                  return (
                    <div
                      data-fisherai-slider
                      style={{
                        position: 'relative',
                        width: '100%',
                        height: '18px',
                        display: 'flex',
                        alignItems: 'center',
                        opacity: busy ? 0.55 : 1,
                      }}
                    >
                      <div
                        style={{
                          position: 'absolute',
                          left: 0,
                          right: 0,
                          top: '50%',
                          height: '4px',
                          transform: 'translateY(-50%)',
                          borderRadius: '999px',
                          background: 'var(--af-border-control, rgba(255, 255, 255, 0.13))',
                        }}
                      />
                      <div
                        data-fisherai-slider-fill
                        style={{
                          position: 'absolute',
                          left: 0,
                          top: '50%',
                          height: '4px',
                          // 进度条铺到拇指**中心**（拇指 12px：中心 = ratio*(轨道宽-12)+6），
                          // 这样 0 和 100% 两端都不会让拇指"挂在轨道外面"。
                          width: 'calc(' + percent + ' - ' + travel + ' + 6px)',
                          transform: 'translateY(-50%)',
                          borderRadius: '999px',
                          background: 'var(--af-focus, #5eead4)',
                        }}
                      />
                      <div
                        data-fisherai-slider-thumb
                        style={{
                          position: 'absolute',
                          top: '50%',
                          left: 'calc(' + percent + ' - ' + travel + ')',
                          width: '12px',
                          height: '12px',
                          transform: 'translateY(-50%)',
                          borderRadius: '999px',
                          background: 'var(--af-focus, #5eead4)',
                          boxShadow: '0 0 0 2px var(--af-surface, #15181f)',
                        }}
                      />
                      <input
                        type="range"
                        aria-label={parameter.label}
                        min={parameter.min}
                        max={max}
                        step={parameter.step || 1}
                        value={controlValue(value)}
                        disabled={busy}
                        onChange={numeric}
                        style={{
                          position: 'absolute',
                          inset: 0,
                          width: '100%',
                          height: '100%',
                          margin: 0,
                          opacity: 0,
                          cursor: busy ? 'not-allowed' : 'pointer',
                        }}
                      />
                    </div>
                  );
                })()`,
    why: '滑杆只剩一个圆点、看不到值走到哪（用户看不见进度条）',
  },
  {
    file: 'src/stable/nodes/canvasNodeOperations.ts',
    from: `    if (upscaleRequested) Object.assign(node, { resolution: '1080p' });
  }
  return node;`,
    to: `    if (upscaleRequested) Object.assign(node, { resolution: '1080p' });
    // dsh-aifisher-canvas v1.128：模型声明的默认「生成数量」要真的落到节点上。
    // 界面滑杆显示的是参数表里的 default，而生成请求取的是 node.generateCount（缺省 1）——
    // 两者只在「换模型」那条路上同步过（mediaComposer.changeComposerModel），新建节点这条没有：
    // 上一次用过 MJ 时新建的 MJ 节点会显示「保留结果数 4」却只留 1 张。
    const defaultCount = selectedModel?.advancedParams?.find(
      (parameter) => parameter.key === 'generateCount',
    )?.default;
    if (type === 'Image' && typeof defaultCount === 'number' && defaultCount > 1)
      node.generateCount = defaultCount;
  }
  return node;`,
    why: '新建节点的默认生成数量没写进节点（界面显示 4、请求只发 1）',
  },
  {
    file: 'src/config/modelConfig.ts',
    from: `            { key: 'generateCount', label: '保留结果数', type: 'slider', default: 1, min: 1, max: 4 },`,
    to: `            { key: 'generateCount', label: '保留结果数', type: 'slider', default: 4, min: 1, max: 4 },`,
    why: '内置 MJ 的「保留结果数」默认 1（一个任务固定回 4 张，默认全留下）',
  },
];

{
  const problems = [];
  for (const patch of SLIDER_AND_MJ_COUNT_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 滑块进度条 / MJ 保留结果数补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(
    `[vendor] 滑块进度条 + MJ 默认 4 张：${SLIDER_AND_MJ_COUNT_PATCHES.length} 处（自绘轨道 / 节点默认值 / 内置模型默认值）`,
  );
}

// ---------------------------------------------------------------- 3.8ac) 生成超时后的「重新获取」（原任务号 → 查询 → 下载）

/**
 * 生成等待超时后，节点上要留下「原任务号 + 通道 id」，并在报错框里多一个
 * 「重新获取」按钮。按钮只查原任务、不重新提交；宿主侧的新路由见
 * src/host/generation/cloudGenerationRouter.ts 的 handleGenerationRefetch。
 */
const REFETCH_ADD_ROOT = path.join(REPO, 'scripts', 'patches', 'aifisher-add');
if (fs.existsSync(REFETCH_ADD_ROOT)) {
  const addFiles = [];
  walk(REFETCH_ADD_ROOT, (file) => addFiles.push(file));
  let added = 0;
  for (const file of addFiles.sort()) {
    const rel = path.relative(REFETCH_ADD_ROOT, file);
    const target = path.join(VENDOR, rel);
    if (fs.existsSync(target)) {
      throw new Error(`[vendor] 新增文件补丁与 vendor 已有文件重名：${rel}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
    added += 1;
  }
  console.log(`[vendor] 新增生成超时重新获取模块：${added} 个`);
}

const GENERATION_REFETCH_PATCHES = [
  {
    file: 'src/stable/generation/canvasGeneration.ts',
    why: '开始新一轮时清掉旧的原任务号（否则按钮会拿旧任务查结果）',
    from: `        const loading = {
          status: 'loading',
          generationStartTime: runtime.now(),
          generationAttemptId: attempt,
          generationDiagnosticCode: undefined,
          errorMessage: undefined,
          ...(['Image', 'Video'].includes(node.type) ? {} : { resultUrl: undefined, resultUrls: undefined }),
        };`,
    to: `        const loading = {
          status: 'loading',
          generationStartTime: runtime.now(),
          generationAttemptId: attempt,
          generationDiagnosticCode: undefined,
          errorMessage: undefined,
          generationTaskId: undefined,
          generationTaskChannelId: undefined,
          generationTaskModel: undefined,
          generationTaskKind: undefined,
          generationRefetching: undefined,
          ...(['Image', 'Video'].includes(node.type) ? {} : { resultUrl: undefined, resultUrls: undefined }),
        };`,
  },
  {
    file: 'src/stable/generation/canvasGeneration.ts',
    why: '成功后清掉原任务号，避免重新获取按钮挂在已完成节点上',
    from: `        publish({
          ...patch,
          status: 'success',
          errorMessage: undefined,
          networkUrl: null,
          generationStartTime: undefined,
          generationAttemptId: undefined,
          generationDurationMs: runtime.now() - startedAt,
          generationDiagnosticCode: undefined,
        });`,
    to: `        publish({
          ...patch,
          status: 'success',
          errorMessage: undefined,
          networkUrl: null,
          generationStartTime: undefined,
          generationAttemptId: undefined,
          generationDurationMs: runtime.now() - startedAt,
          generationDiagnosticCode: undefined,
          generationTaskId: undefined,
          generationTaskChannelId: undefined,
          generationTaskModel: undefined,
          generationTaskKind: undefined,
        });`,
  },
  {
    file: 'src/stable/generation/canvasGeneration.ts',
    why: '超时错误要带上原任务号和通道 id（「重新获取」按钮的定位凭据）',
    from: `        publish({
          status: 'error',
          errorMessage: message,
          generationDiagnosticCode: code,
          generationStartTime: undefined,
          generationAttemptId: undefined,
          generationDurationMs: startedAt === undefined ? undefined : runtime.now() - startedAt,
          ...(startedAt === undefined
            ? {}
            : interruptedGenerationPatch(Object.assign(failure, { code }), attempt)),
        });`,
    to: `        const remote = failure as Error & {
          taskId?: string;
          channel?: string;
          model?: string;
          taskPending?: boolean;
        };
        const remoteTask =
          typeof remote.taskId === 'string' &&
          remote.taskId &&
          remote.taskPending !== false
            ? {
                generationTaskId: remote.taskId,
                ...(typeof remote.channel === 'string' && remote.channel
                  ? { generationTaskChannelId: remote.channel }
                  : {}),
                ...(typeof remote.model === 'string' && remote.model
                  ? { generationTaskModel: remote.model }
                  : {}),
                generationTaskKind: node.type.toLowerCase(),
              }
            : {};
        publish({
          status: 'error',
          errorMessage: message,
          generationDiagnosticCode: code,
          generationStartTime: undefined,
          generationAttemptId: undefined,
          generationDurationMs: startedAt === undefined ? undefined : runtime.now() - startedAt,
          ...remoteTask,
          ...(startedAt === undefined
            ? {}
            : interruptedGenerationPatch(Object.assign(failure, { code }), attempt)),
        });`,
  },
  {
    file: 'src/stable/generation/generationRecovery.ts',
    why: '恢复查询的结果类型要带原任务号和通道 id',
    from: `  error?: string;
  diagnosticCode?: string;
  code?: string;`,
    to: `  error?: string;
  diagnosticCode?: string;
  code?: string;
  taskId?: string;
  channelId?: string;
  taskPending?: boolean;`,
  },
  {
    file: 'src/stable/generation/generationRecovery.ts',
    why: '客户端先超时、宿主随后超时时，自动恢复也要把原任务号补回节点',
    from: `  const diagnostics = {
    generationStartTime: undefined,
    generationAttemptId: undefined,
    generationDiagnosticCode: result.diagnosticCode || result.code,
    generationDurationMs: result.durationMs,
    generationEstimatedCost: result.estimatedCost,
    generationProviderName: result.providerName,
  };`,
    to: `  const diagnostics = {
    generationStartTime: undefined,
    generationAttemptId: undefined,
    generationDiagnosticCode: result.diagnosticCode || result.code,
    generationDurationMs: result.durationMs,
    generationEstimatedCost: result.estimatedCost,
    generationProviderName: result.providerName,
  };
  const remoteTask =
    result.taskPending === true && typeof result.taskId === 'string' && result.taskId
      ? {
          generationTaskId: result.taskId,
          ...(typeof result.channelId === 'string' && result.channelId
            ? { generationTaskChannelId: result.channelId }
            : {}),
          generationTaskKind: node.type.toLowerCase(),
        }
      : {};`,
  },
  {
    file: 'src/stable/generation/generationRecovery.ts',
    why: '恢复到的失败结果要把原任务号带到节点上',
    from: `    return {
      ...diagnostics,
      ...(result.code === 'GENERATION_PARTIAL_RESULTS' &&`,
    to: `    return {
      ...diagnostics,
      ...remoteTask,
      ...(result.code === 'GENERATION_PARTIAL_RESULTS' &&`,
  },
  {
    file: 'src/stable/generation/generationRecovery.ts',
    why: '恢复成功时清掉原任务号',
    from: `  return {
    ...diagnostics,
    status: 'success',
    errorMessage: undefined,
    resultUrl: result.type === 'text' ? undefined : resultUrl,`,
    to: `  return {
    ...diagnostics,
    status: 'success',
    errorMessage: undefined,
    generationTaskId: undefined,
    generationTaskChannelId: undefined,
    generationTaskModel: undefined,
    generationTaskKind: undefined,
    resultUrl: result.type === 'text' ? undefined : resultUrl,`,
  },
  {
    file: 'src/stable/nodes/canvasImageComposer.tsx',
    why: '图片节点报错框渲染「重新获取」',
    from: `import { installMidjourneyReferenceAdapter } from '../generation/midjourneyReferences';`,
    to: `import { installMidjourneyReferenceAdapter } from '../generation/midjourneyReferences';
import { CanvasGenerationRefetchButton } from '../generation/CanvasGenerationRefetch';`,
  },
  {
    file: 'src/stable/nodes/canvasImageComposer.tsx',
    why: '图片节点报错框渲染「重新获取」',
    from: `          {node.errorMessage}
        </div>
      )}
      {!node.errorMessage && (modeWarning || warning) && (`,
    to: `          {node.errorMessage}
          <CanvasGenerationRefetchButton React={React} node={node} onUpdate={onUpdate} />
        </div>
      )}
      {!node.errorMessage && (modeWarning || warning) && (`,
  },
  {
    file: 'src/stable/nodes/canvasVideoComposer.tsx',
    why: '视频节点报错框渲染「重新获取」',
    from: `import { videoUnitPrice } from '../generation/canvasGenerationRequests';`,
    to: `import { videoUnitPrice } from '../generation/canvasGenerationRequests';
import { CanvasGenerationRefetchButton } from '../generation/CanvasGenerationRefetch';`,
  },
  {
    file: 'src/stable/nodes/canvasVideoComposer.tsx',
    why: '视频节点报错框渲染「重新获取」',
    from: `          {node.errorMessage}
        </div>
      )}
      {!node.errorMessage && !modeSupported && (`,
    to: `          {node.errorMessage}
          <CanvasGenerationRefetchButton React={React} node={node} onUpdate={onUpdate} />
        </div>
      )}
      {!node.errorMessage && !modeSupported && (`,
  },
  {
    file: 'src/stable/nodes/canvasAudioNode.tsx',
    why: '音频节点报错框渲染「重新获取」',
    from: `import type { CanvasComponent } from '../app/canvasComponentType';
import { useGenerationAvailability } from './useGenerationAvailability';`,
    to: `import type { CanvasComponent } from '../app/canvasComponentType';
import { useGenerationAvailability } from './useGenerationAvailability';
import { CanvasGenerationRefetchButton } from '../generation/CanvasGenerationRefetch';`,
  },
  {
    file: 'src/stable/nodes/canvasAudioNode.tsx',
    why: '音频节点报错框渲染「重新获取」',
    from: `                  {node.errorMessage}
                </div>
              )}
              {!node.errorMessage && warning && (`,
    to: `                  {node.errorMessage}
                  <CanvasGenerationRefetchButton React={React} node={node} onUpdate={onUpdate} />
                </div>
              )}
              {!node.errorMessage && warning && (`,
  },
  {
    file: 'src/stable/nodes/canvasImageComposer.tsx',
    why: '重新获取期间禁用重复生成（避免新生成与旧任务回填互相覆盖）',
    from: `              onClick={(j) => {
                j.stopPropagation();
                if (!disabled) onGenerate(node.id);
              }}
              disabled={disabled}
              className={\`aspect-square w-8 h-8 rounded-full flex items-center justify-center transition-all shadow-md active:scale-95 \${busy ? 'bg-[var(--af-hover)] text-[var(--af-text-muted)] cursor-wait' : !hasInput || checking || blocked || !modeSupported ? 'bg-[var(--af-selected)] text-[var(--af-text-muted)] cursor-not-allowed' : 'bg-[var(--af-primary)] text-[var(--af-on-primary)] hover:opacity-90'}\`}`,
    to: `              onClick={(j) => {
                j.stopPropagation();
                if (!disabled && node.generationRefetching !== true) onGenerate(node.id);
              }}
              disabled={disabled || node.generationRefetching === true}
              className={\`aspect-square w-8 h-8 rounded-full flex items-center justify-center transition-all shadow-md active:scale-95 \${busy ? 'bg-[var(--af-hover)] text-[var(--af-text-muted)] cursor-wait' : !hasInput || checking || blocked || !modeSupported || node.generationRefetching === true ? 'bg-[var(--af-selected)] text-[var(--af-text-muted)] cursor-not-allowed' : 'bg-[var(--af-primary)] text-[var(--af-on-primary)] hover:opacity-90'}\`}`,
  },
  {
    file: 'src/stable/nodes/canvasVideoComposer.tsx',
    why: '重新获取期间禁用重复生成（避免新生成与旧任务回填互相覆盖）',
    from: `              onClick={(J) => {
                J.stopPropagation();
                if (!disabled) onGenerate(node.id);
              }}
              disabled={disabled}
              className={\`aspect-square w-8 h-8 rounded-full flex items-center justify-center transition-all shadow-md active:scale-95 \${busy ? 'bg-[var(--af-hover)] text-[var(--af-text-muted)] cursor-wait' : !hasInput || checking || blocked ? 'bg-[var(--af-selected)] text-[var(--af-text-muted)] cursor-not-allowed' : 'bg-[var(--af-primary)] text-[var(--af-on-primary)] hover:opacity-90'}\`}`,
    to: `              onClick={(J) => {
                J.stopPropagation();
                if (!disabled && node.generationRefetching !== true) onGenerate(node.id);
              }}
              disabled={disabled || node.generationRefetching === true}
              className={\`aspect-square w-8 h-8 rounded-full flex items-center justify-center transition-all shadow-md active:scale-95 \${busy ? 'bg-[var(--af-hover)] text-[var(--af-text-muted)] cursor-wait' : !hasInput || checking || blocked || node.generationRefetching === true ? 'bg-[var(--af-selected)] text-[var(--af-text-muted)] cursor-not-allowed' : 'bg-[var(--af-primary)] text-[var(--af-on-primary)] hover:opacity-90'}\`}`,
  },
  {
    file: 'src/stable/nodes/canvasAudioNode.tsx',
    why: '重新获取期间禁用重复生成（避免新生成与旧任务回填互相覆盖）',
    from: `                      onClick={(re) => {
                        re.stopPropagation();
                        if (!disabled) onGenerate(node.id);
                      }}
                      disabled={disabled}
                      className={\`aspect-square w-8 h-8 rounded-full flex items-center justify-center transition-all shadow-md active:scale-95 \${busy ? 'bg-[var(--af-hover)] text-[var(--af-text-muted)] cursor-wait' : !hasInput || checking || blocked ? 'bg-[var(--af-selected)] text-[var(--af-text-muted)] cursor-not-allowed' : 'bg-[var(--af-primary)] text-[var(--af-on-primary)] hover:opacity-90'}\`}`,
    to: `                      onClick={(re) => {
                        re.stopPropagation();
                        if (!disabled && node.generationRefetching !== true) onGenerate(node.id);
                      }}
                      disabled={disabled || node.generationRefetching === true}
                      className={\`aspect-square w-8 h-8 rounded-full flex items-center justify-center transition-all shadow-md active:scale-95 \${busy ? 'bg-[var(--af-hover)] text-[var(--af-text-muted)] cursor-wait' : !hasInput || checking || blocked || node.generationRefetching === true ? 'bg-[var(--af-selected)] text-[var(--af-text-muted)] cursor-not-allowed' : 'bg-[var(--af-primary)] text-[var(--af-on-primary)] hover:opacity-90'}\`}`,
  },
  {
    file: 'src/stable/generation/generationRecovery.ts',
    why: '宿主已拿到任务号但还在跑时，自动恢复先把任务号补到节点上（画布超时后立刻有「重新获取」）',
    from: `      } else missing.delete(node.id);
      const patch = terminalPatch(result, current);`,
    to: `      } else missing.delete(node.id);
      if (
        result.status === 'pending' &&
        result.taskPending === true &&
        typeof result.taskId === 'string' &&
        result.taskId
      ) {
        const remoteTask = {
          generationTaskId: result.taskId,
          ...(typeof result.channelId === 'string' && result.channelId
            ? { generationTaskChannelId: result.channelId }
            : {}),
          generationTaskKind: current.type.toLowerCase(),
        };
        if (
          current.generationTaskId !== remoteTask.generationTaskId ||
          current.generationTaskChannelId !== remoteTask.generationTaskChannelId ||
          current.generationTaskKind !== remoteTask.generationTaskKind
        ) {
          // 宿主已经拿到上游任务号但还没收尾：先把任务号补到节点上，用户超时后立刻能点「重新获取」。
          clearTimeout(timeout);
          if (requests.get(node.id) === request) requests.delete(node.id);
          binding.updateNode(node.id, remoteTask);
        }
        return;
      }
      const patch = terminalPatch(result, current);`,
  },
];

{
  const problems = [];
  for (const patch of GENERATION_REFETCH_PATCHES) {
    const target = path.join(VENDOR, patch.file);
    if (!fs.existsSync(target)) {
      problems.push(`${patch.file}（文件不存在）`);
      continue;
    }
    const original = fs.readFileSync(target, 'utf8');
    const hits = original.split(patch.from).length - 1;
    if (hits !== 1) {
      problems.push(`${patch.file}: ${patch.why} —— 锚点命中 ${hits} 次（预期 1 次）`);
      continue;
    }
    fs.writeFileSync(target, original.split(patch.from).join(patch.to));
  }
  if (problems.length > 0) {
    throw new Error(
      `[vendor] 生成超时「重新获取」补丁没对齐（上游可能改了写法，请核对）：\n  - ${problems.join('\n  - ')}`,
    );
  }
  console.log(`[vendor] 生成超时「重新获取」：${GENERATION_REFETCH_PATCHES.length} 处`);
}

// ---------------------------------------------------------------- 
console.log(
  [
    `[vendor] 源：${SRC_ROOT}`,
    `[vendor] 落点：${VENDOR}`,
    `[vendor] 复制文件：${stats.files}`,
    `[vendor] 改写 CSS import 的文件：${touched}`,
    `[vendor] 收集 CSS：${cssFiles.length} 个`,
    `[vendor] canvas.css 外壳规则中立化：${neutralized ? '已处理' : '未命中（注意：CSS 结构可能变了）'}`,
    `[vendor] 摘掉 Tailwind 构建期指令：${strippedDirectives} 条`,
    `[vendor] /api/ 命名空间改写：${apiRewrites} 处（${apiFiles} 个文件）`,
    `[vendor] 整文件覆盖（scripts/patches/aifisher）：${overridden} 个`,
  ].join('\n'),
);
