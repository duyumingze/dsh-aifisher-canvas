/**
 * 画布 agent 控制通道（host 半）。
 *
 * 为什么要复用 AIFISHER 的「外部连接」协议：
 *   上游已经有一套完整的「agent ↔ 打开的画布」通道：画布侧的 canvasExternalClient
 *   长轮询后端、把 CanvasActionRequest 交给画布内部的 controlExecutor 执行、再回执结果。
 *   我们只要在 DSH host 上实现**同一套 HTTP 契约**，画布侧代码（vendor 副本）一行不用改，
 *   canvas_control 工具也就自动拿到了 read/edit/undo/focus 乃至 projects/assets/models
 *   这些已经实现好的动作。
 *
 * 端点（上游客户端 canvasExternalClient.ts 的写法，已在 vendor 阶段改写到我们的命名空间）：
 *   POST /api/aifisher/canvas/agent/external/list      → 授权列表（本地单人版恒为空）
 *   POST .../poll                                      → 长轮询取指令（最长 25s，空则 []）
 *   POST .../claim   {requestId}                       → 租约（本地版直接给 {external:false}）
 *   POST .../finish  {requestId}                       → 释放租约（空操作）
 *   POST .../complete{requestId,result}                → 回执结果（唤醒等结果的工具调用）
 *   POST .../heartbeat                                 → 保活
 *   POST .../activate /pair /revoke /release           → 兼容上游 UI 的配对流程（本地版是空操作）
 *
 * v1.161 多窗口（浮窗）改造：
 *   以前这里只有**一个**全局 waiter 和一条全局 queue —— 默认「只有一个画布面板」，
 *   新 poll 会顶掉旧 poll。现在画布可以拆成多个独立窗口，每个页面都有自己的
 *   clientId 并各自长轮询：
 *     - waiter 与收件队列**按 clientId 分开**，多个窗口可以同时挂起 poll，互不打断；
 *     - 指令优先按「会话当前绑定的项目」选窗口；同一项目有多个窗口时，由第一次命中
 *       的窗口（或显式 activate/pair 的窗口）负责，不会每次 poll 都换人；
 *     - 窗口关闭/释放时，它的挂起 poll 立刻回 []，未完成的指令直接失败，不再傻等 30s；
 *     - 没有任何绑定信息（老会话、非画布会话）时仍退回到「最近活跃窗口」，兼容旧行为。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readJsonBody, sendJson } from '../http/httpUtil';

/** 一条待执行指令（与 vendor 侧 CanvasActionRequest 同形，command 由调用方给全）。 */
export interface CanvasActionRequest {
  requestId: string;
  projectId: string;
  sessionId: string;
  command: Record<string, unknown>;
  expiresAt: number;
}

/** 画布侧返回的结果（结构由 canvasControlProtocol 的 CanvasResult 定义）。 */
export type CanvasActionResult = Record<string, unknown>;

