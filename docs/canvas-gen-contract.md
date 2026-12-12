# 画布生图派发契约（canvas-gen/v1）

> 面向：负责「选模型、拼参数、挂参考图、排迭代」的技能（目前是 `image-studio-orchestrator`）。
> 目标：把「用哪个节点、配什么模型与参数、连哪几张参考图、先跑哪一批」写成一份**一次解析即可落成 canvas_control 操作**的派发单，而不是靠模型临场编模型名和参数键。
> 姊妹契约：`docs/skill-canvas-output-contract.md`（`canvas-shots/v1`，负责「画什么」）；本契约负责「怎么生成」。

## 0. 为什么还要一层

生图调度技能的正文是给人看的知识（模型能力、提示词方言、实测结论，几万字）。但画布要的是：

1. **逐字模型名**——`configure` 的 `model` 必须命中 `models{type:"Image"}` 的 `name`，差一个空格就整次 `INVALID`；
2. **该模型声明过的参数键**——未声明的 key 不是忽略，是整批失败；
3. **连线顺序**——参考图没有「参数」，靠 `connect` 先后决定谁是图 1；
4. **批次边界**——一批 ≤20 节点、Σ`generateCount` ≤100、一会话同时只能有一批待批。

这四件事都不能靠模型即兴。机器块负责把它们钉死，人读方案原样保留。

## 1. 两层输出

| 层 | 形态 | 谁看 | 约束 |
| --- | --- | --- | --- |
| 人读方案 | Markdown 正文 | 用户审稿 | 不限长度：选型理由、提示词全文、参数取向、迭代链路 |
| 机读块 | 文档**末尾唯一**一个 json 围栏 | agent / 下游脚本 | 严格按 §2 schema，字段不多不少 |

机读块是唯一解析源；agent 只读它去发 `canvas_control`，不去正则解析正文。

## 2. schema

```json
{
  "schema": "canvas-gen/v1",
  "channel": "zzai-image",
  "style": "全片调性一句话（可选，会被拼进 draft/final 提示词前缀）",
  "jobs": [
    {
      "id": "J1",
      "op": "create",
      "target": "镜头 01 河堤呐喊",
      "kind": "concept",
      "model": "GPT Image 2.5 精修版",
      "parameters": {
        "mode": "text-to-image",
        "resolution": "1K",
        "aspectRatio": "16:9",
        "quality": "high",
        "output_format": "png"
      },
      "prompt": "200–800 字中文提示词",
      "refs": [{ "order": 1, "from": "锚点·角色01 林溯", "role": "character" }],
      "stage": "draft",
      "accept": "看什么、几条"
    }
  ],
  "batches": [
    { "id": "B1", "jobs": ["J1", "J2"], "note": "1K 草稿定方向，定稿后再升档" }
  ]
}
```

### 字段表

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `schema` | 是 | 固定 `canvas-gen/v1` |
| `channel` | 否 | 建议写通道 id 或标签（`zzai-image` / `zzai-mj`），只作阅读提示；**真正权威是 `models` 的 `source`** |
| `style` | 否 | 全片调性串；agent 可拼进每条 prompt 前缀，也可不用 |
| `jobs[].id` | 是 | `J1`…`J99`，同批唯一 |
| `jobs[].op` | 是 | `create`（新节点）/ `configure`（改已有节点） |
| `jobs[].target` | 是 | `op:"create"` = 新节点标题；`op:"configure"` = 画布上已有节点的标题（agent 用 `read` 换成 id）。标题里出现「镜头 NN」时必须与分镜技能同号 |
| `jobs[].kind` | 是 | `poster` / `concept` / `character` / `edit` / `fusion` / `transparent` / `draft` / `layer` / `upscale` / `action`，决定用哪张配方卡 |
| `jobs[].model` | 是 | **逐字**等于 `models{type:"Image"}` 返回的 `name`；查不到就不许写这一条 |
| `jobs[].parameters` | 是 | 只能是 `models{type:"Image", name:"<同上>"}` 返回的 `parameters` 里声明过的键；值必须命中 options / min..max / 类型 |
| `jobs[].prompt` | 是 | 见 §3；`kind:"layer"` 的 prompt 可空 |
| `jobs[].refs[]` | 否 | 参考图；`order` 从 1 开始连续，决定 `connect` 顺序（1 = 图 1） |
| `jobs[].refs[].from` | 是 | 上游节点标题或锚点 label；必须是画布上**已有结果图**的节点（没出图的节点连过去等于没锁） |
| `jobs[].refs[].role` | 是 | `character` / `style` / `scene` / `prop` / `source`（`source` = 待编辑的原图） |
| `jobs[].stage` | 是 | `draft`（1K 便宜档探方向）/ `final`（定稿档）/ `control`（对照实验，只出变量） |
| `jobs[].accept` | 是 | 人工验收要点：看什么、几处、什么算过。**不是**给模型的提示词 |
| `batches[]` | 是 | 分批执行计划；每批 ≤20 个 job 且 Σ`generateCount` ≤100，否则先拆批 |

### 硬规则

