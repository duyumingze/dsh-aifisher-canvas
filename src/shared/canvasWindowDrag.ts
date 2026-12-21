/**
 * 画布独立窗口的拖拽协议（v1.161）。
 *
 * 用户原话：「假如我在这一栏（红色箭头）的标志中拖拽出来的话它就变成了一个窗口，
 * DSHEEK就还原回去正常的状态。当我托回到对话框左侧时弹出提示，松开变成正常的画布模式。」
 *
 * 做法和浏览器「撕标签」同构：
 *   - 画布顶栏的「独立窗口」兼作拖拽把手。它把自定义 MIME 放进 HTML5 DataTransfer；
 *   - 主窗口里拖出窗口边界 → 松开时（dragend）打开浮窗，并通知 CanvasShell 退回对话；
 *   - 浮窗里拖回 DSH 主窗口 → 主窗口（即使正在对话视图、CanvasShell 还没挂载）
 *     的 document 级 drop 监听接住，显示提示层，松手后重新挂画布并载入该项目；
 *   - 浮窗的 dragend 看到 dropEffect 被主窗口接受为 move，就自己关闭。
 *
 * 只拿自定义 MIME 认亲：DSH 的文件拖入（Files）与普通文本拖拽完全不受影响。
 * 本文件同时被 client 半与 canvas app 引用；纯函数出口挂在 host 包上供回归直接 import。
 */

export const CANVAS_WINDOW_DRAG_MAIN_MIME = 'application/x-dsh-aifisher-canvas-main';
export const CANVAS_WINDOW_DRAG_FLOAT_MIME = 'application/x-dsh-aifisher-canvas-float';
/** 画布已经成功拆成浮窗：CanvasShell 收到后调用 onExit，让 DSH 主区域退回 Conversation。 */
export const CANVAS_WINDOW_DETACHED_EVENT = 'dsh-aifisher-canvas:detached';
/** 提示层的取证钩子（真机 / 回归都认这个，不靠 class 样式）。 */
export const CANVAS_WINDOW_DROP_HINT_ATTR = 'data-dsh-aifisher-window-drop-hint';

export type CanvasWindowDragSource = 'main' | 'floating';

export interface CanvasWindowDragPayload {
  projectId: string;
  title?: string;
}

export interface CanvasWindowDockOptions {
  /** 主窗口收到「浮窗拖回来」的 drop 后调用；projectId 来自 DataTransfer。 */
  onDock(projectId: string): void;
}

export function canvasWindowDragMime(source: CanvasWindowDragSource): string {
  return source === 'floating' ? CANVAS_WINDOW_DRAG_FLOAT_MIME : CANVAS_WINDOW_DRAG_MAIN_MIME;
}

/** 当前是不是从 --app 独立窗口打开的页面（没有 DSH 的 client 半）。 */
export function isStandaloneCanvasWindow(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return Boolean((window as unknown as { __DSH_AIFISHER_CANVAS_STANDALONE__?: boolean }).__DSH_AIFISHER_CANVAS_STANDALONE__)
      || window.location.pathname === '/aifisher-canvas-window';
  } catch {
    return false;
  }
}

/** dragstart 时写入 DataTransfer。只用自定义 MIME，不和文本/文件拖拽抢 dropEffect。 */
export function writeCanvasWindowDrag(
  dataTransfer: Pick<DataTransfer, 'setData'> | null | undefined,
  source: CanvasWindowDragSource,
  payload: CanvasWindowDragPayload,
): boolean {
  if (!dataTransfer || typeof dataTransfer.setData !== 'function') return false;
  const projectId = typeof payload.projectId === 'string' ? payload.projectId.trim() : '';
  if (!projectId) return false;
  try {
    dataTransfer.setData(
      canvasWindowDragMime(source),
      JSON.stringify({ projectId, ...(payload.title ? { title: payload.title } : {}) }),
    );
    return true;
  } catch {
    return false;
  }
}

export function hasCanvasWindowDrag(
  dataTransfer: Pick<DataTransfer, 'types'> | null | undefined,
  source: CanvasWindowDragSource = 'floating',
): boolean {
  if (!dataTransfer) return false;
  const mime = canvasWindowDragMime(source);
  try {
    return Array.from(dataTransfer.types ?? []).includes(mime);
  } catch {
    return false;
  }
}

export function readCanvasWindowDrag(
  dataTransfer: Pick<DataTransfer, 'getData' | 'types'> | null | undefined,
  source: CanvasWindowDragSource = 'floating',
): CanvasWindowDragPayload | null {
  if (!dataTransfer || !hasCanvasWindowDrag(dataTransfer, source)) return null;
  try {
    const parsed = JSON.parse(dataTransfer.getData(canvasWindowDragMime(source)) || 'null') as
      | { projectId?: unknown; title?: unknown }
      | null;
    const projectId = typeof parsed?.projectId === 'string' ? parsed.projectId.trim() : '';
    if (!projectId) return null;
    return {
      projectId,
      ...(typeof parsed?.title === 'string' && parsed.title ? { title: parsed.title } : {}),
    };
  } catch {
    return null;
  }
}

