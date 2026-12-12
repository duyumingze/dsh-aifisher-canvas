import type * as React from 'react';
import {
  createNodeOperations,
  createNodeMenuOperations,
  createCanvasNode,
  updateCanvasNode,
  connectNewCanvasNode,
  type CanvasNode,
  type NodeRuntime,
} from './canvasNodeOperations';
import { installNodeFramework } from './nodeFramework';
// dsh-aifisher-canvas 追加：新建节点要以指针为中心，尺寸跟画布同一套规则。
import { nodeHeight, nodeWidth } from './canvasNodeRules';
import type {
  WorkflowCanvasNodeRecord,
  WorkflowVerifiedCanvasInsertion,
  WorkflowCanvasOutputValue,
} from '../local/workflowCanvasNodes';
import type { WorkflowCanvasBlueprint } from '../local/workflowManagerClient';

export { createNodeOperations, createNodeMenuOperations } from './canvasNodeOperations';
export { useCanvasContextMenu } from '../canvas/canvasContextHooks';
export { createCanvasTextActions } from '../canvas/canvasTextActions';
type Hooks = Pick<typeof React, 'useState' | 'useRef' | 'useCallback' | 'useEffect'>;
type Setter<T> = React.Dispatch<React.SetStateAction<T>>;
interface NodeStore {
  getNodes(): CanvasNode[];
  setNodes: Setter<CanvasNode[]>;
  setSelected: Setter<string[]>;
}
interface StateRuntime extends NodeRuntime {
  getWidth(node: CanvasNode): number;
  layout(options: {
    nodes: CanvasNode[];
    selectedNodeIds: string[];
    setNodes: Setter<CanvasNode[]>;
  }): {
    autoAlignNodes: (...args: never[]) => void;
    gridLayoutNodes: (...args: never[]) => void;
  };
}
/**
 * dsh-aifisher-canvas 追加：节点搜索面板（Shift+A）的「按类型建节点」事件桥。
 *
 * 面板（src/canvas-ui/canvas/CanvasNodeSearch.tsx）拿不到画布的 store，所以走 window 事件；
 * 这里用**完整的** NodeRuntime 建节点 —— 与右键菜单的 createCanvasNode 是同一条路，
 * 于是默认模型、尺寸、连线端口全都一致。
 *
 * detail.place === true 时再进入「新建并移动」（Blender 手感）：
 *   - 节点出现在落点上，随后跟着鼠标走（屏幕位移 ÷ 画布当前缩放）；
 *   - 下一次左键按下 = 放下，并且**这一次 pointerdown 被吞掉**（不吞会顺带开始拖节点，
 *     点在空白处还会清掉刚建好的选中态）；Esc / 画布卸载也会结束跟随。
 *   面板点选（mousedown）之后没有 pointerdown，所以不会把「点候选」误当成放下；
 *   其它调用方（工作流库、browser-check）不传 place，行为完全不变。
 *
 * 监听器只在画布挂载时装一次：runtime 与 store 由 getter 每次读最新值。
 * 为什么不在 effect 里依赖它们（踩过）：那些引用每次渲染都会变，effect 会「卸载→重装」上千次，
 * 每次中间都有一小段没有监听器的窗口 —— 落在里面的点击会**静默丢失**
 * （现象：开头两次建节点成功，之后点了什么都不发生，画布与日志都不报错）。
 */
