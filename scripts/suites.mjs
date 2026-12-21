/**
 * **唯一的套件清单**：本机全量、`pnpm test`、CI 都从这里读。
 *
 * 为什么要有这个文件（2026-11-04）：此前门禁散在三处——`package.json` 的 test 链 52 套、
 * `run-all-regressions.mjs` 55 项、CI 只跑 4 套——结果 v1.88 新加的 `test-canvas-skin`
 * 谁都没跑（写的时候没登记，之后的"全绿"也就没覆盖它）。现在只有这一份：
 * 漏登记 = 本机与 CI 同时漏，加套件只改一处。
 *
 * 字段：
 *   - `file`：相对仓库根。
 *   - `ci`：公开 CI（ubuntu，无上游源码树、无 Chrome）能跑吗。默认 false —— 只把已经
 *     在 CI 里跑绿过的标 true，别凭感觉加（会红在别人机器上）。
 *   - `note`：哪一版加的 / 守什么，方便下次判断能不能动。
 */
export const SUITES = [
  { file: 'scripts/smoke-contract.mjs', note: '产物契约（client 半能被 ModuleLoader 加载、面板出口还在）' },
  { file: 'scripts/test-canvas-backend.mjs' },
  { file: 'scripts/test-canvas-render.mjs' },
  { file: 'scripts/test-panel-exit.mjs' },
  { file: 'scripts/test-canvas-chat-dock.mjs' },
  { file: 'scripts/test-canvas-agent.mjs' },
  { file: 'scripts/test-canvas-agent-chat.mjs' },
  { file: 'scripts/test-canvas-agent-speed.mjs' },
  { file: 'scripts/test-canvas-agent-tools.mjs', ci: true, note: 'canvas_control 动作面（CI 核心回归）' },
  { file: 'scripts/test-canvas-placement.mjs' },
  { file: 'scripts/test-canvas-digest.mjs', ci: true, note: 'digest 摘要（CI 核心回归）' },
  { file: 'scripts/test-canvas-recipe.mjs' },
  { file: 'scripts/test-canvas-save.mjs' },
  { file: 'scripts/test-canvas-preview.mjs' },
  { file: 'scripts/test-canvas-events.mjs' },
  { file: 'scripts/test-canvas-memory.mjs', ci: true, note: '项目记忆（CI 核心回归）' },
  { file: 'scripts/test-canvas-consistency.mjs' },
  { file: 'scripts/test-canvas-copilot.mjs' },
  { file: 'scripts/test-canvas-job.mjs' },
  { file: 'scripts/test-canvas-storyboard.mjs' },
  { file: 'scripts/test-canvas-references.mjs', ci: true, note: '@ 画布节点引用（CI 核心回归）' },
  { file: 'scripts/test-canvas-generation.mjs' },
  { file: 'scripts/test-canvas-generation-concurrency.mjs', note: 'v1.90 批量生成并发 1–3 路（并发池 + 真画布集成）' },
  { file: 'scripts/test-media-editing.mjs' },
  { file: 'scripts/test-canvas-library.mjs' },
  { file: 'scripts/test-custom-workflows.mjs' },
  { file: 'scripts/test-canvas-workflow-config.mjs' },
  { file: 'scripts/test-canvas-local-workflows.mjs' },
  { file: 'scripts/test-cloud-generation.mjs' },
  { file: 'scripts/test-ark-generation.mjs' },
  { file: 'scripts/test-ark-video.mjs' },
  { file: 'scripts/test-cloud-channels.mjs' },
  { file: 'scripts/test-cloud-channels-dashscope.mjs', note: 'v1.92 百炼 DashScope 方言（v1.159 补可灵 v4 / Vidu i2.5 FOS）' },
  { file: 'scripts/test-cloud-channels-midjourney.mjs', note: 'v1.93 Midjourney 方言（/v1/midjourney/*）' },
  {
    file: 'scripts/test-cloud-channels-ecloud.mjs',
    note: 'v1.120 移动云 MoMA 方言（Seedance 2.0/2.5 视频，/api/v3/contents/generations/tasks）',
  },
  {
    file: 'scripts/test-cloud-channels-wan3.mjs',
    note: 'v1.147 百炼万相3.0 视频（wan3.0-video/-prime，video-synthesis 异步 + base64 素材）',
  },
  { file: 'scripts/test-canvas-cloud-generation.mjs' },
  {
    file: 'scripts/test-canvas-generation-refetch.mjs',
    note: 'v1.154 生成等待失败后用原任务号重新获取（不重新提交、不重复扣费）',
  },
  { file: 'scripts/test-canvas-ui-services.mjs' },
  { file: 'scripts/test-canvas-grid.mjs' },
  { file: 'scripts/test-canvas-perf.mjs', note: 'v1.107 手势降载 + 缩略图管线（?w= / POST /media/thumb）' },
  { file: 'scripts/test-canvas-edges.mjs', note: 'v1.123 连线显隐（默认显示 / 两处入口同一 store / 隐藏时整组不渲染）' },
  { file: 'scripts/test-canvas-node-search.mjs' },
  { file: 'scripts/test-canvas-group-link.mjs', note: 'v1.124 / v1.160 节点组连线（整组都接）+ 单节点打组' },
  { file: 'scripts/test-canvas-stack.mjs' },
  { file: 'scripts/test-canvas-video-history.mjs' },
  { file: 'scripts/test-canvas-video-references.mjs' },
  { file: 'scripts/test-canvas-video-frames.mjs' },
  { file: 'scripts/test-canvas-video-seek.mjs', note: 'v1.68 进度条拖拽' },
  { file: 'scripts/test-canvas-knife.mjs' },
  { file: 'scripts/test-canvas-blender-keys.mjs', note: 'v1.94 主画布 G 抓取移动（X/Y 锁轴）/ X 删除' },
  { file: 'scripts/test-canvas-compositor.mjs', note: 'v1.70 调色节点 + 全屏合成器' },
  {
    file: 'scripts/test-canvas-compositor-input.mjs',
    note: 'v1.106 输入节点缩略图（间距 / 换顺序 / 拉高）+ α 遮罩口 + Shift+Ctrl 手势',
  },
  { file: 'scripts/test-canvas-reroute.mjs', note: 'v1.71 Shift+右键划选合并' },
  { file: 'scripts/test-canvas-outpaint.mjs' },
  { file: 'scripts/test-grademirror.mjs', note: 'v1.130 参考仿色：GradeMirror 外挂 CLI 路由链路（假 CLI 跑真链路）' },
  { file: 'scripts/test-canvas-lut.mjs', note: 'v1.132 LUT 库 + v1.138 分组/改名：.cube 解析/定义域/1D 展开 + luts 路由 + 一对图拟表' },
  { file: 'scripts/test-canvas-last-model.mjs' },
  { file: 'scripts/test-project-archive.mjs' },
  { file: 'scripts/test-canvas-data-dir.mjs' },
  { file: 'scripts/test-canvas-download-settings.mjs', note: 'v1.159.2 下载设置：路径可编辑、校验、保存即时生效（画布内 + host）' },
  { file: 'scripts/test-canvas-task-queue.mjs' },
  { file: 'scripts/test-canvas-pages.mjs', note: 'v1.84 页面层（项目库 / 设置）' },
  { file: 'scripts/test-canvas-windows.mjs', note: 'v1.161 画布独立窗口（多开 / 授权 / 多窗口 bridge）' },
  { file: 'scripts/test-canvas-skin.mjs', note: 'v1.81 皮肤 + v1.88 生成中噪波点阵（此前没进清单）' },
  { file: 'scripts/test-canvas-home.mjs', note: 'v1.86 首屏点一次就进画布' },
  { file: 'scripts/test-canvas-markdown.mjs', note: 'v1.87 拖入 .md / Markdown 富文档' },
  { file: 'scripts/test-canvas-model-hints.mjs', note: 'v1.114 模型下拉的一句话说明（覆盖度 + 真点下拉）' },
  { file: 'scripts/test-canvas-workflow-library.mjs' },
  { file: 'scripts/test-canvas-shadcn-ui.mjs' },
  { file: 'scripts/test-canvas-motion-harness.mjs', note: 'v1.162 画布底部「启动帧驭」按钮 + host 调 mh studio home' },
  { file: 'scripts/verify-canvas-ui.mjs' },
  { file: 'scripts/test-canvas-p2.mjs' },
  { file: 'scripts/test-canvas-crew.mjs' },
  { file: 'scripts/test-canvas-p0.mjs', ci: true, note: 'v1.148 P0：输出裁剪 / 参数错误 / 画布在场' },
  { file: 'scripts/test-canvas-p1-p2.mjs', ci: true, note: 'v1.149 P1/P2：skills references / canvas-shots / 账本 / 提醒与 fallback' },
  { file: 'scripts/eval-canvas-agent.mjs', ci: true, note: 'v1.149 P2 确定性 mock 评测（10 任务 × 3 行为档）' },
  { file: 'scripts/test-canvas-security.mjs', ci: true, note: 'v1.150 安全边界：路径编码 / 同源 / SSRF / 导入 / 归档恢复 / 密钥 / 系统段' },
];

/**
 * 真机（headless Chromium）套件：`browser-check.mjs` 自带 41 场场景，**不进 jsdom 全量**
 * （要 Chrome、要 8 分钟）。收口流程里由 `pnpm test:full` 串起来跑。
 */
export const BROWSER_CHECK = 'scripts/browser-check.mjs';
