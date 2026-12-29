import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runAgent } from './loop';
import { streamAgentTurn } from './network_recovery';
import { classifyLlmError } from '@/llm/error_text';
import { bufferedResponse } from '@/llm/buffered';
import type { LlmRequest, WireMessage } from '@/llm/types';

// 保留真实的 OpenAI 协议、SSE、Agent 循环和退避，只替换网络边界。
const requests: { messages: WireMessage[] }[] = [];
let responses: Array<Array<string | Error | Promise<string>>>;
const lost = new Error('读取响应失败：peer closed connection without sending TLS close_notify');
vi.mock('@/core/log', () => ({ log: vi.fn(), logError: vi.fn() }));
vi.mock('@/llm/rust_stream', () => ({
  openLineStream: async function* (_url: string, _headers: unknown, body: string) {
    requests.push(JSON.parse(body));
    for (const item of responses.shift() ?? [lost]) {
      if (item instanceof Error) throw item;
      yield await item;
    }
  },
}));
const frame = (delta: object, finish_reason: string | null = null) =>
  'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n';
const done = frame({}, 'stop');
const write = (id: string, args: string) => frame({
  tool_calls: [{ index: 0, id, function: { name: 'write', arguments: args } }],
});
const req: LlmRequest = { protocol: 'openai', baseUrl: 'https://mock.invalid', apiKey: '', modelId: 'm',
  tools: [], maxOutputTokens: 500, messages: [{ role: 'user', content: 'task' }] };
