/**
 * recipe：把结构化镜头列表一次展开成画布节点（v1.55）。
 *
 * 规划背景（2026-10-20「更智能的画布助手」）：现在「剧本 → 6 个镜头节点」要模型
 * 逐个 create，每节点一次推理 + 一次工具往返，还要自己算坐标（算错就遮罩，见 v1.53）。
 * recipe 把这种**确定性展开**搬到 host：
 *   - 输入 = 结构化 shots（title/prompt/type/model/parameters）；
 *   - 输出 = 一批标准 edit operations（create + 可选 configure）；
 *   - 画布侧只收到一条普通 edit，vendor 一行不用改。
 *
 * 排布规则（不遮罩优先）：
 *   1. 有 anchor（通常是剧本节点）→ 排到 anchor 正下方；
 *   2. 下方放不下/会碰到已有节点 → 排到已有内容右侧；
 *   3. 右侧也不行 → 内容下方；
 *   4. 空画布 → (0,0)。
 *   网格 3 列（可配 1–6），单元格 460×460，镜头之间留 40px。
 *
 * 注意：**默认不把镜头连到剧本节点**。画布的 Text→Image 连线会把上游 textContent
 * 与自身 prompt 拼在一起（见项目记忆），整段剧本会污染每个镜头的提示词；
 * anchor 只用来定排布起点，不建立连线。需要连线的场景由 agent 显式 connect。
 */
import { nodeSizeOf } from './nodePlacement';
import { shotNumberFromTitle } from './consistency';

export interface ShotPlacement {
  ref: string;
  x: number;
  y: number;
  type: string;
  title: string;
}

export interface ShotListRecipeResult {
  operations: Array<Record<string, unknown>>;
  count: number;
  placed: ShotPlacement[];
  anchorFound: boolean;
  /** canvas-shots/v1 输入时为该 schema；旧 shot-list 输入不填。 */
  schema?: 'canvas-shots/v1';
  /** 非致命提示（标题/类型/字段被规范化、缺失锁被创建或跳过…）。 */
  warnings: string[];
  /** 本次 recipes 涉及的锁（声明或画布已有）。 */
  locks?: Array<{ label: string; kind: string; created: boolean; sourceId: string }>;
  /** 本次新建的锁节点（给调用方坐标/ref）。 */
  locksPlaced?: Array<{
    ref: string;
    label: string;
    kind: string;
    x: number;
    y: number;
    type: string;
    title: string;
  }>;
  style?: string;
}

export interface RecipeFailure {
  error: string;
}

export const MAX_SHOTS = 24;
export const DEFAULT_COLUMNS = 3;
const CELL_WIDTH = 460;
const CELL_HEIGHT = 460;
const PLACEMENT_MARGIN = 40;

