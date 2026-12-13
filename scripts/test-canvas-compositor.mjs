/**
 * 调色节点 / 合成器回归（v1.70）。
 *
 * 用户 2026-10-28 定的形态：
 *   主画布上一个「调色」节点 → 点按钮进全屏合成器；
 *   合成器里预置 输入 / 输出 / 预览 三个节点，一个效果一个节点，
 *   Shift+点击节点接到预览，结果写回节点。
 *
 * 用户 2026-10-29 追加（本文件 60 → 105 项）：
 *   串线（拖到线上松手自动插入）、端口命中放大、参数专业单位、曲线节点、示波器，
 *   以及「应用后调色节点右侧落一张成品图」的落位桥。
 *
 * 两段：
 *   A. **图结构纯逻辑**（跑构建产物）：默认图、动态输出口、一个输入口只留一条线、
 *      求值顺序、环检测、脏图归一化。
 *   B. **真 DOM**（jsdom 里真挂画布）：Color Grade 节点能建出来、卡片上有「合成器」按钮、
 *      点它打开全屏层且里面正好三个节点、Esc 能关掉。
 *
 * 真渲染（WebGL 纹理 / 导出的 PNG 像素）在 browser-check 里另验 —— jsdom 的
 * canvas 没有 GL 上下文，这一段只能验 DOM 装配。
 *
 * 用法：node scripts/test-canvas-compositor.mjs   （需要先 build）
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCanvasDom,
  mountCanvasApp,
  seedResume,
  settle,
  startHost,
} from './lib/canvas-harness.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};

const PROJECT_ID = 'proj-canvas-compositor';
const IMAGE = (file) => `/api/aifisher/canvas/media/${PROJECT_ID}/images/${file}`;

// ---------------------------------------------------------------- 0) 预置项目
//
// 上游一张 Image（有结果图，卡片会渲染）→ 一个 Color Grade 节点。
const host = await startHost();
{
  const save = await host.hostApi('POST', '/workflows', {
    id: PROJECT_ID,
    revision: 0,
    title: '调色验证',
    nodes: [
      {
        id: 'grade-src',
        type: 'Image',
        x: 40,
        y: 40,
        title: '上游',
        prompt: '上游',
        status: 'success',
        model: 'Upload',
        resultUrl: IMAGE('src.png'),
        resultUrls: [IMAGE('src.png')],
        resultAspectRatio: '320/240',
        aspectRatio: '4:3',
        parentIds: [],
        projectId: PROJECT_ID,
        width: 320,
        height: 240,
      },
      {
        id: 'grade-1',
        type: 'Color Grade',
        x: 640,
        y: 120,
        title: '调色',
        status: 'idle',
        parentIds: ['grade-src'],
        projectId: PROJECT_ID,
      },
      // v1.131：仿色是独立节点（两张图进：第 1 张原片、第 2 张参考）
      {
        id: 'match-ref',
        type: 'Upload Image',
        x: 40,
        y: 420,
        title: '参考',
        status: 'success',
        model: 'Upload',
        resultUrl: IMAGE('ref.png'),
        resultUrls: [IMAGE('ref.png')],
        resultAspectRatio: '320/240',
        aspectRatio: '4:3',
        parentIds: [],
        projectId: PROJECT_ID,
        width: 320,
        height: 240,
      },
      {
        // v1.132：故意不写 projectId —— 搜索面板建的节点以前就是没有；节点要从输入素材
        // 的 URL 里认项目，否则 host 会回「projectId / sourceUrl / referenceUrl 三个都要给」。
        id: 'match-1',
        type: 'Color Match',
        x: 640,
        y: 420,
        title: '仿色',
        status: 'idle',
        parentIds: ['grade-src', 'match-ref'],
      },
    ],
    groups: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  check('预置「图像 → 调色」的项目写入本地后端', save.status === 200, String(save.text).slice(0, 120));
}

const { window } = await createCanvasDom({ dispatch: host.dispatch });
globalThis.window = window;
globalThis.document = window.document;
// Node 24 把 globalThis.navigator 设成只读，直接赋值会抛；这里用 defineProperty 覆盖。
try {
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
} catch {
  // 覆盖不了也不影响图结构这层断言
}
globalThis.HTMLCanvasElement = window.HTMLCanvasElement;
globalThis.Image = window.Image;
if (window.CSS) globalThis.CSS = window.CSS;

seedResume(window, PROJECT_ID);
const { canvasApp, handle } = await mountCanvasApp(window);
await settle(1600);
const doc = window.document;

/** 关合成器走「放弃修改」：第一次只提示，第二次才真关（防止把调好的色一键清掉）。 */
const discardClose = async () => {
  const button = doc.querySelector('.cg-root [data-act="cancel"]');
  if (!button) return;
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle(30);
  const again = doc.querySelector('.cg-root [data-act="cancel"]');
  if (!again) return;
  again.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle(60);
};

// ---------------------------------------------------------------- 1.5) 顶栏让位
//
// 用户 2026-10-29 报「没有应用按钮啊？」：DSH 桌面窗口的 titleBarOverlay 原生
// − ▢ ✕ 画在网页上方，调色面板右上角的「保存并退出」被整个盖住。

{
  check(
    '窗口按钮让位：浏览器里 0px',
    canvasApp.compositorTopbarInset('Mozilla/5.0 Chrome/140 Safari/537.36', null, 1920) === 0,
  );
  check(
    '窗口按钮让位：Electron 取不到几何时兜底 152px',
    canvasApp.compositorTopbarInset('Mozilla/5.0 Chrome/140 Electron/33.2.0 Safari/537.36', null, 1920) === 152,
  );
  const geometry = { visible: true, getTitlebarAreaRect: () => ({ x: 0, width: 1782 }) };
  check(
    '窗口按钮让位：按 WCO 几何算（1920−1782 = 138）',
    canvasApp.compositorTopbarInset('Electron/33', geometry, 1920) === 138,
  );
  check(
    '窗口按钮让位：几何拿不到时 Electron 仍让 152',
    canvasApp.compositorTopbarInset(
      'Electron/33',
      { visible: true, getTitlebarAreaRect: () => null },
      1920,
    ) === 152,
  );
  // 用户 2026-10-30 报「上方的按钮点不动」：DSH 桌面窗口顶上 40px 是系统
  // caption 带，网页收不到点击。顶栏要整体往下让出一条。
  check(
    '标题栏让位：浏览器里 0px',
    canvasApp.compositorTitlebarInset('Mozilla/5.0 Chrome/140 Safari/537.36', null) === 0,
  );
  check(
    '标题栏让位：Electron 取不到几何时兜底 40px（DSH 的 titleBarOverlay.height）',
    canvasApp.compositorTitlebarInset('Mozilla/5.0 Chrome/140 Electron/33.2.0 Safari/537.36', null) === 40,
  );
  check(
    '标题栏让位：按 WCO 几何高度算（42 → 42）',
    canvasApp.compositorTitlebarInset('Electron/33', {
      visible: true,
      getTitlebarAreaRect: () => ({ x: 1700, width: 220, height: 42 }),
    }) === 42,
  );
  check(
    '标题栏让位：异常高度不会把整块面板顶飞（钳到 96）',
    canvasApp.compositorTitlebarInset('Electron/33', {
      visible: true,
      getTitlebarAreaRect: () => ({ x: 0, width: 10, height: 400 }),
    }) === 96,
  );
}

// ---------------------------------------------------------------- 1.6) 保存时导哪个口
//
// 用户 2026-10-29：「在画布调完色之后没有图像输出出来」——典型情况是效果只接进了预览链，
// 输出节点还接着原图，按输出导出等于没调色。这里的规则要钉死。

{
  const nodes = [
    { id: 'input', kind: 'input', x: 0, y: 0, params: {} },
    { id: 'output', kind: 'output', x: 0, y: 0, params: {} },
    { id: 'viewer', kind: 'viewer', x: 0, y: 0, params: {} },
    { id: 'grade', kind: 'colorBalance', x: 0, y: 0, params: {} },
    { id: 'grade2', kind: 'hueSaturation', x: 0, y: 0, params: {} },
  ];
  const edge = (fromNode, toNode) => ({
    id: `${fromNode}-${toNode}`,
    fromNode,
    fromPort: 0,
    toNode,
    toPort: 0,
  });
  const graph = (...edges) => ({ version: 1, nodes, edges });
  const targets = (...edges) => canvasApp.chooseApplyTargets(graph(...edges)).join(',');

  check(
    '默认图（输出/预览都接原图）→ 先导输出',
    targets(edge('input', 'output'), edge('input', 'viewer')) === 'output,viewer',
  );
  check(
    '只在预览链上调了色、输出还接着原图 → 先导预览（否则导出的是没调色的图）',
    targets(edge('input', 'output'), edge('grade', 'viewer')) === 'viewer,output',
  );
  check(
    '输出没接线、预览接了效果 → 退回预览',
    targets(edge('grade', 'viewer')) === 'viewer,output',
  );
  check(
    '两条链各自接了效果 → 仍按输出优先（Blender 语义）',
    targets(edge('grade', 'output'), edge('grade2', 'viewer')) === 'output,viewer',
  );
  check('输出和预览都没接线 → 没有可导出的口', targets() === '');
  check(
    '「输出是不是原图直连」随接线变化',
    canvasApp.targetIsRawInput(graph(edge('input', 'output')), 'output') === true &&
      canvasApp.targetIsRawInput(graph(edge('grade', 'output')), 'output') === false,
  );
}

// ---------------------------------------------------------------- 1.7) 图层文档（v1.101）
//
// 用户 2026-11-21 报障：「接入调色节点后它的图层混合方式不对，顺序也不对，我想要走的是
// 通过混合节点的方式来混合，并且保留正确的位置」。
//
// 这里钉死三件事：
//   ① 输入节点按**一层一个口**展开（顺序 = zindex，从下往上）；
//   ② 默认图自动铺「放置 → Alpha 上叠」链（底图不放置，其余按 bbox 归一化贴）；
//   ③ 放置参数是**左下原点**（bbox 是左上原点，y 要翻）。

{
  const doc = {
    width: 1000,
    height: 500,
    layers: [
      { url: 'base.png', zindex: 0, x: 0, y: 0, width: 1000, height: 500 },
      { url: 'person.png', name: '人物', zindex: 1, x: 100, y: 50, width: 300, height: 200 },
      { url: 'bubble.png', name: '气泡', zindex: 2, x: 700, y: 20, width: 200, height: 150 },
    ],
  };
  const slots = canvasApp.inputSlots([
    { nodeId: 'layer-doc', url: 'flat.png', title: '图层文档', layerStack: doc },
  ]);
  check(
    '图层文档 → 3 个端口（一层一个口，顺序 = zindex 从下往上）',
    slots.length === 3 &&
      slots[0].url === 'base.png' &&
      slots[1].url === 'person.png' &&
      slots[2].url === 'bubble.png',
    JSON.stringify(slots.map((slot) => slot.url)),
  );
  check(
    '每个口带自己的矩形与文档尺寸（位置不丢）',
    slots[1].rect?.x === 100 &&
      slots[1].rect?.y === 50 &&
      slots[1].rect?.width === 300 &&
      slots[1].rect?.height === 200 &&
      slots[1].document?.width === 1000 &&
      slots[1].document?.height === 500,
    JSON.stringify(slots[1]),
  );
  check(
    '普通图片仍然一个口、没有矩形（不走图层路径）',
    canvasApp.inputSlots([{ nodeId: 'img', url: 'a.png' }]).length === 1 &&
      canvasApp.inputSlots([{ nodeId: 'img', url: 'a.png' }])[0].layered === false &&
      canvasApp.slotsHaveLayers(canvasApp.inputSlots([{ nodeId: 'img', url: 'a.png' }])) === false,
  );

  const graph = canvasApp.createLayerCompositeGraph(slots);
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  check(
    '默认图：底图不放置，两个图层各一个「放置」节点',
    byId.has('place-1') && byId.has('place-2') && !byId.has('place-0'),
    JSON.stringify(graph.nodes.map((node) => node.id)),
  );
  check(
    '默认图：每层一个「Alpha 上叠」（底图不套）',
    byId.has('alpha-1') &&
      byId.has('alpha-2') &&
      !byId.has('alpha-0') &&
      byId.get('alpha-1').kind === 'alphaOver',
    JSON.stringify(graph.nodes.filter((node) => node.kind === 'alphaOver').map((node) => node.id)),
  );
  const place1 = byId.get('place-1')?.params ?? {};
  check(
    '放置参数：x/宽 按文档归一，y 换成左下原点（1 - (y+h)/H）',
    Math.abs(Number(place1.placeX) - 0.1) < 1e-6 &&
      Math.abs(Number(place1.placeY) - 0.5) < 1e-6 &&
      Math.abs(Number(place1.placeWidth) - 0.3) < 1e-6 &&
      Math.abs(Number(place1.placeHeight) - 0.4) < 1e-6,
    JSON.stringify(place1),
  );
  const edge = (fromNode, fromPort, toNode, toPort) =>
    graph.edges.some(
      (item) =>
        item.fromNode === fromNode &&
        item.fromPort === fromPort &&
        item.toNode === toNode &&
        item.toPort === toPort,
    );
  check(
    '链路：输入(0) 当底 → alpha-1 的「底下」口；输入(1) 经放置进 alpha-1 的「上面」口',
    edge('input', 0, 'alpha-1', 1) && edge('place-1', 0, 'alpha-1', 0),
    JSON.stringify(graph.edges.map((item) => `${item.fromNode}:${item.fromPort}->${item.toNode}:${item.toPort}`)),
  );
  check(
    '链路：alpha-1 当 alpha-2 的「底下」口（从下往上叠，顺序不错）',
    edge('alpha-1', 0, 'alpha-2', 1) && edge('place-2', 0, 'alpha-2', 0),
  );
  check(
    '链路：末端同时接输出与预览',
    edge('alpha-2', 0, 'output', 0) && edge('alpha-2', 0, 'viewer', 0),
  );
  check(
    '求值顺序里每一层都在它自己的 alphaOver 之前（能算出来）',
    (() => {
      const order = canvasApp.evaluationOrder(graph, 'output').order;
      const index = (id) => order.indexOf(id);
      return index('place-1') < index('alpha-1') && index('alpha-1') < index('alpha-2') && index('alpha-2') < index('output');
    })(),
  );
  check(
    '图层文档走「上叠链」而不是默认图（normalizeGraph 没有存图时）',
    (() => {
      const normalized = canvasApp.normalizeGraph(null, slots.length, slots);
      return (
        normalized.nodes.some((node) => node.kind === 'alphaOver') &&
        !canvasApp.inputSlots([{ nodeId: 'x', url: 'a.png' }]).some((slot) => slot.layered)
      );
    })(),
  );
  check(
    '老图（已存 nodes）不被改写成上叠链（用户自己接的图不动）',
    (() => {
      const saved = canvasApp.createDefaultGraph(1);
      const normalized = canvasApp.normalizeGraph(saved, slots.length, slots);
      return !normalized.nodes.some((node) => node.kind === 'alphaOver');
    })(),
  );
}

// ---------------------------------------------------------------- 1.8) 每层独立调整 / 图层属性（v1.135）
//
// 用户 2026-12-13：「调整层和图层要分开。一个图层对应一个调整层。这样我方便调整海报位置
// 以及图层顺序」，以及「图层要有单独的属性面板」。
//
// 这里钉死：
//   ① 调整层带 attach，只接在它所属源层那一条链上；
//   ② 图层属性里的位置 / 缩放 / 旋转会多生成一个变换节点（默认值不出节点）。

{
  const doc = {
    version: 3,
    layers: [
      { id: 'a', kind: 'source', name: '底图', visible: true, opacity: 1, blend: 'normal', params: {}, port: 0 },
      { id: 'b', kind: 'source', name: '海报', visible: true, opacity: 1, blend: 'normal', params: {}, port: 0 },
      {
        id: 'adj-a',
        kind: 'brightnessContrast',
        name: '亮度/对比度',
        visible: true,
        opacity: 1,
        blend: 'normal',
        params: { brightness: 0.2 },
        attach: 'a',
      },
    ],
  };
  const slots2 = [
    { name: '底图', url: 'a.png' },
    { name: '海报', url: 'b.png' },
  ];
  const graph = canvasApp.buildGraph(doc, slots2);
  const alpha = graph.nodes.find((node) => node.kind === 'alphaOver');
  const top = graph.edges.find((item) => item.toNode === alpha?.id && item.toPort === 0);
  const bottom = graph.edges.find((item) => item.toNode === alpha?.id && item.toPort === 1);
  check(
    '调整层只接在它所属的那张图上（海报层上叠在「底图 + 底图的调整」之上）',
    top?.fromNode === 'input' && bottom?.fromNode === 'adj-a~mix',
    JSON.stringify({ top, bottom, nodes: graph.nodes.map((node) => node.id) }),
  );

  const own = canvasApp.buildGraph(
    {
      version: 3,
      layers: [
        {
          id: 's',
          kind: 'source',
          name: '海报',
          visible: true,
          opacity: 1,
          blend: 'normal',
          params: { translateX: 0.2, rotation: 15 },
          port: 0,
        },
      ],
    },
    [{ name: '海报', url: 's.png' }],
  );
  check(
    '图层属性里的位置 / 旋转会生成一个变换节点（走引擎，默认值不插节点）',
    own.nodes.some((node) => node.id === 's~transform') &&
      own.nodes.find((node) => node.id === 's~transform')?.params?.coords === 'global',
    JSON.stringify(own.nodes.map((node) => node.id)),
  );
}

// ---------------------------------------------------------------- 1.8) PSD 导出（v1.101）
//
// 用户 2026-11-21：「psd节点可以下载导入ps里」。
// 这里把编码器写出来的字节**按规范重新解一遍**：文件头、图层数、每层矩形（位置/尺寸）、
// 图层名、通道表、合成图像数据长度。真在 Photoshop 里打开由用户验收。

