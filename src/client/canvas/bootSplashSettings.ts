/**
 * 启动动画开关（模块级 store）。
 *
 * 用户 2026-11-26：「添加一个是否播放启动动画的设置按钮」。
 *
 * 为什么是模块级 store 而不是 React state：
 *   - 播放侧是纯 DOM（./bootSplash.ts，画布自己的 React 19 树之外）；
 *   - 设置页在另一棵 React 树里（canvas-ui 的 CanvasSettingsPage）；
 *   - 两边靠订阅通路同步，谁先挂都不影响。与 uiScale / CanvasEffectsStore 同一套路。
 *
 * 落点：**本机 localStorage**（`aifisher.bootSplash`，`'0'` = 不播、`'1'` = 播）。
 *   沿用 v1.91 起就写在文档里的旧键，用户（和 CHANGELOG）里那条「写 '0' 可整段关掉」
 *   仍然成立；键名不变也意味着老版本插件读同一个键，回滚不会被静默打开。
 *   缺省 = 播放；存档不可用（隐私模式 / 被禁）时退化为「本次页面内存生效」，功能照常。
 *
 * 「播过没有」不在这里：那是**本次页面加载**的播放状态，见 ./bootSplash.ts 的
 * `playedThisPageLoad`。设置只回答「以后还播不播」。
 */

/** localStorage 键名（回归与文档都引用它，别改字符串本身就改这里）。 */
export const BOOT_SPLASH_STORAGE_KEY = 'aifisher.bootSplash';

type Listener = () => void;

const listeners = new Set<Listener>();

/** 当前开关。默认开：这是用户已经习惯的开场，关掉才是主动选择。 */
let current = true;
/** 是否已经从 localStorage 读过（懒读：模块 import 时 localStorage 可能还不存在）。 */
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
 *
 * 只认文档里那个写法：`'0'` 关、`'1'` 开。其它任何脏值（`'false'`、JSON、空串…）
 * 一律按默认「开」处理 —— 不能因为用户手改坏一个键，就让动画永远消失。
 */
function normalize(raw: string | null): boolean {
  return raw !== '0';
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
    current = normalize(store.getItem(BOOT_SPLASH_STORAGE_KEY));
    storageState = 'ok';
  } catch {
    // 读不到就保持默认；下一次写入会重试。
    storageState = 'unavailable';
    current = true;
  }
}

function persist(): void {
  const store = storage();
  if (!store) {
    storageState = 'unavailable';
    return;
  }
  try {
    store.setItem(BOOT_SPLASH_STORAGE_KEY, current ? '1' : '0');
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
      // 单个订阅者出错不能拦住其它入口（设置页 + 播放侧各自订阅）
      console.error('[aifisher-canvas] 启动动画开关订阅者出错', error);
    }
  }
}

/** 当前是否播放启动动画（首次调用时从 localStorage 读一次）。 */
export function bootSplashEnabled(): boolean {
  load();
  return current;
}

/** 设成开 / 关。值没变就什么都不做（不写盘、不通知）。 */
export function setBootSplashEnabled(value: boolean): void {
  load();
  if (current === value) return;
  current = value;
  persist();
  emit();
}

/** 翻转开关，返回改完之后的值（设置页开关用）。 */
export function toggleBootSplashEnabled(): boolean {
  const next = !bootSplashEnabled();
  setBootSplashEnabled(next);
  return next;
}

/**
 * 恢复默认（设置页「恢复默认」用）。
 *
 * 默认就是「播」，所以直接删键而不是写 `'1'`：
 * 让存档回到「用户从没动过」的状态，与其它偏好被重置后的语义一致。
 */
export function resetBootSplashEnabled(): void {
  load();
  current = true;
  const store = storage();
  if (store) {
    try {
      store.removeItem(BOOT_SPLASH_STORAGE_KEY);
      storageState = 'ok';
    } catch {
      storageState = 'unavailable';
    }
  }
  emit();
}

/** 订阅开关变化；返回退订函数。 */
export function subscribeBootSplash(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 排查/回归读数（画布构建信息里带一段，设置页回归也读它）。 */
export function bootSplashSettingReport(): {
  enabled: boolean;
  storageKey: string;
  storage: 'unused' | 'ok' | 'unavailable';
  storageSupported: boolean;
  subscribers: number;
} {
  load();
  return {
    enabled: current,
    storageKey: BOOT_SPLASH_STORAGE_KEY,
    storage: storageState,
    storageSupported: !!storage(),
    subscribers: listeners.size,
  };
}

/**
 * 只给回归脚本用：把「已读过存档」的标记清掉，并重新按 localStorage 现状装载。
 * 生产代码别调（会把当前会话里的开关状态覆盖成盘上的值）。
 */
export function reloadBootSplashForTests(): void {
  loaded = false;
  current = true;
  load();
  emit();
}
