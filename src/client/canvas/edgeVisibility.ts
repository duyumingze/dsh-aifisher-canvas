/**
 * 连线显隐（v1.123）。
 *
 * 用户原话（2026-12-07）：**「做一个隐藏曲线链接的设置」**、**「只显示选中的节点相关的连线」**。
 *
 * 管的是什么：画布上节点之间的贝塞尔连线（vendor `stable/canvas/canvasEdges.tsx` 渲染的
 * `<g class="fisherai-canvas-edge">`）。分镜项目里一个镜头要接三四张锚图（场景 / 角色 / 道具），
 * 132 个节点拖出 166 条曲线，看成品时正好压在图上。所以给三种显示方式：
 *
 *   | 模式 | 效果 |
 *   |---|---|
 *   | `all`（默认） | 全部显示，与没做这个功能时一样 |
 *   | `selected` | 只画**跟选中节点相关**的那几条；没有选中 = 一条也不画 |
 *   | `none` | 全部不画，只剩节点卡片 |
 *
 * 做法：装配层只往 `.af-canvas-mount` 打 `data-canvas-edges="shown|selected|hidden"`，
 * 样式负责藏。**不碰数据、不碰 vendor 逻辑**：
 *   - 连线还在文档里：父子关系、端口行高、切刀几何（knife.ts 读 `d`）都照旧；
 *   - 只影响「画不画」：藏起来就点不到那条线（不能点选 / 双击断开）—— 这是藏起来的应有之义；
 *   - **正在拉的那条临时连线照常显示**（vendor 渲染在 `.fisherai-canvas-edge` 之外），
 *     否则藏起来之后拖端口会完全没有反馈；
 *   - 「只看选中」用的是一位**上游已经算好的**标记：`canvasEdges.tsx` 里
 *     `related = selected.has(parentId) || selected.has(childId)`，我们只把它落成
 *     `data-fisherai-edge-related` 属性（vendor 补丁 3.8aa）。节点侧的选中态上游本来就写
 *     `data-node-selected='true'`，所以整条过滤靠 `:has()` 就能表达，不需要 MutationObserver。
 *
 * 与 perfSettings / bootSplashSettings 同一套模块级 store：设置页、头部按钮在 React 树里，
 * 属性在 mount 的纯 DOM 层，两边靠订阅同步，谁先挂都不影响。
 *
 * 落盘：本机 localStorage `aifisher.edgesMode`（缺省 = `all`）。
 * v1.123 最早只做了「藏 / 不藏」两个状态（键 `aifisher.hideEdges`，`'1'` = 藏）；
 * 这里保留一次性迁移：没有 `edgesMode` 时读到旧的 `'1'` 就按 `none` 起，
 * 任何一次写入都会把旧键删掉（别让两个键各说各话）。
 */

/** localStorage 键名（文档与回归都引用它）。 */
export const EDGE_VISIBILITY_STORAGE_KEY = 'aifisher.edgesMode';
/** 旧键（v1.123 最初的「藏 / 不藏」两态版）；只读一次做迁移，写完就删。 */
export const EDGE_VISIBILITY_LEGACY_KEY = 'aifisher.hideEdges';

/** 容器上的属性名（样式选择器与回归都引用它）。 */
export const EDGE_VISIBILITY_ATTRIBUTE = 'data-canvas-edges';

/** 「隐藏连线」打的类名（vendor 那条 `<g>` 的类，见 canvasEdges.tsx）。 */
export const EDGE_GROUP_CLASS = 'fisherai-canvas-edge';

/** vendor 给每条连线打的「与选中节点相关」标记（见 vendor 补丁 3.8aa）。 */
export const EDGE_RELATED_ATTRIBUTE = 'data-fisherai-edge-related';

/** 节点侧的选中标记（上游 canvasNodeFrame.tsx 原样就有，`只看选中` 靠它判断）。 */
export const NODE_SELECTED_ATTRIBUTE = 'data-node-selected';

export type EdgeVisibilityMode = 'all' | 'selected' | 'none';

/** 三种模式（点一下轮换 / 设置页按顺序排）。 */
export const EDGE_VISIBILITY_MODES: readonly EdgeVisibilityMode[] = ['all', 'selected', 'none'];

/** 给界面看的名字（头部菜单与设置页共用，避免两处文案走散）。 */
export const EDGE_VISIBILITY_LABELS: Record<EdgeVisibilityMode, string> = {
  all: '全部显示',
  selected: '只看选中',
  none: '全部隐藏',
};

/** 模式 → 容器属性值（'shown' 是历史值，保持向后面板/回归里读习惯）。 */
export function edgeVisibilityAttributeValue(mode: EdgeVisibilityMode): 'shown' | 'selected' | 'hidden' {
  if (mode === 'selected') return 'selected';
  if (mode === 'none') return 'hidden';
  return 'shown';
}

type Listener = () => void;

const listeners = new Set<Listener>();

