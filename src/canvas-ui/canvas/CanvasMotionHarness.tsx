/**
 * 画布底部的「启动帧驭」胶囊（v1.162）。
 *
 * 为什么放底部、挨着「分镜」而不是放顶栏：
 *   - 顶栏在「右边会话栏 + 任务队列都开着」时已经很挤（实测 932px 画布只剩 ~24px 余量），
 *     再塞一个按钮会把 ComfyUI 胶囊 / 保存状态挤到任务队列下面；
 *   - 底部「副驾 / 分镜」本来就是画布自己的工具带，`分镜` 居中、右边（半块画布）空着，
 *     帧驭胶囊贴 `分镜` 右侧即可，窄画布也有位置。
 *
 * 按钮只调画布的 host 路由 `/api/aifisher/canvas/motion-harness/open`：
 *   host 起 `mh studio home --no-browser` 拿本机 Studio 地址 → 这里 window.open。
 * 在 DSH 桌面版里，http(s) 的 window.open 会被 Electron 交给系统浏览器（不是新开 DSH 窗口）。
 *
 * 成功提示里**永远**带一个「在浏览器打开」链接：window.open 被弹窗拦截 / 被应用壳拒绝时，
 * 用户再点这个链接（同步用户手势，不经过异步）仍然能打开；不要把 window.open 的返回值
 * 当成功判据 —— Electron 的 setWindowOpenHandler 会 deny 并返回 null，但浏览器已经打开了。
 */
import * as ReactTypes from 'react';
import { createElement } from '@/lib/react';
import { ExternalLinkIcon, Loader2Icon, PlayIcon, XIcon } from 'lucide-react';

type Runtime = Pick<
  typeof ReactTypes,
  'createElement' | 'Fragment' | 'useState' | 'useRef' | 'useEffect'
>;

export const MOTION_HARNESS_OPEN_API = '/api/aifisher/canvas/motion-harness/open';

