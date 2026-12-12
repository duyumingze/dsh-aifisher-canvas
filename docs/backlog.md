# 画布 backlog（实测反馈入口）

> 来源：2026-12-12 用 `image-studio-orchestrator` skill 跑「生图验证 · 三任务」实测时踩到的四处代码缺口。
> 记在这里而不是 skill 里：skill 只描述「怎么用现有能力」，不绕过代码。
> 每条给：现状（代码锚点）→ 影响 → 建议落点 → 验收方式。行号按 v1.1xx 快照，改动后以函数名搜。

## 1. GPT Image edits / mask 局部重绘端点

**现状**
- 图像提交只有文生图一条路：`POST {base}/v1/image/generations`（`src/host/generation/cloudChannels.ts:519`），payload 组装在 `:2903-2918`（g 系顶层 size/resolution/quality/output_format/n + images），没有 edits 分支、没有 mask 字段。
- MJ 侧虽有 `midjourney-edits`（`:177`），但那是**整图改写**；真正的局部重绘是 `inpaint` / `modal`，注释已写明「画布不接二次补参」（`:332`、`:346`）。

**影响**
- 海报错一个字、服装要改一处，只能整张重 roll —— 换成另一个构图，其他已定稿的部分全丢。实测 T1 的字体问题就卡在这里：想只改字体那一行，做不到。

**画布侧临时替代（2026-12-12 实查）**
- 运行实例的 `ZZAI 真真 · 图像` 通道里有三条上游编辑模型：`GK V2 · 局部编辑`、`可灵 O3 Pro · 编辑`、`Ideogram v4.6 · 编辑`。它们的节点键只有 mode/resolution/aspectRatio/generateCount，**没有 mask**，走的是「整图 i2i + 文字指令」——能改衣改背景，但保不住其余像素。
- 所以这条 backlog 仍然成立：要「只改一处、其余不动」还是得有 mask 端点。

**建议落点**
1. host：`isZzaiGptImageModel`（`:951`）分支下加 edits 提交（端点与 body 以中转站文档为准：`prompt` + `images` + `mask`），复用现有异步任务轮询。
2. 画布：图像节点加 `局部重绘` 模式；mask 涂抹层可直接复用 `ImageAnnotationStage.tsx` / `ImageCropStage.tsx` 的舞台与笔刷。
3. 结果：新图挂成父图的下游节点，父图保留。

**验收**
同一张海报只改一个错字，其余像素不动（可做像素 diff）。

## 2. `background=transparent` 节点入口

**现状**
- `ZZAI_GPT_IMAGE_V25_SUNBURST_PROFILE`（`cloudChannels.ts:984`）上方的注释写着「可选画质 / 输出格式 / **透明背景**」，但 profile 里没有 `background` 字段，payload 构造（`:2903-2918`）也从不发这个字段。
- 界面侧 `CloudChannelModels.ts:443-479` 的图像高级参数只有「画质」「输出格式」两个下拉。

**影响**
- 透明底素材（Logo 底图、抠件）只能出纯色底再抠图，边缘发灰；skill 里也只能写「走代码 backlog，未接入前先纯色底」。

**建议落点**
1. `ChannelImageProfile` 加 `backgrounds?: string[]`，sunburst 填 `['auto','transparent','opaque']`。
2. `:2914` 之后加 `if (gptProfile.backgrounds?.length) payload.background = zzaiImageBackground(body);`
3. `advancedParams` 加「背景」下拉；结果链路确认不会把 png 转成 jpeg（`mediaStore` 保存时按输出格式走）。

**验收**
选 transparent + png 出图，在 Photoshop / 浏览器里能看到真实 alpha，不是白底。

## 3. MJ `--sref / --sw / --style / --s` 结构化字段

**落地状态（2026-12-12 傍晚更新）**