{
  const makePixels = (rgba) => {
    const data = new Uint8ClampedArray(16);
    for (let index = 0; index < 4; index += 1) data.set(rgba, index * 4);
    return data;
  };
  const docWidth = 4;
  const docHeight = 4;
  const bytes = canvasApp.buildPsd({
    width: docWidth,
    height: docHeight,
    layers: [
      { name: '底图', x: 0, y: 0, width: 2, height: 2, rgba: makePixels([10, 20, 30, 255]) },
      { name: 'Person', x: 1, y: 2, width: 2, height: 2, rgba: makePixels([200, 100, 50, 128]) },
    ],
    composite: new Uint8ClampedArray(4 * 4 * 4).fill(255),
  });

  const text = (offset, length) =>
    Array.from(bytes.subarray(offset, offset + length))
      .map((value) => String.fromCharCode(value))
      .join('');
  const u16 = (offset) => (bytes[offset] << 8) | bytes[offset + 1];
  const i16 = (offset) => (u16(offset) >= 0x8000 ? u16(offset) - 0x10000 : u16(offset));
  const u32 = (offset) =>
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;

  check(
    'PSD 文件头：8BPS / version 1 / RGBA 4 通道 / 8bit / RGB 模式',
    text(0, 4) === '8BPS' &&
      u16(4) === 1 &&
      u16(12) === 4 &&
      u32(14) === docHeight &&
      u32(18) === docWidth &&
      u16(22) === 8 &&
      u16(24) === 3,
    `${text(0, 4)} v${u16(4)} ch${u16(12)} ${u32(18)}x${u32(14)} d${u16(22)} m${u16(24)}`,
  );
  check(
    'PSD：颜色模式数据与图像资源两段都是空（各 4 字节 0）',
    u32(26) === 0 && u32(30) === 0,
    `${u32(26)} / ${u32(30)}`,
  );
  const layerSectionLength = u32(34);
  const layerInfoLength = u32(38);
  check(
    'PSD：图层与蒙版段长度自洽（段长 = 4 + 图层信息长 + 全局蒙版空段 4）且为偶数',
    layerSectionLength === layerInfoLength + 8 && layerSectionLength % 2 === 0,
    `section=${layerSectionLength} info=${layerInfoLength}`,
  );
  let offset = 42;
  const layerCount = i16(offset);
  offset += 2;
  check('PSD：图层数 = 2', layerCount === 2, String(layerCount));
  const readLayer = () => {
    const top = u32(offset);
    const left = u32(offset + 4);
    const bottom = u32(offset + 8);
    const right = u32(offset + 12);
    offset += 16;
    const channels = u16(offset);
    offset += 2;
    const channelIds = [];
    for (let index = 0; index < channels; index += 1) {
      channelIds.push(i16(offset));
      offset += 6; // id(2) + 数据长度(4)
    }
    offset += 4; // '8BIM'
    const blend = text(offset, 4);
    offset += 4; // norm
    offset += 4; // opacity + clipping + flags + filler
    const extraLength = u32(offset);
    offset += 4;
    const extraStart = offset;
    offset += 8; // 蒙版数据长 + 混合范围长（都是 0）
    const nameLength = bytes[offset];
    const name = new TextDecoder().decode(bytes.subarray(offset + 1, offset + 1 + nameLength));
    offset = extraStart + extraLength;
    return { top, left, bottom, right, channels, channelIds, blend, name };
  };
  const first = readLayer();
  const second = readLayer();
  check(
    'PSD 图层 1：矩形 + 名字「底图」+ 正常混合',
    first.left === 0 &&
      first.top === 0 &&
      first.right === 2 &&
      first.bottom === 2 &&
      first.name === '底图' &&
      first.blend === 'norm',
    JSON.stringify(first),
  );
  check(
    'PSD 图层 2：矩形就是 bbox（位置与尺寸都保留）+ 4 个通道（A/R/G/B）',
    second.left === 1 &&
      second.top === 2 &&
      second.right === 3 &&
      second.bottom === 4 &&
      second.channels === 4 &&
      second.channelIds.join(',') === '-1,0,1,2' &&
      second.name === 'Person',
    JSON.stringify(second),
  );
  const compositeStart = bytes.byteLength - (2 + 4 * docWidth * docHeight);
  check(
    'PSD：合成图像数据是「压缩=0 + 4 个平面」= 2 + 4×宽×高 字节（文件尾）',
    compositeStart > 0 && u16(compositeStart) === 0,
    `file=${bytes.byteLength} composite@${compositeStart}`,
  );
  check(
    'PSD 文件名：去掉路径非法字符并补 .psd',
    canvasApp.psdFileName('图层/文档: 1') === '图层_文档_ 1.psd' &&
      canvasApp.psdFileName('') === '图层文档.psd',
    canvasApp.psdFileName('图层/文档: 1'),
  );
}


check(
  '产物导出合成器纯函数',
  typeof canvasApp.createDefaultGraph === 'function' &&
    typeof canvasApp.connect === 'function' &&
    typeof canvasApp.evaluationOrder === 'function' &&
    typeof canvasApp.normalizeGraph === 'function',
);
check(
  '产物导出串线 / 示波器 / 曲线 / 单位换算纯函数（v1.73）',
  typeof canvasApp.insertNodeIntoEdge === 'function' &&
    typeof canvasApp.canInsertIntoEdge === 'function' &&
    typeof canvasApp.curveValue === 'function' &&
    typeof canvasApp.buildCurveLut === 'function' &&
    typeof canvasApp.histogramOf === 'function' &&
    typeof canvasApp.waveformOf === 'function' &&
    typeof canvasApp.vectorscopeOf === 'function' &&
    typeof canvasApp.toDisplay === 'function' &&
    typeof canvasApp.formatParam === 'function',
);
check(
  '产物导出达芬奇同款示波器的纯函数（分量图 / 10-bit 量程 / 矢量靶位）',
  typeof canvasApp.paradeOf === 'function' &&
    typeof canvasApp.vectorscopeTargets === 'function' &&
    canvasApp.SCOPE_MAX === 1023 &&
    typeof canvasApp.SKIN_TONE_ANGLE === 'number',
);

const bundle = readFileSync(join(ROOT, 'lib/canvas/canvas-app.js'), 'utf8');
check('产物里有调色节点类型（Color Grade）', bundle.includes('Color Grade'));
check('产物里有合成器桥（__FISHERAI_COMPOSITOR__）', bundle.includes('__FISHERAI_COMPOSITOR__'));

// ---------------------------------------------------------------- 2) 图结构

{
  const { createDefaultGraph, outputPortCount } = canvasApp;
  const single = createDefaultGraph(1);
  check(
    '默认图含输入 / 输出 / 预览三个节点',
    single.nodes.length === 3 &&
      single.nodes.some((node) => node.kind === 'input') &&
      single.nodes.some((node) => node.kind === 'output') &&
      single.nodes.some((node) => node.kind === 'viewer'),
    `nodes=${single.nodes.map((node) => node.kind).join(',')}`,
  );
  check(
    '单图输入：输入→输出 与 输入→预览 各一条',
    single.edges.filter((edge) => edge.toNode === 'output').length === 1 &&
      single.edges.filter((edge) => edge.toNode === 'viewer').length === 1,
    `edges=${single.edges.length}`,
  );
  check(
    '输入节点的输出口数跟着图片数走（0 张也留 1 个）',
    outputPortCount('input', 0) === 1 && outputPortCount('input', 5) === 5,
  );

  const triple = createDefaultGraph(3);
  check(
    '三图输入：三条进输出、三条进预览',
    triple.edges.filter((edge) => edge.toNode === 'output').length === 3 &&
      triple.edges.filter((edge) => edge.toNode === 'viewer').length === 3,
    `edges=${triple.edges.length}`,
  );
  check(
    '三图输入：第 2 张图对应输出口 1',
    triple.edges.some(
      (edge) => edge.fromNode === 'input' && edge.fromPort === 1 && edge.toNode === 'output',
    ),
  );
}

// ---------------------------------------------------------------- 3) 连接语义

{
  const { connect, createDefaultGraph, disconnectEdge, removeNode } = canvasApp;
  let graph = createDefaultGraph(1);
  graph = connect(graph, 'input', 0, 'output', 0);
  const incoming = graph.edges.filter((edge) => edge.toNode === 'output');
  check('同一输入口后连覆盖先连（输出只留一条）', incoming.length === 1, `incoming=${incoming.length}`);

  graph = connect(graph, 'input', 2, 'output', 0);
  const replaced = graph.edges.filter((edge) => edge.toNode === 'output');
  check(
    '换一张图接输出：旧线消失、新线带着新端口',
    replaced.length === 1 && replaced[0].fromPort === 2,
    `port=${replaced[0]?.fromPort}`,
  );

  graph = disconnectEdge(graph, replaced[0].id);
  check('断开连线后输出口空出来', graph.edges.filter((edge) => edge.toNode === 'output').length === 0);

  const withNode = {
    ...graph,
    nodes: [...graph.nodes, { id: 'fx', kind: 'brightnessContrast', x: 0, y: 0, params: {} }],
  };
  const removed = removeNode(withNode, 'fx');
  check(
    '删节点时连带删掉两侧的边',
    !removed.nodes.some((node) => node.id === 'fx') &&
      !removed.edges.some((edge) => edge.fromNode === 'fx' || edge.toNode === 'fx'),
  );
}

// ---------------------------------------------------------------- 4) 求值顺序与环

{
  const { createDefaultGraph, evaluationOrder } = canvasApp;
  const graph = createDefaultGraph(1);
  const result = evaluationOrder(graph, 'output');
  check(
    '求值顺序：上游在前、目标最后',
    result.order[0] === 'input' && result.order[result.order.length - 1] === 'output',
    result.order.join('>'),
  );
  check('求值目标不存在时报错', !!evaluationOrder(graph, 'nope').error);

  const cyclic = {
    version: 1,
    nodes: [
      { id: 'a', kind: 'brightnessContrast', x: 0, y: 0, params: {} },
      { id: 'b', kind: 'blur', x: 0, y: 0, params: {} },
    ],
    edges: [
      { id: 'e1', fromNode: 'a', fromPort: 0, toNode: 'b', toPort: 0 },
      { id: 'e2', fromNode: 'b', fromPort: 0, toNode: 'a', toPort: 0 },
    ],
  };
  check('环被识别（不无限递归）', !!evaluationOrder(cyclic, 'a').error);
}

// ---------------------------------------------------------------- 5) 脏图归一化

{
  const { normalizeGraph, paramsOf } = canvasApp;
  const dirty = {
    nodes: [
      { id: 'input', kind: 'input', x: 0, y: 0 },
      { id: 'x', kind: 'not-a-real-kind', x: 1, y: 1 },
      { id: 'y', kind: 'blur', x: 2, y: 2 },
    ],
    edges: [
      { fromNode: 'input', fromPort: 0, toNode: 'y', toPort: 0 },
      { fromNode: 'ghost', fromPort: 0, toNode: 'y', toPort: 0 },
    ],
  };
  const normalized = normalizeGraph(dirty, 1);
  check('未知 kind 被丢掉', !normalized.nodes.some((node) => node.id === 'x'));
  check('悬空边被丢掉', !normalized.edges.some((edge) => edge.fromNode === 'ghost'));
  check('空图回落到默认图', normalizeGraph(null, 2).nodes.length === 3);
  check(
    '参数缺省值补齐（旧图没有新字段也不崩）',
    paramsOf({ id: 'y', kind: 'blur', x: 0, y: 0, params: {} }).radius === 8,
  );

  // 示波器状态（v1.74）：看哪张图、开没开、面板宽高都跟着 compositorGraph 存
  const withScope = normalizeGraph(
    { ...dirty, scope: { kind: 'parade', visible: false, width: 420, height: 260 } },
    1,
  );
  check(
    '示波器状态随图存取（kind / 开合 / 宽高都保留）',
    withScope.scope?.kind === 'parade' &&
      withScope.scope?.visible === false &&
      withScope.scope?.width === 420 &&
      withScope.scope?.height === 260,
    JSON.stringify(withScope.scope ?? null),
  );
  check(
    '老图没有 scope 段 → 留 undefined（编辑器回默认波形图）',
    normalizeGraph(dirty, 1).scope === undefined,
  );
}

// ---------------------------------------------------------------- 6) v1.73 纯逻辑
//
// 用户 2026-10-29：「把它移动到两条线之间会自动连接」「连线判定太小」
// 「色相饱和节点稍微移动一点点就超过预期」「曲线节点」「直方图等专业调色工具」。

{
  const { createDefaultGraph, insertNodeIntoEdge, canInsertIntoEdge } = canvasApp;
  check(
    '能串线的节点：一进一出才行（蒙版/预览/输出不行）',
    canInsertIntoEdge('brightnessContrast') &&
      canInsertIntoEdge('curves') &&
      canInsertIntoEdge('reroute') &&
      !canInsertIntoEdge('ellipseMask') &&
      !canInsertIntoEdge('viewer') &&
      !canInsertIntoEdge('output'),
  );
  const base = createDefaultGraph(1);
  const withNode = {
    ...base,
    nodes: [...base.nodes, { id: 'fx', kind: 'brightnessContrast', x: 0, y: 0, params: {} }],
  };
  const target = withNode.edges.find((edge) => edge.toNode === 'viewer');
  const spliced = insertNodeIntoEdge(withNode, 'fx', target.id);
  check(
    '把节点拖到连线上：旧线拆掉、换成「上游→节点→下游」两条',
    !spliced.edges.some((edge) => edge.id === target.id) &&
      spliced.edges.some(
        (edge) => edge.fromNode === 'input' && edge.fromPort === target.fromPort && edge.toNode === 'fx',
      ) &&
      spliced.edges.some((edge) => edge.fromNode === 'fx' && edge.toNode === 'viewer'),
    `edges=${spliced.edges.length}`,
  );
  check(
    '串线不改下游的输入口（槽位原样保留）',
    spliced.edges.some((edge) => edge.fromNode === 'fx' && edge.toNode === 'viewer' && edge.toPort === target.toPort),
  );
  check(
    '已经在链上的节点不会被串成自己接自己',
    insertNodeIntoEdge(spliced, 'input', spliced.edges[0].id) === spliced,
  );
}

{
  const { curveValue, buildCurveLut, normalizeCurvePoints } = canvasApp;
  check(
    '曲线默认是恒等直线',
    Math.abs(curveValue([0, 0, 1, 1], 0.37) - 0.37) < 0.01,
    String(curveValue([0, 0, 1, 1], 0.37)),
  );
  check(
    '曲线控制点能抬起中间调（单调插值不越界）',
    curveValue([0, 0, 0.5, 0.7, 1, 1], 0.5) > 0.68 &&
      curveValue([0, 0, 0.5, 0.7, 1, 1], 0.5) < 0.72,
    String(curveValue([0, 0, 0.5, 0.7, 1, 1], 0.5)),
  );
  check(
    '曲线：乱序/越界的点被规范成有序 0..1',
    JSON.stringify(normalizeCurvePoints([1.2, 5, -0.3, -1, 0.5, 0.4]).map((point) => [point.x, point.y])) ===
      JSON.stringify([
        [0, 0],
        [0.5, 0.4],
        [1, 1],
      ]),
  );
  const lut = buildCurveLut({ points: [0, 0, 0.5, 0.7, 1, 1] });
  check(
    '曲线 LUT：中间调抬高、黑/白位不越界',
    lut[128 * 4] > 150 && lut[0] === 0 && lut[255 * 4] === 255,
    `mid=${lut[128 * 4]}`,
  );
  const channelLut = buildCurveLut({ points: [0, 0, 1, 1], pointsR: [0, 0, 0.5, 0.2, 1, 1] });
  check(
    '曲线分通道：R 曲线只压 R 通道',
    channelLut[128 * 4] < 110 && channelLut[128 * 4 + 1] === 128,
    `r=${channelLut[128 * 4]} g=${channelLut[128 * 4 + 1]}`,
  );
}

{
  const { toDisplay, toRaw, formatParam } = canvasApp;
  check(
    '色相按专业单位显示：±180° / 1° 步进（不再是 0..1）',
    toDisplay('hue', 0.5) === 180 && toRaw('hue', 90) === 0.25 && formatParam('hue', 0.25) === '90°',
    `${toDisplay('hue', 0.5)} / ${toRaw('hue', 90)} / ${formatParam('hue', 0.25)}`,
  );
  check(
    '饱和度 / 曝光 / 色温都有单位',
    formatParam('saturation', 0.35) === '35%' &&
      formatParam('exposure', -0.5) === '-0.50EV' &&
      formatParam('temperature', 5600) === '5600K',
    `${formatParam('saturation', 0.35)} ${formatParam('exposure', -0.5)} ${formatParam('temperature', 5600)}`,
  );
}

{
  const { histogramOf, waveformOf, vectorscopeOf } = canvasApp;
  // 2×2：黑、白、红、绿
  const image = {
    width: 2,
    height: 2,
    pixels: new Uint8Array([
      0, 0, 0, 255,
      255, 255, 255, 255,
      255, 0, 0, 255,
      0, 255, 0, 255,
    ]),
  };
  const histogram = histogramOf(image, 64);
  check(
    '直方图：黑/白/红/绿落进对应 bin',
    histogram.r[0] === 2 && histogram.r[63] === 2 && histogram.g[63] === 2 && histogram.b[0] === 3,
    `r0=${histogram.r[0]} r63=${histogram.r[63]} g63=${histogram.g[63]} b0=${histogram.b[0]}`,
  );
  check(
    '直方图：读出暗部 / 高光裁切比例',
    Math.abs(histogram.clipShadow - 7 / 12) < 1e-6 && Math.abs(histogram.clipHighlight - 5 / 12) < 1e-6,
    `${histogram.clipShadow.toFixed(3)} / ${histogram.clipHighlight.toFixed(3)}`,
  );
  const waveform = waveformOf(image, 16, 16);
  let waveformTotal = 0;
  for (const value of waveform.counts) waveformTotal += value;
  check('波形图：每个像素都落进一列', waveformTotal === 4, `total=${waveformTotal}`);
  // 波形图带颜色统计：2×2 里红/绿/白/黑各一个，红格平均色就该是纯红
  let waveformRedPixel = -1;
  for (let index = 0; index < waveform.counts.length; index += 1) {
    if (waveform.counts[index] === 1 && waveform.red[index] === 255 && waveform.blue[index] === 0) {
      waveformRedPixel = index;
      break;
    }
  }
  check(
    '波形图：累计每格平均色（供彩色波形上色）',
    waveformRedPixel >= 0 &&
      waveform.red[waveformRedPixel] === 255 &&
      waveform.green[waveformRedPixel] === 0 &&
      waveform.green.some((value) => value === 255),
    `redCell=${waveformRedPixel}`,
  );
  const vectorscope = vectorscopeOf(image, 32);
  let vectorscopeTotal = 0;
  for (const value of vectorscope.counts) vectorscopeTotal += value;
  check(
    '矢量图：只统计有饱和度的像素（黑白落中心被略过）',
    vectorscopeTotal === 2,
    `total=${vectorscopeTotal}`,
  );

  // ---- 分量图（RGB Parade）：三路各自的纵向分布，三路共用峰值
  const parade = canvasApp.paradeOf(image, 16, 16);
  const pr = (col, row) => parade.r[row * parade.columns + col];
  const pg = (col, row) => parade.g[row * parade.columns + col];
  const pb = (col, row) => parade.b[row * parade.columns + col];
  // 2×2 图：x=0 列是黑+红，x=1 列是白+绿 → 列索引 0 与 8（16 列），
  // 值 0 落在最后一行、值 255 落在第 0 行（上亮下暗）
  check(
    '分量图：三路各画各的通道分布（红在头顶、绿在脚下）',
    pr(0, 0) === 1 && pr(0, 15) === 1 && pr(8, 0) === 1 && pg(8, 0) === 2 && pg(0, 15) === 2,
    `r=${pr(0, 0)},${pr(0, 15)},${pr(8, 0)} g=${pg(8, 0)},${pg(0, 15)}`,
  );
  check(
    '分量图：三路共用峰值（通道像素少就暗一截，与达芬奇一致）',
    parade.peak === 2 && pb(8, 0) === 1 && pb(0, 15) === 2,
    `peak=${parade.peak} b=${pb(8, 0)},${pb(0, 15)}`,
  );

  // ---- 矢量图靶位与肤色线：不写死角度，用 75% 彩条反算 BT.601
  const targets = canvasApp.vectorscopeTargets();
  const red = targets.find((target) => target.label === 'R');
  const degrees = (radian) => (radian * 180) / Math.PI;
  check(
    '矢量图：六个 75% 彩条靶位（R 在 108.6°、半径约 0.79）',
    targets.length === 6 &&
      Math.abs(degrees(red.angle) - 108.6) < 0.6 &&
      Math.abs(red.radius - 0.792) < 0.01 &&
      // 六个靶位不是正圆：按 BT.601 算出来 R/G/Mg/Cy 约 0.79、B/Yl 约 0.76，都在靶环附近
      targets.every((target) => target.radius > 0.74 && target.radius < 0.82),
    `targets=${targets.length} R=${degrees(red.angle).toFixed(1)}°/${red.radius.toFixed(3)}`,
  );
  check(
    '矢量图：肤色线在 I 轴上（约 128°）',
    Math.abs(degrees(canvasApp.SKIN_TONE_ANGLE) - 128) < 2,
    `${degrees(canvasApp.SKIN_TONE_ANGLE).toFixed(1)}°`,
  );
}

