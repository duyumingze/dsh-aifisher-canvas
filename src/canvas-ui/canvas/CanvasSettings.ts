/**
 * 设置页的数据面（v1.84）—— 把散在七个弹层里的设置项收拢到一处读，**不碰 React**。
 *
 * 设计稿 pages/settings-1.html 的三组（外观与主题 / 生成 / 项目与数据）里，能真接上的都接了：
 *
 *   | 行 | 真实来源 |
 *   |---|---|
 *   | 界面缩放 | `../../client/canvas/uiScale`（localStorage['af.uiScale']，6 档 + 快捷键） |
 *   | 画布网格（光标辉光） | `./CanvasEffectsStore`（localStorage['dsh-aifisher-canvas.canvas-effects']） |
 *   | 画布背景图 | host `/appearance/background`（appearanceRouter.ts，20 MiB / 4096² 上限） |
 *   | 本地 ComfyUI | host `/local-runtime/status`（只读：本插件不托管进程，见 localRuntimeRouter） |
 *   | 新建节点默认模型 | `./CanvasLastModel`（v1.40 的「跟上次用的一样」） |
 *   | 项目数据目录 | host `/data-dir`（dataDirRouter.ts，改路径要重启 DSH） |
 *   | 导出目录 | host `/media-download/settings`（mediaDownloadRouter.ts） |
 *
 * 没接上的（主题另两款皮肤 / 生成中 V1·V3 / 动效 G1·G3 / 并发生成数）在页面上**置灰**
 * 并挂「设计稿」标签 —— 用户 2026-10-31 拍板：「置灰 + 设计稿小标签，只有真实现的能点」。
 */

import { PLUGIN_VERSION } from '../../pluginVersion';

export const SETTINGS_API = '/api/aifisher/canvas';

/**
 * 插件版本（页面左下角与「关于」行显示）。
 *
 * v1.97.3：以前是这里手写的字符串（`'1.85.0'`），发版时没人改就永远停在旧版本 ——
 * 用户 2026-11-13 报「画布设置左下角的版本号没有随着版本更新」就是这个。
 * 现在直接取 `src/pluginVersion.ts`（构建时从 package.json 内联），不再有第二份要手抄的版本号。
 */
export const CANVAS_UI_VERSION = PLUGIN_VERSION;

export interface ComfyStatus {
  /** 是否真的连上了（`/local-runtime/status` 的 comfyui.status === 'ready' 视为可用）。 */
  online: boolean;
  address: string;
  workflows: number;
  gpu: string;
  models: number;
  error: string;
}

export interface DataDirInfo {
  active: string;
  pending: string;
  default: string;
  overridden: boolean;
  restartRequired: boolean;
  canvasFile: string;
  mediaDir: string;
}

export interface DownloadSettings {
  directory: string;
  defaultDirectory: string;
  customDirectory: boolean;
  askEachTime: boolean;
  directoryAvailable: boolean;
}

