/**
 * 画布应用入口（浏览器 ESM，由 CanvasPanel 动态 import）。
 *
 * 这一层只干三件事：
 *   1. 注入画布样式；
 *   2. 跑 AIFISHER 的「应用装配」（那些 installXxx：剪贴板/连线/编组/快捷键/window 全局…）；
 *   3. 在给定容器里用**自带的 React 19** 起一个独立 root 渲染 CanvasApplication。
 *
 * 为什么要独立 root + 自带 React：
 *   AIFISHER 上游是 React 19，DSH 模块表给插件的是 React 18。hooks 分发器只能有一个，
 *   把 React 19 的 hook 调用挂到 React 18 的渲染器上会直接崩。两者彻底隔开最稳：
 *   DSH 那边只是渲染一个空容器 <div>，画布在自己的 root 里跑。
 */
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { setCanvasPortalTarget } from '../../canvas-ui/lib/portal';
import { useCanvasReact } from '../../canvas-ui/lib/react';
import { canvasNodeSearchReport } from '../../canvas-ui/canvas/CanvasNodeSearchStore';
import { canvasLastModelReport } from '../../canvas-ui/canvas/CanvasLastModel';
import { buildNodeSearchCatalog } from '../../canvas-ui/canvas/CanvasNodeSearchRank';
import { installCanvasStyles } from './styles';
import { installCanvasBootstrap, bootstrapInstallerNames } from './bootstrap';
import { CanvasStage, canvasBindingReport, canvasViewInjectionReport } from './stage';
import { installCanvasDiagnostics, installImageLoadTelemetry, reportCanvasError, reportCanvasInfo } from './diagnostics';
import { installSaveTelemetry } from './saveTelemetry';
import { canvasGridReport, mountCanvasGrid } from './canvasGrid';
import { canvasGestureReport, installCanvasGesture } from './gesture';
import {
  perfEnabled,
  perfSettingReport,
  setPerfEnabled,
  subscribePerf,
} from './perfSettings';
import { canvasThumbsReport, installCanvasThumbs } from './thumbs';
import {
  edgeVisibilityReport,
  installEdgeVisibility,
} from './edgeVisibility';
import { mountBootSplash, bootSplashReport } from './bootSplash';
import { generationDotsReport, installCanvasGenerationDots } from './genDots';
import {
  canvasUiScaleReport,
  currentUiScale,
  resetUiScale,
  setUiScale,
  stepUiScale,
  UI_SCALE_STEPS,
} from './uiScale';
import { knifeReport } from './knife';
import {
  CanvasGenerationBatches,
  batchesControl as generationBatchesControl,
  generationBatchesReport as generationBatchesReportOf,
  visibleGenerationBatches,
} from '../../canvas-ui/canvas/CanvasGenerationBatches';
import { storyboardReport } from '../../canvas-ui/canvas/CanvasStoryboard';
import { copilotReport } from '../../canvas-ui/canvas/CanvasCopilot';
import { CanvasOutpaintStudio } from '../../canvas-ui/canvas/CanvasOutpaintStudio';
import { CanvasProjectsPage } from '../../canvas-ui/canvas/CanvasProjectsPage';
import { CanvasSettingsPage } from '../../canvas-ui/canvas/CanvasSettingsPage';
import {
  canvasPagesReport,
  currentCanvasPage,
  installCanvasPagesBridge,
} from '../../canvas-ui/canvas/CanvasPagesStore';
import { canvasHomeReport, installCanvasHomePage } from './homePage';
import {
  installOutpaintStudioBridge,
  outpaintStudioReport,
} from '../../canvas-ui/canvas/CanvasOutpaintStudioStore';

export interface CanvasHandle {
  /** 卸载画布：root.unmount + 撤销装配 + 移除样式。 */
  dispose(): void;
}

/**
 * 错误边界：画布任何组件抛错都不能白屏到无从排查 —— 就地渲染可读信息，
 * 并把异常 POST 回 host（/api/aifisher/canvas/diagnostics），agent 能直接读到。
 */
class CanvasErrorBoundary extends React.Component<
  { children?: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children?: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    // 排查用：把首个画布异常留在全局，脚本可以直接读（不必翻控制台）。
    const globals = globalThis as unknown as {
      __DSH_CANVAS_LAST_ERROR__?: { message: string; stack?: string; componentStack?: string };
    };
    globals.__DSH_CANVAS_LAST_ERROR__ ??= {
      message: error.message,
      stack: error.stack,
      componentStack: info.componentStack ?? undefined,
    };
    reportCanvasError(`画布组件异常：${error.message}`, {
      stack: error.stack,
      componentStack: info.componentStack ?? undefined,
    });
  }

  render() {
    if (!this.state.error) return this.props.children ?? null;
    return React.createElement(
      'div',
      {
        style: {
          padding: 24,
          color: '#f2b8b5',
          font: '13px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        },
      },
      React.createElement('strong', null, '画布渲染出错'),
      React.createElement('pre', { style: { whiteSpace: 'pre-wrap', color: '#cfd3dc' } },
        this.state.error.message,
        '\n',
        this.state.error.stack ?? '',
      ),
    );
  }
}

