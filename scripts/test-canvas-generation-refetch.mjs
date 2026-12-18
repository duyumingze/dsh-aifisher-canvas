/**
 * 生成等待失败后的「重新获取」回归（v1.154）。
 *
 * 这条用例走真画布 + 真 host：
 *   自配通道提交 → 拿到任务号 → 查询暂时失败 → 节点报错并保留原任务号
 *     → 报错框里出现「重新获取」按钮
 *     → 上游原任务完成，点按钮只按任务号查询并下载结果
 *     → 节点成功、素材落盘，**上游提交次数仍为 1**（没有重复生成/重复扣费）
 *
 * 用法：node scripts/test-canvas-generation-refetch.mjs   （需要先 build）
 */
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  createCanvasDom,
  mountCanvasApp,
  seedResume,
  settle,
  startHost,
} from './lib/canvas-harness.mjs';

const lines = [];
let failures = 0;
function check(name, condition, extra = '') {
  if (!condition) failures += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
}

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

const PROJECT_ID = 'proj-refetch';
const NODE_ID = 'node-refetch';
const CHANNEL_LABEL = '超时恢复测试通道';
const MODEL_ID = 'test-relay-image';
const CANVAS_MODEL = `${CHANNEL_LABEL} · ${MODEL_ID}`;
const TASK_ID = 'relay-task-1';

/** 假中转站：POST 建任务；GET 先报错（模拟画布第一次查询失败），切 ready 后返回原任务结果。 */
const upstream = {
  base: '',
  posts: 0,
  gets: [],
  relayReady: false,
  pendingOnce: false,
  pendingPolls: new Map(),
};

const upstreamServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (status, body) => {
      const data = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': data.length });
      res.end(data);
    };
    if (req.method === 'GET' && url.pathname === '/result-1.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG_BYTES.length });
      return res.end(PNG_BYTES);
    }
    if (req.method === 'POST' && url.pathname === '/v1/image/generations') {
      upstream.posts += 1;
      let prompt = '';
      try {
        prompt = String(JSON.parse(Buffer.concat(chunks).toString('utf8'))?.prompt ?? '');
      } catch {
        prompt = '';
      }
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: prompt.includes('挂任务号测试') ? 'relay-pending' : TASK_ID,
          status: 'SUBMITTED',
        },
      });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/v1/image/generations/')) {
      const taskId = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      upstream.gets.push(taskId);
      if (taskId === 'relay-failed') {
        return json(200, {
          code: 'success',
          data: { task_id: taskId, status: 'FAILURE', fail_reason: '内容未通过审核' },
        });
      }
      if (taskId === 'relay-pending') {
        const polls = (upstream.pendingPolls.get(taskId) ?? 0) + 1;
        upstream.pendingPolls.set(taskId, polls);
        if (polls <= 2) {
          return json(200, { code: 'success', data: { task_id: taskId, status: 'IN_PROGRESS' } });
        }
        return json(200, {
          code: 'success',
          message: '',
          data: {
            task_id: taskId,
            status: 'SUCCESS',
            result_url: `${upstream.base}/result-1.png`,
            data: { content: { image_urls: [`${upstream.base}/result-1.png`] } },
          },
        });
      }
      if (!upstream.relayReady) {
        // 401 属于不可自动重试的查询失败：host 会立刻把 taskPending + taskId 交回画布。
        return json(401, { error: '暂时没查到原任务，稍后再查' });
      }
      if (upstream.pendingOnce) {
        upstream.pendingOnce = false;
        return json(200, { code: 'success', data: { task_id: taskId, status: 'IN_PROGRESS' } });
      }
      return json(200, {
        code: 'success',
        message: '',
        data: {
          task_id: taskId,
          status: 'SUCCESS',
          result_url: `${upstream.base}/result-1.png`,
          data: { content: { image_urls: [`${upstream.base}/result-1.png`] } },
        },
      });
    }
    return json(404, { error: 'no such path', path: url.pathname });
  });
});
await new Promise((done) => upstreamServer.listen(0, '127.0.0.1', done));
upstream.base = `http://127.0.0.1:${upstreamServer.address().port}`;

const host = await startHost({
  env: {
    ARK_API_KEY: null,
    AIFISHER_CLOUD_BASE_URL: null,
    AIFISHER_CLOUD_API_KEY: null,
  },
});

const saveChannel = await host.hostApi('POST', '/cloud-channels', {
  action: 'save',
  channel: {
    label: CHANNEL_LABEL,
    baseUrl: `${upstream.base}/v1`,
    apiKey: 'sk-refetch-test',
    dialect: 'workfisher',
    timeoutMs: 5000,
    models: [{ id: MODEL_ID, kind: 'image' }],
  },
});
const savedChannel = saveChannel.json().channels?.[0] ?? {};
check(
  '预置自配通道（FisherAI 方言 + 一个图片模型）',
  saveChannel.status === 200 && Boolean(savedChannel.id),
  `${saveChannel.status} ${saveChannel.text.slice(0, 160)}`,
);

