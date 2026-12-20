/**
 * 节点组连线（v1.124）回归。
 *
 * 用户 2026-12-11 原话：「打完组后的节点组可以在右侧有一个端口可以拉出接到节点上。
 * 还可以通过特定的符号+组名字快速链接节点组」。
 * 2026-12-20 用户又改了口径：「改成节点组全部的图」「单节点也能打组」，
 * 所以这里逐条验：
 *
 *   A. **组框端口**：vendor 补丁 3.8ab 之后，组框右侧真的有 `[data-fisherai-group-output]`，
 *      而且带着组 id / 组名。
 *   B. **整组节点**：组里 a→b→c 加一张叶子 d，四个都要接（不再只留 c 和 d）。
 *   C. **落线**：`applyGroupLink` 走 vendor 的 `__FISHERAI_CANVAS_GROUP_LINK__.link`，
 *      目标节点的 parentIds 真的多了那四条、`imageMode` 从 text-to-image 切成 image-to-image
 *      （少这一步就是「线画上了但生成不用图」）；再点一次报「已经接上了」而不是「类型不兼容」。
 *   D. **# 快速链接**：选中一个节点 → 按 # → 浮层出现 → 输入组名回车 → 浮层关掉、
 *      目标节点的 parentIds 真的变了、底部有一条提示条。
 *   E. **边界**：把组接到自己的成员上报 same-group；不按 Shift 也是整组都接。
 *   F. **单节点打组**：只选一个节点时也露出「打组」按钮（不夹带拼图/排列/批量缩放），
 *      点了能成组、不会被 cleanup 清掉；Ctrl+G 同样可用。
 *
 * 为什么要在**构建产物 + 真挂载**上验：端口是 vendor 渲染的、落线要经过 React 的 setNodes，
 * 纯逻辑单测会把「补丁没打上 / 桥没挂 / mode 没切」全漏掉。
 * 真机上的端口拖拽（指针 → 落点）由 `verify-live-group-link` 守着。
 *
 * 用法：node scripts/test-canvas-group-link.mjs（需要先 build）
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

const PROJECT_ID = 'proj-canvas-group-link';
const GROUP_ID = 'group-pipeline';

/** 组员：a → b → c（曾经只接末端 c）＋叶子 leaf；target 在组外。 */
const node = (id, x, y, parentIds, extra = {}) => ({
  id,
  type: 'Image',
  x,
  y,
  title: id,
  prompt: id,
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
  ...extra,
});

const members = ['gl-a', 'gl-b', 'gl-c', 'gl-leaf'];
const host = await startHost();