/** 画布构建信息：排查「页面拿的是不是新代码」用。 */
export function canvasAppBuildInfo(): Record<string, unknown> {
  return {
    entry: 'lib/canvas/canvas-app.js',
    installers: bootstrapInstallerNames(),
    react: (React as unknown as { version?: string }).version ?? 'unknown',
    bindings: canvasBindingReport(),
    injections: canvasViewInjectionReport(),
    grid: canvasGridReport(),
    // v1.107：手势降载（卡不卡先看这里：active 有值就说明正在降载）+ 缩略图管线读数
    gesture: canvasGestureReport(),
    thumbs: canvasThumbsReport(),
    // v1.122：性能优化开关（默认关；开着手势期间才降载）
    perf: perfSettingReport(),
    // v1.123：连线显隐（默认显示；隐藏时节点之间的曲线连线不画，数据不动）
    edges: edgeVisibilityReport(),
    // v1.81：界面缩放读数 + 生成中噪波点阵（排查「胶囊没反应 / 点阵不出现」用）
    uiScale: canvasUiScaleReport(),
    generationDots: generationDotsReport(),
    // 节点搜索：请求计数 / 订阅者数 / 候选目录规模（「Shift+A 没反应」时先看这几个数）
    nodeSearch: {
      ...canvasNodeSearchReport(),
      candidates: buildNodeSearchCatalog().length,
      panel: document.querySelector('[data-fisherai-node-search-panel]') ? 'open' : 'closed',
    },
    // 新节点默认模型（v1.40）：按 kind 记着的模型 + 存档状态 + 命中/未命中次数
    // （「新建节点还是旧模型」时先看这里：是没记上，还是记着的模型已经不在目录里）
    lastModel: canvasLastModelReport(),
    // 切刀（v1.49）：装没装 / 认得出几条连线 / 切过几刀（「Ctrl+右键没反应」时先看这里）
    knife: knifeReport(),
    // 生成批次确认卡（v1.58）：桥挂上没有 / 当前有几批待确认（「看不到确认按钮」时先看这里）
    generationBatches: generationBatchesReportOf(),
    // 分镜板（v1.59）：开没开 / 认出几镜 / 在不在播放
    storyboard: storyboardReport(),
    // 主动副驾（v1.59）：开没开 / 胶囊在不在 / 几条建议（「副驾不出现」时先看这里）
    copilot: copilotReport(),
    // 整页扩图（v1.83）：桥挂上没有 / 有没有打开 / 页面在不在（「点扩图没反应」时先看这里）
    outpaintStudio: outpaintStudioReport(),
    // 页面层（v1.84）：项目库 / 设置开的是哪一屏、页面在不在 DOM 里、桥挂上没有
    pages: canvasPagesReport(),
    // 画布首屏（v1.85）：底下是不是 vendor 旧看板、自动开过项目库没有、拦下过几次开设置请求
    home: canvasHomeReport(),
    // 启动动画（v1.91 / 开关 v1.110）：开关、本次页面播过没有、层现在在不在 DOM 里
    // （「动画没出来 / 又播了一次」时先看这一段）
    bootSplash: bootSplashReport(),
    // 打开画布的当前屏（null = 画布视图）
    page: currentCanvasPage()?.id ?? null,
  };
}

/**
 * 生成批次确认卡（v1.58）。
 *
 * 挂成画布容器的兄弟图层，而不是塞进 vendor 的 React 树：上游那张卡在被压掉的
 * `canvasAgentPanel` 里，我们这版没有那个面板（见 CanvasShell 的 SUPPRESS_VENDOR_AGENT_CSS），
 * 所以确认入口必须自带。数据仍来自画布自己的 `canvasCreationControl`（vendor 补丁 3.8v 挂到
 * `window.__FISHERAI_CANVAS_GENERATION_BATCHES__`），`approve/cancel` 只在页面里调得动。
 */
const GenerationBatchesOverlay = () => CanvasGenerationBatches(React, {});
GenerationBatchesOverlay.displayName = 'GenerationBatchesOverlay';

/**
 * 整页扩图工作台（v1.83）。
 *
 * 与生成批次卡同一条理由：**挂成画布容器的兄弟图层**，不塞进 vendor 的 React 树。
 * 节点工具条里的「扩图」按钮通过 `__FISHERAI_CANVAS_OUTPAINT_PAGE__.open(node)` 把
 * 「要扩哪张图」交给这里，工作台自己 portal 到 `.af-canvas-mount`、按画布真实矩形铺满
 * （v1.82 把节点气泡放大到 880/560 都越界，就是因为 `fixed` 被困在带 transform 的 viewport 里）。
 */
const OutpaintStudioOverlay = () => CanvasOutpaintStudio(React, {});
OutpaintStudioOverlay.displayName = 'OutpaintStudioOverlay';

/**
 * 页面层（v1.84）：项目库 + 设置。
 *
 * 与扩图工作台同一套做法（兄弟图层 + portal 到 `.af-canvas-mount`），区别只是**同一时刻只开一屏**
 * ——「现在开哪一屏」由 CanvasPagesStore 管，两屏各自订阅它。
 */
const ProjectsPageOverlay = () => CanvasProjectsPage(React, {});
ProjectsPageOverlay.displayName = 'CanvasProjectsPageOverlay';

const SettingsPageOverlay = () => CanvasSettingsPage(React, {});
SettingsPageOverlay.displayName = 'CanvasSettingsPageOverlay';

/** 排查用：批次确认卡是否真的挂上了（回归脚本也会读它）。 */
export {
  CanvasGenerationBatches,
  generationBatchesControl,
  visibleGenerationBatches,
};
export const generationBatchesReport = generationBatchesReportOf;

/**
 * 排查用 / 回归用：分镜板与副驾的纯逻辑（v1.59）。
 *
 * 与叠图、扩图同一条理由 —— 回归在**构建产物**上直接验「镜头号解析 / 排序 / 播放状态出口」，
 * 不必先摆一屏节点点按钮（jsdom 里真挂载那半条由 test-canvas-storyboard 的 DOM 段守着）。
 */
export {
  buildStoryboardShots,
  storyboardNumber,
  STORYBOARD_PLAY_INTERVAL_MS,
} from '../../canvas-ui/canvas/CanvasStoryboard';
export type { StoryboardShot } from '../../canvas-ui/canvas/CanvasStoryboard';

