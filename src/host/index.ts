/**
 * Host 半（Node 端）
 *
 * 装配：
 *  1. ComfyUI 客户端 + 工作流路由
 *  2. 插件 public/ 静态资源托管（/creative-presets, /mj-styles）
 *  3. canvas_control 工具（DSH agent 操控画布）
 *
 * 历史上还有一块「AIFISHER 账号会话（identity session）+ /api/aifisher/account/* 路由」，
 * 2026-10-16 全量移除：它连的是 identity.work-fisher.com（官方客户端那套身份账号），
 * 与用户实际持有的 api.work-fisher.com（FisherAI 接口站）账号是两套体系，登不进去只添乱，
 * 而插件里没有任何功能依赖它（余额/中继都没移植）。云端模型调用只认 API Key。
 *
 * DSH webServer 是 node:http 原生路由（不是 Express）：
 *   ctx.webServer.register({ kind: 'prefix'|'exact', path, handler })
 * handler 直接吃 IncomingMessage / ServerResponse。
 */
import type { Context } from '@deepseek-ai/cordis';
import { randomUUID } from 'node:crypto';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { createComfyClient } from './comfyui/comfyClient';
import { attachComfyRoutes, createComfyDelegate } from './comfyui/comfyRouter';
import { createGenerationJournal } from './comfyui/generationJournal';
import { createModelResolver } from './comfyui/modelResolver';
import { createGenerationEvents } from './canvas/generationEvents';
import { createGenerationPlans } from './canvas/generationPlans';
import { createGenerationPush } from './canvas/generationPush';
import { attachStaticAssets } from './staticAssets';
import { attachSkillsRoutes, createSkillsCatalog, type DshSkillsService } from './skills/skillsRouter';
import { createCanvasStore } from './canvas/store';
import { createMediaStore } from './canvas/mediaStore';
import { attachCanvasApi } from './canvas/restRouter';
import { applySavedCloudKeys } from './canvas/sourceSettingsRouter';
import { createCanvasBridge } from './canvas/agentBridge';
import {
  createCanvasWindowManager,
  type CanvasWindowAuthentication,
  type CanvasWindowConfig,
  type CanvasWindowConnection,
  type CanvasWindowWebServer,
} from './canvas/canvasWindows';
import { createAgentChatStore } from './canvas/agentChatStore';
import { createCanvasChatHub, type CanvasActionNote } from './canvas/canvasChatHub';
import { buildCanvasNodeSnapshot, messageText, parseCanvasNodeMentions } from './canvas/nodeReferences';
import { buildCanvasCommand, normalizeModelType, type CanvasToolArgs } from './canvas/commandMapping';
import { placeCreateOperations, type CanvasPlacementNode } from './canvas/nodePlacement';
import { buildShotListRecipe } from './canvas/recipe';
import { collectPreviewFiles } from './canvas/preview';
import { summarizeCanvasRead, summarizeEditSnapshot } from './canvas/readSummary';
import { createCanvasSessions, defaultDockPresencePath, type CanvasSessions } from './canvas/canvasSessions';
import { createSpendLedger, type SpendLedger } from './canvas/spendLedger';
import {
  CANVAS_TOOL_REMINDER,
  parseSimpleAddImages,
  shouldRemindCanvasTool,
} from './canvas/canvasReminder';
import {
  CANVAS_MODE_ORDER,
  CANVAS_MODE_SECTION,
  buildCanvasModeText,
  createVisionCache,
  type CanvasVision,
  type VisionCache,
} from './canvas/canvasMode';
import { actionSpec, actionNames } from './canvas/actionCatalog';
import { guideText, guideTopics } from './canvas/guide';
import {
  collectTouchedIds,
  operationKinds,
  validateEditOperations,
} from './canvas/editDiagnostics';
import { createProjectMemory, type ProjectMemoryBlock } from './canvas/projectMemory';
import { createAssetLibrary } from './canvas/assetLibrary';
import {
  applyCameraToPrompt,
  buildCameraClause,
  cameraCatalog,
  cameraSummary,
  createCameraStore,
  stripCameraClause,
} from './canvas/camera';
import { queryCanvas } from './canvas/query';
import { createProgressStore, formatProgressForPrompt, nextPhase, PHASE_LABELS, PHASES } from './canvas/progress';
import { compileIntent } from './canvas/intent';
import { planPromptFixes, reviewCanvas, trimReviewReport } from './canvas/review';
import { planCrew, receiveCrew } from './canvas/crew';
import { createCanvasJobs } from './canvas/canvasJob';
import { createCanvasNoticeQueue } from './canvas/noticeQueue';
import {
  buildCopilotSuggestions,
  copilotSummary,
  type CopilotSuggestion,
} from './canvas/copilot';
import {
  coverageReport,
  planLockOperations,
  planUnlockOperations,
  type AnchorInput,
} from './canvas/consistency';
import type { WebServerLike } from './http/httpUtil';
import { dirname, join } from 'node:path';

export const name = 'dsh-aifisher-canvas';
export const inject = ['tools', 'webServer', 'skills'];

/**
 * 工具输出的 JSON 值类型。直接从 dsh-tools 的 `ToolDefinition.output.render`
 * 第二参取，别手写一份 JsonValue（会跟上游漂移）。
 */
type ToolJson = Parameters<ToolDefinition['output']['render']>[1];

interface PreStepMessage {
  id?: string;
  role?: string;
  source?: { kind?: string; form?: string; summary?: string };
  content?: unknown;
}

interface PreStepDecision {
  kind?: string;
  messages?: PreStepMessage[];
}

/**
 * 画布助手会话的「上下文提示」注入（只在会话第一回合插一条）。
 *
 * 为什么不用「把提示拼进用户消息」：那样每条消息都会带着一段脚手架，用户在自己会话里
 * 翻历史也看得见。DSH 的 `agent/pre-step` 瀑布给了插件在提交前改消息列表的位置，
 * 形状与 meow-memory 的记忆注入一致（消息对象 = {id, role, content:[{type:'text',text}], source}），
 * 那边是生产在跑的写法。这里全程 fail-open：任何异常都原样返回宿主给的决定。
 */
function installCanvasChatInstructions(ctx: Context, hub: ReturnType<typeof createCanvasChatHub>): void {
  try {
    const on = (ctx as unknown as {
      on(
        name: string,
        listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
      ): unknown;
    }).on;
    if (typeof on !== 'function') return;
    on.call(ctx, 'agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
      const decision = (await next()) as PreStepDecision | undefined;
      try {
        const sessionId = (payload as { agent?: { session?: { header?: { id?: unknown } } } })?.agent
          ?.session?.header?.id;
        if (typeof sessionId !== 'string' || !hub.isCanvasSession(sessionId)) return decision;
        if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
        const text = hub.takeInstructions(sessionId);
        if (!text || decision.messages.length === 0) return decision;
        const messages = [...decision.messages];
        let index = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.source?.kind === 'user') {
            index = i;
            break;
          }
        }
        messages.splice(index < 0 ? messages.length : index, 0, {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'plugin:dsh-aifisher-canvas', form: 'notice', summary: '画布助手上下文' },
        });
        return { ...decision, messages };
      } catch (error) {
        ctx.logger?.warn?.(
          `[aifisher-canvas] 画布助手上下文注入失败（已放行原始消息）：${error instanceof Error ? error.message : String(error)}`,
        );
        return decision;
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(
      `[aifisher-canvas] agent/pre-step 事件不可用，画布对话不注入上下文提示：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 画布节点 @ 引用（v1.51）：把本次提交里的 `@[标题](aifisher-node:<id>)` 展开成只读快照。
 *
 * 与上面「画布助手上下文」同一个挂点，但不限会话：任何会话里 @ 了画布节点都会展开
 * （用户在主区域聊天里 @ 也一样）。快照插在提到它的那条用户消息**后面**，原始消息不动。
 * 全程 fail-open：拿不到 store 里的节点（被删了）就原样放行。
 */
function installCanvasNodeReferences(
  ctx: Context,
  store: ReturnType<typeof createCanvasStore>,
): void {
  try {
    const on = (ctx as unknown as {
      on(
        name: string,
        listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
      ): unknown;
    }).on;
    if (typeof on !== 'function') return;
    /**
     * 已经展开过的用户消息 id。
     *
     * 为什么需要：pre-step 可能对同一条消息进入多次（宿主重试/后续步骤），而快照是**追加**
     * 一条消息 —— 不做去重的话同一份节点上下文会重复进历史。只记 id，不记内容，200 条封顶。
     */
    const injectedMessages = new Set<string>();
    on.call(ctx, 'agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
      const decision = (await next()) as PreStepDecision | undefined;
      try {
        if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
          return decision;
        }
        let index = -1;
        const mentions: Array<{ id: string; label: string }> = [];
        for (let i = decision.messages.length - 1; i >= 0; i -= 1) {
          const message = decision.messages[i];
          if (message?.source?.kind !== 'user') continue;
          const found = parseCanvasNodeMentions(messageText(message));
          if (found.length === 0) continue;
          index = i;
          mentions.push(...found);
          break;
        }
        if (index < 0 || mentions.length === 0) return decision;
        const sessionId = (payload as { agent?: { session?: { header?: { id?: unknown } } } })
          ?.agent?.session?.header?.id;
        const messageId = decision.messages[index]?.id;
        const dedupeKey =
          typeof sessionId === 'string' && typeof messageId === 'string'
            ? `${sessionId}:${messageId}`
            : '';
        if (dedupeKey && injectedMessages.has(dedupeKey)) return decision;
        const snapshot = buildCanvasNodeSnapshot(store, mentions);
        if (!snapshot) return decision;
        const messages = [...decision.messages];
        messages.splice(index + 1, 0, {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: snapshot }],
          source: {
            kind: 'plugin:dsh-aifisher-canvas',
            form: 'notice',
            summary: '画布节点引用',
          },
        });
        if (dedupeKey) {
          injectedMessages.add(dedupeKey);
          if (injectedMessages.size > 200) {
            injectedMessages.delete(injectedMessages.values().next().value as string);
          }
        }
        return { ...decision, messages };
      } catch (error) {
        ctx.logger?.warn?.(
          `[aifisher-canvas] @画布节点 快照注入失败（已放行原始消息）：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return decision;
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(
      `[aifisher-canvas] agent/pre-step 事件不可用，@画布节点 不会展开成上下文：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * 生成事件推送的**兜底入口**（v1.57）。
 *
 * 正常路径是 generationPush 直接往会话投一条消息（用户当场就能在面板里看到）。
 * 但有些时候投不出去：宿主没有 sessionController、会话已归档、prompt 抛错 —— 那时事件
 * 会留在推送层的队列里。这里在会话**下一次真正开始一回合**时把它们补给它，
 * 于是最坏情况也只是「晚一轮知道」，而不是静默吞掉。
 *
 * 只消费一次（takePendingText 取走即删），不会和主动推送重复。
 */
function installGenerationEventNotices(
  ctx: Context,
  push: ReturnType<typeof createGenerationPush>,
): void {
  try {
    const on = (ctx as unknown as {
      on(
        name: string,
        listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
      ): unknown;
    }).on;
    if (typeof on !== 'function') return;
    on.call(ctx, 'agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
      const decision = (await next()) as PreStepDecision | undefined;
      try {
        if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
          return decision;
        }
        const agent = (payload as {
          agent?: { session?: { header?: { id?: unknown }; id?: unknown } };
        })?.agent;
        const sessionId = agent?.session?.header?.id ?? agent?.session?.id;
        if (typeof sessionId !== 'string' || !sessionId) return decision;
        const text = push.takePendingText(sessionId);
        if (!text) return decision;
        const messages = [...decision.messages];
        // 追加在最后：这是「本轮开始前宿主补的一条系统事件」，与用户最后那句话不冲突
        messages.push({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: {
            kind: 'plugin:dsh-aifisher-canvas',
            form: 'notice',
            summary: '画布生成事件',
          },
        });
        return { ...decision, messages };
      } catch (error) {
        ctx.logger?.warn?.(
          `[aifisher-canvas] 生成事件注入失败（已放行原始消息）：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return decision;
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(
      `[aifisher-canvas] agent/pre-step 事件不可用，生成事件只能靠主动推送：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * 项目记忆注入（v1.59，P1 第一项）：画布对话每回合带上前缀。
 *
 * 用户原话（提议路线图时）：「画布助手记忆：项目风格/角色/参数沉淀，跨会话注入」——
 * 目标就是「新开一个会话不用重新交代画风」。所以注入点选在 `agent/pre-step`，
 * 只对**画布对话面板的会话**生效（主区域会话仍然靠 digest/工具读，不硬塞）。
 *
 * v1.69 起这条通道还带**创作进度**：阶段、用户原话、已确认方案、定稿/参考节点。
 * 两者共用一套防重复策略（文本变了才重插），所以推进一个阶段会自动补一条新进度，
 * 不会每回合重复刷同一段。
 *
 * 两条防重复：
 *   1. 同一会话、同一份文本只插一次；
 *   2. 插在最后一条用户消息**前面**，与「画布助手上下文」同一个位置，
 *      不影响用户原话与 @ 节点快照的相对顺序。
 */
/**
 * 项目记忆/进度注入（P0 起：统一画布会话判定 + 分开去重 + 压缩后重注 + 尾部插入）。
 *
 * - 判定不再只认旧 `hub.isCanvasSession`：画布右侧栏 / preset 会话也注入；
 * - 记忆与进度各一条消息（合计 ≤1.5K 字符），各自独立去重；
 * - 去重优先看会话历史里是否还有这段文本（压缩会丢掉旧通知 → 自动重注）；历史读不到
 *   （老宿主/测试桩）时才退回进程内「上次注入文本」缓存；
 * - 插在最后一条用户消息**之后**，不动前缀缓存。
 */
function installCanvasProjectMemory(
  ctx: Context,
  deps: {
    memory: ReturnType<typeof createProjectMemory>;
    progress: ReturnType<typeof createProgressStore>;
    store: ReturnType<typeof createCanvasStore>;
    isCanvasSession: (sessionId: string, session?: unknown) => boolean;
    projectFor: (sessionId: string, session?: unknown) => string;
  },
): void {
  try {
    const on = (ctx as unknown as {
      on(
        name: string,
        listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
      ): unknown;
    }).on;
    if (typeof on !== 'function') return;
    /** `${sessionId}:memory|progress` → 上次注入的文本（历史读不到时的兜底）。 */
    const injected = new Map<string, string>();
    const clipForPrompt = (text: string, limit: number): string =>
      text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
    const historyHasText = (session: unknown, text: string): boolean | undefined => {
      if (!session || typeof session !== 'object') return undefined;
      const reader = session as { deriveMessages?: () => unknown };
      if (typeof reader.deriveMessages !== 'function') return undefined;
      try {
        const messages = reader.deriveMessages();
        if (!Array.isArray(messages)) return undefined;
        return messages.some((message) =>
          messageText(message as { content?: unknown }).includes(text),
        );
      } catch {
        return undefined;
      }
    };
    on.call(ctx, 'agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
      const decision = (await next()) as PreStepDecision | undefined;
      try {
        if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
          return decision;
        }
        const agent = (payload as { agent?: { session?: { header?: { id?: unknown }; id?: unknown } } })
          ?.agent;
        const session = agent?.session;
        const sessionId = session?.header?.id ?? session?.id;
        if (typeof sessionId !== 'string' || !sessionId) return decision;
        if (!deps.isCanvasSession(sessionId, session)) return decision;
        const projectId = deps.projectFor(sessionId, session);
        if (!projectId) return decision;
        const title = deps.store.getDocument(projectId)?.title;
        const parts: Array<{ key: string; text: string; summary: string }> = [];
        const memoryText = clipForPrompt(
          deps.memory.formatForPrompt(projectId, {
            ...(typeof title === 'string' && title ? { title } : {}),
          }),
          1_000,
        );
        if (memoryText) {
          parts.push({ key: `${sessionId}:memory`, text: memoryText, summary: '画布项目记忆' });
        }
        const progressText = clipForPrompt(formatProgressForPrompt(deps.progress.get(projectId)), 500);
        if (progressText) {
          parts.push({ key: `${sessionId}:progress`, text: progressText, summary: '画布创作进度' });
        }
        const pending = parts.filter((part) => {
          const inHistory = historyHasText(session, part.text);
          if (inHistory === true) return false;
          if (inHistory === false) return true;
          return injected.get(part.key) !== part.text;
        });
        if (pending.length === 0) return decision;
        const messages = [...decision.messages];
        let index = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.source?.kind === 'user') {
            index = i;
            break;
          }
        }
        let cursor = index < 0 ? messages.length : index + 1;
        for (const part of pending) {
          messages.splice(cursor, 0, {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: part.text }],
            source: { kind: 'plugin:dsh-aifisher-canvas', form: 'notice', summary: part.summary },
          });
          injected.set(part.key, part.text);
          if (injected.size > 400) injected.delete(injected.keys().next().value as string);
          cursor += 1;
        }
        return { ...decision, messages };
      } catch (error) {
        ctx.logger?.warn?.(
          `[aifisher-canvas] 项目记忆注入失败（已放行原始消息）：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return decision;
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(
      `[aifisher-canvas] agent/pre-step 事件不可用，项目记忆不会自动注入：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * 长任务通知的兜底入口（v1.59）：通知推送失败时，在会话下一回合补进去。
 *
 * 与 installGenerationEventNotices 同形；分离是因为载荷不同（任意一段话 vs 批次事件）。
 */
function installCanvasNoticeNotices(
  ctx: Context,
  notices: ReturnType<typeof createCanvasNoticeQueue>,
): void {
  try {
    const on = (ctx as unknown as {
      on(
        name: string,
        listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
      ): unknown;
    }).on;
    if (typeof on !== 'function') return;
    on.call(ctx, 'agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
      const decision = (await next()) as PreStepDecision | undefined;
      try {
        if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
          return decision;
        }
        const agent = (payload as { agent?: { session?: { header?: { id?: unknown }; id?: unknown } } })
          ?.agent;
        const sessionId = agent?.session?.header?.id ?? agent?.session?.id;
        if (typeof sessionId !== 'string' || !sessionId) return decision;
        const text = notices.takePendingText(sessionId);
        if (!text) return decision;
        const messages = [...decision.messages];
        messages.push({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'plugin:dsh-aifisher-canvas', form: 'notice', summary: '画布长任务' },
        });
        return { ...decision, messages };
      } catch (error) {
        ctx.logger?.warn?.(
          `[aifisher-canvas] 长任务通知注入失败（已放行原始消息）：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return decision;
      }
    });
  } catch (error) {
    ctx.logger?.warn?.(
      `[aifisher-canvas] agent/pre-step 事件不可用，长任务通知只能靠主动推送：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * 持久画布模式系统段（P0-1）。
 *
 * 注册到 host 全局 systemPrompt（不是 preset），所以旧面板/主区/dock/preset 会话都能按
 * isCanvasSession 拿到；每次 assembly 重新求值，模型切换/压缩后不会丢。非画布会话返回
 * 空串——DSH 的 admission 规则不会为它多付 token，也不会产生 retirement 噪声。
 * 全程 fail-open：没有 systemPrompt 服务或回调抛错都不影响正常 prompt 组装。
 */
function installCanvasModeSection(
  ctx: Context,
  deps: {
    isCanvasSession: (sessionId: string, session?: unknown) => boolean;
    projectFor: (sessionId: string, session?: unknown) => string;
    vision: VisionCache;
  },
): void {
  try {
    const prompt = ctx.get('systemPrompt') as unknown as {
      section?: (section: {
        name: string;
        order: number;
        interpolate: boolean;
        text: (context: { session?: { header?: { id?: unknown }; id?: unknown } }) => string;
      }) => unknown;
    } | undefined;
    if (!prompt || typeof prompt.section !== 'function') {
      ctx.logger?.info?.('[aifisher-canvas] systemPrompt 服务不可用；画布模式改由旧通知/门控兜底');
      return;
    }
    prompt.section({
      name: CANVAS_MODE_SECTION,
      order: CANVAS_MODE_ORDER,
      interpolate: false,
      text: (context) => {
        try {
          const session = context?.session;
          const sessionId = session?.header?.id ?? session?.id;
          if (typeof sessionId !== 'string' || !sessionId) return '';
          if (!deps.isCanvasSession(sessionId, session)) return '';
          return buildCanvasModeText({
            projectId: deps.projectFor(sessionId, session),
            vision: deps.vision.visionFor(sessionId, session),
          });
        } catch {
          // section 回调异常不能影响 prompt assembly（fail-open）。
          return '';
        }
      },
    });
    ctx.logger?.info?.(`[aifisher-canvas] 已注册系统段 ${CANVAS_MODE_SECTION}（order=${CANVAS_MODE_ORDER}）`);
  } catch (error) {
    ctx.logger?.warn?.(
      `[aifisher-canvas] canvas:mode 系统段注册失败（画布仍可用）：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/** 每个 pre-step 异步刷新「当前模型是否支持图像输入」的缓存；不阻塞/不修改消息。 */
function installVisionResolver(
  ctx: Context,
  deps: {
    vision: VisionCache;
    isCanvasSession: (sessionId: string, session?: unknown) => boolean;
  },
): void {
  try {
    const on = (ctx as unknown as {
      on(
        name: string,
        listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
      ): unknown;
    }).on;
    if (typeof on !== 'function') return;
    on.call(ctx, 'agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
      const decision = await next();
      try {
        const agent = (payload as { agent?: unknown })?.agent;
        const session = (agent as { session?: { header?: { id?: unknown }; id?: unknown } } | undefined)
          ?.session;
        const sessionId = session?.header?.id ?? session?.id;
        if (typeof sessionId === 'string' && sessionId && deps.isCanvasSession(sessionId, session)) {
          void deps.vision.resolveForSession(sessionId, agent).catch(() => {});
        }
      } catch {
        /* 视觉能力只是分支提示，解析失败按 unknown 处理 */
      }
      return decision;
    });
  } catch {
    /* 老宿主/测试桩没有 on 时跳过 */
  }
}

/**
 * P2 兜底提醒：上一轮像画布任务但没调 canvas_control → 本轮补一条短提醒。
 *
 * 每会话最多一次；纯问答（不命中画布意图词）不触发；历史读不到（无 deriveMessages）
 * 就安静放行——宁可少提醒一次，也不要误伤普通对话或反复刷屏。
 */
function installCanvasToolReminder(
  ctx: Context,
  deps: {
    isCanvasSession: (sessionId: string, session?: unknown) => boolean;
    /** 简单「加 N 张图」的确定性兜底（只建节点，不生成、不花钱）；失败则退回普通提醒。 */
    tryFallback?: (
      request: { count: number; prompt: string },
      sessionId: string,
    ) => Promise<{ ok: boolean; count?: number }>;
  },
): void {
  const reminded = new Set<string>();
  try {
    const on = (ctx as unknown as {
      on(
        name: string,
        listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
      ): unknown;
    }).on;
    if (typeof on !== 'function') return;
    on.call(ctx, 'agent/pre-step', async (payload: unknown, next: () => Promise<unknown>) => {
      const decision = (await next()) as PreStepDecision | undefined;
      try {
        if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
          return decision;
        }
        const agent = (payload as {
          agent?: {
            session?: {
              header?: { id?: unknown };
              id?: unknown;
              deriveMessages?: () => unknown;
            };
          };
        })?.agent;
        const session = agent?.session;
        const sessionId = session?.header?.id ?? session?.id;
        if (typeof sessionId !== 'string' || !sessionId) return decision;
        if (!deps.isCanvasSession(sessionId, session)) return decision;
        const lastUser = [...decision.messages]
          .reverse()
          .find(
            (message) =>
              message && message.role === 'user' && message.source?.kind === 'user',
          );
        if (!lastUser) return decision;
        const userText = messageText(lastUser);
        if (!userText) return decision;
        let history: unknown;
        try {
          if (typeof session?.deriveMessages === 'function') {
            history = session.deriveMessages();
          }
        } catch {
          history = undefined;
        }
        if (!Array.isArray(history)) return decision;
        if (
          !shouldRemindCanvasTool({
            history,
            userText,
            alreadyReminded: reminded.has(sessionId),
          })
        ) {
          return decision;
        }
        let notice = CANVAS_TOOL_REMINDER;
        let summary = '画布操作提醒';
        const simple = parseSimpleAddImages(userText);
        if (simple && deps.tryFallback) {
          try {
            const fallback = await deps.tryFallback(simple, sessionId);
            if (fallback.ok) {
              notice =
                `【画布兜底｜宿主自动执行，不是用户发言】已按「加 ${simple.count} 张图」直接创建 ` +
                `${fallback.count ?? simple.count} 个 Image 节点（只建节点，未准备生成、未花钱）。` +
                '请用 canvas_control 补提示词/参数，再 prepareGeneration 等用户在画布 UI 确认；不要直接提交生成。';
              summary = '画布兜底';
            }
          } catch {
            /* 兜底失败走普通提醒 */
          }
        }
        const messages = [...decision.messages];
        messages.push({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: notice }],
          source: { kind: 'plugin:dsh-aifisher-canvas', form: 'notice', summary },
        });
        reminded.add(sessionId);
        if (reminded.size > 500) reminded.delete(reminded.values().next().value as string);
        return { ...decision, messages };
      } catch {
        return decision;
      }
    });
  } catch {
    /* 老宿主/没有事件总线时跳过 */
  }
}

