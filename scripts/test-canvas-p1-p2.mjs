/**
 * P1/P2 回归（2026-12-16）。
 *
 * 覆盖：
 *   - skill references 清单 + skillLoad{file}（工具与 HTTP 同源、越界/超大拒绝）；
 *   - canvas-shots/v1 → recipe（规范标题/类型、locks→connect、缺失锚点创建、warnings）；
 *   - 生成估算账本/软预算（幂等、单价估算、unknownItems、overBudget）；
 *   - 无工具调用提醒 + 简单「加 N 张图」确定性 fallback（真画布入库、每会话一次）；
 *   - spend action / REST 软预算读回；
 *   - 会话上下文 usage 路由（宿主服务缺省时 available:false）。
 *
 * 用法：node scripts/test-canvas-p1-p2.mjs   （需要先 build）
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mountCanvasApp, createCanvasDom, seedResume, settle, startHost } from './lib/canvas-harness.mjs';
import {
  buildShotListRecipe,
  parseSimpleAddImages,
  previousTurnInfo,
  shouldRemindCanvasTool,
  createSpendLedger,
  isCanvasIntentText,
} from './lib/plugin-exports.mjs';

const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};

// ================================================================ A. 纯函数：canvas-shots/v1
{
  const nodes = [
    { id: 'existing-character', type: 'Image', title: '锚点·角色01 林溯', x: 0, y: 0 },
  ];
  const result = buildShotListRecipe(
    {
      schema: 'canvas-shots/v1',
      style: '冷灰蓝',
      locks: [
        { label: '锚点·角色01 林溯', kind: 'character', prompt: '林溯定妆' },
        { label: '锚点·场景02 破庙', kind: 'scene', prompt: '破庙定版' },
      ],
      shots: [
        {
          no: 1,
          title: '镜头 01 河堤',
          type: 'image',
          prompt: '雨夜河堤',
          locks: ['锚点·角色01 林溯', '锚点·场景02 破庙', '不存在'],
        },
        {
          title: '镜头 01 重复标题',
          type: 'video',
          prompt: '天台',
          locks: ['锚点·角色01 林溯'],
        },
      ],
    },
    nodes,
  );
  check('canvas-shots/v1 可解析', !('error' in result), 'error' in result ? result.error : '');
  if (!('error' in result)) {
    const kinds = result.operations.map((op) => op.kind);
    check(
      '已有锁不重建、缺失锁默认创建、shots[].locks 生成 connect',
      result.locks?.some((lock) => lock.label === '锚点·角色01 林溯' && lock.created === false) &&
        result.locks?.some((lock) => lock.label === '锚点·场景02 破庙' && lock.created === true) &&
        kinds.includes('connect') &&
        (result.locksPlaced?.length ?? 0) === 1,
      JSON.stringify({ locks: result.locks, ops: result.operations.length }),
    );
    check(
      'image/video 规范为 Image/Video；重复镜头号显式警告并顺延',
      result.placed[0]?.type === 'Image' &&
        result.placed[1]?.type === 'Video' &&
        result.placed[1]?.title === '镜头 02 重复标题' &&
        result.warnings.some((warning) => warning.includes('镜头号 1 重复')),
      JSON.stringify(result.placed),
    );
    check(
      '不存在的锁只 warn 不接错线',
      result.warnings.some((warning) => warning.includes('不存在')) &&
        result.operations.filter((op) => op.kind === 'connect').every((op) => op.targetId === 'shot1' || op.targetId === 'shot2'),
      JSON.stringify(result.warnings),
    );
    check(
      'style 原样回传',
      result.style === '冷灰蓝',
    );
    check(
      'createLocks:false 时不创建缺失锁',
      (() => {
        const noCreate = buildShotListRecipe(
          {
            schema: 'canvas-shots/v1',
            locks: [{ label: '锚点·角色02 无', kind: 'character', prompt: 'x' }],
            shots: [{ no: 1, type: 'image', prompt: 'p', locks: ['锚点·角色02 无'] }],
            createLocks: false,
          },
          nodes,
        );
        return (
          !('error' in noCreate) &&
          !noCreate.operations.some(
            (op) => op.kind === 'create' && op.title === '锚点·角色02 无',
          ) &&
          noCreate.warnings.some((warning) => warning.includes('createLocks:false'))
        );
      })(),
    );
  }
  check('未知 schema 明确拒绝', 'error' in buildShotListRecipe({ schema: 'canvas-shots/v99', shots: [] }, []));
}

// ================================================================ B. 纯函数：估算账本
{
  const dir = mkdtempSync(join(tmpdir(), 'dsh-spend-'));
  const ledger = createSpendLedger({
    filePath: join(dir, 'canvas-spend.json'),
    dataDir: dir,
    readPriceChannels: () => [
      {
        id: 'ch',
        label: '测',
        models: [{ id: 'zhenzhen-image-g-v2.6-lowprice', kind: 'image' }],
      },
    ],
  });
  const basePlan = {
    id: 'plan-a',
    projectId: 'proj',
    sessionId: 'sess',
    expiresAt: Date.now() + 60_000,
    state: 'pending',
    revision: 1,
    items: [
      {
        nodeId: 'n1',
        title: '镜头 A',
        model: '测 · zhenzhen-image-g-v2.6-lowprice',
        parameters: '分辨率：1K\n生成数量：3',
        count: 3,
        references: [],
        state: 'pending',
      },
      {
        nodeId: 'n2',
        title: '未知模型',
        model: '不知道的模型',
        parameters: '分辨率：1K',
        count: 1,
        references: [],
        state: 'pending',
      },
    ],
  };
  const entry = ledger.recordPlan(basePlan);
  check(
    '已知图像 profile 按档位/数量估算，未知模型 null 且计 unknownItems',
    entry && entry.items[0].estimatedCny === 0.132 && entry.items[1].estimatedCny === null && entry.unknownItems === 1,
    JSON.stringify(entry),
  );
  ledger.setBudget('proj', 0.1);
  const over = ledger.summarize('proj');
  check('软预算超限只告警、不拦截', over.overBudget === true && over.warnings.some((w) => w.includes('软预算')), JSON.stringify(over.warnings));
  ledger.recordPlan(basePlan);
  check('同 planId 重复记账幂等', ledger.summarize('proj').planCount === 1);
  ledger.recordPlan({
    ...basePlan,
    state: 'finished',
    items: basePlan.items.map((item) => ({ ...item, state: item.nodeId === 'n1' ? 'success' : 'failed' })),
  });
  const done = ledger.summarize('proj');
  check(
    '批次结束后 success 计入 spent、failed 计入 failed',
    done.spentCny === 0.132 && done.pendingCny === 0 && done.failedCny === 0,
    JSON.stringify({ spent: done.spentCny, pending: done.pendingCny, failed: done.failedCny }),
  );
  rmSync(dir, { recursive: true, force: true });
}

// ================================================================ C. 纯函数：提醒/fallback 识别
{
  const history = [
    { role: 'user', content: [{ type: 'text', text: '帮我生成一张图' }] },
    { role: 'assistant', content: [{ type: 'text', text: '好的，我来看看' }] },
  ];
  const called = [
    { role: 'user', content: [{ type: 'text', text: '帮我生成一张图' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool-call', id: 't1', name: 'canvas_control', arguments: '{"action":"read"}' }],
    },
  ];
  check(
    '上一轮没调 canvas_control 且本轮像画布任务 → 提醒',
    isCanvasIntentText('帮我加3张图') &&
      shouldRemindCanvasTool({ history, userText: '帮我加3张图', alreadyReminded: false }) &&
      previousTurnInfo(history).hasPreviousTurn &&
      !previousTurnInfo(history).canvasToolCalled,
  );
  check(
    '上一轮调过 canvas_control / 已提醒过 / 纯问答 → 不提醒',
    previousTurnInfo(called).canvasToolCalled &&
      !shouldRemindCanvasTool({ history: called, userText: '帮我加3张图', alreadyReminded: false }) &&
      !shouldRemindCanvasTool({ history, userText: '帮我加3张图', alreadyReminded: true }) &&
      !shouldRemindCanvasTool({ history, userText: '今天天气怎么样', alreadyReminded: false }),
  );
  check(
    '简单加 N 张图识别（中文数字/上限/描述）',
    JSON.stringify(parseSimpleAddImages('帮我加三张图，雨夜街口')) === JSON.stringify({ count: 3, prompt: '雨夜街口' }) &&
      parseSimpleAddImages('加 20 张图') === null &&
      parseSimpleAddImages('帮我加 2 张图')?.count === 2,
    JSON.stringify(parseSimpleAddImages('帮我加三张图，雨夜街口')),
  );
}

// ================================================================ D. Host 集成：skills references
{
  const host = await startHost();
  const skillDir = join(host.fakeHome, 'skills', 'canvas-film-pipeline');
  const refDir = join(skillDir, 'references');
  mkdirSync(refDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: canvas-film-pipeline\ndescription: 测试技能\n---\n\n# body\n',
    'utf8',
  );
  writeFileSync(join(refDir, 'contract-canvas.md'), 'CONTRACT_CONTENT_OK', 'utf8');
  writeFileSync(join(refDir, 'huge.md'), 'x'.repeat(90_000), 'utf8');
  const tool = host.tool('canvas_control');
  const run = (args) => tool.execute(args, { agent: { session: { id: 'sess-skills', cwd: host.fakeHome } } });

  const listed = await run({ action: 'skills', name: 'canvas-film-pipeline' });
  const skill = listed.skills?.[0];
  check(
    'skills 返回 references 清单（path+bytes）',
    listed.ok === true &&
      skill?.name === 'canvas-film-pipeline' &&
      skill.references?.some((ref) => ref.path === 'references/contract-canvas.md' && ref.bytes === 'CONTRACT_CONTENT_OK'.length),
    JSON.stringify(skill?.references),
  );
  const loaded = await run({
    action: 'skillLoad',
    name: 'canvas-film-pipeline',
    file: 'references/contract-canvas.md',
  });
  check(
    'skillLoad{file} 读 references 单文件',
    loaded.ok === true && loaded.skill?.file === 'references/contract-canvas.md' && loaded.skill?.content === 'CONTRACT_CONTENT_OK',
    JSON.stringify(loaded).slice(0, 260),
  );
  const traversal = await run({ action: 'skillLoad', name: 'canvas-film-pipeline', file: '../SKILL.md' });
  const absolute = await run({ action: 'skillLoad', name: 'canvas-film-pipeline', file: 'C:/Windows/win.ini' });
  const missing = await run({ action: 'skillLoad', name: 'canvas-film-pipeline', file: 'references/nope.md' });
  const huge = await run({ action: 'skillLoad', name: 'canvas-film-pipeline', file: 'references/huge.md' });
  check(
    'skillLoad file 拒绝 ../ 与绝对路径',
    traversal.ok === false && traversal.code === 'SKILL_FILE_INVALID' &&
      absolute.ok === false && absolute.code === 'SKILL_FILE_INVALID',
    JSON.stringify({ traversal: traversal.code, absolute: absolute.code }),
  );
  check('不存在的参考文件 → NOT_FOUND', missing.ok === false && missing.code === 'NOT_FOUND', missing.code);
  check('超 80K → SKILL_FILE_TOO_LARGE', huge.ok === false && huge.code === 'SKILL_FILE_TOO_LARGE' && huge.limit === 80_000, JSON.stringify(huge).slice(0, 200));

  const http = await host.dispatch(
    'GET',
    '/api/aifisher/skills/canvas-film-pipeline?file=references/contract-canvas.md',
  );
  check(
    'HTTP 技能文件路由与工具同源',
    http.status === 200 && JSON.parse(http.body).skill?.content === 'CONTRACT_CONTENT_OK',
    http.status + ' ' + http.body.slice(0, 160),
  );
  const httpBad = await host.dispatch(
    'GET',
    '/api/aifisher/skills/canvas-film-pipeline?file=..%2FSKILL.md',
  );
  check('HTTP 也拒绝 ../ 路径', httpBad.status === 400 && JSON.parse(httpBad.body).code === 'SKILL_FILE_INVALID', String(httpBad.status));
  rmSync(host.fakeHome, { recursive: true, force: true });
}

// ================================================================ E. Host 真画布：fallback / spend 读回
{
  const host = await startHost();
  const projectId = 'p1p2-proj';
  const dataDir = join(host.fakeHome, 'storages', 'dsh-aifisher-canvas');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'cloud-channels.json'),
    JSON.stringify({
      version: 1,
      channels: [
        {
          id: 'p1-channel',
          label: 'P1通道',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'sk-test-only',
          paths: {},
          timeoutMs: 30_000,
          models: [{ id: 'zhenzhen-image-g-v2.6-lowprice', kind: 'image' }],
        },
      ],
    }),
    'utf8',
  );
  await host.hostApi('POST', '/workflows', {
    id: projectId,
    revision: 0,
    title: 'P1P2 验证',
    nodes: [],
    groups: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  const { window } = await createCanvasDom({ dispatch: host.dispatch });
  seedResume(window, projectId);
  const { handle } = await mountCanvasApp(window);
  await settle(1500);
  const tool = host.tool('canvas_control');
  const sessionId = 'sess-p1p2';
  const run = (args) => tool.execute(args, { agent: { session: { id: sessionId } } });
  await host.hostApi('PUT', '/dock/presence', { sessionId, projectId });

  const user = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  const history = [
    user('u0', '帮我加图'),
    { id: 'a0', role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: '好的' }] },
  ];
  const session = { header: { id: sessionId }, deriveMessages: () => history };
  const decision = await host.emit(
    'agent/pre-step',
    { agent: { session } },
    async () => ({ kind: 'enter', messages: [user('u1', '帮我加 2 张图，雨夜街口')] }),
  );
  const notice = (decision?.messages ?? []).find((message) =>
    String(message?.content?.[0]?.text ?? '').includes('画布兜底'),
  );
  check(
    '简单「加 2 张图」在模型漏调工具时由 host 确定性建节点',
    Boolean(notice) && String(notice.content[0].text).includes('2 个 Image 节点'),
    String(notice?.content?.[0]?.text ?? '').slice(0, 160),
  );
  const read = await run({ action: 'read' });
  const nodes = Array.isArray(read.result?.nodes) ? read.result.nodes : [];
  check(
    'fallback 真的落了 2 个 Image 节点（带描述、不生成）',
    nodes.length === 2 &&
      nodes.every((node) => node.type === 'Image' && node.prompt === '雨夜街口') &&
      nodes.map((node) => node.title).sort().join(',') === '图片 01,图片 02',
    JSON.stringify(nodes.map((node) => [node.title, node.type, node.prompt])),
  );
  const prepared = await run({ action: 'prepareGeneration', nodeIds: [nodes[0]?.id] });
  check(
    'prepareGeneration 批前预估按本地价目表回带（已知图像 profile）',
    prepared.ok === true &&
      prepared.spend?.batchEstimatedCny === 0.044 &&
      prepared.spend?.unknownItems === 0 &&
      prepared.result?.generationState === 'awaiting-approval',
    JSON.stringify(prepared.spend ?? null),
  );
  const second = await host.emit(
    'agent/pre-step',
    { agent: { session } },
    async () => ({ kind: 'enter', messages: [user('u2', '帮我加 2 张图')] }),
  );
  check(
    '同一会话 fallback 只触发一次',
    !(second?.messages ?? []).some((message) => String(message?.content?.[0]?.text ?? '').includes('画布兜底')),
    JSON.stringify((second?.messages ?? []).map((message) => message?.source?.kind)),
  );

  // 非「加 N 张图」的画布任务走普通提醒（不擅自改画布）。
  const remindSessionId = 'sess-p1p2-remind';
  await host.hostApi('PUT', '/dock/presence', { sessionId: remindSessionId, projectId });
  const remindHistory = [
    user('r0', '把剧本铺成分镜'),
    { id: 'ra0', role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: '好的' }] },
  ];
  const remindSession = { header: { id: remindSessionId }, deriveMessages: () => remindHistory };
  const remindDecision = await host.emit(
    'agent/pre-step',
    { agent: { session: remindSession } },
    async () => ({ kind: 'enter', messages: [user('r1', '把剧本铺成分镜并出图')] }),
  );
  const reminder = (remindDecision?.messages ?? []).find((message) =>
    String(message?.content?.[0]?.text ?? '').includes('画布提醒'),
  );
  check(
    '上一轮漏调 canvas_control 的普通画布任务插入短提醒',
    Boolean(reminder) &&
      String(reminder.content[0].text).includes('canvas_control') &&
      reminder?.source?.kind === 'plugin:dsh-aifisher-canvas',
    String(reminder?.content?.[0]?.text ?? '').slice(0, 160),
  );

  const spend = await run({ action: 'spend', spend: { op: 'set-budget', budgetCny: 5 } });
  check(
    'spend action 设软预算并回读本项目账本',
    spend.ok === true && spend.result?.budgetCny === 5 && spend.result?.summary?.projectId === projectId,
    JSON.stringify(spend).slice(0, 240),
  );
  const rest = await host.hostApi('GET', `/spend?projectId=${projectId}`);
  check(
    'GET /spend 回项目估算摘要',
    rest.status === 200 &&
      rest.json().ok === true &&
      rest.json().budgetCny === 5 &&
      rest.json().pendingCny === 0.044,
    rest.text.slice(0, 180),
  );
  try {
    handle.dispose();
  } catch {
    /* ignore */
  }
  rmSync(host.fakeHome, { recursive: true, force: true });
}