/** 排查用：画布点阵底纹的实时状态（原样转出 canvasGrid 的探针）。 */
export { canvasGridReport } from './canvasGrid';

/** 排查用：手势降载状态（v1.107：卡顿时先看有没有真的进降载）。 */
export { canvasGestureReport } from './gesture';

/** 排查用：缩略图管线状态（v1.107：命中/生成/回退各多少张）。 */
export { canvasThumbsReport } from './thumbs';

/** v1.122：性能优化开关（默认关）。设置页与回归都走这几个出口。 */
export {
  PERF_STORAGE_KEY,
  perfEnabled,
  perfSettingReport,
  resetPerfEnabled,
  setPerfEnabled,
  subscribePerf,
  togglePerfEnabled,
} from './perfSettings';

/**
 * v1.123：连线显隐（默认全部显示；三种模式：全部显示 / 只看选中 / 全部隐藏）。
 *
 * 用户 2026-12-07「做一个隐藏曲线链接的设置」+「只显示选中的节点相关的连线」。
 * 与性能优化同一条理由 —— 设置页（React 树）改 store、装配层（纯 DOM）打属性、样式负责藏，
 * 回归在**构建产物**上直接验这三段，不必先摆一屏节点。
 */
export {
  EDGE_GROUP_CLASS,
  EDGE_RELATED_ATTRIBUTE,
  EDGE_VISIBILITY_ATTRIBUTE,
  EDGE_VISIBILITY_LABELS,
  EDGE_VISIBILITY_LEGACY_KEY,
  EDGE_VISIBILITY_MODES,
  EDGE_VISIBILITY_STORAGE_KEY,
  NODE_SELECTED_ATTRIBUTE,
  cycleEdgesMode,
  edgeVisibilityAttributeValue,
  edgeVisibilityReport,
  edgeVisibilityStyleText,
  edgesHidden,
  edgesMode,
  installEdgeVisibility,
  reloadEdgesForTests,
  resetEdgesMode,
  setEdgesHidden,
  setEdgesMode,
  subscribeEdges,
  toggleEdgesHidden,
} from './edgeVisibility';
export type { EdgeVisibilityMode } from './edgeVisibility';

/**
 * v1.124：节点组连线（组框右侧端口拖出 / 选中节点按 `#` 输入组名）。
 *
 * 用户 2026-12-11「打完组后的节点组可以在右侧有一个端口可以拉出接到节点上。
 * 还可以通过特定的符号+组名字快速链接节点组」。
 * 手势/浮层在 groupLink.ts，落线桥在 vendor 补丁 3.8ab（`__FISHERAI_CANVAS_GROUP_LINK__`）；
 * 回归在**构建产物 + 真挂载**上验：组框端口在不在、末端节点算得对不对、`#` 浮层回车后
 * 目标节点的 parentIds 真的多了那几条。
 */
export {
  GROUP_LINK_POPOVER_ATTRIBUTE,
  GROUP_LINK_TOAST_ATTRIBUTE,
  GROUP_LINK_TRIGGER,
  GROUP_OUTPUT_ATTRIBUTE,
  applyGroupLink,
  groupLinkParents,
  groupLinkReport,
  groupLinkToast,
  groupTerminalIds,
  installCanvasGroupLink,
  matchGroups,
  outcomeMessage,
  readGroupLinkSnapshot,
} from './groupLink';
export type { GroupLinkOutcome, GroupLinkSnapshot } from './groupLink';

/**
 * v1.81：界面缩放与生成中噪波点阵的纯逻辑出口（回归直接在构建产物上验，
 * 不必先摆一屏节点）。生成点阵的挂载本身也可以单独跑：它只依赖 DOM。
 */
export {
  canvasUiScaleReport,
  currentUiScale,
  resetUiScale,
  setUiScale,
  stepUiScale,
  UI_SCALE_STEPS,
} from './uiScale';
export { installCanvasUiScale } from './uiScale';
export { generationDotsReport, installCanvasGenerationDots } from './genDots';

/**
 * v1.70：调色节点合成器的纯逻辑（回归直接验，不必真开 WebGL / 真挂画布）。
 * 图结构、求值顺序、输入口规则都在这一层，编辑器与 WebGL 引擎只消费它。
 */
export {
  alphaPortOfSlot,
  canInsertIntoEdge,
  chooseApplyTargets,
  connect,
  createDefaultGraph,
  createLayerCompositeGraph,
  disconnectEdge,
  evaluationOrder,
  inputColorPortCount,
  inputSlots,
  inputTotalPortCount,
  insertNodeIntoEdge,
  isAlphaInputPort,
  normalizeGraph,
  normalizeSlotOrder,
  outputPortCount,
  paramsOf,
  remapInputPorts,
  removeNode,
  slotOfInputPort,
  slotsHaveLayers,
  targetIsRawInput,
} from './compositor/graph';
/**
 * v1.134：调色面板的图层模型（用户 2026-12-12：「改成像 ps 这种图层+滑块」）。
 * 图层 → 节点图的翻译、默认图层栈、老节点图的迁移都在这一层；回归直接验这些纯函数。
 */
export {
  ADJUST_KINDS,
  adjustDefaults,
  buildGraph,
  createAdjustLayer,
  defaultLayers,
  isAdjustKind,
  layersFromGraph,
  moveLayer,
  normalizeLayerDocument,
} from './compositor/layers';
// v1.101：图层文档（图层拆分的结果）在画布侧的形态与工具 —— 几何归一、扁平合成图。
export {
  downloadLayerStackPsd,
  flattenLayerStack,
  normalizeLayerStack,
  sortedLayers,
} from './layerStack';
// v1.101：PSD 编码器（纯字节，回归可以直接解回来验图层数与矩形）。
export { buildPsd, psdFileName } from './psdWriter';
export { buildCurveLut, curveValue, normalizeCurvePoints } from './compositor/curves';
/**
 * 遮罩（用户 2026-11-11 要的「调色面板里做遮罩、接混合节点系数口」）的纯逻辑：
 * 画布尺寸、形状（圆 / 方）、轮廓（直线 / 贝塞尔）、控制点往返 / 插点 / 命中 / 羽化像素。
 */
