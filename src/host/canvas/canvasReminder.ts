/**
 * 「上一轮该调 canvas_control 却没调」的兜底提醒（P2）。
 *
 * DSH 没有 tool_choice 强制，弱模型/长上下文下可能只回一段文字而不动手。这里在
 * agent/pre-step 里看两件事：
 *   1. 本轮用户消息是否像画布操作请求（画布/节点/分镜/镜头/出图/视频/改图…）；
 *   2. 会话历史里上一轮（最后一个用户消息之后的助手回合）有没有出现过 canvas_control 的 tool-call。
 * 只在「像画布任务 + 上一轮没调」时追加一条短提醒；每会话最多一次；历史读不到或纯问答不触发。
 */
import { messageText } from './nodeReferences';

export const CANVAS_TOOL_REMINDER =
  '【画布提醒｜宿主自动注入，不是用户发言】上一轮用户要求的是画布操作，但上一轮没有调用 canvas_control。' +
  '本轮若仍需在画布上操作，请直接调用 canvas_control（不确定字段先 action:"guide"）；纯知识问答请忽略本提醒。';

/** 用户消息是否像「要动画布」的请求（宽口径，宁可多提醒一次也不漏节点/分镜任务）。 */
const CANVAS_INTENT_PATTERN =
  /画布|节点|分镜|镜头|出图|出视频|生成(?:一|几|这|那)?(?:张|个|段)?(?:图片|图像|视频|音频|图)?|加\s*(?:\d{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:张|个|幅)\s*(?:图|图片|图像|画面)|改图|重绘|扩图|拆图|连线|连接|锚点|参考图|提示词|分辨率|宽高比|批量|准备(?:生成|一批)|锁(?:定|脸)|分镜板|故事板/i;

export function isCanvasIntentText(text: string): boolean {
  return typeof text === 'string' && text.trim().length > 0 && CANVAS_INTENT_PATTERN.test(text);
}

export interface PreviousTurnInfo {
  /** 历史里有没有「用户消息 + 后续助手消息」构成的上一轮。 */
  hasPreviousTurn: boolean;
  /** 上一轮助手回合里是否出现 canvas_control 的 tool-call。 */
  canvasToolCalled: boolean;
}

function contentBlocks(message: unknown): Array<Record<string, unknown>> {
  if (!message || typeof message !== 'object') return [];
  const content = (message as { content?: unknown }).content;
  return Array.isArray(content)
    ? content.filter((block): block is Record<string, unknown> => Boolean(block) && typeof block === 'object')
    : [];
}

/** 从会话历史里判断「上一个已完成回合」有没有调 canvas_control。 */
export function previousTurnInfo(history: unknown): PreviousTurnInfo {
  if (!Array.isArray(history) || history.length === 0) {
    return { hasPreviousTurn: false, canvasToolCalled: false };
  }
  let lastUserIndex = -1;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index] as { role?: unknown } | null;
    if (message?.role === 'user') {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0) return { hasPreviousTurn: false, canvasToolCalled: false };
  const after = history.slice(lastUserIndex + 1);
  const hasAssistant = after.some((raw) => (raw as { role?: unknown } | null)?.role === 'assistant');
  if (!hasAssistant) return { hasPreviousTurn: false, canvasToolCalled: false };
  const canvasToolCalled = after.some((raw) => {
    const message = raw as { role?: unknown } | null;
    if (message?.role !== 'assistant') return false;
    return contentBlocks(raw).some(
      (block) => block.type === 'tool-call' && block.name === 'canvas_control',
    );
  });
  return { hasPreviousTurn: true, canvasToolCalled };
}

export function shouldRemindCanvasTool(input: {
  history: unknown;
  userText: string;
  alreadyReminded: boolean;
}): boolean {
  if (input.alreadyReminded) return false;
  if (!isCanvasIntentText(input.userText)) return false;
  const previous = previousTurnInfo(input.history);
  return previous.hasPreviousTurn && !previous.canvasToolCalled;
}

export interface SimpleAddImagesRequest {
  count: number;
  /** 用户顺带给的画面描述（没有就是空串；空提示词节点仍可创建）。 */
  prompt: string;
}

const CN_NUM: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12,
};

/**
 * 识别最简单的「加 N 张图」确定性请求（P2 fallback）。
 *
 * 只匹配整句就是「帮我/再/加 N 张图 [，可选描述]」这种形状；稍复杂的要求仍交给模型。最多 12 张。
 */
export function parseSimpleAddImages(text: string): SimpleAddImagesRequest | null {
  const flat = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!flat) return null;
  const match = /^(?:请|帮我|麻烦)?\s*(?:再)?(?:加|添加|来|建|新建)\s*(\d{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:张|个|幅)\s*(?:图|图片|图像|画面)\s*(?:[，,。:：]\s*(.+))?$/i.exec(flat);
  if (!match) return null;
  const rawCount = match[1];
  const count = /^\d+$/.test(rawCount) ? Number(rawCount) : CN_NUM[rawCount];
  if (!Number.isSafeInteger(count) || count < 1 || count > 12) return null;
  const prompt = (match[2] ?? '').trim().slice(0, 800);
  return { count, prompt };
}

export { messageText };