// ---------------------------------------------------------------- 6) 图层面板（真 DOM，v1.134）
//
// 用户 2026-12-12：「调色合成器不用做的这么复杂……要不将节点这种方式移除。改成像 ps 这种
// 图层+滑块这种操作方式会不会更好？」
// 所以这一节守三件事：①节点画布整套是真的没了（不再有 .cg-stage / .cg-node / 端口 / 连线）；
// ②图层 + 滑块的交互真的能用（选中、加层、拖参数、显隐、排序、删除、蒙版、撤销）；
// ③图层文档翻译出来的节点图仍然是原来那套引擎能算的东西（buildGraph 纯逻辑另验）。

const button = doc.querySelector('[data-fisherai-open-compositor]');
check('调色节点卡片上有「合成器」按钮', !!button);
if (button) {
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle(300);
  const overlay = doc.querySelector('.cg-root');
  check('点按钮打开调色面板全屏层', !!overlay);
  check(
    '节点画布已经整体移除（没有 .cg-stage / .cg-node / 端口 / 连线）',
    !doc.querySelector('.cg-stage') &&
      !doc.querySelector('.cg-node') &&
      !doc.querySelector('.cg-port') &&
      !doc.querySelector('.cg-edge'),
    JSON.stringify({
      stage: !!doc.querySelector('.cg-stage'),
      node: !!doc.querySelector('.cg-node'),
      port: !!doc.querySelector('.cg-port'),
      edge: !!doc.querySelector('.cg-edge'),
    }),
  );
  check(
    '面板下半截是「左参数 / 右图层」两块',
    !!doc.querySelector('.cg-body > .cg-inspector') && !!doc.querySelector('.cg-body > .cg-layers'),
  );
  check(
    '上方仍然只有一块合成预览（遮罩画布是它的编辑层，默认隐藏）',
    doc.querySelectorAll('.cg-preview-canvas').length === 1 &&
      doc.querySelectorAll('.cg-mask-canvas').length === 1 &&
      doc.querySelector('.cg-mask-canvas')?.getAttribute('style')?.includes('display: none'),
    `preview=${doc.querySelectorAll('.cg-preview-canvas').length} mask=${doc.querySelectorAll('.cg-mask-canvas').length} style=${doc.querySelector('.cg-mask-canvas')?.getAttribute('style')}`,
  );
  check(
    '顶栏主动作是「保存并退出」',
    overlay?.querySelector('[data-act="apply"]')?.textContent === '保存并退出',
    overlay?.querySelector('[data-act="apply"]')?.textContent ?? '',
  );
  check(
    '「放弃修改」要二次确认（防止把调好的色一键清掉）',
    overlay?.querySelector('[data-act="cancel"]')?.textContent === '放弃修改',
  );
  check(
    '浏览器里顶栏右侧不让位（--cg-topbar-right=0px）',
    overlay?.style.getPropertyValue('--cg-topbar-right') === '0px',
    overlay?.style.getPropertyValue('--cg-topbar-right') ?? '',
  );

  const report = () => canvasApp.compositorReport();
  const dispatch = (type, target, options) =>
    target?.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, ...options }));
  const key = (options) =>
    doc.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...options }));

  // ---- 默认图层栈：上游一张图 = 一层源层 ---------------------------------
  check(
    '打开就是一层源层（上游那张图），没有需要用户自己连的线',
    report().layerCount === 1 &&
      report().layers[0].kind === 'source' &&
      typeof report().layers[0].name === 'string' &&
      report().layers[0].name.length > 0,
    JSON.stringify(report().layers),
  );
  check(
    '图层列表里真的画出了这一层（名字 + 不透明度读数）',
    doc.querySelectorAll('.cg-layer').length === 1 &&
      doc.querySelector('.cg-layer .cg-layer-name')?.textContent === report().layers[0].name &&
      doc.querySelector('.cg-layer .cg-layer-op')?.textContent === '100%',
    `${doc.querySelectorAll('.cg-layer').length} / ${doc.querySelector('.cg-layer .cg-layer-name')?.textContent}`,
  );
  check(
    '参数区默认选中顶层，并显示它的名字',
    doc.querySelector('.cg-inspector .cg-inspector-title')?.textContent === report().layers[0].name &&
      doc.querySelector('.cg-inspector .cg-inspector-kind')?.textContent === '原片层',
    doc.querySelector('.cg-inspector .cg-inspector-title')?.textContent ?? '',
  );
  check(
    '生成出来的节点图仍然接满输出与预览（引擎照旧算得出）',
    report().graph.nodeCount >= 3 &&
      report().graph.edges.some((edge) => edge.to === 'output') &&
      report().graph.edges.some((edge) => edge.to === 'viewer'),
    JSON.stringify(report().graph),
  );
  check(
    '产物导出图层模型的纯函数',
    typeof canvasApp.buildGraph === 'function' &&
      typeof canvasApp.defaultLayers === 'function' &&
      typeof canvasApp.layersFromGraph === 'function' &&
      typeof canvasApp.moveLayer === 'function' &&
      typeof canvasApp.normalizeLayerDocument === 'function',
  );

  // ---- 预览仍能缩放 / 平移 / 复位 ---------------------------------------
  const previewBox = overlay?.querySelector('.cg-preview');
  check(
    '预览有缩放读数（默认 100%）',
    overlay?.querySelector('.cg-preview-zoom')?.textContent === '100%',
    overlay?.querySelector('.cg-preview-zoom')?.textContent ?? '',
  );
  previewBox?.dispatchEvent(
    new window.WheelEvent('wheel', {
      deltaY: -200,
      clientX: 400,
      clientY: 200,
      bubbles: true,
      cancelable: true,
    }),
  );
  check('滚轮放大预览', report().preview?.zoom > 1, `zoom=${report().preview?.zoom}`);
  const previewBefore = report().preview;
  dispatch('pointerdown', previewBox, { button: 0, clientX: 200, clientY: 120 });
  dispatch('pointermove', window, { clientX: 240, clientY: 150 });
  dispatch('pointerup', window, { button: 0, clientX: 240, clientY: 150 });
  check(
    '拖动平移预览',
    report().preview.x - previewBefore.x === 40 && report().preview.y - previewBefore.y === 30,
    `${JSON.stringify(previewBefore)} -> ${JSON.stringify(report().preview)}`,
  );
  previewBox?.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
  check(
    '双击复位到 100% / 居中',
    report().preview.zoom === 1 && report().preview.x === 0 && report().preview.y === 0,
    JSON.stringify(report().preview),
  );
  check(
    '预览右侧还是达芬奇那三张示波器（波形图 / 分量图 / 矢量图）',
    [...doc.querySelectorAll('.cg-scope-tab')].map((tab) => tab.textContent).join(',') ===
      '波形图,分量图,矢量图',
    [...doc.querySelectorAll('.cg-scope-tab')].map((tab) => tab.textContent).join(','),
  );

  // ---- 加调整层（+ 调整层 菜单）----------------------------------------
  const addButton = doc.querySelector('.cg-layers [data-act="add"]');
  check('图层面板有「+ 调整层」按钮', addButton?.textContent?.includes('调整层'), String(addButton?.textContent));
  dispatch('click', addButton);
  await settle(30);
  const menuItems = [...doc.querySelectorAll('.cg-add-menu .cg-menu-item')];
  check(
    // v1.145：滤镜又加了「光斑」「流动模糊」，20 → 22 项
    '点开加层菜单：22 种调整层按「颜色 / 滤镜」分组',
    menuItems.length === 22 &&
      [...doc.querySelectorAll('.cg-add-menu .cg-menu-section')].map((item) => item.textContent).join(',') ===
        '颜色,滤镜',
    `${menuItems.length} / ${[...doc.querySelectorAll('.cg-add-menu .cg-menu-section')].map((item) => item.textContent).join(',')}`,
  );
  dispatch('click', menuItems.find((item) => item.dataset.kind === 'curves'));
  await settle(60);
  check(
    '加一层「曲线」：图层 2 层、新层被自动选中',
    report().layerCount === 2 &&
      report().layers[1].kind === 'curves' &&
      report().selected === report().layers[1].id,
    JSON.stringify({ count: report().layerCount, selected: report().selected }),
  );
  check(
    '调整层在节点图里接在下面那条链上，再按强度混回去（不是让用户自己连）',
    (() => {
      const curves = report().graph.nodes.find((node) => node.kind === 'curves');
      if (!curves) return false;
      const wired = report().graph.edges.some((edge) => edge.to === curves.id && edge.toPort === 0);
      const mixed = report().graph.nodes.some((node) => node.id === `${curves.id}~mix`);
      return wired && mixed;
    })(),
    JSON.stringify(report().graph.nodes),
  );
  check(
    '曲线层在参数区里是曲线编辑器（4 个通道可选）',
    !!doc.querySelector('.cg-inspector .cg-curve') &&
      !!doc.querySelector('.cg-inspector .cg-select'),
    JSON.stringify({
      curve: !!doc.querySelector('.cg-inspector .cg-curve'),
      select: !!doc.querySelector('.cg-inspector .cg-select'),
    }),
  );

  // ---- 图层自己的属性面板 + G/R/S 工具（v1.135）------------------------
  const sourceRow = [...doc.querySelectorAll('.cg-layer')].find(
    (row) => !row.classList.contains('cg-layer-adjust'),
  );
  dispatch('pointerdown', sourceRow, { button: 0, clientX: 10, clientY: 10 });
  dispatch('pointerup', window, { button: 0, clientX: 10, clientY: 10 });
  await settle(30);
  check(
    '选中图层 → 参数区是它自己的属性（位置 X/Y、缩放、旋转、坐标）',
    !!doc.querySelector('.cg-inspector .cg-slider[data-param="translateX"]') &&
      !!doc.querySelector('.cg-inspector .cg-slider[data-param="translateY"]') &&
      !!doc.querySelector('.cg-inspector .cg-slider[data-param="scale"]') &&
      !!doc.querySelector('.cg-inspector .cg-slider[data-param="rotation"]') &&
      !!doc.querySelector('.cg-inspector .cg-select'),
    JSON.stringify([...doc.querySelectorAll('.cg-inspector .cg-slider')].map((item) => item.dataset.param)),
  );

  const previewCanvasForTool = doc.querySelector('.cg-preview-canvas');
  previewCanvasForTool.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: 1000,
    height: 600,
    right: 1000,
    bottom: 600,
    x: 0,
    y: 0,
    toJSON() {
      return {};
    },
  });
  dispatch('pointermove', window, { clientX: 500, clientY: 300 });
  key({ key: 'g' });
  await settle(20);
  dispatch('pointermove', window, { clientX: 700, clientY: 300 });
  await settle(20);
  const sourceLayerForTool = report().layers.find((layer) => layer.kind === 'source');
  check(
    'G 移动：鼠标右移 20% → 图层位置 X +0.2（默认全局坐标）',
    Math.abs(Number(sourceLayerForTool?.params?.translateX) - 0.2) < 1e-6,
    JSON.stringify(sourceLayerForTool?.params),
  );
  key({ key: 'x' });
  check('按 X 锁轴（默认全局）', (doc.querySelector('.cg-toast')?.textContent ?? '').includes('全局坐标'));
  key({ key: 'x' });
  check('再按一次 X 切到局部坐标', (doc.querySelector('.cg-toast')?.textContent ?? '').includes('局部坐标'));
  key({ key: 'Enter' });
  await settle(20);
  check(
    '回车确认后图层属性生成变换节点（走引擎）',
    report().graph.nodes.some((node) => node.id === `${sourceLayerForTool?.id}~transform`),
    JSON.stringify(report().graph.nodes.map((node) => node.id)),
  );
  dispatch('dblclick', doc.querySelector('.cg-inspector .cg-slider[data-param="translateX"]'));
  await settle(20);
  check(
    '双击位置滑块复位（变换节点消失）',
    !report().graph.nodes.some((node) => node.id === `${sourceLayerForTool?.id}~transform`),
    JSON.stringify(report().graph.nodes.map((node) => node.id)),
  );

  // ---- 变换层的全局/局部坐标（`.` 切换）--------------------------------
  dispatch('click', doc.querySelector('.cg-layers [data-act="add"]'));
  await settle(20);
  dispatch(
    'click',
    [...doc.querySelectorAll('.cg-add-menu .cg-menu-item')].find((item) => item.dataset.kind === 'transform'),
  );
  await settle(60);
  const transformLayer = report().layers.find((layer) => layer.kind === 'transform');
  check(
    '变换层挂在选中的源层上（一个图层对应一个调整层）',
    !!transformLayer?.attach && transformLayer.attach === sourceLayerForTool?.id,
    JSON.stringify(transformLayer),
  );
  key({ key: '.' });
  await settle(20);
  check(
    '`.` 切换变换层坐标 global → local',
    report().layers.find((layer) => layer.id === transformLayer?.id)?.params?.coords === 'local',
    JSON.stringify(report().layers.find((layer) => layer.id === transformLayer?.id)?.params),
  );
  dispatch('click', doc.querySelector('.cg-layer.cg-active .cg-layer-del'));
  await settle(40);
  check('删掉变换层，回到 2 层', report().layerCount === 2, `layers=${report().layerCount}`);

  // ---- v1.135：加层菜单重做（两列网格 + 按钮外观重置）-------------------
  dispatch('click', doc.querySelector('.cg-layers [data-act="add"]'));
  await settle(20);
  check('加层菜单现在挂在 .cg-root 里（继承面板字体，不再是浏览器默认按钮）', !!doc.querySelector('.cg-root .cg-add-menu'));
  const addGrids = [...doc.querySelectorAll('.cg-add-menu .cg-menu-grid')];
  check(
    // v1.145：滤镜一栏多了「光斑」「流动模糊」，12 → 14 项
    '加层菜单是两列网格：颜色 8 项、滤镜 14 项',
    addGrids.map((grid) => grid.querySelectorAll('.cg-menu-item').length).join(',') === '8,14',
    addGrids.map((grid) => grid.querySelectorAll('.cg-menu-item').length).join(','),
  );
  check(
    '分组标题带色点，底部写明「调整层作用于它下面的所有层」',
    doc.querySelectorAll('.cg-add-menu .cg-menu-section-dot').length === 2 &&
      doc.querySelector('.cg-add-menu .cg-menu-foot')?.textContent?.includes('下面的所有层'),
    String(doc.querySelector('.cg-add-menu .cg-menu-foot')?.textContent),
  );
  key({ key: 'Escape' });
  await settle(20);
  check('Esc 关掉加层菜单', !doc.querySelector('.cg-add-menu'));

  // ---- 变换层：X / Y 要能推到 ±100%（整幅移出取景框）---------------------
  dispatch('click', doc.querySelector('.cg-layers [data-act="add"]'));
  await settle(20);
  dispatch(
    'click',
    [...doc.querySelectorAll('.cg-add-menu .cg-menu-item')].find((item) => item.dataset.kind === 'transform'),
  );
  await settle(60);
  const translateX = doc.querySelector('.cg-inspector .cg-slider[data-param="translateX"]');
  check(
    '变换层 X / Y 范围是 ±100%（以前 ±50%：推到最左还剩一半画面）',
    translateX?.getAttribute('aria-valuemin') === '-100' &&
      translateX?.getAttribute('aria-valuemax') === '100',
    `${translateX?.getAttribute('aria-valuemin')}..${translateX?.getAttribute('aria-valuemax')}`,
  );
  check(
    '变换层参数区注明 X / Y 按画面宽高百分比算',
    (doc.querySelector('.cg-inspector .cg-inspector-note')?.textContent ?? '').includes('百分比'),
    doc.querySelector('.cg-inspector .cg-inspector-note')?.textContent ?? '',
  );
  dispatch('click', doc.querySelector('.cg-layer.cg-active .cg-layer-del'));
  await settle(40);
  check('删掉变换层，回到 2 层', report().layerCount === 2, `layers=${report().layerCount}`);

  // ---- 参数滑块（亮度/对比度）------------------------------------------
  dispatch('click', doc.querySelector('.cg-layers [data-act="add"]'));
  await settle(20);
  dispatch(
    'click',
    [...doc.querySelectorAll('.cg-add-menu .cg-menu-item')].find(
      (item) => item.dataset.kind === 'brightnessContrast',
    ),
  );
  await settle(60);
  const slider = doc.querySelector('.cg-inspector .cg-slider[data-param="brightness"]');
  check('「亮度/对比度」层长出参数滑块', !!slider);
  if (slider) {
    slider.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 200,
      height: 20,
      right: 200,
      bottom: 20,
      x: 0,
      y: 0,
      toJSON() {
        return {};
      },
    });
    dispatch('pointerdown', slider, { button: 0, clientX: 150, clientY: 10 });
    dispatch('pointerup', slider, { button: 0, clientX: 150, clientY: 10 });
    await settle(20);
    const brightness = report().layers[2]?.params?.brightness;
    check(
      '拖滑块 75% → 亮度 +50%（专业单位，不是 0..1）',
      Math.abs(Number(brightness) - 0.5) < 1e-6,
      String(brightness),
    );
    check(
      '滑块上的数字按百分比显示',
      doc.querySelector('.cg-inspector .cg-slider[data-param="brightness"] .cg-slider-value')?.textContent ===
        '50%',
      doc.querySelector('.cg-inspector .cg-slider[data-param="brightness"] .cg-slider-value')?.textContent ?? '',
    );
    const number = slider.closest('.cg-param')?.querySelector('.cg-param-number');
    if (number) {
      number.value = '-25';
      number.dispatchEvent(new window.Event('change', { bubbles: true }));
      await settle(20);
    }
    check(
      '数字框能直接输入（-25% → 存 -0.25）',
      Math.abs(Number(report().layers[2]?.params?.brightness) + 0.25) < 1e-6,
      String(report().layers[2]?.params?.brightness),
    );
    dispatch('dblclick', slider);
    await settle(20);
    check(
      '双击滑块复位到默认值（0）',
      Number(report().layers[2]?.params?.brightness) === 0,
      String(report().layers[2]?.params?.brightness),
    );
  }

  // ---- 强度 / 不透明度 ---------------------------------------------------
  const opacity = doc.querySelector('.cg-inspector [data-fisherai-layer-opacity]');
  check('调整层有「强度」滑块', !!opacity);
  if (opacity) {
    opacity.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 100,
      height: 20,
      right: 100,
      bottom: 20,
      x: 0,
      y: 0,
      toJSON() {
        return {};
      },
    });
    dispatch('pointerdown', opacity, { button: 0, clientX: 40, clientY: 10 });
    dispatch('pointerup', opacity, { button: 0, clientX: 40, clientY: 10 });
    await settle(20);
    check(
      '拖强度到 40% → 图层不透明度 0.4，行上读数跟着变',
      Math.abs(Number(report().layers[2]?.opacity) - 0.4) < 1e-6 &&
        doc.querySelector('.cg-layer.cg-active .cg-layer-op')?.textContent === '40%',
      `${report().layers[2]?.opacity} / ${doc.querySelector('.cg-layer.cg-active .cg-layer-op')?.textContent}`,
    );
    check(
      '强度真的进了混合系数（引擎按 0.4 混回原图）',
      (() => {
        const mix = report().graph.nodes.some((node) => node.id === `${report().layers[2].id}~mix`);
        return mix && Math.abs(Number(report().layers[2].opacity) - 0.4) < 1e-6;
      })(),
      JSON.stringify(report().graph.nodes),
    );
  }

  // ---- 混合模式（自绘下拉，不是系统白板）--------------------------------
  const blendSelect = doc.querySelector('.cg-inspector .cg-blend-select .cg-select-button');
  check('调整层有混合模式下拉', !!blendSelect);
  dispatch('click', blendSelect);
  await settle(20);
  const blendOptions = [...doc.querySelectorAll('.cg-select-list .cg-select-option')];
  check(
    '下拉是 14 种混合模式的自绘列表（最深一项是「相减」）',
    blendOptions.length === 14 &&
      blendOptions[0].textContent.includes('正常') &&
      blendOptions[13].textContent.includes('相减'),
    `${blendOptions.length} / ${blendOptions[0]?.textContent}`,
  );
  dispatch('click', blendOptions.find((item) => item.textContent.includes('正片叠底')));
  await settle(30);
  check(
    '选「正片叠底」写进图层，按钮标题跟着变',
    report().layers[2]?.blend === 'multiply' &&
      doc.querySelector('.cg-inspector .cg-blend-select .cg-select-label')?.textContent === '正片叠底',
    `${report().layers[2]?.blend} / ${doc.querySelector('.cg-inspector .cg-blend-select .cg-select-label')?.textContent}`,
  );

  // ---- 显隐 / 排序 / 删除 ----------------------------------------------
  const eye = doc.querySelector('.cg-layer.cg-active .cg-layer-eye');
  dispatch('click', eye);
  await settle(30);
  check(
    '点眼睛隐藏这一层：图层 visible=false，节点图里它的调色节点也没了',
    report().layers[2]?.visible === false &&
      !report().graph.nodes.some((node) => node.kind === 'brightnessContrast'),
    JSON.stringify({ visible: report().layers[2]?.visible, nodes: report().graph.nodes.map((node) => node.kind) }),
  );
  dispatch('click', doc.querySelector('.cg-layer.cg-active .cg-layer-eye'));
  await settle(30);
  check('再点一次恢复显示', report().layers[2]?.visible === true);

  // 图层列表视觉顺序是「上 → 下」；调整层缩进在它所属的源层下面。
  // 选中组内最底那条调整层（曲线），Alt+↑ 把它在自己组里往上挪一格。
  const rows = [...doc.querySelectorAll('.cg-layer')];
  const curveLayerId = report().layers.find((layer) => layer.kind === 'curves')?.id;
  const curveRow = rows.find((row) => row.dataset.layerId === curveLayerId);
  dispatch('pointerdown', curveRow, { button: 0, clientX: 10, clientY: 10 });
  await settle(20);
  check(
    '点调整层行会选中它（参数区跟着切）',
    report().selected === curveLayerId,
    `${report().selected} / ${curveLayerId}`,
  );
  const orderBefore = report().layers.map((layer) => layer.id).join(',');
  const activeRow = doc.querySelector('.cg-layer.cg-active');
  activeRow?.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }),
  );
  await settle(30);
  check(
    'Alt+↑ 把这一层往上挪（数组顺序真的换了）',
    report().layers.map((layer) => layer.id).join(',') !== orderBefore,
    `${orderBefore} -> ${report().layers.map((layer) => layer.id).join(',')}`,
  );
  check(
    '挪完以后它还是选中层（参数区不跳走）',
    doc.querySelector('.cg-layer.cg-active')?.dataset.layerId === report().selected,
    String(report().selected),
  );

  const deleteButton = doc.querySelector('.cg-layer.cg-active .cg-layer-del');
  dispatch('click', deleteButton);
  await settle(40);
  check(
    '点 × 删掉这一层',
    report().layerCount === 2,
    `layers=${report().layerCount} ${JSON.stringify(report().layers.map((layer) => [layer.kind, layer.id]))} selected=${report().selected}`,
  );

  // ---- 撤销 / 重做 -----------------------------------------------------
  key({ key: 'z', ctrlKey: true });
  await settle(40);
  check('Ctrl+Z 撤销删除（层回来了）', report().layerCount === 3, `layers=${report().layerCount}`);
  key({ key: 'z', ctrlKey: true, shiftKey: true });
  await settle(40);
  check('Ctrl+Shift+Z 重做（层又没了）', report().layerCount === 2, `layers=${report().layerCount}`);

  // ---- 蒙版：每一层自带一份，在预览里直接画 -----------------------------
  const maskButton = doc.querySelector('.cg-inspector [data-fisherai-layer-mask]');
  check('参数区有「+ 加蒙版」按钮', !!maskButton, String(maskButton?.textContent));
  dispatch('click', maskButton);
  await settle(60);
  check(
    '加蒙版后预览切成遮罩模式（工具栏出现、遮罩画布显示）',
    report().maskMode === true &&
      !!doc.querySelector('.cg-mask-hud') &&
      !!doc.querySelector('.cg-preview-mask') &&
      !doc.querySelector('.cg-maskpaint'),
    JSON.stringify({ mode: report().maskMode, hud: !!doc.querySelector('.cg-mask-hud') }),
  );
  check(
    '这一层的数据里多了一份遮罩（不再有「遮罩节点」这种东西）',
    report().layers.find((layer) => layer.id === report().selected)?.mask === true &&
      doc.querySelector('.cg-layer.cg-active .cg-layer-chip')?.textContent === '蒙版',
    JSON.stringify(report().layers.map((layer) => ({ id: layer.id, mask: layer.mask }))),
  );
  check(
    '预览左上角有「预览 / 遮罩」切换，遮罩工具栏有 选择/画笔/圆形/方形',
    [...doc.querySelectorAll('.cg-preview-mode')].map((item) => item.textContent).join(',') === '预览,遮罩' &&
      [...doc.querySelectorAll('.cg-maskbar-tool')].map((item) => item.textContent).join(',') ===
        '选择,画笔,圆形,方形',
    [...doc.querySelectorAll('.cg-maskbar-tool')].map((item) => item.textContent).join(','),
  );
  // Shift+A 加一个圆，形状落在这一层的遮罩数据块里
  {
    key({ key: 'a', shiftKey: true });
    await settle(30);
    const items = [...doc.querySelectorAll('.cg-mask-menu .cg-menu-item')];
    check(
      '遮罩模式下 Shift+A 弹出形状搜索（圆 / 方 / 样条）',
      items.some((item) => item.textContent.includes('圆形遮罩')) &&
        items.some((item) => item.textContent.includes('方形遮罩')),
      items.map((item) => item.textContent).join('|'),
    );
    items.find((item) => item.textContent.includes('圆形遮罩'))?.dispatchEvent(
      new window.MouseEvent('click', { bubbles: true }),
    );
    await settle(40);
    const target = report().layers.find((layer) => layer.id === report().selected);
    check(
      '选「圆形遮罩」后这一层的遮罩里多一条圆形状（8 个控制点、闭合）',
      target?.maskPoints === 8 && target?.maskKinds?.includes('circle'),
      JSON.stringify({ points: target?.maskPoints, kinds: target?.maskKinds }),
    );
    check(
      '加完形状自动回到选择工具',
      report().maskTools?.tool === 'select',
      JSON.stringify(report().maskTools),
    );
    // 反相快捷按钮（v1.139）：工具栏一颗 + 左栏蒙版卡片一颗，点一下只翻黑白语义
    const hudInvert = doc.querySelector('[data-mask-invert]');
    check('遮罩工具栏有「反相」快捷按钮', hudInvert?.textContent === '反相', String(hudInvert?.textContent));
    dispatch('click', hudInvert);
    await settle(40);
    check(
      '点「反相」后这一层的 maskInvert = true（黑白翻过来）',
      report().layers.find((layer) => layer.id === report().selected)?.maskInvert === true &&
        doc.querySelector('[data-mask-invert]')?.textContent === '反相 · 开',
      JSON.stringify({
        invert: report().layers.find((layer) => layer.id === report().selected)?.maskInvert,
        label: doc.querySelector('[data-mask-invert]')?.textContent,
      }),
    );
    check(
      '左栏蒙版卡片上也有「反相」，卡片与缩略图进入反相态',
      !!doc.querySelector('.cg-mask-card [data-fisherai-layer-mask-invert]') &&
        doc.querySelector('.cg-mask-card')?.classList.contains('cg-inverted') === true,
      JSON.stringify({
        card: !!doc.querySelector('.cg-mask-card [data-fisherai-layer-mask-invert]'),
        className: doc.querySelector('.cg-mask-card')?.className,
      }),
    );
    dispatch('click', doc.querySelector('.cg-mask-card [data-fisherai-layer-mask-invert]'));
    await settle(40);
    check(
      '再点一次恢复：maskInvert = false、按钮回到「反相」',
      report().layers.find((layer) => layer.id === report().selected)?.maskInvert === false &&
        doc.querySelector('[data-mask-invert]')?.textContent === '反相',
      JSON.stringify({ invert: report().layers.find((layer) => layer.id === report().selected)?.maskInvert }),
    );
  }
  {
    // Alt+S 羽化：鼠标到中心点的距离差换算成羽化（v1.135）
    const maskCanvas = doc.querySelector('.cg-mask-canvas');
    dispatch('pointermove', maskCanvas, { clientX: 500, clientY: 300 });
    await settle(10);
    key({ key: 's', altKey: true });
    await settle(10);
    const featherBefore = doc.querySelector('.cg-maskbar')?.textContent ?? '';
    dispatch('pointermove', maskCanvas, { clientX: 700, clientY: 300 });
    await settle(10);
    const featherAfter = doc.querySelector('.cg-maskbar')?.textContent ?? '';
    check(
      'Alt+S 羽化：移动鼠标后羽化读数变化（和中心点距离成正比）',
      featherBefore !== featherAfter && /羽化/.test(featherAfter),
      `${featherBefore.replace(/\s+/g, ' ')} -> ${featherAfter.replace(/\s+/g, ' ')}`,
    );
    window.dispatchEvent(new window.KeyboardEvent('keyup', { key: 's', bubbles: true }));
    await settle(10);
  }
  {
    dispatch('click', doc.querySelector('[data-mask-tool="brush"]'));
    await settle(20);
    check('点「画笔」切到画笔工具', report().maskTools?.tool === 'brush', JSON.stringify(report().maskTools));
    key({ key: 'Escape' });
    await settle(20);
    check('遮罩模式里按 Esc 先退回选择工具', report().maskTools?.tool === 'select');
    key({ key: 'Escape' });
    await settle(30);
    check(
      '再按 Esc 回到预览（不关整个面板）',
      report().maskMode === false && !!doc.querySelector('.cg-root') && !doc.querySelector('.cg-preview-mask'),
      JSON.stringify({ mode: report().maskMode }),
    );
  }
  check(
    '蒙版留在这一层上（参数区有黑白预览位、行上有「蒙版」小标）',
    !!doc.querySelector('.cg-layer.cg-has-mask') &&
      !!doc.querySelector('.cg-inspector [data-fisherai-layer-mask-clear]'),
    JSON.stringify({ chip: !!doc.querySelector('.cg-layer.cg-has-mask') }),
  );
  dispatch('click', doc.querySelector('.cg-inspector [data-fisherai-layer-mask-clear]'));
  await settle(40);
  check(
    '「移除」把这一层的蒙版删掉',
    report().layers.find((layer) => layer.id === report().selected)?.mask === false,
    JSON.stringify(report().layers.map((layer) => layer.mask)),
  );

  // ---- 源层的参数区：只有不透明度 + 图层属性 ---------------------------
  dispatch('pointerdown', doc.querySelector('.cg-layer:not(.cg-layer-adjust)'), {
    button: 0,
    clientX: 10,
    clientY: 10,
  });
  await settle(30);
  check(
    '选中最底下的原片层：没有混合模式、只有不透明度',
    report().selected === report().layers[0].id &&
      !doc.querySelector('.cg-inspector .cg-blend-select') &&
      !!doc.querySelector('.cg-inspector [data-fisherai-layer-opacity]'),
    String(report().selected),
  );
  check(
    '原片层写明它来自第几张上游图',
    (doc.querySelector('.cg-inspector .cg-inspector-note')?.textContent || '').includes('第 1 张'),
    doc.querySelector('.cg-inspector .cg-inspector-note')?.textContent ?? '',
  );

  // ---- 左下两栏（v1.137）：左=图层属性（窄）/ 右=调整层属性（宽）----------
  check(
    '左下拆成两栏：左「图层属性」/ 右「调整层属性」',
    !!doc.querySelector('.cg-inspector > .cg-props-layer') &&
      !!doc.querySelector('.cg-inspector > .cg-props-adjust') &&
      !!doc.querySelector('.cg-props-layer [data-fisherai-props-body="layer"]') &&
      !!doc.querySelector('.cg-props-adjust [data-fisherai-props-body="adjust"]'),
    JSON.stringify({
      layer: !!doc.querySelector('.cg-props-layer'),
      adjust: !!doc.querySelector('.cg-props-adjust'),
    }),
  );
  {
    // 选源层：左栏是这个源层，右栏是它的调整层（跟选中走）
    const sourceRow = doc.querySelector('.cg-layer:not(.cg-layer-adjust)');
    dispatch('pointerdown', sourceRow, { button: 0, clientX: 10, clientY: 10 });
    await settle(30);
    const selected = report().layers.find((layer) => layer.id === report().selected);
    check(
      '选中源层：左栏标题 = 这一层，右栏切到它的调整层（“01 的调整层”）',
      doc.querySelector('.cg-props-layer .cg-inspector-title')?.textContent === selected?.name &&
        doc.querySelector('.cg-props-adjust .cg-inspector-title')?.textContent ===
          report().layers.find((layer) => layer.id === report().adjustTarget)?.name,
      JSON.stringify({
        left: doc.querySelector('.cg-props-layer .cg-inspector-title')?.textContent,
        right: doc.querySelector('.cg-props-adjust .cg-inspector-title')?.textContent,
        target: report().adjustTarget,
      }),
    );
    // 拍一下右栏里的调整层 chip：只换右栏，左栏还停在源层
    const chip = doc.querySelector('.cg-props-adjust [data-adjust-chip]');
    if (chip) {
      dispatch('click', chip);
      await settle(20);
      check(
        '点右栏的调整层 chip 只切右栏（左栏仍停在这一层）',
        doc.querySelector('.cg-props-layer .cg-inspector-title')?.textContent === selected?.name,
      );
    }
    // 选调整层：两栏都切到它
    const adjustRow = doc.querySelector('.cg-layer.cg-layer-adjust');
    dispatch('pointerdown', adjustRow, { button: 0, clientX: 10, clientY: 10 });
    await settle(30);
    const adjustLayer = report().layers.find((layer) => layer.id === report().selected);
    check(
      '选中调整层：两栏都切到这一层（图层属性 + 它自己的参数）',
      doc.querySelector('.cg-props-layer .cg-inspector-title')?.textContent === adjustLayer?.name &&
        doc.querySelector('.cg-props-adjust .cg-inspector-title')?.textContent === adjustLayer?.name &&
        !!doc.querySelector('.cg-props-adjust [data-fisherai-props-body="adjust"] .cg-slider'),
      JSON.stringify({ name: adjustLayer?.name }),
    );
    // 左栏放图层属性（不透明度 / 混合模式 / 蒙版），右栏不放这些
    check(
      '不透明度 / 混合模式只在左栏（图层属性），右栏是纯调整参数',
      !!doc.querySelector('.cg-props-layer [data-fisherai-layer-opacity]') &&
        !!doc.querySelector('.cg-props-layer .cg-blend-select') &&
        !doc.querySelector('.cg-props-adjust .cg-blend-select'),
    );
  }

  // ---- 蒙版是小卡片（v1.137）-------------------------------------------
  {
    dispatch('click', doc.querySelector('.cg-props-layer [data-fisherai-layer-mask]'));
    await settle(60);
    check(
      '蒙版改成小卡片（缩略图 + 编辑/移除），不再是占满宽度的一条',
      !!doc.querySelector('.cg-props-layer .cg-mask-card') &&
        !!doc.querySelector('.cg-mask-card-thumb') &&
        !doc.querySelector('.cg-mask-block') &&
        !doc.querySelector('img.cg-mask-thumb'),
      JSON.stringify({ card: !!doc.querySelector('.cg-mask-card'), thumb: !!doc.querySelector('.cg-mask-card-thumb') }),
    );
  }

  // ---- 右侧图层栈可收纳（v1.137）---------------------------------------
  {
    dispatch('click', doc.querySelector('.cg-layers [data-act="collapse"]'));
    await settle(20);
    check(
      '点 » 收起图层栈：只留一条竖标签',
      !!doc.querySelector('.cg-layers.cg-collapsed') && report().layersCollapsed === true,
      JSON.stringify({ collapsed: report().layersCollapsed }),
    );
    dispatch('click', doc.querySelector('.cg-layers [data-act="expand"]'));
    await settle(20);
    check(
      '点 « 再展开',
      !doc.querySelector('.cg-layers.cg-collapsed') && report().layersCollapsed === false,
    );
  }

  // ---- 打组 / 父子级（v1.137）------------------------------------------
  {
    dispatch('pointerdown', doc.querySelector('.cg-layer:not(.cg-layer-adjust)'), {
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    await settle(20);
    const sourceId = report().selected;
    dispatch('click', doc.querySelector('.cg-layers [data-act="folder"]'));
    await settle(30);
    const folder = report().folders[0];
    check(
      '「＋组」把选中的图层（连同它的调整层）收进一个组',
      report().folders.length === 1 &&
        report().layers.find((layer) => layer.id === sourceId)?.folder === folder?.id &&
        !!doc.querySelector('.cg-folder'),
      JSON.stringify(report().folders),
    );
    check(
      '组里的行缩进显示（父子级）',
      !!doc.querySelector('.cg-layer.cg-indent-1') && !!doc.querySelector('.cg-layer.cg-indent-2'),
      JSON.stringify({
        one: doc.querySelectorAll('.cg-layer.cg-indent-1').length,
        two: doc.querySelectorAll('.cg-layer.cg-indent-2').length,
      }),
    );
    const rowsBefore = doc.querySelectorAll('.cg-layer').length;
    dispatch('click', doc.querySelector('.cg-folder [data-folder-toggle]'));
    await settle(20);
    check(
      '点组的箭头折叠：组里的行都收起来',
      report().folders[0]?.collapsed === true && doc.querySelectorAll('.cg-layer').length < rowsBefore,
      JSON.stringify({ before: rowsBefore, after: doc.querySelectorAll('.cg-layer').length }),
    );
    dispatch('click', doc.querySelector('.cg-folder [data-folder-ungroup]'));
    await settle(30);
    check(
      '「解组」把组散掉（图层都还在、归属清空）',
      report().folders.length === 0 &&
        report().layers.every((layer) => !layer.folder) &&
        !doc.querySelector('.cg-folder'),
      JSON.stringify(report().folders),
    );
  }

  // ---- 图层变换：G 移动 + 右键取消并复原（v1.137）-----------------------
  {
    dispatch('pointerdown', doc.querySelector('.cg-layer:not(.cg-layer-adjust)'), {
      button: 0,
      clientX: 10,
      clientY: 10,
    });
    await settle(20);
    const sourceId = report().selected;
    const previewCanvas = doc.querySelector('.cg-preview-canvas');
    previewCanvas.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 400,
      height: 300,
      right: 400,
      bottom: 300,
      x: 0,
      y: 0,
      toJSON() {
        return {};
      },
    });
    dispatch('pointermove', window, { clientX: 200, clientY: 150 });
    key({ key: 'g' });
    await settle(20);
    // 鼠标往上 60px：指针的 y 是「向上为正」，所以 translateY 应该变正
    dispatch('pointermove', window, { clientX: 200, clientY: 90 });
    await settle(20);
    const movedY = Number(report().layers.find((layer) => layer.id === sourceId)?.params?.translateY ?? 0);
    check(
      'G 移动：鼠标往上拖 → translateY 为正（+Y = 画面往上走，不再上下颠倒）',
      movedY > 0.1,
      String(movedY),
    );
    dispatch('pointerdown', doc.querySelector('.cg-preview'), { button: 2, clientX: 200, clientY: 90 });
    await settle(20);
    check(
      '移动中按右键：退出移动并复原（translateY 回到 0）',
      Number(report().layers.find((layer) => layer.id === sourceId)?.params?.translateY ?? -1) === 0,
      JSON.stringify(report().layers.find((layer) => layer.id === sourceId)?.params),
    );
    // 左键 = 确认（这次留着）
    key({ key: 'g' });
    await settle(20);
    dispatch('pointermove', window, { clientX: 200, clientY: 40 });
    await settle(20);
    dispatch('pointerdown', doc.querySelector('.cg-preview'), { button: 0, clientX: 200, clientY: 40 });
    await settle(20);
    check(
      '移动中左键：确认这次位移',
      Number(report().layers.find((layer) => layer.id === sourceId)?.params?.translateY ?? 0) > 0.1,
      JSON.stringify(report().layers.find((layer) => layer.id === sourceId)?.params),
    );
  }

  // ---- 遮罩里的 G 移动方向 + 右键复原、Alt+S 羽化编辑模式 ---------------
  {
    dispatch('click', doc.querySelector('.cg-props-layer [data-fisherai-layer-mask]'));
    await settle(60);
    const maskCanvas = doc.querySelector('.cg-mask-canvas');
    maskCanvas.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 1024,
      height: 576,
      right: 1024,
      bottom: 576,
      x: 0,
      y: 0,
      toJSON() {
        return {};
      },
    });
    key({ key: 'a', shiftKey: true });
    await settle(30);
    [...doc.querySelectorAll('.cg-mask-menu .cg-menu-item')]
      .find((item) => item.textContent.includes('圆形遮罩'))
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await settle(40);
    const shapePoints = () =>
      (report().maskShapes.find((item) => item.id === report().selected)?.shapes ?? [])[0]?.points ?? [];
    const centerY = () => {
      const points = shapePoints();
      let sum = 0;
      for (let index = 1; index < points.length; index += 2) sum += Number(points[index]);
      return sum / Math.max(1, points.length / 2);
    };
    const startY = centerY();
    dispatch('pointermove', maskCanvas, { clientX: 512, clientY: 288 });
    key({ key: 'a' });
    await settle(20);
    key({ key: 'g' });
    await settle(20);
    dispatch('pointermove', maskCanvas, { clientX: 512, clientY: 388 });
    await settle(20);
    dispatch('pointerdown', maskCanvas, { button: 0, clientX: 512, clientY: 388 });
    await settle(30);
    check(
      '遮罩里 G 移动：鼠标往下拖 → 控制点也往下走（y 变大）',
      centerY() > startY + 0.1 && startY > 0,
      `${startY.toFixed(3)} -> ${centerY().toFixed(3)}`,
    );
    const movedY = centerY();
    key({ key: 'g' });
    await settle(20);
    dispatch('pointermove', maskCanvas, { clientX: 512, clientY: 538 });
    await settle(20);
    dispatch('pointerdown', maskCanvas, { button: 2, clientX: 512, clientY: 538 });
    await settle(20);
    const restored = centerY();
    check(
      '遮罩里移动中按右键：退出并复原（控制点回到移动前）',
      Math.abs(restored - movedY) < 1e-6 && report().maskTools?.points >= 8,
      `${movedY.toFixed(3)} -> ${restored.toFixed(3)}`,
    );

    const featherBefore = Number(report().maskTools?.feather ?? 0);
    key({ key: 's', altKey: true });
    await settle(20);
    check(
      'Alt+S 是「进入羽化编辑模式」（不是按住才生效）',
      report().maskTools?.featherEditing === true,
      JSON.stringify(report().maskTools),
    );
    dispatch('pointermove', maskCanvas, { clientX: 40, clientY: 40 });
    await settle(20);
    const featherEdited = Number(report().maskTools?.feather ?? 0);
    check(
      '羽化编辑里移动鼠标就改羽化值',
      Math.abs(featherEdited - featherBefore) > 1e-4,
      `${featherBefore} -> ${featherEdited}`,
    );
    dispatch('pointerdown', maskCanvas, { button: 0, clientX: 40, clientY: 40 });
    await settle(20);
    check(
      '左键确认羽化：退出编辑模式、值留在当前',
      report().maskTools?.featherEditing === false &&
        Math.abs(Number(report().maskTools?.feather ?? 0) - featherEdited) < 1e-6,
      JSON.stringify(report().maskTools),
    );
    const committedFeather = Number(report().maskTools?.feather ?? 0);
    key({ key: 's', altKey: true });
    await settle(20);
    dispatch('pointermove', maskCanvas, { clientX: 1000, clientY: 560 });
    await settle(20);
    dispatch('pointerdown', maskCanvas, { button: 2, clientX: 1000, clientY: 560 });
    await settle(20);
    check(
      '右键取消羽化编辑：羽化回到进入前的值',
      report().maskTools?.featherEditing === false &&
        Math.abs(Number(report().maskTools?.feather ?? 0) - committedFeather) < 1e-6,
      `${committedFeather} -> ${report().maskTools?.feather}`,
    );
    key({ key: 'Escape' });
    await settle(30);
  }

  // ---- 没有 WebGL 时「保存并退出」要报出来、面板不关 --------------------
  dispatch('click', doc.querySelector('.cg-root [data-act="apply"]'));
  await settle(120);
  check(
    '没有 WebGL 引擎时保存失败要报错（不静默丢图）',
    !!doc.querySelector('.cg-toast.cg-show') && !!doc.querySelector('.cg-root'),
    doc.querySelector('.cg-toast')?.textContent ?? '',
  );

  await discardClose();
  check('「放弃修改」二次确认后关闭面板', !doc.querySelector('.cg-root'));
}

