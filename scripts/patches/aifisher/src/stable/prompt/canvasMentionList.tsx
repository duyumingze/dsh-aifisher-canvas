import type * as ReactTypes from 'react';
import type { PromptRuntime, PromptIcons, PromptKeyHandle } from './promptComponents';
import { isolatePromptMenuKeyboard } from './promptComponents';
interface MentionItem {
  id: string;
  label: string;
  type: string;
  url?: string;
  title?: string;
}
interface Props {
  items: MentionItem[];
  command(value: { id: string; label: string; assetType: string; url?: string }): void;
}

/**
 * 提示词里打 `@` 弹出的「已连接素材」下拉（整文件覆盖 vendor 版，v1.125）。
 *
 * 用户原话（2026-12-11）：
 *   「我再写提示词时候有一个痛点就是我接入太多参考图的时候我会用@符号去引用，但是我需要用
 *     上下键或鼠标去选择太麻烦了。可以改成@符号之后点击对应的数字键就自动引用。
 *     还有@之后的下拉菜单的ui还没有更新」
 *
 * 两处改动：
 *
 * 1) **数字键直接引用**：列表每行左边挂一枚 1–9 的编号徽章，按下对应数字就把那一行插进提示词
 *    （不用上下键、不用鼠标、也不用回车）。实现是 suggestion 的 `onKeyDown` 返回 true ——
 *    ProseMirror 看到 true 就不再把这枚数字写进正文，所以不会留下「@3」这种脏字符。
 *    列表为空（没有匹配素材）时返回 false，数字照旧当查询词用，行为不反直觉。
 *
 * 2) **外观换成画布皮肤那一套**。为什么样式要自己写、不直接用 `--af-*`：
 *    tippy 把浮层挂在 `document.body` 下（见 promptSuggestions.ts 的 appendTo），而画布皮肤
 *    的令牌只落在 `.af-canvas-mount` 上 —— body 下拿到的还是 vendor 写在 `:root` 的**旧色板**
 *    （中性灰 #1a1a1a + 蓝色强调）。于是这枚下拉一直是「换皮之前」的样子：灰底、白框选中、
 *    没有玻璃层，和旁边的画布不是一套。这里按 `src/client/canvas/skin.ts` 的色值自备一套
 *    `--afm-*`，浅/深主题各一份（主题从画布挂载点上读），浮层就再也不依赖外部作用域。
 *
 * 行号语义：徽章是**当前列表里的第几行**（过滤后重新从 1 开始），不是素材编号本身 ——
 * 素材编号已经在 label 里（图片1/视频2…），两套编号同时显示容易看错，所以徽章只用行号。
 */

const STYLE_ID = 'aifisher-mention-menu-style';

