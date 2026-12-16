# canvas_control · Agent 契约与边界

> 这份文档写给**要操作这块画布的 AI Agent**，以及**要改这个插件的贡献者**。
>
> 起因是实测：一个 Agent 第一次用 `canvas_control`，为了搞清楚 `operations` 怎么写，读了 6 个源文件、串了 20+ 次工具往返，**耗时 1 分钟**；而同样的操作在知道契约之后只要 **3 次调用**。差距不在模型，在可发现性。所以把契约从 `.d.ts` 里搬到画面上。

---

## 1. 最短路径

```
edit  →  （看返回里的 snapshot）
```

1. `edit` 直接带 `operations:[]`；`revision` **可以省略** —— host 会自己先读一次补上（v1.52）。
2. 成功时返回 `{ok, revision, operationId, created, snapshot}`：`snapshot` **只含本次改动过的节点/分组**（P0 起不再是全量节点列表），所以**不需要再 read 验证**。
3. `read` 默认只回前 30 个节点、字段精简（prompt/textContent 截到约 240 字，不含 `lastFrame`/`compositorGraph`/`textRichContent`/`parameters`），超页用 `offset/limit` 翻页；需要节点全文/参数时才 `read detail:"full"`。
4. **先看全貌再动手**：`read view:"digest"` 返回项目摘要 —— 节点/分组/连线统计、按状态计数、`hints`（如「2 个生成节点还没有提示词」「有 1 个节点是孤立节点」），**不含正文**；规划多步任务时先来这一下，再按需 `read view:"nodes" detail:"full"` 取细节。
5. **别用 read 找节点**（v1.69）：已知 id 想看上下游用 `action:"query"`（`path:"upstream"/"downstream"/"connected"`），按标题/提示词找节点用 `query` 带 `keyword`；镜头语言（焦段/光圈/机身）用 `action:"camera"` 一次写进提示词；接手别人的项目先 `action:"progress"` 看做到第几步、哪版方案用户已经确认。

以前是 `read → edit → read` 三次；v1.52 把「读+改」合并成一次调用，并省掉了验证用的那次 read。
如果发现自己正在 grep 源码找字段名，说明契约没覆盖到你的场景 —— 请给 `src/host/index.ts` 的工具描述提 PR。

---

## 2. edit 的 operation 契约

每条 operation 是一个判别联合，`kind` 决定字段。

| kind | 字段 | 说明 |
|---|---|---|
| `create` | `ref` `type` `x` `y` `title?` `prompt?` `text?` | `type` ∈ `Image` / `Video` / `Audio` / `Text`；`ref` 是本次 edit 内的临时名，用于 `created[]` 回传。**Text 节点**：`text` 是正文（节点上显示的那段字），`prompt` 是转换模板；只给 `prompt` 时会被当成正文写入（不会落进提示词框） |
| `update` | `nodeId` `patch{title?,prompt?,x?,y?,text?}` | 只改这几项；改模型/参数用 `configure`。Text 节点只给 `prompt` 同样按正文处理 |
| `configure` | `nodeId` `model` `parameters{}` | 见第 3 节，**最容易踩坑** |
| `delete` | `nodeId` | |
| `connect` | `sourceId` `targetId` `sourcePort?` | |
| `disconnect` | `sourceId` `targetId` `targetPort?` | |
| `group` | `ref` `nodeIds` `label` | |
| `ungroup` | `groupId` | |
| `renameGroup` | `groupId` `label` | |
| `arrange` | `nodeIds` `columns` | 网格排列 |
| `duplicate` | `nodes[{nodeId,ref}]` `x` `y` | |

**节点落位（v1.53）**：`create` 的坐标会被 host 兜底 —— 没给 `x/y`、或给的坐标会与已有节点重叠时，host 会把节点放到已有内容右侧的空位（约 40px 间隙）；显式坐标落在空地则原样保留。所以 agent 不用为了「别盖住别的节点」自己算坐标，直接把 `x/y` 交给 host 判断即可。

**视频超分节点（v1.100）**：它**不是新的 `type`**（生成链路/审批/历史全按 `Video` 分流）。
agent 要建它：`create type:"Video"` → `configure` 成 `models{type:"Video"}` 里名字含「视频超分」的那条
（端点模型 `Topaz-Upscale-LowPirce`）→ `connect` 一段视频进来。该模型**不需要提示词**，
`parameters` 里给 `resolution`（`720p` / `1080p` / `2K` / `4K`）与
`quality`（`Ultra` / `Max` / `High` / `Medium` / `Low`，默认 `Max`）。`prepareGeneration` 照常准备，
费用确认仍然只在画布 UI。用户手动入口是右键「添加节点 → 视频超分」或 Shift+A 搜「超分」。

