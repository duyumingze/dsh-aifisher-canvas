/**
 * 真机联调（不进回归）：走 **host 半的通道链路**真生成一首 Suno 音乐。
 *
 * 为什么单开一份：`verify-live-channel.mjs` 只跑图像，而音乐这条路有三处是图像/语音那两条
 * 链路完全碰不到的 —— 必填的 `version`、`custom` 决定 `prompt` 的语义、以及
 * **一次任务回两首**（`data.data.result.music[]`，`data.result_url` 只是第一首）。
 * 这三处一旦配错，画布上看到的是「提交成功但只回来一首」或一句 400，光看代码看不出来。
 *
 * 只写临时 DSH_HOME，不动真实数据目录；**会花端点的一次音乐额度**
 * （2026-11-24 实测：`suno-generation` 一次任务 ¥0.407532 / 约 40 秒，回 2 首 mp3）。
 *
 * 用法：
 *   node scripts/verify-live-suno.mjs                 # 灵感模式（提示词 = 风格描述）
 *   node scripts/verify-live-suno.mjs --lyrics        # 自定义歌词（提示词 = 歌词）
 */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { startHost } from './lib/canvas-harness.mjs';

const REAL_CHANNELS = join(
  process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '', '.dsh'),
  'storages',
  'dsh-aifisher-canvas',
  'cloud-channels.json',
);
const MODEL_ID = 'suno-generation';
const LABEL = '真机联调音乐';

const withLyrics = process.argv.includes('--lyrics');

if (!existsSync(REAL_CHANNELS)) {
  console.error(`找不到通道表：${REAL_CHANNELS}`);
  process.exit(1);
}
const stored = JSON.parse(readFileSync(REAL_CHANNELS, 'utf8'));
/** 优先挑「ZZAI（api.seedance.nz）且勾了 suno-generation」的通道 —— 用户指定用 zzai.app 那家；
 *  其次任意勾了这条模型的通道，再其次任意 FisherAI 通道。 */
const channels = stored.channels ?? [];
const hasSuno = (item) => (item.models ?? []).some((model) => model.id === MODEL_ID);
const channel =
  channels.find((item) => hasSuno(item) && String(item.baseUrl ?? '').includes('seedance')) ??
  channels.find(hasSuno) ??
  channels.find((item) => String(item.baseUrl ?? '').includes('work-fisher')) ??
  {};
const baseUrl = String(channel.baseUrl ?? '').trim();
const apiKey = String(channel.apiKey ?? '').trim();
if (!baseUrl || !apiKey) {
  console.error(
    `通道表里没有可用的音乐通道（baseUrl / apiKey 缺失，读的是 ${REAL_CHANNELS}）——` +
      '先到「设置 → 闭源服务 → OpenAI 通道」建一条 https://api.seedance.nz/v1 的通道。',
  );
  process.exit(1);
}
console.log(`端点：${baseUrl}（通道「${channel.label ?? channel.id ?? '未命名'}」）`);
console.log(`模型：${MODEL_ID}（${withLyrics ? '自定义歌词' : '灵感模式'}）`);

const host = await startHost({ env: { ARK_API_KEY: null } });
const api = (method, path, body) => host.hostApi(method, path, body);

const saved = await api('POST', '/cloud-channels', {
  action: 'save',
  channel: {
    label: LABEL,
    baseUrl,
    apiKey,
    // 方言照端点域名来（ZZAI = zhenzhen，FisherAI = workfisher；两家请求体一样）。
    dialect: baseUrl.includes('seedance') ? 'zhenzhen' : 'workfisher',
    models: [{ id: MODEL_ID, kind: 'audio' }],
  },
});
console.log(`存通道：HTTP ${saved.status} ${saved.text.slice(0, 160)}`);

const modelName = `${LABEL} · ${MODEL_ID}`;
const body = withLyrics
  ? {
      projectId: 'verify-live-suno',
      nodeId: 'verify-node',
      prompt: '[Verse]\n雨停以后霓虹还在闪\n[Chorus]\n再走一条街就到家',
      lyrics: '[Verse]\n雨停以后霓虹还在闪\n[Chorus]\n再走一条街就到家',
      audioModel: modelName,
      audioMode: 'lyrics-to-music',
      version: 'v6',
      style: 'city pop, warm synth, female vocal',
      title: '雨停以后',
    }
  : {
      projectId: 'verify-live-suno',
      nodeId: 'verify-node',
      prompt: '温暖的城市 lo-fi 钢琴，带一点雨声，适合深夜写作',
      audioModel: modelName,
      audioMode: 'music-generation',
      version: 'v6',
      vocal_gender: 'Female',
    };

const startedAt = Date.now();
const generated = await host.dispatch('POST', '/api/aifisher/canvas/generate-audio', body);
const elapsed = Math.round((Date.now() - startedAt) / 1000);
const result = JSON.parse(generated.body);
console.log(`\n生成：HTTP ${generated.status}，用了 ${elapsed}s`);
console.log(generated.body.slice(0, 600));

const urls = Array.isArray(result.resultUrls) ? result.resultUrls : [];
let savedCount = 0;
for (const url of urls) {
  const rel = decodeURIComponent(
    String(url).split('?')[0].replace('/api/aifisher/canvas/media/', ''),
  );
  const file = join(host.fakeHome, 'storages', 'dsh-aifisher-canvas', 'media', ...rel.split('/'));
  const size = existsSync(file) ? statSync(file).size : 0;
  if (size > 0) savedCount += 1;
  console.log(`结果落盘：${size > 0 ? '是' : '否'}（${(size / 1024).toFixed(0)} KB）→ ${file}`);
}
console.log(
  `\n结论：${generated.status === 200 && savedCount > 0 ? '通过' : '失败'} —— ` +
    `回了 ${urls.length} 首、落盘 ${savedCount} 首（Suno 一次任务正常是 2 首）`,
);

rmSync(host.fakeHome, { recursive: true, force: true });
process.exit(generated.status === 200 && savedCount > 0 ? 0 : 1);
