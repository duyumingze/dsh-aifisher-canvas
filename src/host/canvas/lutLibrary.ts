/**
 * LUT 库（v1.132）：`<数据目录>/luts/*.cube`。
 *
 * 为什么是一个**目录**而不是存进 canvas.json：
 *   1. `.cube` 是跨软件格式（PS / 达芬奇 / Resolve / Retouch4me），用户要能自己把
 *      买来的表丢进去、把这里生成的表拖到别的软件里用 —— 文件比 JSON 字段更「出得去」；
 *   2. 一支 33³ 的表约 1.1MB 文本，塞进 2.4MB 的画布存档会把它撑爆、每次保存都变慢；
 *   3. 画廊要按需读、按需删，文件系统天然支持。
 *
 * 目录里除了 `.cube` 还会出现同名 `.json` 侧车（只有「拟 LUT」生成的才写），
 * 记一下来源，好让画廊标「本插件生成」。
 */
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** 单支 LUT 的文本上限：65³ ≈ 6.6MB 文本，留到 8MB 给带注释的特大表。 */
export const MAX_LUT_BYTES = 8 * 1024 * 1024;

export interface LutEntry {
  /** 文件名（含 `.cube`），节点参数与路由都用它。 */
  id: string;
  /** 显示名：库里的改名 > TITLE > 文件名。 */
  name: string;
  /** 3D 表边长（1D 表给 33，因为读入后展开成 33³）。 */
  size: number;
  bytes: number;
  /** 毫秒时间戳。 */
  updatedAt: number;
  /** 源文件是 1D 表。 */
  flat: boolean;
  /** 本插件「拟 LUT」生成的（画廊里标角标）。 */
  generated: boolean;
  /** 用户在画廊里分到哪个组（`null` = 未分组）。 */
  group: string | null;
  /** 拟 LUT 的拟合方式（导入的表没有）。 */
  method?: 'stats' | 'pair';
  /** 统计法下的明暗处理。 */
  lightness?: 'match' | 'keep';
  /** 拟 LUT 的原片 / 参考（画布媒体 URL，画廊用来显示「谁仿谁」）。 */
  sourceUrl?: string;
  referenceUrl?: string;
  /** 拟 LUT 的生成时间（毫秒）；导入的表用文件修改时间。 */
  createdAt: number;
}

/** 画廊里的一个分组（纯组织方式：不影响渲染，也不进画布存档）。 */
export interface LutGroup {
  id: string;
  name: string;
  createdAt: number;
}

/** `luts/library.json`：分组 + 每支表的改名/归属。文件丢了等于全部未分组，不会损坏 `.cube`。 */
export interface LutLibraryFile {
  version: number;
  groups: LutGroup[];
  items: Record<string, { group?: string; title?: string }>;
}

export interface CubeInfo {
  size: number;
  flat: boolean;
  title: string;
  /** 数据行数（3D 表应为 size³，1D 表应为 size）。 */
  rows: number;
}

