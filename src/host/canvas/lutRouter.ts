/**
 * LUT 库路由（v1.132，分组/改名 v1.138）：`/api/aifisher/canvas/luts/*`
 *
 *   GET    /luts                        库里有哪些表 + 分组
 *   GET    /luts/<id>                   取一支 `.cube` 原文（text/plain）
 *   POST   /luts                        导入一支（`{name,text}`，同名覆盖）
 *   DELETE /luts/<id>                   删一支
 *   POST   /luts/<id>/meta              改显示名 / 分组（`{title?, groupId?}`）
 *   POST   /luts/groups                 新建分组（`{name}`）
 *   PATCH  /luts/groups/<id>            分组改名（`{name}`）
 *   DELETE /luts/groups/<id>            删分组（组里的表回未分组，不删表）
 *   POST   /luts/fit                    一对图 → 拟一支表（需要 mediaStore 定位本机素材）
 *
 * 为什么单独一个文件：和 grademirror 一样，`restRouter.ts` 只负责「把段落分给谁」，
 * 每个能力自带一套错误码（LUT_*），塞进总路由会让它继续变胖。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonBody, sendJson } from '../http/httpUtil';
import type { MediaStore } from './mediaStore';
import {
  MAX_LUT_BYTES,
  createLutGroup,
  deleteLut,
  deleteLutGroup,
  listLuts,
  readLutText,
  renameLutGroup,
  sanitizeLutId,
  saveLutText,
  setLutMeta,
} from './lutLibrary';
import { fitLutFromPair } from './lutFit';

export interface LutRouteDeps {
  /** 画布数据目录（`dirname(store.filePath)`）：库在 `<它>/luts/`。 */
  dataDir: string;
  /** 拟 LUT 要解析本机素材路径；缺省时 /luts/fit 回 503。 */
  mediaStore?: MediaStore;
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text, 'utf8'),
  });
  res.end(text);
}

