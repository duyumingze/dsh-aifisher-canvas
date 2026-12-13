/**
 * 调色面板的图层模型（v1.134）。
 *
 * 背景（用户 2026-12-12）：「我感觉其实调色合成器不用做的这么复杂。我做这个插件的初衷不是
 * 要简化工作流程嘛。这么会往复杂的方向做。要不将节点这种方式移除。改成像 ps 这种图层+滑块
 * 这种操作方式会不会更好？」
 *
 * 结论：**换皮不换引擎**。这里的图层只是「生成节点图」的前端模型（buildGraph）——
 * 求值、示波器、遮罩、LUT、四轮调色、导出全都还是原来的 CompositorEngine / graph.ts，
 * 所以这次改造的收益是净删掉一整套连线/切刀/转接点/框选手势，而不是重写渲染。
 *
 * 三条约定：
 *   ① 层序 = `layers[0]` 最底、最后一个最顶（PS 的图层面板只是把它倒过来显示）；
 *   ② **每个调整层挂在一个源层上**（v1.135 用户：「调整层和图层要分开。一个图层对应一个
 *      调整层。这样我方便调整海报位置以及图层顺序」）：调整层只作用于它 `attach` 的那张图，
 *      移动图层顺序时整组一起走；不再有「作用于下面所有层」的全局调整层；
 *   ③ 存盘仍写在调色节点的 `compositorGraph` 字段里，格式升到 `version:3`；
 *      老工程的节点图 / v2 图层文档由 `layersFromGraph` / `attachOrphans` 反向展开成图层。
 */

import { MIX_MODES } from './engine';
import {
  NODE_SPECS,
  createCompositorMask,
  edgeId,
  paramsOf,
  type CompositorGraph,
  type CompositorInputSlot,
  type CompositorKind,
  type CompositorMask,
  type CompositorNode,
  type CompositorParamValue,
} from './graph';

/** 能当「调整层」用的节点种类（每个只做一件事，滑块在右侧参数区）。 */
export const ADJUST_KINDS = [
  'colorBalance',
  'whiteBalance',
  'curves',
  'hueSaturation',
  'brightnessContrast',
  'exposure',
  'gamma',
  'lut3d',
  'blur',
  'sharpen',
  'vignette',
  'grain',
  'glare',
  'bokeh',
  'localBlur',
  'lightSpot',
  'flowBlur',
  'directionalBlur',
  'lensDistortion',
  'lensDispersion',
  'prismDispersion',
  'transform',
] as const;

export type AdjustKind = (typeof ADJUST_KINDS)[number];
/** 源层 = 上游一张图；其余 = 调整层。 */
export type LayerKind = 'source' | AdjustKind;
export type LayerBlend = (typeof MIX_MODES)[number];

/** 源层的摆放矩形（归一化，`placeY` 是**左下原点**，和引擎的 v_uv 一致）。 */
export interface LayerPlace {
  placeX: number;
  placeY: number;
  placeWidth: number;
  placeHeight: number;
}

export interface CompositorLayer {
  id: string;
  kind: LayerKind;
  name: string;
  visible: boolean;
  /** 0..1：调整层 = 强度（混合系数），源层 = 不透明度。 */
  opacity: number;
  /** 混合模式（源层固定 normal：源层走 Alpha 上叠语义，不参与 14 种混色模式）。 */
  blend: LayerBlend;
  params: Record<string, CompositorParamValue>;
  /** 源层：上游第几个口（展开后的槽位下标）。 */
  port?: number;
  /** 源层：图层文档里的位置（缺省 = 铺满整幅）。 */
  place?: LayerPlace;
  /** 调整层：挂在哪一张源层上（源层 id）。调整层只作用于这一层。 */
  attach?: string;
  /** 源层：属于哪个层组（文件夹）。只对源层有意义 —— 组里装的是「源层 + 它的调整层」。 */
  folder?: string;
  /** 层蒙版（黑白遮罩数据块；None = 全图生效）。 */
  mask?: CompositorMask;
  /** 蒙版栅格化后的黑白 PNG（引擎要的）；maskRev 变了才重算。 */
  maskImage?: string;
  maskRev?: number;
}

