/**
 * GradeMirror 外挂 CLI 集成（v1.130）。
 *
 * 为什么是「外挂进程」而不是把算法搬进来：
 *   - GradeMirror 自有代码是 AGPL-3.0-only，本仓库是 AIFISHER 非商用许可；
 *     混源代码会逼整个插件按 AGPL 分发（与非商用条款互斥），只能在进程边界上做聚合；
 *   - 它是 Python + torch 的桌面程序（CPU 371 MB / GPU 2×1.45 GB），塞进 DSH 进程不现实。
 * 所以这里只做三件事：**找 exe → 起进程 → 把导出的 PNG 落进项目素材库**。
 *
 * 契约（改前先读）：
 *   - 只跑本机素材：两个输入必须是本插件媒体 URL（`/api/aifisher/canvas/media/...`），
 *     远程 URL 一律 422 —— 下载远程图再喂给它等于把别人的图落盘，语义不对；
 *   - 同一时刻只允许一对图在跑（一次 CPU 快速仿色在 24MP 上要 9 分钟，排队比并发更可预期）；
 *   - 命令行参数**不写死**：`<数据目录>/grademirror.json` 的 `fitArgs` 就是完整 argv 模板，
 *     CLI 是 preview 版、参数随时会变，改一个字段比重新构建强；`{source}`/`{reference}`/
 *     `{mode}`/`{backend}`/`{alpha}`/`{project}`/`{export}` 由这里替换。
 *   - 第一次失败若是「认不出参数」（不同 preview 版 `--backend` / `--execution-backend`
 *     两种写法），自动换一套再试一次，仍失败就把原始 stderr 原文回给界面。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MediaStore } from './mediaStore';

/** 一次仿色最多跑多久（精细模式 24MP CPU 实测 24 分钟，留一倍余量）。 */
const DEFAULT_TIMEOUT_MS = 45 * 60 * 1000;
/** 收集 stdout/stderr 的上限：CLI 的 `--json` 会打印一份回执，几百行以内够了。 */
const OUTPUT_LIMIT = 256 * 1024;
/** 进程表里留多少条历史（界面只读最近一条，历史给诊断用）。 */
const JOB_KEEP = 40;

export interface GradeMirrorConfig {
  /** CLI 可执行文件；空串 = 交给自动探测。**也接受 .mjs/.cjs 脚本路径**（回归用假 CLI）。 */
  cliPath: string;
  mode: 'fast' | 'fine';
  backend: 'cpu' | 'gpu';
  /** 仿色强度 0–1（GradeMirror 的 `--alpha`：1 = 全量，0.75 = 75%）。 */
  alpha: number;
  timeoutMs: number;
  /** 完整 argv 模板；`{source}` 等占位符由 runFit 替换。 */
  fitArgs: string[];
}

export const DEFAULT_FIT_ARGS = [
  'fit',
  '--source',
  '{source}',
  '--reference',
  '{reference}',
  '--mode',
  '{mode}',
  '--backend',
  '{backend}',
  '--out',
  '{project}',
  '--export',
  '{export}',
  '--alpha',
  '{alpha}',
  '--json',
];

const DEFAULT_CONFIG: GradeMirrorConfig = {
  cliPath: '',
  mode: 'fast',
  backend: 'cpu',
  alpha: 1,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  fitArgs: DEFAULT_FIT_ARGS,
};

/**
 * 便携版常见的落点。**只是候选**，找不到就回 found:false 并让用户填 `cliPath`：
 * 下载解压到哪儿是用户的自由，猜错只会让人以为插件坏了。
 */
