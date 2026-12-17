// 渐进式发现 / 淘汰的量化对比。
//
// 作用：把「全量注入」和「索引 + 按需加载（+ 淘汰）」放在同一个多轮任务上跑，
// 用同一套 token 估算口径数出每种方式的成本。不联网、不依赖真实模型，
// 所以数字可复现；真实模型上的绝对值会有偏差，但比例关系是一致的。
//
// 场景（和 scripts/demo_progressive 的夹具同构）：
//   · 4 个工作目录技能，正文 3.5k–4k 字/篇
//   · 1 台 MCP 服务器，15 个工具、schema 合计约 11k 字符
//   · 任务：先用技能 A 做图，再用技能 B 写公文，再调 MCP 查一次数据
//
// 跑：npx vitest run src/agent/progressive.bench.test.ts

import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { LlmStreamEvent, WireToolCall, WireMessage } from '@/llm/types';

// ── 假模型：只记录每次请求有多大，然后按脚本吐工具调用 ──
let sentSizes: Array<{ promptTokens: number; toolTokens: number; messages: WireMessage[] }> = [];
let script: Array<
  { kind: 'tool'; calls: Array<{ name: string; args: Record<string, unknown> }> } | { kind: 'text' }
> = [];
let step = 0;

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* (req: {
    messages: WireMessage[];
    tools: unknown[];
  }) {
    // 用和运行时同一个估算函数，避免两套口径
    const { estimateMessagesTokens } = await import('./context');
    sentSizes.push({
      promptTokens: estimateMessagesTokens(req.messages),
      toolTokens: estimateMessagesTokens([
        { role: 'user', content: JSON.stringify(req.tools ?? []) },
      ]),
      messages: req.messages.map((m) => ({ ...m })),
    });
    const s = script[Math.min(step, script.length - 1)];
    step++;
    const done = (toolCalls: WireToolCall[]): LlmStreamEvent =>
      ({ type: 'done', toolCalls, promptTokens: 0, completionTokens: 40 }) as LlmStreamEvent;
    if (!s || s.kind === 'text') {
      yield { type: 'text', text: '完成。' } as LlmStreamEvent;
      yield done([]);
      return;
    }
    yield done(
      s.calls.map((c, i) => ({
        id: `call_${step}_${i}`,
        name: c.name,
        arguments: JSON.stringify(c.args),
      })),
    );
  },
}));

import { runAgent } from './loop';
import { ResourceLedger } from './resources';

// ── 夹具：与 scripts/demo_progressive 同构（字数取自实测） ──
const SKILLS = [
  { name: 'data-viz-gen', chars: 4072, desc: '按数据类型与业务问题选图表并加标注' },
  { name: 'gov-doc-writing', chars: 3768, desc: '按单位、文种、角色起草公文' },
  { name: 'meeting-recap', chars: 3583, desc: '整理议题、决议、行动项与负责人' },
  { name: 'saas-metrics-coach', chars: 3925, desc: '核对收入、留存、增长与计算口径' },
];
const BODY = (chars: number) => '技能正文示例内容。'.repeat(Math.ceil(chars / 9)).slice(0, chars);

/** 15 个 MCP 工具，描述长度和真实夹具一致（合计约 11k 字符 schema） */
const MCP_TOOLS = [
  'maps_geocode', 'maps_route', 'weather_query', 'poi_search', 'translate_text',
  'ocr_image', 'pdf_extract', 'sheet_read', 'sheet_write', 'mail_send',
  'calendar_query', 'crm_lookup', 'ticket_create', 'kb_search', 'sql_query',
].map((name) => ({
  name,
  description:
    `${name}：这是一个示例工具，说明文字长度刻意与真实夹具对齐（约 120–160 字）。` +
    '它用于演示 MCP 工具 schema 在上下文里的成本，参数描述也一并计入，' +
    '因此这条描述会比一句话简介长不少，用来逼近真实服务器的情况。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '查询关键词或语句，具体语义见工具说明' },
      limit: { type: 'number', description: '返回条数上限，默认 10，最大 100' },
      format: { type: 'string', enum: ['json', 'text'], description: '输出格式' },
      timezone: { type: 'string', description: '时区，默认 Asia/Shanghai' },
      dry_run: { type: 'boolean', description: '只校验参数不真正执行' },
    },
    required: ['query'],
  },
}));

interface ModeResult {
  mode: string;
  requests: number;
  totalPrompt: number;
  totalTools: number;
  peakRequest: number;
  finalMessageTokens: number;
}