export {
  MASK_CANVAS_WIDTH,
  boxShapePoints,
  brushDiameter,
  brushGradientStops,
  circleShapePoints,
  featherPixels,
  hasMaskImage,
  hitSplinePoint,
  insertSplinePoint,
  invertMaskPixels,
  maskCanvasSize,
  maskOutline,
  shapeIsSmooth,
  splineBezierSegments,
  splineFromParam,
  splineToParam,
  strokePoints,
  traceMaskOutline,
} from './compositor/maskPaint';
export {
  SCOPE_MAX,
  SKIN_TONE_ANGLE,
  histogramOf,
  paradeOf,
  scopeSampleReport,
  vectorscopeOf,
  vectorscopeTargets,
  waveformOf,
} from './compositor/scopes';
export { PARAM_META, formatParam, toDisplay, toRaw } from './compositor/params';
/**
 * v1.142：眩光（Glare）的参数口径与 pass 计划（纯函数）。
 * 阈值/σ/光带条数怎么换算在 glare.ts，回归直接断言数字；真渲染在 engine.ts 的多 pass 里。
 */
export {
  GLARE_QUALITIES,
  GLARE_QUALITY_LABELS,
  GLARE_TYPES,
  GLARE_TYPE_LABELS,
  glarePlan,
  readGlareParams,
} from './compositor/glare';
export type { GlareParams, GlarePlan, GlareQuality, GlareType } from './compositor/glare';
/** v1.143：散景的参数口径与 pass 计划（纯函数，回归直接断言）。 */
export {
  BOKEH_BLADES,
  BOKEH_SHAPES,
  BOKEH_SHAPE_LABELS,
  bokehPlan,
  readBokehParams,
} from './compositor/bokeh';
export type { BokehParams, BokehPlan, BokehShape } from './compositor/bokeh';
/** v1.144：局部模糊的参数口径（纯函数，回归直接断言）。 */
export { localBlurSigma, readLocalBlurParams } from './compositor/localBlur';
export type { LocalBlurParams } from './compositor/localBlur';
/**
 * v1.142：把引擎类本身开出来 —— 真机 GPU 验收脚本（scripts/verify-compositor-glare.mjs）
 * 要在一个空白页里直接建引擎、跑模糊/眩光的多 pass、读回像素，不经过整块画布 UI。
 */
export { CompositorEngine } from './compositor/engine';
/**
 * v1.132：`.cube` 3D LUT 的解析/采样（纯函数，jsdom 与 node 都能直接验）。
 * 缩略图画廊、拟 LUT、引擎里的 3D 纹理都建立在它上面，所以口子开在产物里。
 */
export {
  MAX_LUT_SIZE,
  MIN_LUT_SIZE,
  applyCube,
  cubeToText,
  identityCube,
  parseCubeText,
  resampleCube,
  sampleCubeGrid,
} from './compositor/lutCube';
export type { LutCube } from './compositor/lutCube';
/**
 * v1.75：四轮调色（暗部/中灰/亮部/偏移）的纯数学与显示口径。
 * 色轮圆点 ↔ 三通道的换算在 jsdom 里直接验，不必真开 WebGL。
 */
export {
  WHEEL_CHROMA,
  WHEEL_RANGES,
  wheelChannels,
  wheelDotFromRgb,
  wheelLevel,
  wheelLevelFraction,
  wheelRgbFromDot,
} from './compositor/wheels';
export { WHEEL_NODE_WIDTH, wheelNeutralLabels, wheelUiMetrics } from './compositor/wheels-ui';
export {
  compositorReport,
  compositorTitlebarInset,
  compositorTopbarInset,
  isCompositorOpen,
  openCompositorEditor,
} from './compositor/editor';
export type { OpenCompositorOptions, WindowControlsOverlayLike } from './compositor/editor';
export {
  INPUT_PORT_BADGES,
  INPUT_PORT_LABELS,
  NODE_LAYOUT_GAP,
  NODE_SPECS,
  inputPortBadge,
  inputPortLabel,
  resolveNodeOverlaps,
  specOf,
} from './compositor/graph';
export type { NodeLayoutSize } from './compositor/graph';
export { creatableNodeCount, fuzzyScore, nodeMatchScore, searchNodeKinds } from './compositor/nodeSearch';
// 色彩平衡的分区权重 / 求值口径（JS 参考实现，和 shader 共用常数）：jsdom 回归直接验它。
export {
  CB_HIGHLIGHT_START,
  CB_OFFSET_SCALE,
  CB_SHADOW_END,
  applyColorBalance,
  colorBalanceLuma,
  colorBalanceShaderBody,
  colorBalanceWeights,
} from './compositor/colorBalance';
// 色散（v1.141）的采样表：jsdom 里没有 WebGL，回归直接验这张表（权重和、跨度、单调性）。
export {
  DISPERSION_MAX_TAPS,
  dispersionShaderBody,
  dispersionSpan,
  dispersionSteps,
  dispersionTaps,
  normalizeIterations,
} from './compositor/dispersion';
export { openCompositorForNode, uploadCompositorDataUrl } from './compositor/bridge';

/**
 * 排查用 / 回归用：叠图切换的纯逻辑（v1.37）。
 * 转出来是为了让 jsdom 回归能在**构建产物**上直接验算法（环形、壳字段不动、不丢图），
 * 不必先摆一屏幕节点再点 —— 真点击那条路由 test-canvas-stack 的另一半守着。
 */
