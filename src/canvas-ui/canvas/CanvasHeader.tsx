/**
 * 画布头部栏（shadcn/ui 重设计版）。
 *
 * 替换 vendor 的 `dialogs/canvasHeader.tsx`（vendor 一个字没改，靠装配层换绑定，
 * 见 docs/canvas-ui-shadcn.md）。这里用 `React.createElement` 而不是 JSX：
 * 与上游一致的构造器注入风格，且不依赖打包器的 jsx runtime 传递。
 *
 * 必须保持的结构契约（有回归/真机检查依赖）：
 *   1. 根元素 class 含 `af-canvas-header`，且是 `absolute top-0 left-0`：
 *      browser-check 用它量「头部没有越界压住 DSH 侧边栏」。
 *   2. `[data-fisherai-account-center-slot="true"]` 必须是头部右侧工具条的直接子元素：
 *      ComfyUI 状态胶囊回落到这个槽位停靠（vendor 的 comfyLogPanel.ts:333）。
 *   3. 保存/退出/重命名行为完整保留（Ctrl+S、保存后退出、错误提示）。
 *   4. （v1.36）`[data-fisherai-comfyui-slot="true"]` 是头部**左侧**工具条的直接子元素：
 *      ComfyUI 状态胶囊优先停靠到这里（用户 2026-10-17 原话「把右上角的 comfui 待启动
 *      移动到左边」），vendor 侧由 scripts/vendor-aifisher.mjs 的 3.8n 补丁认这个槽位。
 *   5. （v1.36）`z-50` + 不透明底色是**必须的**：vendor 的 Scene（`#canvas-background`，
 *      不透明底）在 DOM 里排在头部后面，头部没有 z-index 时会被整块盖住 —— 真机表现是
 *      「logo/项目名/保存状态全看不见、也点不到」，只剩自带 z-index 的 ComfyUI 胶囊浮着。
 *      browser-check 用 `headerOnTop`（elementFromPoint 命中头部）钉住这一条。
 *
 * ⚠️ 一条踩过的坑：**hook 必须用注入进来的那一份 React**（函数第一个参数），
 *    不能用本文件 `import * as React from 'react'` 的那份。产物里 React 有两份副本
 *    （vendor 画面包一份、ui 组件一份），hooks 分发器各管各的；用错那份，
 *    React 19 既不报错也不渲染 —— 表现成「头部/工具条整块消失，页面一言不发」。
 *    从 `react` 的 import 只留类型（React.RefObject / React.MouseEvent 这类）。
 */
import * as ReactTypes from 'react';
import { createElement } from '@/lib/react';
import {
  ArchiveIcon,
  ArrowLeftIcon,
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  ExternalLink as ExternalLinkIcon,
  FocusIcon,
  FolderOpenIcon,
  LogOutIcon,
  SaveIcon,
} from 'lucide-react';

import { Badge } from '@/ui/badge';
import { Button, buttonVariants } from '@/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { Input } from '@/ui/input';
import { Kbd } from '@/ui/kbd';
import { Spinner } from '@/ui/spinner';
import { iconNode } from '@/lib/icon';
import { cn } from '@/lib/utils';
import { requestCanvasProjectArchive } from './CanvasProjectArchiveStore';
import { openCanvasWindow } from './CanvasProjects';
import { openCanvasPage } from './CanvasPagesStore';
import {
  EDGE_VISIBILITY_LABELS,
  EDGE_VISIBILITY_MODES,
  edgeVisibilityAttributeValue,
  edgesMode,
  setEdgesMode,
  subscribeEdges,
} from '../../client/canvas/edgeVisibility';
import {
  dragEndedOutsideViewport,
  isStandaloneCanvasWindow,
  notifyCanvasWindowDetached,
  writeCanvasWindowDrag,
} from '../../shared/canvasWindowDrag';