interface Waiter {
  resolve: (requests: CanvasActionRequest[]) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ClientEntry {
  clientId: string;
  projectId: string;
  lastSeen: number;
  /** 这个窗口当前挂着的长轮询（每个窗口最多一个）。 */
  waiting: Waiter | null;
  /** 已经派给这个窗口、还没被它的 poll 取走的指令。 */
  inbox: CanvasActionRequest[];
}

interface PendingResult {
  resolve: (result: CanvasActionResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  clientId: string;
}

export interface CanvasBridgeOptions {
  /** 长轮询挂起时长（上游客户端超时 25s，这里略短一点，保证总有响应） */
  pollTimeoutMs?: number;
  /** 工具等待画布回执的默认超时 */
  requestTimeoutMs?: number;
  /**
   * 会话 → 当前绑定项目。由 index.ts 接入 chatHub / dockSessions /
   * presets 的统一判定；拿不到就返回空字符串或 undefined。
   */
  resolveProject?: (sessionId: string) => string | undefined | null;
  /** 一个窗口多久没心跳就不再算「活着」，默认 60s（客户端每 10s 心跳一次）。 */
  clientTtlMs?: number;
  /** 最多保留多少个最近 client，默认 32（超出时淘汰最老的、没有挂起 poll 的）。 */
  clientCap?: number;
}

export interface CanvasBridge {
  handle(
    subPath: string,
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean>;
  /** 让画布执行一条指令并等回执。 */
  request(
    command: Record<string, unknown>,
    options?: { sessionId?: string; timeoutMs?: number; projectId?: string },
  ): Promise<CanvasActionResult>;
  status(): Record<string, unknown>;
}

/** 没有画布在轮询时抛这个，工具据此给出人类可读的提示。 */
export class CanvasNotOpenError extends Error {
  readonly code = 'NO_OPEN_CANVAS';
  constructor(message = '画布没有打开，或没有打开任何项目。') {
    super(message);
  }
}

/** 画布迟迟不回执。 */
export class CanvasTimeoutError extends Error {
  readonly code = 'CANVAS_TIMEOUT';
  constructor(message = '画布在超时时间内没有回执。') {
    super(message);
  }
}

export function createCanvasBridge(options: CanvasBridgeOptions = {}): CanvasBridge {
  const pollTimeoutMs = options.pollTimeoutMs ?? 20_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const clientTtlMs = options.clientTtlMs ?? 60_000;
  const clientCap = options.clientCap ?? 32;

  /** clientId → 最近一次 poll 的信息 + 该窗口自己的 waiter / inbox。 */
  const clients = new Map<string, ClientEntry>();
  /** 最近一次 poll/list/heartbeat 过的 clientId（无项目绑定信息时的兜底）。 */
  let lastClientId: string | null = null;
  /**
   * projectId → 负责这个项目的 clientId。
   *
   * 同一项目在两个窗口里打开时，默认第一个命中的窗口当控制窗口；只有显式的
   * activate/pair，或那个窗口关闭/过期，才会换人。这样长轮询来回切换不会让
   * agent 的连续读取/编辑落到两个不同窗口上。
   */
  const preferredByProject = new Map<string, string>();
  /** 等回执的工具调用。 */
  const pending = new Map<string, PendingResult>();

  function isLive(entry: ClientEntry): boolean {
    return entry.waiting !== null || Date.now() - entry.lastSeen <= clientTtlMs;
  }

  function liveClients(): ClientEntry[] {
    return [...clients.values()].filter(isLive);
  }

  function settleWaiter(entry: ClientEntry, requests: CanvasActionRequest[]): void {
    const waiter = entry.waiting;
    if (!waiter) return;
    entry.waiting = null;
    clearTimeout(waiter.timer);
    waiter.resolve(requests);
  }

  /**
   * 窗口消失 / 被释放：让它挂着的 poll 立刻结束，并把还在等这个窗口回执的工具调用
   * 立刻拒绝；不这样做的话，用户关掉浮窗后 agent 要空等 30 秒才收到超时。
   */
  function dropClient(clientId: string, message = '这个画布窗口已经关闭，未完成的指令已取消。请在仍打开的画布窗口重试。'): void {
    const entry = clients.get(clientId);
    if (!entry) return;
    clients.delete(clientId);
    if (lastClientId === clientId) lastClientId = null;
    for (const [projectId, owner] of preferredByProject) {
      if (owner === clientId) preferredByProject.delete(projectId);
    }
    settleWaiter(entry, []);
    for (const [requestId, waiter] of pending) {
      if (waiter.clientId !== clientId) continue;
      pending.delete(requestId);
      clearTimeout(waiter.timer);
      waiter.reject(new CanvasNotOpenError(message));
    }
  }

  function activeClient(): ClientEntry | null {
    if (lastClientId) {
      const preferred = clients.get(lastClientId);
      if (preferred && isLive(preferred)) return preferred;
    }
    let best: ClientEntry | null = null;
    for (const entry of clients.values()) {
      if (!isLive(entry)) continue;
      if (!best || entry.lastSeen > best.lastSeen) best = entry;
    }
    return best;
  }

  function clientForProject(projectId: string): ClientEntry | null {
    const preferredId = preferredByProject.get(projectId);
    if (preferredId) {
      const preferred = clients.get(preferredId);
      if (preferred && preferred.projectId === projectId && isLive(preferred)) return preferred;
      preferredByProject.delete(projectId);
    }
    let best: ClientEntry | null = null;
    for (const entry of clients.values()) {
      if (entry.projectId !== projectId || !isLive(entry)) continue;
      if (!best || entry.lastSeen > best.lastSeen) best = entry;
    }
    if (!best) return null;
    preferredByProject.set(projectId, best.clientId);
    return best;
  }

  function deliverQueued(entry: ClientEntry): void {
    if (!entry.waiting || entry.inbox.length === 0) return;
    const requests = entry.inbox.splice(0, entry.inbox.length);
    settleWaiter(entry, requests);
  }

  function holdPoll(entry: ClientEntry): Promise<CanvasActionRequest[]> {
    // 同一窗口同一时刻只保留一个挂起的长轮询：新的 poll 到达说明旧的已经断了。
    if (entry.waiting) settleWaiter(entry, []);
    return new Promise<CanvasActionRequest[]>((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          if (entry.waiting === waiter) {
            entry.waiting = null;
            resolve([]);
          }
        }, pollTimeoutMs),
      };
      entry.waiting = waiter;
    });
  }

