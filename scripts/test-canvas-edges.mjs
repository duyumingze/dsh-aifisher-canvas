/**
 * 连线显隐（v1.123）回归。
 *
 * 用户 2026-12-07 原话：「做一个隐藏曲线链接的设置」→「只显示选中的节点相关的连线」。
 * 这条需求落在四段上，这里逐段验：
 *
 *   A. **store**（`client/canvas/edgeVisibility.ts`）：默认「全部显示」；三档字面值才认；
 *      打开写盘、「恢复默认」删键；旧的两态键（`aifisher.hideEdges='1'`）要迁到 `none`；
 *      坏值一律按全显示（不能让存档把画布藏了）。
 *   B. **样式**：注入的样式表里必须有「全藏」与「只看选中」两条规则，而且隐藏时那条真连线
 *      命中规则（选择器写错会立刻红）；「只看选中」不再带 `:has()` 兜底 —— 没选中时每条线
 *      都是 `related=false`，所以没选中 = 一条也不画（2026-12-11 用户报的那个 bug）。
 *   C. **两处入口 + 装配**：头部三档菜单与设置页分段按钮读同一个 store；装配层把属性打在
 *      `.af-canvas-mount` 上；dispose 之后属性不许残留。
 *   D. **真过滤**：点选父节点后，连到它的那条 `data-fisherai-edge-related='true'`，
 *      另一对无关的连线是 `false`；取消选中后每条线都回到 `false`、整批被判隐藏。
 *
 * 为什么要在**构建产物 + 真挂载**上验：这个功能只在 vendor 画布渲染出真实 `<g>` 之后才有意义，
 * 纯逻辑单测会把「样式选择器写错 / 属性没打到容器上 / related 没打上来」这类问题全漏掉。
 * 真实像素（隐藏后那条线真的不见了、只看选中真的只剩相关几条）由 `verify-live-edges` 守着。
 *
 * 用法：node scripts/test-canvas-edges.mjs（需要先 build）
 */
import { createCanvasDom, mountCanvasApp, seedResume, settle, startHost } from './lib/canvas-harness.mjs';

const lines = [];
let failures = 0;
const check = (name, condition, extra = '') => {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
};

async function waitFor(probe, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await probe();
    if (last) return last;
    await settle(120);
  }
  return last;
}

const PROJECT_ID = 'proj-canvas-edges';

/** 一对有连线的节点；第二对故意与第一对无关，用来验「只看选中」只放过相关的那条。 */
const node = (id, x, y, parentIds, prompt) => ({
  id,
  type: 'Image',
  x,
  y,
  prompt,
  status: 'idle',
  imageModel: '豆包图片5.0-pro(方舟直连)',
  imageMode: parentIds.length ? 'image-to-image' : 'text-to-image',
  aspectRatio: '16:9',
  resolution: '1K',
  parentIds,
  projectId: PROJECT_ID,
  width: 224,
  height: 209,
  generateCount: 1,
  watermark: false,
});

const host = await startHost();