async function runScenario(
  mode: 'baseline' | 'progressive' | 'progressive+evict' | 'progressive+evict-default',
  turns = 0,
): Promise<ModeResult> {
  sentSizes = [];
  step = 0;

  // 任务脚本：读技能 A → 读技能 B → 激活 MCP → 调一个 MCP 工具 → 收尾
  if (turns > 0) {
    // 长会话：轮流读四篇技能 + 中途激活 MCP 并反复调用
    const long: typeof script = [];
    for (let i = 0; i < turns; i++) {
      if (i === 2) long.push({ kind: 'tool', calls: [{ name: 'mcp_activate', args: { server: 'demo-mcp' } }] });
      else if (i % 2 === 0) {
        const sk = SKILLS[i % SKILLS.length]!;
        long.push({ kind: 'tool', calls: [{ name: 'skill_read', args: { name: sk.name } }] });
      } else {
        long.push({ kind: 'tool', calls: [{ name: 'weather_query', args: { query: `杭州${i}` } }] });
      }
    }
    long.push({ kind: 'text' });
    script = long;
  } else {
    script = [
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'data-viz-gen' } }] },
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'gov-doc-writing' } }] },
      { kind: 'tool', calls: [{ name: 'mcp_activate', args: { server: 'demo-mcp' } }] },
      { kind: 'tool', calls: [{ name: 'weather_query', args: { query: '杭州' } }] },
      { kind: 'text' },
    ];
  }

  const baseline = mode === 'baseline';

  // 系统提示：基线把所有技能正文塞进去；渐进式只给"名字 + 一句话 + 体量"
  const skillSection = baseline
    ? SKILLS.map((s) => `## ${s.name}\n${BODY(s.chars)}`).join('\n\n')
    : SKILLS.map((s) => `- ${s.name}：${s.desc}，约 ${s.chars} 字`).join('\n');
  const systemPrompt = `你是助手。\n\n## 技能\n${skillSection}`;

  // 工具集：基线一上来就把 15 个 MCP 工具全注册；渐进式先只给目录类工具
  const tools = baseline
    ? [
        { name: 'skill_read', description: '读技能正文', parameters: { type: 'object', properties: {} } },
        ...MCP_TOOLS,
      ]
    : [
        { name: 'skill_read', description: '读技能正文', parameters: { type: 'object', properties: {} } },
        { name: 'mcp_activate', description: '激活 MCP 服务器', parameters: { type: 'object', properties: {} } },
      ];

  const withLedger = mode.startsWith('progressive+evict');
  const ledger = withLedger ? new ResourceLedger() : undefined;
  const aggressive = mode === 'progressive+evict';
  const activated = new Set<string>();
  let dynamicTools = [...tools];

  const config = {
    protocol: 'openai' as const,
    baseUrl: 'http://x',
    apiKey: 'k',
    modelId: 'm',
    maxOutputTokens: 2048,
    systemPrompt,
    tools,
    getTools: () => dynamicTools,
    executeTool: async (name: string, args: Record<string, unknown>) => {
      if (name === 'skill_read') {
        const s = SKILLS.find((x) => x.name === String(args.name));
        return { ok: true, content: s ? BODY(s.chars) : '(未知技能)' };
      }
      if (name === 'mcp_activate') {
        // 激活后把 15 个工具挂上（这正是"渐进式"要付的那笔钱）
        activated.add('demo-mcp');
        dynamicTools = [...dynamicTools, ...MCP_TOOLS];
        return { ok: true, content: JSON.stringify({ tools: MCP_TOOLS.map((t) => t.name) }) };
      }
      return { ok: true, content: JSON.stringify({ ok: true, echo: args }) };
    },
    contextWindow: 1_000_000,
    ledger,
    // 基准对齐：让淘汰在"闲置 1 轮"时触发，方便观察效果
    eviction: withLedger
      ? aggressive
        ? { idleTurns: 1, pressureStart: 0.5 }
        : // 旧默认策略（闲置 4 轮 / 50% 起压）。产品默认已改成「闲置淘汰关闭」
          // （idleTurns: 0 —— 改写历史会把 prompt 缓存捅破），这里显式写出来，
          // 基准才有可比性。
          { idleTurns: 4, pressureStart: 0.5 }
      : undefined,
    budget: {
      maxTurns: 12,
      maxToolCalls: 40,
      maxTokens: 1e8,
      maxDurationMs: 120_000,
      noProgressLimit: 99,
    },
  };

  for await (const _ev of runAgent(
    config as never,
    [{ role: 'user', content: '先按 data-viz-gen 出图，再按 gov-doc-writing 写一份通知，最后用 MCP 查杭州天气。' }],
    { signal: new AbortController().signal, autoExtend: false },
  )) {
    void _ev;
  }

  const totalPrompt = sentSizes.reduce((n, x) => n + x.promptTokens, 0);
  const totalTools = sentSizes.reduce((n, x) => n + x.toolTokens, 0);
  const peakRequest = Math.max(...sentSizes.map((x) => x.promptTokens + x.toolTokens));
  const last = sentSizes[sentSizes.length - 1];
  const finalMessageTokens = last ? last.promptTokens : 0;

  return {
    mode,
    requests: sentSizes.length,
    totalPrompt,
    totalTools,
    peakRequest,
    finalMessageTokens,
  };
}