export function attachCanvasNodeCreateBridge(
  current: () => { runtime: NodeRuntime; getNodes: () => CanvasNode[]; setNodes: Setter<CanvasNode[]>; setSelected: Setter<string[]> },
): () => void {
  let stopPlacement: (() => void) | undefined;
  const listener: EventListener = (event) => {
    try {
      const detail = (event as CustomEvent<{
        type?: string;
        comfyMode?: string;
        point?: { x?: number; y?: number };
        place?: boolean;
        /** 拖入文本文件时一起带来的正文（textContent + textRichContent）。 */
        textPatch?: Partial<CanvasNode>;
        /** 同一次手势的稳定标识：带它时才做「一次只建一个」去重（v1.89）。 */
        createKey?: string;
      }>).detail;
      if (!detail || typeof detail.type !== 'string' || detail.type.length === 0) return;
      const point = detail.point;
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
      // dsh-aifisher-canvas v1.89：同一次「建节点」只落一个节点。
      // 拖入文本文件时落点与正文完全一致，一旦这次手势被处理了两遍（监听器装了两份 /
      // dataTransfer.files 给了重复的一份），画布上就会叠出两张一模一样的卡。
      // 只有带 createKey 的调用方参与去重 —— Shift+A、agent 批量建节点这些入口不受影响，
      // 它们本来就允许「同一位置、同样内容建两个」。
      if (typeof detail.createKey === 'string' && detail.createKey.length > 0) {
        const guardHolder = window as unknown as {
          __FISHERAI_CANVAS_CREATE_KEYS__?: Map<string, number>;
          __FISHERAI_CANVAS_CREATE_DUPES__?: number;
        };
        const guard =
          guardHolder.__FISHERAI_CANVAS_CREATE_KEYS__ ??
          (guardHolder.__FISHERAI_CANVAS_CREATE_KEYS__ = new Map<string, number>());
        const guardNow = Date.now();
        const seenAt = guard.get(detail.createKey);
        if (seenAt !== undefined && guardNow - seenAt < 10000) {
          guardHolder.__FISHERAI_CANVAS_CREATE_DUPES__ =
            (guardHolder.__FISHERAI_CANVAS_CREATE_DUPES__ ?? 0) + 1;
          return;
        }
        guard.set(detail.createKey, guardNow);
        if (guard.size > 128) {
          for (const entry of Array.from(guard.entries())) {
            if (guardNow - entry[1] >= 10000) guard.delete(entry[0]);
          }
          while (guard.size > 128) {
            const oldest = guard.keys().next();
            if (oldest.done) break;
            guard.delete(oldest.value);
          }
        }
      }
      const { runtime, setNodes, setSelected } = current();
      /**
       * v1.132：搜索面板建的节点也要带当前项目 id（canvasApplication 挂的全局）。
       * 拿不到就保持 undefined —— 与以前完全一致，不会把节点建坏。
       */
      const projectId =
        (window as unknown as { __FISHERAI_CANVAS_PROJECT_ID__?: string })
          .__FISHERAI_CANVAS_PROJECT_ID__ || undefined;
      (window as { __DSH_NODE_CREATE_CALLS__?: number }).__DSH_NODE_CREATE_CALLS__ =
        ((window as { __DSH_NODE_CREATE_CALLS__?: number }).__DSH_NODE_CREATE_CALLS__ ?? 0) + 1;
      let node = createCanvasNode(runtime, detail.type, { x: point.x, y: point.y }, projectId);
      // dsh-aifisher-canvas v1.87：拖入 .md/.txt 时把正文一起写进去（同一个 updateCanvasNode，
      // 与节点里手改走同一条路）。镜像文本与富文档的一致性由调用方的
      // createTextDocumentPatch 保证 —— 这里只负责贴上去。
      if (detail.textPatch && node.type === 'Text') {
        const applied = updateCanvasNode([node], node.id, detail.textPatch, runtime);
        if (applied[0]) node = applied[0];
      }
      if (detail.comfyMode && node.type === 'ComfyUI') {
        const updated = updateCanvasNode([node], node.id, { comfyMode: detail.comfyMode }, runtime);
        if (updated[0]) node = updated[0];
      }
      // 用户 2026-10-30：「添加节点的时候节点位置不会以鼠标为中心点」—— 以前节点的左上角
      // 直接贴着指针，卡片整个往右下铺开。现在按画布自己的尺寸规则（nodeWidth/nodeHeight，
      // Junction 圆点、文本、ComfyUI 都覆盖）反推左上角，让卡片的**中心**落在指针上。
      const width = nodeWidth(node);
      const height = nodeHeight(node);
      node = { ...node, x: point.x - width / 2, y: point.y - height / 2 };
      (window as { __DSH_NODE_CREATE_CENTER__?: unknown }).__DSH_NODE_CREATE_CENTER__ = {
        type: node.type,
        point: { x: point.x, y: point.y },
        width,
        height,
        x: node.x,
        y: node.y,
      };
      setNodes((nodes) => [...nodes, node]);
      setSelected([node.id]);
      if (detail.place === true) {
        stopPlacement?.();
        stopPlacement = attachPointerPlacement(node.id, current);
      }
    } catch (error) {
      // 静默失败会让用户看到「面板能开、候选能选，但点了不出节点」——
      // 这种「什么都不发生」最难排查，所以这里必须把原因喊出来。
      console.error('[aifisher-canvas] 建节点失败', error);
    }
  };
  window.addEventListener('fisherai:add-canvas-node', listener);
  return () => {
    window.removeEventListener('fisherai:add-canvas-node', listener);
    stopPlacement?.();
    stopPlacement = undefined;
  };
}

