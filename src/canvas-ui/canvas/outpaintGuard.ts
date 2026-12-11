/**
 * 扩图档位护栏（v1.126）。
 *
 * 用户原话（2026-12-12）：**「图像编辑的扩图功能会将图片压缩，修复一下」**，
 * 追问具体是哪一处后补了一句：
 * **「就比如说我正常1080，16：9的图，我扩成21:9后，中间原来那一部分的图会被压缩成720甚至更低」**。
 *
 * 病根不是「扩图画面」（那张图逐像素无损：2026-12-12 拿 annotation-8273bc8b.png 与
 * media-f5ae698b.png 比过，区域差值为 0），而是**生成节点的像素档位会被改小**：
 * 计划里按画面大小算出来的档位（如 2K）在换模型 / 改档位 / 恢复重试之后可能落回 1K，
 * 于是端点按 1K 出图 —— 1920×1080 扩成 21:9（画面 2520×1080）却只回 1916×821，
 * 画面中间那块原图被等比压掉，用户看到的就是「原图那一块被压成 720 甚至更低」。
 *
 * 所以这里给一条**只往上抬**的护栏：凡是「扩图 · 比例」草稿节点，档位低于
 * 「扩图画面」像素时，抬到刚好够的那一档。它挂在 vendor 的 updateCanvasNode 上
 * （桥名 `__FISHERAI_OUTPAINT_TIER_GUARD__`，补丁见 scripts/vendor-aifisher.mjs），
 * 所以换模型、手动点档位、生成恢复写回档位这三条路都会被它兜住。
 *
 * 判据与 `CanvasOutpaint.ts` 的 `outpaintResolutionFor` 同一套：
 *   - 模型声明了 `resolutionPixels`（面积档，ZZAI / FisherAI 的 GPT Image 系）→ 比面积；
 *   - 没声明 → 比长边（`1K/2K/4K` = 1024/2048/4096），与 host 的 `sizeForRequest` 同一口径。
 * 面积口径留 3% 余量，免得因为取整差几个像素白跳一档。
 *
 * 这一份是**纯函数 + 一个 window 桥**：不读 DOM、不改节点，返回值才是「该用的档位」。
 */

/** 节点上护栏要读的字段（画布节点在这些字段上是宽松对象）。 */
export interface GuardNode {
  id?: string;
  type?: string;
  title?: unknown;
  parentIds?: unknown;
  resolution?: unknown;
  imageModel?: unknown;
  resultAspectRatio?: unknown;
}

/** 模型目录条目的相关字段。 */
export interface GuardModel {
  name?: unknown;
  resolutions?: unknown;
  resolutionPixels?: unknown;
}

/** 档位名 → 数字（`1.5K` → 1.5；`自动` / 认不出的词 → 0）。 */
export function guardTierValue(tier: unknown): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*[kK]\s*$/.exec(String(tier ?? ''));
  return match ? Number(match[1]) : 0;
}

/** 这一档大约多少像素（面积）：模型声明优先，否则按「长边 = 数字 × 1024」估成正方形面积。 */
export function guardTierPixels(model: GuardModel | null | undefined, tier: string): number {
  const declared = Number(
    ((model?.resolutionPixels ?? null) as Record<string, unknown> | null)?.[tier],
  );
  if (Number.isFinite(declared) && declared > 0) return declared;
  const value = guardTierValue(tier);
  return value > 0 ? (value * 1024) ** 2 : 0;
}

/** 这一档的**长边**像素（`2K` → 2048）：没声明面积的端点（OpenAI 兼容那类）按长边给档。 */
export function guardTierLongSide(tier: unknown): number {
  const value = guardTierValue(tier);
  return value > 0 ? Math.round(value * 1024) : 0;
}

/** 模型是不是按「面积」给档（声明了 `resolutionPixels` 的才走面积口径）。 */
function usesAreaTiers(model: GuardModel | null | undefined): boolean {
  const pixels = model?.resolutionPixels;
  return Boolean(pixels) && typeof pixels === 'object' && Object.keys(pixels as object).length > 0;
}

/** 模型能选、且是像素档的那些档位（从小到大）。 */
export function guardTiers(model: GuardModel | null | undefined): string[] {
  const list = Array.isArray(model?.resolutions) ? (model.resolutions as unknown[]) : [];
  return list
    .filter((tier): tier is string => typeof tier === 'string' && guardTierValue(tier) > 0)
    .sort((a, b) => guardTierValue(a) - guardTierValue(b));
}

