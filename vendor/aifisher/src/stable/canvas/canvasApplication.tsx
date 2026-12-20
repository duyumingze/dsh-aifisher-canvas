import type { CanvasNode } from '../nodes/canvasNodeOperations';
import { alignCanvasDrag } from './canvasAlignment';
import type { CanvasGroup } from './canvasGroups';
import type { CanvasNodeFrame, SelectionResizeHandle } from './canvasEditing';
import type * as ReactTypes from 'react';
import type { Runtime, Dependencies } from './canvasApplicationDependencies';
import type { CanvasContextMenuState } from './canvasContextActions';
import { useCanvasAssetInsertion } from './canvasAssetInsertion';
import { createImageAngleDraft } from '../media/imageAngleDraft';
import type { ImageAngle } from '../prompt/imageAngle';
import { createCanvasSceneProjector, canvasVisibleScene } from './canvasSceneData';
import { applyCanvasPromptProposal } from '../agent/canvasPromptProposal';
import type { PromptProposal } from '../agent/codexClient';
import { flushSync } from 'react-dom';
import { createCanvasCreationControl } from '../agent/canvasCreationControl';
import { createCanvasProjectControl } from '../agent/canvasProjectControl';
import { createCanvasTaskControl } from '../agent/canvasTaskControl';
import { createCanvasMediaControl } from '../agent/canvasMediaControl';
import { createCanvasExternalClient } from '../agent/canvasExternalClient';
import { createCanvasWorkflowControl } from '../agent/canvasWorkflowControl';
import { createCanvasProductControl } from '../agent/canvasProductControl';
import { requestWorkflowNodeRun } from '../local/workflowNodeSession';
import { createGenerationPlanClient } from '../agent/generationPlanClient';
import { createCanvasBudgetControl } from '../agent/canvasBudgetControl';
import { createCanvasControlExecutor } from '../agent/canvasControlExecutor';
import { createCanvasAssetControl } from '../agent/canvasAssetControl';
import { projectArchiveRestoreRequest } from '../desktop/localFileUpload';
import {
  useCanvasPageEvents,
  useCanvasDeferredFrame,
  useCanvasSurfaceSize,
} from './canvasApplicationEvents';
export function CanvasApplication(React: Runtime, dependencies: Dependencies) {
  const {
    usePanels,
    useTitle,
    useViewport,
    useNodes,
    useConnections,
    useDrag,
    useResize,
    useMarquee,
    useGroups,
    useEdgePan,
    useHistory,
    useWorkflow,
    useLocalUser,
    userColorForId,
    NodeStatus,
    useGeneration,
    useSnapshots,
    useAudioTrim,
    NodeType,
    useTextActions,
    useLocalWorkflows,
    useAssets,
    usePresets,
    useCommands,
    useAutoSave,
    useVideoResults,
    useImageResults,
    useContextMenu,
    media,
    getNodeWidth,
    getNodeHeight,
    createId,
    textForNode,
    Projects,
    Settings,
    Header,
    Sidebar,
    Scene,
    Controls,
    SidePanels,
    Overlays,
    Annotation,
    Crop,
    Resize,
  } = dependencies;
  const session = window.__FISHERAI_CANVAS_SESSION__,
    navigationRef = React.useRef(0),
    mountedRef = React.useRef(true),
    [view, setView] = React.useState('dashboard'),
    [folderId, setFolderId] = React.useState<string | null>(null),
    [contextMenu, setContextMenu] = React.useState<CanvasContextMenuState>({
      isOpen: false,
      x: 0,
      y: 0,
      type: 'global',
    }),
    [showGridSlider, setShowGridSlider] = React.useState(false),
    [gridColumns, setGridColumns] = React.useState(3),
    [isCompact, setCompact] = React.useState(false),
    [isMinimapOpen, setMinimapOpen] = React.useState(true),
    [minimapWidth, setMinimapWidth] = React.useState(250),
    [chatPanelWidth, setChatPanelWidth] = React.useState(400),
    [settingsOpen, setSettingsOpen] = React.useState(false),
    [savedAt, setSavedAt] = React.useState<number | null | undefined>(void 0),
    [savedBy, setSavedBy] = React.useState('用户-'),
    [savedRevision, setSavedRevision] = React.useState<number | null>(null),
    zoomControlsRef = React.useRef<HTMLDivElement | null>(null),
    pointerRef = React.useRef<{
      x: number;
      y: number;
    } | null>(null),
    projectFileRef = React.useRef<HTMLInputElement | null>(null),
    mergeProjectFileRef = React.useRef<HTMLInputElement | null>(null);

  const {
      isHistoryPanelOpen,
      historyPanelY,
      handleHistoryClick,
      closeHistoryPanel,
      expandedImageUrl,
      expandedComparePayload,
      expandedCompositePayload,
      handleExpandImage,
      handleOpenCompare,
      handleOpenComposite,
      handleCloseExpand,
      handleCloseCompare,
      handleCloseComposite,
      isChatOpen,
      toggleChat,
      closeChat,
      isAssetLibraryOpen,
      assetLibraryY,
      assetLibraryVariant,
      handleAssetsClick,
      closeAssetLibrary,
      openAssetLibraryModal,
      isWorkflowPresetPanelOpen,
      workflowPresetPanelY,
      closeWorkflowPresetPanel,
      isDraggingNodeToChat,
      handleNodeDragStart,
      handleNodeDragEnd,
      annotatingNodeId,
      handleStartAnnotation,
      handleCloseAnnotation,
      cropNodeId,
      imageEditorMode,
      handleStartCrop,
      handleCloseCrop,
      resizeNodeId,
      handleStartResize,
      handleCloseResize,
    } = usePanels(),
    [batchConnecting, setBatchConnecting] = React.useState(false),
    selectedCoverRef = React.useRef<string | null>(null),
    newProjectPendingRef = React.useRef(false);
  const {
      canvasTitle,
      setCanvasTitle,
      isEditingTitle,
      setIsEditingTitle,
      editingTitleValue,
      setEditingTitleValue,
      canvasTitleInputRef,
    } = useTitle(),
    { viewport, setViewport, canvasRef, handleWheel, handleSliderZoom, focusOnNodes } =
      useViewport(),
    onCanvasWheel = (ke: ReactTypes.WheelEvent<HTMLDivElement>) => {
      handleWheel(ke);
    },
    {
      nodes,
      setNodes,
      getNodes,
      createAgentNode,
      configureAgentNode,
      connectAgentNodes,
      selectedNodeIds,
      setSelectedNodeIds,
      updateNode,
      deleteNodes,
      clearSelection,
      handleSelectTypeFromMenu,
      autoAlignNodes,
      gridLayoutNodes,
    } = useNodes(),
    focusNodes = React.useCallback(
      (FisherIds: readonly string[]) => focusOnNodes(getNodes(), FisherIds),
      [focusOnNodes, getNodes],
    );

  const {
      isDraggingConnection,
      isPendingConnection,
      connectionStart,
      tempConnectionEnd,
      hoveredNodeId: connectionHoveredNodeId,
      hoveredSide,
      hoveredPortIndex,
      isInvalidHover,
      selectedConnection,
      setSelectedConnection,
      pendingBatchSourceNodeIds,
      handleConnectorPointerDown,
      updateConnectionDrag,
      completeConnectionDrag,
      connectMany,
      cancelConnectionDrag,
      handleEdgeClick,
      deleteSelectedConnection,
    } = useConnections(),
    {
      handleNodePointerDown,
      updateNodeDrag,
      endNodeDrag,
      startPanning,
      updatePanning,
      endPanning,
      isDragging,
      isPanning,
      releasePointerCapture,
    } = useDrag(),
    {
      isResizing,
      handleResizeStart,
      handleSelectionResizeStart: startSelectionResize,
      updateNodeResize,
      endNodeResize,
    } = useResize(),
    {
      selectionBox,
      isSelecting,
      startSelection,
      updateSelection,
      endSelection,
      clearSelectionBox,
    } = useMarquee(),
    {
      groups,
      setGroups,
      getGroups,
      groupNodes,
      ungroupNodes,
      cleanupInvalidGroups,
      getCommonGroup,
      renameGroup,
    } = useGroups(),
    { updatePointerPos } = useEdgePan({
      canvasRef,
      isDragging,
      isDraggingConnection,
      isSelecting,
      viewport,
      setViewport,
      setNodes,
      selectedNodeIds,
    }),
    {
      undo: undoHistory,
      redo: redoHistory,
      pushHistory,
      reset,
      canUndo,
      canRedo,
    } = useHistory({ nodes, groups }, 50);

  const {
      workflowId,
      isWorkflowPanelOpen,
      workflowPanelY,
      handleSaveWorkflow,
      handleLoadWorkflow,
      closeWorkflowPanel,
      resetWorkflowId,
      getWorkflowEpoch,
      importDocument,
      useProjectFiles,
      useSaveFeedback,
    } = useWorkflow({
      nodes,
      groups,
      viewport,
      canvasTitle,
      isMinimapOpen,
      setNodes,
      setGroups,
      setSelectedNodeIds,
      setCanvasTitle,
      setEditingTitleValue,
      setViewport,
      setIsMinimapOpen: setMinimapOpen,
      onPanelOpen: () => {
        closeHistoryPanel();
        closeAssetLibrary();
        closeWorkflowPresetPanel();
      },
    }),
    activeProjectId = view === 'canvas' ? workflowId : null;

  // The source-owned canvas remains the only node store and save/history owner.
  const dramaBridge = window.__FISHERAI_DRAMA_BRIDGE__;
  const dramaDocumentEpoch = getWorkflowEpoch();
  React.useLayoutEffect(() => {
    dramaBridge?.setProject(activeProjectId);
    return () => dramaBridge?.clearProject(activeProjectId);
  }, [dramaBridge, activeProjectId, dramaDocumentEpoch]);
  React.useLayoutEffect(
    () =>
      dramaBridge?.bind(
        nodes,
        (transform) => {
          setNodes((current) => {
            const next = transform(current);
            if (!next.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y)))
              throw new Error('文戏节点坐标无效，未写入画布。');
            return next as CanvasNode[];
          });
        },
        setSelectedNodeIds,
      ),
    [dramaBridge, nodes, setNodes, setSelectedNodeIds, dramaDocumentEpoch],
  );

  const deferFrame = useCanvasDeferredFrame(React, view === 'canvas', getWorkflowEpoch);
  const windowSize = useCanvasSurfaceSize(React, canvasRef, view, getWorkflowEpoch());

  const {
      id: localUserId,
      no: localUserNo,
      name: localUserName,
      setName: setLocalUserName,
    } = useLocalUser(),
    userColor = React.useMemo(
      () => userColorForId(localUserId || localUserNo),
      [localUserId, localUserNo, userColorForId],
    ),
    [dirty, setDirty] = React.useState(false),
    hasUnsavedChanges = dirty,
    firstEditRef = React.useRef(true),
    observedContentRef = React.useRef({ nodes, groups, title: canvasTitle }),
    loadingCountRef = React.useRef(0),
    resultCountRef = React.useRef(0),
    applyingDocumentRef = React.useRef(false);

  // History commits record edits; only explicit navigation restores a snapshot.
  const restoreHistory = (snapshot: { nodes: CanvasNode[]; groups: CanvasGroup[] } | null) => {
    if (!snapshot) return;
    applyingDocumentRef.current = true;
    setNodes(snapshot.nodes);
    setGroups(snapshot.groups);
    setDirty(true);
  };
  const undo = () => restoreHistory(undoHistory());
  const redo = () => restoreHistory(redoHistory());
  const controlRuntime = React.useRef<Parameters<typeof createCanvasControlExecutor>[0]>(
    () => null,
  );
  const documentEpoch = getWorkflowEpoch();
  controlRuntime.current = () =>
    view === 'canvas' &&
    workflowId &&
    mountedRef.current &&
    !isDragging &&
    !isResizing &&
    !isDraggingConnection &&
    !isSelecting
      ? {
          projectId: workflowId,
          snapshot: () => ({ nodes: getNodes(), groups: getGroups() }),
          create: createAgentNode,
          configure: configureAgentNode,
          connect: connectAgentNodes,
          measure: (node) => ({ width: getNodeWidth(node), height: getNodeHeight(node) }),
          selection: () => selectedNodeIds,
          focus: (ids) => {
            setSelectedNodeIds(ids);
            focusOnNodes(getNodes(), ids);
          },
          commit: (before, after) => {
            flushSync(() => {
              pushHistory(before);
              applyingDocumentRef.current = true;
              setNodes(after.nodes);
              setGroups(after.groups);
              pushHistory(after);
              setDirty(true);
            });
          },
        }
      : null;
  const creationRuntime = React.useRef<Parameters<typeof createCanvasCreationControl>[1]>(
    () => null,
  );
  creationRuntime.current = () =>
    view === 'canvas' && workflowId && mountedRef.current
      ? {
          projectId: workflowId,
          nodes: getNodes,
          generate: (id, authorization) => handleGenerate(id, authorization),
        }
      : null;
  const canvasExecutor = React.useMemo(
    () =>
      createCanvasControlExecutor(() =>
        getWorkflowEpoch() === documentEpoch ? controlRuntime.current() : null,
      ),
    [documentEpoch, getWorkflowEpoch],
  );
  const canvasCreation = React.useMemo(
    () =>
      createCanvasCreationControl(
        createCanvasWorkflowControl(
          createCanvasMediaControl(createCanvasAssetControl(canvasExecutor), canvasExecutor, () =>
            getWorkflowEpoch() === documentEpoch ? creationRuntime.current() : null,
          ),
          canvasExecutor,
          () => (getWorkflowEpoch() === documentEpoch ? creationRuntime.current() : null),
        ),
        () => (getWorkflowEpoch() === documentEpoch ? creationRuntime.current() : null),
        globalThis.fetch,
        createGenerationPlanClient(),
      ),
    [canvasExecutor, documentEpoch, getWorkflowEpoch],
  );
  React.useEffect(() => {
    if (activeProjectId) void canvasCreation.restore(activeProjectId).catch(() => {});
  }, [activeProjectId, canvasCreation]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.58
  // 生成批次的确认 UI 在 DSH 版里被压掉了（上游那块卡在 canvasAgentPanel 里）。
  // 把控制器挂到 window，由 src/canvas-ui/canvas/CanvasGenerationBatches.tsx 画确认卡。
  // 只暴露对象，不新增任何 canvas 协议动作 —— approve 仍然只有页面里的 UI 能调。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_GENERATION_BATCHES__?: typeof canvasCreation;
    };
    holder.__FISHERAI_CANVAS_GENERATION_BATCHES__ = canvasCreation;
    return () => {
      if (holder.__FISHERAI_CANVAS_GENERATION_BATCHES__ === canvasCreation) {
        holder.__FISHERAI_CANVAS_GENERATION_BATCHES__ = undefined;
      }
    };
  }, [canvasCreation]);
  const projectRuntime = React.useRef<Parameters<typeof createCanvasProjectControl>[1]>(() => null);
  const canvasProjects = React.useMemo(
    () =>
      createCanvasProjectControl(canvasCreation.control, () =>
        getWorkflowEpoch() === documentEpoch ? projectRuntime.current() : null,
      ),
    [canvasCreation, documentEpoch, getWorkflowEpoch],
  );
  const taskControl = React.useMemo(
    () =>
      createCanvasTaskControl(canvasProjects.control, () =>
        getWorkflowEpoch() === documentEpoch ? creationRuntime.current() : null,
      ),
    [canvasProjects, documentEpoch, getWorkflowEpoch],
  );
  const canvasBudgets = React.useMemo(
    () =>
      createCanvasBudgetControl(taskControl, canvasCreation, () =>
        getWorkflowEpoch() === documentEpoch ? creationRuntime.current() : null,
      ),
    [taskControl, canvasCreation, documentEpoch, getWorkflowEpoch],
  );
  React.useEffect(() => {
    if (activeProjectId) void canvasBudgets.refresh(activeProjectId);
  }, [activeProjectId, canvasBudgets]);
  const productRuntime = React.useRef<Parameters<typeof createCanvasProductControl>[1]>(() => null);
  const canvasProducts = React.useMemo(
    () =>
      createCanvasProductControl(canvasBudgets.control, () =>
        getWorkflowEpoch() === documentEpoch ? productRuntime.current() : null,
      ),
    [canvasBudgets, documentEpoch, getWorkflowEpoch],
  );
  const canvasExternal = React.useMemo(
    () =>
      activeProjectId
        ? createCanvasExternalClient(
            activeProjectId,
            canvasProducts.control,
            globalThis.fetch,
            (sessionId) => {
              canvasCreation.cancelSession(sessionId);
              canvasProjects.cancelSession(sessionId);
              canvasProducts.cancelSession(sessionId);
              void canvasBudgets.refresh(activeProjectId);
            },
          )
        : undefined,
    [activeProjectId, canvasProducts, canvasCreation, canvasProjects, canvasBudgets],
  );
  const canvasControl = canvasExternal?.control || canvasProducts.control;
  React.useEffect(() => {
    if (canvasExternal) void canvasExternal.start();
    return () => canvasExternal?.stop();
  }, [canvasExternal]);
  const save = useSaveFeedback({
      enabled: view === 'canvas',
      getWorkflowEpoch,
      getNodes,
      getSelectedCoverId: () => selectedCoverRef.current,
      folderId,
      userNo: localUserNo,
      saveWorkflow: handleSaveWorkflow,
      setDirty,
      setSavedAt,
      setSavedBy,
      setSavedRevision,
    }),
    saveManually = React.useCallback(async () => {
      await save({ manual: true });
    }, [save]),
    loadProject = React.useCallback(
      async (ke: string) => {
        const intent = ++navigationRef.current;
        applyingDocumentRef.current = true;
        const st = await handleLoadWorkflow(ke);
        if (!mountedRef.current || intent !== navigationRef.current) return null;
        if (st) {
          const ot = st.nodes || [];
          reset({ nodes: ot, groups: st.groups || [] });
          loadingCountRef.current = ot.filter((Ge) => Ge.status === NodeStatus.LOADING).length;
          resultCountRef.current = ot.filter(
            (Ge) => Ge.status === NodeStatus.SUCCESS && Ge.resultUrl,
          ).length;
          setSavedAt(st.lastSavedAt);
          setSavedBy(st.lastSavedBy || '用户-');
          setSavedRevision(typeof st.revision == 'number' ? st.revision : null);
        }
        return (st && setDirty(false), st);
      },
      [handleLoadWorkflow, reset, NodeStatus],
    ),
    { handleGenerate } = useGeneration({
      nodes,
      getNodes,
      projectId: workflowId || undefined,
      enabled: view === 'canvas',
      updateNode,
    }),
    { handleVideoSnapshot, handleVideoFirstLastSnapshot } = useSnapshots({
      nodes,
      getNodes,
      enabled: view === 'canvas',
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
    }),
    { handleAudioTrim } = useAudioTrim({
      nodes,
      getNodes,
      enabled: view === 'canvas',
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
    });

  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.39
  // 扩图桥：先把原图画成一张「扩图画面」存进素材库，再落两张节点
  //   ①「扩图画面」= 真实图片（Upload Image），原图按目标比例/九宫格位置摆好，其余留白；
  //   ②「扩图 · 比例」= 空生成节点（提示词已填、模型 = 用户通道模型、status=idle），
  //      参考图连的是那张扩图画面。
  // 像素由装配层画（window.__FISHERAI_OUTPAINT__.prepare，见 src/client/canvas/bootstrap.ts），
  // 算法在 src/canvas-ui/canvas/CanvasOutpaint.ts；这个 effect 只负责「存图 + setNodes 那一层」，
  // 因为只有 canvasApplication 够得着 createAgentNode / setNodes。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_OUTPAINT__?: {
        create(
          sourceId: string,
          options?: { ratio?: string; anchor?: string; content?: string },
        ): Promise<{
          ok: boolean;
          id?: string;
          compositeId?: string;
          url?: string;
          prompt?: string;
          model?: string;
          error?: string;
        }>;
      };
    };
    const bridge = {
      async create(
        sourceId: string,
        options?: { ratio?: string; anchor?: string; content?: string },
      ) {
        if (!workflowId || view !== 'canvas') return { ok: false, error: '请先打开项目。' };
        const source = getNodes().find((node) => node.id === sourceId);
        if (!source) return { ok: false, error: '找不到这张图片，请刷新后重试。' };
        const builder = (window as unknown as {
          __FISHERAI_OUTPAINT__?: {
            prepare(
              node: unknown,
              options?: { ratio?: string; anchor?: string; content?: string },
            ): Promise<{
              dataUrl: string;
              plan: {
                compositePatch: Record<string, unknown>;
                draftPatch: Record<string, unknown>;
                positions: {
                  composite: { x: number; y: number };
                  draft: { x: number; y: number };
                };
              };
            }>;
          };
        }).__FISHERAI_OUTPAINT__;
        if (!builder || typeof builder.prepare !== 'function')
          return { ok: false, error: '扩图模块还没装配好，请刷新页面后重试。' };
        let prepared: Awaited<ReturnType<typeof builder.prepare>>;
        try {
          prepared = await builder.prepare(source, options);
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : '生成扩图画面失败。',
          };
        }
        if (!prepared || typeof prepared.dataUrl !== 'string' || !prepared.plan)
          return { ok: false, error: '扩图画面没画出来，请重试。' };
        // 「扩图画面」先落素材库：借的是 host 现成的 dataURL 落盘接口（与图片标注同一条）。
        const localSource =
          typeof source.resultUrl === 'string' &&
          source.resultUrl.startsWith('/api/aifisher/canvas/media/')
            ? source.resultUrl
            : undefined;
        let assetUrl = '';
        try {
          const response = await fetch('/api/aifisher/canvas/media/images/annotation', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectId: workflowId,
              dataUrl: prepared.dataUrl,
              sourceUrl: localSource,
              mode: 'draw',
            }),
          });
          const body = (await response.json()) as { asset?: { url?: unknown }; error?: unknown };
          if (!response.ok) {
            throw new Error(typeof body?.error === 'string' ? body.error : '扩图画面保存失败。');
          }
          assetUrl = typeof body?.asset?.url === 'string' ? body.asset.url : '';
          if (!assetUrl) throw new Error('素材库没有返回扩图画面的地址。');
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : '扩图画面保存失败。' };
        }
        // 两张节点：先「扩图画面」，再「扩图 · 比例」（空图，生成留给用户在节点上点）。
        const composite = createAgentNode(
          'Upload Image',
          prepared.plan.positions.composite,
          workflowId,
        );
        const compositeWidth = Number((composite as unknown as { width?: unknown }).width);
        const draftPoint = {
          x:
            Number(prepared.plan.positions.composite.x) +
            (Number.isFinite(compositeWidth) && compositeWidth > 0 ? compositeWidth : 360) +
            80,
          y: Number(prepared.plan.positions.composite.y),
        };
        const draft = createAgentNode('Image', draftPoint, workflowId);
        let next = configureAgentNode([...getNodes(), composite], composite.id, {
          ...prepared.plan.compositePatch,
          resultUrl: assetUrl,
          resultUrls: [assetUrl],
        } as never);
        next = configureAgentNode([...next, draft], draft.id, prepared.plan.draftPatch as never);
        next = connectAgentNodes(next, composite.id, draft.id);
        const connected = next.find((node) => node.id === draft.id);
        if (!connected || !(connected.parentIds ?? []).includes(composite.id))
          return {
            ok: false,
            error: '当前图像模型不支持参考图：请先在模型下拉里选一个支持图生图的模型。',
          };
        flushSync(() => {
          setNodes(next);
          setSelectedNodeIds([draft.id]);
        });
        return {
          ok: true,
          id: draft.id,
          compositeId: composite.id,
          url: assetUrl,
          prompt: String(prepared.plan.draftPatch.prompt ?? ''),
          model: String(prepared.plan.draftPatch.imageModel ?? ''),
        };
      },
    };
    holder.__FISHERAI_CANVAS_OUTPAINT__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_OUTPAINT__ === bridge)
        holder.__FISHERAI_CANVAS_OUTPAINT__ = undefined;
    };
  }, [
    workflowId,
    view,
    createAgentNode,
    configureAgentNode,
    connectAgentNodes,
    getNodes,
    setNodes,
    setSelectedNodeIds,
  ]);
  const agentReferences = React.useMemo(
      () =>
        isChatOpen
          ? nodes
              .filter(
                (ke) =>
                  selectedNodeIds.includes(ke.id) &&
                  [
                    'image',
                    'upload image',
                    'video',
                    'upload video',
                    'audio',
                    'upload audio',
                  ].includes(String(ke.type).toLowerCase()) &&
                  typeof ke.resultUrl == 'string' &&
                  ke.resultUrl.length > 0,
              )
              .map((ke) => ({
                nodeId: ke.id,
                url: ke.resultUrl,
                type: String(ke.type).toLowerCase().includes('video')
                  ? 'video'
                  : String(ke.type).toLowerCase().includes('audio')
                    ? 'audio'
                    : 'image',
              }))
          : [],
      [isChatOpen, nodes, selectedNodeIds],
    ),
    clearCanvas = () => {
      applyingDocumentRef.current = true;
      setNodes([]);
      setGroups([]);
      setSelectedNodeIds([]);
      setCanvasTitle('Untitled');
      setEditingTitleValue('Untitled');
      resetWorkflowId();
      selectedCoverRef.current = null;
      setSavedAt(undefined);
      setSavedRevision(null);
      setSavedBy('用户-');
      reset({ nodes: [], groups: [] });
      setDirty(false);
    },
    { handleWriteContent, handleTextToVideo, handleTextToImage } = useTextActions({
      nodes,
      getNodes,
      enabled: view === 'canvas',
      projectId: workflowId || undefined,
      updateNode,
      setNodes,
      setSelectedNodeIds,
    }),
    { handleMiniMaxH3T2VAGenerate } = useLocalWorkflows({
      nodes,
      getNodes,
      enabled: view === 'canvas',
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
    });
  const {
      isCreateAssetModalOpen,
      setIsCreateAssetModalOpen,
      nodeToSnapshot,
      assetCategories,
      handleOpenCreateAsset,
      handleSaveAssetToLibrary,
      handleContextUpload,
      handleClipboardImagePaste,
      handleReplaceMedia,
    } = useAssets({
      nodes,
      getNodes,
      enabled: view === 'canvas',
      viewport,
      contextMenu,
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
    }),
    {
      isCreateWorkflowPresetModalOpen,
      setIsCreateWorkflowPresetModalOpen,
      workflowPresetCoverUrl,
      workflowPresetCategories,
      workflowPresetDefaultName,
      canCreateWorkflowPreset,
      handleOpenCreateWorkflowPreset,
      handleSaveWorkflowPreset,
      handleImportWorkflowPreset,
    } = usePresets({
      nodes,
      getNodes,
      enabled: view === 'canvas',
      selectedNodeIds,
      viewport,
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
      closeWorkflowPresetPanel,
    }),
    { handleCopy, handlePaste, hasCopiedNodes } = useCommands({
      nodes,
      viewport,
      selectedNodeIds,
      selectedConnection,
      setNodes,
      setSelectedNodeIds,
      setContextMenu,
      deleteNodes,
      deleteSelectedConnection,
      clearSelection,
      clearSelectionBox,
      undo,
      redo,
      autoAlignNodes,
      handleSaveWorkflow: saveManually,
      focusOnNodes,
      groupSelectedNodes: (ke: string[]) => {
        if (ke.length > 0) {
          groupNodes(ke, nodes, setNodes);
        }
      },
      // G 抓取移动结束时把位置推进撤销栈（Ctrl+Z 能撤）
      pushHistory: () => {
        pushHistory();
      },
    });
  useAutoSave({
    isDirty: dirty,
    nodes,
    groups,
    title: canvasTitle,
    documentId: workflowId,
    enabled: view === 'canvas',
    onSave: () => save({ reportFailure: true }),
    hasActiveOperations: nodes.some((node) => node.status === NodeStatus.LOADING),
    interval: 5e3,
  });
  useVideoResults({ nodes, updateNode });

  useImageResults({ nodes, updateNode });
  useCanvasPageEvents(React, {
    enabled: view === 'canvas',
    canvasRef,
    pointer: pointerRef,
    hasCopiedNodes,
    paste: handlePaste,
    upload: handleClipboardImagePaste,
  });
  const {
      handleDoubleClick,
      handleGlobalContextMenu,
      handleAddNext,
      handleNodeContextMenu,
      handleContextMenuCreateAsset,
      handleContextMenuCreateWorkflowPreset,
      handleContextMenuSelect,
      handleToolbarAdd,
    } = useContextMenu({
      nodes,
      selectedNodeIds,
      viewport,
      projectId: workflowId || undefined,
      contextMenu,
      setContextMenu,
      handleOpenCreateAsset,
      handleOpenCreateWorkflowPreset,
      handleSelectTypeFromMenu,
      onCancelConnection: cancelConnectionDrag,
    }),
    openHistory = React.useCallback(
      (ke: ReactTypes.MouseEvent<HTMLButtonElement>) => {
        handleHistoryClick(ke, closeWorkflowPanel);
      },
      [handleHistoryClick, closeWorkflowPanel],
    ),
    openAssets = React.useCallback(
      (ke: ReactTypes.MouseEvent<HTMLButtonElement>) => {
        handleAssetsClick(ke, closeWorkflowPanel);
      },
      [handleAssetsClick, closeWorkflowPanel],
    ),
    openAssetsModal = React.useCallback(() => {
      openAssetLibraryModal(contextMenu.y, closeWorkflowPanel);
    }, [openAssetLibraryModal, contextMenu.y, closeWorkflowPanel]),
    replaceMedia = handleReplaceMedia,
    createCollage = media.useCanvasCollage(React, {
      nodes,
      getNodes,
      enabled: view === 'canvas',
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
      selectedNodeIds,
      getNodeWidth,
      getNodeHeight,
    }),
    { selectHistoryAsset, importLibraryAsset } = useCanvasAssetInsertion(React, {
      enabled: view === 'canvas',
      getWorkflowEpoch,
      projectId: workflowId || undefined,
      viewport,
      canvasRef,
      setNodes,
      closeHistory: closeHistoryPanel,
      closeLibrary: closeAssetLibrary,
    });

  projectRuntime.current = () =>
    view === 'canvas' && workflowId && mountedRef.current
      ? {
          projectId: workflowId,
          folderId,
          save: async () => {
            const receipt = await save({ manual: true, reportFailure: true });
            return !!receipt && receipt.unchanged !== false;
          },
          rename: async (title) => {
            flushSync(() => {
              setCanvasTitle(title);
              setEditingTitleValue(title);
              setDirty(true);
            });
            const receipt = await save({ manual: true, reportFailure: true });
            return !!receipt && receipt.unchanged !== false;
          },
          move: (id) => flushSync(() => setFolderId(id)),
          open: (id) => openProject(id),
          exit: () => backToProjects(),
          importFile: () => chooseProjectFile(),
          download: (id) => {
            const link = document.createElement('a');
            link.href = `/api/aifisher/canvas/workflows/${encodeURIComponent(id)}/backup`;
            link.download = '';
            link.click();
          },
        }
      : null;
  productRuntime.current = () =>
    view === 'canvas' && workflowId && mountedRef.current
      ? {
          projectId: workflowId,
          async invoke(operation, nodeId) {
            const node = nodeId ? getNodes().find((item) => item.id === nodeId) : undefined;
            if (nodeId && (!node || node.status === 'loading')) throw Error('节点不可用');
            if (operation === 'workflowManager') {
              window.dispatchEvent(new CustomEvent('fisherai:open-workflow-library'));
              return;
            }
            if (operation === 'upload' || operation === 'replace') {
              const input = document.createElement('input'),
                epoch = getWorkflowEpoch();
              input.type = 'file';
              input.accept = 'image/*,video/*,audio/*';
              input.multiple = operation === 'upload';
              input.onchange = () => {
                const files = input.files;
                input.remove();
                if (getWorkflowEpoch() !== epoch || !files?.length) return;
                if (nodeId) void handleReplaceMedia(nodeId, files[0]);
                else void handleContextUpload(files);
              };
              input.oncancel = () => input.remove();
              input.hidden = true;
              document.body.append(input);
              input.click();
              return;
            }
            if (!node) throw Error('节点不存在');
            if (operation === 'saveAsset') {
              handleOpenCreateAsset(node.id);
              return;
            }
            if (operation === 'resize') {
              handleStartResize(node.id);
              return;
            }
            if (operation === 'download') {
              if (typeof node.resultUrl !== 'string' || !window.__FISHERAI_MEDIA_DOWNLOAD__)
                throw Error('素材不可用');
              const extension = node.type.includes('Video')
                ? 'mp4'
                : node.type.includes('Audio')
                  ? 'mp3'
                  : 'png';
              const result = await window.__FISHERAI_MEDIA_DOWNLOAD__.download(
                node,
                node.resultUrl,
                extension,
              );
              if (result?.status === 'failed') throw Error('下载失败');
              return;
            }
            if (operation === 'runWorkflow') {
              if (node.kind !== 'workflow') throw Error('不是执行工作流');
              const epoch = getWorkflowEpoch();
              const configuration = () => {
                const current = getNodes().find((item) => item.id === node.id);
                return JSON.stringify([
                  current?.parameterValues,
                  current?.parentIds,
                  current?.sourcePortIndices,
                  current?.workflowRef,
                  current?.canvasNodeHash,
                  current?.runningHubInstanceType,
                  getNodes().filter((item) => current?.parentIds?.includes(item.id)),
                ]);
              };
              const expected = configuration();
              const authorized = () =>
                mountedRef.current && getWorkflowEpoch() === epoch && configuration() === expected;
              flushSync(() => {
                setSelectedNodeIds([node.id]);
                focusOnNodes(getNodes(), [node.id]);
              });
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              );
              if (!authorized() || !(await requestWorkflowNodeRun(workflowId, node.id, authorized)))
                throw Error('请在节点核对原任务');
            }
          },
        }
      : null;
  const onCanvasPointerDown = (ke: ReactTypes.PointerEvent<HTMLDivElement>) => {
      if ((isPendingConnection && cancelConnectionDrag(), ke.button === 1)) {
        startPanning(ke);
        setSelectedConnection(null);
        setContextMenu((st) => ({ ...st, isOpen: false }));
        return;
      }
      if (ke.target instanceof Element && ke.target.id === 'canvas-background' && ke.button === 0) {
        startSelection(ke, viewport);
        setSelectedNodeIds(window.__FISHERAI_CANVAS_SELECTION__?.clearSelection() ?? []);
        setSelectedConnection(null);
        setContextMenu((st) => ({ ...st, isOpen: false }));
        closeWorkflowPanel();
        closeHistoryPanel();
        closeAssetLibrary();
        closeWorkflowPresetPanel();
      }
    },
    onCanvasPointerMove = React.useCallback(
      (ke: ReactTypes.PointerEvent<HTMLDivElement>) => {
        pointerRef.current = { x: ke.clientX, y: ke.clientY };
        updatePointerPos(ke.clientX, ke.clientY);
        const { isUpdating: st, selectedIds: ot } = updateSelection(ke, nodes, viewport);
        if (st) {
          setSelectedNodeIds(ot);
          return;
        }
        if (!(
          updateNodeResize(ke, viewport, setNodes) ||
          updateNodeDrag(
            ke,
            viewport,
            setNodes,
            window.__FISHERAI_CANVAS_EDITING__?.getMovableNodeIds(selectedNodeIds) ??
              selectedNodeIds,
            { getWidth: getNodeWidth, getHeight: getNodeHeight },
          ) ||
          updateConnectionDrag(ke, nodes, viewport) ||
          isSelecting
        )) {
          updatePanning(ke, setViewport);
        }
      },
      [
        updatePointerPos,
        updateNodeResize,
        updateSelection,
        nodes,
        viewport,
        setSelectedNodeIds,
        updateNodeDrag,
        getNodeWidth,
        getNodeHeight,
        setNodes,
        selectedNodeIds,
        updateConnectionDrag,
        isSelecting,
        updatePanning,
        setViewport,
      ],
    ),
    startBatchConnection = React.useCallback(
      (ke: ReactTypes.PointerEvent<HTMLDivElement>, st: 'left' | 'right') => {
        const ot = selectedNodeIds;
        if (!(ot.length < 2)) {
          setBatchConnecting(true);
          handleConnectorPointerDown(ke, ot[0], st);
        }
      },
      [selectedNodeIds, handleConnectorPointerDown],
    ),
    onConnectionCompleted = React.useCallback(() => {}, []),
    onCanvasPointerUp = React.useCallback(
      (ke: ReactTypes.PointerEvent<HTMLDivElement>) => {
        if (isSelecting) {
          setSelectedNodeIds(endSelection(nodes, viewport));
          releasePointerCapture(ke);
          return;
        }
        const st =
          batchConnecting && connectionStart ? Array.from(new Set(selectedNodeIds)) : void 0;
        if (completeConnectionDrag(handleAddNext, setNodes, nodes, onConnectionCompleted, ke, st)) {
          setBatchConnecting(false);
          releasePointerCapture(ke);
          return;
        }
        endPanning();
        endNodeResize();
        deferFrame(() => {
          if (isResizing || isDragging || window.__FISHERAI_CANVAS_EDITING__?.hasPendingMove()) {
            pushHistory();
          }
        });
        endNodeDrag();
        setBatchConnecting(false);
        releasePointerCapture(ke);
      },
      [
        isSelecting,
        endSelection,
        nodes,
        viewport,
        setSelectedNodeIds,
        connectionStart,
        releasePointerCapture,
        completeConnectionDrag,
        handleAddNext,
        setNodes,
        onConnectionCompleted,
        endPanning,
        isDragging,
        pushHistory,
        deferFrame,
        endNodeDrag,
        isResizing,
        endNodeResize,
        batchConnecting,
        selectedNodeIds,
      ],
    ),
    saveAnnotation = media.useCanvasImageEditSave(React, {
      nodes,
      getNodes,
      enabled: view === 'canvas',
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
      title: '标注',
      getNodeWidth: () => 300,
    }),
    saveCrop = media.useCanvasCropSave(React, {
      nodes,
      getNodes,
      enabled: view === 'canvas',
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
      getNodeWidth,
      getNodeHeight,
    }),
    saveResize = media.useCanvasImageEditSave(React, {
      nodes,
      getNodes,
      enabled: view === 'canvas',
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
      title: '尺寸',
      getNodeWidth,
    }),
    saveComposite = media.useCanvasCompositeSave(React, {
      nodes,
      getNodes,
      enabled: view === 'canvas',
      projectId: workflowId || undefined,
      setNodes,
      setSelectedNodeIds,
      getNodeWidth,
    }),
    openComposite = React.useCallback(
      (ke: Record<string, unknown>) => {
        handleOpenComposite({ ...ke, onSave: saveComposite });
      },
      [handleOpenComposite, saveComposite],
    ),
    openProject = async (ke: string) => {
      const st = await loadProject(ke);
      if (st) {
        setFolderId(st.folderId || null);
        setView('canvas');
      }
    },
    chooseProjectFile = React.useCallback(() => {
      let ke;
      if (!((ke = projectFileRef.current) == null)) {
        ke.click();
      }
    }, []);
  const { handleOpenProjectFile, handleMergeProjectFile } = useProjectFiles({
      view,
      projectId: workflowId || undefined,
      getWorkflowEpoch,
      getNodes,
      setNodes,
      setGroups: (value) =>
        setGroups(
          (current) => (typeof value === 'function' ? value(current) : value) as CanvasGroup[],
        ),
      setSelectedNodeIds,
      importDocument,
      onOpened: (document) => {
        navigationRef.current++;
        applyingDocumentRef.current = true;
        setSavedAt(null);
        setSavedBy('用户-');
        setSavedRevision(null);
        setFolderId(null);
        reset({
          nodes: document.nodes,
          groups: document.groups as CanvasGroup[],
        });
        setDirty(true);
        setView('canvas');
      },
      onChanged: () => setDirty(true),
      createId,
    }),
    backToProjects = async () => {
      navigationRef.current++;
      resetWorkflowId();
      session?.clear();
      setView('dashboard');
    },
    newProject = (ke: string | null = null) => {
      navigationRef.current++;
      session?.clear();
      clearCanvas();
      setFolderId(typeof ke == 'string' ? ke : null);
      setView('canvas');
      newProjectPendingRef.current = true;
    },
    onDragOver = (ke: ReactTypes.DragEvent<HTMLDivElement>) => {
      ke.preventDefault();
      ke.stopPropagation();
      ke.dataTransfer.dropEffect = 'copy';
    },
    onDrop = (event: ReactTypes.DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const bounds = canvasRef.current?.getBoundingClientRect();
      if (!bounds) return;
      return handleClipboardImagePaste([...event.dataTransfer.files], {
        x: event.clientX - bounds.left - 170 * viewport.zoom,
        y: event.clientY - bounds.top - 100 * viewport.zoom,
      });
    },
    projectScene = React.useMemo(
      () => createCanvasSceneProjector({ width: getNodeWidth, height: getNodeHeight, text: textForNode }),
      [getNodeWidth, getNodeHeight, textForNode],
    ),
    sceneData = React.useMemo(() => projectScene(nodes), [nodes, projectScene]),
    { nodeDisplayData, nodesByGroupId } = sceneData,
    { visibleNodeIds, visibleGroups } = React.useMemo(
      () => canvasVisibleScene(sceneData, groups, viewport, windowSize),
      [sceneData, groups, viewport, windowSize],
    ),
    onEdgeDoubleClick = React.useCallback(
      (ke: ReactTypes.MouseEvent, st: string, ot: string, Ge: number) => {
        ke.stopPropagation();
        setSelectedConnection({ parentId: st, childId: ot, portIndex: Ge });
        deleteSelectedConnection(setNodes);
      },
      [setSelectedConnection, deleteSelectedConnection, setNodes],
    ),
    onEdgeClick = React.useCallback(
      (ke: ReactTypes.MouseEvent, st: string, ot: string, Ge: number) => {
        if (!ke.shiftKey) {
          clearSelection();
        }
        handleEdgeClick(ke, st, ot, Ge);
      },
      [clearSelection, handleEdgeClick],
    );

  React.useEffect(() => {
    if (view === 'canvas' && isMinimapOpen && zoomControlsRef.current) {
      const ke = zoomControlsRef.current.getBoundingClientRect();
      if (ke.width > 0) {
        setMinimapWidth(ke.width + 24);
      }
      const st = new ResizeObserver((ot) => {
        for (const Ge of ot)
          if (Ge.target === zoomControlsRef.current) {
            const ft = Ge.contentRect.width;
            if (ft > 0) {
              setMinimapWidth(ft + 24);
            }
          }
      });
      return (st.observe(zoomControlsRef.current), () => st.disconnect());
    }
  }, [isMinimapOpen, view]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.49
  // 切刀（Ctrl + 右键拖拽）：把「被划过的连线」真的断开。
  // 手势/几何在 src/client/canvas/knife.ts（从渲染出来的 <path> 采样，命中后再来这里）；
  // 只有这里够得着 setNodes 与连接适配器，所以桥只做一件事：拿一串连线身份去断开。
  // 双击断线走的就是同一个 adapter.disconnect，撤销/脏标记由既有的 nodes 变更 effect 照旧处理。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_KNIFE__?: {
        cut(
          edges: ReadonlyArray<{ parentId: string; childId: string; portIndex?: number }>,
        ): number;
      };
    };
    const bridge = {
      cut(edges: ReadonlyArray<{ parentId: string; childId: string; portIndex?: number }>) {
        const adapter = window.__FISHERAI_CANVAS_CONNECTIONS__;
        if (!adapter || !Array.isArray(edges) || edges.length === 0) return 0;
        let next = getNodes();
        let cut = 0;
        for (const identity of edges) {
          if (!identity || typeof identity.parentId !== 'string' || typeof identity.childId !== 'string')
            continue;
          const updated = adapter.disconnect(next, {
            parentId: identity.parentId,
            childId: identity.childId,
            portIndex: typeof identity.portIndex === 'number' ? identity.portIndex : undefined,
          });
          if (updated !== next) {
            next = updated;
            cut += 1;
          }
        }
        if (!cut) return 0;
        flushSync(() => {
          setNodes(next);
          setSelectedConnection(null);
        });
        return cut;
      },
    };
    holder.__FISHERAI_CANVAS_KNIFE__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_KNIFE__ === bridge) holder.__FISHERAI_CANVAS_KNIFE__ = undefined;
    };
  }, [getNodes, setNodes, setSelectedConnection]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.124
  // 组连线桥（用户 2026-12-11：「节点组右侧的端口可以拉出接到节点上」+「符号+组名快速链接」）。
  // 手势 / 预览 / 浮层都在 src/client/canvas/groupLink.ts（纯 DOM）；这一层只做两件
  // 客户端够不着的事：报当前项目的组与节点结构、把一串父节点真的接到目标节点上。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_GROUP_LINK__?: {
        snapshot(): {
          groups: { id: string; label: string; nodeIds: string[] }[];
          nodes: {
            id: string;
            groupId: string;
            parentIds: string[];
            title: string;
            type: string;
            imageMode: string;
            videoMode: string;
          }[];
          selected: string[];
        };
        link(
          targetNodeId: string,
          parentIds: readonly string[],
        ): { connected: number; refused: number };
        /**
         * 空画布上松手：弹 vendor 自己的「新建节点」菜单（和从节点端口拖出去同一套 UX）。
         * 选类型之后 vendor 会按 sourceNodeIds 把这一串父节点都连到新节点上。
         */
        openAddNext(parentIds: readonly string[], x: number, y: number): boolean;
      };
    };
    const bridge = {
      snapshot() {
        return {
          groups: (groups || []).map((group) => ({
            id: String(group.id),
            label: String(group.label ?? ''),
            nodeIds: Array.isArray(group.nodeIds) ? group.nodeIds.map((id) => String(id)) : [],
          })),
          nodes: getNodes().map((node) => ({
            id: String(node.id),
            groupId: String(node.groupId ?? ''),
            parentIds: Array.isArray(node.parentIds) ? node.parentIds.map((id) => String(id)) : [],
            title: String(node.title ?? ''),
            type: String(node.type ?? ''),
            imageMode: String(node.imageMode ?? ''),
            videoMode: String(node.videoMode ?? ''),
          })),
          selected: selectedNodeIds.map((id) => String(id)),
        };
      },
      link(targetNodeId: string, parentIds: readonly string[]) {
        const target = getNodes().find((node) => node.id === targetNodeId);
        const parents = Array.isArray(parentIds)
          ? parentIds.filter((id) => typeof id === 'string' && id !== targetNodeId)
          : [];
        if (!target || parents.length === 0) return { connected: 0, refused: parents.length };
        const result = connectMany(getNodes(), targetNodeId, parents);
        if (!result.operations.length) return { connected: 0, refused: parents.length };
        flushSync(() => {
          setNodes(result.nodes);
        });
        return {
          connected: result.operations.length,
          refused: parents.length - result.operations.length,
        };
      },
      openAddNext(parentIds: readonly string[], x: number, y: number) {
        const ids = Array.isArray(parentIds)
          ? parentIds.filter((id) => typeof id === 'string')
          : [];
        if (!ids.length) return false;
        // 起点用第一个父节点、side=right：菜单里的每个类型都会把 sourceNodeIds 全部连过来。
        handleAddNext(ids[0], 'right', x, y, ids, 0);
        return true;
      },
    };
    holder.__FISHERAI_CANVAS_GROUP_LINK__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_GROUP_LINK__ === bridge)
        holder.__FISHERAI_CANVAS_GROUP_LINK__ = undefined;
    };
  }, [connectMany, getNodes, groups, handleAddNext, setNodes, selectedNodeIds]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.71
  // 转接（Shift + 右键划选）：把划过的「同源」连线收进一个 Junction 节点。
  // 手势/命中在 src/client/canvas/knife.ts；这里只做结构改写 —— 只有这一层够得着 nodes。
  // 同源的几条边先并成「上游 → 转接」一条主干，再从转接点分回原来的每个输入槽，
  // 槽位 index 原样保留（ComfyUI 的首帧/尾帧槽不会被挪位）。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_REROUTE__?: {
        merge(groups: ReadonlyArray<any>): number;
      };
    };
    const bridge = {
      merge(groups: ReadonlyArray<any>): number {
        if (!Array.isArray(groups) || groups.length === 0) return 0;
        let next: any[] = getNodes() as any[];
        const created: string[] = [];
        for (const group of groups) {
          if (!group || typeof group.parentId !== 'string') continue;
          const children: any[] = Array.isArray(group.children) ? group.children : [];
          if (!children.length) continue;
          if (!next.some((node) => node.id === group.parentId)) continue;
          const junction: any = createAgentNode(
            'Junction',
            { x: Number(group.x) || 0, y: Number(group.y) || 0 },
            workflowId,
          );
          junction.width = 34;
          junction.height = 34;
          const firstSlot = Math.max(0, Math.trunc(Number(children[0] && children[0].portIndex) || 0));
          const firstChild = next.find((node) => node.id === children[0]?.childId);
          const sourcePort = Math.max(
            0,
            Math.trunc(Number(firstChild?.sourcePortIndices?.[firstSlot]) || 0),
          );
          junction.parentIds = [group.parentId];
          junction.sourcePortIndices = [sourcePort];
          const junctionId = junction.id;
          next = next.map((node) => {
            const targets = children.filter((item) => item && item.childId === node.id);
            if (!targets.length) return node;
            const parentIds = [...(node.parentIds || [])];
            const sourcePortIndices = Array.isArray(node.sourcePortIndices)
              ? [...node.sourcePortIndices]
              : undefined;
            let changed = false;
            for (const target of targets) {
              const slot = Math.max(0, Math.trunc(Number(target.portIndex) || 0));
              if (parentIds[slot] !== group.parentId) continue;
              parentIds[slot] = junctionId;
              if (sourcePortIndices && sourcePortIndices.length > slot) sourcePortIndices[slot] = 0;
              changed = true;
            }
            if (!changed) return node;
            return sourcePortIndices
              ? { ...node, parentIds, sourcePortIndices }
              : { ...node, parentIds };
          });
          next = [...next, junction];
          created.push(junctionId);
        }
        if (!created.length) return 0;
        flushSync(() => {
          setNodes(next);
          setSelectedNodeIds(created);
        });
        return created.length;
      },
    };
    holder.__FISHERAI_CANVAS_REROUTE__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_REROUTE__ === bridge) holder.__FISHERAI_CANVAS_REROUTE__ = undefined;
    };
  }, [createAgentNode, getNodes, setNodes, setSelectedNodeIds, workflowId]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.132
  // 当前项目 id 挂到 window：节点搜索面板那条建节点桥（canvasNodeState 里的 hook）够不着
  // workflowId，以前它建的节点没有 projectId —— 仿色/调色这类需要项目的节点点了就报缺参数。
  React.useEffect(() => {
    (window as unknown as { __FISHERAI_CANVAS_PROJECT_ID__?: string }).__FISHERAI_CANVAS_PROJECT_ID__ =
      workflowId || '';
  }, [workflowId]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.73
  // 调色结果落位：应用调色后，在调色节点右边新增一张成品图并连上。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_GRADE_RESULT__?: {
        place(input: {
          sourceId: string;
          url: string;
          graph?: unknown;
          title?: string;
        }): { ok: boolean; id?: string; error?: string };
      };
    };
    const bridge = {
      place(input: { sourceId: string; url: string; graph?: unknown; title?: string }) {
        if (!workflowId || view !== 'canvas') return { ok: false, error: '请先打开项目。' };
        if (!input || typeof input.url !== 'string' || !input.url)
          return { ok: false, error: '调色结果还没生成。' };
        const current: any[] = getNodes() as any[];
        const source = current.find((node) => node.id === input.sourceId);
        if (!source) return { ok: false, error: '找不到调色节点，请刷新后重试。' };
        const width = Number(source.width) || 360;
        const height = Number(source.height) || 360;
        // 落位：优先用截帧那套「贴右缘 + 避开已有节点」的算法（__FISHERAI_FRAME_LAYOUT__），
        // 桥不在才退回固定 +80。用户排布过画布，叠上去等于把结果藏了。
        let point = {
          x: Number(source.x || 0) + width + 80,
          y: Number(source.y || 0) + height / 2 - 180,
        };
        try {
          const layout = (
            window as unknown as {
              __FISHERAI_FRAME_LAYOUT__?: {
                place(
                  source: unknown,
                  items: ReadonlyArray<{ title?: string }>,
                  nodes?: ReadonlyArray<unknown>,
                  options?: { frameWidth?: number; gap?: number },
                ): Array<{ x: number; y: number }>;
              };
            }
          ).__FISHERAI_FRAME_LAYOUT__;
          const rects = layout?.place?.(source, [{ title: '调色结果' }], current, {
            frameWidth: width,
            gap: 80,
          });
          if (rects && rects[0]) point = { x: rects[0].x, y: rects[0].y };
        } catch {
          /* 落位算法失败就用固定偏移 */
        }
        const created: any = createAgentNode('Upload Image', point, workflowId);
        let next = configureAgentNode(current, source.id, {
          resultUrl: input.url,
          status: 'success',
          ...(input.graph ? { compositorGraph: input.graph } : {}),
        } as never);
        next = configureAgentNode([...next, created], created.id, {
          resultUrl: input.url,
          resultUrls: [input.url],
          title: input.title || '调色结果',
          status: 'success',
          aspectRatio: source.aspectRatio || '1:1',
          resultAspectRatio: source.resultAspectRatio,
          projectId: workflowId,
        } as never);
        next = connectAgentNodes(next, source.id, created.id);
        if (!next.some((node) => node.id === created.id))
          return { ok: false, error: '新建调色结果节点失败。' };
        flushSync(() => {
          setNodes(next);
          setSelectedNodeIds([created.id]);
        });
        // 结果图多半落在调色节点右侧、可能已经在视口外：把「调色 + 结果」框进画面，
        // 用户退出合成器就能看见成品（focusNodes 是上游现成的视口聚焦桥）。
        try {
          (
            window as unknown as { __FISHERAI_FOCUS_NODES__?: (ids: readonly string[]) => void }
          ).__FISHERAI_FOCUS_NODES__?.([source.id, created.id]);
        } catch {
          /* 聚焦失败不影响落图 */
        }
        return { ok: true, id: created.id };
      },
    };
    holder.__FISHERAI_CANVAS_GRADE_RESULT__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_GRADE_RESULT__ === bridge)
        holder.__FISHERAI_CANVAS_GRADE_RESULT__ = undefined;
    };
  }, [
    createAgentNode,
    configureAgentNode,
    connectAgentNodes,
    getNodes,
    setNodes,
    setSelectedNodeIds,
    workflowId,
    view,
  ]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.101
  // 「转成 PSD」落位：把图层文档按位置扁平合成一张图，写回**同一个节点**。
  // 用户原话（2026-11-21）：「这样拆分出来的图堆叠的形式不好看，就做成一个psd节点，接入调色节点」。
  // 卡片的按钮只认 window.__FISHERAI_CANVAS_LAYERS__.toPsd；真正的合成（按 bbox 缩放贴）
  // 在 src/client/canvas/layerStack.ts，通过 __FISHERAI_LAYER_STACK__ 桥调进来。
  React.useEffect(() => {
    const holder = window as unknown as {
      __FISHERAI_CANVAS_LAYERS__?: {
        toPsd(input: { sourceId: string }): Promise<{
          ok: boolean;
          url?: string;
          error?: string;
          layers?: number;
        }>;
      };
    };
    const bridge = {
      async toPsd(input: { sourceId: string }) {
        if (!workflowId || view !== 'canvas') return { ok: false, error: '请先打开项目。' };
        const current: any[] = getNodes() as any[];
        const source = current.find((node) => node.id === input.sourceId);
        if (!source) return { ok: false, error: '找不到这个节点，请刷新后重试。' };
        const stack = source.layerStack;
        const layerCount = Array.isArray(stack?.layers) ? stack.layers.length : 0;
        if (!layerCount) return { ok: false, error: '这个节点上没有图层几何（不是图层拆分的结果）。' };
        const flatten = (
          window as unknown as {
            __FISHERAI_LAYER_STACK__?: {
              flatten(
                stack: unknown,
                projectId: string,
                fallbackUrl?: string,
              ): Promise<{ ok: boolean; url?: string; reason?: string }>;
            };
          }
        ).__FISHERAI_LAYER_STACK__;
        if (!flatten?.flatten)
          return { ok: false, error: '图层合成桥不在（页面还是旧版），刷新一下再试。' };
        const flattened = await flatten.flatten(stack, workflowId, source.resultUrl);
        if (!flattened.url)
          return { ok: false, error: flattened.reason || '图层合成失败。' };
        // 写回同一个节点：一张扁平图 + 保留 layerStack（合成器还要按层递进去）。
        // 标题还是默认的「图片生成」时顺手改成「图层文档 · N 层」—— 用户要的就是「一个 psd 节点」。
        const currentTitle = typeof source.title === 'string' ? source.title.trim() : '';
        const title =
          !currentTitle || currentTitle === '图片生成'
            ? `图层文档 · ${layerCount} 层`
            : currentTitle;
        const next = configureAgentNode(getNodes() as any[], source.id, {
          resultUrl: flattened.url,
          resultUrls: [flattened.url],
          title,
          status: 'success',
          resultAspectRatio:
            stack?.width && stack?.height ? `${stack.width}/${stack.height}` : source.resultAspectRatio,
          layerStack: stack,
        } as never);
        flushSync(() => {
          setNodes(next);
          setSelectedNodeIds([source.id]);
        });
        return { ok: true, url: flattened.url, layers: layerCount };
      },
    };
    holder.__FISHERAI_CANVAS_LAYERS__ = bridge;
    return () => {
      if (holder.__FISHERAI_CANVAS_LAYERS__ === bridge)
        holder.__FISHERAI_CANVAS_LAYERS__ = undefined;
    };
  }, [
    configureAgentNode,
    getNodes,
    setNodes,
    setSelectedNodeIds,
    workflowId,
    view,
  ]);
  React.useEffect(() => {
    window.__FISHERAI_FOCUS_NODES__ = focusNodes;
    return () => {
      if (window.__FISHERAI_FOCUS_NODES__ === focusNodes) {
        delete window.__FISHERAI_FOCUS_NODES__;
      }
    };
  }, [focusNodes]);
  // ---------------------------------------------------------------- dsh-aifisher-canvas v1.21
  // 多选折叠成一叠：选中几个节点 → 收进最上面那张的 stackItems 里（节点从文档里摘下，
  // 所以不占位置、不会被框选/拖动/自动排列碰到；存盘后刷新仍然折叠）。
  // 展开时把这一叠**摊开**摆到宿主右边 —— 否则放回原来的点会又叠在一起，等于没解散。
  React.useEffect(() => {
    type StackNode = CanvasNode & { stackItems?: CanvasNode[] };
    const sizeOf = (node: CanvasNode) => ({
      width: Math.max(160, Number(getNodeWidth(node)) || 300),
      height: Math.max(120, Number(getNodeHeight(node)) || 280),
    });
    const bridge = {
      collapse(ids: readonly string[]) {
        const wanted = [...new Set(ids)];
        if (wanted.length < 2) return;
        const members = wanted
          .map((id) => nodes.find((node) => node.id === id))
          .filter((node): node is StackNode => Boolean(node))
          .sort((a, b) => a.y - b.y || a.x - b.x);
        if (members.length < 2) return;
        const [host, ...rest] = members;
        const carried = Array.isArray(host.stackItems) ? host.stackItems : [];
        const stackItems = [...carried, ...rest.map((node) => ({ ...node }))];
        setNodes((current) =>
          current
            .filter((node) => node.id === host.id || !wanted.includes(node.id))
            .map((node) => (node.id === host.id ? { ...node, stackItems } : node)),
        );
        setSelectedNodeIds([host.id]);
      },
      expand(hostId: string) {
        setNodes((current) => {
          const host = current.find((node) => node.id === hostId) as StackNode | undefined;
          const items = host && Array.isArray(host.stackItems) ? host.stackItems : [];
          if (!host || !items.length) return current;
          const known = new Set(current.map((node) => node.id));
          // 复制粘贴出来的副本：stackItems 里的 id 还指着原节点 —— 撞了就换新 id，
          // 叠内互相引用也一起改（否则展开等于把原图又放一遍）
          const remap = new Map<string, string>();
          const restored = items.flatMap((item) => {
            if (!item || typeof item.id !== 'string') return [];
            const nextId = known.has(item.id) ? createId() : item.id;
            if (nextId !== item.id) remap.set(item.id, nextId);
            known.add(nextId);
            return [{ ...item, id: nextId }];
          });
          const stripped = current.map((node) =>
            node.id === hostId ? { ...node, stackItems: undefined } : node,
          );
          if (!restored.length) return stripped;
          const cellWidth = Math.max(300, ...restored.map((node) => sizeOf(node).width));
          const cellHeight = Math.max(280, ...restored.map((node) => sizeOf(node).height));
          const hostSize = sizeOf(host);
          const baseX = host.x + hostSize.width + 80;
          const placed = restored.map((node, index) => ({
            ...node,
            parentIds: Array.isArray(node.parentIds)
              ? node.parentIds.map((id: string) => remap.get(id) ?? id)
              : node.parentIds,
            x: baseX + Math.floor(index / 2) * (cellWidth + 24),
            y: host.y + (index % 2) * (cellHeight + 24),
          }));
          return [...stripped, ...placed];
        });
      },
      // dsh-aifisher-canvas v1.37：叠内「切换」—— 在不展开的前提下把叠在下面的某一张提成宿主卡。
      // 算法在 src/canvas-ui/canvas/CanvasStack.ts（纯函数，装配层注册成 __FISHERAI_STACK_ROTATE__）；
      // 这里只负责把它算出来的新宿主替换进当前 nodes —— 只有这个 effect 够得着 setNodes。
      rotate(hostId: string, step?: number) {
        const rotate = (
          window as unknown as {
            __FISHERAI_STACK_ROTATE__?: (node: CanvasNode, step?: number) => CanvasNode;
          }
        ).__FISHERAI_STACK_ROTATE__;
        if (typeof rotate !== 'function') return;
        setNodes((current) =>
          current.map((node) => (node.id === hostId ? rotate(node as CanvasNode, step) : node)),
        );
      },
    };
    (window as unknown as { __FISHERAI_CANVAS_STACK__?: typeof bridge }).__FISHERAI_CANVAS_STACK__ =
      bridge;
    return () => {
      const scope = window as unknown as { __FISHERAI_CANVAS_STACK__?: typeof bridge };
      if (scope.__FISHERAI_CANVAS_STACK__ === bridge) scope.__FISHERAI_CANVAS_STACK__ = undefined;
    };
  }, [nodes, setNodes, setSelectedNodeIds, getNodeWidth, getNodeHeight, createId]);
  React.useEffect(() => {
    mountedRef.current = true;
    const navigation = navigationRef;
    return () => {
      mountedRef.current = false;
      navigation.current++;
    };
  }, []);
  React.useEffect(() => {
    let active = true;
    const ke = session?.load();
    const intent = navigationRef.current + 1;
    if (ke) {
      loadProject(ke.workflowId)
        .then((st) => {
          if (!active || !mountedRef.current || intent !== navigationRef.current) return;
          if (st) {
            setFolderId(st.folderId || ke.folderId || null);
            setViewport(ke.viewport);
            setView('canvas');
          } else {
            session?.clear();
          }
        })
        .catch(() => {
          if (active && mountedRef.current && intent === navigationRef.current) session?.clear();
        });
    }
    return () => {
      active = false;
    };
  }, [loadProject, session, setViewport]);
  React.useEffect(() => {
    if (view === 'canvas' && workflowId) {
      session?.save({
        workflowId,
        folderId: typeof folderId === 'string' ? folderId : null,
        viewport,
      });
    }
  }, [view, workflowId, folderId, viewport, session]);
  React.useEffect(() => {
    const previous = observedContentRef.current;
    observedContentRef.current = { nodes, groups, title: canvasTitle };
    if (firstEditRef.current) {
      firstEditRef.current = false;
      loadingCountRef.current = nodes.filter((ot) => ot.status === NodeStatus.LOADING).length;
      resultCountRef.current = nodes.filter(
        (ot) => ot.status === NodeStatus.SUCCESS && ot.resultUrl,
      ).length;
      return;
    }
    if (applyingDocumentRef.current) {
      applyingDocumentRef.current = false;
      return;
    }
    if (previous.nodes === nodes && previous.groups === groups && previous.title === canvasTitle)
      return;
    setDirty(true);
    if (!isDragging && !isResizing && !isDraggingConnection && !isSelecting) {
      pushHistory({ nodes, groups });
    }
    const ke = nodes.filter((ot) => ot.status === NodeStatus.LOADING).length;
    if (ke > loadingCountRef.current) {
      save();
    }
    loadingCountRef.current = ke;
    const st = nodes.filter((ot) => ot.status === NodeStatus.SUCCESS && ot.resultUrl).length;
    if (st > resultCountRef.current) {
      save();
    }
    resultCountRef.current = st;
  }, [
    nodes,
    groups,
    canvasTitle,
    NodeStatus,
    isDragging,
    isResizing,
    isDraggingConnection,
    isSelecting,
    pushHistory,
    save,
  ]);
  React.useEffect(() => {
    if (selectedNodeIds.length === 1) {
      const ke = nodes.find((st) => st.id === selectedNodeIds[0]);
      if (
        ke &&
        ((['image', 'upload image', 'video', 'upload video', 'audio', 'upload audio'].includes(
          String(ke.type).toLowerCase(),
        ) &&
          ke.resultUrl) ||
          ((ke.type === NodeType.VIDEO || ke.type === NodeType.UPLOAD_VIDEO) &&
            (ke.lastFrame || ke.resultUrl)))
      ) {
        selectedCoverRef.current = ke.id;
      }
    }
  }, [selectedNodeIds, nodes, NodeType]);
  React.useEffect(() => {
    if (view === 'canvas' && newProjectPendingRef.current) {
      newProjectPendingRef.current = false;
      save();
    }
  }, [view, save]);
  React.useEffect(() => {
    cleanupInvalidGroups(nodes, setNodes);
  }, [nodes, cleanupInvalidGroups, setNodes]);
  React.useEffect(() => {
    const insert = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          nodes?: CanvasNode[];
          nodeIds?: string[];
        }>
      ).detail;
      if (
        !Array.isArray(detail?.nodes) ||
        !Array.isArray(detail.nodeIds) ||
        !detail.nodeIds.length
      )
        return;
      setView('canvas');
      setSettingsOpen(false);
      // The insertion event is already emitted after the node store accepts the nodes.
      // A second RAF can be cancelled by the very render caused by this insertion.
      focusOnNodes(detail.nodes, detail.nodeIds);
      setSelectedNodeIds(detail.nodeIds);
    };
    window.addEventListener('fisherai:workflow-canvas-inserted', insert);
    return () => {
      window.removeEventListener('fisherai:workflow-canvas-inserted', insert);
    };
  }, [view, focusOnNodes, setSelectedNodeIds]);
  React.useEffect(() => {
    const ke = () => setSettingsOpen(true);
    return (
      window.addEventListener('fisherai:open-settings', ke),
      () => window.removeEventListener('fisherai:open-settings', ke)
    );
  }, [setSettingsOpen]);
  // dsh-aifisher-canvas（v1.42）：项目归档（导出/导入）面板导入完成后，靠这个事件把新项目切过来。
  // 面板与 host 都在装配层/浏览器半，只有 openProject 在组件内部（它要 loadProject + setView）。
  // 依赖写空数组：openProject 每次渲染都是新函数，但它的闭包只用到稳定 setter，
  // 抓第一份就够；写成 [openProject] 会在每次渲染时反复解绑/重绑窗口监听。
  React.useEffect(() => {
    const openProjectEvent = (event: Event) => {
      const id = (event as CustomEvent<{ id?: unknown }>).detail?.id;
      if (typeof id !== 'string' || !id) return;
      void openProject(id);
    };
    window.addEventListener('fisherai:open-project', openProjectEvent);
    return () => window.removeEventListener('fisherai:open-project', openProjectEvent);
  }, []);
  if (view === 'dashboard')
    return React.createElement(React.Fragment, {
      children: [
        React.createElement(Projects, {
          key: 'projects',
          onOpenProject: openProject,
          onNewProject: newProject,
          initialFolderId: folderId,
        }),
        React.createElement(Settings, {
          key: 'settings',
          isOpen: settingsOpen,
          onClose: () => setSettingsOpen(false),
          localUserName,
          setLocalUserName,
          localUserId,
          localUserNo,
        }),
      ],
    });
  const batchSourceNodeIds =
    batchConnecting && connectionStart
      ? Array.from(new Set(selectedNodeIds))
      : pendingBatchSourceNodeIds;
  return React.createElement('div', {
    key: 'div',
    className:
      'w-screen h-screen bg-[var(--af-input)] text-[var(--af-text)] overflow-hidden select-none font-sans transition-colors duration-300',
    children: [
      React.createElement(Header, {
        key: 'header',
        canvasTitle,
        isEditingTitle,
        editingTitleValue,
        canvasTitleInputRef,
        setCanvasTitle,
        setIsEditingTitle,
        setEditingTitleValue,
        onSave: () => save({ manual: true, reportFailure: true }),
        documentEpoch: getWorkflowEpoch(),
        onBack: backToProjects,
        onImportProjectJson: chooseProjectFile,
        hasUnsavedChanges,
        isChatOpen,
        chatPanelWidth,
        lastAutoSaveTime: savedAt,
        lastSavedBy: savedBy,
        lastSavedRevision: savedRevision,
      }),
      React.createElement('input', {
        key: 'input',
        ref: projectFileRef,
        type: 'file',
        accept: '.json,.fisherai,application/json',
        onChange: async (event: ReactTypes.ChangeEvent<HTMLInputElement>) => {
          const file = event.target.files?.[0];
          if (!file?.name.toLowerCase().endsWith('.fisherai')) return handleOpenProjectFile(event);
          event.target.value = '';
          const epoch = getWorkflowEpoch();
          try {
            if (view === 'canvas' && !(await projectRuntime.current()?.save())) return;
            const response = await fetch(
              '/api/aifisher/canvas/workflows/restore',
              projectArchiveRestoreRequest(file),
            );
            if (!response.ok) throw Error('备份导入未确认，请核对项目列表。');
            const restored = await response.json();
            if (typeof restored.id !== 'string') throw Error('备份回执无效，请核对项目列表。');
            if (getWorkflowEpoch() === epoch) await openProject(restored.id);
          } catch (error) {
            window.alert(error instanceof Error ? error.message : '备份导入未完成。');
          }
        },
        className: 'hidden',
      }),
      React.createElement('input', {
        key: 'merge-project-file',
        type: 'file',
        accept: '.json,application/json',
        ref: mergeProjectFileRef,
        style: { display: 'none' },
        onChange: handleMergeProjectFile,
      }),
      React.createElement(Sidebar, {
        key: 'sidebar',
        onAddClick: handleToolbarAdd,
        onWorkflowsClick: () =>
          window.dispatchEvent(new CustomEvent('fisherai:open-workflow-library')),
        onWorkflowPresetsClick: () =>
          window.dispatchEvent(new CustomEvent('fisherai:open-skill-community')),
        onHistoryClick: openHistory,
        onAssetsClick: openAssets,
        onToolsOpen: () => {
          closeWorkflowPanel();
          closeHistoryPanel();
          closeAssetLibrary();
          closeWorkflowPresetPanel();
        },
        onSettingsClick: () => {
          setSettingsOpen(true);
        },
        currentUserName: localUserName,
        currentUserColor: userColor,
      }),
      React.createElement(Scene, {
        key: 'scene',
        documentEpoch: getWorkflowEpoch(),
        nodes,
        viewport,
        selectedNodeIds,
        groups,
        visibleNodeIds,
        visibleGroups,
        nodesByGroupId,
        nodeDisplayData,
        alignmentGuides: isDragging ? alignCanvasDrag(nodes, selectedNodeIds,
          { getWidth: getNodeWidth, getHeight: getNodeHeight }, { x: 0, y: 0 }, viewport.zoom, 0.01).guides : [],
        isPanning,
        isDragging,
        isResizing,
        isDraggingConnection,
        isPendingConnection,
        connectionStart,
        tempConnectionEnd,
        batchConnectionSourceNodeIds: batchSourceNodeIds,
        connectionHoveredNodeId,
        connectionHoveredSide: hoveredSide,
        connectionHoveredPortIndex: hoveredPortIndex,
        isInvalidHover,
        selectedConnection,
        showGridSlider,
        gridColumns,
        isCompact,
        canvasRef,
        onPointerDown: onCanvasPointerDown,
        onPointerMove: onCanvasPointerMove,
        onPointerUp: onCanvasPointerUp,
        onWheel: onCanvasWheel,
        onDoubleClick: handleDoubleClick,
        onContextMenu: handleGlobalContextMenu,
        onDragOver,
        onDrop,
        onEdgeClick,
        onEdgeDoubleClick,
        onGroup: (ke: string[]) => groupNodes(ke, nodes, setNodes),
        onUngroup: (ke: string) => ungroupNodes(ke, nodes, setNodes),
        onRenameGroup: renameGroup,
        onGridLayout: (ke: number) => gridLayoutNodes(ke, isCompact),
        onToggleGridSlider: () => {
          if (!showGridSlider) {
            gridLayoutNodes(gridColumns, isCompact);
          }
          setShowGridSlider(!showGridSlider);
        },
        onCreateCollage: createCollage,
        onNodePointerDown: (ke: ReactTypes.PointerEvent<HTMLDivElement>, st: string) => {
          const Ge = window.__FISHERAI_CANVAS_SELECTION__;
          if (Ge) {
            setSelectedNodeIds(Ge.selectNode(selectedNodeIds, st, ke));
          } else {
            if (!selectedNodeIds.includes(st)) {
              setSelectedNodeIds(
                ke.shiftKey || ke.ctrlKey || ke.metaKey ? (ft) => [...ft, st] : [st],
              );
            }
          }
          if (!(ke.shiftKey || ke.ctrlKey || ke.metaKey)) {
            setSelectedConnection(null);
          }
          handleNodePointerDown(ke, st, void 0);
        },
        onNodeContextMenu: handleNodeContextMenu,
        onSelect: (ke: string) => {
          setSelectedNodeIds([ke]);
          setSelectedConnection(null);
        },
        onGroupPointerDown: (ke: ReactTypes.PointerEvent<HTMLDivElement>, st: string[]) => {
          const ht = window.__FISHERAI_CANVAS_SELECTION__;
          if (ht) {
            setSelectedNodeIds(ht.selectGroup(selectedNodeIds, st, ke));
          } else {
            if (ke.shiftKey || ke.ctrlKey || ke.metaKey) {
              setSelectedNodeIds((Rt) => [...new Set([...Rt, ...st])]);
            } else {
              if (st.length > 0) {
                setSelectedNodeIds(st);
              }
            }
          }
          if (!(ke.shiftKey || ke.ctrlKey || ke.metaKey)) {
            setSelectedConnection(null);
          }
          if (st.length > 0) {
            handleNodePointerDown(ke, st[0], void 0);
          }
        },
        onConnectorDown: (
          ke: ReactTypes.PointerEvent<HTMLDivElement>,
          st: string,
          ot: 'left' | 'right',
          Ge: number,
        ) => {
          setBatchConnecting(false);
          handleConnectorPointerDown(ke, st, ot, Ge);
        },
        onSelectionResizeStart: (
          ke: ReactTypes.PointerEvent<HTMLDivElement>,
          st: SelectionResizeHandle,
          ot: CanvasNodeFrame[],
        ) => startSelectionResize(ke, st, ot),
        onSelectionBatchConnectorDown: startBatchConnection,
        onNodeUpload: replaceMedia,
        onExpand: handleExpandImage,
        onDragStart: handleNodeDragStart,
        onDragEnd: handleNodeDragEnd,
        onWriteContent: handleWriteContent,
        onTextToVideo: handleTextToVideo,
        onTextToImage: handleTextToImage,
        onMiniMaxH3T2VAGenerate: handleMiniMaxH3T2VAGenerate,
        onVideoSnapshot: handleVideoSnapshot,
        onVideoFirstLastSnapshot: handleVideoFirstLastSnapshot,
        onAudioTrim: handleAudioTrim,
        onOpenCompare: handleOpenCompare,
        onOpenComposite: openComposite,
        onNodeMouseEnter: () => {},
        onNodeMouseLeave: () => {},
        onResizeStart: handleResizeStart,
        onUpdateNode: updateNode,
        onGenerate: handleGenerate,
        onAddNext: handleAddNext,
        getCommonGroup,
        onSaveAsset: handleOpenCreateAsset,
        onAnnotate: handleStartAnnotation,
        onCrop: handleStartCrop,
        onResizeImage: handleStartResize,
        projectId: workflowId || void 0,
      }),
      React.createElement(Controls, {
        key: 'controls',
        view,
        // dsh-aifisher-canvas（v1.42）：项目归档面板要按 id 读规模 / 导出。
        // 上游只把 workflowId 喂给了 SidePanels，Controls 槽位拿不到。
        projectId: workflowId || void 0,
        canvasRef,
        documentEpoch: getWorkflowEpoch(),
        nodes,
        viewport,
        onViewportChange: setViewport,
        isMinimapOpen,
        setIsMinimapOpen: setMinimapOpen,
        minimapWidth,
        zoomControlsRef,
        onResetCanvas: focusOnNodes,
        onSliderZoom: handleSliderZoom,
        showGridSlider,
        setShowGridSlider,
        gridColumns,
        setGridColumns,
        isCompact,
        setIsCompact: setCompact,
        onGridLayout: gridLayoutNodes,
        selectedNodeIds,
      }),
      React.createElement(SidePanels, {
        key: 'sidepanels',
        documentEpoch: getWorkflowEpoch(),
        isWorkflowPanelOpen,
        workflowPanelY,
        onCloseWorkflowPanel: closeWorkflowPanel,
        onLoadWorkflow: loadProject,
        workflowId: workflowId || void 0,
        isHistoryPanelOpen,
        historyPanelY,
        onCloseHistoryPanel: closeHistoryPanel,
        onSelectAsset: selectHistoryAsset,
        isAssetLibraryOpen,
        assetLibraryY,
        assetLibraryVariant,
        onCloseAssetLibrary: closeAssetLibrary,
        onLibrarySelect: importLibraryAsset,
        isWorkflowPresetPanelOpen,
        workflowPresetPanelY,
        onCloseWorkflowPresetPanel: closeWorkflowPresetPanel,
        onWorkflowPresetSelect: handleImportWorkflowPreset,
        isChatOpen,
        onToggleChat: toggleChat,
        onCloseChat: closeChat,
        localUserName,
        isDraggingNodeToChat,
        chatPanelWidth,
        onChatPanelWidthChange: setChatPanelWidth,
        projectId: workflowId || void 0,
        nodes,
        selectedAgentReferenceNodes: agentReferences,
        selectedNodeIds,
        onApplyPrompt: (proposal: PromptProposal) =>
          applyCanvasPromptProposal(getNodes(), proposal, updateNode),
        onCreateTextNode: (text: string) => {
          const runtime = getWorkflowEpoch() === documentEpoch ? controlRuntime.current() : null;
          if (!runtime) throw new Error('当前画布不可编辑，请结束拖拽后重试。');
          const before = runtime.snapshot();
          const node = runtime.create(
            'Text',
            { x: (160 - viewport.x) / viewport.zoom, y: (120 - viewport.y) / viewport.zoom },
            runtime.projectId,
          );
          node.title = 'Agent 提示词';
          node.textContent = text;
          node.textMode = 'editing';
          runtime.commit(before, { ...before, nodes: [...before.nodes, node] });
          runtime.focus?.([node.id]);
          return node.id;
        },
        onCanvasAction: canvasControl,
        canvasCreation,
        canvasProjects,
        canvasBudgets,
        canvasExternal,
        canvasProducts,
        onLocateNode: (ke: string) => {
          focusOnNodes(nodes, [ke]);
          setSelectedNodeIds([ke]);
        },
      }),
      React.createElement(Overlays, {
        key: 'overlays',
        contextMenu,
        onCloseContextMenu: () => {
          setContextMenu((ke) => ({ ...ke, isOpen: false }));
          cancelConnectionDrag();
        },
        onSelectType: handleContextMenuSelect,
        onUpload: handleContextUpload,
        onUndo: undo,
        onRedo: redo,
        onPaste: handlePaste,
        onCopy: handleCopy,
        onCreateAsset: handleContextMenuCreateAsset,
        onCreateWorkflow: handleContextMenuCreateWorkflowPreset,
        onAddAssets: openAssetsModal,
        canCreateWorkflow: canCreateWorkflowPreset,
        canUndo,
        canRedo,
        expandedImageUrl,
        expandedComparePayload,
        expandedCompositePayload,
        onCloseExpand: handleCloseExpand,
        onCloseCompare: handleCloseCompare,
        onCloseComposite: handleCloseComposite,
        isCreateAssetModalOpen,
        setIsCreateAssetModalOpen,
        nodeToSnapshot,
        assetCategories,
        assetDefaultOwnership: canvasTitle,
        onSaveAssetToLibrary: handleSaveAssetToLibrary,
        isCreateWorkflowPresetModalOpen,
        setIsCreateWorkflowPresetModalOpen,
        workflowPresetCoverUrl,
        workflowPresetCategories,
        workflowPresetDefaultName,
        onSaveWorkflowPreset: handleSaveWorkflowPreset,
      }),
      React.createElement(Settings, {
        key: 'settings',
        isOpen: settingsOpen,
        onClose: () => setSettingsOpen(false),
        localUserName,
        setLocalUserName,
        localUserId,
        localUserNo,
      }),
      annotatingNodeId &&
        React.createElement(Annotation, {
          key: 'annotation',
          node: nodes.find((ke) => ke.id === annotatingNodeId),
          onSave: saveAnnotation,
          onClose: handleCloseAnnotation,
          projectId: workflowId || undefined,
        }),
      cropNodeId &&
        React.createElement(Crop, {
          key: `crop:${workflowId}:${cropNodeId}:${imageEditorMode}`,
          mode: imageEditorMode,
          onPanorama: (id: string) => {
            if (!workflowId || view !== 'canvas') throw new Error('请先打开项目。');
            const result = createImageAngleDraft(getNodes(), id, null, workflowId, {
              create: createAgentNode,
              configure: configureAgentNode,
              connect: connectAgentNodes,
              width: getNodeWidth,
            });
            flushSync(() => {
              setNodes(result.nodes);
              setSelectedNodeIds([result.id]);
            });
          },
          onAngle: (id: string, angle: ImageAngle) => {
            if (!workflowId || view !== 'canvas') throw new Error('请先打开项目。');
            const result = createImageAngleDraft(getNodes(), id, angle, workflowId, {
              create: createAgentNode,
              configure: configureAgentNode,
              connect: connectAgentNodes,
              width: getNodeWidth,
            });
            flushSync(() => {
              setNodes(result.nodes);
              setSelectedNodeIds([result.id]);
            });
          },
          sources: nodes.filter(
            (node) => ['Image', 'Upload Image'].includes(node.type) && node.resultUrl,
          ),
          node: nodes.find((ke) => ke.id === cropNodeId),
          onSave: saveCrop,
          onClose: handleCloseCrop,
          projectId: workflowId || undefined,
        }),
      resizeNodeId &&
        React.createElement(Resize, {
          key: 'resize',
          node: nodes.find((ke) => ke.id === resizeNodeId),
          onSave: saveResize,
          onClose: handleCloseResize,
          projectId: workflowId || undefined,
        }),
      selectionBox.isActive &&
        React.createElement('div', {
          key: 'div',
          className: 'absolute pointer-events-none',
          style: {
            left: Math.min(selectionBox.startX, selectionBox.endX),
            top: Math.min(selectionBox.startY, selectionBox.endY),
            width: Math.abs(selectionBox.endX - selectionBox.startX),
            height: Math.abs(selectionBox.endY - selectionBox.startY),
            border: '2px solid #3b82f6',
            backgroundColor: 'rgba(59, 130, 246, 0.1)',
            borderRadius: '12px',
            zIndex: 1e3,
          },
        }),
    ],
  });
}
