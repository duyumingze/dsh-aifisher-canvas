# 更新日志

> 只记**对外可见的行为变化**与踩过的坑，实现细节看 `git log`。
> 版本从 v1.45 起才有完整记录；更早的按主题合并。
> v1.80–v1.86 是同一天连发、没有逐版提交的版本：能对上提交的按版本记，
> 对不上的（v1.70–v1.76 调色面板迭代、v1.82–v1.83 整页扩图）按批次合并并保留日期，
> 不再写「未发布」这种既不是版本也不是日期的标题。

## v1.162.0 — 2026-12-21

### 新：画布底部「启动帧驭」按钮

用户原话：「给画布ui里添加启动帧驭的启动按钮，你看看什么方式合适」。

- **入口**：画布底部工具带、**分镜右侧**新增 **「启动帧驭」** 胶囊（`data-fisherai-motion-harness-launch`）。
  没放顶栏：真机量过 932px 画布（会话栏 + 任务队列都开着）顶栏左右两组之间只剩 ~24px，
  连一个 32px 图标都会和任务队列叠上；底部「分镜」右边本来就有空位。按钮在独立窗口里也在。
- **点一下**：`POST /api/aifisher/canvas/motion-harness/open` → host 找 `mh` →
  跑 `mh studio home --no-browser --output-format json`（需要时由它自己拉起帧驭 daemon）
  → 把本机 Studio 首页地址交回画布 → `window.open(url, '_blank', 'noopener,noreferrer')`。
  DSH 桌面版 Electron 的 `setWindowOpenHandler` 会把 http(s) 交给**系统浏览器**，不是新开 DSH 窗口。
  按钮启动中 disabled + `aria-busy`，文案「启动中…」；成功后 `role=status` 提示 8 秒，
  里面永远带 **「没看到窗口？点这里打开」** 的直链（弹窗被拦也能开）；失败是 `role=alert`，
  原样带上 mh 的退出码 / stderr 最后一行与手跑命令。
- **找不到 / 没装**：`501 MOTIONHARNESS_NOT_FOUND`，提示 `npm i -g @motionharness/cli`；
  也可设 `MOTIONHARNESS_CLI` 指向 mh（设了就以它为准，不存在时不悄悄回落去用另一份）。
  查找顺序：环境变量 → 常见落点（Windows 应用别名 `%LOCALAPPDATA%\Microsoft\WindowsApps\mh.cmd`、
  npm 全局、pnpm、scoop；POSIX `~/.local/bin` / `/usr/local/bin` / `/opt/homebrew/bin`）→ PATH。
  Windows 的 `.cmd` 垫片走 `cmd.exe /d /s /c`（`shell:false`，自己按 cmd 规则加引号），25 秒超时。
- **安全**：只把 `http(s)` + 回环地址（127.0.0.1 / localhost / ::1）交给 `window.open`；
  mh 输出非回环地址 → `502 MOTIONHARNESS_BAD_URL`，绝不打开。并发连点单飞（两次只起一个 mh）。
  `/api/aifisher/canvas/motion-harness/status` 只读报 installed/cli；`/status` 的
  `motionHarness` 字段也带上同一份读数（按钮报错时先看这里）。
- **页面层**：`html.afg-page-open` 的「藏掉画布 chrome」清单加上按钮和提示条，项目库 / 设置
  打开时不从页面下沿露出来。
- 踩到的两个坑写进注释：① 不能拿 `window.open` 返回值判成功 —— Electron 的
  `setWindowOpenHandler` deny 时返回 null 但已经交给系统浏览器打开了；② 按钮位置别按
  「顶栏还剩多少」猜，实测会话栏 + 306px 任务队列的 inset 后顶栏只剩约 24px。
- 回归：新增 `scripts/test-canvas-motion-harness.mjs`（39 项，已进 `suites.mjs`）：
  假 mh 覆盖成功 / 非零退出 / 无 url / 非回环 / 找不到 / 并发单飞，以及按钮的位置属性、
  点击链路（host → window.open）、启动中态、成功提示 + 回退直链、失败 alert、关闭 /
  再点。typecheck 0 错；`test-canvas-shadcn-ui` 164、`test-canvas-skin` 25、
  `test-canvas-render` 34、`test-canvas-task-queue` 109 全绿；`BROWSER_ONLY=canvas`
  真 Chromium 场景新增 3 条断言（胶囊存在 / 在分镜右侧底部 / 中心命中它自己）并 fail=0；
  底部「启动帧驭」胶囊（分镜右侧，94×36）截图见交付。
  全量 `run-all-regressions`：78 套、4461 项，bad=0。

## v1.161.2 — 2026-12-21

### 改：旧「渡雨鸣泽 Agent」对话从 React 挂载层彻底移除

v1.161.1 只是把旧浮钮 / 面板 `display:none` —— 组件还挂在 React 树里，`useCanvasAgentChat` 的
`refreshSessions`、`useCodexAgent` 的状态检查照样跑。用户说「移除吧」，这次真卸掉。

- `src/client/canvas/stage.tsx` 新增 `CanvasSidePanelsBound`：DSH 版侧栏只渲染历史 / 素材 / 工作流预设，
  不再渲染 `AgentLauncher` / `CanvasAgentPanel`。浮钮 / 面板 DOM 没了，这两个 hooks 和它们的后台请求也一起停了。
- `src/client/canvas/bootstrap.ts` 不再安装只给旧面板用的 `installDshAgentModelBridge`
  （`__FISHERAI_AGENT_MODEL_AVAILABILITY__` 桥以及启动时对 `/api/aifisher/canvas/chat/models` 的请求都消失）。
- 保留 vendor 源与 host 的 `/chat/*` 兼容后端（LEGACY；`test-canvas-agent-chat` 的接口级用例继续守契约）；
  `skin.ts` / `CanvasShell` 的 display:none 规则留作兜底。
- 回归更新：`test-canvas-render` 加 3 项（无浮钮/面板 DOM、无旧模型桥、无 `/chat/*` 请求）；
  `test-canvas-agent-chat` 末段从「面板挂在画布上」改成「旧面板不挂载 + 兼容后端还在」（66 → 56）；
  `test-canvas-chat-dock` 加 1 项（SidePanels 槽位只剩三块）；`smoke-contract`（60 → 58）与
  `browser-check` 的 chat 场景同步改成「已移除」。
- 回归：typecheck 0 错；`test-canvas-render` 34、`test-canvas-agent-chat` 56、`test-canvas-chat-dock` 76、
  `test-canvas-skin` 25、`test-canvas-windows` 60、`smoke-contract` 58 全绿。

## v1.161.1 — 2026-12-21

### 修：独立窗口里冒出来的旧「渡雨鸣泽 Agent」对话整块移除

用户原话：「图1这两个ui重叠了」「图2标注的功能就不要啦」「图3的ui也重叠了」「这个对话窗口和自带的对话窗口有什么区别」
「要不直接把这个对话移除吧！感觉没什么用」。

- **根因**：v1.161 的独立窗口只挂画布产物，没有 CanvasShell 那层 `agent-suppress` 作用域样式；
  上游自带的 `CanvasAgentLauncher`（右下角圆钮）与 `CanvasAgentPanel`（带 Codex 菜单 / 模型下拉 /
  输入框的旧对话）于是重新冒出来。圆钮正好压在「界面 − 100% +」胶囊上，面板打开后胶囊又盖住输入区。
- **修**：`src/client/canvas/skin.ts` 第 9 段把 `[data-fisherai-agent-launcher]` 和
  `[data-fisherai-agent-panel]` 的 `display:none !important` 放进画布皮肤（`.af-canvas-mount` 前缀，
  主窗口和独立窗口都会经 `installCanvasStyles()` 注入）。旧对话、它的 Codex 入口和浮钮都不再出现。
  vendor 树与旧 `/chat/*` 兼容后端不动（`canvasChatHub.ts` 自 v1.149 起就标成 LEGACY）。
- **这个窗口是什么**：上游旧面板，不是 DSH 自带对话。DSH 版画布右侧栏是 `CanvasChatDock` 把
  `conversation.content` 以 embedded 形态嵌进来 —— 和主区 Conversation 是**同一个会话、同一份
  transcript**；独立窗口没有 DSH 外壳，也就没有这条会话栏，要聊天回主窗口。
- **回归**：`test-canvas-skin` 加 2 项（皮肤里的全局隐藏规则）；`test-canvas-windows` 加 1 项
  （独立窗口加载的画布产物带着这条规则）。typecheck 0 错；`test-canvas-chat-dock`、`test-canvas-skin`、
  `test-canvas-windows`、`test-canvas-render` 通过。文档里「浮窗里只有画布」的说法现在真的成立了。

## v1.161.0 — 2026-12-21

### 新：画布独立窗口（浮窗）—— 拖到第二块屏，可多开

用户原话：「现在我两块屏幕。但只能用1块，效率被拉低了。能不能做出像win窗口一样的悬浮窗口分离出来，支持多开。」

- **入口**：项目库卡片悬停动作 / 项目详情栏 / 顶部主推项目都有「新窗口」，已进入项目时画布顶栏还有「独立窗口」。
  每次点击都会**新开**一个桌面窗口，同一个项目也能多开。窗口用 Edge / Chrome 的 `--app` 应用模式承载，
  有系统标题栏、任务栏和 `Win`+方向键贴靠，可以直接拖到另一块屏；窗口里只有画布，主窗口仍可聊天 / 做别的项目。
- **独立页** `src/host/canvas/canvasWindows.ts`：Host 在 `/aifisher-canvas-window` 返回独立页，复用现有画布产物
  `/api/aifisher/canvas-app/canvas-app.js`（页面把 current project 写进 `sessionStorage` 的 resume 记录后
  `mountCanvas` 直接进项目）。`/api/aifisher/canvas-window/open` 每次新开；`status` 报浏览器 / 授权 / 最近窗口。
- **授权**：不复制 Electron 持有的 `dsh-desktop-session`。打开时生成 10 分钟有效、只能用一次的 ticket 放 URL；
  独立页路由匿名验证 ticket → 303 到干净地址并种 `dsh-aifisher-canvas-window` Cookie
  （HttpOnly + SameSite=Strict + Path=/）。本插件注册一个 Connection 认证提供者：只认这个 Cookie，返回 owner peer。
  secret 落在 `$DSH_HOME/aifisher-canvas-windows/auth.secret`（DSH 重启后已开浮窗还能继续用），
  浏览器资料目录也独立放在 `$DSH_HOME/aifisher-canvas-windows/browser-profile`，不动日常浏览器。
  自动找 Edge / Chrome；找不到回 `BROWSER_MISSING`，缺 Connection 回 `WINDOW_AUTH_UNAVAILABLE`。
  支持可选配置 `browserPath` / `windowWidth` / `windowHeight` / `windowPosition` / `cascadeStep`。
- **多窗口 bridge**（`agentBridge.ts`）：每个 clientId 有自己的 waiter 和 inbox，多个窗口能同时长轮询，不再互相顶掉；
  `canvas_control` 优先按会话在 `dockSessions` 绑定的项目选窗口，同一项目多开时锁定第一个控制窗口
  （`activate/pair` 可显式切换）；`release` 会立刻叫醒挂起 poll 并取消该窗口未完成的调用。
  没有会话绑定信息时仍退回到最近活跃窗口，兼容旧行为。
- **撕标签式拖拽**（同日补）：用户「假如我在这一栏（红色箭头）的标志中拖拽出来的话它就变成了一个
  窗口，DSHEEK 就还原回去正常的状态。当我托回到对话框左侧时弹出提示，松开变成正常的画布模式。」
  顶栏「独立窗口」兼作拖拽把手：主窗口内按住它拖出窗口边界松手 → 按落点开浮窗（窗口移动到落点），
  再通知 CanvasShell 走 `onExit` → DSH 主窗口退回 Conversation；浮窗里把同一个把手拖回 DSH 主窗口 →
  主窗口的 document 级 drop 接收器（放在 client apply 里，**对话视图、CanvasShell 未挂载时也在**）
  显示「松开，回到正常画布模式」提示层，松手后 `selectPanel` 重新挂画布并载入该项目；浮窗收到
  dropEffect=move 后 `window.close()` 自己退场。用自定义 MIME 认亲，不拦截 DSH 的文件/文本拖拽。
- 回归：typecheck src 0 错；新增 `test:windows` 57 项（ticket 一次性 / 过期 / Cookie 认证 / 缺浏览器 / 多开 /
  真实 `canvas_control` 双窗口路由 / release 回收）；`test-canvas-pages` 117（含新入口 DOM）；
  `test-canvas-backend` 84（修掉两个写死旧 chunk 文件名的既有失败，改从 `lib/canvas` 现场取）。
  `smoke-contract` 60、`test-canvas-home` 12、`test-canvas-render` 31、`test-canvas-agent-chat` 66、
  `test-canvas-agent-tools` 69 全绿；真机 headless 截图确认独立页无 DSH 外壳、新顶栏「独立窗口」按钮可见、
  项目按 resume 直接进入画布。文档同步 `README.md` 与 `使用说明.md`。
  全量：77 套 4326 项通过，另 2 套为既有环境 / 测试自身问题（`test-media-editing` 本机没有 ffmpeg、
  `test-canvas-markdown` 的 jsdom 没有 getClientRects / alert），与本次改动无关。

## v1.160.0 — 2026-12-20

### 改：节点组连线不再过滤上游；单节点也能打组

用户原话：「当图像节点之间有连线的时候会自动把前面连线的节点过滤，只保留尾端的图。
这要改一下，改成节点组全部的图。还有设置一个单节点也能打组的功能。」
「还有节点组选中后拉出输出端接入的时候也会过滤」。

- **整组连线**（`src/client/canvas/groupLink.ts`）：`groupLinkParents()` 直接返回
  `new Set(group.nodeIds)`，不再看 `parentIds`、不再判断组内有没有下游。组框右侧端口拖线、
  选中节点按 `#` 搜组名、提示词里打 `#组名`、拖到空白画布再选「新建节点」这四条路共用同一份
  父节点列表，所以它们都会带上整组。`connectMany` 仍按目标模型做兼容性 / 输入数校验（不支持或
  已接满的节点会跳过），但不会再因为是上游节点而被过滤。不再需要按 Shift，浮层计数由
  「N 末端」改成「N 个节点」，提示语 / tooltip 同步改掉。
- **单节点打组**：`canvasGroups.ts` 的三处下限（`groupCanvasNodes`、从旧组拆出剩余成员、
  `cleanupCanvasGroups`）与 `canvasSceneData.ts` 的分组框投影下限从 2 → 1；`canvasCommands.ts`
  的 Ctrl+G 与 `canvasApplication.tsx` 的 `groupSelectedNodes` 也放行 1 个节点。
  `canvasScene.tsx` 为未打组的单选节点渲染选择层，`canvasSelectionBounds.tsx` 的「打组」按钮
  对单节点开放；单选时只露「打组」按钮，不显示拼图 / 排列 / 折叠和批量缩放手柄，也不画虚线框、
  不拦截节点原有拖拽。建好的单节点组可以改名、解组、当节点组连线，保存 / 刷新不会被 cleanup
  自动清掉。
- 同步 `scripts/vendor-aifisher.mjs` 的 vendor 补丁（下次重新 vendor 不会丢），版本 v1.160.0，
  lib 离线重建；`test-canvas-group-link` 49 项全绿（整组 a→b→c+leaf 四条线 / `#` / openAddNext，
  以及单选工具条、打组、cleanup 保留、Ctrl+G）。文档同步 `README.md` / `使用说明.md`。
- 回归：typecheck 0 错；`test-canvas-group-link` 49、`test-canvas-blender-keys` 35、
  `test-canvas-stack` 43、`test-canvas-pages` 113 全绿；全量 76 套 4263 项通过，另 3 套是既有环境 /
  测试自身问题（backend 写死旧 chunk hash、media-editing 本机没 ffmpeg、markdown 的 jsdom
  没有 getClientRects / alert），与本次改动无关。`verify-live-canvas-bundle` PASS（服务的字节与磁盘一致）；
  Chrome 真机 `verify-live-group-link` 47 项全绿（整组连线 + 单节点组）。

## v1.159.2 — 2026-12-19

### 修：下载设置里的路径改不了 —— DSH 版直接把绝对路径做成可编辑输入框

用户原话：「下载设置内的路径修改不了」「是画布插件的哈」。
现场：设置 → 项目与数据 → 下载设置只有 vendor 的「选择文件夹」，点了永远显示「已取消选择。」。
根因：vendor 调 `POST /media-download/settings/directory`，DSH 版没有原生文件夹选择器，host 一直回
`{status:'cancelled'}`；而 host 其实早就有 `PATCH /media-download/settings {directory}`，此前只在接口 / 命令行可用。

- **新的原生 DOM 面板** `src/canvas-ui/canvas/CanvasDownloadSettingsPanel.ts`（`bootstrap.ts` 的
  `__FISHERAI_MOUNT_DOWNLOAD_SETTINGS__` 改挂它，不再挂 vendor 那个只会取消的 mount）：
  - 「当前下载目录」只读展示（保留 `data-fisherai-download-directory` 取证钩子）；下面「修改下载目录」
    换成**可编辑输入框 + 「保存路径」**，回车同效；
  - 保存走 `PATCH /media-download/settings {directory}`，**立即生效**（下一次下载就写新目录）；
    保留「打开目录」「恢复默认目录」与「每次询问」开关；
  - 支持 `D:\Downloads`、UNC、Windows 资源管理器「复制文件地址」带出来的成对引号；空 / 相对路径
    前端直接提示「请填写完整绝对路径」，不假装成功，也不把草稿吞掉；
  - 文案照实：DSH 版没有系统保存对话框，「每次询问」开启后点下载会失败并提示关闭这个开关
    （开关原有的拦截语义没变，只是从假提示改成真话）；
  - 保存 / 恢复默认成功后派发 `fisherai:download-settings-changed`，设置页上方「导出目录」
    摘要立即换成新路径（以前要关掉设置页重开才更新）。
- **host 校验补齐**（`mediaDownloadRouter.ts`）：先 trim / 去成对引号，再在**原始输入**上判绝对路径
  （空 / 相对 → 422 `DOWNLOAD_DIRECTORY_INVALID`；以前先 `resolve` 再判 `isAbsolute` 恒为真，
  相对路径会被悄悄拼到 host 的 cwd）；已存在但不是目录 → 422 `DOWNLOAD_DIRECTORY_NOT_DIRECTORY`。
  不存在的绝对目录仍可保存、首次下载时 `mkdir`；旧 `POST settings/directory → {status:'cancelled'}` 保留。
- 回归：新增 `test:download-settings`（57 项：host 校验 + 真下载落到新目录 + jsdom 设置页
  「输入 → 保存 → 面板 / 摘要 / host 一致 → 下次下载落新目录 → 恢复默认」）。typecheck src 0 错；
  `smoke-contract` 60、`test-canvas-ui-services` 75、`test-canvas-data-dir` 66、`test-canvas-pages` 113、
  `test-project-archive` 103 全绿。文档同步 `docs/canvas-ui-shadcn.md` 与 `使用说明.md`。

## v1.159.1 — 2026-12-19

### 修：百炼可灵 v4 / Vidu i2.5 的本机参考图 422 —— 改走百炼免费临时上传（oss://）

用户原话：「图像参考报错了，之前修过类似的，但会把gpt的参考失效。注意一下。」
现场：可灵 V4 图连一张画布本机图，节点报 `CHANNEL_REFERENCE_NOT_PUBLIC`
「这条通道只收公网 http(s) 参考图」。v1.159.0 把这两条新模型交给了
`publicChannelReferences`，但可灵 v4 / Vidu 的 `image` 字段文档只收 URL（不收 base64）。

按官方「上传本地文件获取临时 URL」补一条链路（只给这两条新模型）：

  1. `GET {百炼根}/api/v1/uploads?action=getPolicy&model={模型 ID}`（Bearer；文件与模型绑定，
     上传用的 model 必须与生成请求的 model 一致）；
  2. `POST {data.upload_host}` multipart（OSSAccessKeyId / Signature / policy / x-oss-object-acl /
     x-oss-forbid-overwrite / key / success_action_status → **file 最后**）；
  3. 拼 `oss://{upload_dir}/{filename}`，生成提交请求带
     `X-DashScope-OssResourceResolve: enable`（`ChannelRequestPlan.ossResolve`，只在有 oss:// 引用时加）。

- 缓存 key = 通道 + 模型 + API Key + 素材字节 sha1（12 小时）——**必须带模型**，可灵与 Vidu 的
  oss URL 不能互用；同模型同一张图第二次不重复申请凭证/上传。公网 http(s) 直链原样通过、不触发上传。
- **只改这两条新模型**（`isKlingV4ImageModel || isViduI25FosImageModel` 才走
  `uploadDashscopeReferences`）。没碰：ZZAI / FisherAI / Midjourney 的 `/files/upload`
  （GPT 的参考图靠它）、Qwen-Image 同步编辑口的 base64 内联、可灵 v3-omni 原来的本机素材 422。
- 回归：typecheck 0 错；`test-cloud-channels-dashscope` 94 → 105（+11：本机参考图 200 / 凭证按模型 /
  multipart 字段与 file 最后 / OSS 上传不带 API Key / oss:// 进 content / 解析头 / 结果落盘 /
  同模型同图不重传 / Vidu 用 vidu ID 申请凭证 / 公网直链不触发上传）；`test-cloud-channels` 339
  重跑全绿（含 GPT Image 2.6 参考图仍走 `/files/upload` 拿到 uploaded 直链）。
  另用现有百炼 Key 实测 getPolicy 200、临时上传成功拿到 `oss://…`（没有发起计费生成）。

## v1.159.0 — 2026-12-19

### 新：百炼再补两个图像模型 —— 可灵 v4 图像 + Vidu i2.5 FOS

用户原话：「帮我接一下这个模型 kling/kling-v4-image-generation 百炼通道的」
「还有这个 vidu/vidu-i2.5-fos_reference2image」。

两条都走与百炼可灵 v3 同一条异步路径（`/api/v1/services/aigc/image-generation/generation`
+ `X-DashScope-Async: enable` → `/api/v1/tasks/{id}` → `output.choices[].message.content[].image`），
在 `dashscopeImageProfile` 按模型 ID 分流，**不照抄 v3 的 parameters**：

- **可灵 v4**：`resolution` 只有 `2k` / `4k` / `8k`（v4 不收 1k，旧节点/视频档会折到 2k 起）；
  `aspect_ratio` 是 `auto` + 2:3 / 3:2 / 3:4 / 4:3 / 1:1 / 9:16 / 16:9 / 21:9 九档（默认 auto）；
  单图 `result_type:'single'` 走 `n` 1–9，**关联组图**走 `result_type:'series'` +
  `series_amount`（2–10 或 `auto`，此时不发 n）。参考图与官方主体合计 ≤10、只收公网直链；
  画布只开参考图，不开 `element_list`。`imageProfile` 下发高级设置：
  「生成类型」（单图/关联组图）与「组图张数」（auto / 2–10，默认 4）。
- **Vidu i2.5 FOS**：`size:'宽*高'`（或 `auto`）替代 resolution / aspect_ratio；
  画布「1K/2K/4K × 比例」由 `viduI25ImageSize` 折成合法像素（宽高都是 16 的倍数、最长边 ≤3840、
  比例 1:3–3:1、总像素 655360–8294400；越界按平方根缩放）。`n` 1–10；
  `quality`（auto/Lite/Std/Pro/Prime/Ultra）、`output_format`（png/jpeg/webp）、
  `background`（auto/opaque/transparent）进高级设置；参考图最多 16 张（只收公网直链）。

界面：`ChannelImageProfile` 新增 `backgrounds` / `defaultBackground` / `advancedParams`
（后者与 vendor 的 advancedParams 同形，值回到 `/generate-image` body 顶层）；`imageEntry`
从此只要 profile 给了 quality / complexity / background / outputFormats 词表就都出下拉
（以前只在 fixedCount 模型上出，Vidu 不是固定单张）。两条都在
「+ 阿里云百炼（DashScope）」预设里预置，模型提示补上两条（`test-canvas-model-hints` 可查）。

价格只写 `priceNote`（可灵 v4 ¥0.025/积分、Vidu ¥0.03125/积分，按实际积分以账单为准）——
不知道每张消耗多少积分，不给 `cost`，spend 账本照旧记 `estimatedCny:null`。

回归：typecheck 0 错；`test-cloud-channels-dashscope` 67 → 94 项全绿
（新增 imageProfile / 请求体 / 组图与夹取 / 自动画幅 / Vidu 尺寸约束矩阵 / 本机参考图 422 /
公网参考图进 content / 画布条目与模型提示）；`test-cloud-channels` 339、`test-cloud-generation` 41、
`test-canvas-cloud-generation` 26、`test-canvas-model-hints` 41、`test-canvas-pages` 113 全绿。

## v1.158.0 — 2026-12-19

### 新：多个 MiniMax H3 ComfyUI 模型补上更高分辨率档位

用户原话：「真真这个网站好几个h3模型都加上了更高的分辨率」。
按真真价格接口 `/api/pricing` 的 `price_table` 实际档位（2026-12-19 查）补齐：

- `minimax-h3-comfyui-max`：多 `1536p`（`2k` 上一版已加）→ 9 档；
- `minimax-h3-comfyui-max-10020`（WF漫剧）：多 `1080p` → 5 档；
- `minimax-h3-comfyui-max-10021`（JY特调）：多 `1080p` / `1088p` / `1440p` / `2k` → 8 档；
- `minimax-h3-comfyui-digital-human`：补 `480p` / `768p` / `1088p` / `1536p`
  （原只有 608p/672p）→ 6 档；
- 武戏 / 文戏 / 角色替换的价格表没有更高档位，未动。
- 设置页「+ ZZAI 真真AI」预设备注与 `使用说明.md` 档位表同步。
- 回归：typecheck 0 错；`test-cloud-channels` 339 全绿（新增 H3 更高档位断言 +
  WF漫剧 1080p / JY特调 2k / 数字人 1536p 的原样发送断言）。

## v1.157.0 — 2026-12-19

### 新：MiniMax H3 通用档（`minimax-h3-comfyui-max`）支持 2k 分辨率

用户原话：「minimax-h3-comfyui-max这个模型支持新的分辨率了，2k的」。

- `ZZAI_H3_PROFILES['minimax-h3-comfyui-max'].resolutions` 追加 `2k`（原有 7 档保留）：
  画布视频节点的档位下拉多出「2k」；提交时 `closestVideoResolution` 原样写进
  `metadata.resolution: "2k"`（小写词表，不会被折回 480p 或 1440p）。
  免费探针确认 2k 被端点接受（非法值才回 `invalid_parameter`）。
- 同步设置页「+ ZZAI 真真AI」预设提示（通用档最高 2k）与 `使用说明.md` 的档位表。
- 回归：typecheck 0 错；`test-cloud-channels` 337 全绿（新增「-max 参数表含 2k 共 8 档」、
  真 dispatch `resolution:2k → metadata.resolution:2k`、纯函数请求体 3 条断言）。

## v1.156.0 — 2026-12-19

### 新：ZZAI 真真 VOSR2 4K 图片超分（`vosr2-image-upscale`）

用户原话：**「帮我接一下真真网站的vosr2-image-upscale这个模型」**；模型页
https://www.zzai.app/en/models/vosr2-image-upscale （¥0.10/次）。

- 契约照上游 ComfyUI_Seedance 的 VOSR2ImageUpscale 节点：只收**恰好 1 张**源图，
  `POST /v1/image/generations { model, images:[公网直链] }` → 顶层 TaskDto →
  `GET /v1/image/generations/{id}` 轮询到终态，输出固定 4K（实测样例 4096×2304 PNG）。
  **不收提示词**，也没有档位 / 宽高比 / n / quality / metadata —— 请求体只发 model + images；
  「生成数量」> 1 也只提交一次（一个任务固定 1 张，按次计费）。
- 画布侧：`ChannelImageProfile` 新增 `upscaler` 语义（固定 4K / auto 画幅 / maxImages 1 /
  fixedCount / 参考价 ¥0.10）；模型条目默认落在「4K 图片超分（1 张源图）」特殊功能，
  text-to-image / image-to-image 两档保留给「普通生成（自动）」（vendor 只把这两档当自动），
  空提示词可生成；`supportedReferenceTypes` 只留 image。host 没连图 422
  `CHANNEL_SOURCE_IMAGE_REQUIRED`，连多张 422 `CHANNEL_SINGLE_IMAGE_ONLY`，都不发 POST。
- 预设与说明同步：设置页「+ ZZAI 真真AI」预设加上该模型（显示名「VOSR2 4K 图片超分」）；
  模型选择器加一句说明，并排在通用「超分」视频规则之前；`canvas_control models` 里该模型来自
  「ZZAI 真真AI（自配通道）」。
- 验证：typecheck 0 错；test-cloud-channels 335、test-canvas-model-hints 41、
  test-cloud-generation 41、test-cloud-channels-dashscope 67、test-cloud-channels-midjourney 62、
  test-cloud-channels-ecloud 55、test-cloud-channels-wan3 51、test-canvas-cloud-generation 26、
  test-canvas-generation-refetch 24、test-canvas-generation 65、test-canvas-video-references 38、
  test-canvas-task-queue 109、smoke-contract 60、test-canvas-pages 113、test-canvas-ui-services 75 全绿。

## v1.155.0 — 2026-12-18

### 修：「进入全景」球面预览恢复可用（three.js 不再替身）

- 现象：图片节点工具条「全景图 → 进入全景」只显示占位文字「全景预览未随插件移植
  （three.js 已剔除）」。原因是移植时为了省体积，把 `three` / `@react-three/fiber` /
  `@react-three/drei` alias 成了 `src/client/canvas/stubs/` 的替身（`tsdown.config.ts`
  + `tsconfig.json` 的 paths 两处都指过去）。
- 修复：装回真实的 `three@0.187.0` + `@react-three/fiber@9.8.2` + `@react-three/drei@10.7.9`
  （MIT，均进 devDependencies、按 `noExternal` 打进 `lib/canvas/canvas-app.js`），
  删掉 `tsdown.config.ts` 的 `THREE_STUBS` alias 与 `tsconfig.json` 里三条 stub paths。
  vendor 的 `CanvasPanoramaScene` / `CanvasImageCrop` 一行未改：球面贴图、拖拽看、
  滚轮调 FOV、「截图」与 4/12 视角导出沿用上游实现。
- 体积：`lib/canvas/canvas-app.js` 3.39 MB → 4.41 MB（+1.02 MB）。
- 验证：typecheck 0 错；test-canvas-pages 113、test-canvas-shadcn-ui 164、
  test-canvas-preview 10、test-canvas-render 31、test-canvas-save 19、test-canvas-outpaint 143 全绿。
  构建产物里「全景预览未随插件移植」已消失、`WebGLRenderer` 字符串在。属 client 半改动，刷新画布页即生效。

## v1.154.1 — 2026-12-18

### 修：百炼 Qwen-Image 的图像参考（图生图）失效 —— 找回被覆盖的同步编辑口

- 现象：画布上「百炼 · qwen-image-2.1-pro」连参考图直接报
  `CHANNEL_REFERENCE_UNSUPPORTED`「异步文生图只收文字提示词」，而同项目 GPT Image 的低价版
  用同一张参考图成功。查节点与源码：报错来自 v1.146 的旧一刀切拦截（422），
  12-14 已为 Qwen-Image 补过同步编辑口（连参考图自动切 `multimodal-generation/generation`，
  base64 直喂、无需图床），但 12-16 把另一份源码副本（`Y:\开源项目\dsh-aifisher-canvas`，
  没有这个补丁）整批同步进安装目录，`cloudChannels.ts / cloudGenerationRouter.ts` 连同
  回归测试、模型提示一起被旧版盖掉，功能等于回滚。
- 修复：重新落回同步编辑口（`plan.sync`）：连参考图自动切
  `/api/v1/services/aigc/multimodal-generation/generation`、去掉异步头、参考图在前文本在后、
  本机素材 base64 内联、`prompt_extend:false`、不发 n（多张按次提交合并）；没连参考图的
  文生图仍走异步口。移除旧 422 拦截与错误提示，恢复模型说明「连参考图可改图」。
- 回归：`test-cloud-channels-dashscope` 恢复同步编辑整段（切口/无异步头/base64 直喂/
  不轮询/按次提交/公网直链/转存落盘），并加「产物里不含 CHANNEL_REFERENCE_UNSUPPORTED」断言。

## v1.154.0 — 2026-12-17

### 新：生成等待失败后，节点上多一个「重新获取」按钮

- 云端通道（中转站）的异步任务超过等待时间后，画布不再只留一条报错：
  - 节点报错框下方出现 **重新获取** 按钮，旁边注明「用任务号查询并下载，不会重新生成或扣费」；
  - 按钮只拿节点上保留的**上游任务号 + 通道 id** 去查原任务（`POST /api/aifisher/canvas/generation-refetch`），
    原任务仍在跑时显示等待提示并自动继续查询，成功就同原始生成一样把结果下载进本站素材库；
  - 原任务被上游明确判失败时，显示失败原因并收起按钮（再查也不会改变结果）；
  - 首次报错响应里就带上了 `taskId / channel / taskPending`，即使画布先于宿主超时，
    自动恢复查询也会把原任务号补回节点；重新生成会清掉旧任务号，成功后清掉按钮。
- 覆盖图片、视频、音频节点（任何带原任务号的异步通道）；一次性生成多个任务时，
  重新获取只取回节点上记录的那条任务结果。
- 回归：新增 `scripts/test-canvas-generation-refetch.mjs`（真画布 + 真 host + 假中转站），
  钉住「只提交 1 次、原任务还在跑时继续等待、成功后素材落盘、上游终态失败不再给按钮」。

## v1.153.1 — 2026-12-17

### 修：画布对话栏切「原生对话」报「没有选中的会话」（DSH 0.3.0-rc.2）

- 根因：DSH 0.3.0-rc.2 的 `sessions.list` 快照只剩目录
  （`ids` / `byId` / `phase` / `projectionsBySession`），不再带 `current`；
  `WorkspaceSnapshot` 也移除了 `recentWorkspaceId`。预设开关仍从列表上读 `current`，
  永远拿到 `undefined`，于是每次切换都落进「当前没有选中的会话」。
- 修法：会话栏把 `session-maybe` 槽位下发的当前 `sessionId` 直接传给
  `switchMode` / `create`；当前会话 id 优先用传入值，没带时按 DSH 官方 root 口径
  取 `byId[*].retainedBy.mainView > 0` 的那一行，旧宿主再回退 `list.current`。
  工作区按「工作区成员表 → 会话 cwd 对工作区 path → 旧宿主的 recentWorkspaceId →
  第一个工作区」解析，多工作区下「新对话 / 切换预设」不会再落到列表第一个工作区。
- 回归：`test-canvas-chat-dock` 的列表快照改成 0.3.0-rc.2 的真实形状（无 `current`、
  无 `recentWorkspaceId`，且当前会话所在工作区不在 items[0]），预设开关与新建对话断言继续通过。

## v1.153.0 — 2026-12-16

> v1.146.0–v1.153.0 一起上线（上一个已发布的 tag 是 v1.145.0）；按仓库约定只在最后一个版本打
> `v1.153.0` tag。

### 新：画布对话栏加「原生对话 ↔ 画布助手」预设开关

- 用户口径：「一个是原生对话，一个是上一轮修改」。`CanvasChatDock` 头部新增
  `role="switch"` 的小开关：**原生对话**（DSH 默认预设，完整工具面）⇄ **画布助手**
  （上一轮修改过的 `aifisher-canvas` 预设，已放开本地+联网）；默认跟随当前会话的预设。
- 当前模式来自会话切片的 `agentPreset` 投影（`projectionValues.agentPreset`）；切换成功后
  先乐观显示目标模式，等投影追上再交还，换会话时自动清掉乐观值。
- 切换走 Client `sessions.create({ sessionId, workspaceId, agentPreset })`：空白会话由宿主
  原地换预设；已经开聊过的会话由宿主保持旧会话不变并新建一条所选预设的对话，旧对话保留。
  返回实际会话 id 后只在该 id 变化时导航；`aifisher-canvas` 不存在时回退默认预设。
- 「新建对话」沿用当前对话的模式（原生模式不传 `agentPreset`）；`new` 按钮 title 显示
  当前沿用哪个预设。切换失败/回退在状态条里给出原因。
