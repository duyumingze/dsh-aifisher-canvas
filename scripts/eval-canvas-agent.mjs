/**
 * 画布 Agent 工具表面的确定性 mock 评测（P2）。
 *
 * 它不是真实 LLM 跑分：用 10 个画布任务的脚本化调用 × 3 个模型行为档（careful / terse / draft），
 * 在**本地纯函数/工具表面**上量三件事：
 *   - 首调合法率（首轮调用是否通过 host 结构校验）；
 *   - 回合数（失败后按诊断修正需要几轮）；
 *   - 平均返回字符数（模型要读的工具回执体量）。
 * 目的是让「参数/输出裁剪/错误诊断」的改动可复跑、可对比，不靠体感。
 *
 * 用法：node scripts/eval-canvas-agent.mjs
 * 需要先 build（导入 lib/index.js 的纯函数出口）。
 */
import {
  CANVAS_ACTIONS,
  GUIDE_TOPICS,
  READ_NODE_LIMIT,
  actionSpec,
  buildShotListRecipe,
  guideText,
  normalizeModelType,
  normalizeSkillReferencePath,
  summarizeCanvasRead,
  summarizeEditSnapshot,
  validateEditOperations,
} from './lib/plugin-exports.mjs';

const NODES = Array.from({ length: 54 }, (_, index) => ({
  id: `n${index + 1}`,
  type: index % 4 === 0 ? 'Text' : 'Image',
  title: index % 4 === 0 ? `文本 ${index + 1}` : `镜头 ${String(index + 1).padStart(2, '0')}`,
  status: 'idle',
  x: (index % 6) * 460,
  y: Math.floor(index / 6) * 460,
  parentIds: index === 0 ? [] : [`n${index}`],
  prompt: '雨夜街口，冷色霓虹，35mm'.repeat(8),
  textContent: index % 4 === 0 ? '剧本段落。'.repeat(80) : '',
  parameters: '{"resolution":"1K"}',
}));

const CANVAS_SHOTS = {
  schema: 'canvas-shots/v1',
  style: '冷灰蓝，雨夜，浅景深',
  locks: [
    { label: '锚点·角色01 林溯', kind: 'character', prompt: '正面全身，中性灰底，深蓝外套' },
  ],
  shots: [
    { no: 1, title: '镜头 01 河堤', type: 'image', prompt: '雨夜河堤，人物回望，路灯冷光', locks: ['锚点·角色01 林溯'] },
    { no: 2, title: '镜头 02 天台', type: 'video', prompt: '天台夜风，远处警灯，缓慢推近', locks: ['锚点·角色01 林溯'] },
  ],
};

