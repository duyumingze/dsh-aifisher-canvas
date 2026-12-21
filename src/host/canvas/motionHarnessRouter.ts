/**
 * 「启动帧驭」按钮的 host 半（v1.162）。
 *
 * 帧驭（MotionHarness）是本机的动画工作台：装了 `@motionharness/cli` 之后有 `mh` 命令，
 * `mh studio home --no-browser --output-format json` 会在需要时拉起它自己的 daemon，
 * 并返回**本机 Studio 首页**的地址（端口由 daemon 决定，不写死）。
 *
 * 这个文件只做三件事：
 *   1. 找到 `mh`：MOTIONHARNESS_CLI 环境变量 → 常见安装落点 → PATH；
 *   2. 起 `mh studio home` 并读回 URL（25 秒超时，第一次解运行时也不会把请求吊死）；
 *   3. 只把 http(s) 且回环地址的 URL 交回前端 —— 前端的 window.open 只负责打开
 *      帧驭自己的本机 Studio，不会成为「任意 URL 打开器」。
 *
 * 路由（同源围栏已由 restRouter 在入口统一做）：
 *   POST /api/aifisher/canvas/motion-harness/open  → { ok:true, url }
 *   错误仍是 JSON：{ ok:false, code, error }（前端直接把 error 显示出来）
 *   GET  /api/aifisher/canvas/motion-harness/status → 只读：找没找到 mh（排查用，不启动）
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from '../http/httpUtil';

/** 画布 /api 前缀下这一段归本文件。 */
export const MOTION_HARNESS_API_SEGMENT = 'motion-harness';

/** Studio 首页命令行：不自动开浏览器（浏览器由画布 UI 的 window.open 打开）。 */
const STUDIO_HOME_ARGS = ['studio', 'home', '--no-browser', '--output-format', 'json'] as const;
const LAUNCH_TIMEOUT_MS = 25_000;
const OUTPUT_LIMIT = 64 * 1024;

export type MotionHarnessLaunchResult =
  | { ok: true; url: string }
  | { ok: false; status: number; code: string; error: string };

type EnvLike = Record<string, string | undefined>;

function exists(path: string): boolean {
  try {
    return Boolean(path) && existsSync(path);
  } catch {
    return false;
  }
}

/** 把 PATH 里每个目录 × 可执行文件名展开成候选（Windows 要带 PATHEXT）。 */
function pathCandidates(env: EnvLike, platform: NodeJS.Platform): string[] {
  const rawPath = env.PATH ?? env.Path ?? '';
  const dirs = String(rawPath)
    .split(platform === 'win32' ? ';' : ':')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  const names =
    platform === 'win32'
      ? ['mh.cmd', 'mh.exe', 'mh.bat', 'mh.com', 'motionharness.cmd', 'motionharness.exe']
      : ['mh', 'motionharness'];
  const out: string[] = [];
  for (const dir of dirs) for (const name of names) out.push(join(dir, name));
  return out;
}

/** 没有显式环境变量时的已知落点（npm 全局 / Windows 应用别名 / pnpm / scoop / POSIX）。 */
function installCandidates(env: EnvLike, platform: NodeJS.Platform): string[] {
  const home = platform === 'win32' ? env.USERPROFILE ?? homedir() : env.HOME ?? homedir();
  const candidates: string[] = [];
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? '';
    const roaming = env.APPDATA ?? '';
    if (local) {
      candidates.push(
        join(local, 'Microsoft', 'WindowsApps', 'mh.cmd'),
        join(local, 'Microsoft', 'WindowsApps', 'mh.exe'),
        join(local, 'pnpm', 'mh.cmd'),
        join(local, 'pnpm', 'mh.exe'),
      );
    }
    if (roaming) candidates.push(join(roaming, 'npm', 'mh.cmd'), join(roaming, 'npm', 'mh.exe'));
    candidates.push(join(home, 'scoop', 'shims', 'mh.cmd'), join(home, 'scoop', 'shims', 'mh.exe'));
  } else {
    candidates.push(join(home, '.local', 'bin', 'mh'), '/usr/local/bin/mh', '/opt/homebrew/bin/mh');
  }
  return candidates;
}

/**
 * 找 `mh` 可执行文件。没有就回空串。
 *
 * MOTIONHARNESS_CLI 一旦设了就以它为准：文件不存在时**不回落**到别的 mh ——
 * 用户明明指定了路径，悄悄跑去用另一个安装只会更难排查。
 */
