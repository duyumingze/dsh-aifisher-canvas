/**
 * 节点组连线（v1.124）。
 *
 * 用户原话（2026-12-11）：
 *   **「打完组后的节点组可以在右侧有一个端口可以拉出接到节点上。
 *   还可以通过特定的符号+组名字快速链接节点组」**
 *
 * ## 两条入口，一套落线
 *
 *   1. **组框右侧的端口**：从组框右边那枚蓝色小圆点拖出一根虚线，松手落在某个节点上 →
 *      把该组里**没有下游的末端节点**接到这个节点（按住 Shift 拖 = 整组都接）。
 *      大组里末端节点就是「这条流水线最后出来的那几张」；全是叶子的锚图组就等于整组接上。
 *   2. **`#` 快速链接**：画布上只选中一个节点时按 `#`，弹出组名搜索，输入组名回车 →
 *      同一个落点规则，不用拖。
 *
 * 两条路都走 `applyGroupLink()`，结果也只由 `outcomeMessage()` 说一句话。
 *
 * ## 分工（改它之前先读这段）
 *
 *   - **端口本身**：vendor 只渲染组框（`[data-selection-bounding-box][data-fisherai-group-id]`），
 *     端口是这里往 `#canvas-viewport-content` 里挂的一层小按钮，位置跟着组框的
 *     inline left/top/width/height 走。**没放进组框 JSX 里**：实测那样会被「选中节点的
 *     Composer」（节点卡内部 z:100、卡本体 z:30）盖住，指针点不到；挂在 content 这一层
 *     （z-index 50）就在所有节点卡与 Composer 之上。
 *   - **手势 / 预览线 / 浮层 / 文案** 全在这里：纯 DOM，不碰 vendor 的 React 状态；
 *   - **真的建连线**只有 vendor 做得到（它握着 `setNodes` 与连接模式判定）。
 *     所以这里有且只有两件事问 vendor：`__FISHERAI_CANVAS_GROUP_LINK__.snapshot()`
 *     （组 / 节点 / 选中结构）与 `.link(targetNodeId, parentIds)`（见 vendor 补丁 3.8ab）。
 *     这与切刀（knife.ts → `__FISHERAI_CANVAS_KNIFE__.cut`）、叠图是同一条分工线。
 *
 * ## 为什么「只接末端节点」
 *
 *   用户 2026-12-11 在「末端 / 全部 / 最后选中」三选里选了**末端**：一个节点组通常是一条流水线
 *   （例如「裁切 → 扩图」），整组接过去会把中间态也当成参考图；只接没有下游的那些，
 *   等于接「这条流水线最后出来的东西」。锚图组（每张图都是叶子）行为与「全部」完全一样。
 *
 * ## 已知边界
 *
 *   - 端口只在**组框渲染出来时**存在：整组被选中时 vendor 画的是多选框（那里本来就有
 *     批量输出端口），此时从多选框右边的「+」拖出去是同一套语义（全部选中节点）。
 *   - 落点判定用 `elementFromPoint` 找 `[data-node-id]`：真浏览器里所见即所得；
 *     jsdom 里没有布局，端口手势跑不起来（回归改用 `applyGroupLink` + `#` 那条路）。
 *   - 拖线期间不接管平移/缩放（按住中键之类），松手时按当前指针位置重新找目标。
 */

/** 组框端口按钮上的属性（本模块自己画，vendor 只提供组 id 与组名）。 */
export const GROUP_OUTPUT_ATTRIBUTE = 'data-fisherai-group-output';
/** 端口层属性（挂 `#canvas-viewport-content` 里、压过所有节点卡与 Composer）。 */
export const GROUP_PORT_LAYER_ATTRIBUTE = 'data-fisherai-group-ports';
/** `#` 快速链接里那个符号（浮层输入框会把它当装饰，不要求用户再打一遍）。 */
export const GROUP_LINK_TRIGGER = '#';
/** 浮层 / 预览线 / toast 的根节点属性（样式与回归都引用）。 */
export const GROUP_LINK_POPOVER_ATTRIBUTE = 'data-fisherai-group-link-popover';
export const GROUP_LINK_LINE_ATTRIBUTE = 'data-fisherai-group-link-line';
export const GROUP_LINK_TOAST_ATTRIBUTE = 'data-fisherai-group-link-toast';
const STYLE_ATTRIBUTE = 'data-fisherai-group-link-style';

/** vendor 桥给过来的节点结构（只读快照）。 */
export interface GroupLinkNode {
  id: string;
  /** 空串 = 不在任何组里。 */
  groupId: string;
  /** 上游节点 id（连线）。 */
  parentIds: string[];
  title: string;
  type: string;
  /** 图片 / 视频节点的连接模式（接到组之后会被切成 image-to-image / first-frame）。 */
  imageMode?: string;
  videoMode?: string;
}

export interface GroupLinkGroup {
  id: string;
  label: string;
  nodeIds: string[];
}

export interface GroupLinkSnapshot {
  groups: GroupLinkGroup[];
  nodes: GroupLinkNode[];
  selected: string[];
}

/** vendor 侧 `__FISHERAI_CANVAS_GROUP_LINK__` 的形状。 */
export interface GroupLinkBridge {
  snapshot(): GroupLinkSnapshot;
  link(
    targetNodeId: string,
    parentIds: readonly string[],
  ): { connected: number; refused: number };
  /**
   * 空画布上松手：弹 vendor 自己的「新建节点」菜单（和节点端口拖出去一样），
   * 选类型后按这串父节点批量连线。老构建没有这个方法 → 调用方退化成一句提示。
   */
  openAddNext?(parentIds: readonly string[], x: number, y: number): boolean;
}

export type GroupLinkReason =
  | 'no-bridge'
  | 'no-group'
  | 'no-members'
  | 'no-target'
  | 'same-group'
  | 'already'
  | 'incompatible';

export interface GroupLinkOutcome {
  ok: boolean;
  reason?: GroupLinkReason;
  connected: number;
  refused: number;
  groupLabel: string;
  /** 这次打算接过去的父节点数（末端节点数；Shift 拖 = 组内全部）。 */
  parentCount: number;
  targetTitle: string;
}

/** 排查 / 回归读数（`canvasApp.groupLinkReport()`）。 */
export interface GroupLinkReport {
  installed: boolean;
  bridge: boolean;
  canvas: boolean;
  /** 当前项目里的组数（桥不可用时 0）。 */
  groups: number;
  /** 端口按钮数（组件渲染出来才数得到）。 */
  ports: number;
  popoverOpen: boolean;
  dragging: boolean;
  opens: number;
  links: number;
  lastOutcome: GroupLinkOutcome | null;
}

const stats = {
  opens: 0,
  links: 0,
  lastOutcome: null as GroupLinkOutcome | null,
};

let installed = false;

// ---------------------------------------------------------------- 纯逻辑

function asBridge(): GroupLinkBridge | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as unknown as { __FISHERAI_CANVAS_GROUP_LINK__?: GroupLinkBridge })
    .__FISHERAI_CANVAS_GROUP_LINK__;
  return candidate && typeof candidate.snapshot === 'function' && typeof candidate.link === 'function'
    ? candidate
    : null;
}

