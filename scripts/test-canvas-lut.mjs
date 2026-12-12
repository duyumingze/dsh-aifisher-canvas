/**
 * LUT 库回归（v1.132）—— `.cube` 解析 + 库路由 + 拟 LUT。
 *
 * 两段：
 *   A. **纯逻辑**：直接 import `src/client/canvas/compositor/lutCube.ts`（node --experimental-strip-types），
 *      验解析/采样/写回/定义域归一 —— 真机没有 GL，GL 那半在 browser-check 里另验。
 *   B. **真路由**：起 DSH 宿主（lib/index.js），用假 req/res 打
 *      `/luts`（增删查）与 `/luts/fit`（一对图 → 一支表）。
 *
 * 拟 LUT 那几条需要本机 ffmpeg（解像素）；这台机器没有 ffmpeg 时那几条会标 SKIP，
 * 其余照跑 —— 和 test-media-editing 对 ffmpeg 的态度一致。
 *
 * 用法：node scripts/test-canvas-lut.mjs   （需要先 build）
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lines = [];
let pass = 0;
let fail = 0;
let skipped = 0;

function check(name, condition, extra = '') {
  if (condition) pass += 1;
  else fail += 1;
  lines.push(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  [${extra}]` : ''}`);
}

function skip(name, why) {
  skipped += 1;
  lines.push(`SKIP  ${name}  [${why}]`);
}

// ---------------------------------------------------------------- A. 纯逻辑

const lutSource = pathToFileURL(
  join(ROOT, 'src/client/canvas/compositor/lutCube.ts'),
).href;

const probeScript = `
import {
  applyCube,
  cubeToText,
  identityCube,
  MAX_LUT_SIZE,
  parseCubeText,
  resampleCube,
  sampleCubeGrid,
} from ${JSON.stringify(lutSource)};

const identity = identityCube(2);
const roundTrip = parseCubeText(cubeToText(identity));
const flat = parseCubeText([
  'TITLE "curve"',
  'LUT_1D_SIZE 3',
  '0.000000 0.000000 1.000000',
  '0.250000 0.500000 0.500000',
  '1.000000 1.000000 0.000000',
].join('\\n'));

const domainText = [
  'LUT_3D_SIZE 2',
  'DOMAIN_MIN 0 0 0',
  'DOMAIN_MAX 2 2 2',
];
// 格点 (r,g,b) 对应输入 2r,2g,2b，输出 = 输入/2（即 0 → 0、2 → 1）
for (let b = 0; b < 2; b += 1) {
  for (let g = 0; g < 2; g += 1) {
    for (let r = 0; r < 2; r += 1) {
      domainText.push([r, g, b].map((value) => (value * 2 / 2).toFixed(6)).join(' '));
    }
  }
}
const domain = parseCubeText(domainText.join('\\n'));

const resampled = resampleCube(identity, 33);

console.log(JSON.stringify({
  identity: { size: identity.size, corner: applyCube(identity, 1, 1, 1), quarter: applyCube(identity, 0.25, 0.5, 0.75) },
  roundTrip: roundTrip ? { size: roundTrip.size, same: Buffer.compare(Buffer.from(roundTrip.data), Buffer.from(identity.data)) === 0 } : null,
  flat: flat ? { size: flat.size, isFlat: flat.flat, atHalf: applyCube(flat, 0.5, 0.5, 0.5) } : null,
  domain: domain ? { size: domain.size, min: domain.domainMin, max: domain.domainMax, atOne: applyCube(domain, 1, 1, 1) } : null,
  resampled: { size: resampled.size, at: applyCube(resampled, 0.3, 0.6, 0.9) },
  grid: sampleCubeGrid(identity, 0.5, 0.5, 0.5),
  rejects: {
    empty: parseCubeText('') === null,
    noSize: parseCubeText('0 0 0\\n1 1 1') === null,
    short: parseCubeText('LUT_3D_SIZE 4\\n0 0 0\\n1 1 1') === null,
    tooBig: parseCubeText('LUT_3D_SIZE ' + (MAX_LUT_SIZE + 1) + '\\n0 0 0') === null,
  },
  maxSize: MAX_LUT_SIZE,
}));
`;

const probe = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', probeScript], {
  cwd: ROOT,
  encoding: 'utf8',
  env: { ...process.env, NODE_NO_WARNINGS: '1' },
});
if (probe.status !== 0) {
  console.error('[lut] 纯逻辑探针失败：\n' + (probe.stderr || probe.stdout));
  process.exit(1);
}
const pure = JSON.parse(probe.stdout.trim().split('\n').pop());

const near = (actual, expected, tolerance = 0.02) =>
  Array.isArray(actual) && actual.length === 3 && actual.every((value, index) => Math.abs(value - expected[index]) <= tolerance);

check('恒等表：白进白出、灰进灰出', near(pure.identity.corner, [1, 1, 1]) && near(pure.identity.quarter, [0.25, 0.5, 0.75]));
check('恒等表是 2³（占位用最小表）', pure.identity.size === 2, String(pure.identity.size));
check('cubeToText → parseCubeText 原样回程', pure.roundTrip?.size === 2 && pure.roundTrip?.same === true, JSON.stringify(pure.roundTrip));
check(
  '1D 表展开成 33³，且逐通道各查各的曲线（0.5 → 0.25 / 0.5 / 0.5）',
  pure.flat?.size === 33 && pure.flat?.isFlat === true && near(pure.flat.atHalf, [0.25, 0.5, 0.5], 0.03),
  JSON.stringify(pure.flat),
);
check(
  'DOMAIN_MAX 2 的表现在按 0..1 输入工作（输入 1 → 0.5）',
  pure.domain?.max?.[0] === 1 && pure.domain?.min?.[0] === 0 && near(pure.domain.atOne, [0.5, 0.5, 0.5], 0.03),
  JSON.stringify(pure.domain),
);
check('resampleCube 2³ → 33³ 仍是恒等', pure.resampled?.size === 33 && near(pure.resampled.at, [0.3, 0.6, 0.9], 0.03), JSON.stringify(pure.resampled));
check('三线性采样：中点即中灰', near(pure.grid, [0.5, 0.5, 0.5], 0.02), JSON.stringify(pure.grid));
check(
  '坏文件一律返回 null（空 / 没尺寸 / 行数不够 / 超上限）',
  pure.rejects.empty && pure.rejects.noSize && pure.rejects.short && pure.rejects.tooBig,
  JSON.stringify(pure.rejects),
);
check('3D 表边长上限 = 65', pure.maxSize === 65, String(pure.maxSize));

// ---------------------------------------------------------------- B. 真路由

const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-lut-test-'));
process.env.DSH_HOME = fakeHome;
process.env.DSH_AGENTS_HOME = join(fakeHome, 'agents-home');

const routes = new Map();
const fakeWebServer = {
  register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  },
};
const ctxStub = {
  get(name) {
    if (name === 'webServer') return fakeWebServer;
    return undefined;
  },
  logger: { info() {}, warn() {}, error() {} },
  tools: { register: () => () => {} },
};

const hostMod = await import(`file://${join(ROOT, 'lib/index.js').replace(/\\/g, '/')}`);
hostMod.apply(ctxStub);
const canvasRoute = routes.get('/api/aifisher/canvas');

function makeReq(method, url, body) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]);
  stream.method = method;
  stream.url = url;
  stream.headers = {};
  return stream;
}

class FakeResponse extends Writable {
  constructor() {
    super();
    this.statusCode = 0;
    this.headers = {};
    this.chunks = [];
  }
  writeHead(status, headers) {
    this.statusCode = status;
    if (headers) Object.assign(this.headers, headers);
    return this;
  }
  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    callback();
  }
  text() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
  json() {
    try {
      return JSON.parse(this.text());
    } catch {
      return {};
    }
  }
}

function waitForFinish(res) {
  if (res.writableFinished) return Promise.resolve();
  return new Promise((done) => res.once('finish', done));
}

async function api(method, path, body) {
  const res = new FakeResponse();
  await canvasRoute.handler(makeReq(method, `/api/aifisher/canvas${path}`, body), res);
  await waitForFinish(res);
  return res;
}

// ---- 最小 PNG 编码器（8×8 纯色）：拟 LUT 要两张真图，不能靠 base64 常量 ----

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function solidPng(red, green, blue, edge = 8) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(edge, 0);
  header.writeUInt32BE(edge, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor
  const row = Buffer.alloc(1 + edge * 3);
  for (let x = 0; x < edge; x += 1) {
    row[1 + x * 3] = red;
    row[2 + x * 3] = green;
    row[3 + x * 3] = blue;
  }
  const raw = Buffer.concat(Array.from({ length: edge }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function uploadPng(projectId, name, color) {
  const res = await api('POST', '/media/images/annotation', {
    projectId,
    dataUrl: `data:image/png;base64,${solidPng(...color).toString('base64')}`,
    mode: 'draw',
    nodeId: name,
  });
  const body = res.json();
  return typeof body?.asset?.url === 'string' ? body.asset.url : '';
}

// ---- 把一支 .cube 拿到 node 里套一个颜色（走客户端同一份解析器） ----

let probeCount = 0;

function mappedColor(cubeText, [red, green, blue]) {
  const cubeFile = join(fakeHome, `probe-${probeCount}.cube`);
  probeCount += 1;
  writeFileSync(cubeFile, cubeText, 'utf8');
  const probe = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      `import { readFileSync } from 'node:fs';
import { applyCube, parseCubeText } from ${JSON.stringify(lutSource)};
const cube = parseCubeText(readFileSync(process.env.CUBE_FILE, 'utf8'));
console.log(JSON.stringify(cube ? applyCube(cube, ${red / 255}, ${green / 255}, ${blue / 255}) : null));`,
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, CUBE_FILE: cubeFile, NODE_NO_WARNINGS: '1' },
    },
  );
  if (probe.status !== 0) return null;
  try {
    return JSON.parse(probe.stdout.trim().split('\n').pop());
  } catch {
    return null;
  }
}

/** 红片 → 蓝片：不管哪种拟合方式，红都该被搬到蓝附近。 */
function isBluish(mapped) {
  return Boolean(mapped) && mapped[2] > 0.75 && mapped[0] < 0.25 && mapped[1] < 0.25;
}