{
  const save = await host.hostApi('POST', '/workflows', {
    id: PROJECT_ID,
    revision: 0,
    title: '节点组连线回归',
    nodes: [
      node('gl-a', 0, 0, [], { groupId: GROUP_ID }),
      node('gl-b', 300, 0, ['gl-a'], { groupId: GROUP_ID }),
      node('gl-c', 600, 0, ['gl-b'], { groupId: GROUP_ID }),
      node('gl-leaf', 0, 300, [], { groupId: GROUP_ID }),
      node('gl-target', 0, 600, []),
      node('gl-target2', 300, 600, []),
      node('gl-target3', 300, 900, []),
      node('gl-single', 0, 1200, []),
      node('gl-single2', 300, 1200, []),
    ],
    groups: [{ id: GROUP_ID, label: '流水线', nodeIds: members }],
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  check('预置项目写入本地后端（一个组 + 三个组外目标）', save.status === 200, String(save.text).slice(0, 120));
}

const { window } = await createCanvasDom({ dispatch: host.dispatch });
seedResume(window, PROJECT_ID);
const { canvasApp, container, handle } = await mountCanvasApp(window);
await settle(1600);

const doc = window.document;
const edgeOf = (from, to) =>
  [...doc.querySelectorAll('.fisherai-canvas-edge')].find(
    (edge) =>
      edge.getAttribute('data-fisherai-edge-parent-id') === from &&
      edge.getAttribute('data-fisherai-edge-child-id') === to,
  );
const nodeById = (id) => canvasApp.readGroupLinkSnapshot()?.nodes.find((entry) => entry.id === id);
const pointer = (type, target, options) =>
  target?.dispatchEvent(
    new window.MouseEvent(type, { bubbles: true, cancelable: true, buttons: 1, ...options }),
  );
const selectNode = async (id) => {
  const frame = doc.querySelector(`#canvas-viewport-content [data-node-id="${id}"]`);
  pointer('pointerdown', frame, { button: 0, buttons: 1, clientX: 200, clientY: 200 });
  // 落在节点上松手（冒泡到画布底盘）才会 endNodeDrag；旧写法丢在 window 上，
  // jsdom 里 isDragging 会一直为 true，选择框上的工具条就被 `!isDragging` 藏掉。
  pointer('pointerup', frame ?? window, { button: 0, buttons: 0, clientX: 200, clientY: 200 });
  await settle(220);
  return doc
    .querySelector(`#canvas-viewport-content [data-node-id="${id}"]`)
    ?.getAttribute('data-node-selected');
};

// ---------------------------------------------------------------- 1) 端口与桥都挂上了
{
  const report = canvasApp.groupLinkReport();
  check('连线显隐之外新增的组连线手势装上了', report.installed === true, JSON.stringify(report));
  check('vendor 组连线桥挂上了（__FISHERAI_CANVAS_GROUP_LINK__）', report.bridge === true);
  check('画布容器与组结构都读得到', report.canvas === true && Number(report.groups) === 1, JSON.stringify(report));

  const port = doc.querySelector(`[data-fisherai-group-output="${GROUP_ID}"]`);
  check('组框右侧渲染出输出端口', Boolean(port), String(port?.outerHTML).slice(0, 120));
  check(
    '端口上带着组名（浮层/提示用）',
    port?.getAttribute('data-fisherai-group-output-label') === '流水线',
    String(port?.getAttribute('data-fisherai-group-output-label')),
  );
  check('端口只有一枚（一个组一个口）', canvasApp.groupLinkReport().ports === 1, String(canvasApp.groupLinkReport().ports));

  const snapshot = canvasApp.readGroupLinkSnapshot();
  check(
    '桥快照给出组员 / 分组 / 选中态',
    Array.isArray(snapshot?.groups) &&
      snapshot.groups[0]?.id === GROUP_ID &&
      snapshot.groups[0]?.nodeIds.length === 4 &&
      snapshot.nodes.find((entry) => entry.id === 'gl-a')?.groupId === GROUP_ID,
    JSON.stringify(snapshot?.groups),
  );
}

// ---------------------------------------------------------------- 2) 整组节点：不再过滤上游
{
  const snapshot = canvasApp.readGroupLinkSnapshot();
  const parents = canvasApp.groupLinkParents({
    id: GROUP_ID,
    label: '流水线',
    nodeIds: members,
  });
  check(
    'groupLinkParents 返回整组 4 个（a / b 不再被过滤）',
    parents.length === 4 && members.every((id) => parents.includes(id)),
    JSON.stringify(parents),
  );
}

// ---------------------------------------------------------------- 3) 组名匹配
{
  const groups = canvasApp.readGroupLinkSnapshot().groups;
  check('空查询列出全部组', canvasApp.matchGroups(groups, '').length === 1);
  check('按组名片段匹配', canvasApp.matchGroups(groups, '流水').length === 1);
  check('输入里带了 # 也能匹配（#流水）', canvasApp.matchGroups(groups, '#流水').length === 1);
  check('不匹配的查询回空', canvasApp.matchGroups(groups, '不存在').length === 0);
}

// ---------------------------------------------------------------- 4) 落线：整组 → 目标
{
  const outcome = canvasApp.applyGroupLink({ groupId: GROUP_ID, targetNodeId: 'gl-target' });
  check(
    'applyGroupLink 接上整组 4 个节点',
    outcome.ok === true && outcome.connected === 4 && outcome.groupLabel === '流水线',
    JSON.stringify(outcome),
  );
  const target = nodeById('gl-target');
  check(
    '目标节点的 parentIds 真的多了 a / b / c / leaf',
    members.every((id) => target.parentIds.includes(id)),
    JSON.stringify(target.parentIds),
  );
  check(
    '连接模式切成 image-to-image（生成时真的会用图）',
    target.imageMode === 'image-to-image',
    String(target.imageMode),
  );
  const painted = await waitFor(
    () => members.every((id) => edgeOf(id, 'gl-target')),
    4000,
  );
  check('画布上真的多出四条连线', Boolean(painted), JSON.stringify(members.map((id) => Boolean(edgeOf(id, 'gl-target')))));

  const again = canvasApp.applyGroupLink({ groupId: GROUP_ID, targetNodeId: 'gl-target' });
  check('再接一次报「已经接上了」（不是类型不兼容）', again.reason === 'already', JSON.stringify(again));
}

// ---------------------------------------------------------------- 5) 边界：自己的成员 / 整组
{
  const sameGroup = canvasApp.applyGroupLink({ groupId: GROUP_ID, targetNodeId: 'gl-a' });
  check('把组接到自己的成员上会被拦住', sameGroup.reason === 'same-group', JSON.stringify(sameGroup));

  const all = canvasApp.applyGroupLink({ groupId: GROUP_ID, targetNodeId: 'gl-target2' });
  check('不按 Shift 也默认把整组 4 个都接上', all.ok === true && all.connected === 4, JSON.stringify(all));
  const target = nodeById('gl-target2');
  check(
    '整组接上后 parentIds 是 a/b/c/leaf',
    members.every((id) => target.parentIds.includes(id)),
    JSON.stringify(target.parentIds),
  );
}

// ---------------------------------------------------------------- 6) # 快速链接：选中节点 → # → 组名 → 回车
{
  const selected = await selectNode('gl-target3');
  check('先选中目标节点（data-node-selected=true）', selected === 'true', String(selected));

  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: '#', bubbles: true, cancelable: true }));
  const popover = await waitFor(() => doc.querySelector(`[data-fisherai-group-link-popover]`), 3000);
  check('按 # 弹出组名搜索浮层', Boolean(popover), String(popover?.tagName));

  const input = doc.querySelector('[data-fisherai-group-link-input]');
  check('浮层里有输入框且自动聚焦', Boolean(input), String(input?.tagName));

  input.value = '流水';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await settle(120);
  const item = doc.querySelector(`[data-fisherai-group-link-item="${GROUP_ID}"]`);
  check('输入「流水」后列表里有那个组', Boolean(item), String(item?.textContent));
  check('列表项写着整组节点数', /4 个节点/.test(item?.textContent || ''), String(item?.textContent));

  input.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  );
  const closed = await waitFor(() => !doc.querySelector('[data-fisherai-group-link-popover]'), 3000);
  check('回车之后浮层关掉', Boolean(closed));

  await settle(300);
  const target = nodeById('gl-target3');
  check(
    '# 链接把整组 4 个节点都接到了目标节点',
    members.every((id) => target.parentIds.includes(id)),
    JSON.stringify(target.parentIds),
  );
  const toast = doc.querySelector('[data-fisherai-group-link-toast]');
  check(
    '底部提示条报告接了几个',
    Boolean(toast) && /流水线/.test(toast.textContent || '') && /4 个节点/.test(toast.textContent || ''),
    String(toast?.textContent),
  );

  const report = canvasApp.groupLinkReport();
  check('读数：开过一次浮层、落过一次线', report.opens >= 1 && report.links >= 3, JSON.stringify(report));
}