// ================================================================ F. Host 集成：usage 路由
{
  const host = await startHost();
  const missing = await host.hostApi('GET', '/session/usage?sessionId=nope');
  check(
    '宿主机没有 agents/tokenMeter 时 usage 如实回 available:false',
    missing.status === 200 && missing.json().available === false,
    missing.text.slice(0, 180),
  );

  const hostWithUsage = await startHost({
    agents: {
      get: (id) => (id === 'sess-usage' ? { session: { id: 'sess-usage' } } : undefined),
    },
    tokenMeter: {
      contextPressure: () => ({ pressureTokens: 20_000, contextWindow: 100_000 }),
      measure: () => ({ totalTokens: 21_000 }),
    },
  });
  const usage = await hostWithUsage.hostApi('GET', '/session/usage?sessionId=sess-usage');
  check(
    '宿主机提供 agents/tokenMeter 时 usage 回上下文压力',
    usage.status === 200 &&
      usage.json().available === true &&
      usage.json().pressureTokens === 20_000 &&
      usage.json().contextWindow === 100_000 &&
      usage.json().ratio === 0.2,
    usage.text.slice(0, 200),
  );
  rmSync(host.fakeHome, { recursive: true, force: true });
  rmSync(hostWithUsage.fakeHome, { recursive: true, force: true });
}

const pass = lines.filter((line) => line.startsWith('PASS')).length;
lines.push('');
lines.push(`SUMMARY pass=${pass} fail=${failures}`);
console.log(lines.join('\n'));
process.exit(failures === 0 ? 0 : 1);
