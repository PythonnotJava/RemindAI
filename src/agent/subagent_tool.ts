// 子 Agent 工具 —— 让主 Agent 能主动派生子 Agent 并行调研。
//
// 对应需求：「删掉协作标签页，强化主 Agent 会主动根据任务创造子 Agent」。
//
// 与 V1 的区别：V1 是用户手工在 Dock 工作台里创建 Agent、分配角色、看时间线。
// V2 把这一切交给主 Agent 自己决定——它觉得任务可以拆，就调 spawn_subagents。

import type { PluginContext, ToolPlugin } from '@/core/types';
import type { SubAgentConfig, SubAgentTask } from '@/agent/subagent';
import { formatSubAgentResults, runSubAgents } from '@/agent/subagent';
import type { WireTool } from '@/llm/types';

/** 一次最多派生几个子 Agent。超过这个数就是在打 API 而不是在干活。 */
const MAX_TASKS_PER_CALL = 6;

/**
 * 创建子 Agent 工具。
 *
 * 需要从外部注入：模型配置 + 只读工具定义 + 只读工具执行器。
 * 这样这个文件不依赖 UI 层，也不依赖 Rust 命令，纯粹是编排逻辑。
 */
export function createSubAgentTool(deps: {
  config: SubAgentConfig;
  /** 只读工具的 LLM 定义 */
  readonlyTools: WireTool[];
  /** 执行只读工具（通常是同一个 ToolRegistry，但只放行只读工具） */
  executeReadonlyTool: (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; content: string }>;
}): ToolPlugin {
  return {
    id: 'builtin.subagent.spawn',
    // 子 Agent 只读，本身不产生副作用，所以不需要确认
    requiresApproval: false,
    definition: {
      name: 'spawn_subagents',
      description: [
        '派生子 Agent 并行调研。适合：需要同时理解多个文件/多个模块，',
        '或任务可拆成几个互不依赖的独立调查。',
        '',
        '子 Agent 是**只读**的（只能读文件、搜代码），不会修改任何东西。',
        '它们看不到你与用户的对话，所以每个 task 必须自包含、写清楚要查什么。',
        '它们的结果会汇总后返回给你。',
        '',
        '不要在任务简单、或只需要一两次读文件时使用——直接自己读更快。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: '要并行执行的调研任务列表',
            items: {
              type: 'object',
              properties: {
                task: {
                  type: 'string',
                  description: '自包含的任务描述，如「阅读 src/auth/ 下所有文件，总结鉴权流程」',
                },
                expectation: {
                  type: 'string',
                  description: '期望的输出形式，如「一个列出所有导出函数的表格」',
                },
              },
              required: ['task'],
            },
          },
        },
        required: ['tasks'],
      },
    },

    async execute(args, ctx: PluginContext) {
      const raw = args.tasks;
      if (!Array.isArray(raw) || raw.length === 0) {
        return {
          ok: false,
          content: JSON.stringify({
            error: 'INVALID_ARGS',
            message: 'tasks 必须是非空数组，形如 [{ "task": "..." }]',
          }),
        };
      }

      if (raw.length > MAX_TASKS_PER_CALL) {
        return {
          ok: false,
          content: JSON.stringify({
            error: 'TOO_MANY_TASKS',
            message: `一次最多派生 ${MAX_TASKS_PER_CALL} 个子 Agent，当前 ${raw.length} 个。请拆成多次调用。`,
          }),
        };
      }

      const tasks: SubAgentTask[] = raw
        .map((t) => {
          if (!t || typeof t !== 'object') return null;
          const obj = t as Record<string, unknown>;
          const task = typeof obj.task === 'string' ? obj.task.trim() : '';
          if (!task) return null;
          const expectation =
            typeof obj.expectation === 'string' ? obj.expectation : undefined;
          return { task, ...(expectation ? { expectation } : {}) };
        })
        .filter((t): t is SubAgentTask => t !== null);

      if (tasks.length === 0) {
        return {
          ok: false,
          content: JSON.stringify({
            error: 'INVALID_ARGS',
            message: '所有 task 都是空的，请提供实际的任务描述',
          }),
        };
      }

      const results = await runSubAgents(
        tasks,
        () => ({
          config: deps.config,
          tools: deps.readonlyTools,
          executeTool: deps.executeReadonlyTool,
          signal: ctx.signal,
        }),
      );

      const okCount = results.filter((r) => r.ok).length;
      return {
        ok: okCount > 0,
        content: formatSubAgentResults(results),
        meta: {
          total: results.length,
          ok: okCount,
          turns: results.reduce((sum, r) => sum + r.turns, 0),
        },
      };
    },
  };
}
