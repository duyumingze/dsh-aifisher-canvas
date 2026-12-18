import type * as ReactTypes from 'react';
import { inspectImage, inspectVideo } from '../media/generationMediaMetadata';
import { mergeImageResultHistory, type ImageResultHistoryNode } from './imageResultHistory';

/**
 * 「重新获取」按钮（dsh-aifisher-canvas）。
 *
 * 异步通道生成很久时，画布等待超时只说明「这次没等到响应」，上游任务通常还在跑。
 * 节点上留着原任务号 + 通道 id，按钮只向 host 查这些记录并下载结果，**绝不重新提交生成**。
 */
interface RefetchNode extends ImageResultHistoryNode {
  id: string;
  type: string;
  projectId?: string;
  prompt?: string;
  generateCount?: number;
  generationTaskId?: string;
  generationTaskChannelId?: string;
  generationTaskModel?: string;
  generationAttemptId?: string;
  generationStartTime?: number;
  generationDurationMs?: number;
  generationRefetching?: boolean;
  [key: string]: unknown;
}

interface RefetchResult extends Record<string, unknown> {
  status?: string;
  type?: string;
  resultUrl?: string;
  resultUrls?: string[];
  layerStack?: unknown;
  taskId?: string;
  channelId?: string;
  message?: string;
  error?: string;
  code?: string;
  taskPending?: boolean;
}