`edit` 返回 `{ok, revision, operationId, created:[{ref,id}], snapshot:{nodes:[本次改动节点], groups?:…, removed?:…}}`。`operationId` 可以喂给 `action:"undo"`（`revision` 可省略，host 自动补），但画布有后续修改后会失效（`CONFLICT`）。

### recipe：一次展开分镜（v1.55）

```jsonc
{ "action": "recipe",
  "recipe": { "name": "shot-list",
              "anchorId": "剧本节点id",
              "columns": 3,
              "shots": [
                { "title": "镜头1 · 大全景", "prompt": "…" },
                { "title": "镜头2 · 中景", "prompt": "…", "type": "Video" }
              ] } }
```

- host 一次展开成节点 + 可选 configure（`shots[].model` 与 `parameters` 同时给才 configure），画布侧只收到一条普通 edit；
- 排布优先放在 anchor 正下方，放不下自动让到已有内容右侧/下方，不与已有节点重叠；
- **不自动连线**：画布的 Text→Image 连线会把整段剧本拼进每条提示词，需要连线时再显式 `connect`；
- 返回 `created`、`recipe.placed`（每个镜头的坐标）；**P0 起不再附全量 snapshot**，`shots` 上限 24。

**P1：`canvas-shots/v1` 直接可执行（不再先搬到 shot-list）**。`recipe` 也接受技能机读块：
```jsonc
{ "action":"recipe", "recipe": {
    "schema":"canvas-shots/v1", "style":"…",
    "locks":[{"label":"锚点·角色01 林溯","kind":"character","prompt":"…"}],
    "shots":[{"no":1,"title":"镜头 01 河堤","type":"image","prompt":"…","locks":["锚点·角色01 林溯"]}],
    "columns":3, "anchorId":"…" } }
```
- `type` 的 `image`/`video` 规范成 `Image`/`Video`；标题按 `no` 规范化成 `镜头 NN 短语`，重复/缺号/超长都写进 `recipe.warnings`（不静默错号）。
- `locks[]` 先按标题匹配画布已有节点；缺失的默认创建成 Image 节点（`createLocks:false` 可关），`shots[].locks` 自动生成锚点→镜头连线；
  引用不存在的锁只写 warning、不接错线。`style` 原样回在 `recipe.style`，不会偷偷改写每条 prompt。
- assets 类技能可以只给 `locks`、`shots:[]`。`job` 的 `shots`/`locks`/`style`、`intent` 的 `canvas-shots/v1` 块走同一个展开器。

### preview：看生成结果（v1.56）

```jsonc
{ "action": "preview", "nodeIds": ["节点id"] }   // nodeIds 可省略 = 全部节点
```

返回每个有结果的节点：`media[{ url, kind:"file"|"remote"|"data"|"missing", path?, type? }]`。`kind:"file"` 的 `path` 是本机绝对路径，图片直接 `read_image` 打开自评；视频/音频需要画面时用 `action:"command"` 的 `media` 逃生舱截帧（见下面「command 逃生舱」）。**preview 不改画布**。画布把项目加载进内存时会规范化节点（`resultUrl` 可能被剥离），host 已回退到项目持久化文档补齐，所以刚生成完和重开项目后都能拿到结果。

### 生成事件推送：批次跑完会主动找你（v1.57）

你 `prepareGeneration` 之后，用户点确认、画布开始跑；**这批全部到终点时，host 会往这个会话推一条消息**：

```
【画布生成事件｜宿主自动推送，不是用户发言，也不是一条新任务】
你之前准备的那批生成已结束（共 3 个节点）：
- 节点 n1「镜头1」：图片 · 成功，2 个结果 · 12.4s
- 节点 n2「镜头2」：视频 · 失败 · COMFY_NODE_MISSING · …
- 节点 n3「镜头3」：图片 · 已取消 · GENERATION_CANCELLED
下一步（按需，不用复述…）：成功的 preview 自评；失败的修原因后重新 prepareGeneration，仍要用户确认。
```

几条口径：

1. **成组**：一批里全部节点到终点才推一次；某个节点卡住时，第一条终点事件后最多等 90s 就带着「还有 N 个没结束」推出来。别指望一节点一条。
2. **只推 Agent 准备的批次**：`prepareGeneration` 会把批次落进 `/agent/plans`，host 从中拿到 `sessionId` + `nodeIds`。用户在画布上自己点生成的那些**不会**推（任务队列面板是它们的实时视图）。
3. **收到后怎么做**：成功的 `preview` → `read_image` 看图自评；失败的按错误码修（缺节点/模型未开通/提示词与参数），再 `prepareGeneration`。**仍然不许提交或绕过确认**——「确认本批生成与费用」永远归用户。
4. **别复述**那条事件，也别把它当成用户的新指令；没有后续动作就简短说一句现状。
5. 排查：`GET /api/aifisher/canvas/events?recent=20` 是只读回看；`/api/aifisher/canvas/status` 里的 `events`（`openBatches`/`bindings`）与 `plans` 是计数。
6. `/agent/plans` 是内存实现（v1.57）：DSH 重启后旧的 pending 批次会消失，画布上那张确认卡片也随之不再出现——节点状态以画布为准，重新准备即可。