/** 注入进来的 React 运行时（vendor 的 bind 会把 React 作为第一个参数传进来）。 */
type Runtime = Pick<
  typeof ReactTypes,
  | 'createElement'
  | 'useState'
  | 'useRef'
  | 'useLayoutEffect'
  | 'useEffect'
  | 'Fragment'
>;

/** 注入进来的图标（vendor 的 bind 把依赖工厂返回的对象作为第三个参数传进来）。 */
interface HeaderIcons {
  SaveIcon?: unknown;
  ImportIcon?: unknown;
  BackIcon?: unknown;
}

interface Props {
  canvasTitle: string;
  isEditingTitle: boolean;
  editingTitleValue: string;
  canvasTitleInputRef: ReactTypes.RefObject<HTMLInputElement | null>;
  setCanvasTitle(value: string): void;
  setIsEditingTitle(value: boolean): void;
  setEditingTitleValue(value: string): void;
  onSave(): Promise<{ unchanged?: boolean } | null | undefined>;
  onBack?(): unknown;
  /** @deprecated v1.42 起「导入 / 导出」统一走「项目归档」面板，这个 prop 不再使用。 */
  onImportProjectJson?(): void;
  documentEpoch?: number;
  hasUnsavedChanges: boolean;
  lastAutoSaveTime?: number | null;
  lastSavedBy?: string;
  lastSavedRevision?: number | null;
  isChatOpen?: boolean;
  chatPanelWidth?: number;
}

/** 头部根 class：字符串里保留 `af-canvas-header absolute top-0 left-0`（真机断言用）。 */
const HEADER_CLASS =
  'af-canvas-header absolute top-0 left-0 z-50 flex h-12 items-center justify-between gap-3 ' +
  'border-b border-border bg-[var(--af-surface)] pl-2 text-foreground ' +
  'pointer-events-none transition-[width] duration-300';

/**
 * 头部右侧给「任务队列」面板留出的位置。
 *
 * 任务队列（v1.36 起）贴在画布**右上角** `top:8/right:12`，而头部是 48px 高的一条，
 * 于是面板会盖住头部右端 —— 保存状态徽标正好在那儿。面板自己按开合状态往画布容器上
 * 写 `--fisherai-task-queue-inset`（展开 306px / 收起成窄轨 44px），这里把徽标让出来。
 * 变量没写（不再是画布视图 / 面板没挂）时就是 0，等于原来的 `pr-3`。
 */
const HEADER_RIGHT_INSET = 'calc(12px + var(--fisherai-task-queue-inset, 0px))';

