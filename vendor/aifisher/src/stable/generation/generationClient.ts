type Result = Record<string, unknown>;
async function responseBody(response: Response): Promise<Result> {
  const value: unknown = await response.json().catch(() => null);
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Result) : {};
}
async function submit(
  kind: 'image' | 'video' | 'audio' | 'text',
  request: Record<string, unknown>,
): Promise<Result> {
  const response = await window.fetch(`/api/aifisher/canvas/generate-${kind}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      window.__FISHERAI_GENERATION_SCHEDULER__?.decorateRequest(request) ?? request,
    ),
  });
  const result = await responseBody(response);
  /**
   * dsh-aifisher-canvas v1.101：图层拆分的**几何**别丢。
   *
   * host 在 /generate-image 的回执里带了 `layerStack`（每层 URL + bbox + 文档尺寸），
   * 而 generateMedia 只把 resultUrls 交出去 —— 这里先按 nodeId 存一份，
   * 由 canvasGeneration 在写节点 patch 时取走（取完即删）。
   */
  {
    const layerStack = result.layerStack;
    const nodeId = typeof request.nodeId === 'string' ? request.nodeId : '';
    if (layerStack && nodeId) {
      const holder = window as unknown as {
        __FISHERAI_LAYER_RESULTS__?: Map<string, unknown>;
      };
      if (!holder.__FISHERAI_LAYER_RESULTS__) holder.__FISHERAI_LAYER_RESULTS__ = new Map();
      holder.__FISHERAI_LAYER_RESULTS__.set(nodeId, layerStack);
    }
  }
  if (!response.ok) {
    // dsh-aifisher-canvas：把 host 半的可操作提示（hint）一起抛出去 —— 否则它永远到不了画布
    const failureMessage = typeof result.error === 'string' ? result.error : '生成请求未能完成。';
    const failureHint = typeof result.hint === 'string' ? result.hint.trim() : '';
    throw Object.assign(
      new Error(failureHint ? `${failureMessage}（${failureHint}）` : failureMessage),
      {
        code:
          typeof result.code === 'string'
            ? result.code
            : response.status >= 500
              ? 'GENERATION_OBSERVATION_INTERRUPTED'
              : 'GENERATION_FAILED',
        status: response.status,
        // dsh-aifisher-canvas：原任务号和通道信息要跟到节点上，「重新获取」才能只查原任务、不重新生成。
        ...(typeof result.taskId === 'string' && result.taskId ? { taskId: result.taskId } : {}),
        ...(typeof result.channel === 'string' && result.channel ? { channel: result.channel } : {}),
        ...(typeof result.channelLabel === 'string' && result.channelLabel
          ? { channelLabel: result.channelLabel }
          : {}),
        ...(typeof result.model === 'string' && result.model ? { model: result.model } : {}),
        ...(typeof result.taskPending === 'boolean' ? { taskPending: result.taskPending } : {}),
      },
    );
  }
  return result;
}
const unconfirmed = () =>
  Object.assign(new Error('结果尚未确认，正在核对原任务。'), {
    code: 'GENERATION_OBSERVATION_INTERRUPTED',
  });
/** A response is observed once. Neither transport loss nor malformed JSON replays a submission. */
async function generateMedia(
  kind: 'image' | 'video' | 'audio',
  request: Record<string, unknown>,
): Promise<string | string[]> {
  const result = await submit(kind, request);
  const urls = Array.isArray(result.resultUrls)
    ? result.resultUrls.filter(
        (url): url is string => typeof url === 'string' && Boolean(url.trim()),
      )
    : [];
  if (urls.length) return urls;
  if (typeof result.resultUrl === 'string' && result.resultUrl.trim()) return result.resultUrl;
  throw unconfirmed();
}
export const generateImage = (request: Record<string, unknown>) => generateMedia('image', request);
export const generateVideo = (request: Record<string, unknown>) => generateMedia('video', request);
export const generateAudio = (request: Record<string, unknown>) => generateMedia('audio', request);
export async function generateText(
  request: Record<string, unknown>,
): Promise<Result & { text: string }> {
  const result = await submit('text', request);
  if (typeof result.text !== 'string' || !result.text) throw unconfirmed();
  return { ...result, text: result.text };
}
export async function getGenerationConcurrency(
  modelName: string,
  mode: string,
  signal?: AbortSignal,
): Promise<{ blocked: boolean; modelId?: string; inFlight: number; maxConcurrent: number }> {
  const query = new URLSearchParams({ modelName, mode });
  const response = await window.fetch(
    `/api/aifisher/canvas/generation-concurrency?${query}`,
    ...(signal ? [{ signal }] : []),
  );
  const result = await responseBody(response);
  if (!response.ok || typeof result.blocked !== 'boolean')
    throw new Error(typeof result.error === 'string' ? result.error : '并发状态查询失败');
  return {
    blocked: result.blocked,
    modelId: typeof result.modelId === 'string' ? result.modelId : undefined,
    inFlight: Number(result.inFlight) || 0,
    maxConcurrent: Number(result.maxConcurrent) || 0,
  };
}
