# 画布插件：跨模型可用性与成本治理方案（提案 v1）

> 2026-12-15 · 基线：工作区 `v1.147.0` / 运行副本 `v1.145.0` / DSH Desktop `0.3.0-rc.2`。
> 本文是**只读调查后的方案提案**，尚未改任何代码、profile 或插件状态。
> 证据来自本机会话日志（282 个可解码会话）、`meow-cachebilling` 账单、`dshw` 用量、DSH 安装包源码与插件源码；原始分析在 `.dsh-tmp/research/`（本机临时目录，未入库）。

> **实现记录（2026-12-15）**：P0 已落地为 `v1.148.0`，回归见 `scripts/test-canvas-p0.mjs` 与 CHANGELOG。
> 两处与提案不同的实现事实：
> 1. **preset 声明不能直接写 `@deepseek-ai/dsh-agent-preset` 行**——插件 patch 行由 profile 解析，
>    临时 profile 实测 `@deepseek-ai/dsh-agent-preset` 不在 profile 依赖里会 `failed to import`。
>    实际做法是本包 `dsh-aifisher-canvas/preset-declaration` 在 apply 里调
>    `ctx.agentPresets.register(definition)`（与 dsh-agent-preset 内部一致），子插件仍由 registry 解析。
> 2. 技能目录 0 条靠**不挂 tool-skill/skill-filesystem**达成；工具裁剪用 preset 内
>    `dsh-aifisher-canvas/preset` 的 `tools.restrict({deny})`（不使用 `allow`）。preset 的 persona 用
>    `complete:false` 保留全局 `canvas:mode` 系统段，避免规则写两遍。

> **P1/P2 实现记录（2026-12-16，v1.149.0）**：
> - 技能侧：`skillLoad{file}` 读 references（80K 上限、路径/软链校验），`skills` 带 references 清单；
>   `build-canvas-skills.mjs` 只追加契约指针；工具描述不再引用开发文档。`canvas-shots/v1` 直接进 recipe/job/intent。
> - 成本：`canvas-spend.json` 估算账本、`spend` action、`prepareGeneration.spend` 批前预估/软预算、dock 状态条（上下文/费用）。
> - P2：上一轮漏调工具提醒 + 简单「加 N 张图」host 确定性建节点 fallback；旧面板审计仍有测试依赖，按风险 6 保留并标 LEGACY；
>   新增 `scripts/eval-canvas-agent.mjs` 与契约 CI 扩展。

---

## 0. 结论先行

**换模型后"不会用画布插件"，不是模型不认这个工具，而是画布模式根本没送到会话里。**

- 画布右侧栏现在是 `CanvasChatDock`，渲染的是 **DSH 原生会话**（和主区是同一份 transcript）。但"画布助手模式"和"项目记忆/进度"两条注入仍然只对旧的 `agent-chat.json` 会话生效（`hub.isCanvasSession`）。
- 全量 282 个会话里，**只有 1 个**（10 月 16 日的旧面板会话）收到过画布模式提示；**39 个调过 `canvas_control` 的原生会话全部没有任何画布上下文**（40 个画布会话里只有那个旧面板例外），项目记忆/进度/@节点注入 **0 次**。
- 换模型时 DSH 只追加一条 `[model changed: ...]`，历史与工具清单保留，但**不会重新锚定画布模式**。此前 38/39 个原生画布会话靠 meow-memory 记忆携带画布约定；该插件已从 profile 移除（最后注入 12 月 13 日），所以现在只剩工具描述 + 少数工作区 AGENTS.md + 生成事件。
- 反证：其他模型并非拒绝画布。`modelscope/DeepSeek-V4.1-Flash-1017` 调过 58 次 `canvas_control`，Qwen 在画布面板也调过 `read`；非 DeepSeek 模型没有畸形 tool JSON。真正叠加的是：**上下文缺失 + 供应商配额/鉴权失败 + 无视觉模型 + schema 摩擦 + 通知抢占**。

**成本上，画布插件不是主要矛盾，但值得顺手治。**

- DeepSeek 钱包实际扣费 **¥273.68 / 46 个活跃日**（10 月 ¥144.27、11 月 ¥64.55、12 月前 13 天 ¥64.86；峰值 12 月 12 日 ¥25.93）；把第三方模型按价目表估进去，LLM 总消耗约 **¥350–380**，其中第三方约 **¥115–117**。
- 全日志 token 价值的 **47.1% 花在开发画布插件本身**；40 个用过 `canvas_control` 的会话只占官方成本 **13.8%**，画布面板聊天在日志里只有 **1 次**（约 ¥0.4）。
- 真正的大头：**长会话**（>100 步占 60% 会话、**88% 官方成本**）、**工具输出带入的上下文**（20.9%，read/pwsh 为主）、**输出/推理**（32.2%，推理约占输出 40–53%）、**10 月第三方无缓存模型实验**（约 30% token 价值）。
- 固定前缀（39 工具 + 53 条技能目录）平均 20.6K tokens/请求，占历史账单 **8.7%**；但对**短画布会话**占比可达 ~50%。画布 preset + 单入口技能目录可把固定前缀压到 ~3.7K（−79%）。
- 现实可省的 LLM 费用：**15–35%**（长会话/工具输出卫生 9–19%、输出 5–10%、固定前缀 6–7%、技能 <1%、模型选择主要是历史账）。**不是腰斩**；最大杠杆是换窗口与控制输出，不是删提示词。
- 生成（图/视频）费用本地**没有账本**：168 张成功图 + 6 条视频，粗估几十元量级，未计入以上任何数字。

**建议路径：先修"画布在场"和工具表面，再做画布专属 preset，最后做技能收敛与成本治理。**

---

## 1. 诊断：跨模型为什么"像不会用"

### 1.1 首要根因：画布模式注入断链（已确认）

- 画布右侧栏 `src/client/CanvasChatDock.tsx` 渲染 DSH 原生 `conversation.content`；"+" 走 `sessionActions.create()` → `uiWorkspace.connectWorkspace(workspaceId)` + `openSession`（`src/client/apply.ts:213-328`），不经过 `canvasChatHub` / `agent-chat.json`。
- 两条画布上下文注入仍以 `hub.isCanvasSession(sessionId)` 为门：
  - `installCanvasChatInstructions`（`src/host/index.ts:103-148`）
  - `installCanvasProjectMemory`（`src/host/index.ts:322-397`）
- 日志证据：`agent-chat.json` 只有 10 月 16 日一条会话；只有 `f9e30d02` 收到 3 次"画布助手上下文"（seq 9/118/140）；其余 281 个原生会话全为 0。39 个调过 `canvas_control` 的原生会话：画布提示 0、项目记忆/进度 0、@节点快照 0。
- 历史缓冲已消失：38/39 个原生画布会话曾带 meow-memory 注入（携带"生成只能 prepareGeneration""编号跟台账"等画布经验）；meow-memory 已不在当前 profile bundles（最后注入 12 月 13 日 14:02）。现在只有 1 个会话带工作区 `AGENTS.md`，10 个会话带生成事件。