function cliCandidates(): string[] {
  const list: string[] = [];
  const env = process.env;
  const add = (dir: string | undefined) => {
    if (!dir) return;
    for (const name of ['GradeMirror-CPU', 'GradeMirror-GPU', 'GradeMirror']) {
      list.push(join(dir, name, 'GradeMirror-CLI.exe'));
    }
  };
  add('D:\\AllAssets');
  add('E:\\AllAssets');
  add(env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs') : undefined);
  add(env.LOCALAPPDATA);
  add(env.USERPROFILE);
  add(env.USERPROFILE ? join(env.USERPROFILE, 'Downloads') : undefined);
  add(env.USERPROFILE ? join(env.USERPROFILE, 'Desktop') : undefined);
  add('C:\\Program Files');
  add('C:\\Program Files (x86)');
  return list;
}

function isTruthyMode(value: unknown): value is 'fast' | 'fine' {
  return value === 'fast' || value === 'fine';
}

function isBackend(value: unknown): value is 'cpu' | 'gpu' {
  return value === 'cpu' || value === 'gpu';
}

/** 配置的落盘位置：跟画布其它 JSON 同一个数据目录（`data-dir.json` 指到哪儿就在哪儿）。 */
export function gradeMirrorConfigPath(dataDir: string): string {
  return join(dataDir, 'grademirror.json');
}

export async function readGradeMirrorConfig(dataDir: string): Promise<GradeMirrorConfig> {
  const config: GradeMirrorConfig = { ...DEFAULT_CONFIG, fitArgs: [...DEFAULT_FIT_ARGS] };
  try {
    const raw = await readFile(gradeMirrorConfigPath(dataDir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<GradeMirrorConfig>;
    if (typeof parsed.cliPath === 'string') config.cliPath = parsed.cliPath.trim();
    if (isTruthyMode(parsed.mode)) config.mode = parsed.mode;
    if (isBackend(parsed.backend)) config.backend = parsed.backend;
    if (typeof parsed.alpha === 'number' && Number.isFinite(parsed.alpha)) {
      config.alpha = Math.min(1, Math.max(0, parsed.alpha));
    }
    if (typeof parsed.timeoutMs === 'number' && parsed.timeoutMs > 0) {
      config.timeoutMs = Math.trunc(parsed.timeoutMs);
    }
    if (Array.isArray(parsed.fitArgs) && parsed.fitArgs.every((item) => typeof item === 'string')) {
      const args = parsed.fitArgs.filter((item): item is string => typeof item === 'string');
      if (args.length) config.fitArgs = args;
    }
  } catch {
    /* 没有配置文件 / 内容坏了 → 用默认值，不报错（第一次用就是没有这个文件） */
  }
  const envCli = process.env.GRADEMIRROR_CLI?.trim();
  if (envCli) config.cliPath = envCli;
  const envMode = process.env.GRADEMIRROR_MODE?.trim();
  if (isTruthyMode(envMode)) config.mode = envMode;
  const envBackend = process.env.GRADEMIRROR_BACKEND?.trim();
  if (isBackend(envBackend)) config.backend = envBackend;
  return config;
}

/** 把界面/agent 传来的补丁合并进配置文件（只认已知字段，写前不校验路径存在性）。 */
export async function writeGradeMirrorConfig(
  dataDir: string,
  patch: Record<string, unknown>,
): Promise<GradeMirrorConfig> {
  const current = await readGradeMirrorConfig(dataDir);
  const next: GradeMirrorConfig = { ...current, fitArgs: [...current.fitArgs] };
  if (typeof patch.cliPath === 'string') next.cliPath = patch.cliPath.trim();
  if (isTruthyMode(patch.mode)) next.mode = patch.mode;
  if (isBackend(patch.backend)) next.backend = patch.backend;
  if (typeof patch.alpha === 'number' && Number.isFinite(patch.alpha)) {
    next.alpha = Math.min(1, Math.max(0, patch.alpha));
  }
  if (typeof patch.timeoutMs === 'number' && patch.timeoutMs > 0) {
    next.timeoutMs = Math.trunc(patch.timeoutMs);
  }
  if (Array.isArray(patch.fitArgs) && patch.fitArgs.every((item) => typeof item === 'string')) {
    const args = patch.fitArgs.filter((item): item is string => typeof item === 'string');
    if (args.length) next.fitArgs = args;
  }
  await mkdir(dataDir, { recursive: true });
  await writeFile(gradeMirrorConfigPath(dataDir), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/**
 * 真正的 CLI 路径：显式配置 > 环境变量 > 候选扫描；都找不到回空串。
 *
 * 显式写了路径也要**验在不在**：用户把 `GradeMirror-CLI.exe` 拼错、或者把整包解压到别处时，
 * 报 found=true 只会在点按钮那一刻变成 `spawn ENOENT`，界面反而看不懂。
 */
export function resolveCliPath(config: GradeMirrorConfig): string {
  const exists = (candidate: string): boolean => {
    try {
      return Boolean(candidate) && existsSync(candidate);
    } catch {
      return false;
    }
  };
  if (config.cliPath) return exists(config.cliPath) ? config.cliPath : '';
  const env = process.env.GRADEMIRROR_CLI?.trim();
  if (env) return exists(env) ? env : '';
  for (const candidate of cliCandidates()) {
    if (exists(candidate)) return candidate;
  }
  return '';
}

/** `.mjs/.cjs/.js` 的假 CLI（回归用）要走 node 解释器，其余按原生可执行文件起。 */
function runnerFor(cliPath: string): { command: string; prefix: string[] } {
  if (/\.(mjs|cjs|js)$/i.test(cliPath)) {
    return { command: process.execPath, prefix: [cliPath] };
  }
  return { command: cliPath, prefix: [] };
}

export function expandFitArgs(
  template: readonly string[],
  vars: Record<string, string>,
): string[] {
  return template.map((token) => token.replace(/\{(\w+)\}/g, (whole, key: string) => vars[key] ?? whole));
}

/**
 * 参数方言兜底：preview 版之间 `--backend` 与 `--execution-backend` 都出现过，
 * 认不出参数时换这一套再试一次（别在 UI 上让用户自己去猜）。
 */
export function alternateFitArgs(args: readonly string[]): string[] {
  return args.map((token) =>
    token === '--backend' ? '--execution-backend' : token === '--execution-backend' ? '--backend' : token,
  );
}

const UNKNOWN_ARG_PATTERN = /unrecognized arguments|no such option|unknown option|invalid choice|could not parse/i;

export type GradeMirrorJobState = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface GradeMirrorJob {
  id: string;
  projectId: string;
  nodeId?: string;
  state: GradeMirrorJobState;
  /** 给界面直接显示的一句话（不翻译 CLI 的措辞，只说我们在做什么）。 */
  message: string;
  startedAt: string;
  endedAt?: string;
  elapsedMs?: number;
  exitCode?: number | null;
  /** 落进素材库后的 URL（成功才有）。 */
  url?: string;
  error?: string;
  /** CLI 原始输出尾部（失败时给用户看原文，不加工）。 */
  detail?: string;
  mode?: 'fast' | 'fine';
  backend?: 'cpu' | 'gpu';
}

interface RunFitInput {
  dataDir: string;
  mediaStore: MediaStore;
  projectId: string;
  nodeId?: string;
  sourceUrl: string;
  referenceUrl: string;
  mode?: 'fast' | 'fine';
  backend?: 'cpu' | 'gpu';
  alpha?: number;
}

const jobs = new Map<string, GradeMirrorJob>();

function runningJob(): GradeMirrorJob | undefined {
  for (const job of jobs.values()) if (job.state === 'running') return job;
  return undefined;
}

function pruneJobs(): void {
  if (jobs.size <= JOB_KEEP) return;
  const finished = [...jobs.values()]
    .filter((job) => job.state !== 'running')
    .sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  while (jobs.size > JOB_KEEP && finished.length) {
    const victim = finished.shift();
    if (victim) jobs.delete(victim.id);
  }
}

export function readGradeMirrorJob(id: string): GradeMirrorJob | null {
  return jobs.get(id) ?? null;
}

export function cancelGradeMirrorJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job || job.state !== 'running') return false;
  job.state = 'cancelled';
  job.message = '已取消';
  const running = runningProcesses.get(id);
  if (!running) {
    // 还有一小段窗口：作业已建档、进程还没起（executeJob 在等 mkdir）。
    // 这种也要能取消，否则用户点了没反应；executeJob 起进程前会自查状态并退出。
    return true;
  }
  try {
    running.kill();
  } catch {
    return false;
  } finally {
    runningProcesses.delete(id);
  }
  return true;
}

/** 进程表：取消 / 超时都要能摸到 child（Windows 上 kill 只杀直接子进程，够用了）。 */
const runningProcesses = new Map<string, { kill: () => void }>();

function newJobId(): string {
  return `gm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** 从 CLI 输出里挑一句最像「现在到哪一步了」的文字（`--json` 回执也会被缩成一行）。 */
export function summarizeOutput(stdout: string, stderr: string): string | undefined {
  const text = `${stdout}`.trim() || `${stderr}`.trim();
  if (!text) return undefined;
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length) return undefined;
  const last = lines[lines.length - 1].trim();
  try {
    const parsed = JSON.parse(last) as Record<string, unknown>;
    const interesting = ['stage', 'state', 'status', 'message', 'progress', 'phase', 'mode'];
    const picked = interesting
      .map((key) => (parsed[key] === undefined ? null : `${key}=${String(parsed[key])}`))
      .filter((item): item is string => Boolean(item));
    if (picked.length) return picked.join(' ');
    return last.length > 400 ? `${last.slice(0, 400)}…` : last;
  } catch {
    return last.length > 400 ? `${last.slice(0, 400)}…` : last;
  }
}

/**
 * 起一次仿色。**同步返回 jobId**（界面立刻显示「排队中」，不阻塞请求），
 * 真正的等待在后台推进；失败原因写进 job.error，界面轮询拿得到。
 */
export async function runGradeMirrorFit(
  input: RunFitInput,
): Promise<{ job: GradeMirrorJob } | { error: string; code: string; status: number }> {
  const busy = runningJob();
  if (busy) {
    return {
      error: `已经有一对图在跑（${busy.projectId}），等它结束再点一次。`,
      code: 'GRADEMIRROR_BUSY',
      status: 409,
    };
  }
  const source = input.mediaStore.localPathForUrl(input.sourceUrl);
  if (!source) {
    return {
      error: '原片必须是本机素材（画布里已出图/已上传的图），远程链接不行。',
      code: 'GRADEMIRROR_LOCAL_ONLY',
      status: 422,
    };
  }
  const reference = input.mediaStore.localPathForUrl(input.referenceUrl);
  if (!reference) {
    return {
      error: '调色参考必须是本机素材（画布里已出图/已上传的图），远程链接不行。',
      code: 'GRADEMIRROR_LOCAL_ONLY',
      status: 422,
    };
  }
  if (source.path === reference.path) {
    return { error: '原片和参考是同一张图，仿色没有意义。', code: 'GRADEMIRROR_SAME_IMAGE', status: 422 };
  }

  const config = await readGradeMirrorConfig(input.dataDir);
  const cliPath = resolveCliPath(config);
  if (!cliPath) {
    return {
      error:
        '没找到 GradeMirror-CLI.exe。先下载便携版解压到本机，再在 '
        + `${gradeMirrorConfigPath(input.dataDir)} 里写 {"cliPath":"D:\\\\...\\\\GradeMirror-CLI.exe"}`
        + '（或设环境变量 GRADEMIRROR_CLI）。',
      code: 'GRADEMIRROR_CLI_MISSING',
      status: 503,
    };
  }

  const mode = input.mode ?? config.mode;
  const backend = input.backend ?? config.backend;
  const alpha = Math.min(1, Math.max(0, input.alpha ?? config.alpha));
  const id = newJobId();
  const job: GradeMirrorJob = {
    id,
    projectId: input.projectId,
    ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    state: 'running',
    message: '正在启动 GradeMirror…',
    startedAt: new Date().toISOString(),
    mode,
    backend,
  };
  jobs.set(id, job);
  pruneJobs();

  const jobDir = join(input.dataDir, 'grademirror', 'jobs', id);
  const exportPath = join(jobDir, 'match.png');
  const projectPath = join(jobDir, 'match.grademirror');

  void executeJob({
    job,
    jobDir,
    cliPath,
    config,
    mode,
    backend,
    alpha,
    sourcePath: source.path,
    referencePath: reference.path,
    exportPath,
    projectPath,
    mediaStore: input.mediaStore,
    projectId: input.projectId,
    nodeId: input.nodeId,
  });

  return { job };
}

interface ExecuteInput {
  job: GradeMirrorJob;
  jobDir: string;
  cliPath: string;
  config: GradeMirrorConfig;
  mode: 'fast' | 'fine';
  backend: 'cpu' | 'gpu';
  alpha: number;
  sourcePath: string;
  referencePath: string;
  exportPath: string;
  projectPath: string;
  mediaStore: MediaStore;
  projectId: string;
  nodeId?: string;
}

interface SpawnOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

function spawnOnce(
  cliPath: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  onSpawn: (killer: { kill: () => void }) => void,
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    const runner = runnerFor(cliPath);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(runner.command, [...runner.prefix, ...args], {
      cwd,
      windowsHide: true,
      // 不设 shell：参数里带空格/中文路径时由 spawn 自己转义，别让 cmd 再解析一遍
      shell: false,
    });
    const killer = {
      kill: () => {
        try {
          child.kill();
        } catch {
          /* 已经退出 */
        }
      },
    };
    onSpawn(killer);
    const timer = setTimeout(() => {
      timedOut = true;
      killer.kill();
    }, timeoutMs);
    const push = (target: 'out' | 'err', chunk: Buffer) => {
      if (target === 'out') {
        if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString('utf8');
      } else if (stderr.length < OUTPUT_LIMIT) {
        stderr += chunk.toString('utf8');
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => push('out', chunk));
    child.stderr?.on('data', (chunk: Buffer) => push('err', chunk));
    child.on('error', (error: Error & { code?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timedOut, spawnError: error.message || String(error) });
    });
    child.on('close', (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

async function executeJob(input: ExecuteInput): Promise<void> {
  const { job } = input;
  const startedAt = Date.now();
  const finish = (patch: Partial<GradeMirrorJob>) => {
    Object.assign(job, patch);
    job.endedAt = new Date().toISOString();
    job.elapsedMs = Math.max(0, Date.now() - startedAt);
    runningProcesses.delete(job.id);
  };

  try {
    await mkdir(input.jobDir, { recursive: true });
  } catch (error) {
    job.state = 'failed';
    job.error = `建工作目录失败：${error instanceof Error ? error.message : String(error)}`;
    job.message = '失败';
    finish({});
    return;
  }
  // 用户在建目录这段时间里点了取消：别再白起一个几分钟的进程
  if (job.state !== 'running') {
    finish({});
    return;
  }

  const vars: Record<string, string> = {
    source: input.sourcePath,
    reference: input.referencePath,
    mode: input.mode,
    backend: input.backend,
    alpha: String(input.alpha),
    project: input.projectPath,
    export: input.exportPath,
  };
  let args = expandFitArgs(input.config.fitArgs, vars);
  let outcome = await spawnOnce(
    input.cliPath,
    args,
    input.jobDir,
    input.config.timeoutMs,
    (killer) => runningProcesses.set(job.id, killer),
  );

  // 参数方言兜底：只换一次，别把一次算错的失败当成 CLI 不可用
  if (
    !outcome.spawnError &&
    outcome.code !== 0 &&
    !existsSync(input.exportPath) &&
    UNKNOWN_ARG_PATTERN.test(`${outcome.stderr}\n${outcome.stdout}`)
  ) {
    const retry = alternateFitArgs(args);
    if (retry.join(' ') !== args.join(' ')) {
      job.message = '换一套参数重试…';
      args = retry;
      outcome = await spawnOnce(
        input.cliPath,
        args,
        input.jobDir,
        input.config.timeoutMs,
        (killer) => runningProcesses.set(job.id, killer),
      );
    }
  }

  const tail = summarizeOutput(outcome.stdout, outcome.stderr);
  if (outcome.spawnError) {
    job.state = 'failed';
    job.message = '启动失败';
    job.error = `起不了 GradeMirror-CLI：${outcome.spawnError}`;
    finish({ exitCode: null, ...(tail ? { detail: tail } : {}) });
    return;
  }
  if (outcome.timedOut) {
    job.state = 'failed';
    job.message = '超时';
    job.error = `等了 ${Math.round(input.config.timeoutMs / 60000)} 分钟还没跑完，已中止（精细模式大图更慢，可在 grademirror.json 调大 timeoutMs）。`;
    finish({ exitCode: outcome.code, ...(tail ? { detail: tail } : {}) });
    return;
  }
  // 用户点了取消：close 回调晚于 cancel 的状态改写，这里不能再按「成功」继续走下去。
  // 走一次显式宽化：TS 在上面 `state !== 'running'` 提前返回后已经把类型收窄成 'running'。
  if ((job.state as GradeMirrorJobState) !== 'running') {
    finish({});
    return;
  }
  if (outcome.code !== 0) {
    job.state = 'failed';
    job.message = '失败';
    job.error = `GradeMirror 返回码 ${outcome.code ?? 'null'}`;
    finish({ exitCode: outcome.code, ...(tail ? { detail: tail } : {}) });
    return;
  }
  if (!existsSync(input.exportPath)) {
    job.state = 'failed';
    job.message = '没有产物';
    job.error = 'GradeMirror 说跑完了，但没有导出文件（检查 fitArgs 里 --export 的位置）。';
    finish({ exitCode: outcome.code, ...(tail ? { detail: tail } : {}) });
    return;
  }

  job.message = '落进素材库…';
  try {
    const record = await input.mediaStore.copyFrom({
      sourcePath: input.exportPath,
      projectId: input.projectId,
      type: 'images',
      filename: `match-${Date.now()}.png`,
      source: 'edit',
      extra: {
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        model: 'GradeMirror',
        prompt: `参考仿色 · ${input.mode} · ${input.backend}`,
        grademirror: {
          mode: input.mode,
          backend: input.backend,
          alpha: input.alpha,
          project: input.projectPath,
        },
      },
    });
    job.state = 'succeeded';
    job.message = '完成';
    job.url = record.url;
    finish({ exitCode: outcome.code, ...(tail ? { detail: tail } : {}) });
  } catch (error) {
    job.state = 'failed';
    job.message = '落盘失败';
    job.error = error instanceof Error ? error.message : String(error);
    finish({ exitCode: outcome.code, ...(tail ? { detail: tail } : {}) });
  }
}

/** `doctor --json` 探活：不走资产、不落盘，只回答「这个 exe 到底能不能跑」。 */
export async function probeGradeMirror(dataDir: string): Promise<{
  ok: boolean;
  cliPath: string;
  exitCode: number | null;
  output?: string;
  error?: string;
}> {
  const config = await readGradeMirrorConfig(dataDir);
  const cliPath = resolveCliPath(config);
  if (!cliPath) return { ok: false, cliPath: '', exitCode: null, error: '没找到 GradeMirror-CLI.exe' };
  const outcome = await spawnOnce(
    cliPath,
    ['doctor', '--json'],
    dataDir,
    Math.min(config.timeoutMs, 60_000),
    () => {},
  );
  const output = summarizeOutput(outcome.stdout, outcome.stderr);
  if (outcome.spawnError) {
    return { ok: false, cliPath, exitCode: null, error: outcome.spawnError };
  }
  const ok = outcome.code === 0 && !outcome.timedOut;
  return {
    ok,
    cliPath,
    exitCode: outcome.code,
    ...(output ? { output } : {}),
    ...(ok ? {} : { error: outcome.timedOut ? 'doctor 超时' : `doctor 返回码 ${outcome.code}` }),
  };
}

export function gradeMirrorStatus(dataDir: string): Record<string, unknown> {
  const running = runningJob();
  return {
    configPath: gradeMirrorConfigPath(dataDir),
    running: running ? { id: running.id, projectId: running.projectId, mode: running.mode } : null,
    jobs: [...jobs.values()].slice(-5).map((job) => ({ id: job.id, state: job.state, url: job.url })),
    cli: {
      envOverride: Boolean(process.env.GRADEMIRROR_CLI?.trim()),
      candidates: cliCandidates(),
    },
  };
}

/** 给 `/status` 用的**同步**摘要（路由里不方便 await 一长串）。 */
export function gradeMirrorDiagnostics(): Record<string, unknown> {
  const running = runningJob();
  return {
    running: running ? running.id : null,
    jobs: jobs.size,
    lastError: [...jobs.values()].reverse().find((job) => job.state === 'failed')?.error ?? null,
  };
}