export function CanvasHeader(react: Runtime, props: Props, icons: HeaderIcons) {
  const h = createElement(react);
  const {
    canvasTitle,
    isEditingTitle,
    editingTitleValue,
    canvasTitleInputRef,
    setCanvasTitle,
    setIsEditingTitle,
    setEditingTitleValue,
    hasUnsavedChanges,
    lastSavedBy = '用户-',
    lastSavedRevision = null,
    isChatOpen = false,
    chatPanelWidth = 400,
  } = props;
  const [menuOpen, setMenuOpen] = react.useState(false);
  const [saving, setSaving] = react.useState(false);
  const [popoutBusy, setPopoutBusy] = react.useState(false);
  const [error, setError] = react.useState('');
  const popoutDrag = react.useRef<{
    projectId: string;
    source: 'main' | 'floating';
    leftWindow: boolean;
  } | null>(null);
  /**
   * 连线显示方式（v1.123）的头部入口。
   *
   * 与设置页读同一个模块级 store（client/canvas/edgeVisibility.ts）——
   * 用户 2026-12-07「做一个隐藏曲线链接的设置」「只显示选中的节点相关的连线」：
   * 分镜一百多条曲线压在图上时，看画面要么全藏、要么只看选中那一组。
   * 两处任一点，另一边立刻跟着变（订阅同步）。
   */
  const [edgesModeValue, setEdgesModeUi] = react.useState(() => edgesMode());
  const [edgesMenuOpen, setEdgesMenuOpen] = react.useState(false);
  react.useEffect(() => subscribeEdges(() => setEdgesModeUi(edgesMode())), []);
  const live = react.useRef(props);
  live.current = props;
  const savingNow = react.useRef(false);
  const lifetime = react.useRef(0);
  const titleFinished = react.useRef(false);

  const commitTitle = () => {
    if (titleFinished.current) return;
    titleFinished.current = true;
    const value = editingTitleValue.trim();
    if (value) setCanvasTitle(value);
    else setEditingTitleValue(canvasTitle);
    setIsEditingTitle(false);
  };
  const titleKeyDown = (event: ReactTypes.KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commitTitle();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      titleFinished.current = true;
      setEditingTitleValue(canvasTitle);
      setIsEditingTitle(false);
    }
  };
  const startRename = () => {
    titleFinished.current = false;
    setEditingTitleValue(canvasTitle);
    setIsEditingTitle(true);
  };
  const projectIdNow = () =>
    (window as unknown as { __FISHERAI_CANVAS_PROJECT_ID__?: string }).__FISHERAI_CANVAS_PROJECT_ID__ ?? '';

  // 拖出窗口边界时，dragleave 的 relatedTarget 是 null；拖回窗口内时 dragover 会把它清掉。
  // 用这一对信号比只看 dragend 的 clientX/Y 可靠（各浏览器 dragend 坐标约定并不一致）。
  react.useEffect(() => {
    const onDragLeave = (event: DragEvent) => {
      const drag = popoutDrag.current;
      if (drag && !event.relatedTarget) drag.leftWindow = true;
    };
    const onDragOver = () => {
      if (popoutDrag.current) popoutDrag.current.leftWindow = false;
    };
    window.addEventListener('dragleave', onDragLeave, true);
    window.addEventListener('dragover', onDragOver, true);
    return () => {
      window.removeEventListener('dragleave', onDragLeave, true);
      window.removeEventListener('dragover', onDragOver, true);
    };
  }, []);

  /**
   * 当前画布拆成独立桌面窗口（v1.161）：项目 id 由 vendor 在 workflowId 变更时
   * 挂到 window.__FISHERAI_CANVAS_PROJECT_ID__（见 canvasApplication 的 effect）。
   * 每次点击都会再开一个窗口，所以也可以当作「多开」。
   */
  const openInWindow = async () => {
    if (popoutBusy) return;
    const projectId = projectIdNow();
    if (!projectId) {
      setError('还没有打开项目：先打开一个项目，再点「独立窗口」。');
      return;
    }
    setPopoutBusy(true);
    setError('');
    try {
      await openCanvasWindow(projectId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '打开独立窗口失败');
    } finally {
      setPopoutBusy(false);
    }
  };
  /**
   * 从顶栏把画布「撕」到窗口外：打开的浮窗落在松开的位置，随后通知 CanvasShell
   * 退回 DSH 的 Conversation（相当于用户说的「DSH 还原回去正常的状态」）。
   * 浮窗里再拖回主窗口由 client apply 的 document 级 drop 接收器接住。
   */
  const detachByDrag = async (projectId: string, screenX: number, screenY: number) => {
    if (popoutBusy) return;
    setPopoutBusy(true);
    setError('');
    try {
      const hasScreen = Number.isFinite(screenX) && Number.isFinite(screenY) && (screenX !== 0 || screenY !== 0);
      await openCanvasWindow(
        projectId,
        hasScreen ? { x: Math.round(screenX - 160), y: Math.round(screenY - 24) } : undefined,
      );
      notifyCanvasWindowDetached();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '打开独立窗口失败');
    } finally {
      setPopoutBusy(false);
    }
  };
  const onPopoutDragStart = (event: ReactTypes.DragEvent<HTMLButtonElement>) => {
    const projectId = projectIdNow();
    if (!projectId) {
      event.preventDefault();
      return;
    }
    const source = isStandaloneCanvasWindow() ? 'floating' : 'main';
    if (!writeCanvasWindowDrag(event.dataTransfer, source, { projectId, title: canvasTitle })) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = 'move';
    popoutDrag.current = { projectId, source, leftWindow: false };
  };
  const onPopoutDragEnd = (event: ReactTypes.DragEvent<HTMLButtonElement>) => {
    const drag = popoutDrag.current;
    popoutDrag.current = null;
    if (!drag) return;
    if (drag.source === 'floating') {
      // 主窗口接了 drop → 它的 dragover 把 dropEffect 设成 move；此时这个浮窗可以功成身退。
      const effect = String(event.dataTransfer?.dropEffect ?? 'none');
      if (effect === 'move' || effect === 'copy') {
        window.setTimeout(() => {
          try { window.close(); } catch { /* 浏览器不允许脚本关窗时：主窗口里已嵌回，这个窗口可直接关 */ }
        }, 100);
      }
      return;
    }
    const outside =
      drag.leftWindow ||
      dragEndedOutsideViewport(event.clientX, event.clientY, window.innerWidth, window.innerHeight);
    if (outside) void detachByDrag(drag.projectId, event.screenX, event.screenY);
  };
  const save = async (exit = false) => {
    if (savingNow.current) return;
    savingNow.current = true;
    setSaving(true);
    setError('');
    const owner = lifetime.current;
    try {
      const result = await live.current.onSave();
      if (owner !== lifetime.current) return;
      if (exit) {
        const titleDraft =
          live.current.isEditingTitle &&
          live.current.editingTitleValue.trim() !== live.current.canvasTitle;
        if (!result || result.unchanged === false || titleDraft) {
          setError('还有编辑尚未保存，请保存后再退出');
          return;
        }
        live.current.onBack?.();
      }
    } catch (cause) {
      if (owner === lifetime.current)
        setError(cause instanceof Error ? cause.message : '保存失败，请重试');
    } finally {
      if (owner === lifetime.current) {
        savingNow.current = false;
        setSaving(false);
      }
    }
  };

  // 上游靠 documentEpoch 重置「新建/切换项目」后的瞬时状态，行为保持不变。
  react.useLayoutEffect(() => {
    const owner = ++lifetime.current;
    savingNow.current = false;
    setSaving(false);
    titleFinished.current = false;
    setMenuOpen(false);
    setError('');
    return () => {
      lifetime.current = owner + 1;
    };
  }, [props.documentEpoch]);

  const status = (() => {
    if (saving)
      return h(
        Badge,
        { variant: 'secondary', className: 'gap-1 font-normal' },
        h(Spinner, { className: 'size-3' }),
        '保存中',
      );
    if (hasUnsavedChanges)
      return h(
        Badge,
        { variant: 'outline', className: 'gap-1.5 font-normal text-[var(--af-warning)]' },
        // 设计稿：脏数据用 5px 琥珀点标出来，比纯文字更快被扫到。
        h('span', {
          className: 'size-[5px] rounded-full bg-[var(--af-warning)] shadow-[0_0_6px_rgba(245,194,107,.5)]',
        }),
        '未保存',
      );
    if (props.lastAutoSaveTime)
      return h(
        Badge,
        { variant: 'outline', className: 'gap-1.5 font-normal text-muted-foreground' },
        h('span', { className: 'size-1.5 rounded-full bg-[var(--af-success)]' }),
        new Date(props.lastAutoSaveTime).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        }),
        h(
          'span',
          { className: 'text-muted-foreground/70' },
          `${lastSavedBy}${lastSavedRevision != null ? ` · r${lastSavedRevision}` : ''}`,
        ),
      );
    return h(
      Badge,
      { variant: 'outline', className: 'font-normal text-muted-foreground' },
      '尚未保存',
    );
  })();

  const left = h(
    'div',
    { className: 'pointer-events-auto flex min-w-0 items-center gap-2' },
    /**
     * 「返回项目库」按钮（v1.36）。
     *
     * 用户 2026-10-17 原话：「在画布左上角添加返回项目库按钮」。以前回项目列表只有
     * 品牌图下拉里的「退出项目」，而那个下拉在真机上整块被画布盖住（见文件头第 5 条），
     * 等于没有出口。所以这里放一个**一直可见**的按钮，不走下拉。
     */
    h(
      Button,
      {
        key: 'back-to-library',
        type: 'button',
        variant: 'ghost',
        size: 'xs',
        'aria-label': '返回项目库',
        'data-fisherai-back-to-library': 'true',
        title: '项目库（所有项目 / 归档 / 导入导出）',
        /**
         * v1.84：这个按钮以前直接 `onBack()` —— 那会退出画布（DSH 里等于把面板收掉），
         * 用户 2026-10-30 要的「项目管理页」没有落点。现在它打开页面层的项目库
         * （兄弟图层，画布还在下面活着）；只有页面层没挂上时才回落到原来的 onBack。
         */
        onClick: () => {
          const opened = openCanvasPage('projects');
          if (!opened) live.current.onBack?.();
        },
        className:
          'h-8 shrink-0 gap-1 pl-1.5 pr-2 text-xs font-medium text-muted-foreground ' +
          'hover:text-foreground',
      },
      h(ArrowLeftIcon, { key: 'i', className: 'size-3.5' }),
      h('span', { key: 'label' }, '项目库'),
    ),
    /**
     * 「项目归档」按钮（v1.42）。
     *
     * 用户 2026-10-18 原话：「在无限画布面板做一个项目导出导入的功能」。
     * 导出/导入是有状态的动作（要显示规模、落盘路径、导入回执），所以入口不直接动作、
     * 只是打开面板（`CanvasProjectArchive`，挂在 Controls 槽位）。
     * 图标按钮放在「项目库」右边：与项目本身相关的两个动作挨着，且不会挤到右侧
     * 保存状态（那边要给任务队列让位，见 HEADER_RIGHT_INSET）。
     */
    h(
      Button,
      {
        key: 'project-archive',
        type: 'button',
        variant: 'ghost',
        size: 'icon-sm',
        'aria-label': '项目归档',
        'data-fisherai-project-archive-trigger': 'true',
        title: '项目归档：导出 / 导入这个项目',
        onClick: () => requestCanvasProjectArchive(),
        className: 'size-8 shrink-0 text-muted-foreground hover:text-foreground',
      },
      h(ArchiveIcon, { className: 'size-4' }),
    ),
    /**
     * 「连线显示方式」菜单（v1.123）。
     *
     * 用户 2026-12-07 原话：「做一个隐藏曲线链接的设置」→「只显示选中的节点相关的连线」。
     * 三个模式各有用处（全部显示 / 只看选中 / 全部隐藏），所以是一个**菜单**而不是开关：
     * 开关表达不了「选中才看得到相关连线」这一档，来回点也容易点错。图标按当前模式翻。
     */
    h(
      DropdownMenu,
      { key: 'edges-mode', open: edgesMenuOpen, onOpenChange: setEdgesMenuOpen },
      h(
        DropdownMenuTrigger,
        {
          'aria-label': `连线显示：${EDGE_VISIBILITY_LABELS[edgesModeValue]}`,
          'aria-pressed': edgesModeValue !== 'all',
          'data-fisherai-edges-toggle': edgeVisibilityAttributeValue(edgesModeValue),
          title: `连线显示：${EDGE_VISIBILITY_LABELS[edgesModeValue]}（点开切换）`,
          className: cn(
            buttonVariants({
              variant: edgesModeValue === 'all' ? 'ghost' : 'secondary',
              size: 'icon-sm',
            }),
            'size-8 shrink-0 text-muted-foreground hover:text-foreground',
          ),
        },
        edgesModeValue === 'selected'
          ? h(FocusIcon, { className: 'size-4' })
          : edgesModeValue === 'none'
            ? h(EyeOffIcon, { className: 'size-4' })
            : h(EyeIcon, { className: 'size-4' }),
      ),
      h(
        DropdownMenuContent,
        { align: 'start', className: 'w-60' },
        ...EDGE_VISIBILITY_MODES.map((mode) =>
          h(
            DropdownMenuItem,
            {
              key: mode,
              'data-fisherai-edges-mode': mode,
              'aria-checked': edgesModeValue === mode,
              onSelect: () => {
                setEdgesMode(mode);
                setEdgesMenuOpen(false);
              },
            },
            mode === 'selected'
              ? h(FocusIcon, { 'data-icon': 'inline-start' })
              : mode === 'none'
                ? h(EyeOffIcon, { 'data-icon': 'inline-start' })
                : h(EyeIcon, { 'data-icon': 'inline-start' }),
            h('span', { className: 'flex-1' }, EDGE_VISIBILITY_LABELS[mode]),
            edgesModeValue === mode ? h(CheckIcon, { className: 'size-3.5' }) : null,
          ),
        ),
        h(
          'div',
          {
            className:
              'border-t border-[var(--af-border)] px-2 py-1.5 text-[11px] leading-relaxed text-muted-foreground',
          },
          '只看选中：只画跟选中节点相关的那几条；没有选中就一条也不画（要看全部用「全部显示」）',
        ),
      ),
    ),
    h(
      DropdownMenu,
      { open: menuOpen, onOpenChange: setMenuOpen },
      h(DropdownMenuTrigger, {
        'aria-label': '项目菜单',
        className: cn(
          buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
          'shrink-0 [&_img]:size-6 [&_img]:object-contain',
        ),
        // 图形标识 = 渡雨鸣泽（见 public/brand/README.md）。文件名沿用上游写死的
        // 根路径 URL：vendor 里十几个 <img> 都指向它，换内容比换路径安全。
        children: h('img', { src: '/aifisher-mark-white.svg', alt: '渡雨鸣泽 画布 Logo' }),
      }),
      h(
        DropdownMenuContent,
        { align: 'start', className: 'w-52' },
        h(
          DropdownMenuItem,
          { disabled: saving, onSelect: () => void save(true) },
          iconNode(icons.SaveIcon, { 'data-icon': 'inline-start' }),
          '保存退出',
        ),
        h(
          DropdownMenuItem,
          { disabled: saving, onSelect: () => void save() },
          iconNode(icons.SaveIcon, { 'data-icon': 'inline-start' }),
          h('span', { className: 'flex-1' }, '保存'),
          h(Kbd, null, 'Ctrl S'),
        ),
        h(DropdownMenuSeparator, null),
        h(
          DropdownMenuItem,
          { onSelect: () => requestCanvasProjectArchive() },
          iconNode(icons.ImportIcon, { 'data-icon': 'inline-start' }),
          /**
           * v1.42：原来这一项是「导入项目 JSON」（直接弹 vendor 的隐藏 file input）。
           * 现在统一收到面板里 —— 导入/导出本来就该并排（导入完要知道导进来了什么，
           * 导出要知道存到哪），一个直接的 file input 把这些都吞掉了。
           * 面板也认旧版 `.json` 文档（host 侧的兼容读入），所以没丢能力。
           */
          '项目归档（导出 / 导入）',
        ),
        h(
          DropdownMenuItem,
          { onSelect: () => live.current.onBack?.() },
          iconNode(icons.BackIcon, { 'data-icon': 'inline-start' }),
          '退出项目',
        ),
      ),
    ),
    isEditingTitle
      ? h(Input, {
          ref: canvasTitleInputRef,
          type: 'text',
          value: editingTitleValue,
          onChange: (event: ReactTypes.ChangeEvent<HTMLInputElement>) =>
            setEditingTitleValue(event.target.value),
          onBlur: commitTitle,
          'aria-label': '项目名称',
          onKeyDown: titleKeyDown,
          className:
            'h-7 w-48 border-transparent bg-transparent px-1.5 text-[13px] font-semibold text-foreground shadow-none focus-visible:border-input',
        })
      : h(
          'button',
          {
            type: 'button',
            onClick: startRename,
            title: '点击重命名',
            className:
              // shrink-0：界面放大（zoom）后头部内容整体变宽，标题不能被挤成「U」（v1.81 真机回归）
              'max-w-[42vw] shrink-0 truncate rounded-sm px-1.5 py-1 text-[13px] font-semibold text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
          },
          canvasTitle,
        ),
    h(
      Button,
      {
        key: 'open-in-window',
        type: 'button',
        variant: 'ghost',
        size: 'xs',
        'aria-label': '在独立窗口打开当前画布',
        'data-fisherai-canvas-popout': 'true',
        title: isStandaloneCanvasWindow()
          ? '按住拖回 DSH 主窗口可嵌回普通画布模式；点击可再开一个浮窗'
          : '在新窗口打开；按住拖出主窗口可拆成浮窗，拖回主窗口可嵌回',
        disabled: popoutBusy,
        draggable: true,
        onDragStart: onPopoutDragStart,
        onDragEnd: onPopoutDragEnd,
        onClick: () => void openInWindow(),
        className:
          'h-8 shrink-0 cursor-grab gap-1 pl-1.5 pr-2 text-xs font-medium text-muted-foreground active:cursor-grabbing ' +
          'hover:text-foreground',
      },
      h(ExternalLinkIcon, { key: 'i', className: 'size-3.5' }),
      h('span', { key: 'label' }, popoutBusy ? '打开中…' : '独立窗口'),
    ),
    /**
     * ComfyUI 状态胶囊的**左侧**停靠槽位（v1.36）。
     *
     * 用户原话「把右上角的 comfui 待启动移动到左边」：胶囊以前停靠在右侧工具条，
     * 和保存状态挤在同一角；现在挪到项目名右边。槽位本身必须是头部左侧工具条的
     * **直接子元素** —— vendor 的 comfyLogPanel（3.8n 补丁）会 `slot.append(host)`。
     * 它是一个空 div，胶囊没挂上来时宽度为 0，不影响布局。
     */
    h('div', {
      key: 'comfyui-slot',
      'data-fisherai-comfyui-slot': 'true',
      className: 'shrink-0 items-center',
      /**
       * display 读变量而不是写死 flex：画布很窄时（< 680px）任务队列会写 `none`
       * 把胶囊收起来，否则左边这组会钻到右上角的面板底下（见 CanvasTaskQueue 的宽度测量）。
       */
      style: { display: 'var(--fisherai-comfy-slot-display, flex)' },
    }),
  );

  const right = h(
    'div',
    { className: 'pointer-events-auto flex items-center gap-2' },
    // 账号插槽仍是**右侧**工具条的直接子元素（结构契约，回归脚本钉着）；
    // v1.36 起 ComfyUI 胶囊优先停到左侧槽位，这里只在左侧槽位缺失时兜底。
    h('div', { 'data-fisherai-account-center-slot': 'true' }),
    status,
  );

  return h(
    'div',
    {
      className: HEADER_CLASS,
      style: {
        width: isChatOpen ? `calc(100% - ${chatPanelWidth}px)` : '100%',
        // 任务队列贴在右上角时把保存状态让出来（见 HEADER_RIGHT_INSET 的说明）。
        paddingRight: HEADER_RIGHT_INSET,
      },
    },
    left,
    right,
    error
      ? h(
          'div',
          {
            role: 'alert',
            className:
              'pointer-events-none absolute left-3 top-[52px] z-[210] rounded-md border border-destructive bg-popover px-3 py-1.5 text-xs text-destructive shadow-md',
          },
          error,
        )
      : null,
  );
}

/** 排查/调试用名字（React DevTools 与错误里显示它）。 */
CanvasHeader.displayName = 'CanvasHeaderShadcn';