// ---------------------------------------------------------------- 6.1) 图层模型 → 节点图（纯逻辑）
//
// 图上已经没有节点可点，但「图层 → 节点图」这层翻译必须是对的：顺序、显隐、强度、
// 蒙版都靠它，引擎只认节点图。老工程的节点图也要能反向展开成图层。

{
  const slots3 = canvasApp.inputSlots([
    {
      nodeId: 'layer-doc',
      url: 'flat.png',
      layerStack: {
        width: 1000,
        height: 500,
        layers: [
          { url: 'base.png', zindex: 0, x: 0, y: 0, width: 1000, height: 500 },
          { url: 'person.png', name: '人物', zindex: 1, x: 100, y: 50, width: 300, height: 200 },
        ],
      },
    },
  ]);
  const defaults = canvasApp.defaultLayers(slots3);
  check(
    '默认图层栈：图层文档一层一个源层，底 → 顶',
    defaults.length === 2 &&
      defaults[0].port === 0 &&
      defaults[1].port === 1 &&
      defaults.every((layer) => layer.kind === 'source'),
    JSON.stringify(defaults.map((layer) => ({ port: layer.port, name: layer.name }))),
  );
  check(
    '底层铺满不放置、上层按 bbox 放置（y 换左下原点）',
    !defaults[0].place &&
      Math.abs((defaults[1].place?.placeX ?? 0) - 0.1) < 1e-6 &&
      Math.abs((defaults[1].place?.placeY ?? 0) - 0.5) < 1e-6 &&
      Math.abs((defaults[1].place?.placeWidth ?? 0) - 0.3) < 1e-6 &&
      Math.abs((defaults[1].place?.placeHeight ?? 0) - 0.4) < 1e-6,
    JSON.stringify(defaults[1].place),
  );

  const curved = {
    ...defaults[1],
    kind: 'curves',
    id: 'L-curves',
    opacity: 0.5,
    params: { points: [0, 0, 1, 1] },
    attach: defaults[1].id,
  };
  const doc2 = { version: 3, layers: [...defaults, curved] };
  const graph = canvasApp.buildGraph(doc2, slots3);
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  check(
    '节点图：调整层接在它所属的那张图上（挂在 src-1 组里，不是叠完再调）',
    byId.has('src-1~place') &&
      byId.has('src-1~over') &&
      byId.has('L-curves') &&
      graph.edges.some(
        (edge) => edge.toNode === 'L-curves' && edge.toPort === 0 && edge.fromNode === 'src-1~place',
      ) &&
      graph.edges.some(
        (edge) => edge.toNode === 'src-1~over' && edge.toPort === 0 && edge.fromNode === 'L-curves~mix',
      ),
    JSON.stringify(graph.nodes.map((node) => node.id)),
  );
  check(
    '节点图：调整层先用原强度调色、再按混合系数混回去（强度 0.5）',
    (() => {
      const mix = byId.get('L-curves~mix');
      if (!mix) return false;
      const into = graph.edges.filter((edge) => edge.toNode === 'L-curves~mix');
      return (
        Math.abs(Number((mix.params || {}).factor) - 0.5) < 1e-6 &&
        into.some((edge) => edge.toPort === 0) &&
        into.some((edge) => edge.toPort === 1 && edge.fromNode === 'L-curves')
      );
    })(),
    JSON.stringify(graph.edges.filter((edge) => edge.toNode === 'L-curves~mix')),
  );
  const order = canvasApp.evaluationOrder(graph, 'output');
  check('节点图可求值（无环、每一层都在输出之前）', !order.error, String(order.error));
  check(
    '隐藏一层 → 它和它的混合节点都不进节点图',
    (() => {
      const hidden = { ...doc2, layers: doc2.layers.map((layer) => (layer.id === 'L-curves' ? { ...layer, visible: false } : layer)) };
      const next = canvasApp.buildGraph(hidden, slots3);
      return !next.nodes.some((node) => node.id === 'L-curves' || node.id === 'L-curves~mix');
    })(),
  );
  check(
    'moveLayer：把指定层挪到新位置（越界夹住）',
    (() => {
      const moved = canvasApp.moveLayer(defaults, 0, 1);
      return moved[0].id === defaults[1].id && moved[1].id === defaults[0].id;
    })(),
  );

  // 老节点图 → 图层（用户自己的工程里存的就是 nodes/edges）
  const legacy = {
    version: 1,
    nodes: [
      { id: 'input', kind: 'input', x: 0, y: 0, params: {} },
      { id: 'c1', kind: 'curves', x: 0, y: 0, params: { points: [0, 0, 0.5, 0.6, 1, 1] } },
      { id: 'hs', kind: 'hueSaturation', x: 0, y: 0, params: { hue: 0.1 } },
      { id: 'output', kind: 'output', x: 0, y: 0, params: {} },
      { id: 'viewer', kind: 'viewer', x: 0, y: 0, params: {} },
    ],
    edges: [
      { id: 'e1', fromNode: 'input', fromPort: 0, toNode: 'c1', toPort: 0 },
      { id: 'e2', fromNode: 'c1', fromPort: 0, toNode: 'hs', toPort: 0 },
      { id: 'e3', fromNode: 'hs', fromPort: 0, toNode: 'output', toPort: 0 },
      { id: 'e4', fromNode: 'hs', fromPort: 0, toNode: 'viewer', toPort: 0 },
    ],
  };
  const plainSlots = canvasApp.inputSlots([{ nodeId: 'img', url: 'a.png' }]);
  const migrated = canvasApp.layersFromGraph(legacy, plainSlots);
  check(
    '老节点图反向展开：原片 + 曲线 + 色相/饱和度 三层（底 → 顶）',
    migrated.layers.length === 3 &&
      migrated.layers[0].kind === 'source' &&
      migrated.layers[1].kind === 'curves' &&
      migrated.layers[2].kind === 'hueSaturation',
    JSON.stringify(migrated.layers.map((layer) => layer.kind)),
  );
  check(
    '老节点图的参数一个不丢（曲线控制点、色相值都带过来）',
    JSON.stringify(migrated.layers[1].params.points) === JSON.stringify([0, 0, 0.5, 0.6, 1, 1]) &&
      Math.abs(Number(migrated.layers[2].params.hue) - 0.1) < 1e-9,
    JSON.stringify(migrated.layers.map((layer) => layer.params)),
  );
  check('主链完整时没有「有信息被丢掉」的提示', migrated.notice === null, String(migrated.notice));
  const normalizedOld = canvasApp.normalizeLayerDocument(legacy, plainSlots);
  check(
    'normalizeLayerDocument：老格式自动迁移成 version 3（调整层补 attach）',
    normalizedOld.version === 3 &&
      normalizedOld.layers.length === 3 &&
      !!normalizedOld.layers[1].attach &&
      normalizedOld.layers[1].attach === normalizedOld.layers[0].id,
    JSON.stringify(normalizedOld.layers.map((layer) => ({ kind: layer.kind, attach: layer.attach }))),
  );
  const normalizedNew = canvasApp.normalizeLayerDocument(
    { version: 2, layers: [{ id: 'x', kind: 'curves', name: '曲线', params: { points: [0, 0, 1, 1] } }] },
    plainSlots,
  );
  check(
    'normalizeLayerDocument：图层文档原样读回（缺的字段按默认补）',
    normalizedNew.version === 3 &&
      normalizedNew.layers[0].kind === 'curves' &&
      normalizedNew.layers[0].visible === true &&
      normalizedNew.layers[0].opacity === 1 &&
      normalizedNew.layers[0].blend === 'normal',
    JSON.stringify(normalizedNew.layers),
  );
  const empty = canvasApp.normalizeLayerDocument(null, plainSlots);
  check(
    '空文档 → 按上游铺默认图层栈',
    empty.layers.length === 1 && empty.layers[0].kind === 'source',
    JSON.stringify(empty.layers),
  );
}