interface RefetchFailure extends Error {
  code?: string;
  taskPending?: boolean;
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const REFETCH_DEADLINE_MS = 40 * 60_000;
const REFETCH_POLL_MS = 2_500;
/** nodeId → 当前进度。只活在内存：页面重载后节点上的旧标记会被组件挂载时清掉。 */
const activeRefetches = new Map<string, string>();

async function buildRefetchSuccessPatch(
  result: RefetchResult,
  node: RefetchNode,
): Promise<Record<string, unknown>> {
  const kind = node.type.toLowerCase();
  const urls = (Array.isArray(result.resultUrls) ? result.resultUrls : [])
    .filter((url): url is string => typeof url === 'string' && Boolean(url.trim()));
  if (!urls.length && typeof result.resultUrl === 'string' && result.resultUrl.trim()) {
    urls.push(result.resultUrl);
  }
  if (!urls.length) {
    throw Object.assign(new Error('通道返回里没有可用的结果素材。'), {
      taskPending: true,
    }) as RefetchFailure;
  }
  const base: Record<string, unknown> = {
    status: 'success',
    errorMessage: undefined,
    networkUrl: null,
    resultUrl: urls[0],
    resultUrls: urls,
    generationStartTime: undefined,
    generationAttemptId: undefined,
    generationDiagnosticCode: undefined,
    // 拿到结果后原任务号就不再需要了；用户下一次重新生成时不会被旧任务号带偏。
    generationTaskId: undefined,
    generationTaskChannelId: undefined,
    generationTaskModel: undefined,
    generationTaskKind: undefined,
    generationProviderName: 'cloud',
    ...(typeof node.generationStartTime === 'number'
      ? { generationDurationMs: Date.now() - node.generationStartTime }
      : {}),
  };
  if (kind === 'image') {
    const history = mergeImageResultHistory(
      {
        resultUrl: node.resultUrl as string | undefined,
        resultUrls: node.resultUrls as string[] | undefined,
      },
      urls,
    );
    const metadata = await inspectImage(urls[0]).catch(() => ({}));
    return {
      ...base,
      ...history,
      ...(result.layerStack ? { layerStack: result.layerStack } : {}),
      ...('resultAspectRatio' in metadata
        ? { resultAspectRatio: metadata.resultAspectRatio }
        : {}),
    };
  }
  if (kind === 'video') {
    const bridge = (
      window as unknown as {
        __FISHERAI_VIDEO_RESULT_HISTORY__?: {
          merge(node: unknown, urls: readonly unknown[]): Record<string, unknown>;
        };
      }
    ).__FISHERAI_VIDEO_RESULT_HISTORY__;
    const history = bridge
      ? bridge.merge(node, urls)
      : { resultUrl: urls[0], resultUrls: urls, currentResultCount: urls.length };
    const metadata = await inspectVideo(urls[0]).catch(() => ({}));
    return {
      ...base,
      ...history,
      lastFrame: undefined,
      resultAspectRatio: undefined,
      naturalWidth: undefined,
      naturalHeight: undefined,
      ...metadata,
    };
  }
  return base;
}

export async function refetchGenerationResult(
  node: RefetchNode,
  options: {
    onProgress?: (message: string) => void;
    fetchImpl?: typeof window.fetch;
    pollMs?: number;
    deadlineMs?: number;
  } = {},
): Promise<Record<string, unknown>> {
  const taskId =
    typeof node.generationTaskId === 'string' ? node.generationTaskId.trim() : '';
  const channelId =
    typeof node.generationTaskChannelId === 'string'
      ? node.generationTaskChannelId.trim()
      : '';
  if (!taskId || !channelId) {
    throw Object.assign(new Error('这个节点上没有可用的原任务号或通道信息。'), {
      taskPending: false,
    }) as RefetchFailure;
  }
  const kind = node.type.toLowerCase();
  if (!['image', 'video', 'audio'].includes(kind)) {
    throw Object.assign(new Error('只有图片、视频、音频节点能用原任务号重新获取。'), {
      taskPending: false,
    }) as RefetchFailure;
  }
  const fetcher = options.fetchImpl ?? window.fetch.bind(window);
  const pollMs = options.pollMs ?? REFETCH_POLL_MS;
  const deadline = Date.now() + (options.deadlineMs ?? REFETCH_DEADLINE_MS);
  let networkFailures = 0;
  for (;;) {
    if (Date.now() > deadline) {
      throw Object.assign(
        new Error('原任务还没有返回结果，任务号已保留，可以稍后再点「重新获取」。'),
        { taskPending: true },
      ) as RefetchFailure;
    }
    let response: Response;
    try {
      response = await fetcher('/api/aifisher/canvas/generation-refetch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind,
          nodeId: node.id,
          projectId: typeof node.projectId === 'string' ? node.projectId : undefined,
          prompt: typeof node.prompt === 'string' ? node.prompt : undefined,
          generateCount: typeof node.generateCount === 'number' ? node.generateCount : undefined,
          taskId,
          channelId,
          model:
            (typeof node.generationTaskModel === 'string' && node.generationTaskModel) ||
            (typeof node.imageModel === 'string' ? node.imageModel : '') ||
            (typeof node.videoModel === 'string' ? node.videoModel : '') ||
            (typeof node.audioModel === 'string' ? node.audioModel : ''),
        }),
      });
      networkFailures = 0;
    } catch (cause) {
      networkFailures += 1;
      if (networkFailures >= 5) {
        throw Object.assign(
          new Error(
            `连接画布后端失败：${cause instanceof Error ? cause.message : String(cause)}（任务号已保留，可以稍后再点）`,
          ),
          { taskPending: true },
        ) as RefetchFailure;
      }
      options.onProgress?.('查询连接中断，正在重试…');
      await sleep(pollMs);
      continue;
    }
    const result = (await response.json().catch(() => null)) as RefetchResult | null;
    if (response.status === 202 || result?.status === 'pending') {
      options.onProgress?.(
        typeof result?.message === 'string' && result.message
          ? result.message
          : '原任务还在生成，继续等待…',
      );
      await sleep(pollMs);
      continue;
    }
    if (!response.ok) {
      const failure = Object.assign(
        new Error(
          typeof result?.error === 'string' && result.error
            ? result.error
            : `重新获取失败（HTTP ${response.status}）。`,
        ),
        {
          code: typeof result?.code === 'string' ? result.code : undefined,
          taskPending: result?.taskPending !== false,
        },
      ) as RefetchFailure;
      throw failure;
    }
    if (!result || typeof result !== 'object') {
      throw Object.assign(new Error('重新获取返回格式不对。'), {
        taskPending: true,
      }) as RefetchFailure;
    }
    return buildRefetchSuccessPatch(result, node);
  }
}