// ---------------------------------------------------------------- 7) 空画布松手 → 弹「新建节点」菜单（和节点端口一致）
{
  const bridge = window.__FISHERAI_CANVAS_GROUP_LINK__;
  check('桥上带 openAddNext（空画布松手弹菜单）', typeof bridge?.openAddNext === 'function');

  const before = canvasApp.readGroupLinkSnapshot().nodes.map((node) => node.id);
  const opened = bridge.openAddNext(members, 600, 420);
  check('openAddNext 打开分组菜单', opened === true, String(opened));

  const menu = await waitFor(() => doc.querySelector('[role="menu"]'), 3000);
  check('菜单真的渲染出来了', Boolean(menu));
  const items = [...(menu?.querySelectorAll('button[role="menuitem"]') ?? [])];
  check('菜单里有节点类型（图像生成等）', items.length >= 4, String(items.length));
  const imageItem = items.find((button) => /图像生成/.test(button.textContent || ''));
  check('菜单里有「图像生成」', Boolean(imageItem), String(items.map((b) => b.textContent).join(' / ')).slice(0, 160));

  imageItem?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await settle(500);

  const after = canvasApp.readGroupLinkSnapshot();
  const created = after.nodes.find((node) => !before.includes(node.id));
  check('选类型后真的新建了一个节点', Boolean(created), JSON.stringify(after.nodes.length));
  check(
    '新节点被整组 4 个节点连上了（父链 = a + b + c + leaf）',
    Boolean(created) && members.every((id) => created.parentIds.includes(id)),
    JSON.stringify(created?.parentIds),
  );
  check('选完菜单关掉', !doc.querySelector('[role="menu"]'));
}