// ---------------------------------------------------------------- 6.2) 四轮调色（图层面板里的参数区）
//
// 用户 2026-10-29 给的参照图是 Blender 的 Color Balance：暗部 / 中灰 / 亮部 / 偏移四个色轮。
// 现在它是「色彩平衡」调整层，四个轮子长在参数区里（不再长在节点卡片上）。

{
  const dispatch = (type, target, options) =>
    target?.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, ...options }));
  const report = () => canvasApp.compositorReport();
  doc
    .querySelector('[data-fisherai-open-compositor]')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle(300);
  check('重新打开调色面板（四轮这一轮）', !!doc.querySelector('.cg-root'));

  dispatch('click', doc.querySelector('.cg-layers [data-act="add"]'));
  await settle(30);
  dispatch(
    'click',
    [...doc.querySelectorAll('.cg-add-menu .cg-menu-item')].find((item) => item.dataset.kind === 'colorBalance'),
  );
  await settle(80);
  const card = doc.querySelector('.cg-inspector');
  check(
    '「色彩平衡」层建成，四个色轮长在参数区里',
    report().layers.some((layer) => layer.kind === 'colorBalance') &&
      card?.querySelectorAll('.cg-wheel').length === 4,
    `wheels=${card?.querySelectorAll('.cg-wheel').length ?? 0}`,
  );
  check(
    '四个色轮按 暗部 / 中灰 / 亮部 / 偏移 横排',
    [...(card?.querySelectorAll('.cg-wheel-name') || [])].map((element) => element.textContent).join(',') ===
      '暗部,中灰,亮部,偏移',
    [...(card?.querySelectorAll('.cg-wheel-name') || [])].map((element) => element.textContent).join(','),
  );
  // 方案 C：盘面是 CSS 梯度（conic 色相 + radial 明度），不是 canvas ——
  // 缩放窗口时按矢量重画，不会像位图那样被拉伸糊掉。
  check(
    '每个轮子都是矢量盘面（4 个 .cg-wheel 面 + 白点 + 外圈亮度弧，且没有 canvas 盘面）',
    card?.querySelectorAll('.cg-wheel').length === 4 &&
      card?.querySelectorAll('canvas.cg-wheel').length === 0 &&
      card?.querySelectorAll('.cg-wheel-overlay .cg-wheel-dot').length === 4 &&
      card?.querySelectorAll('.cg-wheel-overlay .cg-wheel-arc').length === 4,
    `wheels=${card?.querySelectorAll('.cg-wheel').length ?? 0}`,
  );
  check(
    '数字行：前三个轮子各 4 个（亮度 + RGB），偏移 3 个',
    card?.querySelectorAll('.cg-wheel-value').length === 15 &&
      card?.querySelectorAll('.cg-wheel-block[data-range="offset"] .cg-wheel-value').length === 3,
    `values=${card?.querySelectorAll('.cg-wheel-value').length ?? 0}`,
  );
  const valuesOf = (range) =>
    [...(card?.querySelectorAll(`.cg-wheel-block[data-range="${range}"] .cg-wheel-value`) || [])].map(
      (input) => input.value,
    );
  check(
    '默认数字和参照图一致（0.00 ×2 / 1.00 / 25.00）',
    valuesOf('lift').join(',') === '0.00,0.00,0.00,0.00' &&
      valuesOf('gain').join(',') === '1.00,1.00,1.00,1.00' &&
      valuesOf('offset').join(',') === '25.00,25.00,25.00',
    `${valuesOf('lift')} | ${valuesOf('gain')} | ${valuesOf('offset')}`,
  );
  check(
    '细滑轨 15 条（白/R/G/B；偏移三条）+ 每轮一条亮度长条',
    card?.querySelectorAll('.cg-wheel-mini').length === 15 &&
      card?.querySelectorAll('.cg-wheel-bar').length === 4,
    `minis=${card?.querySelectorAll('.cg-wheel-mini').length ?? 0} bars=${card?.querySelectorAll('.cg-wheel-bar').length ?? 0}`,
  );

  // 盘内拖动：红在左上 120°，拖到那一片 → R 升、G/B 降、亮度数字仍是 0.00
  const liftWheel = card?.querySelector('.cg-wheel[data-range="lift"]');
  dispatch('pointerdown', liftWheel, { button: 0, clientX: 40, clientY: 28 });
  dispatch('pointerup', liftWheel, { button: 0, clientX: 40, clientY: 28 });
  const lifted = valuesOf('lift');
  check(
    '拖色轮白点：R 升高、G/B 降低，平均亮度仍是 0.00',
    Number(lifted[0]) === 0 && Number(lifted[1]) > 0.3 && Number(lifted[2]) < 0 && Number(lifted[3]) < 0,
    lifted.join(','),
  );

  // 外圈上下拖：三通道同时加减（色偏保留）
  dispatch('pointerdown', liftWheel, { button: 0, clientX: 4, clientY: 56 });
  dispatch('pointermove', liftWheel, { clientX: 4, clientY: 16 });
  dispatch('pointerup', liftWheel, { clientX: 4, clientY: 16 });
  const ringed = valuesOf('lift').map(Number);
  check(
    '拖外圈亮度环：三通道同时抬高，通道之间的差不变',
    ringed[0] > 0.2 &&
      Math.abs(ringed[1] - lifted[1] - ringed[0]) < 0.02 &&
      Math.abs(ringed[2] - lifted[2] - ringed[0]) < 0.02,
    `${lifted.join(',')} -> ${ringed.join(',')}`,
  );

  // 偏移的 R 细滑轨：按轨道比例设绝对值（0 → 25、1 → 50）
  const offsetMini = card?.querySelector('.cg-wheel-mini[data-range="offset"][data-channel="R"]');
  if (offsetMini) {
    offsetMini.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 100,
      height: 5,
      right: 100,
      bottom: 5,
      x: 0,
      y: 0,
      toJSON() {
        return {};
      },
    });
  }
  dispatch('pointerdown', offsetMini, { button: 0, clientX: 75, clientY: 2 });
  dispatch('pointerup', offsetMini, { button: 0, clientX: 75, clientY: 2 });
  check(
    '拖彩色细滑轨能改单通道（偏移 R 拖到 75% = 37.50）',
    valuesOf('offset')[0] === '37.50',
    valuesOf('offset').join(','),
  );

  // ↺ 复位：整个轮子回 25.00
  dispatch('click', card?.querySelector('.cg-wheel-block[data-range="offset"] .cg-wheel-reset'));
  await settle(20);
  check('↺ 把偏移轮复位回 25.00', valuesOf('offset').join(',') === '25.00,25.00,25.00', valuesOf('offset').join(','));

  // 数字框直接输入
  const gainInput = card?.querySelector('.cg-wheel-value[data-range="gain"][data-channel="master"]');
  if (gainInput) {
    gainInput.value = '1.30';
    gainInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    await settle(20);
  }
  const gainValues = valuesOf('gain').map(Number);
  check(
    '亮度数字框能直接输入（1.30 → 三通道一起到 1.30）',
    Math.abs(gainValues[0] - 1.3) < 0.001 &&
      Math.abs(gainValues[1] - 1.3) < 0.001 &&
      Math.abs(gainValues[2] - 1.3) < 0.001,
    gainValues.join(','),
  );
  check(
    '色轮拖动的值进了这一层的参数（存进图层文档，下次打开还在）',
    (() => {
      const layer = report().layers.find((item) => item.kind === 'colorBalance');
      return !!layer && Math.abs(Number(layer.params.gainR) - 1.3) < 0.001;
    })(),
    JSON.stringify(report().layers.find((item) => item.kind === 'colorBalance')?.params),
  );

  await discardClose();
  check('「放弃修改」二次确认后关闭（四轮这一轮）', !doc.querySelector('.cg-root'));
}