### 1.2 换模型不重锚（已确认）

- DSH 原生切模型 = `model/selection` + 用户角色通知 `[model changed: ...]`（`source.kind=model-selection`）；历史与工具清单保留（例：`51efa776` seq 771 仍是 62 工具、`canvas_control` 完整暴露），但画布上下文不会重注。
- 旧面板的注入本身也是"每进程一次"（`takeInstructions`），切模型不重置；重启后还可能被 meow-memory 的自动回合消费掉。
- 10 个真实换模型会话里至少 4 个是**被供应商错误逼着换的**（Qwen `429 insufficient balance` 10 回合、V4.1-Flash `AUTH 403` 9 + `QUOTA` 4、`-1017` QUOTA 2 等）。这不是"模型不会用"，是选型/余额/鉴权问题。
- 唯一一次 Qwen 画布面板试验（10 月 16 日）：它先调了 `canvas_control read` 并成功，随后被 meow-memory"首次设置"通知带偏 10 个 step，触发提权审批被用户取消，最终没加节点，后 3 回合全部 429。教训是**通知优先级 + 上下文缺失**，不是 schema 暴露。

### 1.3 无视觉模型打断"生成 → 预览 → 自评"（已确认）

- `V4.1-Flash-1017` / `V4.1-Flash` / `yr` 不支持图像输入；`read_image` 直接报 `does not declare image input`（`51efa776` seq 409-410、`28ccaffc` seq 540-542、`32a4674d` seq 349）。
- 而生成事件与画布技能都要求 `preview` + `read_image` 自评；`51efa776` 正是模型坦白看不到图后切回 DeepSeek。
- 修复方向：画布上下文与生成事件按"当前模型是否声明图像输入"分支；模型选择器标注视觉能力；无视觉时改为"把 preview 路径与结果交给用户确认"。

### 1.4 工具表面：小毛病累积成"不好用"（已确认，可修）

- 471 次 `canvas_control` 中 **88 次错误（18.4%）**，28/40 个会话至少错一次。
  - `INVALID` 26、`NEED_COMMAND` 22、`CONFLICT` 14、`NO_OPEN_CANVAS` 16。
  - 必需参数藏在未发送的注释里：`models` 缺 `type`（9 次）、`prepareGeneration` 缺 `revision`/`nodeIds`（9 次）、`cancelTask` 缺 `revision`（3 次）、`job` 缺 shots（4 次）、`camera` 的 `read` 应为 `list`（2 次）、`memory anchor-add`（2 次）。
  - 26 个 action 里 **9 个完全没有描述**（undo/focus/assets/projects/models/tasks/cancelTask/skills/skillLoad）；6,224 字参数注释从未发给模型。
  - `edit INVALID` 只回 `{"ok":false,"code":"INVALID"}`，没有 operation 序号/字段/期望值；根因包括缺 `kind`、多带 `locks/model/parameters/groupId`、缺 `ref`、1 节点分组等。`prepareGeneration CONFLICT` 多数是未文档化的"一会话只允许一个待确认批次"。
- 输出偏大：471 次调用返回 **214 万字符**；`edit` 平均 9,320 字符（33–37 节点全量快照，最大 30,681）、`read` 平均 4,647/最大 32,043、`recipe` 6,438、`review` 9,215、`skills` 9,039。`read` 还直接透传 `lastFrame`/`compositorGraph`/`textRichContent`（活文档里占节点字节 74%+），`readSummary` 只裁 `prompt`/`textContent`。
- 工具描述 4,109 字符（描述 2,710 + 参数 1,313）≈1.1K tokens/请求，占 39 工具（40.9K 字符）的 10%。**注意：把描述改成完整中文动作表不会省 token（反而 +12%）；重点是补齐必填参数、示例与错误规则，长尾放 `guide` 按需读。**

### 1.5 通用 preset + 技能目录：换模型后的噪声与成本

- 当前原生会话默认 `standard`：39 工具 / 40.9K 字符（10.8K tokens）、系统 7.7K 字符（1.5K tokens）、技能目录 12.8K 字符 / 53 条（5.5K tokens）、运行上下文 ~1.8K 字符。
- 47 个已装技能 SKILL.md 共 60 万字符；10 个画布相关约 18.7 万字符。按 `canvas-film-pipeline` 实际加载链，分镜阶段一次要 76–96K 字符（约 53–64K tokens）；`storyboard-director` 单文件 57.7K 字符，历史一次实际加载约 5 万字符 / 27.5K tokens（DSH 还会溢出到临时文件）。
- `canvas_control skillLoad` 只回 SKILL.md，不带 references（契约/模型表/执行手册）；无 fs 工具的 preset 读不到 references。`skillLoad` 历史调用 0 次；`skills` 调用 6 次/5.4 万字符，与已注入的技能目录重复。
- 两套契约并存：模块里还追加着旧适配层（5 份约 15K 字符），pipeline 又说 `references/contract-canvas.md` 是唯一来源；工具描述还指向仓库内 `docs/canvas-agent-contract.md`（终端用户会话读不到）。
- `canvas-shots/v1` / `canvas-gen/v1` 在 `src/` 里没有任何解析/执行器，模型必须手工把它翻成 `recipe`/`edit`；弱模型容易卡在这一步。

### 1.6 反证与边界

- 其他模型**会用**画布：`-1017` 58 次、Qwen 面板首轮调了 `read`；`canvas_control` 在所有 request header 里完整暴露；非 DeepSeek 没有畸形 tool JSON（畸形是 DeepSeek 的 15 回合）。
- 只有 1 次 Qwen 画布面板样本且被 meow-memory、审批取消、余额不足污染；**没有同任务跨模型对照实验**，所以"不同模型对 2,710 字描述的遵循度"仍不能排除。
- 结论：不要做"按模型写死一套提示/工具"的适配；先把**上下文在场**和**工具表面容错**修好，跨模型问题大部分会消失。

---

## 2. 诊断：钱花在哪

### 2.1 总账

| 口径 | 金额 / 说明 |
|---|---|
| DeepSeek 钱包实际扣费 | **¥273.68**，46 个活跃日（10/11–12/13）；10 月 ¥144.27、11 月 ¥64.55、12 月前 13 天 ¥64.86 |
| 全日志 token 价值（按刊例估） | **≈¥350–380**（官方 ~¥250–260 + 第三方 ~¥115–117 + 空日志 ~¥10） |
| `dshw` 事件（878 条） | ¥355.59；第三方按 flash 价估算（1017 ¥77.42、V4.1-Flash ¥28.40、Qwen ¥0.44） |
| 账单重建（`meow-cachebilling`，219 会话/30,195 步） | ¥291.71；命中 42.6% / 未命中 25.2% / 输出 32.2% |