export function findMotionHarnessCli(
  env: EnvLike = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = explicitCliPath(env);
  if (explicit) return exists(explicit) ? explicit : '';
  for (const candidate of [...installCandidates(env, platform), ...pathCandidates(env, platform)]) {
    if (exists(candidate)) return candidate;
  }
  return '';
}

/** 显式配置的路径：去掉 Windows 用户常带的引号，并转成绝对路径（spawn 的 cwd 是用户目录）。 */
function explicitCliPath(env: EnvLike): string {
  const raw = env.MOTIONHARNESS_CLI?.trim();
  if (!raw) return '';
  const unquoted = raw.replace(/^"(.*)"$/, '$1');
  try {
    return resolve(unquoted);
  } catch {
    return unquoted;
  }
}

/** 用户显式设了 MOTIONHARNESS_CLI 但文件不在（错误提示要说到点子上）。 */
function explicitCliMissing(env: EnvLike): string {
  const explicit = explicitCliPath(env);
  return explicit && !exists(explicit)
    ? `（MOTIONHARNESS_CLI 现在指向的 ${explicit} 不存在）`
    : '';
}

function missingCliMessage(env: EnvLike): string {
  return (
    '没找到帧驭 MotionHarness 的 mh 命令。请先装好 @motionharness/cli（npm i -g @motionharness/cli），' +
    '或把环境变量 MOTIONHARNESS_CLI 设成 mh 可执行文件的完整路径，然后重启 DSH。' +
    explicitCliMissing(env)
  );
}

interface SpawnOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

/** cmd.exe 里的参数：只给含特殊字符的值加引号（参数本身都是固定常量）。 */
function quoteCmdArg(value: string): string {
  if (!/[\s"&|<>^()]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * Windows 的 mh 通常是 npm 生成的 `.cmd` 垫片，直接 spawn(.cmd) 会 EINVAL；
 * 所以 `.cmd/.bat` 走 `cmd.exe /d /s /c "..."`（windowsVerbatimArguments，自己负责引号）。
 * `.mjs/.cjs/.js` 走当前 Node 解释器 —— 回归里用假 CLI 就是走这条路。
 */
function runnerFor(
  cliPath: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; rest(args: readonly string[]): string[]; verbatim: boolean } {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath)) {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      rest: (args) => ['/d', '/s', '/c', `"${[`"${cliPath}"`, ...args.map(quoteCmdArg)].join(' ')}"`],
      verbatim: true,
    };
  }
  if (/\.(mjs|cjs|js)$/i.test(cliPath)) {
    return { command: process.execPath, rest: (args) => [cliPath, ...args], verbatim: false };
  }
  return { command: cliPath, rest: (args) => [...args], verbatim: false };
}

function spawnCollect(
  cliPath: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    const runner = runnerFor(cliPath);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    const finish = (outcome: SpawnOutcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve(outcome);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(runner.command, runner.rest(args), {
        cwd: homedir(),
        windowsHide: true,
        windowsVerbatimArguments: runner.verbatim,
        // 不设 shell：参数是固定常量，路径带空格/中文时由我们自己按 cmd 规则加引号。
        shell: false,
      });
    } catch (error) {
      finish({
        code: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const onData = (target: 'out' | 'err') => (chunk: Buffer) => {
      if (target === 'out') {
        if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString('utf8');
      } else if (stderr.length < OUTPUT_LIMIT) {
        stderr += chunk.toString('utf8');
      }
    };
    child.stdout?.on('data', onData('out'));
    child.stderr?.on('data', onData('err'));
    child.on('error', (error: Error) => {
      finish({ code: null, stdout, stderr, timedOut, spawnError: error.message || String(error) });
    });
    child.on('close', (code: number | null) => finish({ code, stdout, stderr, timedOut }));
    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* 已经退出 */
      }
      // kill 之后 close 理应到来；万一子进程还攥着管道，1 秒后强制收尾，别让按钮永远转圈。
      forceTimer = setTimeout(() => finish({ code: null, stdout, stderr, timedOut: true }), 1000);
    }, timeoutMs);
  });
}

/**
 * `mh studio home --output-format json` 的 stdout → URL。
 *
 * 正常是一行 JSON（`{ "url": "http://127.0.0.1:.../home/.../" }`）；也认新版可能给的
 * `urls[]`，并容忍 stdout 前后混了提示行（只看整段或最后一行开始的 JSON）。
 */