/** 当前模式。默认 all：用户没主动藏，就别替他改画面。 */
let current: EdgeVisibilityMode = 'all';
/** 是否已经从 localStorage 读过（懒读：import 时 localStorage 可能还不存在）。 */
let loaded = false;
/** 存档是否可用（只在排查读数里留痕，不影响功能）。 */
let storageState: 'unused' | 'ok' | 'unavailable' = 'unused';

function storage(): Storage | null {
  try {
    const candidate = (globalThis as { localStorage?: Storage }).localStorage;
    return candidate ?? null;
  } catch {
    return null;
  }
}

/**
 * 存档 → 模式。
 * 只认三个字面值；`'shown'` / `'hidden'` 这种旧属性值、空值、乱填一律按 `all` ——
 * 默认就是全显示，坏值不该把用户的连线偷偷藏起来。
 */
function normalize(raw: string | null): EdgeVisibilityMode {
  return raw === 'selected' || raw === 'none' ? raw : 'all';
}

function load(): void {
  if (loaded) return;
  loaded = true;
  const store = storage();
  if (!store) {
    storageState = 'unavailable';
    return;
  }
  try {
    const raw = store.getItem(EDGE_VISIBILITY_STORAGE_KEY);
    if (raw === null) {
      // 迁移 v1.123 最初的两态键：'1' = 藏（那时没有「只看选中」）。
      const legacy = store.getItem(EDGE_VISIBILITY_LEGACY_KEY);
      current = legacy === '1' ? 'none' : 'all';
      if (legacy !== null) store.removeItem(EDGE_VISIBILITY_LEGACY_KEY);
    } else {
      current = normalize(raw);
    }
    storageState = 'ok';
  } catch {
    storageState = 'unavailable';
    current = 'all';
  }
}

function persist(): void {
  const store = storage();
  if (!store) {
    storageState = 'unavailable';
    return;
  }
  try {
    store.setItem(EDGE_VISIBILITY_STORAGE_KEY, current);
    // 旧键留着没用，而且会让「迁移」逻辑在下次刷新时又说一遍话。
    store.removeItem(EDGE_VISIBILITY_LEGACY_KEY);
    storageState = 'ok';
  } catch {
    storageState = 'unavailable';
  }
}

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      // 单个订阅者出错不能拦住其它入口（设置页 + 头部按钮 + 画布装配各自订阅）
      console.error('[aifisher-canvas] 连线显隐订阅者出错', error);
    }
  }
}

/** 当前模式（首次调用时从 localStorage 读一次）。 */
export function edgesMode(): EdgeVisibilityMode {
  load();
  return current;
}

/** 设成某个模式。值没变就什么都不做（不写盘、不通知）。 */
export function setEdgesMode(mode: EdgeVisibilityMode): void {
  load();
  if (current === mode) return;
  current = mode;
  persist();
  emit();
}

/** 按「全部显示 → 只看选中 → 全部隐藏 → 全部显示」轮换，返回改完之后的值。 */
export function cycleEdgesMode(): EdgeVisibilityMode {
  const now = EDGE_VISIBILITY_MODES.indexOf(edgesMode());
  const next = EDGE_VISIBILITY_MODES[(now + 1) % EDGE_VISIBILITY_MODES.length];
  setEdgesMode(next);
  return next;
}

/**
 * 是不是「被设成全藏」（只回答 `none` 这一档；`selected` 没选中时虽然也是一条不画，但那是
 * 过滤的结果、不是模式本身，别拿这个布尔去判断）。这个接口只是给「藏没藏」这种二选一的
 * 老口径用（回归 / 兼容）。
 */
export function edgesHidden(): boolean {
  return edgesMode() === 'none';
}

/** 老接口：`true` = 全部隐藏，`false` = 全部显示（并迁到新键）。 */
export function setEdgesHidden(hidden: boolean): void {
  setEdgesMode(hidden ? 'none' : 'all');
}

/** 老接口：在「全藏 / 全显示」之间翻转（头部按钮早期版本用），返回改完之后的值。 */
export function toggleEdgesHidden(): boolean {
  const next = !edgesHidden();
  setEdgesHidden(next);
  return next;
}

/**
 * 恢复默认（设置页「恢复默认」用）。
 *
 * 默认就是「全部显示」，所以删键而不是写 `'all'`：让存档回到用户从没动过的状态。
 * 旧键也一起删（迁移过一次之后它本来就不该再出现）。
 */
export function resetEdgesMode(): void {
  load();
  const had = current !== 'all';
  current = 'all';
  const store = storage();
  if (store) {
    try {
      store.removeItem(EDGE_VISIBILITY_STORAGE_KEY);
      store.removeItem(EDGE_VISIBILITY_LEGACY_KEY);
      storageState = 'ok';
    } catch {
      storageState = 'unavailable';
    }
  }
  if (had) emit();
}