### 项目记忆：跨会话记住风格/角色/参数（v1.59）

```jsonc
{ "action": "memory", "memory": { "op": "list" } }
{ "action": "memory", "memory": { "op": "set", "kind": "style", "text": "黄昏海边，冷色调，低饱和", "key": "look", "importance": 3 } }
{ "action": "memory", "memory": { "op": "remove", "id": "记忆id" } }
{ "action": "memory", "memory": { "op": "anchor-add", "role": "character" }, "nodeIds": ["定妆节点id"] }
{ "action": "memory", "memory": { "op": "anchor-set", "anchors": [{ "nodeId": "…", "title": "角色A", "role": "character" }] } }
{ "action": "memory", "memory": { "op": "anchor-remove" }, "nodeIds": ["定妆节点id"] }
```

- 存储：`<数据目录>/canvas-memory.json`（文本条目 + 参考锚点，最多 40 条/项目）；
- `kind`：`style` / `character` / `model` / `param` / `rule` / `note`；同 `kind`+`key` 是**原地更新**（不会越记越多）；
- 注入：画布对话的**每个回合**会带一段【画布项目记忆】（内容没变就不重复注入），所以新会话不必重新交代画风；
- 主区域会话不硬塞，靠 `read view:"digest"` 里的 `digest.memory` 看到条数。

### 视觉一致性：把参考锚点接到镜头上（v1.59）

```jsonc
{ "action": "consistency", "consistency": { "op": "status" } }
{ "action": "consistency", "consistency": { "op": "lock", "nodeIds": ["镜头1", "镜头2"] } }  // nodeIds 可省略 = 全部镜头
{ "action": "consistency", "consistency": { "op": "unlock" } }
```

- 画布不发明新协议：**上游节点结果就是参考图**，所以「锁脸/锁服装/锁画风」= 把定妆节点 `connect` 成镜头节点的上游；
- `lock` 只连缺失的（已连的跳过），锚点自己不算镜头，幽灵锚点会如实回报；
- 覆盖率口径：**每个镜头都引用全部锚点**才算 covered（两个锚点时只接一个不算）；
- `status` 返回 `coverage{shots,covered,uncovered[],summary}`，适合判断「还剩几个镜头没锁」。

### 主动副驾：现在最该做什么（v1.59）

```jsonc
{ "action": "copilot" }
→ { "summary": "2 条建议，其中 1 条要马上处理。",
    "suggestions": [{ "id": "failed-nodes", "level": "high", "title": "2 个节点生成失败", "detail": "…", "ask": "…" }],
    "consistency": { … }, "memory": { "entries": 3, "anchors": ["角色A"] } }
```

建议来源与优先级：失败节点 > 缺提示词 > 一致性缺口 > 记忆空白 > 孤立节点 > 进行中的长任务，最多 5 条。画布左下角有胶囊，点开可看；用户可以在面板里「不再提示」关掉。

HTTP 面（界面同源调用）：`GET /api/aifisher/canvas/copilot?projectId=` 默认读**磁盘文档**；
加 `&live=1` 才去问活画布（刚建、还没保存的节点也在）。后台 30s 轮询必须用默认，
否则画布关掉/正在重载时那一问会等满超时，把页面卡住。

### 长任务：一次提交「做完整短片」（v1.59）

```jsonc
{ "action": "job", "job": {
    "op": "create",
    "name": "雨夜短片",
    "shots": [{ "title": "镜头 1", "prompt": "…", "model": "画布里的显示名", "parameters": { … } }],
    "columns": 3,
    "lockAnchors": true,
    "prepare": true,
    "retry": { "enabled": true, "maxAttempts": 2 }
} }
{ "action": "job", "job": { "op": "status", "id": "任务id" } }
{ "action": "job", "job": { "op": "list" } }
{ "action": "job", "job": { "op": "cancel", "id": "任务id" } }
```

固定流水线：`read → shots（复用 recipe）→ lock（接锚点）→ prepare（准备批次）→ await（等确认 + 等结果）→ retry（失败自动再准备）→ report`。

