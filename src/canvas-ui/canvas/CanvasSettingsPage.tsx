/**
 * 设置页（v1.84，设计稿 A「左导航 + 表单」+ 外观分组用 B 的实时预览）。
 *
 * 用户 2026-10-30 原话：「无限画布ui设计要包含设置页、图像编辑页、扩图页的等」；
 * 2026-10-31 拍板三件事：
 *   ① 侧栏「设置」直接开这一页；
 *   ② 设计稿里只有一项真实现的（主题另两款、生成中 V1/V3、动效 G1/G3）
 *      **置灰 + 挂「设计稿」标签**，页面不撒谎（并发生成数在 v1.90 已接线，不再置灰）；
 *   ③ 旧版设置对话框（个人设置 / 画布外观 / 开源服务 / 闭源服务 / 存储 / 关于）
 *      **整块移除**，里面还在用的面板搬进这一页 —— 开源服务 / 闭源服务在「服务与通道」，
 *      下载目录与项目数据目录在「项目与数据」，个人资料与检查更新在「高级与关于」。
 *
 * 所以这一页的每一行都能说出「改完立刻生效」的理由 —— 数据来源见 ./CanvasSettings.ts 表头。
 * 那些搬进来的面板是 vendor 的原生 DOM mount（`__FISHERAI_MOUNT_*__`），不是 React 组件：
 * 页面只给宿主 div，挂载/卸载在下面的 effect 里做（见 SETTINGS_HOSTS）。
 *
 * ⚠️ hooks 必须用注入进来的 React（第一个参数）——产物里 React 有两份副本。
 * ⚠️ 结构契约（回归依赖）：`data-fisherai-settings-section="appearance|generation|services|cli|data|other"`、
 * `data-fisherai-settings-nav`、`data-fisherai-settings-scale`、`data-fisherai-settings-theme`、
 * `data-fisherai-settings-grid-glow`、`data-fisherai-settings-background`、
 * `data-fisherai-settings-host="<id>"`、`data-fisherai-settings-profile`、
 * `data-fisherai-settings-reset`。
 */
import * as ReactTypes from 'react';
import { createElement } from '@/lib/react';
import {
  Database as DatabaseIcon,
  FolderOpen as FolderOpenIcon,
  Image as ImageIcon,
  Info as InfoIcon,
  Minus as MinusIcon,
  Palette as PaletteIcon,
  Plug as PlugIcon,
  Plus as PlusIcon,
  RefreshCw as RefreshCwIcon,
  Settings as SettingsIcon,
  Terminal as TerminalIcon,
  Trash2 as Trash2Icon,
  Upload as UploadIcon,
  Wand2 as Wand2Icon,
} from 'lucide-react';

import { CanvasPageShellView } from './CanvasPageShell';
import {
  readGenerationConcurrency,
  stepGenerationConcurrency,
  subscribeGenerationConcurrency,
} from './CanvasGenerationConcurrency';
import {
  closeCanvasPage,
  currentCanvasPage,
  openCanvasPage,
  subscribeCanvasPage,
  type CanvasPageRequest,
} from './CanvasPagesStore';
import {
  CANVAS_UI_VERSION,
  clearBackground,
  copyText,
  fetchBackground,
  fetchComfyStatus,
  fetchDataDir,
  fetchDownloadSettings,
  fetchGradeMirrorStatus,
  openDownloadDirectory,
  probeGradeMirror,
  saveGradeMirrorConfig,
  uploadBackground,
  type BackgroundInfo,
  type ComfyStatus,
  type DataDirInfo,
  type DownloadSettings,
  type GradeMirrorStatus,
} from './CanvasSettings';
import {
  UI_SCALE_STEPS,
  currentUiScale,
  resetUiScale,
  setUiScale,
  stepUiScale,
  subscribeUiScale,
} from '../../client/canvas/uiScale';
import {
  bootSplashEnabled,
  resetBootSplashEnabled,
  subscribeBootSplash,
  toggleBootSplashEnabled,
} from '../../client/canvas/bootSplashSettings';
import {
  perfEnabled,
  resetPerfEnabled,
  subscribePerf,
  togglePerfEnabled,
} from '../../client/canvas/perfSettings';
import {
  EDGE_VISIBILITY_LABELS,
  EDGE_VISIBILITY_MODES,
  edgeVisibilityAttributeValue,
  edgesMode as currentEdgesMode,
  resetEdgesMode,
  setEdgesMode,
  subscribeEdges,
  type EdgeVisibilityMode,
} from '../../client/canvas/edgeVisibility';
import {
  canvasEffects,
  resetCanvasEffects,
  setCanvasEffect,
  subscribeCanvasEffects,
} from './CanvasEffectsStore';
import { lastModelFor, resetCanvasLastModel } from './CanvasLastModel';
import { requestComfyWorkflowConfig } from './ComfyWorkflowConfigStore';

type Runtime = Pick<
  typeof ReactTypes,
  | 'createElement'
  | 'useState'
  | 'useEffect'
  | 'useMemo'
  | 'useCallback'
  | 'useSyncExternalStore'
  | 'useRef'
>;

type SectionId = 'appearance' | 'generation' | 'services' | 'cli' | 'data' | 'other';

/**
 * 从旧版设置对话框搬过来的面板（v1.85）。
 *
 * 每一条 = 页面里的一个宿主 div（`data-fisherai-settings-host="<id>"`）+ 装配层注册的
 * 全局 mount 名。挂载在页面打开时做一次，关掉时按返回的 disposer 卸载；云通道面板的
 * mount 不返回 disposer（它自己 `panel.remove()` 的机会只有宿主被删时），所以每次挂之前
 * 先 `replaceChildren()` 清掉上一次的残留。
 */
const SETTINGS_HOSTS: ReadonlyArray<{ id: string; mountName: string; label: string }> = Object.freeze([
  { id: 'local-service', mountName: '__FISHERAI_MOUNT_LOCAL_RUNTIME_SETTINGS__', label: '开源服务（本机 ComfyUI）' },
  { id: 'source', mountName: '__FISHERAI_MOUNT_SOURCE_SETTINGS__', label: '闭源服务（云端来源）' },
  { id: 'channels', mountName: '__FISHERAI_MOUNT_CLOUD_CHANNELS__', label: '自定义通道（OpenAI / 魔搭 / FisherAI）' },
  { id: 'data-dir', mountName: '__FISHERAI_MOUNT_DATA_DIR__', label: '项目数据目录' },
  { id: 'downloads', mountName: '__FISHERAI_MOUNT_DOWNLOAD_SETTINGS__', label: '下载目录' },
  { id: 'update', mountName: '__FISHERAI_MOUNT_UPDATE_SETTINGS__', label: '检查更新' },
]);

interface MountHolder {
  [key: string]: unknown;
}

/** 挂上全部宿主面板，返回卸载函数。 */
function mountSettingsHosts(): () => void {
  // ⚠️ 用 globalThis 读挂载点：装配层（bootstrap）与云通道/数据目录面板都注册在
  //    globalThis 上；jsdom 里 window 与 globalThis 是**两个对象**，照 window 读的桥
  //    在回归里永远是 undefined（v1.39 踩过同一个坑）。
  const holder = globalThis as unknown as MountHolder;
  const disposers: Array<() => void> = [];
  for (const { id, mountName } of SETTINGS_HOSTS) {
    const host = document.querySelector<HTMLElement>(`[data-fisherai-settings-host="${id}"]`);
    const mount = holder[mountName];
    if (!host || typeof mount !== 'function') continue;
    // 上一次的残留（云通道面板没有 disposer）：先清掉，避免重复叠一份。
    host.replaceChildren();
    try {
      const dispose = (mount as (element: HTMLElement) => unknown)(host);
      if (typeof dispose === 'function') disposers.push(dispose as () => void);
    } catch (error) {
      console.error(`[aifisher-canvas] 设置页挂载失败：${id}`, error);
    }
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 单个面板卸载失败不该挡住别的 */
      }
    }
  };
}

interface LocalUserBridgeLike {
  get(): { id: string; no: string; name: string };
  setName(value: string): { id: string; no: string; name: string };
}

interface LocalProfileBridgeLike {
  getAvatar(): string;
  setAvatarFile(file: File, options?: { signal?: AbortSignal }): Promise<string>;
  clearAvatar(): void;
}

/** 六档在滑杆上的位置（设计稿按档位比例定位，不是均匀分布）。 */
const SCALE_STOPS = [0, 14.3, 28.6, 42.9, 64.3, 100];

const NAV: Array<{ id: SectionId; label: string; icon: unknown; group: string }> = [
  { id: 'appearance', label: '外观与主题', icon: PaletteIcon, group: '偏好' },
  { id: 'generation', label: '生成', icon: Wand2Icon, group: '工作' },
  { id: 'services', label: '服务与通道', icon: PlugIcon, group: '工作' },
  // v1.130：CLI 工具单独一个分区 —— 用户 2026-12-12「在左侧目录里建一个分区，以后估计会有好几个CLI」
  { id: 'cli', label: 'CLI 工具', icon: TerminalIcon, group: '工作' },
  { id: 'data', label: '项目与数据', icon: DatabaseIcon, group: '工作' },
  { id: 'other', label: '高级 / 关于', icon: InfoIcon, group: '其他' },
];

function stopIndex(value: number): number {
  const index = UI_SCALE_STEPS.indexOf(value as (typeof UI_SCALE_STEPS)[number]);
  return index >= 0 ? index : 2;
}