const CUBE_NAME = /\.cube$/i;
/** Windows 非法字符 + 控制字符：文件名里一律不许出现。 */
const ILLEGAL_NAME = /[\u0000-\u001f<>:"|?*\\/]/;
/** 表头关键字（不是数据行）。 */
const KEYWORD = /^[A-Z_][A-Z0-9_]*\b/;

interface CubeSidecar {
  generated?: boolean;
  sourceUrl?: string;
  referenceUrl?: string;
  /** 拟合方式（v1.133）：`stats` 跨构图统计法 / `pair` 同构图逐像素。 */
  method?: 'stats' | 'pair';
  /** 统计法下的明暗处理，便于事后复查这支表是怎么来的。 */
  lightness?: 'match' | 'keep';
  createdAt?: string;
}

export function lutDir(dataDir: string): string {
  return join(dataDir, 'luts');
}

/** 拟合时的临时文件也放在库目录下（`.tmp`），别散到系统临时目录外面去。 */
export function lutTempDir(dataDir: string): string {
  return join(lutDir(dataDir), '.tmp');
}

function lutLibraryPath(dataDir: string): string {
  return join(lutDir(dataDir), 'library.json');
}

function emptyLibrary(): LutLibraryFile {
  return { version: 1, groups: [], items: {} };
}

function sanitizeGroupName(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim().replace(/[\u0000-\u001f]/g, '') : '';
  return text.slice(0, 40);
}

const GROUP_ID = /^g-[a-z0-9-]{3,40}$/;

/** 读 `library.json`；坏文件当作空库（宁可丢分组，也不能让画廊整个读不出来）。 */
export async function readLutLibrary(dataDir: string): Promise<LutLibraryFile> {
  try {
    const text = await readFile(lutLibraryPath(dataDir), 'utf8');
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object') return emptyLibrary();
    const record = parsed as { groups?: unknown; items?: unknown };
    const groups: LutGroup[] = Array.isArray(record.groups)
      ? record.groups
          .map((item) => {
            const group = item as { id?: unknown; name?: unknown; createdAt?: unknown };
            if (typeof group?.id !== 'string' || !GROUP_ID.test(group.id)) return null;
            const name = sanitizeGroupName(group.name);
            if (!name) return null;
            return {
              id: group.id,
              name,
              createdAt: typeof group.createdAt === 'number' ? group.createdAt : Date.now(),
            };
          })
          .filter((item): item is LutGroup => Boolean(item))
      : [];
    const items: LutLibraryFile['items'] = {};
    if (record.items && typeof record.items === 'object') {
      for (const [id, value] of Object.entries(record.items as Record<string, unknown>)) {
        if (!value || typeof value !== 'object') continue;
        const item = value as { group?: unknown; title?: unknown };
        const next: { group?: string; title?: string } = {};
        if (typeof item.group === 'string' && groups.some((group) => group.id === item.group)) {
          next.group = item.group;
        }
        const title = sanitizeGroupName(item.title);
        if (title) next.title = title;
        if (Object.keys(next).length) items[id] = next;
      }
    }
    return { version: 1, groups, items };
  } catch {
    return emptyLibrary();
  }
}

async function writeLutLibrary(dataDir: string, library: LutLibraryFile): Promise<void> {
  const dir = lutDir(dataDir);
  await mkdir(dir, { recursive: true });
  const target = lutLibraryPath(dataDir);
  const temp = join(dir, `.library-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
  await writeFile(temp, JSON.stringify(library, null, 2), 'utf8');
  await rename(temp, target);
}

/** 新建分组；名字空 / 超长 → null。允许重名（用户自己的目录，不替他管这个）。 */
export async function createLutGroup(dataDir: string, rawName: unknown): Promise<LutGroup | null> {
  const name = sanitizeGroupName(rawName);
  if (!name) return null;
  const library = await readLutLibrary(dataDir);
  const group: LutGroup = {
    id: `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    createdAt: Date.now(),
  };
  library.groups.push(group);
  await writeLutLibrary(dataDir, library);
  return group;
}

export async function renameLutGroup(
  dataDir: string,
  id: unknown,
  rawName: unknown,
): Promise<LutGroup | null> {
  if (typeof id !== 'string' || !GROUP_ID.test(id)) return null;
  const name = sanitizeGroupName(rawName);
  if (!name) return null;
  const library = await readLutLibrary(dataDir);
  const group = library.groups.find((item) => item.id === id);
  if (!group) return null;
  group.name = name;
  await writeLutLibrary(dataDir, library);
  return group;
}

/** 删分组：组里的表**不删**，回到未分组（画廊里还能看到）。 */
export async function deleteLutGroup(dataDir: string, id: unknown): Promise<boolean> {
  if (typeof id !== 'string' || !GROUP_ID.test(id)) return false;
  const library = await readLutLibrary(dataDir);
  const before = library.groups.length;
  library.groups = library.groups.filter((item) => item.id !== id);
  if (library.groups.length === before) return false;
  for (const item of Object.values(library.items)) {
    if (item.group === id) delete item.group;
  }
  await writeLutLibrary(dataDir, library);
  return true;
}

/** 改一支表的显示名 / 所属分组。`groupId: null` = 移出分组。 */
export async function setLutMeta(
  dataDir: string,
  id: unknown,
  patch: { title?: unknown; groupId?: unknown },
): Promise<boolean> {
  const safe = sanitizeLutId(id);
  if (!safe) return false;
  // 只改现存那支：别给已删掉的文件在 library.json 里留条目
  if (!existsSync(join(lutDir(dataDir), safe))) return false;
  const library = await readLutLibrary(dataDir);
  const current = library.items[safe] ?? {};
  if ('title' in patch) {
    const title = sanitizeGroupName(patch.title);
    if (title) current.title = title;
    else delete current.title;
  }
  if ('groupId' in patch) {
    const wanted = patch.groupId;
    if (typeof wanted === 'string' && library.groups.some((group) => group.id === wanted)) {
      current.group = wanted;
    } else {
      delete current.group;
    }
  }
  if (current.title || current.group) library.items[safe] = current;
  else delete library.items[safe];
  await writeLutLibrary(dataDir, library);
  return true;
}

/**
 * 表头 + 行数校验：导入时挡坏文件用。
 * 只认 `TITLE` / `LUT_3D_SIZE` / `LUT_1D_SIZE`，其余大写关键字一律跳过（DOMAIN_* 等）。
 */
export function inspectCube(text: string): CubeInfo | null {
  if (typeof text !== 'string' || !text) return null;
  let size = 0;
  let oneD = false;
  let title = '';
  let rows = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith('TITLE')) {
      title = line.slice(5).trim().replace(/^"|"$/g, '');
      continue;
    }
    if (upper.startsWith('LUT_3D_SIZE')) {
      const value = Math.round(Number(line.split(/\s+/)[1]));
      if (Number.isFinite(value) && value > 0) size = value;
      oneD = false;
      continue;
    }
    if (upper.startsWith('LUT_1D_SIZE')) {
      const value = Math.round(Number(line.split(/\s+/)[1]));
      if (Number.isFinite(value) && value > 0) size = value;
      oneD = true;
      continue;
    }
    if (KEYWORD.test(upper)) continue;
    rows += 1;
  }
  if (!size) return null;
  if (oneD) {
    if (size < 2 || size > 65536 || rows < size) return null;
    return { size: 33, flat: true, title, rows };
  }
  if (size < 2 || size > 65) return null;
  if (rows < size * size * size) return null;
  return { size, flat: false, title, rows };
}

