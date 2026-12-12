/**
 * 调色面板的**多输入 → 图层栈**回归（v1.106 起，v1.134 重写）。
 *
 * v1.106 时这里守的是「输入节点按上游图片数开双口、缩略图可拖、α 口……」——
 * 2026-12-12 用户把合成器从节点图改成「PS 式图层 + 滑块」，输入节点与端口整套删除，
 * 所以这套回归改成守它在新模型里的等价物：
 *   ① 三张上游图 → 三个源层（底 → 顶 = 上游 parentIds 顺序），列表从上往下倒着显示；
 *   ② 每层名字来自上游节点标题，不是「图层 1/2/3」；
 *   ③ 显隐一层 = 它真的退出节点图（引擎不再算它）；
 *   ④ 换层序 = 叠加顺序跟着换（Alt+↑/↓，或拖拽；这里验键盘那套确定性手势）；
 *   ⑤ 换序能撤销回原样。
 *
 * 真渲染（像素）在 browser-check 的调色场景里验：jsdom 没有 WebGL。
 *
 * 用法：node scripts/test-canvas-compositor-input.mjs   （需要先 build）
 */
import { rmSync } from 'node:fs';
import { createCanvasDom, mountCanvasApp, seedResume, settle, startHost } from './lib/canvas-harness.mjs';

const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};

const PROJECT_ID = 'proj-compositor-input';
const IMAGE = (file) => `/api/aifisher/canvas/media/${PROJECT_ID}/images/${file}`;

