/**
 * 调色面板（v1.134）—— **图层 + 滑块**，纯 DOM，不碰 vendor 的 React 树。
 *
 * 用户 2026-10-28 定的是 Blender 式节点合成器；2026-12-12 他改判：
 *   「我感觉其实调色合成器不用做的这么复杂。我做这个插件的初衷不是要简化工作流程嘛。
 *    这么会往复杂的方向做。要不将节点这种方式移除。改成像 ps 这种图层+滑块这种操作方式
 *    会不会更好？」
 * 于是 v1.134 把节点画布、连线、切刀、划选合并、转接点、框选、Shift+A 整套删掉，
 * 换成：上方一块预览（+ 达芬奇同款示波器），下方左边参数、右边图层栈。
 *
 * 换皮不换引擎：`layers.ts` 把图层文档翻译成节点图（buildGraph），求值/示波器/遮罩/
 * LUT/四轮调色/导出全都还是原来那套 CompositorEngine 与 graph.ts。
 * 所以这次改动**净删代码**，而且老工程的节点图能反向展开成图层（layersFromGraph）。
 *
 * 形态（PS 的规则，越像越好用）：
 *   · 图层列表最上面 = 最上层；点击选中，眼睛开关显隐，拖拽 / Alt+↑↓ 改顺序；
 *   · **调整层挂在它所属的那一张图上**（v1.135）：行里缩进显示在该图层下面，
 *     移动图层顺序时整组一起走 —— 给海报加「变换」只动海报，不推走背景；
 *   · 每层都能带蒙版：行上的「蒙版」小标点一下，上方预览切成「遮罩」直接画；
 *   · 局部调色 = 调整层 + 蒙版（不再是「混合节点 A/B/系数三根线」）；
 *   · 变换层的 X/Y 有「全局 / 局部」两种坐标（`.` 切换）：局部时平移跟着图层自身旋转；
 *   · 「保存并退出」仍然把合成结果落回主画布，写回路径一点没变。
 */

import {
  MIX_MODE_LABELS,
  MIX_MODES,
  CompositorEngine,
  CompositorEngineError,
} from './engine';
import {
  chooseApplyTargets,
  createDefaultGraph,
  connect,
  edgeId,
  evaluationOrder,
  inputPortsFor,
  inputSlots,
  paramsOf,
  specOf,
  targetIsRawInput,
  type CompositorEdge,
  type CompositorGraph,
  type CompositorInputImage,
  type CompositorKind,
  type CompositorMask,
  type CompositorNode,
  type CompositorParamValue,
} from './graph';
import {
  ADJUST_KINDS,
  adjustDefaults,
  adjustLabel,
  adjustsOf,
  buildGraph,
  createAdjustLayer,
  createFolder,
  createLayerMask,
  defaultLayers,
  flattenGroups,
  folderMemberCount,
  folderOf,
  groupLayers,
  isAdjustKind,
  moveSourceGroup,
  newLayerId,
  normalizeLayerDocument,
  migrationNotice,
  type AdjustKind,
  type CompositorLayer,
  type LayerBlend,
  type LayerDocument,
  type LayerFolder,
  type LayerGroup,
} from './layers';
import {
  featherPixels,
  maskCanvasSize,
  shapeIsSmooth,
  splineFromParam,
  traceMaskOutline,
} from './maskPaint';
import {
  cachedMaskPaint,
  createMaskEditor,
  decodeMaskPaint,
  type MaskEditor,
} from './maskEditor';
import {
  MAX_CURVE_POINTS,
  addCurvePoint,
  curveAt,
  flattenCurve,
  normalizeCurvePoints,
  removeCurvePoint,
  type CurvePoint,
} from './curves';
import {
  clampRaw,
  displayBounds,
  formatParam,
  isBipolar,
  paramMeta,
  parseDisplay,
  toDisplay,
  toRaw,
} from './params';
import { drawScope, type ScopeImage, type ScopeKind } from './scopes';
import {
  GLARE_QUALITIES,
  GLARE_QUALITY_LABELS,
  GLARE_TYPES,
  GLARE_TYPE_LABELS,
  type GlareQuality,
  type GlareType,
} from './glare';
import {
  createLutGroup,
  deleteLut,
  deleteLutGroup,
  fitLutFromPair,
  importLutFile,
  listLuts,
  peekLutGroups,
  peekLuts,
  renameLutGroup,
  updateLutMeta,
  type LutEntry,
  type LutGroup,
} from './lutClient';
import { COMPOSITOR_STYLE } from './styles';
import { renderColorWheels } from './wheels-ui';

/**
 * 把「背景图地址」转成能安全塞进 `style.backgroundImage` 的 `url("…")`。
 *
 * 只接受两类：客户端自己生成的 `data:image/...;base64` 缩略图/蒙版，以及**同源**的本站素材 URL
 * （`/api/aifisher/canvas/media/<项目>/<类型>/<文件>`）。LUT 记录里的 referenceUrl 来自库文件，
 * 拼接前不做限制的话，一个带 `") url("https://…` 的 query 就能把 CSS 字符串截断成额外请求。
 * 不合格返回 null，调用方跳过设置背景图（宁可少一张预览）。
 */
function cssBackgroundUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif);base64,[A-Za-z0-9+/=\s]+$/i.test(raw)) {
    return `url("${raw.replace(/\s+/g, '')}")`;
  }
  try {
    const base =
      typeof location !== 'undefined' && location.origin && location.origin !== 'null'
        ? location.origin
        : 'http://localhost';
    const url = new URL(raw, base);
    if (url.origin !== base) return null;
    if (!/^\/api\/aifisher\/canvas\/media\/[^/]+\/(images|videos|audios)\/[^/]+$/.test(url.pathname)) {
      return null;
    }
    const href = url.href;
    if (/["'()\\\s\r\n]/.test(href)) return null;
    return `url("${href}")`;
  } catch {
    return null;
  }
}

export interface CompositorApplyPayload {
  graph: unknown;
  dataUrl: string;
}

export interface OpenCompositorOptions {
  nodeId: string;
  title?: string;
  images: CompositorInputImage[];
  graph?: unknown;
  onApply: (payload: CompositorApplyPayload) => void | Promise<void>;
  onClose?: () => void;
}

const STYLE_ATTR = 'data-fisherai-compositor-style';
/** 曲线编辑器在参数区里的绘制区域（viewBox 单位，CSS 会拉伸到容器宽度）。 */
const CURVE_W = 200;
const CURVE_H = 104;
const CURVE_PAD = 6;
/** 示波器刷新间隔：readPixels 同步，拖滑块时别每帧都读。 */
const SCOPE_INTERVAL_MS = 80;
const SCOPE_MIN_WIDTH = 168;
const SCOPE_MIN_HEIGHT = 132;
const SCOPE_MAX_HEIGHT = 620;
/** 预览至少留这么宽（拖示波器宽度时封顶用）。 */
const PREVIEW_MIN_WIDTH = 240;
const HISTORY_LIMIT = 80;
const PARAM_HISTORY_IDLE_MS = 420;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Electron 桌面端右上角的窗口按钮（titleBarOverlay 画的 − ▢ ✕）盖在网页上，点不到也看不见。 */
export interface WindowControlsOverlayLike {
  visible?: boolean;
  getTitlebarAreaRect?: () => { x: number; width?: number; height?: number } | null | undefined;
  addEventListener?: (type: string, listener: () => void) => void;
}

/**
 * 顶栏右侧要让给系统窗口按钮的宽度（CSS px）。
 *
 * 背景（用户 2026-10-29 报「没有应用按钮啊？」）：DSH 桌面窗口用
 * `titleBarStyle:'hidden' + titleBarOverlay`，Windows 的原生 − ▢ ✕ 是**画在网页上方**的，
 * 任何 z-index 都压不住；调色面板的「保存并退出」正好在右上角，被整个盖住。
 * 所以顶栏右侧要按窗口按钮的宽度留白。
 */
export function compositorTopbarInset(
  userAgent: string,
  overlay?: WindowControlsOverlayLike | null,
  viewportWidth = 0,
): number {
  try {
    const rect = overlay?.getTitlebarAreaRect?.();
    if (overlay?.visible && rect && rect.width && rect.width > 0 && viewportWidth > 0) {
      const inset = viewportWidth - ((rect.x || 0) + rect.width);
      if (inset > 1) return Math.min(240, Math.round(inset));
    }
  } catch {
    /* 老版本没有这个 API：走下面的兜底 */
  }
  return /\bElectron\//.test(userAgent) ? 152 : 0;
}

/**
 * 顶栏要往下让出多少像素（系统标题栏高度）。
 *
 * 背景（用户 2026-10-30 报「上方的按钮点不动」）：DSH 桌面窗口顶上那 40px 是 Windows 的
 * 原生 caption 带 —— 鼠标事件根本不进网页。调色面板的顶栏正好从 y=0 开始，整排按钮都点不动。
 */
export function compositorTitlebarInset(
  userAgent: string,
  overlay?: WindowControlsOverlayLike | null,
): number {
  try {
    const rect = overlay?.getTitlebarAreaRect?.() as { height?: number } | null | undefined;
    if (overlay?.visible && rect && typeof rect.height === 'number' && rect.height > 0) {
      return Math.min(96, Math.round(rect.height));
    }
  } catch {
    /* 老版本没有这个 API：走下面的兜底 */
  }
  return /\bElectron\//.test(userAgent) ? 40 : 0;
}

/** 撤销快照：整份图层文档（含每层蒙版），视图/示波器不进历史。 */
interface LayerSnapshot {
  layers: CompositorLayer[];
}

interface HistoryState {
  past: LayerSnapshot[];
  future: LayerSnapshot[];
  pending: LayerSnapshot | null;
  pendingTimer: number;
  baseline: LayerSnapshot;
}

interface ScopeState {
  kind: ScopeKind;
  visible: boolean;
  image: ScopeImage | null;
  clipShadow: number;
  clipHighlight: number;
  width: number;
  height: number;
}

interface PreviewView {
  zoom: number;
  x: number;
  y: number;
}

interface PanDrag {
  x: number;
  y: number;
  clientX: number;
  clientY: number;
}

interface LayerDrag {
  id: string;
  from: number;
  startY: number;
  moved: boolean;
  rows: HTMLElement[];
}

interface Session {
  options: OpenCompositorOptions;
  slots: ReturnType<typeof inputSlots>;
  doc: LayerDocument;
  /** 最近一次由 doc 生成的节点图（报告 / apply / 引擎共用）。 */
  graph: CompositorGraph;
  selected: string | null;
  root: HTMLElement;
  list: HTMLElement;
  inspector: HTMLElement;
  meta: HTMLElement;
  previewTag: HTMLElement;
  previewEmpty: HTMLElement;
  engine: CompositorEngine | null;
  canvas: HTMLCanvasElement | null;
  size: { width: number; height: number };
  dirty: boolean;
  edited: boolean;
  destroyed: boolean;
  scope: ScopeState;
  preview: PreviewView;
  previewPan: PanDrag | null;
  layerDrag: LayerDrag | null;
  maskMode: boolean;
  maskTarget: string | null;
  frame: number | null;
  onKey: (event: KeyboardEvent) => void;
  toast: (message: string, error?: boolean) => void;
  previousOverflow: string;
  controller: AbortController;
  history: HistoryState;
}

let session: Session | null = null;

/** 当前打开的自绘下拉的关闭函数（同一时刻只允许一个；重绘 / 关面板时收起）。 */
let openSelectPopup: (() => void) | null = null;
const closePopup = (): void => {
  const close = openSelectPopup;
  if (!close) return;
  openSelectPopup = null;
  close();
};

/** 当前开着的遮罩编辑器（同一时刻只允许一个；关面板时一并收起）。 */
let maskEditor: MaskEditor | null = null;

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function ensureStyle(): void {
  if (document.querySelector(`style[${STYLE_ATTR}]`)) return;
  const style = document.createElement('style');
  style.setAttribute(STYLE_ATTR, 'true');
  style.textContent = COMPOSITOR_STYLE;
  document.head.appendChild(style);
}

function isScopeKind(value: unknown): value is ScopeKind {
  return value === 'waveform' || value === 'parade' || value === 'vectorscope';
}

/** 调整层的颜色分类（图层面板左侧那枚小圆点）。 */
const KIND_COLORS: Record<string, string> = {
  颜色: '#d8a45e',
  滤镜: '#9c8be0',
  混合: '#5ec2a0',
  基础: '#8b98ab',
};
const SOURCE_COLOR = '#8fa8bd';

/** 同屏只允许一个调色面板；重复打开视为「切到那个节点」。 */
export function openCompositorEditor(options: OpenCompositorOptions): void {
  if (session) closeCompositorEditor();
  ensureStyle();
  const slots = inputSlots(options.images);
  const doc = normalizeLayerDocument(options.graph, slots);

  const root = document.createElement('div');
  root.className = 'cg-root';
  root.setAttribute('data-fisherai-compositor', 'true');

  // ---- 顶栏 ------------------------------------------------------------
  const topbarOverlay = (navigator as unknown as { windowControlsOverlay?: WindowControlsOverlayLike })
    .windowControlsOverlay;
  const applyTopbarInset = (): void => {
    const inset = compositorTopbarInset(navigator.userAgent, topbarOverlay, window.innerWidth);
    root.style.setProperty('--cg-topbar-right', `${inset}px`);
    root.style.setProperty(
      '--cg-titlebar-top',
      `${compositorTitlebarInset(navigator.userAgent, topbarOverlay)}px`,
    );
  };
  applyTopbarInset();
  try {
    topbarOverlay?.addEventListener?.('geometrychange', applyTopbarInset);
  } catch {
    /* 没有 WCO 事件的环境（浏览器 / 老 Electron）不用管 */
  }

  const top = document.createElement('header');
  top.className = 'cg-top';
  const title = document.createElement('div');
  title.className = 'cg-title';
  title.textContent = options.title ? `调色 · ${options.title}` : '调色 · 合成器';
  const meta = document.createElement('div');
  meta.className = 'cg-meta';
  meta.textContent = '';
  const spacer = document.createElement('div');
  spacer.className = 'cg-spacer';
  const button = (label: string, act: string, primary = false): HTMLButtonElement => {
    const element = document.createElement('button');
    element.className = primary ? 'cg-btn cg-primary' : 'cg-btn';
    element.textContent = label;
    element.dataset.act = act;
    return element;
  };
  const undoButton = button('↶', 'undo');
  undoButton.title = '撤销（Ctrl+Z）';
  undoButton.disabled = true;
  const redoButton = button('↷', 'redo');
  redoButton.title = '重做（Ctrl+Shift+Z / Ctrl+Y）';
  redoButton.disabled = true;
  const scopeButton = button('示波器', 'scopes');
  const cancelButton = button('放弃修改', 'cancel');
  cancelButton.title = '不保存本次调整，直接关闭（需再点一次确认）';
  const applyButton = button('保存并退出', 'apply', true);
  applyButton.title = '保存这张调色结果，并在调色节点后面落一张成品图（Esc 同效）';
  const actions = document.createElement('div');
  actions.className = 'cg-actions';
  actions.append(cancelButton, applyButton);
  top.append(title, meta, spacer, undoButton, redoButton, scopeButton, actions);

  // ---- 预览 + 示波器 ----------------------------------------------------
  const previews = document.createElement('section');
  previews.className = 'cg-previews';
  const previewBox = document.createElement('div');
  previewBox.className = 'cg-preview';
  previewBox.dataset.fisheraiPreview = 'true';
  const previewCanvas = document.createElement('canvas');
  previewCanvas.className = 'cg-preview-canvas';
  const previewHead = document.createElement('div');
  previewHead.className = 'cg-preview-head';
  const previewTag = document.createElement('span');
  previewTag.className = 'cg-preview-label';
  previewTag.textContent = '预览 VIEWER';
  const previewModes = document.createElement('div');
  previewModes.className = 'cg-preview-modes';
  const makeModeButton = (label: string, mode: 'viewer' | 'mask'): HTMLButtonElement => {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'cg-preview-mode';
    element.textContent = label;
    element.dataset.mode = mode;
    return element;
  };
  const viewerModeButton = makeModeButton('预览', 'viewer');
  const maskModeButton = makeModeButton('遮罩', 'mask');
  previewModes.append(viewerModeButton, maskModeButton);
  const previewZoom = document.createElement('span');
  previewZoom.className = 'cg-preview-zoom';
  previewZoom.textContent = '100%';
  previewHead.append(previewTag, previewModes, previewZoom);
  const maskCanvas = document.createElement('canvas');
  maskCanvas.className = 'cg-mask-canvas';
  maskCanvas.style.display = 'none';
  const previewEmpty = document.createElement('div');
  previewEmpty.className = 'cg-preview-empty';
  const previewHint = document.createElement('span');
  previewHint.className = 'cg-preview-hint';
  previewHint.textContent = '滚轮缩放 · 拖动平移 · 双击复位';
  previewBox.append(previewHead, previewCanvas, maskCanvas, previewEmpty, previewHint);

  const scopePanel = document.createElement('aside');
  scopePanel.className = 'cg-scopes';
  const scopeTabs = document.createElement('div');
  scopeTabs.className = 'cg-scope-tabs';
  // 达芬奇的三种图（v1.74 起没有直方图 tab）：波形图 / 分量图 / 矢量图
  for (const [kind, label, hint] of [
    ['waveform', '波形图', '亮度沿画面的分布（达芬奇 Waveform）'],
    ['parade', '分量图', 'R / G / B 三路各自的波形（Parade）'],
    ['vectorscope', '矢量图', '色度落在哪个方向（Vectorscope，带肤色线）'],
  ] as const) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'cg-scope-tab';
    tab.dataset.scope = kind;
    tab.textContent = label;
    tab.title = hint;
    scopeTabs.append(tab);
  }
  const scopeBody = document.createElement('div');
  scopeBody.className = 'cg-scope-body';
  const scopeCanvas = document.createElement('canvas');
  scopeCanvas.className = 'cg-scope-canvas';
  const scopeClip = document.createElement('div');
  scopeClip.className = 'cg-scope-clip';
  const scopeGripX = document.createElement('div');
  scopeGripX.className = 'cg-scope-grip-x';
  scopeGripX.title = '拖动改宽度，双击复位';
  const scopeGripY = document.createElement('div');
  scopeGripY.className = 'cg-scope-grip-y';
  scopeGripY.title = '拖动改高度，双击复位';
  scopeBody.append(scopeCanvas);
  scopePanel.append(scopeTabs, scopeBody, scopeClip, scopeGripX, scopeGripY);
  const previewRow = document.createElement('div');
  previewRow.className = 'cg-preview-row';
  previewRow.append(previewBox, scopePanel);
  previews.append(previewRow);

  // ---- 下半截：左「图层属性 / 调整层属性」两栏、右图层 -------------------
  //
  // 用户 2026-12-13：「左下角的这个属性栏部分我觉得可以分成两部分，左边放图层的属性，
  // 右边放调整层的属性（默认跟着主图层走……）默认左边窄，右边宽。」
  const body = document.createElement('section');
  body.className = 'cg-body';
  const inspector = document.createElement('div');
  inspector.className = 'cg-inspector';
  inspector.dataset.fisheraiInspector = 'true';
  const layerProps = document.createElement('div');
  layerProps.className = 'cg-props cg-props-layer';
  layerProps.dataset.fisheraiProps = 'layer';
  const adjustProps = document.createElement('div');
  adjustProps.className = 'cg-props cg-props-adjust';
  adjustProps.dataset.fisheraiProps = 'adjust';
  inspector.append(layerProps, adjustProps);

  const layersPanel = document.createElement('div');
  layersPanel.className = 'cg-layers';
  const layersHead = document.createElement('div');
  layersHead.className = 'cg-layers-head';
  const layersTitle = document.createElement('span');
  layersTitle.className = 'cg-layers-title';
  layersTitle.textContent = '图层';
  const addButton = document.createElement('button');
  addButton.type = 'button';
  addButton.className = 'cg-btn cg-btn-small cg-primary';
  addButton.textContent = '+ 调整层';
  addButton.dataset.act = 'add';
  addButton.title = '给选中的这张图（图层）加一个调整层';
  const folderButton = document.createElement('button');
  folderButton.type = 'button';
  folderButton.className = 'cg-btn cg-btn-small';
  folderButton.textContent = '＋组';
  folderButton.dataset.act = 'folder';
  folderButton.title =
    '打组：把选中的图层（连同它的调整层）放进一个可折叠的组里；之后把别的图层拖到组名上就能收进去';
  const collapseButton = document.createElement('button');
  collapseButton.type = 'button';
  collapseButton.className = 'cg-btn cg-btn-small cg-icon-btn';
  collapseButton.textContent = '»';
  collapseButton.dataset.act = 'collapse';
  collapseButton.title = '收起图层栈（只留一条竖标签，再点一下展开）';
  layersHead.append(layersTitle, addButton, folderButton, collapseButton);
  const list = document.createElement('div');
  list.className = 'cg-layer-list';
  list.dataset.fisheraiLayers = 'true';
  const layersFoot = document.createElement('div');
  layersFoot.className = 'cg-layers-foot';
  layersFoot.textContent = '拖拽换顺序 · 拖到组名上收进组 · Alt+↑/↓ 也能挪';
  const layersRail = document.createElement('div');
  layersRail.className = 'cg-layers-rail';
  const expandButton = document.createElement('button');
  expandButton.type = 'button';
  expandButton.className = 'cg-rail-expand';
  expandButton.textContent = '«';
  expandButton.dataset.act = 'expand';
  expandButton.title = '展开图层栈';
  const railLabel = document.createElement('span');
  railLabel.className = 'cg-layers-rail-label';
  railLabel.textContent = '图层';
  layersRail.append(expandButton, railLabel);
  layersPanel.append(layersHead, list, layersFoot, layersRail);
  body.append(inspector, layersPanel);

  root.append(top, previews, body);

  const toastElement = document.createElement('div');
  toastElement.className = 'cg-toast';
  root.append(toastElement);

  const restoredScope = doc.scope;
  const scopeState: ScopeState = {
    kind: isScopeKind(restoredScope?.kind) ? restoredScope.kind : 'waveform',
    visible: restoredScope ? restoredScope.visible !== false : true,
    image: null,
    clipShadow: 0,
    clipHighlight: 0,
    width: clamp(Number(restoredScope?.width) || 268, SCOPE_MIN_WIDTH, 900),
    height: clamp(Number(restoredScope?.height) || 0, 0, SCOPE_MAX_HEIGHT),
  };

  const session_: Session = {
    options,
    slots,
    doc: {
      version: 3,
      layers: doc.layers,
      folders: doc.folders ?? [],
      ui: doc.ui ?? {},
      ...(doc.scope ? { scope: doc.scope } : {}),
    },
    graph: { version: 1, nodes: [], edges: [] },
    selected: doc.layers.length ? doc.layers[doc.layers.length - 1]?.id ?? null : null,
    root,
    list,
    inspector,
    meta,
    previewTag,
    previewEmpty,
    engine: null,
    canvas: previewCanvas,
    size: { width: 1024, height: 576 },
    dirty: true,
    edited: false,
    destroyed: false,
    scope: scopeState,
    preview: { zoom: 1, x: 0, y: 0 },
    previewPan: null,
    layerDrag: null,
    maskMode: false,
    maskTarget: null,
    frame: null,
    onKey: () => undefined,
    toast: () => undefined,
    previousOverflow: document.body.style.overflow,
    // 必须用 window 上那份 AbortController：jsdom 的 EventTarget 只认自己的 AbortSignal
    controller: new (window.AbortController ?? AbortController)(),
    history: { past: [], future: [], pending: null, pendingTimer: 0, baseline: { layers: [] } },
  };
  session = session_;
  session_.history.baseline = { layers: JSON.parse(JSON.stringify(doc.layers)) as CompositorLayer[] };
  window.addEventListener('resize', applyTopbarInset, { signal: session_.controller.signal });

  let pendingScope: { target: string; presented: boolean } | null = null;
  let scopeTimer = 0;
  let scopePaintedAt = 0;
  let toastTimer = 0;
  session_.toast = (message: string, error = false) => {
    toastElement.textContent = message;
    toastElement.classList.toggle('cg-error', error);
    toastElement.classList.add('cg-show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastElement.classList.remove('cg-show'), 2200);
  };

  document.body.append(root);
  document.body.style.overflow = 'hidden';

  // ---- 文档 → 节点图 ----------------------------------------------------
  const layersOf = (): CompositorLayer[] => session_.doc.layers;
  const layerById = (id: string | null): CompositorLayer | undefined =>
    id ? layersOf().find((layer) => layer.id === id) : undefined;
  const selectedLayer = (): CompositorLayer | undefined =>
    layerById(session_.selected) ?? layersOf()[layersOf().length - 1];
  const indexOfLayer = (id: string): number => layersOf().findIndex((layer) => layer.id === id);
  const isSource = (layer: CompositorLayer): boolean => layer.kind === 'source';
  /** 调整层 → 它挂的那张源层；源层原样返回。 */
  const sourceOf = (layer: CompositorLayer | undefined): CompositorLayer | undefined => {
    if (!layer) return undefined;
    if (isSource(layer)) return layer;
    return layer.attach ? layerById(layer.attach) : undefined;
  };
  /** 底 → 顶的「源层 + 它的调整层」分组。 */
  const groupsOf = (): LayerGroup[] => groupLayers(layersOf());
  const paramsFor = (layer: CompositorLayer): Record<string, CompositorParamValue> =>
    isSource(layer) ? { ...layer.params } : { ...adjustDefaults(layer.kind as AdjustKind), ...layer.params };
  /** 给色轮这类「按节点取参数」的渲染器用的壳（params 是同一个对象引用）。 */
  const proxyNode = (layer: CompositorLayer): CompositorNode => ({
    id: layer.id,
    kind: isSource(layer) ? 'input' : (layer.kind as CompositorKind),
    x: 0,
    y: 0,
    params: layer.params,
  });

  const rebuild = (): CompositorGraph => {
    const graph = buildGraph(session_.doc, slots);
    session_.graph = graph;
    return graph;
  };

  // ---- 引擎与预览 ------------------------------------------------------
  const initEngines = (): void => {
    try {
      session_.engine = new CompositorEngine(previewCanvas, rebuild());
      session_.engine.setSlots(slots);
      session_.engine.onInvalidate = () => schedule();
    } catch (error) {
      session_.toast(error instanceof CompositorEngineError ? error.message : String(error), true);
    }
  };

  const resolveSize = (): void => {
    const document_ = slots.find((slot) => slot.document)?.document;
    if (document_) {
      session_.size = { width: document_.width, height: document_.height };
      meta.textContent = `${session_.size.width} × ${session_.size.height} · ${layersOf().length} 层`;
      schedule();
      return;
    }
    const first = options.images[0];
    if (!first) return;
    const probe = new Image();
    probe.crossOrigin = 'anonymous';
    probe.onload = () => {
      if (session_ !== session || !probe.naturalWidth || !probe.naturalHeight) return;
      session_.size = { width: probe.naturalWidth, height: probe.naturalHeight };
      meta.textContent = `${session_.size.width} × ${session_.size.height} · ${layersOf().length} 层`;
      schedule();
    };
    probe.onerror = () => undefined;
    probe.src = first.url;
  };

  const schedule = (): void => {
    if (session_ !== session || session_.destroyed) return;
    session_.dirty = true;
    // 先把图层文档翻译成节点图：报告、apply、引擎都读 session_.graph；
    // 没有 WebGL（jsdom）时 evaluateAll 会提前 return，不在这里重建就会读到上一版。
    session_.graph = buildGraph(session_.doc, slots);
    if (session_.frame !== null) return;
    const run = () => {
      session_.frame = null;
      evaluateAll();
    };
    session_.frame =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(run)
        : (window.setTimeout(run, 16) as unknown as number);
  };

  const evaluateAll = (): void => {
    const engine = session_.engine;
    if (!engine) return;
    try {
      const graph = rebuild();
      engine.setGraph(graph);
      engine.setSize(session_.size.width, session_.size.height);
      previewCanvas.width = session_.size.width;
      previewCanvas.height = session_.size.height;
      if (session_.maskMode || maskCanvas.width !== session_.size.width) {
        maskCanvas.width = session_.size.width;
        maskCanvas.height = session_.size.height;
      }
      if (session_.maskMode) maskEditor?.render();
      const target: 'viewer' | 'output' = 'output';
      const connected = graph.edges.some((edge) => edge.toNode === target);
      engine.evaluate(target);
      const presented = connected && engine.present(target);
      if (session_.maskMode) {
        session_.previewTag.textContent = '遮罩 MASK';
        session_.previewTag.classList.remove('cg-live');
        session_.previewEmpty.classList.remove('cg-show');
      } else {
        session_.previewTag.textContent = '预览';
        session_.previewTag.classList.toggle('cg-live', presented);
        session_.previewEmpty.textContent = presented ? '' : '这张图还没渲染出来';
        session_.previewEmpty.classList.toggle('cg-show', !presented);
      }
      if (engine.lastError) session_.toast(engine.lastError, true);
      refreshScopes(target, presented);
      session_.dirty = false;
    } catch (error) {
      session_.toast(error instanceof Error ? error.message : String(error), true);
    }
  };

  // ---- 示波器 ----------------------------------------------------------
  let scopeCss = { width: 264, height: 150 };
  const syncScopeCanvas = (): number => {
    const rect = scopeCanvas.getBoundingClientRect();
    const width = Math.max(96, Math.round(rect.width || scopeCss.width));
    const height = Math.max(72, Math.round(rect.height || scopeCss.height));
    scopeCss = { width, height };
    const dpr = clamp(window.devicePixelRatio || 1, 1, 3);
    const pixelWidth = Math.max(1, Math.round(width * dpr));
    const pixelHeight = Math.max(1, Math.round(height * dpr));
    if (scopeCanvas.width !== pixelWidth) scopeCanvas.width = pixelWidth;
    if (scopeCanvas.height !== pixelHeight) scopeCanvas.height = pixelHeight;
    return dpr;
  };

  const scopeButtons = Array.from(scopeTabs.querySelectorAll<HTMLElement>('[data-scope]'));

  const paintScope = (): void => {
    const state = session_.scope;
    for (const tab of scopeButtons) {
      tab.classList.toggle('cg-scope-active', tab.dataset.scope === state.kind);
    }
    const context = scopeCanvas.getContext('2d');
    if (!context) return;
    if (!state.visible) return;
    if (!state.image) {
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, scopeCanvas.width, scopeCanvas.height);
      scopeClip.textContent = '还没接到图像';
      return;
    }
    const dpr = syncScopeCanvas();
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    const readout = drawScope(context, state.kind, state.image, scopeCss.width, scopeCss.height);
    state.clipShadow = readout.clipShadow;
    state.clipHighlight = readout.clipHighlight;
    const format = (value: number): string => `${(value * 100).toFixed(value > 0.1 ? 0 : 1)}%`;
    scopeClip.textContent = `暗部裁切 ${format(readout.clipShadow)} · 高光裁切 ${format(readout.clipHighlight)}`;
  };

  const applyScopeSize = (): void => {
    const state = session_.scope;
    scopePanel.style.flex = `0 0 ${Math.round(state.width)}px`;
    scopePanel.style.width = `${Math.round(state.width)}px`;
    if (state.height > 0) {
      scopePanel.style.height = `${Math.round(state.height)}px`;
      scopePanel.style.alignSelf = 'flex-start';
    } else {
      scopePanel.style.height = '';
      scopePanel.style.alignSelf = '';
    }
    if (state.visible && state.image) paintScope();
  };

  const refreshScopes = (target: string, presented: boolean): void => {
    if (!session_.scope.visible) return;
    pendingScope = { target, presented };
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const wait = SCOPE_INTERVAL_MS - (now - scopePaintedAt);
    if (wait > 0) {
      if (!scopeTimer) {
        scopeTimer = window.setTimeout(() => {
          scopeTimer = 0;
          runScope();
        }, wait);
      }
      return;
    }
    runScope();
  };

  const runScope = (): void => {
    if (session_ !== session || session_.destroyed) return;
    const pending = pendingScope;
    if (!pending) return;
    const engine = session_.engine;
    scopePaintedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    session_.scope.image = engine && pending.presented ? engine.readScope(pending.target, 256, 160) : null;
    paintScope();
  };

  const applyScopeVisibility = (): void => {
    scopePanel.classList.toggle('cg-scopes-hidden', !session_.scope.visible);
    scopeButton.classList.toggle('cg-active', session_.scope.visible);
    previewRow.classList.toggle('cg-preview-row-wide', !session_.scope.visible);
    if (session_.scope.visible) applyScopeSize();
  };

  let scopeResize: {
    axis: 'x' | 'y';
    startX: number;
    startY: number;
    width: number;
    height: number;
  } | null = null;

  const beginScopeResize = (axis: 'x' | 'y', event: PointerEvent): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = scopePanel.getBoundingClientRect();
    scopeResize = {
      axis,
      startX: event.clientX,
      startY: event.clientY,
      width: rect.width || session_.scope.width,
      height: rect.height || session_.scope.height || 320,
    };
    scopePanel.classList.add('cg-scopes-resizing');
  };

  const updateScopeResize = (event: PointerEvent): void => {
    const drag = scopeResize;
    if (!drag) return;
    const state = session_.scope;
    if (drag.axis === 'x') {
      const row = previewRow.getBoundingClientRect().width || 1200;
      const maxWidth = Math.max(SCOPE_MIN_WIDTH + 60, row - PREVIEW_MIN_WIDTH);
      state.width = clamp(drag.width - (event.clientX - drag.startX), SCOPE_MIN_WIDTH, maxWidth);
    } else {
      state.height = clamp(drag.height + (event.clientY - drag.startY), SCOPE_MIN_HEIGHT, SCOPE_MAX_HEIGHT);
    }
    applyScopeSize();
  };

  const endScopeResize = (): void => {
    if (!scopeResize) return;
    scopeResize = null;
    scopePanel.classList.remove('cg-scopes-resizing');
  };

  const resetScopeSize = (): void => {
    session_.scope.width = 268;
    session_.scope.height = 0;
    applyScopeSize();
    session_.toast('示波器面板已复位');
  };

  scopeGripX.addEventListener('pointerdown', (event) => beginScopeResize('x', event));
  scopeGripY.addEventListener('pointerdown', (event) => beginScopeResize('y', event));
  scopeGripX.addEventListener('dblclick', resetScopeSize);
  scopeGripY.addEventListener('dblclick', resetScopeSize);

  // ---- 预览的缩放 / 平移 ------------------------------------------------
  const applyPreviewView = (): void => {
    const { zoom, x, y } = session_.preview;
    const transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    previewCanvas.style.transformOrigin = '0 0';
    previewCanvas.style.transform = transform;
    maskCanvas.style.transformOrigin = '0 0';
    maskCanvas.style.transform = transform;
    previewZoom.textContent = `${Math.round(zoom * 100)}%`;
  };

  const resetPreviewView = (): void => {
    session_.preview = { zoom: 1, x: 0, y: 0 };
    applyPreviewView();
  };

  const onPreviewWheel = (event: WheelEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    const previous = session_.preview.zoom;
    const next = clamp(previous * Math.exp(-event.deltaY * 0.0015), 0.2, 8);
    if (next === previous) return;
    const rect = previewBox.getBoundingClientRect();
    const cursorX = event.clientX - rect.left;
    const cursorY = event.clientY - rect.top;
    const worldX = (cursorX - session_.preview.x) / previous;
    const worldY = (cursorY - session_.preview.y) / previous;
    session_.preview = { zoom: next, x: cursorX - worldX * next, y: cursorY - worldY * next };
    applyPreviewView();
  };

  const onPreviewPointerDown = (event: PointerEvent): void => {
    // 图层变换工具激活时：左键 = 确认、右键 = 取消并复原（用户 2026-12-13），都不再平移预览
    if (layerTool) {
      event.preventDefault();
      event.stopPropagation();
      if (event.button === 0 || event.button === 2) finishLayerTool(event.button === 0);
      return;
    }
    if (event.button !== 0 && event.button !== 1) return;
    event.preventDefault();
    session_.previewPan = {
      x: session_.preview.x,
      y: session_.preview.y,
      clientX: event.clientX,
      clientY: event.clientY,
    };
    previewBox.classList.add('cg-preview-panning');
    previewBox.setPointerCapture?.(event.pointerId);
  };

  // ---- 自绘下拉（原生 select 的弹层是系统白板，CSS 够不着）----------------
  interface DropdownOption {
    value: string;
    label: string;
  }
  const createDropdown = (
    options_: readonly DropdownOption[],
    current: string,
    onChange: (value: string) => void,
    extraClass = '',
  ): HTMLElement => {
    const wrapper = document.createElement('div');
    wrapper.className = `cg-select ${extraClass}`.trim();
    const selectButton = document.createElement('button');
    selectButton.type = 'button';
    selectButton.className = 'cg-select-button';
    const label = document.createElement('span');
    label.className = 'cg-select-label';
    const caret = document.createElement('span');
    caret.className = 'cg-select-caret';
    selectButton.append(label, caret);
    wrapper.append(selectButton);

    let value = current;
    const paint = (): void => {
      const option = options_.find((entry) => entry.value === value);
      label.textContent = option?.label ?? value;
      selectButton.title = option?.label ?? value;
    };
    paint();

    let close: (() => void) | null = null;
    const openList = (): void => {
      closePopup();
      const listElement = document.createElement('div');
      listElement.className = 'cg-select-list';
      const rows: HTMLElement[] = [];
      let active = Math.max(0, options_.findIndex((entry) => entry.value === value));
      const paintActive = (): void => {
        rows.forEach((row, index) => row.classList.toggle('cg-active', index === active));
      };
      options_.forEach((option, index) => {
        const row = document.createElement('div');
        row.className = 'cg-select-option';
        if (option.value === value) row.classList.add('cg-selected');
        const check = document.createElement('span');
        check.className = 'cg-select-check';
        check.textContent = option.value === value ? '✓' : '';
        const text = document.createElement('span');
        text.textContent = option.label;
        row.append(check, text);
        row.addEventListener('pointerdown', (event) => event.stopPropagation());
        row.addEventListener('click', (event) => {
          event.stopPropagation();
          choose(option.value);
        });
        row.addEventListener('pointerenter', () => {
          active = index;
          paintActive();
        });
        rows.push(row);
        listElement.append(row);
      });
      const rect = selectButton.getBoundingClientRect();
      const width = Math.max(132, Math.round(rect.width));
      listElement.style.width = `${width}px`;
      document.body.append(listElement);
      const margin = 8;
      const listHeight = Math.max(listElement.getBoundingClientRect().height, listElement.scrollHeight, 120);
      const left = Math.min(Math.max(margin, rect.left), window.innerWidth - width - margin);
      let top_ = rect.bottom + 4;
      if (top_ + listHeight > window.innerHeight - margin) {
        const above = rect.top - listHeight - 4;
        top_ = above >= margin ? above : Math.max(margin, window.innerHeight - listHeight - margin);
      }
      listElement.style.left = `${Math.round(left)}px`;
      listElement.style.top = `${Math.round(top_)}px`;
      paintActive();

      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          const step = event.key === 'ArrowDown' ? 1 : -1;
          active = (active + step + options_.length) % options_.length;
          paintActive();
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          const option = options_[active];
          if (option) choose(option.value);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closePopup();
        }
      };
      const onOutside = (event: PointerEvent): void => {
        const target = event.target as Node | null;
        if (!target) return;
        if (listElement.contains(target) || wrapper.contains(target)) return;
        closePopup();
      };
      document.addEventListener('keydown', onKey, true);
      document.addEventListener('pointerdown', onOutside, true);

      close = () => {
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('pointerdown', onOutside, true);
        listElement.remove();
        wrapper.classList.remove('cg-open');
        openSelectPopup = null;
        close = null;
      };
      openSelectPopup = close;
      wrapper.classList.add('cg-open');
    };
    const choose = (next: string): void => {
      const changed = next !== value;
      value = next;
      paint();
      closePopup();
      if (changed) onChange(next);
    };
    selectButton.addEventListener('pointerdown', (event) => event.stopPropagation());
    selectButton.addEventListener('click', (event) => {
      event.stopPropagation();
      if (close) {
        closePopup();
        return;
      }
      openList();
    });
    selectButton.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        if (!close) openList();
      }
    });
    return wrapper;
  };

  // ---- 撤销 / 重做 ------------------------------------------------------
  const cloneSnapshot = (): LayerSnapshot =>
    JSON.parse(JSON.stringify({ layers: layersOf() })) as LayerSnapshot;
  const signature = (value: LayerSnapshot): string => JSON.stringify(value.layers);
  const sameHistory = (a: LayerSnapshot, b: LayerSnapshot): boolean => signature(a) === signature(b);
  const refreshHistoryButtons = (): void => {
    const history = session_.history;
    undoButton.disabled = !history.past.length && !history.pending;
    redoButton.disabled = !history.future.length;
  };
  const pushHistory = (before: LayerSnapshot): void => {
    const history = session_.history;
    history.past.push(before);
    if (history.past.length > HISTORY_LIMIT) history.past.shift();
    history.future = [];
    refreshHistoryButtons();
  };
  const flushPendingHistory = (): void => {
    const history = session_.history;
    if (history.pendingTimer) {
      window.clearTimeout(history.pendingTimer);
      history.pendingTimer = 0;
    }
    const before = history.pending;
    history.pending = null;
    if (!before) return;
    if (sameHistory(before, cloneSnapshot())) {
      refreshHistoryButtons();
      return;
    }
    pushHistory(before);
  };
  const rememberParamEdit = (): void => {
    const history = session_.history;
    if (!history.pending) history.pending = cloneSnapshot();
    if (history.pendingTimer) window.clearTimeout(history.pendingTimer);
    history.pendingTimer = window.setTimeout(() => {
      history.pendingTimer = 0;
      flushPendingHistory();
    }, PARAM_HISTORY_IDLE_MS);
    refreshHistoryButtons();
  };
  const commitHistory = (before: LayerSnapshot): void => {
    flushPendingHistory();
    if (sameHistory(before, cloneSnapshot())) {
      refreshHistoryButtons();
      return;
    }
    pushHistory(before);
  };
  const restoreSnapshot = (snapshot: LayerSnapshot): void => {
    const copy = JSON.parse(JSON.stringify(snapshot)) as LayerSnapshot;
    session_.doc.layers = copy.layers;
    const known = new Set(copy.layers.map((layer) => layer.id));
    if (session_.selected && !known.has(session_.selected)) {
      session_.selected = copy.layers[copy.layers.length - 1]?.id ?? null;
    }
    session_.edited = !sameHistory(session_.history.baseline, cloneSnapshot());
    session_.dirty = true;
    renderLayers();
    renderInspector();
    rebuild();
    schedule();
    refreshHistoryButtons();
  };
  const undoGraph = (): void => {
    flushPendingHistory();
    const entry = session_.history.past.pop();
    if (!entry) {
      session_.toast('没有可以撤销的改动了');
      return;
    }
    session_.history.future.push(cloneSnapshot());
    restoreSnapshot(entry);
    session_.toast(`已撤销 · 还能撤销 ${session_.history.past.length} 步`);
  };
  const redoGraph = (): void => {
    flushPendingHistory();
    const entry = session_.history.future.pop();
    if (!entry) {
      session_.toast('没有可以重做的改动了');
      return;
    }
    session_.history.past.push(cloneSnapshot());
    if (session_.history.past.length > HISTORY_LIMIT) session_.history.past.shift();
    restoreSnapshot(entry);
    session_.toast(`已重做 · 还能重做 ${session_.history.future.length} 步`);
  };

  // ---- 层编辑 ----------------------------------------------------------
  const selectLayer = (id: string | null): void => {
    session_.selected = id;
    if (session_.maskMode) {
      const layer = layerById(id);
      if (!layer?.mask) exitMaskMode();
      else {
        session_.maskTarget = id;
        maskEditor?.reload();
      }
    }
    renderLayers();
    renderInspector();
  };

  /** 改一个层参数（拖动中连续调用，不重建 DOM，免得滑块断拖）。 */
  const setLayerParam = (layer: CompositorLayer, key: string, value: CompositorParamValue): void => {
    rememberParamEdit();
    // 就地改：色轮那里拿着的是 layer.params 这个对象的引用（paramsOf(proxyNode)），
    // 换成新对象后它会一直读到旧值（拖第二下就不动了）。
    layer.params[key] = value;
    session_.edited = true;
    schedule();
  };

  const setLayerOpacity = (layer: CompositorLayer, value: number): void => {
    rememberParamEdit();
    layer.opacity = clamp(value, 0, 1);
    session_.edited = true;
    const op = list.querySelector<HTMLElement>(
      `.cg-layer[data-layer-id="${cssEscape(layer.id)}"] .cg-layer-op`,
    );
    if (op) op.textContent = `${Math.round(layer.opacity * 100)}%`;
    schedule();
  };

  const toggleLayerVisible = (layer: CompositorLayer): void => {
    const before = cloneSnapshot();
    layer.visible = layer.visible === false;
    session_.edited = true;
    renderLayers();
    renderInspector();
    commitHistory(before);
    schedule();
  };

  /** 右栏现在编辑哪个调整层：选中源层时用它记住「01 的调整层」是哪一个（v1.137）。 */
  const adjustPick: Record<string, string> = {};
  /** 从右栏的「＋」加调整层时保持选中源层（不要跳到新加的那层）。 */
  let addMenuKeepSelection = false;

  const addLayer = (kind: AdjustKind): void => {
    const target = sourceOf(selectedLayer()) ?? groupsOf()[groupsOf().length - 1]?.source;
    if (!target) {
      session_.toast('先在右边选一张图，再给它加调整层', true);
      return;
    }
    const before = cloneSnapshot();
    const layer = createAdjustLayer(kind, target.id);
    // 插到这一组最后一条调整层后面；组里还没有调整层就紧跟源层
    const groupAdjusts = adjustsOf(layersOf(), target.id);
    const anchor = groupAdjusts[groupAdjusts.length - 1] ?? target;
    const at = Math.max(0, indexOfLayer(anchor.id)) + 1;
    layersOf().splice(Math.min(layersOf().length, at), 0, layer);
    if (addMenuKeepSelection) {
      // 从「01 的调整层」那一栏加的：左边继续停在 01，右边切到新加的这层
      adjustPick[target.id] = layer.id;
      addMenuKeepSelection = false;
    } else {
      session_.selected = layer.id;
    }
    session_.edited = true;
    renderLayers();
    renderInspector();
    commitHistory(before);
    schedule();
    session_.toast(`已给「${target.name}」加「${layer.name}」`);
  };

  const removeLayer = (id: string): void => {
    const target = layerById(id);
    if (!target) return;
    const before = cloneSnapshot();
    const doomed = new Set<string>([id]);
    // 删源层 = 连着它自己的调整层一起删（组删除）
    if (isSource(target)) {
      for (const adjust of adjustsOf(layersOf(), target.id)) doomed.add(adjust.id);
    }
    session_.doc.layers = layersOf().filter((layer) => !doomed.has(layer.id));
    if (!layersOf().length) layersOf().push(...defaultLayers(slots));
    // 组空了就一起收掉（不留一个空文件夹在列表底下）
    if (session_.doc.folders?.length) {
      const alive = new Set(
        layersOf().flatMap((layer) => (layer.folder ? [layer.folder] : [])),
      );
      session_.doc.folders = session_.doc.folders.filter((folder) => alive.has(folder.id));
    }
    if (!layerById(session_.selected)) {
      session_.selected =
        sourceOf(target)?.id ??
        layersOf().find((layer) => isSource(layer))?.id ??
        layersOf()[layersOf().length - 1]?.id ??
        null;
    }
    session_.edited = true;
    renderLayers();
    renderInspector();
    commitHistory(before);
    schedule();
  };

  /** 把一整组（源层 + 它的调整层）挪到第 to 个组的位置。 */
  const moveGroup = (sourceId: string, to: number): void => {
    const groups = groupsOf();
    const from = groups.findIndex((group) => group.source.id === sourceId);
    if (from < 0) return;
    if (to < 0 || to >= groups.length || to === from) return;
    const before = cloneSnapshot();
    session_.doc.layers = moveSourceGroup(layersOf(), from, to);
    session_.edited = true;
    renderLayers();
    commitHistory(before);
    schedule();
  };

  /** 调整层在自己的组里往上/往下挪一格。 */
  const moveAdjust = (adjustId: string, direction: -1 | 1): void => {
    const groups = groupsOf();
    const group = groups.find((item) => item.adjusts.some((adjust) => adjust.id === adjustId));
    if (!group) return;
    const from = group.adjusts.findIndex((adjust) => adjust.id === adjustId);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= group.adjusts.length) return;
    const next = [...group.adjusts];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    const before = cloneSnapshot();
    session_.doc.layers = flattenGroups(
      groups.map((item) => (item === group ? { ...item, adjusts: next } : item)),
    );
    session_.edited = true;
    renderLayers();
    commitHistory(before);
    schedule();
  };

  // ---- 组（文件夹）与图层栈收纳（v1.137）-------------------------------
  const folderLabel = (): string => {
    const folders = session_.doc.folders ?? [];
    const taken = new Set(folders.map((folder) => folder.name));
    let index = folders.length + 1;
    while (taken.has(`组 ${index}`)) index += 1;
    return `组 ${index}`;
  };

  /** 「＋组」：把选中的图层（调整层就跟着它的源层）放进一个新建的可折叠组里。 */
  const addFolder = (): void => {
    const layer = selectedLayer();
    if (!layer) {
      session_.toast('先选一个图层，再打组', true);
      return;
    }
    const owner = sourceOf(layer);
    if (!owner) {
      session_.toast('这一层还没有归属的图，没法打组', true);
      return;
    }
    const before = cloneSnapshot();
    if (!session_.doc.folders) session_.doc.folders = [];
    const folder = createFolder(folderLabel());
    session_.doc.folders.push(folder);
    owner.folder = folder.id;
    session_.edited = true;
    renderLayers();
    commitHistory(before);
    schedule();
    session_.toast(`已把「${owner.name}」收进「${folder.name}」· 把别的图层拖到组名上也能放进来`);
  };

  const toggleFolder = (folderId: string): void => {
    const folder = (session_.doc.folders ?? []).find((item) => item.id === folderId);
    if (!folder) return;
    folder.collapsed = folder.collapsed !== true;
    renderLayers();
  };

  const removeFolder = (folderId: string): void => {
    const folders = session_.doc.folders ?? [];
    const folder = folders.find((item) => item.id === folderId);
    if (!folder) return;
    const before = cloneSnapshot();
    for (const layer of layersOf()) {
      if (layer.folder === folderId) delete layer.folder;
    }
    session_.doc.folders = folders.filter((item) => item.id !== folderId);
    session_.edited = true;
    renderLayers();
    commitHistory(before);
    session_.toast(`已解散「${folder.name}」（图层都还在）`);
  };

  /** 双击组名就地改名（Esc 取消、回车或失焦保存）。 */
  const renameFolder = (folder: LayerFolder, label: HTMLElement): void => {
    if (label.querySelector('input')) return;
    const input = document.createElement('input');
    input.className = 'cg-folder-rename';
    input.value = folder.name;
    input.setAttribute('aria-label', '组名');
    label.textContent = '';
    label.append(input);
    input.focus({ preventScroll: true });
    input.select?.();
    let done = false;
    const finish = (save: boolean): void => {
      if (done) return;
      done = true;
      const next = input.value.trim();
      if (save && next) {
        folder.name = next;
        session_.edited = true;
      }
      renderLayers();
    };
    input.addEventListener('pointerdown', (event) => event.stopPropagation());
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  };

  /**
   * 图层栈收起来（只留一条 36px 的竖标签）。
   *
   * 用户 2026-12-13：「右侧图层做成可收纳的方式」——调色时光看预览和滑块，
   * 图层栈占着 268px 太浪费；收起来以后宽度全给调整层参数。
   */
  const applyLayersCollapsed = (): void => {
    if (!session_.doc.ui) session_.doc.ui = {};
    const collapsed = session_.doc.ui.layersCollapsed === true;
    layersPanel.classList.toggle('cg-collapsed', collapsed);
    railLabel.textContent = `图层 · ${layersOf().length}`;
  };

  const toggleLayersCollapsed = (next?: boolean): void => {
    if (!session_.doc.ui) session_.doc.ui = {};
    session_.doc.ui.layersCollapsed =
      typeof next === 'boolean' ? next : session_.doc.ui.layersCollapsed !== true;
    applyLayersCollapsed();
  };

  // ---- 遮罩（每层一份；在预览里直接画）----------------------------------
  const maskBaseImageUrl = (): string | null => {
    // 垫在这场遮罩所属图层下面的那张（这组之前所有组合成后的样子），拿不到就退回第一个上游图
    const layer = layerById(session_.maskTarget);
    const owner = sourceOf(layer);
    const groups = groupsOf();
    const groupIndex = owner ? groups.findIndex((group) => group.source.id === owner.id) : 0;
    const engine = session_.engine;
    if (engine && groupIndex > 0) {
      try {
        const below = buildGraph(
          { version: 3, layers: flattenGroups(groups.slice(0, groupIndex)) },
          slots,
        );
        engine.setGraph(below);
        engine.setSize(session_.size.width, session_.size.height);
        engine.evaluate('output');
        const url = engine.exportDataUrl('output');
        schedule();
        if (url) return url;
      } catch {
        schedule();
      }
    }
    return slots[0]?.url ?? null;
  };

  const rasterizeMask = (mask: CompositorMask): string | null => {
    const { width: W, height: H } = maskCanvasSize(session_.size.width, session_.size.height);
    const closedShapes = mask.shapes
      .map((shape) => ({
        smooth: shapeIsSmooth(shape.kind),
        points: splineFromParam(shape.points).map((point) => ({ x: point.x * W, y: point.y * H })),
        closed: shape.closed,
      }))
      .filter((shape) => shape.closed && shape.points.length >= 3);
    const paintLayer = cachedMaskPaint(mask);
    if (!closedShapes.length && !paintLayer) {
      if (mask.paint) {
        void decodeMaskPaint(mask).then((decoded) => {
          if (decoded && session === session_) updateMaskLayer(mask);
        });
      }
      return null;
    }
    const shape = document.createElement('canvas');
    shape.width = W;
    shape.height = H;
    let sctx: CanvasRenderingContext2D | null = null;
    try {
      sctx = shape.getContext('2d');
    } catch {
      sctx = null;
    }
    if (!sctx) return null;
    if (closedShapes.length) {
      sctx.fillStyle = '#fff';
      for (const item of closedShapes) {
        traceMaskOutline(sctx, item.points, { closed: true, smooth: item.smooth });
        sctx.fill();
      }
    }
    const out = document.createElement('canvas');
    out.width = W;
    out.height = H;
    let octx: CanvasRenderingContext2D | null = null;
    try {
      octx = out.getContext('2d');
    } catch {
      octx = null;
    }
    if (!octx) return null;
    octx.fillStyle = '#000';
    octx.fillRect(0, 0, W, H);
    const blur = featherPixels(mask.feather, W);
    octx.filter = blur > 0.4 ? `blur(${blur}px)` : 'none';
    octx.drawImage(shape, 0, 0);
    octx.filter = 'none';
    if (paintLayer) octx.drawImage(paintLayer, 0, 0, W, H);
    return out.toDataURL('image/png');
  };

  /** 写回一份蒙版：栅格化 + 重生成节点图。`mask` 带 id 表示找那一层。 */
  const updateMaskLayer = (mask: CompositorMask): void => {
    const layer = layersOf().find((item) => item.mask && item.mask.id === mask.id);
    if (!layer) return;
    layer.mask = mask;
    layer.maskRev = (layer.maskRev ?? 0) + 1;
    const image = rasterizeMask(mask);
    if (image) layer.maskImage = image;
    session_.edited = true;
    rebuild();
    renderLayers();
    renderMaskCard();
    schedule();
  };

  const ensureLayerMask = (layer: CompositorLayer): CompositorMask => {
    if (layer.mask) return layer.mask;
    const before = cloneSnapshot();
    const mask = createLayerMask(layer);
    layer.mask = mask;
    layer.maskRev = (layer.maskRev ?? 0) + 1;
    layer.maskImage = rasterizeMask(mask) ?? undefined;
    session_.edited = true;
    commitHistory(before);
    rebuild();
    return mask;
  };

  const ensureMaskEditor = (): MaskEditor => {
    if (maskEditor && maskEditor.element.isConnected) return maskEditor;
    maskEditor?.destroy();
    maskEditor = createMaskEditor({
      host: previewBox,
      canvas: maskCanvas,
      size: () => ({
        width: session_.size.width || 1024,
        height: session_.size.height || 576,
      }),
      mask: () => layerById(session_.maskTarget)?.mask,
      update: (mask) => updateMaskLayer(mask),
      baseImageUrl: () => maskBaseImageUrl(),
      changed: () => {
        renderLayers();
        schedule();
      },
      // 工具栏里的「反相」：只改 layer.mask.invert（语义翻转），形状与画笔层原样保留。
      toggleInvert: () => {
        const layer = layerById(session_.maskTarget);
        if (!layer?.mask) return;
        const before = cloneSnapshot();
        layer.mask.invert = layer.mask.invert !== true;
        session_.edited = true;
        rebuild();
        renderLayers();
        renderMaskCard();
        commitHistory(before);
        schedule();
      },
      toast: (message, error) => session_.toast(message, error),
      exit: () => exitMaskMode(),
    });
    previewBox.append(maskEditor.element);
    return maskEditor;
  };

  const applyMaskMode = (): void => {
    const on = session_.maskMode;
    previewBox.classList.toggle('cg-preview-mask', on);
    maskCanvas.style.display = on ? 'block' : 'none';
    viewerModeButton.classList.toggle('cg-active', !on);
    maskModeButton.classList.toggle('cg-active', on);
    if (on) {
      previewTag.textContent = '遮罩 MASK';
      previewTag.classList.remove('cg-live');
      previewEmpty.classList.remove('cg-show');
    } else {
      previewTag.textContent = '预览';
    }
  };

  const enterMaskMode = (layerId?: string): void => {
    const layer = layerById(layerId ?? session_.selected);
    if (!layer) {
      session_.toast('先在右边点一层，再给它加蒙版', true);
      return;
    }
    ensureLayerMask(layer);
    const wasOn = session_.maskMode;
    const changed = session_.maskTarget !== layer.id;
    session_.selected = layer.id;
    session_.maskTarget = layer.id;
    session_.maskMode = true;
    renderLayers();
    renderInspector();
    const editor = ensureMaskEditor();
    if (session_.size.width > 0 && session_.size.height > 0) {
      maskCanvas.width = session_.size.width;
      maskCanvas.height = session_.size.height;
    }
    editor.activate?.();
    if (wasOn && changed) editor.reload?.();
    applyMaskMode();
    session_.toast('在预览上画：左键加点 / 拖控制点、Shift+A 加圆或方、B 画笔');
  };

  const exitMaskMode = (): void => {
    if (!session_.maskMode) return;
    session_.maskMode = false;
    maskEditor?.deactivate?.();
    applyMaskMode();
    renderLayers();
    renderInspector();
    schedule();
  };

  // ---- 图层列表 --------------------------------------------------------
  const kindColor = (layer: CompositorLayer): string => {
    if (isSource(layer)) return SOURCE_COLOR;
    const spec = specOf(layer.kind as CompositorKind);
    return KIND_COLORS[spec.category] ?? '#8b98ab';
  };

  const layerRow = (layer: CompositorLayer): HTMLElement => {
    const row = document.createElement('div');
    row.className = 'cg-layer';
    if (!isSource(layer)) row.classList.add('cg-layer-adjust');
    row.dataset.layerId = layer.id;
    row.tabIndex = 0;
    if (layer.id === session_.selected) row.classList.add('cg-active');
    if (layer.mask) row.classList.add('cg-has-mask');
    const owner = isSource(layer) ? undefined : sourceOf(layer);
    if (owner) row.dataset.attach = owner.id;

    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'cg-layer-eye';
    eye.dataset.layerEye = layer.id;
    eye.textContent = layer.visible === false ? '○' : '●';
    eye.title = layer.visible === false ? '显示这一层' : '隐藏这一层';
    eye.classList.toggle('cg-off', layer.visible === false);

    const dot = document.createElement('span');
    dot.className = 'cg-layer-dot';
    dot.style.background = kindColor(layer);

    const name = document.createElement('span');
    name.className = 'cg-layer-name';
    name.textContent = layer.name;
    const description = isSource(layer)
      ? `原片（上游第 ${(layer.port ?? 0) + 1} 张）`
      : owner
        ? `${adjustLabel(layer.kind as AdjustKind)} · 只作用于「${owner.name}」`
        : `${adjustLabel(layer.kind as AdjustKind)} · 没有归属`;
    name.title = description;

    const op = document.createElement('span');
    op.className = 'cg-layer-op';
    op.textContent = `${Math.round(clamp(layer.opacity, 0, 1) * 100)}%`;

    row.append(eye, dot, name);

    if (layer.mask) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'cg-layer-chip';
      chip.dataset.layerMask = layer.id;
      chip.textContent = '蒙版';
      chip.title = '编辑这一层的蒙版（在预览里直接画）';
      row.append(chip);
    }

    row.append(op);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'cg-layer-del';
    del.dataset.layerDel = layer.id;
    del.textContent = '×';
    del.title = isSource(layer) ? '删除这一层（连同它的调整层）' : '删除这个调整层';
    row.append(del);

    eye.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleLayerVisible(layer);
    });
    del.addEventListener('click', (event) => {
      event.stopPropagation();
      removeLayer(layer.id);
    });
    const chip = row.querySelector<HTMLElement>('[data-layer-mask]');
    chip?.addEventListener('click', (event) => {
      event.stopPropagation();
      selectLayer(layer.id);
      enterMaskMode(layer.id);
    });
    row.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement).closest('button')) return;
      selectLayer(layer.id);
      session_.layerDrag = {
        id: layer.id,
        from: indexOfLayer(layer.id),
        startY: event.clientY,
        moved: false,
        rows: Array.from(list.querySelectorAll<HTMLElement>('.cg-layer')),
      };
    });
    row.addEventListener('keydown', (event) => {
      if (!event.altKey) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      event.stopPropagation();
      const direction: -1 | 1 = event.key === 'ArrowUp' ? 1 : -1;
      if (isSource(layer)) {
        const groups = groupsOf();
        const index = groups.findIndex((group) => group.source.id === layer.id);
        if (index >= 0) moveGroup(layer.id, index + direction);
      } else {
        moveAdjust(layer.id, direction);
      }
    });
    return row;
  };

  /* ---------------- 组（文件夹，v1.137） ---------------- */

  /** 组标题行：折叠箭头 / 名字（双击改名）/ 成员数 / 解组。 */
  const folderRow = (folder: LayerFolder): HTMLElement => {
    const row = document.createElement('div');
    row.className = 'cg-folder';
    row.dataset.folderId = folder.id;
    row.tabIndex = 0;
    const chevron = document.createElement('button');
    chevron.type = 'button';
    chevron.className = 'cg-folder-chevron';
    chevron.dataset.folderToggle = folder.id;
    chevron.textContent = folder.collapsed ? '▸' : '▾';
    chevron.title = folder.collapsed ? '展开这个组' : '收起这个组';
    const name = document.createElement('span');
    name.className = 'cg-folder-name';
    name.textContent = folder.name;
    name.title = '双击改名字';
    const count = document.createElement('span');
    count.className = 'cg-folder-count';
    count.textContent = String(folderMemberCount(layersOf(), folder.id));
    const ungroup = document.createElement('button');
    ungroup.type = 'button';
    ungroup.className = 'cg-folder-ungroup';
    ungroup.dataset.folderUngroup = folder.id;
    ungroup.textContent = '解组';
    ungroup.title = '解散这个组（里面的图层都留着，只是不再收在组里）';
    row.append(chevron, name, count, ungroup);
    chevron.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleFolder(folder.id);
    });
    ungroup.addEventListener('click', (event) => {
      event.stopPropagation();
      removeFolder(folder.id);
    });
    name.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      renameFolder(folder, name);
    });
    // 组标题本身不参与拖拽，但它是「拖进来收编」的落点（见 finishLayerDrag）
    row.addEventListener('pointerdown', (event) => {
      if (event.button === 0) event.stopPropagation();
    });
    return row;
  };

  const renderLayers = (): void => {
    list.textContent = '';
    const groups = [...groupsOf()].reverse();
    const folders = session_.doc.folders ?? [];
    const emitted = new Set<string>();
    for (const group of groups) {
      const folder = folderOf(folders, group.source);
      if (folder) {
        if (!emitted.has(folder.id)) {
          emitted.add(folder.id);
          list.append(folderRow(folder));
        }
        if (folder.collapsed) continue;
      }
      const sourceRow = layerRow(group.source);
      if (folder) sourceRow.classList.add('cg-indent-1');
      list.append(sourceRow);
      for (const adjust of [...group.adjusts].reverse()) {
        const adjustRow = layerRow(adjust);
        if (folder) adjustRow.classList.add('cg-indent-2');
        list.append(adjustRow);
      }
    }
    // 空组：放在列表最下面，方便往里拖（新建组后先选层再拖，或者直接 +组）
    for (const folder of folders) {
      if (emitted.has(folder.id)) continue;
      const row = folderRow(folder);
      row.classList.add('cg-folder-empty');
      list.append(row);
    }
    railLabel.textContent = `图层 · ${layersOf().length}`;
  };

  /** 鼠标落点在哪个组标题上（返回组 id；不在组标题上返回空串）。 */
  const folderRowAt = (clientY: number): string => {
    for (const row of Array.from(list.querySelectorAll<HTMLElement>('.cg-folder'))) {
      const rect = row.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) return row.dataset.folderId ?? '';
    }
    return '';
  };

  const finishLayerDrag = (event: PointerEvent): void => {
    const drag = session_.layerDrag;
    if (!drag) return;
    session_.layerDrag = null;
    for (const row of drag.rows) row.classList.remove('cg-dragging', 'cg-drop');
    if (!drag.moved) return;
    const dragged = layerById(drag.id);
    if (!dragged) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>('.cg-layer'));
    let hoverRow: HTMLElement | null = null;
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (event.clientY < rect.top + rect.height / 2) {
        hoverRow = row;
        break;
      }
    }
    const hoverLayer = hoverRow ? layerById(hoverRow.dataset.layerId ?? '') : undefined;
    if (isSource(dragged)) {
      // 落点决定它在哪个组：组标题上 = 收进这个组；图层行上 = 跟那一行同组；空白 = 移出组
      const folderHit = folderRowAt(event.clientY);
      const nextFolder = folderHit || sourceOf(hoverLayer)?.folder || '';
      if ((dragged.folder ?? '') !== nextFolder) {
        const before = cloneSnapshot();
        if (nextFolder) dragged.folder = nextFolder;
        else delete dragged.folder;
        session_.edited = true;
        renderLayers();
        commitHistory(before);
        schedule();
        if (folderHit || !hoverLayer) return;
      }
      // 源层：整组挪位（目标 = 鼠标下方那一行所属的源层）
      const hoverSource = sourceOf(hoverLayer);
      const groups = groupsOf();
      const to = hoverSource
        ? Math.max(0, groups.findIndex((group) => group.source.id === hoverSource.id))
        : 0;
      moveGroup(dragged.id, to);
      return;
    }
    // 调整层：只在自己的组里换顺序
    const group = groupsOf().find((item) => item.adjusts.some((adjust) => adjust.id === dragged.id));
    if (!group || !hoverLayer || isSource(hoverLayer) || hoverLayer.attach !== dragged.attach) return;
    if (hoverLayer.id === dragged.id) return;
    const visuals = [...group.adjusts].reverse();
    const fromVisual = visuals.findIndex((adjust) => adjust.id === dragged.id);
    const toVisual = visuals.findIndex((adjust) => adjust.id === hoverLayer.id);
    if (fromVisual < 0 || toVisual < 0) return;
    const remaining = group.adjusts.filter((adjust) => adjust.id !== dragged.id);
    const targetIndex = Math.max(0, Math.min(remaining.length, remaining.length - 1 - toVisual));
    remaining.splice(targetIndex, 0, dragged);
    const before = cloneSnapshot();
    session_.doc.layers = flattenGroups(
      groupsOf().map((item) => (item === group ? { ...item, adjusts: remaining } : item)),
    );
    session_.edited = true;
    renderLayers();
    commitHistory(before);
    schedule();
  };

  // ---- 预览里的图层变换工具（G / R / S + X/Y 锁轴，v1.135）---------------
  interface LayerToolState {
    mode: 'move' | 'rotate' | 'scale';
    layerId: string;
    axis: 'x' | 'y' | null;
    coords: 'global' | 'local';
    start: { translateX: number; translateY: number; scale: number; rotation: number };
    startPointer: { x: number; y: number };
    before: LayerSnapshot;
  }
  let layerTool: LayerToolState | null = null;
  let lastPreviewPointer: { x: number; y: number } | null = null;

  /** 指针 → 画面归一化坐标（y 向上，和引擎的 v_uv 一致）。 */
  const pointerUv = (event: PointerEvent): { x: number; y: number } | null => {
    const rect = previewCanvas.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) return null;
    return {
      x: (event.clientX - rect.left) / rect.width,
      y: 1 - (event.clientY - rect.top) / rect.height,
    };
  };

  const startLayerTool = (mode: 'move' | 'rotate' | 'scale'): void => {
    const layer = selectedLayer();
    if (!layer || !isSource(layer)) {
      session_.toast('先在右边选中一张图（图层），再用 G / R / S 调位置', true);
      return;
    }
    layerTool = {
      mode,
      layerId: layer.id,
      axis: null,
      coords: String(layer.params.coords ?? 'global') === 'local' ? 'local' : 'global',
      start: {
        translateX: Number(layer.params.translateX) || 0,
        translateY: Number(layer.params.translateY) || 0,
        scale: Number.isFinite(Number(layer.params.scale)) ? Number(layer.params.scale) : 1,
        rotation: Number(layer.params.rotation) || 0,
      },
      startPointer: lastPreviewPointer ?? { x: 0.5, y: 0.5 },
      before: cloneSnapshot(),
    };
    session_.toast(
      mode === 'move'
        ? 'G 移动：移动鼠标 · X / Y 锁轴（再按一次切全局/局部）· 左键或回车确认 · Esc 取消'
        : mode === 'rotate'
          ? 'R 旋转：移动鼠标 · 左键或回车确认 · Esc 取消'
          : 'S 缩放：移动鼠标 · 左键或回车确认 · Esc 取消',
    );
  };

  const updateLayerTool = (event: PointerEvent): void => {
    const tool = layerTool;
    if (!tool) return;
    const layer = layerById(tool.layerId);
    if (!layer) return;
    const pointer = pointerUv(event);
    if (!pointer) return;
    lastPreviewPointer = pointer;
    const dx = pointer.x - tool.startPointer.x;
    const dy = pointer.y - tool.startPointer.y;
    const theta = (tool.start.rotation * Math.PI) / 180;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    // 局部坐标：把画面位移旋转到图层自身的轴（Blender 的 Local orientation）
    const localX = cos * dx + sin * dy;
    const localY = -sin * dx + cos * dy;
    const pick = (x: number, y: number): { x: number; y: number } => {
      if (tool.axis === 'x') return { x, y: 0 };
      if (tool.axis === 'y') return { x: 0, y };
      return { x, y };
    };
    if (tool.mode === 'move') {
      const delta = tool.coords === 'local' ? pick(localX, localY) : pick(dx, dy);
      layer.params.translateX = tool.start.translateX + delta.x;
      layer.params.translateY = tool.start.translateY + delta.y;
    } else if (tool.mode === 'rotate') {
      const startAngle = Math.atan2(tool.startPointer.y - 0.5, tool.startPointer.x - 0.5);
      const nowAngle = Math.atan2(pointer.y - 0.5, pointer.x - 0.5);
      layer.params.rotation = tool.start.rotation + ((nowAngle - startAngle) * 180) / Math.PI;
    } else {
      const startDist = Math.hypot(tool.startPointer.x - 0.5, tool.startPointer.y - 0.5);
      const nowDist = Math.hypot(pointer.x - 0.5, pointer.y - 0.5);
      const ratio = startDist > 1e-4 ? nowDist / startDist : 1;
      layer.params.scale = clamp(tool.start.scale * ratio, 0.1, 3);
    }
    session_.edited = true;
    renderInspector();
    schedule();
  };

  const finishLayerTool = (apply: boolean): void => {
    const tool = layerTool;
    if (!tool) return;
    layerTool = null;
    const layer = layerById(tool.layerId);
    if (layer) {
      if (apply) {
        session_.edited = true;
      } else {
        layer.params.translateX = tool.start.translateX;
        layer.params.translateY = tool.start.translateY;
        layer.params.scale = tool.start.scale;
        layer.params.rotation = tool.start.rotation;
      }
    }
    renderInspector();
    if (apply) commitHistory(tool.before);
    schedule();
    session_.toast(apply ? '已更新图层位置（Ctrl+Z 可撤销）' : '已取消');
  };

  // ---- 参数区（选中层的滑块）-------------------------------------------
  const paramRow = (labelText: string): { element: HTMLElement; control: HTMLElement } => {
    const element = document.createElement('div');
    element.className = 'cg-param cg-param-plain';
    const label = document.createElement('label');
    label.textContent = labelText;
    const control = document.createElement('div');
    control.className = 'cg-param-control';
    element.append(label, control);
    return { element, control };
  };

  const renderNumericParam = (
    layer: CompositorLayer,
    key: string,
    defaultValue: number,
  ): HTMLElement => {
    const params = paramsFor(layer);
    const rawStart = typeof params[key] === 'number' ? (params[key] as number) : defaultValue;
    const meta = paramMeta(key);
    const bounds = displayBounds(key);
    const digits = typeof meta.digits === 'number' ? meta.digits : bounds.step >= 1 ? 0 : 2;
    const span = bounds.max - bounds.min || 1;
    let current = clampRaw(key, rawStart);

    const row = document.createElement('div');
    row.className = 'cg-param cg-param-slider';
    const slider = document.createElement('div');
    slider.className = 'cg-slider';
    slider.tabIndex = 0;
    slider.setAttribute('role', 'slider');
    slider.setAttribute('aria-label', meta.label);
    slider.dataset.param = key;
    const fill = document.createElement('span');
    fill.className = 'cg-slider-fill';
    const label = document.createElement('span');
    label.className = 'cg-slider-label';
    label.textContent = meta.label;
    const valueText = document.createElement('span');
    valueText.className = 'cg-slider-value';
    slider.append(fill, label, valueText);

    const number = document.createElement('input');
    number.type = 'number';
    number.className = 'cg-param-number';
    number.min = String(bounds.min);
    number.max = String(bounds.max);
    number.step = String(bounds.step);
    number.title = `可直接输入（单位：${meta.unit || '数值'}）`;

    const paint = (): void => {
      const display = toDisplay(key, current);
      const percent = ((display - bounds.min) / span) * 100;
      if (isBipolar(key)) {
        const center = ((0 - bounds.min) / span) * 100;
        fill.style.left = `${Math.min(percent, center)}%`;
        fill.style.width = `${Math.abs(percent - center)}%`;
      } else {
        fill.style.left = '0%';
        fill.style.width = `${Math.max(0, percent)}%`;
      }
      valueText.textContent = formatParam(key, current);
      number.value = display.toFixed(digits);
      slider.setAttribute('aria-valuemin', String(bounds.min));
      slider.setAttribute('aria-valuemax', String(bounds.max));
      slider.setAttribute('aria-valuenow', display.toFixed(digits));
    };

    const commitDisplay = (displayValue: number): void => {
      current = clampRaw(key, toRaw(key, displayValue));
      setLayerParam(layer, key, current);
      paint();
    };
    const commitRaw = (raw: number): void => {
      current = clampRaw(key, raw);
      setLayerParam(layer, key, current);
      paint();
    };

    let drag: { startX: number; startDisplay: number; fine: boolean; rect: DOMRect } | null = null;
    slider.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = slider.getBoundingClientRect();
      const fine = event.shiftKey || event.altKey;
      drag = { startX: event.clientX, startDisplay: toDisplay(key, current), fine, rect };
      slider.classList.add('cg-slider-active');
      if (!fine) commitDisplay(bounds.min + ((event.clientX - rect.left) / Math.max(1, rect.width)) * span);
      slider.setPointerCapture?.(event.pointerId);
    });
    slider.addEventListener('pointermove', (event) => {
      if (!drag) return;
      const rect = drag.rect;
      if (drag.fine) {
        const delta = ((event.clientX - drag.startX) / Math.max(1, rect.width)) * span * 0.12;
        commitDisplay(drag.startDisplay + delta);
      } else {
        commitDisplay(bounds.min + ((event.clientX - rect.left) / Math.max(1, rect.width)) * span);
      }
    });
    const endDrag = (): void => {
      drag = null;
      slider.classList.remove('cg-slider-active');
    };
    slider.addEventListener('pointerup', endDrag);
    slider.addEventListener('pointercancel', endDrag);
    slider.addEventListener('lostpointercapture', endDrag);
    slider.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      commitRaw(defaultValue);
    });
    slider.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        event.stopPropagation();
        const step = bounds.step * (event.shiftKey ? 0.2 : 1);
        commitDisplay(toDisplay(key, current) + (event.deltaY < 0 ? step : -step));
      },
      { passive: false },
    );
    slider.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Home') return commitDisplay(bounds.min);
      if (event.key === 'End') return commitDisplay(bounds.max);
      const step = bounds.step * (event.shiftKey ? 10 : 1);
      const direction = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : -1;
      commitDisplay(toDisplay(key, current) + direction * step);
    });
    number.addEventListener('pointerdown', (event) => event.stopPropagation());
    number.addEventListener('change', () => {
      const parsed = parseDisplay(key, number.value);
      if (parsed === null) paint();
      else {
        current = parsed;
        setLayerParam(layer, key, current);
        paint();
      }
    });

    paint();
    row.append(slider, number);
    return row;
  };

  /** 0..1 的不透明度/强度滑块（百分比显示）。 */
  const renderOpacityRow = (layer: CompositorLayer): HTMLElement => {
    let current = clamp(layer.opacity, 0, 1);
    const row = document.createElement('div');
    row.className = 'cg-param cg-param-slider';
    const slider = document.createElement('div');
    slider.className = 'cg-slider';
    slider.tabIndex = 0;
    slider.setAttribute('role', 'slider');
    slider.setAttribute('aria-label', '不透明度');
    slider.dataset.fisheraiLayerOpacity = 'true';
    const fill = document.createElement('span');
    fill.className = 'cg-slider-fill';
    const label = document.createElement('span');
    label.className = 'cg-slider-label';
    label.textContent = isSource(layer) ? '不透明度' : '强度';
    const valueText = document.createElement('span');
    valueText.className = 'cg-slider-value';
    slider.append(fill, label, valueText);
    const number = document.createElement('input');
    number.type = 'number';
    number.className = 'cg-param-number';
    number.min = '0';
    number.max = '100';
    number.step = '1';
    const paint = (): void => {
      fill.style.left = '0%';
      fill.style.width = `${Math.round(current * 100)}%`;
      valueText.textContent = `${Math.round(current * 100)}%`;
      number.value = (current * 100).toFixed(0);
    };
    const commit = (next: number): void => {
      current = clamp(next, 0, 1);
      setLayerOpacity(layer, current);
      paint();
    };
    let drag: { startX: number; startValue: number; rect: DOMRect } | null = null;
    slider.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = slider.getBoundingClientRect();
      drag = { startX: event.clientX, startValue: current, rect };
      slider.classList.add('cg-slider-active');
      commit((event.clientX - rect.left) / Math.max(1, rect.width));
      slider.setPointerCapture?.(event.pointerId);
    });
    slider.addEventListener('pointermove', (event) => {
      if (!drag) return;
      commit((event.clientX - drag.rect.left) / Math.max(1, drag.rect.width));
    });
    const endDrag = (): void => {
      drag = null;
      slider.classList.remove('cg-slider-active');
    };
    slider.addEventListener('pointerup', endDrag);
    slider.addEventListener('pointercancel', endDrag);
    slider.addEventListener('lostpointercapture', endDrag);
    slider.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      commit(1);
    });
    number.addEventListener('pointerdown', (event) => event.stopPropagation());
    number.addEventListener('change', () => {
      const parsed = Number(number.value);
      if (!Number.isFinite(parsed)) paint();
      else commit(parsed / 100);
    });
    paint();
    row.append(slider, number);
    return row;
  };

  const renderCurvesEditor = (layer: CompositorLayer, container: HTMLElement): void => {
    const channelKeys: Record<string, { key: string; label: string }> = {
      rgb: { key: 'points', label: 'RGB 主曲线' },
      r: { key: 'pointsR', label: 'R 红通道' },
      g: { key: 'pointsG', label: 'G 绿通道' },
      b: { key: 'pointsB', label: 'B 蓝通道' },
    };
    const stored = paramsFor(layer).channel;
    let initialChannel = 'rgb';
    if (typeof stored === 'string' && stored in channelKeys) initialChannel = stored;
    let channelKey = channelKeys[initialChannel].key;

    const row = paramRow('通道');
    row.control.append(
      createDropdown(
        Object.entries(channelKeys).map(([value, entry]) => ({ value, label: entry.label })),
        initialChannel,
        (next) => {
          channelKey = channelKeys[next].key;
          setLayerParam(layer, 'channel', next);
          paint();
        },
      ),
    );
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'cg-mini-btn';
    reset.textContent = '重置';
    reset.title = '把当前通道的曲线恢复成对角直线';
    row.control.append(reset);
    container.append(row.element);

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'cg-curve');
    svg.setAttribute('viewBox', `0 0 ${CURVE_W} ${CURVE_H}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    const grid = document.createElementNS(SVG_NS, 'path');
    grid.setAttribute('class', 'cg-curve-grid');
    const diagonal = document.createElementNS(SVG_NS, 'path');
    diagonal.setAttribute('class', 'cg-curve-diagonal');
    diagonal.setAttribute('d', `M ${CURVE_PAD} ${CURVE_H - CURVE_PAD} L ${CURVE_W - CURVE_PAD} ${CURVE_PAD}`);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', 'cg-curve-line');
    const pointsGroup = document.createElementNS(SVG_NS, 'g');
    pointsGroup.setAttribute('class', 'cg-curve-points');
    const gridLines: string[] = [];
    for (let step = 1; step < 4; step += 1) {
      const gy = CURVE_PAD + ((CURVE_H - CURVE_PAD * 2) * step) / 4;
      const gx = CURVE_PAD + ((CURVE_W - CURVE_PAD * 2) * step) / 4;
      gridLines.push(`M ${CURVE_PAD} ${gy} L ${CURVE_W} ${gy}`);
      gridLines.push(`M ${gx} ${CURVE_PAD} L ${gx} ${CURVE_H - CURVE_PAD}`);
    }
    grid.setAttribute('d', gridLines.join(' '));
    svg.append(grid, diagonal, path, pointsGroup);
    container.append(svg);

    const toView = (point: CurvePoint): { x: number; y: number } => ({
      x: CURVE_PAD + point.x * (CURVE_W - CURVE_PAD * 2),
      y: CURVE_H - CURVE_PAD - point.y * (CURVE_H - CURVE_PAD * 2),
    });
    const pointsOfChannel = (): CurvePoint[] => {
      const value = paramsFor(layer)[channelKey];
      return normalizeCurvePoints(Array.isArray(value) ? (value as number[]) : undefined);
    };
    const writePoints = (points: CurvePoint[]): void =>
      setLayerParam(layer, channelKey, flattenCurve(points));

    const paint = (): void => {
      const points = pointsOfChannel();
      const samples: string[] = [];
      for (let index = 0; index <= 48; index += 1) {
        const t = index / 48;
        const view = toView({ x: t, y: curveAt(points, t) });
        samples.push(`${index ? 'L' : 'M'} ${view.x.toFixed(2)} ${view.y.toFixed(2)}`);
      }
      path.setAttribute('d', samples.join(' '));
      pointsGroup.textContent = '';
      points.forEach((point, index) => {
        const view = toView(point);
        const circle = document.createElementNS(SVG_NS, 'circle');
        circle.setAttribute('class', 'cg-curve-point');
        circle.setAttribute('cx', String(view.x));
        circle.setAttribute('cy', String(view.y));
        circle.setAttribute('r', index === 0 || index === points.length - 1 ? '3.6' : '3');
        circle.dataset.index = String(index);
        const hint = document.createElementNS(SVG_NS, 'title');
        hint.textContent = `${Math.round(point.x * 255)} → ${Math.round(point.y * 255)}（双击删点）`;
        circle.append(hint);
        pointsGroup.append(circle);
      });
    };

    let dragIndex = -1;
    const pointerPoint = (event: PointerEvent): CurvePoint | null => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const x = (event.clientX - rect.left) / rect.width;
      const y = 1 - (event.clientY - rect.top) / rect.height;
      return {
        x: Math.max(0, Math.min(1, (x * CURVE_W - CURVE_PAD) / (CURVE_W - CURVE_PAD * 2))),
        y: Math.max(0, Math.min(1, (y * CURVE_H - CURVE_PAD) / (CURVE_H - CURVE_PAD * 2))),
      };
    };
    svg.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const target = event.target as SVGElement;
      const circle = target.closest?.('.cg-curve-point') as SVGCircleElement | null;
      const points = pointsOfChannel();
      if (circle) {
        dragIndex = Number(circle.dataset.index ?? -1);
      } else {
        if (event.detail > 1) return;
        const point = pointerPoint(event);
        if (!point || points.length >= MAX_CURVE_POINTS) return;
        const next = addCurvePoint(flattenCurve(points), point.x, point.y);
        writePoints(normalizeCurvePoints(next));
        const merged = normalizeCurvePoints(next);
        dragIndex = merged.findIndex((item) => Math.abs(item.x - point.x) < 0.02);
        paint();
      }
      svg.setPointerCapture?.(event.pointerId);
    });
    svg.addEventListener('pointermove', (event) => {
      if (dragIndex < 0) return;
      const point = pointerPoint(event);
      if (!point) return;
      const points = pointsOfChannel();
      if (!points[dragIndex]) return;
      const previous = points[dragIndex - 1];
      const next = points[dragIndex + 1];
      const minX = dragIndex === 0 ? 0 : previous ? previous.x + 0.004 : 0;
      const maxX = dragIndex === points.length - 1 ? 1 : next ? next.x - 0.004 : 1;
      points[dragIndex] = {
        x: dragIndex === 0 ? 0 : dragIndex === points.length - 1 ? 1 : clamp(point.x, minX, maxX),
        y: point.y,
      };
      writePoints(points);
      paint();
    });
    const endDrag = (): void => {
      dragIndex = -1;
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);
    svg.addEventListener('lostpointercapture', endDrag);
    svg.addEventListener('dblclick', (event) => {
      const target = event.target as SVGElement;
      const circle = target.closest?.('.cg-curve-point') as SVGCircleElement | null;
      if (!circle) return;
      event.preventDefault();
      event.stopPropagation();
      const points = pointsOfChannel();
      const index = Number(circle.dataset.index ?? -1);
      if (index <= 0 || index >= points.length - 1) return;
      writePoints(normalizeCurvePoints(removeCurvePoint(flattenCurve(points), index)));
      paint();
    });
    reset.addEventListener('click', (event) => {
      event.stopPropagation();
      setLayerParam(layer, channelKey, JSON.parse(JSON.stringify([0, 0, 1, 1])));
      paint();
    });
    paint();
  };

  // ---- LUT 图库（v1.138：从右下浮层搬进调整层属性，卡片式画廊 + 管理）----------
  //
  // 用户 2026-12-13：「这个lut图库可以放在中间下方的属性里边里。然后做一个管理lut的功能，
  // 删除，分组啥的。还有现在只能靠图像名字来分辨谁仿谁。我分不清，做成小卡片的形式。」
  // 所以这里不再是浮层：整库缩略图画廊直接挂在「LUT 调整层」属性下面；卡片 = 用这一层
  // 下面的画面渲的缩略图 + 名字 + 分组·边长·来源，仿色生成的卡片右上角再叠一张参考小图。
  let lutEntries: LutEntry[] = peekLuts();
  let lutGroups: LutGroup[] = peekLutGroups();
  let lutLibraryFetch: Promise<void> | null = null;
  let lutLibraryLoaded = peekLuts().length > 0;
  /** 画廊筛选：`all` / `none`（未分组）/ 分组 id。 */
  let lutFilter = 'all';
  /** 管理态：卡片上出现「分组下拉 + 改名 + 删除」，分组 chip 上出现改名/删除。 */
  let lutManage = false;
  const lutThumbs = new Map<string, string>();
  let lutThumbsBase = '';
  let lutThumbBusy = false;
  /** 当前正挂着的图库 DOM；renderInspector 重建后指向最新这一份。 */
  let lutView: {
    layer: CompositorLayer;
    grid: HTMLElement;
    groups: HTMLElement;
    status: HTMLElement;
    count: HTMLElement;
  } | null = null;
  /** 从卡片套用后同步上面那排「LUT」下拉的显示名（省一次整栏重绘）。 */
  let lutSyncSelect: ((id: string) => void) | null = null;

  const lutEntryOptions = (current: string): Array<{ value: string; label: string }> => {
    const options_: Array<{ value: string; label: string }> = [{ value: '', label: '不套用（原样输出）' }];
    for (const entry of lutEntries) options_.push({ value: entry.id, label: entry.name });
    if (current && !lutEntries.some((entry) => entry.id === current)) {
      options_.push({ value: current, label: `${current}（库里没有）` });
    }
    return options_;
  };

  const ensureLutLibrary = (): void => {
    if (lutLibraryLoaded || lutLibraryFetch) return;
    lutLibraryFetch = listLuts()
      .then((entries) => {
        lutEntries = entries;
        lutGroups = peekLutGroups();
        lutLibraryLoaded = true;
        renderInspector();
      })
      .catch(() => {
        // 拉不到就空着（参数区不该因为网络失败变成报错块），原因在图库里说
      })
      .finally(() => {
        lutLibraryFetch = null;
      });
  };

  /** LUT 缩略图 / 蒙版底图要用哪张：这一层**所在组下面**合成出来的样子。 */
  const compositeBelowUrl = (layer: CompositorLayer): string | null => {
    const owner = sourceOf(layer);
    const groups = groupsOf();
    const groupIndex = owner ? groups.findIndex((group) => group.source.id === owner.id) : 0;
    const engine = session_.engine;
    if (engine && groupIndex > 0) {
      try {
        const below = buildGraph(
          { version: 3, layers: flattenGroups(groups.slice(0, groupIndex)) },
          slots,
        );
        engine.setGraph(below);
        engine.setSize(session_.size.width, session_.size.height);
        engine.evaluate('output');
        const url = engine.exportDataUrl('output');
        schedule();
        if (url) return url;
      } catch {
        schedule();
      }
    }
    return slots[0]?.url ?? null;
  };

  const lutThumbGraph = (lutId: string): CompositorGraph => ({
    version: 1,
    nodes: [
      { id: 'lut-thumb-in', kind: 'input', x: 0, y: 0, params: {} },
      { id: 'lut-thumb-lut', kind: 'lut3d', x: 0, y: 0, params: { lutId, lutStrength: 1 } },
      { id: 'lut-thumb-out', kind: 'output', x: 0, y: 0, params: {} },
    ],
    edges: [
      { id: 'lut-thumb-e1', fromNode: 'lut-thumb-in', fromPort: 0, toNode: 'lut-thumb-lut', toPort: 0 },
      { id: 'lut-thumb-e2', fromNode: 'lut-thumb-lut', fromPort: 0, toNode: 'lut-thumb-out', toPort: 0 },
    ],
  });

  const lutGroupName = (id: string | null | undefined): string =>
    id ? (lutGroups.find((group) => group.id === id)?.name ?? '未分组') : '未分组';

  const lutGroupCount = (id: string | null): number =>
    lutEntries.filter((entry) => (entry.group ?? null) === id).length;

  const lutMethodLabel = (entry: LutEntry): string => {
    if (!entry.generated) return '导入';
    if (entry.method === 'pair') return '逐像素';
    if (entry.method === 'stats') return entry.lightness === 'keep' ? '只换色调' : '色调+明暗';
    // v1.132 时代生成的表没有 method 字段：别替它猜拟合方式
    return '仿色';
  };

  const lutStamp = (ms: number): string => {
    if (!ms) return '';
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };

  const lutCardSub = (entry: LutEntry): string =>
    [lutGroupName(entry.group), `${entry.size}³`, lutMethodLabel(entry), lutStamp(entry.createdAt)]
      .filter(Boolean)
      .join(' · ');

  const setLutStatus = (message: string, error = false): void => {
    const status = lutView?.status;
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('cg-error', error);
  };

  const visibleLutEntries = (): LutEntry[] => {
    if (lutFilter === 'all') return lutEntries;
    if (lutFilter === 'none') return lutEntries.filter((entry) => !entry.group);
    return lutEntries.filter((entry) => entry.group === lutFilter);
  };

  const applyLutEntry = (entry: LutEntry): void => {
    if (!lutView) return;
    setLayerParam(lutView.layer, 'lutId', entry.id);
    lutSyncSelect?.(entry.id);
    paintLutGrid();
    setLutStatus(`已套用「${entry.name}」`);
    schedule();
  };

  /** 卡片套用 / 管理用：只改当前挂着的这一层。 */
  const selectedLutId = (): string =>
    lutView ? String(paramsFor(lutView.layer).lutId ?? '') : '';

  /** 一行内联输入（分组新建/改名共用）：Enter/失焦提交，Esc 取消。 */
  const lutNameInput = (
    parent: HTMLElement,
    initial: string,
    onDone: (name: string) => void,
    placeholder = '分组名',
  ): void => {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cg-lut-group-input';
    input.value = initial;
    input.maxLength = 40;
    input.placeholder = placeholder;
    parent.append(input);
    input.focus();
    input.select();
    let settled = false;
    const finish = (save: boolean): void => {
      if (settled) return;
      settled = true;
      const name = input.value.trim();
      input.remove();
      if (save && name) onDone(name);
    };
    input.addEventListener('pointerdown', (event) => event.stopPropagation());
    input.addEventListener('click', (event) => event.stopPropagation());
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  };

  const beginRenameLut = (entry: LutEntry, nameElement: HTMLElement): void => {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cg-lut-name-input';
    input.value = entry.name;
    input.maxLength = 80;
    nameElement.replaceWith(input);
    input.focus();
    input.select();
    let settled = false;
    const finish = (save: boolean): void => {
      if (settled) return;
      settled = true;
      const title = input.value.trim().slice(0, 80);
      if (!save || !title || title === entry.name) {
        input.replaceWith(nameElement);
        return;
      }
      void updateLutMeta(entry.id, { title })
        .then(() => {
          entry.name = title;
          setLutStatus(`已改名为「${title}」`);
          paintLutGrid();
        })
        .catch((error) => {
          input.replaceWith(nameElement);
          setLutStatus(
            `改名失败：${error instanceof Error ? error.message : String(error)}`,
            true,
          );
        });
    };
    input.addEventListener('pointerdown', (event) => event.stopPropagation());
    input.addEventListener('click', (event) => event.stopPropagation());
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
  };

  const assignLutGroup = (entry: LutEntry, groupId: string): void => {
    const target = groupId || null;
    if ((entry.group ?? null) === target) return;
    void updateLutMeta(entry.id, { groupId: target })
      .then(() => {
        entry.group = target;
        setLutStatus(target ? `已放进「${lutGroupName(target)}」` : '已移出分组');
        paintLutGroups();
        paintLutGrid();
      })
      .catch((error) =>
        setLutStatus(
          `分组失败：${error instanceof Error ? error.message : String(error)}`,
          true,
        ),
      );
  };

  /** 删除按钮自带两段确认（第一下变成「确认删除」，3 秒后回弹）。 */
  const lutDeleteButton = (entry: LutEntry): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cg-mini-btn';
    button.dataset.fisheraiLutDelete = 'true';
    button.textContent = '删除';
    button.title = '从库里删掉这支 .cube（别的镜头正在用它的话会回到原样输出）';
    let armed = false;
    let timer = 0;
    const reset = (): void => {
      armed = false;
      button.textContent = '删除';
      button.classList.remove('cg-danger');
    };
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!armed) {
        armed = true;
        button.textContent = '确认删除';
        button.classList.add('cg-danger');
        timer = window.setTimeout(reset, 3000);
        return;
      }
      window.clearTimeout(timer);
      reset();
      void deleteLut(entry.id)
        .then(() => {
          lutEntries = lutEntries.filter((item) => item.id !== entry.id);
          lutThumbs.delete(entry.id);
          if (lutView && String(paramsFor(lutView.layer).lutId ?? '') === entry.id) {
            setLayerParam(lutView.layer, 'lutId', '');
            lutSyncSelect?.('');
            schedule();
          }
          setLutStatus(`已删除「${entry.name}」`);
          paintLutLibrary();
        })
        .catch((error) =>
          setLutStatus(
            `删除失败：${error instanceof Error ? error.message : String(error)}`,
            true,
          ),
        );
    });
    return button;
  };

  const beginCreateLutGroup = (): void => {
    const row = lutView?.groups;
    if (!row) return;
    lutNameInput(row, '', (name) => {
      void createLutGroup(name)
        .then((group) => {
          lutGroups = [...lutGroups, group];
          lutFilter = group.id;
          setLutStatus(`已新建分组「${group.name}」：在卡片下面的下拉里把 LUT 放进来`);
          paintLutLibrary();
        })
        .catch((error) =>
          setLutStatus(
            `新建分组失败：${error instanceof Error ? error.message : String(error)}`,
            true,
          ),
        );
    });
  };

  const beginRenameLutGroup = (group: LutGroup, parent: HTMLElement): void => {
    const holder = document.createElement('span');
    holder.className = 'cg-lut-group-item';
    parent.append(holder);
    lutNameInput(holder, group.name, (name) => {
      void renameLutGroup(group.id, name)
        .then((next) => {
          group.name = next.name;
          setLutStatus(`分组已改名为「${group.name}」`);
          paintLutLibrary();
        })
        .catch((error) =>
          setLutStatus(
            `分组改名失败：${error instanceof Error ? error.message : String(error)}`,
            true,
          ),
        );
    });
  };

  const lutGroupDeleteButton = (group: LutGroup): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cg-lut-chip-op';
    button.dataset.fisheraiLutGroupDelete = 'true';
    button.textContent = '×';
    button.title = `删除分组「${group.name}」（组里的 LUT 回到未分组，表本身不删）`;
    let armed = false;
    let timer = 0;
    const reset = (): void => {
      armed = false;
      button.textContent = '×';
      button.classList.remove('cg-danger');
    };
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!armed) {
        armed = true;
        button.textContent = '确认';
        button.classList.add('cg-danger');
        timer = window.setTimeout(reset, 3000);
        return;
      }
      window.clearTimeout(timer);
      reset();
      void deleteLutGroup(group.id)
        .then(() => {
          lutGroups = lutGroups.filter((item) => item.id !== group.id);
          for (const entry of lutEntries) {
            if (entry.group === group.id) entry.group = null;
          }
          if (lutFilter === group.id) lutFilter = 'all';
          setLutStatus(`已删除分组「${group.name}」，里面的 LUT 回到未分组`);
          paintLutLibrary();
        })
        .catch((error) =>
          setLutStatus(
            `删除分组失败：${error instanceof Error ? error.message : String(error)}`,
            true,
          ),
        );
    });
    return button;
  };

  const lutFilterChip = (value: string, label: string, count: number): HTMLButtonElement => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'cg-lut-chip';
    chip.dataset.lutFilter = value;
    if (lutFilter === value) chip.classList.add('cg-active');
    chip.textContent = `${label} ${count}`;
    chip.title =
      value === 'all'
        ? '显示全部 LUT'
        : value === 'none'
          ? '只看还没分组的 LUT'
          : `只看「${label}」`;
    chip.addEventListener('click', (event) => {
      event.stopPropagation();
      lutFilter = value;
      paintLutLibrary();
    });
    return chip;
  };

  const paintLutGroups = (): void => {
    const view = lutView;
    if (!view) return;
    const row = view.groups;
    row.textContent = '';
    row.append(lutFilterChip('all', '全部', lutEntries.length));
    row.append(lutFilterChip('none', '未分组', lutGroupCount(null)));
    for (const group of lutGroups) {
      const chip = lutFilterChip(group.id, group.name, lutGroupCount(group.id));
      if (!lutManage) {
        row.append(chip);
        continue;
      }
      const wrap = document.createElement('span');
      wrap.className = 'cg-lut-group-item';
      wrap.dataset.lutGroupId = group.id;
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'cg-lut-chip-op';
      rename.dataset.fisheraiLutGroupRename = 'true';
      rename.textContent = '✎';
      rename.title = `给分组「${group.name}」改名`;
      rename.addEventListener('click', (event) => {
        event.stopPropagation();
        beginRenameLutGroup(group, wrap);
      });
      wrap.append(chip, rename, lutGroupDeleteButton(group));
      row.append(wrap);
    }
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'cg-lut-chip cg-lut-chip-add';
    add.dataset.fisheraiLutGroupAdd = 'true';
    add.textContent = '＋ 分组';
    add.title = '新建一个分组（建完在「管理」里用卡片下面的下拉把 LUT 放进去）';
    add.addEventListener('click', (event) => {
      event.stopPropagation();
      beginCreateLutGroup();
    });
    row.append(add);
  };

  /** 一张卡片：缩略图（这一层下面 + 这支表渲的）+ 名字 + 分组·边长·来源。 */
  const buildLutCard = (entry: LutEntry): HTMLElement => {
    const card = document.createElement('div');
    card.className = 'cg-lut-card';
    card.dataset.fisheraiLutCard = 'true';
    card.dataset.lutId = entry.id;
    const selected = entry.id === selectedLutId();
    if (selected) card.classList.add('cg-lut-selected');

    const apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'cg-lut-apply';
    apply.dataset.fisheraiLutApply = 'true';
    apply.title = `套用「${entry.name}」`;
    const thumb = document.createElement('span');
    thumb.className = 'cg-lut-thumb';
    const cached = lutThumbs.get(entry.id);
    const cachedBg = cached ? cssBackgroundUrl(cached) : null;
    if (cachedBg) {
      thumb.style.backgroundImage = cachedBg;
    } else {
      const placeholder = document.createElement('span');
      placeholder.className = 'cg-lut-thumb-placeholder';
      placeholder.textContent = lutThumbBusy ? '渲染中…' : '无预览';
      thumb.append(placeholder);
    }
    if (entry.generated) {
      const badge = document.createElement('span');
      badge.className = 'cg-lut-badge';
      badge.textContent = '仿色';
      thumb.append(badge);
    }
    if (entry.referenceUrl) {
      const reference = document.createElement('span');
      reference.className = 'cg-lut-ref';
      reference.dataset.fisheraiLutRef = 'true';
      const referenceBg = cssBackgroundUrl(entry.referenceUrl);
      if (referenceBg) reference.style.backgroundImage = referenceBg;
      reference.title = '调色参考：这支表是照它拟的';
      const tag = document.createElement('i');
      tag.textContent = '参考';
      reference.append(tag);
      thumb.append(reference);
    }
    if (selected) {
      const mark = document.createElement('span');
      mark.className = 'cg-lut-mark';
      mark.textContent = '已套用';
      thumb.append(mark);
    }
    apply.append(thumb);
    apply.addEventListener('click', (event) => {
      event.stopPropagation();
      applyLutEntry(entry);
    });

    const meta = document.createElement('div');
    meta.className = 'cg-lut-meta';
    const nameElement = document.createElement('span');
    nameElement.className = 'cg-lut-name';
    nameElement.textContent = entry.name;
    nameElement.title = `${entry.name}\n${entry.id}\n${lutCardSub(entry)}`;
    const sub = document.createElement('span');
    sub.className = 'cg-lut-sub';
    sub.textContent = lutCardSub(entry);
    meta.append(nameElement, sub);

    card.append(apply, meta);

    if (lutManage) {
      const tools = document.createElement('div');
      tools.className = 'cg-lut-card-tools';
      const groupSelect = document.createElement('select');
      groupSelect.className = 'cg-lut-card-group';
      groupSelect.dataset.fisheraiLutGroupSelect = 'true';
      groupSelect.title = '把这张卡放进一个分组';
      const none = document.createElement('option');
      none.value = '';
      none.textContent = '未分组';
      groupSelect.append(none);
      for (const group of lutGroups) {
        const option = document.createElement('option');
        option.value = group.id;
        option.textContent = group.name;
        groupSelect.append(option);
      }
      groupSelect.value = entry.group ?? '';
      groupSelect.addEventListener('pointerdown', (event) => event.stopPropagation());
      groupSelect.addEventListener('click', (event) => event.stopPropagation());
      groupSelect.addEventListener('change', () => assignLutGroup(entry, groupSelect.value));
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'cg-mini-btn';
      rename.dataset.fisheraiLutRename = 'true';
      rename.textContent = '改名';
      rename.title = '改显示名（只改画廊/下拉里的名字，`.cube` 文件不动）';
      rename.addEventListener('click', (event) => {
        event.stopPropagation();
        beginRenameLut(entry, nameElement);
      });
      tools.append(groupSelect, rename, lutDeleteButton(entry));
      card.append(tools);
    }
    return card;
  };

  /** 只更新一张卡片的缩略图：整库逐支渲的时候别每支都重建整格 DOM。 */
  const paintLutThumb = (id: string): void => {
    const view = lutView;
    if (!view) return;
    const card = [...view.grid.querySelectorAll<HTMLElement>('[data-fisherai-lut-card]')].find(
      (element) => element.dataset.lutId === id,
    );
    const thumb = card?.querySelector<HTMLElement>('.cg-lut-thumb');
    const dataUrl = lutThumbs.get(id);
    const dataBg = cssBackgroundUrl(dataUrl);
    if (thumb && dataBg) {
      thumb.style.backgroundImage = dataBg;
      thumb.querySelector('.cg-lut-thumb-placeholder')?.remove();
    }
  };

  const paintLutGrid = (): void => {
    const view = lutView;
    if (!view) return;
    view.grid.textContent = '';
    view.count.textContent = `${lutEntries.length} 支`;
    if (!lutEntries.length) {
      const empty = document.createElement('div');
      empty.className = 'cg-lut-empty';
      empty.textContent = lutLibraryFetch
        ? '正在读 LUT 库…'
        : '库里还没有 LUT：点「导入 .cube…」，或在下面「从两张图拟一支 LUT」里生成一支。';
      view.grid.append(empty);
      return;
    }
    const visible = visibleLutEntries();
    if (!visible.length) {
      const empty = document.createElement('div');
      empty.className = 'cg-lut-empty';
      empty.textContent = `「${lutGroupName(lutFilter === 'none' ? null : lutFilter)}」里还没有 LUT：切回「全部」，或在「管理」里用卡片下面的下拉换分组。`;
      view.grid.append(empty);
      return;
    }
    for (const entry of visible) view.grid.append(buildLutCard(entry));
  };

  const paintLutLibrary = (): void => {
    paintLutGroups();
    paintLutGrid();
  };

  const reloadLutLibrary = async (): Promise<void> => {
    lutEntries = await listLuts({ refresh: true });
    lutGroups = peekLutGroups();
    if (lutFilter !== 'all' && lutFilter !== 'none' && !lutGroups.some((group) => group.id === lutFilter)) {
      lutFilter = 'all';
    }
    lutThumbsBase = '';
    session_.engine?.resetLutCache();
    renderInspector();
  };

  /** 整库缩略图：离屏引擎把「这一层下面的画面」逐支套表渲一遍。 */
  const buildThumbs = async (): Promise<void> => {
    const view = lutView;
    if (!view) return;
    const base = compositeBelowUrl(view.layer);
    if (!base) {
      setLutStatus('这一层下面没有画面，缩略图画不出来', true);
      return;
    }
    if (lutThumbBusy) return;
    if (lutThumbsBase === base && lutThumbs.size >= lutEntries.length) return;
    lutThumbBusy = true;
    paintLutGrid();
    try {
      const width = 148;
      const aspect =
        session_.size.width > 0 ? session_.size.height / session_.size.width : 0.5625;
      const height = Math.max(56, Math.min(148, Math.round(width * aspect)));
      const offscreen = document.createElement('canvas');
      offscreen.width = width;
      offscreen.height = height;
      const engine = new CompositorEngine(offscreen, lutThumbGraph(''));
      engine.setSize(width, height);
      engine.setImages([{ nodeId: 'lut-thumb-in', url: base }]);
      await engine.primeInputs();
      let drawn = 0;
      for (const entry of lutEntries) {
        if (!(await engine.primeLut(entry.id))) continue;
        engine.setGraph(lutThumbGraph(entry.id));
        engine.invalidate();
        engine.evaluate('lut-thumb-out');
        const dataUrl = engine.exportDataUrl('lut-thumb-out');
        if (dataUrl) {
          lutThumbs.set(entry.id, dataUrl);
          drawn += 1;
        }
        paintLutThumb(entry.id);
      }
      engine.destroy();
      lutThumbsBase = base;
      setLutStatus(`已用这一层的画面渲染 ${drawn} / ${lutEntries.length} 张预览`);
    } catch (error) {
      setLutStatus(`缩略图渲染失败：${error instanceof Error ? error.message : String(error)}`, true);
    } finally {
      lutThumbBusy = false;
      // 渲染失败的那几支要把「渲染中…」换成「无预览」
      paintLutGrid();
    }
  };

  /** 调整层属性里的 LUT 一段：下拉 + 强度 + 内联图库（卡片/分组/管理）+ 拟 LUT。 */
  const renderLutControls = (layer: CompositorLayer, container: HTMLElement): void => {
    ensureLutLibrary();
    const params = paramsFor(layer);
    const current = typeof params.lutId === 'string' ? params.lutId : '';
    const row = paramRow('LUT');
    const dropdown = createDropdown(lutEntryOptions(current), current, (next) => {
      setLayerParam(layer, 'lutId', next);
      paintLutGrid();
      schedule();
    });
    const dropdownLabel = dropdown.querySelector('.cg-select-label');
    lutSyncSelect = (id) => {
      const option = lutEntryOptions(id).find((item) => item.value === id);
      if (dropdownLabel) dropdownLabel.textContent = option?.label ?? (id || '不套用（原样输出）');
    };
    row.control.append(dropdown);
    container.append(row.element);
    container.append(renderNumericParam(layer, 'lutStrength', 1));

    const section = document.createElement('div');
    section.className = 'cg-lut-section';
    section.dataset.fisheraiLutPanel = 'true';
    section.addEventListener('pointerdown', (event) => event.stopPropagation());

    const head = document.createElement('div');
    head.className = 'cg-lut-section-head';
    const heading = document.createElement('span');
    heading.className = 'cg-lut-section-title';
    heading.textContent = 'LUT 图库';
    const count = document.createElement('span');
    count.className = 'cg-lut-count';
    count.dataset.fisheraiLutCount = 'true';
    head.append(heading, count);

    const tools = document.createElement('div');
    tools.className = 'cg-lut-tools';
    const importButton = document.createElement('button');
    importButton.type = 'button';
    importButton.className = 'cg-btn cg-btn-small';
    importButton.textContent = '导入 .cube…';
    importButton.dataset.fisheraiLutImport = 'true';
    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'cg-btn cg-btn-small';
    refreshButton.textContent = '刷新';
    refreshButton.title = '重新读 luts 目录，并按当前画面重渲染缩略图';
    const clearButton = document.createElement('button');
    clearButton.type = 'button';
    clearButton.className = 'cg-btn cg-btn-small';
    clearButton.textContent = '不套用';
    clearButton.dataset.fisheraiLutClear = 'true';
    const manageButton = document.createElement('button');
    manageButton.type = 'button';
    manageButton.className = 'cg-btn cg-btn-small';
    manageButton.dataset.fisheraiLutManage = 'true';
    manageButton.textContent = '管理';
    manageButton.title = '显示改名 / 分组 / 删除（再点一次收起）';
    manageButton.classList.toggle('cg-active', lutManage);
    manageButton.textContent = lutManage ? '完成' : '管理';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.cube';
    fileInput.style.display = 'none';
    tools.append(importButton, refreshButton, clearButton, manageButton, fileInput);

    const groupsRow = document.createElement('div');
    groupsRow.className = 'cg-lut-groups';
    groupsRow.dataset.fisheraiLutGroups = 'true';

    const grid = document.createElement('div');
    grid.className = 'cg-lut-grid';
    grid.dataset.fisheraiLutGrid = 'true';

    const status = document.createElement('div');
    status.className = 'cg-lut-status';
    status.dataset.fisheraiLutStatus = 'true';

    const fit = document.createElement('details');
    fit.className = 'cg-lut-fit';
    fit.dataset.fisheraiLutFitWrap = 'true';
    const fitSummary = document.createElement('summary');
    fitSummary.className = 'cg-lut-fit-summary';
    fitSummary.textContent = '从两张图拟一支 LUT（仿色）';
    const fitBody = document.createElement('div');
    fitBody.className = 'cg-lut-fit-body';
    const sourceSelect = document.createElement('select');
    sourceSelect.className = 'cg-lut-select';
    sourceSelect.dataset.fisheraiLutSource = 'true';
    sourceSelect.title = '原片：纹理和分辨率来自它';
    const arrow = document.createElement('span');
    arrow.className = 'cg-lut-arrow';
    arrow.textContent = '→';
    const referenceSelect = document.createElement('select');
    referenceSelect.className = 'cg-lut-select';
    referenceSelect.dataset.fisheraiLutReference = 'true';
    referenceSelect.title = '调色参考：只学它的颜色映射';
    const sizeSelect = document.createElement('select');
    sizeSelect.className = 'cg-lut-select cg-lut-size';
    sizeSelect.dataset.fisheraiLutSize = 'true';
    for (const size of [17, 33, 65]) {
      const option = document.createElement('option');
      option.value = String(size);
      option.textContent = `${size}³`;
      if (size === 33) option.selected = true;
      sizeSelect.append(option);
    }
    const methodSelect = document.createElement('select');
    methodSelect.className = 'cg-lut-select cg-lut-method';
    methodSelect.dataset.fisheraiLutMethod = 'true';
    methodSelect.title =
      '统计法只学颜色分布，两张图构图不同也能用；逐像素法要求同构图/同机位（能学局部明暗）';
    for (const [value, label] of [
      ['stats-match', '色调+明暗'],
      ['stats-keep', '只换色调'],
      ['pair', '逐像素（同构图）'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      methodSelect.append(option);
    }
    const fitButton = document.createElement('button');
    fitButton.type = 'button';
    fitButton.className = 'cg-btn cg-btn-small cg-primary';
    fitButton.textContent = '拟 LUT';
    fitButton.dataset.fisheraiLutFit = 'true';
    fitButton.title =
      '把「原片→参考」的颜色变化拟成一支可复用的 3D LUT，存进库并套上（默认统计法，参考图可以不同构图）';
    const slotRow = document.createElement('div');
    slotRow.className = 'cg-lut-slot-row';
    slotRow.append(sourceSelect, arrow, referenceSelect);
    const optionRow = document.createElement('div');
    optionRow.className = 'cg-lut-option-row';
    optionRow.append(methodSelect, sizeSelect, fitButton);
    fitBody.append(slotRow, optionRow);
    fit.append(fitSummary, fitBody);

    const foot = document.createElement('div');
    foot.className = 'cg-lut-foot';
    foot.textContent = '缩略图用这一层下面的画面渲染 · 点卡片立刻套用 · 管理里可改名 / 分组 / 删除';

    section.append(head, tools, groupsRow, grid, status, fit, foot);
    container.append(section);

    lutView = { layer, grid, groups: groupsRow, status, count };
    paintLutLibrary();
    void buildThumbs();

    const setStatus = (message: string, error = false): void => setLutStatus(message, error);

    const fillSlotSelect = (select: HTMLSelectElement, preferred: number): void => {
      select.innerHTML = '';
      slots.forEach((slot, index) => {
        const option = document.createElement('option');
        option.value = slot.url;
        option.textContent = `${index + 1}. ${slot.name || '输入图像'}`;
        select.append(option);
      });
      select.disabled = slots.length < 2;
      if (slots.length) {
        const index = Math.max(0, Math.min(slots.length - 1, preferred));
        select.value = slots[index]?.url ?? slots[0].url;
      }
    };
    const baseUrl = compositeBelowUrl(layer) ?? slots[0]?.url ?? '';
    const baseIndex = Math.max(0, slots.findIndex((slot) => slot.url === baseUrl));
    fillSlotSelect(sourceSelect, baseIndex);
    fillSlotSelect(referenceSelect, baseIndex === 0 ? 1 : 0);

    const slotName = (select: HTMLSelectElement): string =>
      String(select.selectedOptions[0]?.textContent ?? '')
        .replace(/^\d+\.\s*/, '')
        .trim();

    manageButton.addEventListener('click', () => {
      lutManage = !lutManage;
      manageButton.textContent = lutManage ? '完成' : '管理';
      manageButton.classList.toggle('cg-active', lutManage);
      paintLutLibrary();
    });
    importButton.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      setStatus(`正在导入 ${file.name}…`);
      void importLutFile(file)
        .then(async (entry) => {
          setLayerParam(layer, 'lutId', entry.id);
          schedule();
          await reloadLutLibrary();
          lutSyncSelect?.(entry.id);
          setStatus(`已导入「${entry.name}」并套上`);
        })
        .catch((error) =>
          setStatus(`导入失败：${error instanceof Error ? error.message : String(error)}`, true),
        );
    });
    refreshButton.addEventListener('click', () => {
      void reloadLutLibrary()
        .then(() => {
          setStatus('已重读 LUT 库');
        })
        .catch((error) =>
          setStatus(`读 LUT 库失败：${error instanceof Error ? error.message : String(error)}`, true),
        );
    });
    clearButton.addEventListener('click', () => {
      setLayerParam(layer, 'lutId', '');
      lutSyncSelect?.('');
      paintLutGrid();
      schedule();
      setStatus('已取消套用（原样输出）');
    });
    fitButton.addEventListener('click', () => {
      const source = sourceSelect.value;
      const reference = referenceSelect.value;
      if (!source || !reference) {
        setStatus('先选原片和参考（都要是画布里的本机素材）', true);
        return;
      }
      if (source === reference) {
        setStatus('原片和参考不能是同一张图', true);
        return;
      }
      const mode = methodSelect.value;
      const statistical = mode !== 'pair';
      const sourceName = slotName(sourceSelect);
      const referenceName = slotName(referenceSelect);
      const fitName =
        sourceName && referenceName && sourceName !== referenceName
          ? `仿色 ${sourceName} → ${referenceName}`.slice(0, 80)
          : '';
      fitButton.disabled = true;
      setStatus(
        statistical
          ? '正在拟 LUT（统计法）：解码两张图 → 学颜色分布 → 烘 3D 表（几秒）…'
          : '正在拟 LUT（逐像素）：解码两张图 → 建网格 → 平滑补洞（十几秒）…',
      );
      void fitLutFromPair({
        sourceUrl: source,
        referenceUrl: reference,
        size: Number(sizeSelect.value) || 33,
        method: statistical ? 'stats' : 'pair',
        lightness: mode === 'stats-keep' ? 'keep' : 'match',
        ...(fitName ? { name: fitName } : {}),
      })
        .then(async (entry) => {
          setLayerParam(layer, 'lutId', entry.id);
          schedule();
          await reloadLutLibrary();
          lutSyncSelect?.(entry.id);
          setStatus(`已生成「${entry.name}」并套上 —— 其他镜头加一层 LUT 选它即可`);
        })
        .catch((error) =>
          setStatus(
            `拟 LUT 失败：${error instanceof Error ? error.message : String(error)}`,
            true,
          ),
        )
        .finally(() => {
          fitButton.disabled = false;
        });
    });
  };

  // ---- 左下两栏：图层属性 / 调整层属性 ---------------------------------

  /** 蒙版：一张小卡片（缩略图 + 「编辑 / 移除」），不再是一条占满宽度的大图。 */
  const maskCard = document.createElement('div');
  maskCard.className = 'cg-mask-card-wrap';
  const renderMaskCard = (): void => {
    maskCard.textContent = '';
    const layer = selectedLayer();
    if (!layer) return;
    const card = document.createElement('div');
    card.className = layer.mask ? 'cg-mask-card cg-has' : 'cg-mask-card';
    if (layer.mask?.invert === true) card.classList.add('cg-inverted');
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'cg-mask-card-thumb';
    thumb.dataset.fisheraiMaskThumb = 'true';
    const inverted = layer.mask?.invert === true;
    const maskBg = cssBackgroundUrl(layer.maskImage);
    if (layer.mask && layer.maskImage && maskBg) {
      thumb.style.backgroundImage = maskBg;
      thumb.title = inverted
        ? '点一下在预览里编辑这份蒙版（已反相：白 = 不生效）'
        : '点一下在预览里编辑这份蒙版';
    } else {
      thumb.classList.add('cg-empty');
      thumb.title = '给这一层加蒙版（局部生效）';
    }
    thumb.addEventListener('click', (event) => {
      event.stopPropagation();
      enterMaskMode(layer.id);
    });

    const main = document.createElement('div');
    main.className = 'cg-mask-card-main';
    const title = document.createElement('span');
    title.className = 'cg-mask-card-title';
    title.textContent = layer.mask ? (inverted ? '蒙版 · 反相' : '蒙版') : '没有蒙版';
    const actions = document.createElement('div');
    actions.className = 'cg-mask-card-actions';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'cg-mini-btn';
    edit.dataset.fisheraiLayerMask = 'true';
    edit.textContent = layer.mask ? '编辑' : '+ 加蒙版';
    edit.title = '在预览里直接画：局部生效（白 = 生效，黑 = 不生效）';
    edit.addEventListener('click', (event) => {
      event.stopPropagation();
      enterMaskMode(layer.id);
    });
    actions.append(edit);
    if (layer.mask) {
      // 反相快捷按钮（用户 2026-12-13：「给蒙版添加反相的快捷按钮」）：
      // 只翻语义（白=生效 ↔ 黑=生效），不动 shapes / 画笔层，也不重栅格化。
      const invert = document.createElement('button');
      invert.type = 'button';
      invert.className = inverted ? 'cg-mini-btn cg-on' : 'cg-mini-btn';
      invert.dataset.fisheraiLayerMaskInvert = 'true';
      invert.setAttribute('aria-pressed', inverted ? 'true' : 'false');
      invert.textContent = '反相';
      invert.title = inverted
        ? '已反相（白 = 不生效 / 黑 = 生效）· 点一下恢复'
        : '把黑白翻过来：白 = 不生效、黑 = 生效（比如「只调主体以外」）';
      invert.addEventListener('click', (event) => {
        event.stopPropagation();
        const before = cloneSnapshot();
        if (layer.mask) layer.mask.invert = !inverted;
        session_.edited = true;
        rebuild();
        renderLayers();
        renderMaskCard();
        maskEditor?.refresh();
        commitHistory(before);
        schedule();
      });
      actions.append(invert);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'cg-mini-btn';
      remove.dataset.fisheraiLayerMaskClear = 'true';
      remove.textContent = '移除';
      remove.title = '删掉这一层的蒙版（恢复整层生效）';
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        const before = cloneSnapshot();
        delete layer.mask;
        delete layer.maskImage;
        delete layer.maskRev;
        if (session_.maskTarget === layer.id) exitMaskMode();
        session_.edited = true;
        renderLayers();
        renderInspector();
        commitHistory(before);
        schedule();
      });
      actions.append(remove);
    }
    main.append(title, actions);
    card.append(thumb, main);
    maskCard.append(card);
  };

  /** 一栏的标题行（名字 + 类型）。 */
  const propsHead = (titleText: string, kindText: string, extraClass = ''): HTMLElement => {
    const head = document.createElement('div');
    head.className = `cg-props-head ${extraClass}`.trim();
    const name = document.createElement('span');
    name.className = 'cg-inspector-title';
    name.textContent = titleText;
    const kind = document.createElement('span');
    kind.className = 'cg-inspector-kind';
    kind.textContent = kindText;
    head.append(name, kind);
    return head;
  };

  /** 右栏编辑哪个调整层：选中调整层就是它；选中源层就是这张图的调整层（记最近点过的那层）。 */
  const adjustTargetFor = (layer: CompositorLayer): CompositorLayer | undefined => {
    const owns = adjustsOf(layersOf(), layer.id);
    if (!owns.length) return undefined;
    const picked = adjustPick[layer.id];
    return owns.find((item) => item.id === picked) ?? owns[owns.length - 1];
  };

  /** 混合模式（图层自己的属性，放在左栏）。 */
  const renderBlendRow = (layer: CompositorLayer): HTMLElement => {
    const blendRow = paramRow('混合模式');
    blendRow.control.append(
      createDropdown(
        MIX_MODES.map((mode) => ({ value: mode, label: MIX_MODE_LABELS[mode] })),
        layer.blend,
        (next) => {
          const before = cloneSnapshot();
          layer.blend = next as LayerBlend;
          session_.edited = true;
          commitHistory(before);
          schedule();
        },
        'cg-blend-select',
      ),
    );
    return blendRow.element;
  };

  /** 图层属性面板：位置 / 缩放 / 旋转 / 坐标（v1.135）。 */
  const renderLayerTransformParams = (layer: CompositorLayer, bodyElement: HTMLElement): void => {
    for (const [key, value] of [
      ['translateX', 0],
      ['translateY', 0],
      ['scale', 1],
      ['rotation', 0],
    ] as const) {
      bodyElement.append(renderNumericParam(layer, key, value));
    }
    const coordRow = paramRow('坐标');
    coordRow.control.append(
      createDropdown(
        [
          { value: 'global', label: '全局 · 画面方向' },
          { value: 'local', label: '局部 · 跟着图层旋转' },
        ],
        String(paramsFor(layer).coords ?? 'global'),
        (next) => {
          const before = cloneSnapshot();
          layer.params.coords = next;
          session_.edited = true;
          commitHistory(before);
          renderInspector();
          schedule();
        },
        'cg-coord-select',
      ),
    );
    bodyElement.append(coordRow.element);
    const note = document.createElement('div');
    note.className = 'cg-inspector-note';
    note.textContent =
      '预览里按 G 移动 / R 旋转 / S 缩放（左键确认、右键取消并复原）；按 X / Y 锁轴，再按一次同一个键切全局/局部。';
    bodyElement.append(note);
  };

  /** 一个调整层的参数控件（色轮 / 曲线 / LUT / 通用滑块），全部进右栏。 */
  const renderAdjustParams = (layer: CompositorLayer, bodyElement: HTMLElement): void => {
    const adjustKind = layer.kind as AdjustKind;
    if (adjustKind === 'colorBalance') {
      bodyElement.append(
        renderColorWheels(proxyNode(layer), (key, value) => setLayerParam(layer, key, value)),
      );
      return;
    }
    if (adjustKind === 'curves') {
      renderCurvesEditor(layer, bodyElement);
      return;
    }
    if (adjustKind === 'lut3d') {
      renderLutControls(layer, bodyElement);
      return;
    }
    const defaults = adjustDefaults(adjustKind);
    // 色散（v1.141）：先给源组那张 Type 菜单（镜头畸变 / 噪声置换），再排数值参数。
    if (adjustKind === 'lensDispersion' || adjustKind === 'prismDispersion') {
      const typeRow = paramRow('模式');
      typeRow.control.append(
        createDropdown(
          [
            { value: 'lens', label: '镜头畸变 · 径向' },
            { value: 'noise', label: '噪声置换 · 2D 噪声场' },
          ],
          String(paramsFor(layer).dispType ?? 'lens'),
          (next) => {
            const before = cloneSnapshot();
            setLayerParam(layer, 'dispType', next);
            session_.edited = true;
            commitHistory(before);
            renderInspector();
            schedule();
          },
          'cg-disptype-select',
        ),
      );
      bodyElement.append(typeRow.element);
    }
    // 方向模糊（v1.143）：OpenToonz 的滤镜类型菜单（线性 / 高斯 / 平坦），其余交给通用滑块。
    if (adjustKind === 'directionalBlur') {
      const filterRow = paramRow('滤镜类型');
      filterRow.control.append(
        createDropdown(
          [
            { value: '0', label: '线性' },
            { value: '1', label: '高斯' },
            { value: '2', label: '平坦' },
          ],
          String(Number(paramsFor(layer).blurFilter ?? 0)),
          (next) => {
            const before = cloneSnapshot();
            setLayerParam(layer, 'blurFilter', Number(next));
            session_.edited = true;
            commitHistory(before);
            renderInspector();
            schedule();
          },
          'cg-blurfilter-select',
        ),
      );
      bodyElement.append(filterRow.element);
    }
    // 散景（v1.143）：光圈形状（圆 / 六边形 / 八边形）。
    if (adjustKind === 'bokeh') {
      const shapeRow = paramRow('光圈');
      shapeRow.control.append(
        createDropdown(
          [
            { value: '0', label: '圆形 · 全开' },
            { value: '1', label: '六边形 · 6 叶' },
            { value: '2', label: '八边形 · 8 叶' },
          ],
          String(Number(paramsFor(layer).bokehShape ?? 0)),
          (next) => {
            const before = cloneSnapshot();
            setLayerParam(layer, 'bokehShape', Number(next));
            session_.edited = true;
            commitHistory(before);
            renderInspector();
            schedule();
          },
          'cg-bokehshape-select',
        ),
      );
      bodyElement.append(shapeRow.element);
    }
    // 眩光（v1.142）：先给类型 / 质量两个下拉，数值参数按类型收窄（Blender 也是换类型换面板）。
    if (adjustKind === 'glare') {
      const current = paramsFor(layer);
      const type = String(current.glareType ?? 'bloom') as GlareType;
      const typeRow = paramRow('类型');
      typeRow.control.append(
        createDropdown(
          GLARE_TYPES.map((value) => ({ value, label: GLARE_TYPE_LABELS[value] })),
          type,
          (next) => {
            const before = cloneSnapshot();
            setLayerParam(layer, 'glareType', next);
            session_.edited = true;
            commitHistory(before);
            renderInspector();
            schedule();
          },
          'cg-glare-type-select',
        ),
      );
      bodyElement.append(typeRow.element);
      const qualityRow = paramRow('质量');
      qualityRow.control.append(
        createDropdown(
          GLARE_QUALITIES.map((value) => ({ value, label: GLARE_QUALITY_LABELS[value] })),
          String(current.glareQuality ?? 'medium'),
          (next) => {
            const before = cloneSnapshot();
            setLayerParam(layer, 'glareQuality', next as GlareQuality);
            session_.edited = true;
            commitHistory(before);
            renderInspector();
            schedule();
          },
          'cg-glare-quality-select',
        ),
      );
      bodyElement.append(qualityRow.element);
      const keys = ['glareThreshold', 'glareSmoothness', 'glareSize', 'glareMix'];
      if (type === 'streaks') keys.push('glareStreaks', 'glareAngle', 'glareFade');
      if (type === 'ghosts') keys.push('glareIterations', 'glareColorMod');
      const defaults = adjustDefaults(adjustKind);
      for (const key of keys) {
        bodyElement.append(renderNumericParam(layer, key, Number(defaults[key] ?? 0)));
      }
      const note = document.createElement('div');
      note.className = 'cg-inspector-note';
      note.textContent =
        '亮度超过阈值的地方才会起眩光；混合 −100% 只有原图、0 各一半、+100% 辉光全叠上去。' +
        '光带/鬼影的角度与衰减只在对应类型下出现。';
      bodyElement.append(note);
      return;
    }
    // 变换层先给「全局 / 局部」坐标开关（Blender 的 Transform Orientation，快捷键 `.`）
    if (adjustKind === 'transform') {
      const coordRow = paramRow('坐标');
      coordRow.control.append(
        createDropdown(
          [
            { value: 'global', label: '全局 · 画面方向' },
            { value: 'local', label: '局部 · 跟着图层旋转' },
          ],
          String(paramsFor(layer).coords ?? 'global'),
          (next) => {
            const before = cloneSnapshot();
            setLayerParam(layer, 'coords', next);
            session_.edited = true;
            commitHistory(before);
            renderInspector();
          },
          'cg-coord-select',
        ),
      );
      bodyElement.append(coordRow.element);
    }
    for (const [key, value] of Object.entries(defaults)) {
      if (typeof value === 'number') {
        bodyElement.append(renderNumericParam(layer, key, value));
        continue;
      }
      if (typeof value === 'string') continue;
      if (typeof value === 'boolean') {
        const row = paramRow(paramMeta(key).label);
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = paramsFor(layer)[key] !== false;
        checkbox.dataset.param = key;
        checkbox.addEventListener('change', () => {
          const before = cloneSnapshot();
          setLayerParam(layer, key, checkbox.checked);
          session_.edited = true;
          commitHistory(before);
        });
        row.control.append(checkbox);
        bodyElement.append(row.element);
      }
    }
    // 变换层的 X/Y 是「画面宽/高的百分比」，不是像素；写一句省得来回试范围。
    if (adjustKind === 'transform') {
      const note = document.createElement('div');
      note.className = 'cg-inspector-note';
      note.textContent =
        'X / Y 按画面宽高的百分比算：+Y 往上、拖到 ±100% 就是整幅移出取景框；双击滑块复位。' +
        '坐标切到「局部」时平移跟着图层自身的旋转走（`.` 键切换）。';
      bodyElement.append(note);
    }
  };

  /**
   * 左下两栏（v1.137）：
   *   左（窄）= 图层属性（不透明度 / 混合模式 / 蒙版 / 位置缩放旋转），
   *   右（宽）= 调整层属性（选中调整层就是它；选中源层就是这张图的调整层）。
   * 两边都跟着当前选中的层走：选中 01 显示 01 的，选中 03 一起切到 03。
   */
  const renderInspector = (): void => {
    layerProps.textContent = '';
    adjustProps.textContent = '';
    const layer = selectedLayer();
    if (!layer) {
      for (const pane of [layerProps, adjustProps]) {
        const empty = document.createElement('div');
        empty.className = 'cg-props-empty';
        empty.textContent = '在右边点一层开始调色';
        pane.append(empty);
      }
      return;
    }

    // ---------- 左：图层属性（窄栏）----------
    layerProps.append(
      propsHead(layer.name, isSource(layer) ? '原片层' : adjustLabel(layer.kind as AdjustKind), 'cg-props-head-layer'),
    );
    const bodyElement = document.createElement('div');
    bodyElement.className = 'cg-props-body';
    bodyElement.dataset.fisheraiPropsBody = 'layer';
    bodyElement.append(renderOpacityRow(layer));
    if (!isSource(layer)) bodyElement.append(renderBlendRow(layer));
    renderMaskCard();
    bodyElement.append(maskCard);
    if (isSource(layer)) {
      const info = document.createElement('div');
      info.className = 'cg-inspector-note';
      info.textContent = `来自上游第 ${(layer.port ?? 0) + 1} 张图${layer.place ? ' · 按原位摆放' : ' · 铺满画面'}`;
      bodyElement.append(info);
      // 图层自己的属性面板（位置 / 缩放 / 旋转 / 坐标）
      renderLayerTransformParams(layer, bodyElement);
    }
    layerProps.append(bodyElement);

    // ---------- 右：调整层属性（宽栏）----------
    const following = isSource(layer);
    const target = following ? adjustTargetFor(layer) : layer;
    const adjustHead = propsHead(
      target ? target.name : '没有调整层',
      following ? `跟随「${layer.name}」` : '调整层',
      'cg-props-head-adjust',
    );
    const adjustBody = document.createElement('div');
    adjustBody.className = 'cg-props-body';
    adjustBody.dataset.fisheraiPropsBody = 'adjust';

    if (following) {
      const chips = document.createElement('div');
      chips.className = 'cg-adjust-chips';
      for (const item of adjustsOf(layersOf(), layer.id)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'cg-adjust-chip';
        chip.dataset.adjustChip = item.id;
        if (target && item.id === target.id) chip.classList.add('cg-active');
        chip.textContent = item.name;
        chip.title = `右栏改成编辑「${item.name}」的参数（左栏仍是「${layer.name}」）`;
        chip.addEventListener('click', (event) => {
          event.stopPropagation();
          adjustPick[layer.id] = item.id;
          renderInspector();
        });
        chips.append(chip);
      }
      const addChip = document.createElement('button');
      addChip.type = 'button';
      addChip.className = 'cg-adjust-chip cg-adjust-chip-add';
      addChip.textContent = target ? '＋' : '＋ 加调整层';
      addChip.title = '给这一层加一个调整层（加完右栏切到新的那层，左栏还停在这一层）';
      addChip.addEventListener('click', (event) => {
        event.stopPropagation();
        openAddMenu(true);
      });
      chips.append(addChip);
      adjustBody.append(chips);
    }

    if (!target) {
      const empty = document.createElement('div');
      empty.className = 'cg-props-empty';
      empty.textContent = following
        ? '这张图还没有调整层：点上面的「＋ 加调整层」，或直接用下面的图层栈加。'
        : '先选中一张图（图层），再在它的调整层上调色';
      adjustBody.append(empty);
    } else {
      const note = document.createElement('div');
      note.className = 'cg-props-note';
      note.textContent = following
        ? `这一栏是「${target.name}」的参数：只作用于「${layer.name}」这张图；图层自身的位置 / 不透明度在左边。`
        : `「${target.name}」只作用于它挂的那张图；整层的强度 / 混合模式在左边。`;
      adjustBody.append(note);
      renderAdjustParams(target, adjustBody);
    }
    adjustProps.append(adjustHead, adjustBody);
  };

  // ---- 加层菜单 --------------------------------------------------------
  let addMenu: HTMLElement | null = null;
  let addMenuCleanup: (() => void) | null = null;
  const closeAddMenu = (): void => {
    addMenuCleanup?.();
    addMenuCleanup = null;
    addMenu?.remove();
    addMenu = null;
  };

  const openAddMenu = (keepSelection = false): void => {
    addMenuKeepSelection = keepSelection;
    if (addMenu) {
      closeAddMenu();
      return;
    }
    const menu = document.createElement('div');
    menu.className = 'cg-menu cg-add-menu';
    menu.dataset.fisheraiAddMenu = 'true';
    menu.addEventListener('pointerdown', (event) => event.stopPropagation());
    const groups = new Map<string, AdjustKind[]>();
    for (const kind of ADJUST_KINDS) {
      const category = specOf(kind as CompositorKind).category || '颜色';
      const bucket = groups.get(category) ?? [];
      bucket.push(kind);
      groups.set(category, bucket);
    }
    // v1.135 改版：一列 13 项在竖屏上顶到屏幕外、每项还是浏览器默认按钮的灰底
    // （.cg-menu-item 之前只写了颜色/内边距，没重置 button 的外观）。现在：
    //   分组标题「色点 + 名字 + 细线」→ 两列网格 → 底部一句作用范围说明；
    //   宽度由 CSS 给（.cg-add-menu），这里只负责摆位置。
    for (const [category, kinds] of groups) {
      const section = document.createElement('div');
      section.className = 'cg-menu-section';
      const sectionDot = document.createElement('span');
      sectionDot.className = 'cg-menu-section-dot';
      sectionDot.style.background = KIND_COLORS[category] ?? '#8b98ab';
      const sectionText = document.createElement('span');
      sectionText.textContent = category;
      section.append(sectionDot, sectionText);
      menu.append(section);
      const grid = document.createElement('div');
      grid.className = 'cg-menu-grid';
      for (const kind of kinds) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'cg-menu-item';
        item.dataset.kind = kind;
        const dot = document.createElement('span');
        dot.className = 'cg-menu-dot';
        dot.style.background = KIND_COLORS[category] ?? '#8b98ab';
        const text = document.createElement('span');
        text.className = 'cg-menu-item-label';
        text.textContent = adjustLabel(kind);
        item.append(dot, text);
        item.addEventListener('click', () => {
          closeAddMenu();
          addLayer(kind);
        });
        grid.append(item);
      }
      menu.append(grid);
    }
    const foot = document.createElement('div');
    foot.className = 'cg-menu-foot';
    foot.textContent = '调整层作用于它下面的所有层';
    menu.append(foot);
    // 挂进 .cg-root：继承它的字体/配色（以前挂 body，只拿到浏览器默认字体）。
    // .cg-root 是 position: fixed 且没有 transform/filter 祖先，菜单本身 fixed 不受影响。
    root.append(menu);
    const rect = addButton.getBoundingClientRect();
    const menuBox = menu.getBoundingClientRect();
    const menuHeight = Math.max(menuBox.height, menu.scrollHeight, 200);
    // 与 styles.ts 的 .cg-add-menu 宽度保持一致（300）
    const width = menuBox.width || 300;
    const left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
    let top_ = rect.top - menuHeight - 8;
    if (top_ < 8) top_ = Math.min(window.innerHeight - menuHeight - 8, rect.bottom + 8);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top_)}px`;
    addMenu = menu;
    const onOutside = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (menu.contains(target) || addButton.contains(target)) return;
      closeAddMenu();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeAddMenu();
      }
    };
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    addMenuCleanup = () => {
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('keydown', onKey, true);
    };
  };

  // ---- 顶栏动作 --------------------------------------------------------
  const onTopClick = (event: MouseEvent): void => {
    const act = (event.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'scopes') {
      session_.scope.visible = !session_.scope.visible;
      applyScopeVisibility();
      return;
    }
    if (act === 'undo') return undoGraph();
    if (act === 'redo') return redoGraph();
    if (act === 'cancel') {
      requestCancel();
      return;
    }
    if (act === 'apply') void apply();
  };

  let discardArmed = false;
  let discardTimer = 0;
  const requestCancel = (): void => {
    if (!session_.edited) {
      closeCompositorEditor();
      return;
    }
    if (discardArmed) {
      window.clearTimeout(discardTimer);
      closeCompositorEditor();
      return;
    }
    discardArmed = true;
    session_.toast('再点一次「放弃修改」才丢弃这次调整；要保存请点「保存并退出」或按 Esc');
    discardTimer = window.setTimeout(() => {
      discardArmed = false;
    }, 5000);
  };

  // ---- 保存 ------------------------------------------------------------
  let applyLostCanvas = false;
  const apply = async (): Promise<boolean> => {
    const engine = session_.engine;
    if (!engine) {
      session_.toast('调色引擎还没准备好', true);
      return false;
    }
    applyLostCanvas = false;
    applyButton.disabled = true;
    let exported = false;
    try {
      const graph = rebuild();
      engine.setGraph(graph);
      engine.setSize(session_.size.width, session_.size.height);
      previewCanvas.width = session_.size.width;
      previewCanvas.height = session_.size.height;
      const targets = chooseApplyTargets(graph);
      let dataUrl: string | null = null;
      for (const candidate of targets) {
        if (!graph.edges.some((edge) => edge.toNode === candidate)) continue;
        const order = evaluationOrder(graph, candidate);
        if (order.error) continue;
        const texture = engine.evaluate(candidate);
        const output = texture ? engine.exportDataUrl(candidate) : null;
        if (output) {
          dataUrl = output;
          break;
        }
      }
      if (!dataUrl) {
        session_.toast('没导出来图像：这一层栈里至少要有可见的原片层。', true);
        return false;
      }
      exported = true;
      await options.onApply({
        graph: {
          version: 3,
          layers: JSON.parse(JSON.stringify(layersOf())) as CompositorLayer[],
          folders: JSON.parse(JSON.stringify(session_.doc.folders ?? [])) as LayerFolder[],
          ui: { layersCollapsed: session_.doc.ui?.layersCollapsed === true },
          scope: {
            kind: session_.scope.kind,
            visible: session_.scope.visible,
            width: Math.round(session_.scope.width),
            height: Math.round(session_.scope.height),
          },
        },
        dataUrl,
      });
      session_.toast('已保存，正在写回画布');
      closeCompositorEditor();
      return true;
    } catch (error) {
      if (exported) applyLostCanvas = true;
      session_.toast(error instanceof Error ? error.message : String(error), true);
      return false;
    } finally {
      if (session_ === session) {
        applyButton.disabled = false;
        schedule();
      }
    }
  };

  const exitWithSave = async (): Promise<void> => {
    if (!session_.edited) {
      closeCompositorEditor();
      return;
    }
    if (applyLostCanvas) {
      closeCompositorEditor();
      return;
    }
    await apply();
  };

  // ---- 键盘 ------------------------------------------------------------
  const isEditable = (target: EventTarget | null): boolean => {
    const element = target as HTMLElement | null;
    if (!element) return false;
    const tag = element.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable;
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (session_.maskMode && maskEditor?.handleKey?.(event)) return;
    if (isEditable(event.target)) return;
    // 图层变换工具激活时：X/Y 锁轴（再按一次切全局/局部）、回车确认、Esc 取消
    if (layerTool) {
      const key = event.key.toLowerCase();
      if (key === 'x' || key === 'y') {
        event.preventDefault();
        event.stopPropagation();
        const axis = key as 'x' | 'y';
        if (layerTool.axis !== axis) {
          layerTool.axis = axis;
          layerTool.coords = 'global';
          session_.toast(`锁 ${axis.toUpperCase()} 轴 · 全局坐标（再按一次 ${axis.toUpperCase()} 切局部）`);
        } else {
          layerTool.coords = layerTool.coords === 'local' ? 'global' : 'local';
          session_.toast(
            `锁 ${axis.toUpperCase()} 轴 · ${layerTool.coords === 'local' ? '局部' : '全局'}坐标`,
          );
        }
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        finishLayerTool(true);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finishLayerTool(false);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const meta = event.ctrlKey || event.metaKey;
    if (meta && (event.key === 'z' || event.key === 'Z')) {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) redoGraph();
      else undoGraph();
      return;
    }
    if (meta && (event.key === 'y' || event.key === 'Y')) {
      event.preventDefault();
      event.stopPropagation();
      redoGraph();
      return;
    }
    if (!meta && !event.altKey && !event.shiftKey) {
      const key = event.key.toLowerCase();
      if (key === 'g' || key === 'r' || key === 's') {
        event.preventDefault();
        event.stopPropagation();
        startLayerTool(key === 'g' ? 'move' : key === 'r' ? 'rotate' : 'scale');
        return;
      }
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (openSelectPopup) {
        closePopup();
        return;
      }
      if (addMenu) {
        closeAddMenu();
        return;
      }
      if (session_.maskMode) {
        exitMaskMode();
        return;
      }
      void exitWithSave();
      return;
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      const layer = selectedLayer();
      if (!layer || isSource(layer)) return;
      event.preventDefault();
      event.stopPropagation();
      removeLayer(layer.id);
      return;
    }
    if (event.key === '.') {
      // Blender 的 `.`：切换变换层的坐标方向（Global / Local）
      const layer = selectedLayer();
      if (!layer || isSource(layer) || layer.kind !== 'transform') return;
      event.preventDefault();
      event.stopPropagation();
      const before = cloneSnapshot();
      const next = String(paramsFor(layer).coords ?? 'global') === 'local' ? 'global' : 'local';
      setLayerParam(layer, 'coords', next);
      session_.edited = true;
      renderInspector();
      commitHistory(before);
      session_.toast(next === 'local' ? '坐标：局部（平移跟着图层旋转）' : '坐标：全局（画面方向）');
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (event.altKey) return; // Alt+↑/↓ 是图层排序（在行自己身上处理）
      const rows: CompositorLayer[] = [];
      for (const group of [...groupsOf()].reverse()) {
        rows.push(group.source);
        for (const adjust of [...group.adjusts].reverse()) rows.push(adjust);
      }
      if (rows.length < 2) return;
      const current = selectedLayer();
      const index = current ? rows.findIndex((layer) => layer.id === current.id) : -1;
      const next = event.key === 'ArrowUp' ? index - 1 : index + 1;
      if (next < 0 || next >= rows.length) return;
      event.preventDefault();
      event.stopPropagation();
      selectLayer(rows[next].id);
    }
  };

  session_.onKey = onKeyDown;
  const signal = session_.controller.signal;
  root.addEventListener(
    'pointerdown',
    (event: PointerEvent) => {
      closeAddMenu();
      // 图层变换工具（G/R/S）激活时，点面板其它地方 = 确认这次变换
      if (layerTool && !previewBox.contains(event.target as Node)) finishLayerTool(true);
    },
    { signal, capture: false },
  );
  addButton.addEventListener('click', (event) => {
    event.stopPropagation();
    openAddMenu();
  });
  folderButton.addEventListener('click', (event) => {
    event.stopPropagation();
    addFolder();
  });
  collapseButton.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleLayersCollapsed(true);
  });
  expandButton.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleLayersCollapsed(false);
  });
  previewBox.addEventListener('wheel', onPreviewWheel, { passive: false, signal });
  previewBox.addEventListener('pointerdown', onPreviewPointerDown, { signal });
  previewBox.addEventListener('dblclick', () => resetPreviewView(), { signal });
  previewModes.addEventListener('click', (event: MouseEvent) => {
    const mode = (event.target as HTMLElement).closest<HTMLElement>('[data-mode]')?.dataset.mode;
    if (mode === 'mask') enterMaskMode();
    else if (mode === 'viewer') exitMaskMode();
  });
  scopeTabs.addEventListener('click', (event: MouseEvent) => {
    const kind = (event.target as HTMLElement).closest<HTMLElement>('[data-scope]')?.dataset
      .scope as ScopeKind | undefined;
    if (!kind) return;
    session_.scope.kind = kind;
    paintScope();
  });
  window.addEventListener(
    'resize',
    () => {
      if (session_.scope.visible) paintScope();
    },
    { signal, passive: true },
  );
  top.addEventListener('click', onTopClick, { signal });
  document.addEventListener('keydown', onKeyDown, { signal });
  window.addEventListener(
    'pointermove',
    (event: PointerEvent) => {
      const uv = pointerUv(event);
      if (uv) lastPreviewPointer = uv;
      if (layerTool) {
        updateLayerTool(event);
        return;
      }
      const drag = session_.layerDrag;
      if (drag) {
        if (!drag.moved && Math.abs(event.clientY - drag.startY) > 4) {
          drag.moved = true;
          list.classList.add('cg-reordering');
          drag.rows.forEach((row) => {
            if (row.dataset.layerId === drag.id) row.classList.add('cg-dragging');
          });
        }
        return;
      }
      const scope = scopeResize;
      if (scope) {
        updateScopeResize(event);
        return;
      }
      const pan = session_.previewPan;
      if (pan) {
        session_.preview = {
          zoom: session_.preview.zoom,
          x: pan.x + (event.clientX - pan.clientX),
          y: pan.y + (event.clientY - pan.clientY),
        };
        applyPreviewView();
      }
    },
    { signal },
  );
  window.addEventListener(
    'pointerup',
    (event: PointerEvent) => {
      if (session_.layerDrag) {
        finishLayerDrag(event);
        list.classList.remove('cg-reordering');
      }
      if (scopeResize) endScopeResize();
      if (session_.previewPan) {
        session_.previewPan = null;
        previewBox.classList.remove('cg-preview-panning');
      }
    },
    { signal },
  );
  window.addEventListener(
    'pointercancel',
    () => {
      if (session_.layerDrag) {
        const drag = session_.layerDrag;
        session_.layerDrag = null;
        for (const row of drag.rows) row.classList.remove('cg-dragging', 'cg-drop');
        list.classList.remove('cg-reordering');
      }
      if (scopeResize) endScopeResize();
      if (session_.previewPan) {
        session_.previewPan = null;
        previewBox.classList.remove('cg-preview-panning');
      }
    },
    { signal },
  );
  // 右键菜单在面板里一律压掉（画布的上下文菜单不该穿透进来）
  const suppressContextMenu = (event: Event) => event.preventDefault();
  root.addEventListener('contextmenu', suppressContextMenu, { signal });

  renderLayers();
  renderInspector();
  applyPreviewView();
  applyMaskMode();
  applyScopeVisibility();
  applyLayersCollapsed();
  refreshHistoryButtons();
  initEngines();
  resolveSize();
  meta.textContent = options.images.length
    ? `加载中 · ${options.images.length} 张输入`
    : '没有输入图像';
  schedule();
  const notice = migrationNotice(options.graph, slots);
  if (notice) session_.toast(notice, true);
}

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/["\\]/g, '\\$&');
}