const STYLE = `
[data-fisherai-mention-menu] {
  width: 340px;
  max-width: calc(100vw - 24px);
  max-height: min(420px, calc(100vh - 24px));
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 6px;
  border-radius: 12px;
  border: 1px solid var(--afm-border-control);
  background: var(--afm-surface-raised);
  color: var(--afm-text);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55), 0 2px 10px rgba(0, 0, 0, 0.32), inset 0 1px 0 var(--afm-highlight);
  font: 12px/1.5 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
  -webkit-backdrop-filter: blur(18px) saturate(1.15);
  backdrop-filter: blur(18px) saturate(1.15);
  overflow: hidden;
  animation: afm-pop 120ms ease-out;
}
@keyframes afm-pop {
  from { opacity: 0; transform: translateY(-4px) scale(0.985); }
  to { opacity: 1; transform: none; }
}
/* 深色 = 画布皮肤（skin.ts 方案 C：冷灰蓝 + 青色强调 + 玻璃） */
[data-fisherai-mention-menu][data-af-theme='dark'] {
  --afm-surface-raised: #1b2029;
  --afm-input: #0f1218;
  --afm-text: #e9eef6;
  --afm-text-secondary: #a7b2c3;
  --afm-text-muted: #6c7688;
  --afm-border: rgba(255, 255, 255, 0.075);
  --afm-border-control: rgba(255, 255, 255, 0.13);
  --afm-hover: rgba(255, 255, 255, 0.06);
  --afm-selected: rgba(94, 234, 212, 0.1);
  --afm-selected-border: rgba(94, 234, 212, 0.38);
  --afm-primary: #5eead4;
  --afm-on-primary: #052621;
  --afm-highlight: rgba(255, 255, 255, 0.05);
}
/* 浅色 = 上游那套浅色令牌，沿用不被画布皮肤覆盖的值 */
[data-fisherai-mention-menu][data-af-theme='light'] {
  --afm-surface-raised: #ffffff;
  --afm-input: #ffffff;
  --afm-text: #182230;
  --afm-text-secondary: #475467;
  --afm-text-muted: #5b6678;
  --afm-border: #cbd1da;
  --afm-border-control: #7b8796;
  --afm-hover: #e8ecf1;
  --afm-selected: #e8ecf1;
  --afm-selected-border: #7b8796;
  --afm-primary: #182230;
  --afm-on-primary: #ffffff;
  --afm-highlight: rgba(255, 255, 255, 0.9);
}
[data-fisherai-mention-head] {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 4px 8px 6px;
  color: var(--afm-text-muted); font-size: 11px; font-weight: 600;
}
[data-fisherai-mention-count] {
  color: var(--afm-primary); font-weight: 700; font-variant-numeric: tabular-nums;
}
[data-fisherai-mention-list] {
  display: flex; flex-direction: column; gap: 2px;
  min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin;
}
[data-fisherai-mention-item] {
  display: flex; align-items: center; gap: 8px;
  width: 100%; box-sizing: border-box;
  padding: 5px 7px;
  border-radius: 8px; border: 1px solid transparent; background: transparent;
  color: var(--afm-text-secondary); text-align: left; cursor: pointer; font: inherit;
  transition: background-color 100ms ease-out, border-color 100ms ease-out, color 100ms ease-out;
}
[data-fisherai-mention-item]:hover { background: var(--afm-hover); color: var(--afm-text); }
[data-fisherai-mention-item][data-selected='true'] {
  border-color: var(--afm-selected-border);
  background: var(--afm-selected);
  color: var(--afm-text);
}
[data-fisherai-mention-number] {
  flex: 0 0 18px; width: 18px; height: 18px;
  display: flex; align-items: center; justify-content: center;
  border-radius: 6px; border: 1px solid var(--afm-border-control); background: var(--afm-input);
  font-size: 10.5px; font-weight: 700; font-variant-numeric: tabular-nums;
  color: var(--afm-text-muted);
}
[data-fisherai-mention-item][data-selected='true'] [data-fisherai-mention-number] {
  border-color: transparent; background: var(--afm-primary); color: var(--afm-on-primary);
}
[data-fisherai-mention-thumb] {
  flex: 0 0 34px; width: 34px; height: 34px;
  border-radius: 8px; overflow: hidden;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid var(--afm-border); background: var(--afm-input);
  color: var(--afm-text-secondary);
}
[data-fisherai-mention-item][data-selected='true'] [data-fisherai-mention-thumb] {
  border-color: var(--afm-selected-border);
}
[data-fisherai-mention-thumb] img { display: block; width: 100%; height: 100%; object-fit: cover; }
[data-fisherai-mention-text] {
  display: flex; flex-direction: column; flex: 1; min-width: 0; line-height: 1.35;
}
[data-fisherai-mention-label] {
  font-size: 12.5px; font-weight: 600;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[data-fisherai-mention-title] {
  font-size: 11px; color: var(--afm-text-muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[data-fisherai-mention-hint] {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  margin-top: 4px; padding: 6px 8px 2px;
  border-top: 1px solid var(--afm-border);
  color: var(--afm-text-muted); font-size: 10.5px;
}
[data-fisherai-mention-empty] {
  padding: 16px 8px; text-align: center;
  color: var(--afm-text-muted); font-size: 11.5px;
}
`;

function ensureStyle(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = STYLE;
  document.head.append(style);
}

/** 浮层挂在 body 下，主题只能从画布挂载点上读。 */
function currentTheme(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'dark';
  const value = document.querySelector('[data-af-theme]')?.getAttribute('data-af-theme');
  return value === 'light' ? 'light' : 'dark';
}