/** 读一次桥快照；桥还没挂（老构建 / 画布没渲染）时返回 null。 */
export function readGroupLinkSnapshot(): GroupLinkSnapshot | null {
  const bridge = asBridge();
  if (!bridge) return null;
  try {
    const snapshot = bridge.snapshot();
    if (!snapshot || !Array.isArray(snapshot.groups) || !Array.isArray(snapshot.nodes)) return null;
    return snapshot;
  } catch {
    return null;
  }
}

/**
 * 组里的「末端节点」= 没有下游的成员。
 *
 * 判据只看**组内**的连线：`parentIds` 里出现过的成员就有下游。组外的下游不算 ——
 * 一个组接给外部节点之后，它依然应该能当输出口继续用。
 */
export function groupTerminalIds(
  memberIds: readonly string[],
  nodes: readonly Pick<GroupLinkNode, 'id' | 'parentIds'>[],
): string[] {
  const members = new Set(memberIds.filter((id) => typeof id === 'string' && id));
  if (members.size === 0) return [];
  const withChild = new Set<string>();
  for (const node of nodes) {
    if (!members.has(node.id)) continue;
    for (const parentId of node.parentIds || []) {
      if (members.has(parentId)) withChild.add(parentId);
    }
  }
  return [...members].filter((id) => !withChild.has(id));
}

/** 这次要接过去的父节点：默认末端；`all` = 组内全部成员。 */
export function groupLinkParents(
  group: GroupLinkGroup,
  nodes: readonly GroupLinkNode[],
  all = false,
): string[] {
  if (all) return [...new Set(group.nodeIds)];
  return groupTerminalIds(group.nodeIds, nodes);
}

/**
 * 组名匹配：`#` 之后输入的内容怎么找到那个组。
 * 空查询 = 全部；精确 > 前缀 > 包含；同分按组名排（中文按拼音环境排序）。
 */
