/**
 * 画布专属 Agent Preset 的工具裁剪（P0-2）。
 *
 * 为什么需要这个只做一件事的插件：`canvas_control` 是 host 级注册（所有会话都能用，
 * 旧的主区会话不能被断掉）；preset 作用域能做的只是 `tools.restrict({deny})` 隐藏
 * **继承来的**工具。preset 自己挂的本地工具（pwsh/文件读写/技能/ask_user/todo）
 * 不受影响。`deny` 与注册顺序无关，且只认工具名、不需要 allow（allow 会误伤 preset 自有工具）。
 *
 * v1.152：用户反馈「打开画布后限制太多，不能在本地生成对象」，随后补充「还是要联网的」。
 * 本地工具（pwsh/bash、文件读写、glob/grep、skill、后台任务）与联网工具（web_*）不再 deny，
 * 并在声明里显式挂载；这里只继续隐藏子代理、计划、插件管理等能力。
 *
 * 这一行只在 `aifisher-canvas` preset 内部挂载；普通会话看不到它。
 */
import type { Context } from '@deepseek-ai/cordis';

export const name = 'dsh-aifisher-canvas-preset';
export const inject = ['tools'];

/**
 * 隐藏的继承工具。只列子代理/计划/插件管理这类能力；
 * 本地命令、文件读写、glob/grep、skill、后台任务、联网刻意不列 —— 画布助手需要在本地
 * 生成对象/素材并联网查资料，这些能力由 preset 自己挂载（见 declaration.ts）。
 * `canvas_control` 刻意保留（画布的手），`read_image` / `ask_user_question` /
 * `todo_write` 由 preset 自己注册，不走继承。
 */
export const PRESET_DENIED_TOOLS: readonly string[] = [
  // 子代理/工作流
  'subagent',
  'subagent_fork',
  'send_message',
  'wait_agent',
  'list_agents',
  'list_subagent_models',
  'workflow',
  // 计划与定时
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
  'get_goal',
  'create_goal',
  'update_goal',
  'enter_plan_mode',
  'exit_plan_mode',
  // 插件/技能/运行时检查与交付
  'plugin_manager',
  'cordis_inspect',
  'present',
  'load_workspace_dependencies',
  // 团队/文档等其它 host 级扩展（有则隐藏，无则无副作用）
  'team_task_create',
  'team_task_list',
  'team_task_update',
  'team_task_get',
  'document_render',
  'document_convert',
  'document_recalculate',
];

export function apply(ctx: Context): void {
  const tools = (ctx as unknown as {
    tools?: {
      restrict?: (filter: { deny?: readonly string[] }) => unknown;
      getAll?: () => readonly { name?: string }[];
    };
  }).tools;
  if (!tools || typeof tools.restrict !== 'function') {
    ctx.logger?.warn?.('[aifisher-canvas] preset tools.restrict 不可用：画布会话将继承 host 级工具');
    return;
  }
  try {
    tools.restrict({ deny: PRESET_DENIED_TOOLS });
  } catch (error) {
    ctx.logger?.warn?.(
      `[aifisher-canvas] preset 工具裁剪失败（不影响画布本身）：${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