/** buildCanvasCommand 的字符串失败 → 可行动的 NEED_COMMAND（附 actionCatalog 示例）。 */
function commandFailure(action: string, message: string): Record<string, unknown> {
  const spec = actionSpec(action);
  return {
    ok: false,
    code: 'NEED_COMMAND',
    action,
    message,
    ...(spec?.required.length
      ? { missing: spec.required, expected: `必填：${spec.required.join('、')}` }
      : {}),
    ...(spec
      ? { example: spec.example, hint: `按 message 补齐顶层参数；示例：${spec.example}` }
      : { hint: `未知 action；可用：${actionNames().join(' / ')}` }),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function apply(ctx: Context, config?: CanvasWindowConfig) {
  // ============================================================
  // 0) webServer
  // ============================================================
  const webServer = ctx.get('webServer') as unknown as WebServerLike;
  if (!webServer || typeof webServer.register !== 'function') {
    ctx.logger?.error?.(
      '[aifisher-canvas] webServer 服务不可用，HTTP 路由与静态资源全部跳过',
    );
  }

  // ============================================================
  // 1) 数据目录（项目/素材库等本地后端都落在这里）
  // ============================================================
  const canvasStore = createCanvasStore();
  const dataDir = dirname(canvasStore.filePath);
  // v1.161 画布独立窗口：把画布从 DSH 主窗口拆到 Edge/Chrome 应用窗口（可多开）。
  // 它在第一次打开时才真正启动浏览器；这里只挂 Host 路由 / 授权提供者。
  const canvasWindows = createCanvasWindowManager({ store: canvasStore, config: config ?? {} });
  // 画布右侧栏会话在场（P0-1）：client 心跳登记，TTL 12h；判定画布会话/注入系统段都要用。
  const dockSessions = createCanvasSessions({ filePath: defaultDockPresencePath(dataDir) });
  // P1 成本治理：项目级生成账本/软预算（估算，不是供应商账单）。
  const spendLedger = createSpendLedger({ filePath: join(dataDir, 'canvas-spend.json'), dataDir });

  // ============================================================
  // 2) ComfyUI
  // ============================================================
  const comfy = createComfyClient();
  comfy.ping().then((online) => {
    ctx.logger?.info?.(
      `[aifisher-canvas] ComfyUI ${online ? '在线' : '未连上'} @ ${process.env.COMFYUI_URL ?? 'http://127.0.0.1:8188'}`,
    );
  });

  // ============================================================
  // 3) DSH 技能目录（画布侧：路由 + canvas_control 的 skills/skillLoad）
  // ============================================================
  // ⚠️ 只问 ctx.skills 是不够的：文件系统技能 provider 挂在 **agent 作用域**，
  // 插件 host 上下文只看得见 global（bundled）层 —— 用户自己的技能一条都列不出来
  // （2026-10-18 真机取证：只回 4 条 bundled、skillLoad 404）。所以走 createSkillsCatalog：
  // 它按官方 provider 的四个根自己扫（项目 .dsh/skills > 项目 .agents/skills >
  // 用户 $DSH_HOME/skills > 用户 $DSH_AGENTS_HOME/skills），再与 ctx.skills 合并。
  const skills = ctx.get('skills') as unknown as DshSkillsService | undefined;
  if (!skills || typeof skills.list !== 'function' || typeof skills.get !== 'function') {
    ctx.logger?.warn?.(
      '[aifisher-canvas] ctx.skills 不可用：画布技能目录仍会扫文件系统，只是少了 bundled 层',
    );
  }
  // 项目层默认扫画布数据目录（= 画布自己创建的会话用的 cwd，见下面 chatHub）；
  // canvas_control 调用时会优先用**发起调用的那个会话**的 cwd（?cwd= 同义）。
  const skillsCatalog = createSkillsCatalog({ skills, cwd: () => dataDir });

  // ============================================================
  // 4) 挂路由 + 静态资源
  // ============================================================
  // 多窗口（v1.161）：agent 的 canvas_control 不能只看「最近 poll 的那个窗口」——
  // 两个窗口同时长轮询会互相顶掉挂起请求。这里先给桥一个可替换的会话→项目解析器，
  // 等 chatHub / dockSessions 构造好后再填真正的实现。
  let canvasProjectForBridge: (sessionId: string) => string = () => '';
  const bridge = createCanvasBridge({
    resolveProject: (sessionId) => canvasProjectForBridge(sessionId),
  });
  const mediaStore = createMediaStore();
  /**
   * 画布会话的统一判定（P0-1）：
   *   旧面板存档（hub）∪ 画布右侧栏在场（dockSessions）∪ preset 会话
   *   （session.header.agentPreset === 'aifisher-canvas'，或 agentPresets.presetForSession）。
   *
   * 任何模型都能用：这些事实都不依赖模型选择；换模型只保留历史与工具，systemPrompt
   * 每步重新 assembly，所以 canvas:mode 会自动重锚。所有服务读取都 fail-open。
   */
  const agentPresetsService = (() => {
    try {
      const service = ctx.get('agentPresets') as unknown as {
        presetForSession?: (session: unknown) => string | null;
      } | undefined;
      return service && typeof service.presetForSession === 'function' ? service : undefined;
    } catch {
      return undefined;
    }
  })();
  const presetOfSession = (session: unknown): string => {
    if (!session || typeof session !== 'object') return '';
    const header = (session as { header?: { agentPreset?: unknown } }).header;
    if (typeof header?.agentPreset === 'string' && header.agentPreset) return header.agentPreset;
    try {
      return agentPresetsService?.presetForSession?.(session) ?? '';
    } catch {
      return '';
    }
  };
  const isCanvasSession = (sessionId: string, session?: unknown): boolean => {
    try {
      if (chatHub.isCanvasSession(sessionId)) return true;
    } catch {
      /* 旧面板存档读失败不影响新判定 */
    }
    if (dockSessions.has(sessionId)) return true;
    return presetOfSession(session) === 'aifisher-canvas';
  };
  const currentCanvasProject = (): string => {
    try {
      const status = bridge.status() as {
        clients?: Array<{ projectId?: unknown; idleMs?: unknown }>;
      };
      const clients = Array.isArray(status.clients)
        ? [...status.clients]
            .filter((client) => typeof client.projectId === 'string' && client.projectId)
            .sort((a, b) => Number(a.idleMs ?? Infinity) - Number(b.idleMs ?? Infinity))
        : [];
      const client = clients[0];
      return client && typeof client.projectId === 'string' ? client.projectId : '';
    } catch {
      return '';
    }
  };
  const projectForCanvasSession = (sessionId: string, session?: unknown): string => {
    const fromDock = dockSessions.projectFor(sessionId);
    if (fromDock) return fromDock;
    try {
      const legacy = chatHub.projectForSession(sessionId);
      if (legacy) return legacy;
    } catch {
      /* ignore */
    }
    // 没有显式绑定（新 dock/preset 会话心跳还没到）时，回退到画布当前打开的项目。
    return isCanvasSession(sessionId, session) ? currentCanvasProject() : '';
  };
  canvasProjectForBridge = projectForCanvasSession;
  /** 视觉能力缓存：systemPrompt callback 同步读，pre-step 异步刷新。 */
  const visionCache = createVisionCache({ getLlm: () => ctx.get('llm') });
  /**
   * P1 可观测性：读当前会话的上下文压力（tokenMeter.contextPressure）。
   * 只在宿主提供 live Agent 与 tokenMeter 时可用；会话已关闭/进程重启过就如实回 available:false。
   */
  const readSessionUsage = async (sessionId: string): Promise<Record<string, unknown>> => {
    const agents = (() => {
      try {
        return ctx.get('agents') as unknown as {
          get?: (id: string) => { session?: unknown } | undefined;
        } | undefined;
      } catch {
        return undefined;
      }
    })();
    const agent = agents?.get?.(sessionId);
    if (!agent || !agent.session) {
      return { available: false, reason: '当前进程里没有这个会话的活跃 Agent（会话未打开或重启过）。' };
    }
    const meter = (() => {
      try {
        return ctx.get('tokenMeter') as unknown as {
          contextPressure?: (session: unknown) => { pressureTokens?: number; contextWindow?: number };
          measure?: (session: unknown) => { totalTokens?: number };
        } | undefined;
      } catch {
        return undefined;
      }
    })();
    if (!meter || typeof meter.contextPressure !== 'function') {
      return { available: false, reason: '宿主没有提供 tokenMeter。' };
    }
    try {
      const pressure = meter.contextPressure(agent.session) ?? {};
      let totalTokens: number | undefined;
      if (typeof meter.measure === 'function') {
        try {
          totalTokens = meter.measure(agent.session)?.totalTokens;
        } catch {
          totalTokens = undefined;
        }
      }
      return {
        available: true,
        pressureTokens: pressure.pressureTokens ?? null,
        contextWindow: pressure.contextWindow ?? null,
        ratio:
          typeof pressure.pressureTokens === 'number' &&
          typeof pressure.contextWindow === 'number' &&
          pressure.contextWindow > 0
            ? Math.round((pressure.pressureTokens / pressure.contextWindow) * 1000) / 1000
            : null,
        ...(typeof totalTokens === 'number' ? { totalTokens } : {}),
      };
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : String(error) };
    }
  };
  /**
   * P2 确定性 fallback：用户只说「加 N 张图」且上一轮模型没用工具时，host 直接建 N 个
   * Image 节点（用落位避让），只改画布、不 prepareGeneration、不花钱。
   */
  const trySimpleAddImagesFallback = async (
    request: { count: number; prompt: string },
    sessionId: string,
  ): Promise<{ ok: boolean; count?: number }> => {
    if (!currentCanvasProject()) return { ok: false };
    try {
      const read = (await bridge.request({ action: 'read' }, { sessionId })) as {
        revision?: unknown;
        nodes?: unknown;
      } | null;
      const revision = read?.revision;
      if (typeof revision !== 'string' || !revision) return { ok: false };
      const nodes = Array.isArray(read?.nodes) ? read.nodes : [];
      const operations = Array.from({ length: request.count }, (_, index) => ({
        kind: 'create',
        ref: `fallback${index + 1}`,
        type: 'Image',
        title: `图片 ${String(index + 1).padStart(2, '0')}`,
        ...(request.prompt ? { prompt: request.prompt } : { prompt: '' }),
      }));
      const placed = placeCreateOperations(operations, nodes as CanvasPlacementNode[]);
      const editResult = (await bridge.request(
        { action: 'edit', revision, operations: placed },
        { sessionId },
      )) as { ok?: unknown; revision?: unknown } | null;
      if (!editResult || editResult.ok === false) return { ok: false };
      if (typeof editResult.revision === 'string' && editResult.revision) {
        try {
          await bridge.request(
            { action: 'project', operation: 'save', revision: editResult.revision },
            { sessionId, timeoutMs: 20_000 },
          );
        } catch {
          /* 自动保存兜底；保存失败不影响节点已建好的事实 */
        }
      }
      return { ok: true, count: request.count };
    } catch {
      return { ok: false };
    }
  };
  // 画布右侧对话面板（v1.9）：一条画布对话 = 一个 DSH 会话。
  // 会话存档落 <数据目录>/agent-chat.json；工作目录就用画布数据目录
  // （DSH 创建会话时要求每次给同一个 cwd）。
  const chatStore = createAgentChatStore({ filePath: join(dataDir, 'agent-chat.json') });
  const chatHub = createCanvasChatHub({ ctx, store: chatStore, cwd: dataDir });
  // 生成任务日记（内存）：画布的结果回收与 agent 的 tasks/cancelTask 都查它
  const journal = createGenerationJournal();
  /**
   * 生成事件（v1.57）：journal 事件 → 按「准备批次」成组 → 画布对话面板。
   *
   * 绑定信息来自下面 plans 的 onPrepare：画布准备批次时带 `sessionId`（= 发起
   * canvas_control 的 DSH 会话）与 `items[].nodeId`，所以这批跑完知道该推给谁。
   */
  const generationEvents = createGenerationEvents({ journal });
  /**
   * 生成批次记录（v1.57）：`/agent/plans*`。
   *
   * 这不是「额外功能」而是主链路的前置条件 —— 画布 prepareGeneration 的最后一步要 POST
   * /agent/plans 落库拿 revision，缺了它整条「Agent 准备 → 用户确认」都会 UNAVAILABLE
   * （v1.57 之前就是这个状态）。
   */
  const generationPlans = createGenerationPlans({
    onPrepare(record) {
      // P1：账本按 planId 幂等记账（预估/软预算）；不再依赖会话占位。
      spendLedger.recordPlan(record);
      // 画布 bridge 在拿不到会话 id 时会填 'dsh' 占位：那种批次没有可推送的会话
      if (!record.sessionId || record.sessionId === 'dsh') return;
      generationEvents.bindNodes(
        record.sessionId,
        record.items.map((item) => item.nodeId),
        record.id,
      );
    },
    onUpdate(record) {
      spendLedger.recordPlan(record);
    },
  });
  // 推送层：把收口的批次投进 DSH 会话（推不出去就留到该会话下一回合，见 pre-step 注入）
  const generationPush = createGenerationPush({ ctx, events: generationEvents });
  // ------------------------------------------------------------
  // v1.59（P1）：项目记忆 / 长任务 / 主动副驾
  // ------------------------------------------------------------
  // 项目记忆：<数据目录>/canvas-memory.json（文本条目 + 参考锚点）
  const projectMemory = createProjectMemory({ filePath: join(dataDir, 'canvas-memory.json') });
  // 资产库（v1.63）：<数据目录>/canvas-assets.json（角色/场景/道具/画风的锁定串 + 定妆节点）
  const assetLibrary = createAssetLibrary({ filePath: join(dataDir, 'canvas-assets.json') });
  // 摄影参数（v1.69）：<数据目录>/canvas-camera.json（机身/镜头/焦段/光圈，按项目一套）
  const cameraStore = createCameraStore({ filePath: join(dataDir, 'canvas-camera.json') });
  // 创作进度（v1.69）：<数据目录>/canvas-progress.json（阶段 + 已确认方案 + 定稿/参考节点）
  const progressStore = createProgressStore({ filePath: join(dataDir, 'canvas-progress.json') });
  // 长任务通知：推不进会话就留着，下一回合由 pre-step 补给（与生成事件同一套护栏）
  const canvasNotices = createCanvasNoticeQueue({ ctx });
  /**
   * 后台长任务编排：read → shots → lock → prepare → await → retry → report。
   *
   * 只调用 prepareGeneration（产出 awaiting-approval），从不 approve —— 审批仍只在画布 UI。
   */
  const canvasJobs = createCanvasJobs({
    bridge,
    events: generationEvents,
    plans: generationPlans,
    memory: projectMemory,
    notify: (sessionId, text) => canvasNotices.push(sessionId, text),
  });
  // 提交前对账：本机 ComfyUI 的节点/模型清单（模板里的文件名可能与本机不一致）
  // 缓存时长可用 AIFISHER_COMFY_OBJECT_INFO_TTL_MS 覆盖（回归测试用 0 = 每次都重新拉）
  const objectInfoTtl = Number(process.env.AIFISHER_COMFY_OBJECT_INFO_TTL_MS);
  const modelResolver = createModelResolver(
    comfy,
    Number.isFinite(objectInfoTtl) ? { ttlMs: objectInfoTtl } : {},
  );
  const comfyDeps = { mediaStore, journal, modelResolver };
  ctx.logger?.info?.(`[aifisher-canvas] 画布本地后端数据文件：${canvasStore.filePath}`);
  ctx.logger?.info?.(`[aifisher-canvas] 素材库目录：${mediaStore.rootDir}`);

  if (webServer) {
    try {
      canvasWindows.install(
        webServer as unknown as CanvasWindowWebServer,
        ctx.get('connection') as unknown as CanvasWindowConnection | undefined,
        // connection.authentication 是独立注册的 Cordis 服务；没在 inject 里声明时
        // 直接点 connection.authentication 会被 tracker 以「without inject」拒绝。
        // ctx.get() 是不带注入要求的可选读取，正好符合 0.3 前后都要能加载的要求。
        ctx.get('connection.authentication') as unknown as CanvasWindowAuthentication | undefined,
      );
    } catch (error) {
      ctx.logger?.warn?.(
        `[aifisher-canvas] 画布独立窗口路由挂载失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
    }
    attachComfyRoutes(webServer, comfy, comfyDeps);
    attachStaticAssets(webServer);
    // 画布本地后端（项目/文件夹/偏好）+ 素材库 + 媒体加工 + agent 控制通道（长轮询下发指令）
    // + v1.1 补的设置页各分区（画布外观 / 本机运行环境 / 闭源服务 / 提示词 / 媒体下载）
    const comfyBaseUrl = process.env.COMFYUI_URL?.trim() || 'http://127.0.0.1:8188';
    // 界面上保存过的云端端点配置（设置 → 闭源服务）：环境变量优先，这里只补空缺
    void applySavedCloudKeys(dirname(canvasStore.filePath)).then((applied) => {
      if (applied.length) {
        ctx.logger?.info?.(`[aifisher-canvas] 已载入界面保存的云端配置：${applied.join(', ')}`);
      }
    });
    attachCanvasApi(webServer, canvasStore, bridge, {
      mediaStore,
      comfy: createComfyDelegate(comfy, comfyDeps),
      comfyClient: comfy,
      comfyBaseUrl,
      chat: { dataDir, store: chatStore, chat: chatHub, mediaStore, plans: generationPlans },
      // 任务队列面板（v1.24）读的生成任务日记：与 ComfyUI 结果回收共用同一份
      tasks: journal,
      // 生成事件（v1.57）：`/events` 只读回看（推送本身走 DSH 会话，不经过这条路由）
      events: generationEvents,
      // 生成批次记录（v1.57）：`/status` 里报计数（对话面板的 plans 走 chat deps）
      plans: generationPlans,
      // 画布右侧栏会话在场（P0-1）：/status 诊断 + client 心跳路由
      dockSessions,
      // P1 成本治理：估算账本/软预算 + 会话上下文压力读数
      spend: spendLedger,
      usage: { sessionUsage: readSessionUsage },
      // 画布助手 P1（v1.59）：项目记忆 / 参考锚点 / 副驾建议 / 长任务
      copilot: {
        memory: projectMemory,
        jobs: canvasJobs,
        plans: generationPlans,
        assets: assetLibrary,
        /**
         * 副驾/锚点优先读**活画布**的节点（刚建、刚连的节点也在），拿不到再退回磁盘文档。
         *
         * 两条硬约束（2026-10-20 真机检查踩到）：
         *   ① 只有**最近还在轮询**的页面才值得问：上一个页面的 client 会留在桥里，
         *      向一个已经消失的页面下发指令只能等超时（表现是界面/页面卡住）；
         *   ② 超时给 1.5s 而不是 5s：这是「锦上添花」的读数，磁盘文档才是兜底答案。
         */
        liveNodes: async () => {
          try {
            const status = bridge.status() as { clients?: Array<{ idleMs?: unknown }> };
            const clients = Array.isArray(status.clients) ? status.clients : [];
            const polling = clients.some(
              (client) => typeof client.idleMs === 'number' && client.idleMs < 5_000,
            );
            if (!polling) return null;
            const result = await bridge.request({ action: 'read' }, { timeoutMs: 1_500 });
            return Array.isArray(result.nodes) ? result.nodes : null;
          } catch {
            return null;
          }
        },
      },
    });
    // 技能路由**无条件挂**：文件系统那一层不依赖 ctx.skills（见 createSkillsCatalog）。
    attachSkillsRoutes(webServer, skillsCatalog);
    ctx.logger?.info?.('[aifisher-canvas] routes mounted: /api/comfy/*, /api/aifisher/canvas/*, /api/aifisher/canvas-app/*, /creative-presets/*, /mj-styles/*');
  }

  // ============================================================
  // 5) canvas_control 工具
  // ============================================================
  // 旧面板会话（agent-chat.json）仍保留一次性上下文通知；新 dock/preset 会话由下面的
  // canvas:mode 系统段覆盖，不再重复塞 user 通知（避免前缀变长/双重规则）。
  installCanvasChatInstructions(ctx, chatHub);
  // v1.51：@ 画布节点 → 紧随用户消息的只读快照（任何会话都生效）
  installCanvasNodeReferences(ctx, canvasStore);
  // v1.57：生成事件推送的兜底入口（主动推送失败的批次在这里补给会话）
  installGenerationEventNotices(ctx, generationPush);
  // P0-1：持久画布模式系统段（所有画布会话，含 dock/preset；模型切换/压缩后仍在）
  installCanvasModeSection(ctx, { isCanvasSession, projectFor: projectForCanvasSession, vision: visionCache });
  installVisionResolver(ctx, { vision: visionCache, isCanvasSession });
  // v1.59 / P0-1：画布会话每回合带上项目记忆与进度（统一判定、分开去重、压缩后重注）
  installCanvasProjectMemory(ctx, {
    memory: projectMemory,
    progress: progressStore,
    store: canvasStore,
    isCanvasSession,
    projectFor: projectForCanvasSession,
  });
  // P2：上一轮像画布任务却没调 canvas_control → 本轮补一条短提醒（每会话一次）
  installCanvasToolReminder(ctx, { isCanvasSession, tryFallback: trySimpleAddImagesFallback });
  // v1.59：长任务通知的兜底入口（收口/自动重试没推出去时，下一回合补给会话）
  installCanvasNoticeNotices(ctx, canvasNotices);

  ctx.tools.register(
    defineTool({
      name: 'canvas_control',
      description:
        '操作当前 AIFISHER 无限画布（用户正在编辑的画布）。用户要求看/改画布、建节点、改提示词、出图/出视频/音频、落分镜/资产时用这个工具；纯知识问答不要调用。 ' +
        '快速路径：models 查模型 → edit 一次合并多步（revision 可省；成功只回本次改动节点，不用再 read 验证）→ prepareGeneration 准备批次（≤20 节点）→ 停手等用户在画布 UI 点「确认本批生成与费用」→ 生成事件后 preview（只有模型支持图像输入才 read_image）→ 失败修原因再准备。 ' +
        '常用动作：read（默认 30 节点分页 + 精简字段；view:"digest" 摘要；detail:"full" 全文/参数）；query（邻域/关键词）；edit operations=[create,update,configure,delete,connect,disconnect,group,ungroup,renameGroup,arrange,duplicate]；focus；models（type 缺省 Image）；prepareGeneration；cancelTask；tasks；preview；recipe（shot-list 或 canvas-shots/v1→节点/锁连线）；memory/consistency/assetlibrary/camera/intent/crew/progress/spend（估算账本/软预算）/copilot/review；skills/skillLoad（可带 file 读 references）；job；guide；command（media/workflow/product 逃生舱）。 ' +
        '规则：configure 的 model 必须逐字等于 models 返回的显示名，参数键只来自 models 定义，换模型与参数写进同一次；update 只改 title/prompt/text/x/y；不要塞多余字段，整批会 INVALID；一次 edit 内 ref 唯一。生成只到 prepareGeneration，永不调用/绕过 runGeneration 或预算授权（确认只在画布 UI）。 ' +
        '错误：看 code/message/hint/expected/example/operationIndex/field，只修对应一处再发；NO_OPEN_CANVAS 请用户先打开画布和项目，不要连续重试；PENDING_BATCH_EXISTS 时不要叠发批次。不确定格式先 action:"guide", name:"overview|edit|read|generation|pipeline|state|job|errors"。 ' +
        '示例：{"action":"edit","operations":[{"kind":"create","ref":"s1","type":"Image","title":"镜头 1","prompt":"雨夜街口"},{"kind":"configure","nodeId":"s1","model":"模型显示名","parameters":{"aspectRatio":"16:9"}}]} ' +
        '不确定格式先 action:"guide"；不要猜字段。',
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: [
            'read', 'edit', 'guide', 'models', 'recipe', 'prepareGeneration', 'cancelTask', 'preview',
            'tasks', 'undo', 'focus', 'assets', 'projects',
            'skills', 'skillLoad',
            'memory', 'consistency', 'copilot', 'job',
            'intent', 'review', 'assetlibrary', 'crew',
            'camera', 'query', 'progress', 'spend',
            // 逃生舱：media / workflow / product 这类「参数多、用得少、且必须在画布侧
            // 走审批或二次确认」的动作不再伪装成一等参数（v1.70 收敛）——统一走
            // action:"command" + command:{...}，白名单在 canvas/commandMapping.ts。
            'command',
          ],
        },
        /** edit/undo 必须带上一轮 read 返回的 revision（乐观并发令牌）。 */
        revision: { type: 'string' },
        /** edit 的动作列表（create/update/configure/delete/connect/disconnect/group/…）；字段契约见 docs/canvas-agent-contract.md。 */
        operations: { type: 'array' },
        /** focus / tasks 的目标节点。 */
        nodeIds: { type: 'array' },
        /** 技能名（skillLoad）、项目/素材搜索词（projects/assets）。 */
        name: { type: 'string' },
        /** skillLoad 的可选参考文件（只接受 references/ 下的相对路径，如 references/contract-canvas.md）。 */
        file: { type: 'string' },
        /** undo 的操作号（edit 的返回里有）。 */
        operationId: { type: 'string' },
        /** models 动作要查询的节点类型（缺省 Image；大小写/小写别名都认）。 */
        type: { type: 'string', enum: ['Image', 'Video', 'Audio', 'Text', 'image', 'video', 'audio', 'text'] },
        /** 分页游标（read/projects/assets）。 */
        offset: { type: 'number' },
        /** read 的节点分页大小（默认 30，最大 200）。 */
        limit: { type: 'number' },
        /**
         * read 的详细程度：默认 summary（节点正文截到约 240 字，省上下文）；
         * full 原样返回全文（要改长文/剧本时才用）。
         */
        detail: { type: 'string', enum: ['summary', 'full'] },
        /** read 的视图：nodes=节点列表（默认，detail 控制截断）；digest=项目摘要（统计/连线/分组/hints，不含正文）。 */
        view: { type: 'string', enum: ['nodes', 'digest'] },
        /**
         * recipe 参数（action:"recipe"）：{ name:"shot-list", shots:[{title?,prompt,type?,model?,parameters?}], anchorId?, columns? }。
         * 一次 expand 成节点 + 可选 configure，画布侧只收到一条普通 edit。
         */
        recipe: { type: 'object', additionalProperties: true },
        /**
         * 项目记忆参数（action:"memory"）：
         *   { op:"list" } | { op:"set", kind, text, key?, importance? } | { op:"remove", id }
         *   | { op:"anchor-add", nodeIds:[id], role?, title? } | { op:"anchor-set", anchors:[{nodeId,title?,role?}] }
         *   | { op:"anchor-remove", nodeIds:[id] }
         */
        memory: { type: 'object', additionalProperties: true },
        /**
         * 一致性参数（action:"consistency"）：{ op:"status" } | { op:"lock"|"unlock", nodeIds?: [镜头] }
         */
        consistency: { type: 'object', additionalProperties: true },
        /**
         * 长任务参数（action:"job"）：
         *   { op:"create", name, shots:[{title?,prompt,type?,model?,parameters?}], columns?, anchorId?,
         *     lockAnchors?, prepare?, retry?:{enabled?,maxAttempts?} }
         *   | { op:"list" } | { op:"status", id } | { op:"cancel", id }
         */
        job: { type: 'object', additionalProperties: true },
        /**
         * 意图编译器（action:"intent"，v1.63）：
         *   { op:"compile"|"apply", brief, shots?, type?, aspectRatio?, duration?, model?,
         *     style?, includeLocks?, qualityAnchor?, limitClause?, columns?, anchorId? }
         * 确定性把一句话意图编译成 shots（风格/锁定串来自项目记忆与资产库），
         * op:"apply" 会直接展开成节点。
         */
        intent: { type: 'object', additionalProperties: true },
        /**
         * 质量评估（action:"review"，v1.63）：
         *   { op:"scan"|"fix", apply? }
         * scan 只读：提示词结构、锚点覆盖、结果文件（格式/尺寸/大小）、失败归因；
         * fix 给追加式修补计划，apply:true 才写回画布。不做主观画质打分。
         */
        review: { type: 'object', additionalProperties: true },
        /**
         * 资产库（action:"assetlibrary"，v1.63）：
         *   { op:"list" } | { op:"add"|"update", kind:"character"|"scene"|"prop"|"style", name, prompt, tags?, nodeId? }
         *   | { op:"remove", id } | { op:"link", id, nodeId } | { op:"import", locks:[…] }
         *   | { op:"use", id }（把已挂节点的资产登记为锚点并锁到镜头，nodeIds 可限定）
         */
        assetlibrary: { type: 'object', additionalProperties: true },
        /**
         * 多 agent 协作（action:"crew"，v1.63）：
         *   { op:"plan", brief, shots?, roles? } → 可直接派给 DSH 子代理的任务包
         *   { op:"receive", role, deliverable:{shots?/locks?/verdicts?}, apply?, importLocks? }
         */
        crew: { type: 'object', additionalProperties: true },
        /**
         * 摄影参数（action:"camera"，v1.69）：
         *   { op:"list" } | { op:"reset" } | { op:"strip", nodeIds? }
         *   | { op:"set", enabled?, body?, lens?, focalLength?, aperture? }
         *   | { op:"apply", nodeIds? }（nodeIds 省略 = 所有有提示词的 Image/Video 节点）
         * body/lens 取 list 返回的 id（也认中英文名）；focalLength 取 14…200，aperture 取 1.2…16。
         */
        camera: { type: 'object', additionalProperties: true },
        /**
         * 定向查询（action:"query"，v1.69）：
         *   { nodeId, path:"self"|"upstream"|"downstream"|"connected", depth?:1-3 }
         *   | { keyword?, type?, page?, pageSize? }
         * 只回命中的节点 + 两端都在结果里的连线；提示词片段截到 160 字。
         */
        query: { type: 'object', additionalProperties: true },
        /**
         * 创作进度（action:"progress"，v1.69）：
         *   { op:"get" } | { op:"clear" }
         *   | { op:"set", phase, brief?, approvedPlan?, approvedNodeIds?, referenceNodeIds?, note? }
         * phase 首次必填且必须是 intake/concept/script/breakdown/references/storyboard/video/audio/review/complete。
         */
        progress: { type: 'object', additionalProperties: true },
        /**
         * 项目级生成估算账本/软预算（P1）：
         *   { op:"summary" } | { op:"entries", entries? }
         *   | { op:"set-budget", budgetCny } | { op:"clear-budget" }
         * 只估算、只告警；不是费用授权入口。
         */
        spend: { type: 'object', additionalProperties: true },
        /**
         * 逃生舱（配合 action:"command"）：直接给一条完整画布指令
         * （canvasControlProtocol 的 CanvasControl），例如
         *   { action:"media", revision, nodeId, operation:"frames", times:[1.5, 8] }
         *   { action:"workflow", revision, operation:"insert", definitionId, x, y }
         *   { action:"product", revision, operation:"download", nodeId }
         * 白名单在 src/host/canvas/commandMapping.ts：media / workflow / product /
         * project 等放行；runGeneration 与费用授权类（prepareBudget / revokeBudget）
         * 永远拒绝 —— 花钱只由用户在画布 UI 上按。
         * 注意：DSH 的 schema DSL 要求 object 节点显式声明开放度，漏了会直接拒绝注册。
         */
        command: { type: 'object', additionalProperties: true },
      },
      output: {
        // DSH 的 schema DSL 要求 object 节点显式声明开放度，不写会被直接拒绝：
        //   "schema.additionalProperties must be explicitly true or false"
        // 这个工具的成功返回不止一种形状（skills / skill / UNCONFIRMED …），
        // 所以开放为 true，只把恒定存在的 ok 标成 required。
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec): Promise<{ ok: boolean } & Record<string, ToolJson>> {
        ctx.logger?.info?.('[aifisher-canvas] canvas_control called', args);
        // 工具调用来自哪个会话（用于多会话时定位画布页面；取不到就回退最近活跃的画布）
        const sessionId = (exec as { agent?: { session?: { id?: string } } } | undefined)?.agent
          ?.session?.id;
        const callingAgent = (exec as { agent?: unknown } | undefined)?.agent;
        /**
         * 技能目录的项目层要扫哪个目录：**发起调用的那个会话的工作目录**。
         *
         * 不传会话 cwd 就会退到画布数据目录（createSkillsCatalog 的默认值），
         * 于是「项目级 `.dsh/skills`」会被漏掉 —— 这正是 dsh-skill-picker 0.5.x 踩过的坑
         * （它当年不带 `?cwd=`，项目级技能在面板里静默消失）。
         */
        const sessionCwd = (exec as { agent?: { session?: { cwd?: unknown } } } | undefined)?.agent
          ?.session?.cwd;
        const skillsCwd = typeof sessionCwd === 'string' ? sessionCwd : undefined;

        /**
         * 让画布**立刻**把当前内容落盘，并把结果如实带回去（2026-10-20，修「保存不上」）。
         *
         * 为什么要多这一步：画布上游是「编辑 → 1.2s 防抖 → 自动保存」，而 canvas_control
         * 的 edit 在「画布内部已执行、回执已拿到」时就返回成功了 —— 落盘还在后面排队。
         * 于是出现用户报障的那种体验：助手改完画布看着都对，一旦自动保存失败（冲突/网络/
         * 超时）就整个丢失，而工具这边一路 ok:true，谁也不知道没存上。
         *
         * 现在每次改完文档的动作（edit / undo / recipe / 插图类）都由 host 追加一条
         * `project.save`：画布侧走它自己的保存链路（含冲突合并重试），host 等回执。
         * 返回值三态：
         *   saved   —— 画布确认已落盘；
         *   failed  —— 画布明确说这次没存成（UNCONFIRMED），工具会把它报到顶层；
         *   unknown —— 画布当时忙/被切走/超时，无法确认（不是失败，不回退成错误）。
         */
        const flushCanvasSave = async (
          targetSessionId: string | undefined,
          revision: unknown,
        ): Promise<'saved' | 'failed' | 'unknown'> => {
          if (typeof revision !== 'string' || !revision) return 'unknown';
          try {
            const receipt = (await bridge.request(
              { action: 'project', operation: 'save', revision },
              { sessionId: targetSessionId, timeoutMs: 20_000 },
            )) as { ok?: unknown; code?: unknown } | null;
            if (!receipt || typeof receipt !== 'object') return 'unknown';
            if (receipt.ok !== false) return 'saved';
            // 只有「画布明确说没存成」才算失败；CONFLICT/UNAVAILABLE 属于当时状态不对。
            return receipt.code === 'UNCONFIRMED' ? 'failed' : 'unknown';
          } catch {
            return 'unknown';
          }
        };
        /** 改完画布内容后要追加落盘的动作（这些动作会改 nodes/groups）。 */
        const SAVE_AFTER_ACTIONS = new Set(['edit', 'undo', 'recipe', 'media', 'workflow', 'importAsset']);

        /**
         * shot-list 展开（v1.55；v1.63 抽成可复用）：
         * 读 revision → recipe 纯函数 → 一条普通 edit → 落盘 → 带回快照。
         * 被 action:"recipe"、intent 的 op:"apply"、crew receive 的 apply 共用。
         */
        const expandShotList = async (
          recipeInput: unknown,
          targetSessionId: string | undefined,
        ): Promise<
          | { ok: true; response: Record<string, unknown> }
          | { ok: false; code: string; message: string; response?: Record<string, unknown> }
        > => {
          try {
            const readResult = (await bridge.request({ action: 'read' }, { sessionId: targetSessionId })) as {
              revision?: unknown;
              nodes?: unknown;
            } | null;
            const revision = readResult?.revision;
            if (typeof revision !== 'string' || !revision) {
              return {
                ok: false,
                code: 'NEED_REVISION',
                message: '画布没有返回 revision，无法展开 recipe。',
              };
            }
            const nodes = Array.isArray(readResult?.nodes) ? readResult.nodes : [];
            const planned = buildShotListRecipe(recipeInput, nodes);
            if ('error' in planned) {
              return { ok: false, code: 'INVALID', message: planned.error };
            }
            const editResult = (await bridge.request(
              { action: 'edit', revision, operations: planned.operations },
              { sessionId: targetSessionId },
            )) as Record<string, ToolJson> | null;
            if (editResult && editResult.ok === false) {
              return {
                ok: false,
                code: typeof editResult.code === 'string' ? editResult.code : 'CANVAS_REJECTED',
                message: `画布拒绝了这次操作：${String(editResult.code ?? 'CANVAS_REJECTED')}。`,
                response: editResult as Record<string, unknown>,
              };
            }
            const response: Record<string, unknown> = {
              ...(editResult ?? {}),
              recipe: {
                name: planned.schema ?? 'shot-list',
                shots: planned.count,
                placed: planned.placed as unknown as ToolJson,
                anchorFound: planned.anchorFound,
                ...(planned.schema ? { schema: planned.schema } : {}),
                ...(planned.style ? { style: planned.style } : {}),
                ...(planned.locks ? { locks: planned.locks as unknown as ToolJson } : {}),
                ...(planned.locksPlaced ? { locksPlaced: planned.locksPlaced as unknown as ToolJson } : {}),
                ...(planned.warnings.length > 0 ? { warnings: planned.warnings as unknown as ToolJson } : {}),
                ...(planned.warnings.length > 0
                  ? { hint: 'recipe 有 warnings；请把标题/类型/缺失锚点的修正告诉用户，不要无视。' }
                  : {}),
              },
            };
            // 与 edit 分支同一条纪律：展开完立刻落盘，别等画布那 1.2s 防抖。
            const savePromise = flushCanvasSave(targetSessionId, editResult?.revision);
            const saved = await savePromise;
            if (saved) response.saved = saved;
            return { ok: true, response };
          } catch (error) {
            const code = (error as { code?: string }).code ?? 'CANVAS_BRIDGE_FAILED';
            return {
              ok: false,
              code,
              message: error instanceof Error ? error.message : String(error),
            };
          }
        };

        // guide：按 topic 读使用手册（长尾参数/错误规则，不再塞进工具描述）
        if (args.action === 'guide') {
          const lookup = guideText(typeof args.name === 'string' ? args.name : undefined);
          if ('error' in lookup) {
            return {
              ok: false,
              code: 'UNKNOWN_GUIDE',
              action: 'guide',
              message: lookup.error,
              topics: guideTopics() as unknown as ToolJson,
              hint: 'name 取 overview/edit/read/generation/pipeline/state/job/errors；缺省 overview。',
            };
          }
          return {
            ok: true,
            action: 'guide',
            topic: lookup.topic,
            text: lookup.text,
          };
        }

        // skills: 列出 DSH 当前已装技能（与画布 UI 调 /api/aifisher/skills 同源）
        // P0 输出裁剪：默认只回 name + 80 字 description；detail:"full" 才回完整元数据。
        // P1：返回 references/ 顶层清单（path+bytes）；name 可只查一个技能。
        if (args.action === 'skills') {
          try {
            const requestedName = typeof args.name === 'string' ? args.name.trim() : '';
            const list = (await skillsCatalog.list(skillsCwd)).filter(
              (s) => !requestedName || s.name === requestedName,
            );
            const full = (args as { detail?: unknown }).detail === 'full';
            const skills = await Promise.all(
              list.map(async (s) => {
                let references: Array<{ path: string; bytes: number }> = [];
                try {
                  references = await skillsCatalog.listReferences(s.name, skillsCwd);
                } catch {
                  references = [];
                }
                return full
                  ? {
                      name: s.name,
                      description: s.description,
                      whenToUse: s.whenToUse,
                      source: s.source,
                      provider: s.provider,
                      references,
                    }
                  : {
                      name: s.name,
                      description:
                        s.description.length > 80
                          ? `${s.description.slice(0, 80)}…`
                          : s.description,
                      references,
                    };
              }),
            );
            return {
              ok: true,
              cwd: skillsCwd ?? null,
              skills,
            } as unknown as { ok: boolean } & Record<string, ToolJson>;
          } catch (e) {
            return {
              ok: false,
              code: 'SKILLS_LIST_FAILED',
              error: e instanceof Error ? e.message : String(e),
            };
          }
        }

        // skillLoad: 取某个技能的完整 SKILL.md 正文；带 file 时只读 references/ 下那个文件。
        if (args.action === 'skillLoad') {
          const name = typeof args.name === 'string' ? args.name : '';
          if (!name) {
            return {
              ok: false,
              code: 'MISSING_NAME',
              message: 'skillLoad 需要 name 参数。',
              hint: '先用 action:"skills" 看技能名；例如 {"action":"skillLoad","name":"canvas-film-pipeline"}。',
            };
          }
          try {
            const def = await skillsCatalog.get(name, skillsCwd);
            if (!def) {
              return {
                ok: false,
                code: 'NOT_FOUND',
                message: `技能 "${name}" 不存在。`,
                hint: '先用 action:"skills" 看当前可用的技能名。',
              };
            }
            const file = (args as { file?: unknown }).file;
            if (file !== undefined && file !== null && file !== '') {
              if (typeof file !== 'string') {
                return {
                  ok: false,
                  code: 'SKILL_FILE_INVALID',
                  action: 'skillLoad',
                  message: 'file 必须是字符串（references/ 下的相对路径）。',
                };
              }
              const read = await skillsCatalog.readFile(name, file, skillsCwd);
              if (!read.ok) {
                return {
                  ok: false,
                  code: read.code,
                  action: 'skillLoad',
                  message: read.error,
                  hint: 'file 只能写 references/ 下的相对路径（例如 references/contract-canvas.md），大小上限 80K。',
                  ...(read.bytes !== undefined ? { bytes: read.bytes } : {}),
                  ...(read.limit !== undefined ? { limit: read.limit } : {}),
                };
              }
              return {
                ok: true,
                action: 'skillLoad',
                skill: {
                  name: def.name,
                  description: def.description,
                  source: def.source,
                  provider: def.provider,
                  file: read.path,
                  path: read.absolutePath,
                  bytes: read.bytes,
                  content: read.content,
                },
              };
            }
            let references: Array<{ path: string; bytes: number }> = [];
            try {
              references = await skillsCatalog.listReferences(name, skillsCwd);
            } catch {
              references = [];
            }
            return {
              ok: true,
              skill: {
                name: def.name,
                description: def.description,
                whenToUse: def.whenToUse,
                source: def.source,
                provider: def.provider,
                path: def.path,
                content: def.content ?? '',
                references,
              },
            };
          } catch (e) {
            return {
              ok: false,
              code: 'SKILL_GET_FAILED',
              error: e instanceof Error ? e.message : String(e),
            };
          }
        }

        // ----------------------------------------------------------
        // recipe：一次调用把结构化镜头列表展开成节点（host 端确定性排布）
        // ----------------------------------------------------------
        if (args.action === 'recipe') {
          const expansion = await expandShotList((args as { recipe?: unknown }).recipe, sessionId);
          if (!expansion.ok) {
            return {
              ok: false,
              code: expansion.code,
              action: 'recipe',
              message: expansion.message,
              ...(expansion.response ? { result: expansion.response as unknown as ToolJson } : {}),
            };
          }
          const response = expansion.response;
          if (sessionId) {
            chatHub.noteCanvasAction(sessionId, {
              action: 'recipe',
              ok: true,
              ...(typeof response.operationId === 'string' ? { operationId: response.operationId } : {}),
            });
          }
          return { ok: true, action: 'recipe', result: response as unknown as ToolJson };
        }

        // ----------------------------------------------------------
        // preview：生成结果 → 本机文件路径（视觉回读，不改画布）
        // ----------------------------------------------------------
        if (args.action === 'preview') {
          try {
            const readResult = (await bridge.request({ action: 'read' }, { sessionId })) as {
              nodes?: unknown;
            } | null;
            const rawNodes = Array.isArray(readResult?.nodes) ? readResult.nodes : [];
            const wantedIds = Array.isArray((args as { nodeIds?: unknown }).nodeIds)
              ? (args as { nodeIds: unknown[] }).nodeIds.filter(
                  (item): item is string => typeof item === 'string' && item.length > 0,
                )
              : [];
            const wanted = wantedIds.length ? new Set(wantedIds) : null;
            const selected = wanted
              ? rawNodes.filter((raw) => {
                  if (!raw || typeof raw !== 'object') return false;
                  const id = (raw as { id?: unknown }).id;
                  return typeof id === 'string' && wanted.has(id);
                })
              : rawNodes;
            /**
             * 画布把项目加载进内存时会重新规范化节点（实测/测试都观察到 resultUrl 被剥离，
             * 只剩 id/type/x/y/title/prompt/status），所以内存节点缺结果 URL 时，
             * 回退到该项目最近一次持久化文档里的同名节点补上。
             */
            let projectId = '';
            try {
              const status = bridge.status() as { clients?: Array<{ projectId?: unknown }> };
              const client = Array.isArray(status.clients) ? status.clients[0] : undefined;
              if (client && typeof client.projectId === 'string') projectId = client.projectId;
            } catch {
              /* 取不到 projectId 就只读内存节点 */
            }
            const savedDocument = projectId ? canvasStore.getDocument(projectId) : null;
            const savedNodes = savedDocument && Array.isArray(savedDocument.nodes) ? savedDocument.nodes : [];
            const savedById = new Map<string, Record<string, unknown>>();
            for (const node of savedNodes) {
              if (node && typeof node === 'object' && !Array.isArray(node)) {
                const record = node as Record<string, unknown>;
                if (typeof record.id === 'string') savedById.set(record.id, record);
              }
            }
            const merged = selected.map((raw) => {
              if (!raw || typeof raw !== 'object') return raw;
              const node = raw as Record<string, unknown>;
              const hasResult =
                typeof node.resultUrl === 'string' ||
                (Array.isArray(node.resultUrls) && node.resultUrls.length > 0);
              if (hasResult) return node;
              const stored = typeof node.id === 'string' ? savedById.get(node.id) : undefined;
              if (!stored) return node;
              return {
                ...node,
                ...(typeof stored.resultUrl === 'string' ? { resultUrl: stored.resultUrl } : {}),
                ...(Array.isArray(stored.resultUrls) ? { resultUrls: stored.resultUrls } : {}),
              };
            });
            const files = collectPreviewFiles(merged, (url) => mediaStore.localPathForUrl(url));
            let vision: CanvasVision = 'unknown';
            if (sessionId) {
              try {
                vision = await visionCache.resolveForSession(sessionId, callingAgent);
              } catch {
                vision = 'unknown';
              }
            }
            const imageHint =
              vision === 'supported'
                ? '本模型支持图像输入：图片可用 read_image 打开 media[].path 自评。'
                : vision === 'unsupported'
                  ? '本模型未声明图像输入：不要调用 read_image；把 media[].path 与结果交给用户确认。'
                  : '仅当当前模型支持图像输入时才用 read_image 打开 media[].path；若报 MODEL_DOES_NOT_SUPPORT_IMAGES，把路径交给用户确认。';
            return {
              ok: true,
              action: 'preview',
              result: {
                nodes: files,
                hint: `${imageHint}视频/音频先看 path，需要画面时用 action:"command" 的 media 截帧。preview 不改画布。`,
              } as unknown as ToolJson,
            };
          } catch (error) {
            const code = (error as { code?: string }).code ?? 'CANVAS_BRIDGE_FAILED';
            return {
              ok: false,
              code,
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        // ----------------------------------------------------------
        // v1.59（P1）：项目记忆 / 视觉一致性 / 主动副驾 / 长任务
        //
        // 这四个动作都在 host 侧完成（不经过画布协议）：记忆是文件、锚点是纯计算、
        // 副驾是建议、长任务是一条 host 流水线。只有「改画布」时才用 bridge 下发普通 edit。
        // ----------------------------------------------------------
        const activeProjectId = (): string => {
          try {
            const status = bridge.status() as { clients?: Array<{ projectId?: unknown }> };
            const client = Array.isArray(status.clients) ? status.clients[0] : undefined;
            return client && typeof client.projectId === 'string' ? client.projectId : '';
          } catch {
            return '';
          }
        };
        const anchorList = (projectId: string): AnchorInput[] =>
          projectMemory.get(projectId).anchors.map((anchor) => ({
            nodeId: anchor.nodeId,
            title: anchor.title,
            role: anchor.role,
          }));
        /** 读当前打开的画布节点（副驾/锚点/一致性都要「活」的节点，不是磁盘快照）。 */
        const readLiveNodes = async (): Promise<unknown[]> => {
          const read = (await bridge.request({ action: 'read' }, { sessionId })) as {
            nodes?: unknown;
          } | null;
          return read && Array.isArray(read.nodes) ? read.nodes : [];
        };

        // ----------------------------------------------------------
        // v1.69（P3）：摄影参数 / 定向查询 / 创作进度
        //
        // 三者都在 host 侧完成：参数与进度是文件（刷新/换会话不丢），查询是对一次
        // read 的纯函数过滤（只把命中的几条交给模型）。只有 camera 的 apply/strip
        // 会改画布 —— 写的是提示词，走普通 edit，模型/参数一分不动。
        // ----------------------------------------------------------
        if (args.action === 'camera') {
          const projectId = activeProjectId();
          if (!projectId) {
            return { ok: false, code: 'NO_PROJECT', message: '画布没有打开项目，无法读写摄影参数。' };
          }
          const input = ((args as { camera?: unknown }).camera ?? {}) as Record<string, unknown>;
          const rawOp = typeof input.op === 'string' ? input.op : 'list';
          // P0 兼容：read 是 list 的别名（旧提示/模型的常见写法）。
          const op = rawOp === 'read' ? 'list' : rawOp;
          try {
            if (op === 'list') {
              const config = cameraStore.get(projectId);
              return {
                ok: true,
                action: 'camera',
                result: {
                  config,
                  summary: cameraSummary(config),
                  clause: buildCameraClause(config),
                  catalog: cameraCatalog() as unknown as ToolJson,
                  hint:
                    'body/lens 用 catalog 里的 id（也认中英文名）；set 只存参数，apply 才写进节点提示词。' +
                    '提示词片段是英文光学描述，重复 apply 只替换不叠加。',
                } as unknown as ToolJson,
              };
            }
            if (op === 'set') {
              const saved = await cameraStore.set(projectId, input);
              if ('error' in saved) {
                return { ok: false, code: 'INVALID', action: 'camera', message: saved.error };
              }
              return {
                ok: true,
                action: 'camera',
                result: {
                  config: saved.config,
                  summary: cameraSummary(saved.config),
                  clause: buildCameraClause(saved.config),
                  hint: '参数已存进项目（刷新/换会话不丢）；要写进节点提示词，再调 op:"apply"。',
                } as unknown as ToolJson,
              };
            }
            if (op === 'reset') {
              const config = await cameraStore.reset(projectId);
              return {
                ok: true,
                action: 'camera',
                result: { config, summary: cameraSummary(config) } as unknown as ToolJson,
              };
            }
            if (op === 'apply' || op === 'strip') {
              const config = cameraStore.get(projectId);
              if (op === 'apply' && !config.enabled) {
                return {
                  ok: false,
                  code: 'CAMERA_DISABLED',
                  action: 'camera',
                  message: '这个项目的摄影参数处于关闭状态：先 op:"set" enabled:true 再 apply。',
                };
              }
              const read = (await bridge.request({ action: 'read' }, { sessionId })) as {
                revision?: unknown;
                nodes?: unknown;
              } | null;
              const revision = typeof read?.revision === 'string' ? read.revision : '';
              if (!revision) {
                return { ok: false, code: 'NEED_REVISION', message: '画布没有返回 revision。' };
              }
              const nodes = Array.isArray(read?.nodes) ? read.nodes : [];
              const wanted = Array.isArray((args as { nodeIds?: unknown }).nodeIds)
                ? (args as { nodeIds: unknown[] }).nodeIds.filter(
                    (value): value is string => typeof value === 'string' && value.length > 0,
                  )
                : [];
              const wantedSet = wanted.length > 0 ? new Set(wanted) : null;
              const operations: Array<Record<string, unknown>> = [];
              const applied: Array<{ nodeId: string; title: string }> = [];
              const skipped: Array<{ nodeId: string; title: string; reason: string }> = [];
              const unchanged: string[] = [];
              for (const raw of nodes) {
                if (!raw || typeof raw !== 'object') continue;
                const node = raw as Record<string, unknown>;
                const id = typeof node.id === 'string' ? node.id : '';
                if (!id) continue;
                if (wantedSet && !wantedSet.has(id)) continue;
                const type = String(node.type ?? '').toLowerCase();
                // 不带 nodeIds 时只找「有提示词的生成节点」：Text/Group/Config 不该被写摄影参数
                if (!wantedSet && !['image', 'video'].includes(type)) continue;
                const title = typeof node.title === 'string' && node.title ? node.title : id;
                const prompt = typeof node.prompt === 'string' ? node.prompt : '';
                if (!prompt.trim()) {
                  skipped.push({ nodeId: id, title, reason: '提示词为空，先写提示词再套摄影参数' });
                  continue;
                }
                const next =
                  op === 'apply' ? applyCameraToPrompt(prompt, config) : stripCameraClause(prompt);
                if (next === prompt) {
                  unchanged.push(id);
                  continue;
                }
                operations.push({ kind: 'update', nodeId: id, patch: { prompt: next } });
                applied.push({ nodeId: id, title });
              }
              if (operations.length === 0) {
                return {
                  ok: true,
                  action: 'camera',
                  result: {
                    op,
                    applied: 0,
                    unchanged,
                    skipped,
                    summary: cameraSummary(config),
                    hint:
                      op === 'apply'
                        ? '没有节点需要改写：要么提示词里已经是这一段，要么目标节点没有提示词。'
                        : '没有节点带着相机片段，无需剥离。',
                  } as unknown as ToolJson,
                };
              }
              const editResult = (await bridge.request(
                { action: 'edit', revision, operations },
                { sessionId },
              )) as Record<string, unknown> | null;
              if (editResult && editResult.ok === false) {
                return {
                  ok: false,
                  code: typeof editResult.code === 'string' ? editResult.code : 'CANVAS_REJECTED',
                  action: 'camera',
                  message:
                    '画布拒绝了提示词改写操作（update 只接受 title/prompt/text/x/y；节点在生成中时也会被拒）。',
                };
              }
              const saved = await flushCanvasSave(sessionId, editResult?.revision);
              return {
                ok: true,
                action: 'camera',
                result: {
                  op,
                  applied: applied.length,
                  nodes: applied as unknown as ToolJson,
                  skipped: skipped as unknown as ToolJson,
                  unchanged: unchanged as unknown as ToolJson,
                  summary: cameraSummary(config),
                  saved,
                  hint:
                    op === 'apply'
                      ? '摄影参数已写进这些节点的提示词末尾；生成仍需在画布上点确认（费用授权归用户）。'
                      : '相机片段已从这些提示词里剥掉，其余文字没动。',
                } as unknown as ToolJson,
              };
            }
            return {
              ok: false,
              code: 'INVALID',
              message: `未知 op：${op}（list/set/apply/strip/reset）。`,
            };
          } catch (error) {
            const code = (error as { code?: string }).code ?? 'CAMERA_FAILED';
            return {
              ok: false,
              code,
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (args.action === 'query') {
          try {
            const nodes = await readLiveNodes();
            const outcome = queryCanvas(nodes, (args as { query?: unknown }).query);
            if ('error' in outcome) {
              return { ok: false, code: outcome.code, action: 'query', message: outcome.error };
            }
            return { ok: true, action: 'query', result: outcome as unknown as ToolJson };
          } catch (error) {
            const code = (error as { code?: string }).code ?? 'CANVAS_BRIDGE_FAILED';
            return {
              ok: false,
              code,
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (args.action === 'progress') {
          const projectId = activeProjectId();
          if (!projectId) {
            return { ok: false, code: 'NO_PROJECT', message: '画布没有打开项目，无法读写创作进度。' };
          }
          const input = ((args as { progress?: unknown }).progress ?? {}) as Record<string, unknown>;
          const op = typeof input.op === 'string' ? input.op : 'get';
          try {
            if (op === 'get') {
              const progress = progressStore.get(projectId);
              return {
                ok: true,
                action: 'progress',
                result: {
                  progress,
                  prompt: formatProgressForPrompt(progress),
                  phases: PHASES.map((phase) => ({ phase, label: PHASE_LABELS[phase] })),
                  ...(progress ? {} : { hint: '这个项目还没记进度：op:"set" 给 phase（intake…complete）开始。' }),
                } as unknown as ToolJson,
              };
            }
            if (op === 'clear') {
              const cleared = await progressStore.clear(projectId);
              return { ok: true, action: 'progress', result: { cleared } as unknown as ToolJson };
            }
            if (op === 'set') {
              const saved = await progressStore.set(projectId, input);
              if ('error' in saved) {
                return { ok: false, code: 'INVALID', action: 'progress', message: saved.error };
              }
              const next = nextPhase(saved.progress.phase);
              return {
                ok: true,
                action: 'progress',
                result: {
                  progress: saved.progress,
                  changed: saved.changed,
                  next: next ? { phase: next, label: PHASE_LABELS[next] } : null,
                  prompt: formatProgressForPrompt(saved.progress),
                  hint: '进度会在画布对话的下一回合跟项目记忆一起注入（同一份只注入一次）。',
                } as unknown as ToolJson,
              };
            }
            return { ok: false, code: 'INVALID', message: `未知 op：${op}（get/set/clear）。` };
          } catch (error) {
            return {
              ok: false,
              code: 'PROGRESS_FAILED',
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (args.action === 'spend') {
          const projectId = activeProjectId();
          if (!projectId) {
            return { ok: false, code: 'NO_PROJECT', message: '画布没有打开项目，无法读取生成账本。' };
          }
          const input = ((args as { spend?: unknown }).spend ?? {}) as Record<string, unknown>;
          const op = typeof input.op === 'string' ? input.op : 'summary';
          try {
            if (op === 'set-budget') {
              const saved = spendLedger.setBudget(projectId, input.budgetCny);
              if (!saved.ok) {
                return { ok: false, code: 'INVALID', action: 'spend', message: saved.error };
              }
              return {
                ok: true,
                action: 'spend',
                result: {
                  budgetCny: saved.budgetCny,
                  summary: spendLedger.summarize(projectId, { entries: 8 }),
                } as unknown as ToolJson,
              };
            }
            if (op === 'clear-budget') {
              const saved = spendLedger.setBudget(projectId, null);
              if (!saved.ok) {
                return { ok: false, code: 'INVALID', action: 'spend', message: saved.error };
              }
              return {
                ok: true,
                action: 'spend',
                result: {
                  budgetCny: null,
                  summary: spendLedger.summarize(projectId, { entries: 8 }),
                } as unknown as ToolJson,
              };
            }
            if (op === 'summary' || op === 'entries') {
              const entriesRaw = Number(input.entries);
              const entries = op === 'entries'
                ? Number.isFinite(entriesRaw) && entriesRaw > 0 ? Math.min(50, Math.trunc(entriesRaw)) : 30
                : Number.isFinite(entriesRaw) && entriesRaw > 0 ? Math.min(50, Math.trunc(entriesRaw)) : 10;
              return {
                ok: true,
                action: 'spend',
                result: spendLedger.summarize(projectId, { entries }) as unknown as ToolJson,
              };
            }
            return { ok: false, code: 'INVALID', action: 'spend', message: `未知 op：${op}（summary/entries/set-budget/clear-budget）。` };
          } catch (error) {
            return {
              ok: false,
              code: 'SPEND_FAILED',
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (args.action === 'memory') {
          const projectId = activeProjectId();
          if (!projectId) {
            return { ok: false, code: 'NO_PROJECT', message: '画布没有打开项目，无法读写项目记忆。' };
          }
          const input = ((args as { memory?: unknown }).memory ?? {}) as Record<string, unknown>;
          const op = typeof input.op === 'string' ? input.op : 'list';
          try {
            if (op === 'list') {
              const block = projectMemory.get(projectId);
              const title = canvasStore.getDocument(projectId)?.title;
              return {
                ok: true,
                action: 'memory',
                result: { ...block, prompt: projectMemory.formatForPrompt(projectId, { ...(title ? { title } : {}) }) } as unknown as ToolJson,
              };
            }
            if (op === 'set') {
              const entry = await projectMemory.upsert(projectId, input);
              if (!entry) {
                return {
                  ok: false,
                  code: 'INVALID',
                  message: '记忆需要非空 text；kind 取 style/character/model/param/rule/note，key 用于同类原地更新。',
                };
              }
              return { ok: true, action: 'memory', result: { entry } as unknown as ToolJson };
            }
            if (op === 'remove') {
              const id = typeof input.id === 'string' ? input.id : '';
              const removed = await projectMemory.remove(projectId, id);
              return removed
                ? { ok: true, action: 'memory', result: { removed: id } as unknown as ToolJson }
                : { ok: false, code: 'NOT_FOUND', message: '没有这条记忆。' };
            }
            if (op === 'anchor-add' || op === 'anchor-set' || op === 'anchor-remove') {
              const nodeIds = Array.isArray((args as { nodeIds?: unknown }).nodeIds)
                ? ((args as { nodeIds: unknown[] }).nodeIds.filter(
                    (value): value is string => typeof value === 'string' && value.length > 0,
                  ))
                : [];
              const nodes = await readLiveNodes();
              const titleOf = (id: string): string => {
                const found = nodes.find(
                  (raw) => raw && typeof raw === 'object' && (raw as { id?: unknown }).id === id,
                );
                const title = found ? (found as { title?: unknown }).title : undefined;
                return typeof title === 'string' && title ? title : id;
              };
              const known = new Set(
                nodes.flatMap((raw) => {
                  if (!raw || typeof raw !== 'object') return [];
                  const id = (raw as { id?: unknown }).id;
                  return typeof id === 'string' ? [id] : [];
                }),
              );
              let anchors;
              if (op === 'anchor-remove') {
                anchors = await projectMemory.removeAnchor(projectId, nodeIds[0] ?? '');
              } else if (op === 'anchor-add') {
                if (!nodeIds[0]) {
                  return { ok: false, code: 'INVALID', message: 'anchor-add 需要 nodeIds:[节点 id]。' };
                }
                anchors = await projectMemory.addAnchor(projectId, {
                  nodeId: nodeIds[0],
                  title: typeof input.title === 'string' ? input.title : titleOf(nodeIds[0]),
                  role: input.role,
                });
              } else {
                const raw = Array.isArray(input.anchors)
                  ? (input.anchors as Array<Record<string, unknown>>).map((anchor) => ({
                      nodeId: anchor?.nodeId,
                      title: typeof anchor?.title === 'string' ? anchor.title : titleOf(String(anchor?.nodeId ?? '')),
                      role: anchor?.role,
                    }))
                  : nodeIds.map((id) => ({ nodeId: id, title: titleOf(id), role: input.role }));
                anchors = await projectMemory.setAnchors(projectId, raw, known.size > 0 ? known : undefined);
              }
              if (!anchors) {
                return { ok: false, code: 'INVALID', message: '锚点需要 nodeId，且节点必须在当前画布上。' };
              }
              return {
                ok: true,
                action: 'memory',
                result: {
                  anchors,
                  consistency: coverageReport(nodes, anchors),
                } as unknown as ToolJson,
              };
            }
            return { ok: false, code: 'INVALID', message: `未知 op：${op}（list/set/remove/anchor-add/anchor-set/anchor-remove）。` };
          } catch (error) {
            return {
              ok: false,
              code: 'MEMORY_FAILED',
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (args.action === 'consistency') {
          const projectId = activeProjectId();
          if (!projectId) {
            return { ok: false, code: 'NO_PROJECT', message: '画布没有打开项目，无法核对参考一致性。' };
          }
          const input = ((args as { consistency?: unknown }).consistency ?? {}) as Record<string, unknown>;
          const op = typeof input.op === 'string' ? input.op : 'status';
          try {
            let nodes = await readLiveNodes();
            let operations = 0;
            if (op === 'lock' || op === 'unlock') {
              const anchors = anchorList(projectId);
              if (anchors.length === 0) {
                return {
                  ok: false,
                  code: 'NO_ANCHORS',
                  message: '项目还没有参考锚点：先用 action:"memory" op:"anchor-add" 把角色定妆/画风参考节点设为锚点。',
                };
              }
              const wanted = Array.isArray((args as { nodeIds?: unknown }).nodeIds)
                ? ((args as { nodeIds: unknown[] }).nodeIds.filter(
                    (value): value is string => typeof value === 'string' && value.length > 0,
                  ))
                : undefined;
              const read = (await bridge.request({ action: 'read' }, { sessionId })) as {
                revision?: unknown;
                nodes?: unknown;
              };
              const revision = typeof read?.revision === 'string' ? read.revision : '';
              if (!revision) {
                return { ok: false, code: 'NEED_REVISION', message: '画布没有返回 revision。' };
              }
              const plan =
                op === 'lock'
                  ? planLockOperations(nodes, anchors, wanted)
                  : planUnlockOperations(nodes, anchors, wanted);
              operations = plan.operations.length;
              if (operations > 0) {
                const editResult = (await bridge.request(
                  { action: 'edit', revision, operations: plan.operations },
                  { sessionId },
                )) as Record<string, unknown> | null;
                if (editResult && editResult.ok === false) {
                  return {
                    ok: false,
                    code: typeof editResult.code === 'string' ? editResult.code : 'CANVAS_REJECTED',
                    message: '画布拒绝了参考连线操作。',
                  };
                }
              }
              nodes = await readLiveNodes();
              return {
                ok: true,
                action: 'consistency',
                result: {
                  op,
                  operations,
                  coverage: coverageReport(nodes, anchors),
                } as unknown as ToolJson,
              };
            }
            const anchors = anchorList(projectId);
            return {
              ok: true,
              action: 'consistency',
              result: {
                op: 'status',
                anchors,
                coverage: coverageReport(nodes, anchors),
              } as unknown as ToolJson,
            };
          } catch (error) {
            return {
              ok: false,
              code: 'CONSISTENCY_FAILED',
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (args.action === 'copilot') {
          const projectId = activeProjectId();
          if (!projectId) {
            return { ok: false, code: 'NO_PROJECT', message: '画布没有打开项目。' };
          }
          try {
            const nodes = await readLiveNodes();
            const memory = projectMemory.get(projectId);
            const anchors = anchorList(projectId);
            const openBatches = generationPlans
              .list(projectId)
              .filter((plan) => plan.state === 'pending' || plan.state === 'running').length;
            const openJobs = canvasJobs
              .list(projectId)
              .filter((job) => ['running', 'awaiting-approval', 'waiting'].includes(job.state))
              .map((job) => ({ id: job.id, name: job.name, state: job.state }));
            const suggestions: CopilotSuggestion[] = buildCopilotSuggestions({
              nodes,
              memory,
              openBatches,
              openJobs,
            });
            return {
              ok: true,
              action: 'copilot',
              result: {
                summary: copilotSummary(suggestions),
                suggestions,
                consistency: coverageReport(nodes, anchors),
                memory: {
                  entries: memory.entries.length,
                  anchors: memory.anchors.map((anchor) => anchor.title),
                },
              } as unknown as ToolJson,
            };
          } catch (error) {
            return {
              ok: false,
              code: 'COPILOT_FAILED',
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (args.action === 'job') {
          const input = ((args as { job?: unknown }).job ?? {}) as Record<string, unknown>;
          const op = typeof input.op === 'string' ? input.op : 'create';
          if (op === 'create') {
            /**
             * v1.63：job 也可以直接吃 brief —— 用意图编译器把「一句话做完整短片」
             * 变成 shots，模型不必先自己编一遍镜头清单（硬指标：6 镜 ≤3 轮）。
             * 显式给 shots 时优先用 shots，编译只作为缺省。
             */
            let jobInput = input;
            if (!Array.isArray(input.shots) && typeof input.brief === 'string' && input.brief.trim()) {
              const projectId = activeProjectId();
              const memory = projectId ? projectMemory.get(projectId) : null;
              const compiled = compileIntent(
                {
                  brief: input.brief,
                  ...(input.shotsCount !== undefined ? { shots: input.shotsCount } : {}),
                  ...(input.type !== undefined ? { type: input.type } : {}),
                  ...(input.aspectRatio !== undefined ? { aspectRatio: input.aspectRatio } : {}),
                  ...(input.duration !== undefined ? { duration: input.duration } : {}),
                  ...(input.model !== undefined ? { model: input.model } : {}),
                  ...(input.style !== undefined ? { style: input.style } : {}),
                },
                {
                  style: memory?.entries.filter((entry) => entry.kind === 'style').map((entry) => entry.text),
                  characters: memory?.entries
                    .filter((entry) => entry.kind === 'character')
                    .map((entry) => entry.text),
                  rules: memory?.entries.filter((entry) => entry.kind === 'rule').map((entry) => entry.text),
                  locks: projectId ? assetLibrary.locksFor(projectId) : [],
                },
              );
              if ('error' in compiled) {
                return { ok: false, code: 'INVALID', action: 'job', message: compiled.error };
              }
              jobInput = { ...input, shots: compiled.plan.shots };
            }

            const created = canvasJobs.create(jobInput, {
              sessionId: sessionId ?? 'dsh',
              projectId: activeProjectId(),
            });
            if (created.error) {
              return { ok: false, code: 'INVALID', action: 'job', message: created.error };
            }
            return {
              ok: true,
              action: 'job',
              result: {
                job: created.job,
                hint:
                  '任务在后台跑：建节点 → 锁参考 → 准备批次，然后等你在画布右下角点「确认本批生成与费用」。' +
                  '失败会自动准备重试批次（仍需你确认）；用 action:"job" op:"status" 查进度。',
              } as unknown as ToolJson,
            };
          }
          const projectId = activeProjectId();
          if (op === 'list') {
            return {
              ok: true,
              action: 'job',
              result: { jobs: canvasJobs.list(projectId || undefined) } as unknown as ToolJson,
            };
          }
          const id = typeof input.id === 'string' ? input.id : '';
          if (!id) return { ok: false, code: 'INVALID', message: 'job 需要 id（status/cancel）。' };
          if (op === 'status') {
            const job = canvasJobs.get(id);
            return job
              ? { ok: true, action: 'job', result: { job } as unknown as ToolJson }
              : { ok: false, code: 'NOT_FOUND', message: '没有这个长任务。' };
          }
          if (op === 'cancel') {
            const job = canvasJobs.cancel(id);
            return job
              ? { ok: true, action: 'job', result: { job } as unknown as ToolJson }
              : { ok: false, code: 'NOT_FOUND', message: '没有这个长任务。' };
          }
          return { ok: false, code: 'INVALID', message: `未知 op：${op}（create/list/status/cancel）。` };
        }

        // ----------------------------------------------------------
        // v1.63（P2）：意图编译器 / 质量评估 / 多 agent / 资产库
        //
        // 四项都尽量在 host 侧做确定性计算：编译器不调模型、评估只读文件头、
        // 任务包是纯模板、资产库是 JSON 文件。需要改画布时才走普通 edit。
        // ----------------------------------------------------------
        if (args.action === 'intent') {
          const projectId = activeProjectId();
          const memory = projectId ? projectMemory.get(projectId) : null;
          const input = (args as { intent?: unknown }).intent;
          const intentRecord = isPlainObject(input) ? input : null;
          const op = (() => {
            const value = intentRecord?.op;
            return typeof value === 'string' ? value : 'compile';
          })();
          /**
           * P1：intent 也直接吃 canvas-shots/v1 块（或 shots 为对象数组的块）。
           * compile 校验并回显规范化的 warnings；apply 直接交给 recipe 展开（含 locks→connect）。
           */
          const shotsBlock =
            intentRecord &&
            (intentRecord.schema === 'canvas-shots/v1' ||
              (Array.isArray(intentRecord.shots) && intentRecord.shots.some((item) => isPlainObject(item))));
          if (shotsBlock) {
            const preview = buildShotListRecipe(intentRecord, []);
            if ('error' in preview) {
              return { ok: false, code: 'INVALID', action: 'intent', message: preview.error };
            }
            const blockPlan = {
              brief: typeof intentRecord.brief === 'string' ? intentRecord.brief : '',
              shots: Array.isArray(intentRecord.shots) ? intentRecord.shots : [],
              count: preview.count,
              locks: Array.isArray(intentRecord.locks) ? intentRecord.locks : [],
              style: typeof intentRecord.style === 'string' ? intentRecord.style : '',
              columns: Number.isFinite(Number(intentRecord.columns))
                ? Math.max(1, Math.min(6, Math.trunc(Number(intentRecord.columns))))
                : 3,
              schema: 'canvas-shots/v1',
              warnings: preview.warnings,
              notes: ['按 canvas-shots/v1 直接解析；未调用意图编译器。'],
              missing: [],
            } as unknown as ToolJson;
            if (op !== 'apply') {
              return {
                ok: true,
                action: 'intent',
                result: {
                  plan: blockPlan,
                  hint: 'op:"compile" 只返回校验结果；确认后用 op:"apply" 展开节点（含 locks→connect）。',
                } as unknown as ToolJson,
              };
            }
            const expansion = await expandShotList(intentRecord, sessionId);
            if (!expansion.ok) {
              return {
                ok: false,
                code: expansion.code,
                action: 'intent',
                message: expansion.message,
                ...(expansion.response ? { result: expansion.response as unknown as ToolJson } : {}),
              };
            }
            if (sessionId && typeof expansion.response.operationId === 'string') {
              chatHub.noteCanvasAction(sessionId, {
                action: 'recipe',
                ok: true,
                operationId: expansion.response.operationId,
              });
            }
            return {
              ok: true,
              action: 'intent',
              result: { plan: blockPlan, ...expansion.response } as unknown as ToolJson,
            };
          }
          const compiled = compileIntent(input, {
            style: memory?.entries.filter((entry) => entry.kind === 'style').map((entry) => entry.text),
            characters: memory?.entries.filter((entry) => entry.kind === 'character').map((entry) => entry.text),
            rules: memory?.entries.filter((entry) => entry.kind === 'rule').map((entry) => entry.text),
            locks: projectId ? assetLibrary.locksFor(projectId) : [],
          });
          if ('error' in compiled) {
            return { ok: false, code: 'INVALID', action: 'intent', message: compiled.error };
          }
          const plan = compiled.plan;
          const planJson = plan as unknown as ToolJson;
          if (op !== 'apply') {
            return {
              ok: true,
              action: 'intent',
              result: {
                plan: planJson,
                hint:
                  'op:"compile" 只返回计划，不改画布；确认后用 op:"apply" 一次展开成节点。' +
                  '生成仍需在画布右下角点「确认本批生成与费用」。',
              } as unknown as ToolJson,
            };
          }
          const anchorId =
            typeof (input as { anchorId?: unknown } | null)?.anchorId === 'string'
              ? String((input as { anchorId: string }).anchorId)
              : '';
          const expansion = await expandShotList(
            {
              name: 'shot-list',
              shots: plan.shots,
              columns: plan.columns,
              ...(anchorId ? { anchorId } : {}),
            },
            sessionId,
          );
          if (!expansion.ok) {
            return {
              ok: false,
              code: expansion.code,
              action: 'intent',
              message: expansion.message,
              ...(expansion.response ? { result: expansion.response as unknown as ToolJson } : {}),
            };
          }
          if (sessionId && typeof expansion.response.operationId === 'string') {
            chatHub.noteCanvasAction(sessionId, {
              action: 'recipe',
              ok: true,
              operationId: expansion.response.operationId,
            });
          }
          return {
            ok: true,
            action: 'intent',
            result: { plan: planJson, ...expansion.response } as unknown as ToolJson,
          };
        }

        if (args.action === 'review') {
          const projectId = activeProjectId();
          if (!projectId) {
            return { ok: false, code: 'NO_PROJECT', message: '画布没有打开项目，无法评估。' };
          }
          try {
            const input = ((args as { review?: unknown }).review ?? {}) as Record<string, unknown>;
            const op = typeof input.op === 'string' ? input.op : 'scan';
            const nodes = await readLiveNodes();
            const anchors = anchorList(projectId);
            const coverage = coverageReport(nodes, anchors);
            const report = reviewCanvas({
              nodes,
              uncovered: coverage.uncovered,
              resolvePath: (url) => mediaStore.localPathForUrl(url)?.path ?? null,
            });
            // P0 输出裁剪：最多回 20 条节点问题，summary 保留全量计数。
            const reportJson = trimReviewReport({
              ...report,
              coverage,
            }) as unknown as ToolJson;
            if (op !== 'fix' && input.apply !== true) {
              return {
                ok: true,
                action: 'review',
                result: { report: reportJson } as unknown as ToolJson,
              };
            }
            const prompts = new Map<string, string>();
            for (const raw of nodes) {
              if (!raw || typeof raw !== 'object') continue;
              const node = raw as Record<string, unknown>;
              if (typeof node.id === 'string' && typeof node.prompt === 'string') {
                prompts.set(node.id, node.prompt);
              }
            }
            const fixes = planPromptFixes(report, prompts);
            let applied = 0;
            let receipt: Record<string, unknown> = {};
            if (input.apply === true && fixes.operations.length > 0) {
              const read = (await bridge.request({ action: 'read' }, { sessionId })) as {
                revision?: unknown;
              } | null;
              const revision = typeof read?.revision === 'string' ? read.revision : '';
              if (!revision) {
                return { ok: false, code: 'NEED_REVISION', message: '画布没有返回 revision。' };
              }
              const editResult = (await bridge.request(
                { action: 'edit', revision, operations: fixes.operations },
                { sessionId },
              )) as Record<string, unknown> | null;
              if (editResult && editResult.ok === false) {
                return {
                  ok: false,
                  code: typeof editResult.code === 'string' ? editResult.code : 'CANVAS_REJECTED',
                  action: 'review',
                  message: '画布拒绝了提示词修补操作（update 只接受 title/prompt/text/x/y）。',
                };
              }
              applied = fixes.operations.length;
              receipt = (editResult ?? {}) as Record<string, unknown>;
              await flushCanvasSave(sessionId, editResult?.revision);
            }
            return {
              ok: true,
              action: 'review',
              result: {
                ...receipt,
                report: reportJson,
                fixes: { applied, patches: fixes.patches as unknown as ToolJson },
                hint:
                  input.apply === true
                    ? '已把缺失的固定串追加到提示词末尾（只追加，不重写原文）。'
                    : 'op:"fix" 只给修补计划；带 apply:true 才会写进画布。',
              } as unknown as ToolJson,
            };
          } catch (error) {
            return {
              ok: false,
              code: 'REVIEW_FAILED',
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (args.action === 'assetlibrary') {
          const projectId = activeProjectId();
          if (!projectId) {
            return { ok: false, code: 'NO_PROJECT', message: '画布没有打开项目，无法读写资产库。' };
          }
          const input = ((args as { assetlibrary?: unknown }).assetlibrary ?? {}) as Record<string, unknown>;
          const op = typeof input.op === 'string' ? input.op : 'list';
          try {
            if (op === 'list') {
              return {
                ok: true,
                action: 'assetlibrary',
                result: {
                  entries: assetLibrary.list(projectId) as unknown as ToolJson,
                  summary: assetLibrary.summary(projectId) as unknown as ToolJson,
                  anchors: assetLibrary.anchorsFor(projectId) as unknown as ToolJson,
                  locks: assetLibrary.locksFor(projectId) as unknown as ToolJson,
                  hint: '资产卡片要能被 intent 自动织进每镜提示词；use 会把已挂定妆节点的资产登记成参考锚点并锁到镜头上。',
                } as unknown as ToolJson,
              };
            }
            if (op === 'add' || op === 'update') {
              const entry = await assetLibrary.upsert(projectId, input);
              return entry
                ? { ok: true, action: 'assetlibrary', result: { entry: entry as unknown as ToolJson } as unknown as ToolJson }
                : {
                    ok: false,
                    code: 'INVALID',
                    message: '资产需要 name（kind 取 character/scene/prop/style）；同名同类型原地更新，满了要删旧条目。',
                  };
            }
            if (op === 'remove') {
              const id = typeof input.id === 'string' ? input.id : '';
              const removed = await assetLibrary.remove(projectId, id);
              return removed
                ? { ok: true, action: 'assetlibrary', result: { removed: id } as unknown as ToolJson }
                : { ok: false, code: 'NOT_FOUND', message: '没有这条资产。' };
            }
            if (op === 'link') {
              const id = typeof input.id === 'string' ? input.id : '';
              const nodeId = typeof input.nodeId === 'string' && input.nodeId ? input.nodeId : null;
              const entry = await assetLibrary.setNode(projectId, id, nodeId);
              return entry
                ? { ok: true, action: 'assetlibrary', result: { entry: entry as unknown as ToolJson } as unknown as ToolJson }
                : { ok: false, code: 'NOT_FOUND', message: '没有这条资产。' };
            }
            if (op === 'import') {
              const locks = Array.isArray(input.locks) ? input.locks : [];
              const saved: unknown[] = [];
              const rejected: Array<{ index: number; reason: string }> = [];
              for (let index = 0; index < locks.length; index += 1) {
                const entry = await assetLibrary.upsert(projectId, locks[index]);
                if (entry) saved.push(entry);
                else rejected.push({ index, reason: '缺 name 或超过每项目上限' });
              }
              return {
                ok: true,
                action: 'assetlibrary',
                result: { entries: saved, rejected } as unknown as ToolJson,
              };
            }
            if (op === 'use') {
              const id = typeof input.id === 'string' ? input.id : '';
              const entry = assetLibrary.get(projectId, id);
              if (!entry) return { ok: false, code: 'NOT_FOUND', message: '没有这条资产。' };
              if (!entry.nodeId) {
                return {
                  ok: false,
                  code: 'NEED_NODE',
                  message:
                    '这条资产没有挂画布节点：先 op:"link" 把定妆/定版节点绑上，或把锁定串写进提示词（intent 会自动织入）。',
                };
              }
              let nodes = await readLiveNodes();
              const known = new Set(
                nodes.flatMap((raw) => {
                  if (!raw || typeof raw !== 'object') return [];
                  const value = (raw as { id?: unknown }).id;
                  return typeof value === 'string' ? [value] : [];
                }),
              );
              if (known.size > 0 && !known.has(entry.nodeId)) {
                return {
                  ok: false,
                  code: 'NODE_GONE',
                  message: `资产「${entry.name}」绑的节点 ${entry.nodeId} 不在当前画布上，重新 link 一个定妆节点。`,
                };
              }
              const anchors = await projectMemory.addAnchor(projectId, {
                nodeId: entry.nodeId,
                title: entry.name,
                role: entry.kind === 'character' ? 'character' : entry.kind === 'style' ? 'style' : 'prop',
              });
              if (!anchors) {
                return { ok: false, code: 'INVALID', message: '锚点需要有效 nodeId。' };
              }
              const anchorInputs = anchorList(projectId);
              const read = (await bridge.request({ action: 'read' }, { sessionId })) as {
                revision?: unknown;
                nodes?: unknown;
              } | null;
              const revision = typeof read?.revision === 'string' ? read.revision : '';
              if (!revision) return { ok: false, code: 'NEED_REVISION', message: '画布没有返回 revision。' };
              const wanted = Array.isArray((args as { nodeIds?: unknown }).nodeIds)
                ? (args as { nodeIds: unknown[] }).nodeIds.filter(
                    (value): value is string => typeof value === 'string' && value.length > 0,
                  )
                : undefined;
              const plan = planLockOperations(nodes, anchorInputs, wanted);
              if (plan.operations.length > 0) {
                const editResult = (await bridge.request(
                  { action: 'edit', revision, operations: plan.operations },
                  { sessionId },
                )) as Record<string, unknown> | null;
                if (editResult && editResult.ok === false) {
                  return {
                    ok: false,
                    code: typeof editResult.code === 'string' ? editResult.code : 'CANVAS_REJECTED',
                    message: '画布拒绝了参考连线操作。',
                  };
                }
                await flushCanvasSave(sessionId, editResult?.revision);
                nodes = await readLiveNodes();
              }
              return {
                ok: true,
                action: 'assetlibrary',
                result: {
                  op,
                  entry: entry as unknown as ToolJson,
                  operations: plan.operations.length,
                  coverage: coverageReport(nodes, anchorInputs) as unknown as ToolJson,
                } as unknown as ToolJson,
              };
            }
            return {
              ok: false,
              code: 'INVALID',
              message: `未知 op：${op}（list/add/update/remove/link/import/use）。`,
            };
          } catch (error) {
            return {
              ok: false,
              code: 'ASSET_LIBRARY_FAILED',
              message: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (args.action === 'crew') {
          const input = ((args as { crew?: unknown }).crew ?? {}) as Record<string, unknown>;
          const op = typeof input.op === 'string' ? input.op : 'plan';
          const projectId = activeProjectId();
          if (op === 'plan') {
            let nodes: unknown[] = [];
            try {
              nodes = await readLiveNodes();
            } catch {
              nodes = [];
            }
            const memory = projectId ? projectMemory.get(projectId) : null;
            const byType: Record<string, number> = {};
            for (const raw of nodes) {
              if (!raw || typeof raw !== 'object') continue;
              const type = String((raw as { type?: unknown }).type ?? 'unknown');
              byType[type] = (byType[type] ?? 0) + 1;
            }
            const planned = planCrew(input, {
              ...(projectId && canvasStore.getDocument(projectId)?.title
                ? { projectTitle: canvasStore.getDocument(projectId)?.title }
                : {}),
              style: (memory?.entries ?? [])
                .filter((entry) => entry.kind === 'style')
                .map((entry) => entry.text)
                .join('；'),
              assets: projectId
                ? assetLibrary.list(projectId).map((entry) => ({ name: entry.name, kind: entry.kind }))
                : [],
              ...(typeof input.shots === 'number' ? { shotCount: input.shots } : {}),
              digest: { nodes: nodes.length, byType },
            });
            if ('error' in planned) {
              return { ok: false, code: 'INVALID', action: 'crew', message: planned.error };
            }
            return {
              ok: true,
              action: 'crew',
              result: {
                plan: planned.plan as unknown as ToolJson,
                hint:
                  '每个 assignment 都是一条可直接派给 DSH 子代理的任务（角色/交付 JSON/边界/压过的上下文）。' +
                  '子代理只能回 JSON，不能提交生成；收回来后用 op:"receive" 校验，再 apply 展开。',
              } as unknown as ToolJson,
            };
          }
          if (op === 'receive') {
            const received = receiveCrew(input);
            if ('error' in received) {
              return { ok: false, code: 'INVALID', action: 'crew', message: received.error };
            }
            const { result } = received;
            const response: Record<string, unknown> = { ...result };
            if (result.acceptedLocks.length > 0 && input.importLocks !== false && projectId) {
              const imported: unknown[] = [];
              for (const lock of result.acceptedLocks) {
                const entry = await assetLibrary.upsert(projectId, lock);
                if (entry) imported.push(entry);
              }
              if (imported.length > 0) response.imported = imported;
            }
            if (result.acceptedShots.length > 0 && input.apply === true) {
              const columns = Number(input.columns);
              const expansion = await expandShotList(
                {
                  name: 'shot-list',
                  shots: result.acceptedShots,
                  ...(Number.isFinite(columns) ? { columns: Math.max(1, Math.min(6, Math.trunc(columns))) } : {}),
                  ...(typeof input.anchorId === 'string' && input.anchorId ? { anchorId: input.anchorId } : {}),
                },
                sessionId,
              );
              if (!expansion.ok) {
                return {
                  ok: false,
                  code: expansion.code,
                  action: 'crew',
                  message: expansion.message,
                  ...(expansion.response ? { result: expansion.response as unknown as ToolJson } : {}),
                };
              }
              Object.assign(response, expansion.response);
            }
            return { ok: true, action: 'crew', result: response as unknown as ToolJson };
          }
          return { ok: false, code: 'INVALID', message: `未知 op：${op}（plan/receive）。` };
        }

        // ----------------------------------------------------------
        // 其余动作交给画布：host 把指令长轮询下发，画布内 controlExecutor 执行后回执
        // ----------------------------------------------------------
        const built = buildCanvasCommand(args as unknown as CanvasToolArgs);
        if (typeof built === 'string') {
          return commandFailure(String(args.action), built) as unknown as {
            ok: boolean;
          } & Record<string, ToolJson>;
        }
        const command = built;
        /**
         * 真正下发的动作名：action:"command" 时取 command.action（media/workflow/product…），
         * 后面的「改完要落盘」「返回快照」都按它判断，而不是按外层那个 'command' 占位符。
         */
        const effectiveAction =
          typeof command.action === 'string' ? command.action : String(args.action);
        /** edit 的已校验 operations（给预读/落位/改动回执共用）。 */
        let editOperations: unknown[] = [];
        /** 编辑前 read 的结果（只用于 ungroup 的组成员回执；其余不保留全文）。 */
        let preEditSnapshot: unknown;
        /** prepareGeneration 的批前预估/软预算告警（P1）。 */
        let spendExtra: Record<string, unknown> | undefined;
        try {
          // P0-b：edit 结构预校验（operationIndex/field/expected/example），别等画布回裸 INVALID。
          if (command.action === 'edit') {
            const validation = validateEditOperations(command.operations);
            if (!validation.ok) {
              return { ok: false, code: 'INVALID', action: 'edit', ...validation.issue };
            }
            command.operations = validation.operations;
            editOperations = validation.operations;
          }

          // P0-b：prepareGeneration 预检（>20 / 已有同批 / 已有异批），避免叠发与无用往返。
          if (command.action === 'prepareGeneration') {
            const nodeIds = Array.isArray(command.nodeIds)
              ? command.nodeIds.filter(
                  (id): id is string => typeof id === 'string' && id.length > 0,
                )
              : [];
            if (nodeIds.length > 20) {
              return {
                ok: false,
                code: 'TOO_MANY_NODES',
                action: 'prepareGeneration',
                message: `一批最多准备 20 个节点，收到 ${nodeIds.length} 个。`,
                count: nodeIds.length,
                max: 20,
                hint: '拆成两批准备，或先用 recipe 落节点，再分批 prepareGeneration。',
              };
            }
            const projectId = activeProjectId();
            if (projectId) {
              const openPlans = generationPlans
                .list(projectId)
                .filter(
                  (plan) =>
                    plan.state === 'running' ||
                    (plan.state === 'pending' && plan.expiresAt > Date.now()),
                );
              const wanted = new Set(nodeIds);
              const same = openPlans.find((plan) => {
                const existing = plan.items.map((item) => item.nodeId);
                return (
                  existing.length === wanted.size &&
                  existing.every((id) => wanted.has(id))
                );
              });
              if (same) {
                return {
                  ok: true,
                  action: 'prepareGeneration',
                  reused: true,
                  result: {
                    reused: true,
                    planId: same.id,
                    state: same.state,
                    revision: same.revision,
                    nodeIds: [...wanted],
                    expiresAt: same.expiresAt,
                    hint: '这批节点已经有待确认/运行中的批次，直接复用现有回执；请用户在画布 UI 确认，不要重复准备。',
                  } as unknown as ToolJson,
                };
              }
              if (openPlans.length > 0) {
                const plan = openPlans[0];
                return {
                  ok: false,
                  code: 'PENDING_BATCH_EXISTS',
                  action: 'prepareGeneration',
                  planId: plan.id,
                  state: plan.state,
                  nodeIds: plan.items.map((item) => item.nodeId),
                  message: `项目里已有待确认/运行中的批次（${plan.id}），结束前不能再叠新批次。`,
                  hint: '先让用户确认/等待现有批次结束，或改用已有批次；不要原样重发 prepareGeneration。',
                  retryable: true,
                };
              }
            }
          }

          /**
           * v1.52：edit 允许不带 revision —— host 先自己读一次补上。
           *
           * 「先 read 拿 revision、再 edit」原本是两次模型往返；现在补 revision 这一步
           * 只在 host ↔ 画布之间发生（毫秒级、不经过模型），模型一次调用就能完成「读+改」。
           * 两次下发之间画布若被改，照旧返回 CONFLICT，模型重试一次即可 —— 语义没变。
           *
           * v1.53：edit 里含 create 时，这一次 read 顺便用于**落位避让**
           * （见 canvas/nodePlacement.ts）—— 新节点不会盖在已有节点上面。
           * P0：undo/prepareGeneration/cancelTask 也走同一套自动补 revision。
           */
          const AUTO_REVISION_ACTIONS = new Set(['edit', 'undo', 'prepareGeneration', 'cancelTask']);
          const needsPlacement =
            command.action === 'edit' &&
            editOperations.some(
              (operation) =>
                operation !== null &&
                typeof operation === 'object' &&
                (operation as { kind?: unknown }).kind === 'create',
            );
          const needsUngroupRead =
            command.action === 'edit' &&
            editOperations.some(
              (operation) =>
                operation !== null &&
                typeof operation === 'object' &&
                (operation as { kind?: unknown }).kind === 'ungroup',
            );
          if (
            AUTO_REVISION_ACTIONS.has(effectiveAction) &&
            (typeof command.revision !== 'string' || needsPlacement || needsUngroupRead)
          ) {
              let readResult: { revision?: unknown; nodes?: unknown; groups?: unknown } | null = null;
              try {
                readResult = (await bridge.request({ action: 'read' }, { sessionId })) as {
                  revision?: unknown;
                  nodes?: unknown;
                  groups?: unknown;
                } | null;
              } catch (error) {
                // 已带 revision 时，落位读失败不该阻塞编辑本身（画布仍会校验 revision）。
                if (typeof command.revision !== 'string') throw error;
              }
              if (typeof command.revision !== 'string') {
                const revision = readResult?.revision;
                if (typeof revision === 'string' && revision) command.revision = revision;
                else
                  return {
                    ok: false,
                    code: 'NEED_REVISION',
                    action: effectiveAction,
                    message: `画布没有返回 revision，无法补全 ${effectiveAction}；请先 action:"read" 再重试。`,
                    hint: '先调用 canvas_control action:"read"（或直接带 revision）再重试一次。',
                  };
              }
              if (needsPlacement && readResult) {
                const nodes = Array.isArray(readResult.nodes) ? readResult.nodes : [];
                command.operations = placeCreateOperations(
                  editOperations,
                  nodes as CanvasPlacementNode[],
                );
                editOperations = Array.isArray(command.operations) ? command.operations : editOperations;
              }
              if (needsUngroupRead && readResult) preEditSnapshot = readResult;
            }

          const result = (await bridge.request(command, { sessionId })) as
            | { ok?: unknown; code?: unknown }
            | null;

          /**
           * 落盘（v1.58）：改动文档的动作执行成功之后，立刻让画布保存一次。
           * 与下面的快照读取**并行**发下去 —— 快照是纯读、保存只认 revision 令牌，
           * 两者互不影响，所以不会多花一次往返的时间。
           */
          const savePromise =
            result &&
            typeof result === 'object' &&
            result.ok !== false &&
            SAVE_AFTER_ACTIONS.has(effectiveAction)
              ? flushCanvasSave(sessionId, (result as { revision?: unknown }).revision)
              : null;

          /**
           * edit 成功回执（P0 输出裁剪）：只回本次改动节点，不再回全量快照。
           *
           * 读失败（画布恰好在忙/超时）不能让已经成功的 edit 变成失败，所以整段吞掉异常。
           */
          if (
            effectiveAction === 'edit' &&
            result &&
            typeof result === 'object' &&
            result.ok !== false
          ) {
            try {
              const snapshot = (await bridge.request({ action: 'read' }, { sessionId })) as unknown;
              if (snapshot && typeof snapshot === 'object') {
                const touched = collectTouchedIds(
                  editOperations,
                  (result as { created?: unknown }).created,
                  preEditSnapshot,
                );
                (result as Record<string, unknown>).snapshot = summarizeEditSnapshot(
                  snapshot,
                  touched,
                  (result as { revision?: unknown }).revision,
                );
              }
            } catch {
              /* 快照失败不影响 edit 结果 */
            }
          }

          // 画布对话面板里跑的工具调用：把动作回执转给面板，让它在消息下面画「画布动作」卡片
          if (sessionId && (effectiveAction === 'edit' || effectiveAction === 'undo')) {
            const receipt = (result ?? {}) as Record<string, unknown>;
            const note: CanvasActionNote = {
              action: effectiveAction,
              ok: receipt.ok !== false,
              ...(typeof receipt.operationId === 'string' ? { operationId: receipt.operationId } : {}),
              ...(typeof receipt.code === 'string' ? { code: receipt.code } : {}),
            };
            chatHub.noteCanvasAction(sessionId, note);
          }
          // 画布明确拒绝（revision 冲突 / NOT_FOUND / 指令无效…）时，把失败提到工具顶层，
          // 让模型一眼看到 ok:false，而不是埋在 result 里被忽略。
          if (result && typeof result === 'object' && result.ok === false) {
            const code = typeof result.code === 'string' ? result.code : 'CANVAS_REJECTED';
            const failure: Record<string, unknown> = {
              ok: false,
              code,
              action: effectiveAction,
              message: `画布拒绝了这次操作：${code}。`,
              result: result as unknown as ToolJson,
            };
            if (effectiveAction === 'edit') {
              failure.opKinds = operationKinds(editOperations);
              failure.hint =
                code === 'CONFLICT'
                  ? '画布在此期间被改过：重新 read 拿最新 revision，检查目标节点仍在后再发。'
                  : code === 'INVALID'
                    ? '结构校验已通过但画布仍拒绝：多半是模型名/参数键与 models 返回不一致，或目标节点在生成中/不存在。先查 models 与节点状态，必要时先 guide name:"edit"。'
                    : '按 code 处理；不要原样重发同一批 operations。';
              if (typeof (result as { revision?: unknown }).revision === 'string') {
                failure.revision = (result as { revision: string }).revision;
              }
            }
            if (code === 'NO_OPEN_CANVAS') {
              failure.hint = '请在画布面板里打开一个项目后再重试；不要连续重试。';
              failure.retryable = false;
              failure.next = '请用户先打开画布并打开项目，再重试。';
            }
            return failure as unknown as { ok: boolean } & Record<string, ToolJson>;
          }
          // P1：批前预估 + 软预算告警（估算账本，不拦截、不授权）。
          if (
            effectiveAction === 'prepareGeneration' &&
            result &&
            typeof result === 'object' &&
            result.ok !== false
          ) {
            const planId = (result as { generationPlanId?: unknown }).generationPlanId;
            const projectId = activeProjectId();
            if (typeof planId === 'string' && planId && projectId) {
              const plan = generationPlans.get(planId);
              const entry = plan ? spendLedger.recordPlan(plan) : null;
              const summary = spendLedger.summarize(projectId, { entries: 5 });
              spendExtra = {
                planId,
                batchEstimatedCny: entry ? entry.estimatedCny : null,
                unknownItems: entry?.unknownItems ?? 0,
                budgetCny: summary.budgetCny,
                spentCny: summary.spentCny,
                pendingCny: summary.pendingCny,
                committedCny: summary.committedCny,
                remainingCny: summary.remainingCny,
                overBudget: summary.overBudget,
                warnings: summary.warnings,
                hint: '批前预估来自本地价目表（未知模型计入 unknownItems）；这是估算账本，不是供应商账单。确认与费用授权仍只在画布 UI。',
              };
            }
          }
          // P0 输出裁剪：models 的参数 JSON 限 ~1.2K 字符（只影响回给模型的回执）。
          if (
            effectiveAction === 'models' &&
            result &&
            typeof result === 'object' &&
            Array.isArray((result as { models?: unknown }).models)
          ) {
            const record = result as { models: Array<Record<string, unknown>> };
            record.models = record.models.map((model) =>
              typeof model.parameters === 'string' && model.parameters.length > 1_200
                ? { ...model, parameters: `${model.parameters.slice(0, 1_200)}…` }
                : model,
            );
          }
          // read 默认减重（正文截断 + 提示 detail:"full"）；detail:"full" 原样返回；
          // view:"digest" 走项目摘要（不含正文，带统计与 hints）。
          const detail = (args as { detail?: unknown }).detail;
          const view = (args as { view?: unknown }).view;
          const saved = savePromise ? await savePromise : null;
          /**
           * digest 的补充段（v1.59）：记忆条数、一致性覆盖率、可执行建议。
           *
           * 放在 digest 里而不是另开一个工具：模型做规划时本来就要先读摘要，
           * 顺手拿到「这个项目记着什么、哪些镜头没锁、当前最该做什么」，省一次往返。
           */
          let digestExtra: Record<string, unknown> | undefined;
          if (view === 'digest' && result && typeof result === 'object') {
            try {
              const rawNodes = (result as { nodes?: unknown }).nodes;
              const nodes = Array.isArray(rawNodes) ? rawNodes : [];
              const projectId = activeProjectId();
              const memory: ProjectMemoryBlock = projectId
                ? projectMemory.get(projectId)
                : { projectId: '', entries: [], anchors: [], updatedAt: '' };
              const anchors: AnchorInput[] = projectId ? anchorList(projectId) : [];
              const coverage = coverageReport(nodes, anchors);
              const suggestions = buildCopilotSuggestions({ nodes, memory });
              // v1.69：摄影参数与创作进度也进摘要 —— 规划时最需要知道的「现在什么状态」
              const cameraConfig = projectId ? cameraStore.get(projectId) : null;
              const progress = projectId ? progressStore.get(projectId) : null;
              const next = progress ? nextPhase(progress.phase) : null;
              digestExtra = {
                projectId: projectId || null,
                memory: {
                  entries: memory.entries.length,
                  anchors: memory.anchors.map((anchor) => anchor.title),
                  hint: '风格/角色/参数用 action:"memory" 写入，下次会话自动注入。',
                },
                assets: projectId ? assetLibrary.summary(projectId) : { entries: 0, byKind: {}, linked: 0 },
                camera: cameraConfig
                  ? {
                      enabled: cameraConfig.enabled,
                      summary: cameraSummary(cameraConfig),
                      hint: '整套参数用 action:"camera" op:"apply" 写进镜头提示词（幂等）。',
                    }
                  : null,
                progress: progress
                  ? {
                      phase: progress.phase,
                      label: PHASE_LABELS[progress.phase],
                      next: next ?? null,
                      approvedPlanChars: progress.approvedPlan.length,
                      approvedNodes: progress.approvedNodeIds.length,
                      referenceNodes: progress.referenceNodeIds.length,
                      hint: '进度与已确认方案用 action:"progress" 读写，画布会话每回合自动带上。',
                    }
                  : null,
                consistency: {
                  shots: coverage.shots,
                  covered: coverage.covered,
                  uncovered: coverage.uncovered.length,
                  summary: coverage.summary,
                },
                copilot: {
                  summary: copilotSummary(suggestions),
                  suggestions: suggestions.map((item) => `${item.level}: ${item.title}`),
                },
              };
            } catch {
              /* 摘要补充失败不影响 digest 本身 */
            }
          }
          const requestedModelType = (args as { type?: unknown }).type;
          const normalizedModelType = normalizeModelType(
            requestedModelType === undefined || requestedModelType === null || requestedModelType === ''
              ? 'Image'
              : requestedModelType,
          );
          const modelNote =
            effectiveAction !== 'models'
              ? undefined
              : requestedModelType === undefined ||
                  requestedModelType === null ||
                  requestedModelType === ''
                ? 'type 未指定，已按 Image 查询。'
                : typeof requestedModelType === 'string' &&
                    normalizedModelType &&
                    requestedModelType !== normalizedModelType
                  ? `type "${requestedModelType}" 已归一化为 "${normalizedModelType}"。`
                  : undefined;
          const readOffset = Number((args as { offset?: unknown }).offset);
          const readLimit = Number((args as { limit?: unknown }).limit);
          return {
            ok: true,
            action: effectiveAction,
            ...(modelNote ? { note: modelNote } : {}),
            ...(spendExtra ? { spend: spendExtra as unknown as ToolJson } : {}),
            // 落盘结果：saved / failed / unknown（见 flushCanvasSave 的注释）。
            // 画布已经改好了才走到这里，所以 ok 仍是 true；`saved:false` 是在告诉模型
            // 「看着改成功了，但盘上没有」——这句话以前没人说得出来。
            ...(saved ? { saved } : {}),
            ...(saved === 'failed'
              ? {
                  message:
                    '画布已经按这次操作改好了，但**保存到磁盘失败**（画布报告 UNCONFIRMED）。' +
                    '请提醒用户在画布里点一次「保存」并核对；不要重复提交同样的编辑。',
                }
              : {}),
            result: summarizeCanvasRead(result, {
              full: detail === 'full',
              digest: view === 'digest',
              ...(Number.isFinite(readOffset) && readOffset > 0 ? { offset: readOffset } : {}),
              ...(Number.isFinite(readLimit) && readLimit > 0 ? { limit: readLimit } : {}),
              ...(digestExtra ? { digestExtra } : {}),
            }) as unknown as ToolJson,
          };
        } catch (error) {
          const code = (error as { code?: string }).code ?? 'CANVAS_BRIDGE_FAILED';
          return {
            ok: false,
            code,
            message: error instanceof Error ? error.message : String(error),
            ...(code === 'NO_OPEN_CANVAS'
              ? {
                  hint: '请在 DSH 侧边栏点开「无限画布」面板，并在画布里新建或打开一个项目，然后重试。',
                  retryable: false,
                  next: '请用户先打开画布并打开项目，再重试；不要连续重试。',
                }
              : {}),
          };
        }
      },
    }),
  );

  ctx.logger?.info?.('[aifisher-canvas] host plugin loaded');
}

// ---------------------------------------------------------------- 纯函数出口（v1.59）
// 回归脚本直接 import lib/index.js 拿这些函数做单测：它们没有 I/O，
// 从产物里 import 可以避免测试去跑 TS（node 的类型剥离不支持无扩展名 import）。
export {
  coverageReport,
  orderShots,
  planLockOperations,
  planUnlockOperations,
  shotNumberFromTitle,
} from './canvas/consistency';
export { buildCopilotSuggestions, copilotSummary } from './canvas/copilot';
export type { CopilotSuggestion } from './canvas/copilot';
export { compileIntent, splitBrief, distributeBeats } from './canvas/intent';
export { planPromptFixes, probeImageFile, reviewCanvas, trimReviewReport } from './canvas/review';
export { planCrew, receiveCrew } from './canvas/crew';
// v1.69（P3）：摄影参数 / 定向查询 / 创作进度的纯函数出口（回归直接 import 产物）
export {
  APERTURES,
  CAMERA_BODIES,
  CINEMA_LENSES,
  FOCAL_LENGTHS,
  applyCameraToPrompt,
  buildCameraClause,
  cameraCatalog,
  cameraSummary,
  describeAperture,
  describeFocalLength,
  normalizeCameraInput,
  stripCameraClause,
} from './canvas/camera';
export { queryCanvas } from './canvas/query';
export { PHASE_LABELS, PHASES, formatProgressForPrompt, nextPhase } from './canvas/progress';
// v1.100：视频超分（ZZAI 的 Topaz-Upscale-LowPirce）纯函数出口 ——
// 回归直接 import 产物验「只收一段源视频」的请求体，不必起假端点。
// v1.118 起多导出 `clampSeconds`：MiniMax H3 官方（OW）那族只收 5/10/15 三档，
// 吸附逻辑（7 → 5、11 → 10）由回归直接钉。
export {
  buildChannelRequest,
  clampSeconds,
  isVideoUpscaler,
  upscaleQuality,
  upscaleTargetResolution,
  zzaiVideoProfile,
} from './generation/cloudChannels';
// v1.101：图层拆分（ZZAI 的 Seedream *-layer-decomposition）纯函数出口 ——
// 回归直接 import 产物验「只收一张图 / 档位 auto/1k/1.5k/2k」的请求体，不必起假端点。
export {
  isLayerDecompositionModel,
  layerResultUrls,
  layerStackOf,
  zzaiImageProfile,
  zzaiLayerResolution,
} from './generation/cloudChannels';
// v1.105：GPT Image 2.6 低价版（ZZAI 的 zhenzhen-image-g-v2.6-lowprice）纯函数出口 ——
// 回归直接 import 产物验「顶层 size/resolution/quality/output_format + n=1」的请求体。
export {
  isZzaiGptImageModel,
  ZZAI_GPT_IMAGE_PROFILE,
  zzaiGptImageResolution,
  zzaiImageOutputFormat,
  zzaiImageQuality,
} from './generation/cloudChannels';
// v1.109：MiniMax Speech 2.8 语音合成（ZZAI 的 minimax-speech-2.8-turbo / -hd）纯函数出口 ——
// 回归直接 import 产物验「prompt = 台词 + metadata.voice_id」的请求体、音色表与台词长度区间。
export {
  isZzaiSpeechModel,
  ZZAI_SPEECH_PROFILE,
  ZZAI_SPEECH_VOICES,
  zzaiAudioProfile,
} from './generation/cloudChannels';
// v1.121：Nano Banana（香蕉）七条（ZZAI 的 zhenzhen-image-nb-*）纯函数出口 ——
// 回归直接 import 产物验「档位在 metadata.resolution、比例走顶层 size、n=1、不发 quality/format」。
export {
  isZzaiNanoBananaModel,
  zzaiNanoBananaResolution,
} from './generation/cloudChannels';
// v1.156：VOSR2 4K 图片超分（ZZAI 的 vosr2-image-upscale）纯函数出口 ——
// 回归直接 import 产物验「只发 model + images[1]」的请求体与参数表。
export {
  isZzaiImageUpscaler,
  ZZAI_VOSR2_IMAGE_UPSCALE_PROFILE,
} from './generation/cloudChannels';
// v1.113：H3 系（ZZAI 的 ComfyUI 工作流）提示词规整纯函数出口 ——
// 画布的 `@图1` 落到 node.prompt 是 `{image1}`，上游只承诺 `<Picture n>`；
// 而且这套工作流没有「首帧」参数，选首帧只能在提示词里点名。回归直接 import 验这两件事。
export { applyH3FrameCue, canonicalizeH3PictureMentions } from './generation/cloudChannels';
// v1.161：画布独立窗口（纯函数 / 管理器出口给回归直接 import 产物验证）。
export {
  CANVAS_WINDOW_API_PREFIX,
  CANVAS_WINDOW_COOKIE,
  CANVAS_WINDOW_PAGE_PATH,
  buildCanvasWindowArgs,
  createCanvasWindowManager,
  loadOrCreateCanvasWindowSecret,
  resolveCanvasWindowBrowser,
} from './canvas/canvasWindows';
export type {
  CanvasWindowConfig,
  CanvasWindowOpenResult,
  CanvasWindowPosition,
} from './canvas/canvasWindows';
// v1.161：撕出 / 拖回浮窗的 DataTransfer 协议与主窗口接收器（纯函数出口给回归）。
export {
  CANVAS_WINDOW_DETACHED_EVENT,
  CANVAS_WINDOW_DRAG_FLOAT_MIME,
  CANVAS_WINDOW_DRAG_MAIN_MIME,
  CANVAS_WINDOW_DROP_HINT_ATTR,
  dragEndedOutsideViewport,
  hasCanvasWindowDrag,
  installCanvasWindowDock,
  readCanvasWindowDrag,
  writeCanvasWindowDrag,
} from '../shared/canvasWindowDrag';
export type { CanvasWindowDragPayload } from '../shared/canvasWindowDrag';
// v1.146：百炼 Qwen-Image（异步文生图 3.0/2.1 系列）纯函数出口 ——
// 回归直接 import 产物验「size=宽*高 替代 aspect_ratio/resolution、n 夹 1–6、content 只一个 text」。
export {
  isQwenImageAsyncModel,
  qwenImageCount,
  qwenImageSize,
  dashscopeImageProfile,
} from './generation/cloudChannels';
// v1.159：百炼可灵 v4 图像 + Vidu i2.5 FOS 纯函数出口 ——
// 回归直接 import 产物验「v4 的 result_type/series_amount 与 2k–8k 词表」和
// 「Vidu 的 size 折像素（16 倍数 / 最长边 / 像素区间）、n≤10、画质与背景词表」。
export {
  isKlingV4ImageModel,
  klingV4ImageResolution,
  klingV4ImageAspectRatio,
  klingV4SeriesAmount,
  KLING_V4_IMAGE_PROFILE,
  isViduI25FosImageModel,
  viduI25ImageSize,
  viduI25ImageCount,
  viduI25ImageQuality,
  viduI25OutputFormat,
  viduI25Background,
  VIDU_I25_FOS_IMAGE_PROFILE,
  dashscopeUploadPolicyUrl,
  uploadDashscopeFile,
  uploadDashscopeReferences,
} from './generation/cloudChannels';
// v1.147：百炼万相3.0 视频（wan3.0-video / -prime）纯函数出口 ——
// 回归直接 import 产物验「media[].type 首帧/尾帧/参考图、resolution 大写 P、audio 开关」。
export { isWan3VideoModel, wan3VideoProfile, dashscopeVideoPath } from './generation/cloudChannels';
// P0（2026-12-15）：画布在场 / 输出裁剪 / 参数错误治理的纯函数出口。
export {
  CANVAS_ACTIONS,
  GUIDE_TOPICS,
  actionSpec,
  actionNames,
  guideTopicNames,
} from './canvas/actionCatalog';
export type { CanvasActionSpec, GuideTopic } from './canvas/actionCatalog';
export { guideText, guideTopics } from './canvas/guide';
export {
  CANVAS_MODE_ORDER,
  CANVAS_MODE_SECTION,
  buildCanvasModeText,
  createVisionCache,
} from './canvas/canvasMode';
export { DOCK_PRESENCE_TTL_MS, createCanvasSessions } from './canvas/canvasSessions';
export {
  collectTouchedIds,
  operationKinds,
  validateEditOperations,
  EDIT_OPERATION_KINDS,
} from './canvas/editDiagnostics';
export {
  DIGEST_NODE_LIMIT,
  READ_NODE_LIMIT,
  compactCanvasNode,
  summarizeCanvasRead,
  summarizeEditSnapshot,
} from './canvas/readSummary';
export {
  GENERATION_EVENT_MAX_CHARS,
  formatGenerationBatch,
} from './canvas/generationEvents';
export { normalizeModelType } from './canvas/commandMapping';
export {
  CANVAS_TOOL_REMINDER,
  isCanvasIntentText,
  parseSimpleAddImages,
  previousTurnInfo,
  shouldRemindCanvasTool,
} from './canvas/canvasReminder';
export { createSpendLedger } from './canvas/spendLedger';
export { buildShotListRecipe } from './canvas/recipe';
export { createCanvasBridge } from './canvas/agentBridge';
export {
  MAX_SKILL_REFERENCES,
  SKILL_FILE_LIMIT_BYTES,
  normalizeSkillReferencePath,
} from './skills/skillsRouter';