const CUBE_2 = [
  'TITLE "Test2"',
  'LUT_3D_SIZE 2',
  'DOMAIN_MIN 0 0 0',
  'DOMAIN_MAX 1 1 1',
  '0 0 0',
  '1 0 0',
  '0 1 0',
  '1 1 0',
  '0 0 1',
  '1 0 1',
  '0 1 1',
  '1 1 1',
].join('\n');

{
  const status = await api('GET', '/status');
  check('GET /status 里有 luts 诊断', typeof status.json().luts?.dir === 'string', JSON.stringify(status.json().luts));
}

{
  const empty = await api('GET', '/luts');
  const body = empty.json();
  check('GET /luts 空库返回 ok', empty.statusCode === 200 && body.ok === true && Array.isArray(body.luts), String(empty.statusCode));
}

{
  const saved = await api('POST', '/luts', { name: '测试色', text: CUBE_2 });
  const body = saved.json();
  check('导入 .cube → 200 + 条目', saved.statusCode === 200 && Boolean(body.lut?.id), JSON.stringify(body));
  check('显示名取自 TITLE', body.lut?.name === 'Test2', String(body.lut?.name));
  check('边长与字节数落库', body.lut?.size === 2 && body.lut?.bytes > 0, `${body.lut?.size} / ${body.lut?.bytes}`);

  const list = await api('GET', '/luts');
  check('列表里能查到刚导入的那支', (list.json().luts ?? []).some((item) => item.id === body.lut?.id), JSON.stringify(list.json().luts));

  const text = await api('GET', `/luts/${encodeURIComponent(body.lut.id)}`);
  check(
    '取原文返回 text/plain 且内容一致',
    text.statusCode === 200 && text.headers['Content-Type']?.startsWith('text/plain') && text.text().includes('LUT_3D_SIZE 2'),
    String(text.statusCode),
  );

  const removed = await api('DELETE', `/luts/${encodeURIComponent(body.lut.id)}`);
  check('删除 → 200 且列表里没了', removed.statusCode === 200 && removed.json().ok === true, JSON.stringify(removed.json()));
  const after = await api('GET', '/luts');
  check('删完列表为空', (after.json().luts ?? []).length === 0, JSON.stringify(after.json().luts));
}

