/**
 * 参考仿色（GradeMirror 外挂 CLI）的浏览器侧桥 —— v1.130。
 *
 * 为什么走桥而不是让 vendor 节点直接 fetch：网页里的 `fetch` 由 `window` 统一接管
 * （同源 + 反代），但轮询状态机、超时、错误归一化这些不该出现在 vendor 补丁的模板字符串里
 * ——那边一改就要重建 vendor，这里改只影响 client 产物。
 *
 * 契约（对节点卡）：
 *   run() 立刻返回，不阻塞界面；进度/reuslt 全走回调：
 *     onState({message})  一句话进度，节点卡写进自己的数据字段显示
 *     onDone({url})       图片已经进了项目素材库，URL 可直接给 <img>
 *     onError({message})  失败原因（含 host 的 code 与 CLI 原始输出尾行）
 */
export interface GradeMirrorRunOptions {
  nodeId: string;
  projectId?: string;
  sourceUrl: string;
  referenceUrl: string;
  mode?: 'fast' | 'fine';
  backend?: 'cpu' | 'gpu';
  alpha?: number;
  onState?: (state: { jobId: string; message: string }) => void;
  onDone: (result: { url: string; jobId: string; elapsedMs?: number }) => void;
  onError: (error: { message: string; jobId?: string; code?: string }) => void;
}

interface GradeMirrorJob {
  id: string;
  state: 'running' | 'succeeded' | 'failed' | 'cancelled';
  message?: string;
  error?: string;
  detail?: string;
  url?: string;
  elapsedMs?: number;
}

interface GradeMirrorBridge {
  run(options: GradeMirrorRunOptions): void;
  cancel(jobId: string): Promise<void>;
  status(): Promise<unknown>;
}

const API = '/api/aifisher/canvas/grademirror';
/** 轮询间隔：CPU 快速仿色 9 分钟起步，1.5s 一次足够，也不会把 host 打满。 */
const POLL_MS = 1500;
/** 兜底轮询上限：host 自己有 timeoutMs，这里只是防止页面挂着永不回收。 */
const POLL_MAX_MS = 60 * 60 * 1000;

const timers = new Map<string, ReturnType<typeof setTimeout>>();

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return { error: text.slice(0, 400) };
  }
}

function errorMessageOf(body: Record<string, unknown>, fallback: string): string {
  const detail = typeof body.detail === 'string' && body.detail ? `（${body.detail}）` : '';
  if (typeof body.error === 'string' && body.error) return `${body.error}${detail}`;
  return fallback;
}

function startPolling(
  jobId: string,
  options: GradeMirrorRunOptions,
  startedAt: number,
  lastMessage: string,
): void {
  const tick = async () => {
    if (Date.now() - startedAt > POLL_MAX_MS) {
      timers.delete(jobId);
      options.onError({ jobId, message: '等了 60 分钟还没结果，已停止等待（作业可能还在跑，刷新页面会清掉这条）。', code: 'GRADEMIRROR_POLL_TIMEOUT' });
      return;
    }
    try {
      const response = await fetch(`${API}/jobs/${encodeURIComponent(jobId)}`, { method: 'GET' });
      const body = await readJson(response);
      if (!response.ok) {
        timers.delete(jobId);
        options.onError({ jobId, message: errorMessageOf(body, `查询仿色作业失败（HTTP ${response.status}）`), code: 'GRADEMIRROR_JOB_MISSING' });
        return;
      }
      const job = body as unknown as GradeMirrorJob;
      const message = typeof job.message === 'string' ? job.message : '';
      if (message && message !== lastMessage) options.onState?.({ jobId, message });
      if (job.state === 'succeeded' && typeof job.url === 'string') {
        timers.delete(jobId);
        options.onDone({ url: job.url, jobId, ...(typeof job.elapsedMs === 'number' ? { elapsedMs: job.elapsedMs } : {}) });
        return;
      }
      if (job.state === 'failed' || job.state === 'cancelled') {
        timers.delete(jobId);
        options.onError({
          jobId,
          message:
            (typeof job.error === 'string' && job.error) ||
            (job.state === 'cancelled' ? '已取消。' : '仿色失败。'),
          code: job.state === 'cancelled' ? 'GRADEMIRROR_CANCELLED' : 'GRADEMIRROR_FAILED',
        });
        return;
      }
      timers.set(jobId, setTimeout(tick, POLL_MS));
    } catch (error) {
      timers.delete(jobId);
      options.onError({
        jobId,
        message: `连不上本机服务：${error instanceof Error ? error.message : String(error)}`,
        code: 'GRADEMIRROR_OFFLINE',
      });
    }
  };
  timers.set(jobId, setTimeout(tick, POLL_MS));
}