export { rotateStackHost, stackCounterOf, stackPositionOf, stackReport, stackTotalOf } from '../../canvas-ui/canvas/CanvasStack';
export type { StackNode } from '../../canvas-ui/canvas/CanvasStack';

/**
 * 排查用 / 回归用：「扩图」的纯逻辑（v1.38 引入，v1.39 扩成「几何 + 两张节点」）。
 * 与叠图切换同一条理由 —— 回归在**构建产物**上直接验「九宫格/比例 → 画布几何 / 提示词 /
 * 两张节点的字段」，不必先摆一屏节点点按钮；真点击那条路由 `test-canvas-outpaint` 的另一半守着
 * （真实绘制像素在 browser-check 的 outpaint 场景里量）。
 */
export {
  anchorSpec,
  assertOutpaintSource,
  buildOutpaintPlan,
  defaultOutpaintRatio,
  OUTPAINT_ANCHORS,
  OUTPAINT_COMPOSITE_TITLE,
  OUTPAINT_MAX_SIDE,
  OUTPAINT_ZOOM_DEFAULT,
  OUTPAINT_ZOOM_MAX,
  OUTPAINT_ZOOM_MIN,
  outpaintGeometry,
  outpaintModelName,
  outpaintOutputSize,
  outpaintPrompt,
  outpaintRatioValue,
  outpaintRatios,
  outpaintReport,
  outpaintResolutionFor,
  outpaintResolutions,
  outpaintSourceSize,
  outpaintTierValue,
  outpaintTitle,
  outpaintZoomValue,
  resolveOutpaintModel,
  supportsImageToImage,
} from '../../canvas-ui/canvas/CanvasOutpaint';
export type {
  OutpaintAnchor,
  OutpaintAnchorSpec,
  OutpaintGeometry,
  OutpaintOptions,
  OutpaintPlan,
  OutpaintSource,
} from '../../canvas-ui/canvas/CanvasOutpaint';

/**
 * 排查用 / 回归用：扩图档位护栏（v1.126）。
 * 用户 2026-12-12 报「扩图会把图片压缩（1080 的 16:9 扩成 21:9 后中间那块掉到 720）」，
 * 根因是生成节点的档位被换模型/调档写回到画面像素以下；这里导出判据本身，
 * 真点击那条路（vendor 的 updateCanvasNode 问桥）由 test-canvas-outpaint 的 D 段守着。
 */
export {
  guardCanvasPixels,
  guardOutpaintTier,
  guardTierPixels,
  guardTierValue,
  guardTiers,
  installOutpaintTierGuard,
  isOutpaintDraft,
} from '../../canvas-ui/canvas/outpaintGuard';

/**
 * 排查用 / 回归用：「新节点默认用上一次的模型」的纯逻辑（v1.40）。
 *
 * 与叠图切换、扩图同一条理由 —— 回归在**构建产物**上直接验「按 kind 分桶 / 只认还留在目录里的名字 /
 * 存档读写」，不必先摆一屏节点点下拉；真点下拉那半条路由 `test-canvas-last-model` 的另一半
 * 与 browser-check 的场景守着。
 */
export {
  asCanvasModelKind,
  CANVAS_LAST_MODEL_STORAGE_KEY,
  CANVAS_MODEL_KINDS,
  canvasLastModelReport,
  lastModelFor,
  pickCanvasModel,
  rememberLastModel,
  resetCanvasLastModel,
} from '../../canvas-ui/canvas/CanvasLastModel';
export type {
  CanvasLastModelSnapshot,
  CanvasModelKind,
} from '../../canvas-ui/canvas/CanvasLastModel';

/**
 * 排查用 / 回归用：模型下拉里的一句话说明（v1.114）。
 *
 * 与上面几块同一条理由 —— 回归在**构建产物**上直接验「哪些模型有说明、说明取的是不是
 * 具体那一条」，不必先挂一屏画布去点下拉；真点下拉那半条在 test-canvas-model-hints 的 B 段。
 */
export {
  installCanvasModelHints,
  installCanvasParamHelp,
  MODEL_HINT_BRIDGE,
  MODEL_HINT_RULES,
  PARAM_HELP_BRIDGE,
  modelHintFor,
  modelHintReport,
  paramHelpFor,
  paramHelpReport,
} from './modelHints';
export type { ModelHintRule } from './modelHints';

/**
 * 排查用 / 回归用：「切刀」（v1.49）的纯逻辑。
 *
 * 与叠图切换、扩图、上次模型同一条理由 —— 回归在**构建产物**上直接验「解析 `d` → 屏幕坐标 →
 * 划到没划到 → 切哪几条」，不必先开浏览器；真实指针手势那半条路由 browser-check 的 knife 场景
 * 与 jsdom 里真派发 Ctrl+右键拖拽的用例守着。
 */
export {
  collectKnifeEdges,
  canvasWorldPoint,
  JUNCTION_HEIGHT,
  JUNCTION_WIDTH,
  KNIFE_CURVE_STEPS,
  KNIFE_HIT_TOLERANCE,
  KNIFE_MIN_STROKE,
  knifeCutTargets,
  knifeDistancePointSegment,
  knifePointsToScreen,
  knifeReport,
  knifeSegmentsCross,
  knifeSegmentsIntersect,
  knifeStrokeHitsEdge,
  knifeViewportTransform,
  parseKnifePath,
  rerouteGroupsFromHits,
} from './knife';
export type {
  KnifeEdgeIdentity,
  KnifeEdgePath,
  KnifePoint,
  KnifeReport,
} from './knife';