- **立即返回**任务快照，不等生成；用 `op:"status"` 看每一步的 state/detail；
- v1.63 起 `op:"create"` 也可以只给 `brief`（可带 `shotsCount`/`type`/`aspectRatio`/`duration`/`model`/`style`）：host 先用意图编译器编出 shots 再进流水线，显式 `shots` 仍然优先 —— 「一句话做完整短片」于是变成一次调用；
- 审批红线不变：只调用 `prepareGeneration`（`awaiting-approval`），重试也只是**再准备一批**，仍要用户点确认；
- `state` 语义：`running`（在建节点/准备）→ `awaiting-approval`（等用户点确认）→ `waiting`（批次 running）→ `completed` / `failed` / `cancelled`；
- 收口/自动重试会给会话推一条【画布长任务】通知（推不出去就在下一回合补）；
- `GET /api/aifisher/canvas/jobs?projectId=` 与 `POST /jobs/:id/cancel` 是给界面/排查用的同源 HTTP 面。

### 意图编译器：一句话 → 一排镜头（v1.63）

```jsonc
{ "action": "intent", "intent": { "op": "compile", "brief": "雨夜追车。挡风玻璃上水痕。远处警灯逼近。", "shots": 3 } }
{ "action": "intent", "intent": { "op": "apply",   "brief": "雨夜追车，6 个镜头，16:9，视频 5 秒", "columns": 3 } }
```

`compile` 只返回计划（不改画布），`apply` 一次展开成节点（内部走 recipe，审批仍在画布 UI）。编译规则：

- **镜头数**：显式 `shots` > brief 里的「6 个镜头 / 六镜」 > 句子数；句子不够时先把长句按逗号细分（不复制文本），仍不够就**少出镜头**并写进 `notes`/`missing`——不会编造画面内容。
- **类型/画幅/时长**：`type` 显式 > brief 关键词（视频/短片/seedance → Video）；`aspectRatio` 认 `16:9` 这种写法；`duration` 认 `5s/5 秒`。
- **风格与锁定串**：`style` 显式 > 项目记忆里 `kind:"style"` 的条目；资产库与记忆里的角色（`kind:"character"`）逐字织进**每一镜**。`includeLocks:false` 可关。
- **固定串**：每镜末尾必带质感锚点与画面内限制（`qualityAnchor`/`limitClause` 可覆盖），项目记忆里的 `rule` 条目作为约束追加。
- **参数**：只有给了 `model` 才挂 `parameters`（画布要求 `model+parameters` 同时给，见第 3 节）；没给 model 时画幅/时长只写进 `notes`。

### 质量评估：只判能判的（v1.63）

```jsonc
{ "action": "review", "review": { "op": "scan" } }
{ "action": "review", "review": { "op": "fix", "apply": true } }
```

- **scan**：提示词（缺失/过短/过长/缺光源/缺质感锚点/缺限制）、锚点覆盖（直接复用 `coverageReport().uncovered`）、结果文件（存在/0 字节/过小/格式/像素尺寸，只读文件头）、失败归因；输出 `summary.retry[]` = 该重新准备的节点。
- **不评价构图好坏**：报告带一段固定 rubric，视觉判断仍由 agent `preview` → `read_image` 完成；报告本身不改画布。
- **fix**：把缺失的固定串**追加**到提示词末尾（原文保留），`apply:true` 才写回画布（update 只接受 title/prompt/text/x/y）。

### 资产库：一次定版、多镜引用（v1.63）

```jsonc
{ "action": "assetlibrary", "assetlibrary": { "op": "add", "kind": "character", "name": "林溯", "prompt": "林溯：35 岁男性，短寸头，左眉有一道疤…" } }
{ "action": "assetlibrary", "assetlibrary": { "op": "link", "id": "资产id", "nodeId": "定妆节点id" } }
{ "action": "assetlibrary", "assetlibrary": { "op": "use", "id": "资产id" } }        // 登记为锚点 + 锁到镜头
{ "action": "assetlibrary", "assetlibrary": { "op": "import", "locks": [ … ] } }
```

- 存储：`<数据目录>/canvas-assets.json`（每项目最多 60 条）；`kind` 取 `character`/`scene`/`prop`/`style`，同名同类型**原地更新**；
- 分工：项目记忆是「一两句偏好」，资产库是「可复用资产卡片 + 锁定串 + 定妆节点」；
- `use` 只对**挂了节点**的资产有效（`NEED_NODE` 会提示先 `link`）；它复用一致性机制：定妆节点 → 上游连线，覆盖率按「每个镜头引用全部锚点」算；
- HTTP 面：`GET/POST /api/aifisher/canvas/asset-library`、`POST /asset-library/link|import`、`DELETE /asset-library/:id`。

### 多 agent：任务是协议，不是口头约定（v1.63）

```jsonc
{ "action": "crew", "crew": { "op": "plan", "brief": "雨夜追车短片，6 个镜头", "shots": 6 } }
{ "action": "crew", "crew": { "op": "receive", "role": "storyboard", "deliverable": { "shots": [ … ] }, "apply": true } }
```