export function closeCompositorEditor(): void {
  if (!session) return;
  const current = session;
  session = null;
  current.destroyed = true;
  closePopup();
  const editorOpen = !!maskEditor;
  maskEditor?.destroy();
  maskEditor = null;
  if (editorOpen) document.querySelectorAll('.cg-mask-hud').forEach((element) => element.remove());
  document.querySelectorAll('.cg-select-list, .cg-add-menu').forEach((element) => element.remove());
  if (current.history.pendingTimer) window.clearTimeout(current.history.pendingTimer);
  current.history.pendingTimer = 0;
  current.history.pending = null;
  if (current.frame !== null) {
    if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(current.frame);
    else window.clearTimeout(current.frame);
  }
  current.controller.abort();
  current.root.remove();
  document.body.style.overflow = current.previousOverflow;
  current.engine?.destroy();
  current.options.onClose?.();
}

export function isCompositorOpen(): boolean {
  return !!session;
}

export function compositorReport(): Record<string, unknown> {
  if (!session) return { open: false };
  const graph = session.graph;
  const folders = session.doc.folders ?? [];
  const selectedInDoc = session.doc.layers.find((item) => item.id === session?.selected);
  const selectedAdjustTarget = (() => {
    if (!selectedInDoc) return '';
    if (selectedInDoc.kind !== 'source') return selectedInDoc.id;
    const owns = session?.doc.layers.filter(
      (item) => item.kind !== 'source' && item.attach === selectedInDoc.id,
    );
    return owns && owns.length ? owns[owns.length - 1].id : '';
  })();
  return {
    open: true,
    /** 图层数（底 → 顶）。 */
    layerCount: session.doc.layers.length,
    selected: session.selected,
    edited: session.edited,
    topbarInset: session.root.style.getPropertyValue('--cg-topbar-right') || '0px',
    preview: {
      zoom: Number(session.preview.zoom.toFixed(2)),
      x: Math.round(session.preview.x),
      y: Math.round(session.preview.y),
    },
    scope: {
      visible: session.scope.visible,
      kind: session.scope.kind,
      hasImage: !!session.scope.image,
      width: Math.round(session.scope.width),
      height: Math.round(session.scope.height),
      clipShadow: Number(session.scope.clipShadow.toFixed(4)),
      clipHighlight: Number(session.scope.clipHighlight.toFixed(4)),
    },
    maskMode: session.maskMode,
    maskTarget: session.maskTarget,
    maskTools: maskEditor ? maskEditor.state() : null,
    /** 界面状态（v1.137）：图层栈收起来了没有。 */
    layersCollapsed: session.doc.ui?.layersCollapsed === true,
    /** 层组（文件夹）：成员数按「源层 + 它的调整层」算。 */
    folders: folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
      collapsed: folder.collapsed === true,
      members: folderMemberCount(session?.doc.layers ?? [], folder.id),
    })),
    /** 右栏现在编辑的调整层 id（选中源层时 = 它的调整层）。 */
    adjustTarget: selectedAdjustTarget,
    /** 遮罩形状（回归读数）：归一化控制点，y 向下。 */
    maskShapes: session.doc.layers
      .filter((layer) => !!layer.mask)
      .map((layer) => ({
        id: layer.id,
        shapes: (layer.mask?.shapes ?? []).map((shape) => ({
          kind: shape.kind,
          closed: shape.closed,
          points: shape.points.slice(0, 16),
        })),
      })),
    history: {
      canUndo: !!session.history.past.length || !!session.history.pending,
      canRedo: !!session.history.future.length,
      undo: session.history.past.length,
      redo: session.history.future.length,
    },
    layers: session.doc.layers.map((layer) => ({
      id: layer.id,
      kind: layer.kind,
      name: layer.name,
      attach: layer.attach ?? '',
      folder: layer.folder ?? '',
      visible: layer.visible !== false,
      opacity: Number(layer.opacity.toFixed(3)),
      blend: layer.blend,
      port: layer.port ?? 0,
      placed: !!layer.place,
      mask: !!layer.mask,
      maskPoints: layer.mask
        ? layer.mask.shapes.reduce((sum, shape) => sum + shape.points.length / 2, 0)
        : 0,
      maskKinds: layer.mask ? layer.mask.shapes.map((shape) => shape.kind) : [],
      maskInvert: layer.mask?.invert === true,
      params: JSON.parse(JSON.stringify(layer.params)) as Record<string, unknown>,
    })),
    /** 生成出来的节点图（回归用；界面上已经看不到它了）。 */
    graph: {
      nodeCount: graph.nodes.length,
      edgeCount: graph.edges.length,
      nodes: graph.nodes.map((node) => ({ id: node.id, kind: node.kind })),
      edges: graph.edges.map((edge: CompositorEdge) => ({
        from: edge.fromNode,
        fromPort: edge.fromPort,
        to: edge.toNode,
        toPort: edge.toPort,
      })),
    },
    images: session.options.images.length,
    slots: session.slots.map((slot) => ({ name: slot.name ?? '', url: slot.url, layered: slot.layered })),
  };
}