> 这些是本地日志/计费插件估算，不是官方账单；第三方现金未知。生成费用完全不在其中。

### 2.2 结构

- **开发插件本身占 47.1% token 价值**；`dsh-aifisher-canvas` 开发会话 119 个。画布面板聊天只有 1 次；40 个 `canvas_control` 会话占官方成本 13.8%。
- **长会话主导**：>100 步 = 60.3% 会话、**88.0% 官方成本**；>200 步 = 56 个会话、55.3% 官方成本（其中 201–300 步 46 个，占 40.4%）。平均每步 prompt 从短会话的 36K 涨到长会话的 285K tokens。
- **工具输出带入的上下文是最大单类**：18.17M 插入 tokens + 2.13B 重读 = **¥60.84（20.9%）**；`read` ¥29.0、`pwsh` ¥17.6；`canvas_control` 只 ¥1.46（0.5%）、技能正文 ¥0.68（0.2%）。
- **输出/推理**：¥93.97（32.2%）；推理占输出 token 的 40–53%（约 ¥38–50）。历史多用 `effort=high`，`max` 只在 12/12–12/15 的 13 个会话出现；max vs high 输出 +9% 但受任务混合影响，不能当铁证。
- **上下文 >100K** 的缓存读占 22.8%（¥66.4）；>150K 占 15.4%（¥44.9）；>50K 占 31.6%（¥92.2）。
- **第三方无缓存模型**：1017/V4.1-Flash/Qwen 合计约 ¥116 token 价值（总价值 ~30%），主要是 10 月实验；当时全部按 ~¥1/Mtok 未缓存计费，而官方 flash 缓存命中约 ¥0.02–0.04/Mtok。1017 在 12 月 12 日报告了 cacheRead 后，114 次调用只 ¥0.47（~¥0.048/Mtok）——**贵主要是"无缓存路由"贵，不是模型本身贵**。
- **固定前缀**：20.6K tokens/请求，占账单 8.7%（工具 6.3%、系统 1.5%、技能目录 0.9%）。短会话里占比高（1–10 步会话固定成本占 45.4%；唯一一次画布面板会话固定前缀占 prompt 的 55% / 成本 ~50%）。

### 2.3 节省杠杆（实测 + 假设）

| 杠杆 | 依据 | 现实可省 |
|---|---|---|
| 换窗口 / 压缩 / 工具输出修剪 | >100K 上下文占 22.8%；工具输出占 20.9%；每 30/50/100 次调用换窗口的机械模拟省 35–37% | **9–19%**（取 25–50% 捕获）；工具输出修剪另 6–10% |
| 输出/推理控制 | 输出占 32.2%、推理占 40–53%；输出降 15–30% | **5–10%**（+下游缓存 ~1–2%） |
| 画布 preset + 单入口目录 | 固定 18.2K → ~3.7K tokens（−79%） | 全局 **6–7%**；短画布会话 **20–35%** |
| 模型选择 | 长会话走官方缓存 vs 第三方无缓存 | 主要是历史账；向前 **<1–2%**（除非继续用无缓存路由） |
| 前缀稳定 | 200/210 会话首步已命中缓存；真正全 miss 仅 3 步/¥0.68 | 当前 ~0；风险 <1.5% |
| 技能正文按需 | 62 次加载共 ~¥0.68 | 聚合 <1%；单次 27.5K tokens 的 storyboard 对短会话影响大 |

**综合：LLM 费用现实可省 15–35%（约 ¥45–100 / 历史 ¥292 账单）。** 画布侧的固定前缀瘦身对**画布短会话**最值；对历史长开发会话，省钱靠换窗口和输出控制。

### 2.4 生成费用

- 没有本地账本；节点不存渠道、价格、时间、任务 ID。`canvas.json`：168 张成功图 + 6 条成功视频；按价目表粗估几十元（GPT-Image Sunburst 用量最大）。
- 审批红线是有效的（只 `prepareGeneration`，审批只在 UI）；但 `prepareGeneration` 回执没有费用/明细，`cost` 在 vendor 里算完又被过滤，`budgets` 路由在 DSH 未移植（返回 `[]`），没有预算/账本。
- 如果"消耗的金额"包含出图/视频，建议单独做**项目级生成账本 + 批前预估 + 软预算**，不要和 LLM 账单混在一起。

---

## 3. 方案

### 3.0 总原则

1. **确定性的事交给 host**：revision 补全、画布落地排布、pending 批次检查、`canvas-shots/v1` → `recipe`、输出裁剪。
2. **每个失败都要可行动**：`{ok:false, code, message, hint, missing?, operationIndex?, example}`；不要裸 `INVALID`/`CONFLICT`。
3. **持久规则进系统提示 / preset；易变状态放消息尾部**；不要只靠一次性 user 通知。
4. **不改模型/不影响主聊天**：新增能力全部走 DSH 原生 preset / 条件 section / 插件工具，不劫持全局默认 preset。
5. **不做 per-model 提示分叉**；只做"视觉能力/模型健康度"这类事实分支。

### 3.1 P0-1：让画布"在场"（root fix，不依赖 preset）

**目标：任何模型、任何被画布右侧栏展示的会话，都持续知道"现在有画布、该用 canvas_control"。**

1. **会话 ↔ 画布绑定（client → host）**
   - `CanvasChatDock` 在挂载/切会话/切项目时 POST 当前 `{sessionId, projectId}` 到插件新路由（如 `PUT /api/aifisher/canvas/dock/presence`，60s 心跳，卸载 DELETE）；`projectId` 取现有 canvas 项目状态（`__FISHERAI_CANVAS_SESSION__.load().workflowId`）。
   - host 维护 `activesession → projectId`（持久化到数据目录，TTL 12h）；无项目时回退 `bridge.status()` 当前项目。
2. **统一判定**
   - `isCanvasSession(session)` = 旧 `hub.isCanvasSession` ∪ dock presence ∪ 持久映射 ∪ `session.header.agentPreset === 'aifisher-canvas'` ∪ `agentPresets.presetForSession(session) === 'aifisher-canvas'`。
   - 用它替换 `installCanvasChatInstructions` / `installCanvasProjectMemory` 两处 `hub.isCanvasSession` 门；旧面板路径保留兼容。