- **plan**：按任务复杂度派角色（导演/分镜/设定/审片），每个 `assignment` 带 `task`、`deliverable`（JSON 契约）、`boundary`（不许调用 canvas_control/prepareGeneration、不许改画布）和**压过的上下文**（brief 摘要 + 风格 + 资产名 + 摘要统计，≤1600 字符，不含节点正文）；
- **receive**：逐条校验交付（空 prompt 等逐条 `rejected` 并给原因），合格 `shots` 归一后 `apply:true` 走 recipe 展开；`locks` 默认批量登记进资产库（`importLocks:false` 可关）；
- host **不替你起子代理**：把 assignments 交给 DSH 的 subagent 机制即可，审批权永远不随任务包下发。

### 摄影参数：焦段 / 光圈写进提示词（v1.69）

```jsonc
{ "action": "camera", "camera": { "op": "list" } }
{ "action": "camera", "camera": { "op": "set", "body": "arri-alexa-mini-lf", "lens": "cooke-s7i", "focalLength": 85, "aperture": 1.8 } }
{ "action": "camera", "camera": { "op": "apply" } }                       // 全部有提示词的 Image/Video
{ "action": "camera", "camera": { "op": "apply" }, "nodeIds": ["镜头3"] } // 只改指定节点
{ "action": "camera", "camera": { "op": "strip" } }                       // 把片段剥掉
{ "action": "camera", "camera": { "op": "reset" } }                       // 回到默认参数
```

- **存哪**：`<数据目录>/canvas-camera.json`，按项目一套（机身 / 镜头 / 焦段 / 光圈 / enabled），刷新和换会话都不丢；没设过的项目回默认（ARRI Mini LF · 大师定焦 · 50mm · f/2.8）。
- **写进哪**：只写节点 `prompt` 的末尾，**不碰 model / parameters**（所以不会撞第 3 节的 declare 约束）；写的是英文光学描述（机身色彩科学 + 镜头虚化性格 + 焦段透视 + 光圈景深 + 一句「不要把相机画进画面」的护栏），末尾带 `[camera: ARRI Mini LF / 85mm / f/1.8]` 摘要行。
- **幂等**：重复 `apply` 只会**替换**已有那一整段（按句首 `camera direction only —` 定位），提示词不会越跑越长；`strip` 只剥这一段，其余文字一字不动。用户在我们写入之后又往后接了自己的话时，宁可不动也不误删。
- **校验**：`body` / `lens` 用 `list` 返回的 id（也认中英文名），`focalLength` ∈ `14/18/24/35/40/50/65/85/100/135/200`，`aperture` ∈ `1.2/1.4/1.8/2/2.8/4/5.6/8/11/16`。给不在档位里的值直接 `INVALID`，**不会静默取默认值**（静默兜底会让你以为 85mm 生效了，其实拍的是 50mm）。
- **费用边界不变**：`apply` 只改提示词，提交生成仍要 `prepareGeneration` + 用户在画布上按确认。

### 定向查询：只取那一小块（v1.69）

```jsonc
{ "action": "query", "query": { "nodeId": "镜头3", "path": "upstream", "depth": 2 } }   // 上游邻域
{ "action": "query", "query": { "nodeId": "剧本节点", "path": "downstream" } }            // 下游邻域
{ "action": "query", "query": { "keyword": "雨棚", "type": "Image", "page": 1, "pageSize": 20 } }
```

- 画布节点多的时候**优先用它**：一次 `read` 拿全量（毫秒级、不经过模型），再由 host 只回命中的几条 + 两端都在结果里的连线；不用为了找一个 id 把整张画布的正文塞进上下文。
- `path`：`self`（默认）/ `upstream` / `downstream` / `connected`；`depth` 1–3（默认 1）。返回里每条带 `role`（root/upstream/downstream/related）与 `depth`。
- 不传 `nodeId` 就按 `keyword`（标题 / 提示词 / 正文 / id 都参与匹配）和 `type` 过滤；`page` / `pageSize`（默认 20、上限 50），越界会带 `truncated: true` 和「还有 N 条」。
- 提示词/正文只回前 160 字（`excerpt`），要全文用 `read detail:"full"`。返回里的 `promptChars`/`textChars` 帮你判断要不要去读全文。

### 创作进度：换会话不丢「做到第几步」（v1.69）

```jsonc
{ "action": "progress", "progress": { "op": "get" } }
{ "action": "progress", "progress": {
    "op": "set", "phase": "storyboard",
    "brief": "雨夜追车，6 个镜头，16:9",
    "approvedPlan": "用户确认的第二版：镜头 4 改成车内视角",
    "approvedNodeIds": ["镜头1", "镜头2"],
    "referenceNodeIds": ["定妆节点"],
    "note": "镜头 5 还没出图" } }
{ "action": "progress", "progress": { "op": "clear" } }
```