{
  // v1.138：分组 / 改名 / 删组（画廊管理用）
  const created = await api('POST', '/luts/groups', { name: '暖调' });
  const group = created.json().group;
  check(
    '新建分组 → 200 + g- 开头的 id',
    created.statusCode === 200 && String(group?.id).startsWith('g-') && group?.name === '暖调',
    JSON.stringify(created.json()),
  );

  const saved = await api('POST', '/luts', { name: '分组色', text: CUBE_2 });
  const id = saved.json().lut?.id;
  check('导入一支准备分组的表', saved.statusCode === 200 && Boolean(id), String(saved.statusCode));

  const renamed = await api('POST', `/luts/${encodeURIComponent(id)}/meta`, { title: '暖调一' });
  check('表改名 → 200', renamed.statusCode === 200 && renamed.json().ok === true, JSON.stringify(renamed.json()));

  const grouped = await api('POST', `/luts/${encodeURIComponent(id)}/meta`, { groupId: group.id });
  check('表归组 → 200', grouped.statusCode === 200 && grouped.json().ok === true, JSON.stringify(grouped.json()));

  const listed = (await api('GET', '/luts')).json();
  const entry = (listed.luts ?? []).find((item) => item.id === id);
  check(
    '列表同时带出改名与分组（显示名生效、group 指向分组 id）',
    entry?.name === '暖调一' && entry?.group === group.id,
    JSON.stringify(entry),
  );
  check(
    '列表顶部带出分组定义（画廊不用再打一次接口）',
    (listed.groups ?? []).some((item) => item.id === group.id && item.name === '暖调'),
    JSON.stringify(listed.groups),
  );

  const groupRenamed = await api('PATCH', `/luts/groups/${encodeURIComponent(group.id)}`, { name: '冷调' });
  check(
    '分组改名 → 200 且返回新名字',
    groupRenamed.statusCode === 200 && groupRenamed.json().group?.name === '冷调',
    JSON.stringify(groupRenamed.json()),
  );

  const groupRemoved = await api('DELETE', `/luts/groups/${encodeURIComponent(group.id)}`);
  const afterGroup = (await api('GET', '/luts')).json();
  check(
    '删分组不删表：组里的表回到未分组、分组定义消失',
    groupRemoved.statusCode === 200 &&
      groupRemoved.json().ok === true &&
      (afterGroup.luts ?? []).find((item) => item.id === id)?.group === null &&
      !(afterGroup.groups ?? []).some((item) => item.id === group.id),
    JSON.stringify(afterGroup),
  );

  const badGroup = await api('POST', '/luts/groups', { name: '   ' });
  check('空分组名 → 422 LUT_GROUP_NAME', badGroup.statusCode === 422 && badGroup.json().code === 'LUT_GROUP_NAME', JSON.stringify(badGroup.json()));

  const missingMeta = await api('POST', '/luts/没有这支.cube/meta', { title: 'x' });
  check('给不存在的表改名 → 404 LUT_MISSING', missingMeta.statusCode === 404 && missingMeta.json().code === 'LUT_MISSING', JSON.stringify(missingMeta.json()));

  await api('DELETE', `/luts/${encodeURIComponent(id)}`);
  check('删表后列表回到空', ((await api('GET', '/luts')).json().luts ?? []).length === 0);
}