export async function handleLutApi(input: {
  req: IncomingMessage;
  res: ServerResponse;
  parts: string[];
  deps: LutRouteDeps;
}): Promise<boolean> {
  const { req, res, parts, deps } = input;
  if (parts[0] !== 'luts') return false;
  const method = (req.method ?? 'GET').toUpperCase();

  // ---- 分组：新建 / 改名 / 删除 ----
  if (parts[1] === 'groups') {
    if (parts.length === 2 && method === 'POST') {
      const body = (await readJsonBody(req, 8 * 1024)) as { name?: unknown } | null;
      const group = await createLutGroup(deps.dataDir, body?.name);
      if (!group) {
        sendJson(res, 422, { error: '分组名不能为空（1–40 字）。', code: 'LUT_GROUP_NAME' });
        return true;
      }
      sendJson(res, 200, { ok: true, group });
      return true;
    }
    if (parts.length === 3 && method === 'PATCH') {
      const body = (await readJsonBody(req, 8 * 1024)) as { name?: unknown } | null;
      const group = await renameLutGroup(deps.dataDir, parts[2], body?.name);
      if (!group) {
        sendJson(res, 404, { error: '没有这个分组（或名字不合法）。', code: 'LUT_GROUP_MISSING' });
        return true;
      }
      sendJson(res, 200, { ok: true, group });
      return true;
    }
    if (parts.length === 3 && method === 'DELETE') {
      const ok = await deleteLutGroup(deps.dataDir, parts[2]);
      sendJson(res, ok ? 200 : 404, {
        ok,
        ...(ok ? {} : { error: '没有这个分组。', code: 'LUT_GROUP_MISSING' }),
      });
      return true;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  }

  // ---- 列表 ----
  if (parts.length === 1 && method === 'GET') {
    const library = await listLuts(deps.dataDir);
    sendJson(res, 200, { ok: true, dir: deps.dataDir, luts: library.luts, groups: library.groups });
    return true;
  }

  // ---- 导入 ----
  if (parts.length === 1 && method === 'POST') {
    // .cube 是文本，65³ 约 6.6MB；留一倍余量
    const body = (await readJsonBody(req, Math.ceil(MAX_LUT_BYTES * 1.5))) as
      | { name?: unknown; text?: unknown }
      | null;
    if (!body || typeof body !== 'object') {
      sendJson(res, 422, { error: '导入要 JSON：{name, text}。', code: 'INVALID' });
      return true;
    }
    const text = typeof body.text === 'string' ? body.text : '';
    const name = typeof body.name === 'string' ? body.name : '';
    const saved = await saveLutText(deps.dataDir, { name, text });
    if ('error' in saved) {
      sendJson(res, 422, { error: saved.error, code: saved.code });
      return true;
    }
    sendJson(res, 200, { ok: true, lut: saved.entry });
    return true;
  }

  // ---- 拟 LUT ----
  if (parts.length === 2 && parts[1] === 'fit' && method === 'POST') {
    if (!deps.mediaStore) {
      sendJson(res, 503, { error: '素材库不可用，无法拟 LUT。', code: 'LUT_MEDIA_UNAVAILABLE' });
      return true;
    }
    const body = (await readJsonBody(req, 256 * 1024)) as {
      sourceUrl?: unknown;
      referenceUrl?: unknown;
      size?: unknown;
      name?: unknown;
      method?: unknown;
      lightness?: unknown;
    } | null;
    const sourceUrl = typeof body?.sourceUrl === 'string' ? body.sourceUrl.trim() : '';
    const referenceUrl = typeof body?.referenceUrl === 'string' ? body.referenceUrl.trim() : '';
    if (!sourceUrl || !referenceUrl) {
      sendJson(res, 422, {
        error: 'sourceUrl / referenceUrl 两个都要给（原片 + 调色参考）。',
        code: 'INVALID',
      });
      return true;
    }
    // 认不出的 method 一律按默认（统计）走：这是可选项，不该让整次拟合失败。
    const method = body?.method === 'pair' ? 'pair' : 'stats';
    const lightness = body?.lightness === 'keep' ? 'keep' : 'match';
    const result = await fitLutFromPair({
      dataDir: deps.dataDir,
      mediaStore: deps.mediaStore,
      sourceUrl,
      referenceUrl,
      ...(typeof body?.size === 'number' && Number.isFinite(body.size) ? { size: body.size } : {}),
      ...(typeof body?.name === 'string' && body.name ? { name: body.name } : {}),
      method,
      lightness,
    });
    if ('error' in result) {
      sendJson(res, result.status, { error: result.error, code: result.code });
      return true;
    }
    sendJson(res, 200, { ok: true, lut: result.entry });
    return true;
  }

  // ---- 改显示名 / 分组 ----
  if (parts.length === 3 && parts[2] === 'meta' && method === 'POST') {
    const body = (await readJsonBody(req, 8 * 1024)) as
      | { title?: unknown; groupId?: unknown }
      | null;
    if (!body || typeof body !== 'object' || (!('title' in body) && !('groupId' in body))) {
      sendJson(res, 422, { error: '要给 title 或 groupId 其中之一。', code: 'INVALID' });
      return true;
    }
    if (!sanitizeLutId(parts[1])) {
      sendJson(res, 422, { error: 'LUT 文件名不合法。', code: 'LUT_BAD_NAME' });
      return true;
    }
    const ok = await setLutMeta(deps.dataDir, parts[1], body);
    sendJson(res, ok ? 200 : 404, {
      ok,
      ...(ok ? {} : { error: '库里没有这支 LUT。', code: 'LUT_MISSING' }),
    });
    return true;
  }

  // ---- 单支：取原文 / 删除 ----
  if (parts.length === 2) {
    const id = sanitizeLutId(parts[1]);
    if (!id) {
      sendJson(res, 422, { error: 'LUT 文件名不合法。', code: 'LUT_BAD_NAME' });
      return true;
    }
    if (method === 'GET') {
      const text = await readLutText(deps.dataDir, id);
      if (text === null) {
        sendJson(res, 404, { error: '库里没有这支 LUT。', code: 'LUT_MISSING' });
        return true;
      }
      sendText(res, 200, text);
      return true;
    }
    if (method === 'DELETE') {
      const ok = await deleteLut(deps.dataDir, id);
      sendJson(res, ok ? 200 : 500, {
        ok,
        ...(ok ? {} : { error: '删除失败（文件可能被占用）。', code: 'LUT_DELETE_FAILED' }),
      });
      return true;
    }
    sendJson(res, 405, { error: 'method not allowed' });
    return true;
  }

  sendJson(res, 404, { error: '未知的 LUT 路由。', code: 'NOT_PORTED' });
  return true;
}