- 阶段线（顺序即推进方向）：`intake` 接单 → `concept` 概念 → `script` 剧本 → `breakdown` 拆解 → `references` 参考 → `storyboard` 分镜 → `video` 视频 → `audio` 音频 → `review` 审片 → `complete` 完成。`get` 会回完整阶段表与下一步。
- 存哪：`<数据目录>/canvas-progress.json`，按项目一条；**阶段变了才记 history**（同阶段反复改方案不刷屏），history 保留最近 20 条。
- **与记忆的分工**：记忆（`action:"memory"`）是「风格/角色/参数偏好」，进度是「做到第几步 + 用户确认了哪一版」。`approvedPlan` 是**用户点过头的版本**，用户改主意就覆盖它，别留着旧版误导下一个会话。
- 注入（P0）：画布会话（旧面板 / dock presence / preset）每回合各带一条「项目记忆」与「创作进度」通知（合计 ≤1.5K 字符），**各自去重**；去重看会话历史里是否仍有这段文本，压缩后自动重注；插在最后一条用户消息之后，不动前缀。
- 注意：`phase` 第一次必须给；之后可以只更新 `approvedPlan` / 节点清单 / `note`。

---

## 2.5 其余动作（平坦参数）

| action | 参数 | 说明 |
|---|---|---|
| `focus` | `nodeIds` | 把视口移到这些节点（至少一个） |
| `projects` | `name?` `offset?` | 项目列表/搜索；`name` 是关键词，`offset` 是分页游标 |
| `assets` | `name?` `offset?` | 素材库列表/搜索 |
| `models` | `type?` `name?` | 查某类节点的可选模型；`type` 缺省 `Image`（回执带 `note`），小写 image/video/audio/text 也认。`name` 指定时参数 JSON 限约 1.2K |
| `tasks` | `nodeIds?` | 生成任务状态（省略 = 全部在跑的任务） |
| `cancelTask` | `nodeIds[1]` `revision?` | 取消一个任务，必须恰好给一个节点；`revision` 可省略 |
| `skills` | `detail?` `name?` | 列 DSH 技能目录（项目层按**调用会话的 cwd** 扫）；默认每条只回 name + 80 字描述，`detail:"full"` 回完整元数据；每条附 `references[{path,bytes}]`（顶层 references/，最多 40 条），`name` 只查一个 |
| `skillLoad` | `name` `file?` | 读技能正文；带 `file:"references/contract-canvas.md"` 时只读该参考文件（只收 references/ 相对路径，拒绝对路径/`..`/软链逃逸，单文件 ≤80K）。结果同时贴回画布面板 |
| `spend` | `spend.op?` `budgetCny?` | 项目级生成**估算**账本与软预算：`summary`/`entries`/`set-budget`/`clear-budget`。只估算、只告警，不是费用授权；确认仍只在画布 UI |

### 2.5.1 `guide` 与 P0 输出/错误表面

`action:"guide"` 按需读使用手册，参数 `name` 取：
`overview` / `edit` / `read` / `generation` / `pipeline` / `state` / `job` / `errors`（缺省 `overview`）。
每篇约 0.5–1.2K 字符，替代「先读源码/契约文档」。工具描述只保留每次请求都必须看到的短核心与一个最小示例。

- `edit` 的 `operations` 在下发前做 host 侧结构预校验：失败回
  `{ok:false, code:"INVALID", operationIndex, kind, field, expected, example, hint, opKinds}`，只修那一处再发。
- `prepareGeneration` 预检：>20 节点 → `TOO_MANY_NODES`；同项目已有 pending/running 批次且 `nodeIds` 相同 → `ok:true, reused:true`；
  节点不同 → `PENDING_BATCH_EXISTS`（带 `planId`/已有节点）。`prepareGeneration` / `cancelTask` / `undo` / `edit` 都允许省略 `revision`（host 自动补）。
- `camera` 的 `op:"read"` 等价于 `op:"list"`。
- 生成事件推送正文压到 ≤500 字符（节点多时列前几项 +「另有 N 个」），保留审批红线提醒。
- `@` 画布节点快照上限 20K → 8K 字符。
- `read` 分页回执：`readSummary {total, offset, limit, returned, nextOffset, truncated?, textTruncated?, hint}`；摘要 `view:"digest"` 节点上限 200 → 60。
- `review` 节点问题最多回 20 条（`nodesTotal` 保留全量，`nodesTruncated:true`）。
- **P1 成本**：`prepareGeneration` 成功后回带 `spend { batchEstimatedCny, unknownItems, budgetCny, committedCny, overBudget, warnings }`；
  估算只按本地价目表（ZZAI/百炼图像 profile）计，未知模型记 `unknownItems` 并以实际账单为准。`spend` 只做估算/软预算告警，不拦截、不审批。