/** 画布当前缩放：读 #canvas-viewport-content 的内联 transform（量不到就当 1）。 */
function canvasZoom(): number {
  const transform = document.getElementById('canvas-viewport-content')?.style.transform ?? '';
  const scale = /scale\(\s*([-0-9.eE+]+)\s*\)/.exec(transform);
  const zoom = scale ? Number.parseFloat(scale[1]) : 1;
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

/**
 * 「新建并移动」：把刚建出来的节点挂到鼠标上，下一次左键放下。
 *
 * 为什么按「屏幕位移 ÷ 缩放」而不是每次重算世界坐标：画布自己拖节点就是这么算的
 * （vendor 的 updateNodeDrag：movementX / viewport.zoom），不需要知道画布原点，
 * 中途滚轮缩放也不会跳一下。
 *
 * 为什么放下时要吞掉 pointerdown：用户那一下只是想「确定落点」。传下去会让画布立刻
 * 开始拖这个节点；点在空白处还会把刚建好的选中态清掉。
 */
function attachPointerPlacement(
  id: string,
  current: () => { getNodes: () => CanvasNode[]; setNodes: Setter<CanvasNode[]> },
): () => void {
  const scope = window as unknown as {
    __DSH_NODE_PLACEMENT__?: {
      moves: number;
      flushes: number;
      stops: number;
      zoom: number;
      last: number[];
      log: string[];
    };
  };
  const diag =
    scope.__DSH_NODE_PLACEMENT__ ??
    (scope.__DSH_NODE_PLACEMENT__ = { moves: 0, flushes: 0, stops: 0, zoom: 1, last: [], log: [] });
  const note = (line: string) => {
    diag.log.push(line);
    if (diag.log.length > 40) diag.log.splice(0, diag.log.length - 40);
  };
  note('attach ' + id);
  let lastX: number | null = null;
  let lastY: number | null = null;
  let frame = 0;
  let pendingX = 0;
  let pendingY = 0;

  const flush = () => {
    frame = 0;
    if (pendingX === 0 && pendingY === 0) return;
    const dx = pendingX;
    const dy = pendingY;
    pendingX = 0;
    pendingY = 0;
    diag.flushes += 1;
    note('flush ' + dx + ',' + dy);
    current().setNodes((nodes) =>
      nodes.map((node) => (node.id === id ? { ...node, x: node.x + dx, y: node.y + dy } : node)),
    );
  };

  const onMove = (event: PointerEvent) => {
    diag.moves += 1;
    diag.last = [event.clientX, event.clientY];
    if (lastX === null || lastY === null) {
      // 第一次移动只定基线：落点已经由建节点那一步给过了，不需要再挪一下
      lastX = event.clientX;
      lastY = event.clientY;
      note('baseline ' + event.clientX + ',' + event.clientY);
      return;
    }
    const zoom = canvasZoom();
    diag.zoom = zoom;
    pendingX += (event.clientX - lastX) / zoom;
    pendingY += (event.clientY - lastY) / zoom;
    lastX = event.clientX;
    lastY = event.clientY;
    if (frame === 0) frame = window.requestAnimationFrame(flush);
  };

  const stop = (reason = 'manual') => {
    diag.stops += 1;
    note('stop ' + reason);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('keydown', onKeyDown, true);
    if (frame !== 0) window.cancelAnimationFrame(frame);
    frame = 0;
    pendingX = 0;
    pendingY = 0;
  };

  const onDown = (event: PointerEvent) => {
    if (event.button !== 0) {
      // 右键/中键：结束跟随但**不吞事件**（右键菜单、中键平移要照常工作）
      stop('other-button');
      return;
    }
    const target = event.target;
    const element = target && typeof (target as Element).closest === 'function' ? (target as Element) : null;
    // 点在画布里 → 吞掉（否则会立刻开始拖节点/清选中）；
    // 点在画布外（工具栏、会话栏…）→ 只结束跟随，让那次点击照常生效，不做「死点击」。
    const insideCanvas = !!element?.closest('#canvas-background, .af-canvas-mount');
    stop('down');
    if (insideCanvas) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') stop('escape');
  };

  window.addEventListener('pointermove', onMove, { passive: true });
  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('keydown', onKeyDown, true);
  return stop;
}

function workflowNode(node: CanvasNode | undefined): node is CanvasNode & WorkflowCanvasNodeRecord {
  return node?.type === 'ComfyUI' && node.kind === 'workflow';
}
function eventDetail<T>(event: Event): T {
  return (event as CustomEvent<T>).detail;
}

/** Listeners act on one live store; no side effects run inside React state updaters. */
export function attachWorkflowNodeEvents(
  store: NodeStore,
  runtime: Pick<StateRuntime, 'getWidth' | 'createId'>,
) {
  const frames = new Set<number>();
  const listeners = new Map<string, EventListener>();
  const listen = <T>(name: string, handler: (detail: T) => void) => {
    const listener: EventListener = (event) => handler(eventDetail<T>(event));
    listeners.set(name, listener);
    window.addEventListener(name, listener);
  };
  const capture = (nodes: CanvasNode[], id: string) =>
    window.__FISHERAI_WORKFLOW_NODES__?.captureExample(nodes, id);
  listen<
    | WorkflowCanvasBlueprint
    | {
        blueprint: WorkflowCanvasBlueprint;
        verified?: WorkflowVerifiedCanvasInsertion;
        requestId?: string;
      }
  >('fisherai:add-workflow-node', (detail) => {
    const adapter = window.__FISHERAI_WORKFLOW_NODES__;
    if (!adapter || !detail) return;
    const request = 'blueprint' in detail ? detail : { blueprint: detail };
    const blueprint = request.blueprint;
    if (!blueprint) return;
    const before = store.getNodes();
    const definitionId = blueprint.workflowRef?.definitionId;
    if (definitionId)
      before
        .filter(workflowNode)
        .filter((node) => node.workflowRef?.definitionId === definitionId)
        .some((node) => capture(before, node.id));
    const position = {
      x: before.length
        ? Math.max(...before.map((node) => node.x + runtime.getWidth(node))) + 80
        : 160,
      y: before.length ? Math.min(...before.map((node) => node.y)) : 140,
    };
    const inserted = request.verified
      ? adapter.instantiateVerifiedRun(blueprint, request.verified, position)
      : adapter.instantiateExample(blueprint, position);
    const nodes = inserted.nodes as CanvasNode[];
    if (!nodes.length || nodes.some((node) => before.some((existing) => existing.id === node.id)))
      return;
    const after = [...before, ...nodes];
    store.setNodes(after);
    store.setSelected(inserted.selectedNodeIds);
    const workflow = nodes.find(workflowNode);
    if (workflow) capture(after, workflow.id);
    const frame = requestAnimationFrame(() => {
      frames.delete(frame);
      if (!nodes.every((node) => store.getNodes().some((existing) => existing.id === node.id)))
        return;
      window.dispatchEvent(
        new CustomEvent('fisherai:workflow-canvas-inserted', {
          detail: {
            requestId: request.requestId,
            nodeIds: inserted.selectedNodeIds,
            workflowNodeId: workflow?.id ?? '',
            nodes,
          },
        }),
      );
    });
    frames.add(frame);
  });
  listen<{ nodeId: string; blueprint: WorkflowCanvasBlueprint }>(
    'fisherai:update-workflow-node',
    (detail) => {
      const adapter = window.__FISHERAI_WORKFLOW_NODES__;
      if (!adapter || !detail?.nodeId || !detail.blueprint) return;
      const before = store.getNodes();
      const target = before.find((node) => node.id === detail.nodeId);
      if (!workflowNode(target)) return;
      const updated = adapter.updateNode(target, detail.blueprint);
      store.setNodes(before.map((node) => (node.id === target.id ? updated : node)));
    },
  );
  listen<{ workflowNodeId: string; slotIndex: number; sourceNode: CanvasNode }>(
    'fisherai:add-workflow-input-node',
    (detail) => {
      const adapter = window.__FISHERAI_WORKFLOW_NODES__;
      if (
        !adapter ||
        !detail?.sourceNode?.id ||
        !Number.isInteger(detail.slotIndex) ||
        detail.slotIndex < 0
      )
        return;
      const nodes = store.getNodes(),
        slot = detail.slotIndex;
      const target = nodes.find((node) => node.id === detail.workflowNodeId);
      if (
        !workflowNode(target) ||
        nodes.some((node) => node.id === detail.sourceNode.id) ||
        target.parentIds?.[slot] ||
        !adapter
          .getInputSlots(target)
          .some((input) => input.slotIndex === slot && input.source === 'input-port')
      )
        return;
      const source = installNodeFramework().create({
        ...detail.sourceNode,
        x: target.x - 440,
        y: target.y + slot * (detail.sourceNode.type === 'Upload Audio' ? 240 : 380),
        parentIds: [],
        sourcePortIndices: [],
      }) as CanvasNode;
      if (!adapter.canConnect(target, source, slot, 0)) return;
      const capacity = adapter.getInputCapacity(target);
      const parents = Array.from(
        { length: capacity },
        (_, index) => target.parentIds?.[index] ?? '',
      );
      const ports = Array.from(
        { length: capacity },
        (_, index) => target.sourcePortIndices?.[index] ?? 0,
      );
      parents[slot] = source.id;
      ports[slot] = 0;
      const updated = {
        ...target,
        parentIds: parents,
        sourcePortIndices: ports,
        ...(target.executionState?.status === 'validation-error'
          ? { status: 'idle', executionState: { status: 'idle' as const }, errorMessage: undefined }
          : {}),
      };
      const after = [...nodes.map((node) => (node.id === target.id ? updated : node)), source];
      store.setNodes(after);
      store.setSelected([target.id, source.id]);
      capture(after, target.id);
    },
  );
  listen<{
    sourceNodeId: string;
    runId: string;
    outputs: (WorkflowCanvasOutputValue & { portIndex?: number })[];
  }>('fisherai:add-workflow-output-nodes', (detail) => {
    if (!detail?.sourceNodeId || !detail.runId || !Array.isArray(detail.outputs)) return;
    const nodes = store.getNodes(),
      source = nodes.find((node) => node.id === detail.sourceNodeId);
    if (!workflowNode(source)) return;
    // Replayed results are only accepted for the currently observed workflow run.
    if (source.executionState?.runId !== detail.runId) return;
    const existing = new Set(
      nodes
        .filter(
          (node) =>
            node.workflowSourceRunId === detail.runId && node.parentIds?.includes(source.id),
        )
        .map((node) => node.workflowSourcePortId),
    );
    const created: CanvasNode[] = [];
    for (const output of detail.outputs) {
      if (!output || typeof output.portId !== 'string' || existing.has(output.portId)) continue;
      existing.add(output.portId);
      const type =
        output.mediaKind === 'video'
          ? 'Upload Video'
          : output.mediaKind === 'audio'
            ? 'Upload Audio'
            : ['image', 'mask'].includes(output.mediaKind)
              ? 'Upload Image'
              : 'Text';
      const value =
        typeof output.value === 'string'
          ? output.value
          : output.value === undefined
            ? ''
            : JSON.stringify(output.value, null, 2);
      created.push({
        id: runtime.createId(),
        type,
        x: source.x + runtime.getWidth(source) + 180,
        y: source.y + created.length * 360,
        title: output.label || '工作流结果',
        prompt: value || source.title || '',
        textContent: type === 'Text' ? value : undefined,
        status: 'success',
        progress: 100,
        resultUrl: typeof output.url === 'string' ? output.url : undefined,
        parentIds: [source.id],
        sourcePortIndices: [
          Number.isInteger(output.portIndex) && Number(output.portIndex) >= 0
            ? Number(output.portIndex)
            : 0,
        ],
        workflowSourceRunId: detail.runId,
        workflowSourcePortId: output.portId,
        model: source.title || 'ComfyUI 工作流',
        projectId: source.projectId,
      });
    }
    if (!created.length) return;
    const after = [...nodes, ...created];
    store.setNodes(after);
    store.setSelected(created.map((node) => node.id));
    capture(after, source.id);
  });
  return () => {
    listeners.forEach((listener, name) => window.removeEventListener(name, listener));
    frames.forEach(cancelAnimationFrame);
  };
}

export function useCanvasNodes(hooks: Hooks, runtime: StateRuntime) {
  const [nodes, publishNodes] = hooks.useState<CanvasNode[]>([]);
  const current = hooks.useRef(nodes);
  const [selectedNodeIds, setSelectedNodeIds] = hooks.useState<string[]>([]);
  const setNodes = hooks.useCallback<Setter<CanvasNode[]>>((update) => {
    const next = typeof update === 'function' ? update(current.current) : update;
    current.current = next;
    publishNodes(next);
  }, []);
  const getNodes = hooks.useCallback(() => current.current, []);
  const operations = createNodeOperations({ nodes, setNodes, setSelectedNodeIds }, runtime);
  const menu = createNodeMenuOperations(
    { nodes, setNodes, setSelectedNodeIds, ...operations },
    runtime,
  );
  const layout = runtime.layout({ nodes, setNodes, selectedNodeIds });
  const getWidth = runtime.getWidth,
    createId = runtime.createId;
  hooks.useEffect(
    () =>
      attachWorkflowNodeEvents(
        { getNodes, setNodes, setSelected: setSelectedNodeIds },
        { getWidth, createId },
      ),
    [getNodes, setNodes, getWidth, createId],
  );
  // dsh-aifisher-canvas 追加：节点搜索面板（Shift+A）的「按类型建节点」出口。
  // 只在挂载时装一次监听器，runtime/store 走 ref 读最新值 —— 依赖数组写它们会让
  // effect 每次渲染都重装（中间有一小段没监听器的空档，事件正好落在里面就静默丢失）。
  // v1.132：建节点时把「当前项目 id」带上 —— 以前传的是 undefined，搜索面板建出来的
  // 节点没有 projectId（仿色这类需要项目的节点点了就报「三个都要给」，用户 2026-12-12 撞到）。
  // 这个 hook 够不着 workflowId，项目 id 由 canvasApplication 挂到 window 上（见 3.11 段）。
  const nodeCreateRef = hooks.useRef({ runtime, getNodes, setNodes, setSelected: setSelectedNodeIds });
  nodeCreateRef.current = { runtime, getNodes, setNodes, setSelected: setSelectedNodeIds };
  hooks.useEffect(
    () => attachCanvasNodeCreateBridge(() => nodeCreateRef.current),
    [],
  );
  const selectedId = selectedNodeIds.length === 1 ? selectedNodeIds[0] : undefined;
  const networkUrl = nodes.find((node) => node.id === selectedId)?.networkUrl;
  hooks.useEffect(() => {
    if (!selectedId || typeof networkUrl !== 'string' || !networkUrl) return;
    const controller = new AbortController();
    void fetch('/api/aifisher/canvas/verify-tos-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ networkUrl }),
      signal: controller.signal,
    })
      .then(async (response) => (response.ok ? response.json() : null))
      .then((result) => {
        if (!controller.signal.aborted && result?.exists === false)
          setNodes((latest) =>
            latest.map((node) =>
              node.id === selectedId && node.networkUrl === networkUrl
                ? { ...node, networkUrl: undefined }
                : node,
            ),
          );
      })
      .catch(() => {
        /* Verification failure is not evidence that an asset has expired. */
      });
    return () => controller.abort();
  }, [selectedId, networkUrl, setNodes]);
  return {
    nodes,
    setNodes,
    getNodes,
    selectedNodeIds,
    configureAgentNode: (nodes: CanvasNode[], id: string, patch: Partial<CanvasNode>) => updateCanvasNode(nodes, id, patch, runtime),
    createAgentNode: (type: string, point: { x: number; y: number }, projectId: string) => createCanvasNode(runtime, type, point, projectId),
    connectAgentNodes: (nodes: CanvasNode[], sourceId: string, targetId: string, sourcePort?: number) => connectNewCanvasNode(nodes, sourceId, targetId, runtime, sourcePort),
    setSelectedNodeIds,
    ...operations,
    ...menu,
    ...layout,
    clearSelection: () => setSelectedNodeIds([]),
  };
}