export function matchGroups(
  groups: readonly GroupLinkGroup[],
  rawQuery: string,
): GroupLinkGroup[] {
  const query = String(rawQuery || '')
    .trim()
    .replace(/^[#＃]\s*/, '')
    .toLowerCase();
  const scored: { group: GroupLinkGroup; score: number }[] = [];
  for (const group of groups) {
    const label = String(group.label || '').trim().toLowerCase();
    if (!query) scored.push({ group, score: 0 });
    else if (label === query) scored.push({ group, score: 0 });
    else if (label.startsWith(query)) scored.push({ group, score: 1 });
    else if (label.includes(query)) scored.push({ group, score: 2 });
  }
  scored.sort((left, right) => {
    if (left.score !== right.score) return left.score - right.score;
    return left.group.label.localeCompare(right.group.label, 'zh-Hans-CN');
  });
  return scored.map((entry) => entry.group);
}

function nodeTitle(nodes: readonly GroupLinkNode[], nodeId: string): string {
  return nodes.find((node) => node.id === nodeId)?.title || '选中的节点';
}

function groupLabelOf(snapshot: GroupLinkSnapshot, groupId: string): string {
  return snapshot.groups.find((group) => group.id === groupId)?.label || '节点组';
}

/**
 * 真正落线：把「组里末端节点」接到 `targetNodeId`。
 *
 * 只调桥，不自己改数据 —— 连接模式（image-to-image / 首帧 / ComfyUI 槽位）由 vendor 的
 * `connectMany` 判定，与拖线完全同一条路径。
 */
export function applyGroupLink(options: {
  groupId: string;
  targetNodeId: string;
  /** true = 整组都接（Shift 拖）；默认只接末端。 */
  all?: boolean;
}): GroupLinkOutcome {
  const empty: GroupLinkOutcome = {
    ok: false,
    connected: 0,
    refused: 0,
    groupLabel: '节点组',
    parentCount: 0,
    targetTitle: '选中的节点',
  };
  const bridge = asBridge();
  const snapshot = readGroupLinkSnapshot();
  if (!bridge || !snapshot) return { ...empty, reason: 'no-bridge' };
  const group = snapshot.groups.find((candidate) => candidate.id === options.groupId);
  if (!group) return { ...empty, reason: 'no-group' };
  const label = group.label || '节点组';
  const members = group.nodeIds.filter((id) => snapshot.nodes.some((node) => node.id === id));
  if (members.length === 0) return { ...empty, groupLabel: label, reason: 'no-members' };
  const target = snapshot.nodes.find((node) => node.id === options.targetNodeId);
  if (!target) return { ...empty, groupLabel: label, reason: 'no-target' };
  const targetTitle = target.title || '选中的节点';
  if (members.includes(target.id)) {
    return {
      ...empty,
      groupLabel: label,
      targetTitle,
      reason: 'same-group',
    };
  }
  const parents = groupLinkParents({ ...group, nodeIds: members }, snapshot.nodes, Boolean(options.all));
  if (parents.length === 0) return { ...empty, groupLabel: label, targetTitle, reason: 'no-members' };
  // 已经接上了：再按一次 # 不该报「类型不兼容」。
  if (parents.every((parentId) => target.parentIds.includes(parentId))) {
    return {
      ok: true,
      reason: 'already',
      connected: 0,
      refused: 0,
      groupLabel: label,
      parentCount: parents.length,
      targetTitle,
    };
  }

  let result: { connected: number; refused: number };
  try {
    result = bridge.link(target.id, parents);
  } catch {
    return { ...empty, groupLabel: label, targetTitle, reason: 'no-bridge', parentCount: parents.length };
  }
  const connected = Math.max(0, Number(result?.connected) || 0);
  const refused = Math.max(0, Number(result?.refused) || 0);
  const outcome: GroupLinkOutcome = {
    ok: connected > 0,
    reason: connected > 0 ? undefined : 'incompatible',
    connected,
    refused,
    groupLabel: label,
    parentCount: parents.length,
    targetTitle,
  };
  stats.links += 1;
  stats.lastOutcome = outcome;
  return outcome;
}

/** 结果 → 一句话（toast 文案；回归也直接断言这句）。 */
export function outcomeMessage(outcome: GroupLinkOutcome): string {
  switch (outcome.reason) {
    case 'no-bridge':
      return '连线桥还没就绪：刷新一下画布再试';
    case 'no-group':
      return '这个节点组已经不存在了（可能刚被解组）';
    case 'no-members':
      return `「${outcome.groupLabel}」里没有可接的节点`;
    case 'no-target':
      return '先把节点选好，再从这个组拉线';
    case 'same-group':
      return `目标节点就在「${outcome.groupLabel}」里：组不能接到自己的成员上`;
    case 'already':
      return `「${outcome.groupLabel}」的 ${outcome.parentCount} 个节点已经接在「${outcome.targetTitle}」上了`;
    case 'incompatible':
      return `接不上：「${outcome.groupLabel}」这 ${outcome.parentCount} 个节点和目标节点的类型不兼容`;
    default:
      break;
  }
  const refused = outcome.refused > 0 ? `（${outcome.refused} 个类型不兼容，已跳过）` : '';
  return `已把「${outcome.groupLabel}」的 ${outcome.connected} 个节点接到「${outcome.targetTitle}」${refused}`;
}

// ---------------------------------------------------------------- DOM（样式 / toast / 浮层 / 预览线）

function styleElement(): HTMLStyleElement | null {
  if (typeof document === 'undefined') return null;
  let style = document.getElementById(STYLE_ATTRIBUTE) as HTMLStyleElement | null;
  if (style) return style;
  style = document.createElement('style');
  style.id = STYLE_ATTRIBUTE;
  style.setAttribute(STYLE_ATTRIBUTE, 'true');
  // 画布是深色玻璃：浮层沿用同一套色值，但**不依赖** `.af-canvas-mount` 上的 CSS 变量
  // （浮层挂在 body 下，变量作用域到不了）。
  style.textContent = `
[${GROUP_LINK_POPOVER_ATTRIBUTE}] {
  position: fixed;
  z-index: 2147482400;
  width: 268px;
  padding: 8px;
  border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(20, 25, 32, 0.96);
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.05);
  color: #e8eef7;
  font: 12px/1.5 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
  backdrop-filter: blur(14px);
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-head {
  display: flex; align-items: center; gap: 6px;
  padding: 2px 4px 6px;
  color: #a7b3c3; font-size: 11px;
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-mark {
  color: #5eead4; font-weight: 800; font-size: 13px;
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-input {
  width: 100%; box-sizing: border-box;
  height: 30px; padding: 0 9px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.05);
  color: #f1f5fb; font-size: 12.5px;
  outline: none;
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-input:focus {
  border-color: rgba(94, 234, 212, 0.55);
  box-shadow: 0 0 0 3px rgba(94, 234, 212, 0.1);
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-list {
  margin: 6px 0 0; max-height: 214px; overflow: auto;
  display: flex; flex-direction: column; gap: 2px;
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-item {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 8px; border-radius: 8px;
  border: 1px solid transparent; background: transparent;
  color: #d5deea; text-align: left; cursor: pointer;
  font: inherit;
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-item:hover { background: rgba(255, 255, 255, 0.06); }
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-item[data-active="true"] {
  border-color: rgba(94, 234, 212, 0.35);
  background: rgba(94, 234, 212, 0.08);
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-name {
  flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-count { color: #8ff5e4; font-size: 11px; }
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-empty {
  padding: 10px 8px; color: #93a0b4; font-size: 11.5px; line-height: 1.6;
}
[${GROUP_LINK_POPOVER_ATTRIBUTE}] .af-gl-hint {
  padding: 6px 4px 0; color: #8792a4; font-size: 10.5px;
}
[${GROUP_LINK_LINE_ATTRIBUTE}] {
  position: fixed; inset: 0;
  pointer-events: none;
  z-index: 2147482000;
}
/* 组输出端口：形状/配色与节点自带的输出端口一致（青色圆点 + 深色描边 + 柔光） */
[${GROUP_OUTPUT_ATTRIBUTE}] {
  transition: background-color 120ms ease-out, box-shadow 120ms ease-out;
}
[${GROUP_OUTPUT_ATTRIBUTE}]:hover {
  background-color: #a7fff1;
  box-shadow: 0 0 0 2px #0b0d11, 0 0 16px rgba(94, 234, 212, .8);
}
[${GROUP_LINK_TOAST_ATTRIBUTE}] {
  position: fixed; left: 50%; bottom: 88px; transform: translateX(-50%);
  z-index: 2147482500;
  max-width: 72vw;
  padding: 8px 14px; border-radius: 10px;
  border: 1px solid rgba(94, 234, 212, 0.28);
  background: rgba(16, 21, 28, 0.96);
  color: #e8f7f3; font-size: 12px; line-height: 1.5;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.5);
  pointer-events: none;
}
[${GROUP_LINK_TOAST_ATTRIBUTE}][data-tone="error"] {
  border-color: rgba(255, 120, 120, 0.4); color: #ffd9d9;
}
`;
  document.head.appendChild(style);
  return style;
}

let toastTimer = 0;

/** 底部提示条（与 textDrop 的写法同一套：同一时刻只留一条）。 */
export function groupLinkToast(message: string, tone: 'ok' | 'error' = 'ok'): void {
  if (typeof document === 'undefined' || !document.body) return;
  styleElement();
  document.querySelectorAll(`[${GROUP_LINK_TOAST_ATTRIBUTE}]`).forEach((node) => node.remove());
  const element = document.createElement('div');
  element.setAttribute(GROUP_LINK_TOAST_ATTRIBUTE, 'true');
  element.setAttribute('data-tone', tone);
  element.textContent = message;
  document.body.appendChild(element);
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => element.remove(), 2600);
}

// ---- 组名搜索浮层

interface PickerState {
  targetNodeId: string;
  snapshot: GroupLinkSnapshot;
  groups: GroupLinkGroup[];
  matches: GroupLinkGroup[];
  active: number;
  root: HTMLDivElement | null;
  input: HTMLInputElement | null;
  list: HTMLDivElement | null;
  /**
   * 行内模式：`#` 是在提示词编辑器里打的，查询词就是编辑器里 `#` 后面那段文字。
   * 选中之后要把这段 `#查询词` 从编辑器里删掉（用户 2026-12-11：「选择按下回车后自动删除#内容」）。
   */
  inline: { editor: HTMLElement } | null;
  /** 行内模式下当前 token 的位置（同一个文本节点里的字符偏移）。 */
  token: { node: Text; start: number; end: number } | null;
}

/** 提示词编辑器（TipTap / ProseMirror）的容器选择器。 */
const PROMPT_EDITOR_SELECTOR = '.prompt-editor-container, .tiptap-editor, [data-fisherai-prompt-expand-editor-slot]';

let picker: PickerState | null = null;
let dragging: {
  groupId: string;
  label: string;
  all: boolean;
  startX: number;
  startY: number;
  overlay: HTMLDivElement | null;
  halo: SVGPathElement | null;
  path: SVGPathElement | null;
  targetNodeId: string | null;
} | null = null;
/** 指针靠近组框 / 端口时的吸附偏移（屏幕像素，键 = 组 id）。 */
const portSnap = new Map<string, { x: number; y: number }>();
/** 最近一次指针位置（端口层重排时用来恢复可见性）。 */
const portPointer = { x: -1e6, y: -1e6 };
/** 「靠近」的判定：离组框外扩 26px 内，或离端口圆心 44px 内。 */
const PORT_SHOW_PADDING = 26;
const PORT_SNAP_RADIUS = 44;
const PORT_SNAP_LIMIT = 14;

const SVG_NS = 'http://www.w3.org/2000/svg';

function selectedNodeIds(): string[] {
  if (typeof document === 'undefined') return [];
  const scope = document.querySelector('.af-canvas-mount');
  if (!scope) return [];
  return [...scope.querySelectorAll('#canvas-viewport-content [data-node-selected="true"]')]
    .map((element) => element.getAttribute('data-node-id') || '')
    .filter(Boolean);
}

function nodeElement(nodeId: string): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(nodeId)
      : nodeId.replace(/["\\]/g, '\\$&');
  return document.querySelector<HTMLElement>(`#canvas-viewport-content [data-node-id="${escaped}"]`);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const element = target as HTMLElement;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (element.closest('[contenteditable="true"]')) return true;
  if (element.closest('[role="dialog"], [data-fisherai-compositor]')) return true;
  return false;
}

function closePicker(): void {
  picker?.root?.remove();
  picker = null;
}

function renderPickerList(): void {
  if (!picker || !picker.list) return;
  const { matches } = picker;
  picker.list.textContent = '';
  if (matches.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'af-gl-empty';
    empty.textContent = picker.snapshot.groups.length
      ? '没有匹配的节点组。'
      : '这个项目还没有打过组：选中两个以上节点 → 「打组」，再回来按 # 。';
    picker.list.appendChild(empty);
    return;
  }
  matches.forEach((group, index) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'af-gl-item';
    item.setAttribute('data-fisherai-group-link-item', group.id);
    if (index === picker?.active) item.setAttribute('data-active', 'true');
    const name = document.createElement('span');
    name.className = 'af-gl-name';
    name.textContent = group.label || '(未命名组)';
    const count = document.createElement('span');
    count.className = 'af-gl-count';
    const terminals = groupTerminalIds(group.nodeIds, picker?.snapshot.nodes ?? []);
    count.textContent = `${terminals.length} 末端`;
    item.append(name, count);
    item.addEventListener('pointerdown', (event) => event.preventDefault());
    item.addEventListener('click', () => {
      if (picker?.matches[index]) pick(picker.matches[index]);
    });
    picker?.list?.appendChild(item);
  });
}

function placePickerAt(
  root: HTMLElement,
  anchor: { left: number; top: number; right: number; width: number; height: number } | null,
): void {
  const width = 268;
  const height = root.offsetHeight || 214;
  const gap = 12;
  const viewportWidth = window.innerWidth || 1280;
  const viewportHeight = window.innerHeight || 800;
  // 光标矩形宽度可能是 0（折叠光标），高度仍然有效 —— 这也算「能用」。
  const usable = Boolean(anchor && (anchor.width > 1 || anchor.height > 1));
  let left = usable ? anchor!.right + gap : (viewportWidth - width) / 2;
  if (left + width > viewportWidth - 16) {
    left = usable ? anchor!.left - width - gap : viewportWidth - width - 16;
  }
  left = Math.max(16, Math.min(left, viewportWidth - width - 16));
  let top = usable ? anchor!.top + 6 : (viewportHeight - height) / 2;
  top = Math.max(16, Math.min(top, viewportHeight - height - 16));
  root.style.left = `${Math.round(left)}px`;
  root.style.top = `${Math.round(top)}px`;
}

/** target 是否落在画布里的提示词编辑器上（TipTap / ProseMirror 的 contenteditable）。 */
function promptEditorOf(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element) || typeof document === 'undefined') return null;
  if (!target.closest('.af-canvas-mount')) return null;
  const container = target.closest(PROMPT_EDITOR_SELECTOR);
  if (!container) return null;
  const editor = container.matches('[contenteditable="true"]')
    ? container
    : container.querySelector('[contenteditable="true"]');
  return editor instanceof HTMLElement ? editor : null;
}