export function studioHomeUrlFromOutput(stdout: string): string | null {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const candidate of [text, ...lines.reverse()]) {
    try {
      const parsed = JSON.parse(candidate) as { url?: unknown; urls?: unknown };
      if (typeof parsed.url === 'string' && parsed.url) return parsed.url;
      if (Array.isArray(parsed.urls)) {
        const found = parsed.urls.find((value): value is string => typeof value === 'string' && Boolean(value));
        if (found) return found;
      }
    } catch {
      /* 这行不是 JSON，看下一行 */
    }
  }
  return null;
}

/** 只允许 http(s) + 回环地址 —— window.open 不能变成「打开任意 URL」的入口。 */
export function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function clip(text: string, max = 240): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function lastLine(text: string): string {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return clip(lines[lines.length - 1] ?? '');
}

async function launchOnce(): Promise<MotionHarnessLaunchResult> {
  const cliPath = findMotionHarnessCli();
  if (!cliPath) {
    return { ok: false, status: 501, code: 'MOTIONHARNESS_NOT_FOUND', error: missingCliMessage(process.env) };
  }
  const outcome = await spawnCollect(cliPath, STUDIO_HOME_ARGS, LAUNCH_TIMEOUT_MS);
  if (outcome.timedOut) {
    return {
      ok: false,
      status: 504,
      code: 'MOTIONHARNESS_TIMEOUT',
      error:
        '帧驭 25 秒内没有回应。第一次启动可能还在解压运行时，稍等一会儿再点；' +
        '如果一直这样，在终端里跑一次 mh studio home --no-browser 看看卡在哪。',
    };
  }
  if (outcome.spawnError) {
    return {
      ok: false,
      status: 502,
      code: 'MOTIONHARNESS_LAUNCH_FAILED',
      error: `起 mh 命令失败：${clip(outcome.spawnError)}`,
    };
  }
  if (outcome.code !== 0) {
    const detail = lastLine(outcome.stderr || outcome.stdout);
    return {
      ok: false,
      status: 502,
      code: 'MOTIONHARNESS_LAUNCH_FAILED',
      error:
        `帧驭没有启动成功（mh 退出码 ${outcome.code ?? '?'}）${detail ? `：${detail}` : '。'} ` +
        '可以在终端里跑一次 mh studio home --no-browser 看详细原因。',
    };
  }
  const raw = studioHomeUrlFromOutput(outcome.stdout);
  if (!raw) {
    return {
      ok: false,
      status: 502,
      code: 'MOTIONHARNESS_BAD_OUTPUT',
      error: 'mh 没有返回 Studio 地址（需要能输出 JSON 的 mh 版本）。可以在终端里跑 mh studio home 确认。',
    };
  }
  if (!isLoopbackHttpUrl(raw)) {
    return {
      ok: false,
      status: 502,
      code: 'MOTIONHARNESS_BAD_URL',
      error: 'mh 返回的 Studio 地址不是本机回环地址，已拒绝打开。',
    };
  }
  return { ok: true, url: raw };
}

/** 同一时间只起一次 mh（连点 / 两个窗口一起点，就共享这一次回执）。 */
let inflight: Promise<MotionHarnessLaunchResult> | null = null;

export function launchMotionHarnessStudio(): Promise<MotionHarnessLaunchResult> {
  if (!inflight) {
    inflight = launchOnce().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

export function motionHarnessStatus(): { installed: boolean; cli: string | null } {
  const cli = findMotionHarnessCli();
  return { installed: Boolean(cli), cli: cli || null };
}

/** 处理 `/motion-harness/*`；已处理返回 true（未匹配的路径交回 restRouter）。 */
export async function handleMotionHarnessApi(input: {
  req: IncomingMessage;
  res: ServerResponse;
  parts: string[];
}): Promise<boolean> {
  const { req, res, parts } = input;
  if (parts[0] !== MOTION_HARNESS_API_SEGMENT) return false;
  const method = (req.method ?? 'GET').toUpperCase();

  if (parts.length === 2 && parts[1] === 'status') {
    if (method !== 'GET') {
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '查看帧驭安装状态只接受 GET。' });
      return true;
    }
    sendJson(res, 200, { ok: true, ...motionHarnessStatus() });
    return true;
  }

  if (parts.length === 2 && parts[1] === 'open') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '启动帧驭只接受 POST。' });
      return true;
    }
    const result = await launchMotionHarnessStudio();
    if (result.ok) sendJson(res, 200, { ok: true, url: result.url });
    else sendJson(res, result.status, { ok: false, code: result.code, error: result.error });
    return true;
  }
  return false;
}
