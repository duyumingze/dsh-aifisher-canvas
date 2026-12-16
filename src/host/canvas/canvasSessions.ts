/**
 * 画布右侧栏的会话在场登记（P0-1）。
 *
 * 背景：画布右侧栏渲染的是 DSH 原生会话，但「这个会话正在画布面板里」以前没有任何
 * 共享事实——`hub.isCanvasSession` 只认 10 月的旧面板存档。于是 39 个调过
 * canvas_control 的原生会话一个都没收到画布上下文，换模型更不会重新锚定。
 *
 * 这里维护 `sessionId → { projectId, updatedAt }`：
 *   - client 的 CanvasChatDock 挂载/换会话/换项目时 PUT 一次，之后 60s 心跳；
 *   - host 持久化到 `<数据目录>/canvas-dock-sessions.json`，TTL 12h；
 *   - 会话判定 = 旧 hub ∪ 这里的在场记录 ∪ session.header.agentPreset === 'aifisher-canvas'。
 *
 * 只存会话 id / 项目 id / 时间，不存正文、不存密钥。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DOCK_PRESENCE_TTL_MS = 12 * 60 * 60_000;

interface PresenceFile {
  version: 1;
  sessions: Record<string, { projectId?: string; updatedAt: number }>;
}

export interface CanvasSessionsOptions {
  /** 落盘路径；缺省 `<数据目录>/canvas-dock-sessions.json`（由调用方传）。 */
  filePath: string;
  ttlMs?: number;
  now?: () => number;
}

export function defaultDockPresencePath(dataDir: string): string {
  return join(dataDir, 'canvas-dock-sessions.json');
}

export function createCanvasSessions(options: CanvasSessionsOptions) {
  const filePath = options.filePath;
  const ttlMs = Math.max(60_000, options.ttlMs ?? DOCK_PRESENCE_TTL_MS);
  const now = options.now ?? (() => Date.now());
  let data: PresenceFile = load();

  function load(): PresenceFile {
    try {
      if (!existsSync(filePath)) return { version: 1, sessions: {} };
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PresenceFile>;
      const sessions: PresenceFile['sessions'] = {};
      const cutoff = now() - ttlMs;
      for (const [sessionId, raw] of Object.entries(parsed.sessions ?? {})) {
        if (!sessionId || !raw || typeof raw !== 'object') continue;
        const updatedAt = Number(raw.updatedAt);
        if (!Number.isFinite(updatedAt) || updatedAt < cutoff) continue;
        sessions[sessionId] = {
          ...(typeof raw.projectId === 'string' && raw.projectId ? { projectId: raw.projectId } : {}),
          updatedAt,
        };
      }
      return { version: 1, sessions };
    } catch {
      return { version: 1, sessions: {} };
    }
  }

  function prune(): void {
    const cutoff = now() - ttlMs;
    for (const [sessionId, entry] of Object.entries(data.sessions)) {
      if (!entry || entry.updatedAt < cutoff) delete data.sessions[sessionId];
    }
  }

  function persist(): void {
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const temp = `${filePath}.tmp`;
      writeFileSync(temp, `${JSON.stringify({ version: 1, sessions: data.sessions }, null, 2)}\n`, 'utf8');
      renameSync(temp, filePath);
    } catch {
      // 在场记录是锦上添花：盘写不进去也不能影响画布本身。
    }
  }

  function activeEntry(sessionId: string): PresenceFile['sessions'][string] | undefined {
    if (typeof sessionId !== 'string' || !sessionId) return undefined;
    const entry = data.sessions[sessionId];
    return entry && entry.updatedAt + ttlMs > now() ? entry : undefined;
  }

  return {
    filePath,

    /** 登记/续期一个画布会话。projectId 缺省时保留上一次已知项目。 */
    touch(sessionId: string, projectId?: unknown): { sessionId: string; projectId?: string; updatedAt: number } | null {
      const id = typeof sessionId === 'string' ? sessionId.trim() : '';
      if (!id || id.length > 200) return null;
      prune();
      const project = typeof projectId === 'string' ? projectId.trim().slice(0, 200) : '';
      const previous = data.sessions[id];
      const nextProject = project || previous?.projectId;
      const entry = {
        ...(nextProject ? { projectId: nextProject } : {}),
        updatedAt: now(),
      };
      data.sessions[id] = entry;
      persist();
      return {
        sessionId: id,
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        updatedAt: entry.updatedAt,
      };
    },

    /** 卸载/退出时移除；返回是否真的删掉了。 */
    remove(sessionId: string): boolean {
      if (typeof sessionId !== 'string' || !sessionId) return false;
      const existed = Object.prototype.hasOwnProperty.call(data.sessions, sessionId);
      if (existed) {
        delete data.sessions[sessionId];
        persist();
      }
      return existed;
    },

    /** 这个会话是否仍在 TTL 内被画布右侧栏持有。 */
    has(sessionId: string): boolean {
      return Boolean(activeEntry(sessionId));
    },

    projectFor(sessionId: string): string {
      return activeEntry(sessionId)?.projectId ?? '';
    },

    /** 诊断用：活跃条数与已登记会话（不含过期项）。 */
    stats(): Record<string, unknown> {
      prune();
      const sessions = Object.entries(data.sessions).map(([sessionId, entry]) => ({
        sessionId,
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        updatedAt: entry.updatedAt,
      }));
      return { count: sessions.length, ttlMs, sessions };
    },
  };
}

export type CanvasSessions = ReturnType<typeof createCanvasSessions>;