/** 行内 token：光标前、空白之后的 `#查询词`（查询词里不含空白）。 */
function inlineTokenAtCaret(
  editor: HTMLElement,
): { node: Text; start: number; end: number; query: string } | null {
  const selection = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!range.collapsed) return null;
  if (!editor.contains(range.startContainer)) return null;
  const node = range.startContainer;
  if (node.nodeType !== Node.TEXT_NODE) return null;
  const textNode = node as Text;
  const text = textNode.data || '';
  const offset = Math.min(range.startOffset, text.length);
  const before = text.slice(0, offset);
  const match = /(^|[\s\u3000])(#[^\s#\u3000]{0,30})$/.exec(before);
  if (!match) return null;
  const token = match[2];
  return { node: textNode, start: offset - token.length, end: offset, query: token.slice(1) };
}

function targetNodeForEditor(editor: HTMLElement): string | null {
  const scoped = editor.closest('[data-node-id]') as HTMLElement | null;
  const scopedId = scoped?.getAttribute('data-node-id');
  if (scopedId) return scopedId;
  const selected = selectedNodeIds();
  return selected.length === 1 ? selected[0] : null;
}

/** 把 `#查询词` 从编辑器里删掉（走浏览器自身的编辑命令，ProseMirror 会跟着同步）。 */
function removeInlineToken(
  editor: HTMLElement,
  token: { node: Text; start: number; end: number },
): void {
  const node = token.node;
  if (!node.isConnected) return;
  const text = node.data || '';
  const start = Math.max(0, Math.min(token.start, text.length));
  const end = Math.max(start, Math.min(token.end, text.length));
  if (end <= start) return;
  const original = text.slice(start, end);
  const selection = typeof window !== 'undefined' ? window.getSelection() : null;
  const removeByRange = () => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    selection?.removeAllRanges();
    selection?.addRange(range);
    try {
      document.execCommand('delete');
    } catch {
      /* 老浏览器不支持就算了，下面还有一次 insertText 兜底 */
    }
  };
  removeByRange();
  // 有的环境 execCommand 静默失败：选中的还是那段就再走一次 insertText('')。
  if (node.isConnected && (node.data || '').slice(start, start + original.length) === original) {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, Math.min(start + original.length, (node.data || '').length));
    selection?.removeAllRanges();
    selection?.addRange(range);
    try {
      document.execCommand('insertText', false, '');
    } catch {
      /* 还是不行就只能留着：# 是用户自己打的，不能让编辑器状态坏掉 */
    }
  }
  try {
    selection?.collapseToEnd();
  } catch {
    /* 选区已经不在编辑器里 */
  }
  editor.focus({ preventScroll: true });
}

interface PickerOptions {
  /** 行内模式（提示词编辑器里打的 #）：查询词取自编辑器文本，选中后删除这段文本。 */
  inline?: { editor: HTMLElement };
  anchor?: { left: number; top: number; right: number; width: number; height: number } | null;
}

/** 造浮层（两种模式共用一套 DOM，行内模式藏起自己的输入框）。 */
function createPicker(
  targetNodeId: string,
  snapshot: GroupLinkSnapshot,
  options: PickerOptions,
): PickerState {
  const target = snapshot.nodes.find((node) => node.id === targetNodeId);
  styleElement();

  const root = document.createElement('div');
  root.setAttribute(GROUP_LINK_POPOVER_ATTRIBUTE, 'true');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', '链接节点组');

  const head = document.createElement('div');
  head.className = 'af-gl-head';
  const mark = document.createElement('span');
  mark.className = 'af-gl-mark';
  mark.textContent = GROUP_LINK_TRIGGER;
  const headText = document.createElement('span');
  headText.textContent = `链接节点组 → 接到「${target?.title || '选中的节点'}」`;
  head.append(mark, headText);

  const input = document.createElement('input');
  input.className = 'af-gl-input';
  input.setAttribute('data-fisherai-group-link-input', 'true');
  input.setAttribute('placeholder', '输入组名，回车接上');
  input.setAttribute('aria-label', '组名');

  const list = document.createElement('div');
  list.className = 'af-gl-list';

  const hint = document.createElement('div');
  hint.className = 'af-gl-hint';
  hint.textContent = options.inline
    ? '在提示词里接着打组名 · ↑↓ 选择 · Enter 接上并清掉 # · Esc 取消'
    : '↑↓ 选择 · Enter 接上末端节点 · Esc 取消';

  if (options.inline) {
    // 行内模式：输入焦点留在提示词编辑器里，这里不再抢焦点。
    input.style.display = 'none';
  }

  root.append(head, input, list, hint);
  document.body.appendChild(root);

  return {
    targetNodeId,
    snapshot,
    groups: snapshot.groups,
    matches: matchGroups(snapshot.groups, ''),
    active: 0,
    root,
    input,
    list,
    inline: options.inline ?? null,
    token: null,
  };
}