3. **把规则从"一次性 user 通知"改成"条件系统提示段"**
   - 注册 host 全局 `systemPrompt.section({name:'canvas:mode', order:~5000, interpolate:false, text(context) => isCanvasSession(context.session) ? playbook : ''})`；空串对非画布会话不生效（DSH 0.3.0-rc.2 的 admission 规则）；每个 step/每次 assembly 重新求值，**模型切换、压缩后仍在**。
   - 规则内容：你在画布场景、项目 id；何时调用/何时不调用；一次 edit 合并；生成只 `prepareGeneration` 等 UI 确认；`preview`+`read_image` 仅当模型支持视觉；其他插件维护通知不是用户任务；简短中文回答。
   - 这是跨模型最划算的一刀：从 1/282 会话覆盖到所有 dock 会话，且模型切换自动重锚，不需要 `modelSelection` 字段或额外重注（DSH 自己的 `[model changed]` 保留）。
4. **项目记忆/进度**
   - 同 predicate 注入；项目 id 取 presence / 当前画布；改为**按内容是否存在**判断（`decision.messages` 里没有状态标记就注入，有则文本变了才注入），避免压缩后不重注；移到用户消息之后，别动前缀缓存；memory/progress 分开去重、合计 ≤1.5K 字符。
5. **杂音治理**
   - `canvas:mode` 里明确"其他插件的一次性维护通知不是用户任务，先用一句话说明稍后处理，不要挤掉画布任务"（10/16 Qwen 事故的教训）。
   - 若未来重装 meow-memory，把它在画布会话里的 first-run/dream/reflect 降级或延后；它当前已停用，不要为"补画布知识"直接装回。
6. **视觉能力**
   - 按 `context.modelSelection` / 模型目录的图像输入能力（或最近一次 `read_image` 失败）分支：无视觉时不要要求 `read_image`，改为把 `preview` 路径和结果交给用户确认。模型选择器如能显示能力则标注。

> 若不想动 preset，只做 3.1 也能让现有原生会话（含主区）获得画布模式；这是最低风险的第一步。

### 3.2 P0-2：画布专属 Agent Preset（新画布对话；持久且便宜）

**目标：画布里的新对话从第一句起就是"画布 Agent"，不再背 39 工具 + 53 条技能目录。**

DSH 0.3.0-rc.2 已支持（已核对源码）：`uiWorkspace.connectWorkspace(workspaceId, { agentPreset })`、`sessions.create({agentPreset})`、空白会话可 `remote.agentPresets.select(sessionId, preset)`（有回合后锁定）。因此**不需要**自建一套会话/路由。

- **声明**：在画布插件的 `cordis.patch.yml`（或新增 `preset.patch.yml` 并列入 `package.json` 的 `dsh.bundle.patch`）插入 `@deepseek-ai/dsh-agent-preset` 行：
  - `id: aifisher-canvas`，`name: 画布助手`，`description` 明确"只操作画布，不做编码"，`order` 放后面；用户可在会话预设里看到，**不要设为全局默认**。
  - 子插件（按需）：`dsh-persona`（`complete:true`，紧凑中文 persona + 触发规则 + 3 个例子；或 `complete:false` + 全局 `canvas:mode`）、`dsh-tool-fs`（仅 `readImage`，如要读技能 references 可加只读 `read`）、`dsh-tool-ask-user`、`dsh-tool-todo`（可选）、compaction + tool-result-pruner（把阈值调低，如 4–8K 字符）。
  - **不挂**：pwsh/fs 写、web、subagent/workflow、goal/plan、jobs/schedule、cordis、document、present、plugin-manager、team。
  - **技能**：不挂 `tool-skill`（0 目录）或只挂一个隔离的 dispatcher 目录（`includeDefaultRoots:false` + `customSkillDirs`）；模块继续通过 `canvas_control {action:'skillLoad'}` 按需加载。`skillLoad` 需扩展返回 references（见 3.4）。
  - **工具裁剪**：不要在 preset 里用 `restrict({allow:[...]})`（`allow` 只认继承工具，且会误伤 preset 自己的工具——源码推导，需真机验证）。推荐：`AgentToolRegistry` 把 `canvas_control` 只暴露给画布 Agent（模板：`dsh-tool-web`）；preset 内如需隐藏主机遗留工具（`load_workspace_dependencies`、MCP、team），用 `restrict({deny:[...]})`（顺序无关，可先 deny 后注册）。
- **Dock 接入**：`apply.ts` 的 `create()` 调 `connectWorkspace(workspaceId, {agentPreset:'aifisher-canvas'})`；当前是空白会话时先 `remote.agentPresets.select` 再导航，或直接 connect；`agent-preset/not-found|invalid` 时回退无 preset + `canvas:mode` section。旧会话/已开始回合的会话无法切，继续走 3.1。
- **收益**：固定前缀 18.2K → ~3.7K tokens（−79%）；39 工具→6–8 个；技能目录 53 条→0/1 条；短画布会话成本可降 20–35%；弱模型不用在 39 个工具/53 条技能里做选择。
- **代价/风险**：preset 出现在预设列表；删除插件后记录该 preset 的会话无法恢复；旧版 DSH 可能忽略/拒绝 `agentPreset`，必须做回退；`complete:true` 会屏蔽 tool guidance，persona 要自带必要规则。详见 §5。

### 3.3 P0-3：工具表面——输出、参数、错误、描述

**P0-3a 输出裁剪（host-only，风险低）**
- `edit` 只回**本次改动节点**的紧凑回执（id/type/title/status/model/prompt 截断），不再回 33–37 节点全量快照；`snapshot` 字段保留但只含 touched；历史 edit 平均 9.3K → 目标 <1K 字符。
- `read`：字段白名单（丢 `lastFrame`/`compositorGraph`/`textRichContent`/`parameters` 默认值；`detail:"full"` 保留）；默认最多 30 节点、`offset/limit` 分页、`truncated` 提示；`digest` 节点上限 200→60、字段精简。
- `recipe`：不再附全量快照，只回 `recipe:{shots,placed}` + created ids；`review` issues 限 20 + total；`skills` 只回 name + 80 字描述（可 `detail:"full"`）；`models` 参数 JSON 限 ~1.2K；`@` 节点快照上限 20K→8K；生成事件 ≤500 字。
- 目标：edit −85~92%（历史约 −1.1M 字符）、read 大画布 −40~60%、recipe −87%、skills −90%、review −60%；主要是**少占上下文、少干扰弱模型**；对历史总账单影响小（canvas 工具输出只占 0.5%），但对短画布会话和长 edit 循环明显。