  async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const body = await readJsonBody(req, 1024 * 1024);
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  }

  function touch(body: Record<string, unknown>): ClientEntry {
    const clientId = typeof body.clientId === 'string' && body.clientId ? body.clientId : 'anonymous';
    const projectId = typeof body.projectId === 'string' ? body.projectId : '';
    let entry = clients.get(clientId);
    if (!entry) {
      entry = { clientId, projectId, lastSeen: 0, waiting: null, inbox: [] };
      clients.set(clientId, entry);
    }
    entry.projectId = projectId;
    entry.lastSeen = Date.now();
    lastClientId = clientId;

    // 只保留最近活跃的若干连接，避免长期运行后无限增长（有挂起 poll 的先不动）。
    if (clients.size > clientCap) {
      const idle = [...clients.values()]
        .filter((candidate) => candidate.waiting === null)
        .sort((a, b) => a.lastSeen - b.lastSeen);
      for (const candidate of idle.slice(0, Math.max(0, clients.size - clientCap))) {
        dropClient(candidate.clientId);
      }
    }
    return entry;
  }

  const bridge: CanvasBridge = {
    async handle(subPath, method, req, res) {
      if (method !== 'POST') {
        // 上游客户端全部用 POST（含 list/refresh）
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const body = await readBody(req);

      switch (subPath) {
        case '/list': {
          touch(body);
          // 本地单人版没有「授权/配对」概念：列表恒空，画布 UI 会显示未配对但不报错
          sendJson(res, 200, []);
          return true;
        }
        case '/heartbeat': {
          touch(body);
          sendJson(res, 200, { ok: true });
          return true;
        }
        case '/poll': {
          const entry = touch(body);
          if (entry.inbox.length > 0) {
            // 这个窗口已经有待执行指令：立即给，不让它挂起。
            sendJson(res, 200, entry.inbox.splice(0, entry.inbox.length));
            return true;
          }
          const requests = await holdPoll(entry);
          sendJson(res, 200, requests);
          return true;
        }
        case '/claim': {
          touch(body);
          // external:false → 画布侧会在执行完后自己 finish（本地版没有外部租约）
          sendJson(res, 200, { external: false });
          return true;
        }
        case '/finish': {
          touch(body);
          sendJson(res, 200, { ok: true });
          return true;
        }
        case '/complete': {
          touch(body);
          const requestId = typeof body.requestId === 'string' ? body.requestId : '';
          const result = (body.result ?? {}) as CanvasActionResult;
          const pendingResult = requestId ? pending.get(requestId) : undefined;
          if (pendingResult && requestId) {
            pending.delete(requestId);
            clearTimeout(pendingResult.timer);
            pendingResult.resolve(result);
          }
          sendJson(res, 200, { ok: true });
          return true;
        }
        case '/activate':
        case '/pair': {
          const entry = touch(body);
          // 显式配对的窗口接管这个项目的控制权（仍保留其它窗口的长轮询）。
          if (entry.projectId) preferredByProject.set(entry.projectId, entry.clientId);
          // 画布 UI 的配对面板需要这几个字段，本地版给一份「无需配对」的答复
          sendJson(res, 200, {
            command: '',
            codexCommand: '',
            desktopCommand: '',
            expiresAt: 0,
          });
          return true;
        }
        case '/revoke':
        case '/release': {
          const clientId = typeof body.clientId === 'string' ? body.clientId : '';
          if (clientId) dropClient(clientId);
          sendJson(res, 200, { ok: true });
          return true;
        }
        default: {
          sendJson(res, 404, { error: `unknown external endpoint: ${subPath}` });
          return true;
        }
      }
    },

    request(command, requestOptions = {}) {
      let projectId =
        typeof requestOptions.projectId === 'string' ? requestOptions.projectId.trim() : '';
      if (!projectId && requestOptions.sessionId && options.resolveProject) {
        try {
          const resolved = options.resolveProject(requestOptions.sessionId);
          projectId = typeof resolved === 'string' ? resolved.trim() : '';
        } catch {
          // 会话/项目解析失败不掀翻工具调用：下面会按旧行为退回最近活跃窗口。
          projectId = '';
        }
      }

      let client: ClientEntry | null = null;
      if (projectId) {
        client = clientForProject(projectId);
        if (!client) {
          if (liveClients().length === 0) throw new CanvasNotOpenError();
          throw new CanvasNotOpenError(
            `画布窗口当前没有打开这个项目（${projectId}）。请在画布里打开它，或者关掉旧的画布窗口后重试。`,
          );
        }
      } else {
        client = activeClient();
        if (!client) throw new CanvasNotOpenError();
      }
      if (!client.projectId) {
        throw new CanvasNotOpenError('画布已打开，但还没有进入任何项目 —— 请先在画布里新建或打开一个项目。');
      }

      const timeoutMs = requestOptions.timeoutMs ?? requestTimeoutMs;
      const request: CanvasActionRequest = {
        requestId: randomUUID(),
        projectId: client.projectId,
        sessionId: requestOptions.sessionId ?? 'dsh',
        command,
        expiresAt: Date.now() + timeoutMs,
      };
      const done = new Promise<CanvasActionResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(request.requestId);
          reject(new CanvasTimeoutError());
        }, timeoutMs);
        pending.set(request.requestId, { resolve, reject, timer, clientId: client.clientId });
      });
      client.inbox.push(request);
      deliverQueued(client);
      return done;
    },

    status() {
      const now = Date.now();
      let queued = 0;
      let waitingPolls = 0;
      for (const entry of clients.values()) {
        queued += entry.inbox.length;
        if (entry.waiting) waitingPolls += 1;
      }
      const preferredClientIds = new Set(preferredByProject.values());
      return {
        clients: [...clients.values()].map((entry) => ({
          clientId: entry.clientId,
          projectId: entry.projectId,
          lastSeen: entry.lastSeen,
          idleMs: now - entry.lastSeen,
          waiting: entry.waiting !== null,
          inbox: entry.inbox.length,
          preferred: preferredClientIds.has(entry.clientId),
        })),
        queued,
        pendingRequests: pending.size,
        waitingPolls,
        polling: waitingPolls > 0,
        preferredProjects: Object.fromEntries(preferredByProject),
      };
    },
  };

  return bridge;
}