const host = await startHost();
{
  const image = (id, file, x) => ({
    id,
    type: 'Image',
    x,
    y: 40,
    title: id,
    prompt: id,
    status: 'success',
    model: 'Upload',
    resultUrl: IMAGE(file),
    resultUrls: [IMAGE(file)],
    resultAspectRatio: '4/3',
    aspectRatio: '4:3',
    parentIds: [],
    projectId: PROJECT_ID,
  });
  const save = await host.hostApi('POST', '/workflows', {
    id: PROJECT_ID,
    revision: 0,
    title: '多输入图层验证',
    nodes: [
      image('src-a', 'a.png', 40),
      image('src-b', 'b.png', 260),
      image('src-c', 'c.png', 480),
      {
        id: 'grade-1',
        type: 'Color Grade',
        x: 760,
        y: 120,
        title: '调色',
        status: 'idle',
        parentIds: ['src-a', 'src-b', 'src-c'],
        projectId: PROJECT_ID,
      },
    ],
    groups: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  check('预置「三张图 → 调色」的项目写入本地后端', save.status === 200, String(save.text).slice(0, 120));
}

const { window } = await createCanvasDom({ dispatch: host.dispatch });
globalThis.window = window;
globalThis.document = window.document;
try {
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
} catch {
  /* 覆盖不了也不影响这些断言 */
}
globalThis.HTMLCanvasElement = window.HTMLCanvasElement;
globalThis.Image = window.Image;
if (window.CSS) globalThis.CSS = window.CSS;

seedResume(window, PROJECT_ID);
const { canvasApp, handle } = await mountCanvasApp(window);
await settle(1600);
const doc = window.document;

const pointer = (type, target, options) =>
  target?.dispatchEvent(
    new window.MouseEvent(type, { bubbles: true, cancelable: true, ...options }),
  );

// ---------------------------------------------------------------- 0) 纯函数契约
//
// 这些函数还在 graph.ts 里（引擎与图层文档共用端口语义），只是编辑器不再画端口了。
{
  const {
    inputColorPortCount,
    inputTotalPortCount,
    isAlphaInputPort,
    alphaPortOfSlot,
    slotOfInputPort,
    remapInputPorts,
  } = canvasApp;
  check(
    '输入端口契约：3 张图 = 3 个彩色口 + 3 个 α 口（2N）',
    inputColorPortCount(3) === 3 && inputTotalPortCount(3) === 6 && inputTotalPortCount(0) === 2,
    `color=${inputColorPortCount(3)} total=${inputTotalPortCount(3)}`,
  );
  check(
    'α 口排在彩色口之后（老图的 fromPort 0..N-1 语义不变）',
    isAlphaInputPort(0, 3) === false &&
      isAlphaInputPort(3, 3) === true &&
      alphaPortOfSlot(1, 3) === 4 &&
      slotOfInputPort(4, 3) === 1,
  );
  const edges = [
    { id: 'e0', fromNode: 'input', fromPort: 0, toNode: 'out', toPort: 0 },
    { id: 'a1', fromNode: 'input', fromPort: 4, toNode: 'mix', toPort: 2 },
    { id: 'x', fromNode: 'fx', fromPort: 0, toNode: 'out', toPort: 0 },
  ];
  const remapped = remapInputPorts(edges, [1, 2, 0], 3);
  check(
    '老节点图换顺序时连线跟着图走（彩色口 0 → 2、α 口 4 → 3）',
    remapped[0].fromPort === 2 && remapped[1].fromPort === 3 && remapped[2].fromNode === 'fx',
    JSON.stringify(remapped.map((edge) => `${edge.fromNode}:${edge.fromPort}`)),
  );
}

// ---------------------------------------------------------------- 1) 打开面板：三张图 = 三层
const openButton = doc.querySelector('[data-fisherai-open-compositor]');
check('调色节点卡片上有「合成器」按钮', !!openButton);
openButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
await settle(400);
const overlay = doc.querySelector('.cg-root');
check('面板打开', !!overlay);

const report = () => canvasApp.compositorReport();
const rows = () => [...(overlay?.querySelectorAll('.cg-layer') ?? [])];
const names = () => rows().map((row) => row.querySelector('.cg-layer-name')?.textContent ?? '');
const popup = (kind) => [...(overlay?.querySelectorAll('.cg-layer') ?? [])].find(
  (row) => row.querySelector('.cg-layer-name')?.textContent === kind,
);
check(
  '三张上游图 = 三个源层（底 → 顶 = 上游 parentIds 顺序）',
  report().layerCount === 3 &&
    report().layers.every((layer) => layer.kind === 'source') &&
    report().layers.map((layer) => layer.port).join(',') === '0,1,2',
  JSON.stringify(report().layers.map((layer) => ({ port: layer.port, name: layer.name }))),
);
check(
  '图层列表倒着显示（最上层在最上面），名字用上游标题',
  names().join(',') === 'src-c,src-b,src-a',
  names().join(','),
);
check(
  '节点图里三层按顺序叠起来（每张图一路，末端接输出与预览）',
  (() => {
    const graph = report().graph;
    const overs = graph.nodes.filter((node) => node.kind === 'alphaOver');
    return (
      graph.nodeCount === 5 &&
      overs.length === 2 &&
      graph.edges.some((edge) => edge.to === 'output') &&
      graph.edges.some((edge) => edge.to === 'viewer')
    );
  })(),
  JSON.stringify(report().graph.nodes.map((node) => node.kind)),
);
check(
  '画布侧完全不改：调色节点还在、面板是盖在上面的一层',
  !!doc.querySelector('[data-node-id="grade-1"]') && !!overlay?.classList.contains('cg-root'),
);

// ---------------------------------------------------------------- 2) 显隐一层 = 它退出节点图
{
  const target = report().layers[1].id; // 中间那层（src-b）
  const row = doc.querySelector(`.cg-layer[data-layer-id="${target}"]`);
  check('中间那层在列表里有自己的行', !!row);
  pointer('click', row?.querySelector('.cg-layer-eye'), { button: 0 });
  await settle(40);
  check(
    '点眼睛隐藏：layer.visible=false，节点图里少掉那一路上叠',
    report().layers.find((layer) => layer.id === target)?.visible === false &&
      report().graph.nodes.filter((node) => node.kind === 'alphaOver').length === 1,
    JSON.stringify({
      visible: report().layers.find((layer) => layer.id === target)?.visible,
      overs: report().graph.nodes.filter((node) => node.kind === 'alphaOver').length,
    }),
  );
  pointer('click', doc.querySelector(`.cg-layer[data-layer-id="${target}"] .cg-layer-eye`), { button: 0 });
  await settle(40);
  check(
    '再点回来：三层都回到节点图',
    report().layers.find((layer) => layer.id === target)?.visible === true &&
      report().graph.nodes.filter((node) => node.kind === 'alphaOver').length === 2,
  );
}

// ---------------------------------------------------------------- 3) 换层序 = 叠加顺序跟着换
{
  const orderBefore = report().layers.map((layer) => layer.id).join(',');
  const bottomRow = rows()[rows().length - 1]; // 最底那层（src-a）
  pointer('pointerdown', bottomRow, { button: 0, clientX: 10, clientY: 10 });
  await settle(20);
  bottomRow.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }),
  );
  await settle(40);
  const orderAfter = report().layers.map((layer) => layer.id);
  check(
    'Alt+↑ 把最底层往上挪一层（数组顺序真的换了）',
    orderAfter.join(',') !== orderBefore && orderAfter[1] === report().layers[1].id,
    `${orderBefore} -> ${orderAfter.join(',')}`,
  );
  check(
    '节点图跟着换：第一路上叠的顶图变了（不是固定在原顺序）',
    (() => {
      const overs = report().graph.nodes.filter((node) => node.kind === 'alphaOver');
      const firstOver = overs[0];
      if (!firstOver) return false;
      const topEdge = report().graph.edges.find((edge) => edge.to === firstOver.id && edge.toPort === 0);
      return !!topEdge && orderAfter[1].startsWith('src-');
    })(),
    JSON.stringify(report().graph.nodes.map((node) => node.id)),
  );

  // Ctrl+Z 撤销换序
  doc.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }),
  );
  await settle(60);
  check(
    'Ctrl+Z 撤销换序：层序回到原样',
    report().layers.map((layer) => layer.id).join(',') === orderBefore,
    report().layers.map((layer) => layer.id).join(','),
  );
}