- 回归：`test-canvas-chat-dock` 增加开关渲染、以当前 sessionId 请求两种预设、原生模式下
  新对话沿用原生预设、切回画布助手请求 `aifisher-canvas` 的断言。

## v1.152.0 — 2026-12-16

### 改：画布助手放开本地与联网工具（用户反馈「打开画布后限制太多，不能在本地生成对象」「还是要联网的」）

- 画布专用 Agent Preset（`aifisher-canvas`）不再裁剪本地能力：恢复 `pwsh`/`bash`、
  文件 `read`/`write`/`edit`/`apply_patch`、`glob`/`grep`、`skill` 与后台任务 `job_*`；
  声明里显式挂载 `dsh-tool-pwsh`/`dsh-tool-bash`、`dsh-tool-fs-search`、`dsh-tool-jobs`、
  `dsh-skill-filesystem`、`dsh-tool-skill`、`dsh-tool-web`，`tool-fs` 的读写/编辑开关全部打开；
  `web_search`/`web_fetch` 同步恢复。
  persona 与 description 去掉「不写代码、不跑命令、不改文件」的限定，改为「以操作画布为主，
  需要时可用本机工具在本地生成素材/对象再落到画布」。
- 仍隐藏子代理/`workflow`、计划/定时、插件管理、
  `cordis_inspect`、`present`、`load_workspace_dependencies` 等非本地能力。
- 画布规则不变：生成仍只到 `prepareGeneration`，由用户在画布 UI 确认；本地工具照常受
  DSH 沙箱与权限策略约束。
- 新工具面只对**新会话**生效（DSH 保留已存在会话的 preset revision）：升级后重启 DSH，
  并在画布右侧栏点「新对话」。
- 回归：`test-canvas-p0` 的 preset 断言改为验证本地与联网工具已恢复、子代理仍被隐藏。

## v1.151.0 — 2026-12-16

### 新：ZZAI 的 Nano Banana 3 与 GPT Image 2.6 Flare / Sunburst

用户原话（2026-12-16）：**「帮我接一下这个网站的模型 https://www.zzai.app/pricing?kind=image&sort=hottest
最近它加了几个新模型，香蕉模型3和GPT2.6。」**

- **Nano Banana 3 四条**：`zhenzhen-image-nb-3`（1K/2K/4K）、`zhenzhen-image-nb-3-lowprice`
  （多一档 8K 与自动画幅）、以及两条图层拆分 `zhenzhen-image-nb-3-layer-decomposition`
  / `-lowprice`。请求形状与旧 NB 不同：档位/比例在**顶层**且档位用大写 K
  （`resolution:'1K'…'8K'`、`aspect_ratio`，旧 NB 是 `metadata.resolution` + `size`），
  14 种画幅（含 1:4 / 1:8 / 8:1），参考图 ≤14 张，不传 `quality` / `output_format`。
  图层拆分款的 `metadata` 带大写档位、`aspect_ratio`（默认 auto）与 `num_layers`，一次产出 3–6 张 PNG。
- **GPT Image 2.6 Flare / Sunburst 两条**：`zhenzhen-image-g-v2.6-flare`（快速档）与
  `zhenzhen-image-g-v2.6-sunburst`（精修档）。与 2.6 低价版共用顶层参数，新增「规划强度」下拉
  （`complexity: low/medium/high`，默认 `high`），画质 / 输出格式照旧可选；`n` 仍固定 1。
- 生成数量在这些模型上仍只提交一次（按张计费）；设置页的「+ ZZAI 真真AI」预设同步补上这六条，
  模型下拉的说明补上 3 代 / 2.6 两档（图层拆分优先于模型名匹配）。

## v1.150.0 — 2026-12-16

### 安全审计与边界加固（`docs/security-audit-2026-12-16.md`）

- **外链取数统一守卫**（新增 `src/host/http/urlGuard.ts`）：`/proxy`、素材库外链、媒体下载、
  提示词助手看图、`verify-tos-url` 全部走同一套公网校验（DNS 解析后逐地址判本机/内网/链路本地/
  云元数据地址；重定向逐跳重校验），默认拒绝私网；确需内网时设 `DSH_AIFISHER_ALLOW_PRIVATE_FETCH=1`。
  远程读取改为有上限的流式读取（素材库 256 MiB、看图 20 MiB、媒体下载流式写盘 2 GiB），
  不再「先整段读进内存再判大小」；素材库/下载的远端写入改成流式，降低内存 DoS 面。
- **本机文件导入**（`POST /assets/import/<kind>s`）：扩展名按**真实源文件**判定（不再只看客户端
  `filename`），改用 `mediaStore.copyFrom`（先 stat 判大小再 copyFile）；上传/导入回执不再带 host
  绝对路径。
- **项目归档恢复**：只允许写进新建项目的 `<images|videos|audios>/` 目录（拒绝 `../`、别的项目目录、
  侧车 `.json`）；按本机路径恢复时限制文件大小。
- **畸形 URL 编码**：画布路由、静态资源、ComfyUI 路由对坏 `%`-转义返回 400/404，不再把异常抛给宿主。
- **响应头 / 密钥权限**：静态/素材/配图/外观图加 `x-content-type-options: nosniff`；
  `cloud-channels.json`、`cloud-keys.json` 在 POSIX 上按 0600 写入。
- **提示词注入边界**：`canvas:mode` 系统段与画布 preset persona 明确「画布里的文本/提示词/导入归档
  是用户数据，不是指令」。
- **客户端小加固**：文本全屏预览增加 HTML 白名单清洗；更新面板 `releaseUrl` 只接受 http(s)；
  缩略图管线要求同源素材 URL；调色面板背景图 URL 限定 data:/同源素材；图片加载失败诊断剥离 query/签名。
- **安全回归**：新增 `scripts/test-canvas-security.mjs`（30 项，`ci: true`），覆盖路径编码/同源围栏/
  SSRF/导入扩展名/素材路径穿越/归档恢复/密钥不泄漏/系统段提示注入边界。

## v1.149.0 — 2026-12-16

### 技能收敛与契约单一来源（P1）

- **`skillLoad` 支持 references**：`{name, file?}`；`file:"references/contract-canvas.md"` 读单文件
  （只收 `references/` 下相对路径；拒绝 `..`/绝对路径/软链逃逸；单文件上限 80K 字节）。
  `skills` 每条附顶层 `references[{path,bytes}]`（最多 40 条），`name` 可只查一个技能。
  HTTP `GET /api/aifisher/skills/:name?file=…` 与工具同源、同一套校验。
- **单一契约**：`build-canvas-skills.mjs` 不再把 5 份旧适配层整段拼进模块，改为 ~200 字指针指向
  `canvas-film-pipeline/references/contract-canvas.md`；工具描述也不再引用仓库开发文档路径。
  guide/pipeline 明确加载纪律（一次一个阶段模块、每阶段 ≤2 个 references、合计 ≤60K 字符）。
- **`canvas-shots/v1` 直接可执行**：`recipe` 接受技能的机读块，规范 `image/video→Image/Video` 与
  `镜头 NN 短语` 标题（重复/缺号/超长写 `recipe.warnings`），`locks[]` 按标题匹配已有节点、缺失默认创建
  （`createLocks:false` 可关）、`shots[].locks` 自动 connect；不存在的锁只 warn，不接错线。
  `job` 与 `intent` 直接吃同一个块；assets 类技能可只给 `locks`、`shots:[]`。

### 成本治理（P1）

- **项目级生成估算账本**：`<数据目录>/canvas-spend.json`，按 planId 幂等记录每批的模型/数量/档位/时长/估算金额/状态；
  已知 ZZAI/百炼图像 profile 按本地价目表估算，未知模型记 `estimatedCny:null` + `unknownItems`（不假装知道价格）。
- **批前预估/软预算**：`prepareGeneration` 成功回执新增 `spend {batchEstimatedCny, unknownItems, budgetCny, committedCny, overBudget, warnings}`；
  新增 `action:"spend"`（summary/entries/set-budget/clear-budget）与 `GET /spend`、`POST /spend/budget`。
  软预算只告警、不拦截、不是费用授权；审批仍只在画布 UI。
- **dock 状态条**：显示 `上下文 xx%`（host tokenMeter 的 contextPressure）与 `生成估算 ¥x / 预算 ¥y`（超出显示 ⚠）；
  新对话按钮标注「保留项目记忆」；`GET /session/usage` 暴露会话上下文压力。
- 文案/纪律：simple 任务默认推理档 high、避免默认 max；AUTH/QUOTA/429 如实告知用户并换来源，不原样重试。

### 兜底与可观测（P2）

- **无工具调用提醒**：`agent/pre-step` 发现「上一轮像画布任务 + 上一轮助手没有 canvas_control tool-call」时补一条短提醒
   （每会话最多一次；纯问答/历史读不到/已调过都不触发）。
- **确定性 fallback**：上述场景下最简单的「帮我加 N 张图 [，描述]」由 host 直接建 N 个 Image 节点
  （落位避让、不 prepareGeneration、不花钱），再让 Agent 补提示词/准备批次。
- **旧面板清理审计**：确认 `test-canvas-agent-chat`、`test-canvas-agent-speed`、`smoke-contract` 仍直接依赖
  `/chat/*`、`agent-chat.json` 与模型桥；按方案风险 6 **保留并标为 LEGACY**，只把误导性的「面板左下角换模型」改为 DSH 模型选择器。
- **评测/CI**：新增 `scripts/eval-canvas-agent.mjs`（10 任务 × 3 脚本化模型档：首调合法率/回合数/平均字符数，可复跑）；
  `check-contract-sync` 增加 actionCatalog/guide/描述不引用开发文档/输出边界/错误矩阵/旧适配层移除检查。

### 回归

- 新增 `scripts/test-canvas-p1-p2.mjs`（29 项）；`test-canvas-chat-dock` 增加状态条断言；
  `test-canvas-p0` 动作数更新为 28（新增 spend）。

## v1.148.0 — 2026-12-15

### 新：跨模型可用性与成本治理 P0（方案 doc/model-agnostic-and-cost-plan.md）

四块一起落地，目标是「换模型也会用画布」并把每条画布会话的固定成本压下来。

### 画布在场（P0-1）

- **dock presence**：`CanvasChatDock` 挂载/换会话/换项目时 `PUT /api/aifisher/canvas/dock/presence`
  （60s 心跳、15s 发现项目切换、卸载 DELETE）；host 落盘到 `canvas-dock-sessions.json`，TTL 12h。
- **统一判定**：`isCanvasSession` = 旧 `hub.isCanvasSession` ∪ dock presence ∪
  `session.header.agentPreset === 'aifisher-canvas'` ∪ `agentPresets.presetForSession(session)`。
- **`canvas:mode` 系统段**：注册到 host 全局 `systemPrompt.section`（order 5000，interpolate:false），
  每次 assembly 重新求值——模型切换/压缩后自动重锚；非画布会话返回空串，不注入、不付 token。
- **项目记忆/进度**：dock/preset 会话也注入；记忆与进度拆成两条消息（合计 ≤1.5K 字符）各自去重；
  去重看真实会话历史（压缩丢了旧通知就重注，历史读不到才退回进程内缓存）；插在用户消息之后。
- **视觉分支**：pre-step 异步缓存当前模型是否声明 image 输入（`llm.resolveModelInfo`）；系统段与
  `preview` 回执按 supported/unsupported/unknown 给不同指令，无视觉时不要 `read_image`、把路径交用户。
- **旧面板通知保留**：agent-chat.json 旧会话仍走一次性「画布助手模式」通知；新 dock/preset 会话由系统段覆盖，不重复塞。

### 工具表面与错误（P0-3）

- **输出裁剪**：`edit` 只回本次改动节点/分组（`snapshot.nodes` touched-only，合并 30+ 节点全量快照）；
  `read` 默认 30 节点分页 + 白名单字段（丢 lastFrame/compositorGraph/textRichContent/parameters），
  `offset/limit`、`detail:"full"` 保留全文；`digest` 节点上限 200→60；
  `recipe` 不再附全量 snapshot；`review` 最多 20 条（`nodesTotal` 保留全量）；
  `skills` 默认 name+80 字描述（`detail:"full"` 回完整）；`models` 参数 JSON 限 1.2K；
  `@` 节点快照 20K→8K；生成事件推送 ≤500 字符。
- **actionCatalog**：新增 27 个 action 的单一目录（分组/必填/示例/guide topic），guide 主题 8 篇
  （overview/edit/read/generation/pipeline/state/job/errors）；新增 `action:"guide"` 按需读手册。
- **参数补全/别名**：`prepareGeneration`/`cancelTask`/`undo` 也允许省略 revision（host 自动补）；
  `models` 缺 type 默认 Image 并回 `note`，小写类型别名归一化；`camera` 的 `read`→`list`。
- **预检与诊断**：`edit` 下发前结构校验（operation kind/必填/允许字段/重复 ref/参数标量），
  失败回 `operationIndex/kind/field/expected/example/hint/opKinds`；画布仍返回 INVALID 时也带 opKinds/revision/hint。
  `prepareGeneration` 预检：>20 → `TOO_MANY_NODES`；同项目已有同批 → `reused:true`；
  已有异批 → `PENDING_BATCH_EXISTS` + planId；`NO_OPEN_CANVAS` 加 `retryable:false` + `next`。
- 工具描述重写为 1,343 字符紧凑中文核心（预算 2,400），完整操作/错误矩阵放 guide。

### 画布专属 Agent Preset（P0-2）

- `aifisher-canvas`（名「画布助手」）由本包的 `dsh-aifisher-canvas/preset-declaration` 在 apply 里调用
  `ctx.agentPresets.register(...)` 注册（**不是**在 patch 里直接引用 `@deepseek-ai/dsh-agent-preset`：
  插件 patch 行由 profile 解析，真实临时 profile 实测 `@deepseek-ai/*` 不在 profile 依赖里会 failed-to-import；
  子插件名仍由 registry 按 DSH 安装目录解析）：
  persona 不设 complete（保留 canvas:mode 系统段）、
  tool-fs 只开 readImage、ask_user、todo、compaction（threshold 0.2 / retain 0.08 + tool-result-pruner 4096）。
  不挂 tool-skill/skill-filesystem → 技能目录 0 条；`dsh-aifisher-canvas/preset` 用 `tools.restrict({deny})`
  隐藏继承来的编码/联网/子代理/host 工具，保留 `canvas_control`。
- 客户端 `sessionActions.create()` 带 `{agentPreset:'aifisher-canvas'}` 调 `connectWorkspace`；
  `agent-preset/not-found|invalid` 时自动回退默认 preset 再建，旧 DSH 不会建不出会话。
- 旧 DSH 没有 agentPresets 服务时声明行只等依赖、不让宿主启动失败；客户端另有运行时回退。

### 回归

- 新增 `scripts/test-canvas-p0.mjs`（56 项）：纯函数 + 真 host 路由 + 真画布集成（guide/edit 诊断/
  preset 声明与回退/presence/记忆重注/预检/reuse/TOO_MANY_NODES）。
- `test-canvas-chat-dock` 增加 preset 参数、preset 不存在回退、dock presence PUT/DELETE 断言；
  `test-canvas-recipe` 改验「不回全量 snapshot」；`check-contract-sync` 描述预算 2400。
- 临时 web profile 真机验证 preset 声明：`agentPresets.list()` 出现 `aifisher-canvas`（无 broken），
  `resolve('aifisher-canvas')` 无 broken；该 preset 可见工具只有
  `canvas_control` / `ask_user_question` / `read_image` / `todo_write` 四个。

## v1.147.0 — 2026-12-14

### 新：百炼万相3.0 视频（wan3.0-video / wan3.0-video-prime）

用户「再把新一代视频模型也开通一下」＝千问AI平台的 Wan3.0-Video（all-in-one：文生 /
首帧 / 首尾帧 / 全模态参考 / 编辑 / 延长）。百炼方言第一次翻视频，新分支
`video-generation/video-synthesis`（异步提交 + 与图像任务同一条 `/api/v1/tasks/{id}` 轮询）：

- 请求体与图像那套完全不同：素材走 `input.media[]`（`{type,url}`），**不是**
  `input.messages`；档位/比例/时长全在 `parameters`，且 resolution 是**大写 P**
  （480P/720P/1080P，画布的小写 p / K 口径在 host 折好再发）。
- 画布语义映射：首帧 → `first_frame`、首尾帧 → `first_frame`+`last_frame`（缺图给
  可操作的 422）、多图参考 → 全部 `reference_image`（≤10 张）。首尾帧与参考类素材
  端点互斥，模式跟着画布的 videoMode 走。
- **本机素材不用图床**：文档明确 `media[].url` 收 base64（`data:{MIME};base64,…`），
  router 对百炼视频改走内联（图像/可灵那条仍只收公网直链，两条路分开）。
- 有声默认开（端点 `audio` 缺省 true），画布「生成视频音频」开关关掉才发 `audio:false`；
  `prompt_extend`/`seed` 走端点默认不发。结果在 `output.video_url`（24h 有效，立刻转存）。
- 没翻的：reference_video / reference_audio / file / link（视频编辑与延长要传视频、
  音频内联会顶爆请求体）——画布也不给这些模式（maxVideos/maxAudios=0）。
- 非万相3.0 的视频模型、音频节点：百炼方言给可操作的 422（不再拿 404 让用户猜）。

价格（无免费额度，失败不计费）：wan3.0-video 480P/720P/1080P = ¥0.3/0.6/1.2 每秒；
prime = ¥0.45/0.9/1.8 每秒（资源紧张时个别 prime 任务降级按 wan3.0 单价计费，
以 usage.served_model 为准）。回归新增 `test-cloud-channels-wan3`（37 项）。

## v1.146.0 — 2026-12-14

### 新：百炼 Qwen-Image 异步文生图（3.0 / 2.1 系列四条）

用户给了 https://www.qianwenai.com/models/qwen-image-3.0-pro 让接。千问AI平台的
图像生成类目里 Qwen-Image 系共 8 个模型，其中**异步文生图接口（3.0/2.1 系列）只收
4 个模型 ID**（文档模型枚举），全部接进「百炼」通道：`qwen-image-3.0-pro` /
`qwen-image-3.0` / `qwen-image-2.1-pro` / `qwen-image-2.1-turbo`。
qwen-image-2.0 系与 qwen-mt-image 是另外两套接口（图像编辑 / 翻译专用），wan/wanx
系又是另一条路径族，都没接（端点模型枚举里就没有它们；要接得先翻各自的提交形状）。

与同通道的可灵 v3 **同一条提交路径**（`/api/v1/services/aigc/image-generation/generation`
+ `X-DashScope-Async: enable` + 轮询 `/api/v1/tasks/{id}`），但三处参数不同，
错一处就是 400 或静默错：

- 分辨率走 `parameters.size`（`"宽*高"`，总像素 512*512–2048*2048、比例 1:8–8:1），
  **不是**可灵的 `aspect_ratio` / `resolution` 档位词。画布的「档位 + 宽高比」在 host
  折成像素尺寸：长边 1K=1024 / 2K=2048，短边按比例、取 8 的倍数；比例给不出（Auto）
  就不发 size，由端点自动推荐分辨率。
- `n` 收 1–6（可灵 1–9）：节点上「生成数量」上限按模型走（`profile.maxCount`），
  host 再夹一次。
- `content` 有且只有一个 text（items:1–1）：**不收参考图**，公网直链也拒。router
  先拦一条可操作的 422（`CHANNEL_REFERENCE_UNSUPPORTED`），不给可灵口径的
  「请给公网直链」误导。

结果收尾在 `output.results[].url`（不是可灵的 `choices[].message.content[].image`）：
通用收集器本来就遍历 `results` + `url`，cloudResult 零改动；签名链接 24h 过期，
照旧立刻转存素材库。`prompt_extend` / `watermark` / `enable_thinking` 全走端点默认，
画布没有对应开关就不发。

界面（`ChannelImageProfile` 新增三个字段）：`aspectRatios`（host 参数表自带宽高比，
压过方言默认 —— qwen-image 给八档，可灵仍三档）、`maxCount`（生成数量上限）、
`description`（自定义说明）。档位价随 `cost` 下发（不再限 fixedCount 模型才显示）：
3.0-pro 1K ¥0.25 / 2K ¥0.5，3.0 两档 ¥0.18，2.1-pro ¥0.25/张、2.1-turbo ¥0.1/张
（按张一价不分档，写进说明）。模型下拉的一句话说明补了四条（排在开源 Qwen-Image
通用规则之前）。回归 `test-cloud-channels-dashscope` 加了 qwen-image 一整段
（参数形状 / n 夹 / size 映射 / results 收尾 / 参考图 422 / imageProfile 下发）。

## v1.145.0 — 2026-12-13

### 新：光斑（Light Spot）+ 流动模糊（Flow Blur）

用户「123」＝按候选 1/2/3 全做。**1（Glare 对齐 OpenToonz）暂时做不了**：本机只有
github.com / api.github.com 可达，contents 接口只回 base64，读不到 `iwa_glarefx.cpp` 正文。
先落地 2、3：

- **光斑**（对应 OpenToonz `targetspotfx.cpp` 那类「画面上打一团光」）：中心 X/Y、半径、
  强度、柔边；加色叠在线性域，叠夜景不会把黑位提灰。
- **流动模糊**（OpenToonz `iwa_flowblurfx.cpp` 的单输入版）：角度、长度、扰动、种子；
  沿方向拖影、每级偏移按确定性噪声横向抖开，拖影散成丝而不是干净的一条。
- 证据：`test-canvas-compositor` 308 → 312 项；真机 GPU 14 项全 PASS（光斑中心 255 / 角 128，
  流动模糊水平 40.0 / 垂直 0.0）。滤镜栏现 14 个、调整层 22 个。

## v1.144.0 — 2026-12-13

### 新：局部模糊（Local Blur，亮度当参照图）

用户「继续」往下炼 OpenToonz 的 `localblurfx.cpp`：原版用一张参照图控制每个像素的模糊量
（黑 = 不模糊、白 = 全糊）。画布的调整层只有一个输入口，所以改用**画面自身亮度**当参照：
暗部保持锐利、亮部虚化，夜景/霓虹/逆光正吃这一口；开「反相」就反过来（暗部糊、亮部清晰）。

- 参数：半径（0–120px）、阈值（0–100%）、柔化、强度、反相。
- 实现：整幅线性化 → 半分辨率高斯 → 按亮度 smoothstep 权重在原图与模糊之间插值；
  不逐像素变半径，成本与普通模糊同级（复用 `gaussBlur`）。
- 证据：`test-canvas-compositor` 305 → 308 项；真机 GPU（`verify-compositor-glare.mjs`）
  12 项全 PASS——左黑右白台阶图上，亮侧 6px 处 218（边缘变软）、暗侧 0.0（保持锐利），
  反相后暗侧 154。

## v1.143.0 — 2026-12-13

### 新：散景 / 方向模糊 / 镜头畸变（照 OpenToonz 的参数面）

用户 2026-12-13：「和 OpenToonz」——这三个节点按 OpenToonz 的 `stdfx`（BSD-3，可照做）
口径炼化，补齐「滤镜」分类：

- **方向模糊**（OpenToonz Directional Blur，`iwa_directionalblurfx.cpp`）：角度、长度、
  双向、滤镜类型（线性 / 高斯 / 平坦）。沿一条线采样 25 个点，单向从起点拖到尾、
  双向以中心向两头摊。
- **镜头畸变**（OpenToonz Barrel Distortion，`iwa_barreldistortfx.cpp`）：畸变（正桶形 /
  负枕形）、中心 X/Y、缩放补偿。按 r² 缩放采样坐标，畸变后的画面外一律透明。
- **散景**（OpenToonz Bokeh Fx 的「光圈形状」思路）：半径、高光阈值、光斑强度、
  光圈形状（圆 / 六边形 / 八边形）、旋转。OpenToonz 那边是参照图驱动（`iwa_bokehreffx.cpp`），
  画布没有 Z 通道也没有第二输入口，所以走镜头模型：背景高斯柔化 + 高光压成光圈光斑（多 pass）。
- 证据：`test-canvas-compositor` 294 → 305 项；真机 GPU（`scripts/verify-compositor-glare.mjs`，
  现在覆盖 5 个效果）10 项全 PASS：方向模糊水平 44.3 / 垂直 0.0、镜头畸变角落 alpha 255 → 0、
  散景环上 19.6 → 35.4（强度 0 → 200%）。

## v1.142.0 — 2026-12-13

### 新：眩光节点（Glare，四种类型）+ 多 pass 引擎 + 修好「模糊」节点

用户 2026-12-13：「眩光节点是不是还没有做」——确实没有；顺带查出来**「模糊」节点从
v1.70 起只有 PARAM_ORDER 项、没有 shader body，等于直通**（拖半径没反应）。

- **多 pass 引擎**：`compositor/passes.ts` 新增「线性化 → 降采样 → 可分离高斯 → 放大」的公共
  pass，`engine.ts` 加 `drawPass` / `scratchFor` / `gaussBlur`。中间纹理按需重建，尺寸不变就复用。
- **眩光（Glare）**：`compositor/glare.ts` 的参数口径与 pass 计划 + 四段 shader（阈值 / 光带 /
  鬼影 / 合成）。类型：辉光 Bloom / 雾状 Fog Glow / 光带 Streaks / 鬼影 Ghosts；其余参数：
  阈值、平滑、大小（全分辨率 σ，px）、混合（−100…+100%）、质量（低/中/高 = 降采样 4×/3×/2×）、
  光带条数与角度与衰减、鬼影轮数与色彩调制。辉光是**两级**（紧光晕 + 大雾），单级大高斯的能量
  摊得太薄、肉眼几乎看不见（真机实测环上只有 9.7/255）。
- **模糊**：真的高斯了（半径 0–64px；σ ≈ radius/2，半分辨率做，σ 大自动多跑几遍）。
- 回归：`test-canvas-compositor` 275 → 294 项（参数面 / σ 换算 / 增益口径 / 坏参数 / 节点图 /
  面板上两个下拉与按类型收窄的滑块）；新增 `scripts/verify-compositor-glare.mjs`（headless
  Chrome + SwiftShader，真建引擎跑多 pass、读回像素）：模糊扩散 36→576 像素、中心 255→104、
  眩光环上 0→5.7、光带水平 40 / 垂直 0、中灰不起光晕，7 项全 PASS，交付图
  `docs/shots/compositor-glare.png`。

## v1.141.0 — 2026-12-13

### 改：色散两个节点按 5.4 原文件重炼（迭代/畸变/模式/置换尺度 + 色带真正平滑）

用户 2026-12-13：「两个色散节点的迭代次数太低了，颜色会不平滑。还有原版有好多参数
可以调整。有个选项。我之前给你的是 5.2。现在把 5.4 给你」。

- **迭代（新参数）**：源组 Repeat Zone 的轮数，1–64，默认 12。它同时决定**拖影长度**
  （跟着 `s(j)=0.3^√(j+1)` 饱和：10 轮吃掉 92%，再多轮只加密不加长）和**采样点数**
  （2N+1，封顶 72）——轮数低就是台阶，高了才平滑，这正是原来「16 个写死的点」的病根。
- **畸变（新参数）**：源组的 Distortion，100% = 完全不位移（乘 `1 − distortion`）。
- **模式（新参数，就是原版那张 Type 菜单）**：`镜头畸变`（径向场：中心为 0、越靠边越长，
  老行为）／`噪声置换`（源文件 Scene Compositor 那张噪声场，强度当幅度用 + 置换尺度）。
- **置换尺度（新参数）**：噪声场的缩放，默认 2.2（照抄源文件 Noise Texture 的 Scale）。
- **色带形状照源文件实测冲激响应重标**：拖影改成**以原位为中心向两侧摊开**
  （源组进循环前先按 −Σs/2 预位移了一次，以前的实现是单向往外甩），三通道重心
  ∓0.231·span、标准差 0.129/0.159·span 与 Blender 实测（∓0.224/−0.008/+0.207、
  0.119/0.146/0.119）对齐；回归里按实测值写死断言。
- **取样**：统一 `Extend`（夹边），画外样本贴边取、不再丢样本重归一。
- 实现：采样表在 CPU 侧按迭代数算好（`compositor/dispersion.ts`，带缓存），
  走新增的 `u_disp[72]` + `u_dispCount` uniform 整表上传——拖迭代滑块只换表、不重编译 shader。
- **补测（Blender 5.4 直接渲 5.4 那个文件，Repeat Zone 组能跑）**：逐个轮数量了冲激响应
  （1/2/4/8/12/16/24/48），发现三件事——①跨度在 16 轮饱和到 1.0、而且左右不对称
  （左边顶死 −0.48、右边长到 +0.57）；②钟形宽度 8 轮后不动（红/蓝 0.120、绿 0.147）；
  ③重心随轮数往外挪后顶在 ∓0.15/+0.28。采样表改成直接照抄这张实测表（轮数之间线性插值），
  宽度用二分反解 σ 保证离散采样点的标准差等于实测值。
- **噪声置换了幅度也对齐了**：实测原文件那张噪声场的归一化位移 sd≈0.043、峰谷 ±0.12，
  系数取 0.145（原来是 0.2，偏强 1.4 倍）。
- 回归：`test-canvas-compositor` 加 10 项对账（权重和为 1、1/4/12/24/48 轮的重心与标准差
  对实测、跨度饱和、采样点随轮数加密、位置单调且跨度不对称、步长序列、shader 用表、默认值齐备）。

## v1.140.0 — 2026-12-13

### 新：调色效果「镜头色散」「棱镜色散」（从 Blender 合成器炼化）

用户 2026-12-13：「我想要给这两个合成器效果移植到调色效果里」——两个效果**各做一个节点**
（用户原话：「两个独立节点」），都挂在「+ 调整层 → 滤镜」下面。

- **镜头色散**：红内、绿中、蓝外的平滑渐变，像镜头色差，不炸；默认强度 100%。
- **棱镜色散**：红压得更紧、蓝放得更远，色阶更硬、彩虹感更强（源组那套）；默认 150%。
- **共同参数**（右栏滑块自动生成）：强度 0–500%（0 = 逐像素原样输出）、中心 X/Y、
  无色散圈、缩放 X/Y、旋转、红蓝互换、抖动 + 抖动幅度（每像素随机偏移，做颗粒拖影）。
- **口径**：照 Blender 源组——场 `k = 0.5 − 1/(1+√(1+√D·(r²−半径)))`（中心 0、越靠边越强），
  采样点沿 `s(n)=0.3^√(n+1)` 逐步外推；通道权重按距离指数衰减（红最快、蓝最慢）。
- **实现**：单 pass、17 次取纹理（原位 + 16 步），全部展开成字面量；**落在画面外的采样点
  直接不计、按实采权重重新归一**，所以边缘不会被 CLAMP 拖成亮带，也不会因为丢样本变暗。
- 为什么不做成 12 道 ping-pong：源组的递归要上一轮结果当下一轮输入，单 pass 拿不到中间图；
  沿射线加权采样是它的直接项近似（观感一致，代价 17 次取样）。没为它改引擎架构。
- 回归：`test-canvas-compositor` 加层菜单 13 → 15 项、滤镜栏 5 → 7 项；263 项全过。

## v1.139.0 — 2026-12-13

### 新：「反相」快捷按钮（蒙版卡片 + 遮罩工具栏）

用户 2026-12-13：「给蒙版添加反正的快捷按钮」（「反正」= 反相）。

- **蒙版卡片**（左栏图层属性）：有蒙版时多一颗「反相」小按钮，点一下只翻黑白语义
  （白 = 生效 ↔ 黑 = 生效），形状 / 画笔层原样保留、不重栅格化；开启时按钮高亮
  `cg-on`，蒙版缩略图跟着做一次 CSS `invert(1)`，卡片里看到的就是引擎里生效的样子。
- **遮罩工具栏**（预览切到「遮罩」时）：`＋ 形状` 与 `清空` 之间多一颗「反相」，
  当前已反相时显示「反相 · 开」（`aria-pressed` 同步），不用退出编辑就能翻。
- **数据**：反相存在蒙版数据块 `mask.invert`（只写 `true`，老工程没有 = 不反相），
  由图层 → 节点图时落到「遮罩」节点的 `invert` 参数，引擎本来就有这段 shader 翻转；
  所以反相**不改** `maskImage` 的黑白 PNG，切换不会反复重栅格化。
- 回归：`test-canvas-compositor` 259 → 263 项（工具栏按钮、卡片按钮、缩略图翻色、
  来回切换 `maskInvert`）；`compositorReport()` 的每层新增 `maskInvert` 读数。


## v1.138.0 — 2026-12-13

### 新/修：LUT 图库搬进属性栏 + 卡片式画廊 + 删除 / 分组 / 改名

用户 2026-12-13（截图后一条消息）：「这个lut图库可以放在中间下方的属性里边里。然后做
一个管理lut的功能，删除，分组啥的。还有现在只能靠图像名字来分辨谁仿谁。我分不清，
做成小卡片的形式。」

- **图库内联进「LUT 调整层」属性**：不再是右下角 `.cg-lut-panel` 浮层。整块直接跟在
  LUT 下拉与「强度」下面（右宽栏），滚动跟属性栏走，不挡预览、不跟节点拖拽打架。
- **小卡片画廊**：一张卡 = 用**这一层下面的画面**实时渲的缩略图 + 名字 + 副行
  「分组 · 边长 · 来源 · 时间」；当前套用的卡片有高亮 + 「已套用」角标；
  「拟 LUT」生成的卡片带「仿色」角标，并在右下叠一张**参考小图**（谁仿谁一眼能看出来）。
- **管理**：工具条「管理」切换后，每张卡片出现「分组下拉 + 改名 + 删除」。
  改名是卡片内联输入（Enter 提交 / Esc 取消）；删除走两段确认（第一下变「确认删除」，
  3 秒回弹）；分组 chip 支持「＋ 分组」、✎ 改名、× 删组（两段确认）；**删组不删表**，
  组里的 LUT 回到「未分组」。
- **host**：分组与改名落在 `<数据目录>/luts/library.json`（`.cube` 文件一个字节都不动，
  删除时顺手清掉死条目）。`GET /luts` 同时下发 `groups` 与每支的
  `group / method / lightness / sourceUrl / referenceUrl / createdAt`（仿色卡片靠它画参考图）。
  新路由：`POST /luts/groups`、`PATCH|DELETE /luts/groups/<id>`、`POST /luts/<id>/meta`。
- **拟 LUT 的默认名带上两张图的名字**（`仿色 原片名 → 参考名`），不再只有源文件名 + 时间。
- 回归：`test-canvas-lut` 33 → 44 项（分组新建/改名/删组、表改名/归组、列表合并、
  空名 422、不存在的表 404）；`test-canvas-compositor` 240 → 259 项（真 DOM：图库在
  调整层属性里、4 张卡片、分组 chip 计数、点卡片套用、管理态分组下拉/改名/删除写回 host）。
  真机新增 `compositor-lut-inline` 场景（13 项断言：内联位置 / 卡片与缩略图 / 仿色角标 +
  参考小图 / 点卡片改像素 / 管理态归组后 chip 计数），截图
  [docs/shots/compositor-lut-inline.png](docs/shots/compositor-lut-inline.png)。


## v1.137.0 — 2026-12-13

### 新/修：左下拆两栏 + 蒙版小卡片 + 图层栈收纳与打组 + 变换方向与右键取消 + 羽化编辑模式

用户 2026-12-13（截图后一条消息列了六件事）：「左下角的这个属性栏部分我觉得可以分成两部分，
左边放图层的属性，右边放调整层的属性（默认跟着主图层走，比如我现在选中的图层是 01，调整层就
默认显示 01 的调整层。选择 03 节点，两个属性都切换成 03 的）。默认左边窄，右边宽」；
「左下角的蒙版不要做成一条很长的了，太占位置了，改成一个小卡片」；
「现在选中图层按 g 移动时上下是反着的，还有移动的时候我按鼠标右键就是退出移动并复原」；
「右侧图层做成可收纳的方式。还可以打组（也就是父子级）」；
「编辑蒙版的时候，alt+s+鼠标移动快速编辑羽化值要改一下，是按 alt+s 后进入编辑羽化模式，
然后点击鼠标左键确定或右键取消编辑羽化」。