/**
 * 排查用 / 回归用：视频生成历史的纯逻辑（v1.64）。
 *
 * 用户原话（2026-10-23）：「仿照图像生成历史记录，做视频生成历史记录功能」。
 * 与叠图切换、扩图、上次模型同一条理由 —— 回归在**构建产物**上直接验
 * 「合并去重 / 上限 / 主视频换位时把上一帧与旧比例清掉 / 药丸文案」，
 * 不必先在 jsdom 里真跑一次出片；真点击那条路由 test-canvas-video-history 的 DOM 段守着。
 */
export {
  installVideoResultHistory,
  mergeVideoResultHistory,
  promoteVideoResult,
  VIDEO_RESULT_HISTORY_LIMIT,
  videoCurrentResultCount,
  videoHistoryItems,
  videoHistoryLabel,
  videoHistoryReport,
  videoResultUrls,
} from '../../canvas-ui/canvas/CanvasVideoHistory';
export type {
  VideoHistoryItem,
  VideoHistoryNode,
  VideoHistoryUpdate,
  VideoResultHistoryAdapter,
} from '../../canvas-ui/canvas/CanvasVideoHistory';

/**
 * 排查用 / 回归用：视频截帧与截帧落位的纯逻辑（v1.66，v1.67 加等待判定）。
 *
 * 用户原话（2026-10-23）：「完善视频截取首尾帧功能」；同晚报障「截取视频首尾帧失败了」。
 * 与视频历史同一条理由 —— 回归在**构建产物**上直接验「输出尺寸上限 / 尾帧候选序列 /
 * 空白帧判定 / 贴右避让 / seek 等待不靠单次事件」，真点菜单那条路由
 * test-canvas-video-frames 的 DOM 段守着。
 */
export {
  captureVideoFrames,
  clampSeekTime,
  FRAME_MAX_EDGE,
  FRAME_TIMEOUT_MS,
  frameTargetSize,
  installVideoFrameCapture,
  isBlankFrameSamples,
  mediaStateText,
  PAINT_WAIT_MS,
  SEEK_TOLERANCE_SEC,
  seekLanded,
  TAIL_SEEK_OFFSETS,
  TAIL_SEEK_TIMEOUT_MS,
  tailTimes,
  waitUntil,
} from '../../canvas-ui/canvas/CanvasVideoFrames';
export type {
  CapturedVideoFrame,
  FrameCaptureOptions,
  FrameVideoLike,
  VideoFrameCaptureAdapter,
  VideoFrameRole,
  WaitOptions,
} from '../../canvas-ui/canvas/CanvasVideoFrames';
export {
  estimateNodeSize,
  frameAspectRatio,
  frameRectsOverlap,
  FRAME_LAYOUT_GAP,
  FRAME_LAYOUT_MAX_COLUMNS,
  FRAME_LAYOUT_VERTICAL_GAP,
  FRAME_LAYOUT_WIDTH,
  installFrameLayout,
  placeFrameNodes,
} from '../../canvas-ui/canvas/CanvasFrameLayout';
export type {
  FrameLayoutAdapter,
  FrameLayoutItem,
  FrameLayoutNode,
  FrameLayoutOptions,
  FrameRect,
} from '../../canvas-ui/canvas/CanvasFrameLayout';

/**
 * 排查用 / 回归用：自配通道 → 四个 composer 的模型条目（v1.128 起对外暴露）。
 *
 * 为了在**构建产物**上直接验「MJ 条目上那个『保留结果数』滑杆的默认值」——
 * 用户 2026-12-12：「设置 mj 默认保留 4 张图」。这条默认值在
 * `CloudChannelModels.buildMidjourneyParams` 里，而真正决定画布保留几张的是它被 vendor
 * 参数表吃进去的值；只断言源码里有 `default: 4` 太脆（可能是别的模型），所以这里把
 * 纯函数本身交出来，回归直接喂一条假通道读回来。
 */
export { buildChannelModelEntries } from '../../canvas-ui/canvas/CloudChannelModels';

/**
 * 排查用 / 回归用：自配通道视频条目的「输入上限」纯逻辑（v1.65）。
 *
 * 用户原话（2026-10-23）：「视频生成图像参考只能拖入三张，修复一下，按 minimaxh3 的标准来」。
 * 与上面几组同一条理由 —— 回归在**构建产物**上直接验「按模式声明算总上限 / 参考图上限是 9」，
 * 真拖线那半条路由 test-canvas-video-references 的 DOM 段守着。
 */
export {
  VIDEO_REFERENCE_IMAGE_LIMIT,
  videoInputCap,
} from '../../canvas-ui/canvas/CloudChannelModels';
export type { VideoModeInputs } from '../../canvas-ui/canvas/CloudChannelModels';

/** 主题镜像：画布容器跟着 `html[data-af-theme]` 走，浮层才拿得到同一套 shadcn token。 */
function mirrorCanvasTheme(container: HTMLElement): () => void {
  const root = document.documentElement;
  const apply = () => {
    const theme = root.dataset.afTheme;
    if (theme === 'light' || theme === 'dark') {
      container.dataset.afTheme = theme;
      container.classList.toggle('dark', theme === 'dark');
    }
  };
  apply();
  const observer =
    typeof MutationObserver === 'function'
      ? new MutationObserver(apply)
      : null;
  observer?.observe(root, { attributes: true, attributeFilter: ['data-af-theme'] });
  return () => observer?.disconnect();
}

/** 文件拖拽会走到的四种事件：壳的计数靠 enter/leave，归零靠 drop。 */
const FILE_DRAG_EVENT_TYPES = ['dragenter', 'dragover', 'dragleave', 'drop'] as const;