function attachFloatingInputHandlers(state: PickerState): void {
  const input = state.input;
  if (!input) return;
  input.addEventListener('input', () => {
    if (!picker || picker !== state) return;
    picker.matches = matchGroups(picker.snapshot.groups, input.value);
    picker.active = 0;
    renderPickerList();
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePicker();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!picker || picker.matches.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      picker.active = (picker.active + delta + picker.matches.length) % picker.matches.length;
      renderPickerList();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const group = picker?.matches[picker.active] ?? picker?.matches[0];
      if (group) pick(group);
      else groupLinkToast('没有匹配的节点组', 'error');
    }
  });
}

function openPicker(): void {
  if (picker) {
    picker.input?.focus();
    return;
  }
  const snapshot = readGroupLinkSnapshot();
  if (!snapshot) {
    groupLinkToast('连线桥还没就绪：刷新一下画布再试', 'error');
    return;
  }
  const selected = selectedNodeIds();
  if (selected.length === 0) {
    groupLinkToast('先选中一个节点，再按 # 链接节点组', 'error');
    return;
  }
  if (selected.length > 1) {
    groupLinkToast('一次只接一个节点：先只选中目标节点，再按 #', 'error');
    return;
  }
  if (snapshot.groups.length === 0) {
    groupLinkToast('这个项目还没有打过组：选中两个以上节点 → 「打组」', 'error');
    return;
  }
  const targetNodeId = selected[0];
  const state = createPicker(targetNodeId, snapshot, {
    anchor: nodeElement(targetNodeId)?.getBoundingClientRect() ?? null,
  });
  picker = state;
  renderPickerList();
  placePickerAt(state.root!, nodeElement(targetNodeId)?.getBoundingClientRect() ?? null);
  stats.opens += 1;
  state.input?.focus();
  attachFloatingInputHandlers(state);
}

/** 提示词编辑器里打了 `#`：开行内浮层（查询词随后面的输入实时过滤）。 */
function openInlinePicker(editor: HTMLElement): void {
  const snapshot = readGroupLinkSnapshot();
  if (!snapshot) {
    groupLinkToast('连线桥还没就绪：刷新一下画布再试', 'error');
    return;
  }
  if (snapshot.groups.length === 0) {
    groupLinkToast('这个项目还没有打过组：选中两个以上节点 → 「打组」', 'error');
    return;
  }
  const targetNodeId = targetNodeForEditor(editor);
  if (!targetNodeId) {
    groupLinkToast('先选中要接的节点，再在它的提示词里打 #', 'error');
    return;
  }
  if (picker?.inline?.editor === editor) {
    updateInlinePicker();
    return;
  }
  closePicker();
  picker = createPicker(targetNodeId, snapshot, { inline: { editor } });
  stats.opens += 1;
  updateInlinePicker();
}

/** 编辑器里文本变了 / 光标挪了：重新读 `#查询词`，没 token 了就收起浮层。 */
function updateInlinePicker(): void {
  if (!picker?.inline) return;
  const token = inlineTokenAtCaret(picker.inline.editor);
  if (!token) {
    closePicker();
    return;
  }
  picker.token = { node: token.node, start: token.start, end: token.end };
  picker.matches = matchGroups(picker.snapshot.groups, token.query);
  if (picker.active >= picker.matches.length) picker.active = 0;
  renderPickerList();
  const selection = window.getSelection();
  const caret =
    selection && selection.rangeCount > 0 ? selection.getRangeAt(0).getBoundingClientRect() : null;
  // 光标矩形量不到（某些折叠光标）就退到编辑器的矩形，别把浮层甩到屏幕正中。
  const anchor =
    caret && (caret.width > 1 || caret.height > 1)
      ? caret
      : picker.inline.editor.getBoundingClientRect();
  if (picker.root) placePickerAt(picker.root, anchor);
}

function pick(group: GroupLinkGroup): void {
  if (!picker) return;
  const targetNodeId = picker.targetNodeId;
  const inline = picker.inline;
  const token = picker.token;
  // 先清掉提示词里的 `#查询词` 再落线：落线会触发 React 重渲染，编辑器 DOM 可能被换掉。
  if (inline && token) removeInlineToken(inline.editor, token);
  closePicker();
  const outcome = applyGroupLink({ groupId: group.id, targetNodeId });
  groupLinkToast(outcomeMessage(outcome), outcome.ok ? 'ok' : 'error');
}

// ---- 组框端口层（跟着组框走的按钮；必须压在节点卡与 Composer 之上）

interface PortEntry {
  box: HTMLElement;
  button: HTMLButtonElement;
}

const ports = new Map<string, PortEntry>();
let portLayer: HTMLDivElement | null = null;

function canvasContent(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const scope = document.querySelector('.af-canvas-mount');
  if (!scope) return null;
  const content = scope.querySelector('#canvas-viewport-content');
  return content instanceof HTMLElement ? content : null;
}