{
  const bad = await api('POST', '/luts', { name: 'bad', text: 'not a cube' });
  check('导入垃圾内容 → 422 LUT_INVALID', bad.statusCode === 422 && bad.json().code === 'LUT_INVALID', JSON.stringify(bad.json()));

  const traversal = await api('GET', '/luts/..%2F..%2Fcanvas.json');
  check('路径穿越 → 422 LUT_BAD_NAME', traversal.statusCode === 422 && traversal.json().code === 'LUT_BAD_NAME', JSON.stringify(traversal.json()));

  const missing = await api('GET', '/luts/没有这支.cube');
  check('取不存在的表 → 404 LUT_MISSING', missing.statusCode === 404 && missing.json().code === 'LUT_MISSING', JSON.stringify(missing.json()));

  const noBody = await api('POST', '/luts/fit', { sourceUrl: '' });
  check('fit 缺参数 → 422', noBody.statusCode === 422, String(noBody.statusCode));
}

{
  // 红片 → 蓝片：拟出来的表应该把红映射成蓝
  const source = await uploadPng('lut-proj', 'red', [255, 0, 0]);
  const reference = await uploadPng('lut-proj', 'blue', [0, 0, 255]);
  check('两张测试素材落盘', Boolean(source) && Boolean(reference), `${source} / ${reference}`);

  const same = await api('POST', '/luts/fit', { sourceUrl: source, referenceUrl: source });
  check('原片=参考 → 422 LUT_SAME_IMAGE', same.statusCode === 422 && same.json().code === 'LUT_SAME_IMAGE', JSON.stringify(same.json()));

  const fit = await api('POST', '/luts/fit', {
    sourceUrl: source,
    referenceUrl: reference,
    size: 33,
  });
  const body = fit.json();
  if (fit.statusCode === 200 && body.lut?.id) {
    check('拟 LUT → 200 + 落库条目', true, body.lut.id);
    check('生成的表标了 generated 且是 33³', body.lut.generated === true && body.lut.size === 33, JSON.stringify(body.lut));
    check('表体积像 33³ 的量级（>500KB 文本）', body.lut.bytes > 500 * 1024, String(body.lut.bytes));

    const text = await api('GET', `/luts/${encodeURIComponent(body.lut.id)}`);
    const cubeFile = join(fakeHome, 'fitted.cube');
    writeFileSync(cubeFile, text.text(), 'utf8');
    const probeB = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `import { readFileSync } from 'node:fs';
import { applyCube, parseCubeText } from ${JSON.stringify(lutSource)};
const cube = parseCubeText(readFileSync(process.env.CUBE_FILE, 'utf8'));
console.log(JSON.stringify({ ok: Boolean(cube), size: cube ? cube.size : 0, mapped: cube ? applyCube(cube, 1, 0, 0) : null }));`,
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, CUBE_FILE: cubeFile, NODE_NO_WARNINGS: '1' },
      },
    );
    if (probeB.status !== 0) {
      check('生成的 .cube 能被解析器读回', false, probeB.stderr || probeB.stdout);
    } else {
      const parsed = JSON.parse(probeB.stdout.trim().split('\n').pop());
      check('生成的 .cube 能被解析器读回（33³）', parsed.ok === true && parsed.size === 33, JSON.stringify(parsed));
      check(
        '红色原片 + 蓝色参考 → 表把红映射成蓝',
        Array.isArray(parsed.mapped) &&
          parsed.mapped[2] > 0.75 &&
          parsed.mapped[0] < 0.25 &&
          parsed.mapped[1] < 0.25,
        JSON.stringify(parsed.mapped),
      );
    }
    await api('DELETE', `/luts/${encodeURIComponent(body.lut.id)}`);

    // v1.133：两种拟合方式都要能把红搬到蓝。
    // 默认走统计法（不看像素位置，跨构图也能用）；逐像素法保留给同构图对。
    const pairFit = await api('POST', '/luts/fit', {
      sourceUrl: source,
      referenceUrl: reference,
      size: 17,
      method: 'pair',
    });
    const pairBody = pairFit.json();
    if (pairFit.statusCode === 200 && pairBody.lut?.id) {
      const pairText = await api('GET', `/luts/${encodeURIComponent(pairBody.lut.id)}`);
      const pairMapped = mappedColor(pairText.text(), [255, 0, 0]);
      check('显式逐像素（同构图）→ 200', true, pairBody.lut.id);
      check('逐像素法：红片→蓝片', isBluish(pairMapped), JSON.stringify(pairMapped));
      await api('DELETE', `/luts/${encodeURIComponent(pairBody.lut.id)}`);
    } else {
      check('显式逐像素（同构图）→ 200', false, JSON.stringify(pairBody).slice(0, 160));
    }

    const keepFit = await api('POST', '/luts/fit', {
      sourceUrl: source,
      referenceUrl: reference,
      size: 17,
      method: 'stats',
      lightness: 'keep',
    });
    const keepBody = keepFit.json();
    if (keepFit.statusCode === 200 && keepBody.lut?.id) {
      const keepText = await api('GET', `/luts/${encodeURIComponent(keepBody.lut.id)}`);
      const mapped = mappedColor(keepText.text(), [255, 0, 0]);
      check('统计·保留明暗 → 200', true, keepBody.lut.id);
      check(
        '统计·保留明暗：只搬色度（仍然蓝，但比参考更亮）',
        Boolean(mapped) && mapped[2] > 0.8 && mapped[0] >= 0.05,
        JSON.stringify(mapped),
      );
      await api('DELETE', `/luts/${encodeURIComponent(keepBody.lut.id)}`);
    } else {
      check('统计·保留明暗 → 200', false, JSON.stringify(keepBody).slice(0, 160));
    }
  } else {
    // 本机没有 ffmpeg 时这条路走不通，别把环境缺件算成代码红
    const reason = `${fit.statusCode} ${body.code || ''} ${body.error || ''}`.slice(0, 160);
    if (/FFMPEG|ffmpeg/i.test(reason)) {
      skip('拟 LUT（红→蓝）', '本机没有 ffmpeg');
      skip('拟 LUT 生成的表能读回', '本机没有 ffmpeg');
      skip('红→蓝映射正确', '本机没有 ffmpeg');
    } else {
      check('拟 LUT 应成功', false, reason);
    }
  }
}

rmSync(fakeHome, { recursive: true, force: true });

// ---------------------------------------------------------------- 收尾

console.log(lines.join('\n'));
if (skipped) console.log(`（其中 ${skipped} 项因本机缺 ffmpeg 跳过）`);
// 现有套件都认 `SUMMARY pass=N fail=M`，runner 按这一行判绿。
console.log(`\nSUMMARY pass=${pass} fail=${fail}`);
process.exit(fail > 0 ? 1 : 0);
