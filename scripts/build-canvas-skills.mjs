#!/usr/bin/env node
/**
 * 把「创作 / 调度」类技能改造成画布可用的技能包（画布适配输出契约）。
 *
 * 做法：原文一字不改地保留在正文，只做三件事
 *   ① 重写 frontmatter：只留 name / description（官方 provider 的扁平子集；原文件的
 *      triggers / agent_created / version 不是 provider 认识的键，留着有被整条拒绝的风险）；
 *      description 末尾追加画布版标记，供模型在选择技能时看到。
 *   ② 正文末尾只追加一段 ~200 字指针，指向 canvas-film-pipeline 的
 *      references/contract-canvas.md（P1 单一契约来源；不再把 5 份旧适配层整段拼进模块）。
 *   ③ 源是**目录**时（带 references/ 等多文件技能），把该目录里的附属文件原样复制到产物，
 *      只重写 SKILL.md —— 否则装完 SKILL.md 里的 references/xxx.md 链接全是断的。
 *
 * 源的 name 不在 kebab-case 时可在条目上写 `name` 覆盖（MOKE 出的原件用 MOKEAIGC-V017
 * 这类版本号式名字，直接当技能名既不好用、也不符合 provider 的命名校验）。
 *
 * 用法：
 *   node scripts/build-canvas-skills.mjs                 # 输出到 .dsh-tmp/skills（暂存）
 *   node scripts/build-canvas-skills.mjs --out <dir>     # 输出到指定目录（如 ~/.dsh/skills）
 *   node scripts/build-canvas-skills.mjs --only <name>   # 只重建一个（不动其它同目录技能）
 *   node scripts/build-canvas-skills.mjs --manifest <json>  # 追加「外挂」技能清单（私有技能不入库，见 loadManifest）
 *
 * 源文件路径可用环境变量覆盖：
 *   XIAOMO_STORYBOARD_SRC / XIAOMO_ASSETS_SRC / MOKE_WORLDBUILDING_SRC / IDEA_TO_SCRIPT_SRC / IMAGE_STUDIO_SRC；
 *   CANVAS_SKILLS_MANIFEST = 外挂清单路径（等价于 --manifest）。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

const SOURCES = [
  {
    src: process.env.XIAOMO_STORYBOARD_SRC
      ?? 'E:/AllAssets/Skill/原件/小墨skill/小墨个人分镜SKILL6.0（画面优化）.md',
    adapter: 'docs/skill-canvas-adapter-storyboard.md',
    suffix: '（画布版：文末追加 canvas-shots/v1 机读块，镜头标题「镜头 NN」，设计约束全保留、自检不输出）',
  },
  {
    src: process.env.XIAOMO_ASSETS_SRC
      ?? 'E:/AllAssets/Skill/原件/小墨skill/小墨个人资产提取SKILL.md',
    adapter: 'docs/skill-canvas-adapter-assets.md',
    suffix: '（画布版：文末追加 canvas-shots/v1 锁定块，产出锚点·角色NN/场景NN 定版提示词）',
  },
  {
    // MOKE 藏经阁原件：name 是 MOKEAIGC-V017（版本号式），这里归一成跨版本稳定的技能名
    src: process.env.MOKE_WORLDBUILDING_SRC
      ?? 'E:/AllAssets/Skill/原件/MOKE/worldbuilding-moke-v17.md',
    adapter: 'docs/skill-canvas-adapter-worldbuilding.md',
    name: 'worldbuilding-moke',
    suffix: '（画布版：文末追加 canvas-shots/v1 机读块，九张概览落成「镜头 NN」、默认不挂锚点、锚点命名与分镜/资产技能共用）',
  },
  {
    // 剧本阶段（本项目自建）：只给 style + 道具·NN，shots 恒空、不占镜头号。
    // 2026-12-12 从已构建产物里把适配层还原成 docs/skill-canvas-adapter-script.md，补回可复现性。
    src: process.env.IDEA_TO_SCRIPT_SRC
      ?? 'E:/AllAssets/Skill/原件/idea-to-script/SKILL.md',
    adapter: 'docs/skill-canvas-adapter-script.md',
    suffix: '（画布版：文末追加 canvas-shots/v1 机读块，只给 style 与「道具·NN」物象锚点、不给镜头编号，镜头交 storyboard-director）',
  },
  {
    // 生图调度技能：自带 references/ 五个档案（模型名册 / MJ / g 系 / 香蕉 / 配方卡）+ 画布执行手册，
    // 所以走目录复制，只重写 SKILL.md。适配层输出 canvas-gen/v1 派发单（见 docs/canvas-gen-contract.md）。
    src: process.env.IMAGE_STUDIO_SRC
      ?? 'E:/AllAssets/Skill/原件/image-studio-orchestrator/SKILL.md',
    adapter: 'docs/skill-canvas-adapter-image-studio.md',
    copyDirs: ['references'],
    suffix: '（画布版：文末追加 canvas-gen/v1 派发单，模型名与参数以画布 models 实查为准、参考图走上游连线；执行动作见 references/canvas-execution.md）',
  },
];

/**
 * 模块级技能末尾的契约指针（P1 单一契约）。
 *
 * 过去这里会拼 docs/skill-canvas-adapter-*.md 整段（5 份约 15K 字符），与
 * canvas-film-pipeline/references/contract-canvas.md 各写一份，容易漂移且每次加载都重复付费。
 * 现在只留指针；真正接口细节由 canvas_control skillLoad{file} 按需读唯一契约。
 */