/** 当前缩放：优先读 vendor 写的 inline `scale(...)`，退到 computed matrix。 */
function viewportScale(content: HTMLElement): number {
  const inline = content.style.transform || '';
  const inlineScale = /scale\(\s*([0-9.]+)\s*\)/.exec(inline);
  if (inlineScale) {
    const value = Number(inlineScale[1]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  try {
    const computed = getComputedStyle(content).transform || '';
    const matrix = /matrix\(\s*([-0-9.]+)/.exec(computed);
    if (matrix) {
      const value = Number(matrix[1]);
      if (Number.isFinite(value) && value > 0) return value;
    }
  } catch {
    /* jsdom 里没有布局也能算到 1 */
  }
  return 1;
}

/** 组框的 world 几何直接读 vendor 写在 inline style 上的 left/top/width/height。 */
function boxGeometry(box: HTMLElement): { left: number; top: number; width: number; height: number } | null {
  const read = (value: string): number | null => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const left = read(box.style.left);
  const top = read(box.style.top);
  const width = read(box.style.width);
  const height = read(box.style.height);
  if (left === null || top === null || width === null || height === null) return null;
  return { left, top, width, height };
}

function groupLabelOfBox(box: HTMLElement): string {
  const title = box.querySelector('[data-fisherai-group-title]');
  if (!title) return '节点组';
  const editing = title.querySelector('input');
  if (editing instanceof HTMLInputElement && editing.value.trim()) return editing.value.trim();
  for (const child of [...title.children]) {
    // 组名那一格是「隐形量宽 span + 可见文本」两份：跳过 invisible 那份，否则会读成「组名组名」。
    if (String(child.className || '').includes('invisible')) continue;
    const text = String(child.textContent || '').trim();
    if (text) return text;
  }
  return String(title.textContent || '').trim() || '节点组';
}

function ensurePortLayer(content: HTMLElement): HTMLDivElement {
  if (portLayer && portLayer.isConnected && portLayer.parentElement === content) return portLayer;
  portLayer?.remove();
  const layer = document.createElement('div');
  layer.setAttribute(GROUP_PORT_LAYER_ATTRIBUTE, 'true');
  layer.style.position = 'absolute';
  layer.style.left = '0';
  layer.style.top = '0';
  // 这一层只是坐标系锚点：自己不吃指针，按钮各自吃掉自己的。
  layer.style.zIndex = '50';
  layer.style.pointerEvents = 'none';
  content.appendChild(layer);
  portLayer = layer;
  return layer;
}

function createPortButton(groupId: string, label: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute(GROUP_OUTPUT_ATTRIBUTE, groupId);
  button.setAttribute('data-fisherai-group-output-label', label);
  button.setAttribute('aria-label', '从节点组连线');
  button.title = '拖到节点上：把组里没有下游的末端节点接过去（按住 Shift 拖 = 整个组都接）';
  // 观感直接对齐节点自带的输出端口（skin.ts 里 `[data-fisherai-connector-side]` 那一套）：
  // 20px 命中外圈、4px 内边距把颜色裁成 12px 圆点、深色 2px 描边 + 青色柔光。
  Object.assign(button.style, {
    position: 'absolute',
    width: '20px',
    height: '20px',
    borderRadius: '999px',
    border: '0',
    padding: '4px',
    background: '#5eead4',
    backgroundClip: 'content-box',
    boxShadow: '0 0 0 2px #0b0d11, 0 0 12px rgba(94, 234, 212, .55)',
    cursor: 'crosshair',
    pointerEvents: 'none',
    boxSizing: 'border-box',
    // 与节点端口一致：不靠近时完全隐形；靠近了才浮出来并朝指针吸一点。
    opacity: '0',
    transition: 'opacity 120ms ease-out, background-color 120ms ease-out, box-shadow 120ms ease-out',
  });
  return button;
}

/** 把端口摆到组框右缘中点（world 坐标），叠加靠近时的吸附偏移。 */
function layoutPort(entry: PortEntry, groupId: string, scale: number): void {
  const geometry = boxGeometry(entry.box);
  if (!geometry) {
    entry.button.style.display = 'none';
    return;
  }
  entry.button.style.display = 'block';
  const snap = portSnap.get(groupId) ?? { x: 0, y: 0 };
  // 按钮 20px：left/top 是左上角，减 10 让圆心落在点上；吸附偏移是屏幕像素，除以缩放换回 world。
  entry.button.style.left = `${geometry.left + geometry.width - 10 + snap.x / scale}px`;
  entry.button.style.top = `${geometry.top + geometry.height / 2 - 10 + snap.y / scale}px`;
  entry.button.style.transformOrigin = 'center';
  // 屏幕尺寸恒定（和节点端口同一个 1/zoom 反向缩放）。
  entry.button.style.transform = `scale(${Math.max(1, 1 / scale)})`;
}

function setPortVisible(entry: PortEntry, visible: boolean): void {
  entry.button.style.opacity = visible ? '1' : '0';
  entry.button.style.pointerEvents = visible ? 'auto' : 'none';
}

/**
 * 指针靠近判定（整块组框外扩 26px 或端口 44px 内）→ 显示 + 朝指针吸附。
 * 真浏览器里只有组框有真实 rect；jsdom 里 rect 全 0，这里什么都不做（端口保持隐藏）。
 */
function updatePortProximity(x: number, y: number): void {
  if (ports.size === 0) return;
  const content = canvasContent();
  if (!content) return;
  const scale = viewportScale(content);
  const contentRect = content.getBoundingClientRect();
  for (const [groupId, entry] of ports) {
    const geometry = boxGeometry(entry.box);
    // 端口的「未吸附」中心（屏幕坐标）：content 是 transformOrigin 0 0 的
    // translate+scale 容器，所以 world*zoom + contentRect 左上角就是屏幕位置。
    // 用几何算而不是读按钮 rect：按钮吸附后会挪位置，拿它当基准会越吸越跑。
    let centerX: number;
    let centerY: number;
    if (geometry && contentRect.width > 1) {
      centerX = contentRect.left + (geometry.left + geometry.width) * scale;
      centerY = contentRect.top + (geometry.top + geometry.height / 2) * scale;
    } else {
      const rect = entry.button.getBoundingClientRect();
      if (rect.width < 1 && rect.height < 1) continue;
      centerX = rect.left + rect.width / 2;
      centerY = rect.top + rect.height / 2;
    }
    const distance = Math.hypot(x - centerX, y - centerY);
    const boxRect = entry.box.getBoundingClientRect();
    const nearBox =
      boxRect.width > 1 &&
      x >= boxRect.left - PORT_SHOW_PADDING &&
      x <= boxRect.right + PORT_SHOW_PADDING &&
      y >= boxRect.top - PORT_SHOW_PADDING &&
      y <= boxRect.bottom + PORT_SHOW_PADDING;
    const nearPort = distance <= PORT_SNAP_RADIUS;
    if (nearPort) {
      portSnap.set(groupId, {
        x: Math.max(-PORT_SNAP_LIMIT, Math.min(PORT_SNAP_LIMIT, x - centerX)),
        y: Math.max(-PORT_SNAP_LIMIT, Math.min(PORT_SNAP_LIMIT, y - centerY)),
      });
    } else {
      portSnap.delete(groupId);
    }
    setPortVisible(entry, nearBox || nearPort || dragging?.groupId === groupId);
    layoutPort(entry, groupId, scale);
  }
}

let proximityFrame = 0;

/** 指针移动 → 端口显隐 + 吸附（rAF 节流；只有一两个端口，开销可以忽略）。 */
function onWindowPointerMove(event: PointerEvent): void {
  portPointer.x = event.clientX;
  portPointer.y = event.clientY;
  // 指针已经贴到端口上了就立刻显示（否则「移过去马上按下」会被 rAF 差一帧吞掉）。
  for (const entry of ports.values()) {
    const rect = entry.button.getBoundingClientRect();
    if (rect.width < 1 && rect.height < 1) continue;
    const distance = Math.hypot(
      event.clientX - (rect.left + rect.width / 2),
      event.clientY - (rect.top + rect.height / 2),
    );
    if (distance <= PORT_SNAP_RADIUS) {
      updatePortProximity(event.clientX, event.clientY);
      return;
    }
  }
  if (proximityFrame) return;
  const run = () => {
    proximityFrame = 0;
    updatePortProximity(portPointer.x, portPointer.y);
  };
  proximityFrame =
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : window.setTimeout(run, 16);
}

function hideAllPorts(): void {
  portPointer.x = -1e6;
  portPointer.y = -1e6;
  portSnap.clear();
  for (const entry of ports.values()) setPortVisible(entry, false);
}

/** 组框出现 / 移动 / 消失时同步这一层按钮。由 MutationObserver + rAF 节流调用。 */
function syncGroupPorts(): void {
  const content = canvasContent();
  if (!content) {
    ports.forEach((entry) => entry.button.remove());
    ports.clear();
    portLayer?.remove();
    portLayer = null;
    return;
  }
  const layer = ensurePortLayer(content);
  const scale = viewportScale(content);
  const boxes = [...content.querySelectorAll<HTMLElement>('[data-selection-bounding-box][data-fisherai-group-id]')];
  const seen = new Set<string>();
  for (const box of boxes) {
    const groupId = box.getAttribute('data-fisherai-group-id') || '';
    if (!groupId) continue;
    seen.add(groupId);
    const label = groupLabelOfBox(box);
    let entry = ports.get(groupId);
    if (entry && entry.box !== box) {
      entry.button.remove();
      ports.delete(groupId);
      entry = undefined;
    }
    if (!entry) {
      const button = createPortButton(groupId, label);
      layer.appendChild(button);
      entry = { box, button };
      ports.set(groupId, entry);
    } else {
      entry.button.setAttribute('data-fisherai-group-output-label', label);
    }
    layoutPort(entry, groupId, scale);
  }
  for (const [groupId, entry] of [...ports]) {
    if (seen.has(groupId) && entry.box.isConnected) continue;
    entry.button.remove();
    ports.delete(groupId);
    portSnap.delete(groupId);
  }
  // 组框移动/缩放后，把可见性与吸附一并按最近一次指针位置刷新。
  if (portPointer.x > -1e5) {
    updatePortProximity(portPointer.x, portPointer.y);
    for (const [groupId, entry] of ports) layoutPort(entry, groupId, scale);
  }
}

/** 画布一渲染就把端口层挂上；不依赖 vendor 的 React 树顺序。 */
function startGroupPortPump(): () => void {
  let disposed = false;
  let observer: MutationObserver | null = null;
  let observed: HTMLElement | null = null;
  let frame = 0;
  const schedule = () => {
    if (disposed || frame) return;
    const run = () => {
      frame = 0;
      if (!disposed) syncGroupPorts();
      attachObserver();
    };
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : window.setTimeout(run, 16);
  };
  const attachObserver = () => {
    const content = canvasContent();
    if (!content || content === observed) return;
    observer?.disconnect();
    observed = content;
    observer = new MutationObserver(schedule);
    observer.observe(content, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'data-fisherai-group-id'],
    });
  };
  attachObserver();
  syncGroupPorts();
  // 画布是懒挂载的（切到画布视图才有 #canvas-viewport-content）：低频补挂一次即可。
  const timer = window.setInterval(() => {
    if (disposed) return;
    if (!canvasContent()) {
      if (ports.size) syncGroupPorts();
      return;
    }
    attachObserver();
    if (observed && ports.size === 0) syncGroupPorts();
  }, 800);
  return () => {
    disposed = true;
    window.clearInterval(timer);
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    observer?.disconnect();
    observer = null;
    observed = null;
    syncGroupPorts();
  };
}

// ---- 端口拖线（预览线 + 松手落点）

function ensureOverlay(): { overlay: HTMLDivElement; halo: SVGPathElement; path: SVGPathElement } | null {
  if (typeof document === 'undefined' || !document.body || !dragging) return null;
  if (dragging.overlay && dragging.path && dragging.halo)
    return { overlay: dragging.overlay, halo: dragging.halo, path: dragging.path };
  const overlay = document.createElement('div');
  overlay.setAttribute(GROUP_LINK_LINE_ATTRIBUTE, 'true');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.setAttribute('fill', 'none');
  // 与节点自带的连线预览同一个观感：青绿细线 + 一层同色低透明度光晕（canvasEdges 的 halo/线）。
  const halo = document.createElementNS(SVG_NS, 'path');
  halo.setAttribute('stroke', 'rgba(94, 234, 212, 0.22)');
  halo.setAttribute('stroke-width', '5');
  halo.setAttribute('stroke-linecap', 'round');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('stroke', '#4fd8c4');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-dasharray', '7 5');
  path.setAttribute('stroke-linecap', 'round');
  svg.append(halo, path);
  overlay.appendChild(svg);
  document.body.appendChild(overlay);
  dragging.overlay = overlay;
  dragging.halo = halo;
  dragging.path = path;
  return { overlay, halo, path };
}

function curve(startX: number, startY: number, endX: number, endY: number): string {
  const dx = Math.max(40, Math.abs(endX - startX) * 0.5);
  return `M ${startX} ${startY} C ${startX + dx} ${startY}, ${endX - dx} ${endY}, ${endX} ${endY}`;
}

function drawDragLine(endX: number, endY: number, tone: 'idle' | 'hit' = 'idle'): void {
  const current = dragging;
  if (!current) return;
  const parts = ensureOverlay();
  if (!parts) return;
  const d = curve(current.startX, current.startY, endX, endY);
  const hit = tone === 'hit';
  parts.halo.setAttribute('d', d);
  parts.path.setAttribute('d', d);
  parts.path.setAttribute('stroke', hit ? '#5eead4' : '#4fd8c4');
  parts.halo.setAttribute('stroke', hit ? 'rgba(94, 234, 212, 0.45)' : 'rgba(94, 234, 212, 0.22)');
}

function endDrag(): void {
  dragging?.overlay?.remove();
  dragging = null;
}

function targetUnderPointer(x: number, y: number): string | null {
  if (typeof document === 'undefined') return null;
  // `elementsFromPoint`（复数）而不是 `elementFromPoint`：别的节点的 Composer / 参数面板
  // 会伸出卡片外盖在目标卡片上，指针明明在目标卡上、命中的却是那层面板。
  // 这里逐层往下看，只认「卡片矩形真的包住指针」的那个节点 —— 用户看到的是卡片，就接卡片。
  const stack: Element[] = [];
  try {
    if (typeof document.elementsFromPoint === 'function') {
      stack.push(...document.elementsFromPoint(x, y));
    } else if (typeof document.elementFromPoint === 'function') {
      const single = document.elementFromPoint(x, y);
      if (single) stack.push(single);
    }
  } catch {
    return null;
  }
  for (const element of stack) {
    const frame = element.closest?.('[data-node-id]') as HTMLElement | null;
    if (!frame) continue;
    const nodeId = frame.getAttribute('data-node-id');
    if (!nodeId) continue;
    const rect = frame.getBoundingClientRect();
    // 量不到（jsdom）时退回「能拿到就算」；真浏览器里必须指针落在卡片矩形内。
    if (rect.width > 1 || rect.height > 1) {
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;
    }
    return nodeId;
  }
  return null;
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest(`[${GROUP_OUTPUT_ATTRIBUTE}]`) as HTMLElement | null;
  if (!button) return;
  const groupId = button.getAttribute(GROUP_OUTPUT_ATTRIBUTE) || '';
  if (!groupId) return;
  event.stopPropagation();
  event.preventDefault();
  if (picker) closePicker();
  const label = button.getAttribute('data-fisherai-group-output-label') || '节点组';
  dragging = {
    groupId,
    label,
    all: event.shiftKey,
    startX: event.clientX,
    startY: event.clientY,
    overlay: null,
    halo: null,
    path: null,
    targetNodeId: null,
  };
  drawDragLine(event.clientX, event.clientY);
  updatePortProximity(event.clientX, event.clientY);
  window.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerCancel, true);
}