**P0-3b 参数与错误（收益最大）**
- 新增 `actionCatalog` 单一表（26 个 action：分组、必填/可选、op 枚举、示例、guide topic），供描述表、`guide`、校验错误、契约文档共用。
- 自动补全：`prepareGeneration` / `cancelTask` / `undo` 允许缺 `revision`（与 `edit` 一样自动读一次补上；仍以画布 revision 校验为准，不能掩盖真冲突）。
- 默认/别名：`models` 缺 `type` → 默认 `Image` 并在回执 `note` 说明；`type` 接受 `image|video|audio|text`；`camera` `read`→`list`；各 action 缺 `op` 用合理默认（`memory list`、`consistency status`、`progress get`、`job create` 等）。
- 预检：`prepareGeneration` 先查同项目是否有 pending/running 批次；同 nodeIds → 返回已有回执 `reused:true`；不同 → `PENDING_BATCH_EXISTS` + planId + 下一步；>20 节点 → `TOO_MANY_NODES`。
- `edit` 预校验：按协议核对 operation kind/字段/ref/id 唯一性/模型/参数（有缓存时），错误返回 `operationIndex/kind/field/expected/example/hint`；即使画布返回 `INVALID`，也带 `opKinds`/当前 revision/可操作提示。
- `NO_OPEN_CANVAS`：`retryable:false` + `next:"请用户先打开画布并打开项目，再重试；不要连续重试"`；描述里写明前置条件。
- 目标：失败率 18.4% → <8%；`NEED_COMMAND` 约 30–35 次、`edit INVALID` 12、`prepare CONFLICT` 12 全部变成一次修正；少走回合就是省钱。

**P0-3c 工具描述 + `guide`**
- 描述改成紧凑中文核心（~1.5–2K 字符/约 650–800 tokens）：角色与触发、快速路径（models → edit 合并 → prepareGeneration → UI 确认 → 生成事件 → preview/read_image）、常用动作必填参数表、规则（configure 严格、edit 回执、read 分页、`NO_OPEN_CANVAS`、审批红线）、错误处理规则、1 个最小示例。**不要为了省 token 砍成半截**：完整中文动作表反而更贵；把长尾放 `guide`。
- 新增 `action:"guide"`（topic: overview/edit/read/generation/pipeline/state/job/errors），按需加载 0.5–1.2K 字符/篇；替代把 `docs/canvas-agent-contract.md` 当模型入口。
- `type` 加枚举 `Image|Video|Audio|Text`；action 枚举 core-first；保留 26 个 action 兼容。
- 契约同步：`scripts/check-contract-sync.mjs` 与 `docs/canvas-agent-contract.md` 从 actionCatalog 更新；保留描述长度预算。

### 3.4 P1：技能与流程收敛

- **画布 preset 目录**：0 或 1 条（`canvas-film-pipeline`）；默认 profile 目录：描述裁到 ≤120 字（9.1K→5.1K），模块技能可加 `disable-model-invocation: true`（DSH 目录隐藏，`canvas_control skillLoad` 仍能读）。
- **`skillLoad` 支持 references**：`{name, file?}`；`skills` 返回 references 清单（仅路径+大小）；`file:'references/contract-canvas.md'` 读单文件（大小上限、拒绝 `..`/绝对路径）；这样无 fs 的 preset 也能按需读契约/模型表/执行手册。HTTP 路由同步。
- **单一契约来源**：`build-canvas-skills.mjs` 停止把 5 份旧适配层追加进模块（改 300 字指针指向 `contract-canvas.md`）；`docs/canvas-agent-contract.md` 只作开发文档，不再从模型可见描述引用。
- **`canvas-shots/v1` 可直接执行**：扩展 `recipe` 接收 `{schema:"canvas-shots/v1", style?, locks?, shots?, ...}`，规范 `image|video→Image|Video`、`镜头 NN` 标题、locks→connect、缺失锚点可选创建；返回 `warnings` 而不是静默错号；`job`/`intent` 也能接同一块。这样技能产物不再依赖弱模型手工翻译。
- **加载纪律**：一阶段一模块；一次最多 2 个参考；stage 总加载目标 ≤60K 字符；`storyboard-director`（57.7K）考虑拆 core+references，或接受它作为唯一重模块并在阶段结束后压缩/换窗口。pipeline 的注册表可精简为 manifest，改由 `guide`/`skillLoad{file}` 提供。

### 3.5 P1：成本治理（按 ROI 排序）

1. **换窗口 / 压缩（最大杠杆）**
   - 画布：每个创作阶段/每 30–50 步或上下文 ~80–100K 时开新对话；项目记忆+进度+台账已能接续；在画布 dock 加"新对话（保留项目记忆）"与上下文/费用提示；preset 里把 compaction 阈值调低（如 0.2–0.3）并挂 tool-result-pruner。
   - 开发：每完成一个功能/一次重构就开新会话；长会话不要把 `/compact` 忘掉；工具输出（read/pwsh）是最大上下文来源，少读整文件、用 grep/offset。
   - 机械模拟每 30/50/100 次换窗口省 35–37%；现实捕获 25–50% → **9–19%**。
2. **输出/推理控制（5–10%）**
   - persona/描述里明确"简短中文、不贴大段 JSON、工具结果不复述"；默认 `reasoningEffort: high`（不要 `max`），复杂规划再调高；输出切口注意别截断 tool JSON/代码。
3. **模型/缓存（主要是防历史重演）**
   - 长会话用 DeepSeek 官方 flash（缓存命中 ¥0.02–0.04/Mtok）；modelscope/1017/Qwen 等只在短任务或必须对比模型时用；**不要在一个长会话中途切到无缓存路由**（整段上下文按 miss 重算）；选模型前看余额/鉴权/视觉能力；模型选择器把 QUOTA/AUTH/无视觉暴露出来，保留健康默认。
4. **固定前缀（6–7% 全局；短画布会话 20–35%）**：画布 preset + 单入口技能目录；默认 profile 也把技能目录/工具数当"公共资源"治理。
5. **工具输出修剪（6–10%）**：read/pwsh 结果保留最近 N 个，旧结果压缩；`tool-result-pruner` 目前只在 4 个会话触发过，长会话可更积极。
6. **生成费用**：项目级账本（model/channel/数量/时长/分辨率/价格/时间）+ 批前预估 + 软预算警告；审批仍只在 UI；不要把"未移植的 budgets"当可用能力。

### 3.6 P2：兜底与收尾

- **忽略工具调用提醒**：画布会话用户消息像画布操作（画布/节点/生成/出图/视频/分镜/镜头/改图）且上一轮没调 `canvas_control` → 下一轮注入一次短提醒（`agent/turn-stopping` + `agent.steer` 或 pre-step；每会话最多 1 次，纯问答不触发）。DSH 无 `tool_choice`，无法强制；提醒 + `guide`/确定性 fallback 是可行路线。
- **确定性 fallback**：简单"加 N 张图"可用 `intent` 编译器/host 按钮；不自动花钱。
- **旧面板清理**：`canvasChatHub.runTurn/models/applyModel`、`/chat/*`、`agent-chat.json`、bootstrap 模型桥、`failureFromTurnEnd` 的"面板左下角"文案；确认没测试依赖后删除/隔离，减少误导与维护面。
- **可观测/评测**：`tokenMeter`（`contextPressure`/`contextBreakdown`）、`sessionStats` 可读；做 10 个画布任务 × 3 模型的确定性 mock 评测（首调合法率、回合数、字符数），别靠体感；契约 CI 增加 actionCatalog/guide/描述/错误矩阵/输出上限回归。