/** 订阅开关变化；返回退订函数。 */
export function subscribeEdges(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 连线显隐的样式。与实现放在一起（手势降载 gesture.ts 同一条约定）：
 * 改观感只动这一处，样式注入在 styles.ts 里按顺序追加。
 *
 * 为什么用 `display: none` 而不是 `visibility: hidden`：
 *   `visibility` 仍然占布局 / 仍要参与命中测试（拖端口时会误选中藏起来的连线）；
 *   `display` 直接把它从渲染树里摘掉，既看不见也点不到，还省掉这批 SVG 的绘制开销。
 *
 * 「只看选中」为什么不再带 `:has([data-node-selected='true'])`（2026-12-11 修）：
 *   最初写成「只在真有选中时才过滤，没选中 = 照常全显示」，理由是「用户还没表达要看谁」。
 *   实际手感是**坏的**：选中一个节点看完依赖，随手点一下空白处取消选中，166 条曲线立刻
 *   全糊回画面上 —— 用户报的就是这个（「只显示选中这个在没有选节点会全部曲线都显示」）。
 *   「只看选中」的字面语义本来就是「没选中 = 没有相关的线 = 一条都不画」，
 *   而 vendor 补丁 3.8aa 在没选中时给每条线打的正是 `related='false'`，
 *   所以去掉 `:has` 这一层兜底即可：没选中时整批连线被同一条规则藏掉。
 *   要「照常全显示」是另一档（`all`），三档各管一件事，别互相兜底。
 *
 * 选择器都是具体类 / 属性，不用 `*`：属性一翻转不该触发整页重匹配。
 */
export function edgeVisibilityStyleText(): string {
  return `
/* ---- 连线显隐（v1.123）：三种模式 ---- */
.af-canvas-mount[${EDGE_VISIBILITY_ATTRIBUTE}='hidden'] .${EDGE_GROUP_CLASS} {
  display: none !important;
}
/* 只看选中：只留跟选中节点相关的那几条；没选中 → 每条线都是 related=false → 一条不画 */
.af-canvas-mount[${EDGE_VISIBILITY_ATTRIBUTE}='selected']
  .${EDGE_GROUP_CLASS}[${EDGE_RELATED_ATTRIBUTE}='false'] {
  display: none !important;
}
`;
}

/**
 * 把开关接到画布容器上（mount.tsx 里调）。
 *
 * 返回的释放函数要撤掉属性与订阅，否则「退出画布」后容器上还留着上一轮的属性。
 * 属性只在**状态真的变了**时写一次（与 gesture.ts 同一条教训：别在每帧写 DOM）。
 */
export function installEdgeVisibility(container: HTMLElement): () => void {
  const apply = () => {
    container.setAttribute(EDGE_VISIBILITY_ATTRIBUTE, edgeVisibilityAttributeValue(edgesMode()));
  };
  apply();
  const unsubscribe = subscribeEdges(apply);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    unsubscribe();
    container.removeAttribute(EDGE_VISIBILITY_ATTRIBUTE);
  };
}

/** 排查/回归读数（画布构建信息里带一段）。 */
export function edgeVisibilityReport(): {
  mode: EdgeVisibilityMode;
  hidden: boolean;
  storageKey: string;
  storage: 'unused' | 'ok' | 'unavailable';
  storageSupported: boolean;
  subscribers: number;
  attribute: string;
  /** 当前容器上的属性值（没挂容器 / 没挂属性时 null）。 */
  container: string | null;
  /** 当前画布上渲染了多少条连线（藏起来时它们还在文档里，只是不画）。 */
  renderedEdges: number;
  /** 其中「与选中节点相关」的有几条（上游 related 标记的统计）。 */
  relatedEdges: number;
  /** 当前选中了几个节点（上游 data-node-selected 的统计）。 */
  selectedNodes: number;
} {
  load();
  const container =
    typeof document === 'undefined'
      ? null
      : document.querySelector<HTMLElement>('.af-canvas-mount');
  return {
    mode: current,
    hidden: current === 'none',
    storageKey: EDGE_VISIBILITY_STORAGE_KEY,
    storage: storageState,
    storageSupported: !!storage(),
    subscribers: listeners.size,
    attribute: EDGE_VISIBILITY_ATTRIBUTE,
    container: container?.getAttribute(EDGE_VISIBILITY_ATTRIBUTE) ?? null,
    renderedEdges:
      typeof document === 'undefined'
        ? 0
        : document.querySelectorAll(`.${EDGE_GROUP_CLASS}`).length,
    relatedEdges:
      typeof document === 'undefined'
        ? 0
        : document.querySelectorAll(`.${EDGE_GROUP_CLASS}[${EDGE_RELATED_ATTRIBUTE}='true']`).length,
    selectedNodes:
      typeof document === 'undefined'
        ? 0
        : document.querySelectorAll(`[${NODE_SELECTED_ATTRIBUTE}='true']`).length,
  };
}

/**
 * 只给回归脚本用：把「已读过存档」的标记清掉，重新按 localStorage 现状装载。
 * 生产代码别调（会把当前会话里的开关状态覆盖成盘上的值）。
 */
export function reloadEdgesForTests(): void {
  loaded = false;
  current = 'all';
  load();
  emit();
}
