import { describe, it, expect, vi } from 'vitest';

// 生产代码的流式请求已经改由 Rust 代发（webview 的 fetch 在本机拿不到外部网络）。
// 这些用例仍然想用「stub 全局 fetch 塞一段 SSE」的方式来驱动，
// 所以这里把 openLineStream 换成一个薄适配层：调用全局 fetch，
// 再把响应体切成逐行文本吐出来。断言与用例逻辑完全不用改。
vi.mock('@/llm/rust_stream', () => ({
  openLineStream: async (
    url: string,
    headers: Record<string, string>,
    body: string,
    signal?: AbortSignal,
  ) => {
    const res = await globalThis.fetch(url, { method: 'POST', headers, body, signal });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
      (err as Error & { status?: number }).status = res.status;
      throw err;
    }
    if (!res.body) throw new Error('响应无 body');

    return (async function* () {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i = buf.indexOf('\n');
        while (i >= 0) {
          yield buf.slice(0, i + 1);
          buf = buf.slice(i + 1);
          i = buf.indexOf('\n');
        }
      }
      if (buf) yield buf;
    })();
  },
}));

import {
  buildSubAgentPrompt,
  buildSubAgentTask,
  formatSubAgentResults,
  runSubAgent,
  runSubAgents,
  SUBAGENT_READONLY_TOOLS,
  MAX_CONCURRENT_SUBAGENTS,
  type SubAgentResult,
  type SubAgentConfig,
} from './subagent';

const config: SubAgentConfig = {
  protocol: 'openai',
  baseUrl: 'http://x',
  apiKey: 'k',
  modelId: 'm',
  maxOutputTokens: 100,
};

describe('只读约束', () => {
  it('白名单里不含任何写操作', () => {
    expect(SUBAGENT_READONLY_TOOLS).not.toContain('fs_write');
    expect(SUBAGENT_READONLY_TOOLS).not.toContain('fs_delete');
    expect(SUBAGENT_READONLY_TOOLS).not.toContain('shell_exec');
  });

  it('白名单里只有读和搜', () => {
    expect([...SUBAGENT_READONLY_TOOLS].sort()).toEqual([
      'fs_list',
      'fs_read',
      'fs_search',
    ]);
  });
});

describe('prompt 构造', () => {
  it('system prompt 明示只读', () => {
    const p = buildSubAgentPrompt();
    expect(p).toContain('只读');
    expect(p).toContain('不能写入');
  });

  it('任务消息带上任务描述', () => {
    const m = buildSubAgentTask({ task: '找出所有 TODO' });
    expect(m).toContain('找出所有 TODO');
    expect(m).toContain('## 任务');
  });

  it('有期望输出时一并带上', () => {
    const m = buildSubAgentTask({
      task: '列出函数',
      expectation: '一个 Markdown 表格',
    });
    expect(m).toContain('## 期望的输出');
    expect(m).toContain('一个 Markdown 表格');
  });
});

describe('runSubAgent 只读拦截', () => {
  it('模型尝试写文件时被拦下，不放行到执行器', async () => {
    const executed: string[] = [];

    // 用一个假的 config 让 streamWithRecovery 返回一次工具调用。
    // 由于真实网络不可用，这里直接测 executeTool 的拦截逻辑：
    // 通过 globalThis.fetch 返回一段最简 SSE，模拟模型请求 fs_write。
    const origFetch = globalThis.fetch;

    let callCount = 0;
    globalThis.fetch = (async () => {
      callCount++;
      const body =
        callCount === 1
          ? // 第一轮：要求调用 fs_write（越权）
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"fs_write","arguments":"{\\"path\\":\\"a.txt\\",\\"content\\":\\"x\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
          : // 第二轮：给出最终答案
            'data: {"choices":[{"delta":{"content":"完成"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

      return new Response(new Blob([body]).stream(), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }) as typeof fetch;

    try {
      const result = await runSubAgent({
        config,
        task: { task: '测试越权' },
        tools: [
          {
            name: 'fs_write',
            description: 'write',
            parameters: { type: 'object', properties: {} },
          },
        ],
        executeTool: async (name) => {
          executed.push(name);
          return { ok: true, content: 'written' };
        },
        maxTurns: 3,
      });

      // 关键断言：写操作从未到达执行器
      expect(executed).not.toContain('fs_write');
      expect(executed).toHaveLength(0);
      expect(result.ok).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('runSubAgents 并发控制', () => {
  it('并发数不超过上限', async () => {
    let active = 0;
    let peak = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      active++;
      peak = Math.max(peak, active);
      // 模拟一点耗时，让并发真正重叠
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return new Response(
        new Blob([
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        ]).stream(),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }) as typeof fetch;

    try {
      const tasks = Array.from({ length: 9 }, (_, i) => ({ task: `任务 ${i}` }));
      const results = await runSubAgents(
        tasks,
        () => ({
          config,
          tools: [],
          executeTool: async () => ({ ok: true, content: '' }),
        }),
        3,
      );

      expect(results).toHaveLength(9);
      expect(peak).toBeLessThanOrEqual(MAX_CONCURRENT_SUBAGENTS);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('空任务列表返回空结果', async () => {
    const results = await runSubAgents([], () => ({
      config,
      tools: [],
      executeTool: async () => ({ ok: true, content: '' }),
    }));
    expect(results).toEqual([]);
  });
});

describe('formatSubAgentResults', () => {
  const ok: SubAgentResult = {
    task: '分析 A',
    ok: true,
    output: '发现了 3 个问题',
    turns: 2,
    durationMs: 100,
  };
  const bad: SubAgentResult = {
    task: '分析 B',
    ok: false,
    output: '',
    turns: 1,
    durationMs: 50,
    error: '超时',
  };

  it('统计成功数', () => {
    const out = formatSubAgentResults([ok, bad]);
    expect(out).toContain('1/2 成功');
  });

  it('带上成功结果', () => {
    const out = formatSubAgentResults([ok]);
    expect(out).toContain('发现了 3 个问题');
  });

  it('带上失败原因', () => {
    const out = formatSubAgentResults([bad]);
    expect(out).toContain('失败：超时');
  });

  it('用标签包裹便于模型识别', () => {
    const out = formatSubAgentResults([ok]);
    expect(out.startsWith('<sub_agents')).toBe(true);
    expect(out.endsWith('</sub_agents>')).toBe(true);
  });

  it('超长输出被截断', () => {
    const long: SubAgentResult = { ...ok, output: 'x'.repeat(10000) };
    const out = formatSubAgentResults([long]);
    expect(out).toContain('已截断');
    expect(out.length).toBeLessThan(10000);
  });
});