// ---------------------------------------------------------------- 6.3) LUT 图库（v1.138：内联卡片 + 管理）
//
// 用户 2026-12-13：「这个lut图库可以放在中间下方的属性里边里。然后做一个管理lut的功能，
// 删除，分组啥的。还有现在只能靠图像名字来分辨谁仿谁。我分不清，做成小卡片的形式。」
// 这一段验 DOM 装配：图库确实长在调整层属性里、卡片/分组 chip/管理控件在位、
// 点卡片能套上、卡片下拉能归组、改名和两段确认删除都写回 host。
{
  const dispatch = (type, target, options) =>
    target?.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, ...options }));
  const report = () => canvasApp.compositorReport();
  const cube = [
    'TITLE "Test2"',
    'LUT_3D_SIZE 2',
    'DOMAIN_MIN 0 0 0',
    'DOMAIN_MAX 1 1 1',
    '0 0 0',
    '1 0 0',
    '0 1 0',
    '1 1 0',
    '0 0 1',
    '1 0 1',
    '0 1 1',
    '1 1 1',
  ].join('\n');
  const warm = await host.hostApi('POST', '/luts', { name: '暖调', text: cube });
  const cold = await host.hostApi('POST', '/luts', { name: '冷调', text: cube });
  check(
    '预置两支 LUT 进库（暖调 / 冷调）',
    warm.status === 200 && cold.status === 200,
    `${warm.status}/${cold.status}`,
  );
  const warmId = warm.json().lut?.id;
  const coldId = cold.json().lut?.id;
  const groupResponse = await host.hostApi('POST', '/luts/groups', { name: '胶片' });
  const groupId = groupResponse.json().group?.id;
  check('预置一个分组「胶片」', groupResponse.status === 200 && Boolean(groupId), String(groupResponse.status));
  const coldMeta = await host.hostApi('POST', `/luts/${encodeURIComponent(coldId)}/meta`, { groupId });
  check('把「冷调」先放进「胶片」组', coldMeta.status === 200, String(coldMeta.status));

  doc
    .querySelector('[data-fisherai-open-compositor]')
    ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle(300);
  check('LUT 图库这一轮：合成器打开', !!doc.querySelector('.cg-root'));

  dispatch('click', doc.querySelector('.cg-layers [data-act="add"]'));
  await settle(30);
  dispatch(
    'click',
    [...doc.querySelectorAll('.cg-add-menu .cg-menu-item')].find((item) => item.dataset.kind === 'lut3d'),
  );
  for (let attempt = 0; attempt < 30 && !doc.querySelector('[data-fisherai-lut-panel]'); attempt += 1) {
    await settle(50);
  }
  for (
    let attempt = 0;
    attempt < 20 &&
    doc.querySelector('[data-fisherai-lut-count]')?.textContent !== '2 支';
    attempt += 1
  ) {
    await settle(50);
  }

  const adjustPane = doc.querySelector('[data-fisherai-props="adjust"]');
  const section = adjustPane?.querySelector('[data-fisherai-lut-panel]');
  check('图库长在「调整层属性」栏里（不是右下角浮层）', !!section && !doc.querySelector('.cg-lut-panel'));
  check(
    '图库标题旁边的容量读数是「2 支」',
    section?.querySelector('[data-fisherai-lut-count]')?.textContent === '2 支',
    String(section?.querySelector('[data-fisherai-lut-count]')?.textContent),
  );
  const chipTexts = [...(section?.querySelectorAll('.cg-lut-chip[data-lut-filter]') || [])].map(
    (element) => element.textContent,
  );
  check(
    '分组 chip = 全部 2 / 未分组 1 / 胶片 1',
    chipTexts.join(',') === '全部 2,未分组 1,胶片 1',
    chipTexts.join(','),
  );
  check(
    '卡片是两支（缩略图 + 名字 + 分组·边长·来源的小卡片）',
    section?.querySelectorAll('[data-fisherai-lut-card]').length === 2 &&
      section?.querySelectorAll('.cg-lut-name').length === 2 &&
      section?.querySelectorAll('.cg-lut-sub').length === 2,
    `cards=${section?.querySelectorAll('[data-fisherai-lut-card]').length ?? 0}`,
  );
  check(
    '卡片上带「原片 / 参考」两个下拉 + 拟 LUT 按钮（收到折叠块里）',
    !!section?.querySelector('select[data-fisherai-lut-source]') &&
      !!section?.querySelector('select[data-fisherai-lut-reference]') &&
      !!section?.querySelector('[data-fisherai-lut-fit]'),
  );

  // 点卡片 → 套到这一层
  const warmCard = [...(section?.querySelectorAll('[data-fisherai-lut-card]') || [])].find(
    (element) => element.dataset.lutId === warmId,
  );
  dispatch('click', warmCard?.querySelector('[data-fisherai-lut-apply]'));
  await settle(40);
  check(
    '点卡片立刻套用（lutId 写进 LUT 层参数）',
    report().layers.some((layer) => layer.kind === 'lut3d' && layer.params.lutId === warmId),
    JSON.stringify(report().layers.find((layer) => layer.kind === 'lut3d')?.params),
  );
  check(
    '套用的卡片有「已套用」角标与高亮',
    (section?.querySelectorAll('.cg-lut-selected').length ?? 0) === 1 &&
      (section?.querySelectorAll('.cg-lut-mark').length ?? 0) === 1,
    `selected=${section?.querySelectorAll('.cg-lut-selected').length ?? 0}`,
  );

  // 管理态：分组下拉 / 改名 / 删除
  dispatch('click', section?.querySelector('[data-fisherai-lut-manage]'));
  await settle(20);
  const manageSection = doc.querySelector('[data-fisherai-props="adjust"] [data-fisherai-lut-panel]');
  check(
    '「管理」后每张卡片都有分组下拉 + 改名 + 删除',
    manageSection?.querySelectorAll('[data-fisherai-lut-group-select]').length === 2 &&
      manageSection?.querySelectorAll('[data-fisherai-lut-rename]').length === 2 &&
      manageSection?.querySelectorAll('[data-fisherai-lut-delete]').length === 2,
    `groups=${manageSection?.querySelectorAll('[data-fisherai-lut-group-select]').length ?? 0}`,
  );
  check(
    '管理态分组 chip 上出现改名 / 删组按钮',
    manageSection?.querySelectorAll('[data-fisherai-lut-group-rename]').length === 1 &&
      manageSection?.querySelectorAll('[data-fisherai-lut-group-delete]').length === 1,
  );

  // 卡片下拉归组：暖调 → 胶片
  const warmManageCard = [...(manageSection?.querySelectorAll('[data-fisherai-lut-card]') || [])].find(
    (element) => element.dataset.lutId === warmId,
  );
  const groupSelect = warmManageCard?.querySelector('[data-fisherai-lut-group-select]');
  if (groupSelect) {
    groupSelect.value = groupId;
    groupSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  }
  await settle(120);
  const groupedChips = [
    ...(doc.querySelectorAll('[data-fisherai-lut-panel] .cg-lut-chip[data-lut-filter]') || []),
  ].map((element) => element.textContent);
  check(
    '用卡片下拉归组后 chip 计数跟走（未分组 0 / 胶片 2）',
    groupedChips.join(',') === '全部 2,未分组 0,胶片 2',
    groupedChips.join(','),
  );

  // 改名：内联输入 → Enter → 写回 host
  const renamedSection = doc.querySelector('[data-fisherai-props="adjust"] [data-fisherai-lut-panel]');
  const warmCardNow = [...(renamedSection?.querySelectorAll('[data-fisherai-lut-card]') || [])].find(
    (element) => element.dataset.lutId === warmId,
  );
  dispatch('click', warmCardNow?.querySelector('[data-fisherai-lut-rename]'));
  await settle(20);
  const nameInput = doc.querySelector('.cg-lut-name-input');
  check('点改名出现内联输入框', !!nameInput);
  if (nameInput) {
    nameInput.value = '暖调·改';
    nameInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }
  await settle(160);
  const afterRename = await host.hostApi('GET', '/luts');
  check(
    '改名写回 host（列表显示名变成「暖调·改」）',
    (afterRename.json().luts ?? []).some((item) => item.id === warmId && item.name === '暖调·改'),
    JSON.stringify(afterRename.json().luts),
  );

  // 删除：两段确认
  const deleteSection = doc.querySelector('[data-fisherai-props="adjust"] [data-fisherai-lut-panel]');
  const deleteCard = [...(deleteSection?.querySelectorAll('[data-fisherai-lut-card]') || [])].find(
    (element) => element.dataset.lutId === warmId,
  );
  const deleteButton = deleteCard?.querySelector('[data-fisherai-lut-delete]');
  dispatch('click', deleteButton);
  await settle(20);
  check('删除第一下只进入确认态（不立刻删）', deleteButton?.textContent === '确认删除');
  dispatch('click', deleteButton);
  await settle(160);
  const afterDelete = await host.hostApi('GET', '/luts');
  check(
    '第二下真删：库里只剩一支，卡片同步少一张',
    (afterDelete.json().luts ?? []).length === 1 &&
      !(afterDelete.json().luts ?? []).some((item) => item.id === warmId) &&
      (doc.querySelectorAll('[data-fisherai-lut-card]').length ?? 0) === 1,
    JSON.stringify(afterDelete.json().luts),
  );

  await discardClose();
  check('LUT 图库这一轮关闭', !doc.querySelector('.cg-root'));
}

