/**
 * LUT 库的客户端：`/api/aifisher/canvas/luts/*` 的薄封装 + 文本/解析缓存。
 *
 * 为什么要有缓存层：缩略图画廊要对**每一支 LUT** 渲染一张小图，如果每张都重新
 * fetch 一次 `.cube`（33³ 约 1.1MB 文本），开一次面板就是几十兆流量；这里按 id
 * 缓存「原文 + 解析结果」，同一个 LUT 在一个页面里只会下载一次。
 *
 * 这一层不碰 WebGL：上传纹理是 engine 的事（同一份 LutCube 可能被多个引擎实例用）。
 */
import {
  parseCubeText,
  type LutCube,
} from './lutCube';

const API = '/api/aifisher/canvas/luts';

export interface LutEntry {
  /** 文件名（含 .cube 后缀），节点参数里存的就是它。 */
  id: string;
  /** 显示名（库里的改名 > TITLE > 文件名）。 */
  name: string;
  /** 3D 表边长；1D 表已展开，这里给展开后的 33。 */
  size: number;
  bytes: number;
  /** 毫秒时间戳。 */
  updatedAt: number;
  /** 源文件是 1D 表。 */
  flat: boolean;
  /** 本插件「拟 LUT」生成的（画廊里标一个角标）。 */
  generated: boolean;
  /** 所属分组 id（`null` = 未分组）。 */
  group: string | null;
  /** 拟 LUT 的拟合方式。 */
  method?: 'stats' | 'pair';
  /** 统计法下的明暗处理。 */
  lightness?: 'match' | 'keep';
  /** 拟 LUT 的原片 / 参考（画布媒体 URL：卡片上显示「谁仿谁」）。 */
  sourceUrl?: string;
  referenceUrl?: string;
  /** 生成时间（毫秒）。 */
  createdAt: number;
}

/** 画廊分组（纯组织方式：不影响渲染，也不进画布存档）。 */
export interface LutGroup {
  id: string;
  name: string;
}

const textCache = new Map<string, string>();
const cubeCache = new Map<string, LutCube | null>();
let entriesCache: LutEntry[] | null = null;
let groupsCache: LutGroup[] = [];

function errorFrom(text: string, status: number, fallback: string): Error {
  try {
    const body = text ? (JSON.parse(text) as { error?: unknown }) : null;
    if (body && typeof body === 'object' && typeof body.error === 'string' && body.error) {
      return new Error(body.error);
    }
  } catch {
    // 不是 JSON：用原文前 160 字，比「HTTP 500」有用
  }
  const detail = text.trim().slice(0, 160);
  return new Error(detail || `${fallback}（HTTP ${status}）`);
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) throw errorFrom(text, response.status, '请求失败');
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('服务端返回的不是 JSON。');
  }
}

function asEntry(value: unknown): LutEntry | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id) return null;
  return {
    id: record.id,
    name: typeof record.name === 'string' && record.name ? record.name : record.id,
    size: typeof record.size === 'number' ? record.size : 33,
    bytes: typeof record.bytes === 'number' ? record.bytes : 0,
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
    flat: record.flat === true,
    generated: record.generated === true,
    group: typeof record.group === 'string' && record.group ? record.group : null,
    ...(record.method === 'stats' || record.method === 'pair' ? { method: record.method } : {}),
    ...(record.lightness === 'match' || record.lightness === 'keep'
      ? { lightness: record.lightness }
      : {}),
    ...(typeof record.sourceUrl === 'string' && record.sourceUrl ? { sourceUrl: record.sourceUrl } : {}),
    ...(typeof record.referenceUrl === 'string' && record.referenceUrl
      ? { referenceUrl: record.referenceUrl }
      : {}),
    createdAt:
      typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
        ? record.createdAt
        : 0,
  };
}

function asGroup(value: unknown): LutGroup | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { id?: unknown; name?: unknown };
  if (typeof record.id !== 'string' || !record.id) return null;
  return {
    id: record.id,
    name: typeof record.name === 'string' && record.name ? record.name : record.id,
  };
}

/** 库里的 LUT 列表（按显示名排序）。失败抛错，由调用方决定怎么提示。 */
export async function listLuts(options: { refresh?: boolean } = {}): Promise<LutEntry[]> {
  if (!options.refresh && entriesCache) return entriesCache;
  const response = await fetch(API, { method: 'GET' });
  const body = (await readJson(response)) as { luts?: unknown; groups?: unknown } | null;
  const raw = Array.isArray(body?.luts) ? (body?.luts as unknown[]) : [];
  const entries = raw
    .map((item) => asEntry(item))
    .filter((item): item is LutEntry => Boolean(item))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  const rawGroups = Array.isArray(body?.groups) ? (body.groups as unknown[]) : [];
  groupsCache = rawGroups
    .map((item) => asGroup(item))
    .filter((item): item is LutGroup => Boolean(item));
  entriesCache = entries;
  return entries;
}

/** 同步取已经列过的分组（节点卡片/画廊重绘时不能等网络）。 */
export function peekLutGroups(): LutGroup[] {
  return groupsCache;
}

/** 同步取已经列过的列表（节点卡片重绘时不能等网络）。 */
export function peekLuts(): LutEntry[] {
  return entriesCache ?? [];
}

function invalidate(id?: string): void {
  entriesCache = null;
  if (!id) {
    textCache.clear();
    cubeCache.clear();
    return;
  }
  textCache.delete(id);
  cubeCache.delete(id);
}