/**
 * 只读文件头 4KB 的轻量解析（列表用）。
 * 数据行永远数不够，所以这里不校验行数，只看 TITLE 与表尺寸。
 */
function inspectCubeHeader(head: string): { size: number; flat: boolean; title: string } | null {
  let size = 0;
  let oneD = false;
  let title = '';
  for (const raw of head.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith('TITLE')) {
      title = line.slice(5).trim().replace(/^"|"$/g, '');
      continue;
    }
    if (upper.startsWith('LUT_3D_SIZE')) {
      const value = Math.round(Number(line.split(/\s+/)[1]));
      if (Number.isFinite(value) && value > 0) size = value;
      oneD = false;
      continue;
    }
    if (upper.startsWith('LUT_1D_SIZE')) {
      const value = Math.round(Number(line.split(/\s+/)[1]));
      if (Number.isFinite(value) && value > 0) size = value;
      oneD = true;
      continue;
    }
  }
  if (!size) return null;
  if (oneD) return { size: 33, flat: true, title };
  return { size, flat: false, title };
}

/** 把用户给的名字收拾成安全文件名；`null` = 不能用（含路径、含非法字符、太长）。 */
export function sanitizeLutId(raw: unknown): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.length > 120) return null;
  if (ILLEGAL_NAME.test(trimmed)) return null;
  if (trimmed.includes('..')) return null;
  const name = CUBE_NAME.test(trimmed) ? trimmed : `${trimmed}.cube`;
  if (name === '.cube' || name.startsWith('.')) return null;
  if (basename(name) !== name) return null;
  return name;
}