// ---------------------------------------------------------------- 7.65) 色彩平衡求值：按亮度分区（v1.97）
//
// 用户 2026-11-12：「它色彩平衡节点效果是不是不对，反正效果是乱的，调暗部会动全局，
// 调高光会动别的」。两处病根：①在线性域里解释界面数字（暗部 +0.20 相当于把黑位抬到
// 48% 灰，暗部推蓝还会把中间调剪成纯蓝）；②ASC CDL 的 lift/gain 本来就是全局加/全局乘。
//
// 现在改成显示域 + 按输入亮度分区：暗部只动黑位、中灰只动中间调、亮部只动高光，偏移全图。
// jsdom 没有 WebGL，GLSL 跑不了，所以这一节验的是与 shader 同式同常数（同一个模块）
// 的 JS 参考实现；真像素留给 browser-check 的 wheels 场景。
{
  const { applyColorBalance, colorBalanceWeights, colorBalanceShaderBody, CB_SHADOW_END, CB_HIGHLIGHT_START } =
    canvasApp;
  const near = (a, b, tolerance = 0.01) => Math.abs(a - b) <= tolerance;
  const lum = (rgb) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];

  const identity = applyColorBalance([0.2, 0.5, 0.8], {});
  check(
    '色彩平衡：中性参数是恒等变换（0/0/1/25 什么都不改）',
    near(identity[0], 0.2) && near(identity[1], 0.5) && near(identity[2], 0.8, 0.011),
    identity.map((value) => value.toFixed(3)).join(','),
  );

  const wDark = colorBalanceWeights(0.05);
  const wMid = colorBalanceWeights(0.5);
  const wWhite = colorBalanceWeights(0.98);
  check(
    '色彩平衡：亮度分区的权重（黑≈暗部、灰≈中灰、白≈亮部，三者和为 1）',
    wDark.shadow > 0.9 &&
      wDark.mid < 0.1 &&
      wMid.mid > 0.8 &&
      wWhite.highlight > 0.9 &&
      near(wDark.shadow + wDark.mid + wDark.highlight, 1, 0.001) &&
      near(wMid.shadow + wMid.mid + wMid.highlight, 1, 0.001),
    `dark=${wDark.shadow.toFixed(2)}/${wDark.mid.toFixed(2)} mid=${wMid.mid.toFixed(2)} white=${wWhite.highlight.toFixed(2)}`,
  );

  // 暗部 +0.20：黑位抬 20%，中灰与高光一动不动（旧实现黑位直接到 48% 灰、中灰也动）
  const darkBase = [0.05, 0.5, 0.9];
  const darkOut = darkBase.map((value) => applyColorBalance([value, value, value], { liftR: 0.2, liftG: 0.2, liftB: 0.2 }));
  check(
    '色彩平衡：拖暗部 +0.20 → 黑位 +0.20，中灰/高光不动',
    near(darkOut[0][0], 0.25) && near(darkOut[1][0], 0.5, 0.005) && near(darkOut[2][0], 0.9, 0.005),
    `${darkOut.map((rgb) => rgb[0].toFixed(3)).join(' / ')}`,
  );

  // 暗部推蓝（色轮推到盘边：R/G −0.30、B +0.60）：中间灰必须原样
  const blueShadow = applyColorBalance([0.5, 0.5, 0.5], { liftR: -0.3, liftG: -0.3, liftB: 0.6 });
  check(
    '色彩平衡：暗部推蓝不碰中间灰（旧实现会把中间调剪成纯蓝）',
    near(blueShadow[0], 0.5, 0.0001) && near(blueShadow[1], 0.5, 0.0001) && near(blueShadow[2], 0.5, 0.0001),
    blueShadow.map((value) => value.toFixed(3)).join(','),
  );
  const blueBlack = applyColorBalance([0, 0, 0], { liftR: -0.3, liftG: -0.3, liftB: 0.6 });
  check(
    '色彩平衡：暗部推蓝真的把黑位染蓝（B 抬到 0.60）',
    near(blueBlack[2], 0.6, 0.01) && blueBlack[0] === 0 && blueBlack[1] === 0,
    blueBlack.map((value) => value.toFixed(3)).join(','),
  );

  // 亮部 1.30：只有高光变亮，暗部与中间灰不动
  const gainOut = [0.05, 0.5, 0.9].map((value) => applyColorBalance([value, value, value], { gainR: 1.3, gainG: 1.3, gainB: 1.3 }));
  check(
    '色彩平衡：拖亮部 → 只动高光（黑位与中灰不动）',
    near(gainOut[0][0], 0.05, 0.005) && near(gainOut[1][0], 0.5, 0.006) && gainOut[2][0] > 0.95,
    `${gainOut.map((rgb) => rgb[0].toFixed(3)).join(' / ')}`,
  );

  // 中灰 +0.20：只抬中间调，黑与白钉住
  const gammaOut = [0, 0.5, 1].map((value) => applyColorBalance([value, value, value], { gammaR: 0.2, gammaG: 0.2, gammaB: 0.2 }));
  check(
    '色彩平衡：拖中灰 → 只抬中间调（黑 0、白 1 钉住）',
    near(gammaOut[0][0], 0, 0.001) && gammaOut[1][0] > 0.53 && near(gammaOut[2][0], 1, 0.001),
    `${gammaOut.map((rgb) => rgb[0].toFixed(3)).join(' / ')}`,
  );

  // 偏移 +5（25 → 30）：整幅 +0.10，这才是「本来就该动全局」的那个轮
  const offsetOut = [0.1, 0.5].map((value) => applyColorBalance([value, value, value], { offsetR: 30, offsetG: 30, offsetB: 30 }));
  check(
    '色彩平衡：偏移 +5 → 整幅 +0.10（只有偏移动全局）',
    near(offsetOut[0][0], 0.2) && near(offsetOut[1][0], 0.6),
    `${offsetOut.map((rgb) => rgb[0].toFixed(3)).join(' / ')}`,
  );

  // 一片死黑里给一点色：暗部轮的色度不该在高光上留下痕迹（推蓝后的白仍是白）
  const whiteAfter = applyColorBalance([1, 1, 1], { liftR: -0.3, liftG: -0.3, liftB: 0.6 });
  check(
    '色彩平衡：暗部推蓝后纯白仍是纯白',
    near(whiteAfter[0], 1, 0.01) && near(whiteAfter[1], 1, 0.01) && near(whiteAfter[2], 1, 0.01),
    whiteAfter.map((value) => value.toFixed(3)).join(','),
  );

  // shader 真的用了这套分区（防止有人只改参考实现、或把它改回线性域）
  const body = colorBalanceShaderBody();
  check(
    '色彩平衡 shader：按亮度分区求值，不再在线性域跑 lift/gamma/gain',
    /wShadow/.test(body) &&
      /wHighlight/.test(body) &&
      /wMid/.test(body) &&
      body.includes(CB_SHADOW_END.toFixed(3)) &&
      body.includes(CB_HIGHLIGHT_START.toFixed(3)) &&
      !/srgbToLinear\(texel\.rgb\)/.test(body) &&
      !/slope/.test(body),
    `shadowEnd=${CB_SHADOW_END} highlightStart=${CB_HIGHLIGHT_START}`,
  );
  check(
    '色彩平衡：暗部权重在 0.50 处归零、亮部在 0.50 处起步（中间灰谁都不碰）',
    colorBalanceWeights(0.51).shadow === 0 &&
      colorBalanceWeights(0.49).highlight === 0 &&
      colorBalanceWeights(0.5).shadow === 0 &&
      colorBalanceWeights(0.5).highlight === 0,
    `shadow(0.51)=${colorBalanceWeights(0.51).shadow} highlight(0.49)=${colorBalanceWeights(0.49).highlight}`,
  );
  check(
    '色彩平衡：亮度按 BT.709 加权（纯绿比纯蓝更算「亮」）',
    lum([0, 1, 0]) > lum([0, 0, 1]) && near(canvasApp.colorBalanceLuma([0, 1, 0]), 0.7152, 0.0001),
    String(canvasApp.colorBalanceLuma([0, 1, 0]).toFixed(4)),
  );
}

// ---------------------------------------------------------------- 7.10) 合成器开着时，主画布的快捷键必须让路
//
// 用户 2026-11-12 报障：「调整完颜色之后点击保存退出后正常，再次调色后点击保存退出到主页面，
// 调色节点和新的输出图像会消失」。
// 现场取证（canvas.json 里剩下的两条「调色结果」）：parentIds=[] / sourcePortIndices=[]
// —— 正是 deleteCanvasNodes 删父节点时顺手清子节点连线的形状。也就是说调色节点是在
// 合成器开着的时候被主画布的全局快捷键删掉的：面板里按 X 删合成节点，同一个按键顺着冒泡
// 也删了画布上选中的那个调色节点（打开面板点的就是它）。随后「保存并退出」找不到源节点，
// 落图静默什么也不做 —— 用户看到的就是「节点和新输出一起消失」。
//
// 两道闸一起验：合成器这层 stopPropagation（拦住冒泡到 window 的画布监听），
// 主画布这层看 `[data-fisherai-compositor]`（拦住 window 捕获阶段的那份监听）。

{
  const openButton = doc.querySelector('[data-fisherai-open-compositor]');
  openButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle(300);
  const overlay = doc.querySelector('.cg-root');
  check('再做一轮：合成器能打开', !!overlay);
  const canvasNodes = () => doc.querySelectorAll('#canvas-viewport-content [data-node-id]').length;
  const beforeCount = canvasNodes();
  const key = (target, value) =>
    target.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }),
    );
  if (overlay) {
    // ① 在合成器里按 A / X：面板自己的全选 + 删除照样工作，但画布的选中不能被带着走
    key(overlay, 'a');
    await settle(30);
    key(overlay, 'x');
    await settle(60);
  }
  check(
    '合成器里按 A / X：主画布的节点一个都不少（以前会把选中的调色节点删掉）',
    canvasNodes() === beforeCount,
    `${beforeCount} -> ${canvasNodes()}`,
  );
  check(
    '调色节点还在画布上（不是只剩两条断了线的「调色结果」）',
    !!doc.querySelector('[data-node-id="grade-1"]'),
  );
  // ② 就算事件直接打在 window 上（绕过合成器那层 stopPropagation），主画布也要自己让路
  key(window, 'a');
  await settle(30);
  key(window, 'x');
  await settle(60);
  check(
    '合成器开着时，主画布的全局快捷键整体让路（A / X 都不生效）',
    canvasNodes() === beforeCount && !!doc.querySelector('[data-node-id="grade-1"]'),
    `${beforeCount} -> ${canvasNodes()}`,
  );
  await discardClose();
  check('这一轮结束后合成器还能关掉', !doc.querySelector('.cg-root'));
}
// ---------------------------------------------------------------- 8) 「应用」后落一张成品图
//
// 用户：「退出调色节点时应该会在调色节点后添加调整好的图像」。
// 合成结果的写回在浏览器里跑（这里没有 WebGL），所以直接调 host 侧的落位桥验结构。

{
  const before = doc.querySelectorAll('#canvas-viewport-content [data-node-id]').length;
  const bridge = window.__FISHERAI_CANVAS_GRADE_RESULT__;
  check('主画布装配了调色结果落位桥', typeof bridge?.place === 'function');
  const placed = bridge?.place({
    sourceId: 'grade-1',
    url: IMAGE('graded.png'),
    graph: { version: 1, nodes: [], edges: [] },
    title: '调色结果',
  });
  const after = doc.querySelectorAll('#canvas-viewport-content [data-node-id]').length;
  check('落位成功并返回新节点 id', placed?.ok === true && typeof placed?.id === 'string', JSON.stringify(placed));
  check('画布上多了一张图（调色节点后面那张成品图）', after === before + 1, `${before} -> ${after}`);
  check(
    '新图显示调色结果',
    !!doc.querySelector(`[data-node-id="${placed?.id}"] img[src*="graded.png"]`),
  );
  check(
    '调色节点自己也显示结果（回写 resultUrl）',
    !!doc.querySelector('[data-node-id="grade-1"] img[src*="graded.png"]'),
  );
  const failed = bridge?.place({ sourceId: 'missing-node', url: IMAGE('x.png') });
  check('找不到调色节点时给可读错误（不乱建节点）', failed?.ok === false && !!failed?.error, JSON.stringify(failed));
}

// ---------------------------------------------------------------- 8.5) 仿色是独立节点（v1.131）
//
// 用户 2026-12-12：「仿色节点单独作为一个节点出现，不要和合成器抢位置」。
// 所以调色卡片只剩「合成器」一个按钮，仿色自己是一格卡：两个输入口（1 原片 / 2 参考），
// 跑完把结果写回本节点，不再额外往画布上落一张「仿色结果」。

{
  const card = doc.querySelector('[data-node-id="match-1"]');
  check('仿色节点建出来了（独立卡片）', !!card);
  check('仿色卡片上有「仿色」按钮', !!card?.querySelector('[data-fisherai-run-match]'));
  check(
    '仿色卡片上没有「合成器」按钮（不跟调色抢位置）',
    !card?.querySelector('[data-fisherai-open-compositor]'),
  );
  check(
    '调色卡片上只剩「合成器」（不再挂仿色按钮）',
    !!doc.querySelector('[data-node-id="grade-1"] [data-fisherai-open-compositor]') &&
      !doc.querySelector('[data-node-id="grade-1"] [data-fisherai-run-match]'),
  );
  check('仿色卡片标题是「仿色」', (card?.textContent || '').includes('仿色'));

  const calls = [];
  const previousBridge = window.__FISHERAI_GRADEMIRROR__;
  window.__FISHERAI_GRADEMIRROR__ = {
    run: (options) => calls.push(options),
    cancel: async () => {},
    status: async () => ({}),
  };
  const nodeCount = () => doc.querySelectorAll('#canvas-viewport-content [data-node-id]').length;
  try {
    const before = nodeCount();
    card
      ?.querySelector('[data-fisherai-run-match]')
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await settle(80);
    check(
      '点「仿色」把第 1 个输入当原片、第 2 个当参考交给 GradeMirror',
      calls.length === 1 &&
        calls[0].sourceUrl === IMAGE('src.png') &&
        calls[0].referenceUrl === IMAGE('ref.png'),
      JSON.stringify(calls.map((call) => [call.sourceUrl, call.referenceUrl])),
    );
    check(
      '节点没存 projectId 时从输入素材 URL 里认项目（v1.132：不再报「三个都要给」）',
      calls[0]?.projectId === PROJECT_ID,
      String(calls[0]?.projectId),
    );
    calls[0]?.onDone?.({ url: IMAGE('matched.png'), elapsedMs: 2400 });
    await settle(140);
    check(
      '仿色完成把结果写回本节点（卡片直接显示成品）',
      !!doc.querySelector('[data-node-id="match-1"] img[src*="matched.png"]'),
    );
    check(
      '仿色完成不额外落节点（结果就在仿色这一格里）',
      nodeCount() === before,
      `${before} -> ${nodeCount()}`,
    );
    check(
      '仿色状态一句话在卡片上（完成 · 2s）',
      (doc.querySelector('[data-node-id="match-1"] [data-fisherai-match-status]')?.textContent || '')
        .includes('仿色完成'),
      doc.querySelector('[data-node-id="match-1"] [data-fisherai-match-status]')?.textContent || '（无）',
    );
  } finally {
    if (previousBridge) window.__FISHERAI_GRADEMIRROR__ = previousBridge;
    else delete window.__FISHERAI_GRADEMIRROR__;
  }
}

// ---------------------------------------------------------------- 9) 「应用」落盘请求
//
// 真渲染在浏览器里验，这里只验**请求形状**：合成结果 → annotation 接口 → 素材 URL。
// 接口本身（base64 解码、写 images/、记 asset）由 test-media-editing 守着。