/** 只让列表失效（改名/分组/分组的增删都不改 `.cube` 内容，别白扔文本缓存）。 */
function invalidateEntries(): void {
  entriesCache = null;
}

/** 读一支 LUT 的原文（缓存）。 */
export async function fetchLutText(id: string): Promise<string> {
  const cached = textCache.get(id);
  if (cached !== undefined) return cached;
  const response = await fetch(`${API}/${encodeURIComponent(id)}`, { method: 'GET' });
  const text = await response.text();
  if (!response.ok) throw errorFrom(text, response.status, 'LUT 读取失败');
  textCache.set(id, text);
  return text;
}

/** 读并解析一支 LUT（缓存）。解析失败返回 null，不抛。 */
export async function loadLutCube(id: string): Promise<LutCube | null> {
  if (cubeCache.has(id)) return cubeCache.get(id) ?? null;
  try {
    const text = await fetchLutText(id);
    const cube = parseCubeText(text);
    cubeCache.set(id, cube);
    return cube;
  } catch {
    cubeCache.set(id, null);
    return null;
  }
}

/** 像 `.cube` 文本导入库（同名覆盖）。返回落盘后的条目。 */
export async function importLutText(input: { name?: string; text: string }): Promise<LutEntry> {
  const response = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: input.name ?? '', text: input.text }),
  });
  const body = (await readJson(response)) as { lut?: unknown } | null;
  const entry = asEntry(body?.lut);
  if (!entry) throw new Error('导入失败：服务端没有返回 LUT 条目。');
  invalidate();
  return entry;
}

/** 从本地挑的 `.cube` 文件导入。 */
export async function importLutFile(file: File): Promise<LutEntry> {
  const text = await file.text();
  return importLutText({ name: file.name.replace(/\.cube$/i, ''), text });
}

/** 删一支 LUT（库里点「删除」）。 */
export async function deleteLut(id: string): Promise<void> {
  const response = await fetch(`${API}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!response.ok) {
    const text = await response.text();
    throw errorFrom(text, response.status, '删除失败');
  }
  invalidate(id);
}

/** 改一支表的显示名 / 分组（`groupId: null` = 移出分组）。 */
export async function updateLutMeta(
  id: string,
  patch: { title?: string; groupId?: string | null },
): Promise<void> {
  const response = await fetch(`${API}/${encodeURIComponent(id)}/meta`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  await readJson(response);
  invalidateEntries();
}

/** 新建一个画廊分组。 */
export async function createLutGroup(name: string): Promise<LutGroup> {
  const response = await fetch(`${API}/groups`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  const body = (await readJson(response)) as { group?: unknown } | null;
  const group = asGroup(body?.group);
  if (!group) throw new Error('新建分组失败：服务端没有返回分组。');
  invalidateEntries();
  return group;
}

/** 分组改名。 */
export async function renameLutGroup(id: string, name: string): Promise<LutGroup> {
  const response = await fetch(`${API}/groups/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  const body = (await readJson(response)) as { group?: unknown } | null;
  const group = asGroup(body?.group);
  if (!group) throw new Error('分组改名失败：服务端没有返回分组。');
  invalidateEntries();
  return group;
}

/** 删分组（组里的表回未分组，不删表）。 */
export async function deleteLutGroup(id: string): Promise<void> {
  const response = await fetch(`${API}/groups/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!response.ok) {
    const text = await response.text();
    throw errorFrom(text, response.status, '删除分组失败');
  }
  invalidateEntries();
}

/**
 * 仿色出 LUT（v1.132，v1.133 加「跨构图」统计拟合）：一对图 → 一支可复用的 `.cube`。
 *
 * 和 GradeMirror 那条路的分工：那个逐对学**局部**明暗（分钟级、只对同一景别有效），
 * 这个只学**全场**的颜色映射（秒级、能跨镜头复用）。两条都挂在合成器的 LUT 节点上。
 */
export async function fitLutFromPair(input: {
  sourceUrl: string;
  referenceUrl: string;
  size?: number;
  name?: string;
  /** `stats`（默认，跨构图）/ `pair`（同构图逐像素）。 */
  method?: 'stats' | 'pair';
  /** 统计法下明暗：`match` 对齐参考的均值方差（默认）/ `keep` 保留原片明暗。 */
  lightness?: 'match' | 'keep';
}): Promise<LutEntry> {
  const response = await fetch(`${API}/fit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourceUrl: input.sourceUrl,
      referenceUrl: input.referenceUrl,
      ...(typeof input.size === 'number' ? { size: input.size } : {}),
      ...(input.name ? { name: input.name } : {}),
      ...(input.method ? { method: input.method } : {}),
      ...(input.lightness ? { lightness: input.lightness } : {}),
    }),
  });
  // 拟合要跑两次 ffmpeg 解码 + 一次 33³ 网格，统计法几秒、逐像素法十几秒
  const body = (await readJson(response)) as { lut?: unknown } | null;
  const entry = asEntry(body?.lut);
  if (!entry) throw new Error('拟 LUT 失败：服务端没有返回 LUT 条目。');
  invalidate();
  return entry;
}

/** 调试用：库里缓存了多少支（回归脚本读它）。 */
export function lutClientCacheStats(): { entries: number; texts: number; cubes: number } {
  return { entries: entriesCache?.length ?? 0, texts: textCache.size, cubes: cubeCache.size };
}