/**
 * 层组（文件夹，v1.137）。
 *
 * 用户 2026-12-13：「右侧图层做成可收纳的方式。还可以打组（也就是父子级）」——
 * 源层 + 它自己的调整层本来就是一个父子单元（`attach`），组是再上一层：把几组这样的
 * 单元收进一个可折叠的文件夹里（字幕层一堆的时候尤其需要）。组只是组织方式：不参与渲染，
 * 也不进节点图（`buildGraph` 完全看不到它）。
 */
export interface LayerFolder {
  id: string;
  name: string;
  collapsed?: boolean;
}

/** 面板自己的界面状态（和调色数据无关，但跟着存下来，下次打开还是原样）。 */
export interface LayerUiState {
  /** 右侧图层栈收起来了没有。 */
  layersCollapsed?: boolean;
}

export interface LayerDocument {
  version: 3;
  /** 底 → 顶。源层与调整层都在这个数组里，调整层用 `attach` 指向它的源层。 */
  layers: CompositorLayer[];
  /** 层组（文件夹）。数组顺序只用于「空组」的显示位置，成员顺序看 layers。 */
  folders?: LayerFolder[];
  /** 界面状态：图层栈收纳 / 两栏宽度等。 */
  ui?: LayerUiState;
  /** 示波器面板状态（看哪张图 / 开没开 / 多大）。 */
  scope?: { kind: string; visible: boolean; width: number; height: number };
}

export function isAdjustKind(kind: string): kind is AdjustKind {
  return (ADJUST_KINDS as readonly string[]).includes(kind);
}

/** 层的显示名：调整层用节点规格的中文名，源层用上游名字。 */
export function adjustLabel(kind: AdjustKind): string {
  return NODE_SPECS[kind as CompositorKind]?.label ?? kind;
}

/** 调整层的默认参数（拷一份，别让两层共用一个对象）。 */
export function adjustDefaults(kind: AdjustKind): Record<string, CompositorParamValue> {
  const defaults = NODE_SPECS[kind as CompositorKind]?.defaults ?? {};
  return JSON.parse(JSON.stringify(defaults)) as Record<string, CompositorParamValue>;
}

let sequence = 0;
/** 图层 id：只要求当前文档里唯一。生成节点时直接拿它当 node id（遮罩/LUT 按 id 记账）。 */
export function newLayerId(): string {
  sequence += 1;
  return `L${Date.now().toString(36)}${sequence.toString(36)}`;
}

let folderSequence = 0;
/** 层组 id（只在本文档里唯一；不参与节点图）。 */
export function newFolderId(): string {
  folderSequence += 1;
  return `G${Date.now().toString(36)}${folderSequence.toString(36)}`;
}

export function createFolder(name: string): LayerFolder {
  return { id: newFolderId(), name, collapsed: false };
}

/** 这一层属于哪个组（只认源层的 `folder`；调整层跟着它的源层走）。 */
export function folderOf(
  folders: readonly LayerFolder[],
  layer: CompositorLayer | undefined,
): LayerFolder | undefined {
  if (!layer?.folder) return undefined;
  return folders.find((folder) => folder.id === layer.folder);
}

/** 组里现在有几组「源层 + 调整层」（空组也会被返回 0）。 */
export function folderMemberCount(layers: readonly CompositorLayer[], folderId: string): number {
  return layers.filter((layer) => layer.kind === 'source' && layer.folder === folderId).length;
}

/** 清掉指向不存在的组 / 挂在调整层上的 `folder`（老文档、删组之后都可能出现）。 */
export function normalizeFolderRefs(
  layers: readonly CompositorLayer[],
  folders: readonly LayerFolder[],
): void {
  const known = new Set(folders.map((folder) => folder.id));
  for (const layer of layers) {
    if (!layer.folder) continue;
    if (layer.kind !== 'source' || !known.has(layer.folder)) delete layer.folder;
  }
}

/** 存盘里的 groups 字段 → 干净的 LayerFolder[]（坏的直接丢，不抛）。 */
export function sanitizeFolders(value: unknown): LayerFolder[] {
  if (!Array.isArray(value)) return [];
  const out: LayerFolder[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: typeof item.name === 'string' && item.name ? item.name : '组',
      collapsed: item.collapsed === true,
    });
  }
  return out;
}

export function createAdjustLayer(kind: AdjustKind, attach = ''): CompositorLayer {
  const layer: CompositorLayer = {
    id: newLayerId(),
    kind,
    name: adjustLabel(kind),
    visible: true,
    opacity: 1,
    blend: 'normal',
    params: adjustDefaults(kind),
  };
  if (attach) layer.attach = attach;
  return layer;
}