export interface BackgroundInfo {
  id: string;
  width: number;
  height: number;
  bytes: number;
  url: string;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** 生成页「本地 ComfyUI」那一行：连不上也返回一份可读状态，不抛（设置页不该因为服务没开就白屏）。 */
export async function fetchComfyStatus(): Promise<ComfyStatus> {
  const empty: ComfyStatus = { online: false, address: '', workflows: 0, gpu: '', models: 0, error: '' };
  try {
    const response = await fetch(`${SETTINGS_API}/local-runtime/status`);
    const data = await readJson(response);
    if (!response.ok) {
      return { ...empty, error: typeof data.error === 'string' ? data.error : `HTTP ${response.status}` };
    }
    const comfyui = (data.comfyui ?? {}) as Record<string, unknown>;
    const gpu = (data.gpu ?? {}) as Record<string, unknown>;
    const models = (data.models ?? {}) as Record<string, unknown>;
    const status = typeof comfyui.status === 'string' ? comfyui.status : '';
    return {
      online: status === 'ready' || status === 'partial',
      address: typeof comfyui.address === 'string' ? comfyui.address : '',
      workflows: Number(comfyui.workflowCount) || 0,
      gpu: typeof gpu.name === 'string' ? gpu.name : '',
      models: Number(models.total) || 0,
      error: '',
    };
  } catch (error) {
    return { ...empty, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function fetchDataDir(): Promise<DataDirInfo | null> {
  try {
    const response = await fetch(`${SETTINGS_API}/data-dir`);
    const data = await readJson(response);
    if (!response.ok) return null;
    return {
      active: String(data.active ?? ''),
      pending: String(data.pending ?? ''),
      default: String(data.default ?? ''),
      overridden: data.overridden === true,
      restartRequired: data.restartRequired === true,
      canvasFile: String(data.canvasFile ?? ''),
      mediaDir: String(data.mediaDir ?? ''),
    };
  } catch {
    return null;
  }
}

function toDownloadSettings(data: Record<string, unknown>): DownloadSettings {
  return {
    directory: String(data.directory ?? ''),
    defaultDirectory: String(data.defaultDirectory ?? ''),
    customDirectory: data.customDirectory === true,
    askEachTime: data.askEachTime === true,
    directoryAvailable: data.directoryAvailable !== false,
  };
}

export async function fetchDownloadSettings(): Promise<DownloadSettings | null> {
  try {
    const response = await fetch(`${SETTINGS_API}/media-download/settings`);
    const data = await readJson(response);
    if (!response.ok) return null;
    return toDownloadSettings(data);
  } catch {
    return null;
  }
}

/** 去掉首尾空白，以及 Windows「复制文件地址」带出来的成对引号。 */
export function cleanDownloadDirectoryInput(directory: string): string {
  let value = String(directory ?? '').trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      value = value.slice(1, -1).trim();
    }
  }
  return value;
}

/** 前端预检：只接受完整绝对路径（盘符 / UNC / 以斜杠开头）。真正的裁决仍在 host。 */
export function isAbsoluteDownloadPath(directory: string): boolean {
  const value = cleanDownloadDirectoryInput(directory);
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(value) || value.startsWith('/');
}

async function mutateDownloadSettings(
  path: string,
  init: RequestInit,
  fallbackError: string,
): Promise<DownloadSettings> {
  let response: Response;
  try {
    response = await fetch(`${SETTINGS_API}${path}`, init);
  } catch {
    throw new Error(`${fallbackError}：请求没发出去，请确认 DSH 仍在运行。`);
  }
  const data = await readJson(response);
  if (!response.ok) {
    throw new Error(
      typeof data.error === 'string' && data.error ? data.error : `${fallbackError}（HTTP ${response.status}）`,
    );
  }
  return toDownloadSettings(data);
}

/**
 * 修改下载目录（v1.159.2）。
 *
 * DSH 版没有原生文件夹选择器，vendor 设置卡的「选择文件夹」在这里永远只会返回
 * cancelled。下载设置面板改为直接编辑路径，保存走 host 已有的
 * PATCH /media-download/settings {directory}（立即生效，写盘与校验都在 host）。
 */
export async function saveDownloadDirectory(directory: string): Promise<DownloadSettings> {
  const value = cleanDownloadDirectoryInput(directory);
  if (!value) throw new Error('请填写下载目录的完整绝对路径。');
  return mutateDownloadSettings(
    '/media-download/settings',
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: value }),
    },
    '保存下载目录失败',
  );
}

export async function resetDownloadDirectory(): Promise<DownloadSettings> {
  return mutateDownloadSettings(
    '/media-download/settings/directory',
    { method: 'DELETE' },
    '恢复默认下载目录失败',
  );
}

export async function setDownloadAskEachTime(enabled: boolean): Promise<DownloadSettings> {
  return mutateDownloadSettings(
    '/media-download/settings',
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ askEachTime: enabled }),
    },
    '保存下载设置失败',
  );
}