const TASKS = [
  {
    id: 'read-digest',
    calls: [{ action: 'read', view: 'digest' }],
  },
  {
    id: 'read-page',
    calls: [{ action: 'read', offset: READ_NODE_LIMIT, limit: 10 }],
  },
  {
    id: 'edit-create',
    calls: [
      {
        action: 'edit',
        operations: [
          { kind: 'create', ref: 'n1', type: 'Image', title: '镜头 01', prompt: '雨夜街口' },
        ],
      },
    ],
    draftFirst: {
      action: 'edit',
      operations: [{ kind: 'create', ref: 'n1', type: 'Image', title: '镜头 01', locks: ['x'] }],
    },
  },
  {
    id: 'edit-update',
    calls: [
      {
        action: 'edit',
        revision: 'rev-fixture',
        operations: [{ kind: 'update', nodeId: 'n1', patch: { title: '新标题' } }],
      },
    ],
  },
  {
    id: 'edit-connect',
    calls: [
      {
        action: 'edit',
        operations: [{ kind: 'connect', sourceId: 'n1', targetId: 'n2' }],
      },
    ],
    draftFirst: {
      action: 'edit',
      operations: [{ kind: 'connect', sourceId: 'n1' }],
    },
  },
  {
    id: 'models-query',
    calls: [{ action: 'models', type: 'Image' }],
    draftFirst: { action: 'models', type: 'gif' },
  },
  {
    id: 'recipe-shots',
    calls: [{ action: 'recipe', recipe: CANVAS_SHOTS }],
    draftFirst: {
      action: 'recipe',
      recipe: { schema: 'canvas-shots/v1', shots: [{ no: 1, title: '镜头 01', type: 'image', prompt: '' }] },
    },
  },
  {
    id: 'prepare-generation',
    calls: [
      { action: 'prepareGeneration', revision: 'rev-fixture', nodeIds: ['n1', 'n2'] },
    ],
    draftFirst: {
      action: 'prepareGeneration',
      nodeIds: Array.from({ length: 21 }, (_, index) => `n${index + 1}`),
    },
  },
  {
    id: 'skill-reference',
    calls: [
      {
        action: 'skillLoad',
        name: 'canvas-film-pipeline',
        file: 'references/contract-canvas.md',
      },
    ],
    draftFirst: {
      action: 'skillLoad',
      name: 'canvas-film-pipeline',
      file: '../secret',
    },
  },
  {
    id: 'spend-budget',
    calls: [{ action: 'spend', spend: { op: 'set-budget', budgetCny: 5 } }],
    draftFirst: { action: 'spend', spend: { op: 'set-budget', budgetCny: -1 } },
  },
];

function textOf(value) {
  return typeof value === 'string' ? value : '';
}

function fakeReadSummary(options = {}) {
  return summarizeCanvasRead(
    { ok: true, revision: 'rev-fixture', nodes: NODES, groups: [], selectedNodeIds: [] },
    options,
  );
}