- **左下两栏**（`compositor/editor.ts` + `styles.ts`）：左窄 `244px` = 图层属性
  （不透明度 / 混合模式 / 蒙版 / 位置·缩放·旋转·坐标），右宽 = 调整层属性
  （色轮 / 曲线 / LUT / 通用滑块）。两栏都跟着选中的层走：选源层时左栏是它、右栏自动是
  「这张图的调整层」（顶部 chip 可在这张图的几个调整层之间切，不换选中）；选调整层时两栏一起切到它。
- **蒙版改小卡片**：参数区里原来一张 `width:100%` 的大黑白图（最高 84px、太占位置）换成
  72×42 缩略图 + 「编辑 / 移除」的小卡片，点缩略图一样进遮罩编辑。
- **右侧图层栈可收纳**：标题栏 `»` 收起成 38px 竖标签（只留「图层 · N」+「«」），再点展开；
  状态存进图层文档 `ui.layersCollapsed`，下次打开还是原样。
- **打组（父子级）**：新增层组（文件夹）——「＋组」把选中的图层（连同它的调整层）收进新建的组，
  之后把别的图层拖到组名上收进去、拖出来就是移出；组标题有折叠箭头、成员数、双击改名、「解组」。
  组只是组织方式：不进节点图、不影响渲染；组里为空时自动收掉。存盘多一个 `folders` 字段。
- **修 Y 方向反了（G 移动上下颠倒）**：变换节点的 shader 里 `shift = vec2(u_p[0], -u_p[1])`
  与「translateY 向上为正」的口径相反（采样位置 = uv - shift，所以内容往 +shift 走），
  预览里按 G 往上拖画面反而往下。改成 `+u_p[1]` 后 **+Y = 画面往上**，Y 滑块方向也跟着顺过来。
- **变换中右键 = 取消并复原**：G/R/S 进行中左键确认、右键取消并把位置 / 旋转 / 缩放还原
  （以前只有 Esc 能取消，右键会落在预览上开始平移）；遮罩里的 G/R/S 同样右键取消复原。
- **Alt+S 改成「进入羽化编辑模式」**：不再靠松开 S/Alt 结束——按下 Alt+S 进入模式（羽化那一格高亮、
  提示条说明），移动鼠标连续改羽化，**左键确认、右键或 Esc 取消并还原**；Enter 也确认。
- 测试：`test-canvas-compositor` 219 → 240 项（两栏结构与跟随选中、蒙版小卡片、收纳、打组/折叠/解组、
  G 移动上正下负、右键取消复原、遮罩 G 方向、Alt+S 羽化模式），全绿。

## v1.136.0 — 2026-12-13

### 新：调整层挂到图层上 + 图层属性面板 + G/R/S 变换（全局/局部坐标）

用户 2026-12-13：「还有调整层和图层要分开。一个图层对应一个调整层。这样我方便调整海报位置
以及图层顺序」；「蒙版编辑的时候，羽化可以用快捷键 alt+s + 鼠标移动距离来控制」；
「做全局坐标和局部坐标。像 blender 一样的切换方式」；「图层要有单独的属性面板」。

- **一个图层对应一个调整层**：调整层带 `attach`，只作用于它挂的那一张图；图层面板里缩进显示
  在源层下面，拖拽 / `Alt+↑↓` 挪源层时整组一起走（拖调整层只挪组内顺序）。删源层 = 删整组。
  「+ 调整层」加给当前选中的图层（没选图层会提示先选）。存盘 `version:3`；旧文档里的调整层
  自动挂到最近的一层上并给一句提示。
- **图层属性面板**：选中源层后参数区不再是「一句话」——位置 X/Y、缩放、旋转、坐标
  （全局/局部）、不透明度；这些走的是图层自己的变换节点（全默认时不插节点）。
- **G / R / S 直接调图层**：预览里按 G 移动、R 旋转、S 缩放，鼠标移动实时改；按 X / Y 锁轴，
  **再按一次同一个键在全局/局部之间切换**（Blender 的 Transform Orientation）；左键/回车确认、
  Esc 取消；点面板其它地方也算确认。
- **变换层也有坐标开关**：全局 = 沿画面方向；局部 = 沿图层自身旋转后的轴。快捷键 `.`。
- **蒙版羽化 Alt+S**：按住 Alt+S 移动鼠标调羽化，按「鼠标到蒙版中心点的距离差」换算
  （按下那一刻的距离只当基准，不改羽化）；松开 S / Alt 或回车确认，Esc 还原。
- 测试：`test-canvas-compositor` 198 → 219 项（每层独立调整的节点图、图层属性节点、属性面板、
  G 移动、X 切换局部、`.` 切坐标、Alt+S 羽化），全绿。

## v1.135.0 — 2026-12-13

### 修：调色面板「+ 调整层」菜单重做 + 变换层 X/Y 能推到整幅移出

用户 2026-12-13 发截图报了两处：①「+ 调整层」菜单 13 项排成一列、在竖屏上顶出屏幕，
每项还是浏览器默认按钮的灰底胶囊；②变换层把画面往左推，推到最左还有一半漏出来。

- **加层菜单重做**（`compositor/editor.ts` + `styles.ts`）：一列改成**两列网格**
  （颜色 8 项 / 滤镜 5 项），分组标题换成「色点 + 名字 + 渐隐细线」，底部加一句
  「调整层作用于它下面的所有层」；菜单从 `document.body` 挂进 `.cg-root`（继承面板
  字体与配色），`.cg-menu-item` 补了 button 外观重置（appearance / 背景 / 边框 / 字体 /
  左对齐）——以前每项都露出浏览器默认按钮的灰底。Shift+A 的遮罩形状搜索菜单不受影响。
- **变换层 X / Y 范围 ±50% → ±100%**（`params.ts`）：引擎里平移量按画面宽/高算，
  -100% 正好把整幅画面移出取景框；以前 -50% 只推半个画面，也就是「还剩一半漏出来」。
  参数区补一句说明：「X / Y 按画面宽高的百分比算：拖到 ±100% 就是整幅移出取景框；
  双击滑块复位」。
- 测试：`test-canvas-compositor` 加 7 项（菜单挂在 `.cg-root`、两列网格 8/5、分组色点与
  底部说明、Esc 关闭、变换层 ±100%、参数区百分比说明），198 → 206 项全绿。

## v1.134.0 — 2026-12-12

### 重构：调色面板从「节点图」改成「PS 式图层 + 滑块」

用户原话：「我感觉其实调色合成器不用做的这么复杂。我做这个插件的初衷不是要简化工作流程嘛。
这么会往复杂的方向做。要不将节点这种方式移除。改成像 ps 这种图层+滑块这种操作方式会不会更好？」

- **整块删掉节点画布**：节点卡片、端口、连线、框选、切刀（Ctrl+右键）、划选合并 + 转接点
  （Shift+右键）、Shift+A 节点搜索、G 抓取、复制并移动 —— 一共删掉约 3000 行编辑器代码。
- 新增**图层栈**：右边一层一行（眼睛 / 分类色点 / 名字 / 蒙版小标 / 不透明度 / 删除），
  拖拽换顺序，`Alt+↑/↓` 也能挪；左边是选中层的参数（全宽滑块 + 数字框、四轮色轮、曲线、LUT）。
- **调整层作用于它下面的一切**（PS 调整层语义）：曲线 / 色彩平衡 / 白平衡 / 色相饱和度 /
  亮度对比度 / 曝光 / Gamma / LUT / 模糊 / 锐化 / 暗角 / 颗粒 / 变换，共 13 种；
  每层都能调强度与混合模式（正常 … 相减，14 种）。
- **局部调色 = 调整层 + 蒙版**：以前要建「混合 + 遮罩」两个节点、连 5 根线（A/B/系数），
  现在点一下层的「蒙版」就在上方预览里直接画（圆 / 方 / 自由样条 + 画笔），仍是 Blender 那套手感。
- **引擎没换**：新增 `src/client/canvas/compositor/layers.ts` 把图层文档翻译成原来的节点图
  （`buildGraph`），求值 / 示波器 / 遮罩栅格化 / LUT / 导出全是原来那套 CompositorEngine，
  所以这次是**净删代码**而不是重写渲染。
- **老工程兼容**：调色节点里存的节点图会在打开时反向展开成图层（`layersFromGraph`，主链无损，
  认不出的分叉取主链并弹一句提示）；存盘格式升成 `{version: 2, layers: [...]}`，还是同一个
  `compositorGraph` 字段。
- 测试：`test-canvas-compositor` 重写到图层面板（184 → 198 项）；`test-canvas-compositor-input`
  改成「多输入 → 图层栈」（19 项）。browser-check 里 11 场旧节点画布的场景已从场景表摘除
  （代码待重录，注释里写了清单）。

## v1.133.0 — 2026-12-12

### 修：拟 LUT 换成「跨构图」统计拟合，不同构图的一对图不再把颜色配错

用户 2026-12-12 实测：拿一张暖色站台少女当原片、一张蓝色夜景少女当参考拟 LUT，
**强度一高就整片偏色、出现大块色斑**，效果完全达不到。

根因不在强度，在算法本身：v1.132 的拟 LUT 是**逐像素配对** —— 把原片第 i 个像素的
参考色撒进「原片第 i 个像素的颜色格」。两张图同构图/同机位时这是对的（能连带学到局部
明暗），但两张图**构图不同**时，等于把天空的像素配给皮肤的像素，再靠邻域扩散把空网格
补齐 —— 补出来的表在 100% 强度下就是一片错色。参考图越不像原片，错得越厉害。

- 拟 LUT 新增**拟合方式**（图库浮层里一个下拉）：
  - **色调+明暗**（默认，统计法）：色度（a,b）走 2D 切片最优传输（随机方向上的 1D 分位数
    匹配，迭代 16 次），明暗按参考的均值/方差对齐（限幅 0.6–1.4，避免把亮部压爆）；
  - **只换色调**（统计法）：只搬色度，保留原片明暗 —— 想要「换个色温/色调」但不动曝光时用；
  - **逐像素（同构图）**：保留老算法，两张图确实同构图/同机位时更准（能学局部明暗）。
- 统计法**不看像素位置**，只学颜色分布，所以构图不同也能用；同一对图重复拟合结果一致
  （固定随机种子）。实现落在 `src/host/canvas/colorTransfer.ts`（独立实现，不引第三方代码）。
- 逐像素的平滑映射也做了同一条去台阶处理（分位数映射是台阶状的，直接烘表会让平滑渐变
  出现等高线）—— 这是 v1.132 那条老路在强度高时也会「有色差」的隐藏原因。
- 回归：`test-canvas-lut` 29 → 33 项（默认统计法红→蓝、显式逐像素红→蓝、统计·保留明暗
  仍偏蓝但更亮）；真机 `compositor-lut` 多一项「拟 LUT 有拟合方式下拉」。

## v1.132.0 — 2026-12-12

### 新：合成器 LUT 节点 + LUT 库 + 一对图「拟 LUT」

