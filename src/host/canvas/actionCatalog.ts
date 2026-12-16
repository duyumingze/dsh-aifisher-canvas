/**
 * canvas_control 动作目录（P0 参数/错误治理的单一事实来源）。
 *
 * 一处维护 27 个 action 的分组、必填参数、示例、对应 guide 主题；工具描述、
 * `action:"guide"`、校验错误的 opKinds/示例都从这里读，避免三处各写一份再漂移。
 * 注意：这里只描述**host 侧表面**；画布协议的逐字段定义仍在
 * docs/canvas-agent-contract.md 与 vendor shared/canvasControlProtocol.d.ts。
 */

export type CanvasActionName =
  | 'read'
  | 'edit'
  | 'undo'
  | 'focus'
  | 'assets'
  | 'projects'
  | 'models'
  | 'tasks'
  | 'prepareGeneration'
  | 'cancelTask'
  | 'skills'
  | 'skillLoad'
  | 'recipe'
  | 'preview'
  | 'memory'
  | 'consistency'
  | 'copilot'
  | 'job'
  | 'intent'
  | 'review'
  | 'assetlibrary'
  | 'crew'
  | 'camera'
  | 'query'
  | 'progress'
  | 'spend'
  | 'guide'
  | 'command';

export type GuideTopic =
  | 'overview'
  | 'edit'
  | 'read'
  | 'generation'
  | 'pipeline'
  | 'state'
  | 'job'
  | 'errors';

export interface CanvasActionSpec {
  name: CanvasActionName;
  group: '核心' | '查看' | '生成' | '项目状态' | '创作流水线' | '帮助' | '逃生舱';
  summary: string;
  /** 人类可读的必填参数（顶层或嵌套对象内的关键字段）。 */
  required: readonly string[];
  /** 常用可选参数。 */
  optional?: readonly string[];
  example: string;
  guide: GuideTopic;
}

export const GUIDE_TOPICS: ReadonlyArray<{ name: GuideTopic; title: string; description: string }> = [
  { name: 'overview', title: '总览', description: '什么时候用画布工具、最短路径、审批红线' },
  { name: 'edit', title: 'edit 操作', description: '11 种 operation 的字段、落位、configure 严格规则' },
  { name: 'read', title: '查看与检索', description: 'read 分页/摘要/full、query、preview' },
  { name: 'generation', title: '生成', description: 'models、recipe、prepareGeneration、cancelTask、费用确认' },
  { name: 'pipeline', title: '创作流水线', description: 'memory、consistency、assetlibrary、camera、intent、crew' },
  { name: 'state', title: '项目状态', description: 'progress、copilot、review、projects、assets' },
  { name: 'job', title: '长任务', description: 'job 的 create/list/status/cancel 与自动重试' },
  { name: 'errors', title: '错误处理', description: '错误包络字段、常见错误码与一次修正方法' },
];