// ---------------------------------------------------------------- 7.5) 单节点也能打组
{
  const selected = await selectNode('gl-single');
  check('只选中一个未打组节点', selected === 'true', String(selected));

  const box = doc.querySelector(
    '[data-selection-bounding-box="true"]:not([data-fisherai-group-id])',
  );
  check('单选未打组节点也出现选择框（用来挂打组按钮）', Boolean(box));
  const buttons = [...(box?.querySelectorAll('button') ?? [])];
  const groupButton = buttons.find((button) => String(button.textContent || '').trim() === '打组');
  check(
    '单选工具条只露出「打组」一个按钮（不夹带拼图 / 排列 / 折叠）',
    buttons.length === 1 && Boolean(groupButton),
    `${buttons.length} 个：[${buttons.map((button) => String(button.textContent || '').trim()).join(' / ')}]`,
  );
  check(
    '单选时不显示批量缩放手柄',
    !box?.querySelector('[data-fisherai-selection-resize-handle]'),
  );

  groupButton?.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await settle(400);
  const afterClick = canvasApp.readGroupLinkSnapshot();
  const singleGroup = afterClick.groups.find(
    (group) => group.nodeIds.length === 1 && group.nodeIds[0] === 'gl-single',
  );
  check('点「打组」后单节点组建出来了', Boolean(singleGroup), JSON.stringify(afterClick.groups));
  await settle(700);
  check(
    '单节点组不会被 cleanupInvalidGroups 清掉',
    canvasApp
      .readGroupLinkSnapshot()
      .groups.some((group) => group.nodeIds.length === 1 && group.nodeIds[0] === 'gl-single'),
  );
  const groupBox = doc.querySelector(
    `[data-selection-bounding-box="true"][data-fisherai-group-id="${singleGroup?.id}"]`,
  );
  check(
    '单节点组框 / 解组入口也正常渲染',
    Boolean(groupBox) && /解组/.test(groupBox?.textContent || ''),
    groupBox?.textContent || '',
  );

  await selectNode('gl-single2');
  doc.dispatchEvent(
    new window.KeyboardEvent('keydown', {
      key: 'g',
      code: 'KeyG',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await settle(400);
  const afterShortcut = canvasApp.readGroupLinkSnapshot();
  check(
    'Ctrl+G 也能给第二个单节点打组',
    afterShortcut.groups.some(
      (group) => group.nodeIds.length === 1 && group.nodeIds[0] === 'gl-single2',
    ),
    JSON.stringify(afterShortcut.groups),
  );
}

// ---------------------------------------------------------------- 8) 拆卸
{
  handle.dispose();
  await settle(300);
  check(
    'dispose 之后不再有组连线浮层 / 提示条',
    !doc.querySelector('[data-fisherai-group-link-popover]') &&
      !doc.querySelector('[data-fisherai-group-link-toast]'),
  );
  check('dispose 之后报告是未安装', canvasApp.groupLinkReport().installed === false);
  check('容器还在（只是画布卸载）', Boolean(container));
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