- 已做：节点高级参数加 `mj_sref`（文本数字码）、`mj_sw`（0–1000 滑杆）、`mj_style_raw`（开关）、`mj_s`（0–1000 滑杆）、`mj_seed`（number 留位）；host `applyMjStyleSuffix` 把有值的字段拼成 `--xx` 尾缀，手写已带同名旗标时跳过不重复；非法 sref 码 422 `CHANNEL_MJ_SREF_INVALID`。回归 `test-cloud-channels-midjourney` 62 项全过。
- **源码已并入主流树**（`D:\AllAssets\DSH插件\dsh-aifisher-canvas`，2026-12-12 04:34）：`CloudChannelModels.ts` / `cloudChannels.ts` / 对应回归脚本 / 本文件，`scripts/typecheck.mjs` = src 0 error。
- **仍未生效**：本机运行中的实例还是旧 host，所以 `models{name:"MJ · Imagine 文生图"}` 返回里暂时看不到这五个键。生效步骤：`node node_modules/tsdown/dist/run.js` 重建 lib → **重启一次 DSH**（host 半改动必须重启；只刷新页面会出现「客户端有字段、host 不拼尾缀」的半生效状态）。
- 在未重启的窗口里，skill 的正确写法是：把这五个参数**手写进提示词尾部**（`--sref/--sw/--style raw/--s/--seed`），`--speed/--v/--ar` 仍然只能走节点字段。
- 未做：① sref 从连线图换链 + 「随机码」按钮；② 任务回执把实际解析到的 sref 码写回节点参数（随机码拿不到的问题仍在）；③ `--seed` 本网关是否接受尚未实测，字段先留位。
- 按实测分级不做字段：`--no`（接受不执行）、`--oref`/`--cref`（无增益 / 硬失败）。

**现状**
- `buildMidjourneyParams`（`CloudChannelModels.ts:196-265`）只有：保留结果数、模型版本、生成速度、`mj_task_id`、`mj_index`、`direction`。
- prompt 原样发给上游（`cloudChannels.ts:3324` 起的二次动作请求体构造），所以 `--ar/--sref/--sw/--style/--s` 只能手写在 prompt 尾部。

**2026-12-12 实测分级（决定哪些值得做进节点字段）**

| 参数 | 实测 | 建议 |
| --- | --- | --- |
| `--sref`（固定码）/ `--sw` / `--style raw` / `--s` | 生效 | **做进字段**（含「随机码回写」，解决现存的随机码拿不到） |
| `--no` | 任务成功但元素一个没少（接受、不执行） | 不做字段；节点上若保留，文案必须标「本网关不保证生效」 |
| `--oref`（V7） | 不报错、与无 oref 基线无可观测增益 | 不做字段 |
| `--cref`（V6.1） | 裸写与补数值均 `CHANNEL_TASK_FAILED`（自动退款） | 不做字段 |

**影响**
- 实测：把 `--speed fast` 写进 prompt 会整任务 `CHANNEL_TASK_FAILED`（`Unrecognized parameters`，硬校验不是忽略）；`--sref random` 出的码界面上拿不到，无法复用成系列风格码；`--no` 则相反——不报错但什么都不做，最容易让人误判成「工作室不认真」。

**建议落点**
1. 节点加 sref 字段（文本 + 从连线图换链 + `随机` 按钮）、`--sw`（0–1000 滑杆）、`--style raw` 开关、`--s`（0–1000 滑杆）。
2. host 提交前把结构化字段拼进 prompt 尾部并做去重/清理（避免用户又手写一遍）。
3. 任务回执里把 MJ 实际解析到的 sref 码写回节点参数，解决「随机码拿不到」。
4. 顺带给 `--seed` 留字段位：本轮对照实验暴露出的核心困难是「每次重出都是新采样」，固定种子才能把 `--s`/`--sw` 的强弱做严格比较。

**验收**
同码换题两次出图调性一致；界面能读回随机生成的风格码；`--s` 三档在固定 seed 下差异单调可辨。

## 4. 图片超分入口（4K 档实际长边不足 3840）

**现状**
- `modelHints.ts:239-242` 的超分提示只匹配**视频**（Topaz video upscale，`upscaler: true` 的模型）；图像链路没有任何超分模型，`image` 类模型列表里也没有。
- 实测 g 系 2.5 精修版 3:4 的档位实际像素：1K 768×1024、2K 1536×2048、**4K 只有 2480×3312**（长边 3312，不到 3840）。

**影响**
- 要印刷/大幅面就得自己放大。目前只能本地插值（验证目录 `E:\AllAssets\项目\生图验证-三任务\tools\upscale_to_4k.py`：Lanczos 分步重采样 + USM，长边 3840；依赖 numpy/PIL，**不在插件仓库内**），尺寸达标但**细节不增**，文字边缘偏软。

**建议落点**
1. 接一个图片超分模型（Topaz image / Real-ESRGAN 一类）或 ComfyUI 超分工作流。
2. 节点做成「单图输入 + 目标档位 + 超分模型」三件，与视频超分复用同一套 `upscaler` 语义。
3. 在档位下拉旁标出该模型的**真实像素**，别让「4K」被当成真 4K。

**验收**
2480×3312 → 3840×5120，锐度与细节都提升（不是插值糊），文字边缘干净。