/** 「扩图画面」节点的真实像素（`resultAspectRatio` 形如 `2520/1080`）。判不出来回 0。 */
export function guardCanvasPixels(nodes: GuardNode[], node: GuardNode): number {
  const size = guardCanvasSize(nodes, node);
  return size ? size.width * size.height : 0;
}

/** 「扩图画面」的宽高（长边判据要用）。判不出来回 null。 */
export function guardCanvasSize(
  nodes: GuardNode[],
  node: GuardNode,
): { width: number; height: number } | null {
  const parents = Array.isArray(node?.parentIds) ? (node.parentIds as unknown[]) : [];
  const parentId = typeof parents[0] === 'string' ? parents[0] : '';
  if (!parentId) return null;
  const parent = nodes.find((candidate) => candidate?.id === parentId);
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(String(parent?.resultAspectRatio ?? ''));
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

/** 这个节点是不是「扩图 · 比例」草稿（标题是 2026-10-17 起就定死的那个格式）。 */
export function isOutpaintDraft(node: GuardNode | null | undefined): boolean {
  if (!node || String(node.type ?? '') !== 'Image') return false;
  return /^扩图\s*·/.test(String(node.title ?? ''));
}

/**
 * 护栏本体：这个节点当前档位**够不够**，不够就回「该抬到哪一档」。
 *
 * 返回 `null` = 不动。以下情况一律不动（宁可不改，也不能瞎改）：
 *   - 不是扩图草稿 / 不是 Image 节点；
 *   - 找不到「扩图画面」或它的真实像素（老数据没有 `resultAspectRatio`）；
 *   - 模型没找到 / 模型没有任何像素档（这时档位本来就不由我们决定）；
 *   - 当前档位已经够（含用户自己选了更高档）。
 */
export function guardOutpaintTier(
  node: GuardNode | null | undefined,
  nodes: GuardNode[],
  models: GuardModel[],
): string | null {
  if (!isOutpaintDraft(node)) return null;
  const size = guardCanvasSize(nodes, node as GuardNode);
  if (!size) return null;
  const name = String(node?.imageModel ?? '').trim();
  if (!name) return null;
  const model = models.find((candidate) => String(candidate?.name ?? '') === name);
  if (!model) return null;
  const tiers = guardTiers(model);
  if (!tiers.length) return null;
  // 与 outpaintResolutionFor 同一套口径：声明了面积档就比面积，否则比长边（端点按长边给档）。
  const fit = usesAreaTiers(model)
    ? (tiers.find((tier) => guardTierPixels(model, tier) >= size.width * size.height * 0.97) ??
      tiers[tiers.length - 1])
    : (tiers.find((tier) => guardTierLongSide(tier) >= Math.max(size.width, size.height)) ??
      tiers[tiers.length - 1]);
  const current = guardTierValue(node?.resolution);
  const needed = guardTierValue(fit);
  // 当前档位认不出（空 / `Auto`）时也抬上去：扩图节点不该靠模型默认值碰运气。
  if (current >= needed) return null;
  return fit;
}

/**
 * 把护栏挂到 window 上（vendor 半与本层是两个模块实例，只能走全局桥）。
 *
 * 读它的地方：`vendor/aifisher/src/stable/nodes/canvasNodeOperations.ts` 的
 * `updateCanvasNode` —— 每次节点被 patch（换模型 / 改档位 / 生成恢复写回）都会问一次。
 */
export function installOutpaintTierGuard(): { dispose: () => void } {
  const holder = window as unknown as {
    __FISHERAI_OUTPAINT_TIER_GUARD__?: (
      node: GuardNode,
      nodes: GuardNode[],
      models: GuardModel[],
    ) => string | null;
  };
  const guard = (node: GuardNode, nodes: GuardNode[], models: GuardModel[]) => {
    const raised = guardOutpaintTier(node, nodes, models ?? []);
    if (raised && typeof console !== 'undefined') {
      // 只在真的抬了档时留一行，排查「扩图怎么又糊了」时能直接看到根因。
      console.info(
        `[outpaint] 档位护栏：${String(node?.resolution ?? '—')} → ${raised}` +
          `（扩图画面 ${guardCanvasPixels(nodes ?? [], node)} px，${String(node?.title ?? '')}）`,
      );
    }
    return raised;
  };
  holder.__FISHERAI_OUTPAINT_TIER_GUARD__ = guard;
  return {
    dispose() {
      if (holder.__FISHERAI_OUTPAINT_TIER_GUARD__ === guard) {
        delete holder.__FISHERAI_OUTPAINT_TIER_GUARD__;
      }
    },
  };
}
