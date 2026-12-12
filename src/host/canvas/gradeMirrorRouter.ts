/**
 * GradeMirror 外挂路由：`/api/aifisher/canvas/grademirror/*`（v1.130）。
 *
 * 为什么单独一个文件：`restRouter.ts` 已经 700 多行、每个能力都是「一个 handler 一把
 * handleXxxApi」，这里沿用同一形状，别把 spawn/轮询那套塞进总路由。
 *
 * 端点（client 半只认这五个）：
 *   GET  /grademirror              状态：配置、能不能找到 exe、有没有在跑的作业
 *   POST /grademirror/config       改配置（cliPath / mode / backend / alpha / fitArgs）
 *   POST /grademirror/probe        `doctor --json` 探活
 *   POST /grademirror/fit          起一次仿色（同步回 jobId，后台跑）
 *   GET  /grademirror/jobs/<id>    轮询作业
 *   POST /grademirror/jobs/<id>/cancel
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonBody, sendJson } from '../http/httpUtil';
import type { MediaStore } from './mediaStore';
import {
  cancelGradeMirrorJob,
  gradeMirrorConfigPath,
  probeGradeMirror,
  readGradeMirrorConfig,
  readGradeMirrorJob,
  resolveCliPath,
  runGradeMirrorFit,
  writeGradeMirrorConfig,
} from './gradeMirror';

export interface GradeMirrorRouteDeps {
  /** 画布数据目录（`dirname(store.filePath)`），配置文件就落在这里。 */
  dataDir: string;
  mediaStore: MediaStore;
}

export async function handleGradeMirrorApi(input: {
  req: IncomingMessage;
  res: ServerResponse;
  parts: string[];
  deps: GradeMirrorRouteDeps;
}): Promise<boolean> {
  const { req, res, parts, deps } = input;
  if (parts[0] !== 'grademirror') return false;
  const method = (req.method ?? 'GET').toUpperCase();

  // ---- 状态 ----
  if (parts.length === 1) {
    if (method !== 'GET') {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    const config = await readGradeMirrorConfig(deps.dataDir);
    const cliPath = resolveCliPath(config);
    sendJson(res, 200, {
      ok: true,
      found: Boolean(cliPath),
      cliPath,
      /** 配置里写的是什么（路径写错时用来对照：found=false 但 configured 有值 = 填的路径不存在）。 */
      configured: config.cliPath || null,
      configPath: gradeMirrorConfigPath(deps.dataDir),
      config,
      warning: cliPath
        ? null
        : config.cliPath
          ? `配置里的路径不存在：${config.cliPath}`
          : '没找到 GradeMirror-CLI.exe：先下载便携版并解压，再在 grademirror.json 里填 cliPath。',
    });
    return true;
  }

  // ---- 改配置 ----
  if (parts[1] === 'config' && parts.length === 2) {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    const body = (await readJsonBody(req, 64 * 1024)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      sendJson(res, 422, { error: '配置必须是 JSON 对象。', code: 'INVALID' });
      return true;
    }
    const config = await writeGradeMirrorConfig(deps.dataDir, body);
    const cliPath = resolveCliPath(config);
    sendJson(res, 200, {
      ok: true,
      found: Boolean(cliPath),
      cliPath,
      config,
      configPath: gradeMirrorConfigPath(deps.dataDir),
    });
    return true;
  }

  // ---- 探活 ----
  if (parts[1] === 'probe' && parts.length === 2) {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    const probe = await probeGradeMirror(deps.dataDir);
    sendJson(res, probe.ok ? 200 : 503, probe);
    return true;
  }

  // ---- 起一次仿色 ----
  if (parts[1] === 'fit' && parts.length === 2) {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' });
      return true;
    }
    const body = (await readJsonBody(req, 128 * 1024)) as {
      projectId?: unknown;
      nodeId?: unknown;
      sourceUrl?: unknown;
      referenceUrl?: unknown;
      mode?: unknown;
      backend?: unknown;
      alpha?: unknown;
    } | null;
    const projectId = typeof body?.projectId === 'string' ? body.projectId.trim() : '';
    const sourceUrl = typeof body?.sourceUrl === 'string' ? body.sourceUrl.trim() : '';
    const referenceUrl = typeof body?.referenceUrl === 'string' ? body.referenceUrl.trim() : '';
    if (!projectId || !sourceUrl || !referenceUrl) {
      sendJson(res, 422, {
        error: 'projectId / sourceUrl / referenceUrl 三个都要给。',
        code: 'INVALID',
      });
      return true;
    }
    const result = await runGradeMirrorFit({
      dataDir: deps.dataDir,
      mediaStore: deps.mediaStore,
      projectId,
      sourceUrl,
      referenceUrl,
      ...(typeof body?.nodeId === 'string' && body.nodeId ? { nodeId: body.nodeId } : {}),
      ...(body?.mode === 'fast' || body?.mode === 'fine' ? { mode: body.mode } : {}),
      ...(body?.backend === 'cpu' || body?.backend === 'gpu' ? { backend: body.backend } : {}),
      ...(typeof body?.alpha === 'number' && Number.isFinite(body.alpha) ? { alpha: body.alpha } : {}),
    });
    if ('error' in result) {
      sendJson(res, result.status, { error: result.error, code: result.code });
      return true;
    }
    sendJson(res, 202, {
      ok: true,
      jobId: result.job.id,
      state: result.job.state,
      mode: result.job.mode,
      backend: result.job.backend,
    });
    return true;
  }

  // ---- 作业 ----
  if (parts[1] === 'jobs' && parts.length >= 3) {
    const id = parts[2];
    if (parts.length === 4 && parts[3] === 'cancel') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const ok = cancelGradeMirrorJob(id);
      sendJson(res, ok ? 200 : 409, {
        ok,
        ...(ok ? {} : { error: '没有可取消的作业（已经结束了）。', code: 'GRADEMIRROR_NOT_RUNNING' }),
        job: readGradeMirrorJob(id),
      });
      return true;
    }
    if (parts.length === 3) {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'method not allowed' });
        return true;
      }
      const job = readGradeMirrorJob(id);
      if (!job) {
        sendJson(res, 404, { error: '没有这个作业（进程重启后历史会清空）。', code: 'GRADEMIRROR_JOB_MISSING' });
        return true;
      }
      sendJson(res, 200, job);
      return true;
    }
  }

  sendJson(res, 404, { error: '未知的仿色路由。', code: 'NOT_PORTED' });
  return true;
}
