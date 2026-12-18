import { expandPromptTags } from '../prompt/promptPresets';
import type * as React from 'react';
export { useCanvasLocalWorkflows } from './canvasLocalWorkflows';
import type { CanvasNode } from '../nodes/canvasNodeOperations';
import { installGenerationScheduler } from './generationScheduler';
import {
  generateAudio,
  generateImage,
  generateText,
  generateVideo,
  getGenerationConcurrency,
} from './generationClient';
import { interruptedGenerationPatch } from './generationRecovery';
import { mergeImageResultHistory } from './imageResultHistory';
import {
  buildAudioRequest,
  buildImageRequest,
  buildTextRequest,
  buildVideoRequest,
  effectiveVideoMode,
  finite,
  text,
  type GenerationModels,
} from './canvasGenerationRequests';
import { inspectImage, inspectVideo } from '../media/generationMediaMetadata';

export { generateAudio, generateText, getGenerationConcurrency } from './generationClient';
export { inspectImage, extractVideoLastFrame } from '../media/generationMediaMetadata';
export interface GenerationBinding {
  getNodes(): CanvasNode[];
  getProjectId(): string | undefined;
  isActive?(): boolean;
  updateNode(id: string, patch: Partial<CanvasNode>): void;
}
interface Options extends GenerationModels {
  enabled: boolean;
  nodes: CanvasNode[];
  getNodes(): CanvasNode[];
  projectId?: string;
  updateNode(id: string, patch: Partial<CanvasNode>): void;
}
export interface GenerationRuntime {
  image: typeof generateImage;
  video: typeof generateVideo;
  audio: typeof generateAudio;
  text: typeof generateText;
  concurrency: typeof getGenerationConcurrency;
  inspectImage: typeof inspectImage;
  inspectVideo: typeof inspectVideo;
  now(): number;
}
const defaultRuntime: GenerationRuntime = {
  image: generateImage,
  video: generateVideo,
  audio: generateAudio,
  text: generateText,
  concurrency: getGenerationConcurrency,
  inspectImage,
  inspectVideo,
  now: Date.now,
};
function timeoutFor(estimate: string | undefined, multiplier: unknown) {
  const amount = parseInt(estimate ?? '', 10);
  const milliseconds =
    !estimate || !Number.isFinite(amount)
      ? 300000
      : estimate.includes('min')
        ? amount * 60000
        : estimate.includes('s')
          ? amount * 1000
          : amount;
  return Math.max(1000, milliseconds * 3 * Math.max(1, finite(multiplier, 1)));
}
export async function observeWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          Object.assign(new Error('等待结果超时，正在核对原任务，请勿重复生成。'), {
            code: 'GENERATION_OBSERVATION_INTERRUPTED',
          }),
        ),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const withTimestamp = (url: string, now: number) => {
  if (url.startsWith('data:') || url.startsWith('blob:')) return url;
  const [path, hash] = url.split('#', 2);
  return `${path}${path.includes('?') ? '&' : '?'}t=${now}${hash === undefined ? '' : `#${hash}`}`;
};

export interface GenerationAuthorization {
  authorizationId?: string;
  planId?: string;
  /** Rechecked after asynchronous preflight, immediately before publishing/submitting. */
  valid(): boolean;
  request: string;
  submitted(attemptId: string): void;
  reserve?(attemptId: string): Promise<void>;
}
export async function prepareCanvasGenerationRequest(nodes: CanvasNode[], node: CanvasNode, projectId: string | undefined, models: GenerationModels) {
  const prompt = expandPromptTags(installGenerationScheduler().buildPrompt(nodes, node), {
    trailingParameters: node.imageModel === 'Midjourney Imagine · API',
  });
  return node.type === 'Image' ? buildImageRequest(nodes, node, prompt, projectId, models)
    : node.type === 'Video' ? buildVideoRequest(nodes, node, prompt, projectId, models)
      : node.type === 'Audio' ? buildAudioRequest(nodes, node, prompt, projectId, models)
        : buildTextRequest(nodes, node, prompt, projectId, models);
}