// ---------------------------------------------------------------- 1) 预置两个「父 → 子」，彼此无关
{
  const save = await host.hostApi('POST', '/workflows', {
    id: PROJECT_ID,
    revision: 0,
    title: '连线显隐回归',
    nodes: [
      node('edges-parent', 0, 0, [], '锚图（父1）'),
      node('edges-child', 620, 40, ['edges-parent'], '分镜（子1）'),
      node('edges-other-parent', 0, 620, [], '锚图（父2）'),
      node('edges-other-child', 620, 660, ['edges-other-parent'], '分镜（子2）'),
    ],
    groups: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  check('预置项目写入本地后端（两组父 → 子，四条节点两条线）', save.status === 200, String(save.text).slice(0, 120));
}

const { window } = await createCanvasDom({ dispatch: host.dispatch });
seedResume(window, PROJECT_ID);
const { canvasApp, container, handle } = await mountCanvasApp(window);
await settle(1600);

const doc = window.document;
const storageKey = canvasApp.EDGE_VISIBILITY_STORAGE_KEY ?? 'aifisher.edgesMode';
const legacyKey = canvasApp.EDGE_VISIBILITY_LEGACY_KEY ?? 'aifisher.hideEdges';
const edgeAttr = () => container.getAttribute('data-canvas-edges');
const edges = () => [...doc.querySelectorAll('.fisherai-canvas-edge')];
const edgeOf = (from, to) =>
  edges().find(
    (edge) =>
      edge.getAttribute('data-fisherai-edge-parent-id') === from &&
      edge.getAttribute('data-fisherai-edge-child-id') === to,
  );
const relatedOf = (from, to) => edgeOf(from, to)?.getAttribute('data-fisherai-edge-related') ?? null;
const pointer = (type, target, options) =>
  target?.dispatchEvent(
    new window.MouseEvent(type, { bubbles: true, cancelable: true, buttons: 1, ...options }),
  );
const selectNode = async (id) => {
  const frame = doc.querySelector(`#canvas-viewport-content [data-node-id="${id}"]`);
  pointer('pointerdown', frame, { button: 0, buttons: 1, clientX: 200, clientY: 200 });
  pointer('pointerup', window, { button: 0, buttons: 0, clientX: 200, clientY: 200 });
  await settle(200);
  return doc.querySelector(`#canvas-viewport-content [data-node-id="${id}"]`)?.getAttribute('data-node-selected');
};
const HIDE_ALL_RULE = ".af-canvas-mount[data-canvas-edges='hidden'] .fisherai-canvas-edge";
const FOCUS_RULE =
  ".af-canvas-mount[data-canvas-edges='selected'] .fisherai-canvas-edge[data-fisherai-edge-related='false']";

const matchesSafe = (element, selector) => {
  try {
    return Boolean(element?.matches(selector));
  } catch (error) {
    return `err: ${error instanceof Error ? error.message : String(error)}`;
  }
};

// ---------------------------------------------------------------- 2) 默认：全部显示
{
  check('store 默认是「全部显示」', canvasApp.edgesMode() === 'all', String(canvasApp.edgesMode()));
  check('装配层把 data-canvas-edges 打在画布容器上', edgeAttr() === 'shown', String(edgeAttr()));

  const painted = await waitFor(() => edges().length >= 2);
  check('画布上渲染出两条连线（`.fisherai-canvas-edge`）', Boolean(painted), String(edges().length));
  check(
    'vendor 补丁 3.8aa：每条连线都带「与选中相关」标记（没选中时都是 false）',
    relatedOf('edges-parent', 'edges-child') === 'false' &&
      relatedOf('edges-other-parent', 'edges-other-child') === 'false',
    `${relatedOf('edges-parent', 'edges-child')} / ${relatedOf('edges-other-parent', 'edges-other-child')}`,
  );

  const styleText = doc.getElementById('dsh-aifisher-canvas-styles')?.textContent ?? '';
  check(
    '样式表里有「全藏」规则',
    styleText.includes("[data-canvas-edges='hidden']") &&
      styleText.includes('.fisherai-canvas-edge') &&
      styleText.includes('display: none !important'),
  );
  check(
    '样式表里有「只看选中」规则（related=false，不带 :has 兜底）',
    styleText.includes("[data-canvas-edges='selected']") &&
      styleText.includes("[data-fisherai-edge-related='false']") &&
      !styleText.includes(":has([data-node-selected='true'])"),
  );
  check(
    '头部有连线菜单（当前 = 全部显示）',
    doc.querySelector('[data-fisherai-edges-toggle]')?.getAttribute('data-fisherai-edges-toggle') === 'shown',
  );
}

// ---------------------------------------------------------------- 3) 头部菜单：三档都点得到
{
  const open = () =>
    doc
      .querySelector('[data-fisherai-edges-toggle]')
      ?.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
  await open();
  const menuItems = await waitFor(() => {
    const items = [...doc.querySelectorAll('[data-fisherai-edges-mode]')];
    return items.length === 3 ? items : null;
  });
  check('点开头部菜单有三档（全部显示 / 只看选中 / 全部隐藏）', Boolean(menuItems), String(menuItems?.length ?? 0));

  const hiddenItem = doc.querySelector('[data-fisherai-edges-mode="none"]');
  hiddenItem?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  const toHidden = await waitFor(() => edgeAttr() === 'hidden');
  check('菜单里点「全部隐藏」→ 容器属性 hidden', Boolean(toHidden), String(edgeAttr()));
  check('隐藏时落盘 aifisher.edgesMode=none', window.localStorage.getItem(storageKey) === 'none', String(window.localStorage.getItem(storageKey)));
  check(
    '头部按钮自己切成「全部隐藏」',
    doc.querySelector('[data-fisherai-edges-toggle]')?.getAttribute('data-fisherai-edges-toggle') === 'hidden',
  );

  const edge = edges()[0];
  check('隐藏时「不渲染」规则真的命中连线', matchesSafe(edge, HIDE_ALL_RULE) === true, String(matchesSafe(edge, HIDE_ALL_RULE)));
}

// ---------------------------------------------------------------- 4) 只看选中：点选父节点 → 只放过相关那条
{
  canvasApp.setEdgesMode('selected');
  await settle(200);
  check('切到「只看选中」→ 容器属性 selected', edgeAttr() === 'selected', String(edgeAttr()));
  check('落盘 aifisher.edgesMode=selected', window.localStorage.getItem(storageKey) === 'selected', String(window.localStorage.getItem(storageKey)));

  check(
    '没有选中节点时：两条线都被判隐藏（一条也不画，这就是 2026-12-11 修的那个 bug）',
    matchesSafe(edgeOf('edges-parent', 'edges-child'), FOCUS_RULE) === true &&
      matchesSafe(edgeOf('edges-other-parent', 'edges-other-child'), FOCUS_RULE) === true,
    `${matchesSafe(edgeOf('edges-parent', 'edges-child'), FOCUS_RULE)} / ${matchesSafe(
      edgeOf('edges-other-parent', 'edges-other-child'),
      FOCUS_RULE,
    )}`,
  );

  const selected = await selectNode('edges-parent');
  check('点选父节点 1（data-node-selected=true）', selected === 'true', String(selected));
  check(
    '相关那条线的 related 变 true',
    relatedOf('edges-parent', 'edges-child') === 'true',
    String(relatedOf('edges-parent', 'edges-child')),
  );
  check(
    '无关那条线的 related 仍是 false',
    relatedOf('edges-other-parent', 'edges-other-child') === 'false',
    String(relatedOf('edges-other-parent', 'edges-other-child')),
  );
  check(
    '「只看选中」规则命中无关那条、且不命中相关那条',
    matchesSafe(edgeOf('edges-other-parent', 'edges-other-child'), FOCUS_RULE) === true &&
      matchesSafe(edgeOf('edges-parent', 'edges-child'), FOCUS_RULE) === false,
    `${matchesSafe(edgeOf('edges-other-parent', 'edges-other-child'), FOCUS_RULE)} / ${matchesSafe(
      edgeOf('edges-parent', 'edges-child'),
      FOCUS_RULE,
    )}`,
  );

  const report = canvasApp.edgeVisibilityReport();
  check(
    '排查读数：mode/relatedEdges/selectedNodes 与画布一致',
    report.mode === 'selected' && Number(report.selectedNodes) === 1 && Number(report.relatedEdges) === 1,
    JSON.stringify(report),
  );

  // 取消选中：点画布底盘空白处
  pointer('pointerdown', doc.getElementById('canvas-background'), {
    button: 0,
    buttons: 1,
    clientX: 1000,
    clientY: 60,
  });
  pointer('pointerup', window, { button: 0, buttons: 0, clientX: 1000, clientY: 60 });
  await settle(250);
  check(
    '取消选中后连线重新全部被判隐藏（related 都回到 false，不再全屏铺线）',
    matchesSafe(edgeOf('edges-other-parent', 'edges-other-child'), FOCUS_RULE) === true &&
      relatedOf('edges-other-parent', 'edges-other-child') === 'false',
    `${matchesSafe(edgeOf('edges-other-parent', 'edges-other-child'), FOCUS_RULE)} / ${relatedOf(
      'edges-other-parent',
      'edges-other-child',
    )}`,
  );
}

// ---------------------------------------------------------------- 5) store 的边界：旧键迁移 / 坏值 / 恢复默认
{
  canvasApp.setEdgesMode('all');
  window.localStorage.removeItem(storageKey);
  window.localStorage.setItem(legacyKey, '1');
  canvasApp.reloadEdgesForTests();
  check('旧键 aifisher.hideEdges=1 → 迁成「全部隐藏」', canvasApp.edgesMode() === 'none', String(canvasApp.edgesMode()));
  check('迁移后旧键被删掉（不让两个键各说各话）', window.localStorage.getItem(legacyKey) === null);

  window.localStorage.setItem(storageKey, 'hidden');
  canvasApp.reloadEdgesForTests();
  check('存档是坏值（hidden，旧属性值）→ 按全部显示处理', canvasApp.edgesMode() === 'all', String(canvasApp.edgesMode()));

  canvasApp.setEdgesMode('selected');
  check('setEdgesMode(selected) 后 store 是只看选中', canvasApp.edgesMode() === 'selected');
  window.localStorage.setItem(legacyKey, '1');
  canvasApp.resetEdgesMode();
  check(
    '「恢复默认」删掉两个键（不是写 all）',
    window.localStorage.getItem(storageKey) === null && window.localStorage.getItem(legacyKey) === null,
  );
  check('「恢复默认」后回到全部显示', canvasApp.edgesMode() === 'all' && edgeAttr() === 'shown', String(edgeAttr()));
}

// ---------------------------------------------------------------- 6) 订阅 / 拆卸
{
  let fired = 0;
  const off = canvasApp.subscribeEdges(() => {
    fired += 1;
  });
  canvasApp.setEdgesMode('none');
  canvasApp.setEdgesMode('none'); // 值没变不该再通知
  canvasApp.setEdgesMode('all');
  off();
  check('订阅收到变化、重复设同一个值不重复通知', fired === 2, String(fired));

  handle.dispose();
  await settle(300);
  check('dispose 之后连线属性不残留', container.getAttribute('data-canvas-edges') === null, String(container.getAttribute('data-canvas-edges')));
}

console.log(
  lines
    .map((line) => (line.startsWith('FAIL') ? line : `\u001b[2m${line}\u001b[0m`))
    .join('\n'),
);
const failed = lines.filter((line) => line.startsWith('FAIL'));
if (failed.length) console.log(failed.join('\n'));
console.log(`SUMMARY pass=${lines.length - failures} fail=${failures}`);
process.exit(failures ? 1 : 0);