export const CANVAS_ACTIONS: readonly CanvasActionSpec[] = [
  {
    name: 'read',
    group: '查看',
    summary: '读画布节点；默认只回 30 条精简字段，支持分页、digest 摘要和 full 全文。',
    required: [],
    optional: ['view', 'detail', 'offset', 'limit'],
    example: '{"action":"read","view":"digest"}',
    guide: 'read',
  },
  {
    name: 'edit',
    group: '核心',
    summary: '一次合并多个 operation 改画布；revision 可省略，成功只回改动节点。',
    required: ['operations'],
    optional: ['revision'],
    example:
      '{"action":"edit","operations":[{"kind":"create","ref":"n1","type":"Image","title":"镜头 1","prompt":"雨夜街口"}]}',
    guide: 'edit',
  },
  {
    name: 'undo',
    group: '核心',
    summary: '撤销某次 edit；revision 可省略（host 自动补），operationId 必填。',
    required: ['operationId'],
    optional: ['revision'],
    example: '{"action":"undo","operationId":"上次 edit 返回的 operationId"}',
    guide: 'edit',
  },
  {
    name: 'focus',
    group: '查看',
    summary: '把画布视口聚焦到指定节点。',
    required: ['nodeIds'],
    example: '{"action":"focus","nodeIds":["node-id"]}',
    guide: 'read',
  },
  {
    name: 'assets',
    group: '项目状态',
    summary: '在素材库里按名称搜索可导入的素材。',
    required: [],
    optional: ['name', 'offset'],
    example: '{"action":"assets","name":"角色"}',
    guide: 'state',
  },
  {
    name: 'projects',
    group: '项目状态',
    summary: '列出/搜索画布项目。',
    required: [],
    optional: ['name', 'offset'],
    example: '{"action":"projects","name":"短片"}',
    guide: 'state',
  },
  {
    name: 'models',
    group: '生成',
    summary: '查询某类节点可用的模型；type 缺省为 Image；指定 name 时返回该模型参数定义。',
    required: [],
    optional: ['type', 'name'],
    example: '{"action":"models","type":"Image","name":"模型显示名"}',
    guide: 'generation',
  },
  {
    name: 'tasks',
    group: '生成',
    summary: '查看正在生成/已登记的任务；可限定 nodeIds。',
    required: [],
    optional: ['nodeIds'],
    example: '{"action":"tasks"}',
    guide: 'generation',
  },
  {
    name: 'prepareGeneration',
    group: '生成',
    summary: '准备一批生成（≤20 节点），只产出待确认计划；revision 可省略。',
    required: ['nodeIds'],
    optional: ['revision'],
    example: '{"action":"prepareGeneration","nodeIds":["shot-1","shot-2"]}',
    guide: 'generation',
  },
  {
    name: 'cancelTask',
    group: '生成',
    summary: '取消一个正在生成的任务；revision 可省略，nodeIds 恰好一个。',
    required: ['nodeIds'],
    optional: ['revision'],
    example: '{"action":"cancelTask","nodeIds":["node-id"]}',
    guide: 'generation',
  },
  {
    name: 'skills',
    group: '帮助',
    summary: '列出已装技能；默认每条只回名称与 80 字描述，detail:"full" 回完整元数据。',
    required: [],
    optional: ['detail', 'name'],
    example: '{"action":"skills"}',
    guide: 'pipeline',
  },
  {
    name: 'skillLoad',
    group: '帮助',
    summary: '按名字载入一个技能的完整 SKILL.md 正文。',
    required: ['name'],
    optional: ['file'],
    example: '{"action":"skillLoad","name":"canvas-film-pipeline"}',
    guide: 'pipeline',
  },
  {
    name: 'recipe',
    group: '生成',
    summary: '把结构化 shot-list 一次展开成节点；不自动连线，不回全量快照。',
    required: ['recipe.shots'],
    optional: ['recipe.anchorId', 'recipe.columns'],
    example:
      '{"action":"recipe","recipe":{"name":"shot-list","shots":[{"title":"镜头 1","prompt":"雨夜街口"}]}}',
    guide: 'generation',
  },
  {
    name: 'preview',
    group: '查看',
    summary: '把生成结果解析成本机文件路径，供视觉自评；不改画布。',
    required: [],
    optional: ['nodeIds'],
    example: '{"action":"preview","nodeIds":["node-id"]}',
    guide: 'read',
  },
  {
    name: 'memory',
    group: '创作流水线',
    summary: '项目记忆与参考锚点：list/set/remove/anchor-add/anchor-set/anchor-remove。',
    required: [],
    optional: ['memory.op', 'nodeIds'],
    example: '{"action":"memory","memory":{"op":"set","kind":"style","text":"冷色调，低饱和"}}',
    guide: 'pipeline',
  },
  {
    name: 'consistency',
    group: '创作流水线',
    summary: '参考锚点覆盖率与锁/解锁连线；op 缺省 status。',
    required: [],
    optional: ['consistency.op', 'nodeIds'],
    example: '{"action":"consistency","consistency":{"op":"lock"}}',
    guide: 'pipeline',
  },
  {
    name: 'copilot',
    group: '项目状态',
    summary: '按当前项目状态生成下一步建议。',
    required: [],
    example: '{"action":"copilot"}',
    guide: 'state',
  },
  {
    name: 'job',
    group: '生成',
    summary: '后台长任务：create 建节点→锁锚→准备批次→失败自动重试；还有 list/status/cancel。',
    required: ['job.shots（或 job.brief）'],
    optional: ['job.op', 'job.id'],
    example:
      '{"action":"job","job":{"op":"create","name":"短片","brief":"雨夜追车，6 个镜头"}}',
    guide: 'job',
  },
  {
    name: 'intent',
    group: '创作流水线',
    summary: '把一句话 brief 编译成镜头清单；op:"apply" 才落画布。',
    required: ['intent.brief'],
    optional: ['intent.op', 'intent.shots', 'intent.type'],
    example: '{"action":"intent","intent":{"op":"compile","brief":"雨夜追车，6 个镜头"}}',
    guide: 'pipeline',
  },
  {
    name: 'review',
    group: '项目状态',
    summary: '提示词/格式/结果文件扫描；op:"fix" 或 apply:true 才写回。',
    required: [],
    optional: ['review.op', 'review.apply'],
    example: '{"action":"review","review":{"op":"scan"}}',
    guide: 'state',
  },
  {
    name: 'assetlibrary',
    group: '创作流水线',
    summary: '角色/场景/道具/画风资产卡：list/add/update/remove/link/import/use。',
    required: [],
    optional: ['assetlibrary.op', 'assetlibrary.name', 'assetlibrary.kind'],
    example: '{"action":"assetlibrary","assetlibrary":{"op":"list"}}',
    guide: 'pipeline',
  },
  {
    name: 'crew',
    group: '创作流水线',
    summary: '多角色任务包：plan 生成任务清单，receive 校验回收并可选 apply。',
    required: ['crew.op（plan 需 crew.brief）'],
    optional: ['crew.apply', 'crew.role'],
    example: '{"action":"crew","crew":{"op":"plan","brief":"雨夜追车短片"}}',
    guide: 'pipeline',
  },
  {
    name: 'camera',
    group: '创作流水线',
    summary: '项目摄影参数（机身/镜头/焦段/光圈）；op 缺省 list，read 等价 list。',
    required: [],
    optional: ['camera.op', 'nodeIds'],
    example: '{"action":"camera","camera":{"op":"list"}}',
    guide: 'pipeline',
  },
  {
    name: 'query',
    group: '查看',
    summary: '按节点邻域（self/upstream/downstream/connected）、关键词或类型定向查询。',
    required: ['query.nodeId 或 query.keyword/type'],
    optional: ['query.path', 'query.depth', 'query.page', 'query.pageSize'],
    example: '{"action":"query","query":{"nodeId":"shot-1","path":"upstream"}}',
    guide: 'read',
  },
  {
    name: 'progress',
    group: '项目状态',
    summary: '创作进度：get/set/clear；阶段 phase 首次必填。',
    required: [],
    optional: ['progress.op', 'progress.phase'],
    example: '{"action":"progress","progress":{"op":"set","phase":"storyboard"}}',
    guide: 'state',
  },
  {
    name: 'spend',
    group: '项目状态',
    summary: '项目级生成估算账本与软预算（summary/entries/set-budget/clear-budget）；只估算、不授权。',
    required: [],
    optional: ['spend.op', 'spend.budgetCny', 'spend.entries'],
    example: '{"action":"spend","spend":{"op":"summary"}}',
    guide: 'state',
  },
  {
    name: 'guide',
    group: '帮助',
    summary: '按 topic 按需读使用手册（overview/edit/read/generation/pipeline/state/job/errors）。',
    required: [],
    optional: ['name'],
    example: '{"action":"guide","name":"edit"}',
    guide: 'overview',
  },
  {
    name: 'command',
    group: '逃生舱',
    summary: '透传完整 CanvasControl（media/workflow/product 等）；runGeneration/预算授权永远拒绝。',
    required: ['command.action'],
    example:
      '{"action":"command","command":{"action":"media","operation":"frames","nodeId":"n1","times":[1.5]}}',
    guide: 'errors',
  },
];

const BY_NAME = new Map<string, CanvasActionSpec>(
  CANVAS_ACTIONS.map((entry) => [entry.name, entry]),
);

export function actionSpec(name: string): CanvasActionSpec | undefined {
  return BY_NAME.get(name);
}

export function actionNames(): string[] {
  return CANVAS_ACTIONS.map((entry) => entry.name);
}

export function guideTopicNames(): GuideTopic[] {
  return GUIDE_TOPICS.map((topic) => topic.name);
}