/** An attempt may submit once, and only its live document and node may accept its result. */
export function createCanvasGeneration(
  binding: GenerationBinding,
  models: GenerationModels,
  runtime: GenerationRuntime = defaultRuntime,
) {
  const scheduler = installGenerationScheduler();
  let disposed = false;
  const attempts = new Map<string, string>();
  return {
    async handleGenerate(id: string, authorization?: GenerationAuthorization) {
      const node = binding.getNodes().find((candidate) => candidate.id === id);
      if (
        authorization?.valid() === false ||
        disposed ||
        binding.isActive?.() === false ||
        !node ||
        !['Image', 'Video', 'Audio', 'Text'].includes(node.type)
      )
        return;
      if (
        node.generationAttemptId &&
        node.generationDiagnosticCode === 'GENERATION_OBSERVATION_INTERRUPTED'
      )
        return;
      if (!scheduler.acquire(id)) return;
      const attempt = scheduler.currentAttempt(id)!;
      attempts.set(id, attempt);
      const projectId = binding.getProjectId(),
        nodes = binding.getNodes();
      const byId = new Map(nodes.map(node => [node.id, node]));
      const dependencies = new Map<string, CanvasNode | undefined>();
      const pending = [...(node.parentIds || [])];
      while (pending.length) {
        const parentId = pending.pop()!;
        if (dependencies.has(parentId)) continue;
        const parent = byId.get(parentId);
        dependencies.set(parentId, parent);
        for (const id of parent?.parentIds || []) pending.push(id);
      }
      const inputsUnchanged = () => {
        const current = new Map(binding.getNodes().map(node => [node.id, node]));
        return [...dependencies].every(([id, parent]) => current.get(id) === parent);
      };
      let startedAt: number | undefined;
      const owns = () => {
        const current = binding.getNodes().find((candidate) => candidate.id === id);
        return (
          !disposed &&
          binding.isActive?.() !== false &&
          attempts.get(id) === attempt &&
          scheduler.currentAttempt(id) === attempt &&
          binding.getProjectId() === projectId &&
          current?.type === node.type &&
          (startedAt === undefined ? current === node && inputsUnchanged() : current.generationAttemptId === attempt)
        );
      };
      const publish = (patch: Partial<CanvasNode>) => {
        if (owns()) binding.updateNode(id, patch);
      };
      try {
        const modelName = text(node[`${node.type.toLowerCase()}Model`]);
        // dsh-aifisher-canvas（v1.40）：这一次生成任务用的模型就是「上一次生成任务所使用的模型」，
        // 记下来给新建节点当默认值（节点上换过模型还没点生成时，updateCanvasNode 那条也会记）。
        if (modelName) {
          const rememberModel = (
            globalThis as {
              __FISHERAI_REMEMBER_MODEL__?: (kind: string, name: string) => void;
            }
          ).__FISHERAI_REMEMBER_MODEL__;
          if (typeof rememberModel === 'function') {
            try {
              rememberModel(node.type.toLowerCase(), modelName);
            } catch {
              // 记忆层坏了不能拦住生成
            }
          }
        }
        const catalog =
          node.type === 'Image'
            ? models.imageModels
            : node.type === 'Video'
              ? models.videoModels
              : node.type === 'Text'
                ? models.textModels
                : models.audioModels;
        const model = catalog.find((candidate) => candidate.name === modelName);
        const prompt = expandPromptTags(scheduler.buildPrompt(nodes, node), {
          trailingParameters: node.imageModel === 'Midjourney Imagine · API',
        });
        const mode =
          node.type === 'Video'
            ? effectiveVideoMode(nodes, node, model)
            : text(
                node[
                  node.type === 'Image'
                    ? 'imageMode'
                    : node.type === 'Audio'
                      ? 'audioMode'
                      : 'languageMode'
                ],
              );
        const lyrics = node.type === 'Audio' && node.audioMode === 'lyrics-to-music';
        const stems = node.type === 'Audio' && node.audioModel === 'Suno Stems · API';
        const klingFrames =
          node.type === 'Video' &&
          text(node.videoModel).startsWith('kling-') &&
          (node.parentIds?.length ?? 0) >= 2;
        // dsh-aifisher-canvas v1.100：视频超分模型只处理源视频，空提示词不是错误
        const promptOptional =
          (node.type === 'Video' || node.type === 'Image') &&
          (model as unknown as { promptOptional?: boolean } | undefined)?.promptOptional === true;
        if (
          (!prompt && !promptOptional && !lyrics && !stems && !klingFrames) ||
          (lyrics && !text(node.lyrics).trim()) ||
          (stems && !text(node.task_id).trim())
        ) {
          publish({
            status: 'error',
            errorMessage: lyrics
              ? '歌词模式请先填写歌词。'
              : stems
                ? '请填写原始 Suno task_id。'
                : '请输入提示词或连接文本节点后再生成。',
          });
          return;
        }
        if (modelName) {
          const concurrency = await runtime.concurrency(modelName, mode);
          if (!owns()) return;
          if (concurrency.blocked) {
            publish({
              status: 'error',
              errorMessage: `${concurrency.modelId || modelName} 并发已满${concurrency.inFlight}/${concurrency.maxConcurrent}，请稍后再试。`,
            });
            return;
          }
        }
        const request = await prepareCanvasGenerationRequest(nodes, node, projectId, models);
        if (!owns()) return;
        if (authorization && (!authorization.valid() || authorization.request !== JSON.stringify(request))) return;
        if (authorization?.reserve) {
          await authorization.reserve(attempt);
          if (!owns() || !authorization.valid()) return;
        }
        // Keep previous visual media and its geometry until the new result is ready.
        const loading = {
          status: 'loading',
          generationStartTime: runtime.now(),
          generationAttemptId: attempt,
          generationDiagnosticCode: undefined,
          errorMessage: undefined,
          generationTaskId: undefined,
          generationTaskChannelId: undefined,
          generationTaskModel: undefined,
          generationTaskKind: undefined,
          generationRefetching: undefined,
          ...(['Image', 'Video'].includes(node.type) ? {} : { resultUrl: undefined, resultUrls: undefined }),
        };
        publish(loading);
        startedAt = loading.generationStartTime;
        if (!owns()) return;
        const ownedRequest = { ...request, generationAttemptId: attempt,
          ...(authorization?.authorizationId ? { agentAuthorizationId: authorization.authorizationId } : {}),
          ...(authorization?.planId ? { agentPlanId: authorization.planId } : {}) };
        const timeout = timeoutFor(
          model?.timeEstimate,
          node.type === 'Video' ? node.duration : node.generateCount,
        );
        authorization?.submitted(attempt);
        let patch: Partial<CanvasNode>;
        if (node.type === 'Text') {
          const result = await observeWithin(runtime.text(ownedRequest), timeout);
          patch = { textContent: result.text };
        } else {
          const generate =
            node.type === 'Image'
              ? runtime.image
              : node.type === 'Video'
                ? runtime.video
                : runtime.audio;
          const result = await observeWithin(generate(ownedRequest), timeout);
          if (!owns()) return;
          const urls = (Array.isArray(result) ? result : [result]).map((url) =>
            withTimestamp(url, runtime.now()),
          );
          if (node.type === 'Image') {
            const metadata = await runtime.inspectImage(urls[0]).catch(() => ({}));
            if (!owns()) return;
            const current = binding.getNodes().find((candidate) => candidate.id === id)!;
            const history = mergeImageResultHistory({ resultUrl: current.resultUrl, resultUrls: current.resultUrls }, urls);
            // dsh-aifisher-canvas v1.101：图层拆分的几何（generationClient 暂存的那份）
            const layerResults = (
              window as unknown as { __FISHERAI_LAYER_RESULTS__?: Map<string, unknown> }
            ).__FISHERAI_LAYER_RESULTS__;
            const layerStack = layerResults?.get(id);
            if (layerStack) layerResults!.delete(id);
            patch = {
              ...history,
              ...(layerStack ? { layerStack } : {}),
              ...('resultAspectRatio' in metadata
                ? { resultAspectRatio: metadata.resultAspectRatio }
                : {}),
            };
          } else if (node.type === 'Video') {
            const metadata = await runtime.inspectVideo(urls[0]).catch(() => ({}));
            // dsh-aifisher-canvas v1.64：视频也留生成历史（与图片同一套口径）。
            // 合并算法在 src/canvas-ui/canvas/CanvasVideoHistory.ts，这里只走装配层的桥；
            // 桥不在（例如单测直接挂组件）时退回「只记这一批」，不至于把生成链路带崩。
            const current = binding.getNodes().find((candidate) => candidate.id === id)!;
            const mergeVideoHistory = (
              window as unknown as {
                __FISHERAI_VIDEO_RESULT_HISTORY__?: {
                  merge(node: unknown, urls: readonly unknown[]): Record<string, unknown>;
                };
              }
            ).__FISHERAI_VIDEO_RESULT_HISTORY__?.merge;
            const history = mergeVideoHistory
              ? mergeVideoHistory(current, urls)
              : { resultUrl: urls[0], resultUrls: urls, currentResultCount: urls.length };
            patch = { ...history, lastFrame: undefined,
              resultAspectRatio: undefined, naturalWidth: undefined, naturalHeight: undefined, ...metadata };
          } else patch = { resultUrl: urls[0], resultUrls: urls };
        }
        publish({
          ...patch,
          status: 'success',
          errorMessage: undefined,
          networkUrl: null,
          generationStartTime: undefined,
          generationAttemptId: undefined,
          generationDurationMs: runtime.now() - startedAt,
          generationDiagnosticCode: undefined,
          generationTaskId: undefined,
          generationTaskChannelId: undefined,
          generationTaskModel: undefined,
          generationTaskKind: undefined,
        });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        const code =
          'code' in failure && typeof failure.code === 'string'
            ? failure.code
            : 'GENERATION_FAILED';
        const rawMessage = failure.message || '生成任务失败';
        // dsh-aifisher-canvas：host 半给的「HTTP 状态 + 上游原话 + 可操作 hint」原样显示
        // （403 里最常见的是额度不足，不是密钥错）。
        const hostDetailed = /^云端(通道|模型)/.test(rawMessage);
        const message =
          !hostDetailed && /permission_denied|\b403\b/i.test(rawMessage)
            ? '权限被拒绝。请检查 API Key 配置。'
            : rawMessage;
        const remote = failure as Error & {
          taskId?: string;
          channel?: string;
          model?: string;
          taskPending?: boolean;
        };
        const remoteTask =
          typeof remote.taskId === 'string' &&
          remote.taskId &&
          remote.taskPending !== false
            ? {
                generationTaskId: remote.taskId,
                ...(typeof remote.channel === 'string' && remote.channel
                  ? { generationTaskChannelId: remote.channel }
                  : {}),
                ...(typeof remote.model === 'string' && remote.model
                  ? { generationTaskModel: remote.model }
                  : {}),
                generationTaskKind: node.type.toLowerCase(),
              }
            : {};
        publish({
          status: 'error',
          errorMessage: message,
          generationDiagnosticCode: code,
          generationStartTime: undefined,
          generationAttemptId: undefined,
          generationDurationMs: startedAt === undefined ? undefined : runtime.now() - startedAt,
          ...remoteTask,
          ...(startedAt === undefined
            ? {}
            : interruptedGenerationPatch(Object.assign(failure, { code }), attempt)),
        });
      } finally {
        if (attempts.get(id) === attempt) attempts.delete(id);
        scheduler.release(id, attempt);
      }
    },
    dispose() {
      disposed = true;
      attempts.forEach((attempt, id) => scheduler.release(id, attempt));
      attempts.clear();
    },
  };
}

export function useCanvasGeneration(
  hooks: Pick<typeof React, 'useRef' | 'useEffect'>,
  options: Options,
) {
  const input = hooks.useRef(options);
  input.current = options;
  const owner = hooks.useRef<ReturnType<typeof createCanvasGeneration> | null>(null);
  const { imageModels, videoModels, audioModels, textModels, projectId, enabled } = options;
  hooks.useEffect(() => {
    if (!enabled) return;
    const controller = createCanvasGeneration(
      {
        getNodes: () => input.current.getNodes(),
        getProjectId: () => input.current.projectId,
        isActive: () => input.current.enabled,
        updateNode: (id, patch) => input.current.updateNode(id, patch),
      },
      { imageModels, videoModels, audioModels, textModels },
    );
    owner.current = controller;
    return () => {
      controller.dispose();
      if (owner.current === controller) owner.current = null;
    };
  }, [projectId, enabled, imageModels, videoModels, audioModels, textModels]);
  return { handleGenerate: (id: string, authorization?: GenerationAuthorization) => owner.current?.handleGenerate(id, authorization) };
}
