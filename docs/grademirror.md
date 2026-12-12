# 参考仿色：GradeMirror 外挂 CLI

> v1.130。把生图模型/AI 稿的调色「镜像」回一张本机图上的能力，靠外部进程
> [GradeMirror](https://github.com/PixelCraft2026/GradeMirror) 完成。
> 本插件只负责**递两张图进去、把导出的 PNG 收进项目素材库**，不含它的任何代码。

## 为什么是外挂

| 事实 | 后果 |
|---|---|
| GradeMirror 自有代码是 **AGPL-3.0-only**，本仓库是 AIFISHER 非商用许可 | 混源代码 = 整个插件被迫按 AGPL 分发，与非商用条款互斥；只能在进程边界上聚合 |
| 它是 Python + PyTorch 桌面包（CPU 371 MB / GPU 2×1.45 GB） | 不可能塞进 DSH 进程，也不需要 |
| CLI 是 preview 版，参数可能变（`--backend` / `--execution-backend` 两种写法都出现过） | 参数做成配置里的 argv 模板，认不出参数时自动换一套重试一次 |

## 装

1. 下载 CPU 便携版：<https://github.com/PixelCraft2026/GradeMirror/releases/download/v0.1.0/GradeMirror-0.1.0-Windows-CPU.zip>
2. **全部解压**（Windows 的「全部解压…」），得到 `GradeMirror-CPU\GradeMirror-CLI.exe`
3. 让插件找到它，三种任一：
   - **在设置页里填**：`设置 → CLI 工具 → 参考仿色（GradeMirror）` —— 路径框里贴 exe 全路径（失焦即保存），
     或点「自动探测」让它扫；右边「测试连接」跑一次 `doctor --json` 验证能不能起；模式/路线/强度/超时也在这块改。
   - 放到自动扫描的位置：`D:\AllAssets\GradeMirror-CPU\`、`E:\AllAssets\GradeMirror-CPU\`、`%LOCALAPPDATA%\GradeMirror-CPU\`、`%USERPROFILE%\GradeMirror-CPU\`、`%USERPROFILE%\Downloads\GradeMirror-CPU\`、`%USERPROFILE%\Desktop\GradeMirror-CPU\`、`C:\Program Files\GradeMirror-CPU\`（也认 `GradeMirror-GPU` / `GradeMirror` 目录名）
   - 在数据目录写 `grademirror.json`（数据目录就是 `canvas.json` 所在目录，默认 `%USERPROFILE%\.dsh\storages\dsh-aifisher-canvas\`）：

     ```json
     {
       "cliPath": "D:\\AllAssets\\GradeMirror-CPU\\GradeMirror-CLI.exe",
       "mode": "fast",
       "backend": "cpu",
       "alpha": 1,
       "timeoutMs": 2700000
     }
     ```

   - 设环境变量 `GRADEMIRROR_CLI=<exe 绝对路径>`（进程级，改了要重启 DSH）

4. 验一下：`curl -X POST http://127.0.0.1:<DSH端口>/api/aifisher/canvas/grademirror/probe`
   返回 `{"ok":true,...}` 就是能跑（它执行的是 `GradeMirror-CLI.exe doctor --json`）。

找不到 exe 时 `GET /grademirror` 会回 `found:false` 并在 `warning` 里说明是「没扫到」还是「配的路径不存在」。

## 用

画布上建一个 **「仿色」节点**（`Color Match`，右键「添加节点」或 `Shift+A` 搜「仿色」），
**按顺序连两张图**（v1.131 起仿色是独立节点，不再挂在调色卡上）：

| 输入口 | 角色 | 说明 |
|---|---|---|
| 1（第一个连进来的） | 原片 | 最终出图用的底图，**纹理和分辨率来自它** |
| 2 | 调色参考 | 同一场景的 AI 调色稿 / 手工调色小样 |

节点只收两张：已经连满时再拖一张进来会顶掉第 2 口（参考），原片始终留在第 1 位。

点卡上的「仿色」：

1. 状态行显示「已交给 GradeMirror…」→ 进程跑起来后显示 CLI 的阶段回执；
2. 完成后结果写回**这张卡**（卡片缩略图换成成品，`resultUrl` 也指向它），下游节点直接接这格就行 ——
   不再额外往画布上落一张「仿色结果」图；
3. 失败时状态行给的是**原始原因**（返回码 + CLI 输出尾行），比如 `GradeMirror 返回码 3（boom: reference unreadable）`。

## 边界与代价

- **只吃同景图对**：它从这一对图现场学「色彩 + 局部明暗」的变化，而且网络吃全图坐标；
  不同场景/不同镜头之间没有位置对应关系，拿它做「一集统一色调」既不对口也慢。
  跨镜头统一请用调色面板里的 **LUT 层**（v1.132：套现成 `.cube`，或「拟 LUT」把一对图拟成
  一支可复用的表），其次才是曲线/色轮/白平衡手调。
- **耗时**（作者 24 MP 实测）：CPU 快速 9 分 36 秒、快速+精细 24 分 05 秒；RTX 3070 Ti 约 1 分 10 秒 / 2 分 43 秒。
  画布上 1–2 K 的图会快很多，但仍是「分钟级」，所以做成异步作业而不是同步请求。
- **一次只跑一对**（第二对会回 409 `GRADEMIRROR_BUSY`）；可以取消（`POST /grademirror/jobs/<id>/cancel`）。
- **只认本机素材**：两个输入必须是画布媒体 URL，远程链接回 422 `GRADEMIRROR_LOCAL_ONLY`。
- 作业现场留在 `<数据目录>\grademirror\jobs\<jobId>\`（`match.png` 成品 + `match.grademirror` 配方），
  成品已复制进素材库，这个目录可以手动删。

## 接口

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/aifisher/canvas/grademirror` | 配置、能否找到 exe、`found`/`configured`/`warning` |
| POST | `/api/aifisher/canvas/grademirror/config` | 改配置（`cliPath` / `mode` / `backend` / `alpha` / `timeoutMs` / `fitArgs`） |
| POST | `/api/aifisher/canvas/grademirror/probe` | `doctor --json` 探活 |
| POST | `/api/aifisher/canvas/grademirror/fit` | `{projectId, sourceUrl, referenceUrl, mode?, backend?, alpha?, nodeId?}` → 202 `{jobId}` |
| GET | `/api/aifisher/canvas/grademirror/jobs/<id>` | `state: running\|succeeded\|failed\|cancelled` + `url`/`error`/`detail`/`elapsedMs` |
| POST | `/api/aifisher/canvas/grademirror/jobs/<id>/cancel` | 取消正在跑的作业 |

错误码：`GRADEMIRROR_CLI_MISSING`(503)、`GRADEMIRROR_LOCAL_ONLY`(422)、`GRADEMIRROR_SAME_IMAGE`(422)、
`GRADEMIRROR_BUSY`(409)、`GRADEMIRROR_JOB_MISSING`(404)。

默认 argv 模板（`fitArgs`，占位符由插件替换）：

```json
["fit", "--source", "{source}", "--reference", "{reference}", "--mode", "{mode}",
 "--backend", "{backend}", "--out", "{project}", "--export", "{export}",
 "--alpha", "{alpha}", "--json"]
```

CLI 升级后参数对不上时，只改这一项即可，不用重新构建插件；`stderr` 出现
`unrecognized arguments` 之类的字样时，插件会自动把 `--backend` 换成 `--execution-backend`（或反向）再试一次。

## 回归

```powershell
node scripts/test-grademirror.mjs
```

26 项，**不需要真的 GradeMirror**：在临时目录造三个假 CLI（正常出图 / 报错 / 只认另一种参数写法），
跑的是真链路（路由 → 找 exe → 起进程 → 读导出 → 落素材库 → 轮询 → 取消/并发/远程拒绝）。
