/**
 * 「下载设置」面板（设置 → 项目与数据 / 下载目录，v1.159.2）。
 *
 * 用户原话：「下载设置内的路径修改不了」。
 *
 * 根因：这块原来是 vendor 的 `mountMediaDownloadSettings`，只有一颗「选择文件夹」按钮，
 * 它走 POST /media-download/settings/directory —— DSH 版没有原生文件夹选择器，host 恒回
 * `{status:'cancelled'}`，界面上永远是「已取消选择。」，而 host 明明已有
 * PATCH /media-download/settings {directory} 可以直接改（以前只留给 agent/命令行）。
 *
 * 现在改成插件自己的原生 DOM 面板（与 CanvasDataDirPanel 同一套写法，不写 React）：
 *   - 当前下载目录只读展示（保留 `[data-fisherai-download-directory]` 给真机脚本取证）；
 *   - 下面给一个可编辑输入框 + 「保存路径」：回车或点按钮 → PATCH directory → host 立即生效；
 *     支持 Windows 盘符路径、UNC 路径；Windows 资源管理器「复制文件地址」带出来的成对引号
 *     会先去掉；
 *   - 「恢复默认目录」仍走 DELETE，默认目录 = <画布数据目录>/downloads；
 *   - 「每次下载时询问保存位置」开关保留，但文案照实写：DSH 版没有系统保存对话框；
 *   - 保存 / 恢复默认成功后派发 `fisherai:download-settings-changed`，设置页上方那行
 *     「导出目录」读数会跟着刷新（不用关掉重开设置页）。
 *
 * 颜色一律用 `--af-*` 变量；Tailwind 类由 vendor 扫描 + build-canvas-css.mjs 生成。
 */
import {
  cleanDownloadDirectoryInput,
  fetchDownloadSettings,
  isAbsoluteDownloadPath,
  openDownloadDirectory,
  resetDownloadDirectory,
  saveDownloadDirectory,
  setDownloadAskEachTime,
  type DownloadSettings,
} from './CanvasSettings';

/** 面板根（回归与真机脚本按它找）。 */
const PANEL_ATTRIBUTE = 'data-fisherai-download-settings';

const PANEL_CLASS = 'space-y-4';
const HEAD_CLASS = 'space-y-1';
const TITLE_CLASS = 'text-base font-medium text-[var(--af-text)]';
const DESCRIPTION_CLASS = 'text-sm leading-relaxed text-[var(--af-text-secondary)]';
const CARD_CLASS =
  'space-y-3 rounded-lg border border-[var(--af-border)] bg-[var(--af-surface)] p-4';
const LABEL_CLASS = 'text-xs font-medium text-[var(--af-text-secondary)]';
const PATH_CLASS =
  'block break-all rounded bg-[var(--af-input)] px-2 py-1 font-mono text-xs text-[var(--af-text)]';
const NOTE_CLASS = 'text-xs leading-relaxed text-[var(--af-text-muted)]';
const INPUT_CLASS =
  'h-9 min-w-0 flex-1 rounded-lg border border-[var(--af-border)] bg-[var(--af-input)] ' +
  'px-3 font-mono text-xs text-[var(--af-text)] outline-none ' +
  'focus:border-[var(--af-border-control)] disabled:cursor-not-allowed disabled:opacity-50';
const BUTTON_CLASS =
  'inline-flex h-9 shrink-0 items-center justify-center rounded-lg border ' +
  'border-[var(--af-border-control)] px-3 text-xs font-medium text-[var(--af-text)] ' +
  'transition-colors hover:bg-[var(--af-hover)] disabled:cursor-not-allowed disabled:opacity-50';
const PRIMARY_BUTTON_CLASS =
  'inline-flex h-9 shrink-0 items-center justify-center rounded-lg border border-[var(--af-info)] ' +
  'bg-[var(--af-info)] px-3 text-xs font-medium text-[var(--af-on-primary)] transition-opacity ' +
  'hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50';

type BusyState = '' | 'load' | 'save' | 'reset' | 'open' | 'ask';
type NoticeKind = 'ok' | 'error' | 'info';