/**
 * 遮罩已经亮着时的兜底：把壳的 document 计数打回 0。
 *
 * 容器边界拦不住所有到达顺序（例如指针先掠过右侧会话栏、遮罩已经亮起，再进画布松手；
 * 或者从画布内部点到外面再回来）。这里补一次 `dragleave`：壳的减法是
 * `Math.max(0, depth - 1)`，多补一次不会变负；计数归零遮罩就消失。
 *
 * 合成事件必须带 `Files` 的 dataTransfer —— 壳的事件处理会先用它判断「是不是文件拖拽」，
 * 空 dataTransfer 会被直接忽略。
 */
function releaseStuckDropOverlay(): void {
  try {
    const transfer = new DataTransfer();
    transfer.items.add(new File([], 'release.png', { type: 'image/png' }));
    document.dispatchEvent(
      new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  } catch {
    /* 没有 DataTransfer 构造器就放弃兜底：宁可留着遮罩，也不能让 drop 抛异常 */
  }
}

/**
 * 把「从系统拖进来的文件」事件收在画布边界内，不让它们冒到 document。
 *
 * ## 为什么必须这么做（真机 2026-10-19：拖图进画布 = 全屏遮罩卡死）
 *
 * DSH 壳在 `document` 上装了一个「文件或图片拖动到此处即可添加」的提示层
 * （i18n key `attachment.dropTitle`，给会话输入框加附件用）。它的可见性是
 * **document 级计数**：`dragenter` 加一、`dragleave` 减一、`drop` 直接归零。
 *
 * 而 AIFISHER 画布自己也吃文件：`canvasApplication.tsx` 的 `onDrop` 收下图片后
 * `event.stopPropagation()`（上游就是这么写的，为了别让宿主的 drop 再处理一遍）。
 * 于是那一次 `drop` 永远到不了 document → 计数停在 1 → 提示层再也不消失。
 * 它是整屏遮罩（`pointer-events: none`，所以点击还能穿透到下面的 DSH），视觉上
 * 就是「整个界面蒙住、退不了」，只能刷新页面。
 *
 * ## 为什么在容器上拦，而不是补一个假事件
 *
 * 不去猜壳内部计数器的状态（那是脆的）——直接从源头不让它点亮：文件拖拽事件冒到
 * 画布容器就止步，壳的 document 计数永远看不到「落在画布上的文件拖拽」，遮罩不会亮，
 * 也就没有「归不了零」这件事。画布内部（vendor）照旧收事件：我们在**祖先**上监听，
 * vendor 的 React 处理早已跑完。
 *
 * 只拦带 `Files` 的拖拽：画布内部的节点拖动、文字拖拽不带 Files，仍然按原样冒上去
 * （宿主可能需要它们）。
 */
function containFileDrags(container: HTMLElement): () => void {
  const handler = (event: DragEvent) => {
    const transfer = event.dataTransfer;
    if (!transfer) return;
    // drop 时部分平台会把 types 清成空、只留 files，所以两个都看。
    const isFileDrag = transfer.types.includes('Files') || transfer.files.length > 0;
    if (!isFileDrag) return;
    event.stopPropagation();
    // 兜底：遮罩「已经亮着」时也要保证它归零（见 releaseStuckDropOverlay）。
    if (event.type === 'drop') window.setTimeout(releaseStuckDropOverlay, 0);
  };
  for (const type of FILE_DRAG_EVENT_TYPES) container.addEventListener(type, handler, false);
  return () => {
    for (const type of FILE_DRAG_EVENT_TYPES) container.removeEventListener(type, handler, false);
  };
}

/**
 * 兜底：遮罩已经卡住时，点一下鼠标就把它解开。
 *
 * 还剩一条路会让壳的计数停在 1：拖拽在**窗口外**结束（按 Esc 取消、或松手落在应用外面）。
 * 那时应用里既没有 `drop` 也没有 `dragleave`，只能等下次拖拽或刷新页面。这里补一刀：
 * 原生拖拽进行中不可能产生 `pointerdown`，所以任何一次可信点击都说明「没有拖拽在进行」
 * —— 此时补一次 `dragleave`，计数归零，遮罩消失。用户不用刷新、不用丢当前画布状态。
 */
function installDropOverlayHealer(): () => void {
  const heal = (event: Event) => {
    if (event.isTrusted) releaseStuckDropOverlay();
  };
  document.addEventListener('pointerdown', heal, true);
  return () => document.removeEventListener('pointerdown', heal, true);
}

/**
 * 在 container 里挂载 AIFISHER 画布。
 * 返回的 handle 必须在组件卸载时 dispose，否则会留下全局定时器/监听器。
 */
export function mountCanvas(container: HTMLElement): CanvasHandle {
  const releaseDiagnostics = installCanvasDiagnostics();
  // 图片加载失败留痕（2026-10-20）：云端结果回落到服务商临时链接后，链接过期就是「节点成功但一块黑」。
  // 见 diagnostics.ts 的 installImageLoadTelemetry。
  const releaseImageTelemetry = installImageLoadTelemetry();
  // 保存链路取证（2026-10-20）：把「保存 POST 非 2xx / 抛错」和 vendor 的
  // `[Auto-Save] Failed …` 日志一起送进 host 的 /diagnostics。见 saveTelemetry.ts。
  const releaseSaveTelemetry = installSaveTelemetry();
  const releaseStyles = installCanvasStyles();
  const releaseBootstrap = installCanvasBootstrap();
  // shadcn/Radix 的浮层要 portal 进画布容器内部（否则读到 DSH 那份主题变量，
  // 而且卸载时会把浮层留在 DSH 页面上）。见 src/canvas-ui/lib/portal.ts。
  setCanvasPortalTarget(container);
  // 画布内 shadcn 组件必须用「渲染器认的那份 React」造元素（产物里 React 有两份）。
  useCanvasReact(React);
  const releaseThemeMirror = mirrorCanvasTheme(container);
  // 见 containFileDrags：把文件拖拽挡在画布边界内，避免 DSH 会话输入框的「拖入即添加」提示层卡住。
  const releaseFileDragContainment = containFileDrags(container);
  const releaseDropOverlayHealer = installDropOverlayHealer();
  // 整页扩图（v1.83）：先把「打开工作台」的桥挂上，再渲染 —— 工具条点下去时工作台
  // 已经能收到请求（否则第一次点击会落回 vendor 的 520 浮层）。
  const releaseOutpaintStudio = installOutpaintStudioBridge();
  // 页面层（v1.84）：项目库 / 设置两屏的「打开哪一屏」桥。也先挂上再渲染 ——
  // 顶栏「← 项目库」与侧栏「设置」点下去时，页面已经能收到请求。
  const releaseCanvasPages = installCanvasPagesBridge();
  // 画布首屏（v1.85）：打开画布 = 项目库，旧看板不露出；vendor 那条开设置的事件改开新设置页。
  // 必须在 root.render 之前 —— 它要抢在 vendor 的监听器之前注册（见 homePage.ts 文件头）。
  const releaseHomePage = installCanvasHomePage(container);

  const root: Root = createRoot(container);
  root.render(
    React.createElement(
      CanvasErrorBoundary,
      null,
      React.createElement(
        React.Fragment,
        null,
        React.createElement(CanvasStage),
        React.createElement(GenerationBatchesOverlay),
        React.createElement(OutpaintStudioOverlay),
        React.createElement(ProjectsPageOverlay),
        React.createElement(SettingsPageOverlay),
      ),
    ),
  );

  // 画布点阵底纹（小十字 + 鼠标周围圆形变亮）。它是纯 DOM 层，插在 vendor 的
  // `#canvas-background` 底盘里当第一个孩子（=画在所有节点下方），所以不碰 vendor 树。
  // 挂载时机在 root.render 之后：底盘要等这一帧渲染完才存在，mountCanvasGrid 自己会用
  // MutationObserver 等它出现（dashboard 视图下没有底盘，切进画布时才挂上）。
  const releaseGrid = mountCanvasGrid({ container });

  // 手势降载（v1.107 P0，v1.122 起由设置开关控制）：平移/缩放/拖拽期间把全屏玻璃模糊、
  // 卡片大阴影、连线高斯模糊、点阵提亮层整体关掉，停手 180ms 恢复。见 gesture.ts 文件头。
  //
  // ⚠️ 默认关（用户 2026-12-06「这种性能优化做成一个开关。默认关闭」）：不装监听就
  // 什么都不改，画布按原样渲染。开关是模块级 store，设置页在另一棵树里改，这里靠订阅
  // 跟着装/卸 —— 不能只在挂载时读一次，否则设置页开了要刷新页面才生效。
  let releaseGesture = () => {};
  const applyGesture = () => {
    releaseGesture();
    releaseGesture = perfEnabled() ? installCanvasGesture(container) : () => {};
  };
  applyGesture();
  const unsubscribePerf = subscribePerf(applyGesture);

  // 缩略图管线（v1.107 P1）：节点里的原图（常常 4K）换成 host 侧的 1024 缩略图，首次在后台生成。
  // 见 thumbs.ts 文件头。只改 `<img>` 的 src，不碰 vendor 树。
  const releaseThumbs = installCanvasThumbs(container);

  // 连线显隐（v1.123）：设置页与头部按钮改的是模块级 store（edgeVisibility.ts），
  // 这一层只把 `data-canvas-edges` 打到容器上，样式再按它藏整组 `.fisherai-canvas-edge`。
  // 订阅而不是只读一次：改了开关要立刻生效，不能等刷新画布。
  const releaseEdgeVisibility = installEdgeVisibility(container);

  // 启动动画（v1.91）：打开「无限画布」时先盖一层全屏动画，播完溶解露出项目库。
  // 挂在 root.render 之后 = container 的最后一个孩子，z-index 压住画布；
  // 只加 DOM、不碰 vendor 树，失败一律放行（见 bootSplash.ts 文件头）。
  const releaseBootSplash = mountBootSplash(container);

  // 构建信息上报放在这里（而不是 root.render 之前）：grid 段要等这一帧渲染完才拿得到
  // 真实状态（底盘出现 → 网格挂上），否则回报的永远是「未挂载」。
  reportCanvasInfo('画布应用已加载', canvasAppBuildInfo());

  // 布局自检：画布是绝对定位撑满容器的，容器量到 0×0 就说明 DSH 的 main 区没有给出
  // 有尺寸的盒子（那会是「一片空白」而不是报错）。把实测尺寸回报给 host，
  // agent 读 /api/aifisher/canvas/diagnostics 就能判断，不用让用户开控制台。
  const measure = () => {
    try {
      const rect = container.getBoundingClientRect();
      reportCanvasInfo('画布容器已测量', {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        clientWidth: container.clientWidth,
        clientHeight: container.clientHeight,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      });
    } catch {
      /* 量不到就算了，不能因为自检把画布搞崩 */
    }
  };
  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => window.setTimeout(measure, 0));
  } else {
    setTimeout(measure, 0);
  }

  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        root.unmount();
      } finally {
        releaseBootSplash();
        releaseThumbs();
        releaseEdgeVisibility();
        unsubscribePerf();
        releaseGesture();
        releaseGrid();
        setCanvasPortalTarget(null);
        releaseFileDragContainment();
        releaseDropOverlayHealer();
        releaseOutpaintStudio();
        releaseCanvasPages();
        releaseHomePage();
        releaseThemeMirror();
        releaseBootstrap();
        releaseStyles();
        releaseSaveTelemetry();
        releaseImageTelemetry();
        releaseDiagnostics();
      }
    },
  };
}

