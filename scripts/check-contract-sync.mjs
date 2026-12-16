/**
 * check-contract-sync.mjs —— 「工具表面 / 契约文档 / 逃生舱白名单」三处对账。
 *
 * 为什么需要它：v1.70 之前这三处靠人记（enum 里四个动作只回一句「请改用 command」、
 * 契约从头到尾没写 command），漂移没人拦。这个脚本把「能机器判的」都判掉，
 * 给 CI 和本地提交前用：
 *   1. 工具 enum 里的每个动作，契约文档都得有名字（`action:"x"` 或表格里的 `x`）；
 *   2. 契约里提到的 `action:"x"`，必须在 enum 或逃生舱白名单里（拒绝表除外）；
 *   3. 工具描述有长度预算（≤ 3000 字符）——它注入的是**每一个** DSH 会话；
 *   4. 逃生舱白名单必须放行 media/workflow/product，拒绝表必须含 runGeneration；
 *   5. README 顶部版本号与 package.json 一致。
 *
 * 不需要构建：只读源码与文档，所以能放进公开 CI（构建本身依赖上游源码树）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const lines = [];
let failures = 0;
const check = (name, ok, extra = '') => {
  if (!ok) failures += 1;
  lines.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};

const indexTs = read('src/host/index.ts');
const contract = read('docs/canvas-agent-contract.md');
const mappingTs = read('src/host/canvas/commandMapping.ts');
const actionCatalogTs = read('src/host/canvas/actionCatalog.ts');
const guideTs = read('src/host/canvas/guide.ts');
const readSummaryTs = read('src/host/canvas/readSummary.ts');
const generationEventsTs = read('src/host/canvas/generationEvents.ts');
const skillsRouterTs = read('src/host/skills/skillsRouter.ts');
const editDiagnosticsTs = read('src/host/canvas/editDiagnostics.ts');
const skillBuildTs = read('scripts/build-canvas-skills.mjs');
const pkg = JSON.parse(read('package.json'));
const readme = read('README.md');

// ---------------------------------------------------------------- 1. enum
const actionBlock = indexTs.slice(indexTs.indexOf("action: {"));
const enumMatch = actionBlock.match(/enum:\s*\[([\s\S]*?)\]/);
if (!enumMatch) {
  console.error('找不到 canvas_control 的 action enum');
  process.exit(1);
}
const enumActions = [...enumMatch[1].matchAll(/'([a-zA-Z]+)'/g)].map((m) => m[1]);
check('enum 动作数在 20~30 之间', enumActions.length >= 20 && enumActions.length <= 30, String(enumActions.length));
check('enum 含逃生舱占位 action:"command"', enumActions.includes('command'));
for (const legacy of ['runGeneration', 'media', 'workflow', 'product']) {
  check(`enum 不再有一等参数 ${legacy}`, !enumActions.includes(legacy));
}

// ---------------------------------------------------------------- 2. 契约覆盖
// 文档里有三种写法：`action:"x"`、JSON 块里的 `"action": "x"`、以及表格里的 `x`。
const documented = (name) =>
  contract.includes(`action:"${name}"`) ||
  new RegExp(`"action"\\s*:\\s*"${name}"`).test(contract) ||
  contract.includes(`\`${name}\``) ||
  new RegExp(`\\|\\s*\`?${name}\`?\\s*\\|`).test(contract);
const missing = enumActions.filter((name) => name !== 'command' && !documented(name));
check('enum 里每个动作都在契约文档出现', missing.length === 0, missing.join(',') || '(none)');

const mentioned = new Set(
  [...contract.matchAll(/"?action"?\s*:\s*"([a-zA-Z]+)"/g)].map((m) => m[1]),
);

// ---------------------------------------------------------------- 3. 逃生舱白名单
const allowBlock = mappingTs.match(/AGENT_COMMAND_ACTIONS\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
const allowed = new Set(
  allowBlock ? [...allowBlock[1].matchAll(/'([a-zA-Z]+)'/g)].map((m) => m[1]) : [],
);
const refusedBlock = mappingTs.match(/REFUSED_COMMAND_ACTIONS[^=]*=\s*\{([\s\S]*?)\};/);
const refused = new Set(
  refusedBlock ? [...refusedBlock[1].matchAll(/^\s*([a-zA-Z]+)\s*:/gm)].map((m) => m[1]) : [],
);

check('逃生舱白名单非空', allowed.size > 0, String(allowed.size));
for (const name of ['media', 'workflow', 'product', 'prepareGeneration']) {
  check(`白名单放行 ${name}`, allowed.has(name));
}
for (const name of ['runGeneration', 'prepareBudget', 'revokeBudget']) {
  check(`拒绝表包含 ${name}`, refused.has(name));
  check(`白名单不包含 ${name}`, !allowed.has(name));
}

const unknownMentioned = [...mentioned].filter(
  (name) => !enumActions.includes(name) && !allowed.has(name) && !refused.has(name),
);
check('契约提到的动作都在 enum / 白名单 / 拒绝表里', unknownMentioned.length === 0, unknownMentioned.join(',') || '(none)');

// ---------------------------------------------------------------- 3.5 actionCatalog / guide
const catalogActions = new Set(
  [...actionCatalogTs.matchAll(/\n\s*name:\s*'([a-zA-Z]+)',/g)].map((m) => m[1]),
);
const notInCatalog = enumActions.filter((name) => !catalogActions.has(name));
check('enum 每个动作都在 actionCatalog 里', notInCatalog.length === 0, notInCatalog.join(',') || '(none)');
const guideTopics = [
  ...actionCatalogTs.matchAll(/\{\s*name:\s*'([a-z]+)',\s*title:/g),
].map((m) => m[1]);
const missingGuide = guideTopics.filter((topic) => !guideTs.includes(`${topic}: \``));
check(
  'guide 主题与手册条目一一对应',
  guideTopics.length >= 8 && missingGuide.length === 0,
  `${guideTopics.length} topics; missing ${missingGuide.join(',') || '(none)'}`,
);
check(
  '工具描述不引用开发文档路径',
  !indexTs.slice(indexTs.indexOf('操作当前 AIFISHER'), indexTs.indexOf('parameters:', indexTs.indexOf('操作当前 AIFISHER'))).includes('docs/canvas-agent-contract.md'),
);

// ---------------------------------------------------------------- 3.6 输出边界 / 错误诊断
check('read 默认节点上限 30', /READ_NODE_LIMIT\s*=\s*30/.test(readSummaryTs));
check('digest 节点上限 60', /DIGEST_NODE_LIMIT\s*=\s*60/.test(readSummaryTs));
check('生成事件正文 ≤500 字符', /GENERATION_EVENT_MAX_CHARS\s*=\s*500/.test(generationEventsTs));
check('skill references 单文件 ≤80K', /SKILL_FILE_LIMIT_BYTES\s*=\s*80_000/.test(skillsRouterTs));
check(
  'edit 诊断带 operationIndex/kind/field/expected/example/hint',
  ['operationIndex', 'field', 'expected', 'example', 'hint'].every((key) => editDiagnosticsTs.includes(key)),
);
for (const code of ['NO_OPEN_CANVAS', 'PENDING_BATCH_EXISTS', 'TOO_MANY_NODES', 'SKILL_FILE_TOO_LARGE']) {
  check(`错误矩阵文档含 ${code}`, contract.includes(code));
}
check(
  '模块技能只追加契约指针（不再整段拼 5 份旧适配层）',
  skillBuildTs.includes('CONTRACT_POINTER') &&
    !skillBuildTs.includes('path.join(ROOT, entry.adapter)'),
);

// ---------------------------------------------------------------- 4. 描述预算
const start = indexTs.indexOf('操作当前 AIFISHER 无限画布');
const descStart = start < 0 ? -1 : indexTs.lastIndexOf('description:', start);
const paramsAt = descStart < 0 ? -1 : indexTs.indexOf('parameters:', descStart);
if (start < 0 || paramsAt < 0 || descStart < 0) {
  check('能在源码里定位工具描述', false);
} else {
  // 描述是一串相邻的单引号字符串字面量；截到 parameters 之前再统计，避免依赖结尾标点。
  const literal = indexTs.slice(descStart, paramsAt);
  const chars = [...literal.matchAll(/'([^']*)'/g)].map((m) => m[1]).join('').length;
  check('工具描述 ≤ 2400 字符（每会话都要付；P0 目标 1.5–2K）', chars > 0 && chars <= 2400, `${chars} 字符`);
}

// ---------------------------------------------------------------- 5. 版本
check(
  'README 版本号与 package.json 一致',
  readme.includes(`**Version**: v${pkg.version.split('.').slice(0, 2).join('.')}`),
  `package ${pkg.version}`,
);

// ---------------------------------------------------------------- 输出
for (const line of lines) console.log(line);
const pass = lines.length - failures;
console.log(`\nSUMMARY pass=${pass} fail=${failures}`);
if (failures > 0) process.exit(1);