export function CanvasMentionList(
  React: PromptRuntime,
  props: Props,
  ref: ReactTypes.ForwardedRef<PromptKeyHandle>,
  { VideoIcon, TextIcon, AudioIcon }: Pick<PromptIcons, 'VideoIcon' | 'TextIcon' | 'AudioIcon'>,
) {
  ensureStyle();
  const items = Array.isArray(props.items) ? props.items : [];
  const [selected, setSelected] = React.useState(0),
    rootRef = React.useRef<HTMLDivElement>(null);
  const select = (index: number) => {
    const item = items[index];
    if (item)
      props.command({
        id: item.id,
        label: item.label,
        assetType: item.type,
        url: item.url,
      });
  };
  React.useEffect(() => setSelected(0), [props.items]);
  React.useEffect(() => {
    rootRef.current
      ?.querySelector<HTMLElement>('[data-selected="true"]')
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);
  React.useImperativeHandle(ref, () => ({
    onKeyDown: ({ event }) => {
      if (event.isComposing || event.keyCode === 229) return false;
      if (event.key === 'Enter') {
        select(selected);
        return true;
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        const length = items.length;
        if (length)
          setSelected((index) => (index + (event.key === 'ArrowUp' ? -1 : 1) + length) % length);
        return true;
      }
      // 数字键 = 直接引用第 N 行。返回 true 让 ProseMirror 吞掉这一下输入，
      // 提示词里不会留下「@3」；超过列表长度则放行（当普通查询词用）。
      if (/^[1-9]$/.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const index = Number(event.key) - 1;
        if (index < items.length) {
          select(index);
          return true;
        }
      }
      return false;
    },
  }));

  const theme = currentTheme(),
    badgeCount = Math.min(items.length, 9);
  return (
    <div
      ref={rootRef}
      role={'listbox'}
      aria-label={'引用已连接素材'}
      data-fisherai-mention-menu={'true'}
      data-af-theme={theme}
      onKeyDown={isolatePromptMenuKeyboard}
      onCopy={(event) => event.stopPropagation()}
      onCut={(event) => event.stopPropagation()}
      onPaste={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div data-fisherai-mention-head={'true'}>
        <span>{'已连接素材'}</span>
        <span data-fisherai-mention-count={'true'}>{`${items.length} 个`}</span>
      </div>
      <div data-fisherai-mention-list={'true'}>
        {items.length > 0 ? (
          items.map((item, index) => (
            <button
              type="button"
              role={'option'}
              aria-selected={index === selected}
              aria-label={`${index < 9 ? `按 ${index + 1} 引用` : '引用'}${item.label}`}
              data-fisherai-mention-item={'true'}
              data-fisherai-mention-id={item.id}
              data-selected={index === selected}
              key={item.id}
              title={item.title || item.id}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => select(index)}
              onMouseEnter={() => setSelected(index)}
              draggable={!1}
              onDragStart={(event) => event.preventDefault()}
            >
              <span data-fisherai-mention-number={'true'}>
                {index < 9 ? String(index + 1) : ''}
              </span>
              <span data-fisherai-mention-preview={'true'} data-fisherai-mention-thumb={'true'}>
                {item.type === 'video' ? (
                  <VideoIcon size={14} />
                ) : item.type === 'text' ? (
                  <TextIcon size={14} />
                ) : item.type === 'audio' ? (
                  <AudioIcon size={14} />
                ) : item.url ? (
                  <img
                    src={item.url}
                    alt={''}
                    draggable={!1}
                    onDragStart={(event) => event.preventDefault()}
                  />
                ) : null}
              </span>
              <span data-fisherai-mention-text={'true'}>
                <span data-fisherai-mention-label={'true'}>{item.label}</span>
                {item.title && item.title !== item.id ? (
                  <span data-fisherai-mention-title={'true'}>{item.title}</span>
                ) : null}
              </span>
            </button>
          ))
        ) : (
          <div data-fisherai-mention-empty={'true'}>{'没有匹配的素材'}</div>
        )}
      </div>
      {items.length > 0 && (
        <div data-fisherai-mention-hint={'true'}>
          <span>
            {badgeCount === 1 ? '按 1 直接引用' : `按 1–${badgeCount} 直接引用`}
          </span>
          <span>{'↑↓ 选择 · Enter 确认'}</span>
        </div>
      )}
    </div>
  );
}