- **P1 观察**：`GET /api/aifisher/canvas/session/usage?sessionId=…` 把 tokenMeter 的上下文压力（`pressureTokens/contextWindow/ratio`）回给 dock 状态条；
  `GET /api/aifisher/canvas/spend?projectId=…` 回项目估算账本。
- **P2 兜底**：上一轮像画布任务但没调 `canvas_control` 时，host 下一回合插一条短提醒（每会话最多一次）；
  最简单的「帮我加 N 张图」若落在该情形，host 会确定性建 N 个 Image 节点（只建节点、不生成、不花钱），再让 Agent 补提示词/准备批次。

## 2.6 command 逃生舱：media / workflow / product（v1.70）

参数多、用得少、又必须在画布侧走二次确认的动作，不再伪装成一等参数：

```jsonc
{ "action": "command",
  "command": { "action": "media", "revision": "…", "nodeId": "…",
               "operation": "frames", "times": [1.5, 8] } }
```

- `media`：`view` / `inspect` / `collage` / `annotate` / `crop` / `grid` / `frames` / `trimVideo` / `trimAudio`。
- `workflow`：`describe` / `insert` / `configure`（配置工作流节点，不是「运行」）。
- `product`：`upload` / `replace` / `download` / `saveAsset` / `resize` / `workflowManager` / `runWorkflow`。
  画布侧只会把它排成一条待办（`awaiting-user`），**用户点开才真正执行**。
- 白名单（`src/host/canvas/commandMapping.ts`）：`read` `edit` `undo` `focus` `projects` `project`
  `assets` `importAsset` `models` `tasks` `cancelTask` `prepareGeneration` `media` `workflow`
  `workflows` `product` `budgets`。
- **永久拒绝**：`runGeneration`、`prepareBudget`、`revokeBudget`。它们会让 Agent 自己把钱花出去。
  这不是「参数没写对」——重试也不会通过，理由见第 4 节。

---

## 3. configure 的四条硬约束

```jsonc
{ "kind": "configure",
  "nodeId": "…",
  "model": "GPT-Image-2.5-lowprice 高速标准版",
  "parameters": { "mode": "text-to-image", "resolution": "1K",
                  "aspectRatio": "3:4", "generateCount": 4 } }
```

1. **`model` 必须与画布目录里的显示名逐字一致。** 自配通道模型的显示名是拼出来的（形如 `通道标签 · 模型标签` 去掉多余空格），**别自己猜**——先 `create` 一个节点再 `read`，新节点会自动继承目录里的默认模型，那个 `model` 字段就是准确写法。
2. **`parameters` 的每个 key 必须是该模型声明过的描述符**（`mode` / `resolution` / `aspectRatio` / `generateCount` / `duration` …）。传未声明的 key 会让整次 edit 失败并返回 `INVALID`，不是忽略。
3. **换模型会重置未显式传入的高级参数。** 这是 `canvasModelControl.ts` 里刻意的行为（换模型不继承不兼容的旧值），后果是：UI 上先设了 `generateCount:4`、再换模型，数量会**悄悄打回 1**。所以「换模型 + 设数量」必须写进**同一次** `configure`。
4. **目标节点不能处于 `loading` 或带有 `generationAttemptId`**，否则 `configure` 返回 `INVALID`。

---

## 4. 生成：Agent 只能准备，不能提交

这是**设计如此**，不是 bug。

```
prepareGeneration(revision, nodeIds)
  → { generationState: "awaiting-approval", generationPlanId }
  → 【用户在画布右下角点「确认本批生成与费用」】
  → 真正提交
```

- `approve()` 只挂在 UI 上，**故意没有暴露给 `canvas_control`**（`canvasCreationControl.ts` 里那句 `This method is held by the UI only`）。
- **`runGeneration` 也没暴露**（v1.70 收敛）：它既不是一等 action，也不在 `command` 白名单里，调用只会拿到一句「只能 prepareGeneration」。同理 `prepareBudget` / `revokeBudget` 也拒绝。
- 理由：生成是要花钱的动作，费用授权必须由人按下。
- 因此 Agent 的职责边界是：**把节点、模型、参数、提示词准备到位，把确认卡片递到用户面前**。不要试图绕过，也不要把「跑不通生成」当成待修的缺陷。
- **确认卡在哪（v1.58）**：上游那张卡在画布内 Agent 面板里，而 DSH 版把那个面板换成了右侧原生会话，所以卡片改由
  `src/canvas-ui/canvas/CanvasGenerationBatches.tsx` 画在**画布右下角**（只列当前项目的 pending/running 批次）。
  控制器由 vendor 补丁 3.8v 挂到 `window.__FISHERAI_CANVAS_GENERATION_BATCHES__`；不新增协议动作，
  `canvas_control` 依旧拿不到 `approve`。排查「看不到确认按钮」：读
  `/api/aifisher/canvas/diagnostics` 里 `canvasAppBuildInfo().generationBatches`（`bridged` / `visible` / `card`）。