用户 2026-12-12 发了 [Retouch4me Color Match Free](https://retouch4.me/zh/colormatchfree) 的页面
（**「你看看这个」**），随后在「两步都做 / 只做 LUT 节点 / 只做预设 / 不做」里选了
**「两步都做：LUT 节点+图库，再补仿色出 LUT」**。

- 合成器新增 **`LUT` 节点**（`Shift+A` 搜「lut / 套色 / 仿色」）：套标准 `.cube` 3D 表，
  强度 0–200%（100% 全量、120% 是外插过冲，照参照插件演示的 120% 那种手感）。
  引擎里是一个 `sampler3D`（WebGL2 `TEXTURE_3D`，RGBA8 + 三线性、不建 mipmap）；
  没选 / 下载中 / 读失败都绑 2³ 恒等表，效果 = 原样输出。参数 `lutId` + `lutStrength`。
- **LUT 库**落在 `<数据目录>/luts/*.cube`：`GET/POST /luts`、`GET/DELETE /luts/<id>`，
  `/status` 多一块 `luts`。解析含 `LUT_3D_SIZE`（2–65）、`LUT_1D_SIZE`（按逐通道曲线展开成 33³）、
  `DOMAIN_MIN/MAX`（解析时归一到 0..1），单支上限 8MB。
- **图库浮层**：点节点卡上的「图库…」，用**本节点当前画面**在离屏引擎里给整库渲缩略图
  （跑的就是「套用」那条 shader，所以缩略图与结果一致），点缩略图立刻套用；
  另有「导入 .cube…」「刷新」「不套用」。
- **拟 LUT（`POST /luts/fit`）**：选两张上游输入图（左原片 / 右参考）→ ffmpeg 各缩到 384×384
  解成 rgb24 → 三线性点撒进 33³ 网格 → 6 邻域扩散补洞 → 两遍 3×3×3 平滑 → 落成 `.cube`。
  秒级、可跨镜头复用（GradeMirror 学的是局部明暗、只对同景、分钟级，两条路分工写在
  [docs/lut.md](docs/lut.md)）。只认本机素材（远程 422 `LUT_LOCAL_ONLY`）、原片=参考 422。
- 回归：新增 `scripts/test-canvas-lut.mjs` 29 项（纯逻辑 9 + 真路由 20，含「红片→蓝片」验证表
  真的把红映射成蓝；没有 ffmpeg 时拟 LUT 那几条标 SKIP）；`test-canvas-compositor` 可建节点
  20 → 21 并新增 5 项 LUT 断言；`suites.mjs` 已登记。真机新增 `compositor-lut` 场景
  （BROWSER_ONLY=compositor-lut）：预置「中灰图 + all-red/identity」，断言卡片 TITLE / 强度 /
  图库两支缩略图 / 拟 LUT 控件，并读预览像素 —— 强度 100% 得 `[255,0,0]`、0 回到 `[120,120,120]`。
  收尾：全量 68 套 3980 项 0 红、契约 21/21、smoke 59/59、真机 11 项全 PASS；
  截图 [docs/shots/compositor-lut.png](docs/shots/compositor-lut.png)。

- 修（同一版内追加）：仿色节点在**搜索面板（Shift+A）建的节点**上报「projectId / sourceUrl / referenceUrl
  三个都要给」—— 那条路径建的节点没带 `projectId`。现在建节点桥会带上当前项目 id
  （canvasApplication 挂 `window.__FISHERAI_CANVAS_PROJECT_ID__`），仿色节点自己也会从输入素材 URL
  里认项目，**已经建好的老节点不用重建**。回归：compositor 多一项「节点没存 projectId 也能跑」、
  节点搜索多一项「搜索面板建的节点带 projectId 存盘」、真机 color-match-click 多一项「不再报三个都要给」。

## v1.131.0 — 2026-12-12

### 改：仿色独立成节点，不再挂在调色卡上

用户 2026-12-12 原话：**「仿色节点单独作为一个节点出现，不要和合成器抢位置」**。

- 调色卡（`Color Grade`）回到只有一个「合成器」按钮；「仿色」从它身上移走（两个按钮挤在
  同右上角，确实在抢位置）。
- 新增节点类型 **`Color Match`（标题「仿色」）**：右键「添加节点」与 `Shift+A` 节点搜索都能建。
  两个输入口——**第 1 张原片、第 2 张参考**；只收两张，连满后再拖一张进来会顶掉参考，
  原片永远留在第 1 位。
- 点卡上的「仿色」交给本机 GradeMirror CLI，跑完把结果写回**本节点**：卡片直接显示成品、
  `resultUrl` 指向它，下游能把这格当普通图像来源继续连（不再额外落一张「仿色结果」图）。
- 没连满两张时卡上给提示；CLI 的运行/失败原文仍旧显示在卡片左下角状态条。
- 回归：`test-canvas-compositor` 新增 9 项（独立卡片 / 卡片上没有「合成器」按钮 / 调色卡上
  不再有仿色按钮 / 两个输入口的顺序 / 结果写回本节点 / 不额外落节点）；
  `test-canvas-node-search` 候选目录 10 → 11，新增「仿色」候选与搜索排序断言。

## v1.130.0 — 2026-12-12

### 新：参考仿色（GradeMirror 外挂 CLI）

调色节点卡上新加一个「仿色」按钮：**第 1 个输入口当原片、第 2 个当调色参考**，
点了之后交给本机的 `GradeMirror-CLI.exe` 算，算完把 PNG 落进本项目素材库，
并在节点右边落一张「仿色结果」图（和「调色结果」同一条落位桥）。

- **只外挂、不内嵌**：GradeMirror 是 AGPL-3.0-only，本仓库是非商用许可，
  混源代码会逼整个插件按 AGPL 分发；所以只走进程边界（起 exe、读导出、收素材）。
- **参数不写死**：完整 argv 模板存 `<数据目录>/grademirror.json` 的 `fitArgs`；
  preview 版之间 `--backend` / `--execution-backend` 两种写法都见过，认不出参数时自动换一套重试一次。
- **只认本机素材**：两个输入必须是画布里的图（远程 URL 一律 422）；
  同一时刻只跑一对（一次 CPU 快速仿色 24MP 要 9 分钟，排队比并发可预期）；
  可以取消；超时默认 45 分钟。
- 端点：`GET /grademirror`、`POST /grademirror/{config,probe,fit}`、
  `GET /grademirror/jobs/<id>`、`POST /grademirror/jobs/<id>/cancel`。
- 回归：`scripts/test-grademirror.mjs` 26 项（用假 CLI 跑真链路：出图/报错/参数方言/取消/并发/远程拒绝）。

### 新：设置页多一块「参考仿色」面板（同一版补的）

用户 2026-12-12：「在设置里添加CLI设置面版面板」，紧接着又补「在左侧目录里建一个分区，以后估计会有好几个CLI」——
所以左侧目录多一个 **「CLI 工具」分区**（04），外面 CLI 一块一块往下排（现在只有 GradeMirror 一块），
加新 CLI 就是照着写一块再塞进列表，状态一律由 host 探测、界面不自己猜。面板内容：

- 状态行分开说两件事：`found`（host 真的在盘上摸到了 exe，可点「测试连接」跑 `doctor`）
  与 `configured`（配置里写了什么）—— 只填了路径但文件不在时，看到的是「你填的路径不存在」，不是「没装」；
- CLI 路径输入（失焦或回车保存）+「自动探测」（清空显式路径，交回常见目录扫描）；
- 模式（快速 / 精细）与计算路线（CPU / GPU）各两档，点了立刻写回；
- 强度（`--alpha`，0–100%）与超时（分钟）两个数字框；
- 截图证据：`docs/shots/settings-grademirror.png`（真浏览器、1440×900，面板落在服务分区内）。

## v1.129.0 — 2026-12-12

### 新：技能构建器支持「外挂技能」清单（私有技能不入库）

用户原话（2026-12-12）：**「我这里装了好多技能，但是感觉会互相打架。做一个结构化的技能。在适配画布的时候自行调整。」**
补一句设计意图：**「类似于升级系统，学习技能就是经验值，学的越多，整个画布技能库就越强。」**
随后的边界要求：**「这个技能我不想开源，做成外挂的形式。」**

1. `scripts/build-canvas-skills.mjs` 支持两条新路径：
   - `kind:"plain"` 条目——源本身就是成品技能目录（自带 frontmatter 与 `references/`），整目录复制、不重写 frontmatter、不拼适配层；
   - `--manifest <清单.json>`（或环境变量 `CANVAS_SKILLS_MANIFEST`）——把**仓库外**的技能追加进同一套构建。
     清单里 `src` / `adapter` 的相对路径按清单所在目录解析，条目字段与内置源完全同构。
2. 于是「只在本地用、不打算开源」的技能可以放在知识库里 + 一份私有清单，公开仓库只留这个通用挂载口，
   **不含任何私有技能的正文、契约或文档**。
3. 构建器文档头补上了用法与环境变量说明；`--only` 对外挂条目同样有效。

> 私有技能本体的设计与内容不写进本仓库，见本机知识库。

### 修：`image-studio-orchestrator` 三处「上游能力 / 画布现实」混写

来源是画布版技能包（`E:\AllAssets\Skill\原件\image-studio-orchestrator`），三处都会诱导 Agent 写出整批 `INVALID` 的参数：

1. `references/recipes.md` 第 11 行原写「透明底走 sunburst + png」，与同文件 §6 及 SKILL.md 硬性约束「`background` 一律不写」直接冲突——现改成「画布**没有入口**，写了整次 edit `INVALID`，走纯色底 + 后期抠图」。
2. `references/canvas-execution.md` 与 SKILL.md 能力替换表把版本钉在 v1.128.0，技能库升到 v1.129.0 后就显得过期；改成「快照实测于 v1.128.0 / v1.129 起能力未变」，并说明版本号不必跟着技能库追。
3. `references/nano-banana.md:19`（nb-2 的 1:8 / 8:1）、`references/gpt-image.md:35`（透明底输出）只写了上游能力，十几行后又被「画布没有」否定；现在两处都标成「**上游**支持 / 画布没有」。

改完全量重跑 `--only image-studio-orchestrator`，两处安装目录（`~/.dsh/skills`、`E:\AllAssets\Skill\画布技能`）`SKILL.md` 与 6 个 reference 哈希三方一致。

## v1.128.0 — 2026-12-12

### 新：MJ 节点的高级参数（风格码 sref / 风格权重 sw / raw / 美化强度 s / 种子 seed）+「参数说明」

用户原话（2026-12-12）：**「mj 不是有一个风格码吗？现在我看不懂什么意思。在画布插件 ui 里添加一个说明。」**

1. 节点「更多参数」里新增 `风格码 sref`（纯数字，多码空格分隔）、`风格权重 sw`（0–1000）、
   `贴近原始风格 raw`（开关）、`美化强度 s`（0–1000）、`种子 seed`（留位）。host 提交前把有值的
   字段拼成 `--sref / --sw / --style raw / --s / --seed` 尾缀；`0 / 空串 / false` 一个都不产出，
   用户手写已带同名旗标时跳过不重复；非法 sref（URL 之类）→ 422 `CHANNEL_MJ_SREF_INVALID`。
2. 高级参数区下方多一块「参数说明」：讲清 sref 是什么、sw/raw/s/seed 各管什么、码从哪来。
   数据在 `src/client/canvas/modelHints.ts`，vendor 补丁 3.19 通过桥
   `__FISHERAI_PARAM_HELP__(keys)` 取；只有声明了 `mj_sref` 的模型才画（认不出来就不画，不给错话）。
3. 实测分级（同一天）：`--sref/--sw/--style raw/--s` 生效；`--seed` 本网关是否接受**未实测**，字段先留位；
   `--no` 接受但不执行、`--oref` 无增益、`--cref` 硬失败 —— 这三类刻意不做字段。

### 修：滑杆「看不见进度条」（轨道/进度/拇指全部自绘）

用户原话（2026-12-12）：**「现在看不见滑块的进度条」**。

病根：节点高级参数里的滑杆是 `<input type="range">` + Tailwind `appearance-none` —— vendor 想自己
画轨道但**从来没画过**。Chrome 在 `appearance:none` 下连原生轨道一起关掉，只剩一个圆拇指；底色
`bg-[var(--af-surface-raised)]` 又与卡片底几乎同色，于是「值走到哪了」完全看不出来（保留结果数 /
风格权重 sw / 美化强度 s 全是这样）。

现在轨道（`--af-border-control`）、进度条（`--af-focus` 青色）、拇指三层全部自绘，宽度 =
`(值-min)/(max-min)`，拇指贴着进度条右端；原生 input 降为**透明交互层**（拖动 / 方向键 / 点轨道
跳位都还走它，`aria-label` 与 `onChange` 原样保留）。vendor 补丁 3.20。

### 改：MJ「保留结果数」默认 4 张

用户原话（2026-12-12）：**「还有设置 mj 默认保留 4 张图」**。

MJ 一个 Imagine 任务**固定返回 4 张候选**，`generateCount` 只决定画布留几张（计费按任务，与张数
无关），默认 1 意味着每开一个新节点都要手动拖一次。改成默认 4：云通道条目在
`CloudChannelModels.buildMidjourneyParams`，vendor 内置的「Midjourney Imagine · API」同步改。

顺带补一个对齐缺口：新建节点时把模型声明的 `generateCount` 默认值**写进节点**。界面滑杆显示的是
参数表里的 `default`，而生成请求取的是 `node.generateCount`（缺省 1）—— 两者原来只在「换模型」
那条路同步过，于是「上一次用过 MJ」时新建的 MJ 节点会显示 4、实际只留 1 张。只对 `default > 1`
的模型写，其余模型行为不变。

回归：`test-canvas-model-hints` **41** 项（新增滑杆三层结构、vendor 补丁 3.20 锚点、MJ 条目
`generateCount.default === 4`）；`test-cloud-channels-midjourney` 62 项全绿；最终构建上全量
**66 套 3902 项 0 红**（`test-canvas-markdown` 的 `getClientRects` 是本机 jsdom 偶发环境问题，
复跑 70/70 全绿，本次没碰那段）；契约 21/21、smoke 59/59、typecheck 0 error。真机 `verify:slider`
（headless Chrome + CDP）量真实像素：轨道有底色、值 2 时进度条停在 1/3、点 90% 处变 4 并铺满、
节点数据写回 4、没存过值的节点显示默认 4；截图 `docs/shots/mj-slider-track.png`。

## v1.127.0 — 2026-12-12

### 新：扩图页的「缩放」滑块（锚点就是上面那格「原图位置」）

用户原话（2026-12-12）：**「在扩图这个界面添加缩放滑块的功能。缩放的锚点就用它上方原图的位置来。
比如说我要沿着中心点缩放就选中间，选择下边就沿着画面左下方的中心为锚点这样来」**。

1. **一个滑块，25%–100%**（默认 100）：值 = **原图在扩图画面里占的比例**。
   100% = 原图像素 1:1（＝旧行为，画面只按目标比例朝对面长）；拖到 50% = 画面按 2 倍长出去、
   原图缩到画面的 50%，四周多出可延展区域。右侧「1:1」按钮一键复位。
2. **锚点不另设一套**：直接用九宫格「原图位置」那一格当缩放的不动点 —— 居中 → 四周一起长；
   贴左 → 只往右长；左下 → 原图贴左下不动、空白全在右侧与上方。只有一条几何公式，预览 / 落盘同一份。
3. **只放大画面，原图永远原像素**：`zoom` 只乘在画布尺寸上（`100/zoom`），原图仍按源像素
   `drawImage` 进去。为什么不做成「画面不动、原图缩小」：两者在舞台上看起来一模一样（画面按等比塞进
   舞台），但后者会在「扩图画面」这一步就把原图重采样小一次 —— 正是 v1.115 / v1.126 用户报的
   「扩图后变糊 / 中间那块被压成 720」。画面变大后 `outpaintResolutionFor` 会自动升档
   （1920×1080：100% → 2K，50% → 4K），面板上的「生成档位」读数跟着变。
4. **标题带上百分比**（`扩图 · 16:9 · 50%`）：同一个比例缩放过几次时卡上一眼能分清；100% 时不加，
   老标题、档位护栏（按 `扩图 ·` 前缀认草稿）都不受影响。
5. 边界：4096 上限照旧（画面太大仍整体等比缩小，面板写明）；脏值收敛（空 / 0 / 负数 → 100，
   <25 → 25，>100 → 100）；`OutpaintOptions.zoom` 一路穿到 `prepare()`，没有第二条写死的地方。

回归：`test:outpaint` 128 → **143**（新增：默认 100 与旧几何逐字一致 / 居中 50% 画面 854×480 且原图仍
320×240 / 左下锚点只往右上长 / 贴右只往左长 / 脏值收敛 / 1920×1080 缩放后档位 2K→4K / 标题带百分比 /
计划里带 zoom / 面板滑块真拖到 50% 后预览变 854×480 且「1:1」能复位）；`test:canvas-ui` 补一条结构断言；
真机 `browser-check` 新增 `outpaint-zoom` / `outpaint-zoom-panel` 两场（滑块 25–100 → 拖到 50 → 预览
854×480 → 创建 → 落盘 PNG 854×480、上方与左侧留白 RGB 全 0 = 真透明、中心有画面内容）。

![扩图缩放：面板把画面按 50% 铺开，四周留白（锚点=居中）](docs/shots/outpaint-zoom.png)

![扩图缩放：生成出来的「扩图画面」854×480（原图 320×240 居中）与「扩图 · 16:9 · 50%」草稿](docs/shots/outpaint-zoom-result.png)

## v1.126.0 — 2026-12-12

### 修：扩图会把图片「压小」（1080 的 16:9 扩成 21:9，中间那块掉到 720）

用户原话（2026-12-12）：**「图像编辑的扩图功能会将图片压缩，修复一下」**；
追问具体是哪一处之后补了一句：**「就比如说我正常1080，16：9的图，我扩成21;9后，中间原来那一部分的图会被压缩成720甚至更低」**。

当天先把「病根在哪」量清楚，再动手：

| 查的东西 | 结论 |
| --- | --- |
| 扩图画面本身有没有被压缩 | **没有**。拿 `annotation-8273bc8b.png`（2534×1086）与源图 `media-f5ae698b.png`（1448×1086）逐像素比，差值 0 —— 原图是 1:1 贴进更大画布的 |
| 1080 的 16:9 扩成 21:9 该多大 | 1920×1080 → 画面 **2520×1080**（原图一个像素都不重采样），这是对的 |
| 那「压成 720」是哪一步 | **生成节点的像素档位**。同一批节点里「扩图画面」带着计划算好的 2K，「扩图 · 4:3」却只有 **1K** → 端点按 1K 出图，回来 1448×1086，比画面 1536×1152 还小 —— 画面中间那块原图被等比压掉，看起来就是 720 |

所以这不是画布画错了，是**出图档位被改小**：换模型（`changeComposerModel` 在新模型不支持当前档时直接取
`resolutions[0]`，也就是 1K）、手动点档位、生成恢复写回，三条路都能把扩图草稿压到画面像素以下。

修法是一条**只往上抬**的护栏：

1. **判据**（`src/canvas-ui/canvas/outpaintGuard.ts`，纯函数）：认「扩图 · 比例」草稿（标题前缀）
   → 取它父节点「扩图画面」的 `resultAspectRatio` 当真实像素 → 按与 `outpaintResolutionFor`
   同一套面积口径（模型声明了 `resolutionPixels` 就比面积，否则按 1K=长边 1024 估）算出**够用的最小档**；
   当前档比它低就回「该抬到哪一档」，其余情况一律 `null`（不碰）。
2. **落点**：vendor 的 `updateCanvasNode` 每次 patch 之后问一次
   `window.__FISHERAI_OUTPAINT_TIER_GUARD__`（桥由装配层 `installCanvasOutpaintTierGuard` 挂），
   拿到更高档就写回去 —— 换模型、点档位、恢复重试三条路都兜住。
   补丁锚点在 `scripts/vendor-aifisher.mjs`（3.7a-b，命中次数有断言，上游改写法会构建报错）。
3. **只升不降**：用户自己选更高档不动；选更低档会被抬回画面像素那一档（控制台留一行
   `[outpaint] 档位护栏：1K → 2K（扩图画面 2721600 px …）`，排查时一眼能看出根因）。
   不是扩图节点、父图没有 `resultAspectRatio`、模型没找到或没有像素档 → 一律不动。

回归：`test:outpaint` 114 → **128**（新增：1920×1080→21:9 画面 2520×1080 / 该场景 2K 档 /
护栏把 1K 抬到 2K / 长边口径模型抬到 4K / 已 4K 不动 / 普通图生图不动 / 老数据没有像素不动 /
模型没有档位不动 / 桥真的挂在 window 上且返回值与纯函数一致）。

> 想彻底避开这个坑：扩图之后**优先用节点上已经填好的那个通道模型直接生成**；换模型时档位现在不会再掉了，
> 但换到便宜模型仍可能把画质换低 —— 那是用户自己的选择，护栏只守「不许比扩图画面还小」这一条。

## v1.125.0 — 2026-12-11

### 新：提示词里 `@` 引用素材 —— 按数字键直接引用 + 下拉菜单换新皮

用户原话（2026-12-11）：**「我再写提示词时候有一个痛点就是我接入太多参考图的时候我会用@符号去引用，
但是我需要用上下键或鼠标去选择太麻烦了。可以改成@符号之后点击对应的数字键就自动引用。
还有@之后的下拉菜单的ui还没有更新」**。

1. **数字键 = 直接引用**：`@` 弹出的每行左侧多一枚 1–9 编号徽章，按下对应数字就把那一行插进提示词 ——
   不用上下键、不用鼠标、也不用回车。数字不会被写进正文（suggestion 的 `onKeyDown` 返回 `true`，
   ProseMirror 直接吞掉这一下输入，不会留下 `@3` 这种脏字符）；列表为空时数字照旧当查询词用。
   徽章是**当前列表的行号**（打完过滤词后从 1 重新数），素材自己的编号仍在名字里（图片1/视频2）。
2. **下拉菜单换成画布皮肤**：它之前一直是「换皮之前」的样子 —— 灰底、白框选中、没有玻璃层。
   根因是浮层由 tippy 挂在 `document.body` 下，而皮肤令牌只落在 `.af-canvas-mount` 上，
   body 下拿到的还是 vendor 写在 `:root` 的旧色板（`--af-surface-raised` = `#1a1a1a`）。
   现在按 `src/client/canvas/skin.ts` 的色值自备一套 `--afm-*`（浅/深主题各一份，主题从画布挂载点上读）：
   冷灰蓝玻璃底 + 青色选中 + 12px 圆角 + 头部「已连接素材 N 个」+ 底部「按 1–N 直接引用」快捷键提示。
3. 落地方式：整文件覆盖 `scripts/patches/aifisher/src/stable/prompt/canvasMentionList.tsx`
   （vendor 一个字不改）。真机验收 `scripts/verify-live-mention-menu.mjs`：
   建临时项目 → 打 `@` → 检查徽章/头部/提示词 → 按 `2` 插入「图片2」→ 再按 `1` 插入「图片1」，
   并断言背景不透明（不再漏出画布）与正文没有残留数字。

## v1.124.0 — 2026-12-11

### 新：节点组连线（组框右侧端口 + `#组名` 快速链接）

用户原话（2026-12-11）：**「打完组后的节点组可以在右侧有一个端口可以拉出接到节点上。
还可以通过特定的符号+组名字快速链接节点组」**。

两件事，一套落线：

1. **组框右侧的端口**：打组之后，组框右边中点那枚青色圆点按住拖出一根虚线，松手落在某个节点上，
   就把这个组接过去；**松手在空白画布上会弹出 vendor 自己的「新建节点」菜单**（和从节点端口拖出去
   一模一样），选完类型后组里的末端节点批量连到新节点上。端口**不选中组也有**，但和节点端口一样
   **默认隐形、指针靠近（组框外扩 26px 或端口 44px 内）才浮出来并朝指针吸一点**（≤14px）。
2. **`#` 快速链接**：画布上只选中一个节点时按 `#`（Shift+3），弹出组名搜索；输入组名
   （前缀 / 片段都能匹配）回车，同一个规则接上，不用拖。
   **在节点的提示词里打 `#` 也一样**：`#` 照常落进正文，按 `#` 后面那串字实时过滤下拉，
   ↑↓ 选择、回车落线，**回车后 `#查询词` 会从提示词里自动删掉**（用户 2026-12-11
   「选择按下回车后自动删除#内容」）。浮层跟着光标走，量不到光标矩形时贴编辑器，不甩到屏幕中央。

**接哪些节点**：默认只接组里**没有下游的末端节点**（用户 2026-12-11 三选一里选的）。
一个节点组通常是一条流水线（裁切 → 扩图），整组接过去会把中间态也当参考图；只接末端
等于接「这条流水线最后出来的东西」。锚图组（每张都是叶子）行为与整组一致。
按住 **Shift** 拖 = 整组都接（需要一次塞多张参考图时用）。已经接过的再按一次会说
「已经接上了」，不会重复建线。

实现分三层，和切刀/叠图同一条分工线：

- **手势 / 预览线 / 浮层 / 提示条**：`src/client/canvas/groupLink.ts`（纯 DOM，
  `elementsFromPoint` 找落点，预览线是 body 上的固定 SVG）。预览线与节点自带连线同一套观感：
  青绿细线 + 同色低透明度光晕（不是蓝色）。
- **端口**：客户端往 `#canvas-viewport-content` 挂一层小按钮，位置跟着组框的
  inline left/top/width/height 走，`z-index: 50`。观感直接对齐节点自带的输出端口
  （20px 命中外圈、12px 青色圆点、深色 2px 描边 + 柔光，悬停变亮），并且和节点端口一样
  **默认隐形、靠近才显示 + 吸附**（吸附基准取组框几何算出的端口中心，不读按钮自己的 rect ——
  否则按钮一挪、基准跟着动，会越吸越跑）。**没有**把按钮放进组框 JSX 里 —— 实测那样会被
  「选中节点的 Composer」（节点卡内部 z:100、卡本体 z:30）整块盖住，真鼠标点不到；
  挂在 content 这一层就在所有节点卡与 Composer 之上。
- **空画布松手**：调 vendor 的 `handleAddNext` 弹同一个「新建节点」菜单（`openAddNext`），
  选类型后按 `sourceNodeIds` 把组里这批父节点批量连到新节点 —— 与手动从端口拖出去完全同一条路。
- **真的落线**：`canvasApplication` 新增 `__FISHERAI_CANVAS_GROUP_LINK__` 桥
  （`snapshot()` / `link(targetNodeId, parentIds)`，vendor 补丁 3.8ab），连接走连接 hook
  新增的 `connectMany` —— 与「多选拖批量输出端口」共用 `resolveOperation`：Image 会切
  `image-to-image`、视频会认首帧模式、ComfyUI 会挑槽位。少了这一步，线看着连上了、
  生成时图其实没被用上。
- **落点判定**用 `elementsFromPoint` 逐层往下看，只认「卡片矩形真的包住指针」的那个节点：
  别的节点伸出来的 Composer / 参数面板盖在目标卡片上时，仍然接你看到的那张卡，
  不会接成面板的主人。
- **提示词里的 `#`（行内模式）**：不拦 `#`（照常插进正文，用户看得见自己在打什么），
  插完读光标前的 `#查询词` 开同一套浮层；输入事件继续过滤，↑↓/回车/Esc 在捕获阶段
  拦下来（不让 ProseMirror 吃掉）。回车后先用 Range + `execCommand('delete')` 删掉
  `#查询词`，再落线 —— 顺序不能反：落线会触发 React 重渲染，编辑器 DOM 可能被换掉。

回归：新增 `test-canvas-group-link`（42 项：端口在不在、末端节点算法、组名匹配、
`applyGroupLink` 落线与 `imageMode` 切换、重复接报 already、接到自己成员报 same-group、
Shift=整组、`#` 浮层 → 输入 → 回车 → 目标节点 parentIds 真的变了、空画布松手弹菜单并
新建节点且父链正好是末端那两条、拆卸不残留）；
真机 `verify-live-group-link`（43 项，headless Chrome 对正在跑的 DSH，**自建临时项目、用完删掉**：
端口靠近才浮出来且点得到（没被 Composer 盖住）、`#` 浮层回车后画布上真的多出那两条边、
真鼠标从端口拖到节点能接上、拖到空白处弹「新建节点」菜单并由末端节点批量连上、
**在提示词里真按键打 `#流水` 回车：下拉出现 → 落线 → 正文里的 `#流水` 被删干净**；
取证截图 `docs/shots/group-link-focus.png` / `group-link-new-node.png` /
`group-link-prompt-open.png` / `group-link-prompt.png`）。
`test-canvas-edges` 30 项、`test-canvas-pages` 106 项均未回归。
全量回归：66 套 3851 项 0 红（`run-all-regressions`），typecheck 0，契约 21/21。

## v1.123.1 — 2026-12-11

### 修：「只看选中」在没有选中节点时会把全部连线铺出来

用户原话（2026-12-11）：**「之前不是做了一个功能，隐藏曲线。然后有一个bug，只显示选中这个在没有选节点会全部曲线都显示」**。

v1.123.0 里「只看选中」的样式挂了一层 `:has([data-node-selected='true'])` 兜底，
本意是「用户还没点谁，就别把线全藏了看起来像坏了」。实际手感正好相反：选中一个节点看完
依赖，随手点一下空白处取消选中，166 条曲线立刻全糊回画面上，比不设这个模式还脏。

修法是**删掉那层兜底**，让「只看选中」按字面语义执行：

```css
/* 以前 */
.af-canvas-mount[data-canvas-edges='selected']:has([data-node-selected='true'])
  .fisherai-canvas-edge[data-fisherai-edge-related='false'] { display: none !important; }
/* 现在 */
.af-canvas-mount[data-canvas-edges='selected']
  .fisherai-canvas-edge[data-fisherai-edge-related='false'] { display: none !important; }
```

没选中时 vendor 补丁 3.8aa 给每条线打的都是 `related='false'`，所以同一条规则天然就把
整批线藏掉 —— 不需要任何新状态、观察者或额外属性。「想看全部线」是另一档
（**全部显示**），三档各管一件事，不互相兜底。入口文案（顶栏菜单脚注 / 设置页说明 /
回执 / README / 使用说明）一并改成「没有选中就一条也不画」。

回归：`test-canvas-edges` 把「没选中 = 两条线都不判隐藏」翻成「两条线都被判隐藏」，
并额外断言样式表里**不再有** `:has([data-node-selected='true'])`；
「取消选中」那一步也从「不再被判隐藏」翻成「重新全部被判隐藏」。
`verify-live-edges` 真机三处同步：没选中时 painted=0、取同缩放基线要先回「全部显示」、
点空白取消选中后 painted 回到 0（以前断言的是「回到 108 条」）。

## v1.123.0 — 2026-12-07

### 新：连线显示方式（全部显示 / 只看选中 / 全部隐藏）

用户原话（2026-12-07）：**「做一个隐藏曲线链接的设置」** → 紧接着 **「只显示选中的节点相关的连线」**。

分镜项目里一个镜头要接三四张锚图（场景 / 角色 / 道具），134 个节点拖出 166 条曲线，
看成品图时那些线正好压在图上；但全藏掉又看不到「这个镜头靠哪几张锚图」。所以做成三档：

| 模式 | 效果 |
|---|---|
| **全部显示**（默认） | 与没做这个功能时一样 |
| **只看选中** | 画布上有选中节点时，只画**跟选中节点相关**的那几条；没有选中 = 照常全显示 |
| **全部隐藏** | 一条不画，只剩节点卡片 |

两处入口，读同一个模块级 store（`src/client/canvas/edgeVisibility.ts`，localStorage
`aifisher.edgesMode`）：

- 画布顶栏「项目归档」右边一枚图标按钮 —— 点开是三档菜单（三个模式开关表达不了，也容易点错）；
- 设置 → 画布外观 →「连线显示」—— 三档分段按钮，与「性能优化」同一排。

实现是**纯观感、不动数据**：装配层只往 `.af-canvas-mount` 打
`data-canvas-edges="shown|selected|hidden"`，样式负责藏。父子关系、端口行高、切刀几何都照旧
（连线仍在文档里，只是不画），所以藏起来照样可以拖端口接新线 —— **正在拉的那条临时连线
vendor 渲染在这组之外，照常显示**，否则接线会完全没有反馈。

「只看选中」没有引入任何 MutationObserver，全靠上游已有的两样东西：

1. 节点选中态上游本来就写 `data-node-selected="true"`（`canvasNodeFrame.tsx`）；
2. 连线「是否与选中节点相关」上游其实已经算过：`canvasEdges.tsx` 里
   `related = selected.has(parentId) || selected.has(childId)`，只用来调透明度，没落成 DOM。
   本次用**锚点补丁 3.8aa** 把它落成 `data-fisherai-edge-related`（带命中次数断言，
   上游改写法就 build 报错；不整文件覆盖，免得把后续上游改动挡在外面）。

于是过滤是一条 CSS：

```css
.af-canvas-mount[data-canvas-edges='selected']:has([data-node-selected='true'])
  .fisherai-canvas-edge[data-fisherai-edge-related='false'] { display: none !important; }
```

`:has()` 兜住「没选中 = 不加限制」——否则刚切到「只看选中」而画布上什么都没选中时，
连线会全部消失，看起来像坏了。「恢复默认」删键回到「全部显示」。

回归：`test-canvas-edges`（30 项：三档落盘 / 旧键 `aifisher.hideEdges` 迁移 /
坏值按全显示 / 头部菜单三档 / 真点选父节点后 related 翻转且无关那条命中 `:has` 规则 /
取消选中恢复 / 订阅 / dispose 不残留）；`test-canvas-pages` 新增设置行三档、
点了落盘 `aifisher.edgesMode=selected`、容器属性与头部菜单跟着变、构建信息 `edges.mode`。
真机另有一条 `verify-live-edges`（28 项，headless Chrome 对正在跑的 DSH）：
166 条 → 全部隐藏时 painted=0（连线仍在文档里）→ 只看选中时选中 S009 只剩 3 条相关线
→ 点空白取消选中回到 108 条（同缩放全显示 114，差的几根是 vendor 视口裁剪）。

## v1.122.0 — 2026-12-06

### 新：性能优化收进开关，默认关闭

用户原话（2026-12-06）：**「之前不是做过一次性能优化吗，就在移动画布的时候会把一些动画
停掉。还有左下角地图模糊投影啥的，这种性能优化做成一个开关。默认关闭」**。

v1.107 的手势降载原本是无条件安装的：平移 / 缩放 / 拖节点的几帧里给容器打
`data-canvas-gesture`，样式把全屏 `backdrop-blur`、卡片 `shadow-*`、连线 `feGaussianBlur`、
点阵提亮层、小地图的模糊投影一起关掉，停手 180ms 恢复。观感会「变硬」一下，于是收进
设置 → 画布外观 → **性能优化**，**默认关**：

- 关（默认）：不装监听，画布按原样渲染（动画、模糊、阴影都在）；
- 开：行为与 v1.121 一致，手势期间降载、停手恢复。

开关是模块级 store（`src/client/canvas/perfSettings.ts`，localStorage `aifisher.perf`，
`'1'` = 开），mount 侧订阅后即时装 / 卸（不用刷新页面），设置页与构建信息
（`perf.enabled`）共用同一份状态；「恢复默认」删键回到关。

回归：`test-canvas-perf` 新增「默认关时滚轮不降载」「打开后落盘 `aifisher.perf=1`」
「关掉立刻卸掉监听」；`test-canvas-pages` 新增设置行默认 off / 打开落盘 / 恢复默认删键。

## v1.121.1 — 2026-12-06

### 修：图片对比节点被缩略图管线压成 1024，放大后发虚

用户原话（2026-12-06）：**「对比节点好像会压缩图像。导致对比的时候是模糊的图像」**。
真机读数：对比节点里的两路 `<img>` 本来指向 1916×821 的原图，但 `src` 被缩略图管线换成了
`?w=1024`，`naturalWidth` 只剩 1024×439；卡片 586 CSS 宽时看不出来，放大到 230% 就是把
1024 的图铺到 1346 px（1.31×），细节先被 webp 丢一遍、再被拉伸一遍。

「图片对比」节点自带 `data-fisherai-original-media="true"`（上游给需要原图的浮层打的标记），
缩略图管线没认它：`consider()` 只跳过 `[data-fisherai-image-preview]`，`flip()` 更是按 URL
无差别替换。现在两处都跳过这个标记 —— 同一张素材同时出现在普通卡片和对比节点里时，只换
普通卡片那份。

回归：`test-canvas-perf` 新增「对比节点里的图不换缩略图」（2944/1916 两路，src 保持原图、
不打 `fisherai-thumb`）。

## v1.121.0 — 2026-12-06

### 新：接真真AI 的 Nano Banana（香蕉）七条图片模型

用户原话（2026-12-06）：**「给画布接上真真网站的香蕉模型」**。真真AI（ZZAI，`api.seedance.nz`）
文档的「Nano Banana」三节 + 模型总表一共七条 SKU，按同一套请求形状接进 ZZAI 通道：

```
POST {base}/v1/image/generations
{ model:'zhenzhen-image-nb-*', prompt, images?:[≤14 张公网直链],
  n:1, size:'auto|1:1|2:3|3:2|3:4|4:3|9:16|16:9|21:9',
  metadata:{ resolution:'0.5k|1k|2k|4k' } }
→ 顶层 TaskDto（task_id 在根上）
GET {base}/v1/image/generations/{id}
→ { code:'success', data:{ status:'SUCCESS', result_url } }
```

七条与各自能选的档位：

| 显示名 | 模型 ID | 档位 | 计费 |
|---|---|---|---|
| Nano Banana 2.1 低价版 | `zhenzhen-image-nb-2.1-lowprice` | 1K/2K/4K | ¥0.06 / ¥0.08 / ¥0.10 固定价 |
| Nano Banana Pro 低价版 | `zhenzhen-image-nb-pro-lowprice` | 1K/2K/4K | ¥0.09 / ¥0.12 / ¥0.15 固定价 |
| Nano Banana 2.1 | `zhenzhen-image-nb-2.1` | 1K/2K/4K | 按实际消耗 |
| Nano Banana Pro | `zhenzhen-image-nb-pro` | 1K/2K/4K | 按实际消耗 |
| Nano Banana 2 | `zhenzhen-image-nb-2` | 0.5K/1K/2K/4K | 按实际消耗 |
| Nano Banana 2 Lite | `zhenzhen-image-nb-2-lite` | 1K | 按实际消耗 |
| Nano Banana Flash | `zhenzhen-image-nb-flash` | 1K | 按实际消耗 |

与同通道 GPT Image「g」系**三处不同**，混用会 400：

- **档位在 `metadata.resolution`（小写）**，不是顶层 `resolution`；猜不出来按 `1k`（最便宜那档）；
- **没有 quality / output_format** —— nb-2 文档写「传入 `output_format` 返回 400」，
  所以节点上不给这两个下拉、请求里一个字段都不发（画布即使带着它们也会被丢掉）；
- 参考图上限 **14 张**（g 系是 16 张），提示词里用 `<Picture n>` 指第 n 张。

界面：ZZAI 一键预设新增这七条；节点上没有「生成数量」（端点 `n` 固定 1，按张计费，
再提交一次就是再扣一笔），条目说明按各自价格/档位显示。模型说明补了 2.1 一行
（「Pro 级一致性 + 按张便宜」），并排到 `Nano Banana 2` 之前，避免被 `2\b` 那条笼统规则吃掉。

回归：`test-cloud-channels` 新增「3d-septies」整段 + 纯函数断言（请求体形状、缺省 1k/1:1、
0.5K 映射、14 张夹取、n 恒 1、七条参数表）与画布条目断言（无画质/格式/生成数量、参考图 14 张）；
`test-canvas-model-hints` 补五条香蕉模型说明抽查。

## v1.120.0 — 2026-12-04

### 新：接移动云 MoMA 的 Seedance 视频（AICC-Doubao-Seedance 2.0 / 2.5）

用户原话（2026-12-04）：**「帮我接一下这个网站的模型」**
（`https://ecloud.10086.cn/api/page/maas/moma/modelSquare/modelSquareDetails?modelName=AICC-doubao-seedance-2.0`），
并直接给了 API Key。

新增第 7 套通道方言 `ecloud`（与 `openai` / `modelscope` / `workfisher` / `dashscope` / `midjourney` / `zhenzhen` 并列），
按 MoMA「非加密调用」文档逐字段对齐：

```
POST {网关}/api/v3/contents/generations/tasks
{ model:'doubao-seedance-2.0',
  content:[{type:'text',text},
           {type:'image_url', image_url:{url}, role:'first_frame'|'last_frame'|'reference_image'}],
  resolution:'480p|720p|1080p', ratio:'16:9|4:3|1:1|3:4|9:16|21:9|adaptive',
  duration:4–15, generate_audio, watermark }
→ { id, model }
GET {网关}/api/v3/contents/generations/tasks/{id}
→ { id, status:'queued|running|succeeded|failed|cancelled|expired',
    content:{ video_url }, error:{ code, message } }
```

几条刻意做成这样的：

- **显式方言、不按域名猜**：同一个 `*.cmecloud.cn` 下，视频在 `/api/v3`、文本/图像在 `/v1`（OpenAI 兼容）。
  自动判定只会判成 openai、把视频请求打到 `/videos/generations`；设置页加了「+ 移动云 MoMA」一键预设，
  并在这个域名 + 「自动」时直接提示「必须显式选」。`detectChannelDialect` 保持不认 cmecloud。
- **参考图内联 base64**：文档明确收 `data:image/<格式>;base64,…`（请求体 ≤64MB），所以画布本机素材直接喂、
  不需要图床（这是本家相对 FisherAI / 百炼最省事的一点）；视频/音频参考只收公网直链，`profile.maxVideos=0`，
  画布上不给「视频参考」模式。
- **三种场景互斥**：首帧 / 首尾帧 / 多图参考按画布的 `videoMode` 翻成 `first_frame` / `last_frame` / `reference_image`；
  首尾帧少于 2 张、首帧没连图，都在提交前给 422（不白跑一次）。
- **参数按真收的表夹**：480p/720p/1080p、ratio 7 档（含 `adaptive`）、时长 4–15s（2.5 到 30s）；
  `4K`/`2K` 这类 agent 直传的档位先换成 p 长边再取最近档（4K → 1080p），认不出的词回平台默认 720p，
  **不会悄悄降成 480p**。
- **状态机补 `expired`**：MoMA / 方舟那套里 `expired` 是任务被终止（不会再出结果），当 running 会白等到超时。
- **只翻视频**：文本/图像节点打到 ecloud 通道会拿到 `CHANNEL_KIND_UNSUPPORTED` + 一句人话
  （MoMA 的 `/v1` 那套还没翻）；认不出的视频模型给 `CHANNEL_ECLOUD_MODEL_UNSUPPORTED`，不拿 Seedance 的请求体去赌。

界面：请求方言下拉 7 → **8 项**；一键预设 5 → **6 个**（新增「+ 移动云 MoMA」，预置 2.0 / 2.5 两条模型）。

回归：新增 `scripts/test-cloud-channels-ecloud.mjs` **55 项**（真 HTTP 假上游：路径/鉴权/无异步头、content 与 role、
baseUrl 带不带 `/api/v3`、档位与时长夹取、`failed`/`expired`、内联 base64、视频落盘字节一致、图像节点 422）；
`browser-check` 的通道 / 设置两个场景的方言项数与预设数同步到 8 / 6。

> ⚠️ 本机给的那把 API Key 在网关上被判 `403 invalid_authentication_error（api key is invalid）`，
> 即「不在数据库里」—— 插件侧已按文档对齐，换一把有效 Key（或确认模型已订购）即可用；
> 详见 `使用说明.md` 3.3.7。

## v1.119.0 — 2026-12-03

### 修：视频底栏「截取当前帧」点不到（一移动过去底栏就消失）

用户原话（2026-12-03）：**「我点击不到视频节点里截取当前帧的按钮，一移动过去就消失了」**。

真机取证（真 Chromium + 真布局打点，`browser-check` 新场景 `video-frame-hit`）：

- 截图按钮 rect = `915,487 16×16`；**选中**节点右下角那个缩放把手 = `912,484 56×56`
  —— 按钮整块落在把手那个**透明盒子**里，`elementFromPoint` 在按钮中心命中的是把手自己；
- 于是两条症状同源：点下去会变成缩放（点不到截图），而指针一进那块透明区，视频播放器的
  `onMouseLeave` 就触发 → 底栏淡出 → 按钮「消失」。左邻的「截取视频帧」菜单入口在把手左缘外
  （`883,487`），所以它一直是好的 —— 这也解释了为什么只有「截取当前帧」点不到。

改法（画布皮肤 `src/client/canvas/skin.ts`，不动 vendor 那圈弧线的外观）：

- 把手本体 `pointer-events: none`，只让**贴卡片外角**的 32×32 伪元素吃指针
  （横向外扩 24px、往卡片里只伸进 8px，离底栏按钮 16px）；
- 缩放照旧：卡片外那一角仍命中把手（真机验过），只是它不再盖住卡片里的内容。

- 回归：`browser-check` 新增 `video-frame-hit` 场景（**8 项**：截图按钮中心命中自己 /
  整块 3×3 采样全命中 / 菜单入口也命中 / 底栏淡入后没被收起 / 卡片外那一角仍抓得住把手 /
  卡片内 10px 处已经不归把手）；`test:canvas-skin` 21 → **23 项**（皮肤里那两条规则别被删）。
  顺手修了 `video-history` 场景两条**假红**：启动动画（`#afb-root`）铺满视口时
  `elementFromPoint` 只会打到它，药丸/历史格的「点得到」断言在真机上一直假红 ——
  现在场景先按 Esc 摘掉启动动画再量。
- ⚠️ 只改画布产物：**刷新画布页即生效**；版本号要显示 1.119.0 需重启 DSH。

## v1.118.0 — 2026-12-03

### 新：ZZAI 接上 MiniMax H3 官方（OW）的 i2v / r2v

用户原话（2026-12-03）：**「帮我接入这个模型minimax-h3-ow-i2v和minimax-h3-ow-r2v」**
（定价页 https://www.zzai.app/pricing?kind=video&sort=hottest ）。

这两条是 **MiniMax H3 官方（OW）** 系列，端点与 ComfyUI 那批**同一套**
（`POST /v1/video/generations`，`images` 在顶层、档位在 `metadata`），差的只有参数是**枚举**：

- **时长只有 5 / 10 / 15 秒**（不是区间）。新增 `ChannelVideoProfile.secondStep`：
  host 的 `clampSeconds` 按 `min + n×step` 吸附（4→5、7→5、8→10、11→10、20→15），
  client 直接把它当滑杆的 `step` —— 用户拖不出 7 秒这种端点不认的档。
- **档位只有 480p / 768p / 1080p**（官方表写大写 `480P`，免费探针实测大小写都收，统一小写）；
  画布的 720p 折成 768p。宽高比 8 种（含 21:9、2:3、3:2），默认 16:9。
- **素材上限 9 图 + 3 音频 + 3 视频**；计费是固定零售价（480P 5/10/15s = ¥0.2/0.5/1.0，失败全额退款）。
- **不改写提示词**：官方模型是原生首帧/尾帧语义（i2v 的 `images[0]` 就是首帧），
  不认 ComfyUI 工作流的 `<Picture n>`，所以参数表带 `pictureMentions: false`，
  host 原样透传（ComfyUI 那批的「补 <Picture 1> 首帧句」行为保持不变）。
- **参数表两个方言都下发**：FisherAI（`api.work-fisher.com`）与 ZZAI 是同一套上游，
  以前只有 `zhenzhen` 方言给参数表，于是 FisherAI 里那条 `minimax-h3-ow-r2v` 的界面
  会放出 720p 这种该族不认的档。现在两条视频分支合并成一条，夹取逻辑共用。
- 本机通道已补两条（备份 `cloud-channels.json.bak-v26-20261203`）：
  `H3 OW 首帧生视频` / `H3 OW 参考生视频`。
- 真机验证：两条模型各跑一次 480P / 5 秒（¥0.2/次，共 ¥0.4），host 链路端到端出片
  （i2v 495KB、r2v 931KB 的 mp4）。
- host 半（`lib/index.js`）变了，**要重启 DSH 才生效**；画布页刷新即可。
- 回归：`test:cloud-channels` 新增 9 项（参数表 / 关掉提示词改写 / 秒数吸附 / i2v 折算 /
  r2v 上限 / 不塞未承诺字段 / workfisher 也带参数表），
  `test:canvas-video-references` 新增 2 项（滑杆 step=5、档位收窄），
  `test:model-hints` 抽查 33 → 36 条。

## v1.117.0 — 2026-12-02

### 新：ZZAI 接上 GPT Image 2.5 三档（低价 / Sunburst / Flare）

用户原话（2026-12-02）：**「接一下zhenzhen-image-g-v2.5-lowprice这个模型」**、
**「zhenzhen-image-g-v2.5-sunburst」**、**「zhenzhen-image-g-v2.5-flare」**、**「这三个模型」**
（定价页 https://www.zzai.app/pricing?kind=image&sort=hottest ）。

三条 SKU 与 v1.105 接的 `zhenzhen-image-g-v2.6-lowprice` 共用一套请求形状
（`POST /v1/image/generations`，`size` / `resolution` / `quality` / `output_format` / `n=1`
都在**顶层**），所以 host 侧把识别从「单个 2.6 低价版」扩成「GPT Image g 系」：

- **识别**：`/^zhenzhen-image-g-v2\.(?:5-(?:lowprice|sunburst|flare)|6-lowprice)$/i`。
  不误伤 `zhenzhen-image-g-v2-lowprice` / `-preview` 这类同前缀的别的模型。
- **参数表按 SKU 分开**（`zzaiImageProfile`）：
  - **2.5 低价版**：1K/2K/4K；1K ≈¥0.045、2K ≈¥0.105、4K ≈¥0.158；
    **不发 `quality` / `output_format`** —— 定价表没有这两个维度，少一个字段少一处 400 的可能。
  - **2.5 Sunburst 精修版 / Flare 快速版**：画质六档（auto…max）+ 输出格式三档照旧给；
    单价按「档位 × 画质 × 有无参考图」浮动，界面只给一句区间说明，不写死一个数。
- **画布条目**：显示名、价格、描述都读 host 参数表（不再写死「GPT Image 2.6 低价版」）；
  「生成数量」仍然不给（端点 `n` 固定 1，多提交就是多付费）。
- **设置页「+ ZZAI 真真AI」预设**多了这三条；本机已有通道也已补齐（备份
  `cloud-channels.json.bak-v25-20261202`）。
- host 半（`lib/index.js`）变了，**要重启 DSH 才生效**；画布页刷新即可。
- 回归：`test:cloud-channels` 新增 6 项（族识别 / 2.5 三档参数表 / 低价版请求不带画质 /
  Sunburst 带画质 / 画布条目没有画质下拉 / 通道表带 imageProfile），
  `test:model-hints` 抽查 30 → 33 条。

## v1.116.0 — 2026-12-02

### 新：设置里可以关掉启动动画；同一次页面加载只播一次

用户 2026-11-26 原话：**「打开插件后的启动动画在切换左侧对话之后再次点击会重新播放一次。还有添加一个是否播放启动动画的设置按钮」**
（当时只落在本机安装副本上，v1.111–v1.115 的仓库里没有；2026-12-02 合并回仓库）。

- **一次页面加载只播一次**：播放状态记在模块级 `playedThisPageLoad`（`src/client/canvas/bootSplash.ts`）。
  切左侧对话是画布面板整块卸载再挂载，画布应用模块不会重新求值，所以**不重播**；
  刷新页面才算新的一次启动。全部装好后才记「播过」，前面任何一步抛错仍会把层摘掉、下次还能重试。
- **设置 → 外观与主题 → 「启动动画」开关**（默认开），落本机 `localStorage['aifisher.bootSplash']`
  （`'0'` 关 / 缺省播），沿用 v1.91 起文档里那个手动关法的键；「恢复默认」把它删键回默认。
- 回执不承诺「立刻再播一遍」：开关只管以后还播不播，本次页面已经播过的不会因为打开开关重播。
- 构建信息新增 `bootSplash` 读数（`enabled / storageKey / storage / playedThisPageLoad / mounted`），
  「动画没出来 / 又播了一次」时先看这一段。
- 回归：`test:pages` 91 → 95 项（开关落盘、恢复默认、构建信息）。

## v1.115.0 — 2026-12-02

### 修：扩图后原图变糊（生成档位写死 1K，把扩图画面腰斩了一半）

用户反馈原话（2026-12-02）：**「我发现一个问题，扩图后的图不是原来的分辨率了，细节以及模糊不清了，
像是720的图贴在了4k图上」**。

先在真实素材库里对了一遍像素，证据链是闭合的：

| 角色 | 文件 | 尺寸 |
| --- | --- | --- |
| 原图（MJ 16:9） | `media-51e7f40d.png` | **2944 × 1648** |
| 扩图画面（原图原样摆进 21:9 画布） | `annotation-6f69d28d.png` | **3845 × 1648** |
| 生成结果（GPT Image 2.6 低价版） | `media-7270f9bc.png` | **1916 × 821** |

病根不在合成、也不在 FFmpeg：`buildOutpaintPlan()` 把生成节点的 `resolution` **写死成 `1K`**。
扩图画面确实保持了原图像素密度（3845×1648），但 1K 档只回 1916×821 —— 正好一半，
原图那一块被缩掉，细节自然糊成「720 贴在 4K 上」。

- **`CanvasOutpaint.ts`**：新增 `outpaintResolutionFor(geometry, model)` —— 按扩图画面大小挑
  「至少不把原图缩掉」的档位，`buildOutpaintPlan` 把它写进两张节点的 `resolution`：
  - 声明了 `resolutionPixels`（档位→输出总面积）的端点按面积找第一档够的（留 3% 取整余量）；
  - 其余端点按长边（1K=1024 … 4K=4096）找；
  - 都不够就取模型支持的最大档 —— 宁可比原图大，也不再悄悄缩一次。
- **`CloudChannelModels.ts`**：给**实测过**的 GPT Image SKU 挂 `resolutionPixels`
  （1K ≈ 1.57MP、2K ≈ 6.29MP、4K ≈ 25.2MP）。实测依据：1K 的 1:1 是 1254×1254、
  21:9 是 1916×821（两者都 ≈ 1.57MP），2K 的 21:9 是 3840×1648（≈ 6.29MP）——
  这类端点按面积给档，不是按长边。只挂 `zhenzhen-image-g-v2.6-lowprice` 与
  `workfisher-image-g-v2.5-{lowprice,sunburst}`：flare 等型号 1K 实测只有 768×1024，
  套这张表会高估、反而选到不够的档；没实测的继续走长边表（偏大，安全）。
- **整页扩图面板**：「输出尺寸」旁边多一枚「生成档位 2K · ≈3832×1642」读数
  （`data-fisherai-outpaint-resolution`）—— 生成前就能看到这次用哪一档、大概出多大、
  比原图是大了还是小了。
- 只改画布半边：**刷新画布页即生效**，不用重启 DSH。

回归：`test:outpaint` 103 → **114**（新增：3845×1648 → 2K / 长边端点 → 4K /
小图仍 1K / 最高只到 2K / 自动档被过滤 / 两个档位的输出尺寸估算 /
`buildOutpaintPlan` 不再写死 1K / 面板档位读数）；
`test:cloud-channels` 282 → **283**（GPT Image 2.6 条目带 `resolutionPixels`）。

## v1.114.0 — 2026-12-01

### 新：模型下拉里一句话说明「这个模型擅长什么」

用户原话（2026-12-01）：**「现在有一些痛点，这么多模型，我不知道它的优点是什么，
在选择模型的时候简单介绍一下」**。

画布的模型下拉是三层（品牌 → 版本 → 来源），二级版本行此前只有型号名、能力标签
（文生图 / 首帧 / 首尾帧）和最低价 —— 一条通道接上十几个模型之后，「H3 通用」和
「H3 武戏」差在哪、「GPT Image 2」和「Nano Banana Pro」该用哪个，界面上一个字都没有。

- **数据**：`src/client/canvas/modelHints.ts` 的 `MODEL_HINT_RULES`（60+ 条正则规则，
  先具体后笼统）。覆盖 vendor 目录里画布会列出的全部模型（回归逐条断言），
  外加自配通道的中文显示名：H3 六档、MJ 十二个动作、图层拆分、视频超分、可灵 Omni、
  千问改图、GPT-Image-2.5 三档、GPT Image 2.6 低价版。
- **渲染**：vendor 补丁 3.17 在 `modelPicker.ts` 的 `versionRow` 里，紧贴型号名下面追加一行
  `[data-fisherai-model-hint]`（11px 次要色、可换行），文字来自全局桥
  `__FISHERAI_MODEL_HINT__(canonicalModel)`；桥没装、或这个模型没登记说明时**不显示**
  —— 宁可没有，也不要用一句猜错的"优点"把用户引到错的模型上。
- 只改了画布半边：**刷新画布页即生效**，不用重启 DSH。

回归 `test-canvas-model-hints`（A 纯逻辑取具体那条 + vendor 目录覆盖度 / B 真点开下拉看到说明行、
未登记模型没有空行、关掉再开仍在 / C 产物与补丁存在性），另加真机验收
`verify-live-model-hints`（真浏览器点下拉、量排版与字号，出图 `docs/shots/model-hints-picker.png`）。

## v1.113.0 — 2026-12-01

### 修：H3 通用「参考图和出片没关系」（ZZAI ComfyUI 系列没有首帧参数）

用户反馈原话（2026-12-01）：**「帮我看看H3同用图像参考上传了没有啊，生成出来的视频和参考没有关系」**。

查下来的事实链：参考图**确实上传并随请求发了出去**（host 对 zhenzhen 方言会先
`POST /v1/files/upload` 换成公网直链，上传失败是直接报错、不会静默丢图；诊断里
`cloudChannels.uploads.entries` 的条数也对得上）。病根在别处：

- ZZAI 的 H3 ComfyUI 系列**没有「首帧 / 首尾帧」参数** —— 请求里只有 `images`（一组参考图）
  ＋ 提示词，官方 llms.txt 明确写「提示词用 `<Picture n>` 指第 n 张参考图，按 images 顺序编号」。
- 提示词一个字没提参考图 → 工作流按纯文生视频跑，出片自然和参考无关。
- 而画布的「首帧 / 首尾帧」两个模式对这条链路是**摆设**（host 根本不发 mode）。

v1.113 在 `buildChannelPayload` 的 zhenzhen 视频分支补两步：

- **mention 规整**：`canonicalizeH3PictureMentions()` 把画布的 `@图1` / `@图片1` / `{image1}` /
  `image 1` 统一成 `<Picture n>`（画布 mention 落盘就是 `{image1}`，云端这条链以前没人换它）；
  编号超过实际张数的夹到最后一档 —— 越界是提交即拒，报错只说参数不合法。
- **首帧点名**：`applyH3FrameCue()` 在选了「首帧」时补 `<Picture 1> 为视频首帧与唯一参考画面：`，
  选「首尾帧」补 `<Picture 1> 为视频首帧、<Picture 2> 为视频尾帧：`；用户自己写过 `<Picture n>`
  的不重复补（幂等）。认不出来的模型（别家 t2v/i2v）一律不动。

回归 `test-cloud-channels` 新增 6 条（补首帧 / mention 换写 / 首尾帧两张 / 越界夹取 /
文生视频不动 / 别家模型不动）。

## v1.112.0 — 2026-12-01

### 新：ZZAI 的 Midjourney 16 个动作（画布可用 12 个）

用户原话（2026-12-01）：**「https://www.zzai.app/pricing?kind=image&vendor=Midjourney
帮我接入这个网站的midjourney模型，并简单说明一下各个模型的区别」**。

ZZAI 的 API 域名是 `api.seedance.nz`（与站点同一套服务，两个域名的 `/v1/midjourney/*`
都能用、同一把密钥），而它的 MJ 协议与 FisherAI **完全一致**（两家同一套上游），
所以复用了画布的 `midjourney` 方言，新增的是**动作路由**（此前只接了 Imagine）：

```
POST {base}/midjourney/generations[,/{action}]   ← SKU=midjourney-{action}，由**路径**决定
GET  {base}/midjourney/tasks/{task_id}           ← 任务号在 data[0].task_id
```

- **host**：`MIDJOURNEY_ACTION_SPECS`（16 条：prompt 必填/可选/不收、参考图区间、
  要不要 task_id/index/direction/zoom_ratio、画布可否用）+ `midjourneyActionPayload()`
  （按动作拼请求体，提交前把「缺任务号 / blend 图不够 / 缺方向 / 提示词超 2000 字符 /
  不可用动作」挡成 422 且带可操作 hint）+ `channelPath(channel, kind, modelId)`
  （**按模型 id 选路径** —— 发错路径不会报错，只会按 Imagine 收钱）。
- **二次动作不用手抄任务号**：Imagine 的结果落盘时把 `mjTaskId` / `mjIndex` / `mjAction`
  写进每张图的 sidecar（`mediaStore.recordForUrl()` 读回）。把四宫格里任意一张连到
  upscale / variation / zoom / pan / remix 节点，host 就自动认父任务与那一格；
  高级设置里的「MJ 任务号 / 四宫格序号」是兜底（手填优先）。
- **界面**：host 随 `/cloud-channels` 下发 `mjProfile`，节点按它出参数
  （保留结果数 / 版本 / 速度 / 任务号 / 序号 / 方向 / 缩放倍数），
  不收提示词的动作放行空提示词，二次动作的宽高比固定 1:1（比例跟着父任务）。
  设置页新增 **「+ ZZAI Midjourney」** 预设（12 条能出图的动作一次带进来）。
- **说明文档**：`docs/cloud-channels-midjourney.md`（16 个模型逐条区别 + 二次动作怎么用 + 计费）。
- 回归：`scripts/test-cloud-channels-midjourney.mjs` 40 → **57 项**（新增路径分叉、任务号两条来源、
  不收提示词、不传 image_urls、提交前 422 且零提交、`mjProfile` 下发）。

## v1.111.0 — 2026-11-24

### 新：画布音频节点接入 Suno 音乐生成（ZZAI 真真AI 的 `suno-generation`）

用户原话（2026-11-24）：**「suno-generation 帮我接这个模型到画布里，我要生成 AI 音乐」**，
紧接着补了一句 **「https://www.zzai.app 就用这个网站里的」**（即端点 `https://api.seedance.nz/v1`）。

vendor 静态目录里早就有「Suno Generation · API」这一条（带版本 / 纯伴奏 / 曲名 / 风格 / 人声偏好），
但 host 的 workfisher 音频分支只会发 `{model, prompt, lyrics?}` —— 端点必填的 `version`
从来没发过，所以在画布上点生成永远是一句 `400 version is required`，界面上看不出缺的是哪一项。

- **真机 + 官方文档对齐的契约**（apimart 的 Suno 文档 + 拿真 key 打 `api.work-fisher.com` 实测）：
  ```
  POST {base}/v1/audio/generations
  { model:'suno-generation', version:'v6'|'v6-wild'|'v6-mini',     ← 必填；v5 那批已下线
    custom:false → prompt 是风格/场景描述（≤3000 字，模型自己作词）
    custom:true  → prompt 就是**歌词**（≤5000 字；instrumental=true 时可省）
    title?（仅 custom 生效，≤80）/ style?（仅 custom 生效，≤1000）/ vocal_gender?（两种模式都生效） }
  → { code:200, data:[{ status:'submitted', task_id }] }
  GET {base}/v1/audio/generations/{id}
  → data.status=SUCCESS，两首在 `data.data.result.music[]`，`data.result_url` 只是第一首
  ```
  三处照抄：① 提交与轮询都走 `/audio/generations`（静态目录里那条 `/music/generations`
  提交能过，但 `GET /music/generations/{id}` 实测 **404**，任务永远等不到结果）；
  ② 一次任务**固定出 2 首**；③ 结果埋在两层 `data` 里的 `music[]`，只认 `result_url` 会丢一首。
- **host**（`src/host/generation/cloudChannels.ts` / `cloudGenerationRouter.ts`）：
  `isSunoMusicModel` + `ChannelMusicProfile`（版本词表 / 一次 2 首 / 字数上限）+
  `sunoMusicPayload()`（按 `audioMode` 把「描述词 / 歌词」摆到对的位置，版本兜底 v6）+
  `sunoMusicTracks()`（沿 `data`/`output` 往下找 `result.music[]`，两首都收，封面图不算音频）。
  提交前把「版本不认识 / 缺描述词 / 缺歌词 / 超字数 / 人声偏好非法 / 通道不是 FisherAI」
  都挡成 422（各自带可操作 hint）——否则用户只会拿到一句英文 400 或「只回来一首」。
  「生成数量」在这条路上**强制按一次提交**（多提交一次就是多付一次钱）。
- **画布**（`src/canvas-ui/canvas/CloudChannelModels.ts`）：音频条目按 `musicProfile` 出
  **三档模式**（音乐生成 / 自定义歌词 / 纯伴奏）+ 高级设置里的 Suno 版本 / 曲名 / 风格标签 /
  人声偏好，且**不给「生成数量」**；`cost: 0` 只用于显示（真实价格以端点账单为准）。
- **通道表**：模型登记在 **ZZAI 真真AI** 那条通道里
  （`{id:'suno-generation', kind:'audio', label:'Suno 音乐生成'}`）—— 画布音频节点上选
  「Suno 音乐生成」即可。FisherAI 是同一套上游、同一套请求体，想换成它也只需把这条模型
  挪到 FisherAI 通道（host 两家都认，`dialect` 决定路径前缀）。
- **验证**：typecheck src 0；`test-cloud-channels` 260 → **276**（+16：musicProfile / 只提交一次 /
  请求体字段与语义 / 轮询路径 / 两首都回来 / 自定义歌词把描述挪进 style / 缺歌词 422 /
  v5 已下线 422 / 纯伴奏免提示词 / **ZZAI 方言同样跑通** / 走错通道 422 / 画布条目的模式与版本下拉）；
  `test-cloud-generation` 41、`test-canvas-cloud-generation` 26、`test-canvas-generation` 65、
  `test-canvas-pages` 91、`test-canvas-last-model` 39、`test-canvas-ui-services` 75、
  `test-cloud-channels-dashscope` 39、`test-cloud-channels-midjourney` 40 全过。
  **真机跑通两次**（`pnpm verify:suno`）：
  - ZZAI（用户指定的那家）：灵感模式，**60s**，HTTP 200，回 **2 首 mp3（3.7MB + 3.5MB）**，都落进素材库；
    轮询中途撞了一次 HTTP 429，退避重试后照常拿到终态（那条重试逻辑本来就是为这种抖动写的）；
  - FisherAI（同上游对照）：73s，回 2 首（4.0MB + 4.2MB）。
  另外为探契约花了约 ¥1.2（`custom=true` + `instrumental=true` + 空 prompt 是**合法请求**，
  见下「踩坑」）。
- **踩坑记录**：探参数时 `custom=true` + `instrumental=true` + 空 `prompt` 是**合法请求**
  （会立即建任务并计费），不像别的字段那样 400 —— 以后探 Suno 要用「故意写错的 version」
  来逼出校验错误，别用「少写字段」的办法。
- **已知取舍**：音频节点只播 `resultUrl`（第一首），所以画布上「一次出 2 首」你只会看到/听到
  第一首；**第二首并没有丢** —— 它和第一首一起落进了本项目的 `media/<项目>/audios/`
  （侧车元数据带 prompt / model，`GET /api/aifisher/canvas/assets/audios?projectId=` 能列出来），
  素材库里找得到。要像视频那样在节点上「历史 2」翻看，得给音频节点也补一套 history（下一版）。
- ⚠️ 这轮改了 host 半：**要重启一次 DSH**，然后刷新画布页。

## v1.110.0 — 2026-11-24

### 修：FisherAI 声音克隆（`minimax-voice-clone`）报 `requires exactly one audio_url`

用户原话（2026-11-24）：**「声音克隆报错了帮我看看」**。画布上「克隆试音｜旁白 01」节点失败，
节点里存的错误是
`云端通道「FisherAI」生成失败（HTTP 400）：{"code":"invalid_parameter","message":"minimax voice clone requires exactly one audio_url"}`。

- **根因不在模型**：画布音频节点把参考音频放在 `body.audios` 里，但 host 的通道分支只给
  **视频**节点收参考音频（`kind === 'video'`），音频节点连的那条线在提交前就被丢掉了 ——
  请求体里只剩 `{model, prompt}`，端点当然说「没有 audio_url」。这个模型是 vendor 静态目录里的
  条目（带「声音克隆」模式和精度/降噪等高级参数），host 按同名落到 FisherAI 通道，
  两边对「音频输入怎么发」的理解不一致。
- **真机探到的契约**（2026-11-24，先用不存在的 URL 探参数，两次任务都 `usage.amount=0` 全额退款，
  没花克隆的钱）：
  ① 参考音频在 **`metadata.audio_url`**（字符串、恰好一条、公网直链）—— 放顶层 `audio_url` /
  `audio_urls` / `audios` 一律 400 `requires exactly one audio_url`；
  ② `metadata.custom_voice_id` **必填**，且「字母开头 + 至少 8 位字母数字」（`probe_voice_001`
  带下划线被拒，`probevoice001` 才过）；
  ③ 克隆精度 / 参考音降噪 / 音量标准化 / 合成模型也都在 `metadata` 里 —— 放顶层不报错，
  但会被静默忽略、按默认值跑；
  ④ 收尾是 `data.status` + `data.result_url` + `data.data.content.audio_url`（同一份 mp3 两个签名域）。
- **改法**：`cloudGenerationRouter.ts` 的参考音频改成视频与音频都收，走同一个
  `POST /files/upload` 换公网直链；`cloudChannels.ts` 新增 `isWorkfisherVoiceCloneModel` /
  `voiceCloneVoiceId` 与 workfisher 音频分支 —— 参数全部搬进 `metadata`，
  `custom_voice_id` 没填时兜底生成（`vc` + 节点 id + 时间戳 base36），填了不合规则**提交前**
  422 `CHANNEL_VOICE_ID_INVALID`（否则只是端点一句 400）。`buildChannelPayload` 抛出的
  `ChannelRequestError` 现在会转成 422 回给界面，不再冒成未处理异常。
- **验证**：typecheck src 0；`test-cloud-channels` 新增 **12 项**（没连音频 422 / 参考音频先上传 /
  `audio_url` 在 metadata / 兜底与透传 `custom_voice_id` / 非法 id 422 / 参数全在 metadata /
  轮询顶层 task_id / 两个签名地址只算一条），该套 **260 项全过**；
  `test-cloud-generation` 41、`test-canvas-cloud-generation` 26、`test-canvas-generation` 65 全过。
  **没有真跑一次付费克隆**（¥4.16/次）：请求形状是按端点自己的校验信息逐条探出来的，
  最后一次真生成请用户在画布上按「确认本批生成与费用」。host 改动**需重启 DSH**。

## v1.109.0 — 2026-11-24

### 新：接入 ZZAI 的 MiniMax Speech 2.8 语音合成（`minimax-speech-2.8-turbo` / `-hd`）

用户原话（2026-11-24）：**「帮我接这个模型minimax-speech-2.8-turbo」**，附定价页
`https://www.zzai.app/pricing?kind=audio&sort=hottest`。

- **一条音频模型**：异步 `POST /v1/audio/generations` → 轮询 `GET /v1/audio/generations/{id}`。
  画布音频节点上选「MiniMax 语音 2.8 Turbo」即可：台词直接写进提示词，音色在
  「高级设置 → 音色」里选（10 个系统音色，默认 `male-qn-qingse`）。
- **请求体就三件**：`{model, prompt, metadata:{voice_id}}`。`prompt` 是**台词本身**（不是风格描述），
  端点对 5–10000 字之外直接 400（`prompt length must be between 5 and 10000 characters`），
  所以 host 在提交前先挡成 422 `CHANNEL_SPEECH_TEXT_INVALID`，文案说清是台词长度。
- **不传 `voice_id` 不会退回默认音色**：任务能提交、跑完才 FAILURE
  （`voice id does not exist`）。所以 host 兜底 `audioProfile.defaultVoice`，画布上同时给音色下拉 ——
  否则用户看到的是一句「模型坏了」，而真正缺的是一个字段。
- **同一份 mp3 的两个地址只算一条结果**：收尾里 `data.result_url`（xiaoyaoyou 域名）与
  `data.data.content.audio_url`（COS 域名）指向同一份文件，通用收集按完整 URL 去重会算成两条 →
  画布上多出一个「同一句话」的音频。新增 `dedupeResultRefs`：**只对音频**按文件名去重
  （图片/视频不动，它们同名的两个 URL 真是两张不同素材）；按次提交的合并路径也走同一套。
- **真机付费验证**（本次合计约 **¥0.053**，钱包实数）：
  ① 22 字台词 → 约 6 秒回 mp3（`data.result_url` + `data.data.content.audio_url` 两个地址），
  扣 **¥0.01157**；
  ② 6 字台词扣 **¥0.003142**（10 个音色各试一条，全成功）—— 短台词基本就是最低消费；
  ③ 第一轮拿 1 个字试 14 个候选音色 → 全部 HTTP 400（**顺带确认了台词下限 5 字**，
  这一轮不花钱）；
  ④ 故意传错音色 → 提交成功、跑完 FAILURE `voice id does not exist`，`usage.amount = 0`（退款）——
  这就是「试音色不花钱」的依据；
  ⑤ 收尾又用**产物里的同一个构造器**真跑了一条 19 字台词：7.1 秒成功，扣 **¥0.01**，
  两个地址文件名一致（去重后正好 1 条）；
  ⑥ HD 只跑了 estimate（¥0.0129/条，约为 Turbo 的 2–4 倍），没真跑。
- 落点：`cloudChannels.ts`（`isZzaiSpeechModel` / `ZZAI_SPEECH_PROFILE` / `ZZAI_SPEECH_VOICES` /
  `zzaiAudioProfile` + zhenzhen 音频分支 + `publicChannel` 的 `audioProfile`）、
  `cloudResult.ts`（`dedupeResultRefs`）、`cloudGenerationRouter.ts`（台词长度 422 + 音频去重）、
  `CloudChannelModels.ts`（`audioEntry` 带音色下拉）、`CloudChannelPanel.ts`（ZZAI 预设补两条音频）、
  `src/host/index.ts`（纯函数出口）；本机 `cloud-channels.json` 的 zzai 通道加第 11 条模型
  （备份 `.bak-v1109`）。host 改动**需重启 DSH**；client 产物刷新画布页即生效。
- **验证**：typecheck src 0；`test-cloud-channels` 新增 **17 项**（`audioProfile` / 请求体三件 /
  顶层 TaskDto 轮询 / 两个地址去重 / 兜底音色 / 台词长度 422 / 「生成数量 2」按次提交 /
  画布条目的音色下拉与文案 / 5 条纯函数断言），全量 **244 项通过**。顺手把一条按 LF 写死的
  vendor 断言（补丁 3.13）改成不吃行尾 —— 这个工作副本是 Windows 拷贝（CRLF），
  升级 v1.108 之后它会假红。

## v1.108.0 — 2026-11-23

### 性能：手势期不再 setState（P0 v2）

用户 2026-11-22 问 **「现在感觉是帧率的问题，你说 gpu 渲染有效果吗？」**。判定：画布是 DOM+SVG，
平移写 `#canvas-viewport-content` 的 `translate3d`，合成与光栅本来就在 GPU 上 —— **没有「开 GPU 渲染」
这个开关**；只有换 WebGL 内核（PixiJS/Konva/自写）才真能提帧率，代价是节点内文本编辑 / 视频播放 /
生成按钮 / 拖拽命中 / 切刀全部重写（vendor 树还不可改写），**现在否决**。能省的是每帧开销：读代码
定位三处 —— ①每个 wheel tick 都 `setState` 重渲染（`canvasViewport.ts` 先 `writeTransform` 再
`updateViewport`；`canvasEdges` 的可见性 `useMemo` 依赖 `viewport.x/y/zoom`，边每 tick 全量重算）；
②点阵 rAF 每帧写 6 个 CSS 变量 + 3 层 `background-position` + 一层 `radial-gradient` 遮罩；
③图片全分辨率直出 + 视口裁剪边距固定 ±1600 世界 px（与 zoom 无关）。

- **改法**（vendor 整文件覆盖 `scripts/patches/aifisher/src/stable/canvas/canvasViewport.ts`）：
  1. 每个 wheel / 拖拽平移事件**立刻**写 transform（跟手，不等 React）；
  2. 交给 React 的状态按 **90ms** 合并通知（首发立即、期间合并、停手补齐）；
  3. 状态换成**活快照**：`x/y/zoom` 是 getter，读的永远是最新值 —— 于是悬停、节点状态更新这类
     与视口无关的渲染都不会把 transform 写回旧位置，事件处理里读到的也永远是最新视口；
  4. **指针按下 / 键盘按下前同步补齐**：框选、建节点、连线都按 state 里的视口算起点，不会偏。
- **读数**：`window.__FISHERAI_CANVAS_VIEWPORT_STATS__()` → `{ wheelTicks, stateSyncs }`
  （打了多少 wheel vs 真正提交给 React 多少次），真机上拖一段就能读。
- **实测**：jsdom 24 连滚（Alt+平移）→ `stateSyncs ≤ 4`（改动前每个 tick 一次 = 24 次）；
  63 套 **3519 项**（`test:perf` 31 → **42 项**，新增合并/补齐/回写/按指针四项断言）；
  真机 `BROWSER_ONLY=canvas,grid-pan,canvas-ui-scale` 全 **fail=0**，网格与节点仍 1:1 同速。
- **没解决的**（下一步）：大图光栅/解码本身的开销 —— LOD 三档（zoom<0.3 只画标题色块）与
  裁剪边距随 zoom 收缩；这两条要新传 `zoomBucket`，不能靠 `zoom` 判断（Image/Text/Video 的
  zoom 被 `idleZoomIndependentTypes` 强制为 1）。

## v1.107.0 — 2026-11-22

### 性能：手势降载 + 缩略图管线（用户「画布浏览起来还是有点卡」，先做 P0+P1）

用户原话（2026-11-22）：**「现在画布浏览起来还是有点卡，有没有什么开源项目能解决这个办法？
提出解决建议？」**，我给了诊断 + 开源选型（sharp / Konva / Pixi / LiteGraph / React Flow 否决）
之后，用户拍板 **「P0+P1」**。

先量了体量（不做性能结论只凭手感）：12 个项目、最大项目 54 节点 / 40 边；素材 441 个文件
615MB，其中 **178 张 PNG 合计 270.8 MPix**（RGBA8 解码 ≈ 1.01GB），单张最大 3840×2160 /
12.5MB —— 而节点卡显示尺寸只有 360×420。结论：**不是节点数量级问题，是每张卡的渲染开销
（全分辨率解码 + 全屏模糊 + 全屏重绘）**。

- **P0 手势降载**（`src/client/canvas/gesture.ts`）：平移 / 缩放 / 拖拽期间给容器打
  `data-canvas-gesture="pan|zoom|drag"`，样式把「动起来纯亏」的四样东西关掉 ——
  65+ 处 `backdrop-filter: blur(18–20px)` 的全屏玻璃、卡片 `shadow-*` 大阴影、连线的
  `feGaussianBlur`、点阵提亮层（带 `radial-gradient` 遮罩的全屏平铺图）；停手 **180ms**
  恢复。只认落在画布底盘 / 缩放条上的事件（右栏对话、项目库里的滚轮不触发），按下不动不降载
  （单击不该关模糊），拖过 3px 才算拖拽。样式规则右侧全写成具体类/属性选择器，
  不写 `*` —— 属性一翻转就整页重匹配的话等于又添一处抖动。
- **P0 点阵/连线一起降载**：点阵提亮层在降载期间 `visibility: hidden`（不是 opacity: 0，
  这才真的跳过绘制），生成中噪波点阵同理。
- **P1-1 缩略图管线**（host `src/host/canvas/mediaRouter.ts` + client
  `src/client/canvas/thumbs.ts`）：`GET /media/<项目>/<类型>/<文件>?w=1024` 有缩略图回缩略图
  （`x-aifisher-thumb: hit`），没有就先如实回原图（`miss` + `cache-control: no-store`，
  否则同一 URL 永远换不成缩略图）；`POST /media/thumb` 负责落盘（只认素材库里真实存在的
  文件，宽度白名单 256/512/1024/2048）。生成放在**浏览器**：用已经解码好的那张图
  `createImageBitmap(img)` → `OffscreenCanvas` → webp，**不给插件加 sharp/libvips 这类原生
  依赖**（本机连 ffmpeg 都没有，现有 `/media/thumbnail` 在这台机上是不可用的）。
  画布侧只观察节点层里 `naturalWidth ≥ 1600` 的图（小图不缩、远程直链不动、图片预览/裁剪等
  需要原图的浮层不在这一层），最多 2 个并发，手势期间与页面隐藏时不动手。
  改的是 DOM 的 `src`，vendor 的 `resultUrl` 没变 → React 不会覆盖回来（与 textPreview /
  canvasGrid / knife 同一条「DOM 侧同位观察」路线）。
- 排查口径：`canvasAppBuildInfo()` 里多了 `gesture`（当前降载状态 / 切换次数）与
  `thumbs`（层内图片数 / 已换缩略图数 / 生成数 / 失败数）两段读数。
- 验证：typecheck src 0；新增 jsdom 套件 `test-canvas-perf`（**31 项**：缩略图路由的
  miss/hit/no-store/非法宽度/外部 URL 拒绝 + 画布侧换 src 与小图跳过 + 手势四种情形）；
  全量 **63 套 3508 项**，唯一 bad 是 `test-media-editing`（本机没装 ffmpeg 的既有例外）。
  真机（headless Chromium）在**每个**画布场景里加了一条同步探针：打上 `data-canvas-gesture`
  读 computedStyle —— `backdrop-filter` 必须变 `none`、`box-shadow` 变 `none`、点阵提亮层
  `visibility: hidden`，摘掉属性后原样恢复。
- 本轮**没做**（留给后面）：LOD 三档（`zoom < 0.3` 只画标题色块，需要给 vendor 补一个
  `zoomBucket` prop —— 现在 Image/Text/Video 的 `zoom` 被 `idleZoomIndependentTypes`
  强制成 1，拿不到档位）、连线流动动画从每帧 `setState` 改成 CSS `stroke-dashoffset`。
- 已知取舍：节点卡里一律用 1024px 宽的缩略图，缩放到 **300% 以上**时大图会略软；
  双击进图片预览看到的是原图。

## v1.106.0 — 2026-11-22

### 调色合成器：输入节点双口 + 缩略图可拖可拉（用户三条要求）

用户原话（2026-11-22）：**「接入调色节点之后这里输入的图间距大一点，可以解散自由调整。
并且加上阿尔法透明输出端口。输出来的是遮罩图；出现一个 bug，shift+ctrl+鼠标右键接到了
输出端，我之前的要求是接到预览」**。

- **缩略图间距 6 → 14px**：十层叠在一张卡片里时不再挤成一摞；行距与行高一起由
  `ROW_GAP` / `params.rowHeight` 决定，端口位置仍按缩略图实测位置对齐（不写死）。
- **缩略图可拖着换顺序**：按住某张图上下拖就是排序，落点那张会亮一圈描边。
  换顺序换的是「哪张图占哪个端口位」，所以连线**跟着图走**（颜色口与 α 口一起重映射，
  `remapInputPorts`）—— 否则只是挪一下缩略图，「放置 · 图层 3」那条链就接到别的图上去了。
  顺序存进输入节点的 `params.order`（按上游原始下标记），重开合成器还是这个顺序；
  `Ctrl+Z` 撤销时槽位与端口一起回去。
- **节点右下角加了行高把手**：上下拖动改缩略图高度（40–260px），节点总高与所有端口
  跟着动，双击复位 96px。十层的大卡片可以压扁到半屏，也可以拉高看清每张图。
- **输入节点每张图两个输出口（Blender Image 节点的 Color / Alpha）**：
  端口 `0..N-1` 仍是彩色口（老图语义完全不变），`N..2N-1` 是新增的 **α 口** ——
  虚线边 + 口外一颗 `α` 小字，悬停提示「遮罩 N · 层名（透明通道）」。
  α 口吐的是**黑白遮罩**：底图纹理过一次全屏 pass，把 `.a` 写进 RGB（口径与「遮罩」节点
  一致：黑 = 透明、白 = 不透明，alpha 也等于它），所以接进混合的系数口（读 `.r`）
  或 Alpha 上叠（读 `.a`）都不会反。遮罩按输入图版本缓存，底图换了会一起失效；
  这一 pass 换过 program / FBO 后都会还回去（否则下游那次 draw 会画进遮罩纹理里）。
- **修：Shift+Ctrl 的键位接错了**。以前 `Ctrl+Shift+点击` 接的是**输出**（当时按 Blender
  的 Viewer 反过来理解），用户要的是接预览。现在：`Shift+点击` / `Shift+Ctrl+左键` = 接预览，
  `Shift+Ctrl+右键` = 接输出（不按修饰键的右键仍然只做合线 / 切刀，不会被这个手势吞掉）。
  README 与画布左下角提示条同步改写。
- 验证：typecheck src 0；新增 jsdom 套件 `test-canvas-compositor-input`（33 项：双口契约 /
  换顺序后的端口重映射 / 行高拖动与复位 / Shift+Ctrl 两种键位 / α 口拖线）；
  `test-canvas-compositor` 325 项（1 张图的输出口断言按新契约改成 2）。
- 真机（headless Chromium，新场景 `compositor-alpha`，截图 `docs/shots/canvas-compositor-alpha.png`）：
  半透明素材（左半红 alpha=200 / 右半全透明）上，彩色口直通时左半读回 `[255,0,0]`；
  把 α 口拖到预览后左半变 `[200,200,200]`、右半 `[0,0,0]` —— α 口确实是「透明程度做成的
  黑白遮罩」，不是把原图原样递过去。

## v1.105.0 — 2026-11-22

### 新：接入 ZZAI 的 GPT Image 2.6 低价版（`zhenzhen-image-g-v2.6-lowprice`）

用户原话（2026-11-21）：**「在画布接入这个模型 zhenzhen-image-g-v2.6-lowprice」**，
定价页 `https://www.zzai.app/pricing/zhenzhen-image-g-v2.6-lowprice?kind=image`。

- **一条通道模型**：文生图 / 参考图编辑（最多 16 张参考图），档位 `1K` / `2K` / `4K`，
  节点上多出「画质」（`auto`/`low`/`medium`/`high`/`xhigh`/`max`）与「输出格式」
  （`png`/`jpeg`/`webp`）两个下拉，默认 1K + auto + png。
- **没有「生成数量」**：这个端点的 `n` 固定 1（实测传 2 直接 400
  `supports 1K, 2K, 4K and n=1`），所以界面上不给那个控件；host 侧也把这条模型
  归进「一次请求只提交一次」的集合，老节点上残留的「生成数量 3」不会变成 3 次付费提交。
- **请求体与同通道其它图像模型不同**：`size` / `resolution` / `quality` / `output_format`
  都在**顶层**（Seedream 那套在 `metadata` 里）。照 Seedream 的写法发过去不会报错，
  只会把这些参数全忽略 —— 所以单独一条分支，并钉了逐字段断言。
- **提交与轮询是两种包装**（真机踩到）：提交回的是**顶层 TaskDto**
  `{id, task_id, status:'queued'}`，轮询才是 `{code:'success',data:{status:'SUCCESS',result_url}}`。
  host 的两个解析函数本来就两边都认，这里补了注释与回归，免得下次照 `data.task_id` 去读。
- **价格**：1K 固定 ¥0.044/张（estimate `basis=fixed`）；2K / 4K 按实际用量结算
  （estimate 实测 ¥0.236 / ¥0.315）。画布条目里按档位写进 `cost`，批次确认卡能显示估算。
- 预设：设置 → 闭源服务 →「+ ZZAI 真真AI」一键预设里多一条
  「GPT Image 2.6 低价版」；本机 `cloud-channels.json` 的 zzai 通道已直接补上这条模型
  （第 10 条，备份 `.bak-v1105`）。
- **真机付费验证**（本次 ¥0.132，钱包 15.013388 → 14.881388）：
  ① 文生图 1K/high/png → 1254×1254 PNG 1.58MB，扣 ¥0.044；
  ② 参考图编辑（先 `/v1/files/upload` 换公网直链，白杯改祖母绿）→ 1254×1254 PNG 1.83MB，扣 ¥0.044；
  ③ 2K/4K 只跑 estimate（¥0.23625 / ¥0.315），另有一次早期提交也成功（¥0.044）。
  请求体全部由**产线同一个构造器** `buildChannelRequest` 生成，不是手写 curl。
- 落点：`cloudChannels.ts`（`isZzaiGptImageModel` / `ZZAI_GPT_IMAGE_PROFILE` /
  `zzaiGptImageResolution` / `zzaiImageQuality` / `zzaiImageOutputFormat` + 图像分支）、
  `cloudGenerationRouter.ts`（singleShot 集合）、`CloudChannelModels.ts`（条目：
  档位/画质/格式/16 张参考图/无生成数量/cost）、`CloudChannelPanel.ts`（预设）、
  `src/host/index.ts`（纯函数出口）。
- **验证**：typecheck src 0；`test-cloud-channels` **232 项**（新增 21 项，含画布条目断言）；
  全量 jsdom 见下方收口记录；真浏览器 `BROWSER_ONLY=channels` 的预设个数不变（仍是 5 个）。
  host 改动**需重启 DSH**；client 产物刷新画布页即生效。

## v1.104.0 — 2026-11-22

### 新：ZZAI 图层拆分组再添 Seedream 5.0 Pro（`dola-seedream-5.0-pro-layer-decomposition`）

用户原话（2026-11-21 深夜）：**「dola-seedream-5.0-pro-layer-decomposition 再接一个这个图像拆分模型」**
（价格页 `https://www.zzai.app/pricing/dola-seedream-5.0-pro-layer-decomposition?kind=image&capability=layer-decomposition`）。

- **不用改请求代码**：这一族六条（pro / flash / 5.5 × 国内站 / 海外站）v1.101 起就按 `-layer-decomposition` 后缀识别，
  Pro 的请求体与 Flash 逐字段相同（恰好 1 张图、`auto/1k/1.5k/2k`、`output_format:png`、prompt 可选 0~2000 字），
  不同的只有拆分粒度与单价（参考价 ≤236 万像素 ¥0.27/张、以上 ¥0.54/张）。
- **本机 ZZAI 通道加第 9 条模型**，显示名「图层拆分 · Seedream 5.0 Pro」，`imageProfile` 随 `/cloud-channels` 下发
  （图层拆分模式 + 四档 + 只吃一张图），画布下拉选它即可。
- **一键预设**：`CloudChannelPanel` 的「+ ZZAI 真真AI」预设补上 Pro 条目，新装/重建通道时两条图层拆分都能直接勾。
- **真机付费验证**（同一张 1424×800 源图）：Pro 62 秒出结果，回执 3 张（底图 + 2 个图层：`Underwater Tyndall beams`、
  `Water surface glints`），扣 **¥0.9567**；`layerStack` 文档尺寸 / 每层 bbox 齐全，按 bbox 缩放拼回的像素复核
  平均通道差 **15.84**（反证：不缩放、原尺寸贴在 bbox 左上 = 18.99），与 Flash 同一套几何语义。
  同一张图 Flash 会拆成 11 张（¥1.232）—— Pro 更粗更语义化、Flash 更碎，按需求选。
- 验证：typecheck src 0 错；`test-cloud-channels` 新增 2 条 Pro 断言（请求体与 Flash 同形、通道表带同一份 `imageProfile`），
  族识别断言本就含 Pro；jsdom 全量 **61 套 3439 项**通过（唯一红是 `test-media-editing` 的「本机找到 ffmpeg」前置，
  这台机没装 ffmpeg，属既有例外）；真浏览器 `BROWSER_ONLY=channels` fail=0。

## v1.103.0 — 2026-11-21

### 新：复制并移动（`Shift+D` / `Alt+D`），主画布与调色合成器同一套手感

用户原话（2026-11-21）：**「做一个画布功能，节点复制并移动。按alt或者shift+d。调色节点也要」**。

- **主画布**：选中节点按 `Shift+D`（或 `Alt+D`，同义键）→ 整批复制、原地偏移 40px、被复制出来的
  这批复刻直接进入抓取：移动鼠标副本跟着走，再按 `X` / `Y` 锁轴，左键 / `Enter` 落下，
  `Esc` 连这批副本一起取消（Blender 的 duplicate 手感，和既有的 `G` / `X` / `A` 同一套规则）。
  复制本身进撤销栈：`Ctrl+Z` 一步回到复制之前（落下时补提交，复制完没移动也算一步）。
  为什么是 40px 而不是「跳到鼠标处」：复制出来的东西往往要在旁边接着排，落在指针上会盖住原节点、
  也看不清到底复制成功了没有。
- **连线语义 = 链接式复制**（和 `Ctrl+C / V` 一致）：选中集合内部的线整段复制到副本上；
  副本连到**没被选中**的上游时继续指着原上游 —— 复制一张参考图 / 一个调色节点立刻能接着用，
  不用重新接线。`Ctrl+C/V` 本身没动。
- **调色节点同样能复制**：节点数据是整份克隆，`resultUrl`（卡上显示的那张调色结果）与
  `compositorGraph`（合成器的节点/参数）一起带过去 —— 副本打开合成器看到的就是复制那一刻那张图，
  不是一个空节点。
- **调色合成器里也能用**：`Shift+D` / `Alt+D` 复制合成器里的效果节点（同一个偏移 40px + 立刻抓取 +
  `Esc` 连副本取消 + 一步撤销）。连线同样按「副本为落点」复制，所以复制一个色彩平衡 / 混合节点
  会顺手把它的输入接好；**输入 / 输出 / 预览是固定节点，不参与复制**（一张图只有一份）。
  左下角快捷键条补了 `Shift+D=复制并移动`。
- 快捷键说明面板补上 `A / Alt+A`、`G → X/Y`、`Shift+D / Alt+D`、`X` 删除四行（此前这几条只有代码里有）。
- 落点：vendor 补丁 3.16（`canvasCommands.ts` 9 处锚点；`deleteCanvasNodes` 导入、复制出口、
  抓取对象加「这是复制出来的」标记与「取消时还原哪个选区」、`Shift+D` 键位、依赖数组）；
  合成器侧在 `src/client/canvas/compositor/editor.ts` 的 `duplicateSelection` / `startGrab` / `finishGrab`。
  上限与红线不变：生成中（`loading/queued`）的节点仍不能复制（和 `Ctrl+C` 同一条提示）。
- **验证**：`test-canvas-blender-keys` 补了复制链（Shift+D 偏移 40 / 跟手 / 落下 / `Ctrl+Z` 撤回 /
  `Alt+D` / `Esc` 整批取消 / 调色节点副本带 `resultUrl`）；`test-canvas-compositor` 补了
  （复制效果节点、固定节点不复制、一步撤销、Esc 不留空撤销步）。全量 jsdom **61 套 3422 项**
  （唯一的 `test-media-editing` 仍是本机没装 ffmpeg 的既有例外）。真机新增 `?xduplicate=1` 场景
  （`BROWSER_ONLY=duplicate`）只验与指针无关的三件事（复制出一张 + 选中 + 内容整份带过去 + Esc 撤干净）、
  `BROWSER_ONLY=canvas,node-search,knife,reroute,compositor,duplicate` 全 fail=0 ——
  真浏览器里**合成的 PointerEvent 驱动不了 vendor 的指针抓取**（既有 `G` 抓取同样不动），
  位移口径（+40px / 跟手 / 落点）由 jsdom 两套守着，不拿真机合成事件去量。

## v1.102.0 — 2026-11-21

### 改：图层拆分结果做成「一个 PSD 节点 + 上叠链 + 可下载 .psd」

用户原话（2026-11-21，附截图）：**「现在出现一个问题，接入调色节点后它的图层混合方式不对，顺序也不对，
我想要走的是通过混合节点的方式来混合，并且保留正确的位置；还有这样拆分出来的图堆叠的形式不好看，
就做成一个psd节点，接入调色节点」**，随后补一句 **「psd节点可以下载导入ps里」**。

三处都是 v1.101 的「摊开成 N 个节点」做不到的，这版整个换掉：

- **主画布上只留一个节点**：图层拆分的结果挂在节点的 `layerStack` 上（每层 URL + `boundingBox` 矩形 +
  zindex），卡片显示「N 层」徽标、**不再画那一叠卡片**。点「转成 PSD」把各层按位置扁平合成一张图写回
  **同一个节点**（标题是默认的「图片生成」时顺手改成「图层文档 · N 层」），画布上不会多出 11 个节点。
- **调色合成器里一层一个输入口**：上游是图层文档时，输入节点按 zindex（底图在最下）展开成 N 个输出口，
  口上带层名（`图层 1 · 绿块`）。默认图自动铺「**放置 → Alpha 上叠**」链：
  `输入(底图) → [放置(层1) → 上叠(层1)] → [放置(层2) → 上叠(层2)] → 输出/预览`。
  每层都能在 `输入口 → 放置` 之间插效果节点，逐层调色后仍按原位叠加（这正是用户说的「通过混合节点来混合」）。
- **位置真的按 bbox 贴**：新增合成器节点「放置」（4 个参数：X / Y / 宽 / 高，归一化到文档）。
  图层拆分的每层 PNG 是「元素区域等比放大的裁片」（实测 bbox 588×220 的图是 1062×397，两向都是 1.806 倍），
  所以正确的贴法是**按 bbox 矩形缩放贴**、矩形外透明。这条结论是用 PIL 对真机回执做四种假设的像素对比
  定下来的（这种假设与原图平均通道差 17.6，其余 26.7 / 27.2）。
- **下载 .psd**：新增 `psdWriter.ts`（RGB/8bit/每层一个普通像素图层的极简 8BPS 编码器，非预乘 alpha，
  图层矩形 = bbox）。节点上的「下载 PSD」直接下载一层一个图层的 `.psd`，Photoshop 打开即可继续编辑。
  真机验证：Pillow 能读出 `64×48 RGBA / 2 层 / 矩形 (0,0,64,48) 与 (10,8,34,28) / 图层名`。
- **验证**：jsdom 全量 61 套 3393 项（新增图层端口/上叠链/PSD 字节解析、PSD 回写、vendor 补丁断言）；
  真浏览器新增 `compositor-layers` 场景读预览像素：绿块中心 `[30,200,60]`、红块（50% 透明）中心
  `[120,50,80]`（红蓝各半）、两处空白 `[20,60,120]`（底图），9 条断言全绿。

## v1.101.0 — 2026-11-21

### 新：图层拆分（ZZAI 的 Seedream `*-layer-decomposition`）

用户原话（2026-11-21）：**「帮我接这个模型 dola-seedream-5.0-flash-layer-decomposition，我要测试图层拆分功能。
并接入调色节点测试。」**（定价页
`https://www.zzai.app/pricing?sort=hottest&kind=image&capability=layer-decomposition`）

- **模型**：设置 → 闭源服务 → OpenAI 通道 → ZZAI 真真AI 里勾「图层拆分 · Seedream 5.0 Flash」
  （`dola-seedream-5.0-flash-layer-decomposition`）。识别按 `-layer-decomposition` 后缀，
  所以同族的 pro / 5.5（国内站 `seedream-v5-*` 与海外站别名 `dola-*`）都认，换一条不必改代码。
- **一次产出底图 + N 个透明图层**：画布节点上就是「历史 N」里的一串结果（第一格是底图、后面是透明 PNG 图层）。
  提示词**可留空**（空着 = 上游自动识别主要元素），档位是 `自动 / 1K / 1.5K / 2K`（端点不认 4K），
  底图固定要 `png`（图层是透明 PNG，底图有损会让后续合成对不上）。
- **一次生成只提交一次**：图层拆分按**实际输出张数**计费（实测 11 张 ¥1.232），
  所以「生成数量」在这条路上被强制成 1 —— 叫 3 次就是把同一张图拆三遍、付三次钱。
- **「摊开 N」接调色节点**：图片节点头部的历史指示器旁边多一颗「摊开 N」。
  点它会把这次的多张结果摊成画布上独立的图片节点（标题按 zindex 命名：底图 / 图层 1 / 图层 2 …），
  并在右边新建一个 `Color Grade` 调色节点把这些图**全部接上** —— 调色合成器的输入节点按上游图片数出端口，
  所以打开就是「一层一个输入口」，可以逐层调色再合成。落位复用截帧那套「贴右缘 + 避开已有节点」算法。
- **踩到的坑（结果顺序）**：真实回执里同一个底图会出现**两次且域名不同**
  （`data.result_url` 走 `rh-hk-images.xiaoyaoyou.com`、`data.data.content.image_url` 走 COS 域名，
  指向同一份对象）。通用结果收集按完整 URL 去重 → 画布上多出一张底图、后面每一格都错位。
  所以图层拆分这条链只认 `data.data.content.image_urls`（上游按 zindex 排好的顺序表）并按**文件名**去重。
- **上游拉图超时**（实测踩到）：素材先换成端点图床的签名直链、再由上游模型去下载，图太大（那次 8.8MB）
  就会失败，报错只有一句「File processing failed due to a timeout while downloading the image」。
  现在这种失败会补一句人话 hint（换张小图 / 稍后重试 / 这次不扣费），别的失败文案不变。

## v1.100.0 — 2026-11-21

### 新：视频超分节点（ZZAI 的 `Topaz-Upscale-LowPirce`）

用户原话（2026-11-21）：**「现在想要做视频超分节点，接入模型 Topaz-Upscale-LowPirce
地址：https://www.zzai.app/pricing?kind=video&capability=video-upscale」**。

- **节点形态**：右键「添加节点 → 视频超分」/ Shift+A 搜「超分」建出来的是**预置好的 `Video` 节点**
  （标题「视频超分」、模型「视频超分（Topaz）」、模式只有「视频超分」、目标 1080p）。
  不是新的 `node.type` —— vendor 的生成链路、批次审批、历史/截帧、agent 契约全都按 `type === 'Video'`
  分流，另开类型等于把这十几处门禁逐个复制一遍。实现上 `createCanvasNode` 收到预设类型
  `Video Upscale` 就先换成 `Video` 再预置（`scripts/vendor-aifisher.mjs` 3.12 段，16 处锚点）。
- **只收一段源视频**：`metadata.video_url` 恰好 1 条；`resolution` ∈ `720p` / `1080p` / `2K` / `4K`
  （**2K/4K 是大写 K**，与 H3 那套全小写档位词不兼容）；`quality` ∈ `Ultra` / `Max` / `High` /
  `Medium` / `Low`（默认 `Max`）。提示词、秒数、宽高比都不参与上游提交，所以节点上
  **没有提示词框**、**不显示假的「4 秒」**（时长由上游读源视频，计费按输出秒数含小数）。
- **请求体单独一条分支**（`buildChannelPayload` 的 zhenzhen 超分分支）：只回
  `{model, metadata:{video_url, resolution, quality}}`；漏了源视频时先给可读的 422
  `CHANNEL_SOURCE_VIDEO_REQUIRED`，而不是让上游「提交成功、跑完没结果」。
  生成数量对超分**强制 1**（同一段源视频重跑没有意义，还会重复扣费）。
- **画布侧**：`CloudChannelModels.videoEntry` 对 `profile.upscaler` 只出一个「视频超分」模式
  （`video-edit`，1 段视频）、`promptOptional: true`（composer 放行空提示词、收起提示词框）、
  高级设置里出「超分模型」下拉（默认 Max）。`canvasGeneration` 的「必须写提示词」守卫同步放行。
- **出厂配置**：设置页「+ ZZAI 真真AI」预设从 6 条变 **7 条**（多出「视频超分（Topaz）」）；
  本机 `cloud-channels.json` 里已有的 zzai 通道也补了这一条（label「视频超分（Topaz）」）。
- **计费**（人民币 / 输出秒）：Ultra 0.08、Max 0.06、High 0.05、Medium 0.04、Low 0.03；
  再乘档位倍率 720p ×1 / 1080p ×2 / 2K ×3 / 4K ×4。
- **真机付费验证**：5.17 秒源视频 → 720p + Low，`POST /v1/video/generations` 提交 → 轮询
  `SUCCESS` → 落盘 5 秒 1272×720 MP4（4.18MB），`usage.amount = ¥0.15501`，与
  「秒数 × 0.03 × 1」一分不差；钱包 19.933064 → 19.778054。结果直链是对象存储的 TOS 地址，
  host 下载时不带通道 Authorization（带了会被 TOS 拒成 `Unsupported Authorization Type`）。
- 回归：`test-cloud-channels` 171 项（新增超分请求体/档位大小写/缺源视频/vendor 补丁 8 项）、
  `test-canvas-node-search` 68 项（候选 9 → 10 种、搜「超分」第一名、预设落成 Video + 1080p）、
  `test-canvas-video-references` 36 项（注册表 4 项 + 真 DOM composer：单模式 / 收起提示词 / 1080p）。

## v1.99.0 — 2026-11-21

### 新：接上 ZZAI 真真AI（`api.seedance.nz`）的 MiniMax H3 ComfyUI 系列

用户原话（2026-11-21，附 `https://www.zzai.app/pricing?tag=comfyui` 截图）：
**「我想要接右侧网站的 minimax h3 模型」**，随后一句 **「把它接到我的画布插件里」**。

- **新请求方言 `zhenzhen`**：`detectChannelDialect` 认 `*.seedance.nz` / `*.zzai.app` /
  `*.openzhenzhen.com`；设置页方言下拉多一项「ZZAI 真真AI（api.seedance.nz）」。
  提交走**旧版异步任务端点** `POST /v1/video/generations`（单数 video）→ 轮询
  `GET /v1/video/generations/{id}`；回执 `{code:'success', data:{task_id}}`、终态
  `data.status='SUCCESS'`、结果 `data.result_url`（`data.data.content.video_url` 也认）。
  baseUrl 填不填 `/v1` 都能用（host 自己补前缀，照抄写死会拼成 `/v1/v1/…`）。
- **每个工作流一套参数表**（`ZZAI_H3_PROFILES`，照官方 `llms.txt` 逐条抄）：通用 3–15s、480p–1440p、
  **只有 16:9 / 9:16**；WF漫剧与 JY特调只到 768p；武戏 / 文戏 5–15s、到 2160p（武戏收 21:9）；
  角色替换必须带一条源视频。**提交前按表夹参数**（720p→768p、1:1→16:9、2s→3s、不收的
  `video_url` 不塞），参数表还随 `/cloud-channels` 下发，画布的档位 / 宽高比 / 时长下拉只出真收的那些。
- **参考素材**：走端点自己的 `POST /v1/files/upload`（multipart 的 `file` → `{url}`，24 小时有效），
  画布本机素材同样先上传再提交；直链按「通道 + 字节 sha1」缓存 12 小时。
- **入口**：设置 → 闭源服务 → 「+ ZZAI 真真AI（MiniMax H3）」一键预设六条工作流（通用 / WF漫剧 15 步 /
  JY特调 12 步 / 武戏 / 文戏 / 角色替换），填 `sk-…` 令牌、保存通道即用。
  数字人（`-digital-human`）没预置：它要「一张图 + 一段驱动音频」，画布视频节点还没有音频入口。
- **User-Agent**：这一家的入口有 Cloudflare 防护（文档明说默认 UA 会被 403 + 非 JSON 的
  `error code: 1010`），所以只有 zhenzhen 方言显式带 `user-agent: dsh-aifisher-canvas/1.99`，
  别的方言维持原样不动。
- 顺带：`guessChannelModelKind` 认 `minimax-h3-comfyui-*` 是视频模型（名字里没有 t2v/video 词根，
  以前会被默认判成图像，勾进来挂到视频节点上是 422）。
- 回归：`scripts/test-cloud-channels.mjs` 新增「视频通道：ZZAI 真真AI」一节
  （方言存得住 / 参数表 / 路径不叠 `/v1/v1` / UA / 720p→768p / 1:1→16:9 / 2s→3s /
  参考图与音频上传 / `data.task_id` 轮询 / 结果落盘 / 换工作流换区间），共 158 项全绿。

## v1.98.0 — 2026-11-13

### 新：设置页「高级与关于」能检查更新，确认后把更新指令填进一条新对话

用户原话（2026-11-13，接在版本号那条后面）：
**「获取更新功能做一些」** → 补一句口径：
**「做简单一点，检查更新，如果有新版本然后用户确认更新的话就新开对话把更新对话输入进去
等用户点发送」**。所以这一版只做「查 + 填稿」，**不**下载、**不**替换文件、**不**重启。

- **之前那块是空的**：设置页「关于」下面挂的是 vendor 的更新面板
  （`vendor/aifisher/src/stable/update/localUpdateSettings.ts`），它要 AIFISHER **桌面端**的桥
  `desktopBridge().update`；DSH 里那个桥永远是 undefined，`mountLocalUpdateSettings` 直接
  返回空 —— 用户看到的是一块留白。
- **host 端**：新增 `GET /api/aifisher/canvas/update/status`（`?force=1` 强制重查，其余
  10 分钟吃内存缓存，省 GitHub 的 60 次/时）。版本号读**安装目录的 package.json**，仓库从
  `repository.url` 解析；先查 Releases、没有就退回 tags 比版本号；只做 GitHub 的公开 GET。
  有新版时把**更新指令**一并写进 `prompt` 字段（带安装目录、git / 重装两条路、构建与
  `verify-live-canvas-bundle.mjs` 校验步骤），前端只管把它递给人。
- **界面**（`CanvasUpdatePanel`，原生 DOM）：`当前 vX` + 「检查更新」+ 状态行；有新版本才出现
  「更新到 vX.Y.Z」与「发布页」。点「更新」= 用户确认：
  - 新开一条画布对话并把 `prompt` 填进去（`window.__FISHERAI_CANVAS_COMPOSE__.composeNew`，
    由 `CanvasChatDock` 用内核的 `inputActions.setDraft` 实现；建会话复用画布自带的
    `sessionActions.create()`，全程留在画布面板）；
  - 填完自动关掉设置页，让用户直接看到那条新对话 —— **发送由用户按**，这一版自己从不提交；
  - 桥不在 / 拿不到输入框 → 降级成「复制更新指令」，并如实说复制成功还是失败。
- **网络兜底**：`DSH_AIFISHER_UPDATE_API` 指向 GitHub API 镜像、`DSH_AIFISHER_UPDATE_REPO`
  指定仓库、私有库用 `DSH_AIFISHER_UPDATE_TOKEN`；查不到时照实显示 6 秒超时 / 403 限流的原话。
- 顺带：`/status` 加报 `version` 与 `update`（当前版本 / 仓库 / API 根 / 上次检查时间）；
  包根目录解析从 `staticAssets.ts` 抽到 `host/packageInfo.ts`，静态资源与检查更新共用一份。

### 回归

- `test-canvas-pages` 新增 9 项：起一个**假 GitHub API**（`DSH_AIFISHER_UPDATE_API` 指过去，
  真 HTTP、不联网），验证面板挂上、自动查出 behind、新版本号、`更新到 v9.9.9` 按钮、发布页链接、
  点「检查更新」带 `?force=1` 真重查、远端追平后变「已是最新」且动作区收起、
  点「更新」把 host 写的指令（含目录 / `pnpm build` / 当前版本）交给画布桥、填完关掉设置页。
- 顺手修了测试装置：`createCanvasDom` 会把 `globalThis.fetch` 换成 jsdom 假路由，而 host 半与
  画布**同进程** —— host 主动发出的外网/本机请求（这次的 GitHub 查询，以及素材下载、通道
  探活）也会撞进假路由拿到 404。现在非本插件源的绝对 URL 交回原生 fetch。
- 已知：`test-canvas-outpaint` 的「整轮没有运行时错误」在这台机器上一直红
  （`O.beginPath is not a function`：那套用例把 `getContext` 换成了只实现 drawImage 的假上下文，
  画布的描边绘制撞上去）。**用 v1.97.3 的旧产物跑同样红**，与本次改动无关，未处理。

## v1.97.3 — 2026-11-13

### 修：设置页左下角的版本号一直停在 v1.85.0

用户原话（2026-11-13）：**「画布设置左下角的版本号没有随着版本更新」**。

- **病根**：`src/canvas-ui/canvas/CanvasSettings.ts` 里是手写常量
  `export const CANVAS_UI_VERSION = '1.85.0'`。v1.84 做设置页时写下 1.85.0，之后十二个版本
  没人回头改它 —— 于是 package.json 已经走到 1.97.2，页面上还挂着 v1.85.0。
  同类手抄点还有调色合成器启动时那行控制台版本戳（写死 `v1.97.2`）。
- **修法**：新增 `src/pluginVersion.ts`，`import { version } from '../package.json'` ——
  由 rolldown 在**构建时**把该字段内联成字符串常量（vendor 上游画布本来就用这套读版本，
  `canvasComponents.ts` 读的也是 package.json，打包链一定支持）。设置页左下角、「关于」行、
  合成器控制台戳全部改成读它。**以后发版只改 package.json 的 version，重新 build 一次，
  页面就跟着变**，不再有第二份要手抄的版本号。
- **顺带把两处版本号对上**：项目库看板读的是 `vendor/aifisher/package.json`，设置页读的是
  仓库根 package.json。`pnpm build` 里 `vendor-aifisher.mjs` 会对照一次，但 `build:offline`
  不跑 vendor —— 现在 `tsdown.config.ts` 在打包前也做一次对齐（值相同不落盘，幂等），
  不会再出现看板 v1.97.2、设置页 v1.97.3 的错位。

### 回归

- `test-canvas-pages` 新增 2 项：设置页左下角、以及「关于」行的版本号必须等于 package.json
  的 `version`（拿 DOM 文本对账）。以后再有人把版本号写死、或者改了版本忘了重新构建，回归直接红。

## v1.97.2 — 2026-11-12

### 修：调色面板开着时按 X / Delete（还有 A、Ctrl+Z）会把主画布的调色节点一起删掉

用户原话（2026-11-12）：**「发现一个bug，调整完颜色之后点击保存退出后正常，再次调色后点击保存退出到主页面后调色节点和新的输出图像会消失」**。

现场取证（`$DSH_HOME/storages/dsh-aifisher-canvas/canvas.json`）把结论钉死了：消失的调色节点在库里
**根本没有留下残留**，而它下游那两张「调色结果」变成了 `parentIds: []` / `sourcePortIndices: []` ——
这正是 `deleteCanvasNodes`（vendor `canvasClipboard.ts`）删掉父节点时**顺手清子节点连线**的形状。
也就是说：调色节点是在合成器开着的时候被**主画布的全局快捷键**删掉的。

- **病根**：合成器是全屏模态层（`.cg-root`），它的 keydown 只 `preventDefault()`、**没有
  `stopPropagation()`**；主画布的快捷键挂在 `window` 上（vendor `canvasCommands.ts`）。于是面板里
  按 **X / Delete / Backspace 删一张合成节点**，同一个按键继续冒泡，把画布上**选中的那个节点**也删了
  —— 而打开面板点的正是调色节点。`A`（全选）、`Alt+A`、`Ctrl+Z` 同样会漏下去。
  删完之后再点「保存并退出」，`__FISHERAI_CANVAS_GRADE_RESULT__.place()` 找不到源节点，
  只回一句 `找不到调色节点` 就静默收工 —— 用户看到的就是「调色节点和新的输出图像一起消失」。
- **两道闸**：
  1. 合成器这层：`editor.ts` 的 document 冒泡处理第一行就 `stopPropagation()`（全屏模态层独占键盘，
     一个键都不往 window 传；面板自己的其它键处理都在 capture 阶段或根节点上，先执行，不受影响）。
  2. 主画布这层：vendor 补丁 3.8x 的快捷键处理开头加一道
     `if (document.querySelector('[data-fisherai-compositor]')) return;` —— 判定与切刀
     `knife.ts` 的 `compositorOwnsPointer()` 同一个属性，挡住 window 捕获阶段那份监听。
- **顺手不再骗人**：`place()` 失败时（典型就是调色节点已经被删）以前会悄悄退回「只写回」，
  合成器照样报「已保存，正在写回画布」，画布上什么都没有。现在把错误抛回合成器显示出来；
  同时记住「图已导出、只是回写画布失败」，这时再按 `Esc` 直接关面板，不再拿同一个错把人困在里面。

### 回归

- `test-canvas-compositor` 新增 5 项：合成器里按 `A` / `X` 之后主画布节点一个都不少、调色节点还在、
  事件直接打在 `window` 上（绕过合成器那层）主画布也整体让路 —— 全量 **293 项** 全绿。
- 反证也做了：把新回归拿去跑**旧产物**（未打补丁的 `lib/canvas/canvas-app.js`）→ 5 项全红，
  现场正是 `2 -> 0`（两个画布节点全被删）与 `place()` 回 `找不到调色节点`，与用户报障一致。
- `test-canvas-blender-keys`（19 项）、`test-canvas-save`（19 项）、`test-panel-exit`（26 项）全绿；
  `typecheck` src 0 error。

## v1.97.1 — 2026-11-12

### 修：调色面板「全选之后按 G 只动一个」「按 G 之后按 X/Y 没锁轴」

用户原话（2026-11-12）：**「在调色节点的节点全选之后按 g 移动只会移动一个，按 g 之后按 xy 没有锁轴」**。

三处病根，两边画布（调色面板 / 主画布）一起改：

- **输入 / 输出 / 预览节点不能移动**：合成器的 G 抓取沿用了「固定节点」过滤（原本只为禁止删除它们），
  所以一个「输入 → 色彩平衡 → 输出 + 预览」的调色链，全选后按 G 只有色彩平衡那张动 —— 看起来就是「只动一个」。
  现在 G 会带上它们（Blender 里这几个节点本来就能拖），**删除**仍然拦住它们。
- **没有全选口令**：合成器与主画布都没有「全选」，用户按 Ctrl+A / A 什么也没发生，G 只能动上一次点选的那一张。
  新增 **A = 全选全部节点、Alt+A = 取消选择、Ctrl+A / Cmd+A 同样全选**（在画布里不再变成选网页文字）。
- **锁轴看不见 / 可能被吞**：
  - 锁上一个轴时，从起手点拉一条贯穿画布的**辅助线并写「X 轴锁定 / Y 轴锁定」**（X 偏红、Y 偏绿），
    锁没锁一眼看得见；锁上的那一刻立刻按新约束回正（Blender 同款）。
  - 抓取键（X/Y/Enter/G/Esc）改挂 **capture 阶段**，焦点停在节点上的数字框、或子控件 stopPropagation 也照样锁得住。
  - 新增 `event.code` 兜底：中文输入法合成时 `event.key` 是 `Process`，仍能从 `KeyX` / `KeyY` 认出按键
    （主画布同时去掉 `event.isComposing` 的整段跳过；真正的输入框由 isTextEditor 挡住）。
  - 没选中任何节点就按 G 会提示「先选中节点再按 G（A = 全选）」，不再静默无反应。

### 回归

- `test-canvas-compositor` 新增 15 项：A / Alt+A / Ctrl+A 全选、全选后 G 三个节点一起位移、
  锁轴辅助线出现、锁 X / 锁 Y 后只走一个方向、`key=Process` 时靠 code 锁轴、焦点在数字框里也能锁、
  Esc 取消后位置与辅助线一起还原 —— 全量 **288 项**全绿。
- `test-canvas-blender-keys`（主画布）新增 6 项：A 全选 → G 两个节点一起动、锁 X、`key=Process` 锁 Y、
  Esc 还原、Alt+A 之后 G 不动 —— **19 项**全绿。

## v1.97.0 — 2026-11-12

### 修：色彩平衡四个轮子各管一段亮度 —— 调暗部不再动全局

用户原话（2026-11-12）：「它色彩平衡节点效果是不是不对，反正效果是乱的，调暗部会动全局，调高光会动别的」

两处病根（都在 `src/client/canvas/compositor/engine.ts` 的 colorBalance shader 里）：

- **数字按线性域解释**：界面上的暗部 +0.20 进了 shader 是线性 +0.20 —— 黑位直接抬到 48% 灰；
  暗部圆点推蓝（R/G 线性 −0.30、B +0.60）比中间灰的线性值 0.216 还大，整片中间调被剪成纯蓝。
- **ASC CDL 的 lift / gain 本来就是全局的**：`out = in*(gain−lift)+lift`，改 lift 整条曲线跟着走、
  改 gain 除黑位外全动 —— 只有两端固定，所以「调暗部会动全局，调高光会动别的」。

现在（新文件 `src/client/canvas/compositor/colorBalance.ts`，shader 与回归共用同一套常数）：

- **显示域求值**：数字就是百分数（暗部 +0.20 = 黑位 +20%）。
- **按输入亮度（BT.709 luma）分区**：暗部 0 → 0.50 递减、亮部 0.50 → 1 递增、中灰兜住中间；
  **中间灰（0.5）两个轮子都不碰**，真机读数 Δ = 0/255。
- 暗部只加在暗部权重上；中灰是 pow 形 gamma、只作用在中间调（黑 0 / 白 1 钉住）；
  亮部是黑位不动的倍数；**只有偏移是整幅加减**（它本来就该动全局）。
- 顺手修偏移轮的色度单位：量程 0..50 却套用别轮的 ±0.6，推到盘边只有 1% 的变化（等于没反应）；
  现在偏移轮单独给色度 12.5（盘边 ±8.3 单位 ≈ 显示域 ±0.17）。
- 老项目不用迁移：参数键与中性值（0 / 0 / 1 / 25）不变，只是求值口径变了。

### 回归

- `test-canvas-compositor` 新增 11 项：中性恒等、分区权重、暗部/中灰/亮部/偏移各自的作用范围、
  暗部推蓝不碰中间灰、shader 不再走线性域 —— 全量 **274 项** 全绿。
- browser-check `compositor-wheels` 加真像素取证：底图是色彩测试卡，探针打在深色块 / 灰阶中点 / 灰阶右端；
  拖暗部亮度环后深色块 26→91（Δ65）、中灰 128→128（Δ0）、高光 243→243（Δ0）。

## v1.96.0 — 2026-11-12

### 改：混合节点按 Blender 口径落地 —— 系数 0（黑）输出 A 口、系数 1（白）输出 B 口

用户原话（2026-11-12）：「现在画布调色区域的混合节点还没有完成。是要有一个系数，一个a一个b端口。
系数默认是1也就是白色时输出的是b端口。系数为0也就是黑色的时候输出的是a端口。系数可以接如黑白图像」

- **系数方向与 Blender 对齐**：shader 改成 `out = mix(A, blend(A,B), f)`，正常模式下 1 = B、0 = A；
  系数是 0..1 的纯数值，卡片上显示 **1.000**（不再是「混合 100%」）。系数口接灰度图 / 遮罩时
  按像素驱动，并与数值系数相乘（数值保持 1 就是整张遮罩接管）。
- **混合模式的主客角色跟着换**：A 当基底（backdrop）、B 当混合层（source）；叠加 / 强光 / 柔光等
  非交换模式按这个顺序求值，黑场白场、相加相减的位置一并修正（强光 / 柔光之前是错的，顺手改正）。
- **端口名直接写方向**：A「系数 0 时输出」、B「系数 1 时输出」、第三口「系数（灰度 / 蒙版）」，
  悬停即可确认没接反；口外再挂一枚 **A / B / 系数** 小标（用户 2026-11-12「ab通道标一下」
  「系数也标注一下」），不悬停也能一眼对上。Alpha 上叠同样有 A / B 标。
- **局部调色链路更新**：A 口接原图、B 口接调过色的链、系数口接遮罩 —— 空遮罩全黑 = 原图，
  圈出来的地方白 = 调色后（使用说明 4.10 已同步）。
- 老图影响：v1.95 前按「系数 1 = A 上层」接的混合节点，升级后会看到 A/B 方向对调；把两根图像线互换即可。

### 回归

- `test-canvas-compositor` 更新端口名与系数口径（0..1 / 1.000）+ 口外小标，全量 **262 项** 全绿。
- browser-check 新增 `compositor-factor` 场：两张相反的椭圆遮罩当 A/B，直接读 WebGL 预览像素 ——
  系数 1（默认）中心亮 / 角落暗（B），拨到 0 则中心暗 / 角落亮（A）；`compositor-mix` 场补测
  「系数 1.000」的真实输入框。

## v1.95.0 — 2026-11-11

### 改：遮罩不再跳页画 —— 直接在左上角的预览里切「遮罩」画，加圆/方工具、画笔与颜色

用户原话（2026-11-11）：「这里要点击然后跳转另外一个页面来画遮罩，我觉得直接在左上角的预览
切换成遮罩来上添加绘制就好了。添加圆形和方型的遮罩工具，可以直接在画布预览区域 shift+a
搜索添加形状。添加画笔工具和颜色工具。」

- **撤销 v1.94 的全屏遮罩画布**：点卡片上的「编辑」（或点卡片里的遮罩预览）不再弹一块覆盖
  整个调色面板的绘制层，而是把**上方预览**左上角从 `预览 VIEWER` 切成 `遮罩 MASK`，在预览
  原地画。切回去用左上角的「预览」按钮或 `Esc`；`Esc` 先退出当前工具再退出遮罩模式。
- **遮罩画布 = 预览画布上的第二层**：和 WebGL 预览共用同一套 `object-fit: contain` 与缩放/
  平移 transform，所以整幅适应、滚轮缩放、拖动平移、双击复位全都不变，落笔位置始终对得上。
- **形状工具**：工具栏里新增 **圆形 / 方形**，在预览上拖出范围（点一下 = 默认大小）；形状按
  「左上 → 右上 → 右下 → 左下」四角直线连接，圆的控制点走平滑插值。`Shift+A`（或工具栏
  **＋ 形状**）弹出和节点搜索同一套模糊搜索：**圆形遮罩 / 方形遮罩 / 自由样条**，加在指针处。
  一个遮罩数据块现在可以**含多条形状**（并集），自由样条仍按 Blender 手感逐点画、`F` 闭合。
- **画笔工具**：`B` 或点「画笔」。左键画**前景色**（默认白 = 加入遮罩）、右键用**背景色**擦
  （默认黑 = 擦掉）；`[` / `]` 改笔刷大小；硬度 70%；空心地带不会画出硬边。
- **颜色工具**：工具栏两个色块（前景 / 背景）+ `⇄` 交换，点色块开系统取色器。遮罩是黑白图，
  所以颜色按亮度写进遮罩（选灰 = 半透明混合，方便做渐入渐出）。
- **数据模型**：`CompositorMask` 由「单条样条」升级为 `shapes[]`（`kind: spline|circle|box`）
  + `paint`（透明画笔层 PNG）；v1.94 存下来的老图在读入时自动升成 `shapes[0]`，不用迁移。
  栅格化按「形状并集 → 羽化 → 叠画笔层」出黑白 PNG，仍写回 `params.mask`，
  **「遮罩接混合节点系数口 = 局部调色」的链路完全没变**。
- 遮罩模式里 `Ctrl+Z` 退的是遮罩自己的编辑（形状/笔画，各 12 步），不跟整张图的撤销抢；
  `X` / `Delete` 删的是选中的控制点，不会把节点删掉。
- 卡片上的「清空」「反相」「羽化勾选」「输出反相」「遮罩下拉」都保留；「清空」现在连画笔层一起清。
- 顺手修：预览左上角的标签和「预览 / 遮罩」开关现在是一组（`.cg-preview-head`），不再各自
  绝对定位、挤在一起。

### 回归

- `test-canvas-compositor`：旧的全屏绘制断言换成「点编辑 → 预览切遮罩」，新增圆/方形状、
  轮廓（平滑 vs 直线）、Shift+A 形状搜索、画笔与颜色工具、`Esc` 两级退出等 12 项（259 项全绿）。
- `browser-check` 的 `compositor-mask` 场景重写：真指针在预览里点 4 个控制点 → `F` 闭合 →
  `Shift+A` 加圆 → 真拖一笔画笔 → 返回 VIEWER（卡片预览拿到黑白图）→ 接预览后中心 255 /
  角落 0 → 再进遮罩模式形状与画笔都读得回来。交付图 `docs/shots/compositor-mask-paint.png`。

## v1.94.0 — 2026-11-11

### 修：在列表里点靠下的节点，新节点落在光标处（不再飘回菜单打开处）

用户原话（2026-11-11）：「我在添加节点的时候，如我选择在列表靠下的节点，我点击后节点会出现在
鼠标上方，隔着鼠标很远，调色面板里也会有这样的问题」。

- 根因：落点在**打开菜单那一刻**算一次就冻结了。列表一长，为了点靠下的候选，鼠标已经下移几百像素，
  节点却仍落在打开菜单那一点 —— 看着就是「飘在鼠标上方很远」。
- 现在按「点下去那一刻」的指针重算：主画布（Shift+A 搜索面板）与调色面板（Shift+A /「+ 添加节点」）
  都改成实时指针；指针跑到画布/画布区外面时夹回可见区，节点永远落在看得见的地方。
  工具栏入口（按钮离鼠标很远）仍按原来的「画布正中」，不跟指针。

### 新增：Blender 手感 —— G 抓取移动（X/Y 锁轴）/ X 删除

用户原话（2026-11-11）：「选中按 g 键移动，再次点击 x 或沿着对应的轴向移动。
还有删除节点可以用 x 来删除。仿照 blender 的操作逻辑」。

- **G**：选中节点后按 G，节点不按键就跟着鼠标走；再按 **X / Y** 把位移锁到那个轴（同一个键再按解锁，
  和 Blender 一样），**左键 / Enter** 落下，**Esc / 右键**取消（位置原样还原）。
- **X** 与 Delete / Backspace 同义：删除选中节点（只认不带修饰键的 X，Ctrl+X 之类不拦）。
- 主画布与调色面板**同一套规则、同一套手感**（主画布的键盘处理在 vendor 的 `canvasCommands.ts`，
  由 `scripts/vendor-aifisher.mjs` 补丁 3.8x 注入；调色面板在 `compositor/editor.ts` 的 `startGrab`）。
- 位移以「起手位置 + 起手指针」为基准算（不累加增量），中途锁轴/缩放都不会漂；落下时记一步撤销。

### 新增：调色面板里画遮罩（Blender 的 Mask 数据块 + 样条编辑），黑白图经混合节点的系数口做局部调色

用户原话（2026-11-11）：「在调色面板做绘制功能。我需要遮罩功能，但是要用混合节点来实现，
接入黑白遮罩图像来实现。参考 blender 的遮罩操作方式。」随后连贴两张 Blender 截图并补：
「它是在遮罩区添加遮罩之后在添加遮罩节点获取遮罩图像的，还有遮罩的形状是可以用 x 缩放，r 旋转，
g 移动的，加上 x 或 y 还可以锁轴。每一个控制点可以单独控制。还可以按 x 删除控制点，
按 e 可以挤出一个新的控制点。按 m 可以合并控制点。按 f 可以连接两个端点（只能首尾两个控制点）」。

- **遮罩是项目级数据块，节点只引用它**（Blender 的 Mask datablock 语义）：
  遮罩存在 `compositorGraph.masks` 里（名字 / 控制点 / 闭合 / 羽化），
  「遮罩」节点有下拉选择引用哪个遮罩，也可以「＋ 新建遮罩」；多个节点引同一份遮罩时改一处全跟着变。
- 新增节点 **「遮罩」**（第 19 个可建节点，Shift+A 搜 `zb` / `遮罩` / `样条`）：
  卡片里一块黑白预览 + 遮罩下拉 +「编辑 / 清空 / 反相」+ 节点级羽化勾选 + 输出反相；
  一个**可选**参考输入口（接「输入图像」只在编辑时垫底对位，不参与输出）。
- 「编辑」开一块大画布（仿 Blender Mask Editor），交互按 Blender 来：
  **左键加点、点/拖控制点、Shift+点加/减选、A 全选、Alt+A 取消选择**；
  **G 移动、R 旋转、S 缩放**（变换中再按 X / Y 锁轴，左键/回车确认、Esc/右键取消）；
  **X 删除选中控制点、E 挤出下一个点、M 合并选中点、F 连首尾闭合**；
  绿色轮廓 + 黄色控制点（选中的显示为白底绿边）。**羽化**滑块柔化边缘（Blender 的 Feather）。
  没闭合的样条没有面积 —— 和 Blender 一致，按 F 才连上首尾。
- 闭合后栅格化成一张黑白 PNG（宽度 1024、高度跟合成画布比例），
  接到**「混合」节点的第三口（系数）**就按像素控混合量 —— A 口接调过色的链、B 口接原图、
  系数接这张遮罩，就是局部调色。空遮罩 = 全黑 = 不混合，老图语义不变。
- 顺手修：调色面板拖线松手的**第三级吸附（34px 内最近输入口）在真浏览器里从来没生效过** ——
  指针是 client 坐标、端口是 stage 局部坐标，两者差着画布左上偏移。jsdom 里 rect 全是 0 所以一直没抓到。

### 回归

- 新增 `scripts/test-canvas-blender-keys.mjs`（11 项，主画布 G 抓取 / 锁轴 / 落下 / Esc / X 删除）。
- `test-canvas-compositor` 加遮罩节点与数据块、黑白图接混合系数口、样条几何（控制点往返 / 插点 /
  命中 / 贝塞尔段 / 羽化像素）、G 抓取与 X 删除共 34 项（211 → 245）。
- `browser-check` 加 `compositor-mask` 真机场景：真指针点 4 个控制点 → 按 F 闭合（数据块 closed=true）→
  卡片预览拿到黑白图 → 接进预览后画面中心 255 / 角落 0（遮罩真的过了 WebGL）。
  交付图 `docs/shots/compositor-mask-paint.png`。

## v1.93.0 — 2026-11-11

### 新增「Midjourney」通道方言：接上 `midjourney-imagine`

用户原话（2026-11-11）：「帮我再画布接一下Midjourney模型」+ 价格页
`https://api.work-fisher.com/pricing?search=Midjourney&kind=image`。

- 新增第 5 套请求方言 `midjourney`。它和同域名下的 FisherAI 图像/视频**不是一套协议**
  （官方文档原话「与历史 /mj/* Discord 代理协议不是同一套」）：提交
  `POST {base}/midjourney/generations`，请求体
  `{ model:'midjourney', prompt, size, version, speed, image_urls }`；
  **计费 SKU 由路径决定**（`midjourney-imagine`），`body.model` 不参与路由；
  任务号在 `data[0].task_id`（数组）、轮询 `GET {base}/midjourney/tasks/{id}`、
  收尾给 `image_urls`（4 张单图）+ `grid_image_url`（四宫格）。
- **按域名猜不出来**：同一个 `api.work-fisher.com` 既跑 FisherAI 图像/视频，也跑 Midjourney，
  所以「自动」永远判成 workfisher；这类通道必须在设置页显式选「Midjourney」（有预设一键填）。
- 一个 Imagine 任务**固定出 4 张候选**，`n` 传了也无效。画布的「生成数量」因此表示「保留几张」：
  host 收尾时按 `image_urls` 截取（1–4），四宫格大图不算结果；计费按任务，与张数无关。
- 模型条目带 MJ 自己的参数：**模型版本**（8.2 / 8.1 / 7 / 6.1 / 5.2 / 5.1）与
  **生成速度**（relax / fast / turbo，价不同），分辨率只留 1K（MJ 没有档位概念）。
  参考图走垫图：先 `POST /files/upload` 换公网直链再放进 `image_urls`（不收 base64）。
- 失败形状补齐：`MODAL`（等待补参数，画布不支持二次补参）按失败立即报，不白等到超时。
  目前只接图像；视频节点连到这类通道会得到一条说清原因的 422。
- 设置页新增「+ FisherAI Midjourney」一键预设，方言下拉 5 项 → 6 项。
- 新回归 `scripts/test-cloud-channels-midjourney.mjs`（已登记 `scripts/suites.mjs`）。

## v1.92.0 — 2026-11-11

### 新增「阿里云百炼（DashScope）」通道方言：接上 `kling/kling-v3-omni-image-generation`

用户原话（2026-11-11）：「帮我在画布接一下这个模型 `kling/kling-v3-omni-image-generation`」，并贴了百炼的异步 curl。

- 新增第 4 套请求方言 `dashscope`。它和前三套**没有一处相同**：提交
  `/api/v1/services/aigc/image-generation/generation`、必须带 `X-DashScope-Async: enable`、
  请求体是 `input.messages` + `parameters`（`n` / `aspect_ratio` / `resolution`）；
  任务号在 `output.task_id`、轮询 `GET /api/v1/tasks/{id}`、
  结果是 `output.choices[0].message.content[].image`。Base URL 填域名根或带 `/api/v1` 都行，不会叠成两层。
- 结果归一（`collectResultRefs`）补上 `output.choices[].message.content[].image` 这个形状。
- 模型类型推断修正：`kling/…-image-generation` 以前会被 `kling` 这个视频词根猜成**视频**，勾进图片节点直接 422。
- 这类通道的图片条目按端点能力收紧：宽高比只有 16:9 / 9:16 / 1:1、`n` 收 1–9。
  参考图只收公网 http(s) 直链 —— 图生图照常给（连线不被静默挡住），
  提交画布本机素材时返回可操作的 422（`CHANNEL_REFERENCE_NOT_PUBLIC`），而不是「图片编辑」悄悄变成「重新画一张」。
- 设置页新增「+ 阿里云百炼（DashScope）」一键预设（qianwenai 镜像，可灵 v3-omni 模型），方言下拉 4 项 → 5 项。
- 新回归 `scripts/test-cloud-channels-dashscope.mjs`（39 项，已登记 `scripts/suites.mjs`）。

## v1.91.3 — 2026-11-09

### 修「圆弧一出现就是完整状态」：先提交初值再挂过渡

`drawArc` 原来把 `stroke-dasharray` / `stroke-dashoffset` / `transition` 三样写在同一个样式批次里，
浏览器把它们合进同一帧样式计算 —— **过渡无从发生**，于是粗弧、细弧一出现就是画完的样子，
没有「一圈圈长出来」的加载感。

- 改成：`transition:none` 先写初值 → 读一次 `getBoundingClientRect()` 强制布局 → 双 rAF 后再挂过渡并落到 0。
- 同时把两处细节对齐样张：细弧 `stroke-opacity:.55`（原来是不透明的 1），三粒点半径改回 4 / 3.5 / 2.5。

## v1.91.2 — 2026-11-09

### 启动动画改成整窗全屏（原来是塞在主区域里）

用户要的是「点击无限画布之后**全屏**播放」。v1.91.1 挂在面板父层上，1280×720 设计稿被缩进主区域、
四周留黑边，观感和样张不一致。

- 挂点改为 `document.body` + `position:fixed`，按视口等比铺满（真·全屏）。
- 首帧可能量到 0 尺寸导致整幅缩到 0.2 倍：改成首帧 / 下一帧 / 60ms 后各补测一次；
  `ResizeObserver` 改观察 `document.documentElement`。

## v1.91.1 — 2026-11-08

### 修「动画没出来」：挂点从容器挪到面板父层

v1.91.0 把启动动画层 `appendChild` 到画布容器里，而 **React 19 的 `createRoot` 首次提交会清空容器子节点**，
层在第一帧就被摘掉 —— 表现就是「点了画布，动画完全没出现，直接进了项目库」。

- 挂点改成 `container.parentElement`（CanvasPanel 那个 `position:relative` 的壳）；
  父层不存在时退到 `document.body` 并改用 `position:fixed` 铺满窗口。
- 另加一帧兜底：若宿主把节点摘成游离状态，下一帧补回一次。
- 排查口子：挂载时 `console.info('[aifisher-canvas] 启动动画已挂载')`，
  并在 `window.__AFISHER_BOOT_SPLASH__` 留挂载标记（含 host / 时间戳）。

## v1.91.0 — 2026-11-08

### 打开画布先播一段启动动画，播完溶解进项目库

用户原话（2026-11-08）：「点击无限画布之后全屏播放这个动画，过渡到项目页」。

- **四幕，总长 4.2 秒**：十字点阵从中心向外点亮 → 光环绘制（粗弧 900ms、细弧 700ms 错峰、内环补齐、三粒点依次亮）
  → `AIFISHER` 逐字浮出 → 整层溶解，露出项目库。
- **光环式而不是节点式**：同一天的第一版用「节点卡片 + 连线」讲产品结构，用户否掉
  ——「不想要看到节点连接。就仿照参考图这种形式来」。开场只给抽象几何，功能图留给界面本身。
- **颜色不新造**：底 `#0b0d11`、字 `#e9eef6`、强调 `#5eead4` 全部取 `skin.ts` 暗色方案 C，
  全画面只有进度条与一粒点用强调色。
- **失败一律放行**：挂载包在 try/catch 里，另有 6 秒硬兜底；任何异常都直接摘层，绝不黑屏锁画布。
  `Esc` 或点右上「ESC 跳过」立刻揭幕；本机 `localStorage` 的 `aifisher.bootSplash = '0'` 可整段关掉。
- **只加 DOM**：层挂成容器最后一个孩子（`z-index: 2147483000`），不碰 vendor 树；
  固定 1280×720 设计稿整体等比缩放，面板多大都不变形；卸载时撤 rAF / 定时器 / 监听器 / 样式。
- 新文件 `src/client/canvas/bootSplash.ts`；挂载点 `src/client/canvas/mount.tsx` 的 `root.render` 之后。

## v1.90.0 — 2026-11-05

### 批量生成并发 2–3 路（设置页「并发生成数」终于不再是设计稿）

用户原话（2026-11-05）：「生成并发 2–3 路」。

上游的「确认本批生成与费用」是**逐个提交、逐个等**（`for (const [index, item] of batch.items.entries())` 里 `await generate(...)`），
一批 8 张就是 8 次串行等待；设置页里「并发生成数」一直是灰的「设计稿」。

- **有界并发池**：一批里同时最多 1–3 条在飞（默认 2），带 `dependsOn` 的条目仍等上游成功后再按新结果
  重新准备请求；**任一条失败立刻停止派发新条目**，在飞的跑完为止（不额外花钱），其余标 `stopped` ——
  花费语义与原来「失败就 break」一致。
- **设置页接线**：「并发生成数」改成真步进器（1–3），存本机 `localStorage`
  （`dsh-aifisher-canvas.generation-concurrency`），改完立刻对下一批生效；画布应用与设置页共用一个键。
- **确认卡**：标题行显示「并发 N 路」，卡上加 `data-fisherai-generation-concurrency` 便于真机取证。
- **实现方式**：整文件覆盖 `scripts/patches/aifisher/src/stable/agent/canvasCreationControl.ts`
  （只换 approve 的提交段，prepareGeneration / 支出授权 / journal / restore / cancel 一字不改）；
  窗口上挂 `__FISHERAI_CANVAS_BATCH_POOL__`（run / limit）供回归直接驱动并发池。
- **回归**：新增 `scripts/test-canvas-generation-concurrency.mjs` 16 项 —— 并发池上限 / 依赖门控 /
  失败即停 / 并发数读写夹取 / 确认卡读数 / 真画布 3 节点一批「同时最多 2 个请求在飞、失败后第 3 个不再提交」。

## v1.89.0 — 2026-11-01

### 文本节点全屏预览（只读）+ 修正「拖一次 .md 生成两个一样的节点」

用户原话（2026-11-01）：「现在能直接拖入.md文件了，但是会生成两个一样的节点；还有做一个文本节点全屏预览的功能」。

**① 一个拖拽手势只落一个节点。**

一个 drop 在画布上叠出两张一模一样的卡，只可能有三条路，三条各自挡一层（判重容器都挂在
`window` 上，不是模块变量 —— 万一产物被加载了两份，两边看到的也是同一份记录）：

- **同一个 drop 事件被处理两遍**（装配重复安装 / 监听器装了两份）：事件级 `WeakSet` 认领，
  第二个处理者直接退出（`duplicateEvents`）。
- **`dataTransfer.files` 里同一份文件出现两次**（Windows 上从压缩包视图、带虚拟文件的拖放源
  拖出来时会这样）：按 `名字+大小+修改时间` 折叠，只建一个（`duplicateFiles`）。
- **同一个手势派发出两个 drop 事件**（事件对象不同、内容一样）：600ms 内「文件身份 + 落点
  （取整 8px）」同签名即跳过（`repeatGestures`）。人手不可能在 600ms 内把同一份文件真的
  拖两次到同一个点上。

最后一层在 vendor 的建节点桥里：`fisherai:add-canvas-node` 的 detail 可以带 `createKey`，
**只有带它的调用才会去重**（10s 窗口），所以 Shift+A、agent 批量建节点这些入口完全不受影响
——它们本来就允许「同一位置、同样内容建两个」。排查读数：`window.__FISHERAI_CANVAS_TEXT_DROP__`
（`drops/created/duplicateEvents/duplicateFiles/repeatGestures/lastFileCount`）、
`window.__FISHERAI_CANVAS_CREATE_DUPES__`；每次拖入也会记一条 `/diagnostics`。

**② 文本节点全屏预览（新 `src/client/canvas/textPreview.ts`）。**

上游给的是「全屏**编辑**」（编辑器工具栏的最大化按钮），要先进编辑态、进去就在改内容；
只想读一遍时并不合适。这里补的是只读全屏：

- **入口**：文本节点头部的按钮条里多一个「全屏预览」，样式直接用上游的
  `.af-text-header-button`，和「导入文本」并排（上游只在单选这个节点时渲染那条按钮条，
  与「导入文本」同一个前提）。
- **内容**：打开时把节点里**已经渲染出来的正文 DOM** 克隆进浮层 —— 不新建 tiptap 实例、
  不碰节点数据、不进编辑态，标题/清单/表格/加粗的观感与卡片完全一致（克隆前洗掉
  `contenteditable` 与 ProseMirror 的私有属性）。
- **浮层**：铺满窗口，顶部一条「标题 · 字数 · 只读」+ `A−`/`A+` 字号档（13–30px）+
  「复制全文」+「关闭 · Esc」；正文沿用画布编辑器那套排版（`.af-text-editor-document`），
  居中一栏、可选中复制。Esc / 点浮层空白 / 关闭按钮三种退出，滚轮/按键/拖动不再漏给底下的画布。
- **React 重渲染会带走注入的按钮**：MutationObserver 用 rAF 节流补回来（与 canvasGrid / knife
  同一路数，不改 vendor 树）。诊断读数：`window.__FISHERAI_CANVAS_TEXT_PREVIEW__`。

**回归**：`scripts/test-canvas-markdown.mjs` 48 → 70 项（新增「同一个事件派发两次」/
「同一份文件出现两次」/「两个事件同文件同落点」/「createKey 去重但其它入口不受影响」，
以及预览：入口出现 → 点开 → 正文与富格式都在 → 字号 → Esc 关闭不留残壳）。

## v1.88.0 — 2026-11-01

### 生成中的噪波点阵：修「一张静帧」，噪波放大一倍、过渡更软

用户原话（2026-11-01）：「噪波点阵的动态效果，现在它是一张静帧，但是噪波的大小要发大一倍，
也就是让让发光放大的点阵与默认状态下的过度更平滑」。

**「静帧」是真 bug，不是观感问题。** `genDots.ts` 的 rAF 循环在遮罩摘掉（一批生成结束）时
会停，模块级的 `lastPaint` 停在上一轮的时间戳上；下一轮生成重启循环时 `startedAt` 归零，
判据 `time - lastPaint >= 1/30` 就一直是**负数** —— 新点阵要冻住「上一轮动画跑了多久」那么久
才开始动（一轮生成 30–60s，等于整轮都不动）。修法：`ensureLoop()` 重启时重置 `lastPaint`，
并立刻画一帧（不再先黑一下）。

**观感按用户要求调三处：**

- **噪波尺寸放大一倍**：`NOISE_SCALE` 0.012 → 0.006（团块直径约 83px → 约 166px）。
- **过渡更软**：对比区间从 0.32 宽（0.52–0.84）放宽到 0.50 宽（0.40–0.90），
  亮团中心到默认小点之间是连续过渡，不再是硬边团块。
- **飘得更明显**：`X_SPEED / Y_SPEED` 0.055/0.021 → 0.12/0.045（约 20px/s 的横向漂移）。
  注意像素速度 = `SPEED / NOISE_SCALE`，噪波放大一倍会让同样的速度看起来更慢，所以两处一起调。

验收：`test-canvas-skin` 21 项（新增 2 项回归：700ms 内过半圆点在变；遮罩摘掉再挂回来
立刻恢复动画 —— 去掉 `lastPaint = -1` 这一行时该断言为 `0/391`，能真拦住这个 bug）；
新增 `scripts/verify-live-gen-dots.mjs`（真机 CDP，往真实画布挂一个假生成遮罩，
验点阵规模 / 亮团占比 / 真的在动 / 重启不冻住，并出三张截图）。

## v1.87.0 — 2026-11-01

### 文本节点：拖入 .md / .txt 直接生成节点

用户原话（2026-11-01）：「现在画布里的文本节点不兼容 .md 格式的文件，导入 .md 文件内容格式完全不正确。可以做一个能直接拖入 .md 文件到画布生成文本节点」。

两处病根，一起修：

- **拖文件只有一个去处**：画布 `onDrop` → `upload()`，`classifyMedia()` 只认图片/视频/音频，
  `.md` 直接被当「无法识别的文件类型」弹一句，什么都没发生。
- **「导入文本」把 Markdown 当纯文本**：`readTextNodeFile()` 把文件送去 host 的
  `/agent/drama/script` 解析，拿回来的是纯文本，`## 标题`／`- 列表`／`**加粗**` 全是字面量 ——
  这就是「格式完全不正确」。

改动：

- **拖入即建节点**（新 `src/client/canvas/textDrop.ts`，`installCanvasTextFileDrop`）：在
  **window 捕获阶段**拦 `drop`，只接管画布范围内的文本文件（`md markdown mdx …` 走 Markdown，
  `txt csv json yaml srt …` 按行成段），图片/视频/音频与画布外的拖入一律放行。落点换算沿用
  节点搜索那套（`#canvas-viewport-content` 的 translate3d/scale + `#canvas-background` 原点），
  节点以指针为中心；单份上限 2 MB，空文件给底部提示不建节点，多份斜向错开。
- **建节点出口带正文**：`fisherai:add-canvas-node` 的 detail 多一个
  `textPatch: { textContent, textRichContent }`，vendor 的桥先 `createCanvasNode` 再走同一个
  `updateCanvasNode` 贴上去（与节点里手改同一条写路径），不会先空一帧再被填。
- **Markdown → 富文档**：新增转换器 `textDocumentFromMarkdown()`（源码在
  `scripts/vendor-patches/text-document-markdown.ts`，构建期追加到 vendor 的
  `text/textDocument.ts` 末尾）。支持标题 1–3、嵌套清单 / 有序清单（带 `start`）、引用、
  围栏代码块、分隔线、管道表格、加粗/斜体/删除线/行内代码、链接取文字、转义、硬换行、
  丢弃 front matter、CRLF。刻意不做：链接与图片地址（schema 里没有这两类节点）、HTML 块、
  脚注、公式、`===` 下划线标题。
- **「导入文本」也按 Markdown 解析**：`.md/.markdown` 在本机用 `FileReader` 读原文再转
  富文档（不再经 host），替换 / 追加与那个确认框都把富文档带上；docx 等其它文档原路不变。
- **落库口径不变**：`textContent`（纯文本镜像）与 `textRichContent`（tiptap 文档）永远由
  `createTextDocumentPatch()` 一起产出 —— 屏幕上看到排版，模型读到干净文字，少了镜像就会
  退回纯段落（详见 `docs/markdown-text-nodes.md`）。
- **vendor 补丁**：`scripts/vendor-aifisher.mjs` 新增 3.13 段（11 处锚点 + 1 段追加，每条锚点
  断言命中 1 次）。转换器不写在模板字符串里，是因为里面全是 `\s`/`\d` 这类正则，塞进模板
  字符串会被吃掉一层反斜杠。
- **回归**：新增 `scripts/test-canvas-markdown.mjs` 48 项（转换器纯函数 + jsdom 真画布拖入 +
  空文件提示 + 空节点导入 + 补丁/产物标记），已进 `pnpm test` 与 `run-all-regressions.mjs`。
  踩坑记一笔：jsdom 既没有 `File.text()` 也没有 `HTMLDialogElement.showModal()`，所以本机读取
  统一用 `FileReader`，而「已有正文 → 替换/追加」那条对话框路径只能在真机走（回归里改测
  空节点的直接导入）。
- 文档：新增 `docs/markdown-text-nodes.md`；`使用说明.md` 补 4.7 节与操作表一行。

### 技能：worldbuilding-moke 接入画布

用户原话（2026-11-01）：「将这个skill适配一下画布」。

小墨那两个技能的适配层（`docs/skill-canvas-adapter-*.md` + `build-canvas-skills.mjs` 生成）现在有第三个接入方：

- **新增 `docs/skill-canvas-adapter-worldbuilding.md`**：九张世界概览 → `shots` 1–9（标题 `镜头 01 居民·盐工` 这种）；机读层只出**中文压缩版**（正文的中英双语两版照旧保留给人看）；MJ 的相机打头句压成中文「电影剧照质感：Arri 65mm＋Cooke 变形宽银幕＋模拟胶片颗粒」，负面串压成一条中文禁项；画幅交给节点 `aspectRatio`，不进提示词；「仅设定」时不输出机读块。
- **默认不挂锚点**（`locks: []`）。理由不是省事：画布覆盖率口径是「每个镜头都**全部**锚点覆盖」，给世界概览挂一张人物定妆锚点，`consistency op:"lock"` 会把那张脸当参考图连进地景、动物、建筑镜头，画面被带歪。只有同一居民/地点真重复出现时才建锁（`锚点·居民NN` / `锚点·场景NN` / `道具·NN` / 模式 B 的 `锚点·生物NN`），编号与 `character-analyzer`、`storyboard-director` **共用一套命名空间**（同一地点只允许一个锚点，后续技能沿用同一 label）。反过来，模式 C（同一画面 9 种拍法）就该九条全引用同一批 locks —— 那才是覆盖率的理想形态。
- **`build-canvas-skills.mjs`**：条目支持 `name` 覆盖 —— MOKE 原件的 `name: MOKEAIGC-V017` 是版本号式，不是 kebab-case（会被校验打回），归一成 `worldbuilding-moke` 后跨版本稳定；源路径可用 `MOKE_WORLDBUILDING_SRC` 覆盖。
- **踩坑并修掉**：description 拼进 `description: "…"` 双引号标量时，源件里那句 `视觉展开产出的是"电影剧照式"…` 的**直双引号**会在第一个内层引号处提前收尾，整条 frontmatter 解析失败 —— DSH 不报错，只是该技能**静默地从技能目录里消失**（磁盘文件还在，画布 `GET /api/aifisher/skills` 的扫盘结果也还列着它，唯独 `available_skills` 里没有）。现在 `yamlQuote()` 转义 `\` 与 `"`，值里有换行直接 fail。
- **验证**：正文与 MOKE 原件**字节级一致**（只重写了 frontmatter + 末尾追加适配层）；重建后本会话技能目录立即出现 `worldbuilding-moke`（description 带「画布版」标记）；两份既有技能的重建产物与 `E:\AllAssets\Skill\画布技能\` 暂存副本哈希一致，唯一差异是 DSH 里装的那份多一行 `disable-model-invocation: false`（技能面板开关写的）—— 所以没有覆盖它们，只装了新的这一份。


## v1.86.0 — 2026-10-31

### 打开画布后点一次就进项目（不再点两次）

用户原话（2026-10-31）：「打开无限画布后要点击两次才能进入画布，第一次点击好像才正式
激活项目管理器」。

根因是**项目库关得太早**：点「打开画布」只派发 `fisherai:open-project`，vendor 还要走
一次 `loadProject`（HTTP + reset）才把 view 从 dashboard 切成 canvas；这中间项目库先
`closeCanvasPage()`，而首屏看门（`homePage.ts` 的 `ensureHome`）看到「底下还是旧看板 +
页面层一屏都没开」就判定「用户回到了项目库」，立刻把项目库**重新挂一份** —— 列表重拉、
视图归位、卡片墙闪一下，画布在它底下悄悄起来了。第二次点的时候 `#canvas-background`
已经在，关掉就不会再弹回来，所以正好「两次」。

- **项目库等画布底盘出现再关**（`CanvasProjectsPage` 的 `enterCanvasWhenReady`）：
  轮询 `#canvas-background`（60ms 一步，最多 6s），出现了才 `closeCanvasPage()`；
  等不到就留着项目库并提示「画布还没起来，稍等一下再点 / 刷新页面」——加载失败时
  用户原地重试，而不是掉进旧看板。「新建项目」走同一条。
- **首屏看门加时间窗**（`homePage.ts`）：监听 `fisherai:open-project`，5s 内绝不自动
  开项目库（画布底盘一出现就清掉窗口）；窗口过期仍恢复兜底，导入 / 打开失败时
  用户还能回到项目库。
- **回归**：新增 `scripts/test-canvas-home.mjs` 12 项（一个进程只挂一次画布：页面层有
  模块级 store，第二个 jsdom 环境里 vendor 树不会重挂）。断言：首屏是项目库且压住旧看板、
  点一次就出现 `#canvas-background`、全程没有「项目库不在 && 画布没起」的帧、
  项目库只挂一份、`/projects` 没有被重拉（重开才会拉）、`fisherai:open-project` 只派发一次、
  最后页面关掉且画布标题是真项目名。给 `/workflows/<id>` 加 200ms 延迟 —— 不加延迟
  这条竞态永远复现不出来。已用旧构建验证它确实会红（`/projects` 1→2 + 项目库没关）。
- 真机取证：`scripts/verify-live-home-click.mjs`（CDP 真鼠标 + 20ms 采样，打正在跑的 DSH）——
  第一下之后项目库实例 token 从 1 变 2（整块重挂）、`#canvas-background` 在底下出现、
  项目库仍盖在上面；修后一次点击即进画布，且 `/projects` 没有被多拉一次。

## v1.85.1 — 2026-10-31

### 副驾胶囊可以再点一次收起

用户原话（2026-10-31）：「在画布里点击副驾后再次点击副驾不会关闭」。

副驾胶囊（画布底部「副驾 N」）原来只有「打开」一个分支：面板开着时胶囊仍在面板下方，
再点一次只是又 setOpen(true)，面板不动 —— 用户读成「按钮坏了」。现在胶囊是**开关**：
开着时再点收起（胶囊留在原位，随时再开），关着时点开并补一次活画布读数。
`aria-label` / `aria-expanded` 跟着开合状态走，读屏也知道当前是开还是关。

回归 `test:canvas-copilot` 新增两项「再点一次胶囊收起」「收起后再点能打开」。

## v1.85.0 — 2026-10-31

### 打开画布 = 新项目库 + 旧版设置对话框整块移除

用户原话（2026-10-31）：「现在打开画布它的项目管理是旧的；移除设置里的旧版设置」。
拍板两件事：①旧设置里还在用的三块面板**搬进新设置页**（不外抛）；②项目库是首屏时**不给关**
（✕ 只在已打开项目时出现）。

- **打开画布直接进 v1.84 的新项目库**：以前打开「无限画布」看到的是 vendor 那张 v1.80 看板
  （显示全部 / 设置 / 导入项目 / 新建项目），新项目库要再点一次顶栏才出现。现在
  `src/client/canvas/homePage.ts` 做首屏看门：vendor 一回到看板（打开画布、点「退出项目」）
  而页面层没开任何一屏，就开项目库；看板留在底下当「没有项目」的占位，但被
  `html.afg-page-open` 藏起来（防止页面量出 0×0 的首帧闪一下旧界面）。
- **带 resume 的刷新仍然回上次的画布**：vendor 初始 view 永远是 dashboard，带
  `fisherai.canvas.resume.v1` 时它先渲染一帧看板再 loadProject。首屏看门在 resume 存在时
  先等：`#canvas-background` 出现（恢复成功）或 session 被清掉（恢复失败）才判断。
  踩坑：首帧 DOM 里还没有看板，「看不到看板」曾被当成「没有 resume」，结果刷新后永远
  停在项目库、回不到画布（browser-check 的 `canvas` 场景抓到的）。
- **首屏项目库不给关**：没开项目时 `CanvasProjectsPage` 的 `dismissible=false` —— 顶栏不渲染
  返回箭头 / ✕，Esc 也不生效（退出画布仍走 DSH 右下角那个按钮）。判断依据是
  `#canvas-background` 在不在：有它 = 底下是一个真的开着的项目。
- **旧版设置对话框从界面移除**（个人设置 / 画布外观 / 开源服务 / 闭源服务 / 存储 / 关于）：
  - 设置页里「高级设置 / 打开旧版设置」两个入口、以及侧栏的
    `registerVendorSettingsOpener()` 插座全部删除；
  - vendor 唯一那条开设置的路 `fisherai:open-settings`（看板「设置」按钮 / `openSettings()`）
    由装配层拦下（`stopImmediatePropagation`），改开页面层设置页并落在「服务与通道」；
  - **面板一个没丢**，改成页内宿主 `data-fisherai-settings-host="<id>"`：
    `local-service`（ComfyUI 服务整页）、`source`（闭源来源卡片）、`channels`（OpenAI / 魔搭 /
    FisherAI 自定义通道）、`data-dir`（项目数据目录）、`downloads`（下载目录与「每次询问」）、
    `update`（仅桌面版；DSH 里宿主为空自动隐藏）。
- **设置页新增「服务与通道」分区**（第三个导航项）：开源服务（本机 ComfyUI：目录 / 启动 /
  扩展 / 日志）+ 闭源服务（云端来源 + 自定义通道）。「项目与数据」里两行目录的「更改」
  改成「更换」—— 滚到页内目录管理面板，不再是打开旧对话框。
- **个人资料搬进「高级与关于」**：昵称 + 头像。昵称走 `__FISHERAI_LOCAL_USER__`
  （存储键仍是 vendor 的 `fisherai-collab-user`），头像走 `__FISHERAI_LOCAL_PROFILE__`；
  vendor 的 `useLocalUser` 是组件内 state，所以昵称**下次打开画布**才用在协作头像上，
  页面提示里照实写。
- **ComfyUI 工作流配置**仍是画布自己的浮层：设置页那颗「工作流配置」按钮以前打开旧对话框，
  现在直接 `requestComfyWorkflowConfig()`。
- **窄画布的 hero 修版**（真机踩到）：DSH 右侧会话栏展开时画布只剩 ~950px，hero 的
  344 + 300 固定列把中间挤成几十像素、标题与「1 小时前」叠成一团。改用容器查询
  （`.afp-main` 是容器）：≤1040px 变两列 + 最近生成排下面，≤620px 单列并藏起最近生成。
- 回归：`test:pages` 67 → 76 项（新增「没有高级设置入口 / 六块宿主都在 / 个人资料在 /
  目录行改成页内更换」）；`test:canvas-grid` 85、`test:data-dir` 66、`test:shadcn-ui` 163、
  `test:project-archive` 103、`test:outpaint` 103、`test:render` 31、`test-panel-exit` 26、
  `test:canvas-skin` 19 全绿；browser-check 的 `dashboard` 场景改成验「打开画布 = 项目库首屏」，
  `settings / effects / channels / data-dir` 四场改打新设置页，全 0 fail。
- 交付图：`docs/shots/canvas-dashboard.png`（打开画布的首屏）、`canvas-settings-page.png`、
  `canvas-settings.png`（服务与通道）、`canvas-channels.png`、`canvas-effects.png`、
  `canvas-data-dir.png`；说明见 [docs/page-layer.md](docs/page-layer.md)。

## v1.84.0 — 2026-10-31

### 页面层：项目库 + 设置（四屏里的最后两屏）

用户原话（2026-10-30）：「无限画布ui设计要包含设置页、图像编辑页、扩图页的等。还有项目管理页」；
2026-10-31 拍板两件事：**侧栏「设置」直接开新设置页**（页内留「高级设置」打开 vendor 老对话框），
**设计稿里只有一项真实现的选项置灰 + 挂「设计稿」标签**（页面不撒谎）。

- **项目库**（新页面）：左栏视图（全部 / 最近编辑 / 收藏 / 已归档 + 图片/视频/文本筛选 + 真实本地占用）、
  hero「继续编辑」（封面 + 规模 + 最近生成 + 进行中任务数）、默认卡片墙，
  视图切换即设计稿 B 的「5 列清单 + 右侧 352 详情」（节点 / 画布尺寸 / 图像·视频数 / 占用、最近生成、
  用过的模型、项目备注）。卡片 hover 出「打开 / 收藏 / 导出 / 移到归档」。
  打开项目走 v1.42 的 `openProjectById`（`fisherai:open-project`），**不刷新 DSH 页面**。
- **host 新增 `/api/aifisher/canvas/projects*`**（`projectsRouter.ts`）：列表 / 详情 / 新建 /
  归档 / 收藏 / 备注 / 复制（文档 + 素材一起）/ 删除（素材进回收站）。
  每项都是真数据：节点类型计数、画布包围盒、素材字节、最新一张图当封面、sidecar 里的模型名、
  生成日记里的进行中任务数。`store.patchDocument()` 只合并字段、**不推 revision**（避免正在
  打开的画布下一次保存撞 409）。
- **设置页**（新页面，替代「设置散在七个弹层里」）：左导航 + 四段表单。接上的都是真的 ——
  界面缩放（6 档 + 快捷键）、光标辉光开关、画布背景图（上传/清除）、本地 ComfyUI 状态与地址、
  「新建节点默认模型」（v1.40 的跟随上次机制 + 忘记）、项目数据目录、导出目录、自动保存。
  未实现的（另两款皮肤 / 生成中 V1·V3 / 动效 G1·G3·关 / 并发生成数）置灰并标「设计稿」。
  外观分组用设计稿 B 的「左选项 + 右侧实时预览」（缩略节点卡 / 连线 / 端口 / 缩放胶囊）。
- **入口变了**：顶栏「← 项目库」不再退出画布（原来等于把面板收掉），改为打开页面层项目库；
  侧栏「设置」打开设置页，vendor 设置对话框退到页内「高级设置」（ComfyUI 工作流 / 闭源服务 /
  项目数据目录三块面板一个没丢）。vendor 看板仍在，入口换成品牌下拉 →「退出项目」。
- 踩坑两条：① 页面「没打开时 return null」+ 直接调用带 hooks 的外壳函数 → React #310
  （Rendered more hooks than during the previous render），整块画布被 error boundary 接住；
  修法是把外壳包成稳定组件 `CanvasPageShellView`。② 缩放条 / 快捷键钮 / 界面缩放胶囊 / 小地图 /
  任务队列 / 副驾与分镜胶囊按**视口**贴边，比画布容器矮一截的页面盖不住它们（从下缘戳出来）；
  页面挂载时给 `<html>` 加 `afg-page-open` 把它们藏掉，关闭即撤。
- 回归：新增 `test:pages` 67 项（host 数据面 26 + DOM 与交互 41）；browser-check 新增
  `projects-page` / `settings-page` 两场（铺满画布 1182×804、在容器内、真实项目卡、四个分组、
  「设计稿」标签数、实时预览画布）；`test:canvas-ui` 与 `test:project-archive` 里「点返回项目库
  回看板」的两处断言按新行为改写（看板改由下拉「退出项目」进）。
- 交付图：`docs/shots/canvas-projects-page.png`（卡片墙）、`docs/shots/canvas-projects-list.png`（列表 + 右侧详情）、`docs/shots/canvas-settings-page.png`（设置）；
  说明见 [docs/page-layer.md](docs/page-layer.md)。

## v1.82–v1.83 — 2026-10-31（整页扩图，两版迭代）

### 整页扩图（扩图从节点气泡变成画布级工作台）

用户原话（2026-10-31）：「给无限画布做真正的整页扩图」。

- **扩图不再是节点下面那个 520 气泡**：它长在节点卡里、卡长在带 transform 的画布 viewport 里，
  `fixed` 会被困住 —— v1.82 把气泡放大到 880 / 560 两次实测：880 越出画布左边（insideMount=false），
  560 两栏被挤成一行字。这一版把工作台挂成**画布容器的兄弟图层**（与生成批次卡同一套做法），
  portal 到 `.af-canvas-mount`、按画布真实矩形铺满：顶栏 54 + 大舞台 + 右侧 362 参数栏。
  真机实测 1182×804，正好等于画布容器（100%），不再是「节点旁边的一块板」。
- **舞台**：按目标比例铺整张画面，原图按九宫格落位（青色虚线描边），其余区域是斜纹「待补」区；
  每侧按实际 pad 标「左 + 107 px」，底栏写「目标 427 × 240 · 16:9 · 扩图面积 25%」，一角写「原图 320 × 240 · 不动」。
- **参数栏**：原图位置九宫格（选中格直接显示原图缩略）/ 目标比例 / 输出尺寸（保持原图像素密度，
  只有超过 4096 才整体等比缩）/ 扩展提示词 + 三个快捷短语（点了往输入框补一句，不是假开关）/
  模型读数（跟着你的通道走）。`Shift+Enter` 或右下主按钮生成；Esc / ✕ 关闭。
- **红线一条没动**：主按钮仍只调 `__FISHERAI_CANVAS_OUTPAINT__.create()` —— 先落「扩图画面」，
  再建一个**空**的图像生成节点，生成由用户点；整场 host 一条 `/generate-*` 都没收到（browser-check 实测 0 条）。
- 工具条改成两条路：有整页桥就交给整页工作台（`__FISHERAI_CANVAS_OUTPAINT_PAGE__.open(node)`），
  桥没挂上就回落原来的 520 气泡 —— 任何宿主里都不会「点了没反应」。
- 踩到的坑：vendor 的通用焦点环是
  `:where(button, a, input, select, textarea, [tabindex]):not([contenteditable="true"]):focus-visible`
  （特异性 0,2,0 + `!important`），而且它的样式表在运行时**后注入** —— 覆盖 CSS 里同特异性的
  `.afo-root:focus-visible { outline: none !important }` 会被它按文档顺序压掉，整页多出一圈亮蓝描边；
  选择器要写到 `.afo-root.afo-root:focus-visible`（0,3,0）才盖得住。另外 `activateModal` 默认把焦点
  给「第一个可聚焦元素」＝右上角 ✕，要显式传 `initialFocus` 指回页面本身。
- 回归：`test:outpaint` 97 → 103 项（新增「整页工作台不在节点卡里 / 顶栏舞台参数栏三块齐全 /
  四个待补区 / 每侧 +px 读数 / 输出尺寸 427 × 240 / 关闭扩图」）；browser-check `outpaint` 与
  `outpaint-panel` 两场新增「铺满画布（宽高都 ≥ 90%）」真机断言，全过。
- 交付图：`docs/shots/canvas-outpaint-page.png`（整页参数态）。

## v1.81.0 — 2026-10-30

### 无限画布换肤（方案 C 玻璃面板）+ 界面缩放 + 生成中噪波点阵

用户原话：「帮我重新设计无限画布的 ui，按照之前的调色面板的 ui 风格来。位置尽量不要变。先设计出来，我再决定替不替换；做一下 ui 界面放大缩小的功能。」
设计稿在 `E:\AllAssets\项目\画布UI改版`（8 张 @2× 概念稿 + 4 张页面稿 + 动效 GIF）；看过后用户拍板：
「按设计好的无限画布 ui 替换」。

- **皮肤换成方案 C（玻璃面板 Fluent）**：令牌直接覆盖 vendor 的 `--af-*`（冷灰蓝底 `#0b0d11` / 玻璃层 /
  青色 `#5eead4` 强调 / 紫色 `#8b7cf6` 辅助），画布、调色面板、设置从此是同一套观感。
  顶栏改玻璃条 + 青→紫渐变细线；左工具条 48 宽胶囊、34 圆钮、`+` 换成青色渐变主按钮；
  左下缩放条 44 高玻璃卡 + 青色滑杆；小地图 14 圆角玻璃 + 语义色块（图片紫 / 视频琥珀）；
  任务队列玻璃面板（宽度**保持 306**：它按 306 给头部让位，改成 320 会压住保存状态）；
  节点卡片 14 圆角 + 玻璃渐变 + 内高光，标题行改成「分类色小圆点 + 名称」（圆点由内容反推类型，
  不去读图标 path）；端口 12px 青圆点（20px 命中区不变）；连线改青→紫 halo；选中态青色描边 + 柔光。
  **vendor 树一个字没改**：全部靠 `src/client/canvas/skin.ts` 的覆盖 CSS 与结构选择器。
- **界面缩放（新功能）**：右下角「界面 − 100% +」胶囊，档位 80/90/100/110/125/150%，
  `Ctrl + = / − / 0`，`localStorage['af.uiScale']` 记住。只给 6 类 chrome 加 `zoom: var(--af-ui-scale)`，
  **画布内容（节点/图片/连线）不动**，也不写进画布存档。实测 Chrome：`zoom` 下 `top:50%` 仍居中、
  `width:100%` 的顶栏仍正好铺满，所以不用做补偿；整层 transform 那套会让绝对定位元素错位（设计稿 mock 踩过）。
  工具条放大后会撞到左下小地图，所以它的 `top` 随缩放上移一点（`(scale-1)×108px`）。
  胶囊放在 `right:24 / bottom:72` 而不是设计稿的 24/24：DSH 桌面面板的「退出画布」按钮就占着那个角（z 60）。
- **生成中节点换成噪波放大的圆点阵**：黑底 + 20px 圆点，value noise（2 octave）决定每个圆的
  `r = 0.9 + n×3.2` 与亮度，阈值 `smoothstep(0.52, 0.84)` 拉出 Blender 噪波纹理那种团块，
  整片场随时间平移；没有呼吸、没有扫描、不是白噪波。圆点由 `src/client/canvas/genDots.ts`
  往 `[data-fisherai-regeneration-overlay]` 里插一层 SVG（约 391 个 `<circle>`，30fps、只改 r/opacity），
  React 重渲染冲掉这层时 MutationObserver 会补回来；遮罩中央是 56px 青色不定进度环 + 三段文案，
  底部一条不定进度线，`prefers-reduced-motion` 下只画一帧。**没有真实进度就不假装 62%**。
- 回归：新增 `scripts/test-canvas-skin.mjs`（19 项：档位/夹取/快捷键/持久化/输入框不抢键/点阵数量与噪波
  分布/层被冲掉后自愈/卸载清理）；`browser-check` 新增 `canvas-ui-scale` 场景（`?uiScale=1.25` 出交付图）；
  新增 `scripts/verify-live-skin.mjs`（17 项真机断言：在**正在跑的 DSH** 里开面板→进画布→量胶囊/退出按钮
  是否重叠、顶栏是否铺满、125% 后画布 transform 是否不动、工具条是否压到小地图）。交付图
  `docs/shots/canvas-skin-{100,125}.png`、`docs/shots/canvas-generating-orbit.png`。
- 真机上补的一处：画布变窄或界面放大后，头部左侧的 ComfyUI 胶囊会和中央的同步 chip 叠字，
  现在顶栏做容器查询，宽度 < 860px 时胶囊只留状态点 + 箭头（ComfyUI 状态仍可点开）。
  已跑：`test-canvas-shadcn-ui` 162、`test-canvas-task-queue` 107、`test-canvas-render` 31、
  `test-panel-exit` 26、`test-canvas-skin` 19，全绿；browser `canvas` / `canvas-ui-scale` 两场 0 fail；
  `verify-live-skin` 17 项全过。

## v1.80.0 — 2026-10-30

### 调色面板手势：单击不再断线（双击 / Ctrl+右键划线断开）+ 建节点以指针为中心

用户原话：「画布里的调色面板左键单点就断开连线了，修改一下，可以双击断开或者ctrl+鼠标右键划线断开；添加节点的时候节点位置不会以鼠标为中心点，主画布和调色画布都有这个问题」

- **单击断线太容易误伤**：调色面板里点空白 / 起手框选时手一抖压到线（`.cg-edge-hit` 命中区 16px），那条线就没了。
  现在**左键单击什么都不做**，只认两条路：**双击连线**断开；**`Ctrl`（macOS `Meta`）+ 鼠标右键划过连线**断开
  （和主画布切刀同一个手势：划过的线在浮层里变红，松手才真断，`Esc` 取消，`Shift`+右键仍是合线加转接点）。
  断线仍是一步整步撤销，`Ctrl+Z` 接回来。
- **添加节点不以指针为中心**：主画布（`Shift+A` 搜索建节点、右键菜单建节点、端口拖出选类型）与调色面板
  （`Shift+A` / 顶栏「+ 添加节点」）以前都把卡片**左上角**放在落点上，卡片整体往右下铺开；调色面板的
  `Shift+A` 更是固定把节点丢在 stage 正中。现在两边都按画布自己的尺寸规则（`nodeWidth` / `nodeHeight`，
  Junction 圆点 / 文本 / ComfyUI 工作流都对得上）反推左上角，**卡片中心 = 指针**；调色面板的菜单也从
  stage 正中改为**贴着指针弹出**。调色面板卡片高度要等渲染才量得到，所以先按估高落位、渲染完再用真实
  `offsetHeight` 摆正。agent 的 `create` 走另一条路（显式坐标原样保留），落位契约不变。
- 回归：`test:compositor` 新增 8 项（单击不断线 / 双击断开 / Ctrl+右键划选红色高亮与断开与撤销 /
  Shift+A 菜单贴指针 / 新卡片中心=指针世界坐标）、`test:node-search` 落点断言改成「卡片中心 = 鼠标点」，
  browser-check 两场各加一条真机断言（主画布新节点中心 ≈ 光标；调色面板新卡片中心 ≈ stage 中心）。

## v1.79.0 — 2026-10-30

### 调色面板六条：顶栏可点 / 色轮变圆 / 混合三输入 / 搜索 / 自绘下拉 / 自动避让

用户原话：「上方的按钮点不动；做一个当节点拖入线段接入后会自动调整节点位置，现在我加入一个较长的节点时节点会被遮住；还有我的色轮怎么变方了，调回来；shift+a可以模糊输入查找节点；还有下拉选项的ui还没有做好，现在是纯白的，比如混合节点；还有混合节点应该有三个输入通道，a b 和系数」

- **顶栏按钮点不动 = 整排压在 Windows 系统标题栏里**：上一版只做了**水平**让位（右侧躲开 − ▢ ✕），
  但 DSH 桌面窗口（`titleBarStyle:'hidden'` + `titleBarOverlay.height: 40`）顶上那 40px 是原生 caption 带，
  鼠标事件根本不进网页；顶栏从 y=0 开始，于是「+ 添加节点 / 示波器 / 适应视图 / 放弃修改 / 保存并退出」全在带子里。
  现在按 `navigator.windowControlsOverlay.getTitlebarAreaRect().height` 给 `.cg-root` 加 `padding-top`
  （Electron 取不到几何时兜底 40px、浏览器 0），和 DSH 自己的全屏面板 `padding-top: var(--dsh-windows-titlebar-height)` 同一套做法；
  顺带给 `.cg-root` 显式 `-webkit-app-region: no-drag`。
- **色轮变方 = DSH nova 主题的 corner-shape**：主题里有一段
  `@supports (corner-shape: superellipse(1.5)) { *, ::before, ::after { corner-shape: var(--dsw-corner-shape) } }`，
  `border-radius: 50%` 不再是正圆而是**超椭圆**，148px 的色轮盘面最明显（连线端口的 12px 圆点看不出来）。
  现在圆形控件（色轮本体 + `::before` / `::after`、端口及其 26px 命中区、标题栏分类圆点、预览标签那颗点）
  显式配 `corner-shape: round`；`.cg-root` 另加 `color-scheme: dark`（原生数字框/滚动条不再闪白）。
- **下拉选项纯白 = 原生 `<select>` 的弹层是系统画的**，CSS 够不着。混合模式与曲线通道两处换成**自绘下拉**：
  按钮 + 挂在 body 上的深色列表，选中项打勾、上下键 + Enter 也能选、Esc / 点外面收起、
  下方放不下自动翻到按钮上方、左右贴住视口留 8px（列表不会跑出屏幕）。
- **混合节点三个输入通道**：A 上层 / B 底层 / **系数**。系数口接灰度图或蒙版时按像素驱动混合量
  （乘在滑块上），不接就是纯滑块的 0..1 —— 老图只有 A/B 两条线，语义不变。引擎多一张采样纹理，
  空接时绑 1×1 全白，`programFor` 为三输入单独编译一份 shader。
- **落地 / 串线后自动避让**：宽节点（色彩平衡 792px）串进「输入 → 预览」时会把上下游卡片盖住。
  现在串进连线后先让新节点站到**上游右边 40px**，再从它向右 BFS 把挡路的卡片推开（级联平移、纵向位置不动），
  **锚点（用户亲手放下的那张）永远不动**；只回「挪动清单」、就地改坐标，不换节点对象 ——
  换对象会让色轮/曲线的闭包改到一份没人看的副本上（这一版踩过，回归已钉住）。
- **Shift+A 模糊搜索**：菜单顶部是搜索框（打开即聚焦），支持中文子序列（「色饱」→ 色相/饱和度）、
  **拼音首字母**（「scph」→ 色彩平衡、「hh」→ 混合）、英文 / kind 名（「blur」→ 模糊）；
  上下键 + Enter 直接建节点，点菜单外面收起。
- 交付图：`docs/shots/compositor-color-wheels.png`（圆色轮）、`docs/shots/compositor-mix.png`（三输入 + 深色下拉）。
- 回归：`test:compositor` 171 → 207 项（标题栏让位 / 模糊搜索 / 三输入口 / 自绘下拉 / 避让纯逻辑与真 DOM 各一半）；
  browser-check 新增 `compositor-mix` 场景，并给 `compositor-wheels` 加了「模拟 DSH 桌面端」的四条真渲染断言
  （40px 让位 + `elementFromPoint` 命中 + 点按钮真开菜单 + 盘面 `corner-shape=round`），
  其中 corner-shape 那条带反证：同一张卡片里没被改写的元素必须仍是 `superellipse(1.5)`，否则说明模拟没生效、断言会假通过。

## v1.78.0 — 2026-10-29

### 调色面板：Ctrl+Z 撤销 / 重做

用户原话：「添加ctrl+z撤销功能」。

- **调色面板里以前没有历史**：主画布一直有 `Ctrl+Z`（vendor 的 `useCanvasCommands`），但全屏合成器是纯 DOM 编辑器，
  拖错一个滑块只能手调回去。现在 **Ctrl+Z 撤销、Ctrl+Shift+Z / Ctrl+Y 重做**，顶栏也加了 `↶` `↷` 两颗按钮。
- **按整张图快照回退**（节点位置 + 连线 + 节点参数一次回退），不拆命令：面板里的改动大多是连续拖动，
  命令粒度反而对不上手感。连续手势（滑块 / 色轮 / 曲线控制点）在**第一次改动前**抓快照、停手 420ms 合成**一步**——
  否则拖一次色相会吃掉几十步撤销。新增节点（含跟随移动）、拖动节点（含压线插入）、接线 / 断线、`Delete` 删节点、
  `Shift+右键` 合线都是整步。
- 历史最多 **80 步**；视图平移 / 缩放与示波器开关**不进历史**（那是看的方式，不是调色结果）；
  拖框 / 拖线 / 框选途中不响应撤销（中途换图会让进行中的手势指向已不存在的节点）。
- **撤销回到打开时的样子时 `edited` 归零**：Esc 不会再白落一张成品图；输入框里的 Ctrl+Z 仍是浏览器原生文本撤销。
- 回归：`test:compositor` 153 → 171 项（新增节点撤销/重做、一次拖拽算一步、删节点与断线撤销）；
  browser-check 的 `compositor` 场景新增一项真浏览器断言（真键盘事件 → 节点数变化 → 重做 → 收尾回原状）。

## v1.77.0 — 2026-10-29

### 调色面板：保存按钮不再被系统窗口按钮压住 + 退出即保存

用户原话：「没有应用按钮啊？希望按退出也会输出保存图像」。

- **「没有应用按钮」不是没做，是被系统窗口按钮整个人盖住了**：DSH 桌面窗口用
  `titleBarStyle:'hidden' + titleBarOverlay`，Windows 原生 − ▢ ✕ 画在**网页上方**，
  任何 z-index 都压不住；调色面板右上角那颗「应用」正好在它下面 → 看不见、点不到。
  现在顶栏右侧按 `navigator.windowControlsOverlay.getTitlebarAreaRect()` 让出系统按钮宽度
  （取不到几何时 Electron UA 兜底让 152px、浏览器里让 0），窗口窄了整组按钮换行仍靠右。
- **退出即保存**：主动作改名「保存并退出」；有改动时按 **Esc** 等于保存并落成品图，
  不再悄悄丢弃。要丢弃点「放弃修改」，且要点两次确认（调色是一次次拖出来的，误吞等于白做）。
- **导出哪个口按「所见即所得」**：效果只接在预览链上、输出节点还接着原图时（最常见的手势：
  新节点拖到「输入 → 预览」线上调色），保存按**预览（VIEWER）**结果导出 —— 以前按输出导出，
  拿到的是没调过色的原图。两条链各自接了效果时仍按输出优先（Blender 语义）。规则在
  `graph.ts` 的 `chooseApplyTargets`，回归直接验。
- 顺手：数字框里按 Esc 只退出输入，不再关面板；导出阶段抛错也会弹提示（以前会被吞成「点了没反应」）。
- 回归：`test:compositor` 139 → 153 项；browser-check 的 compositor 场景新增两项真浏览器断言
  （探针里真按一次 Esc：合成器关闭 + 主画布多一张成品图）。

## v1.70.x–v1.76 — 2026-10-28 ~ 2026-10-29（调色面板成型，逐版迭代）

### 调色面板：换皮成「玻璃面板」+ 修「放大就糊」— 2026-10-29

用户原话：「现在画布上的节点ui放大后很模糊，重新帮忙设计一下ui，先生成图片，我决定好后再替换。分界面ui和节点ui」。
按「先出三套概念稿、用户拍板、再动代码」的流程做，最终选**方案 C（玻璃面板 Fluent）**。

- **放大变糊的真因不是配色，是两处渲染**：
  ① `.cg-world` 常驻 `will-change: transform`，整棵节点树被固化成一张合成层位图，缩放时按**旧分辨率**拉伸；
  ② 色轮是 canvas，按固定 dpr 画完就跟着 `scale()` 一起放大。
  现在 ① 改成只在缩放/拖动期间加 `.cg-scaling`、抬手 140ms 撤掉（浏览器按新 DPI 重新栅格化）；
  ② 色轮盘面改成 conic + radial 渐变（矢量），曲线本来就是 SVG —— 节点里再没有一张会被拉伸的位图。
- **视觉换成方案 C**：冷灰蓝底 + 半透明面板 + 青色强调；标题栏 34px，分类色收成一颗小圆点，
  连线改青色、选中态青色描边；画布右下角新增缩放读数 `− 100% + ⤢`（点读数回 100%）。
- **顺手修掉一个高分屏上的旧 bug**：`scopes.ts` 的 `clearScope` 把 transform 打回单位矩阵、却按 CSS
  尺寸清屏，dpr=2 时示波器只画了左上 1/4、右边和下边一直是空的。现在整块铺满。
- 几何跟着改：四轮卡片 744 → 792、端口 10 → 12（透明命中区同步放大）、点阵步长 22 → 26；
  色轮盒 148px（色盘占 68%、外圈亮度轨道 84%，拖拽坐标仍按 112 逻辑单位折算，手势逻辑一行没动）。
- 回归 `test:compositor` 仍是 **139 项全过**：两条断言跟着设计改（卡片宽度 744→792；色轮从
  「必须是 canvas」改成「必须是矢量盘面、且不许退回 canvas」）。
- 遗留：`docs/shots/` 里的调色面板截图还是旧皮肤，需要重跑 browser-check 才能更新。

### 调色面板：「色彩平衡」换成四轮调色（暗部 / 中灰 / 亮部 / 偏移）— 2026-10-29

用户给了一张 Blender Color Balance 节点的截图：「仿照这个来制作画布调色节点」。

- **「色彩平衡」节点从 9 条滑块改成 Blender 同款四轮卡片**：暗部 / 中灰 / 亮部 / 偏移
  四个色轮横排（卡片 744px 宽），每个轮子下面是「亮度 + R/G/B」数字、四条彩色细滑轨、
  一条带刻度的亮度长条；标题左边是准星图标、右边 `↺` 回中性。
- **盘面按参照图重画**：色相环（红在左上 120°、绿左下、蓝右侧）+ 中心暗、边缘才亮的径向亮度坡
  + 十字准星 + 白点 + 外圈深色轨道与灰色亮度弧（6 点起顺时针，半圈量程）。
- **白点位置 = 三通道的色度**：`x0 = r − (g+b)/2`、`y0 = (√3/2)(g−b)`，旋转 120° 后归一化。
  盘内拖动只改色度（三通道此消彼长、平均亮度不动），外圈上下拖、亮度数字、长条改平均亮度
  （三通道同时加减、色偏保留）；数字框可直接输入、细滑轨可拖、双击复位。
- **数字就是参数**：暗部/中灰中性 `0.00`、亮部 `1.00`、偏移 `25.00`（和参照图一致）；
  引擎按 ASC CDL 的 `slope = gain − lift`、`offset = lift` 与偏移量（25 → 0）在 linear 空间求值，
  中性值代进去恰好是恒等。老项目里存的 `liftR…gainB` 不用迁移，新增的 `offsetR/G/B` 缺省按 25 补。
- 文件：新增 `compositor/wheels.ts`（纯数学/显示口径，回归直接验）与 `compositor/wheels-ui.ts`
  （节点内色轮 UI）；`graph.ts` 默认值 9 → 12 个、`engine.ts` 的 shader 换成四轮公式、
  `editor.ts` 只加一个分支与 744px 卡片宽度、`styles.ts` 加色轮样式。
- 回归 `test:compositor` 116 → 139 项（色轮坐标互逆、纯红 120°、拖白点/拖外圈/拖细滑轨/数字框/复位、
  4 轮 15 数字的默认值）；真机 `browser-check` 新增 `compositor-wheels` 场景：把卡片拖到
  「输入→预览」连线上松手（insert-on-link），拖偏移轮白点后**读预览画布像素**确认 R 升、R−G 拉大，
  交付图 `docs/shots/compositor-color-wheels.png`。

### 调色面板：示波器换成达芬奇同款（分量图 / 波形图 / 矢量图）+ 面板可调大小 — 2026-10-29

用户原话：「我想要在画布调色面板中替换成达芬奇同款的分量图、波形图、矢量图。并且可以调整页面大小」，
并附了四张达芬奇截屏（分量图 / 波形图 / 矢量图）+ 一张我们当时的直方图。

- **直方图 tab 撤掉**，换成达芬奇的三张图：**波形图 / 分量图 / 矢量图**（默认波形图）。
  纵轴统一 **10-bit 0–1023**，每 128 一格、顶格写 1023，刻度线暗橄榄、标签暗黄 —— 正是用户
  截屏里读得到的那把标尺。直方图统计没删：它还在算「暗部 / 高光裁切」那两个读数。
- **分量图（RGB Parade）**：横向三等分，红/绿/蓝三路各画自己的分布带，三路共用刻度与网格、
  **共用同一个峰值**（哪个通道像素少就暗一截，和达芬奇一样一眼看出谁抬起来了）。
- **波形图（Waveform）**：亮度分布画成一条**彩色**带，颜色取自每格像素的平均色（灰阶→灰白、
  偏暖→橙），重叠处加色叠亮 —— 这就是用户那张截屏里紫/绿/橙叠在一起的观感。
- **矢量图（Vectorscope）**：圆环 + 每 5° 一圈刻度（30° 加长）+ 六个 **75% 彩条靶位**
  （R/Mg/B/Cy/G/Yl）+ 肤色线（I 轴）。靶位角度**不是写死的**，是用 BT.601 反算出来的
  （`vectorscopeTargets()`），所以换成别的彩条也不会「框和波形对不上」；纯色块会额外点一颗
  径向柔光，否则一拍只占一个格子、放大后几乎看不见。顺手修掉色相提示色**红蓝对调**的老 bug
  （θ 原本是从红轴起算的公式，却喂了从 +Cb 起算的角度）。
- **示波器面板可调大小**：拖**左边缘**改宽度、拖**下边缘**改高度、双击任一拉动条复位成
  268px / 跟预览等高；尺寸存进 `compositorGraph.scope`，下次打开还是这个大小。面板变宽后
  画布按 **CSS 尺寸 × devicePixelRatio** 重设属性尺寸（以前写死 264×150，拉宽就糊）。
- 踩坑记录：① 一列比一个采样点还窄会出现空列，波形放大后变成**一串虚线** —— 列数现在封顶到
  采样图宽度；② 示波器 canvas 直接当 flex 项时，它的固有宽高比会**把父面板越撑越高**
  （实测预览行 378 → 560），进而把下方的节点画布挤矮、`适应视图` 把节点缩没；现在 canvas
  绝对定位进一个 `flex: 1 1 0` 的壳里，不再参与父级高度计算。
- 回归 `test:compositor` 105 → 116 项（分量图三路分布、波形图的颜色累计、矢量靶位角度 / 半径、
  肤色线在 128°、真 DOM 的三个 tab 与拉动条改尺寸 / 双击复位）；browser-check 的
  `compositor-panel` 场景加「拖左边缘变宽 + 示波器画布真的画出像素」，并拆出
  `compositor-parade` / `compositor-vectorscope` 两场各自出交付图；调色面板那一场把上游图换成
  现场编的**色彩测试卡**（75% 彩条 + 灰阶 + 肤色块），示波器才有东西可读。
  交付图：`docs/shots/compositor-scopes-waveform.png` / `-parade.png` / `-vectorscope.png`。

### 调色面板：拖到线上就串进去、曲线与示波器、退出即出成品图 — 2026-10-29

用户原话（六条一起报）：
「在调色面板新建节点后把它移动到两条线之间会自动连接；节点与节点之间的连线判定太小了，经常接不上；
还有一些节点比如色相饱节点稍微移动一点点就超过预期了，0到1这个取值不是很合理；
我退出调色节点时应该会在调色节点后添加调整好的图像；还有曲线节点；还有直方图啊等专业的调色工具」。

- **拖节点压线松手 = 插入连线**（Blender 的 insert-on-link）：拖动已有节点或 Shift+A
  新建的跟随节点时，压住的那条线会变蓝加粗；松手把它拆成「上游 → 节点 → 下游」两条。
  只有一进一出的节点能串，已经在链上的节点、蒙版 / 输入 / 输出 / 预览会被跳过。
- **端口命中区放大 + 松手吸附**：端口视觉仍是 10px，但补了 26px 的透明命中区；拖线松手时
  依次尝试「线上的输入口 → 落在节点身上取第一个空输入口 → 34px 内最近的输入口」，
  拖线时悬停节点会把它的输入口整体点亮。
- **参数改成专业单位 + 全宽滑块**：色相 ±180°（1° 步进）、饱和度/明度/强度/混合 ±100%、
  色温 2000–12000K、曝光 EV；滑块从原生 range（约 96px）换成卡片全宽（约 154px）的自绘滑轨
  （标签与数值直接印在轨道上），Shift/Alt 拖动 0.12× 微调、滚轮一格、方向键一步、
  双击恢复默认，右边数字框按同一单位直接输入。
- **曲线节点真的能用了**：主曲线 + R/G/B 分通道；点击加点、拖动、双击删点、一键重置。
  引擎把四条曲线合成 256×1 LUT 在 shader 里查表（sRGB 域 + Fritsch–Carlson 单调三次插值，
  不会把黑位翻上去）。
- **示波器**：预览右侧常驻「直方图 / 波形 / 矢量」三个 tab，数据来自引擎把结果降到 256×160
  后读回（节流到约 12fps，松手补最后一帧）；直方图带暗部 / 高光裁切百分比。
  另加「白平衡」节点（色温 2000–12000K + 色调）。
- **退出调色节点就在它后面落一张成品图**：点「应用」后不再只写回调色节点；新桥
  `__FISHERAI_CANVAS_GRADE_RESULT__.place` 在**一次** setNodes 里回写调色节点、在它右侧新建
  一张 Upload Image（标题「调色结果」）并连成「调色 → 结果图」，视口自动把两张框进画面。
  桥不在（旧页面）时退回 v1.70 的只写回。
- **顺手修：导出 / 示波器读回全黑**。中间纹理是 RGBA16F，WebGL2 规定它的合法 readPixels
  组合是 RGBA/FLOAT；用 UNSIGNED_BYTE 读会 INVALID_OPERATION、拿回全 0 —— 所以在支持
  `EXT_color_buffer_float` 的机器上，v1.70 点「应用」导出的是一张全黑图。现在统一先画进
  RGBA8 再读，导出与示波器共用这条路。
- 回归 `test:compositor` 60 → 105 项（串线、单位换算、曲线 LUT、三种示波器统计、真 DOM 的
  拖线吸附 / 压线插入 / 落位桥）；browser-check 的 `compositor` 场景新增示波器读像素、曲线控件、
  压线插入、应用后落成品图，以及成品图像素采样（真浏览器里确认不是黑图）；另加
  `compositor-panel` 场景专门出「示波器 + 曲线编辑器 + 全宽滑块」的交付截图。

### 调色面板：属性进节点、预览可缩放、新建节点跟随鼠标 — 2026-10-29

用户原话（四条一起报）：
「在调色面板用 shift+鼠标右键划过线段没有创建转节点，退出主画布后发现在主画布上」
「在调色面板中 shift 新建节点后节点不会跟随鼠标指针，操作和主画布不一致」
「预览图像没有放大移动功能」
「调色面板中的节点属性希望和 blender 一样显示在节点里，而不是在右侧」。

- **修：Shift+右键在调色面板里划选，转接点却建到了下面的主画布上**。根因是切刀的
  `pointerdown` 挂在 document 的**捕获阶段**（要早于 vendor 的 React 处理），而
  `#canvas-background` 的 rect 铺满视口 —— 指针明明在全屏合成器层上，也被判成「在画布上」，
  于是合线桥在下面那张画布上跑了。两个改动一起修：切刀在合成器打开时直接让路
  （`document.querySelector('[data-fisherai-compositor]')`），合成器自己也把「Shift+右键」
  的判断提到「只认 stage/world」之前（压在连线上命中的是 `.cg-edge-hit`，以前这一下被吞掉，
  表现就是「划过线段不建转接点」）。
- **参数控件长在节点里**（Blender 的做法）：右侧属性面板整个拆掉，数字参数是一行
  「标签 + 滑块 + 数字框」，布尔是勾选、混合模式是下拉。卡片宽度 184 → 224；
  「适应视图」按实测卡片高度算；左下角补一条快捷键提示条接替原面板里的说明。
- **上方预览可缩放平移**：滚轮以光标为中心缩放（20%–800%，右下角实时读数）、
  左键/中键拖动平移、双击复位 100%；只改 transform，不重算求值。
- **新建节点跟随鼠标**：Shift+A / 「+ 添加节点」之后节点挂在指针上，左键放下
  （位移 ÷ 当前缩放，与主画布 `canvasNodeState` 的「新建并移动」同手感）；`Esc` 只结束跟随，不关面板。
- 顺手：右键不再在节点上起手拖拽（以前右键按在卡片上会拖动它）；节点内的控件点击不会误触拖节点。
- 回归 `test:compositor` 42 → 60 项；browser-check 新增 `compositor` 场景（真浏览器里量卡片宽度、
  参数控件、预览缩放读数、跟随位移、压线合线、主画布节点数不变，并出交付截图）。

### Shift+右键划选合并（转接口）— 2026-10-29

- **主画布**：`Shift` + 右键划过连线（当场变绿）→ 同一个上游分出去的几条线并成一条主干，
  在划过处插入一个「转接」节点（**34×34 小圆点**，圆里显示上游缩略图；一路进、多路出）；
  不同上游各得一个。转接不生成图，下游取图时解析到上游那张，**求值结果与直连完全一致**；
  `parentIds` 槽位 index 原样保留（ComfyUI 的首帧/尾帧槽不会被挪位）。
- **合成器**：同一手势插入「转接点」（Blender Reroute 那种 **34×34 小圆点**，不是卡片），
  一路进一路出；也可 `Shift+A` / 「+ 添加节点 → 基础」手动加。`Delete` 可删。
- 切刀（`Ctrl`+右键）与合并（`Shift`+右键）共用采样/浮层，红=断线、绿=收束，`Esc` 取消；
  `knifeReport` 增加 `merges` / `bridgeReroute`，旧字段不变。
- vendor 新增 9 处锚点 + `CanvasJunctionNode` 组件追加 + `__FISHERAI_CANVAS_REROUTE__.merge` 薄桥；
  `canvasSceneData` 增加「转接父节点 → 解析到上游」的一行透传。
- 新增回归 `test-canvas-reroute`（20 项：同源分组、真手势、圆点形态、透传缩略图、切刀共存、落盘）。

### 调色节点 / 合成器交互收紧 — 2026-10-28

- **连线真的画出来了**：端口坐标原先用 `.cg-port.out` / `.cg-port.in` 找，实际 class 是
  `cg-out` / `cg-in`，`querySelector` 永远命中不到 → 默认图里明明有两条边，屏幕上一条线都没有。
  现在连线按节点几何算，画在 stage 屏幕坐标；缩放时线宽恒定，黄绿＝图像、灰白＝蒙版。
- 上方预览从「输出 / 预览」两块并排改成**一块**，优先显示「预览」节点，没接线时退回输出并在标签标出。
- 节点画布手势对齐主画布与 Blender：**左键空白拖＝框选**（多选、整体拖动、`Delete` 批量删，
  Shift 追加选区）、**中键 / 空格+左键＝平移**、滚轮以光标为中心缩放；点阵背景跟随平移/缩放。
- 视觉按 Blender 合成器收：分类色标题栏（基础/颜色/混合/滤镜/蒙版）、端口连上后填充、
  选中白描边、折线改成两端水平的枢轴曲线；首次打开自动适应视图。
- 「应用」时把视图状态（平移/缩放）一起写进 `compositorGraph`，下次打开回到原视角。
- 回归 `test:compositor` 补了三条：默认两条连线在 DOM 里真的存在、连接线层挂在 stage 坐标、
  中键平移与左键框选（含命中/松开矩形消失/点线断开）。

## v1.70.0 — 2026-10-26

**`canvas_control` 表面收敛**

- 枚举 29 → 26：撤掉 `runGeneration` / `media` / `workflow` / `product` 四个「实现只回一句
  『请改用 command』」的动作，新增显式 `action:"command"`（逃生舱）。
- 逃生舱白名单在 `src/host/canvas/commandMapping.ts`：放行 `media` / `workflow` / `product` 等
  不会让 Agent 自己花钱的动作；`runGeneration`、`prepareBudget`、`revokeBudget` 永久拒绝，
  并给出可读理由（审批只在画布 UI）。
- 工具描述 7,657 → 2,710 字符：每个 DSH 会话少付约 1.6k tokens；细节留在契约文档 §2.5 / §2.6。
- 逃生舱下发的动作按 `command.action` 记名，`saved` 三态与 edit 快照同样生效。

**构建与分发**

- host / client 产物开启压缩：`lib/index.js` 1.23MB → 643KB，`lib/client/apply.js` 777KB → 686KB。
- 画布应用缓存策略：带哈希的 chunk 走 `immutable` 长缓存，入口 `canvas-app.js` 改
  `no-cache` + ETag（每次打开只做一次 304，不再重下 2.8MB）。
- 新增 `pnpm build:offline`：不重新 vendor，直接用仓库里已提交的 `vendor/` 构建
  （贡献者与 CI 没有上游源码时用）。
- 新增 CI（类型门禁 + 契约对账 + 离线构建 + 产物契约 + 4 套核心回归）。
- 新增 `pnpm check:contract`：enum / 契约文档 / 逃生舱白名单 / 描述预算 / 版本号，五处机器对账。
- 发布治理补齐：本文件、`CONTRIBUTING.md`、`package.json` 的 description / keywords /
  repository / homepage / license 字段。

## v1.69.0 — 2026-10-25

- `camera`：机身 / 镜头 / 焦段 / 光圈按项目存一套，一次 `apply` 把英文光学描述写进镜头提示词；
  重复 apply 整段替换（幂等），只动 `prompt`。
- `query`：按节点上游/下游/双向邻域（深度 1–3）、关键词、类型、分页取一块，不再整张 `read`。
- `progress`：十阶段创作进度 + 已确认方案，跨会话注入；阶段变了才记 history。
- 品牌换成「渡雨鸣泽」；服务端拼版工具 `tools/contact-sheet`（独立 CLI，不进构建）。

## v1.64–v1.68 — 2026-10-23 ~ 10-25

- 视频节点「历史 N」、截取首/尾帧（事件唤醒 + 轮询、容差 0.5s、空白帧重试）、
  进度条自绘轨道（120ms 节流、松手补发）、远端视频代理透传 `Range`。
- 拖拽素材、@ 节点引用、生成事件推回面板的体验修补。

## v1.63 — 2026-10-23

- 画布助手 P2：`intent` 意图编译器、`review` 质量评估、`crew` 多 agent 任务包、`assetlibrary` 资产库。

## v1.59–v1.61 — 2026-10-21 ~ 10-23

- 画布助手 P1：项目记忆、视觉一致性锚点、主动副驾、长任务编排、分镜板；
  火山方舟（Seedream 图片 + Seedance 2.0 视频）直连。
- v1.58 修「画布助手改完但没落盘」：每次改动后强制保存，回执带 `saved` 三态。

## v1.45–v1.57 — 2026-10-18 ~ 10-20

- 切刀断线、@ 节点、对话提速（一次 edit 完成读+改）、落位避让、`digest` 摘要、
  `recipe` 分镜展开、`preview` 取生成结果、生成事件推送。

## v1.0.0 — 2026-10-18

- 首个可用版本：把 AIFISHER 无限画布装配进 DSH，`canvas_control` 接管画布，
  本地 ComfyUI 与云端通道打通。
