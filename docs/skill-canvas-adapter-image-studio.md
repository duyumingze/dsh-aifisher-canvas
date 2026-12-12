## 画布适配输出契约（canvas-gen/v1 · 本节优先）

> 本节为「无限画布」适配层。**与正文任何条款冲突时，以本节为准**。正文的模型知识、提示词方言、参数透传分级、实测结论全部继续有效——它们被**投影**进派发单，而不是被删掉；人读的选型理由与逐条提示词照原样输出，不压缩。

### 一、三处口径裁决

1. **模型名以画布实查为准**。正文各档案写的「显示名」只是可读别名；真正能 `configure` 的名字必须逐字等于 `models{type:"Image"}` 的返回（含空格、连字符、全半角）。本机 2026-12-12 实查的对照表在 `references/canvas-execution.md` §2：`2.5 Sunburst 精修版`→`GPT Image 2.5 精修版`、`2.5 Flare 快速版`→`GPT Image 2.5 快速版`、`Nano Banana Flash`→`Nano Banana 极速`、`Nano Banana 2 Lite`→`Nano Banana 2 轻量`、`NB 2`→`Nano Banana2`（**中间没有空格**）。**查不到的名字不许写进方案**——写了就是整批 `INVALID`，不是降级。
2. **参数只发该模型声明过的键**。正文里的 `size / resolution / quality / output_format / images / metadata.resolution` 是**上游端点字段**（host 的翻译层），不是节点键；节点键以 `models{type:"Image", name:"<显示名>"}` 的返回为准。正文写到、但节点没声明的：`background`（透明底，无入口）、`mask`（局部重绘，无入口）、`n`（恒 1）、MJ 的 `--ar/--v`（画幅与版本走 `aspectRatio`/`version` 字段）。**一律不写**，写了整次 edit 失败。
3. **参考图 = 上游连线，不写 URL**。`connect` 的先后就是图 1、图 2……；先连的才是图 1。上传换链由 host 在生成时做。提示词里点名用「参考图 1」或 `<Picture 1>` 都行；**不要用 `@图1`**（落成 `{image1}`，图片链路原样透传，等于噪音）。

### 二、输出结构（人读方案之后追加机读块）

1. **人读层**（照正文的写法，不限长度）：需求归类 → 选型理由（首选/备选/为什么不用某个）→ 每条任务的提示词全文 → 参数取向（档位/画质/比例/格式）→ 参考图分工 → 迭代链路（draft→final→局部改）→ 每条的人工验收点。
2. **机读层**：文档**末尾唯一**一个 json 围栏，严格按 `canvas-gen/v1`（全量契约见插件仓库 `docs/canvas-gen-contract.md`；本节 §三 也给了最小形态与硬规则，离线可照用）。
3. 若本次同时消费了 `canvas-shots/v1`（分镜已经铺好），末尾**两个**围栏：先 `canvas-shots/v1`、后 `canvas-gen/v1`；只有本技能独立出方案时只出后者。
4. 用户只要一句「怎么配、用什么模型」而没要给节点时 → **不输出机读块**（没有要落地的派发），只给人读方案。

> 与 `canvas-shots/v1` 的分工：那份描述「画什么」，本契约描述「用谁、配什么参数、连哪几张图、先跑哪批」。所以本机读块**必须**带 `model` 与 `parameters`——它是派发单，不是画面规格书；不写参数等于把调度决策又丢回给模型即兴。

### 三、`canvas-gen/v1` 最小形态

（全量字段表见插件仓库 `docs/canvas-gen-contract.md` §2；下方是够用的子集。）