beforeEach(() => {
  sentSizes = [];
  step = 0;
});

describe('渐进式发现的效果', () => {
  it('同一任务下，索引+按需加载比全量注入便宜，且叠加淘汰更省', async () => {
    const base = await runScenario('baseline');
    const prog = await runScenario('progressive');
    const evict = await runScenario('progressive+evict');
    const evictDefault = await runScenario('progressive+evict-default');

    const rows = [base, prog, evictDefault, evict];
    const table = rows
      .map(
        (r) =>
          `| ${r.mode.padEnd(18)} | ${String(r.requests).padStart(3)} | ${String(
            r.totalPrompt,
          ).padStart(7)} | ${String(r.totalTools).padStart(6)} | ${String(r.peakRequest).padStart(
            7,
          )} | ${String(r.finalMessageTokens).padStart(7)} |`,
      )
      .join('\n');
    // 明确打印出来，方便直接贴进报告
    console.log(
      '\n| 模式               | 请求 | prompt累计 | 工具累计 | 单次峰值 | 末次上下文 |\n' +
        '| ------------------ | ---- | ---------- | -------- | -------- | ---------- |\n' +
        table +
        `\n\n渐进式相对全量：prompt ${pct(base.totalPrompt, prog.totalPrompt)}，工具 schema ${pct(
          base.totalTools,
          prog.totalTools,
        )}；淘汰（默认 4 轮）：prompt ${pct(prog.totalPrompt, evictDefault.totalPrompt)}；淘汰（1 轮激进）：prompt ${pct(prog.totalPrompt, evict.totalPrompt)}\n`,
    );

    // 结构上的硬结论（不依赖具体数值）
    expect(prog.totalTools).toBeLessThan(base.totalTools / 2); // schema 成本大幅下降
    expect(evict.totalPrompt).toBeLessThan(prog.totalPrompt); // 淘汰确实省了
    expect(prog.peakRequest).toBeLessThan(base.peakRequest);

    function pct(from: number, to: number): string {
      if (from === 0) return 'n/a';
      const d = ((to - from) / from) * 100;
      return `${d > 0 ? '+' : ''}${d.toFixed(0)}%`;
    }
  });

  it('长会话（12 轮）：淘汰的价值随会话变长而放大', async () => {
    const base = await runScenario('baseline', 12);
    const prog = await runScenario('progressive', 12);
    const evict = await runScenario('progressive+evict-default', 12);

    console.log(
      `\n| 12 轮长会话         | 请求 | prompt累计 | 工具累计 | 单次峰值 | 末次上下文 |\n` +
        `| ------------------ | ---- | ---------- | -------- | -------- | ---------- |\n` +
        [base, prog, evict]
          .map(
            (r) =>
              `| ${r.mode.padEnd(18)} | ${String(r.requests).padStart(3)} | ${String(
                r.totalPrompt,
              ).padStart(7)} | ${String(r.totalTools).padStart(6)} | ${String(r.peakRequest).padStart(
                7,
              )} | ${String(r.finalMessageTokens).padStart(7)} |`,
          )
          .join('\n') +
        `\n渐进式：prompt -${Math.round((1 - prog.totalPrompt / base.totalPrompt) * 100)}%；` +
        `加淘汰：再 -${Math.round((1 - evict.totalPrompt / prog.totalPrompt) * 100)}%；` +
        `末次上下文 ${prog.finalMessageTokens} → ${evict.finalMessageTokens} tok\n`,
    );

    expect(evict.totalPrompt).toBeLessThan(prog.totalPrompt);
    expect(evict.finalMessageTokens).toBeLessThan(prog.finalMessageTokens);
  });
});
