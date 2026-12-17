import io
import os

ROOT = os.getcwd()

# ══════════ 1. 新增：访客专用的受限工具注册表 ══════════
p = os.path.join(ROOT, 'src/agent/online_tools.ts')
content = '''// 在线访客的工具集。
//
// 为什么不能直接用 createBuiltinRegistry()：那套工具是给**你自己**用的，
// 里面有 shell_exec / run_python / run_js / worktree / schedule ——
// 远程浏览器一个请求就能在宿主上执行任意命令。之前在线服务就是这么跑的，
// 等于把整台机器交给任何拿到令牌的人。
//
// 这里的取舍：
//   1. 只保留路径类的文件工具，且它们本来就受 fs_ops::resolve 的越界检查约束
//   2. 工作区固定成访客自己的沙盒目录，动不到宿主的真实项目
//   3. 不注册任何"能执行代码"的工具（shell / python / js）
//   4. 只读模式连写入和删除都不给

import { ToolRegistry, type ToolPlugin } from '@/agent/tools';
import { readFile, listDir, searchFiles, writeFile, deletePath } from '@/agent/file_tools';
import type { OnlinePolicy } from '@/ui/onlineBridge';

/** 访客能用到的工具 id（按顺序决定提示词里的展示顺序） */
export const ONLINE_TOOL_IDS = [
  'builtin.fs.list',
  'builtin.fs.read',
  'builtin.fs.search',
  'builtin.fs.write',
  'builtin.fs.delete',
] as const;

/**
 * 给访客建一个注册表。
 *
 * `readOnly` 为真时只注册读类工具；文件工具都拿 `ctx.workspacePath`（沙盒）
 * 当根目录，Rust 侧的 resolve() 会拒绝任何跳到根目录之外的路径 ——
 * 所以即使模型硬塞一个 `C:\\Users\\...` 的绝对路径也读不到。
 */
export function createOnlineRegistry(policy: OnlinePolicy): ToolRegistry {
  const r = new ToolRegistry();
  const readonly = policy.read_only !== false;

  const tools: ToolPlugin[] = [listDir, readFile, searchFiles];
  if (!readonly) {
    tools.push(writeFile, deletePath);
  }
  r.registerAll(tools);
  return r;
}

/** 访客系统提示词：明确告诉他只能碰沙盒 */
export function onlineSystemPrompt(sandbox: string, readonly: boolean): string {
  return [
    '你是 RemindAI 的在线助手，正在通过浏览器为访客服务。',
    '',
    `你的可操作目录（沙盒）：${sandbox}`,
    '所有相对路径都相对于这个目录。你**只能**在这个目录内读写。',
    readonly
      ? '当前是只读模式：可以查看和检索文件，但不能修改、创建或删除。'
      : '当前可以在这个目录内创建和修改文件。',
    '',
    '注意：你没有执行命令的能力（没有 shell / python / node）。',
    '如果需要做计算或转换，请直接推理或让访客提供数据。',
    '',
    '回答要求：',
    '- 用中文，简洁直接。',
    '- 生成文件时说明完整路径，访客可以在右侧预览面板查看。',
    '- 不要声称自己完成了没有做过的事。',
  ].join('\\n');
}
'''
io.open(p, 'w', encoding='utf-8', newline='\n').write(content)
print('online_tools.ts: 新建')