export interface CanvasSettingsPageProps {
  /** 回归可传一份固定页面状态；不传就订阅全局 store（真机路径）。 */
  page?: CanvasPageRequest | null;
}

export function CanvasSettingsPage(react: Runtime, props: CanvasSettingsPageProps = {}) {
  const h = createElement(react);
  const storePage = react.useSyncExternalStore(
    subscribeCanvasPage,
    currentCanvasPage,
    currentCanvasPage,
  );
  const page = props.page === undefined ? storePage : props.page;
  const open = page?.id === 'settings';
  const pageKey = page?.key ?? 0;

  const scale = react.useSyncExternalStore(subscribeUiScale, currentUiScale, currentUiScale);
  const effects = react.useSyncExternalStore(subscribeCanvasEffects, canvasEffects, canvasEffects);
  // 启动动画开关（v1.110）：播放侧在 client/canvas/bootSplash.ts，与这里共用同一个 localStorage 键。
  const bootSplash = react.useSyncExternalStore(
    subscribeBootSplash,
    bootSplashEnabled,
    bootSplashEnabled,
  );
  // 性能优化开关（v1.122）：默认关；开着手势期间才降载（见 client/canvas/perfSettings.ts）。
  const perf = react.useSyncExternalStore(subscribePerf, perfEnabled, perfEnabled);
  // 连线显示方式（v1.123）：全部显示 / 只看选中 / 全部隐藏（见 client/canvas/edgeVisibility.ts）。
  const edgesModeValue = react.useSyncExternalStore(subscribeEdges, currentEdgesMode, currentEdgesMode);

  const [comfy, setComfy] = react.useState<ComfyStatus | null>(null);
  const [dataDir, setDataDir] = react.useState<DataDirInfo | null>(null);
  const [downloads, setDownloads] = react.useState<DownloadSettings | null>(null);
  const [background, setBackground] = react.useState<BackgroundInfo | null>(null);
  const [keyword, setKeyword] = react.useState('');
  const [activeSection, setActiveSection] = react.useState<SectionId>('appearance');
  const [toast, setToast] = react.useState('');
  const [savedTick, setSavedTick] = react.useState(0);
  const [busy, setBusy] = react.useState('');
  const [lastModels, setLastModels] = react.useState({ image: '', video: '' });
  const [profileName, setProfileName] = react.useState('');
  const [avatarUrl, setAvatarUrl] = react.useState('');
  const [concurrency, setConcurrency] = react.useState(readGenerationConcurrency());
  // 参考仿色（v1.130）：状态来自 host；输入框单独存一份草稿，失焦/回车才写回，
  // 免得每敲一个字符就 POST 一次、还把光标位置冲掉。
  const [gradeMirror, setGradeMirror] = react.useState<GradeMirrorStatus | null>(null);
  const [gradeMirrorPath, setGradeMirrorPath] = react.useState('');
  const [gradeMirrorNote, setGradeMirrorNote] = react.useState('');
  const [gradeMirrorProbe, setGradeMirrorProbe] = react.useState('');
  const toastTimer = react.useRef<number | null>(null);

  const say = react.useCallback((message: string) => {
    setToast(message);
    setSavedTick(Date.now());
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 3200);
  }, []);

  const reload = react.useCallback(async () => {
    const [nextComfy, nextDir, nextDownloads, nextBackground, nextGradeMirror] = await Promise.all([
      fetchComfyStatus(),
      fetchDataDir(),
      fetchDownloadSettings(),
      fetchBackground(),
      fetchGradeMirrorStatus(),
    ]);
    setComfy(nextComfy);
    setDataDir(nextDir);
    setDownloads(nextDownloads);
    setBackground(nextBackground);
    setGradeMirror(nextGradeMirror);
    setGradeMirrorPath(nextGradeMirror?.configured ?? '');
    setLastModels({ image: lastModelFor('image'), video: lastModelFor('video') });
  }, []);

  react.useEffect(() => {
    if (!open) return;
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pageKey]);

  /**
   * v1.159.2：页内「下载设置」面板保存或恢复目录后派发事件，上方「导出目录」那一行
   * 立刻换成新路径（以前 vendor 面板改完，摘要要关掉设置页重开才会更新）。
   */
  react.useEffect(() => {
    if (!open) return;
    const onDownloadSettingsChanged = () => {
      void reload();
    };
    window.addEventListener('fisherai:download-settings-changed', onDownloadSettingsChanged);
    return () =>
      window.removeEventListener('fisherai:download-settings-changed', onDownloadSettingsChanged);
  }, [open, reload]);

  /** 并发生成数（v1.90）：设置页与画布应用共用 localStorage 里的同一个键。 */
  react.useEffect(() => subscribeGenerationConcurrency(() => setConcurrency(readGenerationConcurrency())), []);
  react.useEffect(() => {
    if (open) setConcurrency(readGenerationConcurrency());
  }, [open, pageKey]);

  const changeConcurrency = react.useCallback(
    (delta: number) => {
      const value = stepGenerationConcurrency(delta);
      setConcurrency(value);
      say(`并发生成数：${value} 路`);
    },
    [say],
  );

  /* ------------------- 参考仿色（GradeMirror 外挂 CLI，v1.130） ------------------- */

  /**
   * 写回一份仿色配置并刷新状态。
   *
   * 为什么每次都回读整份状态：`found` / `warning` 是**服务端探测**的结论（路径在不在盘上、
   * 扫到了哪个候选），前端猜不出来。改完不回读，界面就会一次说「已保存」、一次说「没找到」。
   */
  const applyGradeMirror = react.useCallback(
    async (patch: Record<string, unknown>, message: (next: GradeMirrorStatus) => string) => {
      try {
        const next = await saveGradeMirrorConfig(patch);
        setGradeMirror(next);
        setGradeMirrorPath(next.configured);
        setGradeMirrorNote('');
        say(message(next));
        return next;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        setGradeMirrorNote(reason);
        say(reason);
        return null;
      }
    },
    [say],
  );

  const onGradeMirrorPath = react.useCallback(() => {
    void applyGradeMirror({ cliPath: gradeMirrorPath.trim() }, (next) =>
      next.found ? 'CLI 路径已保存（已找到 exe）' : '路径已保存，但这个路径上没找到 exe',
    );
  }, [applyGradeMirror, gradeMirrorPath]);

  const onGradeMirrorDetect = react.useCallback(() => {
    void applyGradeMirror({ cliPath: '' }, (next) =>
      next.found ? `自动探测找到了：${next.cliPath}` : '自动探测没扫到，请手动填路径',
    );
  }, [applyGradeMirror]);

  const onGradeMirrorProbe = react.useCallback(() => {
    setGradeMirrorProbe('探测中…');
    void probeGradeMirror().then((result) => setGradeMirrorProbe(result));
  }, []);

  /** 模式 / 路线 / 强度 / 超时都是一改就存（数字类在失焦或回车时存）。 */
  const onGradeMirrorMode = react.useCallback(
    (mode: 'fast' | 'fine') => {
      void applyGradeMirror({ mode }, () => (mode === 'fast' ? '模式：快速' : '模式：精细'));
    },
    [applyGradeMirror],
  );
  const onGradeMirrorBackend = react.useCallback(
    (backend: 'cpu' | 'gpu') => {
      void applyGradeMirror(
        { backend },
        () => (backend === 'cpu' ? '计算路线：CPU' : '计算路线：GPU（需要兼容的 NVIDIA 显卡）'),
      );
    },
    [applyGradeMirror],
  );
  const onGradeMirrorAlpha = react.useCallback(
    (percent: string) => {
      const value = Number(percent);
      if (!Number.isFinite(value)) return;
      const alpha = Math.min(1, Math.max(0, value / 100));
      void applyGradeMirror({ alpha }, () => `仿色强度：${Math.round(alpha * 100)}%`);
    },
    [applyGradeMirror],
  );
  const onGradeMirrorTimeout = react.useCallback(
    (minutes: string) => {
      const value = Number(minutes);
      if (!Number.isFinite(value) || value <= 0) return;
      void applyGradeMirror({ timeoutMs: Math.round(value) * 60000 }, () => `超时：${Math.round(value)} 分钟`);
    },
    [applyGradeMirror],
  );

  /**
   * 旧对话框搬过来的面板（v1.85）：打开这一页才挂，关掉就卸。
   *
   * 为什么手动 querySelector 而不是 ref 回调：页面会因为 toast / 搜索每次都重渲，
   * ref 回调每次都是新函数 → React 会先调旧 ref(null) 再调新 ref(el)，面板会被反复重挂，
   * 输入框直接丢焦点。这里只在「打开」和「重开」时挂一次。
   */
  react.useEffect(() => {
    if (!open) return;
    return mountSettingsHosts();
  }, [open, pageKey]);

  /** 个人资料（昵称 / 头像）：从装配层注册的两个桥上读。 */
  react.useEffect(() => {
    if (!open) return;
    const user = (window as unknown as { __FISHERAI_LOCAL_USER__?: LocalUserBridgeLike })
      .__FISHERAI_LOCAL_USER__;
    setProfileName(user?.get().name ?? '');
    const profile = (window as unknown as { __FISHERAI_LOCAL_PROFILE__?: LocalProfileBridgeLike })
      .__FISHERAI_LOCAL_PROFILE__;
    setAvatarUrl(profile?.getAvatar() ?? '');
  }, [open, pageKey]);

  /** 从 vendor 那条「打开设置」事件过来时，落在它想看的那个分区（现在只有 services）。 */
  react.useEffect(() => {
    if (!open) return;
    const target = page?.section;
    if (!target) return;
    const section = document.querySelector<HTMLElement>(
      `[data-fisherai-settings-section="${target}"]`,
    );
    if (!section) return;
    setActiveSection(target as SectionId);
    if (typeof section.scrollIntoView === 'function') section.scrollIntoView({ block: 'start' });
  }, [open, pageKey, page?.section]);

  react.useEffect(() => {
    if (!toast) return;
    return () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    };
  }, [toast]);

  const visible = react.useCallback(
    (title: string, hint = '') => {
      const text = keyword.trim().toLowerCase();
      if (!text) return true;
      return `${title} ${hint}`.toLowerCase().includes(text);
    },
    [keyword],
  );

  /** 滚到某个宿主面板（数据目录 / 下载目录那两行「管理」用它）。 */
  const gotoHost = react.useCallback((id: string) => {
    const host = document.querySelector<HTMLElement>(`[data-fisherai-settings-host="${id}"]`);
    if (host && typeof host.scrollIntoView === 'function') {
      host.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, []);

  const onScale = react.useCallback(
    (value: number) => {
      setUiScale(value);
      say(`界面缩放 ${Math.round(value * 100)}%`);
    },
    [say],
  );

  const onStepScale = react.useCallback((dir: 1 | -1) => {
    stepUiScale(dir);
  }, []);

  const onGlow = react.useCallback(() => {
    const next = !effects.pointerGlow;
    setCanvasEffect('pointerGlow', next);
    say(next ? '光标辉光已开' : '光标辉光已关（底纹保持静态）');
  }, [effects.pointerGlow, say]);

  const onPickBackground = react.useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp';
    input.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0';
    document.body.appendChild(input);
    input.addEventListener(
      'change',
      () => {
        const file = input.files?.[0];
        input.remove();
        if (!file) return;
        setBusy('background');
        void uploadBackground(file)
          .then((image) => {
            setBackground(image);
            say(`背景图已换成 ${image.width} × ${image.height}`);
          })
          .catch((failure: unknown) => say(failure instanceof Error ? failure.message : String(failure)))
          .finally(() => setBusy(''));
      },
      { once: true },
    );
    input.click();
  }, [say]);

  const onClearBackground = react.useCallback(() => {
    setBusy('background');
    void clearBackground()
      .then(() => {
        setBackground(null);
        say('背景图已清除，回到点阵底');
      })
      .catch((failure: unknown) => say(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setBusy(''));
  }, [say]);

  /**
   * 启动动画开关（v1.110）。
   *
   * 回执不承诺「立刻再播一遍」：播放侧是**一次页面加载只播一次**（切对话再进来不重播，
   * 刷新页面才算新的一次启动）。同一次运行里已经播过的话，打开开关也不会当场重播。
   */
  const onBootSplash = react.useCallback(() => {
    const next = toggleBootSplashEnabled();
    say(
      next
        ? '启动动画已开启（每次启动只播一次）'
        : '启动动画已关闭（打开无限画布时不再播放开场动画）',
    );
  }, [say]);

  /**
   * 性能优化开关（v1.122）。
   *
   * 只管观感取舍，不动数据：开着的时候平移/缩放/拖节点的那几帧会临时关掉
   * 模糊、阴影、点阵动画（停手 180ms 恢复）；关着就按原样渲染。
   */
  const onPerf = react.useCallback(() => {
    const next = togglePerfEnabled();
    say(
      next
        ? '性能优化已开启：平移、缩放、拖节点时会临时关掉模糊与阴影，松手立刻恢复'
        : '性能优化已关闭：画布按原样渲染（动画、模糊、阴影都在）',
    );
  }, [say]);

  /**
   * 连线显示方式（v1.123）。
   *
   * 用户 2026-12-07「做一个隐藏曲线链接的设置」→「只显示选中的节点相关的连线」。
   * 只管看：连线数据、父子关系、端口位置都不变；看画面时按需换一档。
   */
  const onEdgesMode = react.useCallback(
    (mode: EdgeVisibilityMode) => {
      setEdgesMode(mode);
      say(
        mode === 'none'
          ? '连线已全部隐藏：节点之间的曲线不再显示（连线数据不变，随时可以换回来）'
          : mode === 'selected'
            ? '只看选中：只画跟选中节点相关的那几条；没有选中就一条也不画'
            : '连线已恢复全部显示',
      );
    },
    [say],
  );

  const onReset = react.useCallback(() => {
    resetUiScale();
    resetCanvasEffects();
    resetBootSplashEnabled();
    resetPerfEnabled();
    resetEdgesMode();
    say('界面缩放、画布互动、启动动画、性能优化与连线显示已恢复默认（背景图与目录不受影响）');
  }, [say]);

  const onClearLastModel = react.useCallback(() => {
    resetCanvasLastModel();
    setLastModels({ image: '', video: '' });
    say('已忘掉「上次用的模型」，新节点回到目录里第一个');
  }, [say]);

  /** 昵称：每次输入就落盘（与 vendor 原来的写法一致），离开输入框时给一句回执。 */
  const onName = react.useCallback((value: string) => {
    setProfileName(value);
    const user = (window as unknown as { __FISHERAI_LOCAL_USER__?: LocalUserBridgeLike })
      .__FISHERAI_LOCAL_USER__;
    user?.setName(value);
  }, []);

  const onPickAvatar = react.useCallback(() => {
    const profile = (window as unknown as { __FISHERAI_LOCAL_PROFILE__?: LocalProfileBridgeLike })
      .__FISHERAI_LOCAL_PROFILE__;
    if (!profile) {
      say('头像不可用：画布还没装配好（刷新一次画布）');
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp';
    input.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0';
    document.body.appendChild(input);
    input.addEventListener(
      'change',
      () => {
        const file = input.files?.[0];
        input.remove();
        if (!file) return;
        void profile
          .setAvatarFile(file)
          .then((dataUrl) => {
            setAvatarUrl(dataUrl);
            say('头像已更新');
          })
          .catch((failure: unknown) =>
            say(failure instanceof Error ? failure.message : String(failure)),
          );
      },
      { once: true },
    );
    input.click();
  }, [say]);

  const onClearAvatar = react.useCallback(() => {
    const profile = (window as unknown as { __FISHERAI_LOCAL_PROFILE__?: LocalProfileBridgeLike })
      .__FISHERAI_LOCAL_PROFILE__;
    profile?.clearAvatar();
    setAvatarUrl('');
    say('已恢复默认头像');
  }, [say]);

  if (!open) return null;

  const index = stopIndex(scale);
  const percent = SCALE_STOPS[index];

  /* ------------------------------- 左导航 ------------------------------- */

  const groups = ['偏好', '工作', '其他'];
  const nav = h(
    'aside',
    { className: 'afs-nav', 'aria-label': '设置导航' },
    h(
      'label',
      { className: 'afg-search' },
      h(SettingsIcon, { style: { width: 14, height: 14 } }),
      h('input', {
        type: 'search',
        value: keyword,
        placeholder: '搜索设置项',
        'aria-label': '搜索设置项',
        'data-fisherai-settings-search': 'true',
        onChange: (event: ReactTypes.ChangeEvent<HTMLInputElement>) => setKeyword(event.target.value),
      }),
    ),
    ...groups.map((group) =>
      h(
        'div',
        { key: group, className: 'afs-nav-group' },
        h('div', { className: 'afs-nav-label' }, group),
        ...NAV.filter((item) => item.group === group).map((item) =>
          h(
            'button',
            {
              key: item.id,
              type: 'button',
              'data-fisherai-settings-nav': item.id,
              'aria-current': activeSection === item.id ? 'true' : undefined,
              className: activeSection === item.id ? 'afs-nav-item afg-on' : 'afs-nav-item',
              onClick: () => {
                setKeyword('');
                setActiveSection(item.id);
                const section = document.querySelector(
                  `[data-fisherai-settings-section="${item.id}"]`,
                );
                if (section && typeof section.scrollIntoView === 'function') {
                  section.scrollIntoView({ block: 'start', behavior: 'smooth' });
                }
              },
            },
            h(item.icon as ReactTypes.ComponentType, {}),
            item.label,
          ),
        ),
      ),
    ),
    h(
      'div',
      { className: 'afs-nav-foot' },
      h(
        'div',
        { className: 'afs-ver' },
        h(
          'span',
          {
            className: 'afg-mono',
            // 版本号来自构建时内联的 package.json（src/pluginVersion.ts）；
            // 给个标记，test-canvas-pages 拿它跟 package.json 对账，防止再有人写死。
            'data-fisherai-settings-version': 'foot',
          },
          `v${CANVAS_UI_VERSION}`,
        ),
        h('span', { className: 'afg-mint afg-f11' }, '本地构建'),
      ),
      h(
        'button',
        { type: 'button', className: 'afg-btn afg-ghost afg-sm', onClick: () => void reload() },
        h(RefreshCwIcon, {}),
        '重新读取',
      ),
    ),
  );

  /* ------------------------------- 01 外观 ------------------------------- */

  const themeRow = visible('主题皮肤', '玻璃面板 精密仪器 暗房') &&
    h(
      'div',
      { className: 'afs-row', key: 'theme' },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '主题皮肤'),
        h('div', { className: 'afs-row-h' }, '玻璃面板是当前画布与调色面板的默认皮肤；另两款只在设计稿里'),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h(
          'button',
          {
            type: 'button',
            'data-fisherai-settings-theme': 'glass',
            'aria-pressed': true,
            className: 'afs-theme-opt afg-on',
            onClick: () => say('玻璃面板已经是当前皮肤'),
          },
          h(
            'span',
            { className: 'afs-sw' },
            h('i', { style: { background: '#5eead4' } }),
            h('i', { style: { background: '#8b7cf6' } }),
            h('i', { style: { background: '#cfd8e3' } }),
          ),
          '玻璃面板',
        ),
        h(
          'button',
          {
            type: 'button',
            'data-fisherai-settings-theme': 'precision',
            disabled: true,
            title: '设计稿已备（精密仪器），还没接到皮肤令牌上',
            className: 'afs-theme-opt',
          },
          h(
            'span',
            { className: 'afs-sw' },
            h('i', { style: { background: '#9fb3c8' } }),
            h('i', { style: { background: '#e2e8ef' } }),
            h('i', { style: { background: '#47607a' } }),
          ),
          '精密仪器',
          h('span', { className: 'afs-draft' }, '设计稿'),
        ),
        h(
          'button',
          {
            type: 'button',
            'data-fisherai-settings-theme': 'darkroom',
            disabled: true,
            title: '设计稿已备（暗房），还没接到皮肤令牌上',
            className: 'afs-theme-opt',
          },
          h(
            'span',
            { className: 'afs-sw' },
            h('i', { style: { background: '#e8b25a' } }),
            h('i', { style: { background: '#a24b3a' } }),
            h('i', { style: { background: '#2a2320' } }),
          ),
          '暗房',
          h('span', { className: 'afs-draft' }, '设计稿'),
        ),
      ),
    );

  // 外观分组用设计稿 B 的「左选项 + 右实时预览」：挑皮肤时能直接看到节点长什么样。
  const themePreview = visible('主题皮肤预览', '节点 端口 连线 缩放') &&
    h(
      'div',
      { className: 'afs-rows', key: 'theme-preview', style: { marginTop: 8 } },
      h(
        'div',
        { className: 'afs-theme-body' },
        h(
          'div',
          { className: 'afs-theme-list' },
          ...([
            ['glass', '玻璃面板', '#5eead4', '#8b7cf6', '#cfd8e3', true, '默认'],
            ['precision', '精密仪器', '#9fb3c8', '#e2e8ef', '#47607a', false, ''],
            ['darkroom', '暗房', '#e8b25a', '#a24b3a', '#2a2320', false, ''],
          ] as Array<[string, string, string, string, string, boolean, string]>).map(
            ([id, label, c1, c2, c3, on, note]) =>
              h(
                'button',
                {
                  key: id,
                  type: 'button',
                  disabled: !on,
                  'data-fisherai-settings-theme-preview': id,
                  className: on ? 'afs-topt afg-on' : 'afs-topt',
                },
                h(
                  'span',
                  { className: 'afs-sw' },
                  h('i', { style: { background: c1 } }),
                  h('i', { style: { background: c2 } }),
                  h('i', { style: { background: c3 } }),
                ),
                h(
                  'span',
                  { className: 'afs-tt' },
                  label,
                  note ? h('i', {}, note) : null,
                  on ? null : h('span', { className: 'afs-draft' }, '设计稿'),
                ),
                h('span', { className: 'afs-radio' }),
              ),
          ),
          h(
            'div',
            { className: 'afg-f11 afg-dim', style: { lineHeight: 1.6, padding: '2px 2px 0' } },
            '三种皮肤共用布局与尺寸，只换颜色、材质与光感。目前只有玻璃面板接到了真实令牌上。',
          ),
        ),
        h(
          'div',
          { className: 'afs-tcanvas', 'data-fisherai-settings-theme-canvas': 'glass' },
          h('div', { className: 'afs-gridlayer' }),
          h(
            'div',
            { className: 'afs-tn', style: { left: 34, top: 22, width: 150 } },
            h(
              'div',
              { className: 'afs-tn-head' },
              h('i', { className: 'afs-tn-dot' }),
              h('span', { className: 'afs-tn-t' }, '图片 · 生成节点'),
            ),
            h('div', { className: 'afs-tn-body', style: { height: 82 } }),
          ),
          h('div', { className: 'afs-link', style: { left: 184, top: 60, width: 76 } }),
          h(
            'div',
            { className: 'afs-tn', style: { left: 258, top: 36, width: 112 } },
            h(
              'div',
              { className: 'afs-tn-head' },
              h('i', { className: 'afs-tn-dot', style: { background: '#8b7cf6' } }),
              h('span', { className: 'afs-tn-t' }, '文本'),
            ),
            h('div', {
              className: 'afs-tn-body',
              style: { height: 34, background: 'linear-gradient(120deg,#20242c,#1a1d24)' },
            }),
          ),
          h('div', { className: 'afs-link', style: { left: 370, top: 62, width: 88 } }),
          h(
            'div',
            { className: 'afs-tn', style: { left: 458, top: 30, width: 126 } },
            h(
              'div',
              { className: 'afs-tn-head' },
              h('i', { className: 'afs-tn-dot', style: { background: '#f5c26b' } }),
              h('span', { className: 'afs-tn-t' }, '视频'),
            ),
            h('div', {
              className: 'afs-tn-body',
              style: { height: 44, background: 'linear-gradient(120deg,#2b2419,#241a1a)' },
            }),
          ),
          h('span', { className: 'afs-tn-port', style: { left: 181, top: 57 } }),
          h('span', { className: 'afs-tn-port', style: { left: 255, top: 57 } }),
          h('span', { className: 'afs-tn-port', style: { left: 367, top: 59 } }),
          h('span', { className: 'afs-tn-port', style: { left: 455, top: 59 } }),
          h('span', { className: 'afs-tagline' }, '玻璃面板 · 节点 340×500 · 端口 12'),
          h('span', { className: 'afs-zp' }, h('span', { className: 'afg-mono' }, '100%')),
        ),
      ),
    );

  const scaleTicks = h(
    'div',
    { className: 'afs-ticks' },
    ...UI_SCALE_STEPS.map((step, i) =>
      h(
        'span',
        {
          key: step,
          style: { left: `${SCALE_STOPS[i]}%` },
          className: i === index ? 'afg-on' : '',
          onClick: () => onScale(step),
        },
        String(Math.round(step * 100)),
      ),
    ),
  );

  const scaleRow = visible('界面缩放', '顶栏 工具条 弹层 80 90 100 110 125 150') &&
    h(
      'div',
      { className: 'afs-row', key: 'scale' },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '界面缩放'),
        h(
          'div',
          { className: 'afs-row-h' },
          '顶栏、工具条、弹层一起放大或缩小；画布内容不受影响（Ctrl + = / − / 0）',
        ),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h(
          'div',
          { className: 'afs-scale', 'data-fisherai-settings-scale': Math.round(scale * 100) },
          h(
            'button',
            {
              type: 'button',
              className: 'afg-iconbtn',
              style: { width: 26, height: 26 },
              'aria-label': '缩小界面',
              disabled: index <= 0,
              onClick: () => onStepScale(-1),
            },
            h(MinusIcon, {}),
          ),
          h(
            'div',
            { className: 'afs-scale-wrap' },
            h(
              'div',
              { className: 'afg-slider', role: 'slider', 'aria-valuenow': Math.round(scale * 100) },
              h('div', { className: 'afg-track' }, h('div', { className: 'afg-fill', style: { width: `${percent}%` } })),
              h('div', { className: 'afg-knob', style: { left: `${percent}%` } }),
            ),
            scaleTicks,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'afg-iconbtn',
              style: { width: 26, height: 26 },
              'aria-label': '放大界面',
              disabled: index >= UI_SCALE_STEPS.length - 1,
              onClick: () => onStepScale(1),
            },
            h(PlusIcon, {}),
          ),
          h('span', { className: 'afs-scale-val' }, `${Math.round(scale * 100)}%`),
        ),
      ),
    );

  const gridRow = visible('画布网格', '点阵 光标辉光 脉冲 共鸣') &&
    h(
      'div',
      { className: 'afs-row', key: 'grid' },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '画布网格'),
        h('div', { className: 'afs-row-h' }, '点阵是底；光标辉光跟着指针亮一圈（B/C 两款还在设计稿里）'),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h(
          'div',
          { className: 'afs-opts' },
          h('button', { type: 'button', className: 'afs-opt afg-on', disabled: true, title: '点阵是常驻底纹，没有开关' }, '静态点阵'),
          h(
            'button',
            {
              type: 'button',
              'data-fisherai-settings-grid-glow': effects.pointerGlow ? 'on' : 'off',
              'aria-pressed': effects.pointerGlow,
              className: effects.pointerGlow ? 'afs-opt afg-on' : 'afs-opt',
              onClick: onGlow,
            },
            '光标辉光',
            effects.pointerGlow ? h('span', { className: 'afs-rec' }, '开启') : null,
          ),
          h('button', { type: 'button', className: 'afs-opt', disabled: true }, 'A 脉冲', h('span', { className: 'afs-draft' }, '设计稿')),
          h('button', { type: 'button', className: 'afs-opt', disabled: true }, 'C 共鸣', h('span', { className: 'afs-draft' }, '设计稿')),
        ),
      ),
    );

  /**
   * 启动动画（v1.110）：用户 2026-11-26「添加一个是否播放启动动画的设置按钮」。
   *
   * 开关只写 localStorage（`aifisher.bootSplash`），不进画布数据目录 —— 这是本机观感偏好，
   * 跟项目、生成结果无关。「这一次页面已经播过」不在设置里表达：那是播放状态、不是偏好
   * （见 src/client/canvas/bootSplash.ts 的 playedThisPageLoad）。
   */
  const bootSplashRow = visible('启动动画', '开场 播放 关闭 打开画布 重播') &&
    h(
      'div',
      {
        className: 'afs-row',
        key: 'boot-splash',
        'data-fisherai-settings-boot-splash': bootSplash ? 'on' : 'off',
      },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '启动动画'),
        h(
          'div',
          { className: 'afs-row-h' },
          '打开无限画布时先播一段开场动画；每次启动只播一次，切到别的对话再点回来不会重播',
        ),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h('span', { className: 'afg-f11 afg-dim' }, bootSplash ? '播放' : '已关闭'),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': bootSplash,
          'aria-label': '启动动画',
          title: bootSplash ? '关闭启动动画' : '打开启动动画',
          'data-fisherai-settings-boot-splash-toggle': bootSplash ? 'on' : 'off',
          className: bootSplash ? 'afg-switch afg-on' : 'afg-switch',
          onClick: onBootSplash,
        }),
      ),
    );

  /**
   * 性能优化（v1.122）：用户 2026-12-06「这种性能优化做成一个开关。默认关闭」。
   *
   * 管的是 v1.107 的手势降载（gesture.ts）：平移/缩放/拖节点的那几帧里临时关掉全屏模糊、
   * 卡片阴影、连线高斯模糊、小地图模糊投影和点阵动画，停手 180ms 恢复。
   * 默认关 = 画布按原样渲染；只有用户自己觉得卡才打开。
   */
  const perfRow = visible('性能优化', '手势 降载 卡 模糊 阴影 动画 省帧') &&
    h(
      'div',
      {
        className: 'afs-row',
        key: 'perf',
        'data-fisherai-settings-perf': perf ? 'on' : 'off',
      },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '性能优化'),
        h(
          'div',
          { className: 'afs-row-h' },
          '平移、缩放、拖节点时临时关掉模糊、阴影与点阵动画，松手立刻恢复；默认关闭，画布按原样渲染',
        ),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h('span', { className: 'afg-f11 afg-dim' }, perf ? '开启' : '已关闭'),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': perf,
          'aria-label': '性能优化',
          title: perf ? '关闭性能优化' : '打开性能优化',
          'data-fisherai-settings-perf-toggle': perf ? 'on' : 'off',
          className: perf ? 'afg-switch afg-on' : 'afg-switch',
          onClick: onPerf,
        }),
      ),
    );

  /**
   * 连线显示方式（v1.123）：用户 2026-12-07「做一个隐藏曲线链接的设置」→
   * 「只显示选中的节点相关的连线」。
   *
   * 藏的是节点之间那条贝塞尔曲线（vendor 的 `.fisherai-canvas-edge`）：
   * 分镜项目里一个镜头接三四张锚图，上百条曲线横穿画面，看成品时正好压在图上。
   * 三档：全部显示（默认）/ 只看选中（只画跟选中节点相关的，没选中就一条不画）/ 全部隐藏。
   * 只影响「画不画」，父子关系 / 端口位置 / 切刀几何都还在。
   */
  const edgesRow = visible('连线显示', '连线 曲线 链接 隐藏 连接 节点关系 只看选中 清爽') &&
    h(
      'div',
      {
        className: 'afs-row',
        key: 'edges',
        'data-fisherai-settings-edges': edgeVisibilityAttributeValue(edgesModeValue),
      },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '连线显示'),
        h(
          'div',
          { className: 'afs-row-h' },
          '节点之间的曲线连线：全部显示 / 只看选中（只画跟选中节点相关的，没选中就一条不画）/ 全部隐藏；连线数据不变，正在拉的那条临时连线照常显示',
        ),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h(
          'div',
          { className: 'afs-opts' },
          ...EDGE_VISIBILITY_MODES.map((mode) =>
            h(
              'button',
              {
                key: mode,
                type: 'button',
                'data-fisherai-settings-edges-mode': mode,
                'aria-pressed': edgesModeValue === mode,
                className: edgesModeValue === mode ? 'afs-opt afg-on' : 'afs-opt',
                onClick: () => onEdgesMode(mode),
              },
              EDGE_VISIBILITY_LABELS[mode],
            ),
          ),
        ),
      ),
    );

  const backgroundRow = visible('画布背景图', '替换点阵底色 JPG PNG WebP') &&
    h(
      'div',
      { className: 'afs-row', key: 'background', 'data-fisherai-settings-background': background ? 'set' : 'empty' },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '画布背景图'),
        h('div', { className: 'afs-row-h' }, '替换点阵底色，支持 JPG / PNG / WebP，不超过 20 MB'),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h(
          'div',
          { className: 'afs-bgthumb' },
          background
            ? h('img', { src: background.url, alt: '', draggable: false })
            : h(ImageIcon, {}),
        ),
        background
          ? h(
              'span',
              { className: 'afg-f11 afg-dim afg-mono' },
              `${background.width} × ${background.height}`,
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'afg-btn afg-sm',
            disabled: busy === 'background',
            onClick: onPickBackground,
          },
          busy === 'background' ? '处理中…' : background ? '更换' : '选择图片',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'afg-btn afg-sm afg-ghost',
            disabled: !background || busy === 'background',
            onClick: onClearBackground,
          },
          '清除',
        ),
      ),
    );

  const appearanceSection = h(
    'section',
    { className: 'afs-sect', 'data-fisherai-settings-section': 'appearance' },
    h(
      'div',
      { className: 'afg-sect-head' },
      h('span', { className: 'afs-idx afg-mono' }, '01'),
      h('h2', {}, '外观与主题'),
      h('span', { className: 'afg-hint' }, '与调色合成器共用一套皮肤'),
    ),
    h('div', { className: 'afs-rows' }, themeRow, scaleRow, gridRow, bootSplashRow, perfRow, edgesRow, backgroundRow),
    themePreview,
  );

  /* ------------------------------- 02 生成 ------------------------------- */

  const comfyRow = visible('本地 ComfyUI', '地址 连接 工作流 模型') &&
    h(
      'div',
      { className: 'afs-row', key: 'comfy' },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '本地 ComfyUI'),
        h(
          'div',
          { className: 'afs-row-h' },
          '图片与视频走本机队列；本插件只读它的状态，不托管进程（用绘世启动器自己启）',
        ),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        comfy?.online
          ? h('span', { className: 'afg-tag afg-mint', style: { height: 24 } }, h('span', { className: 'afg-dot' }), '已连接')
          : h(
              'span',
              { className: 'afg-tag', style: { height: 24 } },
              h('span', { className: 'afg-dot afg-a' }),
              comfy?.error ? '读不到状态' : '未连接',
            ),
        h(
          'span',
          { className: 'afg-input afg-mono', style: { width: 200 } },
          comfy?.address || 'http://127.0.0.1:8188',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'afg-btn afg-sm',
            onClick: () => {
              setComfy(null);
              void fetchComfyStatus().then(setComfy);
            },
          },
          '刷新',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'afg-btn afg-sm afg-ghost',
            'data-fisherai-settings-workflow-config': 'true',
            onClick: () => {
              // ComfyUI 工作流配置是画布自己的浮层（不是旧设置对话框里的一块）：
              // v1.85 之前这里打开旧对话框，现在直接开那张浮层。
              requestComfyWorkflowConfig();
              say('已打开工作流配置');
            },
          },
          '工作流配置',
        ),
      ),
    );

  const lastModelRow = visible('新建节点默认模型', '跟随上次使用 图像 视频') &&
    h(
      'div',
      { className: 'afs-row', key: 'default-model' },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '新建节点默认模型'),
        h('div', { className: 'afs-row-h' }, '新建节点跟随「上一次用过的模型」（v1.40 的机制）；节点上仍可单独换'),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h(
          'span',
          { className: 'afg-tag afg-violet' },
          h(ImageIcon, { style: { width: 13, height: 13 } }),
          lastModels.image || '目录第一个',
        ),
        h(
          'span',
          { className: 'afg-tag afg-amber' },
          h(Wand2Icon, { style: { width: 13, height: 13 } }),
          lastModels.video || '目录第一个',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'afg-btn afg-sm afg-ghost',
            disabled: !lastModels.image && !lastModels.video,
            onClick: onClearLastModel,
          },
          '忘记',
        ),
      ),
    );

  const concurrencyRow = visible('并发生成数', '显存 同时生成') &&
    h(
      'div',
      {
        className: 'afs-row',
        key: 'concurrency',
        'data-fisherai-settings-concurrency': String(concurrency),
      },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '并发生成数'),
        h(
          'div',
          { className: 'afs-row-h' },
          '一批生成时同时提交几个节点（1–3，默认 2）；单张生成不受影响，任一失败会立刻停掉后面的',
        ),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h(
          'div',
          { className: 'afs-stepper' },
          h(
            'button',
            {
              type: 'button',
              'aria-label': '减少并发生成数',
              disabled: concurrency <= 1,
              onClick: () => changeConcurrency(-1),
            },
            h(MinusIcon, {}),
          ),
          h('span', { className: 'afs-v' }, String(concurrency)),
          h(
            'button',
            {
              type: 'button',
              'aria-label': '增加并发生成数',
              disabled: concurrency >= 3,
              onClick: () => changeConcurrency(1),
            },
            h(PlusIcon, {}),
          ),
        ),
        h('span', { className: 'afs-draft' }, '本机'),
      ),
    );

  const runningStyleRow = visible('生成中显示', 'V1 显影 V2 仪表 V3 浮动') &&
    h(
      'div',
      { className: 'afs-row', key: 'running' },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '生成中显示'),
        h('div', { className: 'afs-row-h' }, '只作用于生成中节点的内容区；当前版是 V2 仪表 + 噪波点阵'),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h(
          'div',
          { className: 'afs-opts' },
          h('button', { type: 'button', className: 'afs-opt', disabled: true }, 'V1 显影', h('span', { className: 'afs-draft' }, '设计稿')),
          h('button', { type: 'button', className: 'afs-opt afg-on', disabled: true }, 'V2 仪表', h('span', { className: 'afs-rec' }, '当前')),
          h('button', { type: 'button', className: 'afs-opt', disabled: true }, 'V3 浮动', h('span', { className: 'afs-draft' }, '设计稿')),
        ),
      ),
    );

  const motionRow = visible('生成中动效', 'G1 扫描 G2 波纹 G3 流场 N1 噪波') &&
    h(
      'div',
      { className: 'afs-row', key: 'motion' },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '生成中动效'),
        h('div', { className: 'afs-row-h' }, '噪波点阵：一部分点亮、一部分不亮，随机不呼吸（2026-10-30 定稿）'),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h(
          'div',
          { className: 'afs-opts' },
          h('button', { type: 'button', className: 'afs-opt afg-on', disabled: true }, 'N1 噪波', h('span', { className: 'afs-rec' }, '当前')),
          h('button', { type: 'button', className: 'afs-opt', disabled: true }, 'G1 扫描', h('span', { className: 'afs-draft' }, '设计稿')),
          h('button', { type: 'button', className: 'afs-opt', disabled: true }, 'G2 波纹', h('span', { className: 'afs-draft' }, '设计稿')),
          h('button', { type: 'button', className: 'afs-opt', disabled: true }, 'G3 流场', h('span', { className: 'afs-draft' }, '设计稿')),
          h('button', { type: 'button', className: 'afs-opt afg-off', disabled: true }, '关', h('span', { className: 'afs-draft' }, '设计稿')),
        ),
      ),
    );

  const generationSection = h(
    'section',
    { className: 'afs-sect', 'data-fisherai-settings-section': 'generation' },
    h(
      'div',
      { className: 'afg-sect-head' },
      h('span', { className: 'afs-idx afg-mono' }, '02'),
      h('h2', {}, '生成'),
      h('span', { className: 'afg-hint' }, '新任务跟随这里的默认值，节点上仍可单独覆盖'),
    ),
    h('div', { className: 'afs-rows' }, comfyRow, lastModelRow, concurrencyRow, runningStyleRow, motionRow),
  );

  /* ------------------------------- 04 项目与数据 ------------------------------- */

  const pathRow = (
    key: string,
    title: string,
    hint: string,
    value: string,
    icon: unknown,
    actions: unknown[],
    title2?: string,
  ) =>
    visible(title, hint) &&
    h(
      'div',
      { className: 'afs-row', key, 'data-fisherai-settings-row': key },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, title, title2 ? h('span', { className: 'afs-draft' }, title2) : null),
        h('div', { className: 'afs-row-h' }, hint),
      ),
      h(
        'div',
        { className: 'afs-row-ctl' },
        h('span', { className: 'afs-path', title: value }, icon, h('span', { className: 'afg-ellip' }, value || '—')),
        ...actions,
      ),
    );

  const dataSection = h(
    'section',
    { className: 'afs-sect', 'data-fisherai-settings-section': 'data' },
    h(
      'div',
      { className: 'afg-sect-head' },
      h('span', { className: 'afs-idx afg-mono' }, '05'),
      h('h2', {}, '项目与数据'),
      h('span', { className: 'afg-hint' }, '存档与导出都写在本机；目录在下方「目录管理」里改'),
    ),
    h(
      'div',
      { className: 'afs-rows' },
      pathRow(
        'datadir',
        '项目数据目录',
        `节点、图片、视频与项目档保存在这里${dataDir?.overridden ? '（已自定义）' : '（默认位置）'}`,
        dataDir?.pending || '',
        h(FolderOpenIcon, {}),
        [
          h(
            'button',
            {
              key: 'copy',
              type: 'button',
              className: 'afg-btn afg-sm',
              onClick: () => {
                void copyText(dataDir?.pending || '').then((ok) =>
                  say(ok ? '路径已复制' : '复制失败，可以手动选中路径'),
                );
              },
            },
            '复制路径',
          ),
          h(
            'button',
            {
              key: 'advanced',
              type: 'button',
              className: 'afg-btn afg-sm afg-ghost',
              'data-fisherai-settings-goto-host': 'data-dir',
              onClick: () => gotoHost('data-dir'),
            },
            '更换',
          ),
        ],
        dataDir?.restartRequired ? '重启后生效' : undefined,
      ),
      pathRow(
        'downloads',
        '导出目录',
        '项目归档、备份与素材「下载」默认写到这里',
        downloads?.directory || '',
        h(FolderOpenIcon, {}),
        [
          h(
            'button',
            {
              key: 'open',
              type: 'button',
              className: 'afg-btn afg-sm',
              disabled: !downloads?.directory,
              onClick: () => {
                void openDownloadDirectory().then((ok) =>
                  say(ok ? '已在资源管理器打开' : '打开失败（本机没有可用的文件管理器）'),
                );
              },
            },
            '打开',
          ),
          h(
            'button',
            {
              key: 'advanced',
              type: 'button',
              className: 'afg-btn afg-sm afg-ghost',
              'data-fisherai-settings-goto-host': 'downloads',
              onClick: () => gotoHost('downloads'),
            },
            '更换',
          ),
        ],
        downloads?.customDirectory ? '自定义' : undefined,
      ),
      visible('自动保存', '拖动 连线 改参数 落盘 Ctrl S') &&
        h(
          'div',
          { className: 'afs-row', key: 'autosave' },
          h(
            'div',
            { className: 'afs-row-main' },
            h('div', { className: 'afs-row-t' }, '自动保存'),
            h('div', { className: 'afs-row-h' }, '拖动、连线、改参数后自动落盘；关掉只能手动 Ctrl + S（当前版本常开）'),
          ),
          h(
            'div',
            { className: 'afs-row-ctl' },
            h('span', { className: 'afg-f11 afg-dim' }, '由画布自动保存接管'),
            h('span', { className: 'afg-switch afg-on', 'aria-disabled': true, role: 'switch', 'aria-checked': true }),
          ),
        ),
      /**
       * 目录管理（v1.85）：旧版设置「存储」里的两块面板搬到页内 —— 下载目录（含「每次询问」）
       * 与项目数据目录（写指针、重启生效）。两个都是 vendor 的原生 mount，宿主 div 给它们。
       */
      h(
        'div',
        { className: 'afs-host-block', key: 'dir-hosts' },
        h(
          'div',
          { className: 'afs-host-head' },
          h(
            'div',
            { className: 'afs-row-main' },
            h('div', { className: 'afs-row-t' }, '目录管理'),
            h(
              'div',
              { className: 'afs-row-h' },
              '下载目录改完立刻生效；项目数据目录写的是指针，重启 DSH 后生效',
            ),
          ),
        ),
        h('div', {
          className: 'afs-host',
          'data-fisherai-settings-host': 'downloads',
        }),
        h('div', {
          className: 'afs-host',
          'data-fisherai-settings-host': 'data-dir',
        }),
      ),
    ),
  );

  /**
   * 参考仿色（v1.130）—— GradeMirror 外挂 CLI 的指路面板。
   *
   * 为什么放在「服务与通道」而不是「生成」：它既不是模型也不是通道，是**本机的一个外部程序**，
   * 和 ComfyUI 的本地服务同一类东西（装在哪、能不能跑、跑多慢）。
   *
   * 界面上故意把两件事分开说：
   *   - `found`：host 是否真的在盘上摸到了 `GradeMirror-CLI.exe`（可以点「测试连接」验证）；
   *   - `configured`：配置里写的路径（留空 = 自动扫常见位置）。
   * 只有 configured 而没有 found 时，用户看到的是「你填的路径不存在」，不是「你没装」。
   */
  const gradeMirrorBlock = visible(
    '参考仿色',
    'GradeMirror 仿色 CLI 外部程序 参考图 匹配 调色 alpha 快速 精细 CPU GPU',
  ) &&
    h(
      'div',
      {
        className: 'afs-host-block',
        key: 'grade-mirror',
        'data-fisherai-settings-grademirror': gradeMirror
          ? gradeMirror.found
            ? 'found'
            : 'missing'
          : 'unavailable',
      },
      h(
        'div',
        { className: 'afs-host-head' },
        h(
          'div',
          { className: 'afs-row-main' },
          h('div', { className: 'afs-row-t' }, '参考仿色（GradeMirror）'),
          h(
            'div',
            { className: 'afs-row-h' },
            '外部 CLI：解压 GradeMirror CPU 便携版后在这里指路；画布上建一个「仿色」节点，连两张图（第 1 张原片、第 2 张参考）点「仿色」就用它出图',
          ),
        ),
      ),
      h(
        'div',
        {
          className: 'afs-row',
          'data-fisherai-settings-grademirror-state': gradeMirror
            ? gradeMirror.found
              ? 'found'
              : 'missing'
            : 'unavailable',
        },
        h(
          'div',
          { className: 'afs-row-main' },
          h(
            'div',
            { className: 'afs-row-t' },
            gradeMirror
              ? gradeMirror.found
                ? 'CLI 已就绪'
                : '还没找到 CLI'
              : '本机服务还没加载这块',
          ),
          h(
            'div',
            { className: 'afs-row-h' },
            gradeMirror
              ? gradeMirror.found
                ? gradeMirror.cliPath
                : gradeMirror.warning || '先解压便携版，或把 exe 的完整路径填到下面'
              : '插件 host 半还没重启：重启一次 DSH 再打开这一页',
          ),
        ),
        h(
          'div',
          { className: 'afs-row-ctl' },
          h(
            'button',
            {
              type: 'button',
              className: 'afg-btn afg-sm',
              'data-fisherai-settings-grademirror-probe': 'true',
              disabled: !gradeMirror,
              onClick: onGradeMirrorProbe,
            },
            '测试连接',
          ),
          gradeMirrorProbe ? h('span', { className: 'afg-f11 afg-dim' }, gradeMirrorProbe) : null,
        ),
      ),
      h(
        'div',
        { className: 'afs-row', key: 'grade-mirror-path' },
        h(
          'div',
          { className: 'afs-row-main' },
          h('div', { className: 'afs-row-t' }, 'CLI 路径'),
          h(
            'div',
            { className: 'afs-row-h' },
            `留空 = 自动扫常见位置；配置写在 ${gradeMirror?.configPath || '<数据目录>/grademirror.json'}`,
          ),
        ),
        h(
          'div',
          { className: 'afs-row-ctl' },
          h('input', {
            type: 'text',
            className: 'afs-input afs-input-wide',
            value: gradeMirrorPath,
            placeholder: 'D:\\…\\GradeMirror-CPU\\GradeMirror-CLI.exe',
            spellCheck: false,
            'aria-label': 'GradeMirror CLI 路径',
            'data-fisherai-settings-grademirror-path': 'true',
            onChange: (event: ReactTypes.ChangeEvent<HTMLInputElement>) =>
              setGradeMirrorPath(event.target.value),
            onKeyDown: (event: ReactTypes.KeyboardEvent<HTMLInputElement>) => {
              if (event.key === 'Enter') onGradeMirrorPath();
            },
            onBlur: onGradeMirrorPath,
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'afg-btn afg-sm afg-ghost',
              'data-fisherai-settings-grademirror-detect': 'true',
              onClick: onGradeMirrorDetect,
            },
            '自动探测',
          ),
        ),
      ),
      h(
        'div',
        { className: 'afs-row', key: 'grade-mirror-mode' },
        h(
          'div',
          { className: 'afs-row-main' },
          h('div', { className: 'afs-row-t' }, '模式与计算路线'),
          h(
            'div',
            { className: 'afs-row-h' },
            '快速够筛参考；精细会补局部色差但慢得多（24MP 在 CPU 上约 24 分钟）；GPU 需要兼容的 NVIDIA 显卡',
          ),
        ),
        h(
          'div',
          { className: 'afs-row-ctl' },
          h(
            'div',
            { className: 'afs-opts' },
            ...(['fast', 'fine'] as const).map((mode) =>
              h(
                'button',
                {
                  key: mode,
                  type: 'button',
                  'data-fisherai-settings-grademirror-mode': mode,
                  'aria-pressed': gradeMirror?.mode === mode,
                  className: gradeMirror?.mode === mode ? 'afs-opt afg-on' : 'afs-opt',
                  disabled: !gradeMirror,
                  onClick: () => onGradeMirrorMode(mode),
                },
                mode === 'fast' ? '快速' : '精细',
              ),
            ),
          ),
          h(
            'div',
            { className: 'afs-opts' },
            ...(['cpu', 'gpu'] as const).map((backend) =>
              h(
                'button',
                {
                  key: backend,
                  type: 'button',
                  'data-fisherai-settings-grademirror-backend': backend,
                  'aria-pressed': gradeMirror?.backend === backend,
                  className: gradeMirror?.backend === backend ? 'afs-opt afg-on' : 'afs-opt',
                  disabled: !gradeMirror,
                  onClick: () => onGradeMirrorBackend(backend),
                },
                backend === 'cpu' ? 'CPU' : 'GPU',
              ),
            ),
          ),
        ),
      ),
      h(
        'div',
        { className: 'afs-row', key: 'grade-mirror-limit' },
        h(
          'div',
          { className: 'afs-row-main' },
          h('div', { className: 'afs-row-t' }, '强度与超时'),
          h(
            'div',
            { className: 'afs-row-h' },
            '强度 = GradeMirror 的 --alpha（100% 全量）；超时到了就中止作业，精细模式大图可以调大',
          ),
        ),
        h(
          'div',
          { className: 'afs-row-ctl' },
          h('span', { className: 'afg-f11 afg-dim' }, '强度'),
          h('input', {
            type: 'number',
            className: 'afs-input afs-num',
            min: 0,
            max: 100,
            step: 5,
            key: `gm-alpha-${gradeMirror?.alpha ?? 1}`,
            defaultValue: Math.round((gradeMirror?.alpha ?? 1) * 100),
            'aria-label': '仿色强度（%）',
            'data-fisherai-settings-grademirror-alpha': 'true',
            disabled: !gradeMirror,
            onBlur: (event: ReactTypes.FocusEvent<HTMLInputElement>) =>
              onGradeMirrorAlpha(event.target.value),
          }),
          h('span', { className: 'afg-f11 afg-dim' }, '%'),
          h('span', { className: 'afg-f11 afg-dim' }, '超时'),
          h('input', {
            type: 'number',
            className: 'afs-input afs-num',
            min: 1,
            max: 240,
            step: 5,
            key: `gm-timeout-${gradeMirror?.timeoutMinutes ?? 45}`,
            defaultValue: gradeMirror?.timeoutMinutes ?? 45,
            'aria-label': '仿色超时（分钟）',
            'data-fisherai-settings-grademirror-timeout': 'true',
            disabled: !gradeMirror,
            onBlur: (event: ReactTypes.FocusEvent<HTMLInputElement>) =>
              onGradeMirrorTimeout(event.target.value),
          }),
          h('span', { className: 'afg-f11 afg-dim' }, '分钟'),
        ),
      ),
      gradeMirrorNote ? h('div', { className: 'afs-row-h' }, gradeMirrorNote) : null,
    );

  /* ------------------------------- 03 服务与通道 ------------------------------- */
  const servicesSection = h(
    'section',
    { className: 'afs-sect', 'data-fisherai-settings-section': 'services' },
    h(
      'div',
      { className: 'afg-sect-head' },
      h('span', { className: 'afs-idx afg-mono' }, '03'),
      h('h2', {}, '服务与通道'),
      h('span', { className: 'afg-hint' }, '开源服务（本机 ComfyUI）与闭源服务（云端来源 / 自定义通道）'),
    ),
    h(
      'div',
      { className: 'afs-rows' },
      /**
       * 开源服务：旧版设置「开源服务」整页（安装目录 / 启动停止 / 扩展 / 日志）。
       * 原来只在 vendor 对话框里，v1.85 搬到这。
       */
      h(
        'div',
        { className: 'afs-host-block', key: 'local-service' },
        h('div', {
          className: 'afs-host',
          'data-fisherai-settings-host': 'local-service',
        }),
      ),
      /**
       * 闭源服务：vendor 的「来源卡片」（AIFISHER API / RH / 厂商直连…）+ 我们自己的
       * 多通道面板（OpenAI / 魔搭 / FisherAI）。两者原来分别挂在旧对话框的「闭源服务」页里。
       */
      h(
        'div',
        { className: 'afs-host-block', key: 'closed-service' },
        h(
          'div',
          { className: 'afs-host-head' },
          h(
            'div',
            { className: 'afs-row-main' },
            h('div', { className: 'afs-row-t' }, '闭源服务'),
            h(
              'div',
              { className: 'afs-row-h' },
              '云端来源与自定义通道；勾中的通道模型会出现在画布节点的模型下拉里',
            ),
          ),
        ),
        h('div', {
          className: 'afs-host',
          'data-fisherai-settings-host': 'source',
        }),
        h('div', {
          className: 'afs-host',
          'data-fisherai-settings-host': 'channels',
        }),
      ),
    ),
  );

  /* ------------------------------- 04 CLI 工具 ------------------------------- */

  /**
   * CLI 工具分区（v1.130）。
   *
   * 用户 2026-12-12：「在左侧目录里建一个分区，以后估计会有好几个CLI」——
   * 所以这里不是「GradeMirror 一页」，而是**一块一块往下排**：每个外部命令行工具一个
   * `afs-host-block`（标题 + 一句话说明 + 自己的状态/路径/参数行），今天只有一个。
   * 加新 CLI 的姿势：照着 gradeMirrorBlock 再写一块，塞进下面的 rows 数组即可；
   * 状态一律走「host 探测 → data-fisherai-settings-<name> 记录状态」，界面不自己猜。
   */
  const cliSection = h(
    'section',
    { className: 'afs-sect', 'data-fisherai-settings-section': 'cli' },
    h(
      'div',
      { className: 'afg-sect-head' },
      h('span', { className: 'afs-idx afg-mono' }, '04'),
      h('h2', {}, 'CLI 工具'),
      h('span', { className: 'afg-hint' }, '本机外部命令行程序：先在这里指路，再去画布上用'),
    ),
    h('div', { className: 'afs-rows' }, gradeMirrorBlock),
  );

  /* ------------------------------- 05 高级 / 关于 ------------------------------- */

  /**
   * 个人资料（v1.85，从旧版设置「个人设置」搬来）。
   *
   * 昵称走 `__FISHERAI_LOCAL_USER__`、头像走 `__FISHERAI_LOCAL_PROFILE__`（都是装配层
   * 注册的 vendor 本地偏好桥）。昵称在 vendor 那边是组件内 state，改完要下次挂载才用到
   * 协作头像上 —— 提示里照实写，不假装即时生效。
   */
  const profileBlock = h(
    'div',
    { className: 'afs-host-block', 'data-fisherai-settings-profile': 'true', key: 'profile' },
    h(
      'div',
      { className: 'afs-host-head' },
      h(
        'div',
        { className: 'afs-row-main' },
        h('div', { className: 'afs-row-t' }, '个人资料'),
        h('div', { className: 'afs-row-h' }, '画布里显示的名字与头像；昵称下次打开画布时用于协作头像'),
      ),
    ),
    h(
      'div',
      { className: 'afs-profile' },
      h(
        'div',
        { className: 'afs-profile-avatar', 'data-fisherai-settings-profile-avatar': 'true' },
        avatarUrl
          ? h('img', { src: avatarUrl, alt: '当前头像' })
          : h('span', {}, (profileName || '协作者').slice(0, 1)),
      ),
      h(
        'div',
        { className: 'afs-profile-fields' },
        h('input', {
          type: 'text',
          value: profileName,
          placeholder: '输入你的显示名称',
          maxLength: 64,
          'aria-label': '用户名称',
          'data-fisherai-settings-profile-name': 'true',
          className: 'afs-input',
          onChange: (event: ReactTypes.ChangeEvent<HTMLInputElement>) =>
            onName(event.target.value),
          onBlur: () => say('昵称已保存（下次打开画布生效）'),
        }),
        h(
          'div',
          { className: 'afs-profile-actions' },
          h(
            'button',
            { type: 'button', className: 'afg-btn afg-sm', onClick: onPickAvatar },
            h(UploadIcon, {}),
            '上传头像',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'afg-btn afg-sm afg-ghost',
              onClick: onClearAvatar,
              disabled: !avatarUrl,
            },
            h(Trash2Icon, {}),
            '恢复默认',
          ),
          h('span', { className: 'afg-dim afg-f11' }, 'PNG / JPEG / WebP，≤ 2 MB'),
        ),
      ),
    ),
  );

  const otherSection = h(
    'section',
    { className: 'afs-sect', 'data-fisherai-settings-section': 'other' },
    h(
      'div',
      { className: 'afg-sect-head' },
      h('span', { className: 'afs-idx afg-mono' }, '06'),
      h('h2', {}, '高级与关于'),
      h('span', { className: 'afg-hint' }, '个人资料、项目库入口与检查更新'),
    ),
    h(
      'div',
      { className: 'afs-rows' },
      profileBlock,
      visible('项目库', '项目列表 归档 导入导出') &&
        h(
          'div',
          { className: 'afs-row', key: 'projects' },
          h(
            'div',
            { className: 'afs-row-main' },
            h('div', { className: 'afs-row-t' }, '项目库'),
            h('div', { className: 'afs-row-h' }, '所有项目、归档、导出 / 导入与备注'),
          ),
          h(
            'div',
            { className: 'afs-row-ctl' },
            h(
              'button',
              { type: 'button', className: 'afg-btn afg-sm', onClick: () => openCanvasPage('projects') },
              h(DatabaseIcon, {}),
              '打开项目库',
            ),
          ),
        ),
      visible('关于', '版本 构建 更新') &&
        h(
          'div',
          { className: 'afs-row', key: 'about' },
          h(
            'div',
            { className: 'afs-row-main' },
            h('div', { className: 'afs-row-t' }, '关于'),
            h('div', { className: 'afs-row-h' }, '无限画布是 DSH 里的一个本地插件：数据在本机，生成走你自己的 ComfyUI 或云端通道'),
          ),
          h(
            'div',
            { className: 'afs-row-ctl' },
            h(
              'span',
              { className: 'afg-tag afg-mono', 'data-fisherai-settings-version': 'about' },
              `v${CANVAS_UI_VERSION}`,
            ),
            h('span', { className: 'afg-tag' }, '玻璃面板'),
          ),
        ),
      // 检查更新（v1.98）：宿主 div 由装配层注册的 `__FISHERAI_MOUNT_UPDATE_SETTINGS__` 挂，
      // 现在挂的是我们自己的面板（CanvasUpdatePanel）—— vendor 那个只认桌面端桥，DSH 里是空的。
      h('div', {
        key: 'update-host',
        className: 'afs-host',
        'data-fisherai-settings-host': 'update',
      }),
    ),
  );

  /* ------------------------------- 主体 ------------------------------- */

  const savedLabel = savedTick ? '已自动保存' : '改动即时生效';

  const main = h(
    'main',
    {
      className: 'afs-main afg-scroll',
      /**
       * 滚动时把左导航的高亮跟着走（设计稿里「外观与主题」默认选中）。
       * 只比 section 的 offsetTop 与当前滚动位置，没有 IntersectionObserver —— jsdom 里
       * 那个观察器是空壳，用它能测的只有「点了高亮变」这一件事。
       */
      onScroll: (event: ReactTypes.UIEvent<HTMLElement>) => {
        const element = event.currentTarget;
        const mark = element.scrollTop + 80;
        let next: SectionId = 'appearance';
        const sections = [...element.querySelectorAll<HTMLElement>('[data-fisherai-settings-section]')];
        for (const section of sections) {
          if (section.offsetTop <= mark) {
            const id = section.getAttribute('data-fisherai-settings-section');
            if (id) next = id as SectionId;
          }
        }
        setActiveSection(next);
      },
    },
    h(
      'div',
      { className: 'afs-head' },
      h(
        'div',
        {},
        h('h1', {}, '设置'),
        h(
          'p',
          {},
          '画布的外观与生成行为。改动即时生效，不需要重启，也不会写入项目档案。',
        ),
      ),
      h(
        'div',
        { className: 'afs-head-actions' },
        h(
          'button',
          {
            type: 'button',
            'data-fisherai-settings-reset': 'true',
            className: 'afg-btn afg-sm afg-ghost',
            onClick: onReset,
          },
          h(RefreshCwIcon, {}),
          '恢复默认',
        ),
      ),
    ),
    appearanceSection,
    generationSection,
    servicesSection,
    cliSection,
    dataSection,
    otherSection,
    h(
      'div',
      { className: 'afs-foot' },
      '改动即时生效 · ',
      h('span', { className: 'afg-mint' }, '未接入的标了「设计稿」'),
      ' · ',
      h('span', { className: 'afg-mint' }, '恢复默认'),
    ),
  );

  const right = h(
    'div',
    { className: 'afg-center afg-gap8' },
    h(
      'span',
      { className: toast ? 'afs-saved afs-dirty' : 'afs-saved', 'data-fisherai-settings-saved': toast ? 'flash' : 'idle' },
      h('span', { className: toast ? 'afg-dot afg-a' : 'afg-dot' }),
      toast || savedLabel,
    ),
    h('span', { className: 'afg-vdiv', style: { height: 18, margin: '0 4px' } }),
    h(
      'button',
      {
        type: 'button',
        className: 'afg-btn afg-sm afg-ghost',
        onClick: () => {
          closeCanvasPage();
          openCanvasPage('projects');
        },
      },
      h(DatabaseIcon, {}),
      '项目库',
    ),
  );

  // ⚠️ 走 CanvasPageShellView（稳定组件），理由见 CanvasProjectsPage 同一处注释（React #310）。
  return h(CanvasPageShellView, {
    runtime: react,
    id: 'settings',
    title: '设置',
    rootClass: 'afs-root',
    right,
    children: [
      h('div', { className: 'afs-body' }, nav, main),
      toast
        ? h(
            'div',
            {
              role: 'status',
              'data-fisherai-settings-toast': 'true',
              style: {
                position: 'absolute',
                left: '50%',
                bottom: 18,
                transform: 'translateX(-50%)',
                maxWidth: 'min(620px, calc(100% - 48px))',
                padding: '9px 14px',
                borderRadius: 10,
                border: '1px solid var(--afg-line-2)',
                background: 'rgba(23,27,34,.94)',
                color: 'var(--afg-text)',
                fontSize: 12,
                boxShadow: '0 12px 32px rgba(0,0,0,.45)',
                zIndex: 9,
              },
            },
            toast,
          )
        : null,
    ],
  });
}

CanvasSettingsPage.displayName = 'CanvasSettingsPage';