interface PanelState {
  settings: DownloadSettings | null;
  busy: BusyState;
  notice: { kind: NoticeKind; text: string } | null;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function announceDownloadSettingsChanged(): void {
  try {
    window.dispatchEvent(new CustomEvent('fisherai:download-settings-changed'));
  } catch {
    /* 事件只是让设置页摘要立刻刷新；派发失败不影响已落盘的设置 */
  }
}

/** 把「下载设置」面板挂到设置页给的宿主 div 里，返回 disposer。 */
export function mountCanvasDownloadSettingsPanel(host: HTMLElement): () => void {
  let disposed = false;
  let inputDirty = false;
  const state: PanelState = { settings: null, busy: '', notice: null };

  const root = el('section', PANEL_CLASS);
  root.setAttribute(PANEL_ATTRIBUTE, 'panel');
  root.setAttribute('aria-labelledby', 'fisherai-download-settings-title');

  const header = el('div', HEAD_CLASS);
  const title = el('h3', TITLE_CLASS, '下载设置');
  title.id = 'fisherai-download-settings-title';
  const description = el(
    'p',
    DESCRIPTION_CLASS,
    '图片、视频和音频结果统一保存到本机目录，不修改画布素材库。' +
      'DSH 版没有系统文件夹选择框：直接在下面填写本机绝对路径，保存后立即生效。',
  );
  header.append(title, description);

  // ---- 现状卡片 ----
  const statusCard = el('div', CARD_CLASS);
  const currentLabel = el('p', LABEL_CLASS, '当前下载目录');
  const pathValue = el('code', PATH_CLASS, '正在读取…');
  pathValue.setAttribute('data-fisherai-download-directory', 'true');
  const statusLine = el('p', NOTE_CLASS);
  statusLine.setAttribute('data-fisherai-download-status', 'true');
  const defaultLine = el('p', NOTE_CLASS);
  const defaultPath = el('code', 'font-mono');
  defaultPath.setAttribute('data-fisherai-download-default', 'true');
  defaultLine.append(document.createTextNode('默认目录：'), defaultPath);
  statusCard.append(currentLabel, pathValue, statusLine, defaultLine);

  // ---- 修改卡片 ----
  const editCard = el('div', CARD_CLASS);
  const editLabel = el('p', TITLE_CLASS, '修改下载目录');
  const inputRow = el('div', 'flex flex-wrap items-center gap-2');
  const input = el('input', INPUT_CLASS);
  input.type = 'text';
  input.placeholder = '绝对路径，例如 D:\\Downloads';
  input.setAttribute('aria-label', '下载目录路径');
  input.setAttribute('data-fisherai-download-directory-input', 'true');
  input.autocomplete = 'off';
  input.spellcheck = false;
  const saveButton = el('button', PRIMARY_BUTTON_CLASS, '保存路径');
  saveButton.type = 'button';
  saveButton.setAttribute('aria-label', '保存下载目录');
  saveButton.setAttribute('data-fisherai-download-directory-save', 'true');
  inputRow.append(input, saveButton);
  const editHint = el(
    'p',
    NOTE_CLASS,
    '填完整绝对路径，例如 D:\\Downloads 或 \\\\服务器\\共享\\目录；目录还不存在时会在首次下载自动创建。' +
      '也可以直接粘贴资源管理器「复制文件地址」带引号的路径。',
  );
  editCard.append(editLabel, inputRow, editHint);

  // ---- 操作按钮 ----
  const actions = el('div', 'flex flex-wrap items-center gap-2');
  const openButton = el('button', BUTTON_CLASS, '打开目录');
  openButton.type = 'button';
  openButton.setAttribute('aria-label', '打开下载目录');
  openButton.setAttribute('data-fisherai-download-directory-open', 'true');
  const resetButton = el('button', BUTTON_CLASS, '恢复默认目录');
  resetButton.type = 'button';
  resetButton.setAttribute('aria-label', '恢复默认下载目录');
  resetButton.setAttribute('data-fisherai-download-directory-reset', 'true');
  actions.append(openButton, resetButton);

  // ---- 每次询问（DSH 无系统保存框，文案照实写）----
  const askLabel = el(
    'label',
    'flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-[var(--af-border)] bg-[var(--af-surface)] px-4 py-3',
  );
  askLabel.setAttribute('for', 'fisherai-download-ask-each-time');
  const askCopy = el('span');
  askCopy.append(
    el('strong', 'block text-sm font-medium text-[var(--af-text)]', '每次下载时询问保存位置'),
    el(
      'small',
      'mt-1 block text-xs text-[var(--af-text-muted)]',
      'DSH 版没有系统保存对话框：开启后点下载会提示关闭这个开关。',
    ),
  );
  const ask = el('input', 'h-4 w-4 accent-[var(--af-primary)]');
  ask.type = 'checkbox';
  ask.id = 'fisherai-download-ask-each-time';
  ask.setAttribute('data-fisherai-download-ask-each-time', 'true');
  askLabel.append(askCopy, ask);

  // ---- 提示 / 重试 ----
  const notice = el('p', 'min-h-5 text-xs leading-relaxed text-[var(--af-text-secondary)]');
  notice.setAttribute('data-fisherai-download-notice', 'none');
  notice.setAttribute('aria-live', 'polite');
  notice.setAttribute('role', 'status');
  const retryButton = el('button', BUTTON_CLASS, '重新读取下载设置');
  retryButton.type = 'button';
  retryButton.hidden = true;

  root.append(header, statusCard, editCard, actions, askLabel, notice, retryButton);
  host.append(root);

  const render = () => {
    const settings = state.settings;
    const busy = state.busy !== '';
    if (settings) {
      pathValue.textContent = settings.directory;
      pathValue.style.color = settings.directoryAvailable ? 'var(--af-text)' : 'var(--af-warning)';
      defaultPath.textContent = settings.defaultDirectory;
      statusLine.textContent = !settings.directoryAvailable
        ? '当前路径不是可用的文件夹，请重新填写。'
        : settings.customDirectory
          ? '正在使用自定义下载目录（保存后立即生效）。'
          : '正在使用默认下载目录（画布数据目录下的 downloads）。';
      statusLine.style.color = settings.directoryAvailable ? '' : 'var(--af-warning)';
      if (!inputDirty) input.value = settings.directory;
      if (state.busy !== 'ask') ask.checked = settings.askEachTime;
      root.setAttribute('data-fisherai-download-custom', settings.customDirectory ? 'true' : 'false');
      root.setAttribute('data-fisherai-download-available', settings.directoryAvailable ? 'true' : 'false');
    } else {
      pathValue.textContent = '正在读取…';
      pathValue.style.color = '';
      defaultPath.textContent = '';
      statusLine.textContent = state.busy === 'load' ? '正在读取下载设置…' : '读不到下载设置。';
      statusLine.style.color = '';
      root.setAttribute('data-fisherai-download-custom', 'false');
      root.setAttribute('data-fisherai-download-available', 'false');
    }
    input.disabled = !settings || busy;
    saveButton.disabled = !settings || busy;
    openButton.disabled = !settings || busy;
    resetButton.disabled = !settings || busy || !settings.customDirectory;
    ask.disabled = !settings || busy;
    saveButton.textContent = state.busy === 'save' ? '正在保存…' : '保存路径';
    resetButton.textContent = state.busy === 'reset' ? '正在恢复…' : '恢复默认目录';
    openButton.textContent = state.busy === 'open' ? '正在打开…' : '打开目录';
    root.setAttribute('aria-busy', busy ? 'true' : 'false');
    retryButton.hidden = !(!settings && !busy);
    if (state.notice) {
      notice.className = `min-h-5 text-xs leading-relaxed ${
        state.notice.kind === 'error'
          ? 'text-[var(--af-danger)]'
          : state.notice.kind === 'ok'
            ? 'text-[var(--af-success)]'
            : 'text-[var(--af-text-secondary)]'
      }`;
      notice.setAttribute('data-fisherai-download-notice', state.notice.kind);
      notice.setAttribute('role', state.notice.kind === 'error' ? 'alert' : 'status');
      notice.textContent = state.notice.text;
    } else {
      notice.className = 'min-h-5 text-xs leading-relaxed text-[var(--af-text-secondary)]';
      notice.setAttribute('data-fisherai-download-notice', 'none');
      notice.setAttribute('role', 'status');
      notice.textContent = '';
    }
  };

  const load = async () => {
    if (state.busy || disposed) return;
    state.busy = 'load';
    state.notice = null;
    render();
    try {
      const settings = await fetchDownloadSettings();
      if (disposed) return;
      if (!settings) throw new Error('读取下载设置失败，请确认 DSH 仍在运行后重试。');
      state.settings = settings;
    } catch (error) {
      if (disposed) return;
      state.notice = {
        kind: 'error',
        text: error instanceof Error ? error.message : '读取下载设置失败。',
      };
    } finally {
      if (!disposed) {
        state.busy = '';
        render();
      }
    }
  };

  const runSave = async () => {
    if (state.busy || disposed || !state.settings) return;
    const value = cleanDownloadDirectoryInput(input.value);
    if (!value) {
      state.notice = { kind: 'error', text: '请填写下载目录的完整绝对路径。' };
      render();
      input.focus();
      return;
    }
    if (!isAbsoluteDownloadPath(value)) {
      state.notice = {
        kind: 'error',
        text: '请填写完整绝对路径，例如 D:\\Downloads 或 \\\\服务器\\共享\\目录。',
      };
      render();
      input.focus();
      return;
    }
    state.busy = 'save';
    state.notice = null;
    render();
    try {
      const settings = await saveDownloadDirectory(value);
      if (disposed) return;
      state.settings = settings;
      inputDirty = false;
      input.value = settings.directory;
      state.notice = settings.directoryAvailable
        ? { kind: 'ok', text: '下载目录已保存，后续下载会立即写到这个位置。' }
        : { kind: 'error', text: '路径已保存，但当前路径不可用，请重新填写一个文件夹路径。' };
      announceDownloadSettingsChanged();
    } catch (error) {
      if (disposed) return;
      state.notice = {
        kind: 'error',
        text: error instanceof Error ? error.message : '保存下载目录失败。',
      };
    } finally {
      if (!disposed) {
        state.busy = '';
        render();
      }
    }
  };

  const runReset = async () => {
    if (state.busy || disposed || !state.settings) return;
    state.busy = 'reset';
    state.notice = null;
    render();
    try {
      const settings = await resetDownloadDirectory();
      if (disposed) return;
      state.settings = settings;
      inputDirty = false;
      input.value = settings.directory;
      state.notice = { kind: 'ok', text: '已恢复默认下载目录。' };
      announceDownloadSettingsChanged();
    } catch (error) {
      if (disposed) return;
      state.notice = {
        kind: 'error',
        text: error instanceof Error ? error.message : '恢复默认下载目录失败。',
      };
    } finally {
      if (!disposed) {
        state.busy = '';
        render();
      }
    }
  };

  const runOpen = async () => {
    if (state.busy || disposed || !state.settings) return;
    state.busy = 'open';
    state.notice = null;
    render();
    try {
      const ok = await openDownloadDirectory();
      if (disposed) return;
      state.notice = ok
        ? { kind: 'ok', text: '下载目录已打开，如未显示请检查任务栏。' }
        : {
            kind: 'error',
            text: '无法打开下载目录：它可能尚未创建（首次下载时会自动创建），或者本机没有可用的文件管理器。',
          };
    } catch (error) {
      if (disposed) return;
      state.notice = {
        kind: 'error',
        text: error instanceof Error ? error.message : '无法打开下载目录。',
      };
    } finally {
      if (!disposed) {
        state.busy = '';
        render();
      }
    }
  };

  const runAsk = async (requested: boolean) => {
    if (state.busy || disposed || !state.settings) return;
    state.busy = 'ask';
    state.notice = null;
    render();
    try {
      const settings = await setDownloadAskEachTime(requested);
      if (disposed) return;
      state.settings = settings;
      state.notice = settings.askEachTime
        ? {
            kind: 'info',
            text: '已开启。注意：DSH 版没有系统保存对话框，点下载时会失败并提示你关闭这个开关。',
          }
        : { kind: 'ok', text: '已关闭，每次下载会直接保存到上面的下载目录。' };
    } catch (error) {
      if (disposed) return;
      state.notice = {
        kind: 'error',
        text: error instanceof Error ? error.message : '保存下载设置失败。',
      };
    } finally {
      if (!disposed) {
        state.busy = '';
        render();
      }
    }
  };

  saveButton.addEventListener('click', () => void runSave());
  resetButton.addEventListener('click', () => void runReset());
  openButton.addEventListener('click', () => void runOpen());
  retryButton.addEventListener('click', () => void load());
  input.addEventListener('input', () => {
    inputDirty = true;
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void runSave();
  });
  ask.addEventListener('change', () => {
    void runAsk(ask.checked);
  });

  render();
  void load();

  return () => {
    if (disposed) return;
    disposed = true;
    root.remove();
  };
}