/** dragend 的 clientX/Y 落在视口外（含边缘）就是「拖出窗口」。 */
export function dragEndedOutsideViewport(
  clientX: number,
  clientY: number,
  width: number,
  height: number,
): boolean {
  if (![clientX, clientY, width, height].every((value) => Number.isFinite(value))) return false;
  if (width <= 0 || height <= 0) return false;
  return clientX <= 0 || clientY <= 0 || clientX >= width || clientY >= height;
}

export function notifyCanvasWindowDetached(): void {
  if (typeof window === 'undefined' || typeof Event !== 'function') return;
  window.dispatchEvent(new Event(CANVAS_WINDOW_DETACHED_EVENT));
}

/**
 * 在主窗口 document 级安装「把浮窗拖回来 → 嵌回普通画布」接收器。
 *
 * 它必须在 CanvasShell **没有挂载**（主区域是 Conversation）时也能工作，所以
 * 注册在 client apply 的生命周期里，而不是某个 React 组件的 useEffect 里。
 * 返回 dispose 函数：卸载插件时移除 listeners、提示层和定时器。
 */
export function installCanvasWindowDock(options: CanvasWindowDockOptions): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  let hint: HTMLDivElement | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;

  const clearHideTimer = (): void => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const ensureHint = (): HTMLDivElement => {
    if (hint?.isConnected) return hint;
    const root = document.createElement('div');
    root.setAttribute(CANVAS_WINDOW_DROP_HINT_ATTR, 'true');
    root.setAttribute('role', 'status');
    root.setAttribute('aria-live', 'polite');
    root.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:2147483000',
      'display:flex',
      'align-items:center',
      'justify-content:center',
      'pointer-events:none',
      'background:rgba(5,12,18,.36)',
      'font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
    ].join(';');

    const card = document.createElement('div');
    card.style.cssText = [
      'display:flex',
      'flex-direction:column',
      'align-items:center',
      'gap:5px',
      'padding:18px 26px',
      'border:1px solid rgba(107,230,209,.55)',
      'border-radius:14px',
      'background:rgba(14,22,32,.96)',
      'box-shadow:0 20px 70px rgba(0,0,0,.55),0 0 0 6px rgba(107,230,209,.09)',
      'color:#e6f4f2',
      'text-align:center',
    ].join(';');
    const title = document.createElement('div');
    title.textContent = '松开，回到正常画布模式';
    title.style.cssText = 'font-size:16px;font-weight:600;line-height:1.4;';
    const sub = document.createElement('div');
    sub.textContent = '画布会嵌回 DSH 主窗口，继续和对话并排';
    sub.style.cssText = 'font-size:12px;line-height:1.5;color:#9ab2c5;';
    card.append(title, sub);
    root.append(card);
    document.body.appendChild(root);
    hint = root;
    return root;
  };

  const showHint = (): void => {
    clearHideTimer();
    const root = ensureHint();
    root.style.display = 'flex';
  };

  const hideHint = (): void => {
    clearHideTimer();
    if (hint) hint.style.display = 'none';
  };

  const scheduleHide = (ms = 180): void => {
    clearHideTimer();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (hint) hint.style.display = 'none';
    }, ms);
  };

  const accepts = (event: DragEvent): boolean =>
    hasCanvasWindowDrag(event.dataTransfer, 'floating');

  const onDragEnter = (event: DragEvent): void => {
    if (!accepts(event)) return;
    event.preventDefault();
    showHint();
    scheduleHide(260);
  };

  const onDragOver = (event: DragEvent): void => {
    if (!accepts(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    showHint();
    scheduleHide(260);
  };

  const onDragLeave = (event: DragEvent): void => {
    // 同一个窗口里从子元素滑到另一个子元素也会发 dragleave；relatedTarget 为空才是真的离开窗口。
    if (hint && hint.style.display !== 'none' && !event.relatedTarget) scheduleHide(120);
  };

  const onDrop = (event: DragEvent): void => {
    if (!accepts(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const payload = readCanvasWindowDrag(event.dataTransfer, 'floating');
    hideHint();
    if (payload) options.onDock(payload.projectId);
  };

  const onDragEnd = (): void => {
    scheduleHide(60);
  };

  window.addEventListener('dragenter', onDragEnter, true);
  window.addEventListener('dragover', onDragOver, true);
  window.addEventListener('dragleave', onDragLeave, true);
  window.addEventListener('drop', onDrop, true);
  window.addEventListener('dragend', onDragEnd, true);

  return () => {
    clearHideTimer();
    window.removeEventListener('dragenter', onDragEnter, true);
    window.removeEventListener('dragover', onDragOver, true);
    window.removeEventListener('dragleave', onDragLeave, true);
    window.removeEventListener('drop', onDrop, true);
    window.removeEventListener('dragend', onDragEnd, true);
    hint?.remove();
    hint = null;
  };
}