/** 源层（上游一张图）：名字沿用它在上游的标题。 */
export function createSourceLayer(slot: CompositorInputSlot, index: number): CompositorLayer {
  const layer: CompositorLayer = {
    id: `src-${index}`,
    kind: 'source',
    name: slot.name || (index === 0 ? '原片' : `图层 ${index + 1}`),
    visible: true,
    opacity: 1,
    blend: 'normal',
    params: {},
    port: index,
  };
  if (slot.rect && slot.layered) {
    const document = slot.document;
    const width = document?.width ?? 0;
    const height = document?.height ?? 0;
    if (width > 0 && height > 0) {
      const covers =
        slot.rect.x === 0 &&
        slot.rect.y === 0 &&
        slot.rect.width >= width &&
        slot.rect.height >= height;
      if (!covers) {
        layer.place = {
          placeX: slot.rect.x / width,
          // bbox 是「左上原点」的像素坐标，而 shader 的 v_uv 是「左下原点」，所以 y 要翻一次
          placeY: 1 - (slot.rect.y + slot.rect.height) / height,
          placeWidth: slot.rect.width / width,
          placeHeight: slot.rect.height / height,
        };
      }
    }
  }
  return layer;
}

/**
 * 默认图层栈：上游每一张图 / 图层文档的每一层都是一层源层，从底往上叠。
 * 没有调整层 —— 打开就是「原片 + 一排可加的调整层」，不再有需要用户自己连的线。
 */
export function defaultLayers(slots: readonly CompositorInputSlot[]): CompositorLayer[] {
  if (!slots.length) {
    return [
      {
        id: 'src-0',
        kind: 'source',
        name: '原片',
        visible: true,
        opacity: 1,
        blend: 'normal',
        params: {},
        port: 0,
      },
    ];
  }
  return slots.map((slot, index) => createSourceLayer(slot, index));
}

/**
 * 源层分组：每张图 + 它自己的调整层（v1.135）。
 * 组序 = 数组里源层的相对顺序；组内调整层顺序 = 它们在数组里的相对顺序。
 */
export interface LayerGroup {
  source: CompositorLayer;
  adjusts: CompositorLayer[];
}

export function groupLayers(layers: readonly CompositorLayer[]): LayerGroup[] {
  const groups = layers
    .filter((layer) => layer.kind === 'source')
    .map((source) => ({ source, adjusts: [] as CompositorLayer[] }));
  const byId = new Map(groups.map((group): [string, LayerGroup] => [group.source.id, group]));
  for (const layer of layers) {
    if (layer.kind === 'source') continue;
    const group = layer.attach ? byId.get(layer.attach) : undefined;
    if (group) group.adjusts.push(layer);
  }
  return groups;
}

export function flattenGroups(groups: readonly LayerGroup[]): CompositorLayer[] {
  return groups.flatMap((group) => [group.source, ...group.adjusts]);
}

/** 某一层自己的调整链（数组顺序 = 应用顺序）。 */
export function adjustsOf(
  layers: readonly CompositorLayer[],
  sourceId: string,
): CompositorLayer[] {
  return layers.filter((layer) => layer.kind !== 'source' && layer.attach === sourceId);
}

/** 把某一组源层挪到另一个位置（整组跟着走），返回新数组。 */
export function moveSourceGroup(
  layers: readonly CompositorLayer[],
  from: number,
  to: number,
): CompositorLayer[] {
  const groups = groupLayers(layers);
  if (from < 0 || from >= groups.length) return [...layers];
  const next = [...groups];
  const [moved] = next.splice(from, 1);
  if (!moved) return [...layers];
  next.splice(Math.max(0, Math.min(next.length, to)), 0, moved);
  return flattenGroups(next);
}

/**
 * 图层 → 节点图。
 *
 * 生成形状（全部是引擎已经支持的普通节点，没有新 shader）：
 *   每张源层 = 输入（图层文档的裁片前面挂「放置」）→ 它自己的调整链（每个调整按 模式×强度
 *   混回这一条链）→ 组不透明度 / 源层蒙版 → Alpha 上叠到下面那张图。
 *   底图 = 最下面那层可见源层，直接当链路起点。
 * 所以「给海报加一个变换」只动这张海报，不会把下面的背景一起推走。
 *
 * 输出 → output 与 viewer 各一条（apply 的 chooseApplyTargets、预览的标签都还认这两个口）。
 */