const CONTRACT_POINTER = [
  '---',
  '',
  '## 画布执行契约（唯一来源）',
  '',
  '本技能只保留创作方法。画布字段、权限边界、审批红线与输出 schema 以 `canvas-film-pipeline` 的',
  '`references/contract-canvas.md` 为准；需要时用 `canvas_control {action:"skillLoad", name:"canvas-film-pipeline",',
  'file:"references/contract-canvas.md"}` 读取，不要照旧适配层猜字段。',
  '',
].join('\n');

/**
 * 外挂（私有）技能：**源码不在本仓库**，只在本机知识库里。
 *
 * 用 `--manifest <清单.json>` 或环境变量 `CANVAS_SKILLS_MANIFEST` 挂进来，清单形如：
 *   { "skills": [
 *       { "kind": "plain", "name": "<技能名>", "src": "原件/<目录>", "copyDirs": ["references"] },
 *       { "src": "原件/<文件>.md", "adapter": "<相对本仓库的适配层>", "copyDirs": ["references"] }
 *   ] }
 *
 * `src` / `adapter` 的相对路径按**清单所在目录**解析（不是 cwd）；绝对路径照用。
 * 条目字段与内置 SOURCES 完全一致，只是 `kind` 缺省是「原件 + 适配层」那一类。
 *
 * 为什么要有这层：有些技能只想自己用、不打算跟着仓库开源。把它们放在知识库里 + 一份清单，
 * 公开仓库只留这个通用挂载口，不含任何私有内容。
 */