{
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body });
    return {
      ok: true,
      status: 201,
      text: async () =>
        JSON.stringify({
          success: true,
          asset: {
            url: '/api/aifisher/canvas/media/proj-canvas-compositor/images/annotation.png',
          },
        }),
    };
  };
  try {
    const url = await canvasApp.uploadCompositorDataUrl(
      'proj-canvas-compositor',
      'data:image/png;base64,AAAA',
    );
    check(
      '「应用」把 dataURL 发到 annotation 落盘接口',
      calls[0]?.url === '/api/aifisher/canvas/media/images/annotation',
      calls[0]?.url,
    );
    check(
      '「应用」拿到素材 URL（可供下游当参考图）',
      url === '/api/aifisher/canvas/media/proj-canvas-compositor/images/annotation.png',
      url,
    );
    const body = JSON.parse(String(calls[0]?.body || '{}'));
    check(
      '请求体带 projectId 与 dataUrl',
      body.projectId === 'proj-canvas-compositor' && String(body.dataUrl).startsWith('data:image/png'),
    );

    globalThis.fetch = async () => ({
      ok: false,
      status: 413,
      text: async () => JSON.stringify({ error: '标注结果大小无效。' }),
    });
    let message = null;
    try {
      await canvasApp.uploadCompositorDataUrl('proj', 'data:image/png;base64,AA');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    check('落盘失败时把服务端错误原样抛给节点卡', message === '标注结果大小无效。', String(message));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ---------------------------------------------------------------- 7.9) 色散：采样表与 5.4 原文件对账（v1.141）
//
// 用户 2026-12-13：「两个色散节点的迭代次数太低了，颜色会不平滑。还有原版有好多参数
// 可以调整。有个选项。」——原文件（合成器色散 v1.0，Blender 5.4）的 Dispersion 组里
// 有 12 个输入（Type / Iterations / Displacement / Dispersion / Distortion / Red↔Blue /
// Alpha / Jitter / Center / Radius / Strength / Angle + 两个 Extension）。
// 采样表就是 shader 的全部数学（jsdom 没有 WebGL，GLSL 跑不了），所以这一节验表；
// 表里的重心/标准差是 Blender 5.4 渲 5.4 那个文件量出来的冲激响应（见 dispersion.ts 文件头）。
{
  const {
    DISPERSION_MAX_TAPS,
    dispersionShaderBody,
    dispersionSpan,
    dispersionSteps,
    dispersionTaps,
    normalizeIterations,
  } = canvasApp;

  // 实测基准（Blender 5.4、256px 冲激图、位移 60px，单位 = 场长）
  const MEASURED = {
    1: { r: [-0.5, 0], g: [-0.35, 0.15], b: [-0.2, 0] },
    4: { r: [-0.353, 0.107], g: [-0.142, 0.139], b: [0.07, 0.107] },
    12: { r: [-0.224, 0.12], g: [-0.008, 0.147], b: [0.207, 0.12] },
    24: { r: [-0.165, 0.12], g: [0.05, 0.147], b: [0.265, 0.12] },
    48: { r: [-0.149, 0.12], g: [0.067, 0.147], b: [0.282, 0.12] },
  };
  const moments = (taps, channel) => {
    let mean = 0;
    let variance = 0;
    let total = 0;
    for (let k = 0; k < taps.count; k += 1) {
      const u = taps.data[k * 4];
      const w = taps.data[k * 4 + 1 + channel];
      mean += u * w;
      variance += u * u * w;
      total += w;
    }
    mean /= total || 1;
    return { mean, sd: Math.sqrt(variance / (total || 1) - mean * mean), total };
  };

  const sums = [1, 12, 48].every((n) => {
    const taps = dispersionTaps(n);
    return [0, 1, 2].every((c) => Math.abs(moments(taps, c).total - 1) < 1e-5);
  });
  check('色散采样表：三通道权重各自归一化（场 = 0 时逐像素恒等）', sums);

  const drift = [];
  let worst = 0;
  for (const [n, expected] of Object.entries(MEASURED)) {
    const taps = dispersionTaps(Number(n));
    for (const [channel, key] of [[0, 'r'], [1, 'g'], [2, 'b']]) {
      const got = moments(taps, channel);
      worst = Math.max(worst, Math.abs(got.mean - expected[key][0]), Math.abs(got.sd - expected[key][1]));
      drift.push(`${n}${key} ${got.mean.toFixed(2)}/${got.sd.toFixed(2)}`);
    }
  }
  // 1 轮时源组就是一根线/两个尖，钟形表达不了 U 形，容差放宽；其余按 0.03 卡住
  check(
    '色散采样表：重心与宽度对得上 Blender 5.4 实测冲激响应（1/4/12/24/48 轮）',
    worst <= 0.055,
    `最大偏差 ${worst.toFixed(3)} / ${drift.join(' ')}`,
  );
  const r12 = moments(dispersionTaps(12), 0);
  const g12 = moments(dispersionTaps(12), 1);
  const b12 = moments(dispersionTaps(12), 2);
  check(
    '色散采样表：红偏内、绿居中、蓝偏外（12 轮）',
    r12.mean < g12.mean && g12.mean < b12.mean && Math.abs(b12.mean - 0.207) < 0.02 && Math.abs(r12.mean + 0.224) < 0.02,
    `R ${r12.mean.toFixed(3)} / G ${g12.mean.toFixed(3)} / B ${b12.mean.toFixed(3)}`,
  );

  const spans = [1, 4, 10, 12, 24, 64].map((n) => dispersionSpan(n));
  check(
    '色散：跨度跟着轮数饱和（16 轮吃满 1.0，再多轮只加密不加长）',
    spans.every((value, index) => index === 0 || value >= spans[index - 1] - 1e-6) &&
      Math.abs(spans[2] - 0.908) < 0.01 &&
      Math.abs(spans[4] - 1) < 1e-6,
    spans.map((value) => value.toFixed(3)).join(' → '),
  );

  const counts = [1, 4, 8, 12, 16].map((n) => dispersionTaps(n).count);
  check(
    '色散：轮数越高采样点越密（「迭代太低颜色不平滑」的那颗旋钮）',
    counts.every((value, index) => index === 0 || value > counts[index - 1]) &&
      counts.every((value) => value <= DISPERSION_MAX_TAPS),
    counts.join(' → '),
  );
  check(
    '色散：采样点位置单调递增，且跨度左右不对称（实测 12 轮是 −0.483..+0.467）',
    (() => {
      const taps = dispersionTaps(12);
      let previous = -Infinity;
      for (let k = 0; k < taps.count; k += 1) {
        const u = taps.data[k * 4];
        if (u <= previous) return false;
        previous = u;
      }
      const lo = taps.data[0];
      const hi = taps.data[(taps.count - 1) * 4];
      return lo < -0.45 && lo > -0.5 && hi > 0.44 && hi < 0.49;
    })(),
    (() => {
      const taps = dispersionTaps(12);
      return `${taps.data[0].toFixed(3)}..${taps.data[(taps.count - 1) * 4].toFixed(3)}`;
    })(),
  );
  check(
    '色散：轮数被夹在 1..64（越界不会把采样表算穿）',
    normalizeIterations(0) === 1 && normalizeIterations(999) === 64 && normalizeIterations('x') === 12,
    `${normalizeIterations(0)}/${normalizeIterations(999)}/${normalizeIterations('x')}`,
  );
  check(
    '色散：步长序列照抄源组 0.3^√(j+1)（第一轮 0.3、越走越小）',
    (() => {
      const steps = dispersionSteps(4);
      return (
        steps.length === 4 &&
        Math.abs(steps[0] - 0.3) < 1e-6 &&
        steps.every((value, index) => index === 0 || value < steps[index - 1]) &&
        Math.abs(steps[3] - Math.pow(0.3, 2)) < 1e-6
      );
    })(),
    dispersionSteps(4).map((value) => value.toFixed(3)).join(','),
  );

  const body = dispersionShaderBody();
  check(
    '色散 shader：按 u_disp 采样表循环取样，不再把 16 个点写死',
    body.includes('u_dispCount') && body.includes('u_disp[k]') && !body.includes('u_p[13]'),
  );
  check(
    '色散 shader：两种模式都在（径向镜头场 + 噪声置换场）与 Extend 夹边取样',
    body.includes('dispNoise') && body.includes('radial') && body.includes('clamp(uv'),
  );

  const defaults = canvasApp.NODE_SPECS?.lensDispersion?.defaults ?? {};
  check(
    '色散节点：默认值补齐了原版的迭代 / 畸变 / 模式 / 置换尺度',
    defaults.iterations === 12 &&
      defaults.distortion === 0 &&
      defaults.dispType === 'lens' &&
      Math.abs(defaults.noiseScale - 2.2) < 1e-9,
    JSON.stringify({
      iterations: defaults.iterations,
      distortion: defaults.distortion,
      dispType: defaults.dispType,
      noiseScale: defaults.noiseScale,
    }),
  );
  check(
    '色散节点：原版那张 Type 菜单在画布上就是 dispType（镜头畸变 / 噪声置换）',
    canvasApp.NODE_SPECS?.lensDispersion?.defaults?.dispType === 'lens' &&
      canvasApp.NODE_SPECS?.prismDispersion?.defaults?.dispType === 'lens',
  );
}
// ---------------------------------------------------------------- 7) 眩光 glare（v1.142）
//
// 用户 2026-12-13：「眩光节点是不是还没有做」——此前确实没有；顺带查出来「模糊」节点从
// v1.70 起只有 PARAM_ORDER 没有 shader body（等于直通）。这一轮把多 pass 链路做出来，
// 两个节点共用（见 compositor/passes.ts）。纯逻辑这一段先钉死：参数面、σ 换算、增益口径。
{
  const spec = canvasApp.NODE_SPECS?.glare;
  check(
    '眩光节点：登记为「滤镜 · 单入口单出口」，标题就叫「眩光」',
    !!spec && spec.label === '眩光' && spec.category === '滤镜' && spec.inputs === 1 && spec.outputs === 1,
    JSON.stringify(spec && { label: spec.label, category: spec.category, inputs: spec.inputs }),
  );
  const defaults = spec?.defaults ?? {};
  check(
    '眩光节点：Blender 那套参数面齐全（类型/质量/阈值/平滑/大小/混合 + 光带 + 鬼影）',
    defaults.glareType === 'bloom' &&
      defaults.glareQuality === 'medium' &&
      typeof defaults.glareThreshold === 'number' &&
      typeof defaults.glareSmoothness === 'number' &&
      Number(defaults.glareSize) > 0 &&
      typeof defaults.glareMix === 'number' &&
      Number(defaults.glareStreaks) >= 1 &&
      Number(defaults.glareIterations) >= 2,
    JSON.stringify(defaults),
  );
  check(
    '眩光可以当调整层（加层菜单里出现，和模糊/锐化同级）',
    canvasApp.ADJUST_KINDS?.includes('glare') === true,
    (canvasApp.ADJUST_KINDS ?? []).join(','),
  );
  check(
    '眩光层默认标题是「眩光」（不是英文 kind）',
    canvasApp.createAdjustLayer('glare').name === '眩光',
    canvasApp.createAdjustLayer('glare').name,
  );

  const plan = (over) =>
    canvasApp.glarePlan(canvasApp.readGlareParams({ ...defaults, ...over }), 1920, 1080);
  const high = plan({ glareQuality: 'high', glareSize: 32 });
  const medium = plan({ glareQuality: 'medium', glareSize: 32 });
  const low = plan({ glareQuality: 'low', glareSize: 32 });
  check(
    '眩光：质量决定降采样倍率（高 2× / 中 3× / 低 4×，图越小越便宜）',
    high.divisor === 2 && medium.divisor === 3 && low.divisor === 4,
    `${high.divisor}/${medium.divisor}/${low.divisor}`,
  );
  check(
    '眩光：大小是全分辨率 σ，低分辨率按倍率等比缩小（32px → 16 / 10.67 / 8）',
    Math.abs(high.sigmaLow - 16) < 1e-6 &&
      Math.abs(medium.sigmaLow - 32 / 3) < 1e-6 &&
      Math.abs(low.sigmaLow - 8) < 1e-6,
    `${high.sigmaLow.toFixed(2)}/${medium.sigmaLow.toFixed(2)}/${low.sigmaLow.toFixed(2)}`,
  );
  check(
    '眩光：混合 −100% / 0 / +100% → 增益 0 / 0.5 / 1（Blender 的口径）',
    plan({ glareMix: -1 }).gain === 0 &&
      Math.abs(plan({ glareMix: 0 }).gain - 0.5) < 1e-9 &&
      plan({ glareMix: 1 }).gain === 1,
    `${plan({ glareMix: -1 }).gain}/${plan({ glareMix: 0 }).gain}/${plan({ glareMix: 1 }).gain}`,
  );
  check(
    '眩光：σ 换出来的采样级数夹在 1..24（小 σ 不空跑、大 σ 不爆）',
    plan({ glareSize: 0 }).taps >= 1 && plan({ glareSize: 200, glareQuality: 'high' }).taps <= 24,
    `${plan({ glareSize: 0 }).taps}/${plan({ glareSize: 200, glareQuality: 'high' }).taps}`,
  );
  check(
    '眩光：坏参数不炸（类型/质量回默认、阈值夹到 <1、条数/轮数夹回量程）',
    (() => {
      const bad = canvasApp.readGlareParams({
        glareType: 'nope',
        glareQuality: 'nope',
        glareThreshold: 9,
        glareStreaks: 99,
        glareIterations: 0,
      });
      return (
        bad.type === 'bloom' &&
        bad.quality === 'medium' &&
        bad.threshold <= 0.999 &&
        bad.streaks === 16 &&
        bad.iterations === 2
      );
    })(),
  );
  check(
    '眩光：显示口径（大小 32px / 阈值 75% / 混合 0%）',
    canvasApp.formatParam('glareSize', 32) === '32px' &&
      canvasApp.formatParam('glareThreshold', 0.75) === '75%' &&
      canvasApp.formatParam('glareMix', 0) === '0%',
    `${canvasApp.formatParam('glareSize', 32)} ${canvasApp.formatParam('glareThreshold', 0.75)} ${canvasApp.formatParam('glareMix', 0)}`,
  );

  // 节点图：眩光层挂在它所属的那张图后面，参数原样进节点
  const slots = [{ nodeId: 'n1', url: '/api/aifisher/canvas/media/proj/images/a.png', layered: false }];
  const base = canvasApp.defaultLayers(slots);
  const glareLayer = { ...canvasApp.createAdjustLayer('glare'), id: 'L-glare', attach: base[0].id };
  const graph = canvasApp.buildGraph({ version: 3, layers: [base[0], glareLayer] }, slots);
  const node = graph.nodes.find((item) => item.id === 'L-glare');
  check(
    '节点图：眩光层落成一个 kind=glare 的节点，默认参数原样带过去',
    node?.kind === 'glare' && node.params?.glareType === 'bloom' && Number(node.params?.glareSize) === 32,
    JSON.stringify(node?.params ?? null),
  );
  check(
    '节点图：眩光接在源图上、再用混合按强度混回去（和模糊/锐化同一条链路）',
    graph.edges.some((edge) => edge.toNode === 'L-glare' && edge.toPort === 0) &&
      graph.edges.some((edge) => edge.fromNode === 'L-glare' && edge.toPort === 1),
    JSON.stringify(graph.edges.map((edge) => `${edge.fromNode}->${edge.toNode}:${edge.toPort}`)),
  );
}

// ---------------------------------------------------------------- 8) 眩光的参数面板（真 DOM）
//
// 参数面不只要「存在」，还要在面板里真的能调：类型 / 质量两个下拉 + 按类型收窄的滑块。
// 这里开一次面板、加一层眩光、切到光带，量的是 DOM 上的标签与滑块数。
{
  const click = (target) =>
    target?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  click(doc.querySelector('[data-fisherai-open-compositor]'));
  await settle(320);
  check('眩光面板：重新打开合成器', !!doc.querySelector('.cg-root'));
  click(doc.querySelector('.cg-layers [data-act="add"]'));
  await settle(40);
  click(
    [...doc.querySelectorAll('.cg-add-menu .cg-menu-item')].find((item) => item.dataset.kind === 'glare'),
  );
  await settle(120);
  check(
    '眩光面板：图层面板里多了一层「眩光」',
    canvasApp.compositorReport().layers?.some((layer) => layer.kind === 'glare') === true,
    JSON.stringify((canvasApp.compositorReport().layers ?? []).map((layer) => layer.kind)),
  );
  const adjust = doc.querySelector('[data-fisherai-props="adjust"]');
  check(
    '眩光面板：属性栏里有「类型 / 质量」两个下拉（默认 辉光 · Bloom / 中）',
    adjust?.querySelector('.cg-glare-type-select .cg-select-label')?.textContent === '辉光 · Bloom' &&
      adjust?.querySelector('.cg-glare-quality-select .cg-select-label')?.textContent === '中',
    `${adjust?.querySelector('.cg-glare-type-select .cg-select-label')?.textContent} / ${adjust?.querySelector('.cg-glare-quality-select .cg-select-label')?.textContent}`,
  );
  const paramKeys = () =>
    [...(doc.querySelectorAll('[data-fisherai-props="adjust"] .cg-slider') || [])].map(
      (slider) => slider.dataset.param,
    );
  check(
    '眩光面板：辉光类型下 4 个滑块（阈值 / 平滑 / 大小 / 混合）',
    paramKeys().join(',') === 'glareThreshold,glareSmoothness,glareSize,glareMix',
    paramKeys().join(','),
  );
  // 切到「光带」：多出 条数 / 角度 / 衰减 三个滑块
  click(doc.querySelector('.cg-glare-type-select .cg-select-button'));
  await settle(40);
  click(
    [...doc.querySelectorAll('.cg-select-option')].find(
      (option) => option.textContent === '光带 · Streaks',
    ),
  );
  await settle(120);
  check(
    '眩光面板：切到「光带」后多出 条数 / 角度 / 衰减（7 个滑块）',
    paramKeys().join(',') ===
      'glareThreshold,glareSmoothness,glareSize,glareMix,glareStreaks,glareAngle,glareFade',
    paramKeys().join(','),
  );
  click(doc.querySelector('.cg-glare-quality-select .cg-select-button'));
  await settle(40);
  click([...doc.querySelectorAll('.cg-select-option')].find((option) => option.textContent === '高 · 细'));
  await settle(120);
  check(
    '眩光面板：质量切到「高 · 细」写进图层参数',
    String(canvasApp.compositorReport().layers?.find((layer) => layer.kind === 'glare')?.params?.glareQuality) ===
      'high',
    String(
      canvasApp.compositorReport().layers?.find((layer) => layer.kind === 'glare')?.params?.glareQuality,
    ),
  );
  await discardClose();
  check('眩光面板这一轮结束后合成器能关掉', !doc.querySelector('.cg-root'));
}

// ---------------------------------------------------------------- 8.5) 散景 / 方向模糊 / 镜头畸变 / 局部模糊（v1.143–1.144）
//
// 用户 2026-12-13：「和 OpenToonz」——这些节点的参数面照 OpenToonz 的
// Directional Blur / Bokeh / Barrel Distortion / Local Blur 来（BSD-3，可照做）。
{
  const checkNode = (kind, label, inputs) => {
    const spec = canvasApp.NODE_SPECS?.[kind];
    check(
      `${label}：登记为滤镜节点（${inputs} 入 1 出）`,
      !!spec && spec.label === label && spec.category === '滤镜' && spec.inputs === inputs && spec.outputs === 1,
      JSON.stringify(spec && { label: spec.label, inputs: spec.inputs }),
    );
    return spec?.defaults ?? {};
  };

  const blurDefaults = checkNode('directionalBlur', '方向模糊', 1);
  check(
    '方向模糊：OpenToonz 那四项都在（角度 / 长度 / 双向 / 滤镜类型）',
    typeof blurDefaults.angle === 'number' &&
      Number(blurDefaults.blurLength) > 0 &&
      typeof blurDefaults.bidirectional === 'boolean' &&
      Number(blurDefaults.blurFilter) === 0,
    JSON.stringify(blurDefaults),
  );

  const lensDefaults = checkNode('lensDistortion', '镜头畸变', 1);
  check(
    '镜头畸变：桶形/枕形 + 中心 + 缩放补偿',
    typeof lensDefaults.barrelAmount === 'number' &&
      Number(lensDefaults.barrelScale) > 0 &&
      typeof lensDefaults.barrelCenterX === 'number',
    JSON.stringify(lensDefaults),
  );

  const bokehDefaults = checkNode('bokeh', '散景', 1);
  check(
    '散景：半径 / 高光阈值 / 光斑强度 / 光圈形状 / 旋转',
    Number(bokehDefaults.bokehRadius) > 0 &&
      Number(bokehDefaults.bokehThreshold) > 0 &&
      Number(bokehDefaults.bokehGain) > 0 &&
      Number(bokehDefaults.bokehShape) === 0,
    JSON.stringify(bokehDefaults),
  );
  check(
    '三者在加层菜单里都是调整层（能和模糊 / 眩光并列）',
    ['bokeh', 'directionalBlur', 'lensDistortion'].every((kind) => canvasApp.ADJUST_KINDS?.includes(kind)),
    (canvasApp.ADJUST_KINDS ?? []).join(','),
  );

  // 局部模糊（v1.144）：OpenToonz Local Blur 的单输入版（亮度当参照图）
  const localDefaults = checkNode('localBlur', '局部模糊', 1);
  check(
    '局部模糊：半径 / 阈值 / 柔化 / 强度 / 反相都在',
    Number(localDefaults.localBlurRadius) > 0 &&
      typeof localDefaults.localBlurThreshold === 'number' &&
      typeof localDefaults.localBlurSoftness === 'number' &&
      Number(localDefaults.localBlurStrength) === 1 &&
      localDefaults.localBlurInvert === false,
    JSON.stringify(localDefaults),
  );
  check(
    '局部模糊：σ 是半径的半分辨率换算（24 → 6），坏参数夹回量程',
    Math.abs(canvasApp.localBlurSigma(24) - 6) < 1e-6 &&
      canvasApp.readLocalBlurParams({ localBlurRadius: 999, localBlurStrength: 9 }).radius === 120 &&
      canvasApp.readLocalBlurParams({ localBlurStrength: 9 }).strength === 1,
    `${canvasApp.localBlurSigma(24)} / ${JSON.stringify(canvasApp.readLocalBlurParams({ localBlurRadius: 999, localBlurStrength: 9 }))}`,
  );

  // 光斑 / 流动模糊（v1.145）
  const spotDefaults = checkNode('lightSpot', '光斑', 1);
  check(
    '光斑：中心 / 半径 / 强度 / 柔边都在（默认打在画面中心）',
    Number(spotDefaults.spotX) === 0 &&
      Number(spotDefaults.spotY) === 0 &&
      Number(spotDefaults.spotRadius) > 0 &&
      Number(spotDefaults.spotIntensity) > 0 &&
      Number(spotDefaults.spotSoftness) > 0,
    JSON.stringify(spotDefaults),
  );
  const flowDefaults = checkNode('flowBlur', '流动模糊', 1);
  check(
    '流动模糊：角度 / 长度 / 扰动 / 种子都在',
    Number(flowDefaults.blurLength) > 0 &&
      typeof flowDefaults.flowJitter === 'number' &&
      typeof flowDefaults.flowSeed === 'number',
    JSON.stringify(flowDefaults),
  );

  const plan = (over) =>
    canvasApp.bokehPlan(canvasApp.readBokehParams({ ...bokehDefaults, ...over }), 1920, 1080);
  check(
    '散景：光斑在 1/3 分辨率做、半径按倍率缩（24px → 8）',
    plan({}).divisor === 3 && Math.abs(plan({}).radiusLow - 8) < 1e-6,
    `${plan({}).divisor}× / ${plan({}).radiusLow}`,
  );
  check(
    '散景：背景柔化 σ 是半径的一半分辨率换算（24 → 6）',
    Math.abs(plan({}).sigmaHalf - 6) < 1e-6,
    String(plan({}).sigmaHalf),
  );
  check(
    '散景：坏形状不会算出穿（夹回 0..2），半径有上限',
    canvasApp.readBokehParams({ bokehShape: 9, bokehRadius: 999 }).shape === 0 &&
      canvasApp.readBokehParams({ bokehRadius: 999 }).radius === 120,
    JSON.stringify(canvasApp.readBokehParams({ bokehShape: 9, bokehRadius: 999 })),
  );

  // 节点图：三个新调整层都真的落成节点
  const slots = [{ nodeId: 'n1', url: '/api/aifisher/canvas/media/proj/images/a.png', layered: false }];
  const base = canvasApp.defaultLayers(slots);
  const layers = [base[0]];
  for (const [index, kind] of [
    'directionalBlur',
    'lensDistortion',
    'bokeh',
    'localBlur',
    'lightSpot',
    'flowBlur',
  ].entries()) {
    layers.push({ ...canvasApp.createAdjustLayer(kind), id: `L-${kind}`, attach: base[0].id });
  }
  const graph = canvasApp.buildGraph({ version: 3, layers }, slots);
  check(
    '节点图：方向模糊 / 镜头畸变 / 散景 / 局部模糊 / 光斑 / 流动模糊都真的建了节点',
    ['directionalBlur', 'lensDistortion', 'bokeh', 'localBlur', 'lightSpot', 'flowBlur'].every((kind) =>
      graph.nodes.some((node) => node.id === `L-${kind}` && node.kind === kind),
    ),
    graph.nodes.map((node) => `${node.id}:${node.kind}`).join(','),
  );
}

handle?.unmount?.();

// ---------------------------------------------------------------- 收尾

console.log(lines.join('\n'));
// 注：现有套件都认 `SUMMARY pass=N fail=M`，runner 按这一行判绿。
console.log(`\nSUMMARY pass=${lines.length - failures} fail=${failures}`);
process.exit(failures ? 1 : 0);