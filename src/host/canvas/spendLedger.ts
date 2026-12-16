/**
 * 项目级生成账本 + 批前预估 + 软预算（P1 成本治理）。
 *
 * 定位：这是**估算账本**，不是供应商账单。画布的准备批次（GenerationPlanRecord）
 * 已经带了模型、参数说明、生成数量；这里在批次落库/状态变化时记一条，按 host 已知的
 * 模型价目（ZZAI / 百炼图像 profile 的 cost 表）估算金额。价目表里没有的模型记
 * `estimatedCny: null` 并计入 unknownItems——绝不假装知道价格。
 *
 * 软预算只告警、不拦截：确认与费用授权永远只在画布 UI（prepareGeneration 仍只产出
 * awaiting-approval）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CloudChannel, CloudChannelModel } from '../generation/cloudChannels';
import {
  channelModelName,
  dashscopeImageProfile,
  zzaiImageProfile,
} from '../generation/cloudChannels';
import type { GenerationPlanRecord } from './generationPlans';

export interface SpendLedgerItem {
  nodeId: string;
  title: string;
  model: string;
  kind: string;
  count: number;
  resolution?: string;
  duration?: number;
  estimatedCny: number | null;
  priceSource: string;
  state: string;
}

export interface SpendLedgerEntry {
  id: string;
  planId: string;
  projectId: string;
  sessionId?: string;
  state: string;
  /** pending 批次的过期时刻（超过后不再计入 pendingCny）。 */
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
  items: SpendLedgerItem[];
  /** 已知单价项之和；unknownItems > 0 时这是下限。 */
  estimatedCny: number;
  knownItems: number;
  unknownItems: number;
}

interface SpendProject {
  budgetCny?: number;
  entries: SpendLedgerEntry[];
  updatedAt?: number;
}

interface SpendFile {
  version: 1;
  projects: Record<string, SpendProject>;
}

export interface SpendLedgerOptions {
  /** 账本文件（调用方给 `<数据目录>/canvas-spend.json`）。 */
  filePath: string;
  /** 价目/通道表所在目录；缺省取账本文件同级目录。 */
  dataDir?: string;
  now?: () => number;
  /** 覆盖价目读取（测试注入）；返回 null 表示没有价格资料。 */
  readPriceChannels?: () => CloudChannel[];
}

interface ChannelLiteModel {
  id: string;
  kind: string;
  label?: string;
  channelLabel?: string;
}

interface ChannelPriceIndex {
  byName: Map<string, ChannelLiteModel>;
  byModelId: Map<string, ChannelLiteModel>;
}

const MAX_ENTRIES_PER_PROJECT = 300;
const MAX_PROJECTS = 100;