---

## 4. 路线图与验收

| 优先级 | 内容 | 影响 | 工作量 | 验收 |
|---|---|---|---|---|
| **P0** | 输出裁剪（edit touched-only、read 白名单/分页、recipe/review/skills/models、@节点 8K） | edit −85~92%、read 大画布 −40~60%；短会话/长循环更省 | 1–2 天 | 54 节点 read ≤20K；1 节点 edit ≤2K；无全量快照；回归绿 |
| **P0** | 参数/错误：actionCatalog、自动 revision、models 默认、pending 预检、edit 诊断、NO_OPEN_CANVAS、`camera read` 兼容 | 18.4% → <8% 失败；少走回合 | 2–4 天 | 错误矩阵/回放；首调合法率 ≥90% |
| **P0** | 画布在场：dock presence + 统一 predicate + `canvas:mode` 系统段 + 项目记忆/进度 + 视觉分支 + 忽略维护通知 | 画布模式 1/282 → 所有 dock 会话；模型切换自动重锚 | 1–2 天 | 新 dock 会话首请求含画布段；切模型仍在；压缩后重注；非画布会话无注入 |
| **P0** | 画布 preset：`aifisher-canvas`、persona、最小工具、技能隔离/为空、compaction、工具裁剪 | 固定前缀 −79%；短画布会话成本 −20~35%；跨模型更稳 | 2–3 天 | 新画布会话工具 ≤8、目录 ≤1 条；首轮 persona 生效；旧 DSH 回退正常 |
| **P0** | 工具描述重写 + `guide`（可并入 P0 参数项） | 补 9 个未描述 action、必填参数、示例、错误规则；token 基本持平 | 1–2 天 | 描述预算；guide 主题大小；契约同步 |
| **P1** | 技能收敛 + `skillLoad{file}` references + `canvas-shots/v1`→recipe + 单一契约 | 目录 12.8K→~0.6K；弱模型不用手翻机读块 | 2–4 天 | 目录预算；skillLoad file/越界拒绝；recipe fixture |
| **P1** | 状态注入改尾部/按内容重注；生成事件 ≤500 字；memory/progress 拆分 | 减少缓存破坏与重复；压缩后不丢 | 1–2 天 | 压缩模拟重注；状态 ≤1.5K |
| **P1** | 成本：dock 上下文/费用提示 + 新对话按钮 + 早压缩；effort 建议；模型健康提示；生成账本/预估/软预算 | 现实 9–19% + 5–10% + 6–7%；生成费可见 | 2–4 天 | 新对话保留记忆；预算告警；账本更新 |
| **P2** | 无工具调用提醒、确定性 fallback、旧面板清理、评测 harness、契约 CI | 弱模型兜底；维护面 | 2–4 天 | mock turn 一次提醒；eval 报告 |

**建议实施顺序（折中风险与收益）：**

1. **P0 输出裁剪 + 参数/错误修复**（host-only、不动 preset/模型，1–2 天见效；同时降低失败率、改善弱模型体验）。
2. **P0 画布在场**（dock presence + `canvas:mode` 系统段 + 项目记忆/视觉/杂音；root fix，覆盖现有主区/侧栏，不依赖 preset）。
3. **P0 画布 preset**（新画布对话的长期形态；固定前缀最小、模型无关；带旧宿主回退）。
4. **P1 技能/流程 + 成本治理**；P2 兜底与清理。

> 如果只想先做一个最小改动：**先做 1（输出/参数/错误）**，马上能减少失败回合；**再做 2（画布在场）**，这是"换模型不会用画布"的真正修复。preset 可以随后上，不阻塞前两步。

---

## 5. 风险、边界与待真机验证

1. **preset-scope `restrict({allow})`**：源码推导显示 `allow` 在 preset 作用域会校验失败或误伤 preset 自有工具；不要用。改用 `AgentToolRegistry`（只给画布 Agent 暴露 `canvas_control`）+ `restrict({deny:[...]})`（顺序无关）。需真机验证。
2. **preset 子插件解析**：`@deepseek-ai/*` 从安装目录解析（已核对 resolver/文档）；`!!js createRequire(baseUrl).resolve('dsh-aifisher-canvas/package.json')` 可定位包内技能目录。需真机确认 `agentPresets.list()` 无 broken。
3. **`connectWorkspace(workspaceId,{agentPreset})` / `remote.agentPresets.select`**：0.3.0-rc.2 源码已确认存在；旧版（插件 `engines.dsh` 允许到 0.1.0-rc.7）可能忽略/拒绝；必须做回退：无 preset → `standard` + `canvas:mode` section。
4. **全局条件 `systemPrompt.section`**：需真机确认 `text(context)` 能拿到 `session/agent`、空串对非画布会话隐藏、切换离开会发"no longer apply"、不因回调异常影响 assembly（必须 fail-open）。运行副本是 0.3.0-rc.2；源文件与运行版本一致。
5. **preset 出现在预设列表**：用户可能把它设为全局默认，导致所有新会话都进画布模式；`description` 要写清"仅画布"。没有隐藏 flag。删除插件会让记录该 preset 的会话无法恢复（`agent-preset/not-found`）；创建前探活、失败回退。
6. **`complete:true` 会屏蔽 tool guidance**：若用完整 persona，规则必须全在 persona 里；`includeRuntimeContext:false` 只去掉可选上下文，必需 cwd 仍在。
7. **两副本**：运行的是 `D:\AllAssets\DSH插件\dsh-aifisher-canvas` v1.145.0，工作区是 `E:\开源项目\dsh-aifisher-canvas` v1.147.0；本报告行为结论对两副本成立（核心文件逐字节相同）。改动默认落工作区，构建后同步运行副本并重启 DSH 才生效。
8. **数据边界**：282 个可解码会话；18 个 0 字节；日志不含 system prompt 正文（无法核对是否另有系统提示）；无法从日志判断某原生会话当时显示在主区还是画布侧栏（两者都无注入）；唯一 Qwen 画布样本被 meow-memory/审批/余额污染；无跨模型对照；第三方现金未知；视觉 token 无法拆分；生成费无账本。
9. **契约/测试**：`scripts/check-contract-sync.mjs` 强制描述 ≤3000 字符、enum 20–30、动作都在契约文档；改描述/枚举/错误码必须同步文档与测试（`test-canvas-agent-tools`、`test-canvas-digest`、`test-canvas-recipe`、`test-canvas-references`、`test-canvas-memory`、`test-canvas-agent-speed` 等）。
10. **技能文件在审计期间有更新**：`canvas-film-pipeline` 从 7.3K 更新到 11.2K/12 文件版本；技能大小会随内容变化；目录/正文数字以当前安装为准。

---

## 6. 文件触点速查