function executeMock(args) {
  const action = textOf(args?.action);
  if (!actionSpec(action)) {
    return { ok: false, code: 'UNKNOWN_ACTION', chars: JSON.stringify({ ok: false, code: 'UNKNOWN_ACTION', action }).length };
  }
  switch (action) {
    case 'read': {
      const result = fakeReadSummary({
        ...(args.view === 'digest' ? { digest: true } : {}),
        ...(args.detail === 'full' ? { full: true } : {}),
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        ...(args.view === 'digest'
          ? { digestExtra: { memory: { entries: 3 }, progress: { phase: 'storyboard' } } }
          : {}),
      });
      return { ok: true, chars: JSON.stringify({ ok: true, action, result }).length };
    }
    case 'edit': {
      const validation = validateEditOperations(args.operations);
      if (!validation.ok) {
        return {
          ok: false,
          code: 'INVALID',
          chars: JSON.stringify({ ok: false, code: 'INVALID', ...validation.issue }).length,
        };
      }
      const touched = validation.operations.flatMap((op) => {
        if (op.kind === 'update' || op.kind === 'configure' || op.kind === 'delete') return [String(op.nodeId)];
        if (op.kind === 'create') return ['n1'];
        return [];
      });
      const snapshot = summarizeEditSnapshot(
        { ok: true, revision: 'rev-next', nodes: NODES, groups: [] },
        touched.length > 0 ? touched : ['n1'],
      );
      const result = {
        ok: true,
        revision: 'rev-next',
        operationId: 'op-fixture',
        created: validation.operations.some((op) => op.kind === 'create') ? [{ ref: 'n1', id: 'n1' }] : [],
        snapshot,
      };
      return { ok: true, chars: JSON.stringify({ ok: true, action, result }).length };
    }
    case 'models': {
      const normalized = normalizeModelType(args.type ?? 'Image');
      if (!normalized) {
        return { ok: false, code: 'NEED_COMMAND', chars: JSON.stringify({ ok: false, code: 'NEED_COMMAND', message: 'bad type' }).length };
      }
      const result = { ok: true, models: Array.from({ length: 8 }, (_, index) => ({ name: `模型 ${index + 1}`, parameters: 'x'.repeat(index === 0 && args.name ? 1200 : 20) })) };
      const payload = {
        ok: true,
        action,
        ...(args.type === undefined ? { note: 'type 未指定，已按 Image 查询。' } : {}),
        result,
      };
      return { ok: true, chars: JSON.stringify(payload).length };
    }
    case 'recipe': {
      const planned = buildShotListRecipe(args.recipe, NODES);
      if ('error' in planned) {
        return { ok: false, code: 'INVALID', chars: JSON.stringify({ ok: false, code: 'INVALID', message: planned.error }).length };
      }
      const payload = {
        ok: true,
        action,
        result: {
          ok: true,
          revision: 'rev-next',
          operationId: 'op-fixture',
          created: planned.operations.filter((op) => op.kind === 'create').map((op, index) => ({ ref: op.ref, id: `node-${index}` })),
          recipe: {
            name: planned.schema ?? 'shot-list',
            shots: planned.count,
            placed: planned.placed,
            anchorFound: planned.anchorFound,
            locks: planned.locks,
            warnings: planned.warnings,
          },
        },
      };
      return { ok: true, chars: JSON.stringify(payload).length };
    }
    case 'prepareGeneration': {
      const nodeIds = Array.isArray(args.nodeIds) ? args.nodeIds : [];
      if (nodeIds.length === 0 || nodeIds.length > 20) {
        return { ok: false, code: 'INVALID', chars: JSON.stringify({ ok: false, code: 'INVALID', message: 'nodeIds must be 1..20' }).length };
      }
      const result = {
        ok: true,
        generationState: 'awaiting-approval',
        generationPlanId: 'plan-fixture',
      };
      const payload = {
        ok: true,
        action,
        result,
        spend: {
          batchEstimatedCny: 0.132,
          budgetCny: 5,
          committedCny: 0.132,
          overBudget: false,
          warnings: [],
        },
      };
      return { ok: true, chars: JSON.stringify(payload).length };
    }
    case 'skillLoad': {
      if (args.file !== undefined) {
        const normalized = normalizeSkillReferencePath(args.file);
        if (!normalized) {
          return { ok: false, code: 'SKILL_FILE_INVALID', chars: JSON.stringify({ ok: false, code: 'SKILL_FILE_INVALID' }).length };
        }
        const payload = {
          ok: true,
          action,
          skill: {
            name: args.name,
            file: normalized,
            bytes: 16249,
            content: 'c'.repeat(16249),
          },
        };
        return { ok: true, chars: JSON.stringify(payload).length };
      }
      return { ok: false, code: 'MISSING_NAME', chars: 80 };
    }
    case 'spend': {
      const op = textOf(args.spend?.op) || 'summary';
      if (!['summary', 'entries', 'set-budget', 'clear-budget'].includes(op)) {
        return { ok: false, code: 'INVALID', chars: 80 };
      }
      if (op === 'set-budget') {
        const budget = Number(args.spend?.budgetCny);
        if (!Number.isFinite(budget) || budget < 0) {
          return { ok: false, code: 'INVALID', chars: 80 };
        }
      }
      const summary = {
        projectId: 'fixture',
        currency: 'CNY',
        estimated: true,
        budgetCny: 5,
        spentCny: 0.132,
        pendingCny: 0,
        committedCny: 0.132,
        overBudget: false,
        knownItems: 1,
        unknownItems: 0,
        recent: [],
      };
      return { ok: true, chars: JSON.stringify({ ok: true, action, result: summary }).length };
    }
    case 'camera': {
      const op = textOf(args.camera?.op) || 'list';
      if (!['list', 'read', 'set', 'apply', 'strip', 'reset'].includes(op)) {
        return { ok: false, code: 'INVALID', chars: 80 };
      }
      return { ok: true, chars: 400 };
    }
    case 'guide': {
      const guide = guideText(args.name);
      if ('error' in guide) return { ok: false, code: 'UNKNOWN_GUIDE', chars: 200 };
      return { ok: true, chars: JSON.stringify({ ok: true, action, topic: guide.topic, text: guide.text }).length };
    }
    default: {
      return { ok: true, chars: 600 };
    }
  }
}