/* ------------------------------------------------------------------ */
/* 回归用的纯函数（不依赖 DOM）                                          */
/* ------------------------------------------------------------------ */

/** 回归用：默认图必须把输入同时接到输出与预览。 */
export function defaultGraphIsWired(inputCount: number): boolean {
  const graph = createDefaultGraph(inputCount);
  const ports = inputPortsFor(graph.edges, 'input');
  return (
    ports.length === Math.max(1, inputCount) &&
    graph.edges.some((edge) => edge.toNode === 'output') &&
    graph.edges.some((edge) => edge.toNode === 'viewer')
  );
}

/** 回归用：连接后同一输入口只有一条边（后连的覆盖先连的）。 */
export function edgeReplacementWorks(): boolean {
  let graph = createDefaultGraph(1);
  graph = connect(graph, 'input', 0, 'output', 0);
  const incoming = graph.edges.filter((edge) => edge.toNode === 'output');
  return incoming.length === 1 && incoming[0].id === edgeId('input', 0, 'output', 0);
}

/** 回归用：新建的调整层带不带默认参数（色轮那层是 12 个通道值）。 */
export function adjustLayerSummary(): Array<{ kind: string; keys: string[] }> {
  return ADJUST_KINDS.map((kind) => ({ kind, keys: Object.keys(adjustDefaults(kind)) }));
}

/** 回归用：图层文档里的一层是不是可用的「一层」（老图迁移后每层都得有 id + 名字）。 */
export function layerLooksUsable(layer: CompositorLayer): boolean {
  return !!(layer && layer.id && layer.name && (layer.kind === 'source' || isAdjustKind(layer.kind)));
}

/** 回归用：`newLayerId` 保证互不相同。 */
export function layerIdsAreUnique(count: number): boolean {
  const ids = new Set<string>();
  for (let index = 0; index < count; index += 1) ids.add(newLayerId());
  return ids.size === count;
}

/** 让 `specOf` / `paramsOf` 这两个纯函数也在产物里有引用（搬代码时别被 tree-shake 掉）。 */
export const layerHelpers = { specOf, paramsOf, targetIsRawInput };
