/**
 * 性能优化开关（v1.122）。
 *
 * 用户原话（2026-12-06）：**「之前不是做过一次性能优化吗，就在移动画布的时候会把一些
 * 动画停掉。还有左下角地图模糊投影啥的，这种性能优化做成一个开关。默认关闭」**。
 *
 * 管的是什么：v1.107 的手势降载（gesture.ts）—— 平移 / 缩放 / 拖节点 / 拉线的这几帧里
 * 给容器打 `data-canvas-gesture`，样式里把全屏 backdrop-blur、卡片大阴影、连线
 * feGaussianBlur、点阵提亮层、小地图的模糊投影一起关掉，停手 180ms 恢复。
 * 省的是每帧重算模糊 / 阴影的开销，代价是拖的时候画面会「变硬」一下。
 *
 * 默认**关**：开箱按原样渲染（动画、模糊、阴影都在），觉得卡才自己打开。
 * 与 bootSplashSettings 同一套模块级 store：设置页在 canvas-ui 的 React 树里，
 * 降载安装在 mount 的纯 DOM 层，两边靠订阅同步，谁先挂都不影响。
 *
 * 落盘：本机 localStorage `aifisher.perf`（`'1'` = 开，缺省或其它值 = 关）。
 */

/** localStorage 键名（文档与回归都引用它）。 */
export const PERF_STORAGE_KEY = 'aifisher.perf';

type Listener = () => void;

const listeners = new Set<Listener>();

/** 当前开关。默认关：用户没主动开，就别替他改观感。 */
let current = false;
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
 * 存档 → 布尔。
 * 只认 `'1'` 为开；`'0'`、空、`'true'`、乱填一律按「关」——默认就是关，坏值不该
 * 把画布偷偷切到降载模式。
 */
function normalize(raw: string | null): boolean {
  return raw === '1';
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
    current = normalize(store.getItem(PERF_STORAGE_KEY));
    storageState = 'ok';
  } catch {
    storageState = 'unavailable';
    current = false;
  }
}

function persist(): void {
  const store = storage();
  if (!store) {
    storageState = 'unavailable';
    return;
  }
  try {
    store.setItem(PERF_STORAGE_KEY, current ? '1' : '0');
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
      // 单个订阅者出错不能拦住其它入口（设置页 + 降载安装各自订阅）
      console.error('[aifisher-canvas] 性能优化开关订阅者出错', error);
    }
  }
}

/** 当前是否开启性能优化（首次调用时从 localStorage 读一次）。 */
export function perfEnabled(): boolean {
  load();
  return current;
}

/** 设成开 / 关。值没变就什么都不做（不写盘、不通知）。 */
export function setPerfEnabled(value: boolean): void {
  load();
  if (current === value) return;
  current = value;
  persist();
  emit();
}

/** 翻转开关，返回改完之后的值（设置页开关用）。 */
export function togglePerfEnabled(): boolean {
  const next = !perfEnabled();
  setPerfEnabled(next);
  return next;
}

/**
 * 恢复默认（设置页「恢复默认」用）。
 *
 * 默认就是「关」，所以删键而不是写 `'0'`：让存档回到用户从没动过的状态。
 */
export function resetPerfEnabled(): void {
  load();
  current = false;
  const store = storage();
  if (store) {
    try {
      store.removeItem(PERF_STORAGE_KEY);
      storageState = 'ok';
    } catch {
      storageState = 'unavailable';
    }
  }
  emit();
}

/** 订阅开关变化；返回退订函数。 */
export function subscribePerf(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 排查/回归读数（画布构建信息里带一段）。 */
export function perfSettingReport(): {
  enabled: boolean;
  storageKey: string;
  storage: 'unused' | 'ok' | 'unavailable';
  storageSupported: boolean;
  subscribers: number;
} {
  load();
  return {
    enabled: current,
    storageKey: PERF_STORAGE_KEY,
    storage: storageState,
    storageSupported: !!storage(),
    subscribers: listeners.size,
  };
}

/**
 * 只给回归脚本用：把「已读过存档」的标记清掉，重新按 localStorage 现状装载。
 * 生产代码别调（会把当前会话里的开关状态覆盖成盘上的值）。
 */
export function reloadPerfForTests(): void {
  loaded = false;
  current = false;
  load();
  emit();
}