/** 名字 → 文件名（去扩展名、清非法字符；空名给时间戳）。 */
export function lutFileNameFor(rawName: string): string {
  const cleaned = String(rawName ?? '')
    .replace(CUBE_NAME, '')
    .replace(ILLEGAL_NAME, '')
    .replace(/\.\./g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const base = cleaned || `LUT ${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`;
  return `${base}.cube`;
}

/** 读文件头（前 4KB）拿 TITLE / 尺寸：列表不能为一支 1MB 的表把整份读进来。 */
async function readCubeInfo(path: string): Promise<{ size: number; flat: boolean; title: string } | null> {
  try {
    const handle = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return inspectCubeHeader(buffer.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function readSidecar(dataDir: string, id: string): Promise<CubeSidecar | null> {
  try {
    const text = await readFile(join(lutDir(dataDir), `${id}.json`), 'utf8');
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as CubeSidecar) : null;
  } catch {
    return null;
  }
}

/**
 * 库里的 LUT 列表（按显示名排序；坏掉的文件跳过，不让一支坏表毁掉整个列表）。
 * 同时把 `library.json` 的分组/改名并进来——画廊一次请求就能画出分组与卡片。
 */
export async function listLuts(
  dataDir: string,
): Promise<{ luts: LutEntry[]; groups: LutGroup[] }> {
  const dir = lutDir(dataDir);
  const library = await readLutLibrary(dataDir);
  let names: string[] = [];
  try {
    names = (await readdir(dir)).filter((name) => CUBE_NAME.test(name));
  } catch {
    return { luts: [], groups: library.groups };
  }
  const entries: LutEntry[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let bytes = 0;
    let updatedAt = 0;
    try {
      const fileStat = await stat(path);
      bytes = fileStat.size;
      updatedAt = fileStat.mtimeMs;
    } catch {
      continue;
    }
    const info = await readCubeInfo(path);
    const sidecar = await readSidecar(dataDir, name);
    const stored = library.items[name];
    entries.push({
      id: name,
      name: (stored?.title || info?.title || name.replace(CUBE_NAME, '')).slice(0, 80),
      size: info?.size ?? 33,
      bytes,
      updatedAt,
      flat: info?.flat === true,
      generated: sidecar?.generated === true,
      group: stored?.group ?? null,
      ...(sidecar?.method ? { method: sidecar.method } : {}),
      ...(sidecar?.lightness ? { lightness: sidecar.lightness } : {}),
      ...(sidecar?.sourceUrl ? { sourceUrl: sidecar.sourceUrl } : {}),
      ...(sidecar?.referenceUrl ? { referenceUrl: sidecar.referenceUrl } : {}),
      createdAt: sidecar?.createdAt ? Date.parse(sidecar.createdAt) || updatedAt : Math.round(updatedAt),
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  return { luts: entries, groups: library.groups };
}

export async function readLutText(dataDir: string, id: string): Promise<string | null> {
  const safe = sanitizeLutId(id);
  if (!safe) return null;
  try {
    return await readFile(join(lutDir(dataDir), safe), 'utf8');
  } catch {
    return null;
  }
}

/**
 * 落盘一支 LUT。`name` 只当显示名/文件名，id 永远是 `<清洗后的名字>.cube`；
 * 同名直接覆盖（用户拖进来的更新版就该顶掉旧的）。
 */
export async function saveLutText(
  dataDir: string,
  input: { name?: string; text: string; generated?: boolean; meta?: CubeSidecar },
): Promise<{ entry: LutEntry } | { error: string; code: string }> {
  const text = typeof input.text === 'string' ? input.text : '';
  if (!text.trim()) return { error: 'LUT 内容是空的。', code: 'LUT_EMPTY' };
  if (Buffer.byteLength(text, 'utf8') > MAX_LUT_BYTES) {
    return { error: 'LUT 太大（超过 8MB）。', code: 'LUT_TOO_LARGE' };
  }
  const info = inspectCube(text);
  if (!info) return { error: '不是有效的 .cube（缺 LUT_3D_SIZE 或数据行不够）。', code: 'LUT_INVALID' };
  const id = sanitizeLutId(lutFileNameFor(input.name || info.title || ''));
  if (!id) return { error: 'LUT 文件名不合法。', code: 'LUT_BAD_NAME' };
  const dir = lutDir(dataDir);
  await mkdir(dir, { recursive: true });
  const path = join(dir, id);
  await writeFile(path, text, 'utf8');
  if (input.generated) {
    await writeFile(
      join(dir, `${id}.json`),
      JSON.stringify({ generated: true, createdAt: new Date().toISOString(), ...(input.meta ?? {}) }, null, 2),
      'utf8',
    );
  }
  const fileStat = await stat(path);
  const library = await readLutLibrary(dataDir);
  const stored = library.items[id];
  return {
    entry: {
      id,
      name: (stored?.title || info.title || id.replace(CUBE_NAME, '')).slice(0, 80),
      size: info.size,
      bytes: fileStat.size,
      updatedAt: fileStat.mtimeMs,
      flat: info.flat,
      generated: input.generated === true,
      group: stored?.group ?? null,
      createdAt: Math.round(fileStat.mtimeMs),
    },
  };
}

export async function deleteLut(dataDir: string, id: string): Promise<boolean> {
  const safe = sanitizeLutId(id);
  if (!safe) return false;
  const dir = lutDir(dataDir);
  for (const target of [join(dir, safe), join(dir, `${safe}.json`)]) {
    try {
      await unlink(target);
    } catch {
      // 不存在就算了（侧车可能本来就没写）
    }
  }
  const gone = !existsSync(join(dir, safe));
  if (gone) {
    // 分组归属/改名也一起清掉，别在 library.json 里留死条目
    const library = await readLutLibrary(dataDir);
    if (library.items[safe]) {
      delete library.items[safe];
      await writeLutLibrary(dataDir, library);
    }
  }
  return gone;
}

/** 诊断：库目录在哪、建出来没有（`/status` 与 `GET /luts` 都用）。 */
export function lutLibraryStatus(dataDir: string): { dir: string; exists: boolean } {
  const dir = lutDir(dataDir);
  return { dir, exists: existsSync(dir) };
}