/** 与 host 端同一套「只认 http(s) 回环地址」的检查（host 已被攻破时前端也不乱开）。 */
function isLocalStudioUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** 要 Studio 地址。失败时抛出的 Error.message 直接给用户看（host 的 error 就是人话）。 */
export async function requestMotionHarnessStudio(): Promise<string> {
  let response: Response;
  try {
    response = await fetch(MOTION_HARNESS_OPEN_API, {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
  } catch {
    throw new Error('启动帧驭失败：请求没发出去（DSH 没在跑？）。');
  }
  let data: Record<string, unknown> = {};
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    /* 不是 JSON：下面按 HTTP 状态报 */
  }
  if (!response.ok) {
    if (data.code === 'NOT_PORTED') {
      throw new Error('启动帧驭需要新版 host：重启一次 DSH 后再点（只刷新页面不够）。');
    }
    const message = typeof data.error === 'string' ? data.error.trim() : '';
    throw new Error(message || `启动帧驭失败（HTTP ${response.status}）。`);
  }
  const url = typeof data.url === 'string' ? data.url.trim() : '';
  if (!url) throw new Error('启动帧驭失败：host 没有返回 Studio 地址。');
  if (!isLocalStudioUrl(url)) throw new Error('启动帧驭失败：返回的 Studio 地址不是本机地址，已拒绝打开。');
  return url;
}

/**
 * 位置：分镜胶囊居中（`left:50%`、translateX(-50%)，半宽约 46px），这里从中心向右 62px 起
 * —— 留出比「副驾」那侧（54px）稍宽一点的间隙，分镜计数变成两位数也不至于贴上。
 */
const BUTTON_STYLE: ReactTypes.CSSProperties = {
  position: 'absolute',
  left: 'calc(50% + 62px)',
  bottom: 24,
  zIndex: 45,
  pointerEvents: 'auto',
};

/** 提示条贴在按钮正上方；maxWidth 卡在右半边的可用宽度，窄画布不溢出。 */
const NOTICE_STYLE: ReactTypes.CSSProperties = {
  position: 'absolute',
  left: 'calc(50% + 62px)',
  bottom: 68,
  zIndex: 48,
  width: 'max-content',
  maxWidth: 'calc(50% - 80px)',
  pointerEvents: 'auto',
};

type LaunchNotice = { kind: 'ok'; url: string } | { kind: 'error'; message: string };

export function CanvasMotionHarness(react: Runtime): ReactTypes.ReactNode {
  const h = createElement(react);
  const [busy, setBusy] = react.useState(false);
  const [notice, setNotice] = react.useState<LaunchNotice | null>(null);
  const busyRef = react.useRef(false);
  const timerRef = react.useRef<number | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  react.useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const dismiss = () => {
    clearTimer();
    setNotice(null);
  };

  const launch = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    clearTimer();
    setNotice(null);
    try {
      const url = await requestMotionHarnessStudio();
      try {
        // Electron 的 setWindowOpenHandler 会 deny 并返回 null —— 但那是把 http(s)
        // 交给系统浏览器打开，不是失败。所以不看返回值，只认 host 地址拿到了没有。
        window.open(url, '_blank', 'noopener,noreferrer');
      } catch {
        /* 弹窗被拦 / 沙箱拒绝：仍然给成功提示 + 可点的链接 */
      }
      setNotice({ kind: 'ok', url });
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setNotice(null);
      }, 8000);
    } catch (cause) {
      setNotice({
        kind: 'error',
        message: cause instanceof Error && cause.message ? cause.message : '启动帧驭失败，请重试。',
      });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const noticeNode =
    notice === null
      ? null
      : h(
          'div',
          {
            key: 'motion-harness-notice',
            role: notice.kind === 'error' ? 'alert' : 'status',
            'data-fisherai-motion-harness-notice': notice.kind,
            style: NOTICE_STYLE,
            className:
              (notice.kind === 'error'
                ? 'border-[rgba(248,113,113,0.42)] bg-[rgba(28,15,18,0.97)] text-[#fecaca] '
                : 'border-[rgba(94,234,212,0.3)] bg-[rgba(14,20,24,0.96)] text-[var(--af-text)] ') +
              'flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-5 shadow-lg ' +
              'backdrop-blur-md',
          },
          h(
            'div',
            { key: 'body', className: 'min-w-0 flex-1' },
            notice.kind === 'error'
              ? h('span', { className: 'block break-words' }, notice.message)
              : h(
                  react.Fragment,
                  null,
                  h('span', { key: 'text' }, '帧驭 Studio 已启动。'),
                  h(
                    'a',
                    {
                      key: 'link',
                      href: notice.url,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                      className:
                        'ml-1 inline-flex items-center gap-0.5 font-medium underline underline-offset-2 ' +
                        'text-[#99f6e4] hover:text-white',
                    },
                    '没看到窗口？点这里打开',
                    h(ExternalLinkIcon, { className: 'size-3' }),
                  ),
                ),
          ),
          h(
            'button',
            {
              key: 'close',
              type: 'button',
              'aria-label': '关闭帧驭提示',
              title: '关闭',
              onClick: dismiss,
              className:
                'mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded ' +
                'text-current opacity-60 transition-opacity hover:opacity-100',
            },
            h(XIcon, { className: 'size-3' }),
          ),
        );

  return h(
    react.Fragment,
    null,
    h(
      'button',
      {
        key: 'motion-harness-launch',
        type: 'button',
        'aria-label': '启动帧驭',
        'aria-busy': busy ? 'true' : undefined,
        'data-fisherai-motion-harness-launch': 'true',
        title: '启动帧驭 MotionHarness（打开本机 Studio 首页）',
        onClick: () => void launch(),
        disabled: busy,
        style: BUTTON_STYLE,
        className:
          'flex h-9 items-center gap-1.5 rounded-full border border-[rgba(94,234,212,0.3)] ' +
          'bg-[rgba(94,234,212,0.08)] px-3 text-xs font-medium text-[#b8f7ee] shadow-md ' +
          'transition-colors hover:bg-[rgba(94,234,212,0.16)] hover:text-white ' +
          'disabled:cursor-wait disabled:opacity-70',
      },
      busy
        ? h(Loader2Icon, { key: 'spinner', className: 'size-3.5 animate-spin' })
        : h(PlayIcon, { key: 'play', className: 'size-3.5', fill: 'currentColor' }),
      h('span', { key: 'label' }, busy ? '启动中…' : '启动帧驭'),
    ),
    noticeNode,
  );
}

CanvasMotionHarness.displayName = 'CanvasMotionHarness';