```json
{
  "schema": "canvas-gen/v1",
  "channel": "zzai-image",
  "jobs": [
    {
      "id": "J1",
      "op": "create",
      "target": "镜头 01 河堤呐喊",
      "kind": "concept",
      "model": "GPT Image 2.5 精修版",
      "parameters": { "mode": "text-to-image", "resolution": "1K", "aspectRatio": "16:9", "quality": "high", "output_format": "png" },
      "prompt": "200–800 字中文提示词",
      "refs": [{ "order": 1, "from": "锚点·角色01 林溯", "role": "character" }],
      "stage": "draft",
      "accept": "看什么、几条"
    }
  ],
  "batches": [{ "id": "B1", "jobs": ["J1"], "note": "1K 草稿定方向" }]
}
```

六条硬规则（与契约 §2 一致，另有细节去 `references/canvas-execution.md`）：

- `model` 逐字来自 `models`；`parameters` 键逐字来自该模型的参数表；**两者同一批下发**——换模型会把没传的键打回默认值（`generateCount:4` 会悄悄变回 1）。
- `refs[].order` 从 1 连续；`refs[].from` 必须是**已有结果图**的节点标题（没出图的锚点连过去锁不住）。
- `stage:"draft"` 一律 `1K`；`final` 才 2K/4K，且要写明「升档是重画不是放大」。
- 每批 ≤20 个 job、Σ`generateCount` ≤100；一会话同时只能有一批待批，按 `batches` 顺序逐批来。
- 参数里不出现 `background` / `mask` / `n` / `size`；MJ 不写 `--ar` / `--speed` / `--v`。
- `accept` 写给人看（看什么、几处算过），不是提示词。

### 四、提示词规则（按方言分两支）

| 支 | 长度 | 写法 | 禁止 |
| --- | --- | --- | --- |
| g 系 / 香蕉 / Seedream / 编辑类模型 | 200–800 字，硬上限 800 | 自然语言完整句：主体 → 动作/瞬间 → 环境 → 光线（来源+方向） → 材质/风格 → 一条禁项 | 逗号碎片堆词、画幅字样、`--xx` 参数、`{imageN}` |
| MJ | ≤60 个词 | 碎片短语：主体前置 → 细节 → 环境 → 光色 → 风格/媒介；参数只写在节点字段 | 长句、成段文案、`--speed`/`--v`（硬失败）、`--ar` |

两支共同的丢弃项：选型理由、验收点、「与上一镜一致」这类元信息、正文里的实测结论与价格、画幅标注、英文对照。

### 五、从分镜到派发（接线规则）

| `canvas-shots/v1` 里看到 | 派成 | 模型取向 |
| --- | --- | --- |
| `shots[].prompt` 含版式/文字（海报、招牌、包装） | `kind:"poster"` | `GPT Image 2.5 精修版`（1K+high 打样，定稿再升档） |
| 无文字静帧、氛围概念 | `kind:"concept"` | 需要系列调性 → `MJ · Imagine 文生图`；要精确构图 → `GPT Image` |
| `shots[].locks` 里有定版脸/场景 | `kind:"character"` + `refs` | `GPT Image` 精修版挂定版脸；MJ 侧只垫图，不指望 `--oref/--cref` |
| 用户说「改这张」「只改衣服」 | `kind:"edit"` + `refs[0].role:"source"` | `GK V2 · 局部编辑` / `可灵 O3 Pro · 编辑` / `Ideogram v4.6 · 编辑` |
| 要透明底素材 | `kind:"transparent"` | 画布无入口：纯色底出图 + 标注需后期抠图 |
| 要拆层 | `kind:"layer"` | `Seedream 5.5 · 图层拆分`（恰好 1 张输入） |
| 要放大/扩图（MJ 已出图） | `kind:"upscale"` / `action` | `MJ · Upscale 放大单张` / `MJ · Zoom Out 扩图`（连父节点 + `mj_index`/`zoom_ratio`） |

- **不占镜头号**：本技能只服务已有镜头或独立成批；新增节点标题若含「镜头 NN」必须与分镜技能同号，独立批次用不触发解析的标题（如「定版·角色01」「T1 海报」）。
- `locks` 还没有结果图时，先给每个 lock 派一条 `kind:"character"` 的 draft job（中性背景、正面、均匀光），出了图再作为 `refs`。