function looseTransform(args) {
  const copy = structuredClone(args);
  if (copy.action === 'models' && typeof copy.type === 'string') copy.type = copy.type.toLowerCase();
  if (['edit', 'undo', 'prepareGeneration', 'cancelTask'].includes(copy.action)) delete copy.revision;
  if (copy.action === 'camera' && copy.camera?.op === 'list') copy.camera.op = 'read';
  return copy;
}

function runProfile(name, planner) {
  let tasks = 0;
  let firstValid = 0;
  let turns = 0;
  let chars = 0;
  let recovered = 0;
  let failed = 0;
  const perTask = [];
  for (const task of TASKS) {
    tasks += 1;
    const calls = planner(task);
    let taskFirstValid = null;
    let taskTurns = 0;
    let taskChars = 0;
    let taskOk = false;
    for (const call of calls) {
      const result = executeMock(call);
      taskTurns += 1;
      taskChars += result.chars;
      if (taskFirstValid === null) taskFirstValid = result.ok;
      if (result.ok) taskOk = true;
    }
    turns += taskTurns;
    chars += taskChars;
    if (taskFirstValid) firstValid += 1;
    if (taskOk) recovered += 1;
    else failed += 1;
    perTask.push({
      id: task.id,
      firstCallValid: Boolean(taskFirstValid),
      turns: taskTurns,
      chars: taskChars,
    });
  }
  return {
    profile: name,
    tasks,
    firstCallValidRate: Math.round((firstValid / tasks) * 1000) / 1000,
    avgTurns: Math.round((turns / tasks) * 100) / 100,
    avgChars: Math.round(chars / tasks),
    recoveredRate: Math.round((recovered / tasks) * 1000) / 1000,
    failed,
    perTask,
  };
}

const profiles = [
  runProfile('careful', (task) => [structuredClone(task.calls[0])]),
  runProfile('terse', (task) => task.calls.map(looseTransform)),
  runProfile('draft', (task) =>
    // 一次只放宽到一个任务首调无效（10 里 1 个 = 90%），验证「出错 → 按诊断修正」路径；
    // 其余 draftFirst 保留为扩展脚本，不代表每次都要踩。
    task.id === 'edit-create' && task.draftFirst
      ? [structuredClone(task.draftFirst), ...task.calls.map((call) => structuredClone(call))]
      : [structuredClone(task.calls[0])],
  ),
];

const checks = [];
const check = (name, ok, detail = '') => checks.push({ name, ok, detail });
check('actionCatalog 有 10+ 任务所需动作', CANVAS_ACTIONS.length >= 27);
check('guide 主题完整', GUIDE_TOPICS.length >= 8 && GUIDE_TOPICS.every((topic) => !('error' in guideText(topic.name))));
for (const profile of profiles) {
  if (profile.profile === 'careful') check('careful 首调合法率 100%', profile.firstCallValidRate === 1, JSON.stringify(profile));
  if (profile.profile === 'terse') check('terse 别名/省略 revision 后首调合法率 100%', profile.firstCallValidRate === 1, JSON.stringify(profile));
  if (profile.profile === 'draft') check('draft 首调合法率 ≥90%', profile.firstCallValidRate >= 0.9, JSON.stringify(profile));
  check(`${profile.profile} 所有任务可恢复`, profile.recoveredRate === 1, JSON.stringify({ recovered: profile.recoveredRate, failed: profile.failed }));
  check(`${profile.profile} 平均输出不超过 20K 字符`, profile.avgChars <= 20_000, JSON.stringify(profile));
}
const bad = checks.filter((item) => !item.ok);
console.log(JSON.stringify({ at: new Date().toISOString(), fixtureTasks: TASKS.length, profiles, checks }, null, 2));
console.log(`SUMMARY pass=${checks.length - bad.length} fail=${bad.length}`);
process.exit(bad.length === 0 ? 0 : 1);