export function buildGraph(doc: LayerDocument, slots: readonly CompositorInputSlot[]): CompositorGraph {
  const nodes: CompositorNode[] = [
    { id: 'input', kind: 'input', x: 0, y: 0, params: {}, title: '输入图像' },
  ];
  const edges: CompositorGraph['edges'] = [];
  const masks: CompositorMask[] = [];
  const push = (node: CompositorNode): CompositorNode => {
    nodes.push(node);
    return node;
  };
  const link = (fromNode: string, fromPort: number, toNode: string, toPort: number): void => {
    edges.push({ id: edgeId(fromNode, fromPort, toNode, toPort), fromNode, fromPort, toNode, toPort });
  };
  const maskNodeFor = (layer: CompositorLayer): string | null => {
    if (!layer.mask || !layer.maskImage) return null;
    const id = `${layer.id}~mask`;
    push({
      id,
      kind: 'paintMask',
      x: 0,
      y: 0,
      params: {
        mask: layer.maskImage,
        maskRev: Number(layer.maskRev) || 0,
        feather: true,
        // 反相是蒙版自己的开关：打开后白=不生效、黑=生效（引擎在 paintMask 里翻）。
        invert: layer.mask.invert === true,
      },
      title: `${layer.name} 蒙版`,
    });
    masks.push(layer.mask);
    return id;
  };

  /** 一组：源层（可选「放置」+ 图层自己的变换）→ 它自己的调整链，返回链尾。 */
  const buildGroup = (source: CompositorLayer): { node: string; port: number } => {
    const port = Math.max(0, Math.trunc(Number(source.port) || 0));
    let chain: { node: string; port: number } = { node: 'input', port };
    if (source.place) {
      const id = `${source.id}~place`;
      push({ id, kind: 'place', x: 0, y: 0, params: { ...source.place }, title: source.name });
      link('input', port, id, 0);
      chain = { node: id, port: 0 };
    }
    // 图层自己的位置 / 缩放 / 旋转（v1.135 的「图层属性面板」，默认值不插节点）
    const own = sourceTransform(source);
    if (own) {
      const id = `${source.id}~transform`;
      push({ id, kind: 'transform', x: 0, y: 0, params: own, title: source.name });
      link(chain.node, chain.port, id, 0);
      chain = { node: id, port: 0 };
    }
    for (const adjust of adjustsOf(doc.layers, source.id)) {
      if (adjust.visible === false) continue;
      push({
        id: adjust.id,
        kind: adjust.kind as CompositorKind,
        x: 0,
        y: 0,
        params: { ...adjust.params },
        title: adjust.name,
      });
      link(chain.node, chain.port, adjust.id, 0);
      const mixId = `${adjust.id}~mix`;
      push({
        id: mixId,
        kind: 'mix',
        x: 0,
        y: 0,
        params: { mode: blendOf(adjust.blend), factor: clamp01(adjust.opacity) },
        title: adjust.name,
      });
      link(chain.node, chain.port, mixId, 0);
      link(adjust.id, 0, mixId, 1);
      const maskId = maskNodeFor(adjust);
      if (maskId) link(maskId, 0, mixId, 2);
      chain = { node: mixId, port: 0 };
    }
    return chain;
  };

  let base: { node: string; port: number } | null = null;
  for (const source of doc.layers) {
    if (source.kind !== 'source' || source.visible === false) continue;
    const group = buildGroup(source);
    if (!base) {
      // 最下面那层可见源层 = 底图，直接当链路起点（和以前一样，底图不吃不透明度/蒙版）
      base = group;
      continue;
    }
    const overId = `${source.id}~over`;
    push({
      id: overId,
      kind: 'alphaOver',
      x: 0,
      y: 0,
      params: { factor: clamp01(source.opacity) },
      title: source.name,
    });
    link(group.node, group.port, overId, 0);
    link(base.node, base.port, overId, 1);
    const maskId = maskNodeFor(source);
    if (maskId) {
      // 有蒙版：先按不透明度上叠，再用混合把「上叠结果」按遮罩盖回下面的链
      const mixId = `${source.id}~overmix`;
      push({ id: mixId, kind: 'mix', x: 0, y: 0, params: { mode: 'normal', factor: 1 } });
      link(base.node, base.port, mixId, 0);
      link(overId, 0, mixId, 1);
      link(maskId, 0, mixId, 2);
      base = { node: mixId, port: 0 };
    } else {
      base = { node: overId, port: 0 };
    }
  }

  push({ id: 'output', kind: 'output', x: 0, y: 0, params: {} });
  push({ id: 'viewer', kind: 'viewer', x: 0, y: 0, params: {} });
  const tail = base ?? { node: 'input', port: 0 };
  link(tail.node, tail.port, 'output', 0);
  link(tail.node, tail.port, 'viewer', 0);
  return { version: 1, nodes, edges, masks };
}