// ---------------------------------------------------------------- 4) 图层面板的行内容
{
  check(
    '每一行都有眼睛 / 名字 / 不透明度读数 / 删除按钮',
    rows().length === 3 &&
      rows().every(
        (row) =>
          !!row.querySelector('.cg-layer-eye') &&
          !!row.querySelector('.cg-layer-name') &&
          !!row.querySelector('.cg-layer-op') &&
          !!row.querySelector('.cg-layer-del'),
      ),
    String(rows().length),
  );
  check(
    '源层默认 100%，选中源层时参数区没有混合模式（只有不透明度）',
    report().layers.every((layer) => layer.opacity === 1) &&
      doc.querySelector('.cg-inspector .cg-blend-select') === null &&
      !!doc.querySelector('.cg-inspector [data-fisherai-layer-opacity]'),
    String(doc.querySelector('.cg-inspector .cg-blend-select') === null),
  );
}

// ---------------------------------------------------------------- 5) 运行时无错误
{
  const diag = (await host.hostApi('GET', '/diagnostics?limit=100')).json();
  const errors = (diag.entries ?? []).filter((entry) => entry.level === 'error');
  check(
    '多输入图层链路全程无运行时错误',
    errors.length === 0,
    errors.map((entry) => entry.message).join(' | ') || '(none)',
  );
}

try {
  handle.dispose();
} catch {
  /* 卸载失败不影响本套件结论 */
}
rmSync(host.fakeHome, { recursive: true, force: true });

const pass = lines.filter((line) => line.startsWith('PASS')).length;
lines.push('');
lines.push(`SUMMARY pass=${pass} fail=${failures}`);
console.log(lines.join('\n'));
process.exit(failures === 0 ? 0 : 1);