const policy = {
  sessionId: 's', runId: 'r', enabled: () => true, onWait: vi.fn(), onReconnect: vi.fn(),
};
async function collect<T>(stream: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
const run = (signal?: AbortSignal) => collect(streamAgentTurn({ ...req, signal }, policy, 2000));
beforeEach(() => {
  requests.length = 0;
  responses = [];
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('思考中断后只重试当前请求，不把思考传回模型', async () => {
  responses = [[frame({ reasoning_content: 'partial' }), lost], [frame({ content: 'ok' }), done]];
  const p = run();
  await vi.advanceTimersByTimeAsync(5000);
  expect((await p).at(-1)).toMatchObject({ text: 'ok' });
  expect(requests[1]).toEqual(requests[0]);
  expect(policy.onReconnect).toHaveBeenCalledTimes(1);
});

it('正文断线后带着半段续写，跨帧重放不重复显示', async () => {
  responses = [[frame({ content: '前半段' }), lost],
    [frame({ content: '前' }), frame({ content: '半段后半段' }), done]];
  const p = run();
  await vi.runAllTimersAsync();
  const events = await p;
  expect(requests[1]?.messages.at(-2)).toEqual({ role: 'assistant', content: '前半段' });
  expect(events.flatMap(e => e.type === 'text' ? [e.text] : []).join('')).toBe('前半段后半段');
  expect(events.at(-1)).toMatchObject({ text: '前半段后半段' });
});

it('未完成的工具参数和断线恢复重放均不造成二次写入', async () => {
  const executeTool = vi.fn(async () => ({ ok: true, content: 'saved' }));
  const args = '{"path":"x"}';
  responses = [
    [write('a', args), frame({}, 'tool_calls')],
    [write('b', '{"path":'), lost],
    [write('c', args), frame({}, 'tool_calls')],
    [frame({ content: 'done' }), done],
  ];
  const p = collect(runAgent({ ...req, systemPrompt: 'system', executeTool, networkRecovery: policy },
    req.messages, { signal: new AbortController().signal }));
  await vi.runAllTimersAsync();
  expect((await p).at(-1)).toMatchObject({ reason: 'completed' });
  expect(executeTool).toHaveBeenCalledTimes(1);
  expect(requests[2]?.messages.at(-1)).toMatchObject({ role: 'tool', content: 'saved' });
});

it('缺少结束帧的正常 EOF 也恢复，有完整结束帧则无需重连', async () => {
  responses = [[frame({ content: '甲' })], [frame({ content: '乙' }), done, lost]];
  const p = run();
  await vi.runAllTimersAsync();
  expect((await p).at(-1)).toMatchObject({ text: '甲乙' });
  expect(requests).toHaveLength(2);
});

it('关闭开关、鉴权错误和证书错误都不重试', async () => {
  responses = [[lost], [Object.assign(new Error('HTTP 401'), { status: 401 })],
    [new Error('Connection Failed: invalid peer certificate')]];
  await expect(collect(streamAgentTurn(req, { ...policy, enabled: () => false }, 2000))).rejects.toThrow();
  await expect(run()).rejects.toThrow('401');
  await expect(run()).rejects.toThrow('certificate');
  expect(policy.onWait).not.toHaveBeenCalled();
});

it('手动停止立即取消退避，后续不再发送请求', async () => {
  const c = new AbortController();
  const p = run(c.signal);
  await vi.advanceTimersByTimeAsync(1);
  c.abort();
  await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  await vi.runAllTimersAsync();
  expect(requests).toHaveLength(1);
});

it('同网关三会话一起断线，只让两个等待首帧，第三个排队', async () => {
  let resume!: (frame: string) => void;
  const firstFrame = new Promise<string>(resolve => { resume = resolve; });
  responses = [[lost], [lost], [lost], [firstFrame], [firstFrame], [done]];
  const running = Promise.all([run(), run(), run()]);
  await vi.advanceTimersByTimeAsync(5100);
  expect(requests).toHaveLength(5);
  resume(done);
  await vi.advanceTimersByTimeAsync(500);
  await running;
  expect(requests).toHaveLength(6);
});

it('即使收到结束标记也不自动补齐残缺参数后执行', async () => {
  responses = [[write('bad', '{"path":"x"'), done], [write('ok', '{"path":"y"}'), done]];
  const p = run();
  await vi.runAllTimersAsync();
  expect((await p).at(-1)).toMatchObject({ toolCalls: [{ id: 'ok', arguments: '{"path":"y"}' }] });
});

it('最多五次重连，没有叠加底层的三次重试', async () => {
  const failure = expect(run()).rejects.toThrow('close_notify');
  await vi.runAllTimersAsync();
  await failure;
  expect(requests).toHaveLength(6);
  expect(policy.onWait.mock.calls.map(c => c[1])).toEqual([5, 15, 30, 60, 120]);
});

it('区分传输中断、握手失败与超时', () => {
  expect(classifyLlmError(lost.message).kind).toBe('interrupted');
  expect(classifyLlmError('tls connection init failed').kind).toBe('network');
  expect(classifyLlmError('读取响应失败：连接超时').kind).toBe('timeout');
});

it('记忆提取丢弃断线的半段，跳过思考并仅提交完整结果', async () => {
  responses = [[frame({ content: 'broken' }), lost],
    [frame({ reasoning_content: 'think' }), frame({ content: 'whole' }), done]];
  const p = collect(bufferedResponse(req, '记忆提取'));
  await vi.runAllTimersAsync();
  const events = await p;
  expect(events.filter(e => e.type === 'text')).toEqual([{ type: 'text', text: 'whole' }]);
  expect(requests[1]).toEqual(requests[0]);
});

it.each([['摘要', 3], ['记忆提取', 2], ['宠物对话', 2]] as const)(
  '%s 的断线重试次数独立且不叠加', async (purpose, total) => {
    const failure = expect(collect(bufferedResponse(req, purpose))).rejects.toThrow('close_notify');
    await vi.runAllTimersAsync();
    await failure;
    expect(requests).toHaveLength(total);
  });

it('摘要关闭恢复时不重试', async () => {
  await expect(collect(bufferedResponse(req, '摘要', false))).rejects.toThrow('close_notify');
  expect(requests).toHaveLength(1);
});

it('鉴权错误包含 max_tokens 时也不降档重试', async () => {
  responses = [[new Error('HTTP 401: max_tokens must be less than 4096')]];
  await expect(collect(bufferedResponse({ ...req, maxOutputTokens: 65000 }, '摘要'))).rejects.toThrow('401');
  expect(requests).toHaveLength(1);
});

it.each(['anthropic', 'gemini'] as const)('%s 缺少结束标记重试，标记后断线保留结果', async protocol => {
  const data = (value: object) => 'data: ' + JSON.stringify(value) + '\n\n';
  const chunk = (text: string) => protocol === 'anthropic' ? [
    data({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    data({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
  ] : [data({ candidates: [{ content: { parts: [{ text }] } }] })];
  const end = protocol === 'anthropic' ? data({ type: 'message_stop' })
    : data({ candidates: [{ finishReason: 'STOP' }] });
  responses = [chunk('partial'), [...chunk('complete'), end, lost]];
  const p = collect(bufferedResponse({ ...req, protocol }, '摘要'));
  await vi.runAllTimersAsync();
  expect((await p).at(-1)).toMatchObject({ text: 'complete' });
  expect(requests).toHaveLength(2);
});

it.each([408, 429, 502, 503, 504])('HTTP %i 暂时性错误可恢复', async status => {
  responses = [[new Error('HTTP ' + status)], [frame({ content: 'ok' }), done]];
  const p = run();
  await vi.runAllTimersAsync();
  expect((await p).at(-1)).toMatchObject({ text: 'ok' });
  expect(requests).toHaveLength(2);
});

it.each([400, 403, 404, 422, 524])('HTTP %i 不盲目重连', async status => {
  responses = [[new Error('HTTP ' + status)]];
  await expect(run()).rejects.toThrow(String(status));
  expect(requests).toHaveLength(1);
});