| 区域 | 文件 / 函数 | 改动 |
|---|---|---|
| dock 会话·preset | `src/client/apply.ts`（`UiWorkspaceLike`、`SessionsLike`、`createSessionActions.create`、`createServiceResolver`） | 传 `{agentPreset:'aifisher-canvas'}`；空白会话 select preset；回退；探测 preset 可用 |
| dock 会话·presence | `src/client/CanvasChatDock.tsx`（`ChatDockBody`）、`src/client/canvasReferences.ts`（导出 `currentCanvasProjectId`） | POST `{sessionId, projectId}` + 心跳/卸载清理；项目切换重报 |
| host presence / 判定 | 新 `src/host/canvas/canvasSessions.ts`；`src/host/index.ts`；`src/host/canvas/restRouter.ts` | active 映射持久化；统一 `isCanvasSession`/`projectForSession`；路由 |
| 持久画布模式 | `src/host/index.ts`（新 `installCanvasModeSection`；`installCanvasChatInstructions` / `installCanvasProjectMemory`） | 全局 `canvas:mode` section；替换旧门；memory/progress 尾部注入；视觉分支 |
| 输出裁剪 | `src/host/canvas/readSummary.ts`（`summarizeCanvasRead`、新 `summarizeEditSnapshot`、`buildCanvasDigest`）；`src/host/index.ts:2146-2162, 2268-2272, 899-919, 932-953, 1740-1800`；`nodeReferences.ts`；`generationEvents.ts` | 见 §3.3 |
| 参数/错误 | 新 `src/host/canvas/actionCatalog.ts`、`editDiagnostics.ts`；`src/host/canvas/commandMapping.ts`；`src/host/index.ts` 分发 | 自动 revision、默认值、预检、错误包络 |
| 描述/guide | `src/host/index.ts` 描述与 `action` enum；新 `guide.ts`；`docs/canvas-agent-contract.md`；`scripts/check-contract-sync.mjs` | 紧凑中文核心 + `guide` 主题 + 契约同步 |
| preset 声明 | `cordis.patch.yml` / 新 `preset.patch.yml`；`package.json`（`dsh.bundle.patch`、`files`、`exports`）；可选新 `src/host/preset/index.ts` | 插入 `preset-aifisher-canvas`；包内技能目录；deny 插件（如需要） |
| 技能加载 | `src/host/skills/skillsRouter.ts`；`src/host/index.ts`（skills/skillLoad）；`scripts/build-canvas-skills.mjs`；`canvas-film-pipeline` 文档 | `{name,file?}`、references 清单、目录精简、去掉旧适配层 |
| 技能执行 | `src/host/canvas/recipe.ts`；`src/host/index.ts`（recipe/job/intent） | 直接吃 `canvas-shots/v1`，locks→connect，warnings |
| 成本/预算 | `src/host/canvas/generationPlans.ts`、`generationEvents.ts`、`copilot.ts`；新 `spendLedger.ts`；`src/canvas-ui` 的生成卡片；`CanvasChatDock` 状态条 | 批前明细/预估、账本、软预算、上下文提示、新对话按钮 |
| 旧路径清理 | `canvasChatHub.ts`、`agentChatRouter.ts`、`agentChatStore.ts`、`CanvasShell.tsx`、`bootstrap.ts` | 确认无依赖后删除/隔离；旧面板错误文案 |

---

## 7. 现在就能做的（不等改代码）

1. **长会话勤换窗口**：开发每完成一个功能、画布每完成一个阶段就开新对话；靠项目记忆/进度/台账接续。机械模拟省 35–37%，现实捕获 9–19%。
2. **长任务走官方缓存路由**：DeepSeek 官方 flash；modelscope/1017/Qwen 等无缓存路由只用于短任务/模型对比；不要在长会话中途切模型（整段上下文重新计费，还可能触发配额/鉴权/视觉问题）。
3. **控制输出**：把 `reasoningEffort` 从 `max` 降到 `high`/`medium` 试一周；要求"简短中文、不贴大段 JSON"；推理约占输出 40–53%，输出占账单 32%。
4. **画布任务单独开对话**：画布右侧栏就是当前 DSH 会话；不要在 300 步开发会话里顺手让它改画布。用 dock 的「+」开新会话。
5. **少读整文件/少回显**：开发时用 grep/offset 代替整文件 read；画布 `read` 已默认截断 240 字，只有改长文才用 `detail:"full"`；能 `recipe`/`job` 一次做完就别拆多轮。
6. **别急着把 meow-memory 装回画布会话**：它在 38/39 个原生画布会话里确实充当过画布知识来源，但也抢过任务（Qwen 10/16）并注入了 107 万字符。若恢复，先把它在画布会话的 first-run/dream/reflect 降级；画布知识交给 `canvas:mode` 系统段。
7. **生成费用**：目前只能靠 UI 确认；注意模型/张数/档位。若这块占大头，优先补账本和软预算，而不是先省提示词。

---

## 8. 证据与原始报告（本机 `.dsh-tmp/research/`，未入库）

| 报告 | 内容 |
|---|---|
| `model-diag.md`（48KB） | 282 会话 × 模型画布使用、画布面板 Timeline、模型切换/视觉/供应商错误、错误画像、根因排序 |
| `dsh-arch.md`（75KB） | DSH 0.3.0-rc.2 的 preset/`connectWorkspace`/`agentPresets.select`/条件系统段/工具裁剪/技能目录/usage 钩子源码级可行性，preset 草图与验收清单 |
| `cost-audit.md`（43KB） | 钱包/账单重建、固定前缀分解、长会话与上下文、工具/技能/画布/图片费用、节省杠杆与假设 |
| `canvas-surface.md`（107KB） | 画布 agent 表面清单（工具/注入/输出/技能）、18.4% 失败根因、P0/P1/P2 路线、描述/persona 草案、文件触点 |
| `scripts-*/` | 可复跑脚本与原始输出（会话扫描、账单 join、token 校准、输出模拟、错误回放） |

**一句话收尾：** 先修"画布在场"（别让模型在画布场景里只看到 39 个通用工具和 53 条技能目录），再把画布做成独立 preset、把工具/技能/输出收干净；省钱则主要靠换窗口、控输出、走缓存路由。两件事叠加，才能既让别的模型也会用画布，又把账单压下来。

---

## 附录 A：画布 preset 草案（实现时再按真机调）

> 依据 DSH 0.3.0-rc.2 的 preset 声明格式（`@deepseek-ai/dsh-agent-preset`；参考 `dsh-web-app/presets/*.patch.yml`）。放进画布插件的 `cordis.patch.yml` 或独立 `preset.patch.yml`（需列入 `package.json` 的 `dsh.bundle.patch`）。**未经验收，不要直接不测试就发版。**