const node = {
  id: NODE_ID,
  type: 'Image',
  x: 0,
  y: 0,
  prompt: '一只猫在雨里走过霓虹街道',
  status: 'idle',
  imageModel: CANVAS_MODEL,
  imageMode: 'text-to-image',
  aspectRatio: '16:9',
  resolution: '1K',
  parentIds: [],
  projectId: PROJECT_ID,
  width: 224,
  height: 209,
  generateCount: 1,
};
const saveProject = await host.hostApi('POST', '/workflows', {
  id: PROJECT_ID,
  revision: 0,
  title: '重新获取验证',
  nodes: [node],
  groups: [],
  viewport: { x: 0, y: 0, zoom: 1 },
});
check(
  '预置项目节点（Image，模型来自自配通道）',
  saveProject.status === 200,
  String(saveProject.text).slice(0, 160),
);

async function savedNode() {
  const result = await host.hostApi('GET', `/workflows/${PROJECT_ID}`);
  if (result.status !== 200) return undefined;
  try {
    return (JSON.parse(result.text).nodes ?? []).find((item) => item.id === NODE_ID);
  } catch {
    return undefined;
  }
}

async function waitFor(probe, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await probe();
    if (last) return last;
    await settle(200);
  }
  return last;
}

const nodeFetch = globalThis.fetch;
const { window } = await createCanvasDom({ dispatch: host.dispatch });
{
  const routedFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    if (/^https?:\/\//i.test(url)) return nodeFetch(input, init);
    return routedFetch(input, init);
  };
  globalThis.fetch = window.fetch;
}
seedResume(window, PROJECT_ID);
const { container, handle } = await mountCanvasApp(window);
await settle(1500);

const nodeElement = () => container.querySelector(`[data-node-id="${NODE_ID}"]`);
const generateButton = () =>
  nodeElement()?.querySelector('button[aria-label="生成图片"]') ??
  nodeElement()?.querySelector('button[aria-label="正在生成图片"]');
const refetchButton = () =>
  nodeElement()?.querySelector('[data-fisherai-generation-refetch-button="true"]');

await settle(500);
check('画布渲染出那个 Image 节点', Boolean(nodeElement()), container.innerHTML.slice(0, 160));

async function selectNode() {
  const element = nodeElement();
  if (!element) return false;
  const options = {
    bubbles: true,
    cancelable: true,
    clientX: 60,
    clientY: 60,
    button: 0,
    buttons: 1,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
  };
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click']) {
    element.dispatchEvent(new window.MouseEvent(type, options));
  }
  return (await waitFor(async () => element.getAttribute('data-node-selected') === 'true', 8000)) === true;
}

check('节点可选中', await selectNode());
const button = await waitFor(async () => generateButton(), 8000);
check('生成按钮可用', button?.disabled === false, String(button?.disabled));

// ---------------------------------------------------------------- 1. 首次生成：查询失败 → 报错并保留任务号

button?.click();
const errored = await waitFor(async () => {
  const saved = await savedNode();
  return saved?.status === 'error' ? saved : null;
}, 15000);

check('首次生成失败后节点为 error', errored?.status === 'error', String((await savedNode())?.status));
check(
  '上游只提交了 1 次（任务号为 relay-task-1）',
  upstream.posts === 1 && errored?.generationTaskId === TASK_ID,
  `posts=${upstream.posts} taskId=${String(errored?.generationTaskId)}`,
);
check(
  '节点保留了原任务的通道与模型信息',
  errored?.generationTaskChannelId === savedChannel.id &&
    errored?.generationTaskModel === MODEL_ID &&
    errored?.generationTaskKind === 'image',
  JSON.stringify({
    channelId: errored?.generationTaskChannelId,
    model: errored?.generationTaskModel,
    kind: errored?.generationTaskKind,
  }),
);
check(
  '报错文案说明了查询失败原因',
  String(errored?.errorMessage).includes('查询云端通道') &&
    String(errored?.errorMessage).includes('HTTP 401'),
  String(errored?.errorMessage).slice(0, 180),
);

const refetch = await waitFor(async () => refetchButton(), 8000);
check('报错框里出现「重新获取」按钮', Boolean(refetch), refetch?.textContent ?? '(none)');
check(
  '按钮提示写明只查原任务、不重新生成或扣费',
  String(nodeElement()?.textContent).includes('不会重新生成或扣费') &&
    String(refetch?.getAttribute('title')).includes(TASK_ID),
  String(refetch?.getAttribute('title')),
);

// ---------------------------------------------------------------- 2. 点重新获取：只按任务号查询并下载

upstream.relayReady = true;
upstream.pendingOnce = true;
const getsBefore = upstream.gets.length;
refetch?.click();