function loadManifest(manifestPath) {
  const absManifest = path.resolve(manifestPath);
  let raw;
  try {
    raw = readFileSync(absManifest, 'utf8');
  } catch (error) {
    fail(`读不到外挂清单 ${absManifest}：${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    fail(`外挂清单不是合法 JSON（${absManifest}）：${error.message}`);
  }
  const list = Array.isArray(parsed) ? parsed : parsed.skills;
  if (!Array.isArray(list) || list.length === 0) fail(`外挂清单里没有 skills[] 条目：${absManifest}`);
  const baseDir = path.dirname(absManifest);
  return list.map((item, index) => {
    if (!item?.src) fail(`外挂清单第 ${index + 1} 条缺少 src：${absManifest}`);
    const resolve = (p) => (p ? (path.isAbsolute(p) ? p : path.resolve(baseDir, p)) : p);
    return {
      ...item,
      src: resolve(item.src),
      adapter: item.adapter ? resolve(item.adapter) : null,
      copyDirs: item.copyDirs ?? [],
      fromManifest: absManifest,
    };
  });
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

/** 拆 frontmatter（首部 --- ... ---），返回 { meta: 原文, body }。没有 frontmatter 视为错误。 */
function splitFrontmatter(text, label) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) fail(`${label}：缺少 frontmatter（首部 --- 块）`);
  return { meta: match[1], body: text.slice(match[0].length) };
}

function readField(meta, field, label) {
  const match = new RegExp(`^${field}:\\s*(.+)$`, 'm').exec(meta);
  if (!match) fail(`${label}：frontmatter 缺少 ${field}`);
  return match[1].trim();
}

/** 去掉值两端成对的引号（单/双/中文引号）。 */
function unquote(value) {
  const pairs = [['"', '"'], ["'", "'"], ['“', '”'], ['「', '」']];
  for (const [open, close] of pairs) {
    if (value.length >= 2 && value.startsWith(open) && value.endsWith(close)) {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * 把值写成 YAML 双引号标量，转义反斜杠与双引号。
 *
 * 不转义的代价很隐蔽：源件的 description 里常有直双引号（MOKE 的 v17 就写着
 * 「视觉展开产出的是"电影剧照式"图像提示词」），直接拼成 `description: "…"…"` 会在第一个
 * 内层引号处提前收尾，整条 frontmatter 解析失败 —— DSH 不报错，只是该技能**静默地从
 * 技能目录里消失**（磁盘文件还在、画布的扫盘接口也还能看到它）。
 */
function yamlQuote(value) {
  if (/[\r\n]/.test(value)) fail(`description 含换行，无法写成单行 YAML 标量：${value.slice(0, 40)}…`);
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function readSource(entry) {
  const absSrc = path.resolve(entry.src);
  let text;
  try {
    text = readFileSync(absSrc, 'utf8');
  } catch (error) {
    fail(`读不到源文件 ${absSrc}：${error.message}`);
  }
  const label = path.basename(absSrc);
  const { meta, body } = splitFrontmatter(text.replace(/^\uFEFF/, ''), label);
  const name = entry.name ?? unquote(readField(meta, 'name', label));
  const description = unquote(readField(meta, 'description', label));
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) fail(`${label}：name「${name}」不是 kebab-case`);
  return { absSrc, label, name, description, body };
}

/** 目录型源：把 SKILL.md 同级的附属目录原样拷进产物（只拷白名单目录，避免把笔记也装进去）。 */
function copySiblingDirs(entry, source, outDir) {
  if (!entry.copyDirs?.length) return [];
  const srcDir = path.dirname(source.absSrc);
  const copied = [];
  for (const dirName of entry.copyDirs) {
    const from = path.join(srcDir, dirName);
    if (!existsSync(from) || !statSync(from).isDirectory()) {
      fail(`${source.label}：声明了 copyDirs:['${dirName}']，但同目录下没有这个文件夹（${from}）`);
    }
    const to = path.join(outDir, source.name, dirName);
    cpSync(from, to, { recursive: true });
    copied.push(...readdirSync(from).map((file) => `${dirName}/${file}`));
  }
  return copied;
}

function buildOne(entry, source, outDir) {
  const frontmatter = [
    '---',
    `name: ${source.name}`,
    `description: ${yamlQuote(`${source.description}${entry.suffix}`)}`,
    '---',
    '',
  ].join('\n');

  const content = `${frontmatter}${source.body.trimEnd()}\n\n${CONTRACT_POINTER}\n`;
  const dir = path.join(outDir, source.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
  const copied = copySiblingDirs(entry, source, outDir);
  return { name: source.name, out: path.join(dir, 'SKILL.md'), bytes: Buffer.byteLength(content, 'utf8'), copied };
}

/**
 * 系统层技能（kind:'plain'）：源本身就是成品技能目录（自带 frontmatter 与 references/），
 * 原样整份复制，不重写 frontmatter、不拼接适配层。
 *
 * 为什么不走 buildOne：这类技能的适配层是**分阶段**的（references/adapter-N-*.md），
 * 由 SKILL.md 按需加载；把它拼到正文末尾反而会让它无条件进上下文，等于白做了渐进加载。
 */
function buildPlain(entry, outDir) {
  const srcDir = path.resolve(entry.src);
  const skillFile = path.join(srcDir, 'SKILL.md');
  const skillBody = readFileSync(skillFile, 'utf8').replace(/^\uFEFF/, '');
  const { meta } = splitFrontmatter(skillBody, path.basename(skillFile));
  const name = entry.name ?? unquote(readField(meta, 'name', path.basename(skillFile)));
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) fail(`${path.basename(skillFile)}：name「${name}」不是 kebab-case`);

  const dir = path.join(outDir, name);
  mkdirSync(dir, { recursive: true });
  cpSync(skillFile, path.join(dir, 'SKILL.md'));
  const copied = [];
  for (const sub of entry.copyDirs ?? []) {
    const from = path.join(srcDir, sub);
    if (!existsSync(from) || !statSync(from).isDirectory()) {
      fail(`${name}：声明了 copyDirs:['${sub}']，但源目录里没有这个文件夹（${from}）`);
    }
    cpSync(from, path.join(dir, sub), { recursive: true });
    copied.push(
      ...readdirSync(from, { recursive: true })
        .map((file) => `${sub}/${file}`.replace(/\\/g, '/'))
        .filter((file) => statSync(path.join(srcDir, ...file.split('/'))).isFile()),
    );
  }
  return { name, out: path.join(dir, 'SKILL.md'), bytes: Buffer.byteLength(skillBody, 'utf8'), copied };
}

function parseArgs(argv) {
  const outIndex = argv.indexOf('--out');
  const outDir = outIndex === -1 ? path.join(ROOT, '.dsh-tmp', 'skills') : path.resolve(argv[outIndex + 1] ?? fail('--out 后面要跟目录'));
  const onlyIndex = argv.indexOf('--only');
  const only = onlyIndex === -1 ? '' : (argv[onlyIndex + 1] ?? fail('--only 后面要跟技能名'));
  const manifestIndex = argv.indexOf('--manifest');
  const manifest = manifestIndex === -1
    ? (process.env.CANVAS_SKILLS_MANIFEST ?? '')
    : (argv[manifestIndex + 1] ?? fail('--manifest 后面要跟清单 json 路径'));
  return { outDir, only, manifest };
}

const { outDir, only, manifest } = parseArgs(process.argv.slice(2));

// 外挂技能清单（私有，不入库）：条目与内置 SOURCES 同构，追加在后面。
if (manifest) {
  const extra = loadManifest(manifest);
  SOURCES.push(...extra);
  console.log(`＋ 外挂清单 ${path.resolve(manifest)}：${extra.length} 个技能（${extra.map((entry) => entry.name ?? path.basename(entry.src)).join('、')}）`);
}

// plain 类用源目录里的 SKILL.md 认名字（它没有「原件 + 适配层」两段式），其余走 readSource。
const sources = SOURCES.map((entry) => {
  if (entry.kind === 'plain') {
    const skillFile = path.join(path.resolve(entry.src), 'SKILL.md');
    const text = readFileSync(skillFile, 'utf8').replace(/^\uFEFF/, '');
    const { meta } = splitFrontmatter(text, path.basename(skillFile));
    return { entry, source: { name: entry.name ?? unquote(readField(meta, 'name', path.basename(skillFile))) } };
  }
  return { entry, source: readSource(entry) };
});

if (only) {
  const picked = sources.filter(({ source }) => source.name === only);
  if (picked.length === 0) fail(`--only「${only}」没有匹配的条目；可选：${sources.map(({ source }) => source.name).join(' / ')}`);
  sources.length = 0;
  sources.push(...picked);
}

mkdirSync(outDir, { recursive: true });
for (const { entry, source } of sources) {
  const result = entry.kind === 'plain' ? buildPlain(entry, outDir) : buildOne(entry, source, outDir);
  const refs = result.copied.length ? `，附带 ${result.copied.length} 个文件（${result.copied.join('、')}）` : '';
  console.log(`✓ ${result.name} → ${result.out}（${(result.bytes / 1024).toFixed(1)} KB${refs}）`);
}
console.log(`\n输出目录：${outDir}`);