function clamp01(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : 1;
}

/**
 * 源层自己的变换参数（v1.135 图层属性面板）：位置 / 缩放 / 旋转 / 坐标。
 * 全默认时返回 null —— 不往节点图里多插一个恒等变换。
 */
export function sourceTransform(
  layer: CompositorLayer,
): Record<string, CompositorParamValue> | null {
  const params = layer.params;
  const translateX = Number(params.translateX) || 0;
  const translateY = Number(params.translateY) || 0;
  const scale = Number.isFinite(Number(params.scale)) ? Number(params.scale) : 1;
  const rotation = Number(params.rotation) || 0;
  if (!translateX && !translateY && scale === 1 && !rotation) return null;
  return {
    translateX,
    translateY,
    scale,
    rotation,
    coords: params.coords === 'local' ? 'local' : 'global',
  };
}

function blendOf(value: unknown): LayerBlend {
  return (MIX_MODES as readonly string[]).includes(String(value))
    ? (String(value) as LayerBlend)
    : 'normal';
}

/** 数组里把 from 挪到 to（两层都是底→顶下标）；返回新数组，不改原数组。 */
export function moveLayer(
  layers: readonly CompositorLayer[],
  from: number,
  to: number,
): CompositorLayer[] {
  const next = [...layers];
  if (from < 0 || from >= next.length) return next;
  const [moved] = next.splice(from, 1);
  if (!moved) return next;
  next.splice(Math.max(0, Math.min(next.length, to)), 0, moved);
  return next;
}

/* ------------------------------------------------------------------ */
/* 老节点图 → 图层（迁移）                                              */
/* ------------------------------------------------------------------ */

interface MigrationResult {
  layers: CompositorLayer[];
  /** 有信息被丢掉时给用户的一句话（null = 完整迁移）。 */
  notice: string | null;
}

/**
 * 老节点图反向展开成图层。
 *
 * 用户 2026-11-21 那套「图层文档 → 放置 → Alpha 上叠」的默认图能**无损**展开
 * （每层正好是一个源层）；手工串的调整节点按「作用于下面」收成调整层。
 * 认不出的分叉（一个输入喂两条链）只取通往输出的那条主链，并回一句提示。
 */