function onPointerMove(event: PointerEvent): void {
  if (!dragging) return;
  const nodeId = targetUnderPointer(event.clientX, event.clientY);
  dragging.targetNodeId = nodeId;
  drawDragLine(event.clientX, event.clientY, nodeId ? 'hit' : 'idle');
}

/**
 * 松手在空画布上：弹 vendor 自己的「新建节点」菜单（与从节点端口拖出去一模一样），
 * 选完类型后 vendor 会把组里这批父节点批量连到新节点上。
 */
function openAddNextMenu(groupId: string, clientX: number, clientY: number, all: boolean): boolean {
  const bridge = asBridge();
  if (!bridge?.openAddNext) return false;
  const snapshot = readGroupLinkSnapshot();
  if (!snapshot) return false;
  const group = snapshot.groups.find((candidate) => candidate.id === groupId);
  if (!group) return false;
  const members = group.nodeIds.filter((id) => snapshot.nodes.some((node) => node.id === id));
  const parents = groupLinkParents({ ...group, nodeIds: members }, snapshot.nodes, all);
  if (parents.length === 0) return false;
  try {
    return bridge.openAddNext(parents, clientX, clientY) !== false;
  } catch {
    return false;
  }
}

function onPointerUp(event: PointerEvent): void {
  const current = dragging;
  if (!current) return;
  const targetNodeId = current.targetNodeId ?? targetUnderPointer(event.clientX, event.clientY);
  const groupId = current.groupId;
  const all = current.all;
  detachDragListeners();
  endDrag();
  updatePortProximity(event.clientX, event.clientY);
  if (!targetNodeId) {
    // 和节点端口一样：落在空白处就弹「新建节点」菜单，而不是干站着一句提示。
    if (openAddNextMenu(groupId, event.clientX, event.clientY, all)) return;
    groupLinkToast('没有落在节点上：拖到要接的节点卡片上再松手');
    return;
  }
  const outcome = applyGroupLink({ groupId, targetNodeId, all });
  groupLinkToast(outcomeMessage(outcome), outcome.ok ? 'ok' : 'error');
}

