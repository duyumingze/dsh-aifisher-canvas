# 生成超时后的「重新获取」（原任务号查询）

版本：v1.154.0

## 解决什么

云端自配通道（中转站）的异步任务可能跑得比等待时间久。以前等待超时后节点只剩一条报错，
上游其实已经建了任务并在计费，用户只能重新生成（重复扣费）。
现在节点报错框里会出现 **重新获取** 按钮：只拿原任务号去上游查询并下载结果，**不重新提交生成**。

## 数据流

1. 首次生成（`POST /api/aifisher/canvas/generate-<kind>`）：
   - 通道提交拿到 `task_id` 后，日志/错误响应会带上
     `taskId`、`channel`（通道 id）、`model` 与 `taskPending`。
   - 失败仍可能取回结果的情况：`CHANNEL_TASK_TIMEOUT`、轮询网络失败、
     查询上游临时失败、任务完成但结果链接未就绪（`taskPending: true`）。
   - 上游明确 `FAILURE/CANCELED/EXPIRED` 等终态时 `taskPending: false`，不保存任务号。
   - 画布把 `generationTaskId / generationTaskChannelId / generationTaskModel / generationTaskKind`
     写到节点上；若是画布先于宿主超时，自动恢复（`/generation-status`）也会把日志里的任务号补回节点。

2. 点击 **重新获取**：
   - `POST /api/aifisher/canvas/generation-refetch`，body：
     `{kind, nodeId, projectId, prompt, generateCount, taskId, channelId, model}`。
   - host 从当前通道表按 `channelId` 取回通道与鉴权，按 `channelPath` 重新推导查询地址
     （不接受客户端传任意 URL）；用 `channelTaskPoll` 生成轮询 GET 请求。
   - 返回 `202 {status:'pending'}` → 画布 2.5 秒后再查，按钮变忙并显示等待提示；
     返回 `200 {status:'success', resultUrl, resultUrls,...}` → 下载落素材库并写回节点；
     返回 4xx/5xx → 报错；`taskPending !== false` 时保留任务号，按钮还能再点。
   - 重新获取期间节点带 `generationRefetching: true`，生成按钮禁用，避免旧任务回填覆盖新生成。
     成功后清除任务号与忙碌标记；页面刷新导致残留的忙碌标记在组件挂载时自动清理。

## 代码落点

- host：`src/host/generation/cloudGenerationRouter.ts` 的 `handleGenerationRefetch`；
  路由接入 `src/host/canvas/restRouter.ts`。
- host 日志：`src/host/comfyui/generationJournal.ts` 保存 `remoteTaskId / remoteChannelId / remoteTaskPending`，
  `src/host/canvas/taskQueueRouter.ts` 从错误响应抄到日志。
- vendor 前端：
  - `src/stable/generation/CanvasGenerationRefetch.tsx`（通过 `scripts/patches/aifisher-add/` 新增）
  - 图片/视频/音频 Composer 的报错框挂按钮；Composer 的生成按钮在重新获取期间禁用。
  - `src/stable/generation/generationClient.ts` 把错误响应里的任务信息带到 Error 上；
    `canvasGeneration.ts` 写入节点；`generationRecovery.ts` 恢复时补回或清理。

## 边界

- 支持图片、视频、音频；文本节点没有异步任务号。
- 一次生成按次提交多个上游任务（如 `generateCount > 1` 的 FisherAI/魔搭/ZZAI）时，
  节点只记录首条任务号，重新获取也只取回这一条任务的结果。
- 原通道被删除/改名后无法再查，按钮会报错并清掉任务号。