### 六、执行顺序（调用方照此操作画布）

```
read{view:"digest"}                     # revision + 现有节点标题 + camera/锚点概况
models{type:"Image"}                    # 逐字显示名（不凭记忆）
models{type:"Image", name:"<显示名>"}    # 该模型的参数键（要改参数就先查）
edit{operations:[create / configure / connect]}   # 一次 edit 全做完；model+parameters 同发
prepareGeneration{revision, nodeIds}    # ≤20 节点、ΣgenerateCount ≤100
【停手】等用户在画布点「确认本批生成与费用」
【画布生成事件】→ preview → read_image 自评
不符的改 prompt / 换模型 → 再 prepare（新批次，不覆盖已验收的）
```

- **审批红线**：agent 只准备批次，永不提交、永不绕过确认；`runGeneration` / `prepareBudget` / `revokeBudget` 在宿主层永久拒绝。
- **不要把 Text 节点连到 Image 节点**：Text→Image 会把上游正文拼进提示词，整份方案污染每条提示词。
- 连入图像会自动把节点模式改成 `image-to-image`，断开最后一张又自动回 `text-to-image`——不必手填 `mode`。
- 画布 `camera` 默认开启（Arri Mini LF · 50mm · f/2.8），`apply` 会把镜头串追加到提示词末尾；提示词里**不要再写一遍机身/焦段**。

### 七、能力替换表（正文承诺 → 画布现实）

| 正文说 | 画布 v1.128.0 实测（v1.129 起未变） | 替代 |
| --- | --- | --- |
| GPT Image edits / mask 局部重绘 | 节点只有 t2i/i2i/图层拆分，没有 mask 字段 | 编辑类模型 i2i + 文字指令「只改 X，保留 Y」，并接受它会整图重画 |
| `background=transparent` 透明底 | 字段不可达，configure 会 `INVALID` | 纯色底（与主体反差大）+ 后期抠图，交付时写明 |
| 4K 档 = 成品清晰度 | 4K 实际长边 3312；无图片超分 | MJ 图走 `MJ · Upscale`；其余本机插值（细节不增）+ 说明 |
| MJ `--sref/--sw/--style raw/--s/--seed` 写尾缀 | 节点高级参数是否启用**看 `models{name:"MJ · Imagine 文生图"}` 返回** | 返回里有 → 用字段；没有 → 手写尾缀（本机 2026-12-12 已确认启用；仍禁 `--speed/--v`） |
| MJ `--oref/--cref`、`--no` | 无增益 / 硬失败 / 接受不执行 | 不用；同脸靠 `refs` 垫定版脸 + GPT Image 精修版 |
| MJ 二次动作 | 是 12 个独立 SKU 节点 | 建节点 → `connect` 父节点 → 填 `mj_index`/`zoom_ratio`/`direction` |

### 八、自检（不输出）

- [ ] 机读块唯一、在文档末尾、`schema` 正确；只需要建议时没有机读块
- [ ] 每个 `model` 都能在 `models{type:"Image"}` 返回里逐字找到；没有凭记忆补的名字
- [ ] 每个 `parameters` 键都在该模型参数表里，值命中 options / 区间；没有 `background`/`mask`/`n`/`size`
- [ ] `model` 与 `parameters` 在同一条 job 内；draft 批不出现 2K/4K
- [ ] `refs[].order` 连续、`from` 指向已有结果图的节点；没有 URL
- [ ] 每条 prompt 无画幅字样、无 `--speed`/`--v`、无 `{imageN}`；MJ 支 ≤60 词、其余 200–800 字
- [ ] 每批 ≤20 job、Σ`generateCount` ≤100；`batches` 覆盖所有 job
- [ ] 每条 `accept` 是人能验的要点；没有把「与上一镜一致」这类元信息写进提示词
- [ ] 正文与本节冲突处已按本节改（模型名/参数键/参考图三处最容易漏）