export function layersFromGraph(
  graph: CompositorGraph,
  slots: readonly CompositorInputSlot[],
): MigrationResult {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const incoming = (id: string, port: number): CompositorGraph['edges'][number] | undefined =>
    graph.edges.find((edge) => edge.toNode === id && edge.toPort === port);
  const maskById = new Map((graph.masks ?? []).map((mask) => [mask.id, mask]));
  const layers: CompositorLayer[] = [];
  let truncated = false;
  let seed = 0;

  /** 遮罩节点 → 数据块（外加它已经栅格化好的黑白图）。 */
  const maskFrom = (nodeId: string): { mask: CompositorMask; image?: string } | null => {
    const node = byId.get(nodeId);
    if (!node || node.kind !== 'paintMask') return null;
    const params = paramsOf(node);
    const db = maskById.get(String(params.maskId || '')) ?? (graph.masks ?? [])[0];
    if (!db) return null;
    return {
      mask: JSON.parse(JSON.stringify(db)) as CompositorMask,
      image: typeof params.mask === 'string' && params.mask.startsWith('data:') ? params.mask : undefined,
    };
  };

  /** 从某个口往上收「一串调整节点」，按底→顶塞进 layers。 */
  const collectAdjustChain = (start: CompositorGraph['edges'][number] | undefined): {
    port: number;
    node: string;
  } | null => {
    let edge = start;
    let guard = 0;
    while (edge && guard < 200) {
      guard += 1;
      const node = byId.get(edge.fromNode);
      if (!node) return null;
      if (node.kind === 'reroute') {
        edge = incoming(node.id, 0);
        continue;
      }
      if (!isAdjustKind(node.kind)) {
        return { node: node.id, port: edge.fromPort };
      }
      layers.unshift({
        id: node.id,
        kind: node.kind,
        name: adjustLabel(node.kind),
        visible: true,
        opacity: 1,
        blend: 'normal',
        params: { ...paramsOf(node) },
      });
      edge = incoming(node.id, 0);
    }
    return null;
  };

  let edge: CompositorGraph['edges'][number] | undefined =
    incoming('output', 0) ?? incoming('viewer', 0);
  let guard = 0;
  while (edge && guard < 400) {
    guard += 1;
    const node = byId.get(edge.fromNode);
    if (!node) break;
    if (node.kind === 'input') {
      layers.unshift(sourceFromPort(edge.fromPort, slots, seed));
      seed += 1;
      break;
    }
    if (node.kind === 'place') {
      const up = incoming(node.id, 0);
      const params = paramsOf(node);
      const port = up && up.fromNode === 'input' ? up.fromPort : 0;
      const layer = sourceFromPort(port, slots, seed);
      seed += 1;
      layer.place = {
        placeX: Number(params.placeX) || 0,
        placeY: Number(params.placeY) || 0,
        placeWidth: Number(params.placeWidth) || 1,
        placeHeight: Number(params.placeHeight) || 1,
      };
      layers.unshift(layer);
      break;
    }
    if (node.kind === 'mix') {
      const below = incoming(node.id, 0);
      const withLayer = incoming(node.id, 1);
      const factorEdge = incoming(node.id, 2);
      const params = paramsOf(node);
      const opacity = clamp01(params.factor);
      const blend = blendOf(params.mode);
      const source = withLayer ? byId.get(withLayer.fromNode) : undefined;
      if (source && isAdjustKind(source.kind)) {
        const mask = factorEdge ? maskFrom(factorEdge.fromNode) : null;
        layers.unshift({
          id: source.id,
          kind: source.kind,
          name: adjustLabel(source.kind),
          visible: true,
          opacity,
          blend,
          params: { ...paramsOf(source) },
          ...(mask ? { mask: mask.mask, ...(mask.image ? { maskImage: mask.image } : {}) } : {}),
        });
        edge = below;
        continue;
      }
      // B 口直接是图 / 放置：当作源层（带不透明度）
      if (withLayer) {
        const layer = sourceLayerFromEdge(withLayer, byId, slots, seed);
        if (layer) {
          seed += 1;
          layers.unshift(layer);
        }
      }
      edge = below;
      continue;
    }
    if (node.kind === 'alphaOver') {
      const top = incoming(node.id, 0);
      const bottom = incoming(node.id, 1);
      // 上叠的顶链可能带调整节点：先收调整层，再收源层
      const leaf = collectAdjustChain(top);
      if (leaf) {
        const leafNode = byId.get(leaf.node);
        if (leafNode?.kind === 'input') {
          layers.unshift(sourceFromPort(leaf.port, slots, seed));
          seed += 1;
        } else if (leafNode?.kind === 'place') {
          const params = paramsOf(leafNode);
          const up = incoming(leafNode.id, 0);
          const port = up && up.fromNode === 'input' ? up.fromPort : 0;
          const layer = sourceFromPort(port, slots, seed);
          seed += 1;
          layer.place = {
            placeX: Number(params.placeX) || 0,
            placeY: Number(params.placeY) || 0,
            placeWidth: Number(params.placeWidth) || 1,
            placeHeight: Number(params.placeHeight) || 1,
          };
          layers.unshift(layer);
        } else {
          truncated = true;
        }
      } else {
        truncated = true;
      }
      edge = bottom;
      continue;
    }
    if (isAdjustKind(node.kind)) {
      layers.unshift({
        id: node.id,
        kind: node.kind,
        name: adjustLabel(node.kind),
        visible: true,
        opacity: 1,
        blend: 'normal',
        params: { ...paramsOf(node) },
      });
      edge = incoming(node.id, 0);
      continue;
    }
    if (node.kind === 'reroute') {
      edge = incoming(node.id, 0);
      continue;
    }
    truncated = true;
    break;
  }

  if (!layers.some((layer) => layer.kind === 'source')) {
    layers.unshift(...defaultLayers(slots));
  }
  const notice = truncated
    ? '这个老节点图有分叉，只把通往输出的那条主链展开了；分叉里的效果没了，需要手工重调'
    : null;
  return { layers, notice };
}

