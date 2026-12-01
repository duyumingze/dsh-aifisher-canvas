# ZZAI 真真AI 的 Midjourney 通道（16 个动作里的 12 个）

> 2026-12-01 接入。定价页：<https://www.zzai.app/pricing?kind=image&vendor=Midjourney>
> 本文是**给贡献者和外部 Agent**看的：讲清这 16 个模型各自做什么、画布上哪些能用、请求怎么走。
> 实现：`src/host/generation/cloudChannels.ts` 的 `MIDJOURNEY_ACTION_SPECS` /
> `midjourneyActionPayload()`，界面参数表由 host 随 `/cloud-channels` 下发（`mjProfile`）。

## 一句话

ZZAI（真真AI）的 API 域名是 `api.seedance.nz`（站点 `www.zzai.app`，两个域名的 `/v1/midjourney/*`
都能用、**同一把密钥**）。它的 Midjourney 协议与 FisherAI 的 `/v1/midjourney/*` **完全一致**
（两家同一套上游），所以共用画布的 `midjourney` 方言：

```
POST {base}/midjourney/generations          ← Imagine（计费 SKU = midjourney-imagine）
POST {base}/midjourney/generations/{action} ← 其余 15 个动作（SKU = midjourney-{action}）
GET  {base}/midjourney/tasks/{task_id}
```

三条铁律（每条都验过，错一处就是「白扣一次钱」）：

1. **计费 SKU 由路径决定**，body 里的 `model` 不参与路由。把 `midjourney-upscale` 发到
   Imagine 的路径上，端点不会报错，只会按一次 Imagine 收钱 —— 所以画布按模型 id 选路径。
2. 任务号在 `data[0].task_id`（**数组**），不是 `data.task_id`。
3. 轮询是 `/midjourney/tasks/{id}`；动作路径**没有** `/estimate` 变体（实测 404），
   只有 `POST /midjourney/generations/estimate` 这一个预估口。

## 16 个模型分别做什么

| 模型 | 画布 | 要什么 | 一句话 |
| --- | :-: | --- | --- |
| `midjourney-imagine` | ✅ | prompt（+ 最多 13 张垫图） | 文生图/垫图。一个任务**固定 4 张候选**，`n` 无效 |
| `midjourney-blend` | ✅ | 2–4 张图，**不收 prompt** | 纯图融合成一张；比例优先 `size`，次选 `dimensions`（SQUARE/PORTRAIT/LANDSCAPE） |
| `midjourney-edits` | ✅ | prompt + 1–8 张图 | 按描述**整张改写**（背景替换、风格迁移），不是局部重绘 |
| `midjourney-upscale` | ✅ | `task_id` + `index` | 四宫格里第 N 张放大成单图（U1–U4） |
| `midjourney-variation` | ✅ | `task_id` + `index` | 弱变体（V1–V4）：构图不动、细节重排 |
| `midjourney-high-variation` | ✅ | `task_id` + `index` | 强变体：主题保留，构图/风格大改 |
| `midjourney-low-variation` | ✅ | `task_id` + `index` | 与 Variation 同行为，只差计费 key |
| `midjourney-reroll` | ✅ | `task_id` | 拿父提示词整格重抽 4 张（🔄），不要 index |
| `midjourney-zoom` | ✅ | `task_id`（+ `zoom_ratio`） | 向外扩图、原图留中间（Outpaint） |
| `midjourney-pan` | ✅ | `task_id` + `direction` | 向左/右/上/下接图扩画；仅 v6/v6.1/v7/v8.x/niji6 |
| `midjourney-remix-strong` | ✅ | `task_id` + `index` + prompt | v8 面板的「重塑」，强档 |
| `midjourney-remix-subtle` | ✅ | `task_id` + `index` + prompt | 同上，弱档（保留更多原图特征） |
| `midjourney-describe` | ❌ | 1 张图 | 图生**文字**（同步返回 prompt/description） |
| `midjourney-inpaint` | ❌ | `task_id`（+ `index`） | 局部重绘**第一步**：提交后任务停在 MODAL 等 mask |
| `midjourney-modal` | ❌ | `task_id` + `mask_url` | 给 MODAL 任务补 mask + prompt（第二步） |
| `midjourney-video` | ❌ | `image_urls` 首帧或 `task_id` | 图生视频（固定 FAST，约 5s，带声音） |