1. **未知键一律删除**：多一个参数键 → 整批 `INVALID`；字段拼错同理。
2. **`model` + `parameters` 必须同一条 job 内给全**：`configure` 换模型时，该模型所有描述符里没传的键会被打回默认值（含 `resolution` / `aspectRatio` / `generateCount`）。
3. **不要写 `background` / `mask` / `n` / `size`**：这些是上游端点字段，画布节点没有；`background` 目前无入口（见 `docs/backlog.md` 2），`n` 恒 1。
4. `stage:"draft"` 默认 `resolution:"1K"`；`final` 才上 2K/4K，且必须知道**升档是重画不是放大**（同 prompt 只改档位 = 另一套构图）。
5. `refs` 只给画布内节点，**不写 URL**；上传换链由 host 在生成时做。
6. `kind:"upscale"` 只在 `MJ · Upscale 放大单张` 上成立（`mj_task_id` + `mj_index`），或标注为「本地放大，细节不增」。

## 3. 提示词规则（画布侧）

正文里各模型的方言继续有效（MJ 碎片短语、g 系/NB 自然语言完整句）。画布只加三条：

1. **参考图用自然语言点名**：「参考图 1」「第一张参考图」；写 `<Picture 1>` 也可以（上游认这个记号，画布原样透传）。**不要用 `@图1`**——它落成 `{image1}`，图片链路不做转换，多半被当普通文字。
2. **画幅不进提示词**：`aspectRatio` 是节点参数；MJ 的 `--ar` 也不要手写，`size` 由 `aspectRatio` 翻。
3. **MJ 参数分层**：`version` / `speed` 只能走节点字段，写进提示词是硬失败（`Unrecognized parameters`）。`--sref/--sw/--style raw/--s/--seed` 优先走节点高级参数（`models{name:"MJ · Imagine 文生图"}` 里查得到才用），查不到再手写尾缀。

## 4. 执行顺序（agent 侧固定动作）

```
read{view:"digest"}                       # revision + 现有节点标题
models{type:"Image"}                      # 逐字显示名
models{type:"Image", name:"<显示名>"}      # 参数键（要改参数就先查）
edit{operations:[create/configure/connect]}   # 一次 edit 全做完；revision 可省
prepareGeneration{revision, nodeIds}      # ≤20 节点；返回 awaiting-approval
【停手】用户点「确认本批生成与费用」
【画布生成事件】→ preview → read_image 自评
不符的改 prompt / 换模型 → 再 prepareGeneration（新批次，不覆盖已验收的）
```

`batches` 必须按批次逐批 prepare：一批结束（事件到达）再准备下一批，不要一次把 20+ 节点全塞进去。

## 5. 与 `canvas-shots/v1` 的接线

分镜/资产/世界观技能产出 `canvas-shots/v1`（`locks` + `shots`，只有 prompt、没有模型）。派生规则：

| `shots[].type` / 内容 | 派生 `kind` | 默认模型取向 |
| --- | --- | --- |
| 有文字的版式镜（标题/招牌/包装） | `poster` | GPT Image 2.5 精修版（1K/high 打样） |
| 无文字的静帧/氛围 | `concept` | MJ Imagine（系列调性）或 GPT Image |
| `title` 撞上 `locks[].label` 的定版脸/场景 | `character` | GPT Image 精修版 + `refs` 挂锚点 |
| 用户明确说「改这张」「修局部」 | `edit` | 编辑类模型（i2i，原图作 `refs[0] role:"source"`） |
| 需要透明底 | `transparent` | 画布无入口 → 纯色底出图 + 标注需后期抠图 |
| 需要拆层 | `layer` | Seedream 图层拆分（恰好 1 张输入） |

`locks` **不生成新图**时（已定版、有结果），只作为 `refs` 的来源；未定版时先给 locks 各派一条 `kind:"character"` 的 draft job。

## 6. 自检（技能侧，不输出）

- [ ] 机读块唯一、在文档末尾、`schema` 正确
- [ ] 每个 `model` 都能在 `models{type:"Image"}` 的返回里逐字找到（不许凭记忆补名字）
- [ ] 每个 `parameters` 键都在该模型的 `models{name}` 参数表里，值命中 options / 区间
- [ ] `refs[].order` 从 1 连续，`from` 指向已有结果图的节点
- [ ] 每批 ≤20 job、Σ`generateCount` ≤100；draft 批不上 2K/4K
- [ ] `parameters` 里没有 `background` / `mask` / `n` / `size` / `quality`（当该模型没声明时）
- [ ] 每条 `prompt` 不出现画幅字样、不出现 `--speed/--v`、不用 `@图N`
- [ ] `accept` 写的是人看得懂的验收点，不是提示词

## 7. 演进

改 schema 升版本（`canvas-gen/v2`），并同步：
`docs/skill-canvas-adapter-image-studio.md`、`E:\AllAssets\Skill\原件\image-studio-orchestrator\references\canvas-execution.md`、`scripts/build-canvas-skills.mjs`。

## 8. 已知接入方

| 技能 | 机读形态 | 备注 |
| --- | --- | --- |
| `image-studio-orchestrator` | `jobs` + `batches` | 可消费 `canvas-shots/v1` 的 `locks`/`shots` 派生派发单 |

`canvas-shots/v1` 负责「画什么」，`canvas-gen/v1` 负责「用谁、配什么、先跑哪批」；两者可以合并出现在同一份文档末尾的**两个**围栏里（顺序：先 shots 后 gen）。
