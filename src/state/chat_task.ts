import type { ToolResult } from '@/core/types';
import { createBuiltinRegistry } from '@/agent/tools';

export interface Approval {
  readonly sessionId: string;
  readonly runId: string;
  readonly callId: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

type Pending = { request: Approval; resolve: (ok: boolean) => void };
export type RunPhase = 'preparing' | 'waiting' | 'thinking' | 'writing' | 'tools';
type Patch = { text: string; reasoning: string } | { approval: Approval | null } | { phase: RunPhase };

/** 一次发送拥有自己的工具表、流式计时器和审批队列，生命周期不受切换页面影响。 */
export class ChatTask {
  readonly controller = new AbortController();
  readonly registry = createBuiltinRegistry();
  private timer?: ReturnType<typeof setTimeout>;
  private pending: { text: string; reasoning: string } | null = null;
  private queue: Pending[] = [];
  private closed = false;
  private phase: RunPhase = 'preparing';
  private complete!: () => void;
  readonly finished = new Promise<void>(resolve => { this.complete = resolve; });

  constructor(
    readonly sessionId: string,
    readonly runId: string,
    readonly workspacePath: string,
    private readonly publish: (patch: Patch) => void,
  ) {
    this.controller.signal.addEventListener('abort', () => this.discard(), { once: true });
  }

  execute(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    if (this.closed || this.controller.signal.aborted || signal.aborted) {
      return Promise.resolve({ ok: false, content: '任务已停止' });
    }
    return this.registry.execute(name, args, {
      workspacePath: this.workspacePath, sessionId: this.sessionId, signal,
    });
  }

  setPhase(phase: RunPhase) {
    if (this.closed || this.controller.signal.aborted || this.phase === phase) return;
    this.phase = phase;
    this.publish({ phase });
  }

  stream(text: string, reasoning: string) {
    if (this.closed || this.controller.signal.aborted) return;
    this.pending = { text, reasoning };
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const snapshot = this.pending;
      this.pending = null;
      if (snapshot) this.publish(snapshot);
    }, 150);
  }

  requestApproval(callId: string, name: string, args: Record<string, unknown>): Promise<boolean> {
    if (this.closed || this.controller.signal.aborted) return Promise.resolve(false);
    const request = { sessionId: this.sessionId, runId: this.runId, callId, name, args };
    return new Promise<boolean>(resolve => {
      // 先存回调再展示。点击不需要提前排队，也不能预先批准下一次调用。
      this.queue.push({ request, resolve });
      if (this.queue.length === 1) this.publish({ approval: request });
    });
  }

  decide(request: Approval, allowed: boolean): boolean {
    const head = this.queue[0];
    // 比较对象身份，防止旧按钮、重复点击或服务商重复使用 callId。
    if (!head || head.request !== request || this.closed || this.controller.signal.aborted) return false;
    this.queue.shift();
    this.publish({ approval: this.queue[0]?.request ?? null });
    head.resolve(allowed);
    return true;
  }

  private discard() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = null;
    const waiting = this.queue.splice(0);
    if (waiting.length) this.publish({ approval: null });
    for (const item of waiting) item.resolve(false);
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    // 完整正文由调用方直接落在本轮 assistant 消息上，丢弃最后一个未刷新的快照。
    this.discard();
    this.complete();
  }
}