- 一批次 10 分钟内有效；同一项目/会话已有 pending/running 批次时不得叠新批次：同 `nodeIds` 直接 `reused:true` 回已有回执，不同 `nodeIds` 返回 `PENDING_BATCH_EXISTS`；一批所有节点合计不得超过 100 张。
- 准备动作最后要 `POST /api/aifisher/canvas/agent/plans` 落一条批次记录（v1.57 起 host 自己实现，内存态）——
  缺了它整条准备链会 `UNAVAILABLE`（v1.57 之前就是这个状态）。记录里的 `sessionId` + `items[].nodeId`
  同时就是「这批跑完推给谁」的绑定信息。

> **明确不做（2026-10-25 用户决定）：不加「Agent 自动生成」开关。**
> 外部同类项目有一个用户级开关（默认关＝只建节点，打开＝Agent 直接提交任务），我们评估后不做：
> 一旦存在「打开就自动花钱」的选项，这条红线就会被人读成「默认红线」，出事时也说不清是谁授权的。
> 所以 `canvas_control` 永远只有 `prepareGeneration`，`approve` 永远只在画布 UI。
> 别把「Agent 跑不通生成」当成待修的缺陷，也别为它加开关、加参数、加环境变量。

### 自配云端通道（v1.52 已补）

`GET /api/aifisher/canvas/generation/sources` 现在返回：

- 方舟直连一张卡（`source:"ark"`）；
- **每条自配 OpenAI 通道**一张只读卡（`source:"channel:<id>"`，`accountManaged:true`、`secrets:[]`、模型名 = 画布显示名、`configured:true`）。

于是 `canvasCreationControl` 能认出通道模型，`action:"models"` 与 `action:"prepareGeneration"` 对自配通道也能走通。
**但这只是「能准备」**：批次仍停在 `awaiting-approval`，最后一击（确认费用）永远归用户在画布面板按下 —— 这是设计如此，不是缺陷。

---

## 5. 错误码速查

| code | 含义 | 怎么办 |
|---|---|---|
| `CONFLICT` | 你手上的 `revision` 过期了（编辑期间画布被改过） | 重新 `read` 再来 |
| `INVALID` | 参数不合法（未声明的 key、模型名不对、节点在生成中） | 核对第 3 节 |
| `UNAVAILABLE` | 画布运行时不可用（画布页未打开）或生成来源未配置 | 确认画布页在活动，或见上面的已知缺口 |
| `NOT_FOUND` | `nodeId` 不存在 | 重新 `read` 拿 id |
| `UNCONFIRMED` | 指令过期 / 结果未确认 | 核对画布实际状态，别盲目重试 |
| `NO_OPEN_CANVAS` | 画布/项目未打开（`retryable:false`） | 请用户先打开画布并打开项目，不要连续重试 |
| `PENDING_BATCH_EXISTS` | 已有待确认/运行中的生成批次 | 用回执里的 `planId`，等用户确认/结束后再准备；不要叠发 |
| `TOO_MANY_NODES` | 一批超过 20 个节点 | 拆批或先 `recipe` 落节点再分批 `prepareGeneration` |
| `SKILL_FILE_INVALID` | `skillLoad.file` 不是 references/ 下的合法相对路径（含 `..`/绝对路径/软链逃逸） | 改成 `references/…`；先看 `skills` 返回的 references 清单 |
| `SKILL_FILE_TOO_LARGE` | 参考文件超过 80K 字节 | 换更小的参考文件；不要整本书塞进上下文 |
| `SPEND_FAILED` | 估算账本读写异常 | 看 message；确认预算用 `spend.op:"set-budget"`，不要把它当费用授权 |

---

## 6. 排查清单

- 参数没生效？→ 先确认 `edit` 返回的 `ok:true`，再 `read` 复核；`configure` 的失败是**整次 edit 失败**，不会部分写入。
- 数量/比例莫名变了？→ 回想有没有换过模型（第 3 节第 3 条）。
- 生成点不动？→ 先看是不是落在第 4 节的缺口里，而不是自己的参数写错了。
- 每次操作都慢？→ 数一下工具调用次数。正确姿势是 1~2 次（`edit` 一次完成，`snapshot` 已回带）；每次工具调用都是一次完整模型推理，多出来的轮次都会直接变成等待时间。