「画布 ❌」的四个不是没做，而是**画布接不住**：Describe 出的是文字、Inpaint/Modal 是二段式
（要 mask，画布没有这条链路）、Video 出 mp4（挂在视频节点上，而 Midjourney 方言只翻了图像）。
勾了它们也只会在提交前拿到一条 422（`CHANNEL_MJ_ACTION_UNSUPPORTED`，文案说清原因），
**不会**提交、不会扣钱。

## 画布上怎么用二次动作（upscale / variation / zoom / pan / remix）

MJ 的二次动作不是「再画一张」，而是「对某一格的父任务做一件事」，所以要 `task_id` + `index`。
画布把这两件事自动化了：

1. Imagine 出图时，每张结果的 sidecar（`media/<项目>/images/*.json`）都会写下
   `mjTaskId`（父任务号）、`mjIndex`（四宫格里的第几张）、`mjAction`。
2. 把其中**任意一张**图连到动作节点的输入端 → host 用 `mediaStore.recordForUrl()`
   从那张图的 sidecar 里读回 `task_id` / `index`，**不用手抄任务号**。
3. 也可以不连线，在高级设置里手填「MJ 任务号」+「四宫格序号」（`mj_task_id` / `mj_index`）——
   手填优先。
4. 两个都没有就 422（`CHANNEL_MJ_TASK_REQUIRED`），提示里说清「把那批图连过来」。

几个容易踩的点：

- 二次动作**不传 `image_urls`**：连过来的图只用来认任务号，不是垫图。
- upscale / variation / zoom / pan / reroll 这些**不收提示词**；remix 两档**必须**有提示词。
- `pan` 对已放大的整图会被端点拒（MJ 自己的限制，与画布无关）；
  `v9` 及之后的版本目前没有，版本词表是 8.2 / 8.1 / 7 / 6.1 / 5.2 / 5.1 + niji 6/7。

## 计费

按任务、按实际上游消耗结算（提交预扣、成功多退少补、失败全额退款）：

- `midjourney-imagine` 的预估价：`v8.1 + fast` 实测 `POST /midjourney/generations/estimate`
  回 **¥0.5/任务**（`basis:"fixed"`，`confidence:"exact"`）；
- relax 更便宜、turbo 约 2 倍（与 MJ 官方一致）；
- 一个任务永远出 4 张候选，画布的「保留结果数」**只决定留几张**，不影响价格。

## 配置

设置 → 闭源服务 → OpenAI 通道 → **「+ ZZAI Midjourney」**：地址 `https://api.seedance.nz/v1`、
方言显式选 **Midjourney**（同域名下还有 ZZAI 的 zhenzhen 通道，按域名猜不出来）、
令牌与 ZZAI 那条通道**同一把**。

命令行等价物（写进 `$DSH_HOME/storages/dsh-aifisher-canvas/cloud-channels.json`）：

```json
{
  "id": "zzai-mj",
  "label": "ZZAI Midjourney",
  "baseUrl": "https://api.seedance.nz/v1",
  "dialect": "midjourney",
  "apiKey": "sk-…",
  "timeoutMs": 900000,
  "models": [{ "id": "midjourney-imagine", "kind": "image", "label": "MJ · Imagine 文生图" }]
}
```

`dialect` 必须显式写：`detectChannelDialect()` 对 `api.seedance.nz` / `*.zzai.app` 只会判成
`zhenzhen`（那是同站的另一套协议），不会猜成 `midjourney`。

## 回归

`node scripts/test-cloud-channels-midjourney.mjs`（57 项）用真 HTTP 的假上游钉死：

- Imagine 的路径/请求体/`data[0].task_id`/轮询路径/四宫格不算结果；
- 每个动作的**路径分叉**（`/generations/{action}`）、任务号与序号（连线图 / 手填两条来源）、
  不收提示词的动作确实没带 prompt、二次动作不传 image_urls、不上传参考图；
- 缺任务号 / blend 图不够 / Describe 之类不可用动作都在**提交前** 422，且一次都没提交出去；
- `/cloud-channels` 下发 `mjProfile`（界面参数表）。