/** 起一次仿色：POST 拿到 jobId 就交给轮询，回调全部异步。 */
async function runFit(options: GradeMirrorRunOptions): Promise<void> {
  if (!options.sourceUrl || !options.referenceUrl) {
    options.onError({ message: '原片和参考都要有图（前两个输入口）。', code: 'GRADEMIRROR_MISSING_INPUT' });
    return;
  }
  const startedAt = Date.now();
  try {
    const response = await fetch(`${API}/fit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: options.projectId,
        nodeId: options.nodeId,
        sourceUrl: options.sourceUrl,
        referenceUrl: options.referenceUrl,
        ...(options.mode ? { mode: options.mode } : {}),
        ...(options.backend ? { backend: options.backend } : {}),
        ...(typeof options.alpha === 'number' ? { alpha: options.alpha } : {}),
      }),
    });
    const body = await readJson(response);
    if (!response.ok) {
      options.onError({
        message: errorMessageOf(body, `起不了仿色（HTTP ${response.status}）`),
        ...(typeof body.code === 'string' ? { code: body.code } : {}),
      });
      return;
    }
    const jobId = typeof body.jobId === 'string' ? body.jobId : '';
    if (!jobId) {
      options.onError({ message: '本机服务没有回作业号。', code: 'GRADEMIRROR_NO_JOB' });
      return;
    }
    const first = typeof body.state === 'string' ? body.state : 'running';
    options.onState?.({ jobId, message: first === 'running' ? '已交给 GradeMirror…' : '处理中…' });
    startPolling(jobId, options, startedAt, '已交给 GradeMirror…');
  } catch (error) {
    options.onError({
      message: `连不上本机服务：${error instanceof Error ? error.message : String(error)}`,
      code: 'GRADEMIRROR_OFFLINE',
    });
  }
}

/** 挂到 window：vendor 补丁的节点卡只认这个入口（与合成器桥同一惯例）。 */
export function installGradeMirrorBridge(): { dispose: () => void } {
  const holder = window as unknown as { __FISHERAI_GRADEMIRROR__?: GradeMirrorBridge };
  const previous = holder.__FISHERAI_GRADEMIRROR__;
  const bridge: GradeMirrorBridge = {
    run: (options) => {
      void runFit(options);
    },
    cancel: async (jobId) => {
      const timer = timers.get(jobId);
      if (timer) {
        clearTimeout(timer);
        timers.delete(jobId);
      }
      try {
        await fetch(`${API}/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
      } catch {
        /* 连不上就算了：作业本来就可能会被 host 的超时收掉 */
      }
    },
    status: async () => {
      try {
        const response = await fetch(API, { method: 'GET' });
        return await readJson(response);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
  holder.__FISHERAI_GRADEMIRROR__ = bridge;
  try {
    console.info('[dsh-aifisher-canvas] 参考仿色桥已就绪（window.__FISHERAI_GRADEMIRROR__）');
  } catch {
    // 控制台不可用不影响功能
  }
  return {
    dispose() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      if (holder.__FISHERAI_GRADEMIRROR__ !== bridge) return;
      if (previous) holder.__FISHERAI_GRADEMIRROR__ = previous;
      else delete holder.__FISHERAI_GRADEMIRROR__;
    },
  };
}