function failure(message: string): RecipeFailure {
  return { error: message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function gridOverlaps(
  startX: number,
  startY: number,
  width: number,
  height: number,
  nodes: readonly unknown[],
  gap: number,
): boolean {
  return nodes.some((raw) => {
    if (!isRecord(raw)) return false;
    const x = raw.x;
    const y = raw.y;
    if (typeof x !== 'number' || typeof y !== 'number') return false;
    const [nodeWidth, nodeHeight] = nodeSizeOf(raw);
    return (
      startX < x + nodeWidth + gap &&
      startX + width + gap > x &&
      startY < y + nodeHeight + gap &&
      startY + height + gap > y
    );
  });
}

function chooseStart(
  nodes: readonly unknown[],
  anchor: Record<string, unknown> | undefined,
  width: number,
  height: number,
): { x: number; y: number } {
  const valid = nodes.filter(
    (raw): raw is Record<string, unknown> =>
      isRecord(raw) && typeof raw.x === 'number' && typeof raw.y === 'number',
  );
  if (valid.length === 0) return { x: 0, y: 0 };

  const gap = PLACEMENT_MARGIN;
  const left = Math.min(...valid.map((node) => node.x as number));
  const top = Math.min(...valid.map((node) => node.y as number));
  const right = Math.max(...valid.map((node) => (node.x as number) + nodeSizeOf(node)[0]));
  const bottom = Math.max(...valid.map((node) => (node.y as number) + nodeSizeOf(node)[1]));

  const candidates: Array<{ x: number; y: number }> = [];
  if (anchor) {
    candidates.push({
      x: anchor.x as number,
      y: (anchor.y as number) + nodeSizeOf(anchor)[1] + gap * 2,
    });
  }
  candidates.push({ x: right + gap * 2, y: top });
  candidates.push({ x: left, y: bottom + gap * 2 });

  for (const candidate of candidates) {
    if (!gridOverlaps(candidate.x, candidate.y, width, height, valid, gap / 2)) return candidate;
  }
  return candidates[0];
}

const CANVAS_SHOT_KINDS = new Set(['character', 'scene', 'prop', 'style']);

function titlePhrase(rawTitle: string): string {
  return rawTitle
    .replace(/^(?:镜头|分镜|镜|shot|sh)\s*[#:：·\-_]?\s*\d{1,3}[\s.、:：)·\-_]*/i, '')
    .replace(/^\d{1,3}[\s.、:：)·\-_]+/, '')
    .trim();
}

/**
 * canvas-shots/v1（`docs/skill-canvas-output-contract.md`）的直接执行器。
 *
 * 与旧 shot-list 的差异：
 *   - type 接受 image/video（大小写不敏感）→ Image/Video；
 *   - 镜头号规范成 `镜头 NN 短语`（按 no，缺省从 title 解析；重复/缺号显式 warning）；
 *   - locks[] 先按标题匹配画布已有节点，缺失的默认创建成 Image 节点（`createLocks:false` 可关闭）；
 *   - shots[].locks → connect（锚点 → 镜头）；缺失的锁只 warning，不静默接错；
 *   - 所有修正都写进 warnings（调用方据此告知用户，而不是静默改号）。
 */
function buildCanvasShotsRecipe(
  input: Record<string, unknown>,
  nodes: readonly unknown[],
): ShotListRecipeResult | RecipeFailure {
  const warnings: string[] = [];
  const rawLocks = Array.isArray(input.locks) ? input.locks : [];
  const rawShots = Array.isArray(input.shots) ? input.shots : [];
  if (rawLocks.length === 0 && rawShots.length === 0) {
    return failure('canvas-shots/v1 至少要有 locks 或 shots（资产类技能可以只给 locks）。');
  }
  if (rawShots.length > MAX_SHOTS) {
    return failure(`shots 最多 ${MAX_SHOTS} 个，收到 ${rawShots.length} 个。`);
  }

  const existingByTitle = new Map<string, string>();
  for (const raw of nodes) {
    if (!isRecord(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id : '';
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (id && title && !existingByTitle.has(title)) existingByTitle.set(title, id);
  }

  interface LockDecl {
    label: string;
    kind: string;
    prompt: string;
  }
  const lockDecls: LockDecl[] = [];
  for (let index = 0; index < rawLocks.length; index += 1) {
    const raw = rawLocks[index];
    if (!isRecord(raw)) {
      warnings.push(`locks[${index}] 不是对象，已跳过。`);
      continue;
    }
    const label = typeof raw.label === 'string' ? raw.label.trim() : '';
    if (!label) {
      warnings.push(`locks[${index}] 缺少 label，已跳过。`);
      continue;
    }
    const kindRaw = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : '';
    const kind = CANVAS_SHOT_KINDS.has(kindRaw) ? kindRaw : 'prop';
    if (kindRaw && kindRaw !== kind) {
      warnings.push(`locks[${index}]「${label}」的 kind "${kindRaw}" 不在 character/scene/prop/style，按 prop 处理。`);
    }
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    if (!prompt) {
      warnings.push(`locks[${index}]「${label}」缺少 prompt；画布没有同名节点时会创建空提示词节点。`);
    }
    lockDecls.push({ label, kind, prompt });
  }

  interface ShotSpec {
    title: string;
    type: 'Image' | 'Video';
    prompt: string;
    locks: string[];
    model?: string;
    parameters?: Record<string, unknown>;
    no: number;
  }
  const shots: ShotSpec[] = [];
  const usedNos = new Set<number>();
  let maxNo = 0;
  for (let index = 0; index < rawShots.length; index += 1) {
    const raw = rawShots[index];
    if (!isRecord(raw)) return failure(`shots[${index}] 必须是对象。`);
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    if (!prompt) return failure(`shots[${index}] 需要非空 prompt。`);
    const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : 'image';
    const type: 'Image' | 'Video' = rawType === 'video' ? 'Video' : 'Image';
    if (rawType !== 'image' && rawType !== 'video') {
      warnings.push(`shots[${index}] 的 type "${String(raw.type)}" 不在 image/video，按 Image 处理。`);
    }
    const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
    const explicitNo =
      Number.isSafeInteger(raw.no) && (raw.no as number) >= 1 && (raw.no as number) <= 999
        ? (raw.no as number)
        : null;
    const titleNo = rawTitle ? shotNumberFromTitle(rawTitle) : null;
    let no = explicitNo ?? titleNo;
    if (no === null) {
      no = maxNo + 1;
      warnings.push(`shots[${index}] 没有可解析的镜头号，已顺延为 ${no}。`);
    } else if (usedNos.has(no)) {
      const next = maxNo + 1;
      warnings.push(`shots[${index}] 的镜头号 ${no} 重复，已改为 ${next}（标题同步改写，原号保留给前面的镜头）。`);
      no = next;
    }
    if (explicitNo !== null && titleNo !== null && explicitNo !== titleNo) {
      warnings.push(`shots[${index}] 的 no=${explicitNo} 与标题号 ${titleNo} 不一致，按 no 改写标题。`);
    }
    let phrase = titlePhrase(rawTitle);
    if (phrase.length > 12) {
      phrase = phrase.slice(0, 12);
      warnings.push(`shots[${index}] 的标题短语超过 12 字，已截断。`);
    }
    const title = `镜头 ${String(no).padStart(2, '0')}${phrase ? ` ${phrase}` : ''}`;
    if (rawTitle && rawTitle !== title) {
      warnings.push(`shots[${index}] 标题规范为「${title}」。`);
    } else if (!rawTitle) {
      warnings.push(`shots[${index}] 未给 title，已使用「${title}」。`);
    }
    usedNos.add(no);
    maxNo = Math.max(maxNo, no);
    const lockLabels = Array.isArray(raw.locks)
      ? raw.locks.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
      : [];
    if (raw.duration !== undefined) {
      warnings.push(`shots[${index}] 的 duration 未自动应用：configure 需要同时给出 model 与 parameters。`);
    }
    const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined;
    const parameters = isRecord(raw.parameters) ? { ...raw.parameters } : undefined;
    shots.push({
      title,
      type,
      prompt,
      locks: [...new Set(lockLabels)],
      ...(model ? { model } : {}),
      ...(parameters ? { parameters } : {}),
      no,
    });
  }

  const columnsRaw = Number(input.columns);
  const columns = Number.isFinite(columnsRaw)
    ? Math.max(1, Math.min(6, Math.trunc(columnsRaw)))
    : DEFAULT_COLUMNS;
  const rows = Math.ceil(shots.length / columns);
  const anchorId = typeof input.anchorId === 'string' ? input.anchorId : '';
  const anchor = anchorId
    ? nodes.find(
        (raw): raw is Record<string, unknown> =>
          isRecord(raw) && raw.id === anchorId && typeof raw.x === 'number' && typeof raw.y === 'number',
      )
    : undefined;
  if (anchorId && !anchor) warnings.push(`anchorId "${anchorId}" 不在当前画布，已忽略排布锚点。`);

  const createLocks = input.createLocks !== false;
  interface MissingLock {
    decl: LockDecl;
    ref: string;
  }
  const missingLocks: MissingLock[] = [];
  const lockTargets = new Map<string, { label: string; kind: string; sourceId: string; created: boolean }>();
  for (const decl of lockDecls) {
    const existing = existingByTitle.get(decl.label);
    if (existing) {
      lockTargets.set(decl.label, { label: decl.label, kind: decl.kind, sourceId: existing, created: false });
      continue;
    }
    if (!createLocks) {
      warnings.push(`locks[] 的「${decl.label}」在画布上没有同名节点（createLocks:false，不创建也不连接）。`);
      continue;
    }
    const ref = `lock${missingLocks.length + 1}`;
    missingLocks.push({ decl, ref });
    lockTargets.set(decl.label, { label: decl.label, kind: decl.kind, sourceId: ref, created: true });
    warnings.push(`画布缺少锁节点「${decl.label}」：已创建 Image 节点，生成/定版后再用来锁镜头。`);
  }

  const lockColumns = Math.min(columns, Math.max(1, missingLocks.length));
  const lockRows = missingLocks.length ? Math.ceil(missingLocks.length / lockColumns) : 0;
  const lockHeight = lockRows ? lockRows * CELL_HEIGHT + PLACEMENT_MARGIN : 0;
  const width = columns * CELL_WIDTH;
  const height = lockHeight + Math.max(1, rows) * CELL_HEIGHT;
  const start = chooseStart(nodes, anchor, width, height);

  const operations: Array<Record<string, unknown>> = [];
  const locksPlaced: NonNullable<ShotListRecipeResult['locksPlaced']> = [];
  missingLocks.forEach(({ decl, ref }, index) => {
    const x = start.x + (index % lockColumns) * CELL_WIDTH;
    const y = start.y + Math.floor(index / lockColumns) * CELL_HEIGHT;
    operations.push({
      kind: 'create',
      ref,
      type: 'Image',
      x,
      y,
      title: decl.label,
      prompt: decl.prompt,
    });
    locksPlaced.push({ ref, label: decl.label, kind: decl.kind, x, y, type: 'Image', title: decl.label });
  });

  const shotStartY = start.y + lockHeight;
  const placed: ShotPlacement[] = [];
  const connectOperations: Array<Record<string, unknown>> = [];
  const connectSeen = new Set<string>();
  for (let index = 0; index < shots.length; index += 1) {
    const shot = shots[index];
    const ref = `shot${index + 1}`;
    const x = start.x + (index % columns) * CELL_WIDTH;
    const y = shotStartY + Math.floor(index / columns) * CELL_HEIGHT;
    operations.push({
      kind: 'create',
      ref,
      type: shot.type,
      x,
      y,
      title: shot.title,
      prompt: shot.prompt,
    });
    if (shot.model && shot.parameters) {
      operations.push({
        kind: 'configure',
        nodeId: ref,
        model: shot.model,
        parameters: shot.parameters,
      });
    }
    placed.push({ ref, x, y, type: shot.type, title: shot.title });
    for (const label of shot.locks) {
      let sourceId: string | undefined = lockTargets.get(label)?.sourceId;
      if (!sourceId) {
        sourceId = existingByTitle.get(label);
        if (sourceId) {
          warnings.push(`shots[${index}] 引用的锁「${label}」未在 locks[] 声明，但画布上已有同名节点，已直接连接。`);
        }
      }
      if (!sourceId) {
        warnings.push(`shots[${index}] 引用的锁「${label}」既不在 locks[] 也不在画布上，已跳过这条连线。`);
        continue;
      }
      const edge = `${sourceId}->${ref}`;
      if (connectSeen.has(edge)) continue;
      connectSeen.add(edge);
      connectOperations.push({ kind: 'connect', sourceId, targetId: ref });
    }
  }
  operations.push(...connectOperations);
  if (operations.length === 0) {
    return failure('canvas-shots/v1 没有可执行的操作：locks 都已存在且没有 shots。');
  }

  const locks: NonNullable<ShotListRecipeResult['locks']> = lockDecls.flatMap((decl) => {
    const target = lockTargets.get(decl.label);
    return target ? [{ label: target.label, kind: target.kind, created: target.created, sourceId: target.sourceId }] : [];
  });
  return {
    operations,
    count: shots.length,
    placed,
    anchorFound: Boolean(anchor),
    schema: 'canvas-shots/v1',
    warnings,
    locks,
    ...(locksPlaced.length > 0 ? { locksPlaced } : {}),
    ...(typeof input.style === 'string' && input.style.trim() ? { style: input.style.trim() } : {}),
  };
}

export function buildShotListRecipe(
  input: unknown,
  nodes: readonly unknown[],
): ShotListRecipeResult | RecipeFailure {
  if (!isRecord(input)) {
    return failure('recipe 需要对象参数，例如 {name:"shot-list", shots:[{prompt:"…"}]}。');
  }
  if (input.schema !== undefined) {
    if (input.schema !== 'canvas-shots/v1') {
      return failure(`未知 schema：${String(input.schema)}。目前支持 canvas-shots/v1。`);
    }
    return buildCanvasShotsRecipe(input, nodes);
  }
  if (input.name !== undefined && input.name !== 'shot-list') {
    return failure(`未知 recipe：${String(input.name)}。目前只支持 shot-list。`);
  }
  const rawShots = input.shots;
  if (!Array.isArray(rawShots) || rawShots.length === 0) {
    return failure('shot-list 需要非空 shots 数组（每项至少含 prompt）。');
  }
  if (rawShots.length > MAX_SHOTS) {
    return failure(`shots 最多 ${MAX_SHOTS} 个，收到 ${rawShots.length} 个。`);
  }

  const shots: Array<{ title: string; prompt: string; type: 'Image' | 'Video'; model?: string; parameters?: Record<string, unknown> }> = [];
  for (let index = 0; index < rawShots.length; index += 1) {
    const raw = rawShots[index];
    if (!isRecord(raw)) return failure(`shots[${index}] 必须是对象。`);
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    if (!prompt) return failure(`shots[${index}] 需要非空 prompt。`);
    const type = raw.type === 'Video' ? 'Video' : 'Image';
    const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined;
    const parameters = isRecord(raw.parameters) ? { ...raw.parameters } : undefined;
    shots.push({
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `镜头 ${index + 1}`,
      prompt,
      type,
      ...(model ? { model } : {}),
      ...(parameters ? { parameters } : {}),
    });
  }

  const requestedColumns = Number(input.columns);
  const columns = Number.isFinite(requestedColumns)
    ? Math.max(1, Math.min(6, Math.trunc(requestedColumns)))
    : DEFAULT_COLUMNS;
  const rows = Math.ceil(shots.length / columns);
  const width = columns * CELL_WIDTH;
  const height = rows * CELL_HEIGHT;

  const anchorId = typeof input.anchorId === 'string' ? input.anchorId : '';
  const anchor = anchorId
    ? (nodes.find(
        (raw): raw is Record<string, unknown> =>
          isRecord(raw) && raw.id === anchorId && typeof raw.x === 'number' && typeof raw.y === 'number',
      ))
    : undefined;
  const start = chooseStart(nodes, anchor, width, height);

  const operations: Array<Record<string, unknown>> = [];
  const placed: ShotPlacement[] = [];
  shots.forEach((shot, index) => {
    const ref = `shot${index + 1}`;
    const column = index % columns;
    const row = Math.floor(index / columns);
    const x = start.x + column * CELL_WIDTH;
    const y = start.y + row * CELL_HEIGHT;
    operations.push({
      kind: 'create',
      ref,
      type: shot.type,
      x,
      y,
      title: shot.title,
      prompt: shot.prompt,
    });
    if (shot.model && shot.parameters) {
      operations.push({
        kind: 'configure',
        nodeId: ref,
        model: shot.model,
        parameters: shot.parameters,
      });
    }
    placed.push({ ref, x, y, type: shot.type, title: shot.title });
  });

  return {
    operations,
    count: shots.length,
    placed,
    anchorFound: Boolean(anchor),
    warnings: [],
  };
}