export function CanvasGenerationRefetchButton(input: {
  React: Pick<typeof ReactTypes, 'createElement' | 'useState' | 'useEffect'>;
  node: RefetchNode;
  onUpdate: (id: string, patch: any) => void;
}) {
  const { React, node, onUpdate } = input;
  const [progress, setProgress] = React.useState(() => activeRefetches.get(node.id) ?? '');
  const taskId =
    typeof node.generationTaskId === 'string' && node.generationTaskId.trim()
      ? node.generationTaskId.trim()
      : '';
  const busy = node.generationRefetching === true || activeRefetches.has(node.id);
  // 刷新页面后不可能还有内存里的轮询在跑：挂载时清掉残留标记，避免生成按钮被永久禁用。
  React.useEffect(() => {
    if (!activeRefetches.has(node.id) && node.generationRefetching === true) {
      onUpdate(node.id, { generationRefetching: undefined });
    }
  }, [node.id, node.generationRefetching]);
  if (!taskId) return null;

  const handleClick = async (event: { stopPropagation?: () => void; preventDefault?: () => void }) => {
    event.stopPropagation?.();
    event.preventDefault?.();
    if (busy) return;
    activeRefetches.set(node.id, '正在查询原任务…');
    onUpdate(node.id, { generationRefetching: true });
    setProgress('正在查询原任务…');
    try {
      const patch = await refetchGenerationResult(node, {
        onProgress: (message) => {
          activeRefetches.set(node.id, message);
          setProgress(message);
        },
      });
      activeRefetches.delete(node.id);
      onUpdate(node.id, { ...patch, generationRefetching: undefined });
      setProgress('');
    } catch (cause) {
      const failure = cause as RefetchFailure;
      const message =
        failure instanceof Error ? failure.message : String(failure);
      const keepTask = failure.taskPending !== false;
      activeRefetches.delete(node.id);
      onUpdate(node.id, {
        status: 'error',
        errorMessage: `重新获取失败：${message}`,
        generationRefetching: undefined,
        ...(keepTask
          ? {}
          : {
              generationTaskId: undefined,
              generationTaskChannelId: undefined,
              generationTaskModel: undefined,
              generationTaskKind: undefined,
            }),
      });
      setProgress('');
    }
  };

  return React.createElement(
    'div',
    {
      'data-fisherai-generation-refetch': 'true',
      className: 'flex items-center gap-1.5 flex-wrap mt-1.5',
      onPointerDown: (event: { stopPropagation?: () => void }) => event.stopPropagation?.(),
      onClick: (event: { stopPropagation?: () => void }) => event.stopPropagation?.(),
    },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-fisherai-generation-refetch-button': 'true',
        disabled: busy,
        title: `原任务号：${taskId}（只查询原任务，不会重新生成或扣费）`,
        onClick: handleClick,
        className:
          'px-2 py-0.5 rounded border border-[var(--af-danger)] text-[11px] leading-5 ' +
          'text-[var(--af-text)] bg-transparent hover:bg-[var(--af-hover)] ' +
          'disabled:opacity-50 disabled:cursor-wait',
      },
      busy ? '正在重新获取…' : '重新获取',
    ),
    React.createElement(
      'span',
      {
        'data-fisherai-generation-refetch-hint': 'true',
        style: { fontSize: '10px', lineHeight: 1.45, opacity: 0.76 },
      },
      busy
        ? progress || '正在查询原任务…'
        : '用任务号查询并下载，不会重新生成或扣费',
    ),
  );
}
