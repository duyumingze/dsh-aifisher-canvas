/**
 * 跨模型可用性与成本治理 P0 回归（2026-12-15）。
 *
 * 覆盖四块：
 *   A. 输出裁剪：edit touched-only 回执、read 分页/字段白名单、digest 60 节点、
 *      review 20 条、生成事件 ≤500 字；
 *   B. 参数/错误：actionCatalog、edit 结构诊断、collectTouchedIds、prepare 预检；
 *   C. 画布在场：dock presence 路由、统一判定、canvas:mode 系统段、记忆分拆/压缩后重注；
 *   D. 画布 preset 的基础纯函数：actionCatalog/guide/视觉缓存/声明插件/工具裁剪。
 *
 * 用法：node scripts/test-canvas-p0.mjs   （需要先 build）
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mountCanvasApp, createCanvasDom, seedResume, settle, startHost } from './lib/canvas-harness.mjs';
import {
  CANVAS_MODE_SECTION,
  CANVAS_MODE_ORDER,
  CANVAS_ACTIONS,
  GUIDE_TOPICS,
  READ_NODE_LIMIT,
  DIGEST_NODE_LIMIT,
  GENERATION_EVENT_MAX_CHARS,
  actionNames,
  actionSpec,
  guideText,
  guideTopics,
  buildCanvasModeText,
  createVisionCache,
  createCanvasSessions,
  validateEditOperations,
  collectTouchedIds,
  summarizeCanvasRead,
  summarizeEditSnapshot,
  trimReviewReport,
  formatGenerationBatch,
  normalizeModelType,
} from './lib/plugin-exports.mjs';
import { apply as applyPresetGuard, PRESET_DENIED_TOOLS } from '../lib/host/preset/index.js';
import {
  apply as applyPresetDeclaration,
  CANVAS_PRESET_DEFINITION,
  CANVAS_PRESET_ID,
} from '../lib/host/preset/declaration.js';

const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};

// ================================================================ A. 纯函数：输出裁剪
{
  const nodes = Array.from({ length: 35 }, (_, index) => ({
    id: `n${index}`,
    type: index % 3 === 0 ? 'Text' : 'Image',
    title: `节点 ${index}`,
    x: index * 10,
    y: 0,
    parentIds: [],
    status: 'idle',
    prompt: '雨'.repeat(300),
    textContent: '风'.repeat(500),
    parameters: '{"huge":"'.concat('x'.repeat(5000), '"}'),
    lastFrame: 'data:image/png;base64,'.concat('A'.repeat(4000)),
    compositorGraph: { nodes: Array.from({ length: 20 }, (_, i) => ({ id: `layer-${i}` })) },
    textRichContent: { type: 'doc', content: ['rich'] },
    imageModel: '模型 A',
  }));
  const summary = summarizeCanvasRead({ ok: true, revision: 'rev-1', nodes }, { maxTextChars: 240 });
  check(
    'read 默认只回 30 个节点（共 35）并带 nextOffset/truncated',
    summary.nodes.length === READ_NODE_LIMIT &&
      summary.nodes.length === 30 &&
      summary.nextOffset === 30 &&
      summary.truncated === true &&
      summary.readSummary.total === 35,
    JSON.stringify(summary.readSummary),
  );
  check(
    'read 默认丢重字段（lastFrame/compositorGraph/textRichContent/parameters）',
    summary.nodes.every(
      (node) =>
        !('lastFrame' in node) &&
        !('compositorGraph' in node) &&
        !('textRichContent' in node) &&
        !('parameters' in node),
    ),
  );
  check(
    'read 默认保留文本截断与 *Model 字段',
    summary.nodes[0].prompt.length === 241 &&
      summary.nodes[0].textContent.length === 241 &&
      summary.nodes[0].textTruncated === true &&
      summary.nodes[0].imageModel === '模型 A',
    JSON.stringify({ prompt: summary.nodes[0].prompt.length, model: summary.nodes[0].imageModel }),
  );
  check(
    'read 分页提示告诉模型下一步 offset 与 detail:"full"',
    summary.readSummary.hint.includes('offset:30') && summary.readSummary.hint.includes('detail:"full"'),
    summary.readSummary.hint,
  );
  const page2 = summarizeCanvasRead({ ok: true, revision: 'rev-1', nodes }, { maxTextChars: 240, offset: 30, limit: 30 });
  check(
    'read offset:30 只回剩余 5 个节点且没有下一跳',
    page2.nodes.length === 5 && page2.nextOffset === undefined && page2.readSummary.returned === 5,
    JSON.stringify(page2.readSummary),
  );
  check(
    '最后一页的 readSummary.hint 不再让模型重复读同一 offset',
    page2.readSummary.hint.includes('最后一页') && !page2.readSummary.hint.includes('offset:30'),
    page2.readSummary.hint,
  );
  const full = summarizeCanvasRead({ ok: true, revision: 'rev-1', nodes }, { full: true });
  check(
    'read detail:"full" 原样返回 35 个节点（含重字段）',
    full.nodes.length === 35 && full.nodes[0].parameters.startsWith('{"huge"') && full.nodes[0].lastFrame.startsWith('data:'),
  );

  const many = Array.from({ length: 65 }, (_, index) => ({
    id: `d${index}`,
    type: 'Image',
    title: `镜头 ${index}`,
    x: 0,
    y: 0,
    parentIds: [],
    status: 'idle',
    prompt: 'p',
    textContent: '',
  }));
  const digest = summarizeCanvasRead({ ok: true, revision: 'rev-2', nodes: many }, { digest: true });
  check(
    'digest 节点上限 60（65 个时截断）',
    digest.digest.nodes.length === DIGEST_NODE_LIMIT &&
      digest.digest.nodes.length === 60 &&
      digest.digest.truncated === true &&
      digest.digest.counts.nodes === 65,
    JSON.stringify({ nodes: digest.digest.nodes.length, truncated: digest.digest.truncated }),
  );

  const editSnapshot = summarizeEditSnapshot(
    { ok: true, revision: 'rev-3', nodes, groups: [] },
    ['n1', 'n3', 'gone'],
  );
  check(
    'edit 回执只投影 touched 节点（并标 removed / untouchedNodes）',
    editSnapshot.nodes.length === 2 &&
      editSnapshot.nodes.map((node) => node.id).join(',') === 'n1,n3' &&
      editSnapshot.untouchedNodes === 33 &&
      Array.isArray(editSnapshot.removed) &&
      editSnapshot.removed.includes('gone'),
    JSON.stringify({ ids: editSnapshot.nodes.map((node) => node.id), untouched: editSnapshot.untouchedNodes }),
  );
  check(
    'edit 回执节点不带 parameters 且正文截到 160',
    editSnapshot.nodes.every((node) => !('parameters' in node)) &&
      editSnapshot.nodes.every((node) => node.prompt.length <= 161),
    JSON.stringify(editSnapshot.nodes.map((node) => node.prompt.length)),
  );

  const report = { summary: { nodes: 25 }, nodes: Array.from({ length: 25 }, (_, i) => ({ nodeId: `r${i}` })) };
  const trimmed = trimReviewReport(report);
  check(
    'review 问题最多回 20 条，nodesTotal 保留全量',
    trimmed.nodes.length === 20 && trimmed.nodesTotal === 25 && trimmed.nodesTruncated === true,
    JSON.stringify({ len: trimmed.nodes.length, total: trimmed.nodesTotal }),
  );
}

// ================================================================ B. 纯函数：edit 诊断 / touched / 预检辅助
{
  const missingKind = validateEditOperations([{ ref: 'a', type: 'Image' }]);
  check(
    'edit 缺 kind → operationIndex/field/expected/example/hint',
    !missingKind.ok &&
      missingKind.issue.operationIndex === 0 &&
      missingKind.issue.field === 'kind' &&
      String(missingKind.issue.expected).includes('create') &&
      typeof missingKind.issue.example === 'string' &&
      typeof missingKind.issue.hint === 'string',
    JSON.stringify(missingKind).slice(0, 240),
  );
  const extra = validateEditOperations([{ kind: 'create', ref: 'a', type: 'Image', locks: ['x'] }]);
  check(
    'edit 多带字段 → 点名字段并提示用 configure',
    !extra.ok && extra.issue.operationIndex === 0 && extra.issue.field === 'locks' && extra.issue.hint.includes('configure'),
    JSON.stringify(extra).slice(0, 240),
  );
  const duplicate = validateEditOperations([
    { kind: 'create', ref: 'same', type: 'Image' },
    { kind: 'create', ref: 'same', type: 'Video' },
  ]);
  check(
    '同一次 edit ref 重复 → operationIndex=1 field=ref',
    !duplicate.ok && duplicate.issue.operationIndex === 1 && duplicate.issue.field === 'ref',
    JSON.stringify(duplicate).slice(0, 200),
  );
  const nested = validateEditOperations([
    { kind: 'configure', nodeId: 'n1', model: 'm', parameters: { bad: { nested: true } } },
  ]);
  check(
    'configure 嵌套参数对象 → field=parameters.bad',
    !nested.ok && nested.issue.field === 'parameters.bad',
    JSON.stringify(nested).slice(0, 200),
  );
  const valid = validateEditOperations([
    { kind: 'create', ref: 'n1', type: 'Image', title: '镜头 1' },
    { kind: 'configure', nodeId: 'n1', model: '模型 A', parameters: { aspectRatio: '16:9', generateCount: 1 } },
    { kind: 'connect', sourceId: 'n1', targetId: 'anchor' },
  ]);
  check('合法 operations 通过结构校验', valid.ok === true && valid.operations.length === 3);

  const touched = collectTouchedIds(
    [
      { kind: 'create', ref: 'a', type: 'Image' },
      { kind: 'configure', nodeId: 'a', model: 'm', parameters: {} },
      { kind: 'connect', sourceId: 'a', targetId: 'b' },
      { kind: 'update', nodeId: 'c', patch: { title: 'x' } },
      { kind: 'ungroup', groupId: 'g' },
    ],
    [{ ref: 'a', id: 'A' }],
    { groups: [{ id: 'g', label: '组', nodeIds: ['x', 'y'] }] },
  );
  check(
    'collectTouchedIds 覆盖 create/configure/connect/update/ungroup',
    ['A', 'b', 'c', 'g', 'x', 'y'].every((id) => touched.includes(id)) && touched.length === 6,
    JSON.stringify(touched),
  );
  check(
    'normalizeModelType 接受大小写与小写别名，非法返回 null',
    normalizeModelType('image') === 'Image' &&
      normalizeModelType('VIDEO') === 'Video' &&
      normalizeModelType('Audio') === 'Audio' &&
      normalizeModelType('text') === 'Text' &&
      normalizeModelType('gif') === null,
  );
}

// ================================================================ C. 纯函数：guide / 事件 / 系统段 / 视觉 / presence
{
  check('actionCatalog 含 28 个动作且 guide 在列', CANVAS_ACTIONS.length === 28 && actionNames().includes('guide'), String(CANVAS_ACTIONS.length));
  check('每个 action 都指向一个存在的 guide topic', CANVAS_ACTIONS.every((entry) => GUIDE_TOPICS.some((topic) => topic.name === entry.guide)));
  check('actionSpec("edit") 有必填与示例', actionSpec('edit')?.required.includes('operations') && String(actionSpec('edit')?.example).includes('operations'));
  check(
    'guideTopics 8 个主题，guideText 8 篇均非空且 ≤2400 字符',
    guideTopics().length === 8 &&
      guideTopics().every((topic) => {
        const guide = guideText(topic.name);
        return !('error' in guide) && guide.text.length > 300 && guide.text.length <= 2400;
      }),
    JSON.stringify(guideTopics().map((topic) => [topic.name, guideText(topic.name).text.length])),
  );
  const unknownGuide = guideText('nope');
  check('未知 guide topic 返回可读错误（列出可用主题）', 'error' in unknownGuide && unknownGuide.error.includes('overview'));

  const events = Array.from({ length: 25 }, (_, index) => ({
    seq: index,
    at: Date.now(),
    type: 'done',
    nodeId: `node-${index}-long-identifier`,
    kind: 'image',
    title: `镜头 ${index}`,
    status: 'failed',
    resultCount: 0,
    code: 'CLOUD_NOT_CONFIGURED',
  }));
  const text = formatGenerationBatch({ batchId: 'b', sessionId: 's', events, unfinished: [] });
  check(
    '生成事件正文 ≤500 字符、保留审批红线并可截短节点列表',
    text.length <= GENERATION_EVENT_MAX_CHARS &&
      text.includes('确认本批生成与费用') &&
      text.includes('【画布生成事件') &&
      /另有 \d+ 个节点/.test(text) &&
      text.includes('node-0'),
    JSON.stringify({ len: text.length, tail: text.slice(-80) }),
  );

  const modeUnsupported = buildCanvasModeText({ projectId: 'p1', vision: 'unsupported' });
  const modeSupported = buildCanvasModeText({ projectId: 'p1', vision: 'supported' });
  const modeUnknown = buildCanvasModeText({ projectId: 'p1' });
  check(
    'canvas:mode 文本带项目 id 且三种视觉分支措辞不同',
    modeUnsupported.includes('p1') &&
      modeUnsupported.includes('不要调用 read_image') &&
      modeSupported.includes('可用 read_image') &&
      modeUnknown.includes('MODEL_DOES_NOT_SUPPORT_IMAGES'),
  );
  check(
    'canvas:mode 常量名/顺序符合约定',
    CANVAS_MODE_SECTION === 'canvas:mode' && CANVAS_MODE_ORDER === 5000,
  );

  const agent = { session: { requestHeader: () => ({ config: { provider: 'p', model: 'm1' } }) } };
  const vision = createVisionCache({
    getLlm: () => ({
      resolveModelInfo: async (_provider, model) => ({
        inputModalities: model === 'm1' ? ['text', 'image'] : ['text'],
      }),
    }),
  });
  const supported = await vision.resolveForSession('s1', agent);
  check('视觉缓存：声明 image 的模型 → supported', supported === 'supported' && vision.visionFor('s1', agent) === 'supported');
  const unsupportedAgent = { session: { requestHeader: () => ({ config: { provider: 'p', model: 'm2' } }) } };
  const unsupported = await vision.resolveForSession('s2', unsupportedAgent);
  check('视觉缓存：未声明 image → unsupported', unsupported === 'unsupported' && vision.visionFor('s2', unsupportedAgent) === 'unsupported');

  const dir = mkdtempSync(join(tmpdir(), 'dsh-p0-sessions-'));
  let now = 1_000_000;
  const sessions = createCanvasSessions({
    filePath: join(dir, 'sessions.json'),
    ttlMs: 60_000,
    now: () => now,
  });
  const put = sessions.touch('sess-1', 'proj-1');
  check(
    'presence touch 后可判定且项目 id 一致',
    put?.projectId === 'proj-1' && sessions.has('sess-1') && sessions.projectFor('sess-1') === 'proj-1',
    JSON.stringify(put),
  );
  now += 60_001;
  check('presence 超过 TTL 后失效', sessions.has('sess-1') === false && sessions.projectFor('sess-1') === '');
  sessions.touch('sess-2', 'proj-2');
  check('presence remove 立即生效', sessions.remove('sess-2') === true && sessions.has('sess-2') === false);
  rmSync(dir, { recursive: true, force: true });

  const restrictions = [];
  applyPresetGuard({
    tools: { restrict: (filter) => restrictions.push(filter) },
    logger: { warn: () => {} },
  });
  check(
    'preset guard 只隐藏子代理/计划/插件管理，不再拦截本地与联网工具',
    restrictions.length === 1 &&
      !restrictions[0].deny.includes('pwsh') &&
      !restrictions[0].deny.includes('read') &&
      !restrictions[0].deny.includes('skill') &&
      !restrictions[0].deny.includes('web_search') &&
      !restrictions[0].deny.includes('web_fetch') &&
      !restrictions[0].deny.includes('canvas_control') &&
      !restrictions[0].deny.includes('read_image') &&
      !restrictions[0].deny.includes('ask_user_question') &&
      !restrictions[0].deny.includes('todo_write') &&
      PRESET_DENIED_TOOLS.includes('plugin_manager') &&
      PRESET_DENIED_TOOLS.includes('subagent'),
    JSON.stringify(restrictions[0]?.deny?.slice(0, 5)),
  );

  const registered = [];
  const disposePreset = async () => {};
  const returned = await applyPresetDeclaration({
    agentPresets: {
      register: async (definition) => {
        registered.push(definition);
        return disposePreset;
      },
    },
    logger: { info: () => {}, warn: () => {} },
  });
  const pluginIds = (registered[0]?.plugins ?? []).map((plugin) => plugin.id);
  check(
    'preset 声明插件通过 agentPresets.register 注册画布助手（返回 disposer）',
    registered.length === 1 &&
      registered[0].id === CANVAS_PRESET_ID &&
      registered[0].name === '画布助手' &&
      returned === disposePreset,
    JSON.stringify({ id: registered[0]?.id, name: registered[0]?.name }),
  );
  check(
    '画布 preset 保留本地与联网工具面：文件读写/搜索/pwsh/skill/后台任务/web、persona 非 complete、compaction 0.2/0.08',
    pluginIds.includes('persona') &&
      pluginIds.includes('tool-fs') &&
      pluginIds.includes('tool-fs-search') &&
      (pluginIds.includes('tool-pwsh') || pluginIds.includes('tool-bash')) &&
      pluginIds.includes('tool-jobs') &&
      pluginIds.includes('tool-skill') &&
      pluginIds.includes('skill-filesystem') &&
      pluginIds.includes('tool-web') &&
      pluginIds.includes('tool-ask-user') &&
      pluginIds.includes('tool-todo') &&
      pluginIds.includes('canvas-preset-tools') &&
      pluginIds.includes('compaction') &&
      !pluginIds.includes('tool-subagent') &&
      CANVAS_PRESET_DEFINITION.plugins.find((plugin) => plugin.id === 'tool-fs')?.config?.read === true &&
      CANVAS_PRESET_DEFINITION.plugins.find((plugin) => plugin.id === 'tool-fs')?.config?.write === true &&
      CANVAS_PRESET_DEFINITION.plugins.find((plugin) => plugin.id === 'tool-fs')?.config?.edit === true &&
      CANVAS_PRESET_DEFINITION.plugins.find((plugin) => plugin.id === 'persona')?.config?.complete === false &&
      CANVAS_PRESET_DEFINITION.plugins
        .find((plugin) => plugin.id === 'compaction')
        ?.config?.some(
          (plugin) => plugin.id === 'compaction-basic' && plugin.config?.thresholdRatio === 0.2,
        ),
    JSON.stringify(pluginIds),
  );

}

// ================================================================ D. Host 集成：presence / 系统段 / 记忆重注
{
  const sections = [];
  const systemPromptStub = {
    section(definition) {
      sections.push(definition);
      return () => {};
    },
  };
  const agentPresetsStub = {
    presetForSession: (session) =>
      session?.header?.agentPreset === 'aifisher-canvas' ? 'aifisher-canvas' : null,
  };
  const host = await startHost({ systemPrompt: systemPromptStub, agentPresets: agentPresetsStub });
  const section = sections.find((item) => item.name === CANVAS_MODE_SECTION);
  check('host 注册了 canvas:mode 系统段', Boolean(section) && section.order === CANVAS_MODE_ORDER && section.interpolate === false);
  check('非画布会话的系统段为空串（不注入）', section.text({ session: { header: { id: 'not-canvas' } } }) === '');

  const put = await host.hostApi('PUT', '/dock/presence', { sessionId: 'sess-dock-p0', projectId: 'p0-proj' });
  check('PUT /dock/presence 登记成功', put.status === 200 && put.json().ok === true && put.json().projectId === 'p0-proj');
  const dockText = section.text({ session: { header: { id: 'sess-dock-p0' } } });
  check(
    'dock 会话系统段含画布模式与项目 id',
    dockText.includes('画布模式') && dockText.includes('p0-proj') && dockText.includes('prepareGeneration'),
    dockText.slice(0, 180),
  );
  const presetText = section.text({ session: { header: { id: 'sess-preset-p0', agentPreset: 'aifisher-canvas' } } });
  check('preset 会话无需心跳也命中系统段', presetText.includes('画布模式'));

  const status = (await host.hostApi('GET', '/status')).json();
  check(' /status 报出 dockSessions 计数', status.dockSessions?.count >= 1, JSON.stringify(status.dockSessions));

  // 项目记忆：首次注入、真实历史去重、压缩后重注，且都在用户消息之后。
  await host.hostApi('PUT', '/dock/presence', { sessionId: 'sess-mem-p0', projectId: 'p0-mem' });
  await host.hostApi('POST', '/memory', {
    projectId: 'p0-mem',
    kind: 'style',
    text: '冷色调，低饱和，雨夜反光',
    key: 'look',
  });
  const preStep = (history, decisionMessages) => {
    const session = { header: { id: 'sess-mem-p0' }, deriveMessages: () => history };
    return host.emit(
      'agent/pre-step',
      { agent: { session } },
      async () => ({ kind: 'enter', messages: decisionMessages }),
    );
  };
  const user = (id, text) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  const first = await preStep([user('u0', '继续')], [user('u1', '继续')]);
  const firstMessages = first?.messages ?? [];
  const memoryNotice = firstMessages.find((message) => String(message?.content?.[0]?.text ?? '').includes('画布项目记忆'));
  check(
    'dock 会话下一回合注入项目记忆（插在用户消息之后）',
    Boolean(memoryNotice) && firstMessages[0]?.source?.kind === 'user' && firstMessages[1] === memoryNotice,
    JSON.stringify(firstMessages.map((message) => message?.source?.kind)),
  );
  const memoryText = String(memoryNotice?.content?.[0]?.text ?? '');
  const second = await preStep(
    [user('u0', '继续'), memoryNotice, user('u2', '再来')],
    [user('u2', '再来')],
  );
  check(
    '真实会话历史里已有同一段记忆 → 不重复注入',
    !(second?.messages ?? []).some((message) => String(message?.content?.[0]?.text ?? '').includes('画布项目记忆')),
    JSON.stringify((second?.messages ?? []).map((message) => message?.source?.kind)),
  );
  const third = await preStep([user('u3', '压缩后继续')], [user('u3', '压缩后继续')]);
  check(
    '历史被压缩（记忆通知消失）→ 同一段记忆重新注入',
    (third?.messages ?? []).some((message) => String(message?.content?.[0]?.text ?? '').includes('画布项目记忆')) &&
      memoryText.includes('冷色调'),
    JSON.stringify((third?.messages ?? []).map((message) => message?.source?.kind)),
  );

  const del = await host.hostApi('DELETE', '/dock/presence', { sessionId: 'sess-dock-p0' });
  check('DELETE /dock/presence 注销成功', del.status === 200 && del.json().removed === true);
  check('注销后系统段立即变空', section.text({ session: { header: { id: 'sess-dock-p0' } } }) === '');
  rmSync(host.fakeHome, { recursive: true, force: true });
}

// ================================================================ E. 真画布集成：edit 回执 / guide / 预检
{
  const host = await startHost();
  const projectId = 'p0-canvas';
  // 给画布一个已配置的图片通道（否则默认新建的 Image 节点没有可用模型，prepare 会 UNAVAILABLE）。
  const dataDir = join(host.fakeHome, 'storages', 'dsh-aifisher-canvas');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'cloud-channels.json'),
    JSON.stringify({
      version: 1,
      channels: [
        {
          id: 'p0-channel',
          label: 'P0 评测通道',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'sk-test-only',
          paths: {},
          timeoutMs: 30_000,
          models: [{ id: 'p0-image-model', kind: 'image', label: 'P0 图模型' }],
        },
      ],
    }),
    'utf8',
  );
  await host.hostApi('POST', '/workflows', {
    id: projectId,
    revision: 0,
    title: 'P0 集成验证',
    nodes: [],
    groups: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  const { window } = await createCanvasDom({ dispatch: host.dispatch });
  seedResume(window, projectId);
  const { handle } = await mountCanvasApp(window);
  await settle(1500);

  const tool = host.tool('canvas_control');
  const run = (args) => tool.execute(args, { agent: { session: { id: 'sess-p0-int' } } });

  const guide = await run({ action: 'guide', name: 'edit' });
  check('action:"guide" 按 topic 返回使用手册', guide.ok === true && guide.topic === 'edit' && String(guide.text).includes('11 种 operation'));
  const badGuide = await run({ action: 'guide', name: 'nope' });
  check('未知 guide topic → UNKNOWN_GUIDE（列可用主题）', badGuide.ok === false && badGuide.code === 'UNKNOWN_GUIDE' && Array.isArray(badGuide.topics));

  const badEdit = await run({
    action: 'edit',
    operations: [{ kind: 'create', ref: 'bad', type: 'Image', locks: ['should-not-be-here'] }],
  });
  check(
    'edit 预校验失败直接回 operationIndex/field/expected（不污染画布）',
    badEdit.ok === false && badEdit.code === 'INVALID' && badEdit.operationIndex === 0 && badEdit.field === 'locks' && typeof badEdit.example === 'string',
    JSON.stringify(badEdit).slice(0, 260),
  );

  const created = await run({
    action: 'edit',
    operations: [
      { kind: 'create', ref: 'a', type: 'Image', title: '镜头 A', prompt: '雨夜街口' },
      { kind: 'create', ref: 'b', type: 'Image', title: '镜头 B', prompt: '雾中天台' },
      { kind: 'create', ref: 'c', type: 'Image', title: '镜头 C', prompt: '雪后巷子' },
    ],
  });
  const ids = Object.fromEntries((created.result?.created ?? []).map((item) => [item.ref, item.id]));
  check(
    'create×3：edit 回执 snapshot 只含本次改动 3 个节点',
    created.ok === true && Object.keys(ids).length === 3 && created.result?.snapshot?.nodes?.length === 3,
    JSON.stringify(created.result?.snapshot?.nodes?.length),
  );
  const updated = await run({
    action: 'edit',
    operations: [{ kind: 'update', nodeId: ids.a, patch: { title: '镜头 A（改）' } }],
  });
  check(
    'update×1：snapshot 只含被改的 1 个节点，并给出 untouchedNodes',
    updated.ok === true &&
      updated.result?.snapshot?.nodes?.length === 1 &&
      updated.result.snapshot.nodes[0].id === ids.a &&
      updated.result.snapshot.untouchedNodes === 2,
    JSON.stringify({ nodes: updated.result?.snapshot?.nodes?.length, untouched: updated.result?.snapshot?.untouchedNodes }),
  );

  const modelsDefault = await run({ action: 'models' });
  check(
    'models 缺省 type → 回执带 note（按 Image 查询）',
    modelsDefault.ok === true && String(modelsDefault.note ?? '').includes('Image'),
    JSON.stringify({ note: modelsDefault.note, code: modelsDefault.code }).slice(0, 200),
  );
  const cameraRead = await run({ action: 'camera', camera: { op: 'read' } });
  check(
    'camera op:"read" 兼容为 list',
    cameraRead.ok === true && Boolean(cameraRead.result?.summary),
    JSON.stringify(cameraRead).slice(0, 200),
  );

  const prepared = await run({ action: 'prepareGeneration', nodeIds: [ids.a, ids.b] });
  check(
    'prepareGeneration 省略 revision 仍能准备（auto revision）',
    prepared.ok === true && prepared.result?.generationState === 'awaiting-approval',
    JSON.stringify(prepared).slice(0, 240),
  );
  const reused = await run({ action: 'prepareGeneration', nodeIds: [ids.a, ids.b] });
  check(
    '同 nodeIds 再 prepare → reused:true + 已有 planId',
    reused.ok === true && reused.reused === true && Boolean(reused.result?.planId),
    JSON.stringify(reused).slice(0, 240),
  );
  const conflicting = await run({ action: 'prepareGeneration', nodeIds: [ids.a, ids.c] });
  check(
    '不同 nodeIds 再 prepare → PENDING_BATCH_EXISTS + planId + hint',
    conflicting.ok === false &&
      conflicting.code === 'PENDING_BATCH_EXISTS' &&
      Boolean(conflicting.planId) &&
      typeof conflicting.hint === 'string',
    JSON.stringify(conflicting).slice(0, 240),
  );
  const tooMany = await run({
    action: 'prepareGeneration',
    nodeIds: Array.from({ length: 21 }, (_, index) => `fake-${index}`),
  });
  check('>20 节点 → TOO_MANY_NODES', tooMany.ok === false && tooMany.code === 'TOO_MANY_NODES', JSON.stringify(tooMany).slice(0, 200));

  try {
    handle.dispose();
  } catch {
    /* ignore */
  }
  rmSync(host.fakeHome, { recursive: true, force: true });
}

const pass = lines.filter((line) => line.startsWith('PASS')).length;
lines.push('');
lines.push(`SUMMARY pass=${pass} fail=${failures}`);
console.log(lines.join('\n'));
process.exit(failures === 0 ? 0 : 1);
