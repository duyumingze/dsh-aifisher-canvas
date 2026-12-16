/**
 * 外链取数守卫（host 半）。
 *
 * 为什么要有：插件里有好几条「你给一个 URL，host 替你取」的路由——
 * `/proxy`、素材库保存外链、媒体下载、提示词助手看图、网络素材探活。它们跑在 DSH 宿主进程里
 * （能访问 127.0.0.1、局域网、云厂商元数据地址），而请求方只该拿到「公网素材」。
 * 以前只检查了协议（http/https），于是任何能调这些路由的脚本/页面都能把 host 当内网探针，
 * 甚至把 169.254.169.254 这类元数据服务的内容取回来。
 *
 * 这里的边界（与浏览器里 `<img src>` 的水平对齐，而不是更少）：
 *   - 只接受 http / https；
 *   - 主机名是 IP 字面量时直接判段；是域名时先解析（IPv4 + IPv6 全部）再判段，
 *     任意一个落在本机/内网/链路本地/保留段就拒绝（防 1 个域名挂多个 A 记录绕过）；
 *   - 本机/内网地址拒绝，除非显式设 `DSH_AIFISHER_ALLOW_PRIVATE_FETCH=1`
 *     （给「我就是想从局域网 / ComfyUI 拉图」的高级用户留的口子，默认关）；
 *   - 重定向逐跳重新校验（`redirect: 'manual'`），最多 maxRedirects 跳；
 *   - 读取字节时按上限截断（`maxBytes`），不把整个响应先读进内存再判大小。
 *
 * 注意：DNS 解析与实际连接之间仍存在理论上的重绑定窗口（Node 的 fetch 不暴露 pin IP 的开关）。
 * 这个守卫解决的是「显式内网地址/内网域名/跳转洗白/超大响应」这几类现实攻击面，
 * 不承诺防御掌握 DNS 服务器的高级对手。
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class FetchGuardError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code = 'FETCH_BLOCKED', status = 422) {
    super(message);
    this.name = 'FetchGuardError';
    this.code = code;
    this.status = status;
  }
}

/** 显式放开内网取数（默认关；只给本机设置页那类「我自己知道我在连什么」的用法）。 */
export function privateFetchAllowed(): boolean {
  const value = process.env.DSH_AIFISHER_ALLOW_PRIVATE_FETCH?.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function ipv4Parts(address: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? parts : null;
}

/** 是否本机/内网/链路本地/保留地址（IPv4 与 IPv6 都认，含 IPv4 映射的 IPv6 形式）。 */
export function isPrivateAddress(raw: string): boolean {
  const input = String(raw ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!input) return true;
  const address = input.replace(/%.*$/, ''); // 去掉 IPv6 zone id（fe80::1%eth0）

  // IPv4-mapped IPv6（::ffff:127.0.0.1 / ::ffff:7f00:1）
  const mapped = /^::ffff:(.+)$/.exec(address);
  if (mapped) {
    const rest = mapped[1];
    if (isIP(rest) === 4) return isPrivateAddress(rest);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (hex) {
      const high = parseInt(hex[1], 16);
      const low = parseInt(hex[2], 16);
      return isPrivateAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
    }
    return true;
  }

  if (isIP(address) === 4) {
    const parts = ipv4Parts(address);
    if (!parts) return true;
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 基准测试
    if (a === 198 && b === 51 && parts[2] === 100) return true;
    if (a === 203 && b === 0 && parts[2] === 113) return true;
    if (a >= 224) return true; // 组播 + 保留 + 广播
    return false;
  }

  if (isIP(address) === 6) {
    const normalized = (() => {
      try {
        return new URL(`http://[${address}]/`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      } catch {
        return address;
      }
    })();
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('::ffff:')) return isPrivateAddress(normalized);
    if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true; // fe80::/10 链路本地
    if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true; // fc00::/7 唯一本地
    if (normalized.startsWith('ff')) return true; // 组播
    if (normalized.startsWith('2001:db8:')) return true; // 文档
    if (normalized === '::') return true;
    return false;
  }

  return false;
}

/**
 * 解析并校验一个「应当公网可达」的 URL。
 * 校验失败抛 FetchGuardError；调用方把 error.status / error.message 直接回给前端。
 */
export async function assertPublicHttpUrl(
  raw: string,
  options: { allowPrivate?: boolean } = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new FetchGuardError('地址无效。', 'INVALID_URL', 422);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchGuardError('只允许 http / https 地址。', 'INVALID_URL', 422);
  }
  if (options.allowPrivate ?? privateFetchAllowed()) return url;

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new FetchGuardError('地址缺少主机名。', 'INVALID_URL', 422);
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'localhost.localdomain' ||
    host === 'ip6-localhost'
  ) {
    throw new FetchGuardError('只允许访问公网地址（本机 / 内网地址被拒绝）。', 'PRIVATE_ADDRESS', 403);
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) {
      throw new FetchGuardError('只允许访问公网地址（本机 / 内网地址被拒绝）。', 'PRIVATE_ADDRESS', 403);
    }
    return url;
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new FetchGuardError(`域名解析失败：${host}`, 'DNS_FAILED', 502);
  }
  if (!addresses.length) {
    throw new FetchGuardError(`域名解析失败：${host}`, 'DNS_FAILED', 502);
  }
  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new FetchGuardError('只允许访问公网地址（本机 / 内网地址被拒绝）。', 'PRIVATE_ADDRESS', 403);
  }
  return url;
}

function redirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export interface GuardedFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  /** 0 = 不跟随重定向（3xx 原样返回）。默认 5。 */
  maxRedirects?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  allowPrivate?: boolean;
}

async function fetchGuarded(
  raw: string,
  options: GuardedFetchOptions = {},
): Promise<{ response: Response; url: URL }> {
  const maxRedirects = options.maxRedirects ?? 5;
  const timeout = options.timeoutMs ?? 60_000;
  const signals: AbortSignal[] = [AbortSignal.timeout(timeout)];
  if (options.signal) signals.push(options.signal);
  const signal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0];

  let current = await assertPublicHttpUrl(raw, { allowPrivate: options.allowPrivate });
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await fetch(current.href, {
      method: options.method ?? 'GET',
      ...(options.headers ? { headers: options.headers } : {}),
      redirect: 'manual',
      signal,
    });
    if (!redirectStatus(response.status)) return { response, url: current };
    if (hop === maxRedirects) {
      try {
        await response.body?.cancel();
      } catch {
        /* 取消失败不影响报错 */
      }
      throw new FetchGuardError(`重定向次数过多（最多 ${maxRedirects} 次）。`, 'TOO_MANY_REDIRECTS', 502);
    }
    const location = response.headers.get('location');
    try {
      await response.body?.cancel();
    } catch {
      /* ignore */
    }
    if (!location) {
      throw new FetchGuardError('远端返回了没有 Location 的重定向。', 'BAD_REDIRECT', 502);
    }
    const next = new URL(location, current).href;
    // 每跳都重新校验：公网地址 302 到 127.0.0.1 是最常见的绕过方式
    current = await assertPublicHttpUrl(next, { allowPrivate: options.allowPrivate });
  }
  throw new FetchGuardError('重定向次数过多。', 'TOO_MANY_REDIRECTS', 502);
}

/** 读响应体，超过 maxBytes 立即取消并抛错（不先整段进内存再判大小）。 */
export async function readResponseBytesLimited(
  response: Response,
  maxBytes: number,
  tooLargeMessage = '远端内容超过大小上限。',
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      /* ignore */
    }
    throw new FetchGuardError(tooLargeMessage, 'TOO_LARGE', 413);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      throw new FetchGuardError(tooLargeMessage, 'TOO_LARGE', 413);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

export interface PublicFetchResult {
  url: string;
  status: number;
  ok: boolean;
  headers: Headers;
  bytes: Buffer;
}

/** 取一个公网 URL 的完整字节（带逐跳校验与字节上限）。 */
export async function fetchPublicBytes(
  raw: string,
  options: GuardedFetchOptions & { maxBytes?: number; maxBytesMessage?: string } = {},
): Promise<PublicFetchResult> {
  const { response, url } = await fetchGuarded(raw, options);
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      /* ignore */
    }
    return { url: url.href, status: response.status, ok: false, headers: response.headers, bytes: Buffer.alloc(0) };
  }
  const bytes = await readResponseBytesLimited(
    response,
    options.maxBytes ?? 64 * 1024 * 1024,
    options.maxBytesMessage,
  );
  return { url: url.href, status: response.status, ok: true, headers: response.headers, bytes };
}

/** 明确「只做探活」的 HTTP 请求（不读 body）。 */
export async function publicFetch(
  raw: string,
  options: GuardedFetchOptions = {},
): Promise<{ response: Response; url: URL }> {
  return fetchGuarded(raw, options);
}