const pending = await waitFor(
  async () =>
    String(nodeElement()?.textContent).includes('原任务还在生成') ||
    String(nodeElement()?.textContent).includes('继续等待')
      ? true
      : null,
  8000,
);
check(
  '原任务还在跑时按钮变忙并提示继续等待（不要求用户反复点）',
  pending === true && Boolean(refetchButton()?.disabled),
  String(nodeElement()?.textContent).slice(-180),
);
check(
  '重新获取期间生成按钮被锁住（不会一边取旧结果一边又发起新生成）',
  generateButton()?.disabled === true,
  String(generateButton()?.disabled),
);

const done = await waitFor(async () => {
  const saved = await savedNode();
  return saved?.status === 'success' ? saved : null;
}, 25000);
const finalNode = (await savedNode()) ?? {};
check('点「重新获取」后节点最终 success', done?.status === 'success', String(finalNode.status));
check(
  '重新获取没有重新提交生成（上游 POST 仍是 1 次）',
  upstream.posts === 1,
  `posts=${upstream.posts}`,
);
check(
  '重新获取确实按任务号查询了两次以上（失败查询 + 成功查询）',
  upstream.gets.length > getsBefore && upstream.gets.at(-1) === TASK_ID,
  JSON.stringify(upstream.gets),
);
check(
  '结果 URL 指向本站素材库',
  String(finalNode.resultUrl).startsWith('/api/aifisher/canvas/media/'),
  String(finalNode.resultUrl),
);
check(
  '结果图字节真的落盘了（上游临时链接过期后素材仍在）',
  (() => {
    if (!finalNode.resultUrl) return false;
    const rel = decodeURIComponent(
      String(finalNode.resultUrl).split('?')[0].replace('/api/aifisher/canvas/media/', ''),
    );
    return existsSync(
      join(host.fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', ...rel.split('/')),
    );
  })(),
  String(finalNode.resultUrl),
);
check(
  '成功后节点上清掉原任务号，按钮不再出现',
  finalNode.generationTaskId === undefined && !refetchButton(),
  JSON.stringify({ taskId: finalNode.generationTaskId, button: Boolean(refetchButton()) }),
);

// ---------------------------------------------------------------- 3. 上游明确失败：报错但不再给重新获取入口

{
  const failed = await host.hostApi('POST', '/generation-refetch', {
    kind: 'image',
    taskId: 'relay-failed',
    channelId: savedChannel.id,
    model: MODEL_ID,
    projectId: PROJECT_ID,
    nodeId: NODE_ID,
    prompt: '失败任务',
  });
  const failedBody = failed.json();
  check(
    '原任务明确失败时回 502 CHANNEL_TASK_FAILED',
    failed.status === 502 && failedBody.code === 'CHANNEL_TASK_FAILED',
    `${failed.status} ${failed.text.slice(0, 180)}`,
  );
  check(
    '上游失败原因原样带回（不再提供重新获取）',
    failedBody.taskPending === false && String(failedBody.error).includes('内容未通过审核'),
    JSON.stringify({ taskPending: failedBody.taskPending, error: failedBody.error }),
  );
}

// ---------------------------------------------------------------- 4. 宿主拿到任务号就挂进日记（画布先超时也能显示按钮）

{
  const postsBefore = upstream.posts;
  const generating = host.hostApi('POST', '/generate-image', {
    imageModel: MODEL_ID,
    prompt: '挂任务号测试',
    projectId: PROJECT_ID,
    nodeId: 'node-pending-journal',
    generationAttemptId: 'att-pending-journal',
    aspectRatio: '1:1',
    resolution: '1K',
    generateCount: 1,
  });
  let pendingBody = null;
  for (let i = 0; i < 80 && !pendingBody; i += 1) {
    await settle(50);
    const status = await host.hostApi(
      'GET',
      '/generation-status/node-pending-journal?attemptId=att-pending-journal',
    );
    const body = status.json();
    if (body.status === 'pending' && body.taskId === 'relay-pending') pendingBody = body;
  }
  check(
    '轮询还 pending 时 generation-status 就带原任务号与通道 id',
    pendingBody?.taskPending === true && pendingBody?.channelId === savedChannel.id,
    JSON.stringify(pendingBody),
  );
  const generated = await generating;
  check(
    '挂任务号的那次生成照常收尾（不影响原生成链路）',
    generated.status === 200 && upstream.posts === postsBefore + 1,
    `${generated.status} posts=${upstream.posts}`,
  );
}

// ---------------------------------------------------------------- 5. 重新获取阶段没有额外提交

check(
  '重新获取阶段没有额外提交（唯一新增的一次来自上面显式发起的挂任务号测试）',
  upstream.posts === 2,
  `posts=${upstream.posts}`,
);

try {
  handle.dispose();
} catch {
  /* 卸载失败不影响本用例的生成链路判定 */
}
upstreamServer.close();
const { rmSync } = await import('node:fs');
rmSync(host.fakeHome, { recursive: true, force: true });

const pass = lines.filter((line) => line.startsWith('PASS')).length;
lines.push('');
lines.push(`SUMMARY pass=${pass} fail=${failures}`);
console.log(lines.join('\n'));
process.exit(failures === 0 ? 0 : 1);