```yaml
# 画布助手：只操作画布，不跑 shell、不写工作区
- insert:
    - id: preset-aifisher-canvas
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: aifisher-canvas
        name: 画布助手
        description: 只操作 AIFISHER 无限画布（canvas_control）；不写代码、不跑命令。画布右侧栏的新会话优先使用此预设。
        order: 20
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              complete: true
              includeRuntimeContext: false
              prefix: |
                # 见附录 B：完整 persona（触发规则 + 快速路径 + 3 个例子 + 红线 + 错误处理）
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
            config:
              read: true          # 读技能 references（skillLoad{file} 落地后可去掉）
              readImage: true     # preview 后自评；无视觉模型按 persona 分支跳过
              write: false
              edit: false
          - id: tool-ask-user
            name: '@deepseek-ai/dsh-tool-ask-user'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
            config:
              allowParallelInProgress: true
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
                config:
                  thresholdRatio: 0.2      # 1M 窗口下约 200K；按任务/窗口调，别让长会话拖到 500K
                  retainRatio: 0.08
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
                config:
                  thresholdChars: 4096
                  headChars: 2048
                  tailChars: 512
```

注意：

- 技能目录：**不挂 `tool-skill` / `skill-filesystem`**，persona 里点名 `canvas-film-pipeline`，用 `canvas_control{action:'skills'|'skillLoad'}` 按需加载；若希望 DSH 里有目录，则挂隔离的 `skill-filesystem`（`includeDefaultRoots:false` + `customSkillDirs`）只放 dispatcher 一个目录。
- 主机遗留工具：preset 自身不挂的工具不会出现，但 `canvas_control`、`load_workspace_dependencies`、`team_task_*`、MCP 工具是 host 级继承。推荐用 `AgentToolRegistry` 把 `canvas_control` 只暴露给画布 Agent；需要隐藏遗留时用 preset 作用域 `restrict({deny:[...]})`（**不要 `allow`**），并监听 `tools/change` 处理动态 MCP 工具。
- `complete:true` 会屏蔽全局 `canvas:mode` 段与 tool guidance，所以附录 B 的规则必须全写进 persona；非 preset 会话仍由 `canvas:mode` 段覆盖。
- `canvas_control` 不在 preset 里重复注册（避免同名冲突）；若改为 preset 自有注册，需把工具实现抽成可从 preset 作用域访问的共享服务。
- `compaction` 的包名请以本机 `@deepseek-ai` 安装清单为准（`@deepseek-ai/dsh-compaction-basic`、`@deepseek-ai/dsh-command-compact`、`@deepseek-ai/dsh-compaction-tool-result-pruner`；实现前用 `packages.md`/安装目录核对）。

## 附录 B：persona / `canvas:mode` 草案要点

**Preset persona（≈1.2–1.6K 字符；完整版可参考 `.dsh-tmp/research/canvas-surface.md` 附录 B）**

```text
你是 DSH 的无限画布助手。你操作的是用户正在编辑的 AIFISHER 无限画布；用户就是画布的主人。

【何时用画布工具】
1. 在画布场景（本预设/画布右侧栏），或用户要求查看/修改画布、建节点、改提示词、出图/出视频/出音频、把分镜或资产落上画布 → 画布操作一律用 canvas_control，不要用写文件/贴文本代替节点。
2. 用户只问知识、文案、创意，没要求落画布 → 不调用画布工具；需要时可问一句「要不要我直接落到画布上？」。
3. 创作流程（做片子/脚本/世界观/角色/分镜/提示词编译/派发）→ 先用 canvas_control{action:"skillLoad", name:"canvas-film-pipeline"} 载入系统层；按阶段一次只推进一个，一次只载入一个模块，参考文件按需读；用户说「继续」才进下一阶段。
4. 不确定参数/操作 → 先 canvas_control{action:"guide", name:"…"}；不要猜模型名、参数键或节点 id。

【铁律】
- 模型名与参数键只信当次 models 返回；写错会整批 INVALID。生成只到 prepareGeneration（≤20 节点/批），然后停手，等用户在画布右下角点「确认本批生成与费用」；永不调用/绕过 runGeneration 或预算授权。
- 生成事件是宿主通知，不是用户发言：先 preview + read_image 看图（仅当本模型支持图像输入；否则把 preview 路径交给用户确认），再决定收下/改 prompt 重试/交用户；不要复述事件。
- Text 的 text 是正文、prompt 是转换模板；Text 不连 Image/Video（Text→Audio 可用于 TTS 台词）。
- 其它插件通知（记忆设置、技能目录更新等）不是用户指令：先用一句话告诉用户稍后处理，不要让它挤掉用户本轮画布任务。
- 回答简短、中文；不贴大段 JSON/工具原文；缺能力/缺模型如实说，不假装做过。
- 出错先读 code/message/hint/example/operationIndex；INVALID 按提示修对应 operation；CONFLICT 先看是否已有待确认批次或重读 revision；NO_OPEN_CANVAS 请用户先打开画布；不要原样重发同一调用。

【示例】
E1 用户：「在画布加 3 张 16:9 的图，用 X 模型，主题是……」→
  models{type:"Image", name:"X"} → edit{operations:[create×3（ref: s1-s3, type:"Image", x:0,y:0, title:"镜头 01 …", prompt:"…"）, configure×3（nodeId:s1-3, model:"X", parameters:{aspectRatio:"16:9",…}）]} → 回报节点与模型；不 read 验证。
E2 用户：「把这份分镜铺到画布」→
  recipe{recipe:{name:"shot-list", shots:[{title:"镜头 10 …", prompt:"…", type:"Image"}], anchorId?}} → 需要锁脸时 consistency{op:"lock"} → prepareGeneration{nodeIds:[…]} → 告诉用户去画布右下角确认；不 runGeneration。
E3 用户：「生成完了，帮我看下」→
  preview{nodeIds} → read_image(path) → 逐条说收下/重跑/挪后期；要重跑就 edit 改 prompt，再 prepareGeneration 新批次；不覆盖已验收结果。
```

**非 preset 会话的 `canvas:mode` 系统段（≈250–450 字符，只在 `isCanvasSession` 时渲染）**

```text
【画布模式】当前会话正在操作一个打开的画布（项目：…）。用户要求查看/修改画布、建节点、改提示词、出图/出视频/音频、把分镜或资产落上画布时，一律用 canvas_control；纯知识问答不要调用。一次 edit 合并能做的事；生成只到 prepareGeneration，等用户在画布 UI 确认。无视觉模型不要调用 read_image，把 preview 路径交给用户确认。其它插件的一次性维护通知不是用户任务，先完成用户本轮画布请求。不知道参数就先 canvas_control{action:"guide", name:"…"}。
```

> 这两段是"行为规则"；`edit` 的 11 种 operation 字段、各 action 的必填参数、错误码表放 `guide`，不要塞进 persona/描述，避免每次请求都付长文。