function sourceFromPort(
  port: number,
  slots: readonly CompositorInputSlot[],
  seed: number,
): CompositorLayer {
  const slot = slots[Math.max(0, Math.min(slots.length - 1, Math.trunc(Number(port) || 0)))];
  if (slot) {
    const layer = createSourceLayer(slot, Math.max(0, Math.trunc(Number(port) || 0)));
    layer.id = `src-${seed}`;
    return layer;
  }
  return {
    id: `src-${seed}`,
    kind: 'source',
    name: seed === 0 ? '原片' : `图层 ${seed + 1}`,
    visible: true,
    opacity: 1,
    blend: 'normal',
    params: {},
    port: 0,
  };
}

function sourceLayerFromEdge(
  edge: CompositorGraph['edges'][number],
  byId: Map<string, CompositorNode>,
  slots: readonly CompositorInputSlot[],
  seed: number,
): CompositorLayer | null {
  const node = byId.get(edge.fromNode);
  if (!node) return null;
  if (node.kind === 'input') return sourceFromPort(edge.fromPort, slots, seed);
  if (node.kind === 'place') {
    const params = paramsOf(node);
    const layer = sourceFromPort(0, slots, seed);
    layer.place = {
      placeX: Number(params.placeX) || 0,
      placeY: Number(params.placeY) || 0,
      placeWidth: Number(params.placeWidth) || 1,
      placeHeight: Number(params.placeHeight) || 1,
    };
    return layer;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 存盘格式归一化                                                       */
/* ------------------------------------------------------------------ */

/**
 * 读存下来的图层文档：`version:2` 走图层；老格式（有 nodes/edges）走迁移；
 * 什么都没有就按上游铺默认图层栈。
 */
export function normalizeLayerDocument(
  value: unknown,
  slots: readonly CompositorInputSlot[],
): LayerDocument {
  const record = (input: unknown): Record<string, unknown> =>
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const source = record(value);
  const scopeRaw = record(source.scope);
  const scope = {
    kind: typeof scopeRaw.kind === 'string' ? scopeRaw.kind : 'waveform',
    visible: scopeRaw.visible !== false,
    width: Math.max(160, Math.min(900, Number(scopeRaw.width) || 268)),
    height: Math.max(0, Math.min(620, Number(scopeRaw.height) || 0)),
  };
  const folders = sanitizeFolders(source.folders);
  const uiRaw = record(source.ui);
  const ui: LayerUiState = {};
  if (typeof uiRaw.layersCollapsed === 'boolean') ui.layersCollapsed = uiRaw.layersCollapsed;

  if (Array.isArray(source.layers)) {
    const layers = (source.layers as unknown[])
      .map((raw) => sanitizeLayer(raw, slots))
      .filter((layer): layer is CompositorLayer => !!layer);
    attachOrphans(layers);
    normalizeFolderRefs(layers, folders);
    return {
      version: 3,
      layers: layers.length ? layers : defaultLayers(slots),
      folders,
      ui,
      scope,
    };
  }

  if (Array.isArray(source.nodes)) {
    const graph = source as unknown as CompositorGraph;
    const migrated = layersFromGraph(graph, slots);
    attachOrphans(migrated.layers);
    return { version: 3, layers: migrated.layers, folders: [], ui, scope };
  }

  return { version: 3, layers: defaultLayers(slots), folders: [], ui, scope };
}

/**
 * 给没有归属的调整层补 attach（v2 文档 / 老节点图迁移过来的，v1.135）。
 *
 * 规则：挂到它前面最近的源层；前面没有源层就挂到它后面最近的源层
 * （老图迁移时调整层可能 unshift 到源层前面）；前后都没有就不动（会被分组忽略）。
 */
export function attachOrphans(layers: CompositorLayer[]): CompositorLayer[] {
  for (let index = 0; index < layers.length; index += 1) {
    const layer = layers[index];
    if (layer.kind === 'source' || layer.attach) continue;
    let target = '';
    for (let back = index - 1; back >= 0; back -= 1) {
      if (layers[back].kind === 'source') {
        target = layers[back].id;
        break;
      }
    }
    if (!target) {
      for (let ahead = index + 1; ahead < layers.length; ahead += 1) {
        if (layers[ahead].kind === 'source') {
          target = layers[ahead].id;
          break;
        }
      }
    }
    if (target) layer.attach = target;
  }
  return layers;
}

/**
 * 打开旧文档时要给用户的一句话：
 *   · 老节点图（有 nodes/edges）→ 迁移时丢分叉的提示；
 *   · v2 图层文档里还有「没挂到图层上」的调整层 → 说明它们现在各自挂在最近的一层上；
 *   · 已经是 v3 图层文档 → null。
 */
export function migrationNotice(value: unknown, slots: readonly CompositorInputSlot[]): string | null {
  const source = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  if (Array.isArray(source.layers)) {
    const hasOrphans = (source.layers as unknown[]).some((raw) => {
      const item = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const kind = String(item.kind || '');
      return kind !== 'source' && isAdjustKind(kind) && !item.attach;
    });
    return hasOrphans
      ? '调整层现在只作用于它挂的那一张图：旧文档里作用于多层的调整层已分别挂到最近的一层上'
      : null;
  }
  if (!Array.isArray(source.nodes)) return null;
  return layersFromGraph(source as unknown as CompositorGraph, slots).notice;
}

function sanitizeLayer(raw: unknown, slots: readonly CompositorInputSlot[]): CompositorLayer | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const kind = String(item.kind || '');
  const id = String(item.id || '');
  if (!id) return null;
  if (kind !== 'source' && !isAdjustKind(kind)) return null;
  const base: CompositorLayer = {
    id,
    kind: kind === 'source' ? 'source' : (kind as AdjustKind),
    name: typeof item.name === 'string' && item.name ? item.name : kind === 'source' ? '原片' : adjustLabel(kind as AdjustKind),
    visible: item.visible !== false,
    opacity: clamp01(item.opacity),
    blend: blendOf(item.blend),
    params: { ...recordOf(item.params) } as Record<string, CompositorParamValue>,
  };
  if (kind === 'source') {
    const count = Math.max(1, slots.length);
    base.port = Math.max(0, Math.min(count - 1, Math.trunc(Number(item.port) || 0)));
    const place = recordOf(item.place);
    if ('placeX' in place || 'placeWidth' in place) {
      base.place = {
        placeX: Number(place.placeX) || 0,
        placeY: Number(place.placeY) || 0,
        placeWidth: Number(place.placeWidth) || 1,
        placeHeight: Number(place.placeHeight) || 1,
      };
    }
    if (typeof item.folder === 'string' && item.folder) base.folder = item.folder;
  } else if (typeof item.attach === 'string' && item.attach) {
    base.attach = item.attach;
  }
  const mask = recordOf(item.mask);
  if (Object.keys(mask).length) {
    base.mask = {
      id: String(mask.id || `${id}-mask`),
      name: typeof mask.name === 'string' ? mask.name : `${base.name} 蒙版`,
      shapes: Array.isArray(mask.shapes) ? (mask.shapes as CompositorMask['shapes']) : [],
      feather: Number(mask.feather) || 0,
      ...(typeof mask.paint === 'string' && mask.paint.startsWith('data:')
        ? { paint: mask.paint }
        : {}),
      ...(Number.isFinite(Number(mask.paintWidth)) ? { paintWidth: Number(mask.paintWidth) } : {}),
      ...(Number.isFinite(Number(mask.paintHeight)) ? { paintHeight: Number(mask.paintHeight) } : {}),
      // 只存 true：老工程里没有这个字段 = 不反相，别把 false 写进 JSON。
      ...(mask.invert === true ? { invert: true } : {}),
    };
  }
  if (typeof item.maskImage === 'string' && item.maskImage.startsWith('data:')) {
    base.maskImage = item.maskImage;
  }
  if (Number.isFinite(Number(item.maskRev))) base.maskRev = Number(item.maskRev);
  return base;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 新建一份层蒙版（名字按已有层数递增；形状/画笔都空）。 */
export function createLayerMask(layer: CompositorLayer): CompositorMask {
  const created = createCompositorMask([]);
  created.name = `${layer.name} 蒙版`;
  return created;
}