function roundCny(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clip(value: unknown, limit: number): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function parseResolution(parameters: string): string | undefined {
  const match = /(?:分辨率|档位)[：:]\s*([^\n\r]+)/.exec(parameters);
  const value = match?.[1]?.trim();
  return value ? value.slice(0, 40) : undefined;
}

function parseDuration(parameters: string): number | undefined {
  const match = /时长[^：:\n]*[：:]\s*([\d.]+)/.exec(parameters);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function inferKind(parameters: string, index: ChannelPriceIndex, model: string): string {
  const entry = index.byName.get(model) ?? index.byModelId.get(model);
  if (entry?.kind) return entry.kind;
  if (/视频模式|时长（秒）|duration/.test(parameters)) return 'video';
  if (/音频模式|歌词|audio/.test(parameters)) return 'audio';
  if (/文本模式|语言模式|text/.test(parameters)) return 'text';
  return 'image';
}

export function createSpendLedger(options: SpendLedgerOptions) {
  const filePath = options.filePath;
  const dataDir = options.dataDir ?? dirname(filePath);
  const now = options.now ?? (() => Date.now());
  let data: SpendFile = load();

  function load(): SpendFile {
    try {
      if (!existsSync(filePath)) return { version: 1, projects: {} };
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<SpendFile>;
      const projects: Record<string, SpendProject> = {};
      for (const [projectId, raw] of Object.entries(parsed.projects ?? {})) {
        if (!projectId || !isRecord(raw)) continue;
        const entries = Array.isArray(raw.entries)
          ? raw.entries.filter((item): item is SpendLedgerEntry => isRecord(item) && typeof (item as SpendLedgerEntry).planId === 'string')
          : [];
        projects[projectId] = {
          ...(typeof raw.budgetCny === 'number' && Number.isFinite(raw.budgetCny) && raw.budgetCny >= 0
            ? { budgetCny: raw.budgetCny }
            : {}),
          entries: entries.slice(-MAX_ENTRIES_PER_PROJECT),
          ...(typeof raw.updatedAt === 'number' ? { updatedAt: raw.updatedAt } : {}),
        };
      }
      return { version: 1, projects };
    } catch {
      return { version: 1, projects: {} };
    }
  }

  function persist(): void {
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const temp = `${filePath}.tmp`;
      writeFileSync(temp, `${JSON.stringify({ version: 1, projects: data.projects }, null, 2)}\n`, 'utf8');
      renameSync(temp, filePath);
    } catch {
      /* 账本写不进去不影响生成/确认；下一次更新会再试 */
    }
  }

  function readChannels(): CloudChannel[] {
    if (options.readPriceChannels) {
      try {
        const list = options.readPriceChannels();
        return Array.isArray(list) ? list : [];
      } catch {
        return [];
      }
    }
    const channelFile = join(dataDir, 'cloud-channels.json');
    try {
      if (!existsSync(channelFile)) return [];
      const parsed = JSON.parse(readFileSync(channelFile, 'utf8')) as { channels?: unknown };
      return Array.isArray(parsed.channels)
        ? parsed.channels.filter(
            (item): item is CloudChannel =>
              isRecord(item) && Array.isArray((item as unknown as CloudChannel).models),
          )
        : [];
    } catch {
      return [];
    }
  }

  function priceIndex(): ChannelPriceIndex {
    const byName = new Map<string, ChannelLiteModel>();
    const byModelId = new Map<string, ChannelLiteModel>();
    for (const channel of readChannels()) {
      for (const model of channel.models ?? []) {
        const typed = model as CloudChannelModel;
        const name = channelModelName(channel, typed);
        const entry: ChannelLiteModel = {
          id: typed.id,
          kind: typed.kind,
          ...(typed.label ? { label: typed.label } : {}),
          ...(channel.label ? { channelLabel: channel.label } : {}),
        };
        if (name) byName.set(name, entry);
        if (typed.id) byModelId.set(typed.id, entry);
      }
    }
    return { byName, byModelId };
  }

  function estimateItem(
    raw: { nodeId?: unknown; title?: unknown; model?: unknown; parameters?: unknown; count?: unknown; state?: unknown },
    index: ChannelPriceIndex,
  ): SpendLedgerItem {
    const model = clip(raw.model, 120);
    const parameters = typeof raw.parameters === 'string' ? raw.parameters : '';
    const countRaw = Number(raw.count);
    const count = Number.isFinite(countRaw) && countRaw > 0 ? Math.trunc(countRaw) : 1;
    const resolution = parseResolution(parameters);
    const duration = parseDuration(parameters);
    const kind = inferKind(parameters, index, model);
    let estimatedCny: number | null = null;
    let priceSource = 'unknown';
    if (kind === 'image') {
      const info = index.byName.get(model) ?? index.byModelId.get(model);
      const modelId = info?.id ?? model;
      const profile = zzaiImageProfile(modelId) ?? dashscopeImageProfile(modelId);
      if (profile?.cost && Object.keys(profile.cost).length > 0) {
        const wanted = resolution ?? profile.resolutions?.[0] ?? '';
        const costKey =
          Object.keys(profile.cost).find((key) => key === wanted) ??
          Object.keys(profile.cost).find((key) => key.toLowerCase() === wanted.toLowerCase()) ??
          Object.keys(profile.cost)[0];
        const unit = Number(costKey ? profile.cost[costKey] : undefined);
        if (Number.isFinite(unit) && unit >= 0) {
          estimatedCny = roundCny(unit * count);
          priceSource = `local-price:${profile.resolutions ? 'image-profile' : 'image'}`;
        }
      } else if (profile?.priceNote) {
        priceSource = 'priceNote(unknown)';
      }
    }
    return {
      nodeId: typeof raw.nodeId === 'string' ? raw.nodeId : '',
      title: clip(raw.title, 120) || (typeof raw.nodeId === 'string' ? raw.nodeId : ''),
      model,
      kind,
      count,
      ...(resolution ? { resolution } : {}),
      ...(duration !== undefined ? { duration } : {}),
      estimatedCny,
      priceSource,
      state: typeof raw.state === 'string' ? raw.state : 'pending',
    };
  }

  function projectBlock(projectId: string, create: boolean): SpendProject | undefined {
    if (!projectId) return undefined;
    const existing = data.projects[projectId];
    if (existing) return existing;
    if (!create) return undefined;
    // 控制项目数：老的整块丢弃（账本是本地辅助账，不追求永久归档）。
    const ids = Object.keys(data.projects);
    if (ids.length >= MAX_PROJECTS) {
      const oldest = ids
        .map((id) => ({ id, at: data.projects[id]?.updatedAt ?? 0 }))
        .sort((a, b) => a.at - b.at)[0];
      if (oldest) delete data.projects[oldest.id];
    }
    const block: SpendProject = { entries: [], updatedAt: now() };
    data.projects[projectId] = block;
    return block;
  }

  /** 批次落库/更新时同步账本（幂等：同一 planId 覆盖，不会重复记账）。 */
  function recordPlan(record: GenerationPlanRecord): SpendLedgerEntry | null {
    if (!record || typeof record.projectId !== 'string' || !record.projectId) return null;
    const project = projectBlock(record.projectId, true);
    if (!project) return null;
    const index = priceIndex();
    const items = (record.items ?? []).map((item) => estimateItem(item, index));
    const knownItems = items.filter((item) => item.estimatedCny !== null).length;
    const previous = project.entries.find((entry) => entry.planId === record.id);
    const entry: SpendLedgerEntry = {
      id: previous?.id ?? record.id,
      planId: record.id,
      projectId: record.projectId,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      state: record.state,
      ...(typeof record.expiresAt === 'number' ? { expiresAt: record.expiresAt } : {}),
      createdAt: previous?.createdAt ?? now(),
      updatedAt: now(),
      items,
      estimatedCny: roundCny(items.reduce((sum, item) => sum + (item.estimatedCny ?? 0), 0)),
      knownItems,
      unknownItems: items.length - knownItems,
    };
    if (previous) {
      const indexAt = project.entries.indexOf(previous);
      project.entries[indexAt] = entry;
    } else {
      project.entries.push(entry);
      if (project.entries.length > MAX_ENTRIES_PER_PROJECT) {
        project.entries.splice(0, project.entries.length - MAX_ENTRIES_PER_PROJECT);
      }
    }
    project.updatedAt = now();
    persist();
    return entry;
  }

  function setBudget(projectId: string, value: unknown): { ok: true; budgetCny: number | null } | { ok: false; error: string } {
    if (!projectId) return { ok: false, error: '没有打开项目。' };
    if (value === null || value === undefined || value === '') {
      const project = projectBlock(projectId, false);
      if (project) {
        delete project.budgetCny;
        project.updatedAt = now();
        persist();
      }
      return { ok: true, budgetCny: null };
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) {
      return { ok: false, error: 'budgetCny 必须是非负数字（元）；清除预算用 op:"clear-budget"。' };
    }
    const project = projectBlock(projectId, true);
    if (!project) return { ok: false, error: '没有打开项目。' };
    project.budgetCny = roundCny(number);
    project.updatedAt = now();
    persist();
    return { ok: true, budgetCny: project.budgetCny };
  }

  function summarize(projectId: string, options: { entries?: number } = {}): Record<string, unknown> {
    const project = projectBlock(projectId, false);
    const entries = project?.entries ?? [];
    let spentCny = 0;
    let pendingCny = 0;
    let failedCny = 0;
    let knownItems = 0;
    let unknownItems = 0;
    let totalItems = 0;
    for (const entry of entries) {
      const expiredPending =
        entry.state === 'pending' &&
        typeof entry.expiresAt === 'number' &&
        entry.expiresAt <= now();
      for (const item of entry.items) {
        totalItems += 1;
        if (item.estimatedCny === null) {
          unknownItems += 1;
          continue;
        }
        knownItems += 1;
        if (item.state === 'success') spentCny += item.estimatedCny;
        else if (['failed', 'stopped', 'unconfirmed'].includes(item.state)) failedCny += item.estimatedCny;
        else if (!expiredPending) pendingCny += item.estimatedCny;
      }
    }
    const budgetCny = typeof project?.budgetCny === 'number' ? project.budgetCny : null;
    const committedCny = roundCny(spentCny + pendingCny);
    const overBudget = budgetCny !== null && committedCny > budgetCny;
    const warnings: string[] = [];
    if (overBudget && budgetCny !== null) {
      warnings.push(`软预算提醒：已完成估算已用 ¥${roundCny(spentCny)} + 待生成 ¥${roundCny(pendingCny)} = ¥${committedCny}，超过预算 ¥${budgetCny}。`);
    }
    if (unknownItems > 0) {
      warnings.push(`有 ${unknownItems} 个生成项不在本地价目表里，估算只覆盖已知项；以供应商账单为准。`);
    }
    const limit = Math.max(0, Math.min(50, Math.trunc(options.entries ?? 10)));
    const recent = [...entries]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((entry) => ({
        planId: entry.planId,
        state: entry.state,
        updatedAt: entry.updatedAt,
        estimatedCny: entry.estimatedCny,
        unknownItems: entry.unknownItems,
        items: entry.items.map((item) => ({
          nodeId: item.nodeId,
          title: item.title,
          model: item.model,
          kind: item.kind,
          count: item.count,
          resolution: item.resolution,
          duration: item.duration,
          estimatedCny: item.estimatedCny,
          state: item.state,
        })),
      }));
    return {
      projectId,
      currency: 'CNY',
      estimated: true,
      budgetCny,
      spentCny: roundCny(spentCny),
      pendingCny: roundCny(pendingCny),
      failedCny: roundCny(failedCny),
      committedCny,
      remainingCny: budgetCny === null ? null : roundCny(budgetCny - committedCny),
      overBudget,
      knownItems,
      unknownItems,
      totalItems,
      planCount: entries.length,
      warnings,
      recent,
      hint: '估算账本只读本地价目与准备批次；审批仍只在画布 UI。设软预算：action:"spend" op:"set-budget" budgetCny:5。',
    };
  }

  return {
    filePath,
    recordPlan,
    setBudget,
    summarize,
    stats(): Record<string, unknown> {
      let entries = 0;
      let budgets = 0;
      for (const project of Object.values(data.projects)) {
        entries += project.entries?.length ?? 0;
        if (typeof project.budgetCny === 'number') budgets += 1;
      }
      return { projects: Object.keys(data.projects).length, entries, budgets };
    },
  };
}

export type SpendLedger = ReturnType<typeof createSpendLedger>;