function onPointerCancel(): void {
  detachDragListeners();
  endDrag();
}

function detachDragListeners(): void {
  window.removeEventListener('pointermove', onPointerMove, true);
  window.removeEventListener('pointerup', onPointerUp, true);
  window.removeEventListener('pointercancel', onPointerCancel, true);
}

function onKeyDown(event: KeyboardEvent): void {
  // 拖线中按 Esc：这次手势作废（与节点端口的手感一致）。
  if (event.key === 'Escape' && dragging) {
    event.preventDefault();
    event.stopPropagation();
    detachDragListeners();
    endDrag();
    return;
  }
  // 行内浮层（提示词里打 #）打开时：上下键/回车/Esc 归浮层用，别让编辑器吃掉。
  if (picker?.inline) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePicker();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (picker.matches.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      picker.active = (picker.active + delta + picker.matches.length) % picker.matches.length;
      renderPickerList();
      return;
    }
    if (event.key === 'Enter') {
      const group = picker.matches[picker.active] ?? picker.matches[0];
      if (!group) {
        closePicker();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      pick(group);
      return;
    }
  }
  if (event.key !== GROUP_LINK_TRIGGER) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const editor = promptEditorOf(event.target);
  if (editor) {
    // 提示词编辑器里：**不拦 #**（照常插进正文，用户能看见自己在打什么），
    // 插完扫一次光标前的 `#查询词` 开行内浮层；后续输入由 input 事件继续过滤。
    window.setTimeout(() => {
      if (editor.isConnected) openInlinePicker(editor);
    }, 0);
    return;
  }
  if (event.isComposing || event.keyCode === 229) return;
  if (isEditableTarget(event.target)) return;
  if (!document.querySelector('.af-canvas-mount')) return;
  event.preventDefault();
  event.stopPropagation();
  openPicker();
}

/** 编辑器里文本/光标变化：行内浮层跟着更新（没 token 了自动收起）。 */
function onDocumentInput(event: Event): void {
  if (!picker?.inline) return;
  const target = event.target;
  if (!(target instanceof Node)) return;
  if (!picker.inline.editor.contains(target)) return;
  updateInlinePicker();
}

function onSelectionChange(): void {
  if (picker?.inline) updateInlinePicker();
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!picker) return;
  const target = event.target;
  if (target instanceof Element && target.closest(`[${GROUP_LINK_POPOVER_ATTRIBUTE}]`)) return;
  closePicker();
}

// ---------------------------------------------------------------- 安装 / 拆卸 / 读数

/**
 * 挂上组端口手势与 `#` 快速链接。纯 DOM，不依赖 React 挂载顺序（端口按钮是 vendor
 * 渲染出来的，这里只在 document 上做事件委托）。
 */
export function installCanvasGroupLink(): { dispose(): void } {
  if (installed) return { dispose: () => undefined };
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { dispose: () => undefined };
  }
  installed = true;
  styleElement();
  const stopPorts = startGroupPortPump();
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointerdown', onDocumentPointerDown, false);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('input', onDocumentInput, true);
  document.addEventListener('selectionchange', onSelectionChange);
  window.addEventListener('pointermove', onWindowPointerMove, { capture: true, passive: true });
  window.addEventListener('blur', hideAllPorts);
  document.documentElement?.addEventListener('pointerleave', hideAllPorts);
  window.addEventListener('blur', onPointerCancel);
  return {
    dispose() {
      installed = false;
      stopPorts();
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerdown', onDocumentPointerDown, false);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('input', onDocumentInput, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('pointermove', onWindowPointerMove, true);
      window.removeEventListener('blur', hideAllPorts);
      document.documentElement?.removeEventListener('pointerleave', hideAllPorts);
      window.removeEventListener('blur', onPointerCancel);
      detachDragListeners();
      endDrag();
      closePicker();
      document.querySelectorAll(`[${GROUP_LINK_TOAST_ATTRIBUTE}]`).forEach((node) => node.remove());
    },
  };
}

/** 排查 / 回归读数。 */
export function groupLinkReport(): GroupLinkReport {
  const snapshot = readGroupLinkSnapshot();
  return {
    installed,
    bridge: Boolean(asBridge()),
    canvas: typeof document !== 'undefined' && Boolean(document.querySelector('.af-canvas-mount')),
    groups: snapshot?.groups.length ?? 0,
    ports:
      typeof document === 'undefined'
        ? 0
        : document.querySelectorAll(`[${GROUP_OUTPUT_ATTRIBUTE}]`).length,
    popoverOpen: Boolean(picker),
    dragging: Boolean(dragging),
    opens: stats.opens,
    links: stats.links,
    lastOutcome: stats.lastOutcome,
  };
}