/** 让 host 在资源管理器里打开导出目录（与素材「下载」共用一条设置）。 */
export async function openDownloadDirectory(): Promise<boolean> {
  try {
    const response = await fetch(`${SETTINGS_API}/media-download/open-directory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function fetchBackground(): Promise<BackgroundInfo | null> {
  try {
    const response = await fetch(`${SETTINGS_API}/appearance/background`);
    const data = await readJson(response);
    if (!response.ok) return null;
    const image = (data.image ?? null) as Record<string, unknown> | null;
    if (!image || typeof image.id !== 'string') return null;
    return {
      id: image.id,
      width: Number(image.width) || 0,
      height: Number(image.height) || 0,
      bytes: Number(image.bytes) || 0,
      url: String(image.url ?? ''),
    };
  } catch {
    return null;
  }
}

/** 换背景图：把文件原始字节 POST 上去（host 读文件头拿尺寸，不合规会回 415/422）。 */
export async function uploadBackground(file: File): Promise<BackgroundInfo> {
  const buffer = await file.arrayBuffer();
  const response = await fetch(`${SETTINGS_API}/appearance/background`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: buffer,
  });
  const data = await readJson(response);
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `换背景失败（HTTP ${response.status}）`);
  }
  const image = (data.image ?? null) as Record<string, unknown> | null;
  if (!image || typeof image.id !== 'string') throw new Error('背景图返回格式无效。');
  return {
    id: image.id,
    width: Number(image.width) || 0,
    height: Number(image.height) || 0,
    bytes: Number(image.bytes) || 0,
    url: String(image.url ?? ''),
  };
}

export async function clearBackground(): Promise<void> {
  const response = await fetch(`${SETTINGS_API}/appearance/background`, { method: 'DELETE' });
  if (!response.ok) throw new Error(`清除背景失败（HTTP ${response.status}）`);
}

/* ------------------------- 参考仿色（GradeMirror 外挂 CLI，v1.130） ------------------------- */

/**
 * 一台机器上「能不能跑仿色」的全部可读状态。
 *
 * `found` 与 `configured` 必须分开：前者是**探测结果**（路径真的在盘上才算找到），
 * 后者是**配置里写了什么**。只有后者有值时，说明用户填的路径不存在 —— 这两种情况
 * 在界面上要给不同的话，否则用户看到「没找到」会以为是没装。
 */
export interface GradeMirrorStatus {
  found: boolean;
  cliPath: string;
  configured: string;
  configPath: string;
  warning: string;
  mode: 'fast' | 'fine';
  backend: 'cpu' | 'gpu';
  /** 0–1（界面按百分比显示）。 */
  alpha: number;
  timeoutMinutes: number;
}

/** 配置里的字段可能缺、也可能是脏数据：一律夹到界面能显示的范围。 */
function readGradeMirrorStatus(data: Record<string, unknown>): GradeMirrorStatus {
  const config = (data.config ?? {}) as Record<string, unknown>;
  const alpha = typeof config.alpha === 'number' && Number.isFinite(config.alpha) ? config.alpha : 1;
  const timeoutMs =
    typeof config.timeoutMs === 'number' && config.timeoutMs > 0 ? config.timeoutMs : 45 * 60 * 1000;
  return {
    found: data.found === true,
    cliPath: typeof data.cliPath === 'string' ? data.cliPath : '',
    configured: typeof data.configured === 'string' ? data.configured : '',
    configPath: typeof data.configPath === 'string' ? data.configPath : '',
    warning: typeof data.warning === 'string' ? data.warning : '',
    mode: config.mode === 'fine' ? 'fine' : 'fast',
    backend: config.backend === 'gpu' ? 'gpu' : 'cpu',
    alpha: Math.min(1, Math.max(0, alpha)),
    timeoutMinutes: Math.max(1, Math.round(timeoutMs / 60000)),
  };
}

/** 读状态。host 没重启（没有 /grademirror 路由）时返回 null，界面显示「先重启 DSH」。 */
export async function fetchGradeMirrorStatus(): Promise<GradeMirrorStatus | null> {
  try {
    const response = await fetch(`${SETTINGS_API}/grademirror`);
    if (!response.ok) return null;
    return readGradeMirrorStatus(await readJson(response));
  } catch {
    return null;
  }
}

/** 改配置（只传要改的字段），返回改完的最新状态；失败抛出可读原因。 */
export async function saveGradeMirrorConfig(
  patch: Record<string, unknown>,
): Promise<GradeMirrorStatus> {
  const response = await fetch(`${SETTINGS_API}/grademirror/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await readJson(response);
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `保存失败（HTTP ${response.status}）`);
  }
  return readGradeMirrorStatus(data);
}

/** `doctor --json` 探活：返回一句话结论，直接贴到界面上。 */
export async function probeGradeMirror(): Promise<string> {
  try {
    const response = await fetch(`${SETTINGS_API}/grademirror/probe`, { method: 'POST' });
    const data = await readJson(response);
    if (response.ok && data.ok === true) {
      return `能跑：${typeof data.cliPath === 'string' ? data.cliPath : 'GradeMirror-CLI'}`;
    }
    const reason = typeof data.error === 'string' && data.error ? data.error : `HTTP ${response.status}`;
    const output = typeof data.output === 'string' && data.output ? ` · ${data.output}` : '';
    return `不能跑：${reason}${output}`;
  } catch (error) {
    return `不能跑：${error instanceof Error ? error.message : String(error)}`;
  }
}

/** 复制一段文本（路径行用；剪贴板不可用时退回一个可选中文本的兜底）。 */export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 无权限 / 非安全上下文：落到下面的兜底 */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand?.('copy') ?? false;
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
